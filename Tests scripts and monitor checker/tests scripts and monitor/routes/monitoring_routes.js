'use strict';

const express = require('express');

/** Mount with app.use('/api/monitoring', createMonitoringRouter(monitor)). */
function createMonitoringRouter(monitor) {
  const router = express.Router();

  router.get('/heartbeat', (req, res) => {
    res.status(200).json({
      ok: true,
      nodeId: process.env.NODE_ID || 'UNSPECIFIED',
      timestamp: new Date().toISOString(),
      source: req.get('x-heartbeat-source') || null
    });
  });

  router.get('/status', (req, res) => {
    res.status(200).json(monitor.getStatus());
  });

  router.post('/check-now', async (req, res, next) => {
    try {
      res.status(200).json(await monitor.checkAll());
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = { createMonitoringRouter };
