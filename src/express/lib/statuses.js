'use strict';

/* statuses@2.0.2: the HTTP status codes and their messages */

/* status code to message */
const messages = {
    100: 'Continue',
    101: 'Switching Protocols',
    102: 'Processing',
    103: 'Early Hints',
    200: 'OK',
    201: 'Created',
    202: 'Accepted',
    203: 'Non-Authoritative Information',
    204: 'No Content',
    205: 'Reset Content',
    206: 'Partial Content',
    207: 'Multi-Status',
    208: 'Already Reported',
    226: 'IM Used',
    300: 'Multiple Choices',
    301: 'Moved Permanently',
    302: 'Found',
    303: 'See Other',
    304: 'Not Modified',
    305: 'Use Proxy',
    307: 'Temporary Redirect',
    308: 'Permanent Redirect',
    400: 'Bad Request',
    401: 'Unauthorized',
    402: 'Payment Required',
    403: 'Forbidden',
    404: 'Not Found',
    405: 'Method Not Allowed',
    406: 'Not Acceptable',
    407: 'Proxy Authentication Required',
    408: 'Request Timeout',
    409: 'Conflict',
    410: 'Gone',
    411: 'Length Required',
    412: 'Precondition Failed',
    413: 'Payload Too Large',
    414: 'URI Too Long',
    415: 'Unsupported Media Type',
    416: 'Range Not Satisfiable',
    417: 'Expectation Failed',
    418: 'I\'m a Teapot',
    421: 'Misdirected Request',
    422: 'Unprocessable Entity',
    423: 'Locked',
    424: 'Failed Dependency',
    425: 'Too Early',
    426: 'Upgrade Required',
    428: 'Precondition Required',
    429: 'Too Many Requests',
    431: 'Request Header Fields Too Large',
    451: 'Unavailable For Legal Reasons',
    500: 'Internal Server Error',
    501: 'Not Implemented',
    502: 'Bad Gateway',
    503: 'Service Unavailable',
    504: 'Gateway Timeout',
    505: 'HTTP Version Not Supported',
    506: 'Variant Also Negotiates',
    507: 'Insufficient Storage',
    508: 'Loop Detected',
    509: 'Bandwidth Limit Exceeded',
    510: 'Not Extended',
    511: 'Network Authentication Required'
};

/* message, lower-cased, to status code */
const codeOfMessage = {};
for (const key of Object.keys(messages)) codeOfMessage[messages[key].toLowerCase()] = Number(key);

const hasOwnProperty = Object.prototype.hasOwnProperty;

/* the message of a code, or the code of a message (case-insensitive); a numeric string is a code */
function status(code) {
    if (typeof code === 'number') return getStatusMessage(code);
    if (typeof code !== 'string') throw new TypeError('code must be a number or string');
    const n = parseInt(code, 10);
    return isNaN(n) ? getStatusCode(code) : getStatusMessage(n);
}

function getStatusMessage(code) {
    if (!hasOwnProperty.call(status.message, code)) throw new Error('invalid status code: ' + code);
    return status.message[code];
}

function getStatusCode(message) {
    const msg = message.toLowerCase();
    if (!hasOwnProperty.call(status.code, msg)) throw new Error('invalid status message: "' + message + '"');
    return status.code[msg];
}

module.exports = status;
status.message = messages;
status.code = codeOfMessage;
status.codes = Object.keys(messages).map(Number);
/* redirects, codes whose responses have no body, and codes after which a request may be retried */
status.redirect = { 300: true, 301: true, 302: true, 303: true, 305: true, 307: true, 308: true };
status.empty = { 204: true, 205: true, 304: true };
status.retry = { 502: true, 503: true, 504: true };
