/* @modelcontextprotocol/sdk's Streamable HTTP transport (over @hono/node-server) on an Express app, as its examples
 * mount it: a session per client, JSON-RPC over POST answered as server-sent events and as JSON, the standalone
 * GET stream, a tool that reports progress, the end of a session, refusals */
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const express = require('express');

module.exports = async (t) => {
    const sessions = new Map();
    let opened = 0;
    const server = () => {
        const mcp = new McpServer({ name: 'compat', version: '1.0.0' }, { capabilities: { logging: {} } });
        mcp.registerTool('add', { description: 'adds', inputSchema: { a: z.number(), b: z.number() } }, async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }));
        mcp.registerTool('slow', { description: 'reports', inputSchema: {} }, async (args, extra) => {
            for (const data of ['one', 'two']) {
                await extra.sendNotification({ method: 'notifications/message', params: { level: 'info', data } });
                await t.sleep(5);
            }
            return { content: [{ type: 'text', text: 'done' }] };
        });
        return mcp;
    };
    const app = express();
    app.use(express.json());
    app.post('/mcp', async (req, res) => {
        let transport = sessions.get(req.headers['mcp-session-id']);
        if (!transport && req.body.method === 'initialize') {
            transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => `session-${++opened}`,
                enableJsonResponse: req.query.json === '1',
                onsessioninitialized: (id) => { sessions.set(id, transport); },
            });
            transport.onclose = () => t.record('transport closed', transport.sessionId);
            await server().connect(transport);
        }
        if (!transport) return res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'no session' }, id: null });
        res.on('close', () => t.record('post closed', { method: req.body.method, finished: res.writableFinished }));
        await transport.handleRequest(req, res, req.body);
    });
    const existing = async (req, res) => {
        const transport = sessions.get(req.headers['mcp-session-id']);
        if (!transport) return res.status(404).send('no such session');
        await transport.handleRequest(req, res);
    };
    app.get('/mcp', existing);
    app.delete('/mcp', existing);
    await t.listen(app);

    const headers = (session) => ({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(session ? { 'Mcp-Session-Id': session, 'Mcp-Protocol-Version': '2025-06-18' } : {}) });
    const call = (session, body, path = '/mcp') => t.request({ method: 'POST', path, headers: headers(session), body: JSON.stringify({ jsonrpc: '2.0', ...body }) });
    const initialize = { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'client', version: '1' } } };
    await call(null, initialize);
    await call('session-1', { method: 'notifications/initialized' });
    await call('session-1', { id: 2, method: 'tools/list' });
    await call('session-1', { id: 3, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } });
    await call('session-1', { id: 4, method: 'tools/call', params: { name: 'slow', arguments: {} } });
    const stream = t.connect();
    stream.send({ path: '/mcp', headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': 'session-1' } });
    await t.sleep(30);
    await t.request({ path: '/mcp', headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': 'session-1' } });
    await sessions.get('session-1').send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'from the server' } });
    await stream.until('from the server');
    stream.abort();
    await call(null, initialize, '/mcp?json=1');
    await call('session-2', { id: 5, method: 'tools/call', params: { name: 'add', arguments: { a: 1, b: 1 } } });
    await call('session-9', { id: 6, method: 'tools/list' });
    await t.request({ method: 'POST', path: '/mcp', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Mcp-Session-Id': 'session-1' }, body: '{"jsonrpc":"2.0","id":7,"method":"tools/list"}' });
    await t.request({ method: 'DELETE', path: '/mcp', headers: headers('session-1') });
    await t.waitFor('transport closed');
    await t.waitFor('post closed', { count: 7 });
};
