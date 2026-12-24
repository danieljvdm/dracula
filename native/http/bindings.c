#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <curl/curl.h>
#include <curl/mprintf.h>
#include <pthread.h>
#include <stdlib.h>
#include <unistd.h>

typedef struct {
    size_t len;
    size_t cap;
    uint8_t *bytes;  // NULL until the first one arrives.
} Buffer;

Buffer *ab_response(size_t cap) {
    if (cap > INT64_MAX) return NULL;
    Buffer *buf = calloc(1, sizeof *buf);
    if (buf) buf->cap = cap;
    return buf;
}

void ab_release_response(Buffer *buf) {
    if (buf->bytes) munmap(buf->bytes, buf->cap);
    free(buf);
}

int ab_copy_response(const Buffer *buf, uint8_t *out, size_t n) {
    if (n != buf->len) return -1;
    if (n) memcpy(out, buf->bytes, n);
    return 0;
}

static size_t receive(char *bytes, size_t size, size_t count, void *arg) {
    Buffer *buf = arg;
    if (size && count > (buf->cap - buf->len) / size) return 0;
    size_t n = size * count;
    if (!n) return 0;
    if (!buf->bytes) {
        // Reserve the wire limit but touch only the pages curl fills. Unmapping
        // releases them even when the connection stays open.
        void *map = mmap(NULL, buf->cap, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (map == MAP_FAILED) return 0;
        buf->bytes = map;
    }
    memcpy(buf->bytes + buf->len, bytes, n);
    buf->len += n;
    return n;
}

static pthread_once_t curl_once = PTHREAD_ONCE_INIT;
static CURLcode curl_init_status;
static void init_curl(void) { curl_init_status = curl_global_init(CURL_GLOBAL_DEFAULT); }

// An idle handle keeps its connection, so the next request to the same
// server skips the TCP and TLS handshakes.
enum { IDLE_MAX = 8 };
static pthread_mutex_t idle_lock = PTHREAD_MUTEX_INITIALIZER;
static CURL *idle[IDLE_MAX];
static int idle_count;

static CURL *take_handle(void) {
    pthread_mutex_lock(&idle_lock);
    CURL *curl = idle_count ? idle[--idle_count] : NULL;
    pthread_mutex_unlock(&idle_lock);
    return curl ? curl : curl_easy_init();
}

// Idle connections outlive a request. Keep them out of child processes.
static int close_on_exec(void *arg, curl_socket_t fd, curlsocktype purpose) {
    (void)arg;
    (void)purpose;
    return fcntl(fd, F_SETFD, FD_CLOEXEC) ? CURL_SOCKOPT_ERROR : CURL_SOCKOPT_OK;
}

// Resetting drops every option, including headers that carry credentials.
static void keep_handle(CURL *curl) {
    curl_easy_reset(curl);
    pthread_mutex_lock(&idle_lock);
    if (idle_count < IDLE_MAX) {
        idle[idle_count++] = curl;
        curl = NULL;
    }
    pthread_mutex_unlock(&idle_lock);
    curl_easy_cleanup(curl);
}

// Keep credentials out of process arguments, logs, and checkpoints. Never
// follow redirects, accept embedded user info or use a proxy for loopback.
// The caller frees `headers` after the transfer, also when this fails.
static int configure(CURL *curl, const char *url, const char *key, const uint8_t *body, size_t size,
                     uint64_t timeout_ms, int reuse, Buffer *buf, struct curl_slist **headers) {
    CURLU *parsed = curl_url();
    char *host = NULL, *scheme = NULL, *auth = NULL;
    int result = -1;
    if (!timeout_ms || timeout_ms > LONG_MAX || strpbrk(key, "\r\n")) goto done;
    if (!parsed || curl_url_set(parsed, CURLUPART_URL, url, CURLU_DISALLOW_USER) ||
        curl_url_get(parsed, CURLUPART_HOST, &host, 0) ||
        curl_url_get(parsed, CURLUPART_SCHEME, &scheme, 0)) goto done;
    int local = !strcmp(host, "127.0.0.1") || !strcmp(host, "[::1]") || !strcmp(host, "localhost");
    if (strcmp(scheme, "https") && (!local || strcmp(scheme, "http"))) goto done;
    *headers = curl_slist_append(NULL, "Content-Type: application/json");
    if (!*headers) goto done;
    if (*key) {
        auth = curl_maprintf("Authorization: Bearer %s", key);
        if (!auth) goto done;
        struct curl_slist *both = curl_slist_append(*headers, auth);
        if (!both) goto done;
        *headers = both;
    }
#define SET(option, value) do { if (curl_easy_setopt(curl, option, value)) goto done; } while (0)
    SET(CURLOPT_URL, url);
    SET(CURLOPT_HTTPHEADER, *headers);
    SET(CURLOPT_TIMEOUT_MS, (long)timeout_ms);
    SET(CURLOPT_NOSIGNAL, 1L);
    SET(CURLOPT_SOCKOPTFUNCTION, close_on_exec);
    if (size) {
        SET(CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)size);
        SET(CURLOPT_POSTFIELDS, (const char *)body);
    }
    SET(CURLOPT_WRITEFUNCTION, receive);
    SET(CURLOPT_WRITEDATA, buf);
    SET(CURLOPT_FOLLOWLOCATION, 0L);
    if (local) SET(CURLOPT_PROXY, "");
    if (!reuse) {
        SET(CURLOPT_FRESH_CONNECT, 1L);
        SET(CURLOPT_FORBID_REUSE, 1L);
    } else if (!strcmp(scheme, "https")) {
        // Share one HTTP/2 connection. Without TLS curl would hold the other
        // requests until the first reply shows which version the server has.
        SET(CURLOPT_PIPEWAIT, 1L);
    }
#undef SET
    result = 0;
done:
    curl_url_cleanup(parsed);
    curl_free(scheme);
    curl_free(host);
    curl_free(auth);
    return result;
}

// The length of a complete reply, minus the status of a refusal, or -1.
static int64_t outcome(CURL *curl, CURLcode code, const Buffer *buf) {
    long status = 0;
    if (code != CURLE_OK || curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status) != CURLE_OK || status < 100)
        return -1;
    return status >= 200 && status < 300 ? (int64_t)buf->len : -status;
}

static int curl_ready(void) { return !pthread_once(&curl_once, init_curl) && !curl_init_status; }

// Pass `reuse` only for requests that are safe to send twice: curl resends
// one when the server turns out to have closed the kept connection.
int64_t ab_request(const char *url, const char *key, const uint8_t *body, size_t size,
                uint64_t timeout_ms, int reuse, Buffer *buf) {
    if (!curl_ready()) return -1;
    CURL *curl = reuse ? take_handle() : curl_easy_init();
    struct curl_slist *headers = NULL;
    int64_t result = -1;
    if (curl && !configure(curl, url, key, body, size, timeout_ms, reuse, buf, &headers))
        result = outcome(curl, curl_easy_perform(curl), buf);
    if (reuse && curl && result >= 0) keep_handle(curl);
    else curl_easy_cleanup(curl);
    curl_slist_free_all(headers);
    return result;
}

// Requests that nobody blocks on. One thread runs every transfer, so an open
// request costs its connection and its reply. Each lane is one host thread. It
// sleeps on the read end of its pipe, and any thread wakes it with a byte.
enum { LANES = 64 };
enum State { QUEUED, RUNNING, OVER, DROPPED };

// Always in one list: `todo` (QUEUED, DROPPED), `active` (RUNNING), or its
// lane's `over`, then `told` (OVER). Lists hold their transfers in order.
typedef struct Transfer {
    struct Transfer *prev, *next;
    CURL *curl;
    struct curl_slist *headers;
    Buffer *buf;
    int64_t result;
    uint64_t lane, slot, serial;
    enum State state;
} Transfer;

typedef struct { uint64_t id; int pipe[2]; Transfer over, told; } Lane;

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;  // Guards everything below but `multi`.
static Transfer todo = { .prev = &todo, .next = &todo };
static Transfer active = { .prev = &active, .next = &active };
static Lane lanes[LANES];
static CURLM *multi;

static Lane *open_lane(uint64_t id) {
    Lane *lane = &lanes[id % LANES];
    return id && lane->id == id ? lane : NULL;
}

static void ring(Lane *lane) {
    // A full pipe already wakes the lane.
    ssize_t n = write(lane->pipe[1], "", 1);
    (void)n;
}

static void move_to(Transfer *list, Transfer *t) {
    t->prev->next = t->next;
    t->next->prev = t->prev;
    t->prev = list->prev;
    t->next = list;
    t->prev->next = list->prev = t;
}

static void destroy(Transfer *t) {
    t->prev->next = t->next;
    t->next->prev = t->prev;
    curl_easy_cleanup(t->curl);
    curl_slist_free_all(t->headers);
    if (t->buf) ab_release_response(t->buf);
    free(t);
}

// Closing a lane drops its transfers, so the lane of any other one is open.
static void complete(Transfer *t, int64_t result) {
    Lane *lane = &lanes[t->lane % LANES];
    t->result = result;
    t->state = OVER;
    move_to(&lane->over, t);
    ring(lane);
}

static void drop(Transfer *t) {
    if (t->state == OVER) { destroy(t); return; }
    t->state = DROPPED;
    move_to(&todo, t);
}

// Only this thread uses a handle between QUEUED and OVER.
static void *run_transfers(void *arg) {
    (void)arg;
    for (;;) {
        int running, left;
        pthread_mutex_lock(&lock);
        while (todo.next != &todo) {
            Transfer *t = todo.next;
            if (t->state == DROPPED) {
                curl_multi_remove_handle(multi, t->curl);
                destroy(t);
            } else if (curl_multi_add_handle(multi, t->curl)) {
                complete(t, -1);
            } else {
                t->state = RUNNING;
                move_to(&active, t);
            }
        }
        pthread_mutex_unlock(&lock);
        curl_multi_perform(multi, &running);
        for (CURLMsg *m; (m = curl_multi_info_read(multi, &left));) {
            if (m->msg != CURLMSG_DONE) continue;
            Transfer *t;
            CURLcode code = m->data.result;
            curl_easy_getinfo(m->easy_handle, CURLINFO_PRIVATE, (char **)&t);
            int64_t result = outcome(t->curl, code, t->buf);
            curl_multi_remove_handle(multi, t->curl);
            pthread_mutex_lock(&lock);
            if (t->state == DROPPED) destroy(t);
            else complete(t, result);
            pthread_mutex_unlock(&lock);
        }
        curl_multi_poll(multi, NULL, 0, 1000, NULL);
    }
    return NULL;
}

static int start_status = -1;
static void start_transfers(void) {
    pthread_t thread;
    pthread_attr_t attr;
    if (!curl_ready() || !(multi = curl_multi_init()) || pthread_attr_init(&attr)) return;
    if (!pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED))
        start_status = pthread_create(&thread, &attr, run_transfers, NULL);
    pthread_attr_destroy(&attr);
}

// The descriptor that turns readable when `id` should look for answers, or -1.
int ab_lane_open(uint64_t id) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    Lane *lane = &lanes[id % LANES];
    int ends[2];
    if (pthread_once(&once, start_transfers) || start_status || pipe(ends)) return -1;
    for (int i = 0; i < 2; i++) {
        if (fcntl(ends[i], F_SETFD, FD_CLOEXEC) || fcntl(ends[i], F_SETFL, O_NONBLOCK)) {
            close(ends[0]);
            close(ends[1]);
            return -1;
        }
    }
    pthread_mutex_lock(&lock);
    lane->id = id;
    memcpy(lane->pipe, ends, sizeof ends);
    lane->over.prev = lane->over.next = &lane->over;
    lane->told.prev = lane->told.next = &lane->told;
    pthread_mutex_unlock(&lock);
    return ends[0];
}

static void drop_lane(Transfer *list, uint64_t id) {
    for (Transfer *t = list->next, *next; t != list; t = next) {
        next = t->next;
        if (t->lane == id && t->state != DROPPED) drop(t);
    }
}

void ab_lane_close(uint64_t id) {
    pthread_mutex_lock(&lock);
    Lane *lane = open_lane(id);
    if (lane) {
        drop_lane(&lane->over, id);
        drop_lane(&lane->told, id);
        drop_lane(&todo, id);
        drop_lane(&active, id);
        lane->id = 0;
        close(lane->pipe[0]);
        close(lane->pipe[1]);
    }
    pthread_mutex_unlock(&lock);
    if (lane) curl_multi_wakeup(multi);
}

void ab_lane_ring(uint64_t id) {
    pthread_mutex_lock(&lock);
    Lane *lane = open_lane(id);
    if (lane) ring(lane);
    pthread_mutex_unlock(&lock);
}

// Write (slot, serial) pairs for requests that are over and not yet told.
// Returns the number of words. A full `out` means that there may be more.
size_t ab_lane_take(uint64_t id, uint64_t *out, size_t cap) {
    char bytes[256];
    size_t n = 0;
    pthread_mutex_lock(&lock);
    Lane *lane = open_lane(id);
    if (lane) {
        while (read(lane->pipe[0], bytes, sizeof bytes) == sizeof bytes) {}
        while (lane->over.next != &lane->over && n + 2 <= cap) {
            Transfer *t = lane->over.next;
            out[n++] = t->slot;
            out[n++] = t->serial;
            move_to(&lane->told, t);
        }
    }
    pthread_mutex_unlock(&lock);
    return n;
}

int ab_start(const char *url, const char *key, const uint8_t *body, size_t size, uint64_t timeout_ms,
             int reuse, size_t cap, uint64_t lane, uint64_t slot, uint64_t serial) {
    Transfer *t = calloc(1, sizeof *t);
    if (!t) return -1;
    t->prev = t->next = t;
    t->lane = lane;
    t->slot = slot;
    t->serial = serial;
    t->buf = ab_response(cap);
    t->curl = curl_easy_init();
    if (!t->buf || !t->curl || configure(t->curl, url, key, NULL, 0, timeout_ms, reuse, t->buf, &t->headers) ||
        curl_easy_setopt(t->curl, CURLOPT_PRIVATE, t) ||
        // The body does not outlive this call, so curl keeps a copy.
        (size && (curl_easy_setopt(t->curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)size) ||
                  curl_easy_setopt(t->curl, CURLOPT_COPYPOSTFIELDS, (const char *)body)))) {
        destroy(t);
        return -1;
    }
    pthread_mutex_lock(&lock);
    int open = open_lane(lane) != NULL;
    if (open) move_to(&todo, t);
    else destroy(t);
    pthread_mutex_unlock(&lock);
    if (open) curl_multi_wakeup(multi);
    return open ? 0 : -1;
}

static Transfer *find(Transfer *list, uint64_t lane, uint64_t slot, uint64_t serial) {
    for (Transfer *t = list->next; t != list; t = t->next)
        if (t->lane == lane && t->slot == slot && t->serial == serial && t->state != DROPPED) return t;
    return NULL;
}

// The reply of a request that is over, for `ab_copy_response` and `ab_release_response`.
// Gives up on one that is not. `out` receives what `ab_request` returns.
Buffer *ab_finish(uint64_t id, uint64_t slot, uint64_t serial, int64_t *out, size_t one) {
    Buffer *buf = NULL;
    Transfer *t = NULL;
    if (one != 1) return NULL;
    *out = -1;
    pthread_mutex_lock(&lock);
    Lane *lane = open_lane(id);
    // Hosts collect in the order they were told, so the first look nearly always finds it.
    if (lane && ((t = find(&lane->told, id, slot, serial)) || (t = find(&lane->over, id, slot, serial)))) {
        *out = t->result;
        buf = t->buf;
        t->buf = NULL;
        destroy(t);
    } else if (lane && ((t = find(&active, id, slot, serial)) || (t = find(&todo, id, slot, serial)))) {
        drop(t);
    }
    pthread_mutex_unlock(&lock);
    if (t && !buf) curl_multi_wakeup(multi);
    return buf;
}
