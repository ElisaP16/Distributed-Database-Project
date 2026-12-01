/**
 * API Adapter for Sakila DDB Frontend
 * - 'mock': Client-side 100-row sample simulator
 * - 'live': Connects to the hosted server's Express API (server decides node routing)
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

  // Generate 120 deterministic mock rows so the first page displays 100 rows cleanly
  function buildSeedPayments(count = 120) {
    const rows = [];
    const baseTime = new Date('2006-02-14T15:16:03').getTime();
    const amounts = [0.99, 1.99, 2.99, 3.99, 4.99, 5.99, 6.99, 7.99, 8.99, 9.99, 10.99, 11.99];
    const pad = (n) => String(n).padStart(2, '0');

    for (let i = 0; i < count; i++) {
      const paymentId = 101044 - i;
      const customerId = ((i * 73 + 112) % 900) + 1;
      const amount = amounts[i % amounts.length];
      const staffId = (i % 2) + 1;
      const d = new Date(baseTime - i * 19 * 60 * 1000);
      const paymentDate = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

      rows.push({
        payment_id: paymentId,
        customer_id: customerId,
        amount,
        payment_date: paymentDate,
        staff_id: staffId
      });
    }
    return rows;
  }

  const SEED_PAYMENTS = buildSeedPayments(120);

  const BASE_OFFSETS = {
    1: 101044 - SEED_PAYMENTS.length,
    2: 50623 - SEED_PAYMENTS.filter((p) => p.customer_id <= CUST_CUTOFF).length,
    3: 50421 - SEED_PAYMENTS.filter((p) => p.customer_id > CUST_CUTOFF).length
  };

  class MockBackend {
    constructor() {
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

    async getStatus() {
      const n1 = this.getNodeCount(1);
      const n2 = this.getNodeCount(2);
      const n3 = this.getNodeCount(3);
      const pendingTotal = this.replicationLog.filter((l) => l.status === 'PENDING').length;

      return {
        consistent: n1 === n2 + n3 && pendingTotal === 0,
        pendingTotal,
        totalRows: n1
      };
    }

    async getPayments({ search = '', staff = 'all', page = 1, limit = 100 } = {}) {
      let rows = [];
      if (this.nodes[1].online) {
        rows = clone(this.nodes[1].rows);
      } else {
        if (this.nodes[2].online) rows.push(...clone(this.nodes[2].rows));
        if (this.nodes[3].online) rows.push(...clone(this.nodes[3].rows));
        if (!rows.length) throw new Error('Database nodes are currently unreachable.');
      }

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
        limit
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

    _routeWrite(operation, payment, forceOriginNode = 1) {
      const shardNode = shardForCustomer(payment.customer_id);
      const primary = forceOriginNode === 1 ? 1 : shardNode;
      const replica = primary === 1 ? shardNode : 1;

      const primaryUp = this.nodes[primary].online;
      const replicaUp = this.nodes[replica].online;

      if (!primaryUp && !replicaUp) {
        throw new Error('Target nodes are offline. Write aborted.');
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

      return { executedOn, replicatedTo, queuedFor };
    }

    async createPayment({ customer_id, amount, payment_date, staff_id }, forceOriginNode = 1) {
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

    async updatePayment(paymentId, { amount, payment_date, staff_id }, forceOriginNode = 1) {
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

    async deletePayment(paymentId, forceOriginNode = 1) {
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

      if (!row) throw new Error(`Payment #${id} not found.`);

      const shard = shardForCustomer(row.customer_id);
      const beforeAmt = `$${Number(row.amount).toFixed(2)}`;
      const timeline = [];
      const addStep = (offsetMs, tx, txClass, detail) => {
        timeline.push({ time: `+${offsetMs}ms`, tx, txClass, detail });
      };

      const d = Number(delayMs) || 600;

      if (Number(caseNum) === 1) {
        addStep(0, 'T1 · N1', 't1', `SET ISOLATION ${isolation}; BEGIN`);
        addStep(15, `T2 · N${shard}`, 't2', `SET ISOLATION ${isolation}; BEGIN`);
        addStep(40, 'T1 · N1', 't1', `SELECT payment_id = ${id} → ${beforeAmt}`);
        addStep(55, `T2 · N${shard}`, 't2', `SELECT payment_id = ${id} → ${beforeAmt}`);
        addStep(d, 'T1 · N1', 't1', 'COMMIT');
        addStep(d + 20, `T2 · N${shard}`, 't2', 'COMMIT');
        addStep(d + 40, 'VERIFY', 'sys', `Consistent across Node 1 and Node ${shard}: ${beforeAmt}`);
      } else if (Number(caseNum) === 2) {
        const nextVal = `$${Number(amountA).toFixed(2)}`;
        addStep(0, `T1 · N${shard}`, 't2', `SET ISOLATION ${isolation}; BEGIN (Writer)`);
        addStep(20, `T1 · N${shard}`, 't2', `Acquired X-lock on payment_id = ${id}`);
        addStep(45, 'T2 · N1', 't1', `SET ISOLATION ${isolation}; BEGIN (Reader)`);
        if (isolation === 'READ UNCOMMITTED') {
          addStep(90, 'T2 · N1', 't1', `Dirty read on payment_id = ${id}`);
        } else if (isolation === 'SERIALIZABLE') {
          addStep(90, 'T2 · N1', 't1', `Waiting for T1 lock (${d}ms)...`);
        } else {
          addStep(90, 'T2 · N1', 't1', `MVCC snapshot read returns ${beforeAmt}`);
        }
        if (writeOp === 'DELETE') {
          await this.deletePayment(id, shard);
          addStep(d, `T1 · N${shard}`, 't2', `DELETE #${id} COMMITTED & replicated to Node 1`);
        } else {
          await this.updatePayment(id, { amount: amountA }, shard);
          addStep(d, `T1 · N${shard}`, 't2', `UPDATE → ${nextVal} COMMITTED & replicated to Node 1`);
        }
        addStep(d + 35, 'T2 · N1', 't1', 'COMMIT');
        addStep(d + 60, 'VERIFY', 'sys', `Node 1 and Node ${shard} match.`);
      } else {
        const valA = `$${Number(amountA).toFixed(2)}`;
        const valB = `$${Number(amountB).toFixed(2)}`;
        addStep(0, 'T1 · N1', 't1', `SET ISOLATION ${isolation}; BEGIN (Writer A)`);
        addStep(15, `T2 · N${shard}`, 't2', `SET ISOLATION ${isolation}; BEGIN (Writer B)`);
        addStep(35, 'T1 · N1', 't1', `Acquired X-lock on payment_id = ${id}`);
        addStep(55, `T2 · N${shard}`, 't2', `LOCK WAIT on payment_id = ${id}`);
        if (writeOp === 'DELETE') {
          await this.deletePayment(id, 1);
          addStep(d, 'T1 · N1', 't1', `DELETE #${id} COMMITTED & replicated to Node ${shard}`);
          addStep(d + 40, `T2 · N${shard}`, 't2', '0 rows affected (already deleted); NO-OP');
        } else {
          await this.updatePayment(id, { amount: amountA }, 1);
          addStep(d, 'T1 · N1', 't1', `UPDATE → ${valA} COMMITTED & replicated to Node ${shard}`);
          addStep(d + 40, `T2 · N${shard}`, 't2', `Lock acquired → UPDATE → ${valB}`);
          await this.updatePayment(id, { amount: amountB }, shard);
          addStep(d + 140, `T2 · N${shard}`, 't2', `COMMIT & replicated ${valB} to Node 1`);
        }
        addStep(d + 180, 'VERIFY', 'sys', `Consistent across Node 1 and Node ${shard}.`);
      }

      const formatRow = (nodeId) => {
        if (nodeId !== 1 && nodeId !== shard) return 'N/A';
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

    async getPayments({ search = '', staff = 'all', page = 1, limit = 100 } = {}) {
      const response = await this._req('/api/payments');
      let rows = response.data;
      const query = search.trim();

      if (query) {
        rows = rows.filter(
          (row) => String(row.payment_id).includes(query) || String(row.customer_id).includes(query)
        );
      }
      if (staff !== 'all') {
        rows = rows.filter((row) => String(row.staff_id) === String(staff));
      }

      rows.sort((a, b) => b.payment_id - a.payment_id);
      const total = rows.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(Math.max(1, Number(page)), totalPages);

      return {
        data: rows.slice((safePage - 1) * limit, safePage * limit),
        total,
        page: safePage,
        totalPages,
        limit
      };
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
