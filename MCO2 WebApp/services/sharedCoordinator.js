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

const client = createClient(process.env.REDIS_URL ? { url: process.env.REDIS_URL } : {});
client.on('error', (error) => console.error('Redis coordinator error:', error));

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

async function connect() {
  if (!process.env.REDIS_URL) {
    throw new Error('REDIS_URL is required for shared application coordination.');
  }
  if (!client.isOpen) await client.connect();
}

async function close() {
  if (client.isOpen) await client.quit();
}

async function getMaintenanceStatus() {
  const rawStatus = await client.get(maintenanceKey);
  if (!rawStatus) {
    return {
      active: false,
      message: null,
      startedAt: null,
      completedAt: null,
      error: null
    };
  }
  return JSON.parse(rawStatus);
}

async function setMaintenanceStatus(status) {
  await client.set(maintenanceKey, JSON.stringify(status));
}

async function getSimulatedNodeDownAt(nodeId) {
  return client.hGet(simulatedNodesKey, String(nodeId));
}

async function setSimulatedNodeDownAt(nodeId, downAt) {
  if (downAt) {
    await client.hSetNX(simulatedNodesKey, String(nodeId), downAt);
  } else {
    await client.hDel(simulatedNodesKey, String(nodeId));
  }
}

async function acquireProtectedRequest() {
  const requestId = randomBytes(16).toString('hex');
  const admitted = await client.eval(ADMIT_REQUEST_SCRIPT, {
    keys: [maintenanceKey, activeRequestsKey],
    arguments: [String(Date.now()), requestId, String(requestLeaseMs)]
  });
  if (Number(admitted) !== 1) return null;

  let released = false;
  const refreshTimer = setInterval(() => {
    void client.eval(REFRESH_REQUEST_SCRIPT, {
      keys: [activeRequestsKey],
      arguments: [requestId, String(Date.now()), String(requestLeaseMs)]
    }).then((refreshed) => {
      if (!released && Number(refreshed) !== 1) {
        console.error('Shared request lease expired before the request completed.');
      }
    }).catch((error) => {
      console.error('Failed to refresh shared request lease:', error);
    });
  }, requestRefreshMs);
  refreshTimer.unref?.();

  return async () => {
    if (released) return;
    released = true;
    clearInterval(refreshTimer);
    await client.zRem(activeRequestsKey, requestId);
  };
}

async function getActiveRequestCount() {
  const count = await client.eval(ACTIVE_REQUEST_COUNT_SCRIPT, {
    keys: [activeRequestsKey],
    arguments: [String(Date.now())]
  });
  return Number(count);
}

async function acquireRecoveryLock() {
  const token = randomBytes(24).toString('hex');
  const acquired = await client.set(recoveryLockKey, token, {
    NX: true,
    PX: recoveryLeaseMs
  });
  if (!acquired) return null;

  let lost = false;
  const refreshTimer = setInterval(() => {
    void client.eval(RENEW_RECOVERY_LOCK_SCRIPT, {
      keys: [recoveryLockKey],
      arguments: [token, String(recoveryLeaseMs)]
    }).then((renewed) => {
      if (Number(renewed) !== 1) {
        lost = true;
        console.error('Recovery lock lease was lost.');
      }
    }).catch((error) => {
      lost = true;
      console.error('Failed to refresh recovery lock lease:', error);
    });
  }, recoveryRefreshMs);
  refreshTimer.unref?.();

  return {
    async assertOwned() {
      if (lost || (await client.get(recoveryLockKey)) !== token) {
        lost = true;
        throw new Error('Recovery lock is no longer owned by this app instance.');
      }
    },
    async release() {
      clearInterval(refreshTimer);
      await client.eval(RELEASE_RECOVERY_LOCK_SCRIPT, {
        keys: [recoveryLockKey],
        arguments: [token]
      });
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
