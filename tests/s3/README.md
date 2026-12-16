# The S3 client next to that of Bun

`src/s3.js` against what Bun 1.4.5 did with the same cases. The suites do not run this, as it needs a server: they run
`tests/s3.js`, which has its own.
What the results mean is in `benchmark/optimizations/s3.md`.

The server is VersityGW v1.12.0, `versitygw_v1.12.0_Linux_x86_64.tar.gz` of the releases of `versity/versitygw`:

    15b44981a0e50e3c96eaa44c416b396a12122fe3f625e71f2db1c26cf36d508e  the archive
    17dbefcc8541634e039c0ca48d28d8b7d56ea4fb8cd3a65c6ca452c55ab054cd  versitygw in it

    export VERSITYGW=/path/to/versitygw
    tests/s3/compare.sh                  # all cases on `node`, counts only
    MAX=40 tests/s3/compare.sh node22    # another binary; shows up to 40 differences of each file
    node tests/s3/tls.mjs                # needs openssl, not the server
    node --expose-gc tests/s3/stress.mjs # nor does this
    tests/s3/with.sh node tests/s3/signed.mjs
    bun tests/s3/random.mjs 100000 1 > bun.txt; node tests/s3/random.mjs 100000 1 bun.txt

| File | |
| --- | --- |
| `gw.sh`, `stub.mjs`, `with.sh` | start the server, the recording proxy in front of it (it can also answer with faults), and a command behind both |
| `run.mjs` | runs a file of cases, `c-*.mjs`, on the client of the runtime and writes results and requests |
| `bun/*.json.gz` | what it wrote on Bun 1.4.5 |
| `diff.py`, `known.json` | compares two of them; the differences that have a reason, with it |
| `signed.mjs` | signed URLs used by curl and `fetch`, with wrong keys, expired, and with a clock that is wrong |
| `random.mjs` | signed URLs of random keys and options, compared with Bun's to the signature |
| `stress.mjs` | readers that stop, what is abandoned, proxies, many requests and clients, workers, random answers |
| `tls.mjs` | certificates, host names, and the tunnel through a proxy |
| `bench.mjs`, `bench-client.mjs` | speed and memory next to Bun and the clients of npm |
| `probe1.mjs` | the arguments every method refuses, and how |
| `mime.mjs` | the types by extension, of Bun and of the Express layer |
| `proto/` | the prototypes that decided on the transport and the signature |

The results of Bun are made again with

    tests/s3/with.sh bun tests/s3/run.mjs tests/s3/c-basic.mjs '' basic.json

Speed and memory, with the packages `@aws-sdk/client-s3`, `@aws-sdk/lib-storage`, `@aws-sdk/s3-request-presigner` and `s3mini`
installed in `$CLIENTS`:

    export CLIENTS=/dir/with/node_modules SUBJECTS="bun=bun uws;here=node uws;aws=node aws;s3mini=node s3mini"
    tests/s3/gw.sh node tests/s3/bench.mjs speed        # or large (1 GB, or $LARGE bytes), or memory
