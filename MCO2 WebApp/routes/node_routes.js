var express = require('express');
var router = express.Router();
// var connection = require('../config/db');
const connection = require('../config/connectionPool');

//GET is for searching and retrieving data, 
// POST is for inserting new data, 
// PUT is for updating existing data,  
// DELETE is for removing data.

//==========GET FUNCS================
//SELECT ALL
router.get('/', async function(req, res) {
    try {
        const [node2Payments] = await connection
            .getPool('pool2')
            .promise()
            .query('SELECT * FROM payments');
        const [node3Payments] = await connection
            .getPool('pool3')
            .promise()
            .query('SELECT * FROM payments');

        res.status(200).json({
            message: 'Sample data retrieved from payments',
            data: [...node2Payments, ...node3Payments]
        });
    } catch (err) {
        console.error('Error occurred while selecting sample data from payments: ', err);
        res.status(500).json({ error: 'Error occurred while selecting sample data from payments' });
    }
});

//SELECT ALL BY STAFF ID
router.get('/:staff_id', function(req, res, next) {
    const staffId = req.params.staff_id;

    var pool = ''; // Default pool

    if (req.params.staff_id == '1') { // send the query to node 2
        pool = 'pool2';
    }else if (req.params.staff_id == '2') { //send the query to node 3
        pool = 'pool3';
    }

    connection
        .getPool(pool)
        .query('SELECT * FROM payments WHERE staff_id = ?', [staffId], function(err, result) {
            if (err) {
                console.error('Error occurred while SELECTING payment data by staff ID: ', err);
                return res.status(500).json({ error: 'Error occurred while selecting payment data by staff ID' });
            } else {
                console.log('Payment data retrieved for staff ID ' + staffId + ': ', result);
                res.status(200).json({ message: 'Payment data retrieved for staff ID ' + staffId, data: result });
            }
        });

    console.log('Pool used:' + pool + ' for staff ID: ' + staffId);
});

//=========POST FUNC=========
router.post('/', function(req, res, next) {
    const sample_insert = {
        customer_id: 3,
        amount: 10.00,
        payment_date: new Date('2005-05-25 11:30:37'),
        staff_id: 1
    }

    connection
        .getPool('pool1')
        .query('INSERT INTO payments SET ?', sample_insert, function(err, result) {
            if (err) {
                console.error('Error occurred while inserting sample data into payments: ', err);
                return res.status(500).json({ error: 'Error occurred while inserting sample data into payments' });
            } else {
                console.log('Sample data inserted into payments with ID: ', result.insertId);
                res.status(201).json({ message: 'Sample data inserted into payments', id: result.insertId });
            }
    });
});

//PUT FUNC
router.put('/:id', function(req, res, next) {
    const paymentId = req.params.id;
    
    const updatedData = {
        amount: 60.00 // Example of updating the amount
    };

    connection
        .getPool('pool1')
        .query('UPDATE payments SET ? WHERE payment_id = ?', [updatedData, paymentId], function(err, result) {
            if (err) {
                console.error('Error occurred while updating payment: ', err);
                return res.status(500).json({ error: 'Error occurred while updating payment' });
            } else {
                console.log('Payment updated with ID: ', paymentId);
                res.status(200).json({ message: 'Payment updated', id: paymentId });
            }
        });
});

//DELETE FUNC
router.delete('/:id', function(req, res, next) {
    const paymentId = req.params.id;

    connection
        .getPool('pool1')
        .query('DELETE FROM payments WHERE payment_id = ?', [paymentId], function(err, result) {
            if (err) {
                console.error('Error occurred while deleting payment: ', err);
                return res.status(500).json({ error: 'Error occurred while deleting payment' });
            } else {
                console.log('Payment deleted with ID: ', paymentId);
                res.status(200).json({ message: 'Payment deleted', id: paymentId });
            }
        });
});

module.exports = router;
