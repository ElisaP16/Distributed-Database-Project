# MCO2 Heartbeat Monitor and Test Scripts

This add-on package is intended for a third-year Advanced Database Systems MCO2 three-node project. It contains only the heartbeat-monitor integration files, test scripts, and documentation. It does **not** replace the existing web application, CRUD routes, database configuration, or replication implementation.

## Package structure

```text
services/heartbeatMonitor.js
routes/monitoring_routes.js
public/js/node-status-panel.js
scripts/run-mco2-tests.js
scripts/run-manual-mco2-tests.js
docs/MCO2_TEST_PLAN.md
docs/TEST_REQUIREMENTS_MATRIX.md
```

## Requirements

- Node.js 18 or later.
- Existing Express application on each of the three nodes.
- Existing application must already have its database connection and replication logic.
- Network access between node web servers for heartbeat requests.

## Install into each existing node deployment

Copy the `services`, `routes`, and `public/js` directories into the matching directories of the existing application. Copy the `scripts` and `docs` directories to the project root. Do not create another website or hosting service: the monitor runs inside each existing Node 1/2/3 web-app process.

In each node's existing `app.js`, after `app` is created and before the server begins accepting traffic, add:

```js
const { HeartbeatMonitor } = require('./services/heartbeatMonitor');
const { createMonitoringRouter } = require('./routes/monitoring_routes');

const heartbeatMonitor = new HeartbeatMonitor();
app.use('/api/monitoring', createMonitoringRouter(heartbeatMonitor));

// Start once when this node's existing web application starts.
heartbeatMonitor.start();

// During graceful shutdown, stop the interval before closing the server.
process.once('SIGTERM', () => heartbeatMonitor.stop());
process.once('SIGINT', () => heartbeatMonitor.stop());
```

If the application already has graceful-shutdown handlers, add `heartbeatMonitor.stop()` to those handlers rather than registering duplicate shutdown logic. Do not call `start()` separately for every request. If your app creates multiple server instances in one process, start only one monitor instance per node process.

## Environment variables

Set these in each node's existing hosting environment. Use the same three base URLs on all nodes; set `NODE_ID` differently on each deployment.

| Variable | Example / default | Purpose |
|---|---|---|
| `NODE_ID` | `NODE1` / `NODE2` / `NODE3` | Identifies this deployment |
| `NODE1_BASE_URL` | `https://node1.example.com` | Node 1 application base URL |
| `NODE2_BASE_URL` | `https://node2.example.com` | Node 2 application base URL |
| `NODE3_BASE_URL` | `https://node3.example.com` | Node 3 application base URL |
| `HEARTBEAT_INTERVAL_MS` | `5000` | Heartbeat polling interval |
| `HEARTBEAT_TIMEOUT_MS` | `2500` | Per-probe timeout |
| `HEARTBEAT_FAILURE_THRESHOLD` | `2` | Failed probes before DOWN |

The monitor excludes the local node from peer probes. Configure the URLs using the actual deployed HTTPS addresses. Do not commit credentials or `.env` files to GitHub.

## Endpoints

- `GET /api/monitoring/heartbeat` — lightweight peer liveness response.
- `GET /api/monitoring/status` — current peer status and timestamps.
- `POST /api/monitoring/check-now` — immediately probe configured peers.

The heartbeat confirms that the web application can answer an HTTP request; it is not a substitute for a database-readiness check.

## Optional status panel

Add this element to an existing page where the status panel should appear:

```html
<section id="node-status-panel"></section>
```

Load the script from the existing app's static assets:

```html
<script src="/js/node-status-panel.js" defer></script>
```

It polls the local status endpoint every five seconds. This is an optional UI component; no separate monitor page is created.

## Run automated tests

Set the three deployed base URLs in the shell, then run:

```bash
node scripts/run-mco2-tests.js
```

PowerShell example:

```powershell
$env:NODE1_BASE_URL = 'https://node1.example.com'
$env:NODE2_BASE_URL = 'https://node2.example.com'
$env:NODE3_BASE_URL = 'https://node3.example.com'
node .\scripts\run-mco2-tests.js
```

By default, each automated check runs three times. Set `TEST_REPEATS` to override the count. Results are written as timestamped JSON and CSV files in `test-results/`.

### Optional CRUD and cross-node visibility check

The actual project API schema was not available when this add-on was assembled, so the runner does not invent a table payload. Set a valid JSON payload matching the application's required fields. The assumed API contract is `POST /api/{node}` and `GET /api/{node}/:id`; adjust `NODE1_API_PATH`, `NODE2_API_PATH`, and `NODE3_API_PATH` if needed.

```powershell
$env:MCO2_TEST_PAYLOAD_JSON = '{"name":"MCO2 test record","category":"TEST"}'
$env:MCO2_TEST_ID_FIELD = 'id'
$env:MCO2_WRITE_NODE = 'NODE2'
node .\scripts\run-mco2-tests.js
```

The app must return or accept the key field configured by `MCO2_TEST_ID_FIELD`. If your endpoint uses a different response envelope or route structure, adapt the runner to that documented API contract before treating CRUD tests as valid.

## Generate manual test records

```bash
node scripts/run-manual-mco2-tests.js
```

This creates a CSV with three execution rows per scenario. Fill in actual outputs and mark each row PASS, FAIL, or BLOCKED after performing the experiment. It includes isolation experiments for all four required levels, concurrency experiments, replication, and both directions of failure/recovery.

## Academic and testing integrity

A test script is not proof of compliance until it has been run against the actual deployment. The automated checks validate monitoring endpoints and peer configuration. Isolation-level behavior, transactional concurrency, replication correctness, and crash/recovery catch-up require live multi-session/database tests and direct SQL verification. Use the traceability matrix and test plan to collect reproducible evidence. Do not report unexecuted tests as passed.
