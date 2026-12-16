'use strict';

/* What the package does otherwise than Express over node:http and is known for it: each difference with
 * what differs, why (whose doing it is, and whether it stays or waits for a task), the engines running the
 * target it shows under (and, where only some versions of Node running the reference behave so, their major
 * versions as nodes; where it shows only over TLS, run.js --tls, tls: true, and only without it, tls: false),
 * the scenarios it shows in, and the lines of lib/compare.js it explains there. A
 * line is a string, the line as it is, or a RegExp. run.js fails a scenario on a line that no known
 * difference explains, and on a known difference that no longer shows: none of its lines in a scenario it
 * lists, or one of its lines in none of them. A RegExp that takes every line of an exchange goes with the
 * line of what differs there, as it is: the rest of the exchange follows from it */

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const at = (n, request) => `^exchange ${n} \\(${escape(request)}[^)]*\\) `;

/* Every line of exchange n, whose request line starts with request */
const exchange = (n, request) => new RegExp(at(n, request));

/* The line of its status line */
const status = (n, request, reference, target) => new RegExp(`${at(n, request)}status: reference "${escape(reference)}" \\| target "${escape(target)}"$`);

/* Exchange n, answered 400 Bad Request in place of what the application answers */
const refused = (n, request, reference = 'HTTP/1.1 200 OK') => [status(n, request, reference, 'HTTP/1.1 400 Bad Request'), exchange(n, request)];

/* The lines of the body of exchange n, and of the fields that follow from it */
const body = (n, request) => new RegExp(`${at(n, request)}(header (etag|content-length): |body at \\d+ )`);

const PARSER = 'The core (uWS) decides it, and its HTTP/1.1 items (c051727) left it so';
const WRITING = 'The response path of the layer (how it writes a response to uWS, 240f8a17) does not cover it';
const BUN = 'Under Bun the package serves with src/bun.js on Bun.serve, which decide it';
const SSL_APP = "Over TLS the application is served from the SSLApp given to app.listen(express.SSLApp(...), ...), which stays the caller's";
const TLS_FINISH = 'node:https finishes a response once its TLS socket has written it out, a turn of the loop later than node:http over TCP; '
    + 'the layer finishes it as over TCP';

module.exports = [
    /* The HTTP parser of uWS */
    {
        difference: 'The 400 Bad Request to a request without Host has no Date and no empty chunked body',
        reason: 'Both sides refuse it (RFC 9112 3.2); the answer of node:http has a Date and an empty chunked body, the one of the '
            + `parser of uWS, and of Bun.serve under Bun, neither. ${PARSER}`,
        engines: ['node', 'bun'],
        scenarios: ['api/req-host-variants'],
        lines: [
            'exchange 9 (GET / HTTP/1.1) header date: reference "<date>" | target (absent)',
            'exchange 9 (GET / HTTP/1.1) header transfer-encoding: reference "chunked" | target (absent)',
        ],
    },
    {
        difference: 'Request trailers are dropped',
        reason: 'node:http gives the trailer section of a chunked request in req.trailers and req.rawTrailers; uWS reads and checks it '
            + '(c051727) but has no API that hands it over, and Bun.serve drops it under Bun',
        engines: ['node', 'bun'],
        scenarios: ['patterns/body-chunked-trailers'],
        lines: [
            'record 2 "trailers after end".trailers.x-checksum: reference "abc123" | target (none)',
            'record 2 "trailers after end".raw: reference ["X-Checksum","abc123"] | target []',
        ],
    },
    {
        difference: 'CONNECT gets 400 Bad Request',
        reason: "node:http hands CONNECT to the server's 'connect' event and, with no listener, closes the connection without an "
            + `answer; uWS answers 400, and so does src/bun.js under Bun, where Bun.serve would hand it over. ${PARSER}`,
        engines: ['node', 'bun'],
        scenarios: ['patterns/methods-invalid'],
        lines: ['exchange 3 (CONNECT compat.test:443 HTTP/1.1) error: reference "closed without a response" | target (none)', exchange(3, 'CONNECT ')],
    },
    {
        difference: "A body cut short by the client's half-close gets no answer",
        reason: 'The client sends 5 of the 50 bytes it announced and shuts its side down: node:http answers 400 Bad Request on the '
            + 'half-open connection, uWS (and Bun.serve under Bun) close the connection',
        engines: ['node', 'bun'],
        scenarios: ['middleware/raw-body'],
        lines: ['exchange 5 (POST / HTTP/1.1) error: reference (none) | target "closed without a response"', exchange(5, 'POST / HTTP/1.1')],
    },
    {
        difference: 'rawHeaders has the names in lower case',
        reason: 'The parser of uWS lower-cases the field names as it reads them and keeps no other spelling: rawHeaders has them so, '
            + 'in the order received, with their values. It stays so',
        engines: ['node'],
        scenarios: ['patterns/headers-duplicate'],
        lines: [/^record 2 "rawHeaders"\[\d+\]: reference "([^"]+)" \| target "\1"$/i],
    },

    /* The layer, as the bindings of uWS let it be */
    {
        difference: 'A connection that sent nothing is not ended with the server',
        reason: "Bun.serve tells of no connection that has no request, so there is no 'connection' event for it and nothing to close it "
            + 'by. Bun closes it itself 8 to 12 s after it opened, and not at all once the server has stopped',
        engines: ['bun'],
        scenarios: ['software/lil-http-terminator'],
        lines: ['exchange 7 value: reference true | target false'],
    },
    {
        difference: 'One socket object per request, not per connection',
        reason: 'Bun.serve tells of no connection: not when one opens, is idle or closes. Two requests of one have the address and port of '
            + 'the client in common, which the next connection may have as well. Under Bun req.socket is made for each request, and the '
            + "server's 'connection' event emitted with it; on Node both are of the connection (benchmark/optimizations/express-connection.md)",
        engines: ['bun'],
        scenarios: ['api/server-connections', 'patterns/keepalive-requests'],
        lines: [
            /^record \d+ "[A-Z]+ \/\w+: same socket object as the previous request": reference true \| target false$/,
            `record 11 "'connection' events of two requests on one": reference 1 | target 2`,
        ],
    },
    {
        difference: 'A socket has the state, the bytes, the timeout and the end of its request, not of its connection',
        reason: 'It is one per request under Bun, as above: nothing is kept on it for the next one, it ends with the response, and ending it '
            + 'then does not close the connection',
        engines: ['bun'],
        scenarios: ['api/connection-state', 'api/connection-socket'],
        lines: [/^/],
    },
    {
        difference: 'close() closes a busy connection after its answer',
        reason: 'Under Bun the idle connection is closed at once, as with node:http, and the busy one gets its answer. With the last '
            + 'answer the layer closes its App and with it every connection left (_closeConnections() of src/express/uws-listener.js), '
            + 'as Bun.serve tells of none to wait for; node:http leaves it open',
        engines: ['bun'],
        scenarios: ['api/shutdown-keepalive'],
        lines: ['exchange 4 value: reference false | target true'],
    },
    {
        difference: 'getConnections() counts the requests in flight',
        reason: 'Bun.serve tells of no connection opening or closing (src/bun.js has no filter()): under Bun, getConnections() counts '
            + 'the requests in flight, none here while a connection is open',
        engines: ['bun'],
        scenarios: ['api/server-properties'],
        lines: ['record 4 "getConnections".count: reference 1 | target 0'],
    },

    /* The 'upgrade' event of the server */
    {
        difference: '100 Continue goes to a request that asks for an upgrade and expects it',
        reason: 'uWS answers this expectation itself, whatever else the request asks for, and RFC 9110 7.8 demands the 100 before the '
            + '101; node:http does not look at Expect when a request upgrades. It stays so',
        engines: ['node'],
        scenarios: ['upgrade/conditions'],
        lines: ['exchange 8 (GET /up HTTP/1.1) interim: reference (none) | target [{"status":"HTTP/1.1 100 Continue","headers":[]}]'],
    },
    {
        difference: "The body of a request that asks for an upgrade is the beginning of the listener's head",
        reason: 'Node 26 reads the body into the request and gives what follows it as the head; Node 22 and 24 give everything behind '
            + 'the request line and headers as the head, the body first, and so does the layer on every version: libraries that '
            + 'upgrade a connection read neither',
        engines: ['node'],
        nodes: [26],
        scenarios: ['upgrade/request-body'],
        lines: ['record 1 "request".body: reference "body" | target ""', 'record 1 "request".head: reference "behind" | target "bodybehind"'],
    },
    {
        difference: "The server emits no 'upgrade' event under Bun",
        reason: 'Bun.serve gives no connection to read and write: its server.upgrade() makes a WebSocket of Bun, and nothing else. A '
            + "request that asks for an upgrade goes to the application, as on a server without an 'upgrade' listener; what "
            + 'src/bun.js would need is in benchmark/optimizations/express-upgrade.md',
        engines: ['bun'],
        scenarios: [
            'upgrade/backpressure', 'upgrade/behind-file', 'upgrade/conditions', 'upgrade/connection-object', 'upgrade/destroy', 'upgrade/express-ws',
            'upgrade/faye-websocket', 'upgrade/half-close', 'upgrade/http-proxy-ws', 'upgrade/listeners',
            'upgrade/max-connections', 'upgrade/proxy-middleware-ws', 'upgrade/raw-echo', 'upgrade/request-body',
            'upgrade/server-close', 'upgrade/server-connections', 'upgrade/should-upgrade-callback', 'upgrade/socket-io',
            'upgrade/socket-properties', 'upgrade/sockjs', 'upgrade/timeouts', 'upgrade/ws-deflate', 'upgrade/ws-frames',
            'upgrade/ws-many-clients', 'upgrade/ws-no-server', 'upgrade/ws-server', 'upgrade/ws-server-close',
            'upgrade/ws-slow-client',
        ],
        lines: [/^/],
    },

    /* How the layer writes a response */
    {
        difference: 'A Content-Length that does not match the body: the length of the body is sent',
        reason: 'node:http sends the field as set and the body as written, so the client waits for the rest of a short body and stops '
            + `at the length of a long one; uWS writes the length of the body it is given. ${WRITING}`,
        engines: ['node', 'bun'],
        scenarios: ['patterns/content-length-mismatch'],
        lines: [
            'exchange 1 (GET /short HTTP/1.1) error: reference "no response within 500 ms" | target (none)',
            'exchange 1 (GET /short HTTP/1.1) incomplete: reference true | target (none)',
            'exchange 1 (GET /short HTTP/1.1) header content-length: reference "10" | target "3"',
            'exchange 2 (GET /long HTTP/1.1) header content-length: reference "2" | target "6"',
            'exchange 2 (GET /long HTTP/1.1) body at 2 (lengths 2, 6): reference "ab" | target "abcdef"',
        ],
    },
    {
        difference: 'addTrailers() sends no trailers',
        reason: `node:http sends them after a chunked body. ${WRITING}`,
        engines: ['node', 'bun'],
        scenarios: ['patterns/response-trailers'],
        lines: ['exchange 1 (GET / HTTP/1.1) trailers: reference [["Content-MD5","7895bf4b8828b55ceaf47747b4bca667"],["X-Count","2"]] | target (none)'],
    },
    {
        difference: 'write() does not return false while the client reads slowly',
        reason: 'The application writes 16 KB at a time to a client that does not read yet: node:http returns false at the 4th '
            + `write and emits 'drain' later, the layer hands every write to uWS and returns true. ${WRITING}`,
        engines: ['node'],
        scenarios: ['patterns/stream-backpressure'],
        lines: [
            /^exchange 1 \(GET \/ HTTP\/1\.1\) body at 65536 \(lengths 65539, 1048579\): /,
            'record 1 "writes until false (64: never false)": reference 4 | target 64',
            'record 2 "writableNeedDrain": reference true | target false',
            'record 3: reference "drain" | target (none)',
        ],
    },

    /* Node 22 */
    {
        difference: 'writableFinished is true as soon as the body is written out, before the response emits finish',
        reason: 'Under Node 22 node:http says so once nothing waits to be written, and end() called again then calls back at once '
            + "with ERR_STREAM_ALREADY_FINISHED; from Node 24 on it is true with 'finish', and the layer does as Node 24 and 26 do. Over "
            + 'TLS node:https of Node 22 finishes later, as all do (see below)',
        engines: ['node'],
        nodes: [22],
        tls: false,
        scenarios: ['patterns/response-node-properties', 'patterns/end-twice'],
        lines: [
            'record 4 "after end".writableFinished: reference true | target false',
            'record 2: reference "third end callback (no data)" | target (none)',
            'record 3 of the target: reference (none) | target "third end callback (no data)"',
        ],
    },
    {
        difference: "The response emits 'close' before the request",
        reason: "Under Node 22 the server emits 'close' on the response and then on the request it read; from Node 24 on the other "
            + 'way round, and the layer does as Node 24 and 26 do. Over TLS node:https of Node 22 emits them as the later ones do',
        engines: ['node'],
        nodes: [22],
        tls: false,
        scenarios: ['patterns/events-order'],
        lines: [
            'record 1 "order"[8]: reference "res close" | target "req close"',
            'record 1 "order"[9]: reference "req close" | target "res close"',
        ],
    },

    /* Bun */
    {
        difference: 'Pipelined requests behind an answer still pending get no answer: the connection is closed',
        reason: 'The client writes five requests at once, the first answered after 40 ms: node:http answers them in order, as uWS '
            + 'does; Bun.serve closes the connection when a request comes while the answer to the one before is pending, before '
            + 'src/bun.js is told of it',
        engines: ['bun'],
        scenarios: ['patterns/pipelining'],
        lines: [
            /^exchange [1-5] \([^)]*\) error: reference \(none\) \| target "closed without a response"$/,
            /^exchange [1-5] \([^)]*\) (status: reference "HTTP\/1\.1 200 OK" \| target \(none\)|header [a-z-]+: reference .+ \| target \(absent\)|body: reference .+ \| target \(none\))$/,
        ],
    },
    {
        difference: 'A request with a body of more than a packet gets no answer when something follows the body at once',
        reason: 'The client sends two requests in one write, then one with a line end behind its body, as some old clients do, with bodies of '
            + '200 and of 3,000 bytes: node:http answers all. src/bun.js reads a body of up to 1,460 bytes in the handler, where its answer '
            + 'is out before Bun.serve reads on, and looks at a longer one at the next turn of the event loop, as it can tell a whole one from '
            + 'its first part only there (_read() and _arrive()). By then Bun.serve has read on: it closes the connection as above, and '
            + 'answers 400 to the line end. An application that waits for anything before it answers has both with any body',
        engines: ['bun'],
        scenarios: ['patterns/pipelining-bodies'],
        lines: [
            /^exchange [45] \(POST \/json HTTP\/1\.1\) error: reference \(none\) \| target "closed without a response"$/,
            /^exchange [45] \(POST \/json HTTP\/1\.1\) (status: reference "HTTP\/1\.1 200 OK"|body: reference .+) \| target \(none\)$/,
            /^exchange [456] \(POST \/json HTTP\/1\.1\) header [a-z-]+: reference .+ \| target \(absent\)$/,
            'exchange 6 (POST /json HTTP/1.1) status: reference "HTTP/1.1 200 OK" | target "HTTP/1.1 400 Bad Request"',
            'exchange 6 (POST /json HTTP/1.1) header connection: reference (absent) | target "close"',
            'exchange 6 (POST /json HTTP/1.1) body at 0 (lengths 1, 0): reference "3" | target ""',
        ],
    },
    {
        difference: 'An upload of more than 1 MB, or in chunks, that is answered before it has come does not come',
        reason: 'node:http gives a reader all of a body, also after the response; Bun.serve gives nothing more of one once its response is '
            + 'complete. The layer has the end of the response wait for a body with a Content-Length of up to 1 MB, and keeps what the '
            + 'application does not read on (waitsForBody of src/express/http.js); that would be too much of a longer one, and one in chunks '
            + "need not end. What is left of those is lost: the request gets no 'end', as from a client that left after the response",
        engines: ['bun'],
        scenarios: ['patterns/early-answer'],
        lines: [
            /^record \d+: reference "\/(pipe|data|late|async)\/(100\/chunked|8000000|8000000\/chunked)" \d+ \| target \(none\)$/,
            /^record \d+ of the target: reference \(none\) \| target "waitFor timed out" "\/(pipe|data|late|async)\/(100\/chunked|8000000|8000000\/chunked)"$/,
        ],
    },
    {
        difference: 'An answer to HEAD without a length says Transfer-Encoding: chunked',
        reason: 'node:http writes no length the application did not set in an answer to HEAD, and no Transfer-Encoding; Bun.serve '
            + 'writes one of the two in every answer to HEAD, a length of 0 where it has none, and src/bun.js says chunked, which '
            + `promises no length. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/head-method-changed', 'patterns/head-requests', 'software/angular-ssr', 'software/fetch-apps-mounted',
            'software/react-router', 'software/tus-upload'],
        lines: [
            'exchange 3 (HEAD /stream HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            'exchange 5 (HEAD /explicit HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            'exchange 5 (HEAD /stream HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            'exchange 9 (HEAD /end HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            'exchange 11 (HEAD / HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            'exchange 12 (HEAD /items/1 HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            /^exchange [358] \(HEAD \/files\/upload-1 HTTP\/1\.1\) header transfer-encoding: reference \(absent\) \| target "chunked"$/,
            /^exchange \d+ \(HEAD \/(h3|h3-1|hono)\/hello\/ada HTTP\/1\.1\) header transfer-encoding: reference \(absent\) \| target "chunked"$/,
        ],
    },
    {
        difference: 'The length the application set for a body it leaves out goes as 0',
        reason: "A GET made HEAD by a middleware: Express's send() leaves the body out and node:http sends the length it set, so the "
            + `client waits for the body until the connection closes; Bun.serve writes Content-Length: 0. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/head-method-changed'],
        lines: [
            /^exchange 1[3-5] \(GET \/head\/\w+ HTTP\/1\.1\) incomplete: reference true \| target \(none\)$/,
            /^exchange 1[3-5] \(GET \/head\/\w+ HTTP\/1\.1\) header content-length: reference "\d+" \| target "0"$/,
        ],
    },
    {
        difference: 'A body without Content-Type gets one',
        reason: 'node:http sends no Content-Type the application did not set; Bun.serve gives a body without one text/plain;charset=utf-8, '
            + `or application/octet-stream for bytes. ${BUN}`,
        engines: ['bun'],
        scenarios: ['middleware/express-fileupload', 'middleware/on-headers-order', 'middleware/passport-callback', 'middleware/proxy-events-errors',
            'patterns/body-chunked-trailers', 'patterns/content-length-mismatch', 'patterns/end-twice', 'patterns/events-order', 'patterns/head-method-changed',
            'patterns/headers-non-ascii',
            'patterns/response-internals', 'patterns/response-trailers', 'patterns/send-body-types', 'patterns/write-encodings', 'patterns/writehead-forms',
            'software/connect-mounted', 'software/graphql-http', 'software/http-proxy', 'software/koa-mounted', 'software/mcp-sse',
            'software/passport-tokens', 'software/rate-limiter-flexible', 'software/request-ids', 'software/session-stores', 'software/static-servers',
            'software/swagger-stats', 'software/webhook-receivers'],
        lines: [
            /^exchange \d+ \(.*\) header content-type: reference \(absent\) \| target "(text\/plain;charset=utf-8|application\/octet-stream)"$/,
            'exchange 15 (GET /dev/.hidden HTTP/1.1) header content-type: reference "" | target ["","application/octet-stream"]',
        ],
    },
    {
        difference: "The Content-Type of a Web Response is the engine's",
        reason: "Koa, @tus/server, React Router, h3 and Hono answer with a Response: Node's gives a body of text text/plain;charset=UTF-8 and Response.json() "
            + "application/json, Bun's says nothing of a text (Bun.serve then adds a type of its own, or none to an empty body) and spells the "
            + 'charset of json() without a space. With Express itself on Bun it is the same',
        engines: ['bun'],
        scenarios: ['software/fetch-apps-mounted', 'software/koa-mounted', 'software/react-router', 'software/tus-upload'],
        lines: [
            /^exchange \d+ \(.*\) header content-type: reference "text\/plain; ?charset=UTF-8" \| target (\(absent\)|"application\/octet-stream"|"text\/plain; charset=UTF-8")$/,
            'exchange 16 (PUT /echo HTTP/1.1) header content-type: reference "application/json; charset=utf-8" | target "application/json;charset=utf-8"',
        ],
    },
    {
        difference: "The status line has Bun's reason phrase, not the application's",
        reason: 'node:http sends the statusMessage set, or its own phrase ("unknown" for a code it has none for); Bun.serve its '
            + `own phrase, "HM" for a code it has none for. ${BUN}`,
        engines: ['bun'],
        scenarios: ['api/response-helpers', 'api/statuses-forms', 'middleware/cors-dynamic', 'middleware/on-headers', 'patterns/writehead-forms',
            'software/fetch-apps-mounted', 'software/react-router', 'software/tus-upload'],
        lines: [/^exchange \d+ \(.*\) status: reference "HTTP\/1\.1 (\d{3}) [^"]*" \| target "HTTP\/1\.1 \1 [^"]*"$/],
    },
    {
        difference: 'The values of a response field set more than once are joined into one',
        reason: `node:http writes each value in a field line of its own; Bun.serve joins them with ", " (Set-Cookie aside). ${BUN}`,
        engines: ['bun'],
        scenarios: ['api/response-helpers', 'api/route-chaining', 'patterns/set-cookie-forms', 'patterns/writehead-forms', 'software/passport-tokens'],
        lines: [
            /^exchange \d+ \(.*\) header x-[a-z]+: reference \["[^"]*"(,"[^"]*")+\] \| target "[^"]*(, [^"]*)+"$/,
            /^exchange 23 \(GET \/any HTTP\/1\.1\) header www-authenticate: reference \["Bearer .*","Basic .*"\] \| target "Bearer .*, Basic .*"$/,
        ],
    },
    {
        difference: 'A connection the application destroys is reset',
        reason: 'node:http closes it (the client sees the end of the connection, without or within an answer); under Bun it is reset '
            + `(ECONNRESET). ${BUN}`,
        engines: ['bun'],
        scenarios: ['middleware/errorhandler', 'middleware/finalhandler', 'patterns/destroy-forms', 'patterns/timeouts', 'patterns/errors-in-streams',
            'software/koa-mounted'],
        lines: [
            /^exchange \d+ \(.*\) error: reference "closed without a response" \| target "connection error ECONNRESET"$/,
            'exchange 5 (GET /next-after-flush HTTP/1.1) error: reference (none) | target "connection error ECONNRESET"',
            exchange(5, 'GET /next-after-flush '),
        ],
    },
    {
        difference: "The messages of JavaScriptCore's errors are not V8's",
        reason: 'A JSON syntax error, calling what is not a function, a property of undefined or without a setter, and a module that is missing '
            + 'are worded by the engine: the body parser and the application send the message, and with it the length and ETag of the body change',
        engines: ['bun'],
        scenarios: ['api/builtin-parsers', 'middleware/typical-stack', 'patterns/keepalive-after-errors', 'patterns/write-encodings',
            'software/apollo-server', 'software/connect-rpc', 'software/feathers', 'software/openapi-backend', 'software/routing-controllers',
            'software/sanitizers', 'software/view-consolidate-mustache', 'software/view-eta-liquid'],
        lines: [
            body(4, 'POST /talk.Talk/Say '),
            body(8, 'POST /graphql '),
            body(13, 'POST /messages '),
            'record 3 "error": reference "Expected property name or \'}\' in JSON at position 1 (line 1 column 2)" | target "JSON Parse error: Expected \'}\'"',
            body(11, 'POST /pets '),
            body(16, 'POST /users '),
            body(1, 'POST /strict'),
            body(9, 'GET /no-engine '),
            body(3, 'GET /eta/fails '),
            body(2, 'POST /json '),
            body(4, 'POST /json '),
            body(6, 'POST /json '),
            body(4, 'POST /api/items '),
            'record 3 "log": reference "POST /api/items 400 40 - 0.000 ms\\n" | target "POST /api/items 400 44 - 0.000 ms\\n"',
            /^exchange 7 \(POST \/json HTTP\/1\.1\) body at \d+ \(lengths \d+, \d+\): reference .*SyntaxError: Expected property name .* \| target .*SyntaxError: JSON Parse error: /,
            'record 2 "setDefaultEncoding": reference "res.setDefaultEncoding is not a function" | target "res.setDefaultEncoding is not a function. (In \'res.setDefaultEncoding(\\"hex\\")\', \'res.setDefaultEncoding\' is undefined)"',
        ],
    },
    {
        difference: 'The request target reaches the application normalized',
        reason: 'node:http hands the target over as received; Bun.serve resolves dot segments, cuts the absolute form to its path, '
            + `and percent-encodes a byte beyond ASCII or a quote (where node:http refuses the raw byte with 400). ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/url-forms', 'patterns/path-raw-bytes', 'patterns/path-forms', 'software/static-servers'],
        lines: [
            body(16, 'GET /dev/../secret '),
            body(2, 'GET /a/./b/../c '),
            body(3, 'GET /../../etc/passwd '),
            body(10, 'GET /%2e%2e/encoded-dots '),
            body(2, 'GET /a"b '),
            body(9, 'GET /./a/../b '),
            status(1, 'GET /caf', 'HTTP/1.1 400 Bad Request', 'HTTP/1.1 200 OK'),
            exchange(1, 'GET /caf'),
            body(1, 'GET http://compat.test/'),
            body(2, 'GET http://other.test:8080/'),
        ],
    },
    {
        difference: 'OPTIONS * gets 400 Bad Request',
        reason: `node:http hands the asterisk form to the application as req.url "*", Bun.serve refuses it. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/path-forms'],
        lines: refused(3, 'OPTIONS * '),
    },
    {
        difference: 'HTTP/1.0 requests are taken for HTTP/1.1',
        reason: 'node:http gives req.httpVersion 1.0, closes the connection unless asked to keep it and frames a body of unknown '
            + `length by closing; under Bun the request is 1.1 and is answered so. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/http10', 'patterns/large-files'],
        lines: ['exchange 1 (GET / HTTP/1.0) header connection: reference "close" | target (absent)', /^exchange \d+ \(\w+ \S+ HTTP\/1\.0\) /],
    },
    {
        difference: "The request's fields given more than once are joined into one, and come in another order",
        reason: 'node:http keeps each field line (rawHeaders, headersDistinct) and joins in req.headers as Node does (Content-Type '
            + `and User-Agent keep the first); Bun.serve hands over one value per name, the lines joined. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/headers-duplicate', 'middleware/proxy-basic'],
        lines: [
            /^record 1 "headers"\.(content-type|user-agent): reference "[^"]*" \| target "[^"]*, [^"]*"$/,
            /^record 2 "rawHeaders": reference \["Host",/,
            /^record 4 "headersDistinct"\.[a-z-]+: reference \["[^"]*"(,"[^"]*")+\] \| target \["[^"]*"\]$/,
            /^record 1 "upstream received"\.headers\[[0-2]\]\[[01]\]: reference "[^"]*" \| target "[^"]*"$/,
        ],
    },
    {
        difference: 'Unknown methods get no answer: the connection is closed',
        reason: 'node:http answers FOOBAR and the lower-case get with 400; Bun.serve takes the methods it knows only, and closes the '
            + `connection without an answer on any other token of letters. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/methods-invalid'],
        lines: [
            'exchange 1 (FOOBAR / HTTP/1.1) error: reference (none) | target "closed without a response"',
            exchange(1, 'FOOBAR '),
            'exchange 2 (get / HTTP/1.1) error: reference (none) | target "closed without a response"',
            exchange(2, 'get '),
        ],
    },
    {
        difference: 'The body of a GET is dropped: the body parser answers 400',
        reason: `node:http hands over the body of a GET; Bun.serve does not, while Content-Length still announces it. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/methods-invalid'],
        lines: refused(4, 'GET /body '),
    },
    {
        difference: "The application's Content-Length: 0 on a 204 is not sent",
        reason: 'cors answers a preflight 204 with Content-Length: 0, and a proxy passes one on; node:http sends the field as set, Bun.serve '
            + `does not. ${BUN}`,
        engines: ['bun'],
        scenarios: ['middleware/cors-options', 'middleware/cors-simple', 'middleware/typical-stack', 'software/apollo-server', 'software/graphql-yoga',
            'software/http-proxy', 'software/json-server'],
        lines: [
            /^exchange \d+ \(OPTIONS \S+ HTTP\/1\.1\) header content-length: reference "0" \| target \(absent\)$/,
            'exchange 4 (GET /api/empty HTTP/1.1) header content-length: reference "0" | target (absent)',
        ],
    },
    {
        difference: 'Content-Length and Transfer-Encoding set on a 204 are not sent',
        reason: `node:http sends them as set; Bun.serve drops them. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/statuses-without-body'],
        lines: [
            'exchange 4 (GET /204-headers HTTP/1.1) header content-length: reference "5" | target (absent)',
            'exchange 4 (GET /204-headers HTTP/1.1) header transfer-encoding: reference "chunked" | target (absent)',
        ],
    },
    {
        difference: 'writeContinue(), writeProcessing() and writeEarlyHints() send no interim answer',
        reason: `node:http sends the 1xx answer before the final one; Bun.serve sends none, and writeInterim() of src/bun.js nothing. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/statuses-without-body'],
        lines: [/^exchange [678] \(GET \/(continue|processing|hints) HTTP\/1\.1\) interim: reference \[\{"status":"HTTP\/1\.1 10[023] [^"]+",.+\] \| target \(none\)$/],
    },
    {
        difference: 'Connection: close asked for by the request is not answered where the application has not read its headers',
        reason: 'node:http answers it with Connection: close; Bun.serve closes the connection after the answer without the field, '
            + 'and the layer has it said only where the request\'s headers were read already (res.send() reads them), as reading them '
            + `for it would cost every answer. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/head-method-changed'],
        lines: ['exchange 16 (GET /head/end HTTP/1.1) header connection: reference "close" | target (absent)'],
    },
    {
        difference: 'An upload of up to 1,460 bytes that is aborted hands over none of its body',
        reason: 'node:http hands over the body as it comes, until the abort, and so does Bun.serve. src/bun.js reads one that fits into a '
            + 'packet in one piece, of which nothing comes when the client leaves before its end. As a stream it costs 67 to 86 % more '
            + 'CPU on the raw API and 53 % more through the layer; looked at a turn later, as a longer one is, it costs 44 % less, but a '
            + 'request behind it in the same packet gets no answer (benchmark/optimizations/bun-parity.md, sixth round)',
        engines: ['bun'],
        scenarios: ['patterns/abort-upload', 'patterns/abort-upload-json'],
        lines: [
            'record 1: reference "got the first half" | target (none)',
            'record 1 of the target: reference (none) | target "waitFor timed out" "got the first half"',
            'record 5 "req close".received: reference 500 | target 0',
            'record 2 "error middleware".received: reference 7 | target 0',
        ],
    },
    {
        difference: "A body of up to 1,460 bytes that is sent in two pieces comes in one 'data' event",
        reason: 'node:http emits the pieces as they come, and Bun.serve hands them over so; src/bun.js reads a body that fits into a '
            + 'packet in one piece, for its cost (the difference above)',
        engines: ['bun'],
        scenarios: ['patterns/events-order'],
        lines: [/^record 1 "order": reference \["req resume","req data","req data","req end",.+ \| target \["req resume","req data","req end",/],
    },
    {
        difference: 'graphql-yoga and h3 set no Content-Length on Bun',
        reason: "They answer with the Response of the engine: their own for Node.js has a Content-Length, Bun's none, so the body written in "
            + 'parts goes chunked. With Express itself on Bun it is the same',
        engines: ['bun'],
        scenarios: ['software/fetch-apps-mounted', 'software/graphql-yoga'],
        lines: [
            /^exchange [1-9] \(.*\) header content-length: reference "\d+" \| target \(absent\)$/,
            /^exchange [1-9] \(.*\) header transfer-encoding: reference \(absent\) \| target "chunked"$/,
        ],
    },
    {
        difference: 'serverless-http does not run on Bun',
        reason: "It gives node:http's ServerResponse a socket of its own making, without once(), which Bun's ServerResponse calls and Node's does "
            + 'not: with Express itself on Bun it is the same',
        engines: ['bun'],
        scenarios: ['software/serverless'],
        lines: [/^scenario error: reference \(none\) \| target "socket\.once is not a function/, /^record \d+: reference "(serverless-|finish" ).* \| target \(none\)$/],
    },
    {
        difference: 'undici.stream() is not there on Bun',
        reason: 'Bun has an undici of its own in place of the one installed, whose stream() throws "This function is not yet implemented in '
            + 'Bun": with Express itself on Bun it is the same',
        engines: ['bun'],
        scenarios: ['software/http-clients-piped'],
        lines: [/^exchange 3[1-6] \(\w+ \/undici\/stream\/\S+ HTTP\/1\.1\) /, 'record 6 "undici/stream, large": reference 300000 | target 2'],
    },
    {
        difference: 'A large file the kernel sends has ended once Bun has it: a client that leaves is not told, destroy() does not cut it',
        reason: 'node:http ends the response when the last of the file is written, gives the callback of sendFile() ECONNABORTED '
            + 'when the client leaves before, and cuts the file on destroy(). Under Bun the layer hands it to Bun.serve as a slice '
            + 'of Bun.file() (respondWithFile() of src/bun.js), which tells nothing of how far it is or of its end, and cannot be '
            + 'stopped: the response ends, with its callback, when Bun takes it. For that a request of 1 MB costs 84 % less CPU, '
            + 'one of 32 MB 85 %, and a client that does not read holds 15 kB of memory in place of 463 kB '
            + '(benchmark/optimizations/bun-parity.md, fifth round). With a timeout, or while the body of the request comes, the '
            + 'layer streams the file',
        engines: ['bun'],
        scenarios: ['patterns/large-files', 'software/media-player'],
        lines: [
            /^record \d+: reference "sent" "ECONNABORTED" \| target \(none\)$/,
            /^record \d+ of the target: reference \(none\) \| target "sent" \{"#":"undefined"\}$/,
            /^record \d+(: reference "\w+ on the way" \{.*\} \| target \(none\)| of the target: reference \(none\) \| target "\w+ on the way" \{"headersSent":true,"ended":true,.*\}| "\w+ on the way"\.ended: reference false \| target true)$/,
            /^record \d+: reference "\/huge\/((leaving|destroyed|closed) callback" \{"error":"ECONNABORTED",|(destroyed|closed) close" \{)"headersSent":true,"ended":false\} \| target \(none\)$/,
            /^record \d+ of the target: reference \(none\) \| target "\/huge\/((leaving|destroyed|closed) callback" \{"error":"none",|(destroyed|closed) (finish|close)" \{)"headersSent":true,"ended":true\}$/,
            /^record \d+ "(destroyed|closed): complete": reference false \| target true$/,
        ],
    },

    {
        difference: 'The head of a request has no time of its own under Bun',
        reason: 'Bun.serve gives a connection 10 s (8 to 12) until its first request is there, which no option changes, and the head of a '
            + 'later one what is left of the idle timeout: it closes the connection then, without a 408, whatever headersTimeout and, for a '
            + 'connection that sends nothing, timeout say. What src/bun.js has the request for it can time, and does: keepAliveTimeout, '
            + 'and the 408 of requestTimeout to a body that does not come, to which Bun adds a Date and a Content-Length of 0. A body in '
            + 'parts goes in chunks, whatever Content-Length the application set (exchange 9)',
        engines: ['bun'],
        scenarios: ['api/timeouts', 'api/timeouts-none'],
        lines: [
            /^exchange [56] \(/,
            /^exchange [78] \(\(written by hand\)\) header (content-length: reference \(absent\) \| target "0"|date: reference \(absent\) \| target "<date>")$/,
            /^exchange 9 \(\(written by hand\)\) header (connection|content-length|keep-alive|transfer-encoding): /,
            /^exchange 10 \(\(written by hand\)\) /,
        ],
    },

    /* Over TLS: the reference on https.createServer, the target on app.listen(express.SSLApp(...)) */
    {
        difference: 'closeAllConnections() closes no connection',
        reason: `${SSL_APP}: its connections end when their clients close them, when they were idle for keepAliveTimeout, or with the close() `
            + 'of the SSLApp, which ends its WebSockets too. closeIdleConnections() closes those that are idle, with the '
            + 'closeIdleConnections() of Bun.serve; Bun.serve has nothing that closes the others and goes on listening. '
            + 'node:https closes them',
        engines: ['bun'],
        tls: true,
        scenarios: ['api/close-all-connections'],
        lines: ['exchange 3 (GET /hang HTTP/1.1) error: reference "closed without a response" | target "no response within 500 ms"'],
    },
    {
        difference: 'A response closes before its request is read to the end',
        reason: `${TLS_FINISH}: of a request refused without its body, the body comes after the 'close' of the response`,
        engines: ['node', 'bun'],
        tls: true,
        scenarios: ['software/mcp-raw-body'],
        lines: [/^record [56] "closed"\.complete: reference true \| target false$/],
    },
    {
        difference: "A request followed by the client's close_notify is not answered",
        reason: 'The client sends its request and half-closes: over TLS a close_notify alert right behind the request, in one read. '
            + "uSockets takes SSL_read's SSL_ERROR_ZERO_RETURN for an error and closes the connection without handing over what it "
            + 'decrypted before (uWebSockets/uSockets/src/crypto/openssl.c, lines 245-253, upstream; U2 in '
            + 'benchmark/optimizations/tls.md); node:https answers, as uWS does over TCP',
        engines: ['node'],
        tls: true,
        scenarios: ['patterns/client-half-close'],
        lines: [
            'exchange 1 (GET /now HTTP/1.1) error: reference (none) | target "closed without a response"',
            exchange(1, 'GET /now '),
            'record 1: reference "req close" | target (none)',
        ],
    },
    {
        difference: "The error event of a second end() comes after the callback of the first",
        reason: `${TLS_FINISH}, after the error a second end() emits on the next tick`,
        engines: ['node', 'bun'],
        tls: true,
        scenarios: ['patterns/end-twice'],
        lines: [
            'record 2: reference "error event" "ERR_STREAM_WRITE_AFTER_END" | target (none)',
            'record 4 of the target: reference (none) | target "error event" "ERR_STREAM_WRITE_AFTER_END"',
        ],
    },
    {
        difference: "The response emits 'finish' before the request emits 'close'",
        reason: `${TLS_FINISH}, before the request's 'close'`,
        engines: ['node'],
        tls: true,
        scenarios: ['patterns/events-order'],
        lines: ['record 1 "order"[7]: reference "req close" | target "res finish"', 'record 1 "order"[8]: reference "res finish" | target "req close"'],
    },
    {
        difference: 'What was just written to an upgraded socket is not in its writableLength',
        reason: 'A TLSSocket of Node counts a write until it hears that it is out, later in the same turn of the loop; uWS has taken it '
            + 'when write() returns, as a net.Socket has',
        engines: ['node'],
        tls: true,
        scenarios: ['upgrade/socket-properties'],
        lines: ['record 7 "written".writableLength: reference 69 | target 0'],
    },
    {
        difference: 'server.maxRequestsPerSocket is 0 where https.Server has none',
        reason: "The layer's server has the 0 of node:http (no limit); the https.Server of Node leaves it undefined, no limit as well",
        engines: ['node', 'bun'],
        tls: true,
        scenarios: ['api/server-properties'],
        lines: [
            'record 1 "defaults".maxRequestsPerSocket: reference {"#":"undefined"} | target 0',
            'record 3 "after setting".maxRequestsPerSocket: reference {"#":"undefined"} | target 0',
        ],
    },
];
