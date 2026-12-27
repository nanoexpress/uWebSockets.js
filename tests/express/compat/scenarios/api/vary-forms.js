/* res.vary over field forms: lists, repeats, case, a star, a Vary set before, an empty field */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const steps = {
        list: (res) => res.vary('Accept, Accept-Encoding').vary('accept-encoding').vary(['Origin', 'Accept']),
        star: (res) => res.vary('Accept').vary('*').vary('Origin'),
        existing: (res) => res.set('Vary', 'User-Agent').vary('user-agent').vary('Cookie'),
        array: (res) => res.set('Vary', ['A', 'B']).vary('C'),
        empty: (res) => res.vary(''),
    };
    app.get('/:step', (req, res) => {
        try {
            steps[req.params.step](res);
            res.send(String(res.get('Vary')));
        } catch (err) {
            res.status(500).send(`${err.name}: ${err.message}`);
        }
    });
    await t.listen(app);
    for (const step of Object.keys(steps)) await t.request({ path: `/${step}` });
};
