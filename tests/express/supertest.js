/* supertest for the Express suite: an application is given to it as the server of the layer, not
 * wrapped in http.createServer. supertest then listens on a free port and closes the server after the
 * request, as it does with a node:http server it creates */
const supertest = require(require.resolve('supertest', { paths: [__dirname] }));
const Server = require(process.env.EXPRESS_LAYER_SERVER);

const served = (app) => (typeof app === 'function' && typeof app.handle === 'function' && typeof app.set === 'function' ? new Server(app) : app);

module.exports = (app, options) => supertest(served(app), options);
module.exports.Test = supertest.Test;
module.exports.agent = (app, options) => supertest.agent(served(app), options);
