/* Sub-applications and routers mounted on several paths at once and on a parameter */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const blog = express();
    blog.get('/', (req, res) => res.send(`blog at ${req.baseUrl} (mountpath ${JSON.stringify(blog.mountpath)})`));
    app.use(['/blog', '/news'], blog);
    const user = express.Router({ mergeParams: true });
    user.get('/', (req, res) => res.send(`user ${req.params.id} at ${req.baseUrl}`));
    app.use('/users/:id', user);
    app.use('/v{:version}/api', (req, res) => res.send(`api ${req.params.version ?? 'none'} ${req.url}`));
    await t.listen(app);
    for (const path of ['/blog', '/news/', '/users/7', '/users/7/', '/v2/api/x', '/v/api/y']) await t.request({ path });
};
