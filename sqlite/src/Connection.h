/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at

 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#ifndef SQLITE_CONNECTION_H
#define SQLITE_CONNECTION_H

/* Connections and statements, and who keeps what alive.
 *
 * The object of a statement holds the object of its connection, so when the collector finds the second dead the first
 * is dead as well. Each record goes with its object or with the thread, and a statement also when it is finalized:
 * a Statement that exists has a statement of SQLite and is in the list of its Connection. */

#include <atomic>
#include <functional>
#include <string_view>
#include <utility>
#include <vector>

#include <node.h>

#include "Values.h"

/* src/sqlite.c */
extern "C" {
    sqlite3_value *getColumn(sqlite3_stmt *stmt, int column);
    unsigned int getSchemaNumber(sqlite3 *db);
    sqlite3_value *takeParameter(sqlite3_stmt *stmt, int index);
}

namespace Sqlite {

struct Connection;
struct Statement;

/* What a thread has of this addon */
struct Environment {
    Isolate *isolate;
    Connection *connections = nullptr;
    /* A copy of an object is made faster than one of a template */
    Global<Object> connectionObject, statementObject;
    /* Functions of lib/binding.js */
    Global<Function> describeError, createNulError, bind;
    /* What JavaScript reads after a call beside the value it returns. A function of the user can run other statements
     * inside of a call: it is written when nothing more runs */
    Global<ArrayBuffer> sharedBuffer;
    /* Numbers by the indexes in lib/binding.js */
    double *state;
    /* Of the row that an iteration is on, by column */
    double *numbers;
    int32_t *integers, *kinds;
    SharedBlobs sharedBlobs;
    /* By a call that is not at its end */
    bool sharedBlobsTaken = false;
};

static const int CHANGES = 0, RUN = 1, RESHAPED = 2, COLUMNS = 3, HAS_MORE = 4, PARAMETERS = 5, SHARED_BLOBS = 6, IS_MADE = 7, STATE_LENGTH = 8;

/* What a column of that row has: INTEGER one of `integers`, NUMBER one of `numbers`, RETURNED the value that next() returned,
 * OTHER one that value() gives */
static const int NOTHING = 0, INTEGER = 1, NUMBER = 2, RETURNED = 3, OTHER = 4;

/* STRICT is of JavaScript alone */
static const int SAFE_INTEGERS = 1, STRICT = 2, OWNED_BY_DATABASE = 4;

struct Connection {
    Environment *environment;
    /* Null once it is closed for good */
    sqlite3 *db;
    uint64_t number;
    /* What the collector is told that this uses */
    int64_t memory;
    Connection *previous = nullptr, *next;
    /* Those of prepare() and those that close() finalizes: of query() and transaction() */
    Statement *statements[2] = {};
    /* The last ones of prepare(), by the hash of their SQL */
    static const int RECENT = 64;
    Statement *recent[RECENT] = {};
    Global<Object> object;
    /* After close(), while statements of prepare() are left */
    bool closed = false;
    /* A function of the user runs inside of a statement: what it was called from must not be reset or freed */
    bool busy = false;
    /* An exception waits for that statement to return: nothing of the user runs before */
    bool thrown = false;
    /* JavaScript cannot run: the collector or the end of the thread finalizes */
    bool mute = false;

    /* onInsert, onUpdate, onDelete and the Database they are called with. The object of the connection holds them */
    Global<Function> hooks[3];
    Global<Object> database;
    bool safeIntegersInHooks = false;

    Connection(Environment *environment, sqlite3 *db, int64_t memory) : environment(environment), db(db), memory(memory), next(environment->connections) {
        static std::atomic<uint64_t> numbers { 0 };
        number = numbers++;
        if (next) next->previous = this;
        environment->connections = this;
    }

    ~Connection() {
        (previous ? previous->next : environment->connections) = next;
        if (next) next->previous = previous;
    }

    /* Of the user's point of view */
    sqlite3 *open() {
        return closed ? nullptr : db;
    }
};

/* What prepare() was given, and the schema it was compiled for */
struct Source {
    std::string sql;
    int flags;
    unsigned int schemaNumber;

    size_t slot() const { return std::hash<std::string>()(sql) % Connection::RECENT; }
};

struct Statement {
    Connection *connection;
    /* Null once a newer one has it, see takeOver() */
    sqlite3_stmt *stmt;
    Statement *previous = nullptr, *next;
    Global<Object> object;
    bool ownedByDatabase, safeIntegers;
    /* The names of the columns may be others than JavaScript knows */
    bool reshaped = true;
    /* It did not run since it was reset */
    bool ready = true;
    /* The collector is told of the memory of `stmt` */
    bool counted = false;
    /* How often it ran before `stmt` was compiled again, see getRun() */
    int earlierRuns = 0;
    /* Of one that can be taken over or was, and then the values its parameters had */
    std::shared_ptr<Source> source;
    std::vector<sqlite3_value *> parameters;

    Statement(Connection *connection, sqlite3_stmt *stmt, int flags) : connection(connection), stmt(stmt), ownedByDatabase(flags & OWNED_BY_DATABASE), safeIntegers(flags & SAFE_INTEGERS) {
        next = connection->statements[ownedByDatabase];
        if (next) next->previous = this;
        connection->statements[ownedByDatabase] = this;
    }

    ~Statement() {
        if (!connection) return;
        freeParameters();
        if (source && connection->recent[source->slot()] == this) connection->recent[source->slot()] = nullptr;
        (previous ? previous->next : connection->statements[ownedByDatabase]) = next;
        if (next) next->previous = previous;
    }

    /* Before the database is closed, whose memory they are */
    void freeParameters() {
        for (sqlite3_value *value : parameters) sqlite3_value_free(value);
        parameters.clear();
    }
};

/* What the object of a statement points at once that is finalized */
alignas(8) static char CLOSED_WITH_DATABASE;

/* SQLite keeps some 48 KB for each connection from the start, and a statement takes a few KB */
static const int64_t CONNECTION_MEMORY = 65536, STATEMENT_MEMORY = 4096;

#if (V8_MAJOR_VERSION >= 14)
static inline void *getPointer(Local<Object> object) { return object->GetAlignedPointerFromInternalField(0, 0); }
static inline void setPointer(Local<Object> object, void *pointer) { object->SetAlignedPointerInInternalField(0, pointer, 0); }
#else
static inline void *getPointer(Local<Object> object) { return object->GetAlignedPointerFromInternalField(0); }
static inline void setPointer(Local<Object> object, void *pointer) { object->SetAlignedPointerInInternalField(0, pointer); }
#endif

static inline Local<Object> copyOf(Isolate *isolate, const Global<Object> &object) {
#if (V8_MAJOR_VERSION >= 13)
    return object.Get(isolate)->Clone(isolate);
#else
    return object.Get(isolate)->Clone();
#endif
}

static inline void throwError(Isolate *isolate, const char *message) {
    throwError(isolate, Exception::Error, message);
}

static inline void throwTypeError(Isolate *isolate, const char *message) {
    throwError(isolate, Exception::TypeError, message);
}

static const char *nameOfCode(int code) {
    switch (code) {
#define NAME(code) case code: return #code;
    NAME(SQLITE_ERROR) NAME(SQLITE_INTERNAL) NAME(SQLITE_PERM) NAME(SQLITE_ABORT) NAME(SQLITE_BUSY) NAME(SQLITE_LOCKED)
    NAME(SQLITE_NOMEM) NAME(SQLITE_READONLY) NAME(SQLITE_INTERRUPT) NAME(SQLITE_IOERR) NAME(SQLITE_CORRUPT)
    NAME(SQLITE_NOTFOUND) NAME(SQLITE_FULL) NAME(SQLITE_CANTOPEN) NAME(SQLITE_PROTOCOL) NAME(SQLITE_EMPTY)
    NAME(SQLITE_SCHEMA) NAME(SQLITE_TOOBIG) NAME(SQLITE_CONSTRAINT) NAME(SQLITE_MISMATCH) NAME(SQLITE_MISUSE)
    NAME(SQLITE_NOLFS) NAME(SQLITE_AUTH) NAME(SQLITE_FORMAT) NAME(SQLITE_RANGE) NAME(SQLITE_NOTADB) NAME(SQLITE_NOTICE)
    NAME(SQLITE_WARNING) NAME(SQLITE_ERROR_MISSING_COLLSEQ) NAME(SQLITE_ERROR_RETRY) NAME(SQLITE_ERROR_SNAPSHOT)
    NAME(SQLITE_IOERR_READ) NAME(SQLITE_IOERR_SHORT_READ) NAME(SQLITE_IOERR_WRITE) NAME(SQLITE_IOERR_FSYNC)
    NAME(SQLITE_IOERR_DIR_FSYNC) NAME(SQLITE_IOERR_TRUNCATE) NAME(SQLITE_IOERR_FSTAT) NAME(SQLITE_IOERR_UNLOCK)
    NAME(SQLITE_IOERR_RDLOCK) NAME(SQLITE_IOERR_DELETE) NAME(SQLITE_IOERR_BLOCKED) NAME(SQLITE_IOERR_NOMEM)
    NAME(SQLITE_IOERR_ACCESS) NAME(SQLITE_IOERR_CHECKRESERVEDLOCK) NAME(SQLITE_IOERR_LOCK) NAME(SQLITE_IOERR_CLOSE)
    NAME(SQLITE_IOERR_DIR_CLOSE) NAME(SQLITE_IOERR_SHMOPEN) NAME(SQLITE_IOERR_SHMSIZE) NAME(SQLITE_IOERR_SHMLOCK)
    NAME(SQLITE_IOERR_SHMMAP) NAME(SQLITE_IOERR_SEEK) NAME(SQLITE_IOERR_DELETE_NOENT) NAME(SQLITE_IOERR_MMAP)
    NAME(SQLITE_IOERR_GETTEMPPATH) NAME(SQLITE_IOERR_CONVPATH) NAME(SQLITE_IOERR_VNODE) NAME(SQLITE_IOERR_AUTH)
    NAME(SQLITE_IOERR_BEGIN_ATOMIC) NAME(SQLITE_IOERR_COMMIT_ATOMIC) NAME(SQLITE_IOERR_ROLLBACK_ATOMIC)
    NAME(SQLITE_IOERR_DATA) NAME(SQLITE_IOERR_CORRUPTFS) NAME(SQLITE_IOERR_IN_PAGE) NAME(SQLITE_LOCKED_SHAREDCACHE)
    NAME(SQLITE_LOCKED_VTAB) NAME(SQLITE_BUSY_RECOVERY) NAME(SQLITE_BUSY_SNAPSHOT) NAME(SQLITE_BUSY_TIMEOUT)
    NAME(SQLITE_CANTOPEN_NOTEMPDIR) NAME(SQLITE_CANTOPEN_ISDIR) NAME(SQLITE_CANTOPEN_FULLPATH)
    NAME(SQLITE_CANTOPEN_CONVPATH) NAME(SQLITE_CANTOPEN_DIRTYWAL) NAME(SQLITE_CANTOPEN_SYMLINK)
    NAME(SQLITE_CORRUPT_VTAB) NAME(SQLITE_CORRUPT_SEQUENCE) NAME(SQLITE_CORRUPT_INDEX) NAME(SQLITE_READONLY_RECOVERY)
    NAME(SQLITE_READONLY_CANTLOCK) NAME(SQLITE_READONLY_ROLLBACK) NAME(SQLITE_READONLY_DBMOVED)
    NAME(SQLITE_READONLY_CANTINIT) NAME(SQLITE_READONLY_DIRECTORY) NAME(SQLITE_ABORT_ROLLBACK)
    NAME(SQLITE_CONSTRAINT_CHECK) NAME(SQLITE_CONSTRAINT_COMMITHOOK) NAME(SQLITE_CONSTRAINT_FOREIGNKEY)
    NAME(SQLITE_CONSTRAINT_FUNCTION) NAME(SQLITE_CONSTRAINT_NOTNULL) NAME(SQLITE_CONSTRAINT_PRIMARYKEY)
    NAME(SQLITE_CONSTRAINT_TRIGGER) NAME(SQLITE_CONSTRAINT_UNIQUE) NAME(SQLITE_CONSTRAINT_VTAB)
    NAME(SQLITE_CONSTRAINT_ROWID) NAME(SQLITE_CONSTRAINT_PINNED) NAME(SQLITE_CONSTRAINT_DATATYPE)
    NAME(SQLITE_NOTICE_RECOVER_WAL) NAME(SQLITE_NOTICE_RECOVER_ROLLBACK) NAME(SQLITE_NOTICE_RBU)
    NAME(SQLITE_WARNING_AUTOINDEX) NAME(SQLITE_AUTH_USER) NAME(SQLITE_OK_LOAD_PERMANENTLY) NAME(SQLITE_OK_SYMLINK)
#undef NAME
    }
    return nullptr;
}

/* An SQLiteError */
static void throwSqliteError(Environment *environment, int code, const char *message, int byteOffset = -1) {
    Isolate *isolate = environment->isolate;
    const char *name = nameOfCode(code);
    Local<String> text;
    if (!toString(isolate, message).ToLocal(&text)) return;
    Local<Value> error = Exception::Error(text), ignored;
    Local<Value> arguments[] = {error, name ? String::NewFromUtf8(isolate, name).ToLocalChecked().As<Value>() : Undefined(isolate).As<Value>(), Integer::New(isolate, code), Integer::New(isolate, byteOffset)};
    if (environment->describeError.Get(isolate)->Call(isolate->GetCurrentContext(), Undefined(isolate), 4, arguments).ToLocal(&ignored)) isolate->ThrowException(error);
}

/* What SQLite says of the last call. The offset is of what it was given inside the text of the user. The message is
 * SQLite's until its next call, which the collector can make while the error is created */
static void throwSqliteError(Connection *connection, int offset = 0) {
    int byteOffset = sqlite3_error_offset(connection->db);
    std::string message = sqlite3_errmsg(connection->db);
    throwSqliteError(connection->environment, sqlite3_extended_errcode(connection->db), message.c_str(), byteOffset < 0 ? byteOffset : byteOffset + offset);
}

/* Before anything that SQLite is asked for this connection */
static inline bool isIdle(Connection *connection) {
    if (!connection->busy) return true;
    throwTypeError(connection->environment->isolate, "This database connection is busy executing a query");
    return false;
}

static inline void count(Isolate *isolate, Statement *statement, bool counted) {
    if (statement->counted != counted) isolate->AdjustAmountOfExternalAllocatedMemory(counted ? STATEMENT_MEMORY : -STATEMENT_MEMORY);
    statement->counted = counted;
}

/* Frees the statement and the record. Functions of the user may run in here: to finalize can be to commit */
static void finalize(Statement *statement, void *left = nullptr) {
    Isolate *isolate = statement->connection->environment->isolate;
    setPointer(statement->object.Get(isolate), left);
    sqlite3_stmt *stmt = statement->stmt;
    count(isolate, statement, false);
    delete statement;
    sqlite3_finalize(stmt);
}

/* Closes it for good when no statement is left. SQLite itself waits for those that are not ours: of a virtual table, and
 * of a run() whose parameters closed the database */
static void closeIfDrained(Connection *connection) {
    if (!connection->closed || !connection->db || connection->statements[false] || connection->statements[true]) return;
    sqlite3_close_v2(std::exchange(connection->db, nullptr));
    connection->environment->isolate->AdjustAmountOfExternalAllocatedMemory(-connection->memory);
}

/* The object of a statement is dead. The connection may have gone in this collection already */
static void collectStatement(const WeakCallbackInfo<Statement> &info) {
    Statement *statement = info.GetParameter();
    statement->object.Reset();
    Connection *connection = statement->connection;
    sqlite3_stmt *stmt = statement->stmt;
    count(info.GetIsolate(), statement, false);
    delete statement;
    if (!connection) return;
    bool mute = std::exchange(connection->mute, true);
    sqlite3_finalize(stmt);
    closeIfDrained(connection);
    connection->mute = mute;
}

/* Finalizes and closes without JavaScript. The records of the statements stay for collectStatement() */
static void closeMute(Connection *connection) {
    connection->mute = true;
    for (Statement *&first : connection->statements) {
        while (Statement *statement = first) {
            first = statement->next;
            statement->connection = nullptr;
            statement->freeParameters();
            sqlite3_finalize(statement->stmt);
        }
    }
    connection->closed = true;
    closeIfDrained(connection);
}

static void collectConnection(const WeakCallbackInfo<Connection> &info) {
    Connection *connection = info.GetParameter();
    connection->object.Reset();
    closeMute(connection);
    delete connection;
}

static Local<Object> createObject(Connection *connection) {
    Isolate *isolate = connection->environment->isolate;
    Local<Object> object = copyOf(isolate, connection->environment->connectionObject);
    setPointer(object, connection);
    connection->object.Reset(isolate, object);
    connection->object.SetWeak(connection, collectConnection, WeakCallbackType::kParameter);
    isolate->AdjustAmountOfExternalAllocatedMemory(connection->memory);
    return object;
}

static Local<Object> createObject(Statement *statement, Local<Object> connectionObject) {
    Isolate *isolate = statement->connection->environment->isolate;
    Local<Object> object = copyOf(isolate, statement->connection->environment->statementObject);
    setPointer(object, statement);
    object->SetInternalField(1, connectionObject);
    statement->object.Reset(isolate, object);
    statement->object.SetWeak(statement, collectStatement, WeakCallbackType::kParameter);
    count(isolate, statement, true);
    return object;
}

/* Programs prepare the same SQL again and again and use each statement once. To compile it takes longer than to run it,
 * and the old ones wait for the collector. So a new one takes the compiled statement over from the last one with the same
 * SQL, unless that is in the middle of a run or would be compiled otherwise now. The old one keeps the values of its
 * parameters and is compiled again if it is used after all, and then keeps what it has */
static sqlite3_stmt *takeOver(Connection *connection, const std::string_view &sql, int flags, std::shared_ptr<Source> &source) {
    Statement *statement = connection->recent[std::hash<std::string_view>()(sql) % Connection::RECENT];
    if (!statement || statement->source->sql != sql || statement->source->flags != flags || sqlite3_stmt_busy(statement->stmt) ||
        sqlite3_expired(statement->stmt) || statement->source->schemaNumber != getSchemaNumber(connection->db)) return nullptr;
    for (int i = 0, count = sqlite3_bind_parameter_count(statement->stmt); i < count; i++) statement->parameters.push_back(takeParameter(statement->stmt, i));
    count(connection->environment->isolate, statement, false);
    source = statement->source;
    statement->earlierRuns += sqlite3_stmt_status(statement->stmt, SQLITE_STMTSTATUS_RUN, 1);
    if (!std::exchange(statement->ready, true)) sqlite3_reset(statement->stmt);
    return std::exchange(statement->stmt, nullptr);
}

/* Compiles a statement again that another one took over. False when it threw: the schema can have changed */
static bool restore(Statement *statement) {
    Connection *connection = statement->connection;
    const std::string &sql = statement->source->sql;
    if (sqlite3_prepare_v3(connection->db, sql.data(), (int) sql.length() + 1, statement->source->flags, &statement->stmt, nullptr) != SQLITE_OK) {
        throwSqliteError(connection);
        return false;
    }
    for (int i = 0; i < (int) statement->parameters.size(); i++) {
        if (statement->parameters[i]) sqlite3_bind_value(statement->stmt, i + 1, statement->parameters[i]);
    }
    statement->freeParameters();
    statement->source.reset();
    statement->reshaped = true;
    count(connection->environment->isolate, statement, true);
    return true;
}

/* The thread or the process ends. When a function of the user ended it, SQLite is below us: that connection is left as it is */
static void closeAll(void *environmentPointer) {
    Environment *environment = (Environment *) environmentPointer;
    for (Connection *connection = environment->connections, *next; connection; connection = next) {
        next = connection->next;
        if (connection->busy) continue;
        if (connection->db) {
            /* Closing writes the log back to the file only if no other process has it open */
            sqlite3_busy_timeout(connection->db, 0);
            sqlite3_wal_checkpoint_v2(connection->db, nullptr, SQLITE_CHECKPOINT_TRUNCATE, nullptr, nullptr);
        }
        Statement *statements[] = {connection->statements[false], connection->statements[true]};
        closeMute(connection);
        for (Statement *statement : statements) {
            while (statement) delete std::exchange(statement, statement->next);
        }
        delete connection;
    }
    if (!environment->connections) delete environment;
}

}

#endif
