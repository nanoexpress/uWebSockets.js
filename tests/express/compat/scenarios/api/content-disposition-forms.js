/* res.attachment and res.download file names: spaces, quotes, backslashes, unicode, paths, percents, empty */
const express = require('express');

module.exports = async (t) => {
    const file = t.file('data.bin', 'data');
    const names = ['plain.txt', 'with space.txt', 'quote"d.txt', 'back\\slash.txt', 'naïve résumé.pdf', '日本語.txt', 'dir/nested/file.txt',
        'percent%20.txt', 'emoji-😀.png', 'no-extension', ''];
    const app = express();
    app.get('/attachment/:i', (req, res) => res.attachment(names[req.params.i]).send('x'));
    app.get('/download/:i', (req, res) => res.download(file, names[req.params.i]));
    await t.listen(app);
    for (let i = 0; i < names.length; i++) await t.request({ path: `/attachment/${i}` });
    for (const i of [1, 4, 5, 10]) await t.request({ path: `/download/${i}` });
};
