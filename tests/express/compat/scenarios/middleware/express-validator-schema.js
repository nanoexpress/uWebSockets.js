/* express-validator with checkSchema, custom validators, and oneOf */
const { checkSchema, oneOf, check, validationResult } = require('express-validator');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    app.post('/signup', checkSchema({
        username: { in: ['body'], isAlphanumeric: true, isLength: { options: { min: 3 } }, errorMessage: 'bad username' },
        password: { isStrongPassword: { options: { minLength: 6, minSymbols: 0 } } },
        confirm: { custom: { options: (value, { req }) => value === req.body.password }, errorMessage: 'passwords differ' },
        tags: { optional: true, isArray: true },
    }), (req, res) => res.status(validationResult(req).isEmpty() ? 201 : 400).json(validationResult(req).formatWith((e) => `${e.path}: ${e.msg}`).array()));
    app.get('/contact', oneOf([check('email').isEmail(), check('phone').isMobilePhone('any')]), (req, res) => res.json(validationResult(req).array({ onlyFirstError: true })));
    await t.listen(app);
    const form = (body) => ({ method: 'POST', path: '/signup', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    await t.request(form('username=ada1&password=Secret1A&confirm=Secret1A&tags[]=x'));
    await t.request(form('username=a!&password=weak&confirm=other'));
    await t.request({ path: '/contact?email=x@y.z' });
    await t.request({ path: '/contact?phone=nope' });
};
