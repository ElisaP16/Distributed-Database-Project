#!/usr/bin/env node
'use strict';

/**
 * Repeatable black-box smoke/integration tests for the deployed three-node app.
 * Configure NODE1_BASE_URL..NODE3_BASE_URL and optional API paths/payload.
 * Uses only Node.js built-ins; Node.js 18+ required.
 */
const fs = require('node:fs');
const path = require('node:path');

const REPEATS = Math.max(1, Number(process.env.TEST_REPEATS || 3));
const TIMEOUT = Number(process.env.TEST_TIMEOUT_MS || 5000);
const nodes = ['NODE1', 'NODE2', 'NODE3'].map(id => ({
  id,
  base: process.env[`${id}_BASE_URL`]?.replace(/\/$/, ''),
  api: process.env[`${id}_API_PATH`] || `/api/${id.toLowerCase()}`
})).filter(n => n.base);
const outputDir = process.env.TEST_OUTPUT_DIR || path.join(process.cwd(), 'test-results');
const results = [];

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT) });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { response, body };
}

function record(id, name, run, passed, expected, actual, remarks = '') {
  results.push({ testCase: id, procedure: name, execution: run, input: '', expected, actual, result: passed ? 'PASS' : 'FAIL', remarks });
}

async function execute(id, name, fn) {
  for (let run = 1; run <= REPEATS; run++) {
    try {
      const outcome = await fn();
      record(id, name, run, outcome.pass, outcome.expected, outcome.actual, outcome.remarks || '');
    } catch (error) {
      record(id, name, run, false, 'Request completes within timeout and meets assertion', error.message);
    }
  }
}

async function waitFor(predicate, timeoutMs = 10000, stepMs = 250) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
  return null;
}

async function main() {
  if (nodes.length !== 3) {
    console.error('Configure NODE1_BASE_URL, NODE2_BASE_URL, and NODE3_BASE_URL before running.');
    process.exitCode = 2;
    return;
  }

  for (const node of nodes) {
    await execute(`MON-${node.id}`, `${node.id} heartbeat endpoint responds`, async () => {
      const { response, body } = await request(`${node.base}/api/monitoring/heartbeat`);
      return { pass: response.ok && body?.ok === true, expected: 'HTTP 200 and JSON ok=true', actual: `HTTP ${response.status}; ${JSON.stringify(body)}` };
    });
    await execute(`STAT-${node.id}`, `${node.id} monitoring status endpoint responds`, async () => {
      const { response, body } = await request(`${node.base}/api/monitoring/status`);
      return { pass: response.ok && body?.nodeId, expected: 'HTTP 200 and status includes nodeId', actual: `HTTP ${response.status}; nodeId=${body?.nodeId ?? 'missing'}` };
    });
  }

  for (const node of nodes) {
    await execute(`PEER-${node.id}`, `${node.id} reports the other two peers`, async () => {
      const { response, body } = await request(`${node.base}/api/monitoring/check-now`, { method: 'POST' });
      const peerIds = (body?.peers || []).map(p => p.nodeId);
      const expectedPeers = nodes.filter(n => n.id !== node.id).map(n => n.id);
      const pass = response.ok && expectedPeers.every(id => peerIds.includes(id));
      return { pass, expected: `Peer list contains ${expectedPeers.join(', ')}`, actual: `HTTP ${response.status}; peers=${peerIds.join(', ')}`,
        remarks: 'Reachability state is environment-dependent; this assertion checks peer configuration.' };
    });
  }

  // Optional end-to-end CRUD/replication tests. Set MCO2_TEST_PAYLOAD_JSON to match
  // the actual denormalized table/API schema; set MCO2_TEST_ID_FIELD to its key field.
  if (process.env.MCO2_TEST_PAYLOAD_JSON) {
    const payload = JSON.parse(process.env.MCO2_TEST_PAYLOAD_JSON);
    const idField = process.env.MCO2_TEST_ID_FIELD || 'id';
    const createNode = nodes.find(n => n.id === (process.env.MCO2_WRITE_NODE || 'NODE2'));
    const readNodes = nodes;
    await execute('CRUD-CREATE', 'Create a test record through selected write node', async () => {
      const unique = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const recordBody = { ...payload, [idField]: payload[idField] ?? unique };
      const { response, body } = await request(`${createNode.base}${createNode.api}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(recordBody)
      });
      if (!response.ok) return { pass: false, expected: 'Successful create response', actual: `HTTP ${response.status}; ${JSON.stringify(body)}` };
      const recordId = body?.[idField] ?? body?.data?.[idField] ?? recordBody[idField];
      process.env.__MCO2_LAST_TEST_ID = String(recordId);
      process.env.__MCO2_LAST_TEST_PAYLOAD = JSON.stringify(recordBody);
      return { pass: true, expected: 'Create accepted and test key returned or known', actual: `HTTP ${response.status}; ${idField}=${recordId}`, remarks: 'Unique key is generated per execution.' };
    });

    await execute('CRUD-READ-REPLICATION', 'Read newly created record from all nodes', async () => {
      const recordId = process.env.__MCO2_LAST_TEST_ID;
      if (!recordId) return { pass: false, expected: 'A created test record exists', actual: 'No test key captured' };
      const checks = await Promise.all(readNodes.map(async n => {
        const { response, body } = await request(`${n.base}${n.api}/${encodeURIComponent(recordId)}`);
        return `${n.id}:HTTP ${response.status}`;
      }));
      const pass = checks.every(v => v.endsWith('200'));
      return { pass, expected: 'HTTP 200 from NODE1, NODE2, and NODE3 after replication', actual: checks.join('; '),
        remarks: 'If replication is asynchronous, increase replication wait/configure app read endpoint semantics.' };
    });
  } else {
    console.log('CRUD/replication checks skipped: set MCO2_TEST_PAYLOAD_JSON to your real API schema.');
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = path.join(outputDir, `mco2-test-results-${stamp}.json`);
  const csvPath = path.join(outputDir, `mco2-test-results-${stamp}.csv`);
  fs.writeFileSync(jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), repeats: REPEATS, results }, null, 2));
  const headers = ['testCase', 'procedure', 'execution', 'input', 'expected', 'actual', 'result', 'remarks'];
  const csv = [headers.join(','), ...results.map(row => headers.map(h => `"${String(row[h] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
  fs.writeFileSync(csvPath, csv);
  const passed = results.filter(r => r.result === 'PASS').length;
  const failed = results.length - passed;
  console.log(`MCO2 tests complete: ${passed} PASS, ${failed} FAIL, ${results.length} executions.`);
  console.log(`JSON: ${jsonPath}\nCSV:  ${csvPath}`);
  if (failed) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
