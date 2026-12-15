/* @slack/bolt: an app on an ExpressReceiver beside other routes: URL verification, signed events, commands, an ack that never comes */
const crypto = require('crypto');
const express = require('express');
const { App, ExpressReceiver } = require('@slack/bolt');

module.exports = async (t) => {
    const logger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((level) => [level, (message) => {
        if (level !== 'debug') t.record(`log ${level}`, String(message).split('\n')[0]);
    }]));
    Object.assign(logger, { setLevel() {}, getLevel: () => 'info', setName() {} });
    const web = express();
    web.use((req, res, next) => {
        res.set('X-App', 'web');
        next();
    });
    const receiver = new ExpressReceiver({ signingSecret: 'secret', app: web, logger, endpoints: { events: '/slack/events', commands: '/slack/commands' }, unhandledRequestTimeoutMillis: 100, bodyLimit: 2000 });
    receiver.router.get('/health', (req, res) => res.json({ ok: true }));
    const bolt = new App({ receiver, logger, authorize: async () => ({ botToken: 'xoxb-test', botId: 'B1', botUserId: 'U1' }) });
    bolt.event('app_mention', async ({ event }) => t.record('app_mention', event.text));
    bolt.command('/echo', async ({ command, ack }) => ack({ response_type: 'in_channel', text: command.text }));
    bolt.command('/empty', async ({ ack }) => ack());
    bolt.command('/silent', async () => t.record('silent'));
    bolt.command('/broken', async () => {
        throw new Error('command failed');
    });
    bolt.error(async (err) => t.record('bolt error', err.message));
    await t.listen(web);

    const signed = (path, body, type, { secret = 'secret', timestamp = Math.floor(Date.now() / 1000), ...headers } = {}) => t.request({
        method: 'POST',
        path,
        headers: {
            'Content-Type': type, 'X-Slack-Request-Timestamp': timestamp,
            'X-Slack-Signature': 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex'), ...headers,
        },
        body,
    });
    const event = (body, options) => signed('/slack/events', JSON.stringify(body), 'application/json', options);
    const command = (name, text = '') => signed('/slack/commands', new URLSearchParams({ command: name, text, team_id: 'T1', user_id: 'U2', channel_id: 'C1' }).toString(), 'application/x-www-form-urlencoded');
    const mention = { type: 'event_callback', team_id: 'T1', event: { type: 'app_mention', text: 'hello <@U1>', user: 'U2', channel: 'C1', ts: '1' } };

    await event({ type: 'url_verification', challenge: 'abc123' });
    await signed('/slack/events', 'ssl_check=1&token=x', 'application/x-www-form-urlencoded');
    await event(mention);
    await event(mention, { 'X-Slack-Retry-Num': '1', 'X-Slack-Retry-Reason': 'http_timeout' });
    await command('/echo', 'grüße & more');
    await command('/empty');
    await command('/silent');
    await command('/broken');
    await event(mention, { secret: 'other' });
    await event(mention, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
    await event({ ...mention, padding: 'x'.repeat(3000) });
    await t.request({ method: 'POST', path: '/slack/events', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await t.request({ path: '/health' });
    await t.request({ path: '/slack/events' });
};
