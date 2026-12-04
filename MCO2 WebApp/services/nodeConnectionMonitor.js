'use strict';

const NODE_IDS = [1, 2, 3];

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

class NodeConnectionMonitor {
  constructor(poolManager, options = {}) {
    this.poolManager = poolManager;
    this.intervalMs = positiveInteger(
      options.intervalMs ?? process.env.NODE_HEALTH_CHECK_INTERVAL_MS,
      5000
    );
    this.timeoutMs = positiveInteger(
      options.timeoutMs ?? process.env.NODE_HEALTH_CHECK_TIMEOUT_MS,
      3000
    );
    this.timer = null;
    this.inFlight = null;
    this.onlineListeners = new Set();
    this.status = Object.fromEntries(NODE_IDS.map((nodeId) => [nodeId, {
      nodeId,
      online: null,
      lastCheckedAt: null,
      latencyMs: null,
      lastError: null,
      downSince: null
    }]));
  }

  async checkNode(nodeId) {
    const node = this.status[nodeId];
    if (!node) throw new RangeError(`Unknown node ID: ${nodeId}`);

    const wasOnline = node.online;
    const startedAt = Date.now();
    try {
      const pool = this.poolManager.getPool(`pool${nodeId}`);
      if (!pool) throw new Error(`Connection pool for node ${nodeId} is not initialized.`);
      await pool.promise().query({ sql: 'SELECT 1', timeout: this.timeoutMs });
      node.online = true;
      node.lastError = null;
      node.downSince = null;
    } catch (error) {
      if (node.online !== false) node.downSince = new Date().toISOString();
      node.online = false;
      node.lastError = error.message;
    } finally {
      node.latencyMs = Date.now() - startedAt;
      node.lastCheckedAt = new Date().toISOString();
    }

    if (node.online && wasOnline === false) {
      for (const listener of this.onlineListeners) {
        Promise.resolve()
          .then(() => listener({ nodeId, recovered: true }))
          .catch((error) => console.error(`Node ${nodeId} recovery listener failed:`, error));
      }
    }

    return node.online;
  }

  onNodeOnline(listener) {
    this.onlineListeners.add(listener);
    return () => this.onlineListeners.delete(listener);
  }

  checkAll() {
    if (this.inFlight) return this.inFlight;

    this.inFlight = Promise.all(NODE_IDS.map((nodeId) => this.checkNode(nodeId)))
      .then(() => this.getStatus())
      .finally(() => {
        this.inFlight = null;
      });

    return this.inFlight;
  }

  async isOnline(nodeId) {
    const node = this.status[nodeId];
    if (!node) throw new RangeError(`Unknown node ID: ${nodeId}`);

    if (this.inFlight) await this.inFlight;
    if (node.lastCheckedAt === null) await this.checkNode(nodeId);
    return node.online === true;
  }

  getStatus() {
    return {
      intervalMs: this.intervalMs,
      nodes: NODE_IDS.map((nodeId) => ({ ...this.status[nodeId] }))
    };
  }

  getDownSince(nodeId) {
    const node = this.status[nodeId];
    if (!node) throw new RangeError(`Unknown node ID: ${nodeId}`);
    return node.online === false ? node.downSince : null;
  }

  start() {
    if (this.timer) return;

    void this.checkAll();
    this.timer = setInterval(() => {
      void this.checkAll();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

const connectionPool = require('../config/connectionPool');
const nodeConnectionMonitor = new NodeConnectionMonitor(connectionPool);

module.exports = { NodeConnectionMonitor, nodeConnectionMonitor };