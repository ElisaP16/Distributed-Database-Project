const express = require('express');
const router = express.Router();
const connectionPool = require('../config/connectionPool');

const CUST_CUTOFF = 485;
const HOST_NODE_ID = Number(process.env.NODE_ID) || 1;

// Simulated node availability flags (for Step 4 crash/recovery demos)
const nodeOnline = {
  1: true,
  2: true,
  3: true
};

const VALID_ISOLATIONS = new Set([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE'
]);

function shardForCustomer(customerId) {
  return Number(customerId) <= CUST_CUTOFF ? 2 : 3;
}

function getPool(nodeId) {
  return connectionPool.getPool(`pool${nodeId}`).promise();
}

function formatDate(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.replace('T', ' ').slice(0, 19);
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function normalizePayment(row) {
  return {
    payment_id: Number(row.payment_id),
    customer_id: Number(row.customer_id),
    amount: Number(row.amount),
    payment_date: formatDate(row.payment_date),
    staff_id: Number(row.staff_id)
  };
}

// Ensure replication_log table exists on a given node
async function ensureReplicationLogTable(nodeId) {
  const pool = getPool(nodeId);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS replication_log (
      log_id       INT          NOT NULL AUTO_INCREMENT,
      origin_node  TINYINT      NOT NULL,
      target_node  TINYINT      NOT NULL,
      operation    VARCHAR(16)  NOT NULL,
      payment_id   INT          NOT NULL,
      customer_id  INT          NOT NULL,
      amount       DECIMAL(5,2) NULL,
      payment_date DATETIME     NULL,
      staff_id     INT          NULL,
      status       VARCHAR(16)  NOT NULL DEFAULT 'PENDING',
      created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      applied_at   DATETIME     NULL,
      PRIMARY KEY (log_id),
      KEY idx_status_target (status, target_node)
    ) ENGINE = InnoDB;
  `);
}

let logTablesInitialized = false;
async function initLogTables() {
  if (logTablesInitialized) return;
  for (const nid of [1, 2, 3]) {
    try {
      await ensureReplicationLogTable(nid);
    } catch (err) {
      console.warn(`Could not initialize replication_log on Node ${nid}:`, err.message);
    }
  }
  logTablesInitialized = true;
}

async function isNodeReachable(nodeId) {
  if (!nodeOnline[nodeId]) return false;
  try {
    await getPool(nodeId).query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

async function queueReplication(originNode, targetNode, operation, payment) {
  await initLogTables();
  const [res] = await getPool(originNode).query(
    `INSERT INTO replication_log
      (origin_node, target_node, operation, payment_id, customer_id, amount, payment_date, staff_id, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
    [
      originNode,
      targetNode,
      operation,
      payment.payment_id,
      payment.customer_id,
      payment.amount ?? null,
      payment.payment_date ? formatDate(payment.payment_date) : null,
      payment.staff_id ?? null
    ]
  );
  return res.insertId;
}

async function applyOpToNode(nodeId, operation, payment, isolation = 'REPEATABLE READ') {
  const conn = await getPool(nodeId).getConnection();
  try {
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
    await conn.beginTransaction();

    let insertId = payment.payment_id || null;

    if (operation === 'INSERT') {
      if (payment.payment_id) {
        await conn.query(
          `INSERT INTO payments (payment_id, customer_id, amount, payment_date, staff_id)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE amount = VALUES(amount), payment_date = VALUES(payment_date), staff_id = VALUES(staff_id)`,
          [
            payment.payment_id,
            payment.customer_id,
            payment.amount,
            formatDate(payment.payment_date),
            payment.staff_id
          ]
        );
      } else {
        const [res] = await conn.query(
          `INSERT INTO payments (customer_id, amount, payment_date, staff_id)
           VALUES (?, ?, ?, ?)`,
          [payment.customer_id, payment.amount, formatDate(payment.payment_date), payment.staff_id]
        );
        insertId = res.insertId;
      }
    } else if (operation === 'UPDATE') {
      await conn.query(
        `UPDATE payments SET amount = ?, payment_date = ?, staff_id = ? WHERE payment_id = ?`,
        [payment.amount, formatDate(payment.payment_date), payment.staff_id, payment.payment_id]
      );
    } else if (operation === 'DELETE') {
      await conn.query(`DELETE FROM payments WHERE payment_id = ?`, [payment.payment_id]);
    }

    await conn.commit();
    return insertId;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function findPaymentAnyNode(paymentId) {
  for (const nid of [1, 2, 3]) {
    if (!(await isNodeReachable(nid))) continue;
    const [rows] = await getPool(nid).query(
      'SELECT payment_id, customer_id, amount, payment_date, staff_id FROM payments WHERE payment_id = ?',
      [paymentId]
    );
    if (rows.length) return normalizePayment(rows[0]);
  }
  return null;
}

async function executeDistributedWrite(operation, payment, preferredOrigin = HOST_NODE_ID) {
  const shardNode = shardForCustomer(payment.customer_id);
  const primary = preferredOrigin === 1 ? 1 : shardNode;
  const replica = primary === 1 ? shardNode : 1;

  const primaryUp = await isNodeReachable(primary);
  const replicaUp = await isNodeReachable(replica);

  if (!primaryUp && !replicaUp) {
    throw new Error(`Both Node ${primary} and Node ${replica} are offline. Write aborted.`);
  }

  let executedOn = primary;
  let replicatedTo = null;
  let queuedFor = null;
  let finalPayment = { ...payment };

  if (primaryUp) {
    const assignedId = await applyOpToNode(primary, operation, finalPayment);
    if (assignedId) finalPayment.payment_id = assignedId;

    if (replicaUp) {
      try {
        await applyOpToNode(replica, operation, finalPayment);
        replicatedTo = replica;
      } catch (repErr) {
        await queueReplication(primary, replica, operation, finalPayment);
        queuedFor = replica;
      }
    } else {
      await queueReplication(primary, replica, operation, finalPayment);
      queuedFor = replica;
    }
  } else {
    // Transparent failover to surviving peer
    executedOn = replica;
    const assignedId = await applyOpToNode(replica, operation, finalPayment);
    if (assignedId) finalPayment.payment_id = assignedId;
    await queueReplication(replica, primary, operation, finalPayment);
    queuedFor = primary;
  }

  return { record: finalPayment, executedOn, replicatedTo, queuedFor };
}

// ============================================================================
// GET /api/status — Cluster health, row counts, pending log count
// ============================================================================
router.get('/status', async (req, res) => {
  try {
    await initLogTables();
    const counts = { 1: 0, 2: 0, 3: 0 };
    const statusMap = { 1: false, 2: false, 3: false };
    let pendingTotal = 0;

    for (const nid of [1, 2, 3]) {
      const up = await isNodeReachable(nid);
      statusMap[nid] = up;
      if (up) {
        const [[cntRow]] = await getPool(nid).query('SELECT COUNT(*) AS cnt FROM payments');
        counts[nid] = Number(cntRow.cnt);
        const [[pendRow]] = await getPool(nid).query(
          "SELECT COUNT(*) AS cnt FROM replication_log WHERE status = 'PENDING'"
        );
        pendingTotal += Number(pendRow.cnt);
      }
    }

    const allUp = statusMap[1] && statusMap[2] && statusMap[3];
    const consistent = allUp && counts[1] === counts[2] + counts[3] && pendingTotal === 0;

    res.json({
      hostNode: HOST_NODE_ID,
      consistent,
      pendingTotal,
      totalRows: counts[1],
      nodes: {
        1: { online: statusMap[1], count: counts[1] },
        2: { online: statusMap[2], count: counts[2] },
        3: { online: statusMap[3], count: counts[3] }
      }
    });
  } catch (err) {
    console.error('GET /api/status error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// GET /api/payments — Paginated & filtered rows (default first 100 rows)
// ============================================================================
router.get('/payments', async (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    const staff = String(req.query.staff || 'all');
    const requestedPage = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));

    const where = [];
    const params = [];

    if (search) {
      const cleaned = search.replace(/^#/, '');
      if (/^\d+$/.test(cleaned)) {
        where.push('payment_id = ?');
        params.push(Number(cleaned));
      } else {
        where.push('1 = 0');
      }
    }

    if (staff !== 'all' && /^\d+$/.test(staff)) {
      where.push('staff_id = ?');
      params.push(Number(staff));
    }

    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    // Transparently serve from Central Node 1 if up, else fail over to Node 2 + Node 3
    if (await isNodeReachable(1)) {
      const pool = getPool(1);
      const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM payments ${whereClause}`, params);
      const totalPages = Math.max(1, Math.ceil(Number(total) / limit));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * limit;
      const [rows] = await pool.query(
        `SELECT payment_id, customer_id, amount, payment_date, staff_id
         FROM payments ${whereClause}
         ORDER BY payment_id ASC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );

      return res.json({
        data: rows.map(normalizePayment),
        total: Number(total),
        page,
        totalPages,
        limit
      });
    }

    // Failover read from surviving branch nodes
    const availableNodes = [];
    let total = 0;
    for (const nid of [2, 3]) {
      if (!(await isNodeReachable(nid))) continue;
      const pool = getPool(nid);
      const [[cntRow]] = await pool.query(`SELECT COUNT(*) AS total FROM payments ${whereClause}`, params);
      total += Number(cntRow.total);
      availableNodes.push(nid);
    }

    if (availableNodes.length === 0) {
      return res.status(503).json({ error: 'All database nodes are currently offline.' });
    }

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * limit;
    const combined = [];
    for (const nid of availableNodes) {
      const pool = getPool(nid);
      const [rows] = await pool.query(
        `SELECT payment_id, customer_id, amount, payment_date, staff_id
         FROM payments ${whereClause}
         ORDER BY payment_id ASC
         LIMIT ?`,
        [...params, offset + limit]
      );
      combined.push(...rows.map(normalizePayment));
    }

    combined.sort((a, b) => a.payment_id - b.payment_id);

    res.json({
      data: combined.slice(offset, offset + limit),
      total,
      page,
      totalPages,
      limit
    });
  } catch (err) {
    console.error('GET /api/payments error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// POST /api/payments — Create payment & replicate
// ============================================================================
router.post('/payments', async (req, res) => {
  try {
    const { customer_id, amount, payment_date, staff_id } = req.body;
    if (!customer_id || amount == null || !payment_date || !staff_id) {
      return res.status(400).json({ error: 'customer_id, amount, payment_date, and staff_id are required.' });
    }

    const result = await executeDistributedWrite('INSERT', {
      customer_id: Number(customer_id),
      amount: Number(Number(amount).toFixed(2)),
      payment_date: formatDate(payment_date),
      staff_id: Number(staff_id)
    });

    res.status(201).json(result);
  } catch (err) {
    console.error('POST /api/payments error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// PUT /api/payments/:id — Update payment & replicate (customer_id immutable)
// ============================================================================
router.put('/payments/:id', async (req, res) => {
  try {
    const paymentId = Number(req.params.id);
    const existing = await findPaymentAnyNode(paymentId);
    if (!existing) {
      return res.status(404).json({ error: `Payment #${paymentId} not found.` });
    }

    const updated = {
      ...existing,
      amount: req.body.amount != null ? Number(Number(req.body.amount).toFixed(2)) : existing.amount,
      payment_date: req.body.payment_date ? formatDate(req.body.payment_date) : existing.payment_date,
      staff_id: req.body.staff_id != null ? Number(req.body.staff_id) : existing.staff_id
    };

    const result = await executeDistributedWrite('UPDATE', updated);
    res.json(result);
  } catch (err) {
    console.error('PUT /api/payments/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// DELETE /api/payments/:id — Delete payment & replicate
// ============================================================================
router.delete('/payments/:id', async (req, res) => {
  try {
    const paymentId = Number(req.params.id);
    const existing = await findPaymentAnyNode(paymentId);
    if (!existing) {
      return res.status(404).json({ error: `Payment #${paymentId} not found.` });
    }

    const result = await executeDistributedWrite('DELETE', existing);
    res.json(result);
  } catch (err) {
    console.error('DELETE /api/payments/:id error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// POST /api/simulate/concurrency — Step 3 Real Concurrent MySQL Transactions
// ============================================================================
router.post('/simulate/concurrency', async (req, res) => {
  const caseNum = Number(req.body.caseNum) || 1;
  const paymentId = Number(req.body.paymentId);
  const isolation = VALID_ISOLATIONS.has(req.body.isolation) ? req.body.isolation : 'REPEATABLE READ';
  const delayMs = Math.min(5000, Math.max(100, Number(req.body.delayMs) || 600));
  const writeOp = req.body.writeOp === 'DELETE' ? 'DELETE' : 'UPDATE';
  const amountA = Number(Number(req.body.amountA ?? 19.99).toFixed(2));
  const amountB = Number(Number(req.body.amountB ?? 24.5).toFixed(2));

  const sleepSec = (delayMs / 1000).toFixed(2);
  const startTs = Date.now();
  const timeline = [];
  const logStep = (tx, txClass, detail) => {
    timeline.push({ time: `+${Date.now() - startTs}ms`, tx, txClass, detail });
  };

  try {
    const existing = await findPaymentAnyNode(paymentId);
    if (!existing) {
      return res.status(404).json({ error: `Payment #${paymentId} not found.` });
    }
    const shard = shardForCustomer(existing.customer_id);

    if (!(await isNodeReachable(1)) || !(await isNodeReachable(shard))) {
      return res.status(503).json({ error: `Node 1 and Node ${shard} must both be online to run concurrency tests.` });
    }

    const conn1 = await getPool(1).getConnection();
    const connS = await getPool(shard).getConnection();

    try {
      await conn1.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
      await connS.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);

      if (caseNum === 1) {
        // Case 1: Concurrent reads across Node 1 and Branch Node
        await Promise.all([
          (async () => {
            await conn1.beginTransaction();
            logStep('T1 · N1', 't1', `BEGIN (${isolation})`);
            const [rows] = await conn1.query('SELECT amount FROM payments WHERE payment_id = ?', [paymentId]);
            logStep('T1 · N1', 't1', `READ #${paymentId} → $${Number(rows[0].amount).toFixed(2)}`);
            await conn1.query('SELECT SLEEP(?)', [sleepSec]);
            await conn1.commit();
            logStep('T1 · N1', 't1', 'COMMIT');
          })(),
          (async () => {
            await connS.beginTransaction();
            logStep(`T2 · N${shard}`, 't2', `BEGIN (${isolation})`);
            const [rows] = await connS.query('SELECT amount FROM payments WHERE payment_id = ?', [paymentId]);
            logStep(`T2 · N${shard}`, 't2', `READ #${paymentId} → $${Number(rows[0].amount).toFixed(2)}`);
            await connS.query('SELECT SLEEP(?)', [sleepSec]);
            await connS.commit();
            logStep(`T2 · N${shard}`, 't2', 'COMMIT');
          })()
        ]);
      } else if (caseNum === 2) {
        // Case 2: Write on Branch Node + Concurrent Read on Central Node 1
        await Promise.all([
          (async () => {
            await connS.beginTransaction();
            logStep(`T1 · N${shard}`, 't2', `BEGIN Writer (${isolation})`);
            await connS.query('SELECT * FROM payments WHERE payment_id = ? FOR UPDATE', [paymentId]);
            logStep(`T1 · N${shard}`, 't2', `Acquired X-lock on #${paymentId}`);
            if (writeOp === 'DELETE') {
              await connS.query('DELETE FROM payments WHERE payment_id = ?', [paymentId]);
              logStep(`T1 · N${shard}`, 't2', `DELETE #${paymentId} (holding lock ${delayMs}ms)`);
            } else {
              await connS.query('UPDATE payments SET amount = ? WHERE payment_id = ?', [amountA, paymentId]);
              logStep(`T1 · N${shard}`, 't2', `UPDATE #${paymentId} → $${amountA.toFixed(2)} (holding lock ${delayMs}ms)`);
            }
            await connS.query('SELECT SLEEP(?)', [sleepSec]);
            await connS.commit();
            logStep(`T1 · N${shard}`, 't2', 'COMMIT on branch');

            // Replicate to Node 1
            if (writeOp === 'DELETE') {
              await applyOpToNode(1, 'DELETE', existing, isolation);
              logStep(`T1 · N${shard}`, 't2', 'Replicated DELETE → Node 1');
            } else {
              await applyOpToNode(1, 'UPDATE', { ...existing, amount: amountA }, isolation);
              logStep(`T1 · N${shard}`, 't2', `Replicated $${amountA.toFixed(2)} → Node 1`);
            }
          })(),
          (async () => {
            await new Promise((r) => setTimeout(r, 80));
            await conn1.beginTransaction();
            logStep('T2 · N1', 't1', `BEGIN Concurrent Reader (${isolation})`);
            const [rows] = await conn1.query('SELECT amount FROM payments WHERE payment_id = ?', [paymentId]);
            const val = rows.length ? `$${Number(rows[0].amount).toFixed(2)}` : 'DELETED';
            logStep('T2 · N1', 't1', `Concurrent READ #${paymentId} → ${val}`);
            await conn1.commit();
            logStep('T2 · N1', 't1', 'COMMIT');
          })()
        ]);
      } else {
        // Case 3: Concurrent Writes on Node 1 and Branch Node (serialized via Central X-lock)
        await Promise.all([
          (async () => {
            await conn1.beginTransaction();
            logStep('T1 · N1', 't1', `BEGIN Writer A (${isolation})`);
            await conn1.query('SELECT * FROM payments WHERE payment_id = ? FOR UPDATE', [paymentId]);
            logStep('T1 · N1', 't1', `Acquired X-lock on Node 1 for #${paymentId}`);
            if (writeOp === 'DELETE') {
              await conn1.query('DELETE FROM payments WHERE payment_id = ?', [paymentId]);
              logStep('T1 · N1', 't1', `DELETE #${paymentId} (holding ${delayMs}ms)`);
            } else {
              await conn1.query('UPDATE payments SET amount = ? WHERE payment_id = ?', [amountA, paymentId]);
              logStep('T1 · N1', 't1', `UPDATE #${paymentId} → $${amountA.toFixed(2)} (holding ${delayMs}ms)`);
            }
            await conn1.query('SELECT SLEEP(?)', [sleepSec]);
            await conn1.commit();
            logStep('T1 · N1', 't1', 'COMMIT Writer A');
            if (writeOp === 'DELETE') {
              await applyOpToNode(shard, 'DELETE', existing, isolation);
            } else {
              await applyOpToNode(shard, 'UPDATE', { ...existing, amount: amountA }, isolation);
            }
            logStep('T1 · N1', 't1', `Replicated Writer A → Node ${shard}`);
          })(),
          (async () => {
            await new Promise((r) => setTimeout(r, 100));
            const connWait = await getPool(1).getConnection();
            try {
              await connWait.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
              await connWait.beginTransaction();
              logStep(`T2 · N${shard}`, 't2', `BEGIN Writer B (${isolation}) — acquiring lock on #${paymentId}`);
              const [locked] = await connWait.query('SELECT * FROM payments WHERE payment_id = ? FOR UPDATE', [paymentId]);
              if (!locked.length) {
                logStep(`T2 · N${shard}`, 't2', 'Lock acquired — row already deleted by T1; ROLLBACK');
                await connWait.rollback();
              } else if (writeOp === 'DELETE') {
                await connWait.query('DELETE FROM payments WHERE payment_id = ?', [paymentId]);
                await connWait.commit();
                await applyOpToNode(shard, 'DELETE', existing, isolation);
                logStep(`T2 · N${shard}`, 't2', `DELETE #${paymentId} COMMITTED & synced`);
              } else {
                await connWait.query('UPDATE payments SET amount = ? WHERE payment_id = ?', [amountB, paymentId]);
                await connWait.commit();
                await applyOpToNode(shard, 'UPDATE', { ...existing, amount: amountB }, isolation);
                logStep(`T2 · N${shard}`, 't2', `Lock acquired → UPDATE → $${amountB.toFixed(2)} COMMITTED & synced`);
              }
            } finally {
              connWait.release();
            }
          })()
        ]);
      }
    } finally {
      conn1.release();
      connS.release();
    }

    // Read final state across all 3 nodes to prove consistency
    const readVal = async (nid) => {
      if (nid !== 1 && nid !== shard) return 'N/A';
      const [rows] = await getPool(nid).query('SELECT amount FROM payments WHERE payment_id = ?', [paymentId]);
      return rows.length ? `$${Number(rows[0].amount).toFixed(2)}` : 'DELETED';
    };

    const finalState = {
      1: await readVal(1),
      2: await readVal(2),
      3: await readVal(3)
    };
    const consistent = finalState[1] === finalState[shard];
    logStep('VERIFY', 'sys', consistent ? `Consistent: Node 1 & Node ${shard} both = ${finalState[1]}` : 'Mismatch detected');

    timeline.sort((a, b) => parseInt(a.time, 10) - parseInt(b.time, 10));
    res.json({ consistent, timeline, finalState });
  } catch (err) {
    console.error('POST /api/simulate/concurrency error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// Step 4 — Node Toggle, Replication Log, Recovery Replay
// ============================================================================
router.post('/nodes/:nodeId/toggle', (req, res) => {
  const nid = Number(req.params.nodeId);
  if (![1, 2, 3].includes(nid)) {
    return res.status(400).json({ error: 'Invalid nodeId (must be 1, 2, or 3).' });
  }
  nodeOnline[nid] = Boolean(req.body.online);
  res.json({ nodeId: nid, online: nodeOnline[nid] });
});

router.get('/replication-log', async (req, res) => {
  try {
    await initLogTables();
    const allLogs = [];
    for (const nid of [1, 2, 3]) {
      if (!(await isNodeReachable(nid))) continue;
      const [rows] = await getPool(nid).query(
        `SELECT log_id, origin_node, target_node, operation, payment_id, customer_id, amount, payment_date, staff_id, status, created_at
         FROM replication_log
         ORDER BY created_at DESC, log_id DESC
         LIMIT 100`
      );
      rows.forEach((r) => {
        allLogs.push({
          log_id: r.log_id,
          created_at: formatDate(r.created_at),
          origin_node: r.origin_node,
          target_node: r.target_node,
          operation: r.operation,
          payment_id: r.payment_id,
          payload: {
            customer_id: r.customer_id,
            amount: r.amount != null ? Number(r.amount) : null,
            payment_date: formatDate(r.payment_date),
            staff_id: r.staff_id
          },
          status: r.status
        });
      });
    }
    allLogs.sort((a, b) => (b.created_at > a.created_at ? 1 : -1));
    res.json(allLogs);
  } catch (err) {
    console.error('GET /api/replication-log error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/nodes/recover', async (req, res) => {
  try {
    await initLogTables();
    let replayedCount = 0;

    for (const originId of [1, 2, 3]) {
      if (!(await isNodeReachable(originId))) continue;
      const [pending] = await getPool(originId).query(
        `SELECT * FROM replication_log WHERE status = 'PENDING' ORDER BY log_id ASC`
      );

      for (const entry of pending) {
        if (!(await isNodeReachable(entry.target_node))) continue;
        await applyOpToNode(entry.target_node, entry.operation, {
          payment_id: entry.payment_id,
          customer_id: entry.customer_id,
          amount: entry.amount != null ? Number(entry.amount) : null,
          payment_date: entry.payment_date,
          staff_id: entry.staff_id
        });
        await getPool(originId).query(
          `UPDATE replication_log SET status = 'APPLIED', applied_at = NOW() WHERE log_id = ?`,
          [entry.log_id]
        );
        replayedCount += 1;
      }
    }

    res.json({ replayedCount });
  } catch (err) {
    console.error('POST /api/nodes/recover error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
