//This file is used to test the CRUD operations of the application. Run node app.js first then open a new terminal 
// and run node crudtest.js to test the CRUD operations. Make sure the server is running before running this file.
// to test each operation, uncomment the corresponding run(...) line and comment out the others. 
// Only one operation can be tested at a time.

const axios = require("axios");

const baseUrl = "http://localhost:3000/api/node1";
const paymentId = 101058; // Replace with the ID returned by POST before testing PUT or DELETE.

function run(request) {
    request
        .then((response) => console.log(response.data))
        .catch((err) => console.error(err.response ? err.response.data : err.message));
}

// IMPORTANT: Keep only one run(...) line uncommented at a time.

//run(axios.get(baseUrl)); // GET all payments from nodes 2 and 3
// run(axios.get(`${baseUrl}/2`)); // GET payments for staff ID 1 (node 2)
// run(axios.post(baseUrl)); // POST a sample payment
// run(axios.put(`${baseUrl}/${paymentId}`)); // PUT: change payment amount to 20
// run(axios.delete(`${baseUrl}/${paymentId}`)); // DELETE a payment
