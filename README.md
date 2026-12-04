# Distributed-Database-Project

Install the following before running:

npm install

npm install axion

npm install mysql2

npm install cors

To run locally type in the terminal

node app.js

NOTE: Change password in MCO2 WebApp\config\db.js to your password in MySQL


## Database initialization and heartbeat integration update

The `[MCO2] Set up DB.sql` script now creates a `trans_logs` table in each of the three databases. The full `[MCO2] Set up DB.sql` script is destructive: it drops and reloads the `payments` and `trans_logs` tables. Run it only when intentionally rebuilding the sample databases, after backing up any data you need. For existing deployments, run the non-destructive `[MCO2] Add transaction logs.sql` migration instead; it creates missing log tables without dropping existing data.

The heartbeat monitor is integrated into `MCO2 WebApp/app.js` and is available at `GET /api/monitoring/heartbeat`, `GET /api/monitoring/status`, and `POST /api/monitoring/check-now`. Configure `NODE_ID` as `1`, `2`, or `3`, and configure all three `NODE1_BASE_URL`, `NODE2_BASE_URL`, and `NODE3_BASE_URL` values on every app instance. The monitor accepts `NODE1`/`NODE2`/`NODE3` as `NODE_ID` values too.

Copy `.env.example` to `.env` and set deployment-specific database credentials and `REDIS_URL`. The previously bundled `.env` was intentionally excluded from this updated archive because it contained a database password. Rotate that password if the old archive was shared or committed.
