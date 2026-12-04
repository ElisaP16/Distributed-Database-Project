const express = require('express');
const router = express.Router();
const connectionPool = require('../config/connectionPool');
const { shardForCustomer, formatDate, normalizePayment } = require('../services/payment_helpers');
const { nodeConnectionMonitor } = require('../services/nodeConnectionMonitor');
const sharedCoordinator = require('../services/sharedCoordinator');
const HOST_NODE_ID = Number(process.env.NODE_ID) || 1;

const VALID_ISOLATIONS = new Set([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE'
]);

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

async function isNodeReachable(nodeId) {
  if (await sharedCoordinator.getSimulatedNodeDownAt(nodeId)) return false;
  return nodeConnectionMonitor.isOnline(nodeId);
}

async function getNodeDownSince(nodeId) {
  const simulatedDownAt = await sharedCoordinator.getSimulatedNodeDownAt(nodeId);
  return simulatedDownAt || nodeConnectionMonitor.getDownSince(nodeId);
}

async function getPrimaryDownAt() {
  return getNodeDownSince(1);
}

function toSqlTimestamp(isoTimestamp) {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) throw new Error('Invalid primary outage timestamp.');
  return parsed.toISOString().slice(0, 23).replace('T', ' ');
}

function failoverPaymentId(shardNodeId, shardLogId) {
  const logId = Number(shardLogId);
  if (
    ![2, 3].includes(shardNodeId) ||
    !Number.isSafeInteger(logId) ||
    logId < 1 ||
    logId > 1073741823
  ) {
    throw new Error('Unable to allocate a failover payment ID from the shard log sequence.');
  }
  return -(2 * logId + (shardNodeId === 3 ? 1 : 0));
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
  isolation = 'READ COMMITTED',
  replicationStatus = null,
  primaryDownAt = null,
  recoverySource = null
) {
  const conn = await getPool(nodeId).getConnection();
  try {
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
    await conn.query('START TRANSACTION;');

    if (recoverySource) {
      const [[existingRecoveryLog]] = await conn.query(
        `SELECT log_id FROM trans_logs
         WHERE source_node_id = ? AND source_log_id = ?`,
        [recoverySource.nodeId, recoverySource.logId]
      );
      if (existingRecoveryLog) {
        await conn.rollback();
        return {
          paymentId: Number(payment.payment_id),
          logId: existingRecoveryLog.log_id,
          alreadyApplied: true
        };
      }
    }

    let insertId = payment.payment_id || null;
    let oldData = {};
    let reservedLogId = null;

    if (
      operation === 'INSERT' &&
      !payment.payment_id &&
      replicationStatus === 'PENDING' &&
      primaryDownAt
    ) {
      const [reservation] = await conn.query(
        `INSERT INTO trans_logs
          (affected_payment, operation, old_data, new_data, time_of_trans, replication_status, primary_down_at)
         VALUES (0, 'INSERT', '{}', '{}', NOW(), ?, ?)`,
        [replicationStatus, toSqlTimestamp(primaryDownAt)]
      );
      reservedLogId = reservation.insertId;
      insertId = failoverPaymentId(nodeId, reservedLogId);
    }

    if (payment.payment_id) {
      const [existingRows] = await conn.query(
        `SELECT payment_id, customer_id, amount, payment_date, staff_id
         FROM payments WHERE payment_id = ? FOR UPDATE`,
        [payment.payment_id]
      );
      if (existingRows.length) oldData = normalizePayment(existingRows[0]);
    }

    if (
      replicationStatus === 'PENDING' &&
      operation !== 'INSERT' &&
      !Object.keys(oldData).length
    ) {
      throw new Error(`Payment ${payment.payment_id} was not found on node ${nodeId}.`);
    }

    if (operation === 'INSERT') {
      if (insertId) {
        const duplicateClause = reservedLogId
          ? ''
          : `ON DUPLICATE KEY UPDATE amount = VALUES(amount), payment_date = VALUES(payment_date), staff_id = VALUES(staff_id)`;
        await conn.query(
          `INSERT INTO payments (payment_id, customer_id, amount, payment_date, staff_id)
           VALUES (?, ?, ?, ?, ?) ${duplicateClause}`,
          [
            insertId,
            payment.customer_id,
            payment.amount,
            formatDate(payment.payment_date),
            payment.staff_id
          ]
        );
      } else {
        const [result] = await conn.query(
          `INSERT INTO payments (customer_id, amount, payment_date, staff_id)
           VALUES (?, ?, ?, ?)`,
          [payment.customer_id, payment.amount, formatDate(payment.payment_date), payment.staff_id]
        );
        insertId = result.insertId;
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
    if (reservedLogId && !Object.keys(newData).length) {
      throw new Error(`Failed to verify failover payment ${insertId} on node ${nodeId}.`);
    }

    const logOldData = recoverySource ? recoverySource.oldData : oldData;
    const logNewData = recoverySource ? recoverySource.newData : newData;
    if (replicationStatus && insertId && (Object.keys(logOldData).length || Object.keys(logNewData).length)) {
      const downAtValue = recoverySource
        ? recoverySource.primaryDownAt
        : (primaryDownAt ? toSqlTimestamp(primaryDownAt) : null);
      if (reservedLogId) {
        await conn.query(
          `UPDATE trans_logs
           SET affected_payment = ?, old_data = ?, new_data = ?, time_of_trans = NOW(),
               replication_status = ?, primary_down_at = ?
           WHERE log_id = ?`,
          [
            insertId,
            JSON.stringify(oldData),
            JSON.stringify(newData),
            replicationStatus,
            downAtValue,
            reservedLogId
          ]
        );
        logId = reservedLogId;
      } else {
        const [logResult] = await conn.query(
          `INSERT INTO trans_logs
            (affected_payment, operation, old_data, new_data, time_of_trans, replication_status,
             primary_down_at, source_node_id, source_log_id)
           VALUES (?, ?, ?, ?, COALESCE(?, NOW()), ?, ?, ?, ?)`,
          [
            insertId,
            recoverySource ? recoverySource.operation : operation,
            JSON.stringify(logOldData),
            JSON.stringify(logNewData),
            recoverySource ? recoverySource.timeOfTrans : null,
            replicationStatus,
            downAtValue,
            recoverySource ? recoverySource.nodeId : null,
            recoverySource ? recoverySource.logId : null
          ]
        );
        logId = logResult.insertId;
      }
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
  for (const nodeId of [1, 2, 3]) {
    if (!(await isNodeReachable(nodeId))) continue;
    const [rows] = await withTransaction(
      nodeId,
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
    const primaryDownAt = await getPrimaryDownAt();
    if (!primaryDownAt) {
      throw new Error('Primary Node 1 is offline, but its detected outage timestamp is unavailable.');
    }
    if (!(await isNodeReachable(shardNode))) {
      throw new Error(`Primary Node 1 and shard Node ${shardNode} are offline. Write aborted.`);
    }

    const shardResult = await applyOpToNode(
      shardNode,
      operation,
      payment,
      'READ COMMITTED',
      'PENDING',
      primaryDownAt
    );
    const finalPayment = { ...payment, payment_id: shardResult.paymentId };
    return {
      record: finalPayment,
      executedOn: shardNode,
      replicatedTo: null,
      queuedFor: 1,
      primaryDownAt
    };
  }

  const primaryResult = await applyOpToNode(1, operation, payment, 'READ COMMITTED', 'PENDING');
  const finalPayment = { ...payment, payment_id: primaryResult.paymentId };
  let replicatedTo = null;
  let queuedFor = null;

  if (await isNodeReachable(shardNode)) {
    try {
      await applyOpToNode(shardNode, operation, finalPayment, 'READ COMMITTED', 'DONE');
      await markTransLogComplete(primaryResult.logId);
      replicatedTo = shardNode;
    } catch (repErr) {
      console.warn(`Replication from Node 1 to Node ${shardNode} is pending:`, repErr.message);
      queuedFor = shardNode;
    }
  } else {
    queuedFor = shardNode;
  }

  return { record: finalPayment, executedOn: 1, replicatedTo, queuedFor };
}

function maintenanceResponse(res, maintenance) {
  return res.status(503).json({
    error: maintenance.message || 'System maintenance is in progress.',
    maintenance: true
  });
}

async function sharedMaintenanceMiddleware(req, res, next) {
  let releaseLease;
  try {
    releaseLease = await sharedCoordinator.acquireProtectedRequest();
    if (!releaseLease) {
      return maintenanceResponse(res, await sharedCoordinator.getMaintenanceStatus());
    }
  } catch (err) {
    console.error('Failed to access shared maintenance coordinator:', err);
    return res.status(503).json({
      error: 'Shared coordination is unavailable; retry the request.',
      maintenance: true
    });
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    void releaseLease().catch((err) => {
      console.error('Failed to release shared request lease:', err);
    });
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

async function waitForActiveWrites(lock) {
  while (true) {
    await lock.assertOwned();
    if (await sharedCoordinator.getActiveRequestCount() === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

router.use(async (req, res, next) => {
  const path = req.path.toLowerCase();
  const protectedPath =
    /^\/payments\/?$/.test(path) ||
    /^\/payments\/[^/]+\/?$/.test(path) ||
    path === '/simulate/concurrency' ||
    /^\/nodes\/\d+\/toggle\/?$/.test(path);

  if (protectedPath) return sharedMaintenanceMiddleware(req, res, next);
  next();
});

async function getSyncMaintenanceStatus() {
  return sharedCoordinator.getMaintenanceStatus();
}

router.get('/maintenance', async (req, res) => {
  try {
    res.json(await getSyncMaintenanceStatus());
  } catch (err) {
    console.error('GET /api/maintenance error:', err);
    res.status(503).json({ error: 'Shared coordination is unavailable.' });
  }
});

// GET /api/status — Cluster health, row counts, pending log count
// ============================================================================
router.get('/status', async (req, res) => {
  try {
    const counts = { 1: 0, 2: 0, 3: 0 };
    const statusMap = { 1: false, 2: false, 3: false };
    let pendingTotal = 0;

    for (const nodeId of [1, 2, 3]) {
      const online = await isNodeReachable(nodeId);
      statusMap[nodeId] = online;
      if (!online) continue;

      try {
        const nodeCounts = await withTransaction(nodeId, async (conn) => {
          const [[countRow]] = await conn.query('SELECT COUNT(*) AS cnt FROM payments');
          const pendingQuery = nodeId === 1
            ? "SELECT COUNT(*) AS cnt FROM trans_logs WHERE replication_status = 'PENDING'"
            : `SELECT COUNT(*) AS cnt FROM trans_logs
               WHERE replication_status = 'PENDING' AND primary_down_at IS NOT NULL`;
          const [[pendingRow]] = await conn.query(pendingQuery);
          return { count: Number(countRow.cnt), pending: Number(pendingRow.cnt) };
        });
        counts[nodeId] = nodeCounts.count;
        pendingTotal += nodeCounts.pending;
      } catch (nodeErr) {
        console.warn(`GET /api/status: Node ${nodeId} query failed:`, nodeErr.message);
        statusMap[nodeId] = false;
      }
    }

    const allUp = statusMap[1] && statusMap[2] && statusMap[3];
    res.json({
      hostNode: HOST_NODE_ID,
      consistent: allUp && counts[1] === counts[2] + counts[3] && pendingTotal === 0,
      pendingTotal,
      totalRows: counts[1],
      maintenance: await getSyncMaintenanceStatus(),
      nodes: {
        1: { online: statusMap[1], count: counts[1], downSince: await getNodeDownSince(1) },
        2: { online: statusMap[2], count: counts[2], downSince: await getNodeDownSince(2) },
        3: { online: statusMap[3], count: counts[3], downSince: await getNodeDownSince(3) }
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
    const searchField = req.query.searchField === 'customer_id' ? 'customer_id' : 'payment_id';
    const staff = String(req.query.staff || 'all');
    const requestedPage = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));

    const where = [];
    const params = [];
    if (search) {
      const cleaned = search.replace(/^#/, '');
      if (/^-?\d+$/.test(cleaned)) {
        where.push(`${searchField} = ?`);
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

    //Read from primary Node 1 if up, else fail over to Node 2 + Node 3
    if (await isNodeReachable(1)) {
      try {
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
          return { data: rows.map(normalizePayment), total: Number(total), page, totalPages, limit };
        });
        return res.json(result);
      } catch (primaryErr) {
        console.warn('GET /api/payments: Node 1 read failed, failing over to branches:', primaryErr.message);
      }
    }

    const availableNodes = [];
    for (const nodeId of [2, 3]) {
      if (await isNodeReachable(nodeId)) availableNodes.push(nodeId);
    }
    if (availableNodes.length === 0) {
      return res.status(503).json({ error: 'All database nodes are currently offline.' });
    }

    const result = await withTransactions(availableNodes, async (connections) => {
      let total = 0;
      for (const nodeId of availableNodes) {
        const [[countRow]] = await connections.get(nodeId).query(
          `SELECT COUNT(*) AS total FROM payments ${whereClause}`,
          params
        );
        total += Number(countRow.total);
      }

      const totalPages = Math.max(1, Math.ceil(total / limit));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * limit;
      const combined = [];
      for (const nodeId of availableNodes) {
        const [rows] = await connections.get(nodeId).query(
          `SELECT payment_id, customer_id, amount, payment_date, staff_id
           FROM payments ${whereClause}
           ORDER BY payment_id ASC
           LIMIT ?`,
          [...params, offset + limit]
        );
        combined.push(...rows.map(normalizePayment));
      }
      combined.sort((a, b) => a.payment_id - b.payment_id);
      return { data: combined.slice(offset, offset + limit), total, page, totalPages, limit };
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
  const isolation = VALID_ISOLATIONS.has(req.body.isolation) ? req.body.isolation : 'READ COMMITTED';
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
// Step 4 — Node Toggle, Replication Log, Recovery Sync up
// ============================================================================
router.post('/nodes/:nodeId/toggle', async (req, res) => {
  const nid = Number(req.params.nodeId);
  if (![1, 2, 3].includes(nid)) {
    return res.status(400).json({ error: 'Invalid nodeId (must be 1, 2, or 3).' });
  }
  const wasSimulatedOffline = Boolean(await sharedCoordinator.getSimulatedNodeDownAt(nid));
  if (req.body.online) {
    await sharedCoordinator.setSimulatedNodeDownAt(nid, null);
    if (wasSimulatedOffline) {
      schedulePendingRecovery({ nodeId: nid, recovered: true });
    }
  } else {
    if (!wasSimulatedOffline) {
      await sharedCoordinator.setSimulatedNodeDownAt(nid, new Date().toISOString());
    }
  }
  const online = !(await sharedCoordinator.getSimulatedNodeDownAt(nid));
  res.json({ nodeId: nid, online, simulated: true });
});

router.get('/replication-log', async (req, res) => {
  try {
    const entries = [];
    let reachableNodes = 0;
    for (const sourceNode of [1, 2, 3]) {
      if (!(await isNodeReachable(sourceNode))) continue;
      reachableNodes += 1;
      const outageLogFilter = sourceNode === 1 ? '' : 'WHERE primary_down_at IS NOT NULL';
      const [rows] = await withTransaction(
        sourceNode,
        (conn) => conn.query(
          `SELECT log_id, affected_payment, operation, old_data, new_data,
                  replication_status, time_of_trans,
                  CAST(primary_down_at AS CHAR) AS primary_down_at
           FROM trans_logs
           ${outageLogFilter}
           ORDER BY time_of_trans DESC, log_id DESC
           LIMIT 100`
        )
      );
      entries.push(...rows.map((row) => ({ row, sourceNode })));
    }
    if (reachableNodes === 0) {
      return res.status(503).json({ error: 'All database nodes are currently offline.' });
    }

    entries.sort((a, b) => new Date(b.row.time_of_trans) - new Date(a.row.time_of_trans));
    res.json(entries.slice(0, 100).map(({ row, sourceNode }) => {
      const oldData = typeof row.old_data === 'string' ? JSON.parse(row.old_data) : row.old_data;
      const newData = typeof row.new_data === 'string' ? JSON.parse(row.new_data) : row.new_data;
      const payload = row.operation === 'DELETE' ? oldData : newData;
      return {
        log_id: row.log_id,
        created_at: formatDate(row.time_of_trans),
        origin_node: sourceNode,
        target_node: sourceNode === 1
          ? (payload.customer_id ? shardForCustomer(payload.customer_id) : null)
          : 1,
        operation: row.operation,
        payment_id: row.affected_payment,
        payload,
        old_data: oldData,
        new_data: newData,
        primary_down_at: row.primary_down_at,
        status: row.replication_status
      };
    }));
  } catch (err) {
    console.error('GET /api/replication-log error:', err);
    res.status(500).json({ error: err.message });
  }
});

//FOR TESTING: timing how long it takes to sync up
async function timeSyncup(label, operation) {
  console.time(label);
  try {
    return await operation();
  } finally {
    console.timeEnd(label);
  }
}

function parseLogJson(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function canonicalizeLogJson(value) {
  const parsed = parseLogJson(value);
  const sortKeys = (current) => {
    if (Array.isArray(current)) return current.map(sortKeys);
    if (current && typeof current === 'object') {
      return Object.keys(current).sort().reduce((result, key) => {
        result[key] = sortKeys(current[key]);
        return result;
      }, {});
    }
    return current;
  };
  return sortKeys(parsed);
}

function recoveryLogsMatch(sourceLog, recoveredLog) {
  return Number(sourceLog.affected_payment) === Number(recoveredLog.affected_payment) &&
    sourceLog.operation === recoveredLog.operation &&
    JSON.stringify(canonicalizeLogJson(sourceLog.old_data)) ===
      JSON.stringify(canonicalizeLogJson(recoveredLog.old_data)) &&
    JSON.stringify(canonicalizeLogJson(sourceLog.new_data)) ===
      JSON.stringify(canonicalizeLogJson(recoveredLog.new_data)) &&
    sourceLog.time_of_trans === recoveredLog.time_of_trans &&
    sourceLog.primary_down_at === recoveredLog.primary_down_at;
}

async function performPendingRecovery(lock) {
  try {
    for (const nodeId of [1, 2, 3]) {
      await lock.assertOwned();
      if (!(await isNodeReachable(nodeId))) return null;
    }

    const shardLogsToVerify = new Map();
    let replayedCount = await timeSyncup(
      'SYNC TIMING: Primary Node 1 -> Fragmented Nodes 2/3',
      () => withTransaction(1, async (conn) => {
        let replayed = 0;
        const [pending] = await conn.query(
          `SELECT log_id, affected_payment, operation, old_data, new_data
           FROM trans_logs
           WHERE replication_status = 'PENDING' AND operation IN ('INSERT', 'UPDATE', 'DELETE')
           ORDER BY log_id ASC
           FOR UPDATE`
        );

        for (const entry of pending) {
          await lock.assertOwned();
          const oldData = typeof entry.old_data === 'string' ? JSON.parse(entry.old_data) : entry.old_data;
          const newData = typeof entry.new_data === 'string' ? JSON.parse(entry.new_data) : entry.new_data;
          const paymentData = entry.operation === 'DELETE' ? oldData : newData;
          if (!paymentData || !paymentData.customer_id) {
            throw new Error(`Pending trans_logs row ${entry.log_id} has no customer_id in its data.`);
          }

          const targetNode = shardForCustomer(paymentData.customer_id);
          if (!(await isNodeReachable(targetNode))) continue;

          let targetOperation = entry.operation;
          if (targetOperation === 'UPDATE') {
            const [existingRows] = await withTransaction(
              targetNode,
              (targetConn) => targetConn.query(
                'SELECT payment_id FROM payments WHERE payment_id = ?',
                [entry.affected_payment]
              )
            );
            if (!existingRows.length) targetOperation = 'INSERT';
          }

          await applyOpToNode(targetNode, targetOperation, {
            payment_id: Number(entry.affected_payment),
            customer_id: Number(paymentData.customer_id),
            amount: paymentData.amount != null ? Number(paymentData.amount) : null,
            payment_date: paymentData.payment_date,
            staff_id: paymentData.staff_id != null ? Number(paymentData.staff_id) : null
          }, 'READ COMMITTED', 'DONE');
          await lock.assertOwned();
          await conn.query(
            "UPDATE trans_logs SET replication_status = 'COMPLETE' WHERE log_id = ?",
            [entry.log_id]
          );
          replayed += 1;
        }

        return replayed;
      })
    );

    replayedCount += await timeSyncup(
      'SYNC TIMING: Fragmented Nodes 2/3 -> Primary Node 1',
      async () => {
        let replayedFromShards = 0;
        for (const sourceNode of [2, 3]) {
          await lock.assertOwned();
          if (!(await isNodeReachable(sourceNode))) continue;

          const pendingFromShard = await withTransaction(sourceNode, async (conn) => {
            const [rows] = await conn.query(
              `SELECT log_id, affected_payment, operation, old_data, new_data,
                      CAST(time_of_trans AS CHAR) AS time_of_trans,
                      CAST(primary_down_at AS CHAR) AS primary_down_at
               FROM trans_logs
               WHERE primary_down_at IS NOT NULL
                 AND replication_status = 'PENDING'
                 AND operation IN ('INSERT', 'UPDATE', 'DELETE')
               ORDER BY log_id ASC`
            );
            return rows;
          });
          shardLogsToVerify.set(sourceNode, pendingFromShard);

          for (const entry of pendingFromShard) {
            await lock.assertOwned();
            const oldData = parseLogJson(entry.old_data);
            const newData = parseLogJson(entry.new_data);
            const paymentData = entry.operation === 'DELETE' ? oldData : newData;
            if (!paymentData || !paymentData.customer_id) {
              throw new Error(`Pending shard trans_logs row ${entry.log_id} has no customer_id in its data.`);
            }
            if (shardForCustomer(paymentData.customer_id) !== sourceNode) {
              throw new Error(`Pending shard trans_logs row ${entry.log_id} is stored on the wrong shard.`);
            }

            let replayOperation = entry.operation;
            if (replayOperation === 'UPDATE') {
              const [existingRows] = await withTransaction(
                1,
                (conn) => conn.query(
                  'SELECT payment_id FROM payments WHERE payment_id = ?',
                  [entry.affected_payment]
                )
              );
              if (!existingRows.length) replayOperation = 'INSERT';
            }

            const recoveryResult = await applyOpToNode(1, replayOperation, {
              payment_id: Number(entry.affected_payment),
              customer_id: Number(paymentData.customer_id),
              amount: paymentData.amount != null ? Number(paymentData.amount) : null,
              payment_date: paymentData.payment_date,
              staff_id: paymentData.staff_id != null ? Number(paymentData.staff_id) : null
            }, 'READ COMMITTED', 'COMPLETE', null, {
              nodeId: sourceNode,
              logId: Number(entry.log_id),
              operation: entry.operation,
              oldData,
              newData,
              timeOfTrans: entry.time_of_trans,
              primaryDownAt: entry.primary_down_at
            });
            await lock.assertOwned();
            if (!recoveryResult.alreadyApplied) replayedFromShards += 1;
          }
        }
        return replayedFromShards;
      }
    );

    for (const [sourceNode, sourceLogs] of shardLogsToVerify) {
      if (sourceLogs.length === 0) continue;
      const sourceLogIds = sourceLogs.map((entry) => Number(entry.log_id));
      const [currentSourceLogs] = await withTransaction(sourceNode, (conn) =>
        conn.query(
          `SELECT log_id, affected_payment, operation, old_data, new_data,
                  CAST(time_of_trans AS CHAR) AS time_of_trans,
                  replication_status,
                  CAST(primary_down_at AS CHAR) AS primary_down_at
           FROM trans_logs
           WHERE log_id IN (?)`,
          [sourceLogIds]
        )
      );
      const [recoveredLogs] = await withTransaction(1, (conn) =>
        conn.query(
          `SELECT source_log_id, affected_payment, operation, old_data, new_data,
                  CAST(time_of_trans AS CHAR) AS time_of_trans,
                  replication_status,
                  CAST(primary_down_at AS CHAR) AS primary_down_at
           FROM trans_logs
           WHERE source_node_id = ? AND source_log_id IN (?)`,
          [sourceNode, sourceLogIds]
        )
      );
      const sourceById = new Map(currentSourceLogs.map((entry) => [Number(entry.log_id), entry]));
      const recoveredById = new Map(recoveredLogs.map((entry) => [Number(entry.source_log_id), entry]));

      for (const logId of sourceLogIds) {
        const sourceLog = sourceById.get(logId);
        const recoveredLog = recoveredById.get(logId);
        if (
          !sourceLog ||
          sourceLog.replication_status !== 'PENDING' ||
          !recoveredLog ||
          recoveredLog.replication_status !== 'COMPLETE' ||
          !recoveryLogsMatch(sourceLog, recoveredLog)
        ) {
          throw new Error(`Recovery log verification failed for Node ${sourceNode}, trans_logs row ${logId}.`);
        }
      }

      const [updateResult] = await withTransaction(sourceNode, (conn) =>
        conn.query(
          `UPDATE trans_logs SET replication_status = 'COMPLETE'
           WHERE log_id IN (?) AND replication_status = 'PENDING'`,
          [sourceLogIds]
        )
      );
      if (Number(updateResult.affectedRows) !== sourceLogIds.length) {
        throw new Error(`Could not mark verified recovery logs complete on Node ${sourceNode}.`);
      }
    }

    await lock.assertOwned();
    const pendingCounts = await Promise.all([1, 2, 3].map(async (nodeId) =>
      withTransaction(nodeId, async (conn) => {
        const query = nodeId === 1
          ? `SELECT COUNT(*) AS pending FROM trans_logs
             WHERE replication_status = 'PENDING'
               AND operation IN ('INSERT', 'UPDATE', 'DELETE')`
          : `SELECT COUNT(*) AS pending FROM trans_logs
             WHERE primary_down_at IS NOT NULL
               AND replication_status = 'PENDING'
               AND operation IN ('INSERT', 'UPDATE', 'DELETE')`;
        const [[row]] = await conn.query(query);
        return Number(row.pending);
      })
    ));
    if (pendingCounts.some((count) => count > 0)) {
      const pendingNodes = pendingCounts
        .map((count, index) => count > 0 ? `Node ${index + 1} (${count})` : null)
        .filter(Boolean);
      throw new Error(`Synchronization left pending transactions on ${pendingNodes.join(', ')}.`);
    }

    return replayedCount;
  } catch (err) {
    throw err;
  }
}

let recoveryPromise = null;
let recoveryRequestedAgain = false;
let recoveryRetryTimer = null;

async function recoverPendingTransactions() {
  if (recoveryPromise) {
    recoveryRequestedAgain = true;
    return recoveryPromise;
  }

  recoveryPromise = (async () => {
    const lock = await sharedCoordinator.acquireRecoveryLock();
    if (!lock) return { busy: true };

    try {
      if (!(await isNodeReachable(1))) return null;

      const previousStatus = await getSyncMaintenanceStatus();
      await sharedCoordinator.setMaintenanceStatus({
        ...previousStatus,
        active: true,
        message: 'System maintenance is in progress while database nodes synchronize.',
        startedAt: new Date().toISOString(),
        error: null
      });

      let replayedTotal = 0;
      try {
        await waitForActiveWrites(lock);
        //TEST: adding intentional delay to sync up
        await new Promise((resolve) => setTimeout(resolve, 10000));
        do {
          await lock.assertOwned();
          recoveryRequestedAgain = false;
          const replayed = await performPendingRecovery(lock);
          if (replayed === null) {
            if (!(await isNodeReachable(1))) {
              const status = await getSyncMaintenanceStatus();
              await sharedCoordinator.setMaintenanceStatus({
                ...status,
                active: false,
                message: null,
                error: 'Primary Node 1 went offline during synchronization.'
              });
            }
            return null;
          }
          replayedTotal += replayed;
        } while (recoveryRequestedAgain);

        await lock.assertOwned();
        if (recoveryRetryTimer) {
          clearTimeout(recoveryRetryTimer);
          recoveryRetryTimer = null;
        }
        await sharedCoordinator.setMaintenanceStatus({
          active: false,
          message: null,
          startedAt: null,
          completedAt: new Date().toISOString(),
          error: null
        });
        return replayedTotal;
      } catch (err) {
        const status = await getSyncMaintenanceStatus();
        await sharedCoordinator.setMaintenanceStatus({
          ...status,
          error: err.message,
          message: 'System maintenance is in progress; synchronization will retry.'
        });
        throw err;
      }
    } finally {
      try {
        await lock.release();
      } catch (err) {
        console.error('Failed to release shared recovery lock:', err);
      }
    }
  })();

  try {
    return await recoveryPromise;
  } finally {
    recoveryPromise = null;
  }
}

async function retryPendingRecovery(force = false) {
  if (recoveryRetryTimer) return;
  let statusAtSchedule;
  try {
    statusAtSchedule = await getSyncMaintenanceStatus();
  } catch (err) {
    console.error('Failed to read shared maintenance state before scheduling recovery:', err);
    return;
  }
  if (!force && !statusAtSchedule.active) return;

  recoveryRetryTimer = setTimeout(() => {
    recoveryRetryTimer = null;
    void (async () => {
      try {
        const statusNow = await getSyncMaintenanceStatus();
        if (statusNow.completedAt !== statusAtSchedule.completedAt) return;
        if (!force && !statusNow.active) return;
        schedulePendingRecovery();
      } catch (err) {
        console.error('Failed to check shared maintenance state before retrying recovery:', err);
        void retryPendingRecovery(true);
      }
    })();
  }, nodeConnectionMonitor.intervalMs);
  recoveryRetryTimer.unref?.();
}

function schedulePendingRecovery({ nodeId, recovered } = {}) {
  if (recovered === false) return;
  if (recoveryRetryTimer) {
    clearTimeout(recoveryRetryTimer);
    recoveryRetryTimer = null;
  }

  void recoverPendingTransactions()
    .then(async (result) => {
      if (result === null) {
        await retryPendingRecovery();
        return;
      }
      if (typeof result === 'object' && result.busy) {
        await retryPendingRecovery(true);
        return;
      }
      if (result > 0) {
        const trigger = nodeId ? ` after Node ${nodeId} recovered` : ' during a recovery retry';
        console.info(`Automatically replayed ${result} pending transaction(s)${trigger}.`);
      }
    })
    .catch(async (err) => {
      console.error('Automatic pending transaction recovery failed:', err);
      await retryPendingRecovery(true);
    });
}

nodeConnectionMonitor.onNodeOnline(schedulePendingRecovery);
router.getMaintenanceStatus = getSyncMaintenanceStatus;
router.sharedMaintenanceMiddleware = sharedMaintenanceMiddleware;

router.post('/nodes/recover', async (req, res) => {
  try {
    const replayedCount = await recoverPendingTransactions();
    if (replayedCount === null) {
      await retryPendingRecovery();
      return res.status(503).json({ error: 'All database nodes must be online to finish synchronization.' });
    }
    if (typeof replayedCount === 'object' && replayedCount.busy) {
      return res.status(409).json({
        error: 'Another application instance is already handling synchronization.',
        maintenance: true
      });
    }
    res.json({ replayedCount });
  } catch (err) {
    console.error('POST /api/nodes/recover error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
