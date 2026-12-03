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

async function withTransaction(nodeId, operation, isolation) {
  const conn = await getPool(nodeId).getConnection();
  try {
    if (isolation) await conn.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
    await conn.query('START TRANSACTION;');
    const result = await operation(conn);
    await conn.query('COMMIT;');
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function withTransactions(nodeIds, operation) {
  const connections = new Map();
  try {
    for (const nodeId of nodeIds) {
      const conn = await getPool(nodeId).getConnection();
      connections.set(nodeId, conn);
      await conn.query('START TRANSACTION;');
    }
    const result = await operation(connections);
    for (const conn of connections.values()) {
      await conn.query('COMMIT;');
    }
    return result;
  } catch (err) {
    for (const conn of connections.values()) {
      try {
        await conn.rollback();
      } catch (rollbackErr) {
        console.error('Failed to roll back read transaction:', rollbackErr);
      }
    }
    throw err;
  } finally {
    for (const conn of connections.values()) {
      conn.release();
    }
  }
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

async function isNodeReachable(nodeId) {
  if (!nodeOnline[nodeId]) return false;
  try {
    await getPool(nodeId).query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

async function markTransLogComplete(logId) {
  if (!logId) return;
  await withTransaction(1, (conn) =>
    conn.query(
      `UPDATE trans_logs SET replication_status = 'COMPLETE' WHERE log_id = ?`,
      [logId]
    )
  );
}

async function applyOpToNode(
  nodeId,
  operation,
  payment,
  isolation = 'REPEATABLE READ',
  replicationStatus = null
) {
  const conn = await getPool(nodeId).getConnection();
  try {
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
    await conn.query('START TRANSACTION;');

    let insertId = payment.payment_id || null;
    let oldData = {};

    if (payment.payment_id) {
      const [existingRows] = await conn.query(
        `SELECT payment_id, customer_id, amount, payment_date, staff_id
         FROM payments WHERE payment_id = ? FOR UPDATE`,
        [payment.payment_id]
      );
      if (existingRows.length) oldData = normalizePayment(existingRows[0]);
    }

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

    let newData = {};
    if (operation !== 'DELETE' && insertId) {
      const [updatedRows] = await conn.query(
        `SELECT payment_id, customer_id, amount, payment_date, staff_id
         FROM payments WHERE payment_id = ?`,
        [insertId]
      );
      if (updatedRows.length) newData = normalizePayment(updatedRows[0]);
    }

    let logId = null;
    if (replicationStatus && insertId && (Object.keys(oldData).length || Object.keys(newData).length)) {
      const [logResult] = await conn.query(
        `INSERT INTO trans_logs
          (affected_payment, operation, old_data, new_data, time_of_trans, replication_status)
         VALUES (?, ?, ?, ?, NOW(), ?)`,
        [insertId, operation, JSON.stringify(oldData), JSON.stringify(newData), replicationStatus]
      );
      logId = logResult.insertId;
    }

    await conn.query('COMMIT;');
    return replicationStatus ? { paymentId: insertId, logId } : insertId;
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
    const [rows] = await withTransaction(
      nid,
      (conn) => conn.query(
        'SELECT payment_id, customer_id, amount, payment_date, staff_id FROM payments WHERE payment_id = ?',
        [paymentId]
      )
    );
    if (rows.length) return normalizePayment(rows[0]);
  }
  return null;
}

async function executeDistributedWrite(operation, payment) {
  const shardNode = shardForCustomer(payment.customer_id);
  if (!(await isNodeReachable(1))) {
    throw new Error('Primary Node 1 is offline. Write aborted.');
  }

  const primaryResult = await applyOpToNode(1, operation, payment, 'REPEATABLE READ', 'PENDING');
  const finalPayment = { ...payment, payment_id: primaryResult.paymentId };
  let replicatedTo = null;
  let queuedFor = null;

  if (await isNodeReachable(shardNode)) {
    try {
      await applyOpToNode(shardNode, operation, finalPayment, 'REPEATABLE READ', 'DONE');
      await markTransLogComplete(primaryResult.logId);
      replicatedTo = shardNode;
    } catch (repErr) {
      console.warn(`Replication from Node 1 to Node ${shardNode} is pending:`, repErr.message);
      queuedFor = shardNode;
    }
  } else {
    queuedFor = shardNode;
  }

  return {
    record: finalPayment,
    executedOn: 1,
    replicatedTo,
    queuedFor
  };
}

// ============================================================================
// GET /api/status — Cluster health, row counts, pending log count
// ============================================================================
router.get('/status', async (req, res) => {
  try {
    const counts = { 1: 0, 2: 0, 3: 0 };
    const statusMap = { 1: false, 2: false, 3: false };
    let pendingTotal = 0;

    for (const nid of [1, 2, 3]) {
      const up = await isNodeReachable(nid);
      statusMap[nid] = up;
      if (up) {
        const nodeCounts = await withTransaction(nid, async (conn) => {
          const [[cntRow]] = await conn.query('SELECT COUNT(*) AS cnt FROM payments');
          let pending = 0;
          if (nid === 1) {
            const [[pendRow]] = await conn.query(
              "SELECT COUNT(*) AS cnt FROM trans_logs WHERE replication_status = 'PENDING'"
            );
            pending = Number(pendRow.cnt);
          }
          return { count: Number(cntRow.cnt), pending };
        });
        counts[nid] = nodeCounts.count;
        pendingTotal += nodeCounts.pending;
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
      const result = await withTransaction(1, async (conn) => {
        const [[{ total }]] = await conn.query(
          `SELECT COUNT(*) AS total FROM payments ${whereClause}`,
          params
        );
        const totalPages = Math.max(1, Math.ceil(Number(total) / limit));
        const page = Math.min(requestedPage, totalPages);
        const offset = (page - 1) * limit;
        const [rows] = await conn.query(
          `SELECT payment_id, customer_id, amount, payment_date, staff_id
           FROM payments ${whereClause}
           ORDER BY payment_id ASC
           LIMIT ? OFFSET ?`,
          [...params, limit, offset]
        );

        return {
          data: rows.map(normalizePayment),
          total: Number(total),
          page,
          totalPages,
          limit
        };
      });

      return res.json(result);
    }

    // Failover read from surviving branch nodes
    const availableNodes = [];
    for (const nid of [2, 3]) {
      if (await isNodeReachable(nid)) availableNodes.push(nid);
    }

    if (availableNodes.length === 0) {
      return res.status(503).json({ error: 'All database nodes are currently offline.' });
    }

    const result = await withTransactions(availableNodes, async (connections) => {
      let total = 0;
      for (const nid of availableNodes) {
        const [[cntRow]] = await connections.get(nid).query(
          `SELECT COUNT(*) AS total FROM payments ${whereClause}`,
          params
        );
        total += Number(cntRow.total);
      }

      const totalPages = Math.max(1, Math.ceil(total / limit));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * limit;
      const combined = [];
      for (const nid of availableNodes) {
        const [rows] = await connections.get(nid).query(
          `SELECT payment_id, customer_id, amount, payment_date, staff_id
           FROM payments ${whereClause}
           ORDER BY payment_id ASC
           LIMIT ?`,
          [...params, offset + limit]
        );
        combined.push(...rows.map(normalizePayment));
      }

      combined.sort((a, b) => a.payment_id - b.payment_id);
      return {
        data: combined.slice(offset, offset + limit),
        total,
        page,
        totalPages,
        limit
      };
    });
    res.json(result);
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
      const [rows] = await withTransaction(
        nid,
        (conn) => conn.query('SELECT amount FROM payments WHERE payment_id = ?', [paymentId])
      );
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
    if (!(await isNodeReachable(1))) {
      return res.status(503).json({ error: 'Primary Node 1 is offline.' });
    }
    const [rows] = await withTransaction(
      1,
      (conn) => conn.query(
        `SELECT log_id, affected_payment, operation, old_data, new_data, replication_status, time_of_trans
         FROM trans_logs
         ORDER BY time_of_trans DESC, log_id DESC
         LIMIT 100`
      )
    );
    res.json(rows.map((row) => {
      const oldData = typeof row.old_data === 'string' ? JSON.parse(row.old_data) : row.old_data;
      const newData = typeof row.new_data === 'string' ? JSON.parse(row.new_data) : row.new_data;
      const payload = row.operation === 'DELETE' ? oldData : newData;
      return {
        log_id: row.log_id,
        created_at: formatDate(row.time_of_trans),
        origin_node: 1,
        target_node: payload.customer_id ? shardForCustomer(payload.customer_id) : null,
        operation: row.operation,
        payment_id: row.affected_payment,
        payload,
        old_data: oldData,
        new_data: newData,
        status: row.replication_status
      };
    }));
  } catch (err) {
    console.error('GET /api/replication-log error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/nodes/recover', async (req, res) => {
  try {
    if (!(await isNodeReachable(1))) {
      return res.status(503).json({ error: 'Primary Node 1 is offline; pending transactions cannot be read.' });
    }
    const replayedCount = await withTransaction(1, async (conn) => {
      let replayed = 0;
      const [pending] = await conn.query(
        `SELECT log_id, affected_payment, operation, old_data, new_data
         FROM trans_logs
         WHERE replication_status = 'PENDING' AND operation IN ('INSERT', 'UPDATE', 'DELETE')
         ORDER BY log_id ASC
         FOR UPDATE`
      );

      for (const entry of pending) {
        const oldData = typeof entry.old_data === 'string' ? JSON.parse(entry.old_data) : entry.old_data;
        const newData = typeof entry.new_data === 'string' ? JSON.parse(entry.new_data) : entry.new_data;
        const paymentData = entry.operation === 'DELETE' ? oldData : newData;
        if (!paymentData || !paymentData.customer_id) {
          throw new Error(`Pending trans_logs row ${entry.log_id} has no customer_id in its data.`);
        }

        const targetNode = shardForCustomer(paymentData.customer_id);
        if (!(await isNodeReachable(targetNode))) continue;

        await applyOpToNode(targetNode, entry.operation, {
          payment_id: Number(entry.affected_payment),
          customer_id: Number(paymentData.customer_id),
          amount: paymentData.amount != null ? Number(paymentData.amount) : null,
          payment_date: paymentData.payment_date,
          staff_id: paymentData.staff_id != null ? Number(paymentData.staff_id) : null
        }, 'REPEATABLE READ', 'DONE');
        await conn.query(
          "UPDATE trans_logs SET replication_status = 'COMPLETE' WHERE log_id = ?",
          [entry.log_id]
        );
        replayed += 1;
      }

      return replayed;
    });
    res.json({ replayedCount });
  } catch (err) {
    console.error('POST /api/nodes/recover error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
