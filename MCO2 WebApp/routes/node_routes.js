var express = require('express');
var router = express.Router();
const connection = require('../config/connectionPool');

function getReplicaPool(customerId) {
    return customerId <= 485 ? 'pool2' : 'pool3';
}

//GET is for searching and retrieving data, 
// POST is for inserting new data, 
// PUT is for updating existing data,  
// DELETE is for removing data.

//==========GET FUNCS================
//SELECT ALL
router.get('/', async function(req, res) {
    try {
        const [node2Payments] = await connection //select from node 1
            .getPool('pool1')
            .promise()
            .query('SELECT * FROM payments');

        res.status(200).json({
            message: 'Sample data retrieved from payments',
            //data: [...node2Payments, ...node3Payments]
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
    const body = req.body || {};
    const customerId = Number(body.customer_id);
    const amountText = String(body.amount);
    const amount = Number(body.amount);
    const staffId = Number(body.staff_id);

    if (!Number.isInteger(customerId) || customerId < 1 || customerId > 9999) { //checking that the input for id is within the range of 1 to 9999
        return res.status(400).json({ error: 'Customer ID must be an integer from 1 to 9999' });
    }
    if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(amountText) || !Number.isFinite(amount) || amount <= 0 || amount > 999.99) {//checks that amount is within range and accounts for decimal point
        return res.status(400).json({ error: 'Amount must be between 0.01 and 999.99 with at most two decimal places' });
    }
    if (!Number.isInteger(staffId) || ![1, 2].includes(staffId)) {
        return res.status(400).json({ error: 'Staff ID must be 1 or 2' });
    }

    const dateMatch = typeof body.payment_date === 'string'
        ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(body.payment_date) // matches the datetime-local format
        : null;
    if (!dateMatch) {
        return res.status(400).json({ error: 'Payment date must be a valid datetime-local value' });
    }

    //validate date and time
    const [, year, month, day, hour, minute, seconds = '00'] = dateMatch;
    const parsedDate = new Date(Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(seconds)
    ));
    if (
        Number(year) < 1000 ||
        parsedDate.getUTCFullYear() !== Number(year) ||
        parsedDate.getUTCMonth() !== Number(month) - 1 ||
        parsedDate.getUTCDate() !== Number(day) ||
        parsedDate.getUTCHours() !== Number(hour) ||
        parsedDate.getUTCMinutes() !== Number(minute) ||
        parsedDate.getUTCSeconds() !== Number(seconds)
    ) {
        return res.status(400).json({ error: 'Payment date is invalid' });
    }

    // Prepare the payment object for insertion
    const payment = {
        customer_id: customerId,
        amount,
        payment_date: `${year}-${month}-${day} ${hour}:${minute}:${seconds}`,
        staff_id: staffId
    };
    const replicaPool = getReplicaPool(customerId);

    let sourceResult;
    try {
        [sourceResult] = await connection.getPool('pool1').promise().query('SELECT AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', ['transactions_sakila', 'payments']);
        
        var nextInsertId = sourceResult[0].AUTO_INCREMENT;
        if (replicaPool === 'pool2') {
            var insert_id = nextInsertId+1;//offset by 1
        }else if (replicaPool === 'pool3') {
            var insert_id = nextInsertId+2;//offset by 2
        }//so that they dont have a payment_id conflict when inserting into node 1

        //insert into either node 2 or node 3 depending on the customer_id
        await connection
            .getPool(replicaPool)
            .promise()
            .query('START TRANSACTION');

        console.log('testing: code ran here');
        await connection
            .getPool(replicaPool)
            .promise()
            .query('INSERT INTO payments SET ?', {
                ...payment,
                payment_id: insert_id
            });

        // Log the insert operation in the logs table of the replica pool
        await connection
            .getPool(replicaPool)
            .promise()
            .query('INSERT INTO logs (log_id, affected_payment, operation, old_data, new_data) VALUES (?, ?, ?, ?, ?)', [
                insert_id,
                'INSERT',
                JSON.stringify({}),
                JSON.stringify(payment)
            ]);
        
        //COMMIT
        await connection
            .getPool(replicaPool)
            .promise()
            .query('COMMIT');

        const record = { payment_id: sourceResult.insertId, ...payment };
        console.log('Payment inserted with ID: ', sourceResult.insertId, ' into pool1 and ', replicaPool);
        return res.status(201).json({
            message: 'Payment added',
            record,
            id: sourceResult.insertId,
            customer_id: customerId,
            replica_pool: replicaPool
        });
    } catch (err) {
        console.error('Error occurred while inserting payment: ', err);

        if (sourceResult) {
            try {
                await connection
                    .getPool(replicaPool)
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

        return res.status(500).json({ error: 'Error occurred while inserting payment' });
    }
});

//========PUT FUNC=====
router.put('/:id', async function(req, res, next) {
    const paymentIdParam = req.params.id;
    const paymentId = Number(paymentIdParam);
    const body = req.body || {};
    const amountText = String(body.amount);
    const amount = Number(body.amount);
    const staffId = Number(body.staff_id);

    if (!/^\d+$/.test(paymentIdParam) || !Number.isSafeInteger(paymentId) || paymentId < 1) {
        return res.status(400).json({ error: 'Payment ID must be a positive integer' });
    }
    if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(amountText) || !Number.isFinite(amount) || amount <= 0 || amount > 999.99) {
        return res.status(400).json({ error: 'Amount must be between 0.01 and 999.99 with at most two decimal places' });
    }
    if (!Number.isInteger(staffId) || ![1, 2].includes(staffId)) {
        return res.status(400).json({ error: 'Staff ID must be 1 or 2' });
    }

    const dateMatch = typeof body.payment_date === 'string'
        ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(body.payment_date)
        : null;
    if (!dateMatch) {
        return res.status(400).json({ error: 'Payment date must be a valid datetime-local value' });
    }

    const [, year, month, day, hour, minute, seconds = '00'] = dateMatch;
    const parsedDate = new Date(Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(seconds)
    ));
    if (
        Number(year) < 1000 ||
        parsedDate.getUTCFullYear() !== Number(year) ||
        parsedDate.getUTCMonth() !== Number(month) - 1 ||
        parsedDate.getUTCDate() !== Number(day) ||
        parsedDate.getUTCHours() !== Number(hour) ||
        parsedDate.getUTCMinutes() !== Number(minute) ||
        parsedDate.getUTCSeconds() !== Number(seconds)
    ) {
        return res.status(400).json({ error: 'Payment date is invalid' });
    }

    const updatedData = {
        amount,
        payment_date: `${year}-${month}-${day} ${hour}:${minute}:${seconds}`,
        staff_id: staffId
    };

    try {
        const [payments] = await connection
            .getPool('pool1')
            .promise()
            .query('SELECT customer_id, amount, payment_date, staff_id FROM payments WHERE payment_id = ?', [paymentId]);

        if (payments.length === 0) {
            return res.status(404).json({ error: 'Payment not found' });
        }

        const sourcePayment = payments[0];
        const customerId = sourcePayment.customer_id;
        if (body.customer_id !== undefined && Number(body.customer_id) !== Number(customerId)) {
            return res.status(400).json({ error: 'Customer ID cannot be changed' });
        }

        const replicaPool = getReplicaPool(customerId);
        const [replicaPayments] = await connection
            .getPool(replicaPool)
            .promise()
            .query('SELECT payment_id FROM payments WHERE payment_id = ?', [paymentId]);

        if (replicaPayments.length === 0) {
            return res.status(409).json({ error: 'Payment not found in the selected replica database' });
        }

        const [sourceResult] = await connection
            .getPool('pool1')
            .promise()
            .query('UPDATE payments SET ? WHERE payment_id = ?', [updatedData, paymentId]);

        if (sourceResult.affectedRows === 0) {
            const [sourcePayments] = await connection
                .getPool('pool1')
                .promise()
                .query('SELECT payment_id FROM payments WHERE payment_id = ?', [paymentId]);
            if (sourcePayments.length === 0) {
                return res.status(404).json({ error: 'Payment not found' });
            }
        }

        let replicaPaymentExists = true;
        try {
            const [replicaResult] = await connection
                .getPool(replicaPool)
                .promise()
                .query('UPDATE payments SET ? WHERE payment_id = ?', [updatedData, paymentId]);

            if (replicaResult.affectedRows === 0) {
                const [replicaStillExists] = await connection
                    .getPool(replicaPool)
                    .promise()
                    .query('SELECT payment_id FROM payments WHERE payment_id = ?', [paymentId]);
                replicaPaymentExists = replicaStillExists.length > 0;
            }
        } catch (replicaError) {
            console.error('Error occurred while updating payment in ', replicaPool, ': ', replicaError);
            try {
                await connection
                    .getPool('pool1')
                    .promise()
                    .query('UPDATE payments SET ? WHERE payment_id = ?', [{
                        amount: sourcePayment.amount,
                        payment_date: sourcePayment.payment_date,
                        staff_id: sourcePayment.staff_id
                    }, paymentId]);
            } catch (rollbackError) {
                console.error('Error occurred while rolling back payment in pool1: ', rollbackError);
                return res.status(500).json({
                    error: 'Replica update failed and rollback in pool1 failed; payment data may be inconsistent',
                    id: paymentId
                });
            }
            return res.status(500).json({ error: 'Error occurred while updating payment' });
        }

        if (!replicaPaymentExists) {
            try {
                await connection
                    .getPool('pool1')
                    .promise()
                    .query('UPDATE payments SET ? WHERE payment_id = ?', [{
                        amount: sourcePayment.amount,
                        payment_date: sourcePayment.payment_date,
                        staff_id: sourcePayment.staff_id
                    }, paymentId]);
            } catch (rollbackError) {
                console.error('Error occurred while rolling back payment in pool1: ', rollbackError);
                return res.status(500).json({
                    error: 'Replica update failed and rollback in pool1 failed; payment data may be inconsistent',
                    id: paymentId
                });
            }
            return res.status(409).json({ error: 'Payment not found in the selected replica database' });
        }

        console.log('Payment updated with ID: ', paymentId, ' from pool1 and ', replicaPool);
        return res.status(200).json({
            message: 'Payment updated',
            id: paymentId,
            customer_id: customerId,
            replica_pool: replicaPool,
            record: { payment_id: paymentId, customer_id: customerId, ...updatedData }
        });
    } catch (err) {
        console.error('Error occurred while updating payment: ', err);
        return res.status(500).json({ error: 'Error occurred while updating payment' });
    }
});

//=======DELETE FUNC========
router.delete('/:id', async function(req, res) {
    const paymentId = req.params.id;

    try {
        const [payments] = await connection
            .getPool('pool1')
            .promise()
            .query('SELECT customer_id FROM payments WHERE payment_id = ?', [paymentId]);

        if (payments.length === 0) {
            return res.status(404).json({ error: 'Payment not found' });
        }

        const customerId = payments[0].customer_id;
        const replicaPool = getReplicaPool(customerId);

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
        res.status(200).json({ message: 'Payment deleted', id: paymentId, customer_id: customerId, replica_pool: replicaPool });
    } catch (err) {
        console.error('Error occurred while deleting payment: ', err);
        res.status(500).json({ error: 'Error occurred while deleting payment' });
    }
});

module.exports = router;
