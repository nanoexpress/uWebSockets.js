/* The AI SDK (ai): streamed text, a UI message stream and an object stream piped into the response; a client that leaves ends the stream */
const express = require('express');

module.exports = async (t) => {
    const { createUIMessageStream, pipeTextStreamToResponse, pipeUIMessageStreamToResponse, simulateReadableStream, streamText } = await import('ai');
    const { MockLanguageModelV4 } = await import('ai/test');
    const usage = { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 3, text: 3 } };
    const model = (texts, chunkDelayInMs) => new MockLanguageModelV4({
        doStream: async () => ({
            stream: simulateReadableStream({
                chunkDelayInMs,
                initialDelayInMs: 0,
                chunks: [
                    { type: 'stream-start', warnings: [] },
                    { type: 'text-start', id: '1' },
                    ...texts.map((delta) => ({ type: 'text-delta', id: '1', delta })),
                    { type: 'text-end', id: '1' },
                    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
                ],
            }),
        }),
    });
    const app = express();
    app.use(express.json());
    app.post('/api/chat', (req, res) => {
        streamText({ model: model([req.body.prompt, ', ', 'größer'], 2), prompt: req.body.prompt }).pipeUIMessageStreamToResponse(res, { headers: { 'X-Chat': req.body.id }, generateMessageId: () => 'message-1' });
    });
    app.get('/api/text', (req, res) => streamText({ model: model(['one ', 'two ', 'three'], 2), prompt: 'count' }).pipeTextStreamToResponse(res, { status: 201, headers: { 'X-Kind': 'text' } }));
    app.get('/api/data', (req, res) => {
        const stream = createUIMessageStream({
            execute: async ({ writer }) => {
                writer.write({ type: 'data-status', data: { step: 1 }, transient: true });
                await t.sleep(5);
                writer.write({ type: 'data-status', data: { step: 2 } });
                throw new Error('tool failed');
            },
            onError: (err) => `failed: ${err.message}`,
            onFinish: () => t.record('data finished'),
        });
        pipeUIMessageStreamToResponse({ response: res, stream });
    });
    app.get('/api/plain', (req, res) => pipeTextStreamToResponse({ response: res, stream: simulateReadableStream({ chunks: ['a', 'b', 'c'], chunkDelayInMs: 1 }) }));
    app.get('/api/endless', (req, res) => {
        const abort = new AbortController();
        res.on('close', () => {
            t.record('client left', { finished: res.writableFinished });
            abort.abort();
        });
        const result = streamText({
            model: model(Array.from({ length: 500 }, (_, i) => `${i} `), 10), prompt: 'endless', abortSignal: abort.signal, onAbort: () => t.record('aborted'),
        });
        result.pipeTextStreamToResponse(res);
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/api/chat', headers: { 'Content-Type': 'application/json' }, body: '{"id":"chat-1","prompt":"hello"}' });
    for (const path of ['/api/text', '/api/data', '/api/plain']) await t.request({ path });
    const client = t.connect();
    client.send({ path: '/api/endless' });
    await client.until('3 ');
    client.abort();
    await t.waitFor('aborted');
};
