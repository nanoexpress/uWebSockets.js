// @ts-check
/* The uWS API through require() in JavaScript, as an editor checks it. */
const uWS = require('uWebSockets.js');

uWS.App()
    .get('/*', (res, req) => {
        res.writeHeader('Content-Type', 'text/plain').end(req.getUrl());
    })
    .listen(9001, (token) => {
        if (token) console.log(uWS.us_socket_local_port(token));
    });

/** @param {import('uWebSockets.js').HttpResponse} res */
function notFound(res) {
    res.writeStatus('404 Not Found').end();
}

module.exports = { notFound, compression: uWS.SHARED_COMPRESSOR };
