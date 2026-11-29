const dbConfig = require('./db');
const mysql = require('mysql2');

const connectionPool = {

    pool1: null,
    pool2: null,
    pool3: null,

    init: function () {
        // console.log('Initializing connection pool...');
        this.pool1 = mysql.createPool(dbConfig.node1_conn);
        this.pool2 = mysql.createPool(dbConfig.node2_conn);
        this.pool3 = mysql.createPool(dbConfig.node3_conn);
    },

    getPool: function (poolName) {
        return this[poolName];
    }
}
module.exports = connectionPool; 