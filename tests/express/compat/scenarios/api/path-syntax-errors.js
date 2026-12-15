/* Paths Express 5 refuses when the route is defined, and what the error says */
const express = require('express');

module.exports = async (t) => {
    for (const path of ['/*', '/:', '/a(b)?', '/user/:id?', '/{unclosed', '/a/**']) {
        const app = express();
        try {
            app.get(path, (req, res) => res.end());
            t.record(`${path} accepted`);
        } catch (err) {
            t.record(`${path} refused`, { name: err.name, message: err.message });
        }
    }
};
