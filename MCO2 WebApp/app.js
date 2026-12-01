const cors = require('cors');
const express = require('express');
const app = express();
const path = require('path');
const port = process.env.PORT || 3000;
// const db = require('./config/db');
const connectionPool = require('./config/connectionPool');

app.use(express.static(path.join(__dirname, 'public')));

app.use(cors({
  origin: ['http://localhost:3000'] //CHANGE THIS TO THE DOMAIN ONCE DEPLOYED
}));

app.use(express.json());

//ADD ROUTES BELOW

var node1Routes = require('./routes/node_routes');
var apiRoutes = require('./routes/api_routes');
app.use('/api/node1', node1Routes);
app.use('/api', apiRoutes);

app.post('/api/data', (req, res) => {
  const data = req.body;
  // Process the data (e.g., save to database)
  res.status(201).json({ message: 'Data received', data });
});

connectionPool.init(); // Initialize the connection pool

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(port, () => {
  console.log(`Server running on http://localhost:${port}`);
});
