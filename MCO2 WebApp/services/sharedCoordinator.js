'use strict';

const { randomBytes } = require('crypto');
const { createClient } = require('redis');

const keyPrefix = process.env.REDIS_KEY_PREFIX || 'distributed-db-project';
const maintenanceKey = `${keyPrefix}:maintenance`;
const simulatedNodesKey = `${keyPrefix}:simulated-offline-nodes`;
const activeRequestsKey = `${keyPrefix}:active-requests`;
const recoveryLockKey = `${keyPrefix}:recovery-lock`;
const requestLeaseMs = 30000;
const requestRefreshMs = 10000;
const recoveryLeaseMs = 60000;
const recoveryRefreshMs = 15000;
const redisOpTimeoutMs = Number(process.env.REDIS_OP_TIMEOUT_MS || 1500);

// Local fallback state used when Redis is unavailable (e.g., if Redis was hosted on a downed VM)
const defaultMaintenance = () => ({
  active: false,
  message: null,
  startedAt: null,
  completedAt: null,
  error: null
});
let localMaintenance = defaultMaintenance();
const localSimulatedNodes = new Map();
let localActiveRequests = 0;
let localRecoveryLockToken = null;

const client = createClient(
  process.env.REDIS_URL
    ? {
        url: process.env.REDIS_URL,
        socket: {
          connectTimeout: 3000,
          reconnectStrategy: (retries) => Math.min(retries * 500, 5000)
        }
      }
    : {}
);
client.on('error', (error) => console.error('Redis coordinator error:', error.message || error));

const ADMIT_REQUEST_SCRIPT = `
  local rawStatus = redis.call('GET', KEYS[1])
  if rawStatus then
    local ok, status = pcall(cjson.decode, rawStatus)
    if not ok then return redis.error_reply('Invalid shared maintenance state') end
    if status.active then return 0 end
  end

  local now = tonumber(ARGV[1])
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
  redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), ARGV[2])
  return 1
`;

const REFRESH_REQUEST_SCRIPT = `
  if not redis.call('ZSCORE', KEYS[1], ARGV[1]) then return 0 end
  redis.call('ZADD', KEYS[1], tonumber(ARGV[2]) + tonumber(ARGV[3]), ARGV[1])
  return 1
`;

const ACTIVE_REQUEST_COUNT_SCRIPT = `
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
  return redis.call('ZCARD', KEYS[1])
`;

const RENEW_RECOVERY_LOCK_SCRIPT = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`;

const RELEASE_RECOVERY_LOCK_SCRIPT = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  return redis.call('DEL', KEYS[1])
`;

function withTimeout(promise, ms = redisOpTimeoutMs) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis operation timed out')), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function isRedisReady() {
  return Boolean(process.env.REDIS_URL && client.isReady);
}

async function connect() {
  if (!process.env.REDIS_URL) {
    console.warn('REDIS_URL not set; running with local in-memory coordinator.');
    return;
  }
  if (!client.isOpen) {
    try {
      await withTimeout(client.connect(), 4000);
    } catch (err) {
      console.warn('Redis unavailable at startup; falling back to local coordination until Redis reconnects:', err.message);
    }
  }
}

async function close() {
  if (client.isOpen) await client.quit();
}

async function getMaintenanceStatus() {
  if (isRedisReady()) {
    try {
      const rawStatus = await withTimeout(client.get(maintenanceKey));
      if (!rawStatus) return defaultMaintenance();
      return JSON.parse(rawStatus);
    } catch {
      // Fall through to local state
    }
  }
  return { ...localMaintenance };
}

async function setMaintenanceStatus(status) {
  localMaintenance = { ...status };
  if (isRedisReady()) {
    try {
      await withTimeout(client.set(maintenanceKey, JSON.stringify(status)));
    } catch {
      // Local state already updated
    }
  }
}

async function getSimulatedNodeDownAt(nodeId) {
  const key = String(nodeId);
  if (isRedisReady()) {
    try {
      return await withTimeout(client.hGet(simulatedNodesKey, key));
    } catch {
      // Fall through to local state
    }
  }
  return localSimulatedNodes.get(key) || null;
}

async function setSimulatedNodeDownAt(nodeId, downAt) {
  const key = String(nodeId);
  if (downAt) {
    if (!localSimulatedNodes.has(key)) localSimulatedNodes.set(key, downAt);
  } else {
    localSimulatedNodes.delete(key);
  }

  if (isRedisReady()) {
    try {
      if (downAt) {
        await withTimeout(client.hSetNX(simulatedNodesKey, key, downAt));
      } else {
        await withTimeout(client.hDel(simulatedNodesKey, key));
      }
    } catch {
      // Local state already updated
    }
  }
}

async function acquireProtectedRequest() {
  if (isRedisReady()) {
    try {
      const requestId = randomBytes(16).toString('hex');
      const admitted = await withTimeout(
        client.eval(ADMIT_REQUEST_SCRIPT, {
          keys: [maintenanceKey, activeRequestsKey],
          arguments: [String(Date.now()), requestId, String(requestLeaseMs)]
        })
      );
      if (Number(admitted) !== 1) return null;

      let released = false;
      const refreshTimer = setInterval(() => {
        if (!isRedisReady()) return;
        void withTimeout(
          client.eval(REFRESH_REQUEST_SCRIPT, {
            keys: [activeRequestsKey],
            arguments: [requestId, String(Date.now()), String(requestLeaseMs)]
          })
        ).catch(() => {});
      }, requestRefreshMs);
      refreshTimer.unref?.();

      return async () => {
        if (released) return;
        released = true;
        clearInterval(refreshTimer);
        if (isRedisReady()) {
          await withTimeout(client.zRem(activeRequestsKey, requestId)).catch(() => {});
        }
      };
    } catch {
      // Redis failed mid-call; degrade cleanly to local admission below
    }
  }

  if (localMaintenance.active) return null;
  localActiveRequests += 1;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    localActiveRequests = Math.max(0, localActiveRequests - 1);
  };
}

async function getActiveRequestCount() {
  if (isRedisReady()) {
    try {
      const count = await withTimeout(
        client.eval(ACTIVE_REQUEST_COUNT_SCRIPT, {
          keys: [activeRequestsKey],
          arguments: [String(Date.now())]
        })
      );
      return Number(count);
    } catch {
      // Fall through to local count
    }
  }
  return localActiveRequests;
}

async function acquireRecoveryLock() {
  if (isRedisReady()) {
    try {
      const token = randomBytes(24).toString('hex');
      const acquired = await withTimeout(
        client.set(recoveryLockKey, token, {
          NX: true,
          PX: recoveryLeaseMs
        })
      );
      if (!acquired) return null;

      let lost = false;
      const refreshTimer = setInterval(() => {
        if (!isRedisReady()) return;
        void withTimeout(
          client.eval(RENEW_RECOVERY_LOCK_SCRIPT, {
            keys: [recoveryLockKey],
            arguments: [token, String(recoveryLeaseMs)]
          })
        ).then((renewed) => {
          if (Number(renewed) !== 1) {
            lost = true;
            console.error('Recovery lock lease was lost.');
          }
        }).catch(() => {});
      }, recoveryRefreshMs);
      refreshTimer.unref?.();

      return {
        async assertOwned() {
          if (!isRedisReady()) return;
          if (lost || (await withTimeout(client.get(recoveryLockKey))) !== token) {
            lost = true;
            throw new Error('Recovery lock is no longer owned by this app instance.');
          }
        },
        async release() {
          clearInterval(refreshTimer);
          if (isRedisReady()) {
            await withTimeout(
              client.eval(RELEASE_RECOVERY_LOCK_SCRIPT, {
                keys: [recoveryLockKey],
                arguments: [token]
              })
            ).catch(() => {});
          }
        }
      };
    } catch {
      // Fall through to local lock
    }
  }

  if (localRecoveryLockToken) return null;
  const token = randomBytes(16).toString('hex');
  localRecoveryLockToken = token;
  return {
    async assertOwned() {
      if (localRecoveryLockToken !== token) {
        throw new Error('Local recovery lock is no longer owned.');
      }
    },
    async release() {
      if (localRecoveryLockToken === token) localRecoveryLockToken = null;
    }
  };
}

module.exports = {
  acquireProtectedRequest,
  acquireRecoveryLock,
  close,
  connect,
  getActiveRequestCount,
  getMaintenanceStatus,
  getSimulatedNodeDownAt,
  setMaintenanceStatus,
  setSimulatedNodeDownAt
};
