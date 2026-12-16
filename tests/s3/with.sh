#!/bin/bash
# with.sh CMD… : gateway + recording stub + command
D=$(cd "$(dirname "$0")" && pwd)
export STUB_PORT=${STUB_PORT:-17080}
exec "$D/gw.sh" bash -c '
node "'$D'/stub.mjs" & P=$!
for i in $(seq 100); do curl -s --noproxy "*" http://127.0.0.1:$((STUB_PORT+1))/up >/dev/null && break; sleep .05; done
"$@"; R=$?; kill $P; exit $R' _ "$@"
