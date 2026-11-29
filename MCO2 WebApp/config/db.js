

const node1_conn = {
  host: 'localhost',
  user: 'root', // CHANGE THIS TO YOUR MYSQL USERNAME
  password: 'WhoNeedsThumbs?!2006', // change to your MySQL password
  database: 'transactions_sakila', // change to your MySQL database name
};

const node2_conn = {
  host: 'localhost',
  user: 'root', // CHANGE THIS TO YOUR MYSQL USERNAME
  password: 'WhoNeedsThumbs?!2006', // change to your MySQL password
  database: 'transactions_sakila2', // change to your MySQL database name
};

const node3_conn = {
  host: 'localhost',
  user: 'root', // CHANGE THIS TO YOUR MYSQL USERNAME
  password: 'WhoNeedsThumbs?!2006', // change to your MySQL password
  database: 'transactions_sakila3', 
};

module.exports = { node1_conn, node2_conn, node3_conn };