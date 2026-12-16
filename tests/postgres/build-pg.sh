#!/bin/bash
# build-pg.sh <version>: builds PostgreSQL from .tools/pg/src/postgresql-<version>.tar.bz2, which you have checked, into
# .tools/pg/<version>. Tools that the system does not have can be unpacked to .tools/pg/tools
set -e
P=${PG_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)/.tools/pg}; v=$1; T=$P/tools/usr
export PATH=$T/bin:$PATH M4=$T/bin/m4 BISON_PKGDATADIR=$T/share/bison LD_LIBRARY_PATH=$T/lib/x86_64-linux-gnu
[ -d $P/src/postgresql-$v ] || tar xjf $P/src/postgresql-$v.tar.bz2 -C $P/src
cd $P/src/postgresql-$v
./configure --prefix=$P/$v --without-readline --without-zlib --without-icu --with-openssl \
  CPPFLAGS="-I$T/include -I$T/include/x86_64-linux-gnu" LDFLAGS="-L$T/lib/x86_64-linux-gnu -L/usr/lib/x86_64-linux-gnu" CFLAGS="-O2"
make -s -j4; make -s install; make -s -C contrib/hstore install; make -s -C contrib/citext install
