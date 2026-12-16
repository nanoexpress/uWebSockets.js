/* The load generator of the Express benchmark, on uSockets: keep-alive connections, each with one request in
 * flight (no pipelining). A response is complete when its body is (Content-Length, chunked, or none for 204 and
 * 304, and after a HEAD request), and only then does that connection send the request again.
 *
 *   load <connections> <host> <port> <request file> <expected status> <warm-up ms> <window ms> <server pid> <cpus>
 *
 * <cpus> is a list such as 7,25: a thread with an event loop of its own on each, the connections shared among them.
 * The main thread waits until every connection is open, lets the load run for the warm-up, prints "window", then
 * counts the responses of the window and prints one line of JSON: what was answered, how long the window was, the
 * cpu time the server process spent in it (user and system, from /proc/<pid>/stat), the instructions the server
 * executed in user space (perf_event_open on each of its threads; -1 where the kernel does not allow it), the TCP
 * segments sent in this network namespace, both ways (/proc/net/snmp), and the cpu time of this process. A server
 * pid of 0 leaves out what is measured on the server. Exits with 1 when a connection cannot be opened. */

#define _GNU_SOURCE
#include <libusockets.h>

#include <dirent.h>
#include <linux/perf_event.h>
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#define SSL 0
#define HEAD_MAX 16384
#define MAX_WORKERS 16
#define MAX_SERVER_THREADS 512
#define OPEN_TIMEOUT_MS 10000

/* counters a worker writes and the main thread reads: relaxed atomics, plain moves on x86 */
#define READ(x) __atomic_load_n(&(x), __ATOMIC_RELAXED)
#define ADD(x, n) __atomic_store_n(&(x), (x) + (n), __ATOMIC_RELAXED)

enum state { HEAD, BODY, CHUNK_SIZE, CHUNK_EXTENSION, CHUNK_DATA, CHUNK_END, TRAILER };

struct connection {
    enum state state;
    int status;
    int written;          /* how much of the request went out */
    int head_length;      /* bytes of a head that came in pieces, kept in head */
    int line_length;      /* of the trailer line being read */
    long long remaining;  /* of the body or of the chunk */
    char head[HEAD_MAX];
};

struct worker {
    pthread_t thread;
    int cpu;
    int connections;
    long long opened;
    long long responses;
    long long unexpected_status;
    long long errors;
    long long body_bytes;
} __attribute__((aligned(64)));

struct totals {
    long long responses;
    long long unexpected_status;
    long long errors;
    long long body_bytes;
    double seconds;
    long long server_ticks[2]; /* user, system */
    long long tcp_segments;
    double client_seconds;
};

static char *request;
static int request_length;
static const char *host;
static int port;
static int expected_status;
static int server_pid;
static struct worker workers[MAX_WORKERS];
static int worker_count;
static int server_counters[MAX_SERVER_THREADS];
static int server_counter_count = -1;

static __thread struct worker *self;

static double now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec / 1e9;
}

static void sleep_ms(int ms) {
    struct timespec t = { ms / 1000, (ms % 1000) * 1000000L };
    while (nanosleep(&t, &t));
}

static double own_cpu(void) {
    struct rusage u;
    getrusage(RUSAGE_SELF, &u);
    return u.ru_utime.tv_sec + u.ru_utime.tv_usec / 1e6 + u.ru_stime.tv_sec + u.ru_stime.tv_usec / 1e6;
}

static int read_file(const char *path, char *text, size_t size) {
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    size_t n = fread(text, 1, size - 1, f);
    fclose(f);
    text[n] = 0;
    return 0;
}

/* utime and stime, fields 14 and 15 of /proc/<pid>/stat, counted from the ")" that ends the command name */
static void server_ticks(long long ticks[2]) {
    char path[64], text[1024];
    ticks[0] = ticks[1] = -1;
    snprintf(path, sizeof path, "/proc/%d/stat", server_pid);
    if (!server_pid || read_file(path, text, sizeof text)) return;
    char *p = strrchr(text, ')');
    for (int field = 3; field <= 14 && p; field++) p = strchr(p + 1, ' ');
    if (p) sscanf(p, " %lld %lld", &ticks[0], &ticks[1]);
}

/* OutSegs of the second Tcp: line of /proc/net/snmp, at the place its name has in the first */
static long long tcp_segments(void) {
    char text[8192];
    if (read_file("/proc/net/snmp", text, sizeof text)) return -1;
    char *names = strstr(text, "\nTcp:");
    char *values = names ? strstr(names + 1, "\nTcp:") : NULL;
    if (!values) return -1;
    int index = 0;
    for (char *p = names + 1; p < values && strncmp(p, "OutSegs", 7); p++) index += *p == ' ';
    char *p = values + 1;
    for (int i = 0; i < index && p; i++) p = strchr(p + 1, ' ');
    return p ? atoll(p) : -1;
}

static void take(struct totals *t) {
    memset(t, 0, sizeof *t);
    for (int i = 0; i < worker_count; i++) {
        t->responses += READ(workers[i].responses);
        t->unexpected_status += READ(workers[i].unexpected_status);
        t->errors += READ(workers[i].errors);
        t->body_bytes += READ(workers[i].body_bytes);
    }
    t->seconds = now();
    server_ticks(t->server_ticks);
    t->tcp_segments = tcp_segments();
    t->client_seconds = own_cpu();
}

/* one counter on each thread the server has when the window starts */
static void start_counting(void) {
    char path[64];
    if (!server_pid) return;
    snprintf(path, sizeof path, "/proc/%d/task", server_pid);
    DIR *dir = opendir(path);
    if (!dir) return;
    struct perf_event_attr attr;
    memset(&attr, 0, sizeof attr);
    attr.type = PERF_TYPE_HARDWARE;
    attr.size = sizeof attr;
    attr.config = PERF_COUNT_HW_INSTRUCTIONS;
    attr.disabled = 1;
    attr.exclude_kernel = 1;
    attr.exclude_hv = 1;
    attr.read_format = PERF_FORMAT_TOTAL_TIME_ENABLED | PERF_FORMAT_TOTAL_TIME_RUNNING;
    server_counter_count = 0;
    for (struct dirent *e; (e = readdir(dir)) && server_counter_count < MAX_SERVER_THREADS;) {
        if (e->d_name[0] == '.') continue;
        int fd = syscall(SYS_perf_event_open, &attr, atoi(e->d_name), -1, -1, 0);
        if (fd < 0) {
            server_counter_count = -1;
            break;
        }
        server_counters[server_counter_count++] = fd;
    }
    closedir(dir);
    for (int i = 0; i < server_counter_count; i++) ioctl(server_counters[i], PERF_EVENT_IOC_ENABLE, 0);
}

static long long stop_counting(void) {
    if (server_counter_count < 0) return -1;
    long long total = 0;
    for (int i = 0; i < server_counter_count; i++) ioctl(server_counters[i], PERF_EVENT_IOC_DISABLE, 0);
    for (int i = 0; i < server_counter_count; i++) {
        uint64_t value[3]; /* count, time enabled, time running */
        if (read(server_counters[i], value, sizeof value) != sizeof value) return -1;
        /* scaled up if the counter shared the hardware with others */
        total += value[2] && value[2] < value[1] ? (long long) ((double) value[0] * value[1] / value[2]) : (long long) value[0];
        close(server_counters[i]);
    }
    return total;
}

static void send_request(struct us_socket_t *s, struct connection *c) {
    c->written = us_socket_write(SSL, s, request, request_length, 0);
}

static void reset(struct connection *c) {
    c->state = HEAD;
    c->head_length = 0;
    c->remaining = 0;
}

static void complete(struct connection *c) {
    ADD(self->responses, 1);
    if (c->status != expected_status) ADD(self->unexpected_status, 1);
    reset(c);
}

/* status line and headers, up to and including the empty line: sets the state that reads the body */
static int parse_head(struct connection *c, const char *head, int length) {
    if (length < 12 || memcmp(head, "HTTP/1.", 7)) return -1;
    c->status = (head[9] - '0') * 100 + (head[10] - '0') * 10 + (head[11] - '0');
    long long content_length = -1;
    int chunked = 0;
    const char *end = head + length;
    const char *line = (const char *) memchr(head, '\n', length) + 1;
    while (line < end) {
        const char *eol = memchr(line, '\n', end - line);
        const char *colon = memchr(line, ':', eol - line);
        if (colon) {
            const char *value = colon + 1;
            while (*value == ' ' || *value == '\t') value++;
            int name_length = colon - line;
            if (name_length == 14 && !strncasecmp(line, "content-length", 14)) {
                content_length = strtoll(value, NULL, 10);
            } else if (name_length == 17 && !strncasecmp(line, "transfer-encoding", 17)) {
                chunked = eol - value >= 7 && !strncasecmp(value, "chunked", 7);
            } else if (name_length == 10 && !strncasecmp(line, "connection", 10) && !strncasecmp(value, "close", 5)) {
                return -1; /* every connection is kept alive */
            }
        }
        line = eol + 1;
    }
    if (c->status == 204 || c->status == 304 || !memcmp(request, "HEAD ", 5)) {
        complete(c);
    } else if (chunked) {
        c->state = CHUNK_SIZE;
        c->remaining = 0;
    } else if (content_length > 0) {
        c->state = BODY;
        c->remaining = content_length;
    } else if (content_length == 0) {
        complete(c);
    } else {
        return -1; /* a body that ends when the connection closes */
    }
    return 0;
}

static int hex_digit(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
    if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
    return -1;
}

/* 1 when the response is complete, 0 when it needs more bytes, -1 on anything this client does not expect, as
 * bytes after the end of a response: there is never a second request in flight */
static int consume(struct connection *c, const char *p, const char *end) {
    long long before = self->responses;
    while (p < end) {
        if (self->responses != before) return -1;
        switch (c->state) {
        case HEAD: {
            if (c->head_length == 0) {
                const char *found = memmem(p, end - p, "\r\n\r\n", 4);
                if (found) {
                    if (parse_head(c, p, found + 4 - p)) return -1;
                    p = found + 4;
                    break;
                }
            }
            int old = c->head_length;
            int take = end - p < HEAD_MAX - old ? end - p : HEAD_MAX - old;
            memcpy(c->head + old, p, take);
            c->head_length += take;
            int from = old > 3 ? old - 3 : 0;
            const char *found = memmem(c->head + from, c->head_length - from, "\r\n\r\n", 4);
            if (!found) {
                if (c->head_length == HEAD_MAX) return -1;
                p += take;
                break;
            }
            int used = found + 4 - c->head;
            if (parse_head(c, c->head, used)) return -1;
            c->head_length = 0;
            p += used - old;
            break;
        }
        case BODY:
        case CHUNK_DATA: {
            long long n = end - p < c->remaining ? end - p : c->remaining;
            ADD(self->body_bytes, n);
            c->remaining -= n;
            p += n;
            if (c->remaining == 0) {
                if (c->state == BODY) complete(c);
                else c->state = CHUNK_END;
            }
            break;
        }
        case CHUNK_SIZE: {
            char ch = *p++;
            int digit = hex_digit(ch);
            if (digit >= 0) c->remaining = c->remaining * 16 + digit;
            else if (ch == ';') c->state = CHUNK_EXTENSION;
            else if (ch == '\n') c->state = c->remaining ? CHUNK_DATA : TRAILER, c->line_length = 0;
            else if (ch != '\r') return -1;
            break;
        }
        case CHUNK_EXTENSION:
            if (*p++ == '\n') c->state = c->remaining ? CHUNK_DATA : TRAILER, c->line_length = 0;
            break;
        case CHUNK_END: {
            char ch = *p++;
            if (ch == '\n') c->state = CHUNK_SIZE, c->remaining = 0;
            else if (ch != '\r') return -1;
            break;
        }
        case TRAILER: {
            char ch = *p++;
            if (ch == '\n') {
                if (c->line_length == 0) complete(c);
                else c->line_length = 0;
            } else if (ch != '\r') {
                c->line_length++;
            }
            break;
        }
        }
    }
    return self->responses != before;
}

static struct us_socket_t *on_data(struct us_socket_t *s, char *data, int length) {
    struct connection *c = us_socket_ext(SSL, s);
    int result = consume(c, data, data + length);
    if (result < 0) return us_socket_close(SSL, s, 0, NULL);
    if (result) send_request(s, c);
    return s;
}

static struct us_socket_t *on_writable(struct us_socket_t *s) {
    struct connection *c = us_socket_ext(SSL, s);
    if (c->written < request_length) c->written += us_socket_write(SSL, s, request + c->written, request_length - c->written, 0);
    return s;
}

static struct us_socket_t *on_open(struct us_socket_t *s, int is_client, char *ip, int ip_length) {
    struct connection *c = us_socket_ext(SSL, s);
    reset(c);
    send_request(s, c);
    ADD(self->opened, 1);
    return s;
}

/* the server closed a connection, or this client did on a response it did not expect: counted, and replaced so
 * that the load stays the same */
static struct us_socket_t *on_close(struct us_socket_t *s, int code, void *reason) {
    ADD(self->errors, 1);
    us_socket_context_connect(SSL, us_socket_context(SSL, s), host, port, NULL, 0, sizeof(struct connection));
    return s;
}

static struct us_socket_t *on_end(struct us_socket_t *s) {
    return us_socket_close(SSL, s, 0, NULL);
}

static struct us_socket_t *on_connect_error(struct us_socket_t *s, int code) {
    fprintf(stderr, "cannot connect to %s:%d\n", host, port);
    exit(1);
}

static void on_loop(struct us_loop_t *loop) {}

static void *run(void *arg) {
    self = arg;
    cpu_set_t set;
    CPU_ZERO(&set);
    CPU_SET(self->cpu, &set);
    if (sched_setaffinity(0, sizeof set, &set)) {
        perror("sched_setaffinity");
        exit(1);
    }
    struct us_loop_t *loop = us_create_loop(0, on_loop, on_loop, on_loop, 0);
    struct us_socket_context_options_t options = {0};
    struct us_socket_context_t *context = us_create_socket_context(SSL, loop, 0, options);
    us_socket_context_on_open(SSL, context, on_open);
    us_socket_context_on_data(SSL, context, on_data);
    us_socket_context_on_writable(SSL, context, on_writable);
    us_socket_context_on_close(SSL, context, on_close);
    us_socket_context_on_end(SSL, context, on_end);
    us_socket_context_on_connect_error(SSL, context, on_connect_error);
    for (int i = 0; i < self->connections; i++) {
        if (!us_socket_context_connect(SSL, context, host, port, NULL, 0, sizeof(struct connection))) {
            fprintf(stderr, "cannot connect to %s:%d\n", host, port);
            exit(1);
        }
    }
    us_loop_run(loop);
    return NULL;
}

int main(int argc, char **argv) {
    if (argc != 10) {
        fprintf(stderr, "usage: load <connections> <host> <port> <request file> <expected status> <warm-up ms> <window ms> <server pid> <cpus>\n");
        return 2;
    }
    int connections = atoi(argv[1]);
    host = argv[2];
    port = atoi(argv[3]);
    expected_status = atoi(argv[5]);
    int warmup_ms = atoi(argv[6]);
    int window_ms = atoi(argv[7]);
    server_pid = atoi(argv[8]);
    for (char *cpu = strtok(argv[9], ","); cpu && worker_count < MAX_WORKERS; cpu = strtok(NULL, ",")) {
        workers[worker_count++].cpu = atoi(cpu);
    }
    if (connections < worker_count || !worker_count) {
        fprintf(stderr, "need at least one cpu, and a connection for each\n");
        return 2;
    }

    FILE *f = fopen(argv[4], "rb");
    if (!f) {
        perror(argv[4]);
        return 2;
    }
    fseek(f, 0, SEEK_END);
    request_length = ftell(f);
    rewind(f);
    request = malloc(request_length);
    if (fread(request, 1, request_length, f) != (size_t) request_length) return 2;
    fclose(f);

    for (int i = 0; i < worker_count; i++) {
        workers[i].connections = connections / worker_count + (i < connections % worker_count);
        pthread_create(&workers[i].thread, NULL, run, &workers[i]);
    }
    for (int waited = 0;; waited += 5) {
        long long opened = 0;
        for (int i = 0; i < worker_count; i++) opened += READ(workers[i].opened);
        if (opened >= connections) break;
        if (waited >= OPEN_TIMEOUT_MS) {
            fprintf(stderr, "only %lld of %d connections opened\n", opened, connections);
            return 1;
        }
        sleep_ms(5);
    }

    struct totals start, end;
    sleep_ms(warmup_ms);
    /* for whoever wants to do something of their own in the window, as run.js does when it profiles */
    printf("window\n");
    fflush(stdout);
    start_counting();
    take(&start);
    sleep_ms(window_ms);
    take(&end);
    long long instructions = stop_counting();
    long long ticks_per_second = sysconf(_SC_CLK_TCK);
    printf("{\"responses\":%lld,\"seconds\":%.6f,\"bodyBytes\":%lld,\"unexpectedStatus\":%lld,\"errors\":%lld,"
           "\"serverUserSeconds\":%.4f,\"serverSystemSeconds\":%.4f,\"serverInstructions\":%lld,\"tcpSegments\":%lld,"
           "\"clientSeconds\":%.6f,\"connections\":%d,\"clientThreads\":%d}\n",
           end.responses - start.responses, end.seconds - start.seconds, end.body_bytes - start.body_bytes,
           end.unexpected_status - start.unexpected_status, end.errors - start.errors,
           (double) (end.server_ticks[0] - start.server_ticks[0]) / ticks_per_second,
           (double) (end.server_ticks[1] - start.server_ticks[1]) / ticks_per_second, instructions,
           end.tcp_segments - start.tcp_segments,
           end.client_seconds - start.client_seconds, connections, worker_count);
    fflush(stdout);
    _exit(0);
}
