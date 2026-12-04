# MCO2 Test Suite and ZIP Audit

## Files
- `run-mco2-integration-tests.js` — repeatable test runner for the actual API found in the uploaded project.
- `MCO2_TEST_PLAN.md` — requirements traceability, manual two-session SQL tests, direct database checks, failure injection, and evidence checklist.

## Run
Node.js 18+ is required. Run against a disposable/test deployment because the script creates, updates, deletes records, and simulates outages.

PowerShell:
```powershell
$env:MCO2_BASE_URL = "https://your-deployed-app.example"
$env:TEST_REPEATS = "3"
$env:MCO2_CUSTOMER_CUTOFF = "485"
node .\run-mco2-integration-tests.js
```

macOS/Linux:
```bash
MCO2_BASE_URL=https://your-deployed-app.example TEST_REPEATS=3 \
MCO2_CUSTOMER_CUTOFF=485 node ./run-mco2-integration-tests.js
```

The runner enforces at least three repetitions and writes timestamped JSON and CSV evidence into `mco2-test-results/`.

Optional variables: `TEST_TIMEOUT_MS` (default 10000), `REPLICATION_WAIT_MS` (1500), `MCO2_NODE2_CUSTOMER_ID` (1), `MCO2_NODE3_CUSTOMER_ID` (486), `MCO2_TEST_STAFF_ID` (1), `TEST_OUTPUT_DIR`.

## Audit of uploaded ZIP

### Implemented in the code
- Three MySQL connection pools (`pool1`, `pool2`, `pool3`).
- One five-column `payments` table with horizontal fragmentation: Node 2 `customer_id <= 485`; Node 3 `customer_id > 485`; Node 1 central full copy.
- `trans_logs` on each database.
- CRUD API, node reachability monitor, simulated node toggles, replication log, recovery replay, Redis-backed maintenance/recovery coordination.
- UI CRUD and recovery controls.

### Gaps / caveats that matter to the rubric
1. **Branch-origin writes are not implemented for normal operation.** In `routes/api_routes.js`, `executeDistributedWrite()` writes to Node 1 whenever it is reachable. It writes to a branch only when Node 1 is down, then queues that write for central recovery. There is no API parameter/endpoint to make a write originate at Node 2 or Node 3 while Node 1 is online. This means the required ordinary Node 2/3 -> Node 1 replication demonstration is not covered by the current API.
2. The integration runner's TC-05/06 validate central API writes routed into the two customer ranges. They do not claim to validate branch-origin replication.
3. API concurrency tests do not prove SQL isolation behavior. Dirty reads, non-repeatable reads, phantom reads, lock waits, and serializable outcomes require the two-session SQL procedures in `MCO2_TEST_PLAN.md`.
4. `/api/status` primarily uses row-count equality and pending log counts. Equal counts do not prove equal row sets or values. Use the set-difference and column comparison SQL in the plan.
5. `SET GLOBAL TRANSACTION ISOLATION LEVEL REPEATABLE READ` in the SQL setup script applies only to the MySQL server on which it is run. If the three nodes are separate MySQL servers, run the setting on each.
6. The ZIP contains no evidence that the app is deployed to three separate hosts or that the integration suite has been executed against the deployed system.
7. `package.json` has no test suite (`npm test` is configured to fail intentionally); `crudtest.js` is a manual single-operation sample, not a full test suite.
8. The additional monitor folder's README describes heartbeat endpoints and integration steps, but the uploaded `app.js` does not mount that monitor router.
9. The uploaded `.env` includes a default database password. Remove secrets from source control and rotate any real credential.

**Important:** I have inspected the source ZIP but have not executed the test runner against your hosted databases. No test is being represented as passed. Run it on the deployed test environment and retain the generated JSON/CSV plus SQL evidence for the technical report.
