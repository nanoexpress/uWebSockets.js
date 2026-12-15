/* The MCP transport without a body parser before it, which then reads the request itself as a web stream (Readable.toWeb
 * of the request in @hono/node-server): whole and chunked bodies, no JSON, the wrong media type, no sessions */
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.all('/mcp', async (req, res) => {
        const mcp = new McpServer({ name: 'stateless', version: '1.0.0' });
        mcp.registerTool('length', { description: 'counts', inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: 'text', text: String(text.length) }] }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
            t.record('closed', { finished: res.writableFinished, complete: req.complete, ended: req.readableEnded });
            transport.close();
            mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res);
    });
    await t.listen(app);
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Mcp-Protocol-Version': '2025-06-18' };
    const body = (text) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'length', arguments: { text } } });
    await t.request({ method: 'POST', path: '/mcp', headers, body: body('four') });
    await t.request({ method: 'POST', path: '/mcp', headers, body: body('x'.repeat(200000)) });
    const pieces = body('in pieces');
    await t.request({ method: 'POST', path: '/mcp', headers, chunked: true, body: [pieces.slice(0, 20), { delay: 10 }, pieces.slice(20)] });
    await t.request({ method: 'POST', path: '/mcp', headers, body: '{"jsonrpc": nope' });
    await t.request({ method: 'POST', path: '/mcp', headers: { ...headers, 'Content-Type': 'text/plain' }, body: 'hello' });
    await t.request({ method: 'PUT', path: '/mcp', headers, body: '{}' });
    await t.waitFor('closed', { count: 6 });
};
