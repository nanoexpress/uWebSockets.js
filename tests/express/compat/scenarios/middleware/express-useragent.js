/* express-useragent: req.useragent for a few user agents */
const useragent = require('express-useragent');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(useragent.express());
    app.get('/', (req, res) => {
        const ua = req.useragent;
        res.json({ browser: ua.browser, version: ua.version, os: ua.os, platform: ua.platform, isMobile: ua.isMobile, isBot: ua.isBot, source: ua.source });
    });
    await t.listen(app);
    for (const agent of ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1', 'Googlebot/2.1 (+http://www.google.com/bot.html)', 'curl/8.0']) {
        await t.request({ path: '/', headers: { 'User-Agent': agent } });
    }
    await t.request({ path: '/' });
};
