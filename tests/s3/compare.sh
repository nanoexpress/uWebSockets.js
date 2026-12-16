#!/bin/bash
# compare.sh [node binary]: every case on this client, against what Bun 1.4.5 did (bun/*.json.gz)
D=$(cd "$(dirname "$0")" && pwd); OUT=$(mktemp -d); N=${1:-node}; R=0
export NODE_MAJOR=$("$N" -p 'parseInt(process.versions.node)')
for c in basic file writer list net; do
  CASE_MS=15000 timeout 300 "$D/with.sh" "$N" "$D/run.mjs" "$D/c-$c.mjs" "" "$OUT/$c.json" && timeout 60 python3 "$D/diff.py" "$D/bun/$c.json.gz" "$OUT/$c.json" '' "${MAX:-5}" || R=1
done
rm -rf "$OUT"
exit $R
