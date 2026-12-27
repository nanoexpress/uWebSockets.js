/* Receivers of webhooks, each with a signature over the very bytes of the body: middleware that reads the request itself (Discord, LINE) or takes what
 * a parser left, express.raw() (Standard Webhooks), and a bot for Telegram that answers the webhook with its reply */
const crypto = require('crypto');
const express = require('express');
const { verifyKeyMiddleware } = require('discord-interactions');
const { Bot, webhookCallback } = require('grammy');

module.exports = async (t) => {
    const { middleware: line, SignatureValidationFailed } = await import('@line/bot-sdk');
    const { Webhook } = await import('standardwebhooks');
    const app = express();

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const discordKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
    const interaction = (req, res) => res.json({ type: 4, data: { content: `${req.body.data.name}: ${req.body.data.text}` } });
    app.post('/discord', verifyKeyMiddleware(discordKey), interaction);
    app.post('/discord/raw', express.raw({ type: '*/*' }), verifyKeyMiddleware(discordKey), interaction);

    app.post('/line', line({ channelSecret: 'channel secret' }), (req, res) => res.json(req.body.events.map((event) => event.message.text)));

    const standard = new Webhook(Buffer.from('a secret of some length').toString('base64'));
    app.post('/standard', express.raw({ type: 'application/json' }), (req, res) => {
        standard.verify(req.body, req.headers);
        res.status(204).end();
    });

    const bot = new Bot('1:token', {
        botInfo: {
            id: 1, is_bot: true, first_name: 'Bot', username: 'a_bot',
            can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
        },
        client: { canUseWebhookReply: (method) => method === 'sendMessage' },
    });
    bot.command('start', (ctx) => ctx.reply(`hello ${ctx.from.first_name}`));
    bot.command('slow', async () => {
        await t.sleep(100);
        t.record('the slow command is through', true);
    });
    app.use('/telegram', express.json(), webhookCallback(bot, 'express', { secretToken: 'secret-token', timeoutMilliseconds: 30, onTimeout: 'return' }));

    app.use((err, req, res, next) => res.status(err instanceof SignatureValidationFailed ? 401 : 400).json({ error: err.name, message: err.message }));
    await t.listen(app);

    const json = { 'Content-Type': 'application/json' };
    const discord = (body, signed = body) => ({
        ...json, 'X-Signature-Timestamp': '1767323045', 'X-Signature-Ed25519': crypto.sign(null, Buffer.from(`1767323045${signed}`), privateKey).toString('hex'),
    });
    const ping = '{"type":1}';
    const command = '{"type":2, "data":{"name":"say","text":"grüße ✓"}}';
    await t.request({ method: 'POST', path: '/discord', headers: discord(ping), body: ping });
    await t.request({ method: 'POST', path: '/discord', headers: discord(command), body: command });
    await t.request({ method: 'POST', path: '/discord', headers: discord(command, ping), body: command });
    await t.request({ method: 'POST', path: '/discord', headers: json, body: command });
    await t.request({ method: 'POST', path: '/discord/raw', headers: discord(command), body: command });
    const bytes = Buffer.from(command);
    const pieces = [bytes.subarray(0, 41), bytes.subarray(41, 47), bytes.subarray(47)];
    await t.request({ method: 'POST', path: '/discord', headers: discord(command), chunked: true, body: pieces });

    const sign = (body) => ({ ...json, 'X-Line-Signature': crypto.createHmac('sha256', 'channel secret').update(body).digest('base64') });
    const events = JSON.stringify({ events: Array.from({ length: 2000 }, (_, i) => ({ type: 'message', message: { type: 'text', text: `message ${i} ✓` } })) });
    const answer = await t.request({ method: 'POST', path: '/line', headers: sign(events), body: events });
    t.record('events of LINE', answer.json().length);
    await t.request({ method: 'POST', path: '/line', headers: sign('{}'), body: events });
    await t.request({ method: 'POST', path: '/line', headers: json, body: events });

    const payload = '{"type":"paid",  "amount":10}';
    const now = new Date();
    const headers = (body, id = 'msg_1') => ({
        ...json, 'webhook-id': id, 'webhook-timestamp': String(Math.floor(now / 1000)), 'webhook-signature': standard.sign('msg_1', now, body),
    });
    await t.request({ method: 'POST', path: '/standard', headers: headers(payload), body: payload });
    await t.request({ method: 'POST', path: '/standard', headers: headers(payload), body: JSON.stringify(JSON.parse(payload)) });
    await t.request({ method: 'POST', path: '/standard', headers: headers(payload, 'msg_2'), body: payload });

    const update = (text) => JSON.stringify({
        update_id: 1,
        message: {
            message_id: 1, date: 0, text, chat: { id: 5, type: 'private', first_name: 'Ada' }, from: { id: 5, is_bot: false, first_name: 'Ada' },
            entities: [{ type: 'bot_command', offset: 0, length: text.length }],
        },
    });
    const token = { ...json, 'X-Telegram-Bot-Api-Secret-Token': 'secret-token' };
    await t.request({ method: 'POST', path: '/telegram', headers: token, body: update('/start') });
    await t.request({ method: 'POST', path: '/telegram', headers: token, body: update('/other') });
    const through = t.waitFor('the slow command is through');
    await t.request({ method: 'POST', path: '/telegram', headers: token, body: update('/slow') });
    await through;
    await t.request({ method: 'POST', path: '/telegram', headers: json, body: update('/start') });
};
