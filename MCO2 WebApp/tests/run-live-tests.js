#!/usr/bin/env node
'use strict';

/**
 * MCO2 live test runner
 * ---------------------------------------------------------------------------
 * Drives the REAL web app on the three nodes (HTTP) and checks the outcome by
 * reading the three MySQL databases DIRECTLY (SQL), so a test cannot "pass"
 * just because the app says so.
 *
 * Put this file in:   MCO2 WebApp/            (next to app.js; tests/ also works)
 * Run it from:        MCO2 WebApp/            (so mysql2 is found in node_modules)
 *
 *   cd "/root/Distributed-Database-Project/MCO2 WebApp"
 *   set -a; . /etc/mco2.env; set +a
 *   node run-live-tests.js
 *
 * Design under test: master Node 1 with branch failover.
 *   - Node 1 up:   every write runs on Node 1 and is copied to the owning branch.
 *   - Node 1 down: the owning branch accepts the write, logs it PENDING with the time
 *                  Node 1 went down (primary_down_at), and tells the user it is queued.
 *   - A node that comes back is detected by the apps (health check every ~5 s); the
 *     system enters maintenance (writes blocked), replays the queued writes, and
 *     leaves maintenance by itself. The apps share this state through Redis.
 *
 * Cases (each run REPEATS times, default 3):
 *   Concurrency  C1 concurrent reads         x 4 isolation levels
 *                C2 write + concurrent read  x 4 isolation levels
 *                C3 concurrent writes        x 4 isolation levels
 *                C2D / C3D delete variants (REPEATABLE READ)
 *                C3W two sites write the same payment at once (normal write path)
 *   Replication  R1 write submitted on Node 2's site -> master Node 1 -> Node 2
 *                R2 write submitted on Node 3's site -> master Node 1 -> Node 3
 *                R3 write submitted on Node 1's site -> Node 2
 *                R4 create a payment on a branch site (Node 1 assigns the id)
 *                R5 delete a payment from another branch site
 *   Failure      F1 spec case 1: copy Node 2 -> Node 1 fails (Node 1 down); write queued at the branch
 *                F5 a NEW payment created on the branch while Node 1 is down is queued too
 *                F2 spec case 2: Node 1 comes back and catches up (update replayed once)
 *                F6 the queued new payment reaches Node 1 with the same id
 *                F3 spec case 3: copy Node 1 -> branch fails (branch down); write queued on Node 1
 *                F4 spec case 4: the branch comes back and catches up (replayed once)
 *                (F3/F4 alternate between Node 3 and Node 2 on successive runs)
 *
 * Environment (all optional except the DB password):
 *   APP1_URL / APP2_URL / APP3_URL     default http://10.20.200.10 / .11 / .12
 *   NODE{1,2,3}_HOST/PORT/USER/PASSWORD/DATABASE   same names the app uses
 *   REPEATS=3          executions per case
 *   DELAY_MS=600       how long the concurrency writer holds its lock
 *   OUTAGE_MODE=simulated | manual
 *       simulated: uses the app's node on/off switch (per app process)
 *       manual   : asks YOU to run `systemctl stop|start mysql` on the node
 *   ONLY=concurrency|replication|failure
 *   FORCE=1            continue even if the pre-flight check fails
 *   OUT_DIR=test-results
 *
 *   node run-live-tests.js --cleanup    remove leftover test rows only
 *
 * Test rows are created with the marker date 2099-12-31 23:59:59 and customer
 * ids 4 (Node 2 range) and 600 (Node 3 range). They are removed at the end.
 * Real payments are never changed or deleted.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const mysql = require('mysql2/promise');

// ------------------------------------------------------------------ config
const REPEATS = Math.max(1, Number(process.env.REPEATS || 3));
const DELAY_MS = Number(process.env.DELAY_MS || 600);
const OUTAGE_MODE = (process.env.OUTAGE_MODE || 'simulated').toLowerCase();
const ONLY = (process.env.ONLY || '').toLowerCase();
const FORCE = process.env.FORCE === '1';
const OUT_DIR = process.env.OUT_DIR || path.join(process.cwd(), 'test-results');
const MARK = '2099-12-31 23:59:59';
const CUST_NODE2 = 4;     // customer_id <= 485  -> Node 2
const CUST_NODE3 = 600;   // customer_id  > 485  -> Node 3
const BASE_AMOUNT = '5.55';
const ISOLATIONS = [
  ['RU', 'READ UNCOMMITTED'],
  ['RC', 'READ COMMITTED'],
  ['RR', 'REPEATABLE READ'],
  ['SER', 'SERIALIZABLE']
];

const APP = {
  1: (process.env.APP1_URL || 'http://10.20.200.10').replace(/\/$/, ''),
  2: (process.env.APP2_URL || 'http://10.20.200.11').replace(/\/$/, ''),
  3: (process.env.APP3_URL || 'http://10.20.200.12').replace(/\/$/, '')
};

function dbConfig(n) {
  const p = `NODE${n}_`;
  return {
    host: process.env[p + 'HOST'] || `10.20.200.${9 + n}`,
    port: Number(process.env[p + 'PORT'] || 3306),
    user: process.env[p + 'USER'] || 'mco2',
    password: process.env[p + 'PASSWORD'] ?? process.env.DB_PASSWORD ?? '',
    database: process.env[p + 'DATABASE'] || 'stadvdb_mco2',
    connectTimeout: 4000,
    waitForConnections: true,
    connectionLimit: 5,
    dateStrings: true
  };
}
const pools = { 1: mysql.createPool(dbConfig(1)), 2: mysql.createPool(dbConfig(2)), 3: mysql.createPool(dbConfig(3)) };

// ----------------------------------------------------------------- helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isConnErr = (e) => ['ECONNREFUSED', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND'].includes(e && e.code);

async function http(method, node, urlPath, body, retry503 = true) {
  const first = await httpOnce(method, node, urlPath, body);
  if (!retry503 || method === 'GET' || first.status !== 503) return first;
  // The system is in maintenance (a sync is running) or Redis is briefly unavailable: wait and retry.
  let last = first;
  for (let i = 0; i < 12 && last.status === 503; i++) {
    await sleep(2500);
    last = await httpOnce(method, node, urlPath, body);
  }
  return last;
}

async function httpOnce(method, node, urlPath, body) {
  const started = Date.now();
  try {
    const res = await fetch(`${APP[node]}${urlPath}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000)
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 200) }; }
    return { ok: res.ok, status: res.status, body: json, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, status: 0, body: { error: e.message }, ms: Date.now() - started };
  }
}

async function amountOn(n, id) {
  try {
    const [rows] = await pools[n].query('SELECT amount FROM payments WHERE payment_id = ?', [id]);
    return rows.length ? Number(rows[0].amount).toFixed(2) : 'none';
  } catch (e) {
    if (isConnErr(e)) return 'UNREACHABLE';
    throw e;
  }
}
async function snap(id) { return { 1: await amountOn(1, id), 2: await amountOn(2, id), 3: await amountOn(3, id) }; }
const fmtSnap = (s) => `Node1=${s[1]}, Node2=${s[2]}, Node3=${s[3]}`;

async function logStatus(paymentId) {
  try {
    const [rows] = await pools[1].query(
      'SELECT replication_status FROM trans_logs WHERE affected_payment = ? ORDER BY log_id DESC LIMIT 1',
      [paymentId]
    );
    return rows.length ? rows[0].replication_status : 'none';
  } catch (e) {
    if (isConnErr(e)) return 'UNREACHABLE';
    throw e;
  }
}

async function ask(text) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise((resolve) => rl.question(`\n>>> ${text}\n    Press Enter when done... `, () => { rl.close(); resolve(); }));
}

// ---------------------------------------------------------------- recording
const results = [];
function record(tc, run, procedure, input, expected, actual, result, remarks = '') {
  results.push({
    'Test Case No.': tc,
    Run: run,
    Procedure: procedure,
    Input: input,
    'Expected Output': expected,
    'Actual Output': actual,
    'Test Result': result,
    Remarks: remarks,
    Timestamp: new Date().toISOString()
  });
  console.log(`${result.padEnd(7)} ${tc.padEnd(8)} run ${run}  ${String(actual).slice(0, 150)}`);
}

async function runCase(tc, run, procedure, input, fn) {
  try {
    const o = await fn();
    record(tc, run, procedure, input, o.expected, o.actual, o.pass ? 'PASS' : 'FAIL', o.remarks || '');
  } catch (e) {
    record(tc, run, procedure, input, 'Case completes and meets its assertions', `ERROR: ${e.message}`, 'FAIL', 'Unexpected error while running the case');
  }
}

// ------------------------------------------------------------ test data
async function createTestPayment(customerId) {
  const r = await http('POST', 1, '/api/payments', { customer_id: customerId, amount: Number(BASE_AMOUNT), payment_date: MARK, staff_id: 1 });
  const id = r.body && r.body.record && r.body.record.payment_id;
  if (r.status !== 201 || !id) throw new Error(`could not create test payment (HTTP ${r.status}: ${JSON.stringify(r.body)})`);
  return Number(id);
}

async function resetAmount(id, shard, amount = BASE_AMOUNT) {
  await pools[1].query('UPDATE payments SET amount = ? WHERE payment_id = ?', [amount, id]);
  await pools[shard].query('UPDATE payments SET amount = ? WHERE payment_id = ?', [amount, id]);
}

async function removeTestRows() {
  const removed = {};
  for (const n of [1, 2, 3]) {
    try {
      const [ids] = await pools[n].query('SELECT payment_id FROM payments WHERE payment_date = ?', [MARK]);
      if (ids.length) {
        const list = ids.map((r) => r.payment_id);
        await pools[n].query('DELETE FROM trans_logs WHERE replication_status = \'PENDING\' AND affected_payment IN (?)', [list]);
        await pools[n].query('DELETE FROM payments WHERE payment_date = ?', [MARK]);
      }
      removed[n] = ids.length;
    } catch (e) {
      removed[n] = `error: ${e.message}`;
    }
  }
  return removed;
}

async function allNodesOnline() {
  for (const app of [1, 2, 3]) for (const node of [1, 2, 3]) await http('POST', app, `/api/nodes/${node}/toggle`, { online: true }, false);
}

async function statusOf(appIdx) {
  const r = await http('GET', appIdx, '/api/status', undefined, false);
  return r.ok ? r.body : null;
}

async function waitNodeState(appIdx, nodeId, online, ms = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const s = await statusOf(appIdx);
    if (s && s.nodes && s.nodes[nodeId] && s.nodes[nodeId].online === online) return true;
    await sleep(1000);
  }
  return false;
}

// Wait until the sync has finished: not in maintenance, nothing pending, every node online.
async function waitRecovered(appIdx, ms = 90000) {
  const t0 = Date.now();
  let nudged = false;
  let s = null;
  while (Date.now() - t0 < ms) {
    s = await statusOf(appIdx);
    const allUp = s && s.nodes && [1, 2, 3].every((n) => s.nodes[n].online);
    if (s && allUp && s.maintenance && s.maintenance.active === false && s.pendingTotal === 0) {
      return { ok: true, seconds: Math.round((Date.now() - t0) / 100) / 10, status: s };
    }
    if (!nudged && Date.now() - t0 > 30000 && s && allUp && s.maintenance && !s.maintenance.active && s.pendingTotal > 0) {
      nudged = true;
      await http('POST', appIdx, '/api/nodes/recover', undefined, false);
    }
    await sleep(1000);
  }
  return { ok: false, seconds: Math.round((Date.now() - t0) / 100) / 10, status: s };
}

async function takeDown(appIdx, nodeId) {
  if (OUTAGE_MODE === 'manual') {
    await ask(`On server${nodeId - 1} (Node ${nodeId}) run:  systemctl stop mysql`);
    if (!(await waitNodeState(appIdx, nodeId, false))) throw new Error(`the app never reported Node ${nodeId} as offline`);
  } else {
    await http('POST', appIdx, `/api/nodes/${nodeId}/toggle`, { online: false }, false);
    await waitNodeState(appIdx, nodeId, false, 10000);
  }
}
async function bringUp(appIdx, nodeId) {
  if (OUTAGE_MODE === 'manual') {
    await ask(`On server${nodeId - 1} (Node ${nodeId}) run:  systemctl start mysql`);
    if (!(await waitNodeState(appIdx, nodeId, true, 60000))) throw new Error(`the app never reported Node ${nodeId} as online again`);
  } else {
    await http('POST', appIdx, `/api/nodes/${nodeId}/toggle`, { online: true }, false);
  }
}

async function branchLog(node, id) {
  try {
    const [rows] = await pools[node].query(
      'SELECT replication_status AS status, primary_down_at AS downAt FROM trans_logs WHERE affected_payment = ? ORDER BY log_id DESC LIMIT 1', [id]);
    return rows.length ? { status: rows[0].status, downAt: rows[0].downAt } : { status: 'none', downAt: null };
  } catch (e) {
    if (isConnErr(e)) return { status: 'UNREACHABLE', downAt: null };
    throw e;
  }
}

async function rowOn(node, id) {
  try {
    const [rows] = await pools[node].query('SELECT customer_id, payment_date FROM payments WHERE payment_id = ?', [id]);
    return rows.length ? rows[0] : null;
  } catch (e) {
    if (isConnErr(e)) return 'UNREACHABLE';
    throw e;
  }
}

// -------------------------------------------------------------- pre-flight
async function preflight() {
  const problems = [];
  const baseline = { counts: {}, pending: 0 };
  console.log('\n=== Pre-flight ===');
  for (const i of [1, 2, 3]) {
    const r = await http('GET', i, '/api/status');
    if (!r.ok) { problems.push(`App ${i} (${APP[i]}) not reachable: ${r.body && r.body.error}`); continue; }
    const s = r.body;
    console.log(`App ${i}: hostNode=${s.hostNode} consistent=${s.consistent} pending=${s.pendingTotal} counts=${[1, 2, 3].map((n) => s.nodes[n].count).join('/')}`);
    if (s.hostNode !== i) problems.push(`App ${i} reports hostNode=${s.hostNode} (expected ${i}); check NODE_ID in /etc/mco2.env`);
    for (const n of [1, 2, 3]) if (!s.nodes[n].online) problems.push(`App ${i} sees Node ${n} offline`);
    if (s.pendingTotal !== 0) problems.push(`App ${i} sees ${s.pendingTotal} pending replication entries`);
    if (s.maintenance && s.maintenance.active) problems.push(`App ${i} reports maintenance mode (a sync is running); wait for it to finish`);
  }
  for (const n of [1, 2, 3]) {
    try {
      const [[c]] = await pools[n].query('SELECT COUNT(*) AS c FROM payments');
      baseline.counts[n] = Number(c.c);
      const [[t]] = await pools[n].query('SELECT COUNT(*) AS c FROM payments WHERE payment_date = ?', [MARK]);
      if (Number(t.c)) problems.push(`Node ${n} still has ${t.c} leftover test rows (run with --cleanup)`);
    } catch (e) {
      problems.push(`Direct SQL to Node ${n} failed: ${e.message}`);
    }
  }
  if (baseline.counts[1] !== undefined && baseline.counts[1] !== baseline.counts[2] + baseline.counts[3]) {
    problems.push(`Counts do not add up: Node1=${baseline.counts[1]} vs Node2+Node3=${baseline.counts[2] + baseline.counts[3]}`);
  }
  console.log(`SQL counts: Node1=${baseline.counts[1]} Node2=${baseline.counts[2]} Node3=${baseline.counts[3]}`);

  for (const n of [1, 2, 3]) {
    try {
      await pools[n].query('SELECT 1 FROM trans_logs LIMIT 1');
    } catch (e) {
      problems.push(`Node ${n} has no usable trans_logs table (${e.code || e.message}); create it before running`);
    }
  }

  return { problems, baseline };
}

// ------------------------------------------------------------ test groups
async function concurrencyTests(P2, P3) {
  console.log('\n=== Concurrency (3 cases x 4 isolation levels) ===');
  const shard = 2;

  for (const [code, level] of ISOLATIONS) {
    // ---- Case 1: concurrent reads on Node 1 and the branch
    for (let run = 1; run <= REPEATS; run++) {
      await runCase(`C1-${code}`, run, `Case 1 - concurrent reads of the same item on Node 1 and Node 2 (${level})`,
        `payment ${P2}, isolation ${level}, hold ${DELAY_MS}ms`, async () => {
          await resetAmount(P2, shard);
          const r = await http('POST', 1, '/api/simulate/concurrency', { caseNum: 1, paymentId: P2, isolation: level, delayMs: DELAY_MS });
          const s = await snap(P2);
          const reads = ((r.body && r.body.timeline) || []).filter((t) => /READ #/.test(t.detail)).map((t) => `${t.tx}: ${t.detail}`);
          const pass = r.ok && r.body.consistent === true && s[1] === BASE_AMOUNT && s[2] === BASE_AMOUNT && s[3] === 'none' && reads.length === 2;
          return {
            expected: `Both transactions read ${BASE_AMOUNT}, commit, data unchanged and consistent on Node 1 and Node 2`,
            actual: `HTTP ${r.status}; consistent=${r.body && r.body.consistent}; ${fmtSnap(s)}; reads=[${reads.join(' | ')}]`,
            pass, remarks: `duration=${r.ms}ms`
          };
        });
    }

    // ---- Case 2: write on the branch + concurrent read on Node 1
    for (let run = 1; run <= REPEATS; run++) {
      await runCase(`C2-${code}`, run, `Case 2 - write on Node 2 while Node 1 reads the same item (${level})`,
        `payment ${P2}, isolation ${level}, hold ${DELAY_MS}ms`, async () => {
          await resetAmount(P2, shard);
          const A = (10 + run + 0.11).toFixed(2);
          const r = await http('POST', 1, '/api/simulate/concurrency', { caseNum: 2, paymentId: P2, isolation: level, delayMs: DELAY_MS, writeOp: 'UPDATE', amountA: Number(A) });
          const s = await snap(P2);
          const tl = (r.body && r.body.timeline) || [];
          const reader = tl.find((t) => /Concurrent READ/.test(t.detail));
          const pass = r.ok && r.body.consistent === true && s[1] === A && s[2] === A && s[3] === 'none' && !!reader;
          return {
            expected: `Writer commits ${A} on Node 2 and replicates to Node 1; reader completes; final value ${A} on both nodes`,
            actual: `HTTP ${r.status}; consistent=${r.body && r.body.consistent}; ${fmtSnap(s)}; reader saw: ${reader ? reader.detail : 'nothing'}`,
            pass, remarks: `duration=${r.ms}ms`
          };
        });
    }

    // ---- Case 3: concurrent writes
    for (let run = 1; run <= REPEATS; run++) {
      await runCase(`C3-${code}`, run, `Case 3 - concurrent writes to the same item from Node 1 and Node 2 (${level})`,
        `payment ${P2}, isolation ${level}, hold ${DELAY_MS}ms`, async () => {
          await resetAmount(P2, shard);
          const A = (10 + run + 0.11).toFixed(2);
          const B = (20 + run + 0.22).toFixed(2);
          const r = await http('POST', 1, '/api/simulate/concurrency', { caseNum: 3, paymentId: P2, isolation: level, delayMs: DELAY_MS, writeOp: 'UPDATE', amountA: Number(A), amountB: Number(B) });
          const s = await snap(P2);
          const tl = (r.body && r.body.timeline) || [];
          const iCommitA = tl.findIndex((t) => /COMMIT Writer A/.test(t.detail));
          const iLockB = tl.findIndex((t) => /Lock acquired/.test(t.detail) && /T2/.test(t.tx));
          const ordered = iCommitA >= 0 && iLockB > iCommitA;
          const pass = r.ok && r.body.consistent === true && s[1] === B && s[2] === B && ordered;
          return {
            expected: `Writer B waits for Writer A's lock, both writes apply in order, final value ${B} on Node 1 and Node 2 (no lost update)`,
            actual: `HTTP ${r.status}; consistent=${r.body && r.body.consistent}; ${fmtSnap(s)}; B got lock after A commit=${ordered}`,
            pass, remarks: `duration=${r.ms}ms`
          };
        });
    }
  }

  // ---- Delete variants (default isolation level), on throw-away rows
  for (const [caseNum, tag, label] of [[2, 'C2D', 'write(delete) on Node 2 while Node 1 reads'], [3, 'C3D', 'concurrent delete and update from Node 1 and Node 2']]) {
    for (let run = 1; run <= REPEATS; run++) {
      await runCase(tag, run, `Case ${caseNum} (delete) - ${label} (REPEATABLE READ)`, `new test payment, writeOp DELETE`, async () => {
        const id = await createTestPayment(CUST_NODE2);
        const r = await http('POST', 1, '/api/simulate/concurrency', { caseNum, paymentId: id, isolation: 'REPEATABLE READ', delayMs: DELAY_MS, writeOp: 'DELETE' });
        const s = await snap(id);
        const pass = r.ok && r.body.consistent === true && s[1] === 'none' && s[2] === 'none';
        return {
          expected: 'Row deleted on Node 1 and Node 2, no error, consistent',
          actual: `HTTP ${r.status}; consistent=${r.body && r.body.consistent}; ${fmtSnap(s)}`,
          pass, remarks: `duration=${r.ms}ms`
        };
      });
    }
  }
}

async function concurrentWriteStress(P2) {
  // Case 3 through the NORMAL write path (not the simulator): two sites update the same payment at the same time.
  for (let run = 1; run <= REPEATS; run++) {
    await runCase('C3W', run, 'Case 3 via the normal write path - two sites update the same payment at the same time',
      `10 simultaneous PUT pairs on payment ${P2}: server1 (amount A) and server2 (amount B)`, async () => {
        const ATTEMPTS = 10;
        let mismatches = 0; let errors = 0; const seen = [];
        for (let k = 0; k < ATTEMPTS; k++) {
          await resetAmount(P2, 2);
          const A = (60 + k + 0.11).toFixed(2);
          const B = (70 + k + 0.22).toFixed(2);
          const [ra, rb] = await Promise.all([
            http('PUT', 2, `/api/payments/${P2}`, { amount: Number(A) }),
            http('PUT', 3, `/api/payments/${P2}`, { amount: Number(B) })
          ]);
          if (!ra.ok || !rb.ok) errors++;
          const s = await snap(P2);
          if (s[1] !== s[2]) { mismatches++; if (seen.length < 2) seen.push(`A=${A},B=${B} -> ${fmtSnap(s)}`); }
        }
        return {
          expected: `All ${ATTEMPTS} pairs finish without error and Node 1 and Node 2 end with the same amount`,
          actual: `errors=${errors}/${ATTEMPTS}; node1!=node2 in ${mismatches}/${ATTEMPTS} pairs${seen.length ? '; e.g. ' + seen.join(' | ') : ''}`,
          pass: mismatches === 0 && errors === 0,
          remarks: 'Repeated 10 times per run because a copy-ordering race, if present, only shows up occasionally'
        };
      });
  }
}

async function replicationTests(P2, P3) {
  console.log('\n=== Replication (master Node 1 -> owning branch) ===');
  const defs = [
    ['R1', 'Write submitted on Node 2\'s site is applied on master Node 1 and copied to Node 2', 2, P2, 2, 3],
    ['R2', 'Write submitted on Node 3\'s site is applied on master Node 1 and copied to Node 3', 3, P3, 3, 2],
    ['R3', 'Write submitted on Node 1\'s site is applied on Node 1 and copied to Node 2', 1, P2, 2, 3]
  ];
  for (const [tc, name, app, id, owner, other] of defs) {
    for (let run = 1; run <= REPEATS; run++) {
      await runCase(tc, run, name, `PUT /api/payments/${id} on server${app - 1}`, async () => {
        const X = (30 + run + 0.33).toFixed(2);
        const r = await http('PUT', app, `/api/payments/${id}`, { amount: Number(X) });
        const s = await snap(id);
        const b = r.body || {};
        const pass = r.ok && b.executedOn === 1 && b.replicatedTo === owner && !b.queuedFor &&
          s[1] === X && s[owner] === X && s[other] === 'none';
        return {
          expected: `Executed on Node 1, replicated to Node ${owner}; ${X} on Node 1 and Node ${owner}; absent on Node ${other}`,
          actual: `HTTP ${r.status}; executedOn=${b.executedOn}; replicatedTo=${b.replicatedTo}; queuedFor=${b.queuedFor}; ${fmtSnap(s)}`,
          pass, remarks: `duration=${r.ms}ms`
        };
      });
    }
  }

  for (let run = 1; run <= REPEATS; run++) {
    let newId = null;
    await runCase('R4', run, 'Create a payment on Node 2\'s site: Node 1 assigns the id, copy goes to Node 2',
      `POST /api/payments (customer ${CUST_NODE2}) on server1`, async () => {
        const r = await http('POST', 2, '/api/payments', { customer_id: CUST_NODE2, amount: Number(BASE_AMOUNT), payment_date: MARK, staff_id: 1 });
        const b = r.body || {};
        newId = b.record && b.record.payment_id;
        const s = newId ? await snap(newId) : { 1: '?', 2: '?', 3: '?' };
        const pass = r.status === 201 && !!newId && b.executedOn === 1 && b.replicatedTo === 2 && s[1] === BASE_AMOUNT && s[2] === BASE_AMOUNT && s[3] === 'none';
        return {
          expected: `Created on Node 1 with a new id, copied to Node 2, absent on Node 3`,
          actual: `HTTP ${r.status}; id=${newId}; executedOn=${b.executedOn}; replicatedTo=${b.replicatedTo}; ${fmtSnap(s)}`,
          pass, remarks: `duration=${r.ms}ms`
        };
      });

    await runCase('R5', run, 'Delete a payment submitted on Node 3\'s site: removed from Node 1 and Node 2',
      `DELETE /api/payments/<id from R4> on server2`, async () => {
        if (!newId) throw new Error('R4 did not create a payment, nothing to delete');
        const r = await http('DELETE', 3, `/api/payments/${newId}`);
        const s = await snap(newId);
        const b = r.body || {};
        const pass = r.ok && b.executedOn === 1 && b.replicatedTo === 2 && s[1] === 'none' && s[2] === 'none' && s[3] === 'none';
        return {
          expected: 'Deleted on Node 1 and Node 2; absent everywhere',
          actual: `HTTP ${r.status}; executedOn=${b.executedOn}; replicatedTo=${b.replicatedTo}; ${fmtSnap(s)}`,
          pass, remarks: `duration=${r.ms}ms`
        };
      });
  }
}

async function failureTests(P2, P3) {
  console.log(`\n=== Failure and recovery (outage mode: ${OUTAGE_MODE}) ===`);

  for (let run = 1; run <= REPEATS; run++) {
    // =========== Node 1 (master) down: spec failure cases 1 and 2 ===========
    await allNodesOnline();
    await waitRecovered(2);
    await resetAmount(P2, 2);
    const X = (40 + run + 0.44).toFixed(2);
    let queuedUpdate = false;
    let newId = null;

    await runCase('F1', run, 'Replication from Node 2 to central Node 1 fails (Node 1 down): the branch accepts the write and queues it',
      `Node 1 down; PUT /api/payments/${P2} amount ${X} via server1`, async () => {
        await takeDown(2, 1);
        const w = await http('PUT', 2, `/api/payments/${P2}`, { amount: Number(X) });
        const s = await snap(P2);
        const bl = await branchLog(2, P2);
        const b = w.body || {};
        queuedUpdate = w.ok && b.queuedFor === 1;
        const node1ok = s[1] === BASE_AMOUNT || s[1] === 'UNREACHABLE';
        const pass = w.ok && b.executedOn === 2 && b.queuedFor === 1 && !b.replicatedTo && !!b.primaryDownAt &&
          s[2] === X && node1ok && bl.status === 'PENDING' && !!bl.downAt;
        return {
          expected: `Write commits on Node 2 (${X}), is NOT on Node 1, the branch log entry is PENDING with the time Node 1 went down; the user gets a success response`,
          actual: `HTTP ${w.status}; executedOn=${b.executedOn}; queuedFor=${b.queuedFor}; primaryDownAt=${b.primaryDownAt ? 'set' : 'none'}; ${fmtSnap(s)}; branch log=${bl.status}`,
          pass, remarks: `duration=${w.ms}ms`
        };
      });

    await runCase('F5', run, 'A NEW payment created on a branch while Node 1 is down is accepted and queued',
      `Node 1 still down; POST /api/payments (customer ${CUST_NODE2}) via server1`, async () => {
        const r = await http('POST', 2, '/api/payments', { customer_id: CUST_NODE2, amount: Number(BASE_AMOUNT), payment_date: MARK, staff_id: 1 });
        const b = r.body || {};
        newId = b.record && b.record.payment_id;
        const s = newId ? await snap(newId) : { 1: '?', 2: '?', 3: '?' };
        const bl = newId ? await branchLog(2, newId) : { status: 'none' };
        const node1ok = s[1] === 'none' || s[1] === 'UNREACHABLE';
        const pass = r.status === 201 && !!newId && b.executedOn === 2 && b.queuedFor === 1 && s[2] === BASE_AMOUNT && node1ok && s[3] === 'none' && bl.status === 'PENDING';
        return {
          expected: 'Created on Node 2 with its own new id, not on Node 1 yet, log entry PENDING',
          actual: `HTTP ${r.status}; id=${newId}; executedOn=${b.executedOn}; queuedFor=${b.queuedFor}; ${fmtSnap(s)}; branch log=${bl.status}`,
          pass, remarks: `duration=${r.ms}ms`
        };
      });

    await runCase('F2', run, 'Central Node 1 comes back online and catches up on the missed write',
      `Node 1 back up; wait for the automatic sync; POST /api/nodes/recover again`, async () => {
        await bringUp(2, 1);
        const rec = await waitRecovered(2);
        const again = await http('POST', 2, '/api/nodes/recover', undefined, false);
        const s = await snap(P2);
        const bl = await branchLog(2, P2);
        const st = rec.status || {};
        const pass = queuedUpdate && rec.ok && s[1] === X && s[2] === X && bl.status === 'COMPLETE' &&
          again.ok && again.body && again.body.replayedCount === 0 && st.consistent === true && st.pendingTotal === 0;
        return {
          expected: `Missed write replayed on Node 1 exactly once (${X} on Node 1 and Node 2), branch log COMPLETE, a second recovery replays 0, consistent, pending 0`,
          actual: `sync finished=${rec.ok} in ${rec.seconds}s; ${fmtSnap(s)}; branch log=${bl.status}; second replay=${again.body && again.body.replayedCount}; consistent=${st.consistent}; pending=${st.pendingTotal}`,
          pass, remarks: queuedUpdate ? `sync time=${rec.seconds}s` : 'F1 did not queue a write, so there was nothing to recover'
        };
      });

    await runCase('F6', run, 'The payment created during the outage reaches Node 1 with the same id',
      `Node 1 is back; check the row created in F5`, async () => {
        if (!newId) throw new Error('F5 did not create a payment');
        const s = await snap(newId);
        const r1 = await rowOn(1, newId);
        const r2 = await rowOn(2, newId);
        const same = r1 && r1 !== 'UNREACHABLE' && r2 && r2 !== 'UNREACHABLE' && Number(r1.customer_id) === CUST_NODE2 && String(r1.payment_date) === MARK;
        const pass = s[1] === BASE_AMOUNT && s[2] === BASE_AMOUNT && s[3] === 'none' && !!same;
        return {
          expected: 'Same payment_id exists on Node 1 and Node 2 with the same customer and marker date (not overwriting any other payment)',
          actual: `id=${newId}; ${fmtSnap(s)}; node1 row customer=${r1 && r1.customer_id}, date=${r1 && r1.payment_date}`,
          pass, remarks: ''
        };
      });

    // =========== a branch down while Node 1 writes: spec failure cases 3 and 4 ===========
    const br = run % 2 === 0 ? { node: 2, id: P2 } : { node: 3, id: P3 };
    await allNodesOnline();
    await waitRecovered(1);
    await resetAmount(br.id, br.node);
    const Y = (50 + run + 0.55).toFixed(2);
    let queued = false;

    await runCase('F3', run, `Replication from central Node 1 to Node ${br.node} fails (Node ${br.node} down); change is queued as PENDING`,
      `Node ${br.node} down; PUT /api/payments/${br.id} amount ${Y} via server0`, async () => {
        await takeDown(1, br.node);
        const w = await http('PUT', 1, `/api/payments/${br.id}`, { amount: Number(Y) });
        const s = await snap(br.id);
        const st = await logStatus(br.id);
        const b = w.body || {};
        queued = w.ok && b.queuedFor === br.node;
        const branchOk = s[br.node] === BASE_AMOUNT || s[br.node] === 'UNREACHABLE';
        const pass = w.ok && b.executedOn === 1 && b.queuedFor === br.node && !b.replicatedTo && s[1] === Y && branchOk && st === 'PENDING';
        return {
          expected: `Write commits on Node 1 (${Y}), is NOT on Node ${br.node} yet, trans_logs entry is PENDING; the user still gets a success response`,
          actual: `HTTP ${w.status}; executedOn=${b.executedOn}; queuedFor=${b.queuedFor}; ${fmtSnap(s)}; trans_logs status=${st}`,
          pass, remarks: `duration=${w.ms}ms`
        };
      });

    await runCase('F4', run, `Node ${br.node} comes back online and catches up on the missed write`,
      `Node ${br.node} back up; wait for the automatic sync; POST /api/nodes/recover again`, async () => {
        await bringUp(1, br.node);
        const rec = await waitRecovered(1);
        const again = await http('POST', 1, '/api/nodes/recover', undefined, false);
        const s = await snap(br.id);
        const st = await logStatus(br.id);
        const sv = rec.status || {};
        const pass = queued && rec.ok && s[1] === Y && s[br.node] === Y && st === 'COMPLETE' &&
          again.ok && again.body && again.body.replayedCount === 0 && sv.pendingTotal === 0 && sv.consistent === true;
        return {
          expected: `Missed write replayed exactly once: ${Y} on Node 1 and Node ${br.node}, trans_logs COMPLETE, a second recovery replays 0, pending = 0`,
          actual: `sync finished=${rec.ok} in ${rec.seconds}s; ${fmtSnap(s)}; trans_logs status=${st}; second replay=${again.body && again.body.replayedCount}; pending=${sv.pendingTotal}`,
          pass, remarks: queued ? `sync time=${rec.seconds}s` : 'F3 did not queue a write, so there was nothing to recover'
        };
      });
  }
}

// ------------------------------------------------------------------ output
function writeResults() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const headers = ['Test Case No.', 'Run', 'Procedure', 'Input', 'Expected Output', 'Actual Output', 'Test Result', 'Remarks', 'Timestamp'];
  const csv = [headers.join(','), ...results.map((r) => headers.map((h) => `"${String(r[h] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
  const csvPath = path.join(OUT_DIR, `mco2-live-results-${stamp}.csv`);
  const jsonPath = path.join(OUT_DIR, `mco2-live-results-${stamp}.json`);
  fs.writeFileSync(csvPath, csv);
  fs.writeFileSync(jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), repeats: REPEATS, outageMode: OUTAGE_MODE, apps: APP, results }, null, 2));
  return { csvPath, jsonPath };
}

function summary() {
  const groups = {};
  for (const r of results) {
    const g = r['Test Case No.'].replace(/-.*/, '');
    groups[g] = groups[g] || { PASS: 0, FAIL: 0, WARN: 0, BLOCKED: 0 };
    groups[g][r['Test Result']] = (groups[g][r['Test Result']] || 0) + 1;
  }
  console.log('\n=== Summary ===');
  for (const [g, c] of Object.entries(groups)) console.log(`${g.padEnd(8)} PASS ${c.PASS}  FAIL ${c.FAIL}  WARN ${c.WARN}  BLOCKED ${c.BLOCKED}`);
  const fail = results.filter((r) => r['Test Result'] === 'FAIL').length;
  console.log(`Total ${results.length} rows, ${fail} FAIL`);
  return fail;
}

// -------------------------------------------------------------------- main
async function main() {
  if (process.argv.includes('--cleanup')) {
    await allNodesOnline();
    console.log('Removed test rows:', await removeTestRows());
    return 0;
  }

  const { problems, baseline } = await preflight();
  if (problems.length) {
    console.log('\nPre-flight problems:');
    problems.forEach((p) => console.log(` - ${p}`));
    if (!FORCE) {
      console.log('\nFix these first (or set FORCE=1 to run anyway).');
      return 2;
    }
  }

  let P2; let P3;
  try {
    console.log('\n=== Setup: creating test payments through Node 1 ===');
    P2 = await createTestPayment(CUST_NODE2);
    P3 = await createTestPayment(CUST_NODE3);
    const a = await snap(P2); const b = await snap(P3);
    console.log(`Test payment ${P2} (customer ${CUST_NODE2}): ${fmtSnap(a)}`);
    console.log(`Test payment ${P3} (customer ${CUST_NODE3}): ${fmtSnap(b)}`);
    if (a[1] !== BASE_AMOUNT || a[2] !== BASE_AMOUNT || a[3] !== 'none' || b[1] !== BASE_AMOUNT || b[3] !== BASE_AMOUNT || b[2] !== 'none') {
      throw new Error('test payments were not placed on the expected nodes');
    }

    if (!ONLY || ONLY === 'concurrency') { await concurrencyTests(P2, P3); await concurrentWriteStress(P2); }
    if (!ONLY || ONLY === 'replication') await replicationTests(P2, P3);
    if (!ONLY || ONLY === 'failure') await failureTests(P2, P3);
  } catch (e) {
    record('SETUP', 1, 'Create test payments and place them on the expected nodes', '', 'Test data created on Node 1 and the owning branch', `ERROR: ${e.message}`, 'BLOCKED', 'Tests that need test data were not run');
  } finally {
    console.log('\n=== Cleanup ===');
    await allNodesOnline();
    await waitRecovered(1, 60000);
    console.log('Removed test rows:', await removeTestRows());
    const now = {};
    for (const n of [1, 2, 3]) { const [[c]] = await pools[n].query('SELECT COUNT(*) AS c FROM payments'); now[n] = Number(c.c); }
    const st = await http('GET', 1, '/api/status');
    const same = [1, 2, 3].every((n) => now[n] === baseline.counts[n]);
    record('POST-CLEAN', 1, 'After the run: row counts are back to the starting counts and nothing is pending',
      `starting counts ${baseline.counts[1]}/${baseline.counts[2]}/${baseline.counts[3]}`,
      'Same counts, consistent=true, pending=0', `now ${now[1]}/${now[2]}/${now[3]}; consistent=${st.body && st.body.consistent}; pending=${st.body && st.body.pendingTotal}`,
      same && st.body && st.body.consistent === true && st.body.pendingTotal === 0 ? 'PASS' : 'FAIL');
  }

  const files = writeResults();
  const fail = summary();
  console.log(`\nCSV:  ${files.csvPath}\nJSON: ${files.jsonPath}`);
  return fail ? 1 : 0;
}

main()
  .then(async (code) => { await Promise.all(Object.values(pools).map((p) => p.end().catch(() => {}))); process.exit(code); })
  .catch(async (e) => { console.error(e); await Promise.all(Object.values(pools).map((p) => p.end().catch(() => {}))); process.exit(1); });
