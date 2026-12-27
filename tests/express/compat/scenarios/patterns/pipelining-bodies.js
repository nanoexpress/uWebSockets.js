/* What a client sends in one write with a request and its body: the next request, and the line end that some old ones put
 * behind a body. The request is answered as soon as its body is there. With bodies that fit into a packet, and longer ones */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/json', express.json(), (req, res) => res.json(req.body.n));
    await t.listen(app);
    for (const length of [200, 3000]) {
        const post = (c, n) => c.send({ method: 'POST', path: '/json', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ n, more: '.'.repeat(length) }) });
        const two = t.connect();
        await two.connected;
        two.socket.cork();
        await Promise.all([post(two, 1), post(two, 2)]);
        two.socket.uncork();
        await two.response();
        await two.response();
        const old = t.connect();
        await old.connected;
        old.socket.cork();
        await post(old, 3);
        old.write('\r\n');
        old.socket.uncork();
        await old.response();
    }
};
