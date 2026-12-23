// Only the lab database format. One connection per non-shareable Journal layer.
#include <limits.h>
#include <sqlite3.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

enum { HEAD, ORIGIN, EVENT, ENTRY, START, INITIAL, CHANGE, RECORD, HISTORY, COUNT };
static const char *const sql[COUNT] = {
    "SELECT state FROM run_head WHERE run_id=?1",
    "SELECT first_head FROM runs WHERE run_id=?1",
    "SELECT event FROM events WHERE run_id=?1 AND revision=?2",
    "SELECT raw FROM history_log WHERE conversation_id=?1 AND seq=?2",
    ("INSERT INTO runs SELECT ?1,?2,?3,?4 WHERE ?3=coalesce("
    "(SELECT max(seq) FROM history_log WHERE conversation_id=?2),0) ON CONFLICT DO NOTHING"),
    "INSERT INTO run_head VALUES(?1,?2)",
    "UPDATE run_head SET state=?3 WHERE run_id=?1 AND state=?2",
    "INSERT INTO events VALUES(?1,?2,?3)",
    "INSERT INTO history_log VALUES(?1,?2,?3)"
};

typedef struct { sqlite3 *db; sqlite3_stmt *stmt[COUNT]; } Ledger;

void lab_close(Ledger *l) {
    if (!l) return;
    for (int i = 0; i < COUNT; ++i) sqlite3_finalize(l->stmt[i]);
    if (l->db) sqlite3_close_v2(l->db);
    free(l);
}

Ledger *lab_open(const char *path) {
    Ledger *l = calloc(1, sizeof(*l));
    if (!l) return NULL;
    if (sqlite3_open_v2(path, &l->db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL)
        || sqlite3_busy_timeout(l->db, 3000)
        || sqlite3_exec(l->db,
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;"
            "CREATE TABLE IF NOT EXISTS runs(run_id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL,"
            "prior_seq INTEGER NOT NULL, first_head BLOB NOT NULL);"
            "CREATE TABLE IF NOT EXISTS run_head(run_id INTEGER PRIMARY KEY, state BLOB NOT NULL CHECK(length(state)<=512));"
            "CREATE TABLE IF NOT EXISTS events(run_id INTEGER, revision INTEGER, event BLOB NOT NULL,"
            "PRIMARY KEY(run_id,revision)) WITHOUT ROWID;"
            "CREATE TABLE IF NOT EXISTS history_log(conversation_id INTEGER, seq INTEGER, raw BLOB NOT NULL,"
            "PRIMARY KEY(conversation_id,seq)) WITHOUT ROWID;", NULL, NULL, NULL)) goto fail;
    for (int i=0; i<COUNT; ++i)
        if (sqlite3_prepare_v2(l->db, sql[i], -1, &l->stmt[i], NULL)) goto fail;
    return l;
fail:
    lab_close(l);
    return NULL;
}

int lab_tx(Ledger *l, int op) {
    const char *cmd = op == 0 ? "BEGIN IMMEDIATE" : op == 1 ? "COMMIT" : "ROLLBACK";
    return sqlite3_exec(l->db, cmd, NULL, NULL, NULL);
}

static int number(sqlite3_stmt *q, int slot, uint64_t n) {
    return n > INT64_MAX || sqlite3_bind_int64(q, slot, (sqlite3_int64)n);
}
static int blob(sqlite3_stmt *q, int slot, const uint8_t *p, size_t n) {
    // Every path resets and unbinds before the borrowed Blood slices expire.
    return !n || sqlite3_bind_blob64(q, slot, p, n, SQLITE_STATIC);
}
static void release(sqlite3_stmt *q) {
    sqlite3_reset(q);
    sqlite3_clear_bindings(q);
}

int64_t lab_read(Ledger *l, int kind, uint64_t id, uint64_t seq, uint8_t *out, size_t cap) {
    if (kind < HEAD || kind > ENTRY) return -1;
    sqlite3_stmt *q = l->stmt[kind];
    int64_t result = -1;
    if (number(q,1,id) || (kind >= EVENT && number(q,2,seq))) goto done;
    int rc = sqlite3_step(q);
    if (rc == SQLITE_DONE) result = -2;
    if (rc == SQLITE_ROW && sqlite3_column_type(q,0)==SQLITE_BLOB) {
        const void *p = sqlite3_column_blob(q,0);
        int n = sqlite3_column_bytes(q,0);
        if (!p || n <= 0) goto done;
        if ((size_t)n <= cap) memcpy(out,p,(size_t)n);
        result = n;
    }
done:
    release(q);
    return result;
}

static int write_row(sqlite3_stmt *q, int bad) {
    int result = -1;
    if (!bad && sqlite3_step(q) == SQLITE_DONE) result = sqlite3_changes(sqlite3_db_handle(q));
    release(q);
    return result;
}

int lab_create(Ledger *l, uint64_t run, uint64_t conversation, uint64_t prior,
               const uint8_t *state, size_t len, const uint8_t *input, size_t size) {
    sqlite3_stmt *q = l->stmt[START];
    int rc = write_row(q, number(q,1,run) || number(q,2,conversation) || number(q,3,prior) || blob(q,4,state,len));
    if (rc != 1) return rc;
    q = l->stmt[INITIAL];
    if (write_row(q, number(q,1,run) || blob(q,2,state,len)) != 1) return -1;
    q = l->stmt[HISTORY];
    return write_row(q, number(q,1,conversation) || number(q,2,prior+1) || blob(q,3,input,size));
}

int lab_append(Ledger *l, uint64_t run, uint64_t revision, uint64_t conversation, uint64_t seq,
               const uint8_t *old, size_t a, const uint8_t *next, size_t b,
               const uint8_t *event, size_t c, const uint8_t *raw, size_t n) {
    sqlite3_stmt *q = l->stmt[CHANGE];
    int rc = write_row(q, number(q,1,run) || blob(q,2,old,a) || blob(q,3,next,b));
    if (rc != 1) return rc;
    q = l->stmt[RECORD];
    if (write_row(q, number(q,1,run) || number(q,2,revision) || blob(q,3,event,c)) != 1) return -1;
    if (!n) return 1;
    q = l->stmt[HISTORY];
    return write_row(q, number(q,1,conversation) || number(q,2,seq) || blob(q,3,raw,n));
}
