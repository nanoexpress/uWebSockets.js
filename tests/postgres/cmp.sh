#!/bin/zsh
# cmp.sh <script.js>: runs it on Bun and on Node, each against a fresh server of version $PGV, and diffs
f=$1; b=$(basename $f .js); D=$(dirname $0)
out=${TMPDIR}/d; mkdir -p $out
T=${LIMIT:-120}
[ -n "$REUSE" ] || { timeout -k 5 $((T+60)) $D/withpg ${PGV:-16} timeout -k 2 $T bun $f > $out/$b.bun 2>&1; echo bun $?; }
timeout -k 5 $((T+60)) $D/withpg ${PGV:-16} timeout -k 2 $T ${NODE:-node} ${=NODEOPT} $f > $out/$b.node 2>&1; echo node $?
wc -l $out/$b.bun $out/$b.node | head -2
diff $out/$b.bun $out/$b.node > $out/$b.diff; grep -c '^<' $out/$b.diff
