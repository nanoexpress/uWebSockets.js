/* express-validator: chains on body, query and params, sanitizers, validationResult, matchedData */
const { body, query, param, validationResult, matchedData } = require('express-validator');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(express.json());
    app.post('/users/:id',
        param('id').isInt({ min: 1 }).toInt(),
        body('email').isEmail().normalizeEmail(),
        body('name').trim().notEmpty().withMessage('name is required').isLength({ max: 10 }),
        body('age').optional().isInt({ min: 0, max: 150 }).toInt(),
        query('dry').optional().isBoolean().toBoolean(),
        (req, res) => {
            const result = validationResult(req);
            if (!result.isEmpty()) return res.status(422).json({ errors: result.array() });
            res.json({ data: matchedData(req), params: req.params, query: req.query });
        });
    await t.listen(app);
    const post = (path, json) => t.request({ method: 'POST', path, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) });
    await post('/users/5?dry=true', { email: 'Ada.L@Example.COM', name: '  Ada  ', age: '36' });
    await post('/users/0', { email: 'not-an-email', name: '', age: 200 });
    await post('/users/x?dry=maybe', { name: 'a very long name indeed' });
};
