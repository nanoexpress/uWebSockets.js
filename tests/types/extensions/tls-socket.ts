/* req.socket over TLS, where an SSLApp serves the application: encrypted, and the certificate of the client
 * (authorized, getPeerCertificate()), which @types/express has on a TLSSocket only. Undefined over TCP. */
import express from 'express';
import uWS from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const app = express();
app.get('/', (req, res) => {
    const socket = req.socket;
    type Encrypted = Expect<Equal<typeof socket.encrypted, true | undefined>>;
    type Authorized = Expect<Equal<typeof socket.authorized, boolean | undefined>>;
    if (!socket.authorized) {
        res.status(401).send('a certificate of the CA, please');
        return;
    }
    const certificate = socket.getPeerCertificate?.();
    const name = certificate?.subject.CN;
    type Name = Expect<Equal<typeof name, string | string[] | undefined>>;
    res.send(`${String(name)}, ${certificate?.fingerprint256}, valid to ${certificate?.valid_to}`);
});
app.listen(uWS.SSLApp({ key_file_name: 'key.pem', cert_file_name: 'cert.pem', ca_file_name: 'ca.pem' }), 443);
