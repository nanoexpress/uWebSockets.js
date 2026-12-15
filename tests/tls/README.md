# Certificates of tls.js

For `tests/tls.js` alone, never for a server anyone uses. EC P-256 keys without a passphrase, valid for 100 years
(until 2126), made with OpenSSL 3:

| file | what | signed by |
| --- | --- | --- |
| `ca.pem` | `CN=uWS test CA`, the CA of the others | itself |
| `a.test.pem`, `a.test-key.pem` | server name `a.test` (CN and subjectAltName), serverAuth | the CA |
| `b.test.pem`, `b.test-key.pem` | server name `b.test`, serverAuth | the CA |
| `client.pem`, `client-key.pem` | `CN=uWS test client`, clientAuth | the CA |
| `stranger.pem`, `stranger-key.pem` | `CN=uWS test stranger`, a client the server does not know | itself |

The key of the CA was not kept: a new certificate needs a new CA, and then all of them are made again.

```sh
curve="-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes"
openssl req -x509 $curve -keyout ca-key.pem -out ca.pem -days 36500 -subj "/CN=uWS test CA" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
sign() { # sign <name> <subject> <extensions>
    openssl req $curve -keyout $1-key.pem -out $1.csr -subj "$2"
    printf "$3" > $1.ext
    openssl x509 -req -in $1.csr -CA ca.pem -CAkey ca-key.pem -set_serial 0x$(openssl rand -hex 8) -days 36500 \
        -extfile $1.ext -out $1.pem
    rm $1.csr $1.ext
}
sign a.test /CN=a.test "subjectAltName=DNS:a.test\nextendedKeyUsage=serverAuth\n"
sign b.test /CN=b.test "subjectAltName=DNS:b.test\nextendedKeyUsage=serverAuth\n"
sign client "/CN=uWS test client" "extendedKeyUsage=clientAuth\n"
openssl req -x509 $curve -keyout stranger-key.pem -out stranger.pem -days 36500 -subj "/CN=uWS test stranger"
rm ca-key.pem
```

The default certificate of the test is `misc/key.pem` and `misc/cert.pem`, which expired in 2020: the clients do not
verify the server's certificate. Where the server name matters, they look at the name in the one that came.
