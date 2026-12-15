/* A handler that pauses the request on its first piece and resumes it a moment later */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/', (req, res) => {
        let size = 0;
        let first = true;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (!first) return;
            first = false;
            req.pause();
            t.record('paused', { isPaused: req.isPaused(), flowing: req.readableFlowing });
            setTimeout(() => {
                req.resume();
                t.record('resumed', { isPaused: req.isPaused(), flowing: req.readableFlowing });
            }, 30);
        });
        req.on('end', () => res.send(`size ${size}`));
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/', body: ['a'.repeat(1000), { delay: 10 }, 'b'.repeat(200000)] });
};
