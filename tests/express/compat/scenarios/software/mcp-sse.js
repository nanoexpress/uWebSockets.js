/* The older SSE transport of @modelcontextprotocol/sdk: a GET stream that names the endpoint to post to, answers that
 * come over the stream while the posts get 202, and the client leaving */
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const express = require('express');

module.exports = async (t) => {
    let transport;
    const app = express();
    app.get('/sse', async (req, res) => {
        transport = new SSEServerTransport('/messages', res);
        transport.onclose = () => t.record('closed');
        const mcp = new McpServer({ name: 'sse', version: '1.0.0' });
        mcp.registerTool('hi', { description: 'greets' }, async () => ({ content: [{ type: 'text', text: 'hi there' }] }));
        await mcp.connect(transport);
    });
    app.post('/messages', async (req, res) => {
        if (!req.query.sessionId) return res.status(400).send('no session');
        await transport.handlePostMessage(req, res);
    });
    await t.listen(app);
    const stream = t.connect();
    stream.send({ path: '/sse', headers: { Accept: 'text/event-stream' } });
    await stream.until('event: endpoint');
    const path = `/messages?sessionId=${transport.sessionId}`;
    const post = (target, body) => t.request({ method: 'POST', path: target, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await post(path, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'c', version: '1' } } });
    await stream.until('"id":1');
    await post(path, { jsonrpc: '2.0', method: 'notifications/initialized' });
    await post(path, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hi' } });
    await stream.until('hi there');
    await post(path, ['not a message']);
    await post('/messages', {});
    stream.abort();
    await t.waitFor('closed');
};
