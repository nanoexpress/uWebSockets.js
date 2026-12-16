/* The header methods of node:http called on a response of the Express layer, as the cookies module calls
 * http.OutgoingMessage.prototype.setHeader: they have to see and change the headers the response has.
 * Run with each engine, after the build copied src to dist: node node-headers.js, bun node-headers.js */
const express = require('../../dist/index.js');
const http = require('http');
const assert = require('assert');

const node = http.OutgoingMessage.prototype;
let failures = 0;

function check(what, fn) {
    try {
        fn();
        console.log(`Test passed: ${what}`);
    } catch (err) {
        failures++;
        console.error(`Test failed: ${what}\n  ${err.message.split('\n').join('\n  ')}`);
    }
}

function request(port, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, agent: false }, (response) => {
            response.resume();
            response.on('end', () => resolve(response));
        }).on('error', reject);
    });
}

const app = express();
app.disable('x-powered-by');

app.get('/set', (req, res) => {
    res.setHeader('X-Layer', 'layer');
    node.setHeader.call(res, 'Set-Cookie', ['a=1; path=/', 'b=2; path=/']);
    node.setHeader.call(res, 'X-Node', 'node');
    check('setHeader of node:http, read by the layer', () => {
        assert.deepStrictEqual(res.getHeader('set-cookie'), ['a=1; path=/', 'b=2; path=/']);
        assert.strictEqual(res.get('X-Node'), 'node');
        assert.deepStrictEqual(res.getRawHeaderNames(), ['X-Layer', 'Set-Cookie', 'X-Node']);
    });
    check('getHeader, getHeaders, getHeaderNames, getRawHeaderNames, hasHeader of node:http', () => {
        assert.strictEqual(node.getHeader.call(res, 'x-layer'), 'layer');
        assert.strictEqual(node.getHeader.call(res, 'X-Missing'), undefined);
        assert.deepStrictEqual(node.getHeaders.call(res), res.getHeaders());
        assert.deepStrictEqual(node.getHeaderNames.call(res), ['x-layer', 'set-cookie', 'x-node']);
        assert.deepStrictEqual(node.getRawHeaderNames.call(res), ['X-Layer', 'Set-Cookie', 'X-Node']);
        assert.strictEqual(node.hasHeader.call(res, 'X-NODE'), true);
        assert.strictEqual(node.hasHeader.call(res, 'x-missing'), false);
    });
    check('appendHeader of node:http', () => {
        node.appendHeader.call(res, 'X-Layer', 'more');
        node.appendHeader.call(res, 'x-layer', ['and', 'more']);
        node.appendHeader.call(res, 'X-New', 'new');
        assert.deepStrictEqual(res.getHeader('x-layer'), ['layer', 'more', 'and', 'more']);
        assert.strictEqual(res.getHeader('x-new'), 'new');
    });
    check('removeHeader of node:http', () => {
        node.removeHeader.call(res, 'X-Node');
        node.removeHeader.call(res, 'X-Never-Set');
        assert.strictEqual(res.hasHeader('x-node'), false);
        assert.deepStrictEqual(res.getHeaderNames(), ['x-layer', 'set-cookie', 'x-new']);
    });
    check('setHeader of node:http rejects what the layer rejects', () => {
        assert.throws(() => node.setHeader.call(res, 'X-Bad', 'a\nb'), { code: 'ERR_INVALID_CHAR' });
        assert.throws(() => node.setHeader.call(res, 'Bad Name', 'a'), { code: 'ERR_INVALID_HTTP_TOKEN' });
    });
    res.end('ok');
    check('setHeader and removeHeader of node:http after the head is out', () => {
        assert.throws(() => node.setHeader.call(res, 'X-Late', 'late'), { code: 'ERR_HTTP_HEADERS_SENT' });
        assert.throws(() => node.removeHeader.call(res, 'X-Layer'), { code: 'ERR_HTTP_HEADERS_SENT' });
    });
});

/* a response without headers yet: Node's setHeader makes the store */
app.get('/first', (req, res) => {
    check('getHeaders and getHeaderNames of node:http without headers', () => {
        assert.deepStrictEqual(node.getHeaders.call(res), Object.create(null));
        assert.deepStrictEqual(node.getHeaderNames.call(res), []);
    });
    node.setHeader.call(res, 'Content-Type', 'text/plain');
    res.end('first');
});

/* an object made of a response that has no header yet: its first is its own, also once the response is sent */
app.get('/derived', (req, res) => {
    const derived = Object.create(res);
    derived.setHeader('X-Derived', 'derived');
    res.send('sent');
    check('an object made of a response has the headers it had first', () => {
        assert.deepStrictEqual(derived.getHeaderNames(), ['x-derived']);
        assert.deepStrictEqual(res.getHeaderNames(), ['content-type', 'content-length', 'etag']);
    });
});

const server = app.listen(0, '127.0.0.1', async () => {
    const { port } = server.address();
    try {
        const set = await request(port, '/set');
        check('what node:http set and appended is sent, what it removed is not', () => {
            assert.deepStrictEqual(set.headers['set-cookie'], ['a=1; path=/', 'b=2; path=/']);
            assert.strictEqual(set.headers['x-layer'], 'layer, more, and, more');
            assert.strictEqual(set.headers['x-new'], 'new');
            assert.strictEqual(set.headers['x-node'], undefined);
        });
        const first = await request(port, '/first');
        check('a header set by node:http first is sent', () => assert.strictEqual(first.headers['content-type'], 'text/plain'));
        const derived = await request(port, '/derived');
        check('what an object made of the response had first is not sent', () => assert.strictEqual(derived.headers['x-derived'], undefined));
    } finally {
        server.close();
    }
    if (failures) {
        console.error(`${failures} failed`);
        process.exitCode = 1;
    } else {
        console.log('All node:http header tests passed');
    }
});
