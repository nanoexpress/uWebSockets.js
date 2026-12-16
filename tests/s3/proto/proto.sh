C=$BENCH_CLIENT_CPU,$((BENCH_CLIENT_CPU+18))
for r in 1 2 3; do for k in bun fetch http net; do n=node; [ $k = bun ] && n=bun; timeout 60 taskset -c $C $n "$(dirname "$0")/proto.mjs" $k; done; done
