var express = require('express');
var router = express.Router();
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
router.post('/', async function(req, res, next) {
    const sample_insert = {
        customer_id: 3,
        amount: 600.00,
        payment_date: new Date('2005-05-25 11:30:37'),
        staff_id: 1
    }

    const replicaPool = { 1: 'pool2', 2: 'pool3' }[sample_insert.staff_id];
    if (!replicaPool) {
        console.error('No replica pool configured for staff ID: ', sample_insert.staff_id);
        return res.status(500).json({ error: 'No replica pool configured for this payment' });
    }

    let sourceResult;
    try {
        [sourceResult] = await connection
            .getPool('pool1')
            .promise()
            .query('INSERT INTO payments SET ?', sample_insert);

        await connection
            .getPool(replicaPool)
            .promise()
            .query('INSERT INTO payments SET ?', {
                ...sample_insert,
                payment_id: sourceResult.insertId
            });

        console.log('Sample data inserted with ID: ', sourceResult.insertId, ' into pool1 and ', replicaPool);
        return res.status(201).json({
            message: 'Sample data inserted',
            id: sourceResult.insertId,
            staff_id: sample_insert.staff_id,
            replica_pool: replicaPool
        });
    } catch (err) {
        console.error('Error occurred while inserting sample data into payments: ', err);

        if (sourceResult) {
            try {
                await connection
                    .getPool('pool1')
                    .promise()
                    .query('DELETE FROM payments WHERE payment_id = ?', [sourceResult.insertId]);
            } catch (rollbackError) {
                console.error('Error occurred while rolling back payment from pool1: ', rollbackError);
                return res.status(500).json({
                    error: 'Replica insert failed and rollback from pool1 failed; payment may remain in pool1',
                    id: sourceResult.insertId
                });
            }
        }

        return res.status(500).json({ error: 'Error occurred while inserting sample data into payments' });
    }
});

//========PUT FUNC=====
router.put('/:id', async function(req, res, next) {
    const paymentId = req.params.id;
    
    const updatedData = {
        amount: 60.00 // Example of updating the amount
    };

    try{
        const [payments] = await connection
            .getPool('pool1')
            .promise()
            .query('SELECT staff_id FROM payments WHERE payment_id = ?', [paymentId]);

        if (payments.length === 0) {
            return res.status(404).json({ error: 'Payment not found' });
        }

        const staffId = payments[0].staff_id;
        const replicaPool = { 1: 'pool2', 2: 'pool3' }[staffId];

        if (!replicaPool) {
            console.error('No replica pool configured for staff ID: ', staffId);
            return res.status(500).json({ error: 'No replica pool configured for this payment' });
        }

        const [replicaResult] = await connection
            .getPool(replicaPool)
            .promise()
            .query('UPDATE payments SET ? WHERE payment_id = ?', [updatedData, paymentId]);

        if (replicaResult.affectedRows === 0) {
            return res.status(409).json({ error: 'Payment not found in the selected replica database' });
        }

        const [sourceResult] = await connection
            .getPool('pool1')
            .promise()
            .query('UPDATE payments SET ? WHERE payment_id = ?', [updatedData, paymentId]);

        if (sourceResult.affectedRows === 0) {
            return res.status(404).json({ error: 'Payment not found' });
        }

        console.log('Payment updated with ID: ', paymentId, ' from pool1 and ', replicaPool);
        res.status(200).json({ message: 'Payment updated', id: paymentId, staff_id: staffId, replica_pool: replicaPool });
    }catch (err) {
        console.error('Error occurred while updating payment: ', err);
        res.status(500).json({ error: 'Error occurred while updating payment' });
    }

    // connection
    //     .getPool('pool1')
    //     .query('UPDATE payments SET ? WHERE payment_id = ?', [updatedData, paymentId], function(err, result) {
    //         if (err) {
    //             console.error('Error occurred while updating payment: ', err);
    //             return res.status(500).json({ error: 'Error occurred while updating payment' });
    //         } else {
    //             console.log('Payment updated with ID: ', paymentId);
    //             res.status(200).json({ message: 'Payment updated', id: paymentId });
    //         }
    //     });
});

//=======DELETE FUNC========
router.delete('/:id', async function(req, res) {
    const paymentId = req.params.id;

    try {
        const [payments] = await connection
            .getPool('pool1')
            .promise()
            .query('SELECT staff_id FROM payments WHERE payment_id = ?', [paymentId]);

        if (payments.length === 0) {
            return res.status(404).json({ error: 'Payment not found' });
        }

        const staffId = payments[0].staff_id;
        const replicaPool = { 1: 'pool2', 2: 'pool3' }[staffId];

        if (!replicaPool) {
            console.error('No replica pool configured for staff ID: ', staffId);
            return res.status(500).json({ error: 'No replica pool configured for this payment' });
        }

        const [replicaResult] = await connection
            .getPool(replicaPool)
            .promise()
            .query('DELETE FROM payments WHERE payment_id = ?', [paymentId]);

        if (replicaResult.affectedRows === 0) {
            return res.status(409).json({ error: 'Payment not found in the selected replica database' });
        }

        const [sourceResult] = await connection
            .getPool('pool1')
            .promise()
            .query('DELETE FROM payments WHERE payment_id = ?', [paymentId]);

        if (sourceResult.affectedRows === 0) {
            return res.status(404).json({ error: 'Payment not found' });
        }

        console.log('Payment deleted with ID: ', paymentId, ' from pool1 and ', replicaPool);
        res.status(200).json({ message: 'Payment deleted', id: paymentId, staff_id: staffId, replica_pool: replicaPool });
    } catch (err) {
        console.error('Error occurred while deleting payment: ', err);
        res.status(500).json({ error: 'Error occurred while deleting payment' });
    }
});

module.exports = router;
