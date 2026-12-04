# MCO2 Test Plan — Transactions Management

## Test environment and safety

- Use a dedicated test copy of the three databases. The test runner performs inserts, updates, deletes, and simulated node outages.
- Deploy the same app version on the intended nodes. Configure `NODE1_HOST`/`NODE2_HOST`/`NODE3_HOST`, database names, credentials, `NODE_ID`, and a shared `REDIS_URL`.
- Confirm the three MySQL servers are reachable from the app servers and the configured database accounts have the required permissions.
- Ensure the horizontal partition rule matches the setup SQL: Node 2 has `customer_id <= 485`; Node 3 has `customer_id > 485`.
- Set `GLOBAL TRANSACTION ISOLATION LEVEL` on each independent MySQL server. The supplied setup script's `SET GLOBAL` affects only the server receiving that SQL session.
- Record exact app build/commit, DB versions, isolation level, server addresses (redact secrets), test date, and tester.

## Automated HTTP scenarios

Run `node run-mco2-integration-tests.js`. Every scenario is repeated at least three times. The script saves raw JSON and CSV evidence.

| ID | Requirement | Automated procedure | Pass criteria |
|---|---|---|---|
| TC-01 | Step 3 Case 1 | 8 overlapping GET requests for one payment | All reads return the same complete row |
| TC-02 | Step 3 Case 2 | One update overlaps with 8 readers | Writer commits; readers get valid rows; final committed value is visible |
| TC-03 | Step 3 Case 3 | 3 concurrent updates target one payment | At least one succeeds; final row contains one complete submitted value |
| TC-04 | Additional conflict | Update and delete overlap on one payment | Final state is either a valid row or absent, never malformed |
| TC-05 | Partition coverage | Create for a customer in Node 2 range through central API | Row visible through logical read; status consistent |
| TC-06 | Partition coverage | Create for a customer in Node 3 range through central API | Row visible through logical read; status consistent |
| TC-07 | Replication | Update then delete a record | Updated value is visible; deleted row disappears |
| TC-08 | Step 4 Case 1 | Simulate Node 1 down; create for Node 2 customer | Branch accepts write and response says `queuedFor: 1` |
| TC-09 | Step 4 Case 2 | Restore Node 1 and call recovery | Queued changes replay; pending count clears |
| TC-10 | Step 4 Case 3 | Simulate Node 2 down; central write for Node 2 range | Write response says `queuedFor: 2` |
| TC-11 | Step 4 Case 4 | Restore Node 2 and call recovery | Missed changes replay; pending count clears |
| TC-12 | Step 4 Case 3 | Simulate Node 3 down; central write for Node 3 range | Write response says `queuedFor: 3` |
| TC-13 | Step 4 Case 4 | Restore Node 3 and call recovery | Missed changes replay; pending count clears |
| TC-FINAL | Final invariant | Restore all nodes and check status | All online, `pendingTotal=0`, `consistent=true` |

**Important interpretation:** TC-05/06 verify central-origin writes routed into the two customer ranges. They do not verify a write originating from Node 2/3 and replicating to Node 1. The uploaded code has no branch-origin write endpoint when Node 1 is online. That is an implementation gap to resolve before claiming complete Step 3 replication coverage.

## Manual SQL concurrency tests — required for isolation-level evidence

The HTTP runner cannot prove dirty-read, non-repeatable-read, phantom-read, lock, or serializability behavior. Execute the following with two independent SQL clients connected to the same MySQL server and same test row. Repeat each experiment three times at each isolation level you intend to compare (at minimum, the configured level; ideally all four levels).

Create a disposable row with a unique `payment_id` or use a dedicated test table. Never use a live Sakila payment. Replace `:id` and values with real test values.

### SQL-M1: Dirty read (Step 3 supporting isolation evidence)

**Session A**
```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; -- repeat for each level
START TRANSACTION;
UPDATE payments SET amount = 88.88 WHERE payment_id = :id;
-- Do not commit yet.
```

**Session B**
```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; -- same level
START TRANSACTION;
SELECT amount FROM payments WHERE payment_id = :id;
COMMIT;
```

Record whether B sees A's uncommitted value. Then in A:
```sql
ROLLBACK;
```
Pass criterion is not “dirty reads never happen” for every isolation level; the observed result must match the DBMS semantics for the level being tested. At READ COMMITTED and stronger, B should not see A's uncommitted value.

### SQL-M2: Non-repeatable read

**Session A**
```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
START TRANSACTION;
SELECT amount FROM payments WHERE payment_id = :id;
-- Pause after the first read.
```

**Session B**
```sql
START TRANSACTION;
UPDATE payments SET amount = 77.77 WHERE payment_id = :id;
COMMIT;
```

**Session A**
```sql
SELECT amount FROM payments WHERE payment_id = :id;
COMMIT;
```
Record whether A's second read changes. Repeat with REPEATABLE READ and SERIALIZABLE and document observed DBMS behavior.

### SQL-M3: Phantom read

**Session A**
```sql
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
START TRANSACTION;
SELECT COUNT(*) FROM payments WHERE customer_id = :test_customer;
-- Pause.
```

**Session B**
```sql
INSERT INTO payments (customer_id, amount, payment_date, staff_id)
VALUES (:test_customer, 9.99, NOW(), 1);
COMMIT;
```

**Session A**
```sql
SELECT COUNT(*) FROM payments WHERE customer_id = :test_customer;
COMMIT;
```
Record whether the second range query sees the inserted row. Repeat under READ COMMITTED and SERIALIZABLE.

### SQL-M4: Conflicting writes / lost update

**Session A**
```sql
START TRANSACTION;
SELECT amount FROM payments WHERE payment_id = :id FOR UPDATE;
UPDATE payments SET amount = 11.11 WHERE payment_id = :id;
-- Pause before commit.
```

**Session B**
```sql
START TRANSACTION;
UPDATE payments SET amount = 22.22 WHERE payment_id = :id;
COMMIT;
```

Then commit Session A and record whether B blocks, times out, or deadlocks, and the final value. Repeat with reversed start order. A pass requires a valid, explainable serialization/conflict outcome and no silent partial update.

## Direct database verification — do not rely on row counts alone

Run against the actual three databases after initial setup, after each replication scenario, and after recovery.

### Fragmentation and no overlap

```sql
SELECT
  (SELECT COUNT(*) FROM transactions_sakila.payments) AS node1_count,
  (SELECT COUNT(*) FROM transactions_sakila2.payments) AS node2_count,
  (SELECT COUNT(*) FROM transactions_sakila3.payments) AS node3_count,
  (SELECT COUNT(*) FROM transactions_sakila2.payments a
    JOIN transactions_sakila3.payments b USING (payment_id)) AS overlap;
```

Expected: `node1_count = node2_count + node3_count`; `overlap = 0`.

### Fragment predicate validation

```sql
SELECT COUNT(*) AS bad_node2_rows
FROM transactions_sakila2.payments WHERE customer_id > 485;

SELECT COUNT(*) AS bad_node3_rows
FROM transactions_sakila3.payments WHERE customer_id <= 485;
```

Expected: both zero.

### Set difference (stronger than counts)

```sql
-- Rows in central but missing from either fragment:
SELECT c.payment_id
FROM transactions_sakila.payments c
LEFT JOIN transactions_sakila2.payments n2 USING (payment_id)
LEFT JOIN transactions_sakila3.payments n3 USING (payment_id)
WHERE n2.payment_id IS NULL AND n3.payment_id IS NULL;

-- Rows in fragments but missing from central:
SELECT f.payment_id
FROM (
  SELECT payment_id FROM transactions_sakila2.payments
  UNION ALL
  SELECT payment_id FROM transactions_sakila3.payments
) f
LEFT JOIN transactions_sakila.payments c USING (payment_id)
WHERE c.payment_id IS NULL;
```

Expected: both queries return zero rows. For full value consistency, compare all five columns by joining each fragment to central on `payment_id` and checking `customer_id`, `amount`, `payment_date`, and `staff_id` using null-safe comparisons.

### Pending recovery queue

```sql
SELECT 'N1' AS node_name, COUNT(*) AS pending
FROM transactions_sakila.trans_logs WHERE replication_status='PENDING'
UNION ALL
SELECT 'N2', COUNT(*) FROM transactions_sakila2.trans_logs
WHERE primary_down_at IS NOT NULL AND replication_status='PENDING'
UNION ALL
SELECT 'N3', COUNT(*) FROM transactions_sakila3.trans_logs
WHERE primary_down_at IS NOT NULL AND replication_status='PENDING';
```

Expected after successful recovery: all pending counts are zero.

## Step 4 failure injection procedures

For each failure scenario, record:
1. Timestamp when node is declared down and when it returns.
2. Which transaction was accepted and its returned payment ID.
3. Whether it was committed locally and which `trans_logs` row was created.
4. The queued/pending status before recovery.
5. Recovery start/end times and replay count.
6. Final row values and replication log status on every affected DB.
7. Whether reads/writes remained available and what users saw.

Run the app's simulated outage toggles first. If demonstrating an actual MySQL/network crash, do so only on the disposable environment and separately from the simulated test; the UI toggle does not physically stop the DB server.

## Three-run evidence template

For every TC and each of its three executions, preserve:
- Input payment/customer IDs (use unique IDs per run).
- SQL/API request and response, with credentials redacted.
- Start/end timestamps and elapsed time.
- Expected result and actual result.
- Final SQL verification output from the relevant nodes.
- PASS / FAIL / BLOCKED with reason.
- Screenshot/log reference for the presentation and report.

Do not mark a test PASS from a toast message alone. A PASS needs the asserted behavior and database-side verification.
