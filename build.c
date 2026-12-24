#include <stdio.h>
#include <stdlib.h>
#include <stdarg.h>
#include <string.h>

/* List of platform features */
#ifdef _WIN32
#define OS "win32"
#define IS_WINDOWS
#endif
#ifdef __linux
#define OS "linux"
#define IS_LINUX
#endif
#ifdef __APPLE__
#define OS "darwin"
#define IS_MACOS
#endif

/* musl libc (Alpine) has binaries of its own: its dlopen does not load the ones for glibc, and crashes in them where
 * gcompat is installed. index.js takes the one for the libc its Node.js is built for */
#if defined(IS_LINUX) && !defined(__GLIBC__)
#define LIBC "_musl"
#else
#define LIBC ""
#endif

/* ASAN vs. optimized build flags (used via C string literal concatenation).
 * OPT_FLAGS / LINK_FLAGS: inserted mid-string, so each definition starts with a space.
 * LINUX_LINK_EXTRAS: passed as a standalone argument, so no leading space.
 * MACOS_LINK_EXTRAS: appended after "-undefined dynamic_lookup", so ASAN variant starts with a space. */
#ifdef WITH_ASAN
#define OPT_FLAGS " -fsanitize=address -fno-omit-frame-pointer -g -O1"
#define LINK_FLAGS " -fsanitize=address"
#define LINUX_LINK_EXTRAS "-fsanitize=address"
#define MACOS_LINK_EXTRAS " -fsanitize=address"
#else
#define OPT_FLAGS " -flto -O3"
#define LINK_FLAGS " -flto -O3"
#define LINUX_LINK_EXTRAS "-static-libstdc++ -static-libgcc -Wl,--exclude-libs,ALL -s"
#define MACOS_LINK_EXTRAS ""
#endif

const char *ARM = "arm";
const char *ARM64 = "arm64";
const char *X64 = "x64";

/* System, but with string replace */
int run(const char *cmd, ...) {
    char buf[2048];
    va_list args;
    va_start(args, cmd);
    vsprintf(buf, cmd, args);
    va_end(args);
    printf("--> %s\n\n", buf);
    return system(buf);
}

/* List of Node.js versions */
struct node_version {
    char *name;
    char *abi;
} versions[] = {
    {"v22.0.0", "127"},
    {"v24.0.0", "137"},
    {"v26.0.0", "147"}
};

/* simdjson, pinned by commit (v5.4.1): its single header and source, fetched to targets like the headers of Node.js */
#define SIMDJSON_COMMIT "e1aec421bdbb6c0c177ba2c7c8ebb353faa11f5b"

/* For simdjson.cpp and the addon that includes simdjson.h. On x64 two kernels: the one for AVX2, chosen at run time as
 * it needs PCLMUL, which x86-64-v3 does not include, and the portable one. Icelake (AVX-512) and Westmere (SSE4.2) are
 * left out. On arm64 the NEON kernel only */
#define SIMDJSON_FLAGS " -I targets -DSIMDJSON_IMPLEMENTATION_ICELAKE=0 -DSIMDJSON_IMPLEMENTATION_WESTMERE=0"

/* Downloads headers, creates folders */
void prepare() {
    if (run("mkdir dist") || run("mkdir targets")) {
        return;
    }

    /* For all versions */
    for (unsigned int i = 0; i < sizeof(versions) / sizeof(struct node_version); i++) {
        run("curl -OJ https://nodejs.org/dist/%s/node-%s-headers.tar.gz", versions[i].name, versions[i].name);
        run("tar xzf node-%s-headers.tar.gz -C targets", versions[i].name);
        run("curl https://nodejs.org/dist/%s/win-x64/node.lib > targets/node-%s/node.lib", versions[i].name, versions[i].name);
        /* v8-fast-api-calls.h is missing from the Node.js header distribution; fetch the correct major version from the Node.js source tree */
        run("curl -fL https://raw.githubusercontent.com/nodejs/node/%s/deps/v8/include/v8-fast-api-calls.h > targets/node-%s/include/node/v8-fast-api-calls.h", versions[i].name, versions[i].name);
    }
}

/* Downloads simdjson unless it is there */
void prepare_simdjson() {
    FILE *f = fopen("targets/simdjson.cpp", "r");
    if (f) {
        fclose(f);
        return;
    }
    run("curl -fL https://raw.githubusercontent.com/simdjson/simdjson/" SIMDJSON_COMMIT "/singleheader/simdjson.h -o targets/simdjson.h");
    run("curl -fL https://raw.githubusercontent.com/simdjson/simdjson/" SIMDJSON_COMMIT "/singleheader/simdjson.cpp -o targets/simdjson.cpp");
}

/* SQLite for the package in sqlite/, pinned by commit. It is 3.54.1, the release that Node.js 22, 24 and 26 have, as Bun
 * 1.4.5 compiles it: its parser is generated for UPDATE and DELETE with a LIMIT, which that of the release and the copy
 * of Node.js are not. No option of the compiler adds them */
#define SQLITE_COMMIT "a7733435cf40429e3b35c36072769df2052b80f1"

/* The options of Bun, so that SQL written for it runs. And no mutex for a connection, which one thread uses */
#define SQLITE_FLAGS \
    " -DSQLITE_ENABLE_COLUMN_METADATA" \
    " -DSQLITE_ENABLE_DBSTAT_VTAB" \
    " -DSQLITE_ENABLE_FTS3" \
    " -DSQLITE_ENABLE_FTS3_PARENTHESIS" \
    " -DSQLITE_ENABLE_FTS5" \
    " -DSQLITE_ENABLE_GEOPOLY" \
    " -DSQLITE_ENABLE_MATH_FUNCTIONS" \
    " -DSQLITE_ENABLE_PERCENTILE" \
    " -DSQLITE_ENABLE_PREUPDATE_HOOK" \
    " -DSQLITE_ENABLE_RBU" \
    " -DSQLITE_ENABLE_RTREE" \
    " -DSQLITE_ENABLE_SESSION" \
    " -DSQLITE_ENABLE_UPDATE_DELETE_LIMIT" \
    " -DSQLITE_MAX_VARIABLE_NUMBER=250000" \
    " -DSQLITE_DEFAULT_MEMSTATUS=0" \
    " -DSQLITE_THREADSAFE=2"

/* Downloads SQLite unless it is there */
void prepare_sqlite() {
    FILE *f = fopen("targets/sqlite3.c", "r");
    if (f) {
        fclose(f);
        return;
    }
    run("curl -fL https://raw.githubusercontent.com/oven-sh/bun/" SQLITE_COMMIT "/src/jsc/bindings/sqlite/sqlite3_local.h -o targets/sqlite3.h");
    run("curl -fL https://raw.githubusercontent.com/oven-sh/bun/" SQLITE_COMMIT "/src/jsc/bindings/sqlite/sqlite3.c -o targets/sqlite3.c");
}

void build_lsquic(const char *arch) {
#ifndef IS_WINDOWS
    /* Build for arm64 and x64 for macOS */

#ifdef IS_MACOS
    if (arch == X64) {
        run("cd uWebSockets/uSockets/lsquic && mkdir -p arm64 && cd arm64 && cmake -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_OSX_ARCHITECTURES=arm64 -DBORINGSSL_DIR=../boringssl -DCMAKE_BUILD_TYPE=Release -DLSQUIC_BIN=Off .. && make lsquic");
    } else if (arch == ARM64) {
        run("cd uWebSockets/uSockets/lsquic && mkdir -p x64 && cd x64 && cmake -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_OSX_ARCHITECTURES=x86_64 -DBORINGSSL_DIR=../boringssl -DCMAKE_BUILD_TYPE=Release -DLSQUIC_BIN=Off .. && make lsquic");
    }
#else
    /* Linux */
    run("cd uWebSockets/uSockets/lsquic && mkdir -p %s && cd %s && cmake -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DBORINGSSL_DIR=../boringssl -DCMAKE_BUILD_TYPE=Release -DLSQUIC_BIN=Off .. && make lsquic", arch, arch);

#endif
    
    
    
#else
    /* Windows */

    /* Download zlib */
    run("curl -OL https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz");
    run("tar xzf zlib-1.3.1.tar.gz");
    
    run("cd uWebSockets/uSockets/lsquic && cmake -DCMAKE_C_FLAGS=\"/Wv:18 /DWIN32 /wd4201 /I..\\..\\..\\zlib-1.3.1\" -DZLIB_INCLUDE_DIR=..\\..\\..\\zlib-1.3.1 -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ -DBORINGSSL_DIR=../boringssl -DCMAKE_BUILD_TYPE=Release -DLSQUIC_BIN=Off . && msbuild ALL_BUILD.vcxproj");
#endif
}

/* Build boringssl */
void build_boringssl(const char *arch) {

#ifdef IS_MACOS
    /* Only macOS uses cross-compilation */
    if (arch == X64) {
        run("cd uWebSockets/uSockets/boringssl && mkdir -p x64 && cd x64 && cmake -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=x86_64 .. && make crypto ssl");
    } else if (arch == ARM64) {
        run("cd uWebSockets/uSockets/boringssl && mkdir -p arm64 && cd arm64 && cmake -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 .. && make crypto ssl");
    }
#endif
    
#ifdef IS_LINUX
    /* Build for x64 or arm/arm64 (depending on the host) */
    run("cd uWebSockets/uSockets/boringssl && mkdir -p %s && cd %s && cmake -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_BUILD_TYPE=Release .. && make crypto ssl", arch, arch);
#endif
    
#ifdef IS_WINDOWS
    /* Build for x64 (the host) */
    run("cd uWebSockets/uSockets/boringssl && mkdir -p x64 && cd x64 && cmake -DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ -DCMAKE_BUILD_TYPE=Release -GNinja .. && ninja crypto ssl");
#endif

}

/* Build for Unix systems */
void build(char *compiler, char *cpp_compiler, char *cpp_linker, char *os, const char *arch) {

    /* Hidden, as is what the static libraries bring along (--exclude-libs): the addon exports what Node.js looks up and,
     * but for templates of std, no more. What it exports gcc can neither inline nor call but through the PLT, uSockets'
     * one-line functions as well: that was 4 to 10% of the instructions of a request. clang does both anyway, there the
     * addon only gets smaller (benchmark/optimizations/gap3-instruction-cache.md) */
    char *c_shared = "-DWIN32_LEAN_AND_MEAN -DLIBUS_USE_LIBUV -DLIBUS_USE_QUIC -I uWebSockets/uSockets/lsquic/include -I uWebSockets/uSockets/boringssl/include -pthread -DLIBUS_USE_OPENSSL" OPT_FLAGS " -c -fPIC -fvisibility=hidden -I uWebSockets/uSockets/src uWebSockets/uSockets/src/*.c uWebSockets/uSockets/src/eventing/*.c uWebSockets/uSockets/src/crypto/*.c";
    char *cpp_shared = "-DWIN32_LEAN_AND_MEAN -DUWS_WITH_PROXY -DUWS_HTTPRESPONSE_NO_WRITEMARK -DUWS_REMOTE_ADDRESS_USERSPACE -DLIBUS_USE_LIBUV -DLIBUS_USE_QUIC -I uWebSockets/uSockets/boringssl/include -pthread -DLIBUS_USE_OPENSSL" OPT_FLAGS " -c -fPIC -fvisibility=hidden -std=c++20 -I uWebSockets/uSockets/src -I uWebSockets/src src/addon.cpp uWebSockets/uSockets/src/crypto/sni_tree.cpp" SIMDJSON_FLAGS;

    /* x64 is built for AVX2, BMI2 and FMA: any Intel since Haswell (2013), any AMD since Excavator
     * (2015). On an older processor, or in a virtual machine that hides them (qemu64, kvm64), require() throws
     * an error that says so: on Linux the linker writes the level into the addon and dlopen of glibc 2.33 and
     * later refuses it. An older glibc, musl and macOS know no such level: there src/ProcessorCheck.h prints it and
     * exits. Windows is built for any x64 (build_windows). On arm64 NEON is always there */
    const char *march = arch == X64 ? " -march=x86-64-v3" : "";
#ifdef IS_LINUX
    const char *level = arch == X64 ? " -Wl,-z,x86-64-v3" : "";
#else
    const char *level = "";
#endif

    /* simdjson once for the architecture. Hidden: Node.js exports the symbols of a simdjson of its own */
    run("%s" OPT_FLAGS " -c -fPIC -std=c++20 -fvisibility=hidden -fvisibility-inlines-hidden" SIMDJSON_FLAGS "%s targets/simdjson.cpp -o simdjson.o", cpp_compiler, march);

    for (unsigned int i = 0; i < sizeof(versions) / sizeof(struct node_version); i++) {
        run("%s %s%s -I targets/node-%s/include/node", compiler, c_shared, march, versions[i].name);
        run("%s %s%s -I targets/node-%s/include/node", cpp_compiler, cpp_shared, march, versions[i].name);
        run("%s -pthread" LINK_FLAGS " *.o uWebSockets/uSockets/boringssl/%s/libssl.a uWebSockets/uSockets/boringssl/%s/libcrypto.a uWebSockets/uSockets/lsquic/%s/src/liblsquic/liblsquic.a -std=c++20 -shared%s %s -o dist/uws_%s_%s" LIBC "_%s.node", cpp_compiler, arch, arch, arch, level, cpp_linker, os, arch, versions[i].abi);
    }
}

void copy_files() {
    /* dist/express and dist/sql are replaced as a whole, so that no file removed from src stays behind */
#ifdef IS_WINDOWS
    run("copy \"src\\index.js\" dist /Y");
    run("copy \"src\\bun.js\" dist /Y");
    run("copy \"src\\json.js\" dist /Y");
    run("copy \"src\\s3.js\" dist /Y");
    run("copy \"src\\redis.js\" dist /Y");
    run("if exist \"dist\\express\" rmdir /S /Q \"dist\\express\"");
    run("xcopy \"src\\express\" \"dist\\express\" /E /I /Y /Q");
    run("if exist \"dist\\sql\" rmdir /S /Q \"dist\\sql\"");
    run("xcopy \"src\\sql\" \"dist\\sql\" /E /I /Y /Q");
#else
    run("cp src/index.js src/bun.js src/json.js src/s3.js src/redis.js dist");
    run("rm -rf dist/express dist/sql && cp -R src/express src/sql dist");
#endif
    /* The ESM entry is written from what dist/index.js exports, so it cannot go out of date */
    run("node src/esm.js");
}

/* Special case for windows */
void build_windows(char *compiler, char *cpp_compiler, char *cpp_linker, char *os, const char *arch) {

    char *c_shared = "-DWIN32_LEAN_AND_MEAN -DLIBUS_USE_LIBUV -DLIBUS_USE_QUIC -IuWebSockets/uSockets/lsquic/include -IuWebSockets/uSockets/lsquic/wincompat -IuWebSockets/uSockets/boringssl/include -DLIBUS_USE_OPENSSL -O3 -c -IuWebSockets/uSockets/src uWebSockets/uSockets/src/*.c uWebSockets/uSockets/src/eventing/*.c uWebSockets/uSockets/src/crypto/*.c";
    char *cpp_shared = "-DWIN32_LEAN_AND_MEAN -DUWS_WITH_PROXY -DUWS_HTTPRESPONSE_NO_WRITEMARK -DUWS_REMOTE_ADDRESS_USERSPACE -DLIBUS_USE_LIBUV -DLIBUS_USE_QUIC -IuWebSockets/uSockets/lsquic/include -IuWebSockets/uSockets/lsquic/wincompat -IuWebSockets/uSockets/boringssl/include -DLIBUS_USE_OPENSSL -O3 -c -std=c++20 -IuWebSockets/uSockets/src -IuWebSockets/src src/addon.cpp uWebSockets/uSockets/src/crypto/sni_tree.cpp" SIMDJSON_FLAGS;

    /* simdjson once */
    run("%s -O3 -c -std=c++20" SIMDJSON_FLAGS " targets/simdjson.cpp -o simdjson.o", cpp_compiler);

    for (unsigned int i = 0; i < sizeof(versions) / sizeof(struct node_version); i++) {
        run("%s %s -Itargets/node-%s/include/node", compiler, c_shared, versions[i].name);
        run("%s %s -Itargets/node-%s/include/node", cpp_compiler, cpp_shared, versions[i].name);
        run("%s -O3 *.o uWebSockets/uSockets/boringssl/%s/ssl.lib uWebSockets/uSockets/boringssl/%s/crypto.lib uWebSockets/uSockets/lsquic/src/liblsquic/Debug/lsquic.lib targets/node-%s/node.lib -ladvapi32 -std=c++20 -shared -o dist/uws_win32_%s_%s.node", cpp_compiler, arch, arch, versions[i].name, arch, versions[i].abi);
    }
}

/* The addon of the package in sqlite/, for the processors that the main one is for (see build()). Its object files stay in
 * targets: the main addon is linked from all that are here */
void build_sqlite(char *compiler, char *cpp_compiler, char *cpp_linker, char *os, const char *arch) {
#ifdef IS_WINDOWS
    const char *opt_flags = " -O3", *link_flags = " -O3", *march = "", *level = "";
    run("mkdir sqlite\\dist");
#else
    const char *opt_flags = OPT_FLAGS " -fPIC", *link_flags = LINK_FLAGS " -pthread", *march = arch == X64 ? " -march=x86-64-v3" : "";
#ifdef IS_LINUX
    const char *level = arch == X64 ? " -Wl,-z,x86-64-v3" : "";
#else
    const char *level = "";
#endif
    run("mkdir -p sqlite/dist");
#endif

    /* SQLite once for the architecture. Hidden: Node.js exports the symbols of an SQLite of its own */
    run("%s%s" SQLITE_FLAGS "%s -c -fvisibility=hidden -Itargets sqlite/src/sqlite.c -o targets/sqlite.o", compiler, opt_flags, march);

    for (unsigned int i = 0; i < sizeof(versions) / sizeof(struct node_version); i++) {
        run("%s%s%s -c -std=c++20 -fvisibility=hidden -Itargets -Itargets/node-%s/include/node sqlite/src/addon.cpp -o targets/sqlite_addon.o", cpp_compiler, opt_flags, march, versions[i].name);
#ifdef IS_WINDOWS
        run("%s%s targets/sqlite_addon.o targets/sqlite.o targets/node-%s/node.lib -shared -o sqlite/dist/sqlite_%s_%s_%s.node", cpp_compiler, link_flags, versions[i].name, os, arch, versions[i].abi);
#else
        run("%s%s targets/sqlite_addon.o targets/sqlite.o -shared%s %s -o sqlite/dist/sqlite_%s_%s" LIBC "_%s.node", cpp_compiler, link_flags, level, cpp_linker, os, arch, versions[i].abi);
#endif
    }
}

int main(int argc, char **argv) {
#ifdef IS_WINDOWS
    void (*build_addon)(char *, char *, char *, char *, const char *) = build_windows;
#else
    void (*build_addon)(char *, char *, char *, char *, const char *) = build;
#endif
    /* With the argument "sqlite" the addon of the package in sqlite/ and nothing else */
    int is_sqlite = argc > 1 && !strcmp(argv[1], "sqlite");

    printf("[Preparing]\n");
    prepare();
    if (is_sqlite) {
        prepare_sqlite();
        build_addon = build_sqlite;
    } else {
        prepare_simdjson();
    }
    printf("\n[Building]\n");
    
    const char *arch = X64;
#ifdef __arm__
    arch = ARM;
#endif
#ifdef __aarch64__
    arch = ARM64;
#endif

    if (!is_sqlite) {
#ifdef IS_MACOS
        /* If we are macOS, build both arm64 and x64 */
        build_boringssl(X64);
        build_boringssl(ARM64);
        build_lsquic(X64);
        build_lsquic(ARM64);
#else
        /* For other platforms we simply compile the host */
        build_boringssl(arch);
        build_lsquic(arch);
#endif
    }


#ifdef IS_WINDOWS
    /* We can use clang, but we currently do use cl.exe still */
    build_addon("clang -fms-runtime-lib=static",
          "clang++ -fms-runtime-lib=static",
          "",
          OS,
          X64);
#else
#ifdef IS_MACOS

    /* Apple special case */
    build_addon("clang -target x86_64-apple-macos12",
          "clang++ -stdlib=libc++ -target x86_64-apple-macos12",
          "-undefined dynamic_lookup" MACOS_LINK_EXTRAS,
          OS,
          X64);

    /* Try and build for arm64 macOS 12 */
    build_addon("clang -target arm64-apple-macos12",
          "clang++ -stdlib=libc++ -target arm64-apple-macos12",
          "-undefined dynamic_lookup" MACOS_LINK_EXTRAS,
          OS,
          ARM64);

#else
    /* Linux does not cross-compile but picks whatever arch the host is on (we run on both x64 and ARM64). On musl
     * (Alpine) the clang of the release, as 3.25 packages none of version 18 */
#ifdef __GLIBC__
    build_addon("clang-18",
          "clang++-18",
#else
    build_addon("clang",
          "clang++",
#endif
          LINUX_LINK_EXTRAS,
          OS,
          arch);
#endif
#endif

    if (!is_sqlite) copy_files();
}
