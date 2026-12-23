#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <curl/curl.h>
#include <curl/mprintf.h>
#include <pthread.h>

typedef struct {
    size_t len;
    size_t cap;
    uint8_t bytes[];
} Buffer;

// Reserve the wire limit but touch only the pages curl fills. Unmapping at
// request completion releases them even when the connection stays open.
Buffer *ab_response(size_t cap) {
    if (cap > SIZE_MAX - sizeof(Buffer) || cap > INT64_MAX) return NULL;
    Buffer *buf = mmap(NULL, sizeof(Buffer) + cap, PROT_READ | PROT_WRITE,
                       MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (buf == MAP_FAILED) return NULL;
    buf->len = 0;
    buf->cap = cap;
    return buf;
}

void ab_release_response(Buffer *buf) {
    munmap(buf, sizeof(Buffer) + buf->cap);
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
    if (n) memcpy(buf->bytes + buf->len, bytes, n);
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
// Pass `reuse` only for requests that are safe to send twice: curl resends
// one when the server turns out to have closed the kept connection.
int64_t ab_request(const char *url, const char *key, const uint8_t *body, size_t size,
                uint64_t timeout_ms, int reuse, Buffer *buf) {
    if (!timeout_ms || timeout_ms > LONG_MAX || strpbrk(key, "\r\n")) return -1;
    if (pthread_once(&curl_once, init_curl) || curl_init_status) return -1;
    CURL *curl = reuse ? take_handle() : curl_easy_init();
    CURLU *parsed = curl_url();
    char *host = NULL, *scheme = NULL, *auth = NULL;
    struct curl_slist *headers = NULL;
    int64_t result = -1;
    if (!curl || !parsed || curl_url_set(parsed, CURLUPART_URL, url, CURLU_DISALLOW_USER) ||
        curl_url_get(parsed, CURLUPART_HOST, &host, 0) ||
        curl_url_get(parsed, CURLUPART_SCHEME, &scheme, 0)) goto done;
    int local = !strcmp(host, "127.0.0.1") || !strcmp(host, "[::1]") || !strcmp(host, "localhost");
    if (strcmp(scheme, "https") && (!local || strcmp(scheme, "http"))) goto done;
    headers = curl_slist_append(NULL, "Content-Type: application/json");
    if (!headers) goto done;
    if (*key) {
        auth = curl_maprintf("Authorization: Bearer %s", key);
        if (!auth) goto done;
        struct curl_slist *both = curl_slist_append(headers, auth);
        if (!both) goto done;
        headers = both;
    }
#define SET(option, value) do { if (curl_easy_setopt(curl, option, value)) goto done; } while (0)
    SET(CURLOPT_CURLU, parsed);
    SET(CURLOPT_HTTPHEADER, headers);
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
#undef SET
    long status = 0;
    if (curl_easy_perform(curl) == CURLE_OK &&
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status) == CURLE_OK && status >= 100)
        result = status >= 200 && status < 300 ? (int64_t)buf->len : -status;
done:
    if (reuse && curl && result >= 0) keep_handle(curl);
    else curl_easy_cleanup(curl);
    curl_url_cleanup(parsed);
    curl_slist_free_all(headers);
    curl_free(scheme);
    curl_free(host);
    curl_free(auth);
    return result;
}
