const cors = require('cors');
const express = require('express');
const app = express();
const path = require('path');
const port = process.env.PORT || 3000;
// const db = require('./config/db');
const connectionPool = require('./config/connectionPool');
const { nodeConnectionMonitor } = require('./services/nodeConnectionMonitor');
const sharedCoordinator = require('./services/sharedCoordinator');
const { HeartbeatMonitor } = require('./services/heartbeatMonitor');
const { createMonitoringRouter } = require('./routes/monitoring_routes');

const heartbeatMonitor = new HeartbeatMonitor();

app.use(express.static(path.join(__dirname, 'public')));

app.use(cors({
  origin: ['http://localhost:3000'] //CHANGE THIS TO THE DOMAIN ONCE DEPLOYED
}));

app.use(express.json());
app.use('/api/monitoring', createMonitoringRouter(heartbeatMonitor));

//ADD ROUTES BELOW

var apiRoutes = require('./routes/api_routes');
var node1Routes = require('./routes/node_routes');
app.use('/api/node1', apiRoutes.sharedMaintenanceMiddleware);
app.use('/api/node1', node1Routes);
app.use('/api', apiRoutes);
app.use('/api/payments', node1Routes);

app.get('/api/status', async (req, res) => {
  try {
    const [node1Rows] = await connectionPool.getPool('pool1').promise().query('SELECT COUNT(*) AS total FROM payments');
    const [node2Rows] = await connectionPool.getPool('pool2').promise().query('SELECT COUNT(*) AS total FROM payments');
    const [node3Rows] = await connectionPool.getPool('pool3').promise().query('SELECT COUNT(*) AS total FROM payments');
    const node1Count = Number(node1Rows[0].total);
    const node2Count = Number(node2Rows[0].total);
    const node3Count = Number(node3Rows[0].total);

    res.status(200).json({
      consistent: node1Count === node2Count + node3Count,
      pendingTotal: 0,
      totalRows: node1Count
    });
  } catch (err) {
    console.error('Error occurred while checking database consistency: ', err);
    res.status(500).json({ error: 'Error occurred while checking database consistency' });
  }
});

app.post('/api/data', (req, res) => {
  const data = req.body;
  // Process the data (e.g., save to database)
  res.status(201).json({ message: 'Data received', data });
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

async function start() {
  connectionPool.init();
  await sharedCoordinator.connect();
  nodeConnectionMonitor.start();
  heartbeatMonitor.start();

  const server = app.listen(port, () => {
    console.log(`Server running on http://localhost:${port}`);
  });
  server.on('close', () => {
    nodeConnectionMonitor.stop();
    heartbeatMonitor.stop();
    void sharedCoordinator.close().catch((err) => {
      console.error('Failed to close Redis coordinator:', err);
    });
  });
}

process.once('SIGTERM', () => heartbeatMonitor.stop());
process.once('SIGINT', () => heartbeatMonitor.stop());

start().catch((err) => {
  console.error('Failed to start application:', err);
  process.exitCode = 1;
});
