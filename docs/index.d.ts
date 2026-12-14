/*
 * Authored by Alex Hultman, 2018-2026.
 * Intellectual property of third-party.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/** Native type representing a raw uSockets struct us_listen_socket_t.
 * Careful with this one, it is entirely unchecked and native so invalid usage will blow up.
 */
export interface us_listen_socket {

}

/** Native type representing a raw uSockets struct us_socket_t.
 * Careful with this one, it is entirely unchecked and native so invalid usage will blow up.
 */
export interface us_socket {

}

/** Native type representing a raw uSockets struct us_socket_context_t.
 * Used while upgrading a WebSocket manually. */
export interface us_socket_context_t {

}

/** Native type representing a raw uWebSockets struct AppDescriptor.
 * Used internally for worker thread distribution.
 * Careful with this one, it is entirely unchecked and native so invalid usage will blow up.
 */
export interface AppDescriptor {

}

/** Recognized string types, things C++ can read and understand as strings.
 * "String" does not have to mean "text", it can also be "binary".
 * 
 * Ironically, JavaScript strings are the least performant of all options, to pass or receive to/from C++.
 * This because we expect UTF-8. JavaScript strings are Latin-1 or UTF-16 internally meaning extra copies and reinterpretation are required.
 * That's why all events pass data by ArrayBuffer and not JavaScript strings, as they allow zero-copy data passing.
 * You can always do Buffer.from(arrayBuffer).toString(), but keeping things binary and as ArrayBuffer is preferred.
 * 
 * The ArrayBufferView type includes Node.js Buffer, DataView, and TypedArray (Uint8Array, Uint16Array, ...).
 */
export type RecognizedString = string | ArrayBuffer | SharedArrayBuffer | ArrayBufferView;

/** A WebSocket connection that is valid from open to close event.
 * Read more about this in the user manual.
 */
export interface WebSocket<UserData> {
    /** Sends a message. Returns 1 for success, 2 for dropped due to backpressure limit, and 0 for built up backpressure that will drain over time. You can check backpressure before or after sending by calling getBufferedAmount().
     *
     * Make sure you properly understand the concept of backpressure. Check the backpressure example file.
     */
    send(message: RecognizedString, isBinary?: boolean, compress?: boolean) : number;

    /** Returns the bytes buffered in backpressure. This is similar to the bufferedAmount property in the browser counterpart.
     * Check backpressure example.
     */
    getBufferedAmount() : number;

    /** Gracefully closes this WebSocket. Immediately calls the close handler.
     * A WebSocket close message is sent with code and shortMessage, and
     * messages already passed to send() are delivered before the close.
     */
    end(code?: number, shortMessage?: RecognizedString) : void;

    /** Forcefully closes this WebSocket. Immediately calls the close handler.
     * No WebSocket close message is sent. This maps to the close() syscall and
     * inherits its effects, so messages already passed to send() are not
     * delivered; use end() to send a last message before closing.
     */
    close() : void;

    /** Sends a ping control message. Returns sendStatus similar to WebSocket.send (regarding backpressure). This helper function correlates to WebSocket::send(message, uWS::OpCode::PING, ...) in C++. */
    ping(message?: RecognizedString) : number;

    /** Subscribe to a topic. */
    subscribe(topic: RecognizedString) : boolean;

    /** Unsubscribe from a topic. Returns true on success, if the WebSocket was subscribed. */
    unsubscribe(topic: RecognizedString) : boolean;

    /** Returns whether this websocket is subscribed to topic. */
    isSubscribed(topic: RecognizedString) : boolean;

    /** Returns a list of topics this websocket is subscribed to. */
    getTopics() : string[];

    /** Publish a message under topic. Backpressure is managed according to maxBackpressure, closeOnBackpressureLimit settings.
     * Order is guaranteed since v20.
    */
    publish(topic: RecognizedString, message: RecognizedString, isBinary?: boolean, compress?: boolean) : boolean;

    /** See HttpResponse.cork. Takes a function in which the socket is corked (packing many sends into one single syscall/SSL block) */
    cork(cb: () => void) : WebSocket<UserData>;

    /** Returns the remote IP address. Note that the returned IP is binary, not text.
     *
     * IPv4 is 4 byte long and can be converted to text by printing every byte as a digit between 0 and 255.
     * IPv6 is 16 byte long and can be converted to text in similar ways, but you typically print digits in HEX.
     *
     * See getRemoteAddressAsText() for a text version.
     */
    getRemoteAddress() : ArrayBuffer;

    /** Returns the remote IP address as text. See RecognizedString. */
    getRemoteAddressAsText() : ArrayBuffer;

    /** Returns the remote port number. */
    getRemotePort() : number;

    /** Returns the UserData object. */
    getUserData() : UserData;

    /** Sends the first fragment of a fragmented message. Use for sending large messages in chunks.
     * Returns 1 for success, 2 for dropped due to backpressure limit, and 0 for built up backpressure.
     */
    sendFirstFragment(message: RecognizedString, isBinary?: boolean, compress?: boolean) : number;

    /** Sends a middle fragment of a fragmented message.
     * Returns 1 for success, 2 for dropped due to backpressure limit, and 0 for built up backpressure.
     */
    sendFragment(message: RecognizedString, compress?: boolean) : number;

    /** Sends the last fragment of a fragmented message.
     * Returns 1 for success, 2 for dropped due to backpressure limit, and 0 for built up backpressure.
     */
    sendLastFragment(message: RecognizedString, compress?: boolean) : number;
}

/** An HttpResponse is valid until either onAborted callback or any of the .end/.tryEnd calls succeed. You may attach user data to this object. */
export interface HttpResponse {
    /** Writes the HTTP status message such as "200 OK".
     * This has to be called first in any response, otherwise
     * it will be called automatically with "200 OK".
     *
     * If you want to send custom headers in a WebSocket
     * upgrade response, you have to call writeStatus with
     * "101 Switching Protocols" before you call writeHeader,
     * otherwise your first call to writeHeader will call
     * writeStatus with "200 OK" and the upgrade will fail.
     *
     * As you can imagine, we format outgoing responses in a linear
     * buffer, not in a hash table. You can read about this in
     * the user manual under "corking".
    */
    writeStatus(status: RecognizedString) : HttpResponse;
    /** Writes key and value to HTTP response.
     * See writeStatus and corking.
    */
    writeHeader(key: RecognizedString, value: RecognizedString) : HttpResponse;
    /** Enters or continues chunked encoding mode. Writes part of the response. End with zero length write. Returns true if no backpressure was added. */
    write(chunk: RecognizedString) : boolean;
    /** Begins chunked encoding mode and flushes headers immediately. */
    beginWrite() : HttpResponse;
    /** Ends this response by copying the contents of body. */
    end(body?: RecognizedString, closeConnection?: boolean) : HttpResponse;
    /** Ends this response without a body. */
    endWithoutBody(reportedContentLength?: number, closeConnection?: boolean) : HttpResponse;
    /** Ends this response, or tries to, by streaming appropriately sized chunks of body. Use in conjunction with onWritable. Returns tuple [ok, hasResponded].*/
    tryEnd(fullBodyOrChunk: RecognizedString, totalSize: number) : [boolean, boolean];

    /** Immediately force closes the connection. Any onAborted callback will run. */
    close() : HttpResponse;

    /** Returns the global byte write offset for this response. Use with onWritable. */
    getWriteOffset() : number;

    /** Registers a handler for writable events. Continue failed write attempts in here.
     * You MUST return true for success, false for failure.
     * Writing nothing is always success, so by default you must return true.
     */
    onWritable(handler: (offset: number) => boolean) : HttpResponse;

    /** Every HttpResponse MUST have an attached abort handler IF you do not respond
     * to it immediately inside of the callback. Returning from an Http request handler
     * without attaching (by calling onAborted) an abort handler is ill-use and will terminate.
     * When this event emits, the response has been aborted and may not be used. */
    onAborted(handler: () => void) : HttpResponse;

    /** Handler for reading HTTP request body data.
     * Must be attached before performing any asynchronous operation, otherwise data may be lost.
     * You MUST copy the data of chunk if isLast is not true. We Neuter ArrayBuffers on return, making them zero length. */
    onData(handler: (chunk: ArrayBuffer, isLast: boolean) => void) : HttpResponse;
    
    /** Pause HTTP request body streaming (throttle).
     * Some buffered data may still be sent to onData. */
    pause() : void;
    
    /** Resume HTTP request body streaming (unthrottle). */
    resume() : void;

    /** collectBody is a helper function making optimal use of the new onDataV2.
     * It allows efficient and easy collection of smallish HTTP request body data into RAM.
     * It accumulates all data chunks and calls handler with the complete body as an ArrayBuffer once all data has arrived.
     * If the total body size exceeds maxSize bytes, handler is called with null instead. */
    collectBody(maxSize: number, handler: (fullBody: ArrayBuffer | null) => void) : HttpResponse;

    /** Handler for reading HTTP request body data. V2.
     * Must be attached before performing any asynchronous operation, otherwise data may be lost.
     * You MUST copy the data of chunk if maxRemainingBodyLength is not 0n. We Neuter ArrayBuffers on return, making them zero length.
     * maxRemainingBodyLength is the known maximum of the remaining body length. Can be used to preallocate a receive buffer.
     */
    onDataV2(handler: (chunk: ArrayBuffer, maxRemainingBodyLength: bigint) => void) : HttpResponse;

    /** Returns the remote IP address in binary format (4 or 16 bytes). */
    getRemoteAddress() : ArrayBuffer;

    /** Returns the remote IP address as text. */
    getRemoteAddressAsText() : ArrayBuffer;

    /** Returns the remote port number. */
    getRemotePort() : number;

    /** Returns the remote IP address in binary format (4 or 16 bytes), as reported by the PROXY Protocol v2 compatible proxy. */
    getProxiedRemoteAddress() : ArrayBuffer;

    /** Returns the remote IP address as text, as reported by the PROXY Protocol v2 compatible proxy. */
    getProxiedRemoteAddressAsText() : ArrayBuffer;

    /** Returns the remote port number, as reported by the PROXY Protocol v2 compatible proxy. */
    getProxiedRemotePort() : number;

    /** Corking a response is a performance improvement in both CPU and network, as you ready the IO system for writing multiple chunks at once.
     * By default, you're corked in the immediately executing top portion of the route handler. In all other cases, such as when returning from
     * await, or when being called back from an async database request or anything that isn't directly executing in the route handler, you'll want
     * to cork before calling writeStatus, writeHeader or just write. Corking takes a callback in which you execute the writeHeader, writeStatus and
     * such calls, in one atomic IO operation. This is important, not only for TCP but definitely for TLS where each write would otherwise result
     * in one TLS block being sent off, each with one send syscall.
     *
     * Example usage:
     *
     * ```
     * res.cork(() => {
     *   res.writeStatus("200 OK").writeHeader("Some", "Value").write("Hello world!");
     * });
     * ```
     */
    cork(cb: () => void) : HttpResponse;

    /** Upgrades a HttpResponse to a WebSocket. See UpgradeAsync, UpgradeSync example files. */
    upgrade<UserData>(userData : UserData, secWebSocketKey: RecognizedString, secWebSocketProtocol: RecognizedString, secWebSocketExtensions: RecognizedString, context: us_socket_context_t) : void;

    /** Arbitrary user data may be attached to this object */
    [key: string]: any;
}

/** An HttpRequest is stack allocated and only accessible during the callback invocation. */
export interface HttpRequest {
    /** Returns the lowercased header value or empty string. */
    getHeader(lowerCaseKey: RecognizedString) : string;
    /** Returns the parsed parameter at index. Corresponds to route. Can also take the name of the parameter. */
    getParameter(index: number | RecognizedString) : string | undefined;
    /** Returns the URL including initial /slash */
    getUrl() : string;
    /** Returns the lowercased HTTP method, useful for "any" routes. */
    getMethod() : string;
    /** Returns the HTTP method as-is. */
    getCaseSensitiveMethod() : string;
    /** Returns the raw querystring (the part of URL after ? sign) or empty string. */
    getQuery() : string;
    /** Returns a decoded query parameter value or undefined. */
    getQuery(key: string) : string | undefined;
    /** Loops over all headers. */
    forEach(cb: (key: string, value: string) => void) : void;
    /** Setting yield to true is to say that this route handler did not handle the route, causing the router to continue looking for a matching route handler, or fail.
     * The next matching handler of this request (a WebSocket upgrade handler included) is called with the same res and req objects, so properties set on them are passed on.
     * Must be called before the handler returns: a handler cannot yield after an await. */
    setYield(_yield: boolean) : HttpRequest;
}

/** A structure holding settings and handlers for a WebSocket URL route handler. */
export interface WebSocketBehavior<UserData> {
    /** Maximum length of received message. If a client tries to send you a message larger than this, the connection is immediately closed. Defaults to 16 * 1024. */
    maxPayloadLength?: number;
    /** Whether or not we should automatically close the socket when a message is dropped due to backpressure. Defaults to false. */
    closeOnBackpressureLimit?: boolean;
    /** Maximum number of minutes a WebSocket may be connected before being closed by the server. 0 disables the feature. Valid values are 0 and 1-239. */
    maxLifetime?: number;
    /** Maximum amount of seconds that may pass without sending or getting a message. Connection is closed if this timeout passes. Resolution (granularity) for timeouts are typically 4 seconds, rounded to closest.
     * Disable by using 0. Defaults to 120.
     */
    idleTimeout?: number;
    /** What permessage-deflate compression to use. uWS.DISABLED, uWS.SHARED_COMPRESSOR or any of the uWS.DEDICATED_COMPRESSOR_xxxKB. Defaults to uWS.DISABLED. */
    compression?: CompressOptions;
    /** Maximum length of allowed backpressure per socket when publishing or sending messages. Slow receivers with too high backpressure will be skipped until they catch up or timeout. Defaults to 64 * 1024. */
    maxBackpressure?: number;
    /** Whether or not we should automatically send pings to uphold a stable connection given whatever idleTimeout. */
    sendPingsAutomatically?: boolean;
    /** Upgrade handler used to intercept HTTP upgrade requests and potentially upgrade to WebSocket.
     * See UpgradeAsync and UpgradeSync example files.
     */
    upgrade?: (res: HttpResponse, req: HttpRequest, context: us_socket_context_t) => void | Promise<void>;
    /** Handler for new WebSocket connection. WebSocket is valid from open to close, no errors. */
    open?: (ws: WebSocket<UserData>) => void | Promise<void>;
    /** Handler for a WebSocket message. Messages are given as ArrayBuffer no matter if they are binary or not. Given ArrayBuffer is valid during the lifetime of this callback (until first await or return) and will be neutered. */
    message?: (ws: WebSocket<UserData>, message: ArrayBuffer, isBinary: boolean) => void | Promise<void>;
    /** Handler for a dropped WebSocket message. Messages can be dropped due to specified backpressure settings. Messages are given as ArrayBuffer no matter if they are binary or not. Given ArrayBuffer is valid during the lifetime of this callback (until first await or return) and will be neutered. */
    dropped?: (ws: WebSocket<UserData>, message: ArrayBuffer, isBinary: boolean) => void | Promise<void>;
    /** Handler for when WebSocket backpressure drains. Check ws.getBufferedAmount(). Use this to guide / drive your backpressure throttling. */
    drain?: (ws: WebSocket<UserData>) => void;
    /** Handler for close event, no matter if error, timeout or graceful close. You may not use WebSocket after this event. Do not send on this WebSocket from within here, it is closed. */
    close?: (ws: WebSocket<UserData>, code: number, message: ArrayBuffer) => void;
    /** Handler for received ping control message. You do not need to handle this, pong messages are automatically sent as per the standard. */
    ping?: (ws: WebSocket<UserData>, message: ArrayBuffer) => void;
    /** Handler for received pong control message. */
    pong?: (ws: WebSocket<UserData>, message: ArrayBuffer) => void;
    /** Handler for subscription changes. */
    subscription?: (ws: WebSocket<UserData>, topic: ArrayBuffer, newCount: number, oldCount: number) => void;
}

/** Options used when constructing an app. Especially for SSLApp.
 * These are options passed directly to uSockets, C layer.
 */
export interface AppOptions {
    key_file_name?: RecognizedString;
    cert_file_name?: RecognizedString;
    ca_file_name?: RecognizedString;
    passphrase?: RecognizedString;
    dh_params_file_name?: RecognizedString;
    ssl_ciphers?: RecognizedString;
    /** This translates to SSL_MODE_RELEASE_BUFFERS */
    ssl_prefer_low_memory_usage?: boolean;
}

export enum ListenOptions {
  LIBUS_LISTEN_DEFAULT = 0,
  LIBUS_LISTEN_EXCLUSIVE_PORT = 1
}

/** TemplatedApp is either an SSL or non-SSL app. See App for more info, read user manual. */
export interface TemplatedApp {
    /** Listens to hostname & port. Callback hands either false or a listen socket. */
    listen(host: RecognizedString, port: number, cb: (listenSocket: us_listen_socket | false) => void | Promise<void>) : TemplatedApp;
    /** Listens to hostname & port and sets Listen Options. Callback hands either false or a listen socket. */
    listen(host: RecognizedString, port: number, options: ListenOptions, cb: (listenSocket: us_listen_socket | false) => void | Promise<void>) : TemplatedApp;
    /** Listens to port. Callback hands either false or a listen socket. */
    listen(port: number, cb: (listenSocket: us_listen_socket | false) => void | Promise<void>) : TemplatedApp;
    /** Listens to port and sets Listen Options. Callback hands either false or a listen socket. */
    listen(port: number, options: ListenOptions, cb: (listenSocket: us_listen_socket | false) => void | Promise<void>) : TemplatedApp;
    /** Listens to unix socket. Callback hands either false or a listen socket. */
    listen_unix(cb: (listenSocket: us_listen_socket) => void | Promise<void>, path: RecognizedString) : TemplatedApp;
    /** Registers an HTTP GET handler matching specified URL pattern. */
    get(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP POST handler matching specified URL pattern. */
    post(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP OPTIONS handler matching specified URL pattern. */
    options(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP DELETE handler matching specified URL pattern. */
    del(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP PATCH handler matching specified URL pattern. */
    patch(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP PUT handler matching specified URL pattern. */
    put(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP HEAD handler matching specified URL pattern. */
    head(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP CONNECT handler matching specified URL pattern. */
    connect(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP TRACE handler matching specified URL pattern. */
    trace(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP handler matching specified URL pattern on any HTTP method. */
    any(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest) => void | Promise<void>) : TemplatedApp;
    /** Registers a handler that runs before the handlers of get, post, any and so on, and before a WebSocket upgrade, on any HTTP method.
     * All matching handlers run: at every segment of the URL a wildcard before a parameter before a static one ("/*", then "/api/*", then "/api/user"), and those of one pattern in the order they were registered.
     * A handler does not call req.setYield: the request goes on to the next handler by itself, which gets the same res and req objects, with the properties set on them.
     * The request stops at a handler that responds (end, close, upgrade), or that attaches res.onAborted to respond later; one that attaches res.onAborted and calls req.setYield(true) lets it go on.
     * An async handler must attach res.onAborted before its first await and respond itself; otherwise, or if a handler throws, the connection is closed.
     * process.nextTick callbacks queued by these handlers, and by the route called after them, run at the end of the event loop iteration.
     * Routes cannot be added or removed from inside a handler. Passing null removes the handlers registered for the pattern. */
    use(pattern: RecognizedString, handler: ((res: HttpResponse, req: HttpRequest) => void) | null) : TemplatedApp;
    /** Registers a handler matching specified URL pattern where WebSocket upgrade requests are caught. */
    ws<UserData>(pattern: RecognizedString, behavior: WebSocketBehavior<UserData>) : TemplatedApp;
    /** Publishes a message under topic, for all WebSockets under this app. See WebSocket.publish. */
    publish(topic: RecognizedString, message: RecognizedString, isBinary?: boolean, compress?: boolean) : boolean;
    /** Returns number of subscribers for this topic. */
    numSubscribers(topic: RecognizedString) : number;
    /** Adds a server name. */
    addServerName(hostname: string, options: AppOptions) : TemplatedApp;
    /** Browse to SNI domain. Used together with .get, .post and similar to attach routes under SNI domains. */
    domain(domain: string) : TemplatedApp;
    /** Removes a server name. */
    removeServerName(hostname: string) : TemplatedApp;
    /** Registers a synchronous callback on missing server names. See /examples/ServerName.js. */
    missingServerName(cb: (hostname: string) => void) : TemplatedApp;
    /** Attaches a "filter" function to track socket connections / disconnections */
    filter(cb: (res: HttpResponse, count: Number) => void | Promise<void>) : TemplatedApp;
    /** Closes all sockets including listen sockets. This will forcefully terminate all connections. */
    close() : TemplatedApp;
    /** Returns the app descriptor for worker thread distribution. */
    getDescriptor(): AppDescriptor;
    /** Add a child app descriptor for worker thread distribution. */
    addChildAppDescriptor(descriptor: AppDescriptor): void;
    /** Remove a child app descriptor. */
    removeChildAppDescriptor(descriptor: AppDescriptor): void;
}

/** Constructs a non-SSL app. An app is your starting point where you attach behavior to URL routes.
 * This is also where you listen and run your app, set any SSL options (in case of SSLApp) and the like.
 */
export function App(options?: AppOptions) : TemplatedApp;

/** Constructs an SSL app. See App. */
export function SSLApp(options: AppOptions) : TemplatedApp;

/** Closes a uSockets listen socket. */
export function us_listen_socket_close(listenSocket: us_listen_socket) : void;

/** Gets local port of socket (or listenSocket) or -1. */
export function us_socket_local_port(socket: us_socket | us_listen_socket) : number;

export interface MultipartField {
    data: ArrayBuffer;
    name: string;
    type?: string;
    filename?: string;
}

/** Takes a POSTed body and contentType, and returns an array of parts if the request is a multipart request */
export function getParts(body: RecognizedString, contentType: RecognizedString) : MultipartField[] | undefined;

/**
 * A JSON text: a string, or its bytes in UTF-8 (a request body as collected, a Buffer, any view). Bytes are read where
 * they are, without a copy, except those of a SharedArrayBuffer, which are copied first. Bytes that are not UTF-8 are
 * no JSON. A string is read as it is, a lone surrogate as U+FFFD. Anything else throws a TypeError.
 */
export type JsonInput = string | ArrayBuffer | SharedArrayBuffer | ArrayBufferView;

/** Why a validator of json.compile returned false: the first failure found, in the format of Ajv. */
export interface JsonValidationError {
    /** JSON Pointer to the value that failed, "" for the whole text. */
    instancePath: string;
    /** JSON Pointer to the keyword in the schema, as "#/properties/age/minimum". */
    schemaPath: string;
    /** The keyword that failed. Besides those of JSON Schema: "json" when the text is not JSON (and the paths are ""),
     * "maxDepth" past 1024 values validated inside one another, "maxSteps" when the validation would take more steps
     * than 1,000,000 plus 64 per byte of the text (as anyOf in a recursive schema can take exponential time). */
    keyword: string;
    /** As in Ajv: { type }, { missingProperty }, { additionalProperty }, { propertyName }, { comparison, limit },
     * { multipleOf }, { limit }, { failingKeyword }, or {}. */
    params: Record<string, unknown>;
    /** The message of Ajv for the same failure, as "must be integer". */
    message: string;
}

/** A validator made by json.compile. */
export interface JsonValidator {
    /** Whether the input is JSON (as JSON.parse takes it) and its value is valid against the schema. */
    (input: JsonInput): boolean;
    /** null after a call that returned true. After one that returned false, the first failure found: one error, where
     * Ajv with allErrors: false also reports one; with a key that repeats, the last of the same name counts, as in
     * JSON.parse. */
    errors: [JsonValidationError] | null;
}

/**
 * JSON where the bytes are, before any of it is a JavaScript value: stage 1 of simdjson (SIMD, its kernel chosen for
 * the processor at run time) and the rules of JSON.parse. Under Bun, which does not load the addon, the same functions
 * are in JavaScript, built on JSON.parse, with the same results.
 *
 * Where it pays and where not, with the numbers: benchmark/optimizations/json.md.
 */
export interface Json {
    /**
     * Whether JSON.parse takes the text, without making its value. Under Node.js (22 to 26), 1.5 to 10.8 times as fast
     * as JSON.parse(buf.toString()), least on texts that are mostly numbers.
     *
     *     if (!uWS.json.validate(body)) return res.writeStatus('400 Bad Request').end();
     */
    validate(input: JsonInput): boolean;

    /**
     * Compiles a JSON Schema (draft 2020-12) to a validator of JSON texts: it validates the value of the text where its
     * bytes are, with the verdict and the first error of Ajv with ownProperties. Under Node.js (22 to 26) it is 1.2 to
     * 6.3 times as fast as JSON.parse and an Ajv validator. It pays where the verdict is all you need of the text (a
     * request that fails costs no JSON.parse), or where most texts are refused; when you need the value anyway,
     * JSON.parse and a compiled JavaScript validator (Ajv) are faster than this validator and JSON.parse after it,
     * but on objects of many members. Under Bun it is JavaScript on JSON.parse and mostly slower than Ajv: it is there
     * for the same results on both engines.
     *
     * The keywords: type, enum, const, the numbers (minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf),
     * the strings (minLength, maxLength, in code points), the arrays (items, prefixItems, minItems, maxItems), the
     * objects (properties, required, additionalProperties, propertyNames, minProperties, maxProperties), allOf, anyOf,
     * oneOf, not, if/then/else, $ref to "#..." in the same schema ($defs, definitions), $schema of 2020-12 and $id at
     * the root, and the annotations. Any other keyword (pattern, format, patternProperties, uniqueItems, contains,
     * dependentRequired, unevaluatedProperties, ...), a $ref that loops without a value in between, and a property
     * named "__proto__" throw an Error here, never a wrong verdict later. A schema that is not an object or a boolean
     * throws a TypeError.
     *
     *     const isUser = uWS.json.compile({ type: 'object', required: ['name'], properties: { name: { type: 'string' } } });
     *     if (!isUser(body)) res.writeStatus('400 Bad Request').end(isUser.errors[0].message);
     */
    compile(schema: object | boolean): JsonValidator;

    /**
     * The value a JSON Pointer (RFC 6901) points to, as JSON.parse makes it, or undefined where there is none: the
     * rest of the text is validated, but only that value is made. With an array of pointers, an array of values, the
     * text read once. A key that repeats counts by its last value, as in JSON.parse; a member is an own member (no
     * "/toString" of Object.prototype).
     *
     * Under Node.js (22 to 26), from 1 kB (1024 bytes) of text, it is 1.2 to 6.5 times as fast as JSON.parse and
     * reading the values. Below 1 kB, and under Bun, it is JSON.parse and the pointers followed in JavaScript (the call
     * into the addon costs more than it saves there): under Node.js 0.1 to 0.5 µs slower than reading the values by
     * hand, up to 1.5 times as long on the smallest texts.
     *
     * Throws a SyntaxError when the text is not JSON, a TypeError when a pointer is not a string of tokens that each
     * start with "/", with "~" only as "~0" and "~1".
     *
     *     const [id, city] = uWS.json.get(body, ['/id', '/address/city']);
     */
    get(input: JsonInput, pointer: string): unknown;
    get(input: JsonInput, pointers: readonly string[]): unknown[];
}

/** WebSocket compression options. Combine any compressor with any decompressor using bitwise OR. */
export type CompressOptions = number;
/** No compression (always a good idea if you operate using an efficient binary protocol) */
export var DISABLED: CompressOptions;
/** Zero memory overhead compression. */
export var SHARED_COMPRESSOR: CompressOptions;
/** Zero memory overhead decompression. */
export var SHARED_DECOMPRESSOR: CompressOptions;
/** Sliding dedicated compress window, requires 3KB of memory per socket */
export var DEDICATED_COMPRESSOR_3KB: CompressOptions;
/** Sliding dedicated compress window, requires 4KB of memory per socket */
export var DEDICATED_COMPRESSOR_4KB: CompressOptions;
/** Sliding dedicated compress window, requires 8KB of memory per socket */
export var DEDICATED_COMPRESSOR_8KB: CompressOptions;
/** Sliding dedicated compress window, requires 16KB of memory per socket */
export var DEDICATED_COMPRESSOR_16KB: CompressOptions;
/** Sliding dedicated compress window, requires 32KB of memory per socket */
export var DEDICATED_COMPRESSOR_32KB: CompressOptions;
/** Sliding dedicated compress window, requires 64KB of memory per socket */
export var DEDICATED_COMPRESSOR_64KB: CompressOptions;
/** Sliding dedicated compress window, requires 128KB of memory per socket */
export var DEDICATED_COMPRESSOR_128KB: CompressOptions;
/** Sliding dedicated compress window, requires 256KB of memory per socket */
export var DEDICATED_COMPRESSOR_256KB: CompressOptions;
/** Sliding dedicated decompress window, requires 32KB of memory per socket (plus about 23KB) */
export var DEDICATED_DECOMPRESSOR_32KB: CompressOptions;
/** Sliding dedicated decompress window, requires 16KB of memory per socket (plus about 23KB) */
export var DEDICATED_DECOMPRESSOR_16KB: CompressOptions;
/** Sliding dedicated decompress window, requires 8KB of memory per socket (plus about 23KB) */
export var DEDICATED_DECOMPRESSOR_8KB: CompressOptions;
/** Sliding dedicated decompress window, requires 4KB of memory per socket (plus about 23KB) */
export var DEDICATED_DECOMPRESSOR_4KB: CompressOptions;
/** Sliding dedicated decompress window, requires 2KB of memory per socket (plus about 23KB) */
export var DEDICATED_DECOMPRESSOR_2KB: CompressOptions;
/** Sliding dedicated decompress window, requires 1KB of memory per socket (plus about 23KB) */
export var DEDICATED_DECOMPRESSOR_1KB: CompressOptions;
/** Sliding dedicated decompress window, requires 512B of memory per socket (plus about 23KB) */
export var DEDICATED_DECOMPRESSOR_512B: CompressOptions;
/** Sliding dedicated decompress window, requires 32KB of memory per socket (plus about 23KB) */
export var DEDICATED_DECOMPRESSOR: CompressOptions;

/**
 * Environment variables recognized by uWebSockets.js.
 *
 * These can be set in the process environment before starting the server.
 */
export namespace EnvironmentVariables {
    /** Maximum total byte size of HTTP request headers. This is a runtime env variable. Default: 4096. */
    const UWS_HTTP_MAX_HEADERS_SIZE: string | undefined;
    /** Maximum number of HTTP request headers. This is a compile-time define, not a runtime env variable. Default: 100. */
    const UWS_HTTP_MAX_HEADERS_COUNT: string | undefined;
}

/* ---- Express ----
 * The package is Express 5 as well: its default export (the module itself, for require) is what express is,
 * express() makes an application, and the exports of Express are next to those of uWS. An application written
 * for Express runs unchanged when 'express' resolves to this package; it is served by uWS.
 * These declarations are the package's own: @types/express would add itself and @types/node to every install,
 * and types requests and responses as Node's http.IncomingMessage and ServerResponse in full, which the ones
 * here are only in part. Request and Response take the properties middleware adds (req.session, ...). */

/** The parameters of a route ("/users/:id" gives { id }); a wildcard ("/files/*path") gives an array. */
export interface ParamsDictionary {
    [name: string]: any;
}

/** Calls the next handler. next(err) goes on to the error handlers, next('route') to the next route, next('router') out of the router. */
export interface NextFunction {
    (err?: any) : void;
}

/** A middleware or route handler. A promise it returns that rejects is passed on as next(err) does. */
export type RequestHandler = (req: Request, res: Response, next: NextFunction) => unknown;

/** An error handler: one with four parameters. */
export type ErrorRequestHandler = (err: any, req: Request, res: Response, next: NextFunction) => unknown;

/** Handlers, or arrays of them, nested in any way. */
export type Handlers<H> = Array<H | Handlers<H>>;

/** A path in the syntax of Express 5 ("/users/:id", "/files/*path", "/archive{/:year}"), a RegExp, or an array of them. */
export type PathParams = string | RegExp | Array<string | RegExp>;

/** A router.param callback: called with the value of the parameter before the handlers of a route that has it. */
export type ParamHandler = (req: Request, res: Response, next: NextFunction, value: any, name: string) => unknown;

/** The methods Express routes by, as properties of applications, routers and routes. */
export type RouteMethod = 'acl' | 'bind' | 'checkout' | 'connect' | 'copy' | 'delete' | 'get' | 'head' | 'link' | 'lock' | 'm-search' | 'merge'
    | 'mkactivity' | 'mkcalendar' | 'mkcol' | 'move' | 'notify' | 'options' | 'patch' | 'post' | 'propfind' | 'proppatch' | 'purge' | 'put'
    | 'query' | 'rebind' | 'report' | 'search' | 'source' | 'subscribe' | 'trace' | 'unbind' | 'unlink' | 'unlock' | 'unsubscribe';

/** Adds the handlers of a method for a path. */
export interface RouteMatcher<T> {
    (path: PathParams, ...handlers: Handlers<RequestHandler>) : T;
    (path: PathParams, ...handlers: Handlers<ErrorRequestHandler>) : T;
    (path: PathParams, ...handlers: Handlers<RequestHandler | ErrorRequestHandler>) : T;
}

/** The route methods of an application or router. */
export type RouterMatchers<T> = Record<RouteMethod | 'all', RouteMatcher<T>>;

/** What applications and routers have in common. */
export interface RouterBase<T> {
    /** Adds middleware: for every path, or for the paths under one. An application given is mounted there. */
    use(...handlers: Handlers<RequestHandler>) : T;
    use(...handlers: Handlers<ErrorRequestHandler>) : T;
    use(...handlers: Handlers<RequestHandler | ErrorRequestHandler>) : T;
    use(path: PathParams, ...handlers: Handlers<RequestHandler>) : T;
    use(path: PathParams, ...handlers: Handlers<ErrorRequestHandler>) : T;
    use(path: PathParams, ...handlers: Handlers<RequestHandler | ErrorRequestHandler>) : T;
    /** The route of a path, to add the handlers of its methods to. */
    route(path: PathParams) : Route;
    /** Adds a callback for a route parameter. */
    param(name: string, handler: ParamHandler) : T;
}

/** Adds the handlers of a method to a route. */
export interface RouteHandlers {
    (...handlers: Handlers<RequestHandler>) : Route;
    (...handlers: Handlers<ErrorRequestHandler>) : Route;
    (...handlers: Handlers<RequestHandler | ErrorRequestHandler>) : Route;
}

/** A route: the handlers of one path, by method. */
export interface Route extends Record<RouteMethod | 'all', RouteHandlers> {
    path: PathParams;
}

export interface RouterOptions {
    /** "/Foo" and "/foo" are different paths. Default false. */
    caseSensitive?: boolean;
    /** req.params has the parameters of the parent router too. Default false. */
    mergeParams?: boolean;
    /** "/foo" and "/foo/" are different paths. Default false. */
    strict?: boolean;
}

/** A router: middleware that has middleware and routes of its own. */
export interface Router extends RouterBase<Router>, RouterMatchers<Router> {
    (req: Request, res: Response, next: NextFunction) : void;
}

/** The connection of a request: one per request, made when asked for. */
export interface Socket {
    remoteAddress: string | undefined;
    remotePort: number | undefined;
    remoteFamily: string | undefined;
    localPort: number | undefined;
    /** true on TLS connections only. */
    encrypted?: boolean;
    destroyed: boolean;
    /** Closes the connection. */
    destroy(err?: Error) : this;
    on(event: string, listener: (...args: any[]) => void) : this;
}

/** A byte range of req.range(). */
export interface ByteRange {
    start: number;
    end: number;
}

/** A request: what Express adds to Node's http.IncomingMessage, and of the latter what Express and common
 * middleware use. The headers are read from uWS when first asked for; the names in rawHeaders are lower case.
 * The body is a Readable stream, which body parsers read. Middleware adds properties (req.cookies, req.session). */
export interface Request {
    [property: string]: any;
    app: Application;
    res: Response;
    next: NextFunction;
    method: string;
    url: string;
    originalUrl: string;
    baseUrl: string;
    /** The pathname of the url. */
    path: string;
    params: ParamsDictionary;
    /** The query string, parsed by the "query parser" setting. */
    query: any;
    /** What a body parser read, undefined before. */
    body: any;
    route: Route;
    headers: { [name: string]: string | string[] | undefined };
    rawHeaders: string[];
    httpVersion: string;
    httpVersionMajor: number;
    httpVersionMinor: number;
    complete: boolean;
    aborted: boolean;
    socket: Socket;
    connection: Socket;
    /** "http" or "https", from X-Forwarded-Proto when "trust proxy" trusts the client. */
    protocol: string;
    secure: boolean;
    ip: string | undefined;
    ips: string[];
    subdomains: string[];
    host: string | undefined;
    hostname: string | undefined;
    fresh: boolean;
    stale: boolean;
    xhr: boolean;
    /** A request header, any case. */
    get(name: string) : string | string[] | undefined;
    header(name: string) : string | string[] | undefined;
    /** The best of the types given for the Accept header, false if none; all it accepts if none given. */
    accepts(...types: Array<string | string[]>) : string | string[] | false;
    acceptsEncodings(...encodings: Array<string | string[]>) : string | string[] | false;
    acceptsCharsets(...charsets: Array<string | string[]>) : string | string[] | false;
    acceptsLanguages(...languages: Array<string | string[]>) : string | string[] | false;
    /** The type given that the Content-Type of the body matches, false if none, null without a body. */
    is(...types: Array<string | string[]>) : string | false | null;
    /** The ranges of the Range header for a resource of the size given; -1 unsatisfiable, -2 malformed. */
    range(size: number, options?: { combine?: boolean }) : (ByteRange[] & { type: string }) | -1 | -2 | undefined;
    on(event: string, listener: (...args: any[]) => void) : this;
    once(event: string, listener: (...args: any[]) => void) : this;
    pipe<T>(destination: T, options?: { end?: boolean }) : T;
    unpipe(destination?: any) : this;
    pause() : this;
    resume() : this;
    setTimeout(msecs: number, callback?: () => void) : this;
    destroy(err?: Error) : this;
}

export interface CookieOptions {
    maxAge?: number;
    /** Signs the value with req.secret, which cookie-parser sets. */
    signed?: boolean;
    expires?: Date;
    httpOnly?: boolean;
    path?: string;
    domain?: string;
    secure?: boolean;
    encode?: (value: string) => string;
    sameSite?: boolean | 'lax' | 'strict' | 'none';
    priority?: 'low' | 'medium' | 'high';
    partitioned?: boolean;
}

/** The options of res.sendFile() and res.download(), and of express.static(). */
export interface SendFileOptions {
    /** Lets the client ask for byte ranges. Default true. */
    acceptRanges?: boolean;
    /** Sends Cache-Control. Default true. */
    cacheControl?: boolean;
    /** Files and directories whose name starts with a dot: 'allow', 'deny' (403), 'ignore' (404, the default). */
    dotfiles?: 'allow' | 'deny' | 'ignore';
    /** Seconds of max-age, or a string as "1d". Default 0. */
    maxAge?: number | string;
    /** Adds immutable to Cache-Control. Default false. */
    immutable?: boolean;
    /** Sends Last-Modified. Default true. */
    lastModified?: boolean;
    /** The directory a relative path is in. */
    root?: string;
    /** Headers to send with the file. */
    headers?: { [name: string]: string };
}

/** A response: what Express adds to Node's http.ServerResponse, and of the latter what Express and common
 * middleware use. Status, headers and body go to uWS in one piece when the response ends; written in parts,
 * the body is chunked, or sent as it comes when a Content-Length is set. uWS writes the Date header itself. */
export interface Response {
    [property: string]: any;
    app: Application;
    req: Request;
    /** Variables for the views of this response. */
    locals: { [name: string]: any };
    statusCode: number;
    statusMessage: string;
    readonly headersSent: boolean;
    readonly writableEnded: boolean;
    readonly writableFinished: boolean;
    socket: Socket;
    /** Sets the status code. */
    status(code: number) : this;
    /** Sends the status code with its message as the body. */
    sendStatus(code: number) : this;
    /** Sends a string (as HTML unless a Content-Type is set), bytes, or JSON of anything else, with ETag and Content-Length. */
    send(body?: any) : this;
    json(body?: any) : this;
    /** JSON, or a JSONP call when the query names a callback (the "jsonp callback name" setting). */
    jsonp(body?: any) : this;
    /** Sends a file; callback(err) when done or failed, else failure goes to next(err). */
    sendFile(path: string, callback?: (err?: any) => void) : void;
    sendFile(path: string, options: SendFileOptions, callback?: (err?: any) => void) : void;
    /** Sends a file as an attachment, named filename or as the file is. */
    download(path: string, callback?: (err?: any) => void) : void;
    download(path: string, filename: string, callback?: (err?: any) => void) : void;
    download(path: string, filename: string | null, options: SendFileOptions, callback?: (err?: any) => void) : void;
    /** Sets Content-Type, from a MIME type or an extension ("json", ".html"). */
    type(type: string) : this;
    contentType(type: string) : this;
    /** Calls the handler for the type the client accepts best; default, or a 406 error, if none. */
    format(handlers: { [type: string]: () => void }) : this;
    /** Sets Content-Disposition to attachment, and Content-Type from the extension of filename. */
    attachment(filename?: string) : this;
    /** Adds a value to a header. */
    append(field: string, value: string | string[]) : this;
    set(field: string, value?: string | number | string[]) : this;
    set(fields: { [field: string]: string | number | string[] }) : this;
    header(field: string, value?: string | number | string[]) : this;
    header(fields: { [field: string]: string | number | string[] }) : this;
    get(field: string) : string | number | string[] | undefined;
    cookie(name: string, value: any, options?: CookieOptions) : this;
    clearCookie(name: string, options?: CookieOptions) : this;
    /** Sets Location, percent-encoded. */
    location(url: string) : this;
    /** Redirects, 302 unless a status is given. */
    redirect(url: string) : void;
    redirect(status: number, url: string) : void;
    vary(field: string) : this;
    links(links: { [rel: string]: string | string[] }) : this;
    /** Renders a view and sends it; callback(err, html) instead of sending, if given. */
    render(view: string, options?: object, callback?: (err: Error | null, html: string) => void) : void;
    render(view: string, callback?: (err: Error | null, html: string) => void) : void;
    setHeader(name: string, value: string | number | readonly string[]) : this;
    appendHeader(name: string, value: string | readonly string[]) : this;
    getHeader(name: string) : string | number | string[] | undefined;
    getHeaders() : { [name: string]: string | number | string[] | undefined };
    getHeaderNames() : string[];
    hasHeader(name: string) : boolean;
    removeHeader(name: string) : void;
    writeHead(statusCode: number, headers?: { [name: string]: string | number | string[] } | string[]) : this;
    writeHead(statusCode: number, statusMessage: string, headers?: { [name: string]: string | number | string[] } | string[]) : this;
    flushHeaders() : void;
    /** Writes a part of the body; false when uWS holds more than it can send, until 'drain'. */
    write(chunk: string | Uint8Array, callback?: (err?: Error) => void) : boolean;
    write(chunk: string | Uint8Array, encoding: string, callback?: (err?: Error) => void) : boolean;
    end(callback?: () => void) : this;
    end(chunk: string | Uint8Array, callback?: () => void) : this;
    end(chunk: string | Uint8Array, encoding: string, callback?: () => void) : this;
    setTimeout(msecs: number, callback?: () => void) : this;
    destroy(err?: Error) : this;
    on(event: string, listener: (...args: any[]) => void) : this;
    once(event: string, listener: (...args: any[]) => void) : this;
}

/** What app.listen() returns: a uWS app that serves the application, with what Node's http.Server has that
 * applications use. */
export interface Server {
    /** As net.Server.listen: (port, host, backlog, callback), (path, callback), (options, callback), (callback). */
    listen(port?: number, hostname?: string, backlog?: number, callback?: () => void) : this;
    listen(port?: number, hostname?: string, callback?: () => void) : this;
    listen(port?: number, callback?: () => void) : this;
    listen(path: string, callback?: () => void) : this;
    listen(options: { port?: number; host?: string; path?: string }, callback?: () => void) : this;
    readonly listening: boolean;
    /** { address, family, port }, the path of a unix socket, or null when not listening. */
    address() : { address: string; family: string; port: number } | string | null;
    /** Stops listening; the connections close once the requests in flight are answered, then 'close'. */
    close(callback?: (err?: Error) => void) : this;
    closeAllConnections() : void;
    closeIdleConnections() : void;
    on(event: 'listening' | 'close', listener: () => void) : this;
    on(event: 'error', listener: (err: Error) => void) : this;
    once(event: 'listening' | 'close', listener: () => void) : this;
    once(event: 'error', listener: (err: Error) => void) : this;
    ref() : this;
    unref() : this;
}

/** A view engine: renders the file at path with options, then callback(err, html). */
export type Engine = (path: string, options: object, callback: (err: Error | null, html?: string) => void) => void;

/** An application: express() makes one. It is a router and handler too, and can be mounted in another. */
export interface Application extends RouterBase<Application>, Omit<RouterMatchers<Application>, 'get'> {
    (req: Request, res: Response, next?: NextFunction) : void;
    /** A setting ("env", "etag", "query parser", "trust proxy", "views", "view engine", "json spaces", ...). */
    get(setting: string) : any;
    get(path: PathParams, ...handlers: Handlers<RequestHandler>) : this;
    get(path: PathParams, ...handlers: Handlers<ErrorRequestHandler>) : this;
    get(path: PathParams, ...handlers: Handlers<RequestHandler | ErrorRequestHandler>) : this;
    set(setting: string, value: any) : this;
    enable(setting: string) : this;
    disable(setting: string) : this;
    enabled(setting: string) : boolean;
    disabled(setting: string) : boolean;
    /** The view engine of a file extension. */
    engine(ext: string, fn: Engine) : this;
    /** Renders a view: callback(err, html). */
    render(name: string, options?: object, callback?: (err: Error | null, html: string) => void) : void;
    render(name: string, callback: (err: Error | null, html: string) => void) : void;
    /** Serves the application on uWS, with the arguments of Node's server.listen. */
    listen(port?: number, hostname?: string, backlog?: number, callback?: (err?: Error) => void) : Server;
    listen(port?: number, hostname?: string, callback?: (err?: Error) => void) : Server;
    listen(port?: number, callback?: (err?: Error) => void) : Server;
    listen(path: string, callback?: (err?: Error) => void) : Server;
    listen(options: { port?: number; host?: string; path?: string }, callback?: (err?: Error) => void) : Server;
    /** The path the application is mounted at, through its parents. */
    path() : string;
    locals: { [name: string]: any };
    settings: { [name: string]: any };
    mountpath: PathParams;
    parent?: Application;
    router: Router;
    /** The prototypes of this application's requests and responses. */
    request: Request;
    response: Response;
    on(event: 'mount', listener: (parent: Application) => void) : this;
    on(event: string, listener: (...args: any[]) => void) : this;
    emit(event: string, ...args: any[]) : boolean;
}

/** The options the body parsers have in common. */
export interface BodyParserOptions {
    /** Reads gzip, deflate and br bodies. Default true. */
    inflate?: boolean;
    /** The largest body, in bytes or as "100kb" (the default). */
    limit?: number | string;
    /** The Content-Type the parser reads: a type, types, or a function of the request. */
    type?: string | string[] | ((req: Request) => any);
    /** Called with the raw body before it is parsed; throw to reject it. */
    verify?: (req: Request, res: Response, body: Uint8Array, encoding: string) => void;
}

export interface JsonOptions extends BodyParserOptions {
    reviver?: (key: string, value: any) => any;
    /** Only objects and arrays. Default true. */
    strict?: boolean;
}

export interface UrlencodedOptions extends BodyParserOptions {
    /** Nested objects and arrays (qs), or flat (querystring, the default). */
    extended?: boolean;
    parameterLimit?: number;
    depth?: number;
    defaultCharset?: string;
    charsetSentinel?: boolean;
    interpretNumericEntities?: boolean;
}

export interface TextOptions extends BodyParserOptions {
    defaultCharset?: string;
}

export interface StaticOptions extends SendFileOptions {
    /** Extensions to try for a path without one, as ['html']. */
    extensions?: string[] | false;
    /** Lets a request that matches no file go on to the next handler. Default true. */
    fallthrough?: boolean;
    /** The file served for a directory. Default "index.html". */
    index?: string | string[] | false;
    /** Redirects a directory to its path with a trailing slash. Default true. */
    redirect?: boolean;
    /** Called to set headers on a file response. */
    setHeaders?: (res: Response, path: string, stat: any) => void;
    /** Sends ETag. Default true. */
    etag?: boolean;
}

/** The prototype of applications. */
export var application: Application;
/** The prototype of requests: what is added to it, all applications' requests have. */
export var request: Request;
/** The prototype of responses. */
export var response: Response;
/** The constructor of routes. */
export var Route: new (path: PathParams) => Route;
/** Makes a router. */
export function Router(options?: RouterOptions) : Router;
/** Parses JSON bodies into req.body. */
export function json(options?: JsonOptions) : RequestHandler;
/** On the same function: JSON validation, validation by a compiled JSON Schema, and values read by JSON Pointer,
 * where the bytes are. */
export namespace json {
    const validate: Json['validate'];
    const compile: Json['compile'];
    const get: Json['get'];
}
/** Reads bodies as bytes into req.body. */
export function raw(options?: BodyParserOptions) : RequestHandler;
/** Reads bodies as a string into req.body. */
export function text(options?: TextOptions) : RequestHandler;
/** Parses URL-encoded form bodies into req.body. */
export function urlencoded(options?: UrlencodedOptions) : RequestHandler;
/** Serves the files under root. */
declare function serveStatic(root: string, options?: StaticOptions) : RequestHandler;
export { serveStatic as static };

/** The default export, and the module for require: express() makes an application. It has the exports of
 * Express and those of uWS as properties. */
export interface Express {
    () : Application;
    application: typeof application;
    request: typeof request;
    response: typeof response;
    Route: typeof Route;
    Router: typeof Router;
    json: typeof json;
    raw: typeof raw;
    static: typeof serveStatic;
    text: typeof text;
    urlencoded: typeof urlencoded;
    App: typeof App;
    SSLApp: typeof SSLApp;
    us_listen_socket_close: typeof us_listen_socket_close;
    us_socket_local_port: typeof us_socket_local_port;
    getParts: typeof getParts;
}
declare const express: Express & { [compression in 'DISABLED' | 'SHARED_COMPRESSOR' | 'SHARED_DECOMPRESSOR' | 'DEDICATED_COMPRESSOR' | 'DEDICATED_DECOMPRESSOR'
    | 'DEDICATED_COMPRESSOR_3KB' | 'DEDICATED_COMPRESSOR_4KB' | 'DEDICATED_COMPRESSOR_8KB' | 'DEDICATED_COMPRESSOR_16KB' | 'DEDICATED_COMPRESSOR_32KB'
    | 'DEDICATED_COMPRESSOR_64KB' | 'DEDICATED_COMPRESSOR_128KB' | 'DEDICATED_COMPRESSOR_256KB' | 'DEDICATED_DECOMPRESSOR_32KB'
    | 'DEDICATED_DECOMPRESSOR_16KB' | 'DEDICATED_DECOMPRESSOR_8KB' | 'DEDICATED_DECOMPRESSOR_4KB' | 'DEDICATED_DECOMPRESSOR_2KB'
    | 'DEDICATED_DECOMPRESSOR_1KB' | 'DEDICATED_DECOMPRESSOR_512B']: CompressOptions };
export default express;
