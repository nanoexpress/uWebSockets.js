/* The uWS API through import = require. */
import uWS = require('uWebSockets.js');

const app = uWS.App();
app.get('/', (res: uWS.HttpResponse, req: uWS.HttpRequest) => {
    res.end(req.getUrl());
});
app.listen(9001, (token) => {
    if (token) uWS.us_listen_socket_close(token);
});

export = app;
