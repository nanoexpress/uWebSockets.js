/* res.addTrailers on a chunked response, announced in Trailer */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain', Trailer: 'Content-MD5, X-Count' });
        res.write('some ');
        res.write('data');
        res.addTrailers({ 'Content-MD5': '7895bf4b8828b55ceaf47747b4bca667', 'X-Count': '2' });
        res.end();
    });
    app.get('/sized', (req, res) => {
        res.setHeader('Content-Length', '4');
        res.addTrailers({ 'X-Ignored': 'yes' });
        res.end('four');
    });
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/sized' });
};
