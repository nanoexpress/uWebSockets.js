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

/* The export of the package (require('uWebSockets.js'), and the default import) is express(), the function of
 * Express 5, with the uWS API and the other exports of Express on it: export = express, a function and the
 * namespace of the same name. The namespace has the uWS API, then Express (see "---- Express ----"); what they
 * are made of follows it, not exported. Node's types are not a dependency: see "---- Node's types". */

// @ts-ignore: an error where the program does not have Node's types (@types/node); then these are not used
import type { IncomingMessage as NodeIncomingMessage, ServerResponse as NodeServerResponse, Server as NodeServer } from 'node:http';
// @ts-ignore: as above
import type { Socket as NodeSocket } from 'node:net';
// @ts-ignore: as above
import type { PeerCertificate as NodePeerCertificate } from 'node:tls';
// @ts-ignore: as above
import type { EventEmitter as NodeEventEmitter } from 'node:events';
// @ts-ignore: as above
import type { Buffer as NodeBuffer } from 'node:buffer';
// @ts-ignore: as above
import type { Readable as NodeReadable } from 'node:stream';

/** Makes an Express application, which app.listen() serves on uWS. The uWS API, App() and the others, is next to it.
 * Where the addon does not load (musl libc, a Node.js or a platform it has no binary for, an x64 processor without
 * AVX2), the package still loads: app.listen() serves on node:http, as Express does, and what of the uWS API needs
 * the addon throws when used. */
declare function express(): express.core.Express;

declare namespace express {

/** Native type standing for a raw uSockets struct us_listen_socket_t, as listen gives it. Once the listen socket
 * is closed, by us_listen_socket_close or by app.close(), it stands for none: closing it again does nothing.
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
 * Its methods called on any other object throw a TypeError.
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
     *
     * A code that a close frame may not carry (below 1000, 1004 to 1006, 1015 to 2999, 5000 and above) is left out: the frame then has none.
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

    /** Returns the remote IP address as text. See RecognizedString. From open on, it is the one res has in upgrade.
     * IPv6 is written in full, eight groups of four hex digits; an IPv4 client of a listen on both IPv4 and IPv6 as its
     * IPv4-mapped IPv6 address (0000:0000:0000:0000:0000:ffff:7f00:0001 for 127.0.0.1). */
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

/** An HttpResponse is valid until either onAborted callback or any of the .end/.tryEnd calls succeed. You may attach user data to this object.
 * Its methods called on any other object throw a TypeError; a handler given to one that is no function throws a TypeError too.
 *
 * Requests that a client sends one behind the other on a connection (pipelining) are handled one at a time and
 * answered in order, as Node.js does: the handler of the next one is called once this response has ended and all of
 * it has gone to the kernel, so that answers a client does not read hold up its next requests instead of piling up
 * in memory. */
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
     *
     * The status is a code from 100 to 999, alone or followed by a space and the reason, as "200 OK": anything else
     * throws a RangeError. CR, LF and NUL in it are sent as spaces.
    */
    writeStatus(status: RecognizedString) : HttpResponse;
    /** Writes key and value to HTTP response.
     * See writeStatus and corking.
     *
     * With Content-Length or Transfer-Encoding the app frames the body itself, and uWS writes neither of them:
     * what write, tryEnd and end give is sent as it is after a Content-Length, in chunks after a Transfer-Encoding
     * (which is left out for an HTTP/1.0 request, see HttpRequest.isAncient).
     *
     * A response to HEAD, or with status 1xx, 204 or 304, has no body: what is given for it is not sent. end and tryEnd
     * write the length of what they are given for HEAD, as the same response to GET would have it, unless write
     * came first; for a status without a body they write none.
     *
     * CR, LF and NUL in a value are sent as spaces. A key that is no token (RFC 9110 5.1) leaves the header out, with
     * a warning the first time, and says nothing of the framing. Once the body has begun (write, or a first tryEnd or
     * end), nothing more of the head is written.
    */
    writeHeader(key: RecognizedString, value: RecognizedString) : HttpResponse;
    /** Enters or continues chunked encoding mode. Writes part of the response. End with zero length write. Returns true if no backpressure was added.
     * After a first tryEnd it writes more of the body whose Content-Length tryEnd wrote, up to that length. */
    write(chunk: RecognizedString) : boolean;
    /** Begins chunked encoding mode and flushes headers immediately. */
    beginWrite() : HttpResponse;
    /** Ends this response by copying the contents of body. */
    end(body?: RecognizedString, closeConnection?: boolean) : HttpResponse;
    /** Ends this response without a body. An undefined reportedContentLength writes no Content-Length; any other that is no
     * whole number from 0 to 2^53 - 1 throws a RangeError. */
    endWithoutBody(reportedContentLength?: number, closeConnection?: boolean) : HttpResponse;
    /** Ends this response, or tries to, by streaming appropriately sized chunks of body. Use in conjunction with onWritable. Returns tuple [ok, hasResponded].
     * totalSize is a whole number from 0 to 2^53 - 1, anything else throws a RangeError. Undefined or 0 makes the chunk the
     * whole body, and so does a totalSize that a first chunk is longer than. An empty chunk ends nothing. Once a first
     * tryEnd wrote the Content-Length, that is the length of the body: what tryEnd, write and end are given beyond it
     * is left out, and an end that leaves the body short leaves the response open until it times out. */
    tryEnd(fullBodyOrChunk: RecognizedString, totalSize: number) : [boolean, boolean];

    /** Writes the whole response in one call, corked: the status ("200 OK" when undefined), the header lines
     * ("Name: value\r\n" each, in one string; none when undefined), the body and closeConnection,
     * as writeStatus, writeHeader and end would. Without a body (undefined) the response has none and no
     * Content-Length is written: give your own in the header lines, as for a response to HEAD. Status and lines
     * are both read before anything is written: a value that is not text throws with nothing sent.
     *
     * Status and lines given as a string are written one byte per character (Latin-1, as Node.js writes a head),
     * unlike writeStatus and writeHeader, which write UTF-8: a string with a character beyond U+00FF throws. Give
     * any other text, such as UTF-8, as bytes (ArrayBuffer or ArrayBufferView), which are written as they are.
     * The body is written as end writes it. Connection: close is written, unless the lines have a Connection field, when
     * closeConnection is true or the request asked for the close (HTTP/1.0, Connection: close), and the connection
     * is closed once the response is sent.
     *
     * The header lines are written as they are given: their caller formats and checks them (names that are tokens, no
     * CR or LF in a value). The status is checked as writeStatus checks it. Once the body has begun, nothing more of
     * the head is written.
    */
    respond(status?: RecognizedString, headerLines?: RecognizedString, body?: RecognizedString, closeConnection?: boolean) : HttpResponse;
    /** respond with the entity tag of the body, as etag(body, weak, fast) makes it, written as the last of the header
     * lines ("ETag: <tag>\r\n"), and returns that tag. The body is read once, for the tag and for the response, where
     * etag and respond read it twice. When noneMatch, the If-None-Match of the request, asks for that tag, the response
     * is "304 Not Modified" instead, with the same header lines but Content-Type, and without the body. What is returned
     * tells it then: 1 if noneMatch is that tag, 2 if it is the tag without its W/, else (a list, or "*") the tag in an
     * array. See respond.
    */
    respondWithETag(status: RecognizedString | undefined, headerLines: RecognizedString | undefined, body: RecognizedString, weak?: boolean, closeConnection?: boolean, fast?: boolean) : string;
    respondWithETag(status: RecognizedString | undefined, headerLines: RecognizedString | undefined, body: RecognizedString, weak: boolean | undefined, closeConnection: boolean | undefined, fast: boolean | undefined, noneMatch: RecognizedString | undefined) : string | 1 | 2 | [tag: string];
    /** Writes the whole response in one call as respond does, with length bytes of a file, from offset on, as its body:
     * the kernel sends them from the page cache to the socket (sendfile), so that none of them pass through this
     * process or wait in its memory for a client that reads slowly. Over TLS they are read and encrypted in it, 64 kB
     * at a time, as the client takes them. Content-Length is written, and is not to be in headerLines; what was written
     * of the head before (writeStatus, writeHeader, writeHead) stays, as with respond. A response to HEAD, or with
     * status 204 or 304, has no body, as with end.
     *
     * Returns false when this response cannot be sent so: on Windows, when its body has begun (write, beginWrite, a
     * first tryEnd, a file) or when a Transfer-Encoding was written. Nothing is written then, and the response is as it
     * was, to be answered in another way.
     *
     * Under Bun the body is a slice of Bun.file(), which Bun sends with sendfile over TCP. False is returned also where
     * Bun would not send the head as it is written: without a Content-Type (Bun takes one from the name of the file, and
     * makes a part of a file 206); with a type to which Bun adds a Content-Disposition of its own (all but those that
     * begin with text/, image/, audio/, video/ or font/, and application/json, application/geo+json and
     * application/wasm, in lower case), unless the lines have one; and to a request with a Range, unless the status is
     * 206, as Bun applies it to a whole file. Bun writes the Content-Length, in lower case. It tells nothing of how far
     * the file is or of its end: callback is called with true before this returns, once Bun has the response, a client
     * that leaves later is not reported, and res cannot be used from then on, nor can close() stop the file. What is
     * left of the body of the request is dropped (see onData). Bun opens the path again to send it, so what is at the
     * path then is sent.
     *
     * Returns true when it has taken over the response, which needs nothing more. callback is called once when that has
     * ended, in the async context of the call (AsyncLocalStorage), and res is not to be used from then on:
     *  - with true when the kernel has all of the file, which may be before this returns. The next request on the
     *    connection is handled after it.
     *  - with false when the connection closed before that, after the handler of onAborted, if there is one (none is
     *    needed): the client left or took nothing for 8 to 12 seconds (stall of TemplatedApp.setTimeouts), close() or the close() of the app was called, or
     *    the file was cut short or could not be read, which closes the connection, as its length is announced already.
     * An error that callback throws is thrown by this method, or by close(), when it is called there, else it is uncaught.
     *
     * Until then res stays valid, and the file is all that is sent: write, tryEnd, end, respond and whatever else writes
     * do nothing to it, a handler of onWritable is not called and is gone with the end. close() ends it, pause() and
     * resume() hold back the body of the request alone, getWriteOffset() is how much of it has gone out.
     *
     * The file is opened in the call, and is that one to the end, whatever is put at its path meanwhile or deletes it;
     * what is written into it meanwhile is sent, from where the kernel is. What is not in the page cache is read
     * while the event loop waits, at most 256 kB at once for each response, over TLS 64 kB.
     *
     * Throws, with nothing written: a RangeError when offset or length is not a whole number from 0 to 2^53 - 1, the
     * file has less than offset + length bytes, or the status is none; a TypeError when path is not a string or has a
     * null byte, or callback is not a function; and the error of fs.openSync (errno, code, syscall "open", path) for a
     * file that cannot be opened, where the code is EISDIR for a directory and EINVAL for a device, a FIFO or a socket,
     * which are not opened.
     *
     *     if (!res.respondWithFile('200 OK', 'Content-Type: video/mp4\r\n', path, 0, size, false, (sent) => {
     *         console.log(sent ? 'sent' : 'the client left');
     *     })) {
     *         stream(res, path);
     *     }
    */
    respondWithFile(status: RecognizedString | undefined, headerLines: RecognizedString | undefined, path: string, offset: number, length: number, closeConnection: boolean | undefined, callback: (sent: boolean) => void) : boolean;
    /** Writes the status and the header lines of a response whose body follows by write, tryEnd or end, as respond
     * writes them. With closeConnection, the connection is closed once that body is sent, whatever ends it.
     * See writeStatus and corking.
    */
    writeHead(status?: RecognizedString, headerLines?: RecognizedString, closeConnection?: boolean) : HttpResponse;
    /** Ends this response as end does, with trailers behind its body: fields that are known only once the body is, as a
     * checksum of it, given as respond takes header lines. The body goes in chunks for them, whole or after what write
     * sent of it. A response without chunks is ended without them: one with a Content-Length (tryEnd writes it), one to
     * an HTTP/1.0 request or to HEAD, and one with status 204 or 304. A client may drop trailers, and needs to be told of
     * them ahead by a Trailer header to look for them. Under Bun they are left out.
     *
     *     res.writeHeader('Trailer', 'X-Checksum');
     *     res.write(first);
     *     res.endWithTrailers(last, `X-Checksum: ${checksum}\r\n`);
    */
    endWithTrailers(body: RecognizedString | undefined, trailerLines: RecognizedString | undefined, closeConnection?: boolean) : HttpResponse;
    /** Writes an interim (1xx) response ahead of the response: its status, such as "103 Early Hints", and header
     * lines as respond takes them. Any number of them, before anything of the response itself is written; after
     * that nothing is. Under Bun nothing is sent. See corking. A status other than 1xx, or 101, throws a RangeError.
    */
    writeInterim(status: RecognizedString, headerLines?: RecognizedString) : HttpResponse;
    /** Leaves the Date header out of this response, for one in the header lines or none.
     * Call before anything of the response is written. Under Bun a Date is always sent.
    */
    omitDate() : HttpResponse;
    /** How many seconds the client may take to take more of this response (or to send more of its body), in place of stall of
     * TemplatedApp.setTimeouts; 0 for as long as it likes. Holds from what is written next on.
    */
    setStall(seconds: number) : HttpResponse;
    /** Leaves out what keepAlive of TemplatedApp.setTimeouts has in every response, for one with a Connection or Keep-Alive
     * of its own. Call before anything of the body is written.
    */
    omitKeepAlive() : HttpResponse;

    /** Immediately force closes the connection. Any onAborted callback will run. */
    close() : HttpResponse;

    /** Returns the global byte write offset for this response. Use with onWritable. */
    getWriteOffset() : number;

    /** Registers a handler for writable events, called when all that was written has gone out. Continue failed write
     * attempts in here. After one that fails again it is called again, whatever it returns.
     */
    onWritable(handler: (offset: number) => boolean) : HttpResponse;

    /** Every HttpResponse MUST have an attached abort handler IF you do not respond
     * to it immediately inside of the callback. Returning from an Http request handler
     * without attaching (by calling onAborted) an abort handler is ill-use and will terminate.
     * When this event emits, the response has been aborted and may not be used. */
    onAborted(handler: () => void) : HttpResponse;

    /** Handler for reading HTTP request body data.
     * Must be attached before performing any asynchronous operation, otherwise data may be lost.
     * You MUST copy the data of chunk if isLast is not true. We Neuter ArrayBuffers on return, making them zero length.
     *
     * The framing of the body is checked before the handler of the request is called: a request with a Content-Length
     * that is no number or that a second one contradicts, or with a Transfer-Encoding that does not end in a single
     * chunked or that comes twice, is answered with 400 and its connection closed, and no handler sees it. A chunked
     * body that breaks the rules of RFC 9112 (a line not ended by CRLF, a chunk without a size, a trailer that is no
     * field line) is found as it is read: then 400 is sent unless the response has begun, the connection is closed
     * and onAborted is called. So it is, with 413, when a chunk has an extension of more than 16384 bytes.
     *
     * Behind a chunked body a client can send trailer fields, such as a checksum of it. They come with the last chunk, as
     * trailers, [name0, value0, name1, value1, ...] in the order and spelling of the client; without any there is no
     * third argument. As with a head, more than 16384 bytes of them, or 1000, are refused with 431; so are, with 400,
     * Content-Length and Transfer-Encoding among them. Treat the others as what came late and unasked: do not merge them
     * into the headers (RFC 9110 6.5.1). Not under Bun, which reads none.
     *
     * The body comes also when the response ends before it, once the handler of the request has returned:
     * HttpRequest.onData is for that.
     *
     * Under Bun a body with a Content-Length of up to 1460 bytes, which fits into a packet, comes in one chunk once it is
     * whole, and none of it when the client leaves before its end. A longer one comes as it arrives, in one chunk if all
     * of it is there at once and it has no more than 1 MiB; a client that sends its next request behind it, without
     * waiting for the response, is disconnected by Bun. What is left of a body when the response ends is dropped, as
     * Bun.serve reads no body after its response: handler gets no more of it, and no last chunk. */
    onData(handler: (chunk: ArrayBuffer, isLast: boolean, trailers?: string[]) => void) : HttpResponse;
    
    /** Holds the body of the request back: the connection is not read until resume, so that TCP makes the client wait.
     * For a body that comes faster than it is taken. Up to 512 kB that were on their way may still come to onData.
     *
     * Nothing else stops: the response goes out meanwhile, with onWritable. The end of the response ends the pause too,
     * as nothing more can be called then: what is left of the body is read (what HttpRequest.onData returned can hold
     * it back again), and then the next request. Under Bun it is dropped, see onData.
     *
     * A paused request has no timeout, as it waits for the program: resume it, end its response or close it, whatever
     * happens. Only a client that does not take what was written for 10 seconds is disconnected, as ever (stall of
     * TemplatedApp.setTimeouts). One that leaves is noticed when something is written, or after resume: onAborted is called then.
     *
     * Pausing again does nothing. Under Bun a body that comes in one chunk (see onData) comes in spite of a pause. */
    pause() : void;
    
    /** Reads the connection again after pause, and does nothing without one. A client that still has some of the body
     * to send then has its 10 seconds again to go on with it. */
    resume() : void;

    /** collectBody is a helper function making optimal use of the new onDataV2.
     * It allows efficient and easy collection of smallish HTTP request body data into RAM.
     * It accumulates all data chunks and calls handler with the complete body as an ArrayBuffer once all data has arrived.
     * If the total body size exceeds maxSize bytes, handler is called with null instead. A maxSize below 0, or NaN,
     * throws a RangeError; Infinity is no limit. */
    collectBody(maxSize: number, handler: (fullBody: ArrayBuffer | null) => void) : HttpResponse;

    /** Handler for reading HTTP request body data. V2.
     * Must be attached before performing any asynchronous operation, otherwise data may be lost.
     * You MUST copy the data of chunk if maxRemainingBodyLength is not 0n. We Neuter ArrayBuffers on return, making them zero length.
     * maxRemainingBodyLength is the known maximum of the remaining body length. Can be used to preallocate a receive buffer.
     */
    onDataV2(handler: (chunk: ArrayBuffer, maxRemainingBodyLength: bigint) => void) : HttpResponse;

    /** Returns the remote IP address in binary format (4 or 16 bytes). */
    getRemoteAddress() : ArrayBuffer;

    /** Returns the remote IP address as text, written as WebSocket.getRemoteAddressAsText writes it. */
    getRemoteAddressAsText() : ArrayBuffer;

    /** Returns the remote port number. */
    getRemotePort() : number;

    /** Returns the remote IP address in binary format (4 or 16 bytes), as reported by the PROXY Protocol v2 compatible proxy. */
    getProxiedRemoteAddress() : ArrayBuffer;

    /** Returns the remote IP address as text, as reported by the PROXY Protocol v2 compatible proxy. */
    getProxiedRemoteAddressAsText() : ArrayBuffer;

    /** Returns the remote port number, as reported by the PROXY Protocol v2 compatible proxy. */
    getProxiedRemotePort() : number;

    /** Returns the object of the connection, the same one for all of its requests, or undefined when it is closed. Once it
     * was asked for, the handlers of get, post, any and so on get it as third argument with each request that follows.
     * Not there under Bun, whose server tells of no connections. */
    getConnection() : HttpConnection | undefined;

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

    /** Upgrades a HttpResponse to a WebSocket. See UpgradeAsync, UpgradeSync example files.
     * secWebSocketKey is the Sec-WebSocket-Key of the request, 24 characters, and context the one the upgrade handler
     * was given: anything else throws a TypeError. userData is copied, its own enumerable properties, before anything
     * is written. CR, LF and NUL in secWebSocketProtocol are sent as spaces. Once a body has begun (write, tryEnd), the
     * response is ended instead. */
    upgrade<UserData>(userData : UserData, secWebSocketKey: RecognizedString, secWebSocketProtocol: RecognizedString, secWebSocketExtensions: RecognizedString, context: us_socket_context_t) : void;

    /** Takes the connection of this request out of HTTP, for a protocol of your own: from then on every byte the client
     * sends goes to the handlers of behavior, those it sent behind the request included, and what you write is sent as it
     * is (over TLS with an SSLApp). Nothing is sent by the call itself: the answer, such as "HTTP/1.1 101 Switching
     * Protocols" with its headers, is yours to write, from open on.
     * Call it before anything of the response is written, from the handler of the request or later (see onAborted);
     * res and req must not be used after it. The connection is no longer one of the app's: it does not time out, it stays
     * open when the app closes, and filter is not told of its end. Throws, and leaves the response as it was, when a
     * handler is missing, the response has begun or its connection is closed. Not there under Bun. See also the last
     * argument of TemplatedApp.any. */
    upgradeRaw(behavior: RawSocketBehavior) : void;

    /** Arbitrary user data may be attached to this object */
    [key: string]: any;
}

/** A connection with all of its requests, see HttpResponse.getConnection: what is kept from one request to the next can be a
 * property of it. It is valid until the connection closes or leaves HTTP (upgrade, upgradeRaw): after that its methods
 * throw. */
export interface HttpConnection {
    /** Closes the connection at once, also while it is served: then the onAborted handler of the response is called. */
    close() : void;
    /** Closes the connection as soon as all is sent, a response under way included. It takes no more requests. */
    end() : void;
    /** Adds a handler for when the connection closed or left HTTP, which is given how many bytes were received and sent. It
     * is called before that of onAborted. */
    onClose(handler: (bytesRead: number, bytesWritten: number) => void) : HttpConnection;
    /** Returns how many bytes were received, over TLS without what that adds. */
    getBytesRead() : number;
    /** Returns how many bytes were written, with those that wait to be sent, over TLS without what that adds. */
    getBytesWritten() : number;
    /** As RawSocket.setNoDelay. */
    setNoDelay(enable: boolean) : HttpConnection;
    /** As RawSocket.setKeepAlive. */
    setKeepAlive(enable: boolean, delay?: number) : HttpConnection;
    /** Returns the remote IP address as text, as HttpResponse.getRemoteAddressAsText does. */
    getRemoteAddressAsText() : ArrayBuffer;
    /** Returns the remote port number. */
    getRemotePort() : number;
    /** Returns the IP address the client connected to, as text. Empty for a unix socket. */
    getLocalAddressAsText() : ArrayBuffer;
    /** Returns the port the client connected to. */
    getLocalPort() : number;
    /** Of an SSLApp: returns the certificate of the client in PEM, or an empty string when it gave none. */
    getX509Certificate?() : string;

    /** Arbitrary user data may be attached to this object */
    [key: string]: any;
}

/** A connection that HttpResponse.upgradeRaw took out of HTTP, or that connect() opened: for that one the client is the
 * server it is connected to. It is valid until its close handler was called: after that
 * its methods throw. What a handler writes is sent together when the handler returns. */
export interface RawSocket {
    /** Writes bytes, or several pieces of them in one call, and returns how many bytes of them the connection took. When
     * that is not all, the client does not read as fast as you write: go on with the rest in the drain handler. */
    write(data: RecognizedString | RecognizedString[]) : number;
    /** Ends what you send, as soon as all that was written is sent: returns false as long as that is not so, then call it
     * again in the drain handler. What the client sends still comes, until it ends that. Once both sides have
     * ended, the connection is closed: if the client was first, the close handler is called before this returns. */
    end() : boolean;
    /** Closes the connection at once and calls the close handler. Of what was written, some may not have been sent. */
    close() : void;
    /** Stops reading, which holds the client back. What was read already may still come; writing goes on. */
    pause() : RawSocket;
    /** Reads on after pause. */
    resume() : RawSocket;
    /** Whether a small write is sent at once, rather than held back until what went before it has arrived. */
    setNoDelay(enable: boolean) : RawSocket;
    /** Whether the system probes a client from which nothing came for delay seconds (0: for as long as it has set). */
    setKeepAlive(enable: boolean, delay?: number) : RawSocket;
    /** Returns the remote IP address as text, as HttpResponse.getRemoteAddressAsText does. */
    getRemoteAddressAsText() : ArrayBuffer;
    /** Returns the remote port number. */
    getRemotePort() : number;
    /** Returns the IP address the client connected to, as text. Empty for a unix socket. */
    getLocalAddressAsText() : ArrayBuffer;
    /** Returns the port the client connected to. */
    getLocalPort() : number;

    /** Arbitrary user data may be attached to this object */
    [key: string]: any;
}

/** The handlers of a connection taken out of HTTP, see HttpResponse.upgradeRaw, or opened by connect(). All of them are required. The ArrayBuffers
 * they are given can be kept. */
export interface RawSocketBehavior {
    /** Called once, after the handler that called upgradeRaw has returned. head is what came of the client behind its
     * request so far, mostly nothing. */
    open: (socket: RawSocket, head: ArrayBuffer) => void;
    /** The client sent something. */
    data: (socket: RawSocket, data: ArrayBuffer) => void;
    /** There is room again after a write that was not taken whole, or an end that returned false. It may also come without
     * either. */
    drain: (socket: RawSocket) => void;
    /** The client has ended what it sends. It may still receive: call end (or close) when you have sent all. */
    end: (socket: RawSocket) => void;
    /** The connection is closed: after the end of both sides, by close(), or (failed is true) because it broke. */
    close: (socket: RawSocket, failed: boolean) => void;
}

/** An HttpRequest is stack allocated and only accessible during the callback invocation. */
/** Its accessors leave the request as it came: each gives the same whatever was called before it, and called twice.
 * Its methods called on any other object throw a TypeError. */
export interface HttpRequest {
    /** Returns the lowercased header value or empty string. */
    getHeader(lowerCaseKey: RecognizedString) : string;
    /** Returns the parsed parameter at index. Corresponds to route. Can also take the name of the parameter. */
    getParameter(index: number | RecognizedString) : string | undefined;
    /** Returns the URL including initial /slash: the path, which is what routes match. */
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
    /** Returns all headers in one array, [key0, value0, key1, value1, ...], in the order they came and with
     * repeated ones repeated, in one call: the keys (in lowercase) forEach gives, the values as Latin-1, one
     * character per byte, as Node.js gives header values (forEach decodes them as UTF-8). On Bun, the values
     * the runtime gives. */
    getHeaders() : string[];
    /** Returns what getHeaders() returns, and the spelling of the keys for whoever needs it, as rawHeaders of Node.js
     * has it. Most clients begin a key and each part of it behind a hyphen with a capital (Content-Type). Where a key did
     * not come so, the array has one more item, which makes its length odd: "" if no key had a capital, else 8
     * characters for each key in turn, where bit i & 7 of character 8 * n + (i >> 3) is set if character i of key n
     * was one. Of a key with more than 64 characters, those behind them are not told. Not there on Bun, whose runtime
     * gives the keys in lowercase. */
    getHeadersWithCapitals() : string[];
    /** Returns what getHeaders() returns as one string, its items joined with NUL ("\0") between them:
     * "key0\0value0\0key1\0value1...", "" when there is no header. One string where getHeaders() makes one per key and
     * one per value, for headers kept in case they are read after the handler has returned: no key or value has a NUL
     * in it, so split("\0") gives the items back. */
    getJoinedHeaders() : string;
    /** Returns what getJoinedHeaders() returns behind the spelling of its keys: the number of keys in two characters, the
     * lower one first, then 8 characters for each key as in getHeadersWithCapitals(). The two highest bits of the second
     * character are no part of the number: 0x80 is set if a key begins with "if-", which those that make a request a
     * conditional one do, and 0x40 if a key is "content-length" or "transfer-encoding", one of which a request with a body
     * has. Not there on Bun. */
    getJoinedHeadersWithCapitals() : string;
    /** Returns the URL including its querystring as it came, the same as getUrl() + '?' + getQuery() when
     * there is a query, in one call. A request may name an absolute URL (GET http://host/path, as clients send it to
     * a proxy): this is all of it then, as req.url in Node.js, and getUrl() its path. The host in it is not looked
     * at, the header Host stays what it came as. */
    getFullUrl() : string;
    /** Whether this is an HTTP/1.0 request, as proxies (nginx, unless proxy_http_version says otherwise), health
     * checkers and ab send them. It may have no Host. There is nothing to do for its response: the body given to
     * write() is sent without the chunked coding and ends with the connection, no 1xx is sent, and the connection is
     * closed after the response, unless the request has Connection: keep-alive and end() or tryEnd() gives the length
     * of the body. Always false on Bun, which does not tell. */
    isAncient() : boolean;
    /** Returns the whole body of the request as a new ArrayBuffer when all of it came in together with the
     * request head (an empty one for a request without a body), or undefined when it is chunked or some of
     * it is still to come: read it with onData then. Whether getBody gave it or not, onData still gets the
     * same body. */
    getBody() : ArrayBuffer | undefined;
    /** Copies the body into target, under the same conditions, and returns its length; returns undefined,
     * with nothing copied, when it is not all here or does not fit into target. Cheaper than a new
     * ArrayBuffer for a small body, e.g. into Buffer.allocUnsafe(contentLength) on Node.js. */
    getBody(target: ArrayBufferView) : number | undefined;
    /** Gives the body to handler as HttpResponse.onData does, whose place it takes: the last of the two calls counts.
     * This one can be made until the handler of the request returns, also when the response has ended, and what it
     * returns holds the body back, also then: for an upload that is accepted before it has come. Without any onData
     * what is left of the body after the response is read and dropped. Not on Bun, where nothing of a body comes after
     * the response. */
    onData(handler: (chunk: ArrayBuffer, isLast: boolean, trailers?: string[]) => void) : HttpRequestBody;
    /** Has uWS put the body together, and calls handler once, without arguments, when all of it is here: HttpRequestBody.take
     * of what this returns gives it then. For a body that is of use only whole, such as JSON: however many parts it comes in,
     * JavaScript runs once for it. Of one that never becomes whole handler is not told, see HttpResponse.onAborted. It takes
     * no more than twice the memory of what has come.
     *
     * Returns undefined, and does nothing, unless the request has a Content-Length, of no more than maxSize bytes: the way to
     * any other body is onData. In all else it is as onData, whose place it takes. Not on Bun.
     *
     * ```
     * const body = req.collectBody(1024 * 1024, () => {
     *   const value = JSON.parse(Buffer.from(body.take()).toString());
     *   ...
     * });
     * // longer, or of no declared length
     * if (!body) res.writeStatus('413 Content Too Large').end();
     * ```
     */
    collectBody(maxSize: number, handler: () => void) : HttpRequestBody | undefined;
    /** As HttpResponse.getConnection, also when the response has ended. */
    getConnection() : HttpConnection | undefined;
    /** Setting yield to true is to say that this route handler did not handle the route, causing the router to continue looking for a matching route handler, or fail.
     * The next matching handler of this request (a WebSocket upgrade handler included) is called with the same res and req objects, so properties set on them are passed on.
     * Must be called before the handler returns: a handler cannot yield after an await. */
    setYield(_yield: boolean) : HttpRequest;
}

/** The body of a request that HttpRequest.onData gives to its handler, or HttpRequest.collectBody collects for it. It stays valid: once
 * the handler was called with the last of the body, or the connection is gone, its methods do nothing. */
export interface HttpRequestBody {
    /** As HttpResponse.pause. After the response it holds the rest of the body back for 60 seconds at most: the
     * connection is closed when it is not resumed by then, as nobody else would find out that the client has left. With
     * TemplatedApp.setTimeouts for as long as idle, if that is longer. */
    pause() : HttpRequestBody;
    /** As HttpResponse.resume. */
    resume() : HttpRequestBody;
    /** Returns what was collected of the body since the last call, all of it in the handler of HttpRequest.collectBody, as a new
     * ArrayBuffer. Returns undefined when nothing is collected: for HttpRequest.onData, and once that handler has returned. */
    take() : ArrayBuffer | undefined;
    /** Copies it into target instead, and returns its length; returns undefined, and leaves it to be taken, when it does not fit.
     * Cheaper than a new ArrayBuffer for a small body, as with HttpRequest.getBody. */
    take(target: ArrayBufferView) : number | undefined;
    /** Gives what comes of the body from now on to handler, as HttpRequest.onData does, in place of the handler it had. What was
     * collected is dropped: take it before. */
    onData(handler: (chunk: ArrayBuffer, isLast: boolean, trailers?: string[]) => void) : HttpRequestBody;
}

/** A structure holding settings and handlers for a WebSocket URL route handler. */
/** A handler that is no function throws a TypeError, null and undefined are none. */
export interface WebSocketBehavior<UserData> {
    /** Maximum length of received message. If a client tries to send you a message larger than this, the connection is immediately closed. Defaults to 16 * 1024. */
    maxPayloadLength?: number;
    /** Whether or not we should automatically close the socket when a message is dropped due to backpressure. Defaults to false. */
    closeOnBackpressureLimit?: boolean;
    /** Maximum number of minutes a WebSocket may be connected before being closed by the server. 0 disables the feature. Valid values are 0 and 1-239. */
    maxLifetime?: number;
    /** Maximum amount of seconds that may pass without sending or getting a message. Connection is closed if this timeout passes. Resolution (granularity) for timeouts are typically 4 seconds, rounded to closest.
     * Disable by using 0. Defaults to 120. Valid values are 0 and 8 to 960; others throw a RangeError.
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

/** How long the clients of an app may take, see TemplatedApp.setTimeouts. In whole seconds, 0 for as long as they like. No
 * time is over early, but each up to 8 seconds late, as uWS looks every 4 seconds: 6 comes out as 8 to 12. */
export interface HttpTimeouts {
    /** To begin the first request of a connection. 6 if left out. */
    open?: number;
    /** To begin the next request, once a response is sent. A proxy or load balancer in front keeps its connections for the next
     * requests too: this has to be longer than it does (60 seconds usually), or it sends requests into connections that
     * are being closed. 6 if left out. */
    idle?: number;
    /** To send more of a body, at 16 kB a second on average, and to take more of a response. 6 if left out. */
    stall?: number;
    /** To send the head of a request, from its first byte on, or from the opening of a connection that sends nothing. Who takes
     * longer is answered 408 Request Timeout, and the connection is closed. 0 if left out. */
    head?: number;
    /** To send all of a request, as head. 0 if left out. */
    request?: number;
    /** Tells the clients of idle: the value of the Keep-Alive field, as "timeout=5", that each response which keeps its
     * connection has, with Connection: keep-alive; that alone if this is empty. Some clients (the agents of Node.js,
     * undici) then do not use a connection that is about to be closed. Neither field if left out, HTTP/1.1 goes without. */
    keepAlive?: RecognizedString;
}

/** TemplatedApp is either an SSL or non-SSL app. See App for more info, read user manual.
 * Its methods called on any other object throw a TypeError, and so does listen without a callback. */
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
    /** Listens on a socket that is bound already, as a service manager or Node's net gives one, by its descriptor. The app
     * accepts on a duplicate of it: the descriptor stays the caller's, to close. Returns the listen socket, or the error
     * as a negative errno (UV_ENOTSUP on Windows). Not under Bun. */
    listen_fd(fd: number, backlog: number) : us_listen_socket | number;
    /** Serves a connection that was accepted elsewhere, by its descriptor, which is the app's from then on. With duplicate
     * (not on Windows) the app takes a duplicate of it, and the descriptor stays the caller's, to close; false when the
     * process can have no more descriptors. ip is the address of the client in binary: without it the socket is asked.
     * What is no connected stream socket throws a TypeError. Not under Bun. */
    adoptSocket(fd: number, ip?: RecognizedString, duplicate?: boolean) : TemplatedApp | false;
    /** Registers an HTTP GET handler matching specified URL pattern. */
    get(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP POST handler matching specified URL pattern. */
    post(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP OPTIONS handler matching specified URL pattern. */
    options(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP DELETE handler matching specified URL pattern. */
    del(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP PATCH handler matching specified URL pattern. */
    patch(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP PUT handler matching specified URL pattern. */
    put(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP HEAD handler matching specified URL pattern. */
    head(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP CONNECT handler matching specified URL pattern. A client that asks for a connection to another host
     * names that in place of a path: req.getFullUrl() is "example.com:443", and the path is "/", so "/*" gets it.
     * res.upgradeRaw gives the connection, for the tunnel. Only a handler registered here (or with use) gets such a request,
     * and none of any: without one it is answered 400 and the connection closed. Under Bun it always is. */
    connect(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP TRACE handler matching specified URL pattern. */
    trace(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers an HTTP handler matching specified URL pattern on any HTTP method. With upgradeHandler, a request that asks
     * for another protocol on its connection (an Upgrade header, and upgrade in its Connection header) goes to that instead of
     * handler: it answers the request, or takes the connection with res.upgradeRaw. Bun does not call it. */
    any(pattern: RecognizedString, handler: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>, upgradeHandler?: (res: HttpResponse, req: HttpRequest, connection?: HttpConnection) => void | Promise<void>) : TemplatedApp;
    /** Registers a handler that runs before the handlers of get, post, any and so on, and before a WebSocket upgrade, on any HTTP method.
     * All matching handlers run: at every segment of the URL a wildcard before a parameter before a static one ("/*", then "/api/*", then "/api/user"), and those of one pattern in the order they were registered.
     * A handler does not call req.setYield: the request goes on to the next handler by itself, which gets the same res and req objects, with the properties set on them.
     * The request stops at a handler that responds (end, close, upgrade), or that attaches res.onAborted to respond later; one that attaches res.onAborted and calls req.setYield(true) lets it go on.
     * An async handler must attach res.onAborted before its first await and respond itself; otherwise, or if a handler throws, the connection is closed.
     * process.nextTick callbacks queued by these handlers, and by the route called after them, run at the end of the event loop iteration.
     * Routes cannot be added or removed from inside a handler. Passing null removes the handlers registered for the pattern:
     * a request then goes to no handler of another method. */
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
    /** Attaches a "filter" function to track socket connections / disconnections: count is 1 when one opened (over TLS before its
     * handshake), and -1 when it closed, which is not told of one that was upgraded. From res of an open connection you can
     * take its object, see getConnection; res itself can be kept until the connection closes, for what is not of a
     * response (the addresses, pause, resume, close). What is of a response throws then, and for a connection that closed. */
    filter(cb: (res: HttpResponse, count: Number) => void | Promise<void>) : TemplatedApp;
    /** Sets how long clients may take, where uWS gives them about 10 seconds each time; what is left out is as if never set.
     * A request that is there has no timeout while the program works on it. Also holds for the connections that are open:
     * from the next thing they are waited for on, and for a request that is coming in within half a minute. WebSockets
     * have their idleTimeout, RawSockets none.
     *
     * Bun gives a connection 8 to 12 seconds until its first request is there. Under it open and head do nothing, idle and
     * stall are 251 at most, and request is for a request whose body is read.
     *
     *   app.setTimeouts({ idle: 65, stall: 30, head: 10, request: 120 });
     */
    setTimeouts(timeouts: HttpTimeouts) : TemplatedApp;
    /** How many HTTP connections are open, with a port those accepted on it; -1 stands for the unix sockets. One that became
     * a WebSocket or a RawSocket is not counted. Not under Bun, which counts no connections, nor is closeAllConnections. */
    getConnections(port?: number) : number;
    /** Closes the HTTP connections (with a port, those accepted on it) that have all they asked for and have not begun
     * to ask again. One that has not asked for anything yet stays open. Returns how many are left; under Bun how many
     * requests are in flight, each on a connection that is left. */
    closeIdleConnections(port?: number) : number;
    /** Closes all HTTP connections (with a port, those accepted on it), also while they are served. The app goes on
     * listening, and its WebSockets and RawSockets stay open. Returns how many are left: 0. */
    closeAllConnections(port?: number) : number;
    /** Closes all sockets including listen sockets. This will forcefully terminate all connections, but RawSockets. */
    close() : TemplatedApp;
    /** Returns the app descriptor for worker thread distribution. */
    getDescriptor(): AppDescriptor;
    /** Add a child app descriptor for worker thread distribution. One that getDescriptor did not give for an app of the same
     * kind (App or SSLApp) throws a TypeError, as for removeChildAppDescriptor. */
    addChildAppDescriptor(descriptor: AppDescriptor): void;
    /** Remove a child app descriptor. */
    removeChildAppDescriptor(descriptor: AppDescriptor): void;
}

/** Constructs a non-SSL app. An app is your starting point where you attach behavior to URL routes.
 * This is also where you listen and run your app, set any SSL options (in case of SSLApp) and the like.
 * Where the addon does not load, this throws why, as do SSLApp() and the other functions of uWS that need it;
 * etag(), hmac(), getParts(), readFile(), the JSON functions and the constants work without it.
 */
export function App(options?: AppOptions) : TemplatedApp;

/** Constructs an SSL app. See App. app.listen(sslApp, ...) of Express serves an application over TLS. */
export function SSLApp(options: AppOptions) : TemplatedApp;

/** Closes a uSockets listen socket. One that is closed already is left as it is. */
export function us_listen_socket_close(listenSocket: us_listen_socket) : void;

/** Lets the process end although the listen socket is open, as unref() of a server of Node: what keeps the process going
 * are then its connections, while there are any. One that is closed is left as it is. Under Bun the connections do not
 * keep it going either. */
export function us_listen_socket_unref(listenSocket: us_listen_socket) : void;

/** Has the listen socket keep the process going again, as it does from the start. */
export function us_listen_socket_ref(listenSocket: us_listen_socket) : void;

/** Gets local port of socket (or listenSocket) or -1, also for a listen socket that is closed. */
export function us_socket_local_port(socket: us_socket | us_listen_socket) : number;

/** Where uWS.connect() connects to: an IPv4 or IPv6 address (no name: that is for dns.lookup() first, which does not
 * block) and a port, or the path of a Unix domain socket. */
export type ConnectOptions = { address: string; port: number; path?: undefined } | { path: string };

/** Opens a connection to a server, for a protocol of your own, and returns its RawSocket. The handlers are those of
 * HttpResponse.upgradeRaw: open is called once the connection is there, with an empty head, or close, with true, when
 * there will be none. Until open only close() of the socket works: the other methods throw.
 * Throws when the options are wrong, when a handler is missing and when the system has no socket left. There is no TLS
 * (node:tls has it), and nothing times out: for a limit, call close() from a timer.
 *
 *     uWS.connect({ address: '127.0.0.1', port: 7 }, {
 *       open: (socket) => socket.write('hello'),
 *       data: (socket, data) => socket.end(),
 *       drain: () => {}, end: () => {}, close: (socket, failed) => {},
 *     });
 */
export function connect(options: ConnectOptions, behavior: RawSocketBehavior) : RawSocket;

/** An argument of a Redis command: text, sent as UTF-8, a number, sent as its text, or bytes. */
export type RedisArgument = string | number | ArrayBuffer | ArrayBufferView;

/** What is sent as the text it converts to: hset() and its like do not take bytes as such. */
export type RedisText = string | number | boolean;

/** See RedisClient. */
export interface RedisOptions {
    /** How many milliseconds a connection may take, with its HELLO. 0 is no limit. 10000 by default. */
    connectionTimeout?: number;
    /** After how many milliseconds in which the server sent nothing the connection is closed, also while a command waits
     * for its reply. The client does not connect again by itself then. 0, the default, is never. */
    idleTimeout?: number;
    /** Whether a connection that breaks is opened again: after 50 ms, then 100, 200 and so on up to 2 s. true by default. */
    autoReconnect?: boolean;
    /** How many times in a row that is tried, before the commands that wait are rejected and onclose is called. 20 by default. */
    maxRetries?: number;
    /** Whether commands wait for the connection when there is none. If not they are rejected. true by default. */
    enableOfflineQueue?: boolean;
    /** Whether commands are sent together and without waiting for the replies to those before. true by default. */
    enableAutoPipelining?: boolean;
    /** TLS, which rediss:// has without this. The options are those of tls.connect() of Node.js; the certificate and the
     * name in it are verified unless they say otherwise. serverName is the name to verify, when it is not that of the URL. */
    tls?: boolean | RedisTLSOptions;
}

export interface RedisTLSOptions {
    serverName?: string;
    rejectUnauthorized?: boolean;
    ca?: string | ArrayBuffer | ArrayBufferView | Array<string | ArrayBuffer | ArrayBufferView>;
    cert?: string | ArrayBuffer | ArrayBufferView | Array<string | ArrayBuffer | ArrayBufferView>;
    key?: string | ArrayBuffer | ArrayBufferView | Array<string | ArrayBuffer | ArrayBufferView>;
    /** Any other option of tls.connect(), under Node.js */
    [option: string]: unknown;
}

/** What a command is rejected with: code is ERR_REDIS_SERVER_ERROR when the server answered with an error, which message is
 * then, ERR_REDIS_CONNECTION_CLOSED when the connection broke or is closed, and so on. */
export interface RedisError extends Error {
    name: 'RedisError';
    code: string;
}

export type RedisListener = (message: string, channel: string) => void;

type RedisWhen = 'NX' | 'XX' | 'GT' | 'LT';
type RedisSide = 'LEFT' | 'RIGHT';
type RedisCursor = [cursor: string, items: string[]];
type RedisScored = [member: string, score: number];

/** A client for Redis, Valkey and what else speaks their protocol RESP3 (Redis from version 6 on): that of Bun (Bun.RedisClient), with the
 * same methods, replies and errors, under Node.js as well. Under Bun it is Bun's own. See docs/redis.md.
 *
 * It connects with the first command, and again when the connection breaks. Commands that are sent already are rejected
 * then, since nobody knows whether they were carried out; those that were not wait for the new connection. After onclose
 * without a new connection every command is rejected until connect().
 *
 * A command is a method of its name, which resolves with the reply: a string, a number, null, an array, for a map an object
 * without a prototype. A command that has none is sent with send().
 *
 *     const client = new uWS.RedisClient('redis://localhost:6379');
 *     await client.set('greeting', 'hello');
 *     await client.get('greeting');
 */
export class RedisClient {
    /** url is redis://, rediss:// (TLS), redis+unix://, or the same with valkey, with the user, password and number of the
     * database in it as in redis://user:password@host:6379/2. Without one it is REDIS_URL or VALKEY_URL of the environment, or
     * localhost:6379. Throws for a URL or an option that is wrong. */
    constructor(url?: string, options?: RedisOptions);

    /** Whether commands go out at once. */
    readonly connected: boolean;
    /** How many bytes are held that are not sent or not read to the end. */
    readonly bufferedAmount: number;
    /** Called for every connection, also one after a break. */
    onconnect: ((this: RedisClient, client: RedisClient, hello: any) => void) | null | undefined;
    /** Called when the connection is closed for good: by close(), a timeout or a refusal, or when it could not be opened again. */
    onclose: ((this: RedisClient, error: Error) => void) | null | undefined;

    /** Connects now rather than with the first command, or again after onclose. Rejects when that fails for good. */
    connect(): Promise<void>;
    /** Closes the connection. The commands that wait are rejected. */
    close(): void;
    /** A new client with the same URL and options, connected when this one is. A client that has subscribed takes hardly
     * any other commands, so this is how to get one for them. */
    duplicate(): Promise<RedisClient>;
    /** Any command, with all its arguments: send('OBJECT', ['ENCODING', 'key']). */
    send(command: string, args: RedisArgument[]): Promise<any>;

    /** Subscribes to one channel or several. Resolves with the number of channels there is a listener for. A client that has
     * subscribed takes no other commands, but ping() and those of send(). */
    subscribe(channels: string | string[], listener: RedisListener): Promise<number>;
    /** Removes a listener, all of some channels, or all. */
    unsubscribe(channel: string, listener: RedisListener): Promise<void>;
    unsubscribe(channels?: string | string[]): Promise<void>;
    /** Resolves with how many have got the message. */
    publish(channel: string, message: string): Promise<number>;
    spublish(channel: RedisArgument, message: RedisArgument): Promise<number>;
    /** There is no listener for patterns and shards yet, in Bun either: these only send the command. */
    psubscribe(...patterns: RedisArgument[]): Promise<any>;
    punsubscribe(...patterns: RedisArgument[]): Promise<any>;
    pubsub(...args: RedisArgument[]): Promise<any>;

    get(key: RedisArgument): Promise<string | null>;
    /** As get, with the value as bytes. */
    getBuffer(key: RedisArgument): Promise<Uint8Array | null>;
    set(key: RedisArgument, value: RedisArgument): Promise<'OK'>;
    set(key: RedisArgument, value: RedisArgument, expiry: 'EX' | 'PX' | 'EXAT' | 'PXAT', time: number): Promise<'OK'>;
    set(key: RedisArgument, value: RedisArgument, option: 'NX' | 'XX'): Promise<'OK' | null>;
    set(key: RedisArgument, value: RedisArgument, option: 'KEEPTTL'): Promise<'OK'>;
    set(key: RedisArgument, value: RedisArgument, ...options: RedisArgument[]): Promise<string | null>;
    append(key: RedisArgument, value: RedisArgument): Promise<number>;
    decr(key: RedisArgument): Promise<number>;
    decrby(key: RedisArgument, decrement: RedisArgument): Promise<number>;
    getdel(key: RedisArgument): Promise<string | null>;
    getex(key: RedisArgument, ...options: RedisArgument[]): Promise<string | null>;
    getrange(key: RedisArgument, start: RedisArgument, end: RedisArgument): Promise<string>;
    getset(key: RedisArgument, value: RedisArgument): Promise<string | null>;
    incr(key: RedisArgument): Promise<number>;
    incrby(key: RedisArgument, increment: RedisArgument): Promise<number>;
    incrbyfloat(key: RedisArgument, increment: RedisArgument): Promise<string>;
    lcs(key1: RedisArgument, key2: RedisArgument, ...options: RedisArgument[]): Promise<any>;
    mget(...keys: RedisArgument[]): Promise<Array<string | null>>;
    mset(...keysAndValues: RedisArgument[]): Promise<'OK'>;
    msetnx(...keysAndValues: RedisArgument[]): Promise<number>;
    psetex(key: RedisArgument, milliseconds: RedisArgument, value: RedisArgument): Promise<'OK'>;
    setex(key: RedisArgument, seconds: RedisArgument, value: RedisArgument): Promise<'OK'>;
    setnx(key: RedisArgument, value: RedisArgument): Promise<number>;
    setrange(key: RedisArgument, offset: RedisArgument, value: RedisArgument): Promise<number>;
    strlen(key: RedisArgument): Promise<number>;
    substr(key: RedisArgument, start: RedisArgument, end: RedisArgument): Promise<string>;

    bitcount(key: RedisArgument): Promise<number>;
    bitfield(key: RedisArgument, ...operations: RedisArgument[]): Promise<Array<number | null>>;
    bitop(operation: string, destination: RedisArgument, ...keys: RedisArgument[]): Promise<number>;
    bitpos(key: RedisArgument, bit: 0 | 1, ...range: RedisArgument[]): Promise<number>;
    getbit(key: RedisArgument, offset: RedisArgument): Promise<number>;
    setbit(key: RedisArgument, offset: RedisArgument, value: RedisArgument): Promise<number>;

    copy(source: RedisArgument, destination: RedisArgument, ...options: RedisArgument[]): Promise<number>;
    del(...keys: RedisArgument[]): Promise<number>;
    dump(key: RedisArgument): Promise<string | null>;
    /** Of one key, as a boolean. */
    exists(key: RedisArgument): Promise<boolean>;
    /** seconds must be a whole number. */
    expire(key: RedisArgument, seconds: number): Promise<number>;
    expireat(key: RedisArgument, timestamp: RedisArgument): Promise<number>;
    expiretime(key: RedisArgument): Promise<number>;
    keys(pattern: RedisArgument): Promise<string[]>;
    object(subcommand: string, ...args: RedisArgument[]): Promise<any>;
    persist(key: RedisArgument): Promise<number>;
    pexpire(key: RedisArgument, milliseconds: RedisArgument): Promise<number>;
    pexpireat(key: RedisArgument, timestamp: RedisArgument): Promise<number>;
    pexpiretime(key: RedisArgument): Promise<number>;
    pttl(key: RedisArgument): Promise<number>;
    randomkey(): Promise<string | null>;
    rename(key: RedisArgument, newKey: RedisArgument): Promise<'OK'>;
    renamenx(key: RedisArgument, newKey: RedisArgument): Promise<number>;
    scan(cursor: string | number, ...options: RedisArgument[]): Promise<RedisCursor>;
    sort(key: RedisArgument, ...options: RedisArgument[]): Promise<Array<string | null> | number>;
    touch(...keys: RedisArgument[]): Promise<number>;
    ttl(key: RedisArgument): Promise<number>;
    type(key: RedisArgument): Promise<'none' | 'string' | 'list' | 'set' | 'zset' | 'hash' | 'stream'>;
    unlink(...keys: RedisArgument[]): Promise<number>;

    hdel(key: RedisArgument, field: RedisArgument, ...fields: RedisArgument[]): Promise<number>;
    hexists(key: RedisArgument, field: RedisArgument): Promise<boolean>;
    hexpire(key: RedisArgument, seconds: number, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hexpire(key: RedisArgument, seconds: number, when: RedisWhen, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hexpireat(key: RedisArgument, timestamp: number, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hexpireat(key: RedisArgument, timestamp: number, when: RedisWhen, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hexpiretime(key: RedisArgument, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hget(key: RedisArgument, field: RedisArgument): Promise<string | null>;
    /** An object without a prototype, empty when there is no such key. */
    hgetall(key: RedisArgument): Promise<Record<string, string>>;
    hgetdel(key: RedisArgument, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<Array<string | null>>;
    hgetex(key: RedisArgument, ...args: RedisArgument[]): Promise<Array<string | null>>;
    hincrby(key: RedisText, field: RedisText, increment: RedisText): Promise<number>;
    hincrbyfloat(key: RedisText, field: RedisText, increment: RedisText): Promise<string>;
    hkeys(key: RedisArgument): Promise<string[]>;
    hlen(key: RedisArgument): Promise<number>;
    hmget(key: RedisArgument, fields: RedisArgument[]): Promise<Array<string | null>>;
    hmget(key: RedisArgument, ...fields: RedisArgument[]): Promise<Array<string | null>>;
    hmset(key: RedisText, fields: Record<string, RedisText> | RedisText[]): Promise<'OK'>;
    hmset(key: RedisText, field: RedisText, value: RedisText, ...more: RedisText[]): Promise<'OK'>;
    hpersist(key: RedisArgument, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hpexpire(key: RedisArgument, milliseconds: number, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hpexpire(key: RedisArgument, milliseconds: number, when: RedisWhen, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hpexpireat(key: RedisArgument, timestamp: number, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hpexpireat(key: RedisArgument, timestamp: number, when: RedisWhen, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hpexpiretime(key: RedisArgument, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hpttl(key: RedisArgument, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hrandfield(key: RedisArgument): Promise<string | null>;
    hrandfield(key: RedisArgument, count: number): Promise<string[]>;
    hrandfield(key: RedisArgument, count: number, withValues: 'WITHVALUES'): Promise<Array<[field: string, value: string]>>;
    hscan(key: RedisArgument, cursor: string | number, ...options: RedisArgument[]): Promise<RedisCursor>;
    /** The fields and their values: an object, an array, or one after the other. */
    hset(key: RedisText, fields: Record<string, RedisText> | RedisText[]): Promise<number>;
    hset(key: RedisText, field: RedisText, value: RedisText, ...more: RedisText[]): Promise<number>;
    hsetex(key: RedisArgument, ...args: RedisArgument[]): Promise<number>;
    hsetnx(key: RedisArgument, field: RedisArgument, value: RedisArgument): Promise<boolean>;
    hstrlen(key: RedisArgument, field: RedisArgument): Promise<number>;
    httl(key: RedisArgument, fields: 'FIELDS', count: number, ...names: RedisArgument[]): Promise<number[]>;
    hvals(key: RedisArgument): Promise<string[]>;

    /** The last argument of the commands that block (those with a b) is how many seconds to wait, 0 for as long as it takes.
     * Meanwhile no other command of this client is answered. */
    blmove(source: RedisArgument, destination: RedisArgument, from: RedisSide, to: RedisSide, timeout: number): Promise<string | null>;
    blmpop(timeout: number, count: number, ...args: RedisArgument[]): Promise<[key: string, elements: string[]] | null>;
    blpop(...keysAndTimeout: RedisArgument[]): Promise<[key: string, element: string] | null>;
    brpop(...keysAndTimeout: RedisArgument[]): Promise<[key: string, element: string] | null>;
    brpoplpush(source: RedisArgument, destination: RedisArgument, timeout: RedisArgument): Promise<string | null>;
    lindex(key: RedisArgument, index: RedisArgument): Promise<string | null>;
    linsert(key: RedisArgument, position: 'BEFORE' | 'AFTER', pivot: RedisArgument, element: RedisArgument): Promise<number>;
    llen(key: RedisArgument): Promise<number>;
    lmove(source: RedisArgument, destination: RedisArgument, from: RedisSide, to: RedisSide): Promise<string | null>;
    lmpop(count: number, ...args: RedisArgument[]): Promise<[key: string, elements: string[]] | null>;
    lpop(key: RedisArgument): Promise<string | null>;
    lpop(key: RedisArgument, count: number): Promise<string[] | null>;
    lpos(key: RedisArgument, element: RedisArgument, ...options: RedisArgument[]): Promise<number | number[] | null>;
    lpush(key: RedisArgument, ...elements: RedisArgument[]): Promise<number>;
    lpushx(key: RedisArgument, ...elements: RedisArgument[]): Promise<number>;
    lrange(key: RedisArgument, start: RedisArgument, stop: RedisArgument): Promise<string[]>;
    lrem(key: RedisArgument, count: RedisArgument, element: RedisArgument): Promise<number>;
    lset(key: RedisArgument, index: RedisArgument, element: RedisArgument): Promise<'OK'>;
    ltrim(key: RedisArgument, start: RedisArgument, stop: RedisArgument): Promise<'OK'>;
    rpop(key: RedisArgument): Promise<string | null>;
    rpop(key: RedisArgument, count: number): Promise<string[] | null>;
    rpoplpush(source: RedisArgument, destination: RedisArgument): Promise<string | null>;
    rpush(key: RedisArgument, ...elements: RedisArgument[]): Promise<number>;
    rpushx(key: RedisArgument, ...elements: RedisArgument[]): Promise<number>;

    sadd(key: RedisArgument, ...members: RedisArgument[]): Promise<number>;
    scard(key: RedisArgument): Promise<number>;
    sdiff(...keys: RedisArgument[]): Promise<string[]>;
    sdiffstore(destination: RedisArgument, ...keys: RedisArgument[]): Promise<number>;
    sinter(...keys: RedisArgument[]): Promise<string[]>;
    sintercard(count: number, ...args: RedisArgument[]): Promise<number>;
    sinterstore(destination: RedisArgument, ...keys: RedisArgument[]): Promise<number>;
    sismember(key: RedisArgument, member: RedisArgument): Promise<boolean>;
    smembers(key: RedisArgument): Promise<string[]>;
    smismember(key: RedisArgument, ...members: RedisArgument[]): Promise<number[]>;
    smove(source: RedisArgument, destination: RedisArgument, member: RedisArgument): Promise<boolean>;
    spop(key: RedisArgument): Promise<string | null>;
    spop(key: RedisArgument, count: number): Promise<string[]>;
    srandmember(key: RedisArgument): Promise<string | null>;
    srandmember(key: RedisArgument, count: number): Promise<string[]>;
    srem(key: RedisArgument, ...members: RedisArgument[]): Promise<number>;
    sscan(key: RedisArgument, cursor: string | number, ...options: RedisArgument[]): Promise<RedisCursor>;
    sunion(...keys: RedisArgument[]): Promise<string[]>;
    sunionstore(destination: RedisArgument, ...keys: RedisArgument[]): Promise<number>;

    bzmpop(timeout: number, count: number, ...args: RedisArgument[]): Promise<[key: string, members: RedisScored[]] | null>;
    bzpopmax(...keysAndTimeout: RedisArgument[]): Promise<[key: string, member: string, score: number] | null>;
    bzpopmin(...keysAndTimeout: RedisArgument[]): Promise<[key: string, member: string, score: number] | null>;
    zadd(key: RedisArgument, ...args: RedisArgument[]): Promise<number>;
    zcard(key: RedisArgument): Promise<number>;
    zcount(key: RedisArgument, min: RedisArgument, max: RedisArgument): Promise<number>;
    zdiff(count: number, ...args: [...keys: RedisArgument[], withScores: 'WITHSCORES']): Promise<RedisScored[]>;
    zdiff(count: number, ...keys: RedisArgument[]): Promise<string[]>;
    zdiffstore(destination: RedisArgument, count: number, ...keys: RedisArgument[]): Promise<number>;
    zincrby(key: RedisArgument, increment: RedisArgument, member: RedisArgument): Promise<number>;
    zinter(count: number, ...args: [...args: RedisArgument[], withScores: 'WITHSCORES']): Promise<RedisScored[]>;
    zinter(count: number, ...args: RedisArgument[]): Promise<string[]>;
    zintercard(count: number, ...args: RedisArgument[]): Promise<number>;
    zinterstore(destination: RedisArgument, count: number, ...args: RedisArgument[]): Promise<number>;
    zlexcount(key: RedisArgument, min: RedisArgument, max: RedisArgument): Promise<number>;
    zmpop(count: number, ...args: RedisArgument[]): Promise<[key: string, members: RedisScored[]] | null>;
    zmscore(key: RedisArgument, ...members: RedisArgument[]): Promise<Array<number | null>>;
    zpopmax(key: RedisArgument): Promise<RedisScored | []>;
    zpopmax(key: RedisArgument, count: number): Promise<RedisScored[]>;
    zpopmin(key: RedisArgument): Promise<RedisScored | []>;
    zpopmin(key: RedisArgument, count: number): Promise<RedisScored[]>;
    zrandmember(key: RedisArgument): Promise<string | null>;
    zrandmember(key: RedisArgument, count: number): Promise<string[]>;
    zrandmember(key: RedisArgument, count: number, withScores: 'WITHSCORES'): Promise<RedisScored[]>;
    zrange(key: RedisArgument, start: RedisArgument, stop: RedisArgument, withScores: 'WITHSCORES'): Promise<RedisScored[]>;
    zrange(key: RedisArgument, start: RedisArgument, stop: RedisArgument, ...options: RedisArgument[]): Promise<string[]>;
    zrangebylex(key: RedisArgument, min: RedisArgument, max: RedisArgument, ...limit: RedisArgument[]): Promise<string[]>;
    zrangebyscore(key: RedisArgument, min: RedisArgument, max: RedisArgument, withScores: 'WITHSCORES', ...limit: RedisArgument[]): Promise<RedisScored[]>;
    zrangebyscore(key: RedisArgument, min: RedisArgument, max: RedisArgument, ...options: RedisArgument[]): Promise<string[]>;
    zrangestore(destination: RedisArgument, source: RedisArgument, start: RedisArgument, stop: RedisArgument, ...options: RedisArgument[]): Promise<number>;
    zrank(key: RedisArgument, member: RedisArgument): Promise<number | null>;
    zrank(key: RedisArgument, member: RedisArgument, withScore: 'WITHSCORE'): Promise<[rank: number, score: number] | null>;
    zrem(key: RedisArgument, member: RedisArgument, ...members: RedisArgument[]): Promise<number>;
    zremrangebylex(key: RedisArgument, min: RedisArgument, max: RedisArgument): Promise<number>;
    zremrangebyrank(key: RedisArgument, start: RedisArgument, stop: RedisArgument): Promise<number>;
    zremrangebyscore(key: RedisArgument, min: RedisArgument, max: RedisArgument): Promise<number>;
    zrevrange(key: RedisArgument, start: RedisArgument, stop: RedisArgument, withScores: 'WITHSCORES'): Promise<RedisScored[]>;
    zrevrange(key: RedisArgument, start: RedisArgument, stop: RedisArgument, ...options: RedisArgument[]): Promise<string[]>;
    zrevrangebylex(key: RedisArgument, max: RedisArgument, min: RedisArgument, ...limit: RedisArgument[]): Promise<string[]>;
    zrevrangebyscore(key: RedisArgument, max: RedisArgument, min: RedisArgument, withScores: 'WITHSCORES', ...limit: RedisArgument[]): Promise<RedisScored[]>;
    zrevrangebyscore(key: RedisArgument, max: RedisArgument, min: RedisArgument, ...options: RedisArgument[]): Promise<string[]>;
    zrevrank(key: RedisArgument, member: RedisArgument): Promise<number | null>;
    zrevrank(key: RedisArgument, member: RedisArgument, withScore: 'WITHSCORE'): Promise<[rank: number, score: number] | null>;
    zscan(key: RedisArgument, cursor: string | number, ...options: RedisArgument[]): Promise<RedisCursor>;
    zscore(key: RedisArgument, member: RedisArgument): Promise<number | null>;
    zunion(count: number, ...args: [...args: RedisArgument[], withScores: 'WITHSCORES']): Promise<RedisScored[]>;
    zunion(count: number, ...args: RedisArgument[]): Promise<string[]>;
    zunionstore(destination: RedisArgument, count: number, ...args: RedisArgument[]): Promise<number>;

    geoadd(key: RedisArgument, ...args: RedisArgument[]): Promise<number>;
    geodist(key: RedisArgument, member1: RedisArgument, member2: RedisArgument, ...unit: RedisArgument[]): Promise<string | null>;
    geohash(key: RedisArgument, ...members: RedisArgument[]): Promise<Array<string | null>>;
    geopos(key: RedisArgument, ...members: RedisArgument[]): Promise<Array<[longitude: number, latitude: number] | null>>;
    geosearch(key: RedisArgument, ...args: RedisArgument[]): Promise<any[]>;
    geosearchstore(destination: RedisArgument, source: RedisArgument, ...args: RedisArgument[]): Promise<number>;
    pfadd(key: RedisArgument, element: RedisArgument): Promise<number>;
    pfcount(...keys: RedisArgument[]): Promise<number>;
    pfmerge(destination: RedisArgument, ...sources: RedisArgument[]): Promise<'OK'>;

    xack(key: RedisArgument, group: RedisArgument, ...ids: RedisArgument[]): Promise<number>;
    xadd(key: RedisArgument, ...args: RedisArgument[]): Promise<string | null>;
    xautoclaim(key: RedisArgument, group: RedisArgument, consumer: RedisArgument, minIdleTime: number, start: RedisArgument, ...options: RedisArgument[]): Promise<any>;
    xclaim(key: RedisArgument, group: RedisArgument, consumer: RedisArgument, minIdleTime: number, id: RedisArgument, ...rest: RedisArgument[]): Promise<any>;
    xdel(key: RedisArgument, ...ids: RedisArgument[]): Promise<number>;
    xgroup(subcommand: string, ...args: RedisArgument[]): Promise<any>;
    xinfo(subcommand: string, ...args: RedisArgument[]): Promise<any>;
    xlen(key: RedisArgument): Promise<number>;
    xpending(key: RedisArgument, group: RedisArgument, ...args: RedisArgument[]): Promise<any>;
    xrange(key: RedisArgument, start: RedisArgument, end: RedisArgument, ...count: RedisArgument[]): Promise<Array<[id: string, fields: string[]]>>;
    xread(...args: RedisArgument[]): Promise<any>;
    xreadgroup(...args: RedisArgument[]): Promise<any>;
    xrevrange(key: RedisArgument, end: RedisArgument, start: RedisArgument, ...count: RedisArgument[]): Promise<Array<[id: string, fields: string[]]>>;
    xsetid(key: RedisArgument, id: RedisArgument, ...options: RedisArgument[]): Promise<'OK'>;
    xtrim(key: RedisArgument, strategy: string, ...args: RedisArgument[]): Promise<number>;

    eval(script: string, keyCount: number, ...keysAndArgs: RedisArgument[]): Promise<any>;
    evalsha(sha1: string, keyCount: number, ...keysAndArgs: RedisArgument[]): Promise<any>;
    fcall(name: string, keyCount: number, ...keysAndArgs: RedisArgument[]): Promise<any>;
    function(...args: RedisArgument[]): Promise<any>;
    script(...args: RedisArgument[]): Promise<any>;

    client(...args: RedisArgument[]): Promise<any>;
    command(...args: RedisArgument[]): Promise<any>;
    config(...args: RedisArgument[]): Promise<any>;
    dbsize(): Promise<number>;
    debug(...args: RedisArgument[]): Promise<any>;
    echo(message: RedisArgument): Promise<string>;
    flushall(...mode: RedisArgument[]): Promise<'OK'>;
    flushdb(...mode: RedisArgument[]): Promise<'OK'>;
    info(...sections: RedisArgument[]): Promise<string>;
    lastsave(): Promise<number>;
    ping(): Promise<'PONG'>;
    ping(message: RedisArgument): Promise<string>;
    /** Until the next connection: the number of the database belongs into the URL. */
    select(database: RedisArgument): Promise<'OK'>;
    time(): Promise<[seconds: string, microseconds: string]>;
    wait(replicas: RedisArgument, timeout: RedisArgument): Promise<number>;
}

/** The client of the environment: REDIS_URL or VALKEY_URL, or localhost:6379, read when it is used for the first time. */
export const redis: RedisClient;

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

/** Why a validator of json.compile returned false, in the format of Ajv. */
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
     * { multipleOf }, { limit }, { pattern }, { format }, { allowedValues }, { allowedValue }, { passingSchemas }, ...,
     * or {}. */
    params: Record<string, unknown>;
    /** The message of Ajv for the same failure, as "must be integer". */
    message: string;
    /** The name that propertyNames refused, where the failure is one of its schema. */
    propertyName?: string;
}

/** A validator made by json.compile. T is the type of the values that its schema takes. */
export interface JsonValidator<T = unknown> {
    /** Whether the input is JSON (as JSON.parse takes it) and its value is valid against the schema. */
    (input: JsonInput): boolean;
    /** null after a call that returned true. After one that returned false, the failure that Ajv stops at, the last of
     * the list it gives: one error. Of a validator with allErrors all of them, in the order of Ajv. With a key that
     * repeats, the last of the same name counts, as in JSON.parse. */
    errors: [JsonValidationError, ...JsonValidationError[]] | null;
    /**
     * The value of the input, as json.parse makes it, when it is valid against the schema; else undefined, which no JSON
     * text has for its value, with the reason in errors. A text that is not JSON throws nothing here: its error has the
     * keyword "json". Validates and makes the value of one reading of the text: take it for a body that is used once it
     * is found valid.
     *
     *     const user = isUser.parse(body);
     *     if (user === undefined) return res.writeStatus('400 Bad Request').end(isUser.errors[0].message);
     */
    parse(input: JsonInput): T | undefined;
}

/** The options of json.compile and of express.validate. */
export interface JsonCompileOptions {
    /** The validator does not stop at the first failure: errors has all of them, as Ajv gives them with allErrors. A text
     * that is refused takes longer then. A text has no more errors than bytes, and some 15,000: "maxSteps" is the last
     * where there would be more. Default false. */
    allErrors?: boolean;
    /** With allErrors, the most errors that are kept: past them the rest of the text is validated for the verdict
     * alone, as without allErrors, and errors ends with the last failure after them, if there was one. A whole number
     * from 1 on, or Infinity; anything else throws a RangeError. Default 1000. */
    maxErrors?: number;
    /** The formats that the schema may name though they are not known here, as { phone: true }: they are not checked. A
     * known one that is named here is not checked either. */
    formats?: { readonly [name: string]: true };
}

/**
 * The type of the values that a JSON Schema takes, from the type of the schema: what json.compile infers for a schema
 * written in the call. Elsewhere give it the type of a constant:
 *
 *     const userSchema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } as const;
 *     type User = FromJsonSchema<typeof userSchema>; // { name: string }
 *
 * It reads type (and nullable), const, enum, properties, required, additionalProperties, items, prefixItems, minItems
 * beside it, allOf, anyOf, oneOf, and $ref to "#", "#/$defs/name" and "#/definitions/name". Every value that the schema
 * takes is of the type; not the reverse, as the other keywords (minimum, pattern, not, if, ...) narrow it no further. It
 * is unknown where a schema has no type: { properties: ... } alone takes a number too.
 */
export type FromJsonSchema<Schema> = JsonOf<Schema, Schema, []>;

/**
 * JSON where the bytes are, before any of it is a JavaScript value: stage 1 of simdjson (SIMD, its kernel chosen for
 * the processor at run time) and the rules of JSON.parse. Under Bun, which does not load the addon, the same functions
 * are in JavaScript, built on JSON.parse, with the same results. parse makes that value; the others only what they
 * return.
 *
 * Where it pays and where not, with the numbers: benchmark/optimizations/json.md.
 */
export interface Json {
    /**
     * The value of the text, exactly as JSON.parse makes it, or its SyntaxError. Under Node.js (22 to 26) the value of
     * bytes is made from where they are, 1.1 to 3.1 times as fast as by JSON.parse(buf.toString()): most for objects
     * whose keys come again from text to text, as in the bodies of an API, and least for arrays of numbers. Where
     * JSON.parse is sooner done (strings that are not of objects, most texts past 2 MB, objects whose keys are numbers),
     * it is JSON.parse. Bytes that are not UTF-8 throw a SyntaxError. A lone surrogate in a string stays one.
     *
     *     const { name, tags } = uWS.json.parse(body);
     */
    parse(input: JsonInput): unknown;

    /**
     * Whether JSON.parse takes the text, without making its value. Under Node.js (22 to 26), 1.5 to 10.8 times as fast
     * as JSON.parse(buf.toString()), least on texts that are mostly numbers.
     *
     *     if (!uWS.json.validate(body)) return res.writeStatus('400 Bad Request').end();
     */
    validate(input: JsonInput): boolean;

    /**
     * Compiles a JSON Schema (draft 2020-12) to a validator of JSON texts: it validates the value of the text where its
     * bytes are, with the verdict and the first error of Ajv with ownProperties. Under Node.js (22 to 26) it is 1.3 to
     * 6.3 times as fast as JSON.parse and an Ajv validator. Call it where the verdict is all you need of the text (a
     * request that fails costs no value); when you need the value too, its parse() gives both, 1.1 to 3.8 times as fast
     * as JSON.parse and an Ajv validator, but for arrays of numbers, where it takes up to 1.1 times as long on Node.js
     * 24 and 26. Under Bun it is JavaScript on JSON.parse and mostly slower than Ajv: it is there for the same results
     * on both engines.
     *
     * It takes what z.toJSONSchema() (Zod) and TypeBox write, and the schemas of OpenAPI documents. The keywords: type,
     * enum, const; minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf; minLength and maxLength (in code
     * points), pattern, format; items, prefixItems, minItems, maxItems, contains, minContains, maxContains,
     * uniqueItems, unevaluatedItems; properties, required, additionalProperties, patternProperties, propertyNames,
     * minProperties, maxProperties, dependentRequired, dependentSchemas, unevaluatedProperties; allOf, anyOf, oneOf,
     * not, if/then/else; $ref to "#..." or to the $id of a schema in the same document, relative to the $id around it,
     * $defs, definitions; $schema of 2020-12; nullable beside a type; and the annotations, with those of OpenAPI and any
     * x-... . Any other keyword ($anchor, $dynamicRef, dependencies, an array of items, ...), a $ref that leads to
     * nothing or loops without a value in between, and a property named "__proto__" throw an Error here, never a wrong
     * verdict later. A schema that is not an object or a boolean throws a TypeError.
     *
     * format is checked, with the verdicts of ajv-formats: date-time, date, time, duration, email, hostname, ipv4,
     * ipv6, uri, uri-reference, uri-template, uuid, json-pointer, regex, byte, int32, int64 (float, double, password
     * and binary say nothing about a value). One that is not known throws, but where the option formats names it, or
     * where the schema has a pattern beside it.
     *
     * A pattern has the verdict of new RegExp(pattern, 'u'). Most are decided on the bytes, with a step per character,
     * so no text takes long. One with \p{...}, \b, a backreference, a lookbehind or a lookahead that is not at its
     * start, and one that would need too large a table, is the engine's: it needs a string of each value, and as in any
     * JavaScript a text may be made to take it very long, if the pattern backtracks. Under Bun, and where express.validate
     * checks a req.body that was read or set before, that is so of every pattern.
     *
     *     const isUser = uWS.json.compile({ type: 'object', required: ['email'], properties: { email: { type: 'string', format: 'email' } } });
     *     if (!isUser(body)) res.writeStatus('400 Bad Request').end(isUser.errors[0].message);
     *
     * The validator has the type of the values its schema takes, FromJsonSchema, where the schema is written in the call.
     */
    compile<const Schema extends object | boolean>(schema: Schema, options?: JsonCompileOptions): JsonValidator<FromJsonSchema<Schema>>;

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

/** Returns the entity tag Express (the etag package) gives a body: "<length in hex>-<SHA-1 in base64 without
 * padding>" in quotes, with W/ before it when weak. A string is hashed as the UTF-8 that end() sends of it. With fast
 * the hash is the one of fastETag() instead. */
export function etag(entity: RecognizedString, weak?: boolean, fast?: boolean) : string;

/** Returns the HMAC-SHA256 of the data in base64 without padding (43 characters): the signature that cookie-signature
 * gives a value and res.cookie() a signed cookie. Strings are taken as UTF-8. Takes a fraction of the time of
 * crypto.createHmac() for data as short as a cookie. */
export function hmac(data: RecognizedString, key: RecognizedString) : string;

/** Default dynamic ETag function of this package. On Node with the addon and on Bun,
 * returns W/"<length in hex>-<XXH64 in 16 hex digits>". Without the addon it uses weak SHA-1.
 * XXH64 is non-cryptographic. Use it only for cache validation of server-generated content.
 * Use app.set('etag', 'weak') for the upstream Express validator. Use app.enable('x-powered-by')
 * to restore the upstream identification header, which this package omits by default. */
export function fastETag(body: RecognizedString, encoding?: string) : string;

/** Returns the headers in a string that req.getJoinedHeadersWithCapitals() gave as an object, { key0: value0, key1: value1,
 * ... } in the order they came, as req.headers of Node.js has them. For whoever keeps that string and makes the object when
 * it is asked for: in one go, from a template kept for each list of keys, which the requests of a client have in common.
 * Returns undefined, and leaves it to the caller, where the object of Node.js is another one than this, or its keys are
 * not worth a template: for a key that comes twice, set-cookie, __proto__, a key that begins with a digit or has more
 * than 47 characters, no key at all or more than 64, and once 128 lists of keys or some 70 names of an application's own
 * have their place. Not there on Bun. */
export function getHeadersObject(joined: string) : { [key: string]: string } | undefined;

/** The error readFile() calls back with: the one the engine's fs gives for the step that failed ("stat", "open" or
 * "read"), message, errno, code, syscall and path as fs has them. */
export interface ReadFileError extends Error {
    errno: number;
    code: string;
    syscall: string;
    path: string;
}

/** Stats a file and, when it is a regular file of at most maxSize bytes, reads it: one trip to libuv's thread pool,
 * which stats, opens, stats what it opened, reads and closes, and one callback on the loop, in the async context of
 * the call (AsyncLocalStorage). fs.stat() and fs.readFile() take a trip for each of these steps. On Linux 5.12 and later
 * what the kernel has in memory takes none: the stat, that there is no such file (on a disk, where that path was asked for
 * before), and the bytes of up to 64 kB where the file system reads without waiting (ext4, XFS, Btrfs, F2FS, but not
 * overlayfs, tmpfs, ZFS). The callback always comes in a later turn of the loop. It gets:
 *  - error: null, or the error of the step that failed. A stat that fails gives neither data nor stat; a file that
 *    cannot be opened or read gives its stat all the same.
 *  - data: the bytes, when the file was read: as many as its stat says, fewer when it was cut short meanwhile. Else
 *    undefined: larger than maxSize, or not a regular file (a directory, a FIFO or a device is never read: one the stat
 *    finds is not opened, and the open does not block, so one put at the path after the stat is closed at once).
 *  - stat: when the stat succeeded, an Array of the numbers of fs.Stats in this order: dev, mode, nlink, uid, gid, rdev,
 *    blksize, ino, size, blocks, atimeMs, mtimeMs, ctimeMs, birthtimeMs, then the nanoseconds of the four times within
 *    their second. Of a file that was opened, the stat of what was opened (another file may have replaced it at the path
 *    meanwhile), taken before the read.
 * With missing, that is called in the place of the callback, with nothing, when there is nothing at the path (the stat
 * gives ENOENT): for a caller that goes on then whatever the error says, which takes longer to make than the stat.
 * maxSize is a number of bytes, 0 or more; Infinity reads a file of any size, all of it in memory. No descriptor is
 * left open, whatever happens; reads in flight when the process or worker ends call back no more. Throws a TypeError
 * when the path is not a string or has a null byte, maxSize is not such a number, or the callback or missing is not a
 * function.
 * With forms, suffixes such as ['.br', '.gz'] best first, a regular file at the path makes the same call look for the
 * files path + suffix: the first that is a regular file takes the place of the path (the data, the stat and the error
 * are its own), and the callback gets two more arguments, the index of that suffix (-1 for none) and the stat of the
 * path when one did. A suffix must not be empty nor have a slash or a null byte (a TypeError).
 * Under Bun the same steps are those of its fs, a trip each, and the nanoseconds are taken from the milliseconds.
 *
 *     uWS.readFile(file, 64 * 1024, (error, data, stat) => {
 *         if (aborted) return;
 *         res.cork(() => data ? res.writeHeader('Last-Modified', new Date(stat[11]).toUTCString()).end(data) : ...);
 *     });
 */
export function readFile(path: string, maxSize: number, callback: (error: ReadFileError | null, data: ArrayBuffer | undefined, stat: number[] | undefined, form?: number, pathStat?: number[]) => void, missing?: () => void, forms?: string[]) : void;

/** A file of a form, as readForm() has it. */
export interface FormFile {
    /** The name of the field. */
    name: string;
    /** The name of the file, without a path. The client chooses it: do not use it in a path as it is. */
    filename: string;
    /** Its Content-Type, "text/plain" when the client says none. */
    type: string;
    /** Its size in bytes, when all of it has come: 0 before. */
    size: number;
    /** Where it is, when file() gave a path. */
    path?: string;
}

/** What takes a file of a form: the path of the file to write, a function that is given its bytes, or nothing, which
 * leaves it out. */
export type FormFileReceiver = string | ((piece: BodyBuffer, isLast: boolean) => void | PromiseLike<void>) | void | undefined | null;

/** Why readForm() could not read a form. code is one of
 *  - ABORTED: the client left. The response is gone, as after onAborted. It comes also when all of the form had come, or
 *    something else was wrong with it (the cause) before the client left, and under Bun for a form of more than 1 MiB when you
 *    ended the response before it had come, as Bun does not read the rest;
 *  - MALFORMED_FORM: the body is no form, or not a whole one (400);
 *  - LIMIT_FIELD_VALUE, LIMIT_FIELD_COUNT, LIMIT_FILE_SIZE, LIMIT_FILE_COUNT, LIMIT_PART_COUNT: a limit was passed (413);
 * or that of a file that could not be written, as fs has it (ENOENT, ENOSPC). What field(), file() or a receiver threw or
 * rejected with comes as it is. */
export interface FormError extends Error {
    code: string;
    /** The name of the field that passed a limit. */
    field?: string;
    /** With ABORTED: the error there was before the client left. */
    cause?: unknown;
    /** When files that had come before the error could not be removed: why. */
    storageErrors?: Error[];
}

export interface FormOptions {
    /** Infinity is no limit. */
    limits?: {
        /** The most bytes of the value of a field. Default 1 MiB. */
        fieldSize?: number | undefined;
        /** The most fields that are no files. Default Infinity. */
        fields?: number | undefined;
        /** The most bytes of a file. Default Infinity. */
        fileSize?: number | undefined;
        /** The most files. Default Infinity. */
        files?: number | undefined;
        /** The most fields and files together. Default Infinity. */
        parts?: number | undefined;
    } | undefined;
    /** Called for each field that is no file, in the order of the form. */
    field?(name: string, value: string): void;
    /** Called when a file begins: returns who takes it, or a promise of that. Meanwhile no more of the body is read than 64 kB
     * and what was on its way. */
    file?(file: FormFile): FormFileReceiver | PromiseLike<FormFileReceiver>;
}

/** Reads a form with files (multipart/form-data) while it arrives, of any size in the same memory: nothing is kept of the
 * body but what waits for the disk or for a receiver, about 1 MB of the file that is being read and 1 MB of all those before
 * it, and while that is behind, the connection is not read. contentType is the Content-Type of the request. Call it in the
 * handler of the request, before anything asynchronous, as onData.
 *
 * A file goes to the path that file() returned for it, written over what is there, without a call into JavaScript per piece.
 * Or a function takes it: called with each piece, a Buffer of its own, and once more with isLast and an empty one when all of
 * the file has come. A file that is cut off, by a limit, another error or the client, has no such last call. When the
 * function returns a promise, the next call waits for it; when it throws, or the promise is rejected, there is none.
 *
 * callback is called once, whatever happens, when all files are closed: with null and the files that were taken, or with an
 * error, and then the files written are removed. The rest of the body is dropped after an error, so respond at once. As a
 * client that leaves is an error too (ABORTED), there need not be an onAborted handler; one that is attached is called
 * before. From the callback on there is nobody to tell: attach one if you respond later than that. Names are taken as UTF-8,
 * and values too where the part names no charset.
 *
 * Not for the responses of H3App. Under Bun each piece goes through JavaScript.
 *
 *     app.post('/photos', (res, req) => {
 *         uWS.readForm(res, req.getHeader('content-type'), {
 *             limits: { fileSize: 100 * 1024 * 1024, files: 10 },
 *             file: (file) => file.type === 'image/jpeg' ? path.join('photos', `${crypto.randomUUID()}.jpg`) : undefined,
 *         }, (error, files) => {
 *             if (error?.code === 'ABORTED') return;
 *             res.cork(() => error ? res.writeStatus('400 Bad Request').end(error.message) : res.end(JSON.stringify(files)));
 *         });
 *     });
 */
export function readForm(res: HttpResponse, contentType: string, options: FormOptions, callback: (error: FormError | null, files: FormFile[] | undefined) => void) : void;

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

/* ---- PostgreSQL and SQLite ----
 * SQL and sql are those of Bun (https://bun.sh/docs/api/sql): under Bun its own, under Node.js a client of this package with
 * the same behaviour, for PostgreSQL and SQLite. See docs/sql.md. */

/**
 * A client for PostgreSQL, with a pool of connections, or for an SQLite database: the API of Bun.SQL. A query is a
 * template, and a value in it is a parameter of the query, never a part of its text.
 *
 *     const sql = new SQL('postgres://user:password@localhost:5432/database', { max: 20 });
 *     const users = await sql`SELECT id, name FROM users WHERE age > ${18}`;
 *     await sql`INSERT INTO users ${sql({ name: 'Ada', age: 36 })}`;
 *     await sql.close();
 *
 * Nothing is dialed before the first query; an SQLite database is opened at once. The call without new does the same.
 */
export const SQL: {
    new (options?: SQL.Options | SQL.SQLiteOptions): SQL;
    /** `address`: postgres://user:password@host:port/database?sslmode=verify-full, or an SQLite database: sqlite://app.db,
     * file:app.db, :memory:, with ?mode=ro, rw or rwc. The options win over it. */
    new (address: string | GlobalURL, options?: SQL.Options | SQL.SQLiteOptions): SQL;
    (options?: SQL.Options | SQL.SQLiteOptions): SQL;
    (address: string | GlobalURL, options?: SQL.Options | SQL.SQLiteOptions): SQL;
    /** What every error of a database is an instance of. */
    SQLError: new (message: string) => SQL.SQLError;
    PostgresError: new (message: string, options: { code: string; [field: string]: string | undefined }) => SQL.PostgresError;
    SQLiteError: new (message: string, options: { code: string; errno: number; byteOffset?: number | undefined }) => SQL.SQLiteError;
    /** For `transform`: rename between snake_case in the database and the named case in JavaScript. */
    camel: SQL.Transform;
    pascal: SQL.Transform;
    kebab: SQL.Transform;
    toCamel: SQL.NameTransform;
    toPascal: SQL.NameTransform;
    toKebab: SQL.NameTransform;
    fromCamel: SQL.NameTransform;
    fromPascal: SQL.NameTransform;
    fromKebab: SQL.NameTransform;
};
export interface SQL extends SQL.Queries {
    /** Resolves with the client once a connection is open. */
    connect(): Promise<SQL>;
    /** Sends now what would be sent at the end of this turn of the event loop. */
    flush(): void;
    /**
     * Runs the callback in a transaction, on a connection for itself: COMMIT when it resolves, ROLLBACK when it throws or
     * rejects. Resolves with what the callback gave; an array of queries is awaited. SQLite has one connection: one
     * transaction runs at a time, and a query of the client that runs meanwhile is a part of it.
     *
     *     const [user] = await sql.begin(async (tx) => {
     *         const [user] = await tx`INSERT INTO users ${tx({ name })} RETURNING *`;
     *         await tx`INSERT INTO accounts ${tx({ user_id: user.id })}`;
     *         return [user];
     *     });
     */
    begin<T>(callback: (tx: SQL.Transaction) => T | PromiseLike<T>): Promise<SQL.Settled<T>>;
    /** `options` follow BEGIN: 'read only', 'isolation level serializable'; of SQLite 'deferred', 'immediate' or 'exclusive'. */
    begin<T>(options: string, callback: (tx: SQL.Transaction) => T | PromiseLike<T>): Promise<SQL.Settled<T>>;
    transaction: SQL['begin'];
    /** A transaction that ends with PREPARE TRANSACTION, for commitDistributed() or rollbackDistributed() later. Not of SQLite. */
    beginDistributed<T>(name: string, callback: (tx: SQL.Transaction) => T | PromiseLike<T>): Promise<SQL.Settled<T>>;
    distributed: SQL['beginDistributed'];
    /** Refuses new queries and resolves when those that run or wait are done. With a `timeout`, in seconds, what is left
     * then fails; 0 waits for nothing. SQLite closes at once. */
    close(options?: { timeout?: number }): Promise<void>;
    end: SQL['close'];
}
export namespace SQL {
    interface Options {
        /** The address, in place of the first argument. */
        url?: string | GlobalURL | undefined;
        adapter?: 'postgres' | undefined;
        /** PGHOST, or localhost. One that starts with / is the directory of a unix socket. */
        hostname?: string | undefined;
        host?: string | undefined;
        /** PGPORT, or 5432. */
        port?: number | string | undefined;
        username?: string | undefined;
        user?: string | undefined;
        /** A function is called for each connection, for passwords that expire. */
        password?: string | (() => string | Promise<string>) | undefined;
        pass?: Options['password'];
        database?: string | undefined;
        db?: string | undefined;
        /** The path of a unix socket, or its directory. */
        path?: string | undefined;
        /** true and 'require' encrypt without verifying the server; 'verify-full', or the options of tls.connect() with a
         * `ca`, verify it. */
        tls?: boolean | 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full' | TLSOptions | undefined;
        ssl?: Options['tls'];
        /** How a login with SCRAM-SHA-256 is bound to the TLS connection. 'disable' by default. */
        channelBinding?: 'disable' | 'prefer' | 'require' | undefined;
        /** The most connections. 10 by default. */
        max?: number | undefined;
        /** Seconds after which a connection without work closes. 0, the default: never. */
        idleTimeout?: number | undefined;
        /** Seconds after which a connection closes when its work is done. 0, the default: never. */
        maxLifetime?: number | undefined;
        /** Seconds for opening a connection. 30 by default, 0: no limit. */
        connectionTimeout?: number | undefined;
        /** false: no named prepared statements, for a pooler such as PgBouncer in transaction mode. */
        prepare?: boolean | undefined;
        /** true: int8 is a bigint. By default it is a string. */
        bigint?: boolean | undefined;
        /** Parameters of the session: { application_name: 'api', statement_timeout: 5000 }. */
        connection?: { [parameter: string]: string | number | boolean } | undefined;
        /** Renames columns, as SQL.camel does, and says what undefined stands for. */
        transform?: Transform | undefined;
        /** A connection was opened. */
        onconnect?: ((error: Error | null) => void) | undefined;
        /** A connection was closed, or could not be opened: `error` is why. */
        onclose?: ((error: Error | null) => void) | undefined;
    }
    /** An SQLite database. Under Node.js it needs the package @nanoexpress/sqlite. */
    interface SQLiteOptions {
        adapter?: 'sqlite' | undefined;
        /** The file, or ':memory:', the default. Without `adapter` a filename alone is SQLite too. */
        filename?: string | undefined;
        /** An address of SQLite, in place of the first argument. */
        url?: string | GlobalURL | undefined;
        readonly?: boolean | undefined;
        /** false: refuse a file that does not exist. true by default. */
        create?: boolean | undefined;
        /** false is readonly: true. */
        readwrite?: boolean | undefined;
        /** Integers, and lastInsertRowid, as bigint. `bigint` is the same. */
        safeIntegers?: boolean | undefined;
        bigint?: boolean | undefined;
        /** Named parameters of sql.unsafe() without their $, : or @. */
        strict?: boolean | undefined;
        /** Renames columns, as SQL.camel does, and says what undefined stands for. */
        transform?: Transform | undefined;
        /** Called once the database is open, or could not be opened: `error` is why, and every query fails with it. */
        onconnect?: ((error: Error | null) => void) | undefined;
        /** Called by close(). */
        onclose?: ((error: Error | null) => void) | undefined;
    }
    /** Besides these, the options of tls.connect() of Node.js. */
    interface TLSOptions {
        ca?: unknown;
        cert?: unknown;
        key?: unknown;
        caFile?: string | undefined;
        certFile?: string | undefined;
        keyFile?: string | undefined;
        passphrase?: string | undefined;
        /** The name that the certificate is to be for, where it is not `hostname`. */
        serverName?: string | undefined;
        rejectUnauthorized?: boolean | undefined;
        checkServerIdentity?: ((hostname: string, certificate: any) => Error | undefined) | undefined;
        [option: string]: unknown;
    }
    type NameTransform = ((name: string) => string) & { column: { from?: (name: string) => string; to?: (name: string) => string } };
    interface Transform {
        /** What goes to the server for a value that is undefined. Without it, NULL in a template, and in sql(object) the column
         * is left out. */
        undefined?: unknown;
        /** `from` renames the columns of results, `to` the names in sql(...). One function is `from`. */
        column?: ((name: string) => string) | { from?: ((name: string) => string) | undefined; to?: ((name: string) => string) | undefined } | undefined;
    }

    /** The rows of a result, an array, with what the server said of them. */
    type Result<Rows = any[]> = Rows & ResultInfo;
    interface ResultInfo {
        /** Rows returned, or rows written. */
        count: number;
        /** "SELECT", "INSERT", ... */
        command: string | null;
        affectedRows: number | null;
        /** SQLite: the rowid of the last row inserted, a bigint with safeIntegers. null for PostgreSQL and for a query that
         * only reads. */
        lastInsertRowid: number | bigint | null;
        readonly columns: Column[] | null;
        readonly statement: { string: string; types: number[]; columns: Column[] } | null;
    }
    /** `type` is the OID of the type, `table` the one of the table, `number` the place of the column in it: 0 for none. */
    interface Column {
        name: string;
        type: number;
        table: number;
        number: number;
    }

    /** A query: a promise of its result, which is sent when somebody waits for it. Inside another template it is a part of
     * that query instead. */
    interface Query<T = Result> extends Promise<T> {
        /** It runs. */
        readonly active: boolean;
        readonly cancelled: boolean;
        /** Takes it back, or asks the server to stop it. It rejects. */
        cancel(): this;
        /** Sends it without waiting for it. */
        execute(): this;
        run(): Promise<this>;
        /** Rows as arrays of values in place of objects. */
        values(): Query<Result<any[][]>>;
        /** Rows as arrays of the bytes that the server sent. Of SQLite: those of each value as SQLite has it. */
        raw(): Query<Result<(BodyBuffer | null)[][]>>;
        /** The simple protocol: several statements, and no parameters. The result of several is an array of results. */
        simple(): this;
        /** The data of COPY ... TO STDOUT. This and writable() are of PostgreSQL only. */
        readable(): GlobalReadableStream;
        /** Takes the data of COPY ... FROM STDIN: strings or bytes. The rows are in when its close() resolves. */
        writable(): GlobalWritableStream;
    }
    /** What sql(object) and sql(array) give, for a template only. */
    interface Helper {
        readonly value: unknown;
        readonly columns: (string | number)[];
    }
    interface ArrayParameter {
        readonly serializedValues: unknown;
        readonly arrayType: string | undefined;
    }

    /** What a client, a reservation, a transaction and a savepoint have in common. */
    interface Queries extends AsyncDisposal {
        /** A query. Each value is a parameter, but for what the other calls of sql give, and other queries. `Rows` is what it
         * resolves with: sql<User[]>`SELECT * FROM users`. */
        <Rows = any[]>(strings: TemplateStringsArray, ...values: unknown[]): Query<Result<Rows>>;
        /** A name, quoted: sql`SELECT * FROM ${sql('users')}`. "a.b" is a name in a schema. */
        (name: string): Query<never>;
        /**
         * In INSERT the columns and values, in UPDATE the assignments, of all its keys or those named; behind IN a list, of
         * the values of an array or of one key of its objects.
         *
         *     sql`INSERT INTO users ${sql(users, 'name', 'email')}`
         *     sql`UPDATE users SET ${sql({ name })} WHERE id = ${id}`
         *     sql`SELECT * FROM users WHERE id IN ${sql([1, 2, 3])}`
         */
        <T extends object>(rows: T, ...columns: (string | number)[]): Helper;
        /** A query whose text is the string as it is: never put input in it. With values, $1 is the first; without, it can be
         * several statements. SQLite takes ? and $1, values for the first statement only, and an object of named ones:
         * sql.unsafe('SELECT $id', { $id: 1 }). Its result is that of the first statement. */
        unsafe<Rows = any[]>(text: string, values?: unknown[] | Record<string, unknown>): Query<Result<Rows>>;
        /** The same of the text of a file. */
        file<Rows = any[]>(path: string, values?: unknown[] | Record<string, unknown>): Query<Result<Rows>>;
        /** An array as one parameter, cast to type[]: sql`... = ANY(${sql.array(ids, 'int')})`. SQLite throws. */
        array(values: readonly unknown[] | ArrayBufferView, type?: string | number): ArrayParameter;
        /** A value as one parameter, its JSON text. SQLite gives that text. */
        json(value: unknown): { readonly value: unknown };
        /** A connection that nobody else gets, until release(). Aborting the signal ends the wait for it. SQLite rejects. */
        reserve(options?: { signal?: GlobalAbortSignal | undefined }): Promise<Reserved>;
        /** LISTEN, on a connection of its own, which is opened again when it is lost. `onlisten` is called each time the server
         * listens: what was notified before is missed. listen() and notify() of SQLite reject. */
        listen(channel: string, onnotify: (payload: string) => void, onlisten?: () => void): Promise<Subscription>;
        /** Sent whether it is awaited or not. */
        notify(channel: string, payload?: string): Query;
        commitDistributed(name: string): Promise<Result>;
        rollbackDistributed(name: string): Promise<Result>;
        /** The options as they are used, with the address and the environment in them. The password too. */
        readonly options: any;
    }
    interface Reserved extends Queries, Disposal {
        connect(): Promise<Reserved>;
        flush(): void;
        begin: SQL['begin'];
        transaction: SQL['begin'];
        beginDistributed: SQL['beginDistributed'];
        distributed: SQL['beginDistributed'];
        /** Gives the connection back to the pool. */
        release(): Promise<void>;
        /** Closes the connection. */
        close: SQL['close'];
        end: SQL['close'];
    }
    interface Transaction extends Queries {
        connect(): Promise<Transaction>;
        flush(): void;
        /** A part that can fail by itself: what it did is undone when the callback throws. */
        savepoint<T>(callback: (tx: Transaction) => T | PromiseLike<T>): Promise<Settled<T>>;
        savepoint<T>(name: string, callback: (tx: Transaction) => T | PromiseLike<T>): Promise<Settled<T>>;
        /** Rolls the transaction back. */
        close: SQL['close'];
        end: SQL['close'];
    }
    interface Subscription extends AsyncDisposal {
        readonly channel: string;
        unlisten(): Promise<void>;
    }
    /** What begin() resolves with: an array that the callback gives has its queries awaited. */
    type Settled<T> = T extends Query<infer R> ? R : T extends ResultInfo ? T
        : T extends readonly any[] ? { -readonly [K in keyof T]: T[K] extends PromiseLike<infer R> ? R : T[K] } : T;

    interface SQLError extends Error {}
    /** An error of the server, with its fields, or of the client: then `code` is ERR_POSTGRES_ and a name, as
     * ERR_POSTGRES_CONNECTION_CLOSED, and `errno` is undefined. */
    interface PostgresError extends SQLError {
        /** ERR_POSTGRES_SERVER_ERROR, or ERR_POSTGRES_SYNTAX_ERROR, for one of the server. */
        code: string;
        /** The SQLSTATE: '23505' for a unique_violation. */
        errno?: string;
        detail?: string;
        hint?: string;
        severity?: string;
        position?: string;
        internalPosition?: string;
        internalQuery?: string;
        where?: string;
        schema?: string;
        table?: string;
        column?: string;
        dataType?: string;
        constraint?: string;
        file?: string;
        line?: string;
        routine?: string;
    }
    /** An error of SQLite, or of the client: then `code` is ERR_SQLITE_ and a name, as ERR_SQLITE_CONNECTION_CLOSED, and
     * `errno` is 0. */
    interface SQLiteError extends SQLError {
        /** SQLITE_CONSTRAINT_UNIQUE, SQLITE_ERROR, ... */
        code: string;
        /** The extended result code of SQLite: 2067 for SQLITE_CONSTRAINT_UNIQUE. */
        errno: number;
        /** Where in the text of the query, in bytes, the error is; -1 where SQLite does not say. */
        byteOffset?: number;
    }
}
/** The client of the environment: DATABASE_URL (or POSTGRES_URL, PGURL, ..., SQLITE_URL), else PGHOST, PGPORT, PGUSER,
 * PGPASSWORD and PGDATABASE. Made when it is first used. */
export const sql: SQL;

/**
 * Environment variables recognized by uWebSockets.js.
 *
 * These can be set in the process environment before starting the server.
 */
export namespace EnvironmentVariables {
    /** Maximum size in bytes of the head of an HTTP request: the request line and the headers, all bytes of them. A
     * larger one is answered with 431 and the connection closed. A connection holds no more than this of a head that
     * is still coming in. This is a runtime env variable. Default: 16384, which is that of Node.js (--max-http-header-size,
     * which counts only the URL and the names and values of the headers). */
    const UWS_HTTP_MAX_HEADERS_SIZE: string | undefined;
    /** Maximum number of HTTP request headers. A request with more is answered with 431 and the connection closed. This is
     * a compile-time define, not a runtime env variable. Default: 1000, which is what Node.js takes (its
     * server.maxHeadersCount of 2000 counts names and values). */
    const UWS_HTTP_MAX_HEADERS_COUNT: string | undefined;
}

/** SQLite with the API of `bun:sqlite`: on Bun that module itself, on Node.js the package `@nanoexpress/sqlite`, which is
 * installed beside this one. It is loaded when it is first read, and without the package that throws. */
// @ts-ignore: an error where that package is not installed; then this is any
export const sqlite: typeof import('@nanoexpress/sqlite');

/* ---- Express ----
 * The package is Express 5 as well: express() makes an application, which app.listen() serves on uWS, and the
 * exports of Express are next to those of uWS. The declarations are those of @types/express 5, by the same names
 * (express.Request, express.RequestHandler, ...; the types handlers and express() have are in express.core, as
 * @types/express has them in express-serve-static-core), so that code written for express and @types/express
 * compiles unchanged. Where the runtime differs, they follow the runtime: what @types/express declares that
 * Express 5 or this layer does not have is left out (req.accepted, res.charset, app._router, ...), and where the
 * program has @types/node, requests, responses, their sockets and the server of app.listen() are Node's types
 * with what the layer does not have of them typed never (see "Node's types" after the namespace).
 * Middleware adds to requests and responses through the global namespace Express (declare global { namespace
 * Express { interface Request { user?: User } } }), or to express.Request and the others through this module
 * (declare module 'express' { interface Request { ... } }). */

/** Calls the next handler: next(err) goes on to the error handlers, next('route') to the next route,
 * next('router') out of the router. */
export interface NextFunction {
    (err?: any): void;
    (deferToNext: 'router'): void;
    (deferToNext: 'route'): void;
}

/** The parameters of a route. A named parameter (":id") is a string, a wildcard ("*path") an array of strings. */
export interface ParamsDictionary {
    [key: string]: string | string[];
    [key: number]: string;
}

/** The parameters of a route whose path is a RegExp: the groups, by index or name. */
export interface ParamsFlatDictionary {
    [key: string | number]: string;
}

/** A query string, as the "query parser" setting parses it ("simple", the default, or "extended"). */
export interface ParsedQs {
    [key: string]: undefined | string | ParsedQs | (string | ParsedQs)[];
}
export type Query = ParsedQs;

/** What res.locals and app.locals have in all applications: add to it in the global namespace Express. */
export interface Locals extends GlobalLocals {}

/** The parameters a path declares: "/users/:id" gives { id: string }, "/files/*path" { path: string[] },
 * "/archive{/:year}" { year?: string }, a RegExp ParamsFlatDictionary. */
export type RouteParameters<Route extends string | RegExp> = Route extends string
    ? Route extends `${infer Required}{${infer Optional}}${infer Next}`
        ? PathParameters<Required> & Partial<PathParameters<Optional>> & RouteParameters<Next>
        : PathParameters<Route>
    : ParamsFlatDictionary;

/** A path in the syntax of Express 5 ("/users/:id", "/files/*path", "/archive{/:year}"), a RegExp, or an array of them. */
export type PathParams = string | RegExp | Array<string | RegExp>;

/** A middleware or route handler. A promise it returns that rejects goes on as next(err). */
export interface RequestHandler<
    P = ParamsDictionary,
    ResBody = any,
    ReqBody = any,
    ReqQuery = Query,
    LocalsObj extends Record<string, any> = Record<string, any>
> {
    (req: core.Request<P, ResBody, ReqBody, ReqQuery, LocalsObj>, res: core.Response<ResBody, LocalsObj>, next: NextFunction): unknown;
}

/** An error handler: a handler of four parameters, called with what was passed to next(err) or thrown. */
export interface ErrorRequestHandler<
    P = ParamsDictionary,
    ResBody = any,
    ReqBody = any,
    ReqQuery = Query,
    LocalsObj extends Record<string, any> = Record<string, any>
> {
    (err: any, req: core.Request<P, ResBody, ReqBody, ReqQuery, LocalsObj>, res: core.Response<ResBody, LocalsObj>, next: NextFunction): unknown;
}

export interface Handler extends RequestHandler {}

/** A handler, an error handler, or an array of them. */
export type RequestHandlerParams<
    P = ParamsDictionary,
    ResBody = any,
    ReqBody = any,
    ReqQuery = Query,
    LocalsObj extends Record<string, any> = Record<string, any>
> =
    | RequestHandler<P, ResBody, ReqBody, ReqQuery, LocalsObj>
    | ErrorRequestHandler<P, ResBody, ReqBody, ReqQuery, LocalsObj>
    | Array<RequestHandler<P> | ErrorRequestHandler<P>>;

/** A callback of app.param() and router.param(): called with the value of the parameter before the handlers of a
 * route that has it. */
export interface RequestParamHandler {
    (req: core.Request, res: core.Response, next: NextFunction, value: any, name: string): any;
}

/** Adds handlers for a method and a path; the route parameters of the handlers come from the path. */
export interface IRouterMatcher<
    T,
    Method extends 'all' | 'get' | 'post' | 'put' | 'delete' | 'patch' | 'options' | 'head' | 'query' | 'use' = any
> {
    <Route extends string>(path: Route, ...handlers: Array<RequestHandler<RouteParameters<Route>>>): T;
    <
        Route extends string | RegExp,
        P = RouteParameters<Route>,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    >(path: Route, ...handlers: Array<RequestHandler<P, ResBody, ReqBody, ReqQuery, LocalsObj>>): T;
    <
        Path extends string | RegExp,
        P = RouteParameters<Path>,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    >(path: Path, ...handlers: Array<RequestHandlerParams<P, ResBody, ReqBody, ReqQuery, LocalsObj>>): T;
    <
        P = ParamsDictionary,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    >(path: PathParams, ...handlers: Array<RequestHandler<P, ResBody, ReqBody, ReqQuery, LocalsObj>>): T;
    <
        P = ParamsDictionary,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    >(path: PathParams, ...handlers: Array<RequestHandlerParams<P, ResBody, ReqBody, ReqQuery, LocalsObj>>): T;
    (path: PathParams, subApplication: core.Application): T;
}

/** Adds handlers to a route, or middleware for every path. */
export interface IRouterHandler<T, Route extends string | RegExp = string> {
    (...handlers: Array<RequestHandler<RouteParameters<Route>>>): T;
    (...handlers: Array<RequestHandlerParams<RouteParameters<Route>>>): T;
    <
        P = RouteParameters<Route>,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    >(...handlers: Array<RequestHandler<P, ResBody, ReqBody, ReqQuery, LocalsObj>>): T;
    <
        P = RouteParameters<Route>,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    >(...handlers: Array<RequestHandlerParams<P, ResBody, ReqBody, ReqQuery, LocalsObj>>): T;
    <
        P = ParamsDictionary,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    >(...handlers: Array<RequestHandler<P, ResBody, ReqBody, ReqQuery, LocalsObj>>): T;
    <
        P = ParamsDictionary,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    >(...handlers: Array<RequestHandlerParams<P, ResBody, ReqBody, ReqQuery, LocalsObj>>): T;
}

/** What applications and routers have: middleware, routes by method and path, parameter callbacks. A router is
 * itself a handler. All the methods of Node's http.METHODS route. */
export interface IRouter extends RequestHandler {
    /** Adds a callback for a route parameter. */
    param(name: string, handler: RequestParamHandler): this;
    /** Adds handlers for all methods. */
    all: IRouterMatcher<this, 'all'>;
    get: IRouterMatcher<this, 'get'>;
    post: IRouterMatcher<this, 'post'>;
    put: IRouterMatcher<this, 'put'>;
    delete: IRouterMatcher<this, 'delete'>;
    patch: IRouterMatcher<this, 'patch'>;
    options: IRouterMatcher<this, 'options'>;
    head: IRouterMatcher<this, 'head'>;
    query: IRouterMatcher<this, 'query'>;
    acl: IRouterMatcher<this>;
    bind: IRouterMatcher<this>;
    checkout: IRouterMatcher<this>;
    connect: IRouterMatcher<this>;
    copy: IRouterMatcher<this>;
    link: IRouterMatcher<this>;
    lock: IRouterMatcher<this>;
    'm-search': IRouterMatcher<this>;
    merge: IRouterMatcher<this>;
    mkactivity: IRouterMatcher<this>;
    mkcalendar: IRouterMatcher<this>;
    mkcol: IRouterMatcher<this>;
    move: IRouterMatcher<this>;
    notify: IRouterMatcher<this>;
    propfind: IRouterMatcher<this>;
    proppatch: IRouterMatcher<this>;
    purge: IRouterMatcher<this>;
    rebind: IRouterMatcher<this>;
    report: IRouterMatcher<this>;
    search: IRouterMatcher<this>;
    source: IRouterMatcher<this>;
    subscribe: IRouterMatcher<this>;
    trace: IRouterMatcher<this>;
    unbind: IRouterMatcher<this>;
    unlink: IRouterMatcher<this>;
    unlock: IRouterMatcher<this>;
    unsubscribe: IRouterMatcher<this>;
    /** Adds middleware: for every path, or for the paths under one. An application or router given is mounted there. */
    use: IRouterHandler<this> & IRouterMatcher<this, 'use'>;
    /** The route of a path, to add the handlers of its methods to. */
    route<T extends string | RegExp>(prefix: T): IRoute<T>;
    route(prefix: PathParams): IRoute;
    /** The middleware and routes, in order. */
    stack: ILayer[];
}

/** A middleware or a route in the stack of a router. */
export interface ILayer {
    /** The route, for a layer of router.route(). */
    route?: IRoute;
    /** The name of the handler function, '<anonymous>' if it has none. */
    name: string;
    method: string;
    handle: (req: core.Request, res: core.Response, next: NextFunction) => any;
}

/** A route: the handlers of one path, by method. */
export interface IRoute<Route extends string | RegExp = string> {
    path: string;
    stack: ILayer[];
    all: IRouterHandler<this, Route>;
    get: IRouterHandler<this, Route>;
    post: IRouterHandler<this, Route>;
    put: IRouterHandler<this, Route>;
    delete: IRouterHandler<this, Route>;
    patch: IRouterHandler<this, Route>;
    options: IRouterHandler<this, Route>;
    head: IRouterHandler<this, Route>;
    query: IRouterHandler<this, Route>;
    acl: IRouterHandler<this, Route>;
    bind: IRouterHandler<this, Route>;
    checkout: IRouterHandler<this, Route>;
    connect: IRouterHandler<this, Route>;
    copy: IRouterHandler<this, Route>;
    link: IRouterHandler<this, Route>;
    lock: IRouterHandler<this, Route>;
    'm-search': IRouterHandler<this, Route>;
    merge: IRouterHandler<this, Route>;
    mkactivity: IRouterHandler<this, Route>;
    mkcalendar: IRouterHandler<this, Route>;
    mkcol: IRouterHandler<this, Route>;
    move: IRouterHandler<this, Route>;
    notify: IRouterHandler<this, Route>;
    propfind: IRouterHandler<this, Route>;
    proppatch: IRouterHandler<this, Route>;
    purge: IRouterHandler<this, Route>;
    rebind: IRouterHandler<this, Route>;
    report: IRouterHandler<this, Route>;
    search: IRouterHandler<this, Route>;
    source: IRouterHandler<this, Route>;
    subscribe: IRouterHandler<this, Route>;
    trace: IRouterHandler<this, Route>;
    unbind: IRouterHandler<this, Route>;
    unlink: IRouterHandler<this, Route>;
    unlock: IRouterHandler<this, Route>;
    unsubscribe: IRouterHandler<this, Route>;
}

/** A router: middleware that has middleware and routes of its own. express.Router() makes one. */
export interface Router extends IRouter {}

export interface RouterOptions {
    /** "/Foo" and "/foo" are different paths. Default false. */
    caseSensitive?: boolean | undefined;
    /** req.params has the parameters of the parent router too. Default false. */
    mergeParams?: boolean | undefined;
    /** "/foo" and "/foo/" are different paths. Default false. */
    strict?: boolean | undefined;
}

/** A media type of the Accept header. */
export interface MediaType {
    value: string;
    quality: number;
    type: string;
    subtype: string;
}

/** A byte range of req.range(). */
export interface ByteRange {
    start: number;
    end: number;
}

/** The ranges of req.range(), and the unit of the Range header ("bytes"). */
export interface RequestRanges extends Array<ByteRange> {
    type: string;
}

export interface RangeOptions {
    /** Merges overlapping and adjacent ranges. */
    combine?: boolean | undefined;
}

export type Errback = (err?: Error) => void;

/** res.send(), res.json() and res.jsonp(): the body, the response returned. */
export type Send<ResBody = any, T = core.Response<ResBody>> = (body?: ResBody) => T;

/** A request, as core.Request, with what declare module 'express' { interface Request { ... } } adds. */
export interface Request<
    P = ParamsDictionary,
    ResBody = any,
    ReqBody = any,
    ReqQuery = Query,
    LocalsObj extends Record<string, any> = Record<string, any>
> extends core.Request<P, ResBody, ReqBody, ReqQuery, LocalsObj> {}

/** A response, as core.Response, with what declare module 'express' { interface Response { ... } } adds. */
export interface Response<ResBody = any, LocalsObj extends Record<string, any> = Record<string, any>> extends core.Response<ResBody, LocalsObj> {}

/** The connection of a request, made when first asked for, and the same one for all of its requests (under Bun, whose server
 * tells of no connections, one for each): Node's net.Socket where the program has @types/node, with what the layer does
 * not have typed never (it cannot write to the connection, nor read from it). Over TLS (an SSLApp given to app.listen())
 * it has what a TLSSocket of Node tells of the client as well. Ask for it before the response is out: later it may be
 * too late to know the client. */
export interface Socket extends SocketBase {
    /** true over TLS, undefined over TCP. */
    readonly encrypted?: true;
    /** Over TLS: whether the client gave a certificate. uWS asks for one when the SSLApp has a ca_file_name, and one
     * the CA did not sign fails the handshake, so one that came is authorized. */
    readonly authorized?: boolean;
    /** Over TLS: the certificate of the client, as Node's getPeerCertificate() gives it, without issuerCertificate;
     * {} without one, or on a socket that was first asked for after the response ended. */
    getPeerCertificate?(): PeerCertificate;
}

/** What app.listen() returns: a uWS app serving the application, as Node's http.Server where the program has
 * @types/node, with what it does not have typed never. It emits 'listening', 'error' and 'close', 'request' (the
 * application is its first listener), 'upgrade', and 'connection' with the socket of a connection that opens, the one
 * its requests have (over TLS before the handshake; under Bun ahead of each request, with the socket of that).
 *
 * WebSockets on the server of an application: what listens for 'upgrade' on a server of Node does so here, over TLS
 * (app.listen(uWS.SSLApp(...), port)) as well. Not under Bun, where this server has no such event: that of
 * http.createServer(app) has it there too.
 *
 * ```
 * const server = app.listen(3000);
 * const wss = new WebSocketServer({ server });   // ws
 * const io = new Server(server);                 // socket.io
 * ```
 *
 * The WebSockets of uWS do the same work for less, and on Bun too: app.listen() takes the uWS app they are routes of.
 * socket.io knows uWS apps itself.
 *
 * ```
 * const uwsApp = uWS.App().ws('/chat', { message: (ws, message, isBinary) => ws.send(message, isBinary) });
 * io.attachApp(uwsApp);                          // socket.io
 * app.listen(uwsApp, 3000);
 * ```
 *
 * Tracing: tools that trace a server of node:http (OpenTelemetry, dd-trace, Sentry) trace this one, when they are
 * loaded first: it publishes on the diagnostics channels of Node, emits 'request' through an emit() patched on
 * http.Server (over TLS on https.Server), and their context is there in the handlers. What they know of Express itself
 * they do not find, also where this package is installed under the name express: they look for a version 4 or 5 or for
 * its files. OpenTelemetry's instrumentation is given the package by hand:
 *
 * ```
 * const instrumentation = new ExpressInstrumentation();   // @opentelemetry/instrumentation-express
 * registerInstrumentations({ instrumentations: [new HttpInstrumentation(), instrumentation] });
 * for (const definition of instrumentation.getModuleDefinitions()) definition.patch(require('express'));
 * ```
 *
 * For other tools the routers publish each call of a handler, as those of Express 5.3 do:
 *
 * ```
 * tracingChannel('express.router.request').start.subscribe(({ req }) => {   // of node:diagnostics_channel
 *   if (req.route) tracer.scope().active()?.setTag('http.route', req.baseUrl + req.route.path);   // dd-trace
 * });
 * ```
 *
 * Bun's node:http has no such channels, nor has this server there: tools trace Bun.serve() instead.
 */
export interface Server extends ServerBase {}

/** What app.listen() takes as an object: a port and a host, the path of a unix socket, or the descriptor of a socket that
 * is bound already, and the options of Node's server.listen(), with what they mean there. On Bun only port and host
 * count, on Windows path as well. */
export interface ListenAddress {
    port?: number | string | undefined;
    host?: string | undefined;
    path?: string | undefined;
    fd?: number | undefined;
    backlog?: number | undefined;
    /** In a worker of node:cluster: the worker listens itself, and shares the port with no other. */
    exclusive?: boolean | undefined;
    /** Several sockets listen on the port, and the system distributes the connections (Node 22.12 and later). */
    reusePort?: boolean | undefined;
    ipv6Only?: boolean | undefined;
    /** Of a unix socket: all users can read it; with writableAll, write to it. */
    readableAll?: boolean | undefined;
    writableAll?: boolean | undefined;
    /** Closes the server when aborted. */
    signal?: GlobalAbortSignal | undefined;
}

/** An application, as core.Application, with what declare module 'express' { interface Application { ... } } adds. */
export interface Application extends core.Application {}

/** An application as express() returns it, as core.Express, with what declare module 'express' adds. */
export interface Express extends core.Express {}

/** For app.use() and router.use(): middleware, an error handler, a router, an application, for every path or the
 * paths under one. */
export type ApplicationRequestHandler<T> =
    & IRouterHandler<T>
    & IRouterMatcher<T, 'use'>
    & ((...handlers: RequestHandlerParams[]) => T);

export interface CookieOptions {
    /** Expires after this many milliseconds. */
    maxAge?: number | undefined;
    /** Signs the value with req.secret, which cookie-parser sets. */
    signed?: boolean | undefined;
    expires?: Date | undefined;
    httpOnly?: boolean | undefined;
    path?: string | undefined;
    domain?: string | undefined;
    secure?: boolean | undefined;
    /** Encodes the value. Default encodeURIComponent. */
    encode?: ((val: string) => string) | undefined;
    sameSite?: boolean | 'lax' | 'strict' | 'none' | undefined;
    priority?: 'low' | 'medium' | 'high';
    partitioned?: boolean | undefined;
}

/** The directives of the Cache-Control field of a file, for the option cache: what RFC 9111, RFC 5861 and RFC 8246 have
 * for a server to say. A time is a number of milliseconds or a string as "1h", a year at most, sent in whole seconds. A
 * name that is not here, a time that is none and directives that contradict each other throw a TypeError. */
export interface FileCacheDirectives {
    /** How long a copy is used without asking: max-age. Default 0: the client asks at each use, and gets a 304. */
    maxAge?: number | string | undefined;
    /** The same for shared caches (a CDN, a proxy), in place of maxAge: s-maxage. */
    sMaxAge?: number | string | undefined;
    /** For how long after that a copy is still used at once, while the cache asks for a new one behind it. */
    staleWhileRevalidate?: number | string | undefined;
    /** For how long after that a copy is still used when the server answers with a 500, 502, 503 or 504, or not at all. */
    staleIfError?: number | string | undefined;
    /** The file is for one user: only their browser keeps it, no shared cache. Default false. */
    private?: boolean | undefined;
    /** Shared caches may keep it also when the request had an Authorization field. Default true, unless private. */
    public?: boolean | undefined;
    /** A copy is kept, and never used without asking. Not with a time. */
    noCache?: boolean | undefined;
    /** No copy is kept. Sent without ETag and Last-Modified; not with any other directive but noTransform. */
    noStore?: boolean | undefined;
    /** A copy whose time is over is not used, not even when the server cannot be reached. */
    mustRevalidate?: boolean | undefined;
    /** The same for shared caches only. */
    proxyRevalidate?: boolean | undefined;
    /** A proxy may not change the file, as by making an image smaller. */
    noTransform?: boolean | undefined;
    /** The file never changes under this name: no asking when the user reloads the page either. Needs a maxAge. */
    immutable?: boolean | undefined;
}

/** How a file may be cached, for the option cache of res.sendFile(), res.download() and express.static():
 *
 * - 'immutable': for a year, and never asked for again. For names that change with the content (app.3f9a1c.js).
 * - a time, in milliseconds or as '1h': used for so long without asking, then asked for, and answered 304 if unchanged.
 * - true: kept, and asked for at each use: 304 if unchanged.
 * - false: not kept.
 * - an object: the directives of Cache-Control by name.
 */
export type FileCache = boolean | number | 'immutable' | (string & {}) | FileCacheDirectives;

/** The options of a file response (res.sendFile(), res.download()). */
export interface SendOptions {
    /** Lets the client ask for byte ranges. Default true. */
    acceptRanges?: boolean | undefined;
    /** How browsers, proxies and CDNs may cache the file. In place of maxAge, immutable and cacheControl: with one of them
     * it throws. A Cache-Control set on the response before is left as it is. Express does not have this option. */
    cache?: FileCache | undefined;
    /** Sends Cache-Control. Default true. */
    cacheControl?: boolean | undefined;
    /** Files and directories whose name starts with a dot: 'allow', 'deny' (403), 'ignore' (404, the default). */
    dotfiles?: 'allow' | 'deny' | 'ignore' | undefined;
    /** The last byte to send. */
    end?: number | undefined;
    /** Sends ETag. res.sendFile() takes it from the "etag" setting. */
    etag?: boolean | undefined;
    /** Extensions to try for a path without one. */
    extensions?: string[] | string | boolean | undefined;
    /** Adds immutable to Cache-Control. Default false. */
    immutable?: boolean | undefined;
    /** The file sent for a directory. */
    index?: string[] | string | boolean | undefined;
    /** Sends Last-Modified. Default true. */
    lastModified?: boolean | undefined;
    /** Milliseconds of max-age, or a string as "1d". Default 0. */
    maxAge?: string | number | undefined;
    /** Sends app.js.br, app.js.zst or app.js.gz in place of app.js where there is such a file beside it and the client
     * takes it (Accept-Encoding), with Content-Encoding and Vary. With true, br goes before zstd and gzip where the client
     * has no preference; a list names the encodings to look for, in that order. Default false. Express does not have this
     * option. */
    precompressed?: boolean | readonly ('br' | 'zstd' | 'gzip')[] | undefined;
    /** The directory a relative path is in. */
    root?: string | undefined;
    /** The first byte to send. */
    start?: number | undefined;
}

export interface SendFileOptions extends SendOptions {
    /** Headers to send with the file. */
    headers?: Record<string, unknown>;
}

export interface DownloadOptions extends SendOptions {
    /** Headers to send with the file. */
    headers?: Record<string, unknown>;
}

/** The options the body parsers have in common. */
export interface BodyParserOptions {
    /** Reads gzip, deflate and br bodies. Default true. */
    inflate?: boolean | undefined;
    /** The largest body, in bytes or as "100kb" (the default). */
    limit?: number | string | undefined;
    /** The Content-Type the parser reads: a type, types, or a function of the request. */
    type?: string | string[] | ((req: core.Request) => any) | undefined;
    /** Called with the body as read before it is parsed; throw to refuse it (403). */
    verify?(req: core.Request, res: core.Response, buf: BodyBuffer, encoding: string): void;
}

export interface JsonOptions extends BodyParserOptions {
    /** The reviver of JSON.parse. */
    reviver?(key: string, value: any): any;
    /** Only objects and arrays. Default true. */
    strict?: boolean | undefined;
    /** The charset of a body whose Content-Type has none. Default "utf-8". */
    defaultCharset?: string | undefined;
}

export interface TextOptions extends BodyParserOptions {
    /** The charset of a body whose Content-Type has none. Default "utf-8". */
    defaultCharset?: string | undefined;
}

export interface UrlencodedOptions extends BodyParserOptions {
    /** Nested objects and arrays (qs), or flat (node:querystring, the default). */
    extended?: boolean | undefined;
    /** The most parameters. Default 1000. */
    parameterLimit?: number | undefined;
    /** How deep the objects of extended may nest. Default 32. */
    depth?: number | undefined;
    /** The charset of a body whose Content-Type has none. Default "utf-8". */
    defaultCharset?: string | undefined;
    charsetSentinel?: boolean | undefined;
    interpretNumericEntities?: boolean | undefined;
}

/** What zlib.createBrotliCompress() and zlib.createZstdCompress() take. */
export interface CodecOptions {
    /** By the number of the parameter, as zlib.constants.BROTLI_PARAM_QUALITY. */
    params?: { [parameter: number]: number | boolean } | undefined;
    chunkSize?: number | undefined;
    flush?: number | undefined;
    finishFlush?: number | undefined;
}

/** The options of express.compression(): those of the npm package compression, and zstd. */
export interface CompressionOptions {
    /** Whether a response may be compressed, asked when its head goes out. Default express.compression.filter. */
    filter?: ((req: core.Request, res: core.Response) => boolean) | undefined;
    /** The shortest body to compress, in bytes or as "1kb" (the default). One whose length is not known when the head
     * goes out is compressed, however short it is. */
    threshold?: number | string | undefined;
    /** The encoding for a request without Accept-Encoding: "gzip", "deflate" or "br". Default "identity", not compressed. */
    enforceEncoding?: string | undefined;
    /** For br. The quality is 4 where params does not say. */
    brotli?: CodecOptions | undefined;
    /** Answers in zstd, ahead of br and gzip, a client that accepts it as much: true, or the options for it (the level is 3
     * where params does not say). Default false, as the npm package compression does not know it. Node.js has zstd from 22.15
     * on, before that the option does nothing. */
    zstd?: boolean | CodecOptions | undefined;
    /** For gzip and deflate: from 1, the fastest, to 9, the smallest. Default -1, which is 6. */
    level?: number | undefined;
    memLevel?: number | undefined;
    strategy?: number | undefined;
    windowBits?: number | undefined;
    chunkSize?: number | undefined;
    flush?: number | undefined;
    finishFlush?: number | undefined;
}

/** The options of express.cookieParser(). */
export interface CookieParseOptions {
    /** Decodes a value. Default decodeURIComponent. Where it throws, the value stays as it is. */
    decode?: ((value: string) => string) | undefined;
}

/** What express.validate() checks of a request. */
export interface ValidateSchemas {
    /** The JSON Schema of req.body, as json.compile() takes it. */
    body: object | boolean;
}

/** The options of express.static(). */
export interface ServeStaticOptions<R = core.Response> {
    /** Lets the client ask for byte ranges. Default true. */
    acceptRanges?: boolean | undefined;
    /** How browsers, proxies and CDNs may cache the files. In place of maxAge, immutable and cacheControl: with one of
     * them it throws. A Cache-Control set before or by setHeaders is left as it is. Express does not have this option. */
    cache?: FileCache | undefined;
    /** Sends Cache-Control. Default true. */
    cacheControl?: boolean | undefined;
    /** Files and directories whose name starts with a dot: 'allow', 'deny' (403), 'ignore' (404, the default). */
    dotfiles?: string | undefined;
    /** Sends ETag. Default true. */
    etag?: boolean | undefined;
    /** Extensions to try for a path without one, as ['html']. */
    extensions?: string[] | false | undefined;
    /** Lets a request that matches no file go on to the next handler. Default true. */
    fallthrough?: boolean | undefined;
    /** Adds immutable to Cache-Control. Default false. */
    immutable?: boolean | undefined;
    /** The file served for a directory. Default "index.html". */
    index?: boolean | string | string[] | undefined;
    /** Sends Last-Modified. Default true. */
    lastModified?: boolean | undefined;
    /** Milliseconds of max-age, or a string as "1d". Default 0. */
    maxAge?: number | string | undefined;
    /** Sends app.js.br, app.js.zst or app.js.gz in place of app.js where there is such a file beside it and the client
     * takes it (Accept-Encoding), with Content-Encoding and Vary. With true, br goes before zstd and gzip where the client
     * has no preference; a list names the encodings to look for, in that order. Default false. Express does not have this
     * option. */
    precompressed?: boolean | readonly ('br' | 'zstd' | 'gzip')[] | undefined;
    /** Redirects a directory to its path with a trailing slash. Default true. */
    redirect?: boolean | undefined;
    /** Called to set headers on a file response: the response, the path of the file and its fs.Stats. */
    setHeaders?: ((res: R, path: string, stat: any) => any) | undefined;
}

/** The prototype of applications. */
export var application: Application;
/** The prototype of requests: what is added to it, all applications' requests have. */
export var request: Request;
/** The prototype of responses. */
export var response: Response;
/** The constructor of routes, as router.route() makes them. */
export var Route: {
    new <Path extends string | RegExp>(path: Path): IRoute<Path>;
    new (path: PathParams): IRoute;
};
/** Makes a router. */
export function Router(options?: RouterOptions): Router;
/** Parses JSON bodies into req.body. */
export function json(options?: JsonOptions): RequestHandler;
/** On the same function: the value of a JSON text, JSON validation, validation by a compiled JSON Schema, and values read
 * by JSON Pointer, where the bytes are. */
export namespace json {
    const parse: Json['parse'];
    const validate: Json['validate'];
    const compile: Json['compile'];
    const get: Json['get'];
}
/** Reads bodies as bytes (a Buffer) into req.body. */
export function raw(options?: BodyParserOptions): RequestHandler;
/** Reads bodies as a string into req.body. */
export function text(options?: TextOptions): RequestHandler;
/** Parses URL-encoded form bodies into req.body. */
export function urlencoded(options?: UrlencodedOptions): RequestHandler;
/**
 * A middleware that lets a request pass when its body is valid against a JSON Schema, in any route or router, after the
 * body parser. Else it calls next() with an error as those of the body parsers: status 400, type
 * "entity.validate.failed", a message as "body/age must be >= 18", and errors, those of the validator
 * (JsonValidationError): the first failure, or with the option allErrors all of them, the message being that of the
 * first. The options are those of json.compile. Express does not have it.
 *
 *     app.use(express.json());
 *     app.post('/users', express.validate({ body: userSchema }), (req, res) => res.json(createUser(req.body)));
 *
 * Under Node.js a body that express.json() parsed is validated in the addon, by what the parser found out about its
 * bytes, as long as req.body was not read or set before: then it is the value itself that is validated, as the handler
 * gets it, in JavaScript, with the same verdicts. Once a program has made a middleware of this kind, req.body is an
 * accessor on the prototype of the requests, not a property of each request.
 */
export function validate(schemas: ValidateSchemas, options?: JsonCompileOptions): RequestHandler;
/**
 * A middleware that compresses responses, in place of the npm package compression: with the same options it compresses the
 * same ones, with the same encoding (br, gzip or deflate). Express does not have it.
 *
 *     app.use(express.compression());
 *
 * A body that is given whole, as res.send() and res.json() give it, is compressed in one call and sent with its
 * Content-Length: up to 4 kB at once (2 kB with br), up to 1 MB on the thread pool of Node.js. A longer one, and one that is
 * written in parts or piped, goes through a stream of node:zlib, as all do with the package.
 */
export function compression(options?: CompressionOptions): RequestHandler;
export namespace compression {
    /** Whether the Content-Type of the response is one that compresses: the filter there is without the option. */
    function filter(req: core.Request, res: core.Response): boolean;
}
/**
 * A middleware that reads the Cookie header into req.cookies and, with a secret, the signed cookies into req.signedCookies,
 * in place of the npm package cookie-parser, with its results and errors. Express does not have it.
 *
 *     app.use(express.cookieParser('secret'));
 */
export function cookieParser(secret?: string | string[], options?: CookieParseOptions): RequestHandler;
export namespace cookieParser {
    /** The value of a "j:" cookie, else undefined. */
    function JSONCookie(value: string): any;
    /** The same for each value of an object, in place. */
    function JSONCookies<T extends object>(cookies: T): T;
    /** The value of an "s:" cookie that one of the secrets signed, false where none did; other texts as they are. */
    function signedCookie(value: string, secret: string | string[]): string | false | undefined;
    /** Moves the signed cookies out of an object into the one it returns, verified. */
    function signedCookies(cookies: object, secret: string | string[]): { [name: string]: string | false };
}
/** Serves the files under root. */
export var static: (root: string, options?: ServeStaticOptions) => RequestHandler;
/** Reads forms with files (multipart/form-data) with the interface and the results of multer 2: the fields into req.body,
 * the files into req.file or req.files, kept in memory or, with dest or a storage, written to the disk. The same options,
 * the same errors (multipart.MulterError), and after one the files stored are removed. A storage engine made for multer is
 * one here. The files of the two storages below go to the disk or into their Buffer without a stream, and with uWS as the
 * server (not under Bun) without a call into JavaScript for their bytes. */
export function multipart(options?: multipart.Options): multipart.Multer;
export namespace multipart {
    /** What makes the middleware. A file it does not expect is an error, LIMIT_UNEXPECTED_FILE. */
    interface Multer {
        /** One file, of the field given: req.file. */
        single(fieldName: string): RequestHandler;
        /** Files of one field, maxCount at most: req.files, an array. */
        array(fieldName: string, maxCount?: number): RequestHandler;
        /** Files of several fields: req.files, an object with an array for each field. */
        fields(fields: readonly Field[]): RequestHandler;
        /** Any files: req.files, an array. */
        any(): RequestHandler;
        /** No files. */
        none(): RequestHandler;
    }

    /** Stores files in a directory, under random names or those that filename() gives. */
    function diskStorage(options: DiskStorageOptions): StorageEngine;
    /** Keeps files in memory, in file.buffer: the default. */
    function memoryStorage(): StorageEngine;

    /** (Those of the types of multer. There are also LIMIT_FIELD_NESTING, LIMIT_FIELD_ARRAY_INDEX, INVALID_FIELD_NAME and
     * STREAM_DESTROYED) */
    type ErrorCode =
        | 'LIMIT_PART_COUNT'
        | 'LIMIT_FILE_SIZE'
        | 'LIMIT_FILE_COUNT'
        | 'LIMIT_FIELD_KEY'
        | 'LIMIT_FIELD_VALUE'
        | 'LIMIT_FIELD_COUNT'
        | 'LIMIT_UNEXPECTED_FILE'
        | 'MISSING_FIELD_NAME';

    class MulterError extends Error {
        constructor(code: ErrorCode, field?: string);
        name: string;
        code: ErrorCode;
        message: string;
        /** The name of the field. */
        field?: string | undefined;
        /** The files that could not be removed after the error: why. */
        storageErrors?: Error[] | undefined;
    }

    interface FileFilterCallback {
        (error: Error): void;
        (error: null, acceptFile: boolean): void;
    }

    interface Options {
        /** Who stores the files: diskStorage(), memoryStorage(), or another. */
        storage?: StorageEngine | undefined;
        /** The directory to store files in, under random names. */
        dest?: string | undefined;
        /** Infinity is no limit. */
        limits?: {
            /** The most characters of the name of a field. Default Infinity. */
            fieldNameSize?: number | undefined;
            /** The most bytes of the value of a field. Default 1 MiB. */
            fieldSize?: number | undefined;
            /** The most fields that are no files. Default Infinity. */
            fields?: number | undefined;
            /** How deep names may nest: 2 for a[b][c]. By default the names of a form may make 1000 objects and arrays in
             * req.body, or 4 for each of its fields if that is more, whatever their depth. (multer has no limit then; Infinity
             * is none here, too) */
            fieldNestingDepth?: number | undefined;
            /** The largest index of an array in a name: 7 for a[7]. Default Infinity. */
            fieldArrayIndexLimit?: number | undefined;
            /** The most bytes of a file. Default Infinity. */
            fileSize?: number | undefined;
            /** The most files. Default Infinity. */
            files?: number | undefined;
            /** The most fields and files together. Default Infinity. */
            parts?: number | undefined;
            /** Taken and not used, as multer does: 2000 headers of a part are read. */
            headerPairs?: number | undefined;
        } | undefined;
        /** Keeps the path in the name of a file. Default false. */
        preservePath?: boolean | undefined;
        /** What the names of fields and files are in, where they do not say: "latin1" (the default) or "utf8", which is what
         * browsers send. */
        defParamCharset?: string | undefined;
        /** Called for each file: whether it is stored. */
        fileFilter?(req: core.Request, file: Express.Multer.File, callback: FileFilterCallback): void;
    }

    /** Stores files elsewhere. */
    interface StorageEngine {
        /** Reads file.stream to its end, and calls back with what is to be added to the file. */
        _handleFile(req: core.Request, file: Express.Multer.File, callback: (error?: any, info?: Partial<Express.Multer.File>) => void): void;
        /** Removes a file after an error. */
        _removeFile(req: core.Request, file: Express.Multer.File, callback: (error: Error | null) => void): void;
    }

    interface DiskStorageOptions {
        /** The directory, which is made if it is a string. Default os.tmpdir(). */
        destination?: string | ((req: core.Request, file: Express.Multer.File, callback: (error: Error | null, destination: string) => void) => void) | undefined;
        /** The name of the file. Default 32 random hexadecimal digits. */
        filename?(req: core.Request, file: Express.Multer.File, callback: (error: Error | null, filename: string) => void): void;
    }

    interface Field {
        name: string;
        /** Default Infinity. */
        maxCount?: number | undefined;
    }
}

/* ---- S3 ---- */

/** What a client, a file or a call of S3 works with. A file takes over what its client has and a call what its file has, but for
 * type, contentDisposition and contentEncoding, which are of the one they are given to. What is not given comes from the
 * environment: S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_SESSION_TOKEN, S3_REGION, S3_ENDPOINT and S3_BUCKET, or the same with
 * AWS_ where there is none with S3_. It is read once, when a client is first made or s3 first used. */
export interface S3Options {
    accessKeyId?: string | undefined;
    secretAccessKey?: string | undefined;
    /** Of temporary credentials. */
    sessionToken?: string | undefined;
    /** Default "us-east-1" without an endpoint; else the one in the name of a host of AWS, or "auto". */
    region?: string | undefined;
    /** As "https://s3.eu-west-1.amazonaws.com" or "http://localhost:9000". Default that of AWS for the region. */
    endpoint?: string | undefined;
    /** Without one, the first part of each key names it. */
    bucket?: string | undefined;
    /** The bucket is in the host name, not in the path. With an endpoint, that has to name it. Default false. */
    virtualHostedStyle?: boolean | undefined;
    /** The size in bytes of the parts of an upload: 5 MiB (the default) to 5 GiB. A writer holds a part in memory for each
     * one on its way. S3 takes 10000 parts for an object: a larger one than 50 GB needs larger parts. */
    partSize?: number | undefined;
    /** How many parts of an upload are sent at a time, at most 64. Default 5. */
    queueSize?: number | undefined;
    /** How often a part, or the one request of a small upload through writer() or of a stream, is sent again after it failed:
     * 0 to 255. Default 3. Other requests are not. */
    retry?: number | undefined;
    /** The Content-Type of the object. Default that of the extension of the key. */
    type?: string | undefined;
    contentDisposition?: string | undefined;
    contentEncoding?: string | undefined;
    acl?: 'private' | 'public-read' | 'public-read-write' | 'aws-exec-read' | 'authenticated-read' | 'bucket-owner-read' | 'bucket-owner-full-control'
        | 'log-delivery-write' | undefined;
    storageClass?: S3StorageClass | undefined;
    /** The one who asks pays for the requests and the transfer. Default false. */
    requestPayer?: boolean | undefined;
    /** What tls.connect() of Node.js is given for an https endpoint. The certificate and the host name are verified unless this
     * says otherwise. Not under Bun, whose client does not have it: NODE_EXTRA_CA_CERTS works with both. */
    tls?: S3TlsOptions | undefined;
}

export type S3StorageClass = 'STANDARD' | 'DEEP_ARCHIVE' | 'EXPRESS_ONEZONE' | 'GLACIER' | 'GLACIER_IR' | 'INTELLIGENT_TIERING' | 'ONEZONE_IA' | 'OUTPOSTS'
    | 'REDUCED_REDUNDANCY' | 'SNOW' | 'STANDARD_IA';

export interface S3TlsOptions {
    /** Certificates of authorities, in place of those of Node.js. */
    ca?: string | Uint8Array | (string | Uint8Array)[] | undefined;
    /** The name the certificate has to be for. Default the host of the endpoint. */
    servername?: string | undefined;
    /** Default true. With false, anyone between the client and the server can read and change what is sent. */
    rejectUnauthorized?: boolean | undefined;
    /** The others of tls.connect(). */
    [option: string]: any;
}

/** What presign() takes. */
export interface S3FilePresignOptions extends S3Options {
    /** Seconds. Default 86400, a day. S3 takes no more than 604800, a week. */
    expiresIn?: number | undefined;
    /** What the URL can be used for. Default "GET". */
    method?: 'GET' | 'PUT' | 'DELETE' | 'HEAD' | 'POST' | undefined;
}

export interface S3Stats {
    readonly size: number;
    readonly lastModified: Date;
    /** With its quotes. */
    readonly etag: string;
    readonly type: string;
}

/** What can be written: text, bytes, a Blob (as fs.openAsBlob() gives for a file), another file of S3, a stream of bytes or
 * text, or the body of a Request or Response. A large one is not copied: its bytes must not change until the promise settles. */
export type S3Data = string | ArrayBuffer | SharedArrayBuffer | ArrayBufferView | GlobalBlob | S3File | GlobalReadableStream | GlobalRequestOfFetch | GlobalResponseOfFetch;

/** Writes an object piece by piece: one request when it ends before a part is full, else a multipart upload. A writer that is
 * given up has to be ended or closed; one that is only dropped is closed when it is collected. */
export interface NetworkSink {
    /** Takes a copy, and gives its length in bytes (Bun gives the characters of a string). It never waits: what cannot be sent
     * yet is kept in memory, so a source that is faster than the network has to await flush(). */
    write(chunk: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): number;
    /** Resolves when a part on its way has arrived, at once while there is none. */
    flush(): Promise<number>;
    /** Sends the rest. Resolves with the size of the object once it is there, rejects when the upload failed: then its parts
     * are removed from the server. */
    end(): number | Promise<number>;
    /** Gives the upload up. There is no object then. */
    close(): void;
    start(options?: { highWaterMark?: number | undefined }): void;
    ref(): void;
    unref(): void;
}

/** An object of S3, whether it is there or not: no request is made until it is read or asked about. It is a Blob, so it goes
 * where one is taken that is read as a stream; its size is NaN (see stat()). A failed request rejects with an Error that has
 * name "S3Error", the code of S3 ("NoSuchKey", "AccessDenied") or of the connection ("ConnectionRefused", "Timeout"), and the
 * key as path. */
export interface S3File extends GlobalBlob {
    /** The key. */
    readonly name?: string;
    readonly bucket?: string;
    /** Parses it as JSON. */
    json(): Promise<any>;
    /** Parses it as a form, of the type that was given to file(). */
    formData(): Promise<GlobalFormData>;
    /** A part of it: only that is asked for when it is read. No request is made. */
    slice(begin?: number, end?: number, contentType?: string): S3File;
    slice(begin?: number, contentType?: string): S3File;
    slice(contentType?: string): S3File;
    /** Resolves with the size of the object. A stream of a part or more is sent in parts, anything else in one request. */
    write(data: S3Data, options?: S3Options): Promise<number>;
    /** Writes the object piece by piece. Without options, partSize, queueSize and retry are the defaults, not those of the
     * client, and an acl is never sent: both as in Bun. */
    writer(options?: S3Options): NetworkSink;
    /** A URL with which anyone can do one thing with the object until it expires. No request is made. */
    presign(options?: S3FilePresignOptions): string;
    exists(): Promise<boolean>;
    stat(): Promise<S3Stats>;
    /** There is no error if it was not there. */
    delete(): Promise<void>;
    unlink(): Promise<void>;
}

/** What list() takes. */
export interface S3ListObjectsOptions {
    prefix?: string | undefined;
    /** Keys with it behind the prefix are put together as commonPrefixes. */
    delimiter?: string | undefined;
    /** At most 1000, which is the default. */
    maxKeys?: number | undefined;
    startAfter?: string | undefined;
    /** nextContinuationToken of the page before. */
    continuationToken?: string | undefined;
    /** The keys are percent-encoded, which control characters in them need. */
    encodingType?: 'url' | undefined;
    fetchOwner?: boolean | undefined;
}

export interface S3ListObjectsResponse {
    name?: string;
    prefix?: string;
    delimiter?: string;
    startAfter?: string;
    encodingType?: 'url';
    /** There are more: list() gives them with nextContinuationToken as its continuationToken. */
    isTruncated?: boolean;
    continuationToken?: string;
    nextContinuationToken?: string;
    keyCount?: number;
    maxKeys?: number;
    /** Not there when there are none. */
    contents?: {
        key: string;
        size?: number;
        eTag?: string;
        lastModified?: string;
        storageClass?: S3StorageClass;
        owner?: { id?: string; displayName?: string };
        checksumAlgorithm?: 'CRC32' | 'CRC32C' | 'SHA1' | 'SHA256' | 'CRC64NVME';
        checksumType?: 'COMPOSITE' | 'FULL_OBJECT';
    }[];
    commonPrefixes?: { prefix: string }[];
}

/**
 * A client for S3 and what speaks its protocol, with the API of Bun.S3Client. Under Bun it is that; under Node.js it is loaded
 * when first read.
 *
 *     const client = new uWS.S3Client({ bucket: 'photos', region: 'eu-west-1', accessKeyId, secretAccessKey });
 *     await client.write('users/1.json', JSON.stringify(user));
 *     const user = await client.file('users/1.json').json();
 *
 * Clients share their connections, so there is no need to keep one. The static functions do the same with the options given
 * and the environment. docs/s3.md has more, and the differences from Bun.
 */
export class S3Client {
    constructor(options?: S3Options);
    /** No request is made. */
    file(path: string, options?: S3Options): S3File;
    write(path: string, data: S3Data, options?: S3Options): Promise<number>;
    presign(path: string, options?: S3FilePresignOptions): string;
    exists(path: string, options?: S3Options): Promise<boolean>;
    size(path: string, options?: S3Options): Promise<number>;
    stat(path: string, options?: S3Options): Promise<S3Stats>;
    delete(path: string, options?: S3Options): Promise<void>;
    unlink(path: string, options?: S3Options): Promise<void>;
    /** At most 1000 objects of the bucket, in the order of their keys. */
    list(input?: S3ListObjectsOptions | null, options?: S3Options): Promise<S3ListObjectsResponse>;

    static file(path: string, options?: S3Options): S3File;
    static write(path: string | S3File, data: S3Data, options?: S3Options): Promise<number>;
    static presign(path: string | S3File, options?: S3FilePresignOptions): string;
    static exists(path: string | S3File, options?: S3Options): Promise<boolean>;
    static size(path: string, options?: S3Options): Promise<number>;
    static stat(path: string | S3File, options?: S3Options): Promise<S3Stats>;
    static delete(path: string | S3File, options?: S3Options): Promise<void>;
    static unlink(path: string | S3File, options?: S3Options): Promise<void>;
    static list(input?: S3ListObjectsOptions | null, options?: S3Options): Promise<S3ListObjectsResponse>;
}
/** The client with the options of the environment alone, as Bun.s3. */
export var s3: S3Client;

/** The types requests, responses and applications have in handlers and from express(), as @types/express has
 * them in express-serve-static-core. What the global namespace Express declares is part of them; what
 * declare module 'express' adds to express.Request, express.Response, express.Application or express.Express
 * is not, as with @types/express. */
export namespace core {
    /** A request: Node's http.IncomingMessage (where the program has @types/node, else the part the layer has) and
     * what Express adds. Its headers are read from uWS when first asked for; the names in rawHeaders are lower case.
     * The body is a readable stream, that body parsers read into req.body. Once a server listens, requests are
     * instances of http.IncomingMessage. */
    export interface Request<
        P = ParamsDictionary,
        ResBody = any,
        ReqBody = any,
        ReqQuery = Query,
        LocalsObj extends Record<string, any> = Record<string, any>
    > extends RequestBase, GlobalRequest {
        /** A request header, in any case; set-cookie is an array. */
        get(name: 'set-cookie'): string[] | undefined;
        get(name: string): string | undefined;
        header(name: 'set-cookie'): string[] | undefined;
        header(name: string): string | undefined;
        /** The best of the types given for the Accept header, false if none; without types, those accepted, best first. */
        accepts(): string[];
        accepts(type: string): string | false;
        accepts(type: string[]): string | false;
        accepts(...type: string[]): string | false;
        acceptsCharsets(): string[];
        acceptsCharsets(charset: string): string | false;
        acceptsCharsets(charset: string[]): string | false;
        acceptsCharsets(...charset: string[]): string | false;
        acceptsEncodings(): string[];
        acceptsEncodings(encoding: string): string | false;
        acceptsEncodings(encoding: string[]): string | false;
        acceptsEncodings(...encoding: string[]): string | false;
        acceptsLanguages(): string[];
        acceptsLanguages(lang: string): string | false;
        acceptsLanguages(lang: string[]): string | false;
        acceptsLanguages(...lang: string[]): string | false;
        /** The ranges of the Range header for a resource of the size given: -1 unsatisfiable, -2 malformed, undefined
         * without the header. */
        range(size: number, options?: RangeOptions): RequestRanges | -1 | -2 | undefined;
        /** The type given that the Content-Type of the body matches, false if none, null without a body. */
        is(type: string | string[]): string | false | null;
        is(...types: string[]): string | false | null;
        /** "http" or "https"; from X-Forwarded-Proto when "trust proxy" trusts the client. */
        readonly protocol: string;
        readonly secure: boolean;
        /** The address of the client, or of the first proxy "trust proxy" does not trust. */
        readonly ip: string | undefined;
        readonly ips: string[];
        readonly subdomains: string[];
        /** The pathname of the url. */
        readonly path: string;
        /** The host name of the Host header (X-Forwarded-Host when trusted), without the port. */
        readonly hostname: string;
        /** The Host header (X-Forwarded-Host when trusted), with the port. */
        readonly host: string;
        readonly fresh: boolean;
        readonly stale: boolean;
        /** X-Requested-With is XMLHttpRequest. */
        readonly xhr: boolean;
        /** What a body parser read; undefined before. */
        body: ReqBody;
        /** The file that single() of express.multipart(), or of multer, read. (Where another typing declares it, as that) */
        file?: RequestFile;
        /** The files that array(), any() (an array) and fields() (an object of arrays) read. */
        files?: RequestFiles;
        /** The cookies cookie-parser parsed. */
        cookies: any;
        method: string;
        params: P;
        /** The query string, parsed by the "query parser" setting. */
        query: ReqQuery;
        /** The route matched. */
        route: any;
        /** The signed cookies cookie-parser verified. */
        signedCookies: any;
        /** The url as received, before routers took off their path. */
        originalUrl: string;
        url: string;
        /** The path the router handling the request is mounted at. */
        baseUrl: string;
        app: Application;
        res?: Response<ResBody, LocalsObj> | undefined;
        next?: NextFunction | undefined;
    }

    /** A response: Node's http.ServerResponse (where the program has @types/node, else the part the layer has) and
     * what Express adds. The status, the headers and a body given whole go to uWS in one piece; a body written in
     * parts is sent chunked, or as it comes when a Content-Length is set. uWS writes the Date header. Once a server
     * listens, responses are instances of http.ServerResponse. */
    export interface Response<
        ResBody = any,
        LocalsObj extends Record<string, any> = Record<string, any>,
        StatusCode extends number = number
    > extends ResponseBase, GlobalResponse {
        /** Sets the status code. */
        status(code: StatusCode): this;
        /** Sends the status code with its message as the body. */
        sendStatus(code: StatusCode): this;
        /** Sets the Link header: { next: url, last: url }. */
        links(links: any): this;
        /** Sends a string (as HTML unless a Content-Type is set), bytes, or JSON of anything else, with ETag and
         * Content-Length. */
        send: Send<ResBody, this>;
        json: Send<ResBody, this>;
        /** JSON, or a JSONP call when the query names a callback (the "jsonp callback name" setting). */
        jsonp: Send<ResBody, this>;
        /** Sends a file: callback(err) when sent or failed, else a failure goes to next(err). */
        sendFile(path: string, fn?: Errback): void;
        sendFile(path: string, options: SendFileOptions, fn?: Errback): void;
        /** Sends a file as an attachment, named filename or as the file is. */
        download(path: string, fn?: Errback): void;
        download(path: string, filename: string, fn?: Errback): void;
        download(path: string, filename: string, options: DownloadOptions, fn?: Errback): void;
        /** Sets Content-Type, from a MIME type or an extension ("json", ".html"). */
        contentType(type: string): this;
        type(type: string): this;
        /** Calls the handler of the type the client accepts best; default, or a 406 error, if none. */
        format(obj: any): this;
        /** Sets Content-Disposition to attachment, and Content-Type from the extension of filename. */
        attachment(filename?: string): this;
        /** Sets a header, or the headers of an object. */
        set(field: any): this;
        set(field: string, value?: string | string[]): this;
        header(field: any): this;
        header(field: string, value?: string | string[]): this;
        headersSent: boolean;
        /** A response header. */
        get(field: string): string | undefined;
        clearCookie(name: string, options?: CookieOptions): this;
        cookie(name: string, val: string, options: CookieOptions): this;
        cookie(name: string, val: any, options: CookieOptions): this;
        cookie(name: string, val: any): this;
        /** Sets Location, percent-encoded. */
        location(url: string): this;
        /** Redirects, 302 unless a status is given. */
        redirect(url: string): void;
        redirect(status: number, url: string): void;
        /** Renders a view and sends it; callback(err, html) instead of sending, if given. */
        render(view: string, options?: object, callback?: (err: Error, html: string) => void): void;
        render(view: string, callback?: (err: Error, html: string) => void): void;
        /** Variables for the views of this response, and for middleware to pass on. */
        locals: LocalsObj & Locals;
        vary(field: string): this;
        app: Application;
        /** Adds a value to a header. */
        append(field: string, value?: string[] | string): this;
        /** Behind express.compression(), and only there: sends what was written so far, as a server-sent event needs it. */
        flush(): void;
        req: Request;
    }

    /** An application: a router, and a handler to mount in another application, to serve with app.listen(), or to
     * give a server of Node.
     *
     * uWS serves http.createServer(app) too: it stays the server that Node made, with its events, properties and
     * methods, and what it asks for that uWS does not do (a listener of 'clientError', maxHeaderSize, ...; the list is in
     * docs/express.md) has node:http serve it. node:http serves all others (https.createServer(options, app)), and all
     * of them on Bun, on Windows and where the addon does not load. To leave http.createServer(app) to it as well:
     *
     * ```
     * app.enable('node http');   // before the server listens; or UWS_NODE_HTTP=1 in the environment, for the process
     * ```
     */
    export interface Application<LocalsObj extends Record<string, any> = Record<string, any>> extends EmitterBase, IRouter, GlobalApplication {
        /** Handles a request of this layer (of app.listen(), http.createServer(app) and a parent application), or one of
         * node:http (https.createServer(options, app)): those are answered by Node's own methods, as with Express. */
        (req: Request | NodeHttpRequest, res: Response | NodeHttpResponse, next?: NextFunction): void;
        init(): void;
        defaultConfiguration(): void;
        /** The view engine of a file extension. */
        engine(ext: string, fn: (path: string, options: object, callback: (e: any, rendered?: string) => void) => void): this;
        /** Sets a setting ("env", "etag", "query parser", "trust proxy", "views", "view engine", "json spaces", ...; "node
         * http" is this package's own, see above). */
        set(setting: string, val: any): this;
        /** A setting, or the handlers of GET for a path. */
        get: ((name: string) => any) & IRouterMatcher<this>;
        param(name: string | string[], handler: RequestParamHandler): this;
        /** The path the application is mounted at, through its parents. */
        path(): string;
        enabled(setting: string): boolean;
        disabled(setting: string): boolean;
        enable(setting: string): this;
        disable(setting: string): this;
        /** Renders a view: callback(err, html). */
        render(name: string, options?: object, callback?: (err: Error, html: string) => void): void;
        render(name: string, callback: (err: Error, html: string) => void): void;
        /** Serves the application on uWS, with the arguments of Node's server.listen(); callback(err) once listening
         * or failed. A port as a string of digits is a port, another string the path of a unix socket. In a worker
         * of node:cluster it listens through the primary, as a server of Node does. On Bun and on Windows the
         * backlog is not used, and the workers of a cluster listen each for itself. Where the addon does not load,
         * this is Express's: http.createServer(app).listen(...), and the first one in the process emits a warning
         * (code UWS_NO_ADDON) saying why. */
        listen(port: number | string, hostname: string, backlog: number, callback?: (error?: Error) => void): Server;
        listen(port: number | string, hostname: string, callback?: (error?: Error) => void): Server;
        listen(port: number | string, callback?: (error?: Error) => void): Server;
        listen(callback?: (error?: Error) => void): Server;
        listen(path: string, callback?: (error?: Error) => void): Server;
        listen(options: ListenAddress, callback?: (error?: Error) => void): Server;
        /** Serves the application from a uWS app the caller made, uWS.App() or uWS.SSLApp(options): the application
         * is the app's catch-all route (any "/*"), after the routes and WebSockets the app has; an SSLApp serves over
         * TLS (req.protocol "https", req.secure true). The rest are the arguments above. The app stays the caller's:
         * the server's close() closes the listen socket of this listen() and the HTTP connections to its port, not the
         * WebSockets nor what else the app listens on. */
        listen(app: TemplatedApp, port: number | string, hostname: string, backlog: number, callback?: (error?: Error) => void): Server;
        listen(app: TemplatedApp, port: number | string, hostname: string, callback?: (error?: Error) => void): Server;
        listen(app: TemplatedApp, port: number | string, callback?: (error?: Error) => void): Server;
        listen(app: TemplatedApp, callback?: (error?: Error) => void): Server;
        listen(app: TemplatedApp, options: ListenAddress, callback?: (error?: Error) => void): Server;
        /** The router of the application, made when first used. */
        router: Router;
        settings: any;
        /** Variables for all views of the application; res.locals has them too. */
        locals: LocalsObj & Locals;
        use: ApplicationRequestHandler<this>;
        /** 'mount': mounted in a parent application. */
        on: (event: 'mount', callback: (parent: Application) => void) => this;
        /** The path, or paths, the application is mounted at. */
        mountpath: string | string[];
    }

    /** What express() returns. */
    export interface Express extends Application {
        /** The prototype of this application's requests. */
        request: Request;
        /** The prototype of this application's responses. */
        response: Response;
    }
}
}

/* ---- What the declarations above are made of (not exported) ---- */

declare global {
    /** Where applications and middleware typings add to requests, responses, res.locals and applications, as with
     * @types/express: declare global { namespace Express { interface Request { user?: User } } } */
    namespace Express {
        interface Request {}
        interface Response {}
        interface Locals {}
        interface Application {}
        /** (The name that the types of multer have for it) */
        namespace Multer {
            /** A file that express.multipart() or multer read. */
            interface File {
                /** The name of the field. */
                fieldname: string;
                /** The name of the file at the client's. */
                originalname: string;
                /** Its Content-Transfer-Encoding. */
                encoding: string;
                /** Its Content-Type. */
                mimetype: string;
                /** Its size in bytes. */
                size: number;
                /** Its content, for a storage engine. */
                stream: BodyReadable;
                /** Of diskStorage: the directory, the name in it, and both. */
                destination: string;
                filename: string;
                path: string;
                /** Of memoryStorage: its content. */
                buffer: BodyBuffer;
            }
        }
    }
}

/* What req.file and req.files are, unless another typing (of multer, of express-fileupload) says it for all requests */
type MemberOf<T, K, Default> = K extends keyof T ? T[K] : Default;
type RequestFile = MemberOf<Express.Request, 'file', Express.Multer.File | undefined>;
type RequestFiles = MemberOf<Express.Request, 'files', { [fieldname: string]: Express.Multer.File[] } | Express.Multer.File[] | undefined>;

interface GlobalRequest extends Express.Request {}
interface GlobalResponse extends Express.Response {}
interface GlobalLocals extends Express.Locals {}
interface GlobalApplication extends Express.Application {}

/* FromJsonSchema: what each keyword says of a value, unknown where the schema S does not have it. Root is the whole
 * schema, where a $ref starts. Depth counts the $ref followed since the last object: types inside an object are looked
 * at when they are asked for, so a schema may go round there, but an array in itself without end has no type */
type JsonOf<S, Root, Depth extends 0[]> = S extends boolean
    ? S extends false ? never : unknown
    : JsonOfType<S, Root, Depth>
        & (S extends { readonly const: infer Value } ? JsonWritable<Value> : unknown)
        & (S extends { readonly enum: readonly (infer Value)[] } ? JsonWritable<Value> : unknown)
        & (S extends { readonly $ref: infer Ref } ? JsonOfRef<Ref, Root, Depth> : unknown)
        & (S extends { readonly allOf: infer Schemas } ? JsonOfAll<Schemas, Root, Depth> : unknown)
        & (S extends { readonly anyOf: infer Schemas extends readonly unknown[] } ? JsonOfEach<Schemas, Root, Depth>[number] : unknown)
        & (S extends { readonly oneOf: infer Schemas extends readonly unknown[] } ? JsonOfEach<Schemas, Root, Depth>[number] : unknown);
type JsonOfType<S, Root, Depth extends 0[]> = S extends { readonly type: infer Type }
    ? JsonOfName<Type extends readonly unknown[] ? Type[number] : Type, S, Root, Depth> | (S extends { readonly nullable: true } ? null : never)
    : unknown;
type JsonOfName<Type, S, Root, Depth extends 0[]> = Type extends 'object' ? JsonObject<S, Root>
    : Type extends 'array' ? JsonArray<S, Root, Depth>
    : Type extends 'string' ? string
    : Type extends 'number' | 'integer' ? number
    : Type extends 'boolean' ? boolean
    : Type extends 'null' ? null
    : unknown;
type JsonOfRef<Ref, Root, Depth extends 0[]> = Depth['length'] extends 2 ? unknown
    : Ref extends '#' ? JsonOf<Root, Root, [...Depth, 0]>
    : Ref extends `#/${infer Section extends '$defs' | 'definitions'}/${infer Name}`
        ? Root extends { readonly [K in Section]: infer Schemas } ? Name extends keyof Schemas ? JsonOf<Schemas[Name], Root, [...Depth, 0]> : unknown : unknown
    : unknown;
type JsonOfEach<Schemas extends readonly unknown[], Root, Depth extends 0[]> = { -readonly [K in keyof Schemas]: JsonOf<Schemas[K], Root, Depth> };
type JsonOfAll<Schemas, Root, Depth extends 0[], All = unknown> = Schemas extends readonly [infer First, ...infer Others]
    ? JsonOfAll<Others, Root, Depth, All & JsonOf<First, Root, Depth>>
    : All;
type JsonRequired<S> = S extends { readonly required: readonly (infer Name extends string)[] } ? string extends Name ? never : Name : never;
/* the members that properties does not name */
type JsonOthers<S, Root> = S extends { readonly patternProperties: unknown } ? unknown
    : S extends { readonly additionalProperties: infer Others } ? JsonOf<Others, Root, []>
    : unknown;
type JsonObject<S, Root> = S extends { readonly properties: infer Properties }
    ? JsonFlat<
        & { -readonly [K in keyof Properties as `${K & (string | number)}` extends JsonRequired<S> ? K : never]: JsonOf<Properties[K], Root, []> }
        & { -readonly [K in keyof Properties as `${K & (string | number)}` extends JsonRequired<S> ? never : K]?: JsonOf<Properties[K], Root, []> }
        & { [K in Exclude<JsonRequired<S>, `${keyof Properties & (string | number)}`>]: JsonOthers<S, Root> }
    >
    : JsonFlat<{ [name: string]: JsonOthers<S, Root> } & { [K in JsonRequired<S>]: JsonOthers<S, Root> }>;
type JsonArray<S, Root, Depth extends 0[]> = S extends { readonly items: infer Items } ? JsonList<S, JsonOf<Items, Root, Depth>, Root, Depth> : JsonList<S, unknown, Root, Depth>;
type JsonList<S, Item, Root, Depth extends 0[]> = S extends { readonly prefixItems: infer Schemas }
    ? JsonTuple<Schemas, S extends { readonly minItems: infer Length } ? Length : 0, Root, Depth> extends infer First extends unknown[]
        ? [Item] extends [never] ? First : [...First, ...Item[]]
        : never
    : Item[];
/* the first Length of them, which are there, then those that may be */
type JsonTuple<Schemas, Length, Root, Depth extends 0[], First extends unknown[] = []> = Schemas extends readonly [infer Schema, ...infer Others]
    ? First['length'] extends Length
        ? [...First, ...Partial<JsonOfEach<Schemas, Root, Depth>>]
        : JsonTuple<Others, Length, Root, Depth, [...First, JsonOf<Schema, Root, Depth>]>
    : First;
type JsonWritable<T> = T extends object ? { -readonly [K in keyof T]: JsonWritable<T[K]> } : T;
type JsonFlat<T> = { [K in keyof T]: T[K] };

/* The name of a route parameter: up to a "/", "-" or "." */
type Before<S extends string, Tail extends string> = S extends `${infer Head}${Tail}` ? Head : S;
type ParameterName<S extends string> = Before<Before<Before<S, `/${string}`>, `-${string}`>, `.${string}`>;
/* The parameters of a path without optional parts: the one after the first ":" (a string) or "*" (an array),
 * and those of the rest of the path */
type PathParameters<Path extends string> = string extends Path ? express.ParamsDictionary
    : Path extends `${string}:${infer Rest}`
        ? (ParameterName<Rest> extends never ? express.ParamsDictionary : { [P in ParameterName<Rest>]: string })
            & (Rest extends `${ParameterName<Rest>}${infer Next}` ? express.RouteParameters<Next> : unknown)
    : Path extends `${string}*${infer Rest}`
        ? (ParameterName<Rest> extends never ? express.ParamsDictionary : { [P in ParameterName<Rest>]: string[] })
            & (Rest extends `${ParameterName<Rest>}${infer Next}` ? express.RouteParameters<Next> : unknown)
    : {};

/* ---- Node's types, where the program has them ----
 * Node's types are not a dependency of this package. In a program that has them (@types/node), requests,
 * responses, sockets and the server of app.listen() are Node's types, as with @types/express, so that what
 * takes Node's types (the typings of middleware, supertest, stream.pipeline) takes them: what the layer does not
 * have of them is typed never, which makes using it an error. In a program without them, the imports at the top
 * of the file fail (and are ignored), and these are the interfaces further below, the part the layer has. */

/* An interface that extends what did not resolve has no members */
interface NodeProbe extends NodeIncomingMessage {}
type HasNode = keyof NodeProbe extends never ? false : true;

type RequestBase = HasNode extends true ? NodeRequest : OwnRequest;
type ResponseBase = HasNode extends true ? NodeResponse : OwnResponse;
type SocketBase = HasNode extends true ? Partly<NodeSocket, SocketKeys | EmitterKeys> : OwnSocket;
type PeerCertificate = HasNode extends true ? NodePeerCertificate : OwnPeerCertificate;
type ServerBase = (HasNode extends true ? Partly<NodeServer, ServerKeys | EmitterKeys> : OwnServer) & ServerOfApp;
type EmitterBase = HasNode extends true ? NodeEventEmitter : OwnEmitter;
/* What express.raw() reads, and the verify option of the parsers is given: a Buffer */
type BodyBuffer = HasNode extends true ? NodeBuffer : Uint8Array;
type BodyReadable = HasNode extends true ? NodeReadable : any;
/* What a server of node:http hands an application it serves, as http.createServer(app) does */
type NodeHttpRequest = HasNode extends true ? NodeIncomingMessage : never;
type NodeHttpResponse = HasNode extends true ? NodeServerResponse : never;

/* The members of T in K, the others typed never */
type Partly<T, K> = { [P in keyof T]: P extends K ? T[P] : never };
type EmitterKeys = 'addListener' | 'on' | 'once' | 'off' | 'removeListener' | 'removeAllListeners' | 'setMaxListeners' | 'getMaxListeners'
    | 'listeners' | 'rawListeners' | 'emit' | 'listenerCount' | 'prependListener' | 'prependOnceListener' | 'eventNames';
type SocketKeys = 'remoteAddress' | 'remotePort' | 'remoteFamily' | 'localAddress' | 'localFamily' | 'localPort' | 'bytesRead'
    | 'bytesWritten' | 'readable' | 'writable' | 'destroyed' | 'address' | 'destroy' | 'pause' | 'resume' | 'timeout' | 'setTimeout'
    | 'setNoDelay' | 'setKeepAlive' | 'ref' | 'unref';
type ServerKeys = 'listen' | 'close' | 'address' | 'listening' | 'closeAllConnections' | 'closeIdleConnections' | 'timeout' | 'setTimeout'
    | 'keepAliveTimeout' | 'keepAliveTimeoutBuffer' | 'headersTimeout' | 'requestTimeout' | 'maxConnections' | 'getConnections' | 'ref' | 'unref' | (typeof Symbol extends { readonly asyncDispose: infer S } ? S : never);

interface NodeRequest extends NodeIncomingMessage {
    socket: express.Socket;
    connection: express.Socket;
}

interface NodeResponse extends NodeServerResponse {
    /* made when first asked for, also after the response */
    socket: express.Socket;
    connection: express.Socket;
    /* not in the layer: uWS writes the head */
    strictContentLength: never;
    useChunkedEncodingByDefault: never;
    writableAborted: never;
    assignSocket: never;
    detachSocket: never;
    writeContinue: never;
    writeEarlyHints: never;
    writeInformation: never;
    writeProcessing: never;
}

/* ---- Without Node's types: the part of them the layer has ---- */

interface OwnEmitter {
    addListener(event: string | symbol, listener: (...args: any[]) => void): this;
    on(event: string | symbol, listener: (...args: any[]) => void): this;
    once(event: string | symbol, listener: (...args: any[]) => void): this;
    off(event: string | symbol, listener: (...args: any[]) => void): this;
    removeListener(event: string | symbol, listener: (...args: any[]) => void): this;
    removeAllListeners(event?: string | symbol): this;
    prependListener(event: string | symbol, listener: (...args: any[]) => void): this;
    prependOnceListener(event: string | symbol, listener: (...args: any[]) => void): this;
    setMaxListeners(n: number): this;
    getMaxListeners(): number;
    listeners(event: string | symbol): Function[];
    rawListeners(event: string | symbol): Function[];
    emit(event: string | symbol, ...args: any[]): boolean;
    listenerCount(event: string | symbol): number;
    eventNames(): Array<string | symbol>;
}

/* The headers of a request as Node has them: names in lower case, set-cookie an array, others one string */
interface OwnIncomingHeaders {
    accept?: string | undefined;
    'accept-encoding'?: string | undefined;
    'accept-language'?: string | undefined;
    'accept-patch'?: string | undefined;
    'accept-ranges'?: string | undefined;
    'access-control-allow-credentials'?: string | undefined;
    'access-control-allow-headers'?: string | undefined;
    'access-control-allow-methods'?: string | undefined;
    'access-control-allow-origin'?: string | undefined;
    'access-control-expose-headers'?: string | undefined;
    'access-control-max-age'?: string | undefined;
    'access-control-request-headers'?: string | undefined;
    'access-control-request-method'?: string | undefined;
    age?: string | undefined;
    allow?: string | undefined;
    'alt-svc'?: string | undefined;
    authorization?: string | undefined;
    'cache-control'?: string | undefined;
    connection?: string | undefined;
    'content-disposition'?: string | undefined;
    'content-encoding'?: string | undefined;
    'content-language'?: string | undefined;
    'content-length'?: string | undefined;
    'content-location'?: string | undefined;
    'content-range'?: string | undefined;
    'content-type'?: string | undefined;
    cookie?: string | undefined;
    date?: string | undefined;
    etag?: string | undefined;
    expect?: string | undefined;
    expires?: string | undefined;
    forwarded?: string | undefined;
    from?: string | undefined;
    host?: string | undefined;
    'if-match'?: string | undefined;
    'if-modified-since'?: string | undefined;
    'if-none-match'?: string | undefined;
    'if-unmodified-since'?: string | undefined;
    'last-modified'?: string | undefined;
    location?: string | undefined;
    origin?: string | undefined;
    pragma?: string | undefined;
    'proxy-authenticate'?: string | undefined;
    'proxy-authorization'?: string | undefined;
    'public-key-pins'?: string | undefined;
    range?: string | undefined;
    referer?: string | undefined;
    'retry-after'?: string | undefined;
    'sec-fetch-dest'?: string | undefined;
    'sec-fetch-mode'?: string | undefined;
    'sec-fetch-site'?: string | undefined;
    'sec-fetch-user'?: string | undefined;
    'sec-websocket-accept'?: string | undefined;
    'sec-websocket-extensions'?: string | undefined;
    'sec-websocket-key'?: string | undefined;
    'sec-websocket-protocol'?: string | undefined;
    'sec-websocket-version'?: string | undefined;
    'set-cookie'?: string[] | undefined;
    'strict-transport-security'?: string | undefined;
    tk?: string | undefined;
    trailer?: string | undefined;
    'transfer-encoding'?: string | undefined;
    upgrade?: string | undefined;
    'user-agent'?: string | undefined;
    vary?: string | undefined;
    via?: string | undefined;
    warning?: string | undefined;
    'www-authenticate'?: string | undefined;
    [header: string]: string | string[] | undefined;
}

interface OwnOutgoingHeaders {
    [header: string]: number | string | string[] | undefined;
}

/* A readable stream of the body */
interface OwnRequest extends OwnEmitter {
    aborted: boolean;
    httpVersion: string;
    httpVersionMajor: number;
    httpVersionMinor: number;
    /** The body has been received. */
    complete: boolean;
    socket: express.Socket;
    connection: express.Socket;
    headers: OwnIncomingHeaders;
    /** Names and values, one after the other; the names in lower case. */
    rawHeaders: string[];
    /** Every value of each header, repeated ones not joined. */
    headersDistinct: { [name: string]: string[] | undefined };
    /** The fields behind a chunked body, once it has ended. Not on Bun. */
    trailers: { [key: string]: string | undefined };
    trailersDistinct: { [name: string]: string[] | undefined };
    /** Names and values, one after the other, as they came. */
    rawTrailers: string[];
    method?: string | undefined;
    url?: string | undefined;
    /** Of a response, as Node has them: null on a request. */
    statusCode: null;
    statusMessage: null;
    /** Aborted when the client goes away before the response finished (Node 24 and later, and Bun); an AbortSignal
     * where the program has its type (lib "dom"), else never. */
    readonly signal: GlobalAbortSignal;
    setTimeout(msecs: number, callback?: () => void): this;
    readable: boolean;
    readonly readableEnded: boolean;
    destroyed: boolean;
    read(size?: number): any;
    setEncoding(encoding: string): this;
    pause(): this;
    resume(): this;
    isPaused(): boolean;
    pipe<T>(destination: T, options?: { end?: boolean | undefined }): T;
    unpipe(destination?: any): this;
    destroy(error?: Error): this;
}

/* A writable stream of the body */
interface OwnResponse extends OwnEmitter {
    statusCode: number;
    statusMessage: string;
    /** uWS writes the Date header in any case. */
    sendDate: boolean;
    readonly headersSent: boolean;
    readonly finished: boolean;
    readonly writable: boolean;
    readonly writableEnded: boolean;
    readonly writableFinished: boolean;
    readonly writableNeedDrain: boolean;
    readonly writableLength: number;
    readonly writableHighWaterMark: number;
    readonly writableObjectMode: boolean;
    readonly writableCorked: number;
    readonly destroyed: boolean;
    readonly closed: boolean;
    readonly errored: Error | null;
    /** Whether the body goes chunked. */
    chunkedEncoding: boolean;
    /** Whether the connection stays open after the response. */
    shouldKeepAlive: boolean;
    socket: express.Socket;
    connection: express.Socket;
    setHeader(name: string, value: number | string | readonly string[]): this;
    appendHeader(name: string, value: string | readonly string[]): this;
    getHeader(name: string): number | string | string[] | undefined;
    getHeaders(): OwnOutgoingHeaders;
    getHeaderNames(): string[];
    hasHeader(name: string): boolean;
    removeHeader(name: string): void;
    writeHead(statusCode: number, statusMessage?: string, headers?: OwnOutgoingHeaders | Array<string | string[]>): this;
    writeHead(statusCode: number, headers?: OwnOutgoingHeaders | Array<string | string[]>): this;
    flushHeaders(): void;
    /** Sends these fields behind the body, in place of those of a call before, if it goes in chunks: when the head was sent
     * before end() without a Content-Length, or has a Trailer field. Not under Bun. */
    addTrailers(headers: OwnOutgoingHeaders | ReadonlyArray<[string, string]>): void;
    /** Writes a part of the body; false when uWS holds more than it can send, until 'drain'. */
    write(chunk: any, callback?: (error: Error | null | undefined) => void): boolean;
    write(chunk: any, encoding: string, callback?: (error: Error | null | undefined) => void): boolean;
    end(callback?: () => void): this;
    end(chunk: any, callback?: () => void): this;
    end(chunk: any, encoding: string, callback?: () => void): this;
    cork(): void;
    uncork(): void;
    setTimeout(msecs: number, callback?: () => void): this;
    destroy(error?: Error): this;
    on(event: 'prefinish' | 'finish' | 'close' | 'drain', listener: () => void): this;
    on(event: 'timeout', listener: (socket: express.Socket) => void): this;
    on(event: string | symbol, listener: (...args: any[]) => void): this;
    once(event: 'prefinish' | 'finish' | 'close' | 'drain', listener: () => void): this;
    once(event: 'timeout', listener: (socket: express.Socket) => void): this;
    once(event: string | symbol, listener: (...args: any[]) => void): this;
}

interface OwnSocket extends OwnEmitter {
    readonly remoteAddress: string | undefined;
    readonly remotePort: number | undefined;
    /** "IPv4" or "IPv6". */
    readonly remoteFamily: string | undefined;
    /** The address the client connected to. Under Bun the one listened on; of a wildcard, the loopback address of a client
     * on one, else undefined. */
    readonly localAddress: string | undefined;
    readonly localFamily: string | undefined;
    readonly localPort: number | undefined;
    /** The bytes received, over TLS without what that adds; under Bun those of the body of the request. */
    readonly bytesRead: number;
    /** The bytes sent, with those that wait to be; undefined under Bun. */
    readonly bytesWritten: number;
    readable: boolean;
    writable: boolean;
    destroyed: boolean;
    timeout?: number;
    /** { address, family, port } of the local end; {} when localAddress is not known. */
    address(): OwnAddressInfo | {};
    /** Closes the connection. */
    destroy(error?: Error): this;
    /** The request body stops coming until resume(). The response goes on. */
    pause(): this;
    resume(): this;
    /** After msecs with nothing sent or received: 'timeout' on the request (while its body comes), the response and the
     * server; the connection is closed if none listens. 0 turns it off. */
    setTimeout(msecs: number, callback?: () => void): this;
    setNoDelay(noDelay?: boolean): this;
    setKeepAlive(enable?: boolean, initialDelay?: number): this;
    ref(): this;
    unref(): this;
}

/* The connection an 'upgrade' listener gets is a whole net.Socket, with pause() and setTimeout() as that has them */
interface OwnUpgradedSocket extends OwnSocket {
    /** Over TLS. */
    encrypted?: true;
    readonly readyState: string;
    readonly writableLength: number;
    readonly writableNeedDrain: boolean;
    readonly writableEnded: boolean;
    readonly readableEnded: boolean;
    /** False when the client reads slower than this writes, until 'drain'. */
    write(chunk: any, callback?: (error?: Error | null) => void): boolean;
    write(chunk: any, encoding: string, callback?: (error?: Error | null) => void): boolean;
    end(callback?: () => void): this;
    end(chunk: any, callback?: () => void): this;
    end(chunk: any, encoding: string, callback?: () => void): this;
    cork(): void;
    uncork(): void;
    destroySoon(): void;
    read(size?: number): any;
    unshift(chunk: any): void;
    setEncoding(encoding: string): this;
    isPaused(): boolean;
    pipe<T>(destination: T, options?: { end?: boolean | undefined }): T;
    unpipe(destination?: any): this;
}

interface OwnAddressInfo {
    address: string;
    family: string;
    port: number;
}

/** A certificate, as Node's tls.PeerCertificate. */
interface OwnPeerCertificate {
    ca: boolean;
    raw: Uint8Array;
    subject: OwnCertificateNames;
    issuer: OwnCertificateNames;
    valid_from: string;
    valid_to: string;
    serialNumber: string;
    fingerprint: string;
    fingerprint256: string;
    fingerprint512: string;
    ext_key_usage?: string[];
    subjectaltname?: string;
    infoAccess?: { [method: string]: string[] | undefined };
    bits?: number;
    exponent?: string;
    modulus?: string;
    pubkey?: Uint8Array;
    asn1Curve?: string;
    nistCurve?: string;
}

/** The fields of a subject or an issuer, an array where a field is there more than once. */
interface OwnCertificateNames {
    C?: string | string[];
    ST?: string | string[];
    L?: string | string[];
    O?: string | string[];
    OU?: string | string[];
    CN?: string | string[];
    [field: string]: string | string[] | undefined;
}

interface OwnServer extends OwnEmitter {
    listen(port?: number, hostname?: string, backlog?: number, listeningListener?: () => void): this;
    listen(port?: number, hostname?: string, listeningListener?: () => void): this;
    listen(port?: number, backlog?: number, listeningListener?: () => void): this;
    listen(port?: number, listeningListener?: () => void): this;
    listen(path: string, listeningListener?: () => void): this;
    listen(options: express.ListenAddress, listeningListener?: () => void): this;
    readonly listening: boolean;
    /** { address, family, port }, the path of a unix socket, or null when not listening. */
    address(): OwnAddressInfo | string | null;
    /** Stops listening and closes the idle connections. The others are closed with the answer to their next request, which
     * says Connection: close, or when they were idle for keepAliveTimeout; 'close' comes after the last one. The connections that
     * 'upgrade' listeners have are theirs to close, and 'close' waits for them too. Of a uWS app the caller gave this
     * concerns the connections to the port of listen(): the app keeps its routes (the application among them), its other
     * listen sockets and its WebSockets until its own close(). When the caller closed the app first, the listen socket
     * went with it, and close() only stops the server. On Bun and on Windows all connections but the upgraded ones are
     * closed once no request is in flight, and an app the caller gave keeps its connections. */
    close(callback?: (err?: Error) => void): this;
    /** Closes all connections, also while they are served, but those that 'upgrade' listeners have. On Bun and on Windows
     * not those of an app the caller gave. */
    closeAllConnections(): void;
    /** Closes the connections that have all they asked for and have not begun to ask again. On Bun and on Windows:
     * closeAllConnections() when no request is in flight. */
    closeIdleConnections(): void;
    /** After how many milliseconds with nothing sent or received a connection times out (see Socket.setTimeout); 0, the
     * default, never. */
    timeout: number;
    setTimeout(msecs?: number, callback?: (socket: express.Socket) => void): this;
    /** How many milliseconds a connection stays open after a response for the next request: 5000 at first; with 0, as long as
     * timeout says. The client is told (Keep-Alive: timeout=5), and the connection closed keepAliveTimeoutBuffer (1000)
     * later, and up to 8 seconds after that, as uWS looks every 4. Behind a load balancer or proxy it has to be longer
     * than that keeps its connections, 65000 for the 60 s that are usual: else it sends requests into connections that
     * are being closed, and answers 502. Of a uWS app the caller gave, these four and timeout hold for all its routes. On Bun
     * it is 251000 at most, and the client is not told; a connection has 8 to 12 seconds for its first request, and
     * headersTimeout does nothing. */
    keepAliveTimeout: number;
    keepAliveTimeoutBuffer: number;
    /** How many milliseconds a client may take to send the head of a request, 60000 at first, and all of it, 300000; 0 for as
     * long as it likes. Then it is answered 408 and disconnected. The head has the shorter of the two, as in Node. No other
     * timeout ends an upload that stalls. */
    headersTimeout: number;
    requestTimeout: number;
    /** Connections over it are closed at once. */
    maxConnections?: number;
    /** The connections open, with those that 'upgrade' and 'connect' listeners have and without the WebSockets of an app the caller gave;
     * on Bun, the requests in flight. */
    getConnections(callback: (error: Error | null, count: number) => void): this;
    /** Has the server keep the process going while it listens, as it does from the start. */
    ref(): this;
    /** Lets the process end although the server listens, once no connection is open (on Bun also before). Also holds for a
     * listen() that follows. */
    unref(): this;
    on(event: 'listening' | 'close', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: 'request' | 'checkExpectation', listener: (req: express.Request, res: express.Response) => void): this;
    on(event: 'connection' | 'timeout', listener: (socket: express.Socket) => void): this;
    /** A request for another protocol on its connection: socket is that connection, out of HTTP, and head what the client
     * sent behind the request. */
    on(event: 'upgrade', listener: (req: OwnRequest, socket: OwnUpgradedSocket, head: Uint8Array) => void): this;
    /** CONNECT, as of 'upgrade': req.url is the host and port the client asks to be connected to. Without a listener its
     * connection is closed. */
    on(event: 'connect', listener: (req: OwnRequest, socket: OwnUpgradedSocket, head: Uint8Array) => void): this;
    on(event: string | symbol, listener: (...args: any[]) => void): this;
    once(event: 'listening' | 'close', listener: () => void): this;
    once(event: 'error', listener: (err: Error) => void): this;
    once(event: 'request' | 'checkExpectation', listener: (req: express.Request, res: express.Response) => void): this;
    once(event: 'connection' | 'timeout', listener: (socket: express.Socket) => void): this;
    once(event: 'upgrade' | 'connect', listener: (req: OwnRequest, socket: OwnUpgradedSocket, head: Uint8Array) => void): this;
    once(event: string | symbol, listener: (...args: any[]) => void): this;
}

/* server.listen() from a uWS app the caller made, as app.listen() takes it (see there); the rest are the arguments
 * of listen(). And what Node's types do not have of its server */
interface ServerOfApp {
    /** Asked of each request for an upgrade: whether 'upgrade' gets it (without a listener its connection is closed), or the
     * application. By default, whether 'upgrade' has a listener. In Node an option of http.createServer(). */
    shouldUpgradeCallback: (req: HasNode extends true ? NodeIncomingMessage : OwnRequest) => boolean;
    /** The server goes on listening on this app: a later listen() without one is on it again, so that what served TLS
     * still does. */
    listen(app: express.TemplatedApp, port?: number | string, hostname?: string, backlog?: number, listeningListener?: () => void): this;
    listen(app: express.TemplatedApp, port?: number | string, hostname?: string, listeningListener?: () => void): this;
    listen(app: express.TemplatedApp, port?: number | string, listeningListener?: () => void): this;
    listen(app: express.TemplatedApp, options: express.ListenAddress, listeningListener?: () => void): this;
}

/* What lib "dom" and Node's types declare as AbortSignal */
type GlobalAbortSignal = typeof globalThis extends { AbortSignal: { prototype: infer S } } ? S : never;

/* Those of the web that S3 takes and gives, where lib "dom" or Node's types declare them */
type GlobalBlob = typeof globalThis extends { Blob: { prototype: infer S } } ? S : OwnBlob;
type GlobalFormData = typeof globalThis extends { FormData: { prototype: infer S } } ? S : any;
type GlobalReadableStream = typeof globalThis extends { ReadableStream: { prototype: infer S } } ? S : never;
type GlobalRequestOfFetch = typeof globalThis extends { Request: { prototype: infer S } } ? S : never;
type GlobalResponseOfFetch = typeof globalThis extends { Response: { prototype: infer S } } ? S : never;

interface OwnBlob {
    readonly size: number;
    readonly type: string;
    arrayBuffer(): Promise<ArrayBuffer>;
    bytes(): Promise<Uint8Array>;
    text(): Promise<string>;
    stream(): any;
}
/* What lib "dom", Node's types or lib "esnext.disposable" declare under these names */
type GlobalURL = typeof globalThis extends { URL: { prototype: infer S } } ? S : never;
type GlobalWritableStream = typeof globalThis extends { WritableStream: { prototype: infer S } } ? S : any;
type AsyncDisposal = { [K in SymbolConstructor extends { readonly asyncDispose: infer S extends symbol } ? S : never]: () => Promise<void> };
type Disposal = { [K in SymbolConstructor extends { readonly dispose: infer S extends symbol } ? S : never]: () => void };

export = express;
