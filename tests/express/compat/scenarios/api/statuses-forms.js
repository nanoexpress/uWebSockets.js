/* res.sendStatus and res.status over the range of codes: the reason phrases and the bodies Express makes */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/send/:code', (req, res) => res.sendStatus(Number(req.params.code)));
    app.get('/status/:code', (req, res) => res.status(Number(req.params.code)).send(`code ${req.params.code}`));
    await t.listen(app);
    const codes = [200, 201, 202, 203, 206, 207, 208, 226, 300, 302, 303, 305, 306, 307, 308, 402, 405, 407, 409, 410, 411, 412, 413, 414, 415,
        416, 417, 418, 421, 422, 423, 424, 425, 426, 428, 429, 431, 451, 499, 501, 502, 503, 504, 505, 506, 507, 508, 509, 510, 511, 599, 600, 999];
    for (const code of codes) await t.request({ path: `/send/${code}` });
    for (const code of [226, 299, 418, 425, 509, 600]) await t.request({ path: `/status/${code}` });
};
