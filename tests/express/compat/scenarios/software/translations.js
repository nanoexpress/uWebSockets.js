/* i18next-http-middleware and i18n: the language from the query, a cookie, the path or Accept-Language, plurals, translated routes, resources served, keys that are missing */
const i18next = require('i18next');
const i18nextHttp = require('i18next-http-middleware');
const { I18n } = require('i18n');
const express = require('express');

module.exports = async (t) => {
    const instance = i18next.createInstance();
    await instance.use(i18nextHttp.LanguageDetector).init({
        fallbackLng: 'en', preload: ['en', 'de'], supportedLngs: ['en', 'de'], load: 'languageOnly', showSupportNotice: false, saveMissing: true,
        detection: { order: ['path', 'querystring', 'cookie', 'header'], lookupQuerystring: 'lang', lookupCookie: 'lang', lookupFromPathIndex: 0, caches: ['cookie'], cookieDomain: 'compat.test' },
        resources: {
            en: { translation: { hello: 'Hello {{name}}', cart_one: '{{count}} item', cart_other: '{{count}} items', 'route-about': '/en/about' } },
            de: { translation: { hello: 'Hallo {{name}}', cart_one: '{{count}} Artikel', cart_other: '{{count}} Artikel', 'route-about': '/de/ueber' } },
        },
    });
    const app = express();
    app.use(i18nextHttp.handle(instance, { ignoreRoutes: ['/ignored'], removeLngFromUrl: false }));
    app.get('/ignored', (req, res) => res.json({ t: typeof req.t }));
    app.use('/locales/add/:lng/:ns', express.json(), i18nextHttp.missingKeyHandler(instance));
    app.get('/locales/resources.json', i18nextHttp.getResourcesHandler(instance));
    i18nextHttp.addRoute(instance, 'route-about', ['en', 'de'], app, 'get', (req, res) => res.send(`about in ${req.language}`));
    const greet = (req, res) => res.json({ text: req.t('hello', { name: 'Ann' }), cart: [1, 2].map((count) => req.t('cart', { count })), language: req.language, languages: req.languages, missing: req.t('none'), locals: res.locals.t('hello', { name: 'view' }), right: req.i18n.dir() });
    app.get('/', greet);
    app.get('/de', greet);
    app.post('/change', async (req, res) => {
        await req.i18n.changeLanguage('de');
        res.send(req.t('hello', { name: 'changed' }));
    });

    t.file('locales/en.json', JSON.stringify({ hello: 'Hello %s', cats: { one: '%s cat', other: '%s cats' }, nested: { key: 'nested {{what}}' } }));
    t.file('locales/fr.json', JSON.stringify({ hello: 'Bonjour %s', cats: { one: '%s chat', other: '%s chats' }, nested: { key: 'niché {{what}}' } }));
    const i18n = new I18n({ locales: ['en', 'fr'], directory: `${t.dir}/locales`, defaultLocale: 'en', cookie: 'locale', queryParameter: 'lang', header: 'accept-language', updateFiles: false, objectNotation: true, register: undefined });
    const second = express();
    second.use(require('cookie-parser')());
    second.use(i18n.init);
    second.get('/', (req, res) => res.json({ hello: res.__('hello', 'Ann'), cats: [1, 3].map((n) => req.__n('cats', n)), nested: res.__('nested.key', { what: 'thing' }), locale: req.getLocale(), all: res.getLocales(), missing: res.__('none') }));
    second.get('/set/:locale', (req, res) => {
        req.setLocale(req.params.locale);
        res.cookie('locale', req.getLocale()).send(res.__('hello', 'set'));
    });
    const site = express();
    site.use('/second', second);
    site.use(app);
    await t.listen(site);

    for (const [path, headers] of [
        ['/', {}], ['/', { 'Accept-Language': 'de-AT,de;q=0.9,en;q=0.5' }], ['/?lang=de', {}], ['/', { Cookie: 'lang=de' }], ['/de', {}], ['/?lang=xx', { 'Accept-Language': 'fr' }], ['/ignored', {}],
        ['/en/about', {}], ['/de/ueber', {}], ['/locales/resources.json?lng=de&ns=translation', {}],
        ['/second', {}], ['/second', { 'Accept-Language': 'fr-CA, en;q=0.8' }], ['/second?lang=fr', {}], ['/second', { Cookie: 'locale=fr' }], ['/second/set/fr', {}],
    ]) await t.request({ path, headers });
    await t.request({ method: 'POST', path: '/change' });
    await t.request({ method: 'POST', path: '/locales/add/de/translation', headers: { 'Content-Type': 'application/json' }, body: '{"new":"neu"}' });
};
