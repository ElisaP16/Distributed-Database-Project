// Database configurations for the three nodes.
//
// Local: Defaults to localhost and root.
// Set DB_PASSWORD before running:
//   set DB_PASSWORD=your_local_password
//   node app.js
//
// Servers: Use each node's 10.20.200.x address.
// The mco2 user only allows connections from these addresses.
// Environment variables are configured in /etc/mco2.env.

function nodeConfig(n, defaults) {
  // Environment variable prefix for this node.
  const prefix = `NODE${n}_`;

  return {
    // Connection details.
    host: process.env[prefix + 'HOST'] || 'localhost',
    port: Number(process.env[prefix + 'PORT'] || 3306),

    // Database credentials.
    user: process.env[prefix + 'USER'] || 'root',
    password: process.env[prefix + 'PASSWORD'] ?? process.env.DB_PASSWORD ?? 'yehey123',

    // Database name.
    database: process.env[prefix + 'DATABASE'] || defaults.database,

    // Connection options.
    connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT || 3000),
    waitForConnections: true,
    connectionLimit: 10,
  };
}

// Node configurations.
const node1_conn = nodeConfig(1, { database: 'transactions_sakila' });
const node2_conn = nodeConfig(2, { database: 'transactions_sakila2' });
const node3_conn = nodeConfig(3, { database: 'transactions_sakila3' });

// Export configurations.
module.exports = { node1_conn, node2_conn, node3_conn };
