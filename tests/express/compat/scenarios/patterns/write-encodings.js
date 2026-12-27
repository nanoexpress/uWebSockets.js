/* res.write and res.end with string encodings, empty pieces, and setDefaultEncoding */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/hex', (req, res) => {
        res.write('68656c6c6f', 'hex');
        res.end('20776f726c64', 'hex');
    });
    app.get('/base64', (req, res) => {
        res.write('aGVs', 'base64');
        res.end('bG8=', 'base64');
    });
    app.get('/latin1', (req, res) => res.end('café', 'latin1'));
    app.get('/utf16', (req, res) => res.end('hi', 'utf16le'));
    app.get('/sized-latin1', (req, res) => {
        res.setHeader('Content-Length', 4);
        res.end('café', 'latin1');
    });
    app.get('/empty-pieces', (req, res) => {
        t.record('empty writes', [res.write(''), res.write(Buffer.alloc(0)), res.write('x'), res.write('')]);
        res.end('');
    });
    app.get('/default-encoding', (req, res) => {
        try {
            res.setDefaultEncoding('hex');
            t.record('setDefaultEncoding', 'returned');
        } catch (err) {
            t.record('setDefaultEncoding', err.message);
        }
        res.end('41');
    });
    await t.listen(app);
    for (const path of ['/hex', '/base64', '/latin1', '/utf16', '/sized-latin1', '/empty-pieces', '/default-encoding']) await t.request({ path });
};
