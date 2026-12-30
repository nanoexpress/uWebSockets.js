/*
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

'use strict';

/* Bun's S3 client for Node.js: the exports S3Client and s3 are Bun.S3Client and Bun.s3.
 * The specification is what Bun 1.4.5 does; benchmark/optimizations/s3.md lists where this
 * one differs, and why.
 *
 * It is JavaScript over the sockets of Node.js on purpose. What a request costs a client is the signature
 * (three calls of crypto.hash()) and the socket, so an HTTP client in the addon would save nothing, and the
 * TLS of Node.js brings its verification, its certificates and its settings along. */

const net = require('net');
const crypto = require('crypto');
const { isAscii, isUtf8 } = require('buffer');
const { ownString } = require('./express/lib/cached.js');

const MIB = 1024 * 1024;

/* What Bun takes for the size of a file it knows nothing about: the largest one */
const UNKNOWN_SIZE = 2 ** 52 - 1;

/* Requests under way at once, over all clients; the others wait their turn */
const MAX_REQUESTS = 256;

/* A connection nothing moved on for this long is given up, whether it waits for a response or for a request */
const IDLE_TIMEOUT = 300000;

/* What a stream holds of a download before it stops reading from the socket */
const STREAM_BUFFER = 256 * 1024;

/* Up to this size a body goes out in one piece with its head */
const SMALL_BODY = 64 * 1024;

const MAX_HEAD = 256 * 1024;
const MAX_REDIRECTS = 126;
const EMPTY = Buffer.alloc(0);

/* ---------------------------------------------- errors ---------------------------------------------- */

const argumentError = (code, message, Type = TypeError) => {
    const error = new Type(message);
    error.code = code;
    return error;
};

const invalidType = (message) => argumentError('ERR_INVALID_ARG_TYPE', message);

/* As Node.js describes the value it did not want */
const received = (value) => {
    if (value === undefined || value === null) return 'Received ' + value;
    if (typeof value === 'function') return 'Received function ' + value.name;
    if (typeof value === 'object') {
        const name = value.constructor && value.constructor.name;
        return name ? 'Received an instance of ' + name : 'Received ' + Object.prototype.toString.call(value);
    }
    if (typeof value === 'string') return `Received type string ('${value}')`;
    return `Received type ${typeof value} (${typeof value === 'bigint' ? value + 'n' : String(value)})`;
};

const define = (object, name, value, enumerable) => Object.defineProperty(object, name, { value, enumerable, writable: true, configurable: true });

/* What a request rejects with. The path is the key the request was for, where Bun tells it. */
const s3Error = (code, message, path) => {
    const error = new Error(message);
    define(error, 'name', 'S3Error', false);
    define(error, 'code', code, false);
    if (path !== undefined) define(error, 'path', path, true);
    return error;
};

const UNKNOWN_MESSAGE = 'an unexpected error has occurred';

/* Why a request cannot be signed: presign() throws it, a request rejects with it */
class SignError {
    constructor(code, message) {
        this.code = code;
        this.message = message;
    }
}

const MISSING_CREDENTIALS = new SignError('ERR_S3_MISSING_CREDENTIALS', "Missing S3 credentials. 'accessKeyId', 'secretAccessKey', 'bucket', and 'endpoint' are required");
const INVALID_PATH = new SignError('ERR_S3_INVALID_PATH', 'Invalid S3 bucket, key combination');
const INVALID_ENDPOINT = new SignError('ERR_S3_INVALID_ENDPOINT', 'Invalid S3 endpoint');
const INVALID_SESSION_TOKEN = new SignError('ERR_S3_INVALID_SESSION_TOKEN', 'Invalid session token');
const INVALID_METHOD = new SignError('ERR_S3_INVALID_METHOD', 'Method must be GET, PUT, DELETE or HEAD when using s3:// protocol');
const INVALID_SIGNATURE = new SignError('ERR_S3_INVALID_SIGNATURE', 'Failed to retrieve S3 content. Are the credentials correct?');

/* ---------------------------------------------- options ---------------------------------------------- */

const ACLS = ['private', 'public-read', 'public-read-write', 'aws-exec-read', 'authenticated-read', 'bucket-owner-read', 'bucket-owner-full-control', 'log-delivery-write'];
const STORAGE_CLASSES = ['STANDARD', 'STANDARD_IA', 'INTELLIGENT_TIERING', 'EXPRESS_ONEZONE', 'ONEZONE_IA', 'GLACIER', 'GLACIER_IR', 'REDUCED_REDUNDANCY', 'OUTPOSTS', 'DEEP_ARCHIVE', 'SNOW'];

/* A string option; '' when it is not given, which includes an empty one. A credential of the wrong type
 * is not repeated in the error. */
const readString = (options, name, secret) => {
    const value = options[name];
    if (value === undefined || value === null) return '';
    if (typeof value === 'string' || value instanceof String) return String(value).toWellFormed();
    throw invalidType(`The "${name}" argument must be of type string. ${secret && typeof value !== 'object' ? 'Received type ' + typeof value : received(value)}`);
};

const readBoolean = (options, name, base) => {
    const value = options[name];
    if (value === undefined) return base;
    if (typeof value !== 'boolean') throw invalidType(`The "${name}" property must be of type boolean, got ${typeof value}`);
    return value;
};

/* A number as Bun converts it: the integer part, held within the integer type it keeps it in */
const toInteger = (value, min, max) => {
    const number = typeof value === 'bigint' ? Number(value) : Math.trunc(Number(value));
    return number !== number ? 0 : number < min ? min : number > max ? max : number + 0;
};

const toInt32 = (value) => toInteger(value, -(2 ** 31), 2 ** 31 - 1);

const readInteger = (options, name, base, min, max, convert) => {
    const value = options[name];
    if (value === undefined || value === null) return base;
    const number = convert(value);
    if (number < min || number > max) {
        throw argumentError('ERR_OUT_OF_RANGE', `The value of "${name}" is out of range. It must be >= ${min}${max === Infinity ? '' : ' and <= ' + max}. Received ${number}`, RangeError);
    }
    return number;
};

const toPartSize = (value) => toInteger(value, -(2 ** 63), 2 ** 63);
const MAX_PART_SIZE = 5120 * MIB;

const readEnum = (options, name, base, values) => {
    const value = options[name];
    if (value === undefined || value === null) return base;
    if (typeof value !== 'string' && !(value instanceof String)) throw invalidType(name + ' must be a string');
    if (!values.includes(String(value))) throw invalidType(`${name} must be one of ${values.map((name) => `"${name}"`).join(', ')}`);
    return String(value);
};

const LINE_BREAK = /[\r\n]/;

const readHeader = (options, name) => {
    const value = readString(options, name);
    if (LINE_BREAK.test(value)) throw invalidType(name + ' must not contain newline characters (CR/LF)');
    return value;
};

/* The host, the port when it is not that of the scheme, and the path of an endpoint; null when it names no host */
const parseEndpoint = (endpoint) => {
    const scheme = endpoint.indexOf('://');
    const rest = scheme === -1 ? endpoint : endpoint.slice(scheme + 3);
    if ((scheme === -1 ? /^[/\s]*(?:[?#]|$)/ : /^\s*(?:[/?#]|$)/).test(rest)) return null;
    const insecure = scheme !== -1 && endpoint.slice(0, scheme).toLowerCase() === 'http';
    let host = rest;
    try {
        const url = new URL((insecure ? 'http://' : 'https://') + rest);
        host = url.host + url.pathname;
    } catch {
        /* No request will reach it: a wrong endpoint is told about by the request, as Bun does */
    }
    return { insecure, host: host.endsWith('/') ? host.slice(0, -1) : host };
};

/* What a client, a file or a call works with. `type`, `disposition` and `encoding` belong to the one object
 * they were given for; everything else is taken over from the client by the file, and from the file by the call. */
const DEFAULTS = {
    accessKeyId: '', secretAccessKey: '', region: '', endpoint: '', insecure: false, bucket: '', virtualHosted: false, sessionToken: '',
    partSize: 5 * MIB, queueSize: 5, retry: 3, acl: '', storageClass: '', requestPayer: false, disposition: '', type: '', encoding: '', tls: undefined,
    /* where its requests go, worked out by the first one */
    place: null
};

const merge = (base, options) => {
    const config = { ...base, disposition: '', type: '', encoding: '' };
    if (options === null || typeof options !== 'object') return config;
    const accessKeyId = readString(options, 'accessKeyId', true);
    const secretAccessKey = readString(options, 'secretAccessKey', true);
    const region = readString(options, 'region');
    const endpoint = readString(options, 'endpoint');
    const bucket = readString(options, 'bucket');
    const virtualHosted = readBoolean(options, 'virtualHostedStyle', base.virtualHosted);
    const sessionToken = readString(options, 'sessionToken', true);
    if (accessKeyId !== '') config.accessKeyId = accessKeyId;
    if (secretAccessKey !== '') config.secretAccessKey = secretAccessKey;
    if (sessionToken !== '') config.sessionToken = sessionToken;
    if (region !== '') config.region = region;
    if (bucket !== '') config.bucket = bucket;
    if (endpoint !== '') {
        const parsed = parseEndpoint(endpoint);
        if (parsed === null) throw invalidType('The "endpoint" argument must be of type string. ' + received(endpoint));
        config.insecure = parsed.insecure;
        config.endpoint = parsed.host;
    }
    config.virtualHosted = virtualHosted;
    const { tls } = options;
    if (tls !== undefined && tls !== null) {
        if (typeof tls !== 'object') throw invalidType('The "tls" argument must be of type object. ' + received(tls));
        config.tls = tls;
    }
    if (region !== '' || bucket !== '' || endpoint !== '' || virtualHosted !== base.virtualHosted || config.tls !== base.tls) config.place = null;
    config.partSize = readInteger(options, 'partSize', base.partSize, 5 * MIB, MAX_PART_SIZE, toPartSize);
    config.queueSize = Math.min(readInteger(options, 'queueSize', base.queueSize, 1, Infinity, toInt32), 255);
    config.retry = readInteger(options, 'retry', base.retry, 0, 255, toInt32);
    config.acl = readEnum(options, 'acl', base.acl, ACLS);
    config.storageClass = readEnum(options, 'storageClass', base.storageClass, STORAGE_CLASSES);
    config.disposition = readHeader(options, 'contentDisposition');
    config.type = readHeader(options, 'type');
    config.encoding = readHeader(options, 'contentEncoding');
    config.requestPayer = readBoolean(options, 'requestPayer', base.requestPayer);
    return config;
};

/* The environment is read once, as Bun does, when the first client or the first static function needs it */
let environment = null;
const fromEnvironment = () => {
    if (environment === null) {
        const { env } = process;
        /* one that is set to nothing hides the other, as on Bun */
        const read = (name) => env['S3_' + name] ?? env['AWS_' + name] ?? '';
        const { insecure, host } = parseEndpoint(read('ENDPOINT')) || { insecure: false, host: '' };
        environment = {
            ...DEFAULTS,
            accessKeyId: read('ACCESS_KEY_ID'), secretAccessKey: read('SECRET_ACCESS_KEY'), sessionToken: read('SESSION_TOKEN'),
            region: read('REGION'), bucket: read('BUCKET'), insecure, endpoint: host
        };
    }
    return environment;
};

/* ---------------------------------------------- keys and types ---------------------------------------------- */

/* The key in what names a file: a string, the bytes of one or a file: URL. null for anything else. */
const readPath = (value) => {
    let path;
    if (typeof value === 'string') path = value;
    else if (value instanceof String) path = String(value);
    else if (ArrayBuffer.isView(value)) path = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString();
    else if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) path = Buffer.from(value).toString();
    else if (value instanceof URL) {
        if (value.protocol !== 'file:') throw argumentError('ERR_INVALID_URL_SCHEME', 'URL must be a non-empty "file:" path');
        path = require('url').fileURLToPath(value);
    } else return null;
    if (path.includes('\0')) {
        throw argumentError('ERR_INVALID_ARG_VALUE', `The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received ${JSON.stringify(path)}`);
    }
    if (path.length * 3 >= 4096 && Buffer.byteLength(path) >= 4096) {
        throw argumentError('ENAMETOOLONG', `ENAMETOOLONG: name too long, open '${path}'`, Error);
    }
    return path.toWellFormed();
};

const isSlash = (code) => code === 47 || code === 92;

/* Bun takes away any protocol, not only s3:// */
const PROTOCOL = /^[A-Za-z0-9\-_:][^/?%]*?:\/\//;
const withoutProtocol = (path) => (path.includes('://') ? path.replace(PROTOCOL, '') : path);

/* The name of the file: without the protocol or else one leading slash, and without one backslash at the end */
const keyOf = (path) => {
    let key = withoutProtocol(path);
    if (key === path && key !== '' && isSlash(key.charCodeAt(0))) key = key.slice(1);
    return key.endsWith('\\') ? key.slice(0, -1) : key;
};

const trimSlashes = (key) => {
    let start = 0;
    let end = key.length;
    while (start < end && isSlash(key.charCodeAt(start))) start++;
    while (end > start && isSlash(key.charCodeAt(end - 1))) end--;
    return end - start === key.length ? key : key.slice(start, end);
};

const UNRESERVED = /^[A-Za-z0-9\-_.~]*$/;
const UNRESERVED_PATH = /^[A-Za-z0-9\-_.~/]*$/;
const hex = (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase();

const encode = (value) => (UNRESERVED.test(value) ? value : encodeURIComponent(value.toWellFormed()).replace(/[!'()*]/g, hex));
const encodePath = (key) => (UNRESERVED_PATH.test(key) ? key : encode(key).replace(/%2F|%5C/g, '/'));

/* Where the table of Bun is not the one of mime-db, which the Express layer has: types of another name, and
 * extensions it does not know */
const OTHER_TYPES = `bdoc=application/x-bdoc mpp=application/vnd.ms-project fdf=application/vnd.fdf exe=application/x-msdownload asc=application/pgp-signature
ac=application/vnd.nokia.n-gage.ac+xml rtf=text/rtf sql=application/x-sql xfdf=application/vnd.adobe.xfdf key=application/x-iwork-keynote-sffkey
numbers=application/x-iwork-numbers-sffnumbers pages=application/x-iwork-pages-sffpages org=text/x-org pdb=application/x-pilot rar=application/x-rar-compressed
wmz=application/x-msmetafile xsl=application/xslt+xml aac=audio/x-aac m4a=audio/x-m4a wav=audio/x-wav ra=audio/x-realaudio bmp=image/x-ms-bmp jpm=video/jpm
jpgm=video/jpm ico=image/x-icon pcx=image/x-pcx x3dv=model/x3d+vrml cjs=text/javascript mts=text/javascript ts=text/javascript cts=text/javascript tsx=text/javascript
jsx=text/javascript`;
const UNKNOWN_EXTENSIONS = `210 appinstaller appx appxbundle aml amlx cwl dcm msix msixbundle one onea xsf fbx dcmp ggs gdraw gform gjam gmap gscript gsite xdcf
sfd-hdstx vdx bdo n-gage brushset brush drm xhtm uo vsdx vtx blend ipynb vbox-extpack lottie adts m4b dib dpx jaii jais jxl jfif btf dng disposition-notification
mht mhtml jt step stp stpnc p21 bary cld pyo pyox usda wgsl m2t m2ts`;

/* The types Bun gives another value than their own name */
const TYPES = new Map([
    ['application/javascript', 'text/javascript;charset=utf-8'], ['application/json', 'application/json;charset=utf-8'], ['text/css', 'text/css;charset=utf-8'],
    ['text/html', 'text/html;charset=utf-8'], ['text/javascript', 'text/javascript;charset=utf-8'], ['text/jsx', 'text/javascript;charset=utf-8'],
    ['text/plain', 'text/plain;charset=utf-8']
]);

let extensions = null;
const typeOfKey = (key) => {
    const dot = key.lastIndexOf('.');
    if (dot === -1) return 'application/octet-stream';
    const extension = key.slice(dot + 1).toLowerCase();
    if (extensions === null) {
        extensions = new Map(OTHER_TYPES.split(/\s+/).map((entry) => entry.split('=')));
        for (const name of UNKNOWN_EXTENSIONS.split(/\s+/)) extensions.set(name, '');
        for (const [name, type] of extensions) extensions.set(name, TYPES.get(type) || type || 'application/octet-stream');
    }
    let type = extensions.get(extension);
    if (type === undefined) {
        type = /^[a-z0-9_-]+$/.test(extension) && require('./express/lib/mime-types.js').lookup('.' + extension) || 'application/octet-stream';
        type = TYPES.get(type) || type;
        /* only so many, as a name can end in anything */
        if (extensions.size < 2000) extensions.set(ownString(extension), type);
    }
    return type;
};

/* The type of a Blob: lower case, and nothing at all when it is not printable ASCII */
const normalizeType = (type) => TYPES.get(type) || (/^[\x20-\x7e]*$/.test(type) ? type.toLowerCase() : '');

/* ---------------------------------------------- signatures ---------------------------------------------- */

/* The time of a request, kept for the second it is of */
let second = 0;
let timestamp = '';
let day = '';
const tick = () => {
    const now = Math.floor(Date.now() / 1000);
    if (now === second) return;
    second = now;
    timestamp = new Date(now * 1000).toISOString().replace(/[-:]|\.\d+/g, '');
    day = timestamp.slice(0, 8);
};

/* An HMAC is two hashes over blocks the key is mixed into. With the blocks kept ready and crypto.hash(), which
 * needs no object, one costs half of what createHmac() does. `room` is for what is hashed behind the block. */
const keyBlock = (key, pad, room) => {
    const block = Buffer.alloc(64 + room);
    block.fill(pad, 0, 64);
    for (let i = 0; i < key.length; i++) block[i] ^= key[i];
    return block;
};

/* The keys requests are signed with, by region and secret: they are the same for all requests of a day */
const signers = new Map();
let signersOf = '';

const signerOf = (secret, region) => {
    if (signersOf !== day || signers.size >= 256) {
        signers.clear();
        signersOf = day;
    }
    const name = region + '\n' + secret;
    let signer = signers.get(name);
    if (signer === undefined) {
        let key = Buffer.from('AWS4' + secret);
        for (const part of [day, region, 's3', 'aws4_request']) key = crypto.createHmac('sha256', key).update(part).digest();
        /* The text that is signed is 124 characters and the region */
        const hashAt = 124 + Buffer.byteLength(region);
        const inner = keyBlock(key, 0x36, hashAt);
        /* All of it but the time and the hash is the same for each request */
        inner.latin1Write('AWS4-HMAC-SHA256\n', 64);
        inner.write(`\n${day}/${region}/s3/aws4_request\n`, 97);
        signer = { inner, outer: keyBlock(key, 0x5c, 32), hashAt, second: 0 };
        signers.set(name, signer);
    }
    return signer;
};

const sign = (config, region, canonical) => {
    const signer = signerOf(config.secretAccessKey, region);
    const block = signer.inner;
    if (signer.second !== second) {
        signer.second = second;
        block.latin1Write(timestamp, 81);
    }
    block.latin1Write(crypto.hash('sha256', canonical, 'hex'), signer.hashAt);
    signer.outer.latin1Write(crypto.hash('sha256', block, 'latin1'), 64);
    return crypto.hash('sha256', signer.outer, 'hex');
};

const guessRegion = (endpoint) => {
    if (endpoint === '') return 'us-east-1';
    const end = endpoint.indexOf('.amazonaws.com');
    const start = endpoint.indexOf('s3.');
    if (endpoint.endsWith('.r2.cloudflarestorage.com') || end === -1 || start === -1) return 'auto';
    return end >= start + 3 ? endpoint.slice(start + 3, end) : 'us-east-1';
};

/* The host, the region and the start of the path of the requests of a configuration. `bucket` is the encoded
 * one, or null when the first part of each key names it. */
const placeOf = (config) => {
    const region = config.region || guessRegion(config.endpoint);
    const bucket = trimSlashes(config.bucket);
    let host = config.endpoint;
    let prefix = '';
    if (host === '') {
        if (!/^[A-Za-z0-9\-._]+$/.test(region)) throw INVALID_ENDPOINT;
        host = `s3.${region}.amazonaws.com`;
        if (config.virtualHosted) {
            const label = encodePath(bucket);
            if (label === '' || label.includes('/') || label.length > 63) throw INVALID_ENDPOINT;
            host = label + '.' + host;
        }
    } else {
        if (host.length >= 2048) throw INVALID_ENDPOINT;
        const slash = host.indexOf('/');
        if (slash !== -1) {
            prefix = host.slice(slash);
            host = host.slice(0, slash);
        }
    }
    if (LINE_BREAK.test(config.accessKeyId + region + host)) throw INVALID_SIGNATURE;
    let start = prefix + '/';
    if (!config.virtualHosted) {
        const name = encodePath(bucket);
        if (name.length > 63) throw INVALID_PATH;
        start = config.bucket === '' ? null : `${prefix}/${name}/`;
    }
    return { region, host, prefix, start, origin: null };
};

/* The path of a request for a key, percent-encoded. An empty key is the bucket itself. */
const locate = (config, key, bucketItself) => {
    if (config.accessKeyId === '' || config.secretAccessKey === '') throw MISSING_CREDENTIALS;
    let { start, prefix } = config.place === null ? { start: '', prefix: '' } : config.place;
    let name = withoutProtocol(key);
    if (!config.virtualHosted && config.bucket === '') {
        if (name === key && name !== '' && isSlash(name.charCodeAt(0))) name = name.slice(1);
        let end = name.indexOf('/', 1);
        if (end === -1) end = name.indexOf('\\', 1);
        if (end === -1) throw INVALID_PATH;
        start = encodePath(trimSlashes(name.slice(0, end)));
        if (start.length > 63) throw INVALID_PATH;
        name = name.slice(end + 1);
    }
    const path = encodePath(trimSlashes(name));
    if ((path === '' && !bucketItself) || path.length > 1024) throw INVALID_PATH;
    if (config.place === null) {
        config.place = placeOf(config);
        prefix = config.place.prefix;
    }
    const full = config.place.start === null ? `${prefix}/${start}/${path}` : config.place.start + path;
    if (full.length > 1089) throw INVALID_PATH;
    return full;
};

/* ---------------------------------------------- requests ---------------------------------------------- */

const ACCEPT_ENCODING = parseInt(process.versions.node) >= 24 ? 'gzip, deflate, br, zstd' : 'gzip, deflate, br';
const COMMON_HEADERS = `Connection: keep-alive\r\nUser-Agent: uWebSockets.js\r\nAccept: */*\r\nAccept-Encoding: ${ACCEPT_ENCODING}\r\n`;

/* A value of a header as the characters its UTF-8 bytes are in latin1, which is how the head is written */
const ASCII = /^[\x00-\x7f]*$/;
const toBytes = (value) => (ASCII.test(value) ? value : Buffer.from(value).latin1Slice());

/* What a request can carry besides its key; the properties are those of a configuration */
const NOTHING = { type: '', range: '', disposition: '', encoding: '', acl: '', storageClass: '' };

/* The lines of the head from the signature on. The headers that are signed are in the order of their names. */
const signedHead = (config, method, path, query, extra) => {
    tick();
    const { region, host } = config.place;
    const { sessionToken, requestPayer } = config;
    const { disposition, encoding, acl, storageClass } = extra;
    let names = 'host;x-amz-content-sha256;x-amz-date';
    let values = `host:${host}\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:${timestamp}\n`;
    let lines = '';
    if (acl !== '') {
        names = 'host;x-amz-acl;x-amz-content-sha256;x-amz-date';
        values = `host:${host}\nx-amz-acl:${acl}\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:${timestamp}\n`;
        lines = `x-amz-acl: ${acl}\r\n`;
    }
    if (requestPayer) {
        names += ';x-amz-request-payer';
        values += 'x-amz-request-payer:requester\n';
    }
    if (sessionToken !== '') {
        if (LINE_BREAK.test(sessionToken)) throw INVALID_SIGNATURE;
        names += ';x-amz-security-token';
        values += `x-amz-security-token:${sessionToken}\n`;
        lines += `x-amz-security-token: ${toBytes(sessionToken)}\r\n`;
    }
    if (storageClass !== '') {
        names += ';x-amz-storage-class';
        values += `x-amz-storage-class:${storageClass}\n`;
        lines += `x-amz-storage-class: ${storageClass}\r\n`;
    }
    if (encoding !== '') {
        names = 'content-encoding;' + names;
        values = `content-encoding:${encoding}\n${values}`;
    }
    if (disposition !== '') {
        names = 'content-disposition;' + names;
        values = `content-disposition:${disposition}\n${values}`;
        lines += `content-disposition: ${toBytes(disposition)}\r\n`;
    }
    if (encoding !== '') lines += `content-encoding: ${toBytes(encoding)}\r\n`;
    if (requestPayer) lines += 'x-amz-request-payer: requester\r\n';
    if (extra.range !== '') lines += `range: ${extra.range}\r\n`;
    else if (extra.type !== '') lines += `Content-Type: ${extra.type}\r\n`;
    const signature = sign(config, region, `${method}\n${path}\n${query}\n${values}\n${names}\nUNSIGNED-PAYLOAD`);
    return `x-amz-content-sha256: UNSIGNED-PAYLOAD\r\nx-amz-date: ${timestamp}\r\nHost: ${host}\r\nAuthorization: AWS4-HMAC-SHA256 Credential=${toBytes(config.accessKeyId)}/${day}/${toBytes(region)}/s3/aws4_request, SignedHeaders=${names}, Signature=${signature}\r\n${lines}${COMMON_HEADERS}`;
};

/* A server, or a server behind a proxy, and the connections to it nothing is under way on */
class Origin {
    constructor(secure, host, tls) {
        this.secure = secure;
        this.host = host;
        this.tls = tls;
        const url = new URL((secure ? 'https://' : 'http://') + host);
        this.hostname = url.hostname.replace(/^\[|\]$/g, '');
        this.port = Number(url.port) || (secure ? 443 : 80);
        this.proxy = proxyFor(this);
        this.idle = [];
        this.connections = 0;
    }
}

/* By scheme and host; those of a client with its own `tls` option are by that object */
const origins = new Map();
const tlsOrigins = new WeakMap();

const originOf = (secure, host, tls) => {
    let map = origins;
    if (secure && tls !== undefined) {
        map = tlsOrigins.get(tls);
        if (map === undefined) tlsOrigins.set(tls, (map = new Map()));
    }
    const name = (secure ? 's' : '') + host;
    let origin = map.get(name);
    if (origin === undefined) {
        origin = new Origin(secure, host, tls);
        map.set(name, origin);
    }
    return origin;
};

/* The addresses and networks in NO_PROXY */
const inNetwork = (entry, hostname, family) => {
    const slash = entry.indexOf('/');
    const address = entry.slice(0, slash).replace(/^\[|\]$/g, '');
    const entryFamily = net.isIP(address);
    const bits = entry.slice(slash + 1);
    if (entryFamily === 0 || entryFamily !== family || !/^\d+$/.test(bits) || Number(bits) > (family === 4 ? 32 : 128)) return false;
    const list = new net.BlockList();
    list.addSubnet(address, Number(bits), 'ipv' + family);
    return list.check(hostname, 'ipv' + family);
};

const isDirect = (list, hostname, port) => {
    const host = hostname.replace(/\.$/, '').toLowerCase();
    const family = net.isIP(host);
    return list.split(/[, \t\r\n]+/).some((entry) => {
        if (entry === '') return false;
        if (entry === '*') return true;
        if (entry.includes('/')) return family !== 0 && inNetwork(entry, host, family);
        const [, name, entryPort] = /^\[(.*)\](?::(.*))?$/.exec(entry) || /^([^:]*):([^:]*)$/.exec(entry) || [null, entry];
        if (entryPort !== undefined && Number(entryPort) !== port) return false;
        const suffix = name.replace(/^\*?\./, '').replace(/\.$/, '').toLowerCase();
        return suffix !== '' && (host === suffix || (family === 0 && host.endsWith('.' + suffix)));
    });
};

/* The proxy the environment names for a server, or null */
const proxyFor = ({ secure, hostname, port }) => {
    const { env } = process;
    const read = (name) => [env[name], env[name.toUpperCase()]].find((value) => value && value !== '""' && value !== "''");
    const proxy = read(secure ? 'https_proxy' : 'http_proxy') || read('all_proxy');
    if (!proxy || isDirect(read('no_proxy') || '', hostname, port)) return null;
    let url = null;
    try {
        url = new URL(proxy.includes('://') ? proxy : 'http://' + proxy);
    } catch { /* told about by the request */ }
    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return { unsupported: true };
    const user = url.username || url.password ? decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password) : '';
    return {
        unsupported: false, secure: url.protocol === 'https:', hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
        authorization: user === '' ? '' : `Proxy-Authorization: Basic ${Buffer.from(user).toString('base64')}\r\n`
    };
};

/* One request, over its redirects and the one time it is sent again. `body` is null, bytes, or an object with a
 * `size` and `chunks()`. `done` is called once, with the code and message of what went wrong or with the response; the bytes of
 * the body in the response are only good until it returns. With a `sink` the body of a success goes there. */
class Exchange {
    constructor(origin, method, target, head, body, sink, done) {
        this.origin = origin;
        this.method = method;
        this.target = target;
        this.head = head;
        this.body = body;
        this.sink = sink;
        this.done = done;
        this.connection = null;
        this.redirects = MAX_REDIRECTS;
        this.again = true;
        this.inflate = null;
        this.settled = false;
    }

    /* Gives it up; nobody is told */
    abort() {
        if (this.settled) return;
        this.settled = true;
        if (this.inflate !== null) this.inflate.destroy();
        if (this.connection !== null) this.connection.drop();
        else {
            const at = waiting.indexOf(this);
            if (at !== -1) waiting.splice(at, 1);
        }
    }

    fail(code, message = UNKNOWN_MESSAGE) {
        if (this.settled) return;
        this.settled = true;
        if (this.inflate !== null) this.inflate.destroy();
        this.done({ code, message }, null);
    }

    pause() {
        if (this.connection !== null) this.connection.pause();
    }

    resume() {
        if (this.inflate !== null) this.inflate.resume();
        else if (this.connection !== null) this.connection.resume();
    }

    /* Every byte of the body has arrived */
    finish(response, body) {
        if (this.settled) return;
        if (response.encoding === '' || (this.inflate === null && body.length === 0)) {
            this.settled = true;
            response.body = body;
            this.done(null, response);
        } else if (this.inflate !== null) {
            this.inflate.end();
        } else {
            /* the bytes may be those of the buffer all connections read into */
            const { whole, failure } = decompressor(response.encoding, body);
            whole(Buffer.from(body), (error, bytes) => {
                if (error) return this.fail(error.code === 'ERR_BUFFER_TOO_LARGE' ? 'OutOfMemory' : failure);
                if (this.settled) return;
                this.settled = true;
                response.body = bytes;
                this.done(null, response);
            });
        }
    }

    /* Bytes of the body for the sink. False when it has enough for now. */
    deliver(response, bytes) {
        if (response.encoding === '') return this.sink.data(bytes);
        if (this.inflate === null) {
            const { stream, failure } = decompressor(response.encoding, bytes);
            const inflate = (this.inflate = stream());
            inflate.on('data', (chunk) => {
                if (!this.settled && !this.sink.data(chunk)) inflate.pause();
            });
            inflate.on('drain', () => {
                if (this.connection !== null) this.connection.resume();
            });
            inflate.on('error', () => {
                if (this.connection !== null) this.connection.drop();
                this.fail(failure);
            });
            inflate.on('end', () => {
                if (this.settled) return;
                this.settled = true;
                response.body = EMPTY;
                this.done(null, response);
            });
        }
        return this.inflate.write(Buffer.from(bytes));
    }
}

/* The zstd of Node.js 22 does not tell that the end is missing, nor that there is more: an object would come out
 * shorter without an error. There it stays compressed, as with an encoding that is not known. */
let zstd = null;
const readsZstd = () => {
    if (zstd === null) {
        try {
            require('zlib').zstdDecompressSync(Buffer.from('KLUv/Q==', 'base64'));
            zstd = false;
        } catch (error) {
            zstd = error.code === 'Z_BUF_ERROR';
        }
    }
    return zstd;
};

const decompressor = (encoding, bytes) => {
    const zlib = require('zlib');
    switch (encoding) {
        case 'gzip': return { whole: zlib.gunzip, stream: zlib.createGunzip, failure: 'ZlibError' };
        case 'br': return { whole: zlib.brotliDecompress, stream: zlib.createBrotliDecompress, failure: 'BrotliDecompressionError' };
        case 'zstd': return { whole: zlib.zstdDecompress, stream: zlib.createZstdDecompress, failure: 'ZstdDecompressionError' };
        /* some send deflate without the zlib header it has to have */
        default: return (bytes[0] & 15) === 8
            ? { whole: zlib.inflate, stream: zlib.createInflate, failure: 'ZlibError' }
            : { whole: zlib.inflateRaw, stream: zlib.createInflateRaw, failure: 'ZlibError' };
    }
};

let active = 0;
const waiting = [];

const start = (exchange) => {
    if (active >= MAX_REQUESTS) waiting.push(exchange);
    else dispatch(exchange);
};

const dispatch = (exchange) => {
    active++;
    const { origin } = exchange;
    const connection = origin.idle.pop();
    if (connection !== undefined) connection.take(exchange);
    else if (origin.proxy !== null && origin.proxy.unsupported) {
        active--;
        process.nextTick(() => exchange.fail('UnsupportedProxyProtocol'));
    } else new Connection(origin).open(exchange);
};

const next = () => {
    active--;
    while (active < MAX_REQUESTS && waiting.length > 0) dispatch(waiting.shift());
};

/* What every connection reads into while it does not know better. A read is worked through before the next one. */
const shared = Buffer.allocUnsafeSlow(64 * 1024);

const CONNECTING = 0, IDLE = 1, HEAD = 2, LENGTH = 3, CHUNKED = 4, UNTIL_END = 5, CLOSED = 6;

const dial = (secure, host, port, options) => {
    /* Not every resolver knows that the names below localhost are this machine (RFC 6761) */
    if (host.endsWith('.localhost')) {
        if (secure) options = { servername: host, ...options };
        host = 'localhost';
    }
    if (!secure) return net.connect({ ...options, host, port, noDelay: true });
    return require('tls').connect({ host, port, noDelay: true, servername: net.isIP(host) === 0 ? host : undefined, ALPNProtocols: ['http/1.1'], ...options });
};

class Connection {
    constructor(origin) {
        this.origin = origin;
        this.socket = null;
        this.exchange = null;
        this.state = CONNECTING;
        /* a request was answered on it */
        this.used = false;
        this.paused = false;
        /* the body of the request is still being sent */
        this.sending = false;
        this.response = null;
        /* of a head or a line that has not arrived completely */
        this.partial = null;
        /* the bytes of the body that are still to come */
        this.left = 0;
        /* where the body goes, and how much of it there is */
        this.target = null;
        this.filled = 0;
        this.chunks = null;
        /* the buffer the next read goes to */
        this.room = shared;
        this.phase = 0;
    }

    open(exchange) {
        this.exchange = exchange;
        exchange.connection = this;
        this.origin.connections++;
        const { proxy, secure, hostname, port, tls } = this.origin;
        if (proxy !== null && secure) return this.tunnel(proxy);
        const onread = { buffer: () => this.room, callback: (length, buffer) => this.read(length, buffer) };
        const socket = proxy === null ? dial(secure, hostname, port, { ...tls, onread }) : dial(proxy.secure, proxy.hostname, proxy.port, { onread });
        this.watch(socket, proxy === null ? secure : proxy.secure, () => this.take(this.exchange));
    }

    /* A secure server behind a proxy: the connection to the server goes through one to the proxy */
    tunnel(proxy) {
        const { hostname, port, tls } = this.origin;
        const outer = dial(proxy.secure, proxy.hostname, proxy.port, {});
        const name = (net.isIP(hostname) === 6 ? `[${hostname}]` : hostname) + ':' + port;
        let reply = '';
        const answered = (chunk) => {
            reply += chunk.latin1Slice();
            const end = reply.indexOf('\r\n\r\n');
            if (end === -1) {
                if (reply.length > MAX_HEAD) this.close('ResponseHeadersTooLarge');
                return;
            }
            const response = parseHead(reply.slice(0, end));
            if (typeof response === 'string') return this.close(response);
            /* the server speaks after the client, so nothing can be behind it */
            if (response.status < 200 || response.status > 299 || end + 4 !== reply.length) return this.close('ProxyConnectFailed');
            outer.off('data', answered);
            const socket = dial(true, hostname, port, { ...tls, socket: outer });
            socket.on('data', (chunk) => {
                for (let at = 0; at < chunk.length && this.state !== CLOSED;) {
                    const { room } = this;
                    const length = chunk.copy(room, 0, at);
                    this.read(length, room);
                    at += length;
                }
            });
            this.watch(socket, true, () => this.take(this.exchange));
        };
        outer.on('data', answered);
        this.watch(outer, proxy.secure, () => outer.write(`CONNECT ${name} HTTP/1.1\r\nHost: ${name}\r\n${proxy.authorization}\r\n`, 'latin1'));
    }

    watch(socket, secure, ready) {
        this.socket = socket;
        socket.setTimeout(IDLE_TIMEOUT);
        /* Nothing is written before the certificate is verified: what is written earlier goes out as soon as the
         * handshake is over */
        socket.once(secure ? 'secureConnect' : 'connect', ready);
        const told = (tell) => (argument) => {
            if (this.socket === socket) tell(argument);
        };
        socket.on('error', told((error) => this.close(codeOf(error))));
        socket.on('end', told(() => this.end()));
        socket.on('close', told(() => this.close('ConnectionClosed')));
        socket.on('timeout', told(() => {
            if (!this.paused) this.close('Timeout');
        }));
    }

    /* Sends a request */
    take(exchange) {
        if (this.state === IDLE) this.socket.ref();
        this.exchange = exchange;
        exchange.connection = this;
        this.state = HEAD;
        const { socket } = this;
        const { method, body, origin: { proxy, secure, host } } = exchange;
        let head = `${method} ${proxy === null || secure ? exchange.target : 'http://' + host + exchange.target} HTTP/1.1\r\n${exchange.head}`;
        if (proxy !== null && !secure) head += proxy.authorization;
        if (body === null) {
            socket.write(method === 'GET' || method === 'HEAD' ? head + '\r\n' : head + 'Content-Length: 0\r\n\r\n', 'latin1');
        } else if (!(body instanceof Uint8Array)) {
            this.send(`${head}Content-Length: ${body.size}\r\n\r\n`, body);
        } else {
            head += `Content-Length: ${body.length}\r\n\r\n`;
            if (body.length <= SMALL_BODY) {
                const message = Buffer.allocUnsafe(head.length + body.length);
                message.latin1Write(head);
                message.set(body, head.length);
                socket.write(message);
            } else {
                socket.cork();
                socket.write(head, 'latin1');
                socket.write(body);
                socket.uncork();
            }
        }
    }

    /* Sends a body that is read while it is sent */
    async send(head, body) {
        const { socket, exchange } = this;
        this.sending = true;
        socket.write(head, 'latin1');
        let size = 0;
        try {
            for await (const chunk of body.chunks()) {
                size += chunk.length;
                if (size > body.size || this.exchange !== exchange) break;
                if (!socket.write(chunk)) await drained(socket);
                if (this.exchange !== exchange) break;
            }
        } catch (error) {
            if (this.exchange === exchange) this.close('RequestBodyLengthMismatch');
            return;
        }
        if (this.exchange !== exchange) return;
        if (size !== body.size) this.close('RequestBodyLengthMismatch');
        else this.sending = false;
    }

    /* `length` bytes arrived in `buffer`. False when no more are wanted for now. */
    read(length, buffer) {
        if (this.state === LENGTH && buffer !== shared) {
            this.filled += length;
            this.left -= length;
            if (this.left === 0) {
                const body = this.target;
                this.target = null;
                this.room = shared;
                this.complete(body, true);
            } else this.room = this.target.subarray(this.filled);
            return !this.paused;
        }
        let at = 0;
        while (at < length) {
            switch (this.state) {
                case HEAD:
                    at = this.readHead(buffer, at, length);
                    break;
                case LENGTH:
                    at = this.readBody(buffer, at, length);
                    break;
                case CHUNKED:
                    at = this.readChunked(buffer, at, length);
                    break;
                case UNTIL_END:
                    this.keep(buffer.subarray(at, length));
                    at = length;
                    break;
                case CLOSED:
                    return false;
                default:
                    /* nobody asked for it */
                    this.close('UnexpectedData');
                    return false;
            }
        }
        return !this.paused;
    }

    /* Puts what is left of an earlier read before the bytes of this one. The end of `needle` is returned. */
    readHead(buffer, at, length) {
        let bytes = buffer;
        let from = at;
        let to = length;
        if (this.partial !== null) {
            bytes = Buffer.concat([this.partial, buffer.subarray(at, length)]);
            from = 0;
            to = bytes.length;
        }
        const end = bytes.indexOf('\r\n\r\n', from, 'latin1');
        if (end === -1 || end + 4 > to) {
            if (to - from > MAX_HEAD) this.close('ResponseHeadersTooLarge');
            else this.partial = Buffer.from(bytes.subarray(from, to));
            return length;
        }
        const behind = length - (to - end - 4);
        this.partial = null;
        const response = parseHead(bytes.latin1Slice(from, end));
        if (typeof response === 'string') {
            this.close(response);
            return length;
        }
        if (response.status < 200) {
            if (response.status === 101) this.close('UnrequestedUpgrade');
            return behind;
        }
        this.response = response;
        const { exchange } = this;
        if (response.location !== '' && (response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308)) {
            this.redirect();
            return length;
        }
        if (exchange.method === 'HEAD' || response.status === 204 || response.status === 304) {
            response.encoding = '';
            this.complete(EMPTY, behind === length);
            return length;
        }
        const streamed = exchange.sink !== null && (response.status === 200 || response.status === 206);
        this.phase = 0;
        this.filled = 0;
        this.chunks = streamed ? null : [];
        if (response.chunked) this.state = CHUNKED;
        else if (response.length === -1) this.state = UNTIL_END;
        else if (response.length === 0) {
            this.complete(EMPTY, behind === length);
            return length;
        } else {
            this.state = LENGTH;
            this.left = response.length;
            if (!streamed && length - behind < response.length) {
                /* Read right into the buffer the caller gets. One the system has no memory for is none we wait for. */
                try {
                    this.target = Buffer.allocUnsafeSlow(response.length);
                } catch {
                    this.close('OutOfMemory');
                    return length;
                }
            }
        }
        return behind;
    }

    /* Of a body whose length is known, what shares a read with the head, or all of it with a sink */
    readBody(buffer, at, length) {
        const take = Math.min(this.left, length - at);
        const bytes = buffer.subarray(at, at + take);
        this.left -= take;
        if (this.target !== null) {
            this.target.set(bytes, this.filled);
            this.filled += take;
            if (this.left === 0) {
                const body = this.target;
                this.target = null;
                this.complete(body, at + take === length);
                return length;
            }
            this.room = this.target.subarray(this.filled);
        } else if (this.left === 0 && this.chunks !== null) {
            this.complete(bytes, at + take === length);
            return length;
        } else this.keep(bytes);
        if (this.left > 0) return at + take;
        this.complete(EMPTY, at + take === length);
        return length;
    }

    /* A part of a body without a known length, or one for the sink */
    keep(bytes) {
        if (bytes.length === 0) return;
        if (this.chunks === null) {
            if (!this.exchange.deliver(this.response, bytes)) this.pause();
        } else {
            this.chunks.push(Buffer.from(bytes));
            this.filled += bytes.length;
        }
    }

    /* phase 0 is the line of a chunk, 1 its bytes, 2 the line end behind them, 3 the trailers */
    readChunked(buffer, at, length) {
        if (this.phase === 1) {
            const take = Math.min(this.left, length - at);
            this.keep(buffer.subarray(at, at + take));
            this.left -= take;
            if (this.left === 0) this.phase = 2;
            return at + take;
        }
        let line = buffer.indexOf(10, at);
        if (line === -1 || line >= length) {
            this.partial = Buffer.concat([this.partial || EMPTY, buffer.subarray(at, length)]);
            if (this.partial.length > MAX_HEAD) this.close('InvalidHTTPResponse');
            return length;
        }
        let text = buffer.latin1Slice(at, line);
        if (this.partial !== null) {
            text = this.partial.latin1Slice() + text;
            this.partial = null;
        }
        line++;
        if (!text.endsWith('\r')) {
            this.close('InvalidHTTPResponse');
            return length;
        }
        text = text.slice(0, -1);
        if (this.phase === 0) {
            const size = /^([0-9a-fA-F]{1,13})[ \t]*(?:;.*)?$/.exec(text);
            if (size === null) {
                this.close('InvalidHTTPResponse');
                return length;
            }
            this.left = parseInt(size[1], 16);
            this.phase = this.left === 0 ? 3 : 1;
        } else if (this.phase === 2) {
            if (text !== '') {
                this.close('InvalidHTTPResponse');
                return length;
            }
            this.phase = 0;
        } else if (text === '') {
            this.complete(null, line === length);
            return length;
        }
        return line;
    }

    /* The whole response is there. `alone` is whether nothing came behind it. */
    complete(body, alone) {
        const { exchange, response, socket } = this;
        if (body === null) {
            if (this.chunks === null) body = EMPTY;
            else body = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.filled);
        }
        this.exchange = null;
        this.response = null;
        this.chunks = null;
        exchange.connection = null;
        if (alone && response.keepAlive && !this.sending && socket.writableLength === 0 && !socket.destroyed && this.state !== UNTIL_END) {
            this.used = true;
            this.state = IDLE;
            if (this.paused) this.resume();
            this.origin.idle.push(this);
            socket.unref();
        } else this.destroy();
        next();
        exchange.finish(response, body);
    }

    /* To where the response says the object is. What vouches for the client goes to no other server. */
    redirect() {
        const { exchange, response } = this;
        const { origin } = exchange;
        if (exchange.redirects === 0) return this.close('TooManyRedirects');
        let url;
        try {
            url = new URL(Buffer.from(response.location, 'latin1').toString(), `${origin.secure ? 'https' : 'http'}://${origin.host}${exchange.target}`);
        } catch {
            return this.close('RedirectURLInvalid');
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return this.close('UnsupportedRedirectProtocol');
        exchange.redirects--;
        exchange.again = true;
        const secure = url.protocol === 'https:';
        let names = [];
        if ((response.status === 303 && exchange.method !== 'GET' && exchange.method !== 'HEAD') || ((response.status === 301 || response.status === 302) && exchange.method === 'POST')) {
            exchange.method = 'GET';
            exchange.body = null;
            names = ['content-encoding', 'content-type'];
        }
        const same = secure === origin.secure && url.host === origin.host;
        if (!same) {
            names.push('host');
            /* the same server, now over TLS, is still the same */
            const port = Number(url.port) || (secure ? 443 : 80);
            const upgrade = secure && !origin.secure && url.hostname === new URL('http://' + origin.host).hostname && (port === origin.port || (port === 443 && origin.port === 80));
            if (!upgrade) names.push('authorization', 'x-amz-security-token');
        }
        if (names.length > 0) {
            exchange.head = exchange.head.split('\r\n').filter((line) => !names.includes(line.slice(0, line.indexOf(':')).toLowerCase())).join('\r\n');
        }
        if (!same) {
            exchange.head = exchange.head.replace('Accept-Encoding:', `Host: ${url.host}\r\nAccept-Encoding:`);
            exchange.origin = originOf(secure, url.host, secure ? origin.tls : undefined);
        }
        exchange.target = url.pathname + url.search;
        this.exchange = null;
        exchange.connection = null;
        /* it may have a body nobody wants */
        this.destroy();
        next();
        start(exchange);
    }

    end() {
        if (this.state === UNTIL_END) this.complete(null, false);
        else this.close('ConnectionClosed');
    }

    /* The connection is gone or useless. What was under way on it fails with `code`, or is sent once more when the
     * server may have closed a kept connection before it saw the request. */
    close(code) {
        if (this.state === CLOSED) return;
        const { exchange, state } = this;
        const unseen = state === HEAD && this.used && this.partial === null && code === 'ConnectionClosed';
        this.destroy();
        if (exchange === null) return;
        this.exchange = null;
        exchange.connection = null;
        next();
        if (unseen && exchange.again && exchange.method !== 'POST') {
            exchange.again = false;
            start(exchange);
        } else exchange.fail(code);
    }

    destroy() {
        if (this.state === IDLE) {
            const at = this.origin.idle.indexOf(this);
            if (at !== -1) this.origin.idle.splice(at, 1);
        }
        this.state = CLOSED;
        this.target = this.chunks = this.partial = null;
        this.room = shared;
        this.socket.destroy();
        const { origin } = this;
        if (--origin.connections === 0) {
            const map = origin.tls === undefined ? origins : tlsOrigins.get(origin.tls);
            const name = (origin.secure ? 's' : '') + origin.host;
            if (map.get(name) === origin) map.delete(name);
        }
    }

    /* Given up by the one who asked */
    drop() {
        this.exchange = null;
        this.destroy();
        next();
    }

    /* Nobody reads: that alone keeps no process running */
    pause() {
        if (this.paused || this.state === CLOSED) return;
        this.paused = true;
        this.socket.pause();
        this.socket.unref();
    }

    resume() {
        if (!this.paused || this.state === CLOSED) return;
        this.paused = false;
        this.socket.ref();
        this.socket.resume();
    }
}

const drained = (socket) => new Promise((resolve) => {
    const done = () => {
        socket.off('drain', done);
        socket.off('close', done);
        resolve();
    };
    socket.on('drain', done);
    socket.on('close', done);
});

/* What Bun calls the errors of a socket. Those of a certificate have the same code in both. */
const codeOf = (error) => {
    switch (error.code) {
        case 'ECONNREFUSED': return 'ConnectionRefused';
        case 'ECONNRESET':
        case 'EPIPE': return 'ConnectionClosed';
        case 'ETIMEDOUT': return 'Timeout';
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
        case 'EAI_FAIL':
        case 'EAI_NODATA': return 'DNSResolveFailed';
        default: return typeof error.code === 'string' ? error.code : 'ConnectionClosed';
    }
};

/* A list of tokens of a header, lower case */
const tokens = (value) => value.toLowerCase().split(',').map((token) => token.trim()).filter((token) => token !== '');

/* The status and the headers a client of S3 looks at, or the code of what is wrong with the head */
const parseHead = (text) => {
    if (!/^HTTP\/1\.[01] [1-9]\d\d(?: |\r|$)/.test(text)) return 'Malformed_HTTP_Response';
    const response = {
        status: Number(text.slice(9, 12)), keepAlive: text.charCodeAt(7) === 49, length: -1, chunked: false,
        etag: '', lastModified: '', type: '', location: '', encoding: '', body: EMPTY
    };
    let at = text.indexOf('\r\n');
    while (at !== -1) {
        const from = at + 2;
        at = text.indexOf('\r\n', from);
        const end = at === -1 ? text.length : at;
        /* the length of the name. One of a later line where this line has none */
        const colon = text.indexOf(':', from) - from;
        if (colon < 1 || from + colon >= end || text.charCodeAt(from) <= 32 || text.charCodeAt(from + colon - 1) <= 32) return 'Malformed_HTTP_Response';
        /* the names that matter differ in their length */
        if (colon !== 4 && colon !== 8 && colon !== 10 && (colon < 12 || colon > 17)) continue;
        const name = text.slice(from, from + colon).toLowerCase();
        const value = text.slice(from + colon + 1, end).trim();
        switch (name) {
            case 'etag':
                response.etag = value;
                break;
            case 'location':
                response.location = value;
                break;
            case 'connection': {
                const list = tokens(value);
                if (list.includes('close')) response.keepAlive = false;
                else if (list.includes('keep-alive') && text.charCodeAt(7) === 48) response.keepAlive = true;
                break;
            }
            case 'content-type':
                response.type = value;
                break;
            case 'last-modified':
                response.lastModified = value;
                break;
            case 'content-length': {
                const length = /^\d{1,16}$/.test(value) ? Number(value) : -1;
                if (length === -1 || length > Number.MAX_SAFE_INTEGER || (response.length !== -1 && response.length !== length)) return 'InvalidContentLength';
                response.length = length;
                break;
            }
            case 'content-encoding': {
                const list = tokens(value).filter((token) => token !== 'identity');
                const encoding = list.length === 1 && response.encoding === '' ? list[0].replace(/^x-gzip$/, 'gzip') : '?';
                response.encoding = list.length === 0 ? response.encoding : ['gzip', 'deflate', 'br', 'zstd'].includes(encoding) ? encoding : '?';
                break;
            }
            case 'transfer-encoding':
                if (response.chunked || value.toLowerCase() !== 'chunked') return 'UnsupportedTransferEncoding';
                response.chunked = true;
                break;
        }
    }
    if (response.encoding === '?' || (response.encoding === 'zstd' && !readsZstd())) response.encoding = '';
    /* a response of which the length is told in two ways is read as chunked, and nothing is read behind it */
    if (response.chunked && response.length !== -1) response.keepAlive = false;
    return response;
};

/* Signs and sends a request for a key; an empty one is the bucket. What prevents it is told by `done` as well, later. */
const request = (config, method, key, query, extra, body, sink, done) => {
    let exchange;
    try {
        const path = locate(config, key, method === 'GET' && query !== '');
        const head = signedHead(config, method, path, query, extra);
        const { place } = config;
        if (place.origin === null || place.origin.connections === 0) place.origin = originOf(!config.insecure, place.host, config.tls);
        exchange = new Exchange(place.origin, method, query === '' ? path : `${path}?${query}`, head, body, sink, done);
    } catch (error) {
        if (!(error instanceof SignError) && error.code !== 'ERR_INVALID_URL') throw error;
        exchange = new Exchange(null, method, '', '', null, sink, done);
        const { code, message } = error instanceof SignError ? error : { code: 'InvalidURL', message: UNKNOWN_MESSAGE };
        process.nextTick(() => exchange.fail(code, message));
        return exchange;
    }
    start(exchange);
    return exchange;
};

/* ---------------------------------------------- answers ---------------------------------------------- */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const NOT_XML = /[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]/;

/* Character data with its references resolved; null when it has one XML does not know */
const characters = (text) => {
    if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n');
    if (!text.includes('&')) return text;
    /* The quotes of an ETag */
    if (text.startsWith('&quot;') && text.indexOf('&', 6) === text.length - 6 && text.endsWith('&quot;')) return `"${text.slice(6, -6)}"`;
    text = text.replaceAll('&quot;', '"').replaceAll('&#34;', '"');
    if (!text.includes('&')) return text;
    let valid = true;
    const value = text.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-z]+));|&/g, (_, hexadecimal, decimal, name) => {
        if (name !== undefined && Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
        const code = hexadecimal !== undefined ? parseInt(hexadecimal, 16) : decimal !== undefined ? parseInt(decimal, 10) : 0;
        if (code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
            const character = String.fromCodePoint(code);
            if (!NOT_XML.test(character)) return character;
        }
        valid = false;
        return '';
    });
    return valid ? value : null;
};

const TAG = /<([A-Za-z_:\x80-\uffff][^\s/>"'=<&]*)((?:\s+[^\s/>"'=<&]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
const NO_CHILDREN = [];
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/* No attribute is looked at, but a document with one twice, or with a reference XML does not know, is not well-formed */
const validAttributes = (text) => {
    const names = new Set();
    for (const [, name, double, single] of text.matchAll(ATTRIBUTE)) {
        if (names.has(name) || characters(double ?? single) === null) return false;
        names.add(name);
    }
    return true;
};

/* The elements of a document, as { name, children, text, plain }; null when it is not well-formed, or has a DOCTYPE.
 * `plain` is whether there is only text in it */
const parseXml = (body) => {
    /* then a place in the text is the same place in the bytes */
    const ascii = isAscii(body);
    if (!ascii && !isUtf8(body)) return null;
    const text = ascii ? body.latin1Slice() : body.utf8Slice();
    if (NOT_XML.test(text)) return null;
    const returns = text.includes('\r');
    /* Where the next reference is, or one that was passed */
    let reference = text.indexOf('&');
    const cut = text.includes(']]>');
    const open = [];
    let root = null;
    const first = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    let at = first;
    while (at < text.length) {
        let from = text.indexOf('<', at);
        if (from === -1) from = text.length;
        const top = open.length === 0 ? null : open[open.length - 1];
        if (from > at) {
            const run = text.slice(at, from);
            if (top !== null) {
                const value = characters(run);
                if (value === null || run.includes(']]>')) return null;
                top.text += value;
            } else if (/[^ \t\r\n]/.test(run)) return null;
            at = from;
            continue;
        }
        if (text.charCodeAt(at + 1) === 47) {
            const end = text.indexOf('>', at);
            if (top === null || end === -1 || text.slice(at + 2, end).trimEnd() !== top.name) return null;
            open.pop();
            at = end + 1;
            continue;
        }
        /* What nearly all of a listing is: <Name>text</Name> */
        let end = at + 1;
        for (let c = text.charCodeAt(end) | 32; c > 96 && c < 123; c = text.charCodeAt(end) | 32) end++;
        if (top !== null && end > at + 1 && text.charCodeAt(end) === 62) {
            const name = text.slice(at + 1, end);
            const element = { name, children: NO_CHILDREN, text: '', plain: true };
            top.children.push(element);
            top.plain = false;
            from = text.indexOf('<', end);
            const after = from + 2 + name.length;
            if (from !== -1 && text.charCodeAt(from + 1) === 47 && text.charCodeAt(after) === 62 && text.startsWith(name, from + 2)) {
                /* What a caller keeps: V8 makes a slice of 13 characters or more a view, which keeps all of the text */
                const run = ascii && from - end > 13 ? body.latin1Slice(end + 1, from) : text.slice(end + 1, from);
                element.text = run;
                if (returns || reference !== -1 && reference < from) {
                    element.text = characters(run);
                    if (element.text === null) return null;
                    reference = text.indexOf('&', from);
                }
                if (cut && run.includes(']]>')) return null;
                at = after + 1;
            } else {
                element.children = [];
                open.push(element);
                at = end + 1;
            }
            continue;
        }
        TAG.lastIndex = at;
        const tag = TAG.exec(text);
        if (tag !== null) {
            if (tag[2] !== '' && !validAttributes(tag[2])) return null;
            const element = { name: tag[1], children: [], text: '', plain: true };
            if (top !== null) {
                top.children.push(element);
                top.plain = false;
            } else if (root === null) root = element;
            else return null;
            if (tag[3] === '') open.push(element);
            at = TAG.lastIndex;
            continue;
        }
        const [start, close] = [['<!--', '-->'], ['<?', '?>'], ['<![CDATA[', ']]>']].find(([start]) => text.startsWith(start, at)) || ['', ''];
        const last = start === '' ? -1 : text.indexOf(close, at + start.length);
        if (last === -1) return null;
        if (start === '<![CDATA[') {
            if (top === null) return null;
            top.text += text.slice(at + start.length, last);
        } else {
            if (start === '<!--' ? text.slice(at + 4, last + 1).includes('--') : text.slice(first, at).trim() !== '' && /^<\?xml\s/i.test(text.slice(at, at + 6))) return null;
            if (top !== null) top.plain = false;
        }
        at = last + close.length;
    }
    return open.length === 0 ? root : null;
};

const child = (element, name) => {
    for (const entry of element.children) {
        if (entry.name === name) return entry;
    }
    return undefined;
};
/* The text of an element; undefined when there is none, or when it has more than text in it */
const plainText = (entry) => (entry === undefined || !entry.plain ? undefined : entry.text);
const childText = (element, name) => plainText(child(element, name));
const childNumber = (element, name) => numberOf(childText(element, name));
const numberOf = (text) => {
    if (text !== undefined && text.length <= 15) {
        let number = 0;
        let at = 0;
        for (let digit; at < text.length && (digit = text.charCodeAt(at) - 48) >= 0 && digit <= 9; at++) number = number * 10 + digit;
        if (at === text.length && at > 0) return number;
    }
    if (text === undefined || !/^\s*[+-]?\d+\s*$/.test(text)) return undefined;
    /* as Bun: what a signed integer of 64 bits holds */
    const number = BigInt(text.trim().replace('+', ''));
    return BigInt.asIntN(64, number) === number ? Number(number) : undefined;
};

/* The <Error> of a body, or null */
const errorIn = (body) => {
    if (body.length === 0) return null;
    const root = parseXml(body);
    return root !== null && root.name === 'Error' ? { code: childText(root, 'Code') || '', message: childText(root, 'Message') || '' } : null;
};

/* What a response that is no success rejects with. `missing` is what a 404 says that does not say it itself. */
const failureOf = (response, missing) => {
    const error = errorIn(response.body);
    let code = 'UnknownError';
    let message = response.body.length > 0 ? response.body.utf8Slice() : UNKNOWN_MESSAGE;
    if (error !== null) {
        if (error.message !== '') message = error.message;
        if (error.code !== '') return { code: error.code, message };
    }
    if (missing && response.status === 404) {
        code = 'NoSuchKey';
        message = 'The specified key does not exist.';
    }
    return { code, message };
};

const optional = (object, name, value) => {
    if (value !== undefined) object[name] = value;
};

const listingOf = (body) => {
    const root = parseXml(body);
    if (root === null || root.name !== 'ListBucketResult') return null;
    const result = {};
    optional(result, 'name', childText(root, 'Name'));
    optional(result, 'prefix', childText(root, 'Prefix') || undefined);
    optional(result, 'delimiter', childText(root, 'Delimiter'));
    optional(result, 'startAfter', childText(root, 'StartAfter'));
    optional(result, 'encodingType', childText(root, 'EncodingType'));
    optional(result, 'continuationToken', childText(root, 'ContinuationToken'));
    optional(result, 'nextContinuationToken', childText(root, 'NextContinuationToken'));
    const truncated = (childText(root, 'IsTruncated') || '').trim();
    optional(result, 'isTruncated', truncated === 'true' ? true : truncated === 'false' ? false : undefined);
    optional(result, 'keyCount', childNumber(root, 'KeyCount'));
    optional(result, 'maxKeys', childNumber(root, 'MaxKeys'));
    const contents = [];
    const commonPrefixes = [];
    for (const element of root.children) {
        if (element.name === 'CommonPrefixes') {
            for (const entry of element.children) {
                if (entry.name === 'Prefix' && entry.plain && entry.text !== '') commonPrefixes.push({ prefix: entry.text });
            }
        }
        if (element.name !== 'Contents') continue;
        /* the first of each name, in one walk */
        let key, eTag, algorithm, checksumType, lastModified, size, storageClass, owner;
        for (const entry of element.children) {
            switch (entry.name) {
                case 'Key': key ??= entry; break;
                case 'ETag': eTag ??= entry; break;
                case 'ChecksumAlgorithm': algorithm ??= entry; break;
                case 'ChecksumType': checksumType ??= entry; break;
                case 'LastModified': lastModified ??= entry; break;
                case 'Size': size ??= entry; break;
                case 'StorageClass': storageClass ??= entry; break;
                case 'Owner': owner ??= entry; break;
            }
        }
        if (plainText(key) === undefined) return null;
        const object = { key: key.text };
        optional(object, 'eTag', plainText(eTag));
        if (plainText(algorithm) !== undefined) {
            object.checksumAlgorithm = algorithm.text;
            define(object, 'checksumAlgorithme', algorithm.text, false);
        }
        optional(object, 'checksumType', plainText(checksumType));
        optional(object, 'lastModified', plainText(lastModified));
        optional(object, 'size', numberOf(plainText(size)));
        optional(object, 'storageClass', plainText(storageClass));
        if (owner !== undefined) {
            const id = childText(owner, 'ID') || undefined;
            const displayName = childText(owner, 'DisplayName') || undefined;
            if (id !== undefined || displayName !== undefined) {
                object.owner = {};
                optional(object.owner, 'id', id);
                optional(object.owner, 'displayName', displayName);
            }
        }
        contents.push(object);
    }
    if (contents.length > 0) result.contents = contents;
    if (commonPrefixes.length > 0) result.commonPrefixes = commonPrefixes;
    return result;
};

/* ---------------------------------------------- operations ---------------------------------------------- */

const ignored = () => {};

/* A request of which the response is there at once: `answer` makes the result of a response, or undefined when
 * that is no success */
const call = (config, method, key, path, query, extra, body, missing, answer) => new Promise((resolve, reject) => {
    request(config, method, key, query, extra, body, null, (failure, response) => {
        if (failure === null) {
            let result;
            try {
                result = answer(response);
            } catch (error) {
                return reject(error);
            }
            if (result !== undefined) return resolve(result);
            failure = failureOf(response, missing);
        }
        reject(s3Error(failure.code, failure.message, path));
    });
});

class S3Stat {
    #size;
    #etag;
    #lastModified;
    #type;

    constructor(response) {
        this.#size = response.length === -1 ? 0 : response.length;
        /* copies, which do not keep all of the head */
        this.#etag = ownString(response.etag);
        this.#lastModified = new Date(response.lastModified);
        this.#type = ownString(response.type);
    }

    get size() { return this.#size; }
    get etag() { return this.#etag; }
    get lastModified() { return this.#lastModified; }
    get type() { return this.#type; }
}

const stat = (config, key) => call(config, 'HEAD', key, keyOf(key), '', NOTHING, null, true, (response) => (response.status === 200 ? new S3Stat(response) : undefined));
const size = (config, key) => call(config, 'HEAD', key, keyOf(key), '', NOTHING, null, true, (response) => (response.status === 200 ? Math.max(response.length, 0) : undefined));
const exists = (config, key) => call(config, 'HEAD', key, keyOf(key), '', NOTHING, null, true, (response) => (response.status === 200 ? true : response.status === 404 ? false : undefined));
const remove = (config, key) => call(config, 'DELETE', key, key, '', NOTHING, null, true, (response) => (response.status === 200 || response.status === 204 ? true : undefined));

const rangeOf = (offset, length) => {
    if (length === UNKNOWN_SIZE && offset === 0) return NOTHING;
    return { type: '', range: `bytes=${offset}-${offset + length - (length > 0 ? 1 : 0)}`, disposition: '', encoding: '', acl: '', storageClass: '' };
};

const isDownload = (status) => status === 200 || status === 204 || status === 206;

const download = (config, key, offset, length, read) => call(config, 'GET', key, key, '', rangeOf(offset, length), null, true, (response) => (isDownload(response.status) ? read(response.body) : undefined));

/* A download for whoever takes it piece by piece. `sink.data()` gets the bytes, which are
 * its only until it returns, `done` the error or null. */
const downloadTo = (config, key, offset, length, sink, done) => request(config, 'GET', key, '', rangeOf(offset, length), null, sink, (failure, response) => {
    if (failure === null) {
        if (isDownload(response.status)) return done(null);
        failure = failureOf(response, true);
    }
    done(s3Error(failure.code, failure.message, key));
});

/* A stream nobody has any more: its request is given up */
const abandoned = new FinalizationRegistry((exchange) => exchange.abort());

/* What the request of a stream knows of it: the controller while bytes are wanted, and no more than a weak reference
 * to it when the stream is full, so that one nobody reads any more can be collected */
class StreamSink {
    constructor(controller) {
        this.wanted = controller;
        this.full = null;
    }

    data(chunk) {
        const { wanted } = this;
        wanted.enqueue(new Uint8Array(chunk));
        if (wanted.desiredSize > 0) return true;
        this.full = new WeakRef(wanted);
        this.wanted = null;
        return false;
    }

    end(error) {
        const controller = this.wanted || this.full.deref();
        this.wanted = null;
        if (controller === undefined) return;
        if (error === null) controller.close();
        else controller.error(error);
    }
}

const sinkOf = (config, key, offset, length, sink) => downloadTo(config, key, offset, length, sink, (error) => sink.end(error));

const streamOf = (config, key, offset, length) => {
    let sink = null;
    let exchange = null;
    const stream = new ReadableStream({
        pull(controller) {
            if (sink === null) {
                sink = new StreamSink(controller);
                exchange = sinkOf(config, key, offset, length, sink);
                abandoned.register(stream, exchange);
            } else if (sink.wanted === null) {
                sink.wanted = controller;
                exchange.resume();
            }
        },
        cancel() {
            if (sink === null) return;
            sink.wanted = null;
            exchange.abort();
        }
    }, { highWaterMark: STREAM_BUFFER, size: (chunk) => chunk.byteLength });
    return stream;
};

/* ---------------------------------------------- uploads ---------------------------------------------- */

const WAITING = 0, STARTING = 1, PARTS = 2, SINGLE = 3, FINISHED = 4;

/* Slots for parts under way at once, whatever the queueSize */
const MAX_QUEUE = 64;

/* An upload of which the bytes come one after the other: one PUT when they end before a part is full, parts
 * otherwise. `settle` gets the error or null, `flushed` the bytes that left when there is room again. */
class Upload {
    constructor(config, key, extra, settle, flushed) {
        this.config = config;
        this.key = key;
        this.extra = extra;
        this.settle = settle;
        this.flushed = flushed;
        this.state = WAITING;
        this.ended = false;
        this.bytes = 0;
        this.partSize = config.partSize;
        this.slots = Math.min(config.queueSize, MAX_QUEUE);
        this.retry = config.retry;
        this.id = '';
        this.etags = [];
        /* the parts that are full and wait for a slot, the one that is being filled, and buffers to fill again */
        this.full = [];
        this.part = EMPTY;
        this.filled = 0;
        this.spare = [];
        /* the requests of parts, by slot; null in one that is taken before the upload has its id */
        this.sending = new Set();
    }

    /* Whether there is a free slot, which is when a stream should go on */
    get ready() {
        return this.sending.size < this.slots;
    }

    /* Takes a copy of the bytes */
    write(bytes) {
        if (this.ended) return;
        this.bytes += bytes.length;
        let at = 0;
        while (at < bytes.length) {
            if (this.filled === this.part.length) this.grow(bytes.length - at);
            const take = Math.min(bytes.length - at, this.part.length - this.filled);
            this.part.set(bytes.subarray(at, at + take), this.filled);
            this.filled += take;
            at += take;
            if (this.filled === this.partSize) this.next();
        }
        this.sendParts();
    }

    next() {
        this.full.push({ number: 0, bytes: this.part, tries: this.retry, resent: false });
        this.part = EMPTY;
        this.filled = 0;
    }

    /* The first part grows with what is written, as most uploads end before it is full; others are known to be large */
    grow(wanted) {
        if (this.filled === 0 && this.spare.length > 0) {
            this.part = this.spare.pop();
            return;
        }
        const length = this.state === WAITING && this.full.length === 0 ? Math.min(Math.max(this.filled * 2, this.filled + wanted, 4096), this.partSize) : this.partSize;
        const part = Buffer.allocUnsafeSlow(length);
        this.part.copy(part, 0, 0, this.filled);
        this.part = part;
    }

    end() {
        if (this.ended) return;
        this.ended = true;
        this.spare = [];
        if (this.state === WAITING && this.full.length === 0) {
            this.state = SINGLE;
            this.sendWhole(this.retry);
            return;
        }
        if (this.filled > 0) {
            this.part = this.part.subarray(0, this.filled);
            this.next();
        }
        this.sendParts();
        this.complete();
    }

    ask(method, query, extra, body, missing, done) {
        return request(this.config, method, this.key, query, extra, body, null, (failure, response) => {
            done(failure === null && response.status !== 200 && !(response.status === 204 && method === 'DELETE') ? failureOf(response, missing) : failure, response);
        });
    }

    sendWhole(tries) {
        this.ask('PUT', '', this.extra, this.part.subarray(0, this.filled), false, (failure) => {
            if (this.state === FINISHED) return;
            if (failure === null) {
                this.flushed(this.filled);
                this.state = FINISHED;
                this.part = EMPTY;
                this.settle(null);
            } else if (tries > 0) this.sendWhole(tries - 1);
            else this.fail(this.error(failure));
        });
    }

    error(failure) {
        return s3Error(failure.code, failure.message, this.key);
    }

    /* Gives the parts that are full a slot, as long as there are any */
    sendParts() {
        while (this.full.length > 0 && this.ready && this.state !== FINISHED) {
            const part = this.full.shift();
            part.number = this.etags.push('');
            this.sending.add(part);
            if (this.state === WAITING) this.begin();
            else if (this.state === PARTS) this.sendPart(part);
        }
    }

    begin() {
        this.state = STARTING;
        request(this.config, 'POST', this.key, 'uploads=', this.extra, null, null, (failure, response) => {
            let id = '';
            if (failure === null) {
                if (isDownload(response.status)) {
                    const root = parseXml(response.body);
                    id = (root !== null && root.name === 'InitiateMultipartUploadResult' && childText(root, 'UploadId')) || '';
                    if (!/^[\x21-\x7e]{1,1024}$/.test(id) || /[&#?]/.test(id)) id = '';
                }
                failure = id !== '' || isDownload(response.status) || response.status === 404 ? { code: 'UnknownError', message: 'Failed to initiate multipart upload' } : failureOf(response, false);
            }
            this.id = encode(id);
            if (this.state === FINISHED) {
                if (id !== '') this.rollBack(this.retry);
            } else if (id === '') this.fail(this.error(failure));
            else {
                this.state = PARTS;
                for (const part of this.sending) this.sendPart(part);
            }
        });
    }

    sendPart(part) {
        part.exchange = request(this.config, 'PUT', this.key, `partNumber=${part.number}&uploadId=${this.id}&x-id=UploadPart`, NOTHING, part.bytes, null, (failure, response) => {
            if (this.state === FINISHED) return;
            if (failure === null && response.status !== 206) {
                const error = errorIn(response.body);
                if (response.status !== 200 || error !== null) failure = failureOf(response, false);
            }
            if (failure === null && response.etag === '') failure = failureOf(response, false);
            if (failure !== null) {
                /* The first connection of a part that is dropped is not counted, as in Bun */
                if (failure.code === 'ConnectionClosed' && response === null && !part.resent) part.resent = true;
                else if (part.tries === 0) return this.fail(this.error(failure));
                else part.tries--;
                return this.sendPart(part);
            }
            this.etags[part.number - 1] = response.etag;
            this.sending.delete(part);
            if (part.bytes.length === this.partSize && !this.ended) this.spare.push(part.bytes);
            this.sendParts();
            if (this.ready) this.flushed(part.bytes.length);
            this.complete();
        });
    }

    /* Puts the parts together, once there is nothing left to send */
    complete() {
        if (this.state !== PARTS || !this.ended || this.sending.size > 0) return;
        this.state = FINISHED;
        const parts = this.etags.map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`);
        this.commit(Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts.join('')}</CompleteMultipartUpload>`, 'latin1'), this.retry);
    }

    commit(list, tries) {
        request(this.config, 'POST', this.key, 'uploadId=' + this.id, NOTHING, list, null, (failure, response) => {
            /* a success can turn out to be none after its head was sent */
            if (failure === null && response.status !== 206 && (response.status !== 200 || errorIn(response.body) !== null)) failure = failureOf(response, false);
            if (failure === null) return this.settle(null);
            if (tries > 0) return this.commit(list, tries - 1);
            this.settle(this.error(failure));
            this.rollBack(this.retry);
        });
    }

    rollBack(tries) {
        this.ask('DELETE', 'uploadId=' + this.id, NOTHING, null, true, (failure, response) => {
            if (failure !== null && tries > 0 && (response === null || response.status !== 404)) this.rollBack(tries - 1);
        });
    }

    fail(error) {
        if (this.state === FINISHED) return;
        const { state } = this;
        this.state = FINISHED;
        this.ended = true;
        this.full = [];
        this.spare = [];
        this.part = EMPTY;
        for (const part of this.sending) {
            if (part.exchange !== undefined) part.exchange.abort();
        }
        this.sending.clear();
        this.settle(error);
        if (state === PARTS) this.rollBack(this.retry);
    }
}

const bytesOf = (chunk) => {
    if (typeof chunk === 'string') return Buffer.from(chunk);
    if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (chunk instanceof ArrayBuffer || chunk instanceof SharedArrayBuffer) return new Uint8Array(chunk);
    throw invalidType(NOT_A_CHUNK);
};

/* Uploads what `feed` writes. That gets the upload and a function that waits for a free slot. */
const uploadFrom = (config, key, extra, feed) => new Promise((resolve, reject) => {
    let wake = ignored;
    const upload = new Upload(config, key, extra, (error) => {
        wake();
        if (error === null) resolve(upload.bytes);
        else reject(error);
    }, () => wake());
    feed(upload, () => new Promise((go) => {
        wake = go;
    })).then(() => upload.end(), (error) => upload.fail(error));
});

const uploadStream = (config, key, extra, stream) => uploadFrom(config, key, extra, async (upload, room) => {
    const reader = stream.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        let bytes;
        try {
            bytes = bytesOf(value);
        } catch (error) {
            reader.cancel(error).catch(ignored);
            throw error;
        }
        upload.write(bytes);
        if (!upload.ready) await room();
        if (upload.state === FINISHED) {
            reader.cancel().catch(ignored);
            return;
        }
    }
});

const copyFile = (config, key, extra, source) => uploadFrom(config, key, extra, (upload, room) => new Promise((resolve, reject) => {
    const { config, key, offset, length } = source;
    const exchange = downloadTo(config, key, offset, length, {
        data(chunk) {
            upload.write(chunk);
            if (upload.ready && upload.state !== FINISHED) return true;
            (upload.state === FINISHED ? Promise.resolve() : room()).then(() => (upload.state === FINISHED ? exchange.abort() : exchange.resume()));
            return false;
        }
    }, (error) => (error === null ? resolve() : reject(error)));
}));

const uploadBytes = (config, key, extra, bytes) => call(config, 'PUT', key, undefined, '', extra, bytes.length === 0 ? null : bytes, false, (response) => (response.status === 200 ? bytes.length : undefined));

/* A Blob of Node.js may be as large as a file, which openAsBlob() gives: it is sent while it is read */
const uploadBlob = async (config, key, extra, blob) => {
    if (blob.size <= MIB) return uploadBytes(config, key, extra, new Uint8Array(await blob.arrayBuffer()));
    let failed = null;
    const body = {
        size: blob.size,
        async *chunks() {
            try {
                yield* blob.stream();
            } catch (error) {
                failed = error;
                throw error;
            }
        }
    };
    try {
        return await call(config, 'PUT', key, undefined, '', extra, body, false, (response) => (response.status === 200 ? blob.size : undefined));
    } catch (error) {
        throw failed || error;
    }
};

const isBody = (value) => (typeof Response === 'function' && value instanceof Response) || (typeof Request === 'function' && value instanceof Request);

/* What write() takes, and resolves with: the number of bytes of the object */
const upload = (config, key, type, data) => {
    const extra = { type, range: '', disposition: config.disposition, encoding: config.encoding, acl: config.acl, storageClass: config.storageClass };
    if (data === undefined || data === null) throw invalidType('Bun.write(pathOrFdOrBlob, blob) expects a Blob-y thing to write');
    if (typeof data === 'object') {
        if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return uploadBytes(config, key, extra, bytesOf(data));
        if (data instanceof SharedArrayBuffer) return uploadBytes(config, key, extra, Buffer.from(new Uint8Array(data)));
        if (data instanceof Blob) return S3File.is(data) ? copyFile(config, key, extra, S3File.source(data)) : uploadBlob(config, key, extra, data);
        if (Array.isArray(data)) return uploadBlob(config, key, extra, new Blob(data));
        const stream = isBody(data) ? data.body : data;
        if (stream === null && !data.bodyUsed) return uploadBytes(config, key, extra, EMPTY);
        if (stream === null || stream instanceof ReadableStream) {
            if (stream === null || stream.locked || require('stream').isDisturbed(stream)) {
                return Promise.reject(argumentError('ERR_BODY_ALREADY_USED', 'Body already used'));
            }
            return uploadStream(config, key, extra, stream);
        }
    }
    return uploadBytes(config, key, extra, Buffer.from(`${data}`));
};

/* The writer of a file. An upload nobody can end any more is given up. */
const collected = new FinalizationRegistry((upload) => {
    upload.fail(s3Error('UnknownError', 'S3 writer was garbage collected before end() was called', upload.key));
});

const NOT_A_CHUNK = 'write() expects a string, ArrayBufferView, or ArrayBuffer';

const deferred = () => {
    const pending = {};
    pending.promise = new Promise((resolve, reject) => {
        pending.resolve = resolve;
        pending.reject = reject;
    });
    return pending;
};

class NetworkSink {
    #upload;
    /* apart from the writer, as the upload knows it and must not keep the writer */
    #state;

    constructor(config, key, extra) {
        const state = (this.#state = { done: false, closed: false, error: null, flush: null, end: null });
        const flushed = (error, bytes) => {
            const { flush } = state;
            state.flush = null;
            if (flush === null) return;
            if (error === null) flush.resolve(bytes);
            else flush.reject(error);
        };
        const upload = (this.#upload = new Upload(config, key, extra, (error) => {
            state.done = true;
            state.error = error;
            flushed(error, 0);
            if (state.end === null) return;
            if (error === null) state.end.resolve(upload.bytes);
            else state.end.reject(error);
        }, (bytes) => flushed(null, bytes)));
        collected.register(this, upload, this);
    }

    static #check(state) {
        if (state.closed) throw new Error('This NetworkSink has already been closed. A "direct" ReadableStream terminates its underlying socket once `async pull()` returns.');
    }

    start(options) {
        NetworkSink.#check(this.#state);
    }

    /* Never waits: what cannot be sent yet is kept, so a producer that is faster than the network awaits flush() */
    write(chunk) {
        NetworkSink.#check(this.#state);
        if (arguments.length === 0) throw argumentError('ERR_MISSING_ARGS', NOT_A_CHUNK);
        if (chunk === undefined || chunk === null) throw argumentError('ERR_STREAM_NULL_VALUES', NOT_A_CHUNK);
        const bytes = bytesOf(chunk);
        if (this.#upload.ended && this.#state.error === null) return 0;
        this.#upload.write(bytes);
        /* Of a string, its length, as Bun returns */
        return typeof chunk === 'string' ? chunk.length : bytes.length;
    }

    /* Resolves when a part has left and there is room for another one */
    flush(wait) {
        const state = this.#state;
        NetworkSink.#check(state);
        if (state.flush !== null) return state.flush.promise;
        if (state.done || this.#upload.sending.size === 0) return Promise.resolve(0);
        state.flush = deferred();
        return state.flush.promise;
    }

    end() {
        const state = this.#state;
        NetworkSink.#check(state);
        if (state.done) return state.error === null ? 0 : Promise.reject(state.error);
        if (state.end === null) {
            state.end = deferred();
            collected.unregister(this);
            this.#upload.end();
        }
        return state.end.promise;
    }

    /* Ends the writer without the object */
    close() {
        if (this.#state.closed) return;
        this.#state.closed = true;
        this.#upload.fail(s3Error('UnknownError', 'S3 writer was closed', this.#upload.key));
    }

    ref() {}
    unref() {}

    _getFd() {
        return null;
    }
}

/* ---------------------------------------------- the classes ---------------------------------------------- */

const isOptions = (options) => options !== null && typeof options === 'object';
const configOf = (base, options) => (isOptions(options) ? merge(base, options) : base);

const METHODS = ['GET', 'PUT', 'DELETE', 'HEAD', 'POST'];
const OTHER_METHODS = /^(?:ACL|BIND|CHECKOUT|CONNECT|COPY|LINK|LOCK|MKACTIVITY|MKCALENDAR|MKCOL|MOVE|M-SEARCH|NOTIFY|OPTIONS|PATCH|PROPFIND|PROPPATCH|PURGE|QUERY|REBIND|REPORT|SEARCH|SOURCE|SUBSCRIBE|TRACE|UNBIND|UNLINK|UNLOCK|UNSUBSCRIBE)$/;

const presignOptions = (options) => {
    let method = 'GET';
    let expires = 86400;
    if (isOptions(options)) {
        if (options.method !== undefined && options.method !== null && options.method !== '') {
            const name = String(options.method);
            method = name === name.toLowerCase() ? name.toUpperCase() : name;
            if (!METHODS.includes(method) && !OTHER_METHODS.test(method)) throw invalidType('method must be GET, PUT, DELETE or HEAD when using s3 protocol');
        }
        if (options.expiresIn !== undefined && options.expiresIn !== null) {
            expires = toInt32(options.expiresIn);
            if (expires <= 0) throw invalidType('expiresIn must be greather than 0');
        }
    }
    return { method, expires };
};

const presign = (config, key, { method, expires }, stored) => {
    try {
        if (config.accessKeyId !== '' && config.secretAccessKey !== '' && !METHODS.includes(method)) throw INVALID_METHOD;
        const path = locate(config, key, false);
        tick();
        const { region, host } = config.place;
        const { sessionToken, disposition, type } = config;
        let start = stored && config.acl !== '' ? `X-Amz-Acl=${config.acl}&` : '';
        start += `X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${config.accessKeyId}%2F${day}%2F${region}%2Fs3%2Faws4_request&X-Amz-Date=${timestamp}&X-Amz-Expires=${expires}&`;
        if (sessionToken !== '') {
            const token = encode(sessionToken);
            if (token.length > 2048) throw INVALID_SESSION_TOKEN;
            start += `X-Amz-Security-Token=${token}&`;
        }
        let end = 'X-Amz-SignedHeaders=host';
        if (disposition !== '') end += '&response-content-disposition=' + limited(encode(disposition), 512);
        if (type !== '') end += '&response-content-type=' + limited(encode(type), 256);
        if (config.requestPayer) end += '&x-amz-request-payer=requester';
        if (stored && config.storageClass !== '') end += '&x-amz-storage-class=' + config.storageClass;
        const signature = sign(config, region, `${method}\n${path}\n${start}${end}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`);
        return `http${config.insecure ? '' : 's'}://${host}${path}?${start}X-Amz-Signature=${signature}&${end}`;
    } catch (error) {
        throw error instanceof SignError ? argumentError(error.code, error.message, Error) : error;
    }
};

const limited = (value, length) => {
    if (value.length > length) throw INVALID_SIGNATURE;
    return value;
};

const LIST_QUERY = [['continuationToken', 'continuation-token'], ['delimiter', 'delimiter'], ['encodingType', 'encoding-type'], ['prefix', 'prefix'], ['startAfter', 'start-after']];

const list = (config, input) => {
    if (input !== undefined && input !== null && typeof input !== 'object' && typeof input !== 'function') {
        throw invalidType("S3Client.listObjects() needs a S3ListObjectsOption as it's first argument");
    }
    const query = ['list-type=2'];
    if (input !== undefined && input !== null) {
        for (const [option, name] of LIST_QUERY) {
            const value = input[option];
            if ((typeof value === 'string' || value instanceof String) && String(value) !== '') query.push(name + '=' + (option === 'encodingType' ? 'url' : encode(String(value))));
        }
        if (input.fetchOwner !== undefined && input.fetchOwner !== null) query.push('fetch-owner=' + Boolean(input.fetchOwner));
        if (typeof input.maxKeys === 'number') query.push('max-keys=' + (input.maxKeys | 0));
    }
    return call(config.requestPayer ? { ...config, requestPayer: false } : config, 'GET', '', '', query.sort().join('&'), NOTHING, null, true, (response) => {
        if (response.status !== 200) return undefined;
        const listing = listingOf(response.body);
        if (listing !== null) return listing;
        throw s3Error('InvalidResponse', 'ListObjectsV2 response is not a well-formed <ListBucketResult> document (if keys can contain control characters, pass encodingType: "url")', '');
    });
};

const describe = (config) => {
    const lines = [`endpoint: "${config.endpoint || (config.virtualHosted ? 'https://<bucket>.s3.<region>.amazonaws.com' : 'https://s3.<region>.amazonaws.com')}"`, `region: "${config.region || guessRegion(config.endpoint)}"`];
    for (const name of ['accessKeyId', 'secretAccessKey', 'sessionToken']) {
        if (config[name] !== '') lines.push(name + ': "[REDACTED]"');
    }
    if (config.acl !== '') lines.push(`acl: "${config.acl}"`);
    lines.push('partSize: ' + config.partSize, 'queueSize: ' + config.queueSize, 'retry: ' + config.retry);
    return '\n  ' + lines.join(',\n  ') + '\n}';
};

const textOf = (body) => {
    if (body.length > 1 && body[0] === 0xff && body[1] === 0xfe) return body.ucs2Slice(2, body.length);
    return body.length > 2 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? body.utf8Slice(3) : body.utf8Slice();
};

/* The bytes in memory of their own, as a Uint8Array */
const ownBytes = (body) => (body.byteLength === body.buffer.byteLength && body.buffer !== shared.buffer ? new Uint8Array(body.buffer) : new Uint8Array(body));

/* What may come after the first argument of slice(): a number, or the type right away */
const position = (value, size) => {
    if (typeof value !== 'number') return undefined;
    const number = Math.trunc(value) || 0;
    return number < 0 ? Math.max(size + number, 0) : Math.min(number, size);
};

class S3File {
    #config;
    #key;
    #type;
    #offset;
    #length;

    constructor(config, path, type, offset, length) {
        this.#config = config;
        this.#key = path;
        this.#type = type;
        this.#offset = offset;
        this.#length = length;
    }

    static is(value) {
        return #key in value;
    }

    static source(file) {
        return { config: file.#config, key: file.#key, offset: file.#offset, length: file.#length };
    }

    get name() {
        return keyOf(this.#key);
    }

    get bucket() {
        const { bucket } = this.#config;
        if (bucket !== '') return bucket;
        const key = keyOf(this.#key);
        const end = key.indexOf('/', 1);
        return (end > 0 && key.slice(key.startsWith('/') ? 1 : 0, end)) || undefined;
    }

    get type() {
        return this.#type;
    }

    get size() {
        return this.#length === UNKNOWN_SIZE ? NaN : this.#length;
    }

    get lastModified() {
        return UNKNOWN_SIZE;
    }

    #read(read) {
        return download(this.#config, this.#key, this.#offset, this.#length, read);
    }

    text() {
        return this.#read(textOf);
    }

    json() {
        return this.#read((body) => JSON.parse(textOf(body)));
    }

    bytes() {
        return this.#read(ownBytes);
    }

    arrayBuffer() {
        return this.#read((body) => ownBytes(body).buffer);
    }

    formData() {
        return this.#read((body) => {
            if (!/^(?:application\/x-www-form-urlencoded|multipart\/form-data;.*boundary=[^;])/.test(this.#type)) throw new Error('Invalid encoding');
            return new Response(Buffer.from(body), { headers: { 'content-type': this.#type } }).formData().catch(() => {
                throw new Error('FormData encoding failed: missing final boundary');
            });
        });
    }

    stream(chunkSize) {
        return streamOf(this.#config, this.#key, this.#offset, this.#length);
    }

    slice(start, end) {
        let type = arguments[2];
        if (typeof start === 'string') {
            type = start;
            start = end = undefined;
        } else if (typeof end === 'string') {
            type = end;
            end = undefined;
        }
        /* nothing of nothing is an ordinary Blob, read without a request */
        if (this.#length === 0) return new Blob([], { type: typeof type === 'string' ? type : '' });
        const from = position(start, this.#length) ?? 0;
        const to = position(end, this.#length) ?? this.#length;
        return new S3File(this.#config, this.#key, typeof type === 'string' ? normalizeType(type) : '', this.#offset + from, Math.max(to - from, 0));
    }

    write(data, options) {
        if (arguments.length === 0) throw argumentError('ERR_MISSING_ARGS', 'Expected a Blob-y thing to write');
        const config = configOf(this.#config, options);
        return upload(config, this.#key, normalizeType(config.type) || this.#type || typeOfKey(this.#key), data);
    }

    writer(options) {
        if (options !== undefined && options !== null && typeof options !== 'object') throw invalidType('options must be an object or undefined');
        let config = this.#config;
        let extra = { type: this.#type || typeOfKey(this.#key), range: '', disposition: '', encoding: '', acl: '', storageClass: '' };
        if (isOptions(options)) {
            const { type } = options;
            if (type !== undefined && type !== null && typeof type !== 'string' && !(type instanceof String)) throw invalidType("Expected options.type to be a string for 'write'.");
            config = merge(config, options);
            extra = { type: normalizeType(config.type) || extra.type, range: '', disposition: config.disposition, encoding: config.encoding, acl: '', storageClass: config.storageClass };
        } else if (config.partSize !== DEFAULTS.partSize || config.queueSize !== DEFAULTS.queueSize || config.retry !== DEFAULTS.retry) {
            config = { ...config, partSize: DEFAULTS.partSize, queueSize: DEFAULTS.queueSize, retry: DEFAULTS.retry };
        }
        return new NetworkSink(config, this.#key, extra);
    }

    presign(options) {
        const signed = presignOptions(options);
        return presign(configOf(this.#config, options), this.#key, signed, arguments.length > 0);
    }

    exists() {
        return exists(this.#config, this.#key);
    }

    stat() {
        return stat(this.#config, this.#key);
    }

    delete() {
        return remove(this.#config, this.#key);
    }

    unlink() {
        return remove(this.#config, this.#key);
    }

    [Symbol.for('nodejs.util.inspect.custom')]() {
        const { bucket } = this.#config;
        let text = `S3Ref ("${bucket === '' ? '' : bucket + '/'}${keyOf(this.#key)}") {`;
        if (this.#type !== '') text += `\n  type: "${this.#type}",`;
        if (this.#offset > 0) text += (this.#type === '' ? '' : '\n') + `  offset: ${this.#offset},`;
        return text + describe(this.#config);
    }
}

/* For the client `s3`, which exists as soon as the package is imported: it reads the environment when it is first used */
const LATER = Symbol('later');

class S3Client {
    #given;

    constructor(options) {
        if (options !== LATER) this.#given = { ...merge(fromEnvironment(), options), disposition: '', encoding: '', type: '' };
    }

    get #config() {
        return (this.#given ??= merge(fromEnvironment(), null));
    }

    file(path, options) {
        if (arguments.length === 0) throw argumentError('ERR_MISSING_ARGS', 'Expected a path ');
        return fileOf(this.#config, pathOf(path, 'ERR_INVALID_ARG_TYPE', 'Expected a path'), options);
    }

    write(path, data) {
        const key = pathOf(path, 'ERR_MISSING_ARGS', 'Expected a path to write to');
        if (arguments.length < 2) throw argumentError('ERR_MISSING_ARGS', 'Expected a Blob-y thing to write');
        const config = configOf(this.#config, arguments[2]);
        return upload(config, key, normalizeType(config.type) || typeOfKey(key), data);
    }

    presign(path, options) {
        const key = pathOf(path, arguments.length === 0 ? 'ERR_MISSING_ARGS' : 'ERR_INVALID_ARG_TYPE', 'Expected a path to presign');
        return presign(configOf(this.#config, options), key, presignOptions(options), arguments.length > 1);
    }

    exists(path, options) {
        return exists(configOf(this.#config, options), pathOf(path, arguments.length === 0 ? 'ERR_MISSING_ARGS' : 'ERR_INVALID_ARG_TYPE', 'Expected a path to check if it exists'));
    }

    size(path, options) {
        return size(configOf(this.#config, options), pathOf(path, arguments.length === 0 ? 'ERR_MISSING_ARGS' : 'ERR_INVALID_ARG_TYPE', 'Expected a path to check the size of'));
    }

    stat(path, options) {
        return stat(configOf(this.#config, options), pathOf(path, arguments.length === 0 ? 'ERR_MISSING_ARGS' : 'ERR_INVALID_ARG_TYPE', 'Expected a path to check the stat of'));
    }

    delete(path, options) {
        return remove(configOf(this.#config, options), pathOf(path, 'ERR_MISSING_ARGS', 'Expected a path to unlink'));
    }

    unlink(path, options) {
        return remove(configOf(this.#config, options), pathOf(path, 'ERR_MISSING_ARGS', 'Expected a path to unlink'));
    }

    list(input, options) {
        return list(configOf(this.#config, options), input);
    }

    [Symbol.for('nodejs.util.inspect.custom')]() {
        const { bucket } = this.#config;
        return `S3Client ${bucket === '' ? '' : `("${bucket}") `}{${describe(this.#config)}`;
    }

    static file(path, options) {
        return fileOf(fromEnvironment(), pathOf(path, 'ERR_INVALID_ARG_TYPE', 'Expected file path string'), options);
    }

    static write(target, data) {
        const { config, key } = targetOf(target, arguments[2], 'upload');
        if (arguments.length < 2) throw argumentError('ERR_MISSING_ARGS', 'Expected a Blob-y thing to upload');
        return upload(config, key, normalizeType(config.type) || typeOfKey(key), data);
    }

    static presign(target, options) {
        const signed = isFile(target) ? presignOptions(options) : null;
        const { config, key } = targetOf(target, options, 'presign');
        return presign(config, key, signed || presignOptions(options), arguments.length > 1);
    }

    static exists(target, options) {
        const { config, key } = targetOf(target, options, 'check if it exists');
        return exists(config, key);
    }

    static size(target, options) {
        const { config, key, file } = targetOf(target, options, 'get size');
        return file === null ? size(config, key) : file.size;
    }

    static stat(target, options) {
        const { config, key } = targetOf(target, options, 'get size');
        return stat(config, key);
    }

    static delete(target, options) {
        const { config, key } = targetOf(target, options, 'delete');
        return remove(config, key);
    }

    static unlink(target, options) {
        const { config, key } = targetOf(target, options, 'delete');
        return remove(config, key);
    }

    static list(input, options) {
        return list(configOf(fromEnvironment(), options), input);
    }
}

const pathOf = (value, code, message) => {
    const path = readPath(value);
    if (path === null) throw argumentError(code, message);
    return path;
};

const fileOf = (base, path, options) => {
    const config = configOf(base, options);
    const type = isOptions(options) ? normalizeType(config.type) : '';
    /* these belong to the call they are given to, and the type to the file */
    const stored = config.type === '' && config.disposition === '' && config.encoding === '' ? config : { ...config, type: '', disposition: '', encoding: '' };
    return new S3File(stored, path, type, 0, UNKNOWN_SIZE);
};

const isFile = (value) => value instanceof Blob && S3File.is(value);

/* What a static function works on: a file, with the options over its own, or a path */
const targetOf = (target, options, purpose) => {
    if (isFile(target)) {
        const { config, key } = S3File.source(target);
        return { config: configOf(config, options), key, file: target };
    }
    const key = readPath(target);
    if (key !== null) return { config: configOf(fromEnvironment(), options), key, file: null };
    if (typeof target === 'number' || target instanceof Blob) throw invalidType('Expected a S3 or path to ' + purpose);
    throw invalidType('The "destination" argument must be of type path, file descriptor, or Blob. ' + received(target));
};

/* The properties as those of Bun are: `attributes` for the methods and getters, and the name Object.prototype.toString() gives */
const expose = (prototype, tag, attributes) => {
    for (const name of Object.getOwnPropertyNames(prototype)) {
        if (name !== 'constructor' && name !== 'prototype' && typeof Object.getOwnPropertyDescriptor(prototype, name).value !== 'string' && name !== 'length') Object.defineProperty(prototype, name, attributes);
    }
    if (tag !== '') Object.defineProperty(prototype, Symbol.toStringTag, { value: tag, configurable: true });
};

expose(S3Stat.prototype, 'S3Stat', { enumerable: true, configurable: false });
expose(NetworkSink.prototype, 'NetworkSink', { enumerable: true, configurable: false, writable: false });
Object.defineProperty(NetworkSink.prototype, 'sinkId', { value: 6, configurable: true });
expose(S3Client.prototype, 'S3Client', { enumerable: true, configurable: false });
expose(S3Client, '', { enumerable: true, configurable: false });

/* A file is a Blob to whoever asks, without the memory of one */
Object.defineProperty(S3File.prototype, Symbol.toStringTag, { value: 'S3File', configurable: true });
delete S3File.prototype.constructor;
Object.defineProperty(S3File.prototype.stat, 'length', { value: 1 });
for (const constructor of [S3Stat, NetworkSink, S3Client]) Object.defineProperty(constructor, 'length', { value: 0 });
Object.setPrototypeOf(S3File.prototype, Blob.prototype);

module.exports = { S3Client, s3: new S3Client(LATER) };
