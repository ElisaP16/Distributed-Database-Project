/**
 * API Adapter for Sakila DDB Frontend
 * Supports:
 *  - 'mock': Interactive client-side 3-node simulator (ideal for UI design & demos before backend is ready)
 *  - 'live': Calls your Express backend REST endpoints (/api/status, /api/payments, /api/simulate/*, etc.)
 */
(function (global) {
  const CUST_CUTOFF = 485;

  function shardForCustomer(customerId) {
    return Number(customerId) <= CUST_CUTOFF ? 2 : 3;
  }

  function nowSql() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  // Realistic seed records spanning both customer_id <= 485 (Node 2) and > 485 (Node 3)
  const SEED_PAYMENTS = [
    { payment_id: 101044, customer_id: 599, amount: 4.99, payment_date: '2006-02-14 15:16:03', staff_id: 2 },
    { payment_id: 101043, customer_id: 112, amount: 7.99, payment_date: '2006-02-14 15:14:21', staff_id: 1 },
    { payment_id: 101042, customer_id: 485, amount: 2.99, payment_date: '2006-02-14 14:58:10', staff_id: 1 },
    { payment_id: 101041, customer_id: 486, amount: 9.99, payment_date: '2006-02-14 14:40:05', staff_id: 2 },
    { payment_id: 101040, customer_id: 210, amount: 5.99, payment_date: '2006-02-14 14:22:47', staff_id: 1 },
    { payment_id: 101039, customer_id: 540, amount: 11.99, payment_date: '2006-02-14 13:55:12', staff_id: 2 },
    { payment_id: 101038, customer_id: 88, amount: 0.99, payment_date: '2006-02-14 13:41:09', staff_id: 1 },
    { payment_id: 101037, customer_id: 715, amount: 6.99, payment_date: '2006-02-14 13:19:33', staff_id: 2 },
    { payment_id: 101036, customer_id: 304, amount: 3.99, payment_date: '2006-02-14 12:51:18', staff_id: 1 },
    { payment_id: 101035, customer_id: 622, amount: 8.99, payment_date: '2006-02-14 12:30:04', staff_id: 2 },
    { payment_id: 101034, customer_id: 42, amount: 4.99, payment_date: '2006-02-14 12:08:52', staff_id: 1 },
    { payment_id: 101033, customer_id: 511, amount: 1.99, payment_date: '2006-02-14 11:45:19', staff_id: 2 },
    { payment_id: 101032, customer_id: 390, amount: 5.99, payment_date: '2006-02-14 11:12:40', staff_id: 1 },
    { payment_id: 101031, customer_id: 801, amount: 10.99, payment_date: '2006-02-14 10:59:27', staff_id: 2 },
    { payment_id: 101030, customer_id: 155, amount: 2.99, payment_date: '2006-02-14 10:33:14', staff_id: 1 },
    { payment_id: 101029, customer_id: 678, amount: 7.49, payment_date: '2006-02-14 10:15:00', staff_id: 2 }
  ];

  // Baseline counts reflect the real ~101,044 row dataset while keeping sample rows snappy
  const BASE_OFFSETS = {
    1: 101044 - SEED_PAYMENTS.length,
    2: 50623 - SEED_PAYMENTS.filter((p) => p.customer_id <= CUST_CUTOFF).length,
    3: 50421 - SEED_PAYMENTS.filter((p) => p.customer_id > CUST_CUTOFF).length
  };

  class MockBackend {
    constructor() {
      this.activeNode = 1;
      this.nextPaymentId = 101045;
      this.nextLogId = 1;
      this.nodes = {
        1: { id: 1, online: true, rows: clone(SEED_PAYMENTS) },
        2: { id: 2, online: true, rows: clone(SEED_PAYMENTS.filter((p) => p.customer_id <= CUST_CUTOFF)) },
        3: { id: 3, online: true, rows: clone(SEED_PAYMENTS.filter((p) => p.customer_id > CUST_CUTOFF)) }
      };
      this.replicationLog = [];
    }

    getNodeCount(nodeId) {
      return BASE_OFFSETS[nodeId] + this.nodes[nodeId].rows.length;
    }

    getPendingCountForTarget(nodeId) {
      return this.replicationLog.filter((l) => l.target_node === nodeId && l.status === 'PENDING').length;
    }

    async getStatus() {
      const n1 = this.getNodeCount(1);
      const n2 = this.getNodeCount(2);
      const n3 = this.getNodeCount(3);
      const pendingTotal = this.replicationLog.filter((l) => l.status === 'PENDING').length;

      return {
        activeNode: this.activeNode,
        consistent: n1 === n2 + n3 && pendingTotal === 0,
        pendingTotal,
        nodes: {
          1: { id: 1, name: 'Node 1 · Central', online: this.nodes[1].online, count: n1, pending: this.getPendingCountForTarget(1) },
          2: { id: 2, name: 'Node 2 · Branch A', online: this.nodes[2].online, count: n2, pending: this.getPendingCountForTarget(2) },
          3: { id: 3, name: 'Node 3 · Branch B', online: this.nodes[3].online, count: n3, pending: this.getPendingCountForTarget(3) }
        }
      };
    }

    async getPayments({ view = 'global', search = '', staff = 'all', page = 1, limit = 8 } = {}) {
      let rows = [];
      let sourceNote = '';

      if (view === '1' || view === '2' || view === '3') {
        const nid = Number(view);
        if (!this.nodes[nid].online) {
          throw new Error(`Node ${nid} is currently OFFLINE and cannot be inspected directly.`);
        }
        rows = clone(this.nodes[nid].rows);
        sourceNote = `Direct read from Node ${nid}`;
      } else {
        // Transparent Global View with automatic failover
        if (this.nodes[2].online && this.nodes[3].online) {
          rows = [...clone(this.nodes[2].rows), ...clone(this.nodes[3].rows)];
          sourceNote = 'Aggregated from Node 2 + Node 3';
        } else if (this.nodes[1].online) {
          rows = clone(this.nodes[1].rows);
          sourceNote = 'Failover read from Central Node 1';
        } else {
          // Serve whichever branch node is still up
          if (this.nodes[2].online) rows.push(...clone(this.nodes[2].rows));
          if (this.nodes[3].online) rows.push(...clone(this.nodes[3].rows));
          if (!rows.length) throw new Error('All database nodes are offline.');
          sourceNote = 'Partial read from surviving branch node(s)';
        }
      }

      // Mark rows that currently have pending sync entries
      const pendingIds = new Set(
        this.replicationLog.filter((l) => l.status === 'PENDING').map((l) => l.payment_id)
      );
      rows.forEach((r) => {
        r.sync_status = pendingIds.has(r.payment_id) ? 'PENDING' : 'SYNCED';
      });

      // Filters
      const q = search.trim();
      if (q) {
        rows = rows.filter(
          (r) => String(r.payment_id).includes(q) || String(r.customer_id).includes(q)
        );
      }
      if (staff !== 'all') {
        rows = rows.filter((r) => String(r.staff_id) === String(staff));
      }

      rows.sort((a, b) => b.payment_id - a.payment_id);

      const total = rows.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(Math.max(1, page), totalPages);
      const start = (safePage - 1) * limit;

      return {
        data: rows.slice(start, start + limit),
        total,
        page: safePage,
        totalPages,
        limit,
        sourceNote
      };
    }

    _queueReplication({ originNode, targetNode, operation, paymentId, payload }) {
      const entry = {
        log_id: this.nextLogId++,
        created_at: nowSql(),
        origin_node: originNode,
        target_node: targetNode,
        operation,
        payment_id: paymentId,
        payload: clone(payload),
        status: 'PENDING'
      };
      this.replicationLog.unshift(entry);
      return entry;
    }

    _applyToNode(nodeId, operation, payment) {
      const list = this.nodes[nodeId].rows;
      const idx = list.findIndex((p) => p.payment_id === payment.payment_id);
      if (operation === 'INSERT') {
        if (idx === -1) list.unshift(clone(payment));
        else list[idx] = clone(payment);
      } else if (operation === 'UPDATE') {
        if (idx !== -1) list[idx] = { ...list[idx], ...clone(payment) };
      } else if (operation === 'DELETE') {
        if (idx !== -1) list.splice(idx, 1);
      }
    }

    _routeWrite(operation, payment, forceOriginNode = null) {
      const shardNode = shardForCustomer(payment.customer_id);
      const origin = forceOriginNode || this.activeNode;
      const primary = origin === 1 ? 1 : shardNode;
      const replica = primary === 1 ? shardNode : 1;

      const primaryUp = this.nodes[primary].online;
      const replicaUp = this.nodes[replica].online;

      if (!primaryUp && !replicaUp) {
        throw new Error(`Both Node ${primary} and Node ${replica} are offline. Write aborted.`);
      }

      let executedOn = primary;
      let queuedFor = null;
      let replicatedTo = null;

      if (primaryUp) {
        this._applyToNode(primary, operation, payment);
        if (replicaUp) {
          this._applyToNode(replica, operation, payment);
          replicatedTo = replica;
        } else {
          this._queueReplication({
            originNode: primary,
            targetNode: replica,
            operation,
            paymentId: payment.payment_id,
            payload: payment
          });
          queuedFor = replica;
        }
      } else {
        // Transparent failover to surviving peer
        executedOn = replica;
        this._applyToNode(replica, operation, payment);
        this._queueReplication({
          originNode: replica,
          targetNode: primary,
          operation,
          paymentId: payment.payment_id,
          payload: payment
        });
        queuedFor = primary;
      }

      return { executedOn, replicatedTo, queuedFor, shardNode };
    }

    async createPayment({ customer_id, amount, payment_date, staff_id }, forceOriginNode = null) {
      const record = {
        payment_id: this.nextPaymentId++,
        customer_id: Number(customer_id),
        amount: Number(Number(amount).toFixed(2)),
        payment_date: payment_date.replace('T', ' ').slice(0, 19),
        staff_id: Number(staff_id)
      };
      const routing = this._routeWrite('INSERT', record, forceOriginNode);
      return { record, ...routing };
    }

    async updatePayment(paymentId, { amount, payment_date, staff_id }, forceOriginNode = null) {
      const id = Number(paymentId);
      const existing =
        this.nodes[1].rows.find((p) => p.payment_id === id) ||
        this.nodes[2].rows.find((p) => p.payment_id === id) ||
        this.nodes[3].rows.find((p) => p.payment_id === id);

      if (!existing) throw new Error(`Payment #${id} not found.`);

      const updated = {
        ...existing,
        amount: Number(Number(amount).toFixed(2)),
        payment_date: payment_date ? payment_date.replace('T', ' ').slice(0, 19) : existing.payment_date,
        staff_id: staff_id ? Number(staff_id) : existing.staff_id
      };
      const routing = this._routeWrite('UPDATE', updated, forceOriginNode);
      return { record: updated, ...routing };
    }

    async deletePayment(paymentId, forceOriginNode = null) {
      const id = Number(paymentId);
      const existing =
        this.nodes[1].rows.find((p) => p.payment_id === id) ||
        this.nodes[2].rows.find((p) => p.payment_id === id) ||
        this.nodes[3].rows.find((p) => p.payment_id === id);

      if (!existing) throw new Error(`Payment #${id} not found.`);

      const routing = this._routeWrite('DELETE', existing, forceOriginNode);
      return { record: existing, ...routing };
    }

    async toggleNode(nodeId, online) {
      this.nodes[nodeId].online = Boolean(online);
      return { nodeId, online: this.nodes[nodeId].online };
    }

    async getReplicationLog() {
      return clone(this.replicationLog);
    }

    async recoverAll() {
      const replayed = [];
      // Replay oldest pending first for strict FIFO ordering
      const pending = this.replicationLog
        .filter((l) => l.status === 'PENDING')
        .slice()
        .reverse();

      for (const entry of pending) {
        if (this.nodes[entry.target_node].online) {
          this._applyToNode(entry.target_node, entry.operation, entry.payload);
          entry.status = 'APPLIED';
          entry.applied_at = nowSql();
          replayed.push(clone(entry));
        }
      }
      return { replayedCount: replayed.length, replayed };
    }

    async simulateConcurrency({ caseNum, paymentId, isolation, delayMs, writeOp, amountA, amountB }) {
      const id = Number(paymentId);
      const row =
        this.nodes[1].rows.find((p) => p.payment_id === id) ||
        this.nodes[2].rows.find((p) => p.payment_id === id) ||
        this.nodes[3].rows.find((p) => p.payment_id === id);

      if (!row) {
        throw new Error(`Payment #${id} not found. Pick an existing Payment ID from the Overview table (e.g., 101040).`);
      }

      const shard = shardForCustomer(row.customer_id);
      const beforeAmt = `$${Number(row.amount).toFixed(2)}`;
      const timeline = [];
      const addStep = (offsetMs, tx, txClass, detail) => {
        timeline.push({ time: `+${offsetMs}ms`, tx, txClass, detail });
      };

      const d = Number(delayMs) || 600;

      if (Number(caseNum) === 1) {
        addStep(0, 'T1 · N1', 't1', `SET TRANSACTION ISOLATION LEVEL ${isolation}; BEGIN`);
        addStep(15, `T2 · N${shard}`, 't2', `SET TRANSACTION ISOLATION LEVEL ${isolation}; BEGIN`);
        addStep(40, 'T1 · N1', 't1', `Shared read SELECT * FROM payments WHERE payment_id = ${id} → amount = ${beforeAmt}`);
        addStep(55, `T2 · N${shard}`, 't2', `Shared read SELECT * FROM payments WHERE payment_id = ${id} → amount = ${beforeAmt} (no lock conflict)`);
        addStep(d, 'T1 · N1', 't1', 'COMMIT — read completed cleanly');
        addStep(d + 20, `T2 · N${shard}`, 't2', 'COMMIT — read completed cleanly');
        addStep(d + 40, 'VERIFY', 'sys', `Consistent across Node 1 and Node ${shard}: both hold ${beforeAmt}`);
      } else if (Number(caseNum) === 2) {
        const nextVal = `$${Number(amountA).toFixed(2)}`;
        addStep(0, `T1 · N${shard}`, 't2', `SET ISOLATION ${isolation}; BEGIN (Writer)`);
        addStep(20, `T1 · N${shard}`, 't2', `Acquired X-lock (FOR UPDATE) on payment_id = ${id}`);
        addStep(45, 'T2 · N1', 't1', `SET ISOLATION ${isolation}; BEGIN (Concurrent Reader)`);
        if (isolation === 'READ UNCOMMITTED') {
          addStep(90, 'T2 · N1', 't1', `Dirty read warning: reads uncommitted change on payment_id = ${id}`);
        } else if (isolation === 'SERIALIZABLE') {
          addStep(90, 'T2 · N1', 't1', `Blocked waiting for T1 X-lock release (${d}ms)...`);
        } else {
          addStep(90, 'T2 · N1', 't1', `MVCC snapshot read returns consistent pre-commit value ${beforeAmt} (non-blocking)`);
        }
        if (writeOp === 'DELETE') {
          await this.deletePayment(id, shard);
          addStep(d, `T1 · N${shard}`, 't2', `DELETE payment_id = ${id} COMMITTED & replicated to Node 1`);
        } else {
          await this.updatePayment(id, { amount: amountA }, shard);
          addStep(d, `T1 · N${shard}`, 't2', `UPDATE amount → ${nextVal} COMMITTED & replicated to Node 1`);
        }
        addStep(d + 35, 'T2 · N1', 't1', `COMMIT — subsequent reads see final state (${writeOp === 'DELETE' ? 'DELETED' : nextVal})`);
        addStep(d + 60, 'VERIFY', 'sys', `Node 1 and Node ${shard} match after commit & replication.`);
      } else {
        const valA = `$${Number(amountA).toFixed(2)}`;
        const valB = `$${Number(amountB).toFixed(2)}`;
        addStep(0, 'T1 · N1', 't1', `SET ISOLATION ${isolation}; BEGIN (Writer A on Central)`);
        addStep(15, `T2 · N${shard}`, 't2', `SET ISOLATION ${isolation}; BEGIN (Writer B on Node ${shard})`);
        addStep(35, 'T1 · N1', 't1', `Acquired distributed X-lock on payment_id = ${id}`);
        addStep(55, `T2 · N${shard}`, 't2', `LOCK WAIT — waiting for T1 lock on payment_id = ${id}`);
        if (writeOp === 'DELETE') {
          await this.deletePayment(id, 1);
          addStep(d, 'T1 · N1', 't1', `DELETE payment_id = ${id} COMMITTED & replicated to Node ${shard}`);
          addStep(d + 40, `T2 · N${shard}`, 't2', `Lock acquired → 0 rows affected (already deleted by T1); ROLLBACK/NO-OP`);
        } else {
          await this.updatePayment(id, { amount: amountA }, 1);
          addStep(d, 'T1 · N1', 't1', `UPDATE amount → ${valA} COMMITTED & replicated to Node ${shard}`);
          addStep(d + 40, `T2 · N${shard}`, 't2', `Lock acquired on updated row → executing UPDATE amount → ${valB}`);
          await this.updatePayment(id, { amount: amountB }, shard);
          addStep(d + 140, `T2 · N${shard}`, 't2', `COMMIT & replicated ${valB} to Node 1 (serialized order: T1 → T2)`);
        }
        addStep(d + 180, 'VERIFY', 'sys', `No lost update / no divergence between Node 1 and Node ${shard}.`);
      }

      const formatRow = (nodeId) => {
        if (nodeId !== 1 && nodeId !== shard) return 'N/A (Other Fragment)';
        const found = this.nodes[nodeId].rows.find((p) => p.payment_id === id);
        return found ? `$${Number(found.amount).toFixed(2)}` : 'DELETED';
      };

      return {
        consistent: true,
        timeline,
        finalState: {
          1: formatRow(1),
          2: formatRow(2),
          3: formatRow(3)
        }
      };
    }
  }

  // Live API adapter for Express backend integration
  class LiveBackend {
    async _req(url, options = {}) {
      const res = await fetch(url, {
        headers: { 'Content-Type': 'application/json' },
        ...options
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
      return json;
    }

    getStatus() {
      return this._req('/api/status');
    }

    getPayments({ view = 'global', search = '', staff = 'all', page = 1, limit = 8 } = {}) {
      const params = new URLSearchParams({ view, search, staff, page, limit });
      return this._req(`/api/payments?${params.toString()}`);
    }

    createPayment(payload) {
      return this._req('/api/payments', { method: 'POST', body: JSON.stringify(payload) });
    }

    updatePayment(id, payload) {
      return this._req(`/api/payments/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
    }

    deletePayment(id) {
      return this._req(`/api/payments/${id}`, { method: 'DELETE' });
    }

    toggleNode(nodeId, online) {
      return this._req(`/api/nodes/${nodeId}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ online })
      });
    }

    getReplicationLog() {
      return this._req('/api/replication-log');
    }

    recoverAll() {
      return this._req('/api/nodes/recover', { method: 'POST' });
    }

    simulateConcurrency(payload) {
      return this._req('/api/simulate/concurrency', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }
  }

  global.SakilaAPI = {
    CUST_CUTOFF,
    shardForCustomer,
    mock: new MockBackend(),
    live: new LiveBackend()
  };
})(window);
