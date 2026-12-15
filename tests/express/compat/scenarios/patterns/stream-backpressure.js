/* res.write until it returns false, then 'drain'; the client does not read at first */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const chunk = Buffer.alloc(16 * 1024, 'x');
    app.get('/', (req, res) => {
        res.setHeader('Content-Type', 'application/octet-stream');
        let writes = 1;
        while (res.write(chunk) && writes < 64) writes++;
        t.record('writes until false (64: never false)', writes);
        t.record('writableNeedDrain', res.writableNeedDrain);
        if (writes === 64) return res.end('end');
        res.once('drain', () => {
            t.record('drain');
            res.end('end');
        });
    });
    await t.listen(app);
    const c = t.connect();
    c.pause();
    c.send({ path: '/' });
    await t.sleep(50);
    c.resume();
    await c.response({ timeout: 10000 });
};
