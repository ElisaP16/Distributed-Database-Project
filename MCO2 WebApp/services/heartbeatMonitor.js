'use strict';

const os = require('node:os');

/**
 * Lightweight peer heartbeat monitor for one application node.
 * Each node runs its own instance; no separate monitor deployment is needed.
 * Node.js 18+ is required for the built-in fetch/AbortSignal.timeout APIs.
 */
function normalizeNodeId(value) {
  const text = String(value).trim().toUpperCase();
  if (/^[1-3]$/.test(text)) return `NODE${text}`;
  if (/^NODE[1-3]$/.test(text)) return text;
  throw new Error(`Invalid NODE_ID: ${value}. Use 1, 2, 3, NODE1, NODE2, or NODE3.`);
}

class HeartbeatMonitor {
  constructor(options = {}) {
    this.nodeId = normalizeNodeId(options.nodeId || process.env.NODE_ID || 'NODE1');
    this.intervalMs = Number(options.intervalMs || process.env.HEARTBEAT_INTERVAL_MS || 5000);
    this.timeoutMs = Number(options.timeoutMs || process.env.HEARTBEAT_TIMEOUT_MS || 2500);
    this.failureThreshold = Number(options.failureThreshold || process.env.HEARTBEAT_FAILURE_THRESHOLD || 2);
    this.nodes = (options.nodes || this.readNodesFromEnvironment()).map(node => ({
      ...node,
      id: normalizeNodeId(node.id)
    }));
    this.timer = null;
    this.inFlight = false;
    this.startedAt = new Date().toISOString();
    this.status = Object.fromEntries(this.nodes.map(node => [node.id, {
      nodeId: node.id,
      url: node.url,
      state: 'UNKNOWN',
      reachable: false,
      consecutiveFailures: 0,
      latencyMs: null,
      lastCheckedAt: null,
      lastSeenAt: null,
      lastError: null
    }]));
  }

  readNodesFromEnvironment() {
    return ['NODE1', 'NODE2', 'NODE3']
      .map(id => ({ id, url: process.env[`${id}_BASE_URL`] }))
      .filter(node => Boolean(node.url));
  }

  async checkNode(node) {
    const current = this.status[node.id];
    const started = Date.now();
    try {
      const response = await fetch(`${node.url.replace(/\/$/, '')}/api/monitoring/heartbeat`, {
        method: 'GET',
        headers: { 'accept': 'application/json', 'x-heartbeat-source': this.nodeId },
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (body.ok !== true) throw new Error('Heartbeat response did not confirm ok=true');
      current.reachable = true;
      current.state = 'UP';
      current.consecutiveFailures = 0;
      current.latencyMs = Date.now() - started;
      current.lastSeenAt = new Date().toISOString();
      current.lastError = null;
    } catch (error) {
      current.reachable = false;
      current.consecutiveFailures += 1;
      current.state = current.consecutiveFailures >= this.failureThreshold ? 'DOWN' : 'DEGRADED';
      current.latencyMs = null;
      current.lastError = error.message;
    } finally {
      current.lastCheckedAt = new Date().toISOString();
    }
  }

  async checkAll() {
    if (this.inFlight) return this.getStatus();
    this.inFlight = true;
    try {
      await Promise.all(this.nodes.filter(n => n.id !== this.nodeId).map(n => this.checkNode(n)));
    } finally {
      this.inFlight = false;
    }
    return this.getStatus();
  }

  start() {
    if (this.timer) return;
    void this.checkAll();
    this.timer = setInterval(() => void this.checkAll(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getStatus() {
    const peers = Object.values(this.status);
    return {
      nodeId: this.nodeId,
      hostname: os.hostname(),
      startedAt: this.startedAt,
      intervalMs: this.intervalMs,
      checkedAt: new Date().toISOString(),
      summary: {
        totalPeers: peers.length,
        up: peers.filter(p => p.state === 'UP').length,
        degraded: peers.filter(p => p.state === 'DEGRADED').length,
        down: peers.filter(p => p.state === 'DOWN').length,
        unknown: peers.filter(p => p.state === 'UNKNOWN').length
      },
      peers
    };
  }
}

module.exports = { HeartbeatMonitor };
