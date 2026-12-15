/* What handlers read on req.socket, req.connection and res.socket */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => {
        const s = req.socket;
        t.record('socket', {
            remoteAddress: s.remoteAddress,
            remoteFamily: s.remoteFamily,
            remotePort: s.remotePort,
            localAddress: s.localAddress,
            localPort: s.localPort,
            encrypted: s.encrypted,
            readable: s.readable,
            writable: s.writable,
            destroyed: s.destroyed,
            connectionIsSocket: req.connection === s,
            resSocketIsSocket: res.socket === s,
            resConnectionIsSocket: res.connection === s,
            address: s.address(),
            bytesRead: typeof s.bytesRead,
            timeout: s.timeout,
            methods: ['setTimeout', 'setNoDelay', 'setKeepAlive', 'destroy', 'end', 'write', 'pause', 'resume', 'ref', 'unref', 'on', 'once'].filter((m) => typeof s[m] === 'function'),
        });
        t.record('socket setters return the socket', [s.setNoDelay(true) === s, s.setKeepAlive(true, 1000) === s, s.setTimeout(0) === s]);
        res.send('ok');
    });
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/', address: '::1' });
};
