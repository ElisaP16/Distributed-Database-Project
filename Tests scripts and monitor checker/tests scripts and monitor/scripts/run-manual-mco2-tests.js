#!/usr/bin/env node
'use strict';

/** Generates an evidence workbook-friendly CSV with three execution rows per manual test. */
const fs = require('node:fs');
const path = require('node:path');
const out = process.argv[2] || path.join(process.cwd(), 'mco2-manual-test-records.csv');
const cases = [];
let n = 1;
function add(category, title, procedure, input, expected, remarks) {
  for (let run = 1; run <= 3; run++) cases.push({
    testCase: `TC-${String(n).padStart(3, '0')}`, category, procedure: `${title} (execution ${run}/3)`, input, expected,
    actual: 'TO BE RECORDED DURING LIVE TEST', result: 'NOT RUN', remarks
  });
  n++;
}

for (const isolation of ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']) {
  add('Isolation', `${isolation}: dirty-read experiment`, `Session A updates a row without commit; Session B reads the same row using ${isolation}; then Session A rolls back.`, 'Two database sessions; controlled update and rollback.', 'Record whether Session B can observe the uncommitted value; behavior must match the selected DBMS isolation semantics.', 'Capture SQL, timestamps, and both session outputs.');
  add('Isolation', `${isolation}: non-repeatable-read experiment`, `Session A reads a row twice while Session B commits an update between reads.`, 'Two sessions; same primary key; Session B commits between Session A reads.', 'Record whether the second read changes under this isolation level.', 'Keep the row and transaction boundaries identical across levels.');
  add('Isolation', `${isolation}: phantom-read experiment`, `Session A executes the same range query twice while Session B inserts and commits a matching row.`, 'Two sessions; identical range predicate; concurrent insert.', 'Record whether the second range query returns an additional qualifying row.', 'DBMS behavior may vary; document observed behavior rather than assuming.');
  add('Isolation', `${isolation}: concurrent write conflict`, `Two sessions attempt conflicting updates to the same logical record.`, 'Two sessions update the same key; capture wait, block, error, and final value.', 'No silent lost update; final state and transaction outcome are explainable and consistent.', 'Measure elapsed time and note deadlocks/timeouts.');
}

add('Concurrency', 'Concurrent reads', 'Run multiple read-only clients against the same dataset and compare results.', 'At least 10 concurrent readers; same query and data snapshot.', 'Readers complete without inconsistent results; record throughput and latency.', 'Use the same workload size for each run.');
add('Concurrency', 'One writer and multiple readers', 'Run one updating transaction while multiple sessions repeatedly read affected rows.', 'One writer; at least five readers; record isolation level.', 'Readers observe only values permitted by the selected isolation level; no partial transaction state.', 'Record blocking and response-time impact.');
add('Concurrency', 'Concurrent writes', 'Run multiple clients updating distinct and then overlapping records.', 'At least five writers; include overlapping keys.', 'Committed data remains valid; conflicts are handled without lost updates.', 'Capture affected-row counts and transaction outcomes.');
add('Concurrency', 'Update/delete conflict', 'Have one session update a row while another session deletes the same row.', 'Two sessions targeting the same primary key.', 'A deterministic transaction outcome occurs; no corrupted or contradictory record state.', 'Record lock waits, deadlock handling, and final row existence.');

add('Replication', 'Node 2 write replicates to central Node 1', 'Insert/update a uniquely keyed record through Node 2 and verify Node 1 after the configured replication delay.', 'Unique test record written on Node 2.', 'Central Node 1 contains the committed change exactly once.', 'Verify using direct SQL on both nodes.');
add('Replication', 'Node 3 write replicates to central Node 1', 'Insert/update a uniquely keyed record through Node 3 and verify Node 1 after the configured replication delay.', 'Unique test record written on Node 3.', 'Central Node 1 contains the committed change exactly once.', 'Verify using direct SQL on both nodes.');
add('Replication', 'Central write reaches correct partition', 'Write a record through Node 1 whose partition key maps to Node 2; verify Node 2 and non-target partition.', 'Record with known fragmentation key for Node 2.', 'Record is present on the correct partition and absent from the other partition, according to the project fragmentation rule.', 'Repeat with a Node 3 partition key.');
add('Replication', 'Update and delete propagation', 'Update then delete a known record and verify all relevant replicas converge.', 'Existing unique test record; update followed by delete.', 'All relevant nodes converge to the same logical state.', 'Check duplicate delivery/idempotency.');

add('Failure/Recovery', 'Node 2/3 to central replication failure', 'Disconnect or stop central Node 1 while a partition node commits a write.', 'Temporarily unavailable Node 1; committed write on Node 2 or Node 3.', 'Failure is detected; write outcome and queued/pending replication state are recorded without silent data loss.', 'Do not simulate on production data.');
add('Failure/Recovery', 'Central recovery and catch-up', 'Restore Node 1 and allow replication recovery to complete.', 'Restore central DB/network after previous test.', 'Missed committed writes are applied exactly once and nodes converge.', 'Compare keys/checksums before and after catch-up.');
add('Failure/Recovery', 'Central to Node 2/3 replication failure', 'Disconnect a partition node while central Node 1 commits a record for that partition.', 'Temporarily unavailable Node 2 or Node 3; central committed write.', 'Failure is detected and the pending change remains recoverable.', 'Record queue/outbox/replication metadata.');
add('Failure/Recovery', 'Partition recovery and catch-up', 'Restore the partition node and allow central-to-partition synchronization.', 'Restore Node 2 or Node 3 after previous test.', 'Partition receives missed changes exactly once and converges with central data.', 'Validate both row count and selected record values.');

const headers = ['testCase', 'category', 'procedure', 'input', 'expected', 'actual', 'result', 'remarks'];
const csv = [headers.join(','), ...cases.map(row => headers.map(h => `"${String(row[h] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
fs.writeFileSync(out, csv);
console.log(`Created ${cases.length} execution records (${n - 1} scenarios × 3 runs): ${out}`);
