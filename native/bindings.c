// Native ownership stays here. Blood only receives a handle for a scoped layer
// and copies query results into caller-owned, length-checked slices.
#include <sqlite3.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <stdio.h>
#include <limits.h>
#include <errno.h>

// Statements are prepared once and kept for the life of the store.
enum { READ, SCAN_GROUP, SCAN, PENDING, INSERT, UPDATE_RUN, UPDATE, SET_DONE, BEGIN, COMMIT, ROLLBACK, STATEMENTS };
static const char *const SQL[STATEMENTS] = {
    [READ] = "SELECT body FROM agent_records WHERE collection=?1 AND id=?2",
    [SCAN_GROUP] = "SELECT body FROM agent_records WHERE collection=?1 AND bucket=?2 ORDER BY rowid",
    [SCAN] = "SELECT body FROM agent_records WHERE collection=?1 ORDER BY rowid",
    [PENDING] = "SELECT body FROM agent_records WHERE collection=?1 AND done=0 ORDER BY rowid",
    [INSERT] = "INSERT INTO agent_records(collection,id,bucket,revision,body,done)"
        " VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(collection,id) DO NOTHING",
    // A run's conversation is immutable. Keep the bucket index out
    // of checkpoint updates, and reject a mismatched conversation.
    [UPDATE_RUN] = "UPDATE agent_records SET revision=?4,body=?5"
        " WHERE collection=?1 AND id=?2 AND bucket=?3 AND revision=?6",
    [UPDATE] = "UPDATE agent_records SET bucket=?3,revision=?4,body=?5"
        " WHERE collection=?1 AND id=?2 AND revision=?6",
    // Naming an indexed column rewrites its index even when the value stays
    // the same, so checkpoints only touch `done` when it changes.
    [SET_DONE] = "UPDATE agent_records SET done=?3 WHERE collection=?1 AND id=?2 AND done<>?3",
    [BEGIN] = "BEGIN IMMEDIATE",
    [COMMIT] = "COMMIT",
    [ROLLBACK] = "ROLLBACK",
};

typedef struct {
    sqlite3 *db;
    sqlite3_stmt *kept[STATEMENTS];
    int lease;
} Store;

static sqlite3_stmt *statement(Store *s, int which) {
    if (!s->kept[which] &&
        sqlite3_prepare_v3(s->db, SQL[which], -1, SQLITE_PREPARE_PERSISTENT, &s->kept[which], NULL)) return NULL;
    return s->kept[which];
}

// Bound text belongs to the caller and must not outlive its call.
static void release(sqlite3_stmt *q) {
    sqlite3_reset(q);
    sqlite3_clear_bindings(q);
}

void ab_close(Store *s) {
    if (!s) return;
    for (int i = 0; i < STATEMENTS; i++) sqlite3_finalize(s->kept[i]);
    if (s->db) sqlite3_close_v2(s->db);
    if (s->lease >= 0) close(s->lease);
    free(s);
}

// Stores written before `done` existed gain the column here. A settled run
// that mentions an uncertain operation stays pending, which is always safe.
static int add_done(sqlite3 *db) {
    sqlite3_stmt *q = NULL;
    int missing = sqlite3_prepare_v2(db, "SELECT done FROM agent_records LIMIT 0", -1, &q, NULL);
    sqlite3_finalize(q);
    return missing && sqlite3_exec(db,
        "BEGIN IMMEDIATE;"
        "ALTER TABLE agent_records ADD COLUMN done INTEGER NOT NULL DEFAULT 0;"
        "UPDATE agent_records SET done=1 WHERE collection='runs'"
        " AND json_type(json_extract(body,'$.data'),'$.phase.Settled') IS NOT NULL"
        " AND instr(body,'Unknown')=0 AND instr(body,'Dispatched')=0;"
        "COMMIT;", NULL, NULL, NULL);
}

Store *ab_open(const char *path) {
    Store *s = calloc(1, sizeof(*s));
    if (!s) return NULL;
    s->lease = -1;
    // Avoid opening and closing a descriptor on an existing SQLite file.
    // close() could release another connection's process-scoped POSIX locks.
    char canonical[PATH_MAX], lock[PATH_MAX + 6];
    struct stat st;
    if (stat(path, &st) != 0) {
        if (errno != ENOENT) goto fail;
        int fd = open(path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
        if (fd < 0) goto fail;
        close(fd);
    }
    if (!realpath(path, canonical) || stat(canonical, &st) ||
        !S_ISREG(st.st_mode) || st.st_nlink != 1) goto fail;
    snprintf(lock, sizeof(lock), "%s.lock", canonical);
    s->lease = open(lock, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (s->lease < 0 || flock(s->lease, LOCK_EX | LOCK_NB)) goto fail;
    if (sqlite3_open_v2(canonical, &s->db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL)) goto fail;
    sqlite3_busy_timeout(s->db, 3000);
    if (sqlite3_exec(s->db,
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;"
        "CREATE TABLE IF NOT EXISTS agent_records("
        " collection TEXT NOT NULL, id TEXT NOT NULL, bucket TEXT NOT NULL,"
        " revision INTEGER NOT NULL, body TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,"
        " PRIMARY KEY(collection,id));"
        "CREATE INDEX IF NOT EXISTS agent_bucket ON agent_records(collection,bucket);",
        NULL, NULL, NULL) || add_done(s->db) || sqlite3_exec(s->db,
        "CREATE INDEX IF NOT EXISTS agent_pending ON agent_records(collection) WHERE done=0;",
        NULL, NULL, NULL)) goto fail;
    return s;
fail:
    ab_close(s);
    return NULL;
}

static int bind_text(sqlite3_stmt *q, int slot, const uint8_t *p, size_t n) {
    return sqlite3_bind_text64(q, slot, n ? (const char *)p : "", n, SQLITE_STATIC, SQLITE_UTF8);
}

// Return required size if the first buffer was too small. The layer holds
// the only write lease throughout both reads.
int64_t ab_read(Store *s, const uint8_t *collection, size_t cn, const uint8_t *key, size_t kn,
                int mode, uint8_t *out, size_t cap) {
    if (mode < READ || mode > PENDING) return -1;
    sqlite3_stmt *q = statement(s, mode);
    if (!q) return -1;
    int64_t result = -1;
    if (bind_text(q, 1, collection, cn) || (mode <= SCAN_GROUP && bind_text(q, 2, key, kn))) goto done;
    size_t used = 1;
    if (cap) out[0] = '[';
    int rc;
    while ((rc = sqlite3_step(q)) == SQLITE_ROW) {
        const unsigned char *body = sqlite3_column_text(q, 0);
        int n = sqlite3_column_bytes(q, 0);
        if (!body || n <= 0 || used > INT64_MAX - (size_t)n - 2) goto done;
        if (used > 1) {
            if (used < cap) out[used] = ',';
            used++;
        }
        if (used + n <= cap) memcpy(out + used, body, n);
        used += n;
    }
    if (rc != SQLITE_DONE) goto done;
    if (used < cap) out[used] = ']';
    result = (int64_t)used + 1;
done:
    release(q);
    return result;
}

int ab_transaction(Store *s, int op) {
    if (op < 0 || op > ROLLBACK - BEGIN) return -1;
    sqlite3_stmt *q = statement(s, BEGIN + op);
    if (!q) return -1;
    int rc = sqlite3_step(q);
    release(q);
    return rc == SQLITE_DONE ? 0 : -1;
}

static int set_done(Store *s, const uint8_t *collection, size_t cn, const uint8_t *id, size_t in, int done) {
    sqlite3_stmt *q = statement(s, SET_DONE);
    if (!q) return -1;
    int failed = bind_text(q, 1, collection, cn) || bind_text(q, 2, id, in) ||
        sqlite3_bind_int(q, 3, done) || sqlite3_step(q) != SQLITE_DONE;
    release(q);
    return failed ? -1 : 0;
}

int ab_write(Store *s, const uint8_t *collection, size_t cn, const uint8_t *id, size_t in,
             const uint8_t *bucket, size_t bn, uint64_t rev, const uint8_t *body, size_t n,
             int done, int64_t expected) {
    int insert = expected < 0;
    int run = cn == 4 && memcmp(collection, "runs", 4) == 0;
    sqlite3_stmt *q = rev > INT64_MAX ? NULL : statement(s, insert ? INSERT : run ? UPDATE_RUN : UPDATE);
    if (!q) return -1;
    int result = -1;
    if (!bind_text(q, 1, collection, cn) && !bind_text(q, 2, id, in) && !bind_text(q, 3, bucket, bn) &&
        !sqlite3_bind_int64(q, 4, (int64_t)rev) && !bind_text(q, 5, body, n) &&
        !sqlite3_bind_int64(q, 6, insert ? done : expected) && sqlite3_step(q) == SQLITE_DONE)
        result = sqlite3_changes(s->db);
    release(q);
    if (result == 1 && !insert && set_done(s, collection, cn, id, in, done)) return -1;
    return result;
}

#include <curl/curl.h>
#include <curl/mprintf.h>
#include <pthread.h>

typedef struct {
    uint8_t *bytes;
    size_t len;
    size_t cap;
} Buffer;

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
                uint64_t timeout_ms, int reuse, uint8_t *out, size_t cap) {
    if (!timeout_ms || timeout_ms > LONG_MAX || strpbrk(key, "\r\n")) return -1;
    if (pthread_once(&curl_once, init_curl) || curl_init_status) return -1;
    CURL *curl = reuse ? take_handle() : curl_easy_init();
    CURLU *parsed = curl_url();
    char *host = NULL, *scheme = NULL, *auth = NULL;
    struct curl_slist *headers = NULL;
    Buffer buf = {out, 0, cap};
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
    SET(CURLOPT_WRITEDATA, &buf);
    SET(CURLOPT_FOLLOWLOCATION, 0L);
    if (local) SET(CURLOPT_PROXY, "");
#undef SET
    long status = 0;
    if (curl_easy_perform(curl) == CURLE_OK &&
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status) == CURLE_OK && status >= 100)
        result = status >= 200 && status < 300 ? (int64_t)buf.len : -status;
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
