/* A service of Connect RPC in an Express application: calls with one answer by POST and by GET, streams of messages in both directions, and errors, for
 * a browser (raw requests, the Connect protocol in JSON) and for the clients of @connectrpc/connect-node (Connect and gRPC-web, binary) */
const { once } = require('events');
const express = require('express');

/* a message in a stream: flags, length, JSON */
const envelope = (message, flags = 0) => {
    const data = Buffer.from(JSON.stringify(message));
    const head = Buffer.alloc(5);
    head.writeUInt8(flags);
    head.writeUInt32BE(data.length, 1);
    return Buffer.concat([head, data]);
};

module.exports = async (t) => {
    const { create, createFileRegistry } = await import('@bufbuild/protobuf');
    const { FileDescriptorProtoSchema, MethodOptions_IdempotencyLevel: Idempotency, file_google_protobuf_wrappers: wrappers } = await import('@bufbuild/protobuf/wkt');
    const { Code, ConnectError, createClient } = await import('@connectrpc/connect');
    const { createConnectTransport, createGrpcWebTransport } = await import('@connectrpc/connect-node');
    const { expressConnectMiddleware } = await import('@connectrpc/connect-express');
    /* what protoc makes of talk.proto, whose messages are strings */
    const types = { inputType: '.google.protobuf.StringValue', outputType: '.google.protobuf.StringValue' };
    const Talk = createFileRegistry(create(FileDescriptorProtoSchema, {
        name: 'talk.proto', package: 'talk', syntax: 'proto3', dependency: ['google/protobuf/wrappers.proto'],
        service: [{
            name: 'Talk',
            method: [
                { name: 'Say', ...types, options: { idempotencyLevel: Idempotency.NO_SIDE_EFFECTS } },
                { name: 'Count', ...types, serverStreaming: true },
                { name: 'Collect', ...types, clientStreaming: true },
            ],
        }],
    }), (name) => (name === wrappers.proto.name ? wrappers : undefined)).getService('talk.Talk');

    const app = express();
    app.use(expressConnectMiddleware({
        routes: (router) => router.service(Talk, {
            say({ value }, { requestHeader, responseHeader, responseTrailer }) {
                if (value === 'forbidden') throw new ConnectError('not to you', Code.PermissionDenied, { 'X-Reason': 'policy' });
                responseHeader.set('X-Agent', requestHeader.get('x-agent') ?? 'none');
                responseTrailer.set('X-Done', 'yes');
                return { value: `you said ${value}` };
            },
            async *count({ value }, { signal }) {
                if (value === 'endless') {
                    yield { value: 'first' };
                    await new Promise((resolve) => signal.addEventListener('abort', resolve));
                    t.record('the client left', signal.aborted);
                    return;
                }
                for (let i = 1; i <= Number(value); i++) {
                    await t.sleep(5);
                    yield { value: String(i) };
                }
                if (value === '2') throw new ConnectError('no further', Code.OutOfRange);
            },
            async collect(messages) {
                let all = '';
                for await (const { value } of messages) all += value;
                return { value: all };
            },
        }),
    }));
    app.use((req, res) => res.status(404).json({ from: 'Express', path: req.path }));
    await t.listen(app);

    const json = { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' };
    const stream = { 'Content-Type': 'application/connect+json', 'Connect-Protocol-Version': '1' };
    await t.request({ method: 'POST', path: '/talk.Talk/Say', headers: { ...json, 'X-Agent': 'raw' }, body: '"hello"' });
    await t.request({ path: '/talk.Talk/Say?connect=v1&encoding=json&message=%22hello%22' });
    await t.request({ method: 'POST', path: '/talk.Talk/Say', headers: json, body: '"forbidden"' });
    await t.request({ method: 'POST', path: '/talk.Talk/Say', headers: json, body: '{broken' });
    await t.request({ method: 'POST', path: '/talk.Talk/Say', headers: { 'Content-Type': 'text/plain' }, body: 'hello' });
    await t.request({ method: 'PUT', path: '/talk.Talk/Say', headers: json, body: '"hello"' });
    await t.request({ method: 'POST', path: '/talk.Talk/None', headers: json, body: '"hello"' });
    await t.request({ method: 'POST', path: '/talk.Talk/Count', headers: stream, body: envelope('3') });
    await t.request({ method: 'POST', path: '/talk.Talk/Count', headers: stream, body: envelope('2') });
    const [a, b] = [envelope('a'), envelope('b')];
    await t.request({ method: 'POST', path: '/talk.Talk/Collect', headers: stream, chunked: true, body: [a, b.subarray(0, 3), b.subarray(3)] });
    const leaving = await t.connect();
    const left = t.waitFor('the client left');
    await leaving.send({ method: 'POST', path: '/talk.Talk/Count', headers: stream, body: envelope('endless') });
    await leaving.until('first');
    leaving.abort();
    await left;

    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    for (const [name, transport] of [['Connect', createConnectTransport], ['gRPC-web', createGrpcWebTransport]]) {
        const client = createClient(Talk, transport({ baseUrl: `http://127.0.0.1:${server.address().port}`, httpVersion: '1.1' }));
        const seen = {};
        const answer = await client.say({ value: 'x'.repeat(100000) }, {
            headers: { 'X-Agent': name }, onHeader: (header) => (seen.header = header.get('x-agent')), onTrailer: (trailer) => (seen.trailer = trailer.get('x-done')),
        });
        t.record(`${name}: say`, [answer.value.length, seen]);
        t.record(`${name}: forbidden`, await client.say({ value: 'forbidden' }).catch((err) => [err.rawMessage, Code[err.code], err.metadata.get('x-reason')]));
        const counted = [];
        t.record(`${name}: count`, await (async () => {
            for await (const { value } of client.count({ value: '2' })) counted.push(value);
        })().catch((err) => [counted, err.rawMessage, Code[err.code]]));
        const sent = (async function* () {
            for (const value of ['one ', 'two ', 'three']) yield { value };
        })();
        t.record(`${name}: collect`, (await client.collect(sent)).value);
    }
    server.close();
};
