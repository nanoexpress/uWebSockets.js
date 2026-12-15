/* @octokit/webhooks: its node middleware on an Express application: signed events, refused ones, a handler that fails, other paths */
const crypto = require('crypto');
const express = require('express');

module.exports = async (t) => {
    const { Webhooks, createNodeMiddleware } = await import('@octokit/webhooks');
    const webhooks = new Webhooks({ secret: 'secret' });
    webhooks.on('push', ({ id, name, payload }) => t.record('push', { id, name, ref: payload.ref, commits: payload.commits.length }));
    webhooks.on('issues.opened', async ({ payload }) => {
        await t.sleep(10);
        t.record('issue opened', payload.issue.title);
    });
    webhooks.on('issues.closed', () => {
        throw new Error('handler failed');
    });
    webhooks.onAny(({ name }) => t.record('any', name));
    webhooks.onError((err) => t.record('webhook error', err.message));
    const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((level) => [level, (message) => t.record(`log ${level}`, String(message).split('\n')[0])]));
    const app = express();
    app.use(createNodeMiddleware(webhooks, { path: '/api/github/webhooks', log }));
    app.use(express.json());
    app.post('/api/github/other', (req, res) => res.json({ body: req.body }));
    app.get('/', (req, res) => res.send('home'));
    await t.listen(app);

    const sign = (body, secret = 'secret') => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    const deliver = (event, payload, headers = {}, body = JSON.stringify(payload)) => t.request({
        method: 'POST',
        path: '/api/github/webhooks',
        headers: {
            'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-GitHub-Delivery': '72d3162e', 'X-Hub-Signature-256': sign(body), ...headers,
        },
        body,
    });
    await deliver('push', { ref: 'refs/heads/main', commits: [{ id: '1', message: 'größer' }, { id: '2' }] });
    await deliver('push', { ref: 'refs/heads/large', commits: Array.from({ length: 2000 }, (_, i) => ({ id: String(i), message: 'x'.repeat(50) })) });
    await deliver('issues', { action: 'opened', issue: { title: 'Broken' } });
    await deliver('issues', { action: 'closed', issue: { title: 'Broken' } });
    await deliver('push', { ref: 'x', commits: [] }, { 'X-Hub-Signature-256': sign('{}', 'other') });
    await deliver('push', { ref: 'x', commits: [] }, {}, '{not json');
    await deliver('push', { ref: 'x', commits: [] }, { 'Content-Type': 'text/plain' });
    await t.request({ method: 'POST', path: '/api/github/webhooks', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await t.request({ path: '/api/github/webhooks' });
    await t.request({ method: 'POST', path: '/api/github/other', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    await t.request({ path: '/' });
};
