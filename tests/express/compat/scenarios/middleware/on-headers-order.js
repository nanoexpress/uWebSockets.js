/* Several on-headers listeners: their order, the status and fields they change, with send, writeHead and write */
const onHeaders = require('on-headers');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res, next) => {
        onHeaders(res, function first() {
            t.record('first', { status: this.statusCode, a: this.getHeader('x-a') });
            this.setHeader('X-First', '1');
        });
        onHeaders(res, function second() {
            t.record('second', { status: this.statusCode, a: this.getHeader('x-a') });
            this.setHeader('X-A', 'changed');
            this.statusCode = 202;
        });
        next();
    });
    app.get('/send', (req, res) => res.set('X-A', 'set').send('send'));
    app.get('/writeHead', (req, res) => {
        res.writeHead(201, { 'X-A': 'from writeHead' });
        res.end('writeHead');
    });
    app.get('/write', (req, res) => {
        res.write('write');
        res.end();
    });
    await t.listen(app);
    for (const path of ['/send', '/writeHead', '/write']) await t.request({ path });
};
