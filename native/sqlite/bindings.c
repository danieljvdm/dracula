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
enum {
    READ, SCAN_GROUP, SCAN, ENTRIES, NEWEST,
    INSERT, UPDATE_RUN, UPDATE, SET_DONE, APPEND, BEGIN, COMMIT, ROLLBACK, STATEMENTS
};
#define RECORD "SELECT id,bucket,revision,done,body FROM agent_records WHERE collection=?1"
static const char *const SQL[STATEMENTS] = {
    [READ] = RECORD " AND id=?2",
    [SCAN_GROUP] = RECORD " AND bucket=?2 AND done=0 ORDER BY rowid",
    [SCAN] = RECORD " AND done=0 ORDER BY rowid",
    [ENTRIES] = "SELECT body FROM agent_entries WHERE stream=?1 AND seq>=?2 AND seq<?3 ORDER BY seq",
    // The length of a blob is known without reading its overflow pages.
    [NEWEST] = "SELECT seq,length(body) FROM agent_entries WHERE stream=?1 ORDER BY seq DESC",
    [INSERT] = "INSERT INTO agent_records(collection,id,bucket,revision,body,done)"
        " VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(collection,id) DO NOTHING",
    // A run's conversation is immutable. Keep the index out of
    // checkpoint updates, and reject a mismatched conversation.
    [UPDATE_RUN] = "UPDATE agent_records SET revision=?4,body=?5"
        " WHERE collection=?1 AND id=?2 AND bucket=?3 AND revision=?6",
    [UPDATE] = "UPDATE agent_records SET bucket=?3,revision=?4,body=?5"
        " WHERE collection=?1 AND id=?2 AND revision=?6",
    // Naming an indexed column rewrites its index even when the value stays
    // the same, so checkpoints only touch `done` when it changes.
    [SET_DONE] = "UPDATE agent_records SET done=?3 WHERE collection=?1 AND id=?2 AND done<>?3",
    // Only the position right after the last entry is accepted.
    [APPEND] = "INSERT INTO agent_entries(stream,seq,body) SELECT ?1,?2,?3"
        " WHERE ?2=(SELECT coalesce(max(seq)+1,0) FROM agent_entries WHERE stream=?1)",
    [BEGIN] = "BEGIN IMMEDIATE",
    [COMMIT] = "COMMIT",
    [ROLLBACK] = "ROLLBACK",
};

typedef struct {
    sqlite3 *db;
    sqlite3_stmt *kept[STATEMENTS];
    int lease;
    // The last query's result, until the caller copies it out.
    uint8_t *out;
    size_t used, cap;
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
    free(s->out);
    free(s);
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
    return s;
fail:
    ab_close(s);
    return NULL;
}

static int number(sqlite3 *db, const char *sql) {
    sqlite3_stmt *q = NULL;
    int n = -1;
    if (!sqlite3_prepare_v2(db, sql, -1, &q, NULL) && sqlite3_step(q) == SQLITE_ROW) n = sqlite3_column_int(q, 0);
    sqlite3_finalize(q);
    return n;
}

// Returns 1 without changing the file if another version of the format wrote it.
int ab_prepare(Store *s) {
    enum { FORMAT = 3 };
    int format = number(s->db, "PRAGMA user_version");
    int tables = number(s->db, "SELECT count(*) FROM sqlite_schema");
    if (format < 0 || tables < 0) return -1;
    if (format != FORMAT && (format || tables)) return 1;
    if (sqlite3_exec(s->db, "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;", NULL, NULL, NULL)) return -1;
    if (format == FORMAT) return 0;
    return sqlite3_exec(s->db,
        "BEGIN IMMEDIATE;"
        "CREATE TABLE agent_records("
        " collection TEXT NOT NULL, id TEXT NOT NULL, bucket TEXT NOT NULL,"
        " revision INTEGER NOT NULL, done INTEGER NOT NULL, body TEXT NOT NULL,"
        " PRIMARY KEY(collection,id));"
        "CREATE INDEX agent_open ON agent_records(collection,bucket) WHERE done=0;"
        "CREATE TABLE agent_entries("
        " stream TEXT NOT NULL, seq INTEGER NOT NULL, body BLOB NOT NULL,"
        " PRIMARY KEY(stream,seq)) WITHOUT ROWID;"
        "PRAGMA user_version=3;"
        "COMMIT;", NULL, NULL, NULL) ? -1 : 0;
}

static int bind_text(sqlite3_stmt *q, int slot, const uint8_t *p, size_t n) {
    return sqlite3_bind_text64(q, slot, n ? (const char *)p : "", n, SQLITE_STATIC, SQLITE_UTF8);
}

static int put(Store *s, const void *p, size_t n) {
    if (n > SIZE_MAX / 4 - s->used) return -1;
    if (s->used + n > s->cap) {
        size_t cap = s->cap ? s->cap : 4096;
        while (cap < s->used + n) cap *= 2;
        uint8_t *out = realloc(s->out, cap);
        if (!out) return -1;
        s->out = out;
        s->cap = cap;
    }
    if (n) memcpy(s->out + s->used, p, n);
    s->used += n;
    return 0;
}

// Results are a sequence of little-endian 64-bit integers and length-prefixed columns.
static int put_int(Store *s, int64_t n) { return put(s, &n, sizeof(n)); }

static int put_column(Store *s, sqlite3_stmt *q, int column) {
    const void *p = sqlite3_column_blob(q, column);
    int n = sqlite3_column_bytes(q, column);
    return (!p && n) || put_int(s, n) || put(s, p, (size_t)n);
}

static int64_t clamp(uint64_t n) { return n > INT64_MAX ? INT64_MAX : (int64_t)n; }

// Queries return the size of their result, or -1. ab_take copies it out.
int64_t ab_read(Store *s, const uint8_t *collection, size_t cn, const uint8_t *key, size_t kn, int mode) {
    if (mode < READ || mode > SCAN) return -1;
    sqlite3_stmt *q = statement(s, mode);
    if (!q) return -1;
    int64_t result = -1;
    s->used = 0;
    if (bind_text(q, 1, collection, cn) || (mode != SCAN && bind_text(q, 2, key, kn))) goto done;
    int rc;
    while ((rc = sqlite3_step(q)) == SQLITE_ROW) {
        if (put_column(s, q, 0) || put_column(s, q, 1) || put_int(s, sqlite3_column_int64(q, 2)) ||
            put_int(s, sqlite3_column_int64(q, 3)) || put_column(s, q, 4)) goto done;
    }
    if (rc == SQLITE_DONE) result = (int64_t)s->used;
done:
    release(q);
    return result;
}

int64_t ab_entries(Store *s, const uint8_t *stream, size_t sn, uint64_t start, uint64_t end) {
    sqlite3_stmt *q = statement(s, ENTRIES);
    if (!q) return -1;
    int64_t result = -1;
    s->used = 0;
    if (bind_text(q, 1, stream, sn) || sqlite3_bind_int64(q, 2, clamp(start)) ||
        sqlite3_bind_int64(q, 3, clamp(end))) goto done;
    int rc;
    while ((rc = sqlite3_step(q)) == SQLITE_ROW) if (put_column(s, q, 0)) goto done;
    if (rc == SQLITE_DONE) result = (int64_t)s->used;
done:
    release(q);
    return result;
}

// Two integers: the first of the newest entries that fit in `bytes`, and the stream's length.
int64_t ab_newest(Store *s, const uint8_t *stream, size_t sn, uint64_t bytes) {
    sqlite3_stmt *q = statement(s, NEWEST);
    if (!q) return -1;
    int64_t start = 0, end = 0, result = -1;
    s->used = 0;
    if (bind_text(q, 1, stream, sn)) goto done;
    int rc;
    while ((rc = sqlite3_step(q)) == SQLITE_ROW) {
        int64_t seq = sqlite3_column_int64(q, 0);
        uint64_t need = (uint64_t)sqlite3_column_int64(q, 1) + (end != 0);
        if (!end) start = end = seq + 1;
        if (need > bytes) break;
        bytes -= need;
        start = seq;
    }
    if ((rc == SQLITE_ROW || rc == SQLITE_DONE) && !put_int(s, start) && !put_int(s, end)) result = (int64_t)s->used;
done:
    release(q);
    return result;
}

void ab_take(Store *s, uint8_t *out, size_t n) {
    if (n <= s->used && n) memcpy(out, s->out, n);
    s->used = 0;
    if (s->cap > 1 << 20) {
        free(s->out);
        s->out = NULL;
        s->cap = 0;
    }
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

// Returns 1, or 0 if `at` is not the end of the stream.
int ab_append(Store *s, const uint8_t *stream, size_t sn, uint64_t at, const uint8_t *body, size_t n) {
    sqlite3_stmt *q = at > INT64_MAX ? NULL : statement(s, APPEND);
    if (!q) return -1;
    int result = -1;
    if (!bind_text(q, 1, stream, sn) && !sqlite3_bind_int64(q, 2, (int64_t)at) &&
        !sqlite3_bind_blob64(q, 3, n ? (const void *)body : "", n, SQLITE_STATIC) && sqlite3_step(q) == SQLITE_DONE)
        result = sqlite3_changes(s->db);
    release(q);
    return result;
}
