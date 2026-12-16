#!/bin/bash
# gw.sh CMD…: starts VersityGW with two empty buckets on $S3_PORT, runs the command, stops it.
# $VERSITYGW is the binary of release v1.12.0 (its checksum is in README.md).
D=$(cd "$(dirname "$0")" && pwd)
[ -x "$VERSITYGW" ] || { echo "set VERSITYGW to the versitygw v1.12.0 binary, see $D/README.md"; exit 2; }
unset http_proxy https_proxy all_proxy no_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY
export S3_PORT=${S3_PORT:-17070}
ROOT=$(mktemp -d) || exit 2; mkdir "$ROOT/bkt" "$ROOT/other"
ROOT_ACCESS_KEY=AKIDTEST ROOT_SECRET_KEY=SECRETtestKEY/+x "$VERSITYGW" --port 127.0.0.1:$S3_PORT --region us-east-1 --keep-alive --quiet --virtual-domain s3.localhost posix "$ROOT" >/dev/null 2>&1 &
GW=$!
for i in $(seq 100); do curl -s --noproxy "*" -o /dev/null http://127.0.0.1:$S3_PORT/ && break; sleep 0.05; done
"$@"; R=$?
kill $GW; wait $GW 2>/dev/null
rm -rf "$ROOT"
exit $R
