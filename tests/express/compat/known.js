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
        difference: "The server emits no 'connection' event",
        reason: 'The bindings of uWS give no object for a connection, only for a request; filter() tells that one opened or closed, '
            + "with nothing to know it by again, and a socket given to 'connection' would be one whose 'close' never comes. They "
            + 'would need an object or an id per connection, valid until it closes, given by filter() and by each request',
        engines: ['node', 'bun'],
        scenarios: ['api/server-events'],
        lines: ['record 1: reference "connection event" {"remoteAddress":"::ffff:127.0.0.1","destroy":"function"} | target (none)'],
    },
    {
        difference: 'One socket object per request, not per connection',
        reason: "As for the 'connection' event: req.socket is made for each request, so the requests of one keep-alive connection "
            + 'have one each. One per connection would have to find the connection by the address and port of the client, two '
            + 'calls into uWS and a lookup for each request that reads req.socket, and the body parsers read it for each request '
            + '(onFinished.isFinished)',
        engines: ['node', 'bun'],
        scenarios: ['patterns/keepalive-requests'],
        lines: [/^record \d+ "[A-Z]+ \/\w+: same socket object as the previous request": reference true \| target false$/],
    },
    {
        difference: 'close() closes the idle connections only once no request is in flight, and then all of them',
        reason: 'node:http closes an idle keep-alive connection at once, and leaves a busy one open after its answer; uWS can close all '
            + 'the connections of an app, not one: none while a request is in flight, all after it',
        engines: ['node'],
        tls: false,
        scenarios: ['api/shutdown-keepalive'],
        lines: ['exchange 2 value: reference true | target false', 'exchange 4 value: reference false | target true'],
    },
    {
        difference: 'close() closes a busy connection after its answer',
        reason: 'Under Bun, Bun.serve closes the idle connection at once, as node:http does; the busy one is closed after its answer, '
            + 'where node:http leaves it open',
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
    {
        difference: 'write() returns false later than with node:http while the client reads slowly',
        reason: `Writing 16 KB at a time to a client that does not read yet, under Bun false comes at the 16th write, with node:http at the 4th. ${WRITING}`,
        engines: ['bun'],
        scenarios: ['patterns/stream-backpressure'],
        lines: [
            /^exchange 1 \(GET \/ HTTP\/1\.1\) body at 65536 \(lengths 65539, 262147\): /,
            'record 1 "writes until false (64: never false)": reference 4 | target 16',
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
            + 'does; Bun.serve closes the connection when a request comes while the answer to the one before is pending (src/bun.js '
            + 'and Bun.serve, not looked into)',
        engines: ['bun'],
        scenarios: ['patterns/pipelining'],
        lines: [
            /^exchange [1-5] \([^)]*\) error: reference \(none\) \| target "closed without a response"$/,
            /^exchange [1-5] \([^)]*\) (status: reference "HTTP\/1\.1 200 OK" \| target \(none\)|header [a-z-]+: reference .+ \| target \(absent\)|body: reference .+ \| target \(none\))$/,
        ],
    },
    {
        difference: 'An upload sent back to a client that does not read yet is cut',
        reason: 'node:http reads no more of a request whose response waits to be sent. pause() of src/bun.js does nothing, so what the '
            + 'client sends piles up, and past 16 MB (MAX_UNPAUSED_BODY of src/express/http.js) the connection is closed',
        engines: ['bun'],
        scenarios: ['patterns/body-echo-read-late'],
        lines: ['record 1 "the whole body came back": reference true | target false'],
    },
    {
        difference: 'An answer to HEAD without a length says Transfer-Encoding: chunked',
        reason: 'node:http writes no length the application did not set in an answer to HEAD, and no Transfer-Encoding; Bun.serve '
            + 'writes one of the two in every answer to HEAD, a length of 0 where it has none, and src/bun.js says chunked, which '
            + `promises no length. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/head-method-changed', 'patterns/head-requests'],
        lines: [
            'exchange 3 (HEAD /stream HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            'exchange 5 (HEAD /explicit HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            'exchange 5 (HEAD /stream HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
            'exchange 9 (HEAD /end HTTP/1.1) header transfer-encoding: reference (absent) | target "chunked"',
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
            'patterns/response-internals', 'patterns/response-trailers', 'patterns/send-body-types', 'patterns/write-encodings', 'patterns/writehead-forms'],
        lines: [/^exchange \d+ \(.*\) header content-type: reference \(absent\) \| target "(text\/plain;charset=utf-8|application\/octet-stream)"$/],
    },
    {
        difference: "The status line has Bun's reason phrase, not the application's",
        reason: 'node:http sends the statusMessage set, or its own phrase ("unknown" for a code it has none for); Bun.serve its '
            + `own phrase, "HM" for a code it has none for. ${BUN}`,
        engines: ['bun'],
        scenarios: ['api/response-helpers', 'api/statuses-forms', 'middleware/cors-dynamic', 'middleware/on-headers', 'patterns/writehead-forms'],
        lines: [/^exchange \d+ \(.*\) status: reference "HTTP\/1\.1 (\d{3}) [^"]*" \| target "HTTP\/1\.1 \1 [^"]*"$/],
    },
    {
        difference: 'The values of a response field set more than once are joined into one',
        reason: `node:http writes each value in a field line of its own; Bun.serve joins them with ", " (Set-Cookie aside). ${BUN}`,
        engines: ['bun'],
        scenarios: ['api/response-helpers', 'api/route-chaining', 'patterns/set-cookie-forms', 'patterns/writehead-forms'],
        lines: [/^exchange \d+ \(.*\) header x-[a-z]+: reference \["[^"]*"(,"[^"]*")+\] \| target "[^"]*(, [^"]*)+"$/],
    },
    {
        difference: 'A connection the application destroys is reset',
        reason: 'node:http closes it (the client sees the end of the connection, without or within an answer); under Bun it is reset '
            + `(ECONNRESET). ${BUN}`,
        engines: ['bun'],
        scenarios: ['middleware/errorhandler', 'middleware/finalhandler', 'patterns/destroy-forms', 'patterns/timeouts', 'patterns/errors-in-streams'],
        lines: [
            /^exchange \d+ \(.*\) error: reference "closed without a response" \| target "connection error ECONNRESET"$/,
            'exchange 5 (GET /next-after-flush HTTP/1.1) error: reference (none) | target "connection error ECONNRESET"',
            exchange(5, 'GET /next-after-flush '),
        ],
    },
    {
        difference: "The messages of JavaScriptCore's errors are not V8's",
        reason: 'A JSON syntax error, and calling what is not a function, are worded by the engine: the body parser and the '
            + 'application send the message, and with it the length and ETag of the body change',
        engines: ['bun'],
        scenarios: ['api/builtin-parsers', 'middleware/typical-stack', 'patterns/keepalive-after-errors', 'patterns/write-encodings'],
        lines: [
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
        scenarios: ['patterns/url-forms', 'patterns/path-raw-bytes', 'patterns/path-forms'],
        lines: [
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
        reason: `cors answers a preflight 204 with Content-Length: 0; node:http sends the field as set, Bun.serve does not. ${BUN}`,
        engines: ['bun'],
        scenarios: ['middleware/cors-options', 'middleware/cors-simple', 'middleware/typical-stack'],
        lines: [/^exchange \d+ \(OPTIONS \S+ HTTP\/1\.1\) header content-length: reference "0" \| target \(absent\)$/],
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
        difference: 'An upload that is aborted hands over none of its body',
        reason: `node:http hands over the body as it comes, until the abort; under Bun none of it arrives before the abort. ${BUN}`,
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
        difference: "A body sent in two pieces comes in one 'data' event",
        reason: `node:http emits the pieces as they come; Bun.serve hands over the body in one. ${BUN}`,
        engines: ['bun'],
        scenarios: ['patterns/events-order'],
        lines: [/^record 1 "order": reference \["req resume","req data","req data","req end",.+ \| target \["req resume","req data","req end",/],
    },

    /* Over TLS: the reference on https.createServer, the target on app.listen(express.SSLApp(...)) */
    {
        difference: 'closeIdleConnections() and closeAllConnections() close no connection',
        reason: `${SSL_APP}: its connections end when their clients close them, at the idle timeout of uWS (10 s), or with the close() `
            + 'of the SSLApp, which ends its WebSockets too. node:https closes them',
        engines: ['node', 'bun'],
        tls: true,
        scenarios: ['api/close-all-connections'],
        lines: [
            'exchange 2 value: reference true | target false',
            'exchange 3 (GET /hang HTTP/1.1) error: reference "closed without a response" | target "no response within 500 ms"',
        ],
    },
    {
        difference: 'close() closes no connection',
        reason: `${SSL_APP}: close() stops listening and emits 'close' once the requests in flight are answered, and leaves the `
            + 'connections open; node:https closes the idle ones at once',
        engines: ['node'],
        tls: true,
        scenarios: ['api/shutdown-keepalive'],
        lines: ['exchange 2 value: reference true | target false'],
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
