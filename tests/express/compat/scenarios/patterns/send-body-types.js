/* Every kind of body res.send takes, and res.end with bytes and encodings */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const bodies = {
        string: 'plain string',
        html: '<p>html</p>',
        empty: '',
        buffer: Buffer.from('buffer bytes'),
        emptyBuffer: Buffer.alloc(0),
        uint8: new Uint8Array([104, 105]),
        object: { a: 1, b: [true, null] },
        array: [1, 'two'],
        nullValue: null,
        undefinedValue: undefined,
        trueValue: true,
        falseValue: false,
        number: 42,
        unicode: 'unicode ✓ ünïcödé',
    };
    app.get('/send/:kind', (req, res) => res.send(bodies[req.params.kind]));
    app.get('/end/latin1', (req, res) => res.end('café', 'latin1'));
    app.get('/end/hex', (req, res) => res.end('68656c6c6f', 'hex'));
    app.get('/end/base64', (req, res) => res.end('aGVsbG8=', 'base64'));
    app.get('/end/typed', (req, res) => res.end(new Uint16Array([0x6968])));
    app.get('/send/typed-preset', (req, res) => res.type('text').send(Buffer.from('with type')));
    await t.listen(app);
    for (const kind of Object.keys(bodies)) await t.request({ path: `/send/${kind}` });
    for (const path of ['/end/latin1', '/end/hex', '/end/base64', '/end/typed', '/send/typed-preset']) await t.request({ path });
};
