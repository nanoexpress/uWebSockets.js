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

#ifndef SQLITE_DATABASE_H
#define SQLITE_DATABASE_H

/* What lib/database.js calls of a connection, and what opens one */

#include <optional>

#include "Functions.h"
#include "Statement.h"

namespace Sqlite {

static inline Connection *getConnection(const FunctionCallbackInfo<Value> &args) {
    Connection *connection = (Connection *) getPointer(args.This());
    return isIdle(connection) ? connection : nullptr;
}

/* For what SQLite reads up to the first zero: false with an exception when that is not all of the string */
static bool toText(const FunctionCallbackInfo<Value> &args, Environment *environment, const char *name, Local<Value> value, std::optional<Utf8> &text) {
    Isolate *isolate = args.GetIsolate();
    Local<String> string;
    if (!value->ToString(isolate->GetCurrentContext()).ToLocal(&string)) return false;
    text.emplace(isolate, string);
    if (!text->hasNul()) return true;
    Local<Value> arguments[] = {String::NewFromUtf8(isolate, name).ToLocalChecked(), value}, error;
    if (environment->createNulError.Get(isolate)->Call(isolate->GetCurrentContext(), Undefined(isolate), 2, arguments).ToLocal(&error)) isolate->ThrowException(error);
    return false;
}

static void configure(sqlite3 *db) {
    sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION, 1, nullptr);
    sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, nullptr);
}

/* open(filename, flags) */
static void open(const FunctionCallbackInfo<Value> &args) {
    Environment *environment = (Environment *) args.Data().As<External>()->Value();
    std::optional<Utf8> filename;
    if (!toText(args, environment, "filename", args[0], filename)) return;
    sqlite3 *db;
    int status = sqlite3_open_v2(filename->data, &db, args[1]->Int32Value(args.GetIsolate()->GetCurrentContext()).FromMaybe(0), nullptr);
    if (status != SQLITE_OK) {
        throwSqliteError(environment, sqlite3_extended_errcode(db), sqlite3_errmsg(db), sqlite3_error_offset(db));
        sqlite3_close_v2(db);
        return;
    }
    sqlite3_extended_result_codes(db, 1);
    configure(db);
    args.GetReturnValue().Set(createObject(new Connection(environment, db, CONNECTION_MEMORY)));
}

/* deserialize(bytes, flags): a database in memory from the bytes of its file */
static void deserialize(const FunctionCallbackInfo<Value> &args) {
    Environment *environment = (Environment *) args.Data().As<External>()->Value();
    Isolate *isolate = args.GetIsolate();
    if (!args[0]->IsArrayBufferView()) return throwError(isolate, "Expected Uint8Array or Buffer");
    Local<ArrayBufferView> view = args[0].As<ArrayBufferView>();
    if (view->Buffer()->WasDetached()) return throwError(isolate, "TypedArray is detached");
    size_t length = view->ByteLength();
    if (!length) return throwError(isolate, "ArrayBuffer must not be empty");
    /* SQLite can read a few bytes after the end of a malformed file */
    static const int SLACK = 20;
    unsigned char *bytes = (unsigned char *) sqlite3_malloc64(length + SLACK);
    if (!bytes) return throwError(isolate, "Failed to allocate memory");
    view->CopyContents(bytes, length);
    memset(bytes + length, 0, SLACK);

    sqlite3 *db;
    if (sqlite3_open_v2(":memory:", &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nullptr) != SQLITE_OK) {
        sqlite3_free(bytes);
        sqlite3_close_v2(db);
        return throwError(isolate, "Failed to open SQLite");
    }
    configure(db);
    int flags = args[1]->Int32Value(isolate->GetCurrentContext()).FromMaybe(0);
    /* It owns the bytes from here on, also when it fails */
    int status = sqlite3_deserialize(db, "main", bytes, length, length + SLACK, SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_RESIZEABLE | flags);
    if (status != SQLITE_OK) {
        sqlite3_close_v2(db);
        return throwError(isolate, status == SQLITE_BUSY ? "SQLITE_BUSY" : status == SQLITE_ERROR ? "unable to deserialize database" : sqlite3_errstr(status));
    }
    args.GetReturnValue().Set(createObject(new Connection(environment, db, CONNECTION_MEMORY + length)));
}

/* close(isForced): finalizes the statements of query(), and with `isForced` those of prepare() as well. True when that
 * closed it: otherwise the last statement does */
static void close(const FunctionCallbackInfo<Value> &args) {
    Connection *connection = getConnection(args);
    bool isForced = args[0]->BooleanValue(args.GetIsolate());
    if (!connection || !connection->db || (connection->closed && !isForced)) return;
    /* A function of the user can run in finalize() and the collector in that: the lists may be others after each */
    while (connection->statements[true]) finalize(connection->statements[true], &CLOSED_WITH_DATABASE);
    while (isForced && connection->statements[false]) finalize(connection->statements[false], &CLOSED_WITH_DATABASE);
    connection->closed = true;
    closeIfDrained(connection);
    connection->thrown = false;
    args.GetReturnValue().Set(!connection->db);
}

/* Longer SQL is not kept for the next one with it */
static const size_t MAX_TAKEN_OVER = 4096;

/* prepare(sql, prepareFlags, flags), with the latter as in Connection.h */
static void prepare(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    Connection *connection = getConnection(args);
    if (!connection) return;
    if (!args[0]->IsString()) return throwError(isolate, "Expected SQL string");
    if (!connection->open()) return throwError(isolate, Exception::RangeError, "Cannot use a closed database");
    Utf8 sql(isolate, args[0].As<String>());
    if (!sql.length) return throwError(isolate, Exception::RangeError, "Invalid SQL statement");
    int prepareFlags = args[1]->IsNumber() ? args[1]->Int32Value(context).FromMaybe(0) : SQLITE_PREPARE_PERSISTENT;
    if (prepareFlags < 0 || prepareFlags > (SQLITE_PREPARE_PERSISTENT | SQLITE_PREPARE_NORMALIZE | SQLITE_PREPARE_NO_VTAB)) {
        return throwError(isolate, Exception::RangeError, "Invalid prepare flags");
    }
    int flags = args[2]->Int32Value(context).FromMaybe(0);
    /* Those of query() are used again anyway */
    bool isRecent = !(flags & OWNED_BY_DATABASE) && sql.length <= MAX_TAKEN_OVER;
    std::shared_ptr<Source> source;
    sqlite3_stmt *stmt = isRecent ? takeOver(connection, std::string_view(sql.data, sql.length), prepareFlags, source) : nullptr;
    /* With the zero in the length SQLite parses the text where it is */
    if (!stmt && sqlite3_prepare_v3(connection->db, sql.data, (int) sql.length + 1, prepareFlags, &stmt, nullptr) != SQLITE_OK) return throwSqliteError(connection);
    if (!stmt) return throwError(isolate, Exception::RangeError, "Invalid SQL statement");
    connection->environment->state[PARAMETERS] = sqlite3_bind_parameter_count(stmt);
    Statement *statement = new Statement(connection, stmt, flags);
    if (isRecent) {
        statement->source = source ? source : std::make_shared<Source>(Source { std::string(sql.data, sql.length), prepareFlags, getSchemaNumber(connection->db) });
        connection->recent[statement->source->slot()] = statement;
    }
    args.GetReturnValue().Set(createObject(statement, args.This()));
}

static bool isBetweenStatements(char c) {
    return c == ' ' || c == ';' || (c >= '\t' && c <= '\r');
}

/* Binds what is not a list of values, by bindSlowly() in JavaScript. Null when it threw: the statement is gone then */
static sqlite3_stmt *bindSlowly(Connection *connection, Local<Object> connectionObject, sqlite3_stmt *stmt, int flags, Local<Value> values) {
    Isolate *isolate = connection->environment->isolate;
    Local<Object> object = createObject(new Statement(connection, stmt, flags | OWNED_BY_DATABASE), connectionObject);
    Local<Value> arguments[] = {object, values, Boolean::New(isolate, flags & STRICT)};
    bool isBound = !connection->environment->bind.Get(isolate)->Call(isolate->GetCurrentContext(), Undefined(isolate), 3, arguments).IsEmpty();
    /* A getter of the values can have closed the database */
    void *pointer = getPointer(object);
    if (!pointer || pointer == &CLOSED_WITH_DATABASE) return nullptr;
    if (!isBound) {
        finalize((Statement *) pointer);
        closeIfDrained(connection);
        return nullptr;
    }
    setPointer(object, nullptr);
    count(isolate, (Statement *) pointer, false);
    delete (Statement *) pointer;
    return stmt;
}

/* run(sql, flags, isList, ...values): all statements of the text, the first with the values. When these are not a list,
 * they are what bindSlowly() takes. Returns lastInsertRowid */
static void runAll(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Connection *connection = getConnection(args);
    if (!connection) return;
    if (!connection->open()) return throwError(isolate, "Database has closed");
    if (!args[0]->IsString()) return throwError(isolate, "Expected SQL string");
    Utf8 sql(isolate, args[0].As<String>());
    if (!sql.length) return throwError(isolate, "SQL string mustn't be blank");
    sqlite3 *db = connection->db;
    int flags = args[1]->Int32Value(isolate->GetCurrentContext()).FromMaybe(0);
    bool safeIntegers = flags & SAFE_INTEGERS, hasRun = false;
    int64_t changes = 0;

    for (const char *head = sql.data, *end = sql.data + sql.length;;) {
        while (isBetweenStatements(*head)) head++;
        if (head == end) break;
        sqlite3_stmt *stmt;
        const char *tail;
        if (sqlite3_prepare_v3(db, head, (int) (end - head) + 1, 0, &stmt, &tail) != SQLITE_OK) return throwSqliteError(connection, (int) (head - sql.data));
        if (stmt) {
            if (!hasRun && args.Length() > 3) {
                int count = args.Length() - 3;
                if (!args[2]->IsTrue()) {
                    if (!(stmt = bindSlowly(connection, args.This(), stmt, flags, args[3]))) return;
                } else if (!checkCount(isolate, sqlite3_bind_parameter_count(stmt), count) || !bindValues(connection, stmt, Arguments { args, 3 }, count, safeIntegers)) {
                    sqlite3_finalize(stmt);
                    return;
                }
            }
            int64_t totalBefore = getTotalChanges(db, stmt);
            int status;
            while ((status = sqlite3_step(stmt)) == SQLITE_ROW && !connection->thrown);
            if (status != SQLITE_DONE || connection->thrown) {
                if (!connection->thrown) throwSqliteError(connection, (int) (head - sql.data));
                connection->thrown = true;
                sqlite3_finalize(stmt);
                connection->thrown = false;
                return;
            }
            hasRun = true;
            if (totalBefore >= 0) changes += getChanges(db, totalBefore);
            sqlite3_finalize(stmt);
        }
        /* A zero inside of the text ends it */
        if (tail == head) break;
        head = tail;
    }
    if (!hasRun) return throwError(isolate, "Query contained no valid SQL statement; likely empty query.");
    setChanges(args, connection, changes, safeIntegers);
}

static void isInTransaction(const FunctionCallbackInfo<Value> &args) {
    Connection *connection = getConnection(args);
    if (!connection) return;
    if (!connection->open()) return throwError(args.GetIsolate(), "Database has closed");
    args.GetReturnValue().Set(!sqlite3_get_autocommit(connection->db));
}

static void getNumber(const FunctionCallbackInfo<Value> &args) {
    Connection *connection = getConnection(args);
    if (connection) args.GetReturnValue().Set((double) connection->number);
}

/* Throws when a function of the user runs */
static void checkIdle(const FunctionCallbackInfo<Value> &args) {
    getConnection(args);
}

/* serialize(name): a Uint8Array with the bytes of the file */
static void serialize(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Connection *connection = getConnection(args);
    std::optional<Utf8> name;
    if (!connection || !toText(args, connection->environment, "name", args[0], name)) return;
    if (!name->length) return throwError(isolate, "Expected attached database name");
    /* After toText(), which can call toString() of the user */
    if (!connection->open()) return throwError(isolate, "Can't do this on a closed database");
    sqlite3_int64 length = -1;
    unsigned char *bytes = sqlite3_serialize(connection->db, name->data, &length, 0);
    if (!bytes && length) return throwError(isolate, "Out of memory");
    std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(bytes, length, [](void *bytes, size_t, void *) { sqlite3_free(bytes); }, nullptr);
    args.GetReturnValue().Set(Uint8Array::New(ArrayBuffer::New(isolate, std::move(store)), 0, length));
}

/* loadExtension(path, entryPoint) */
static void loadExtension(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Connection *connection = getConnection(args);
    if (!connection) return;
    if (!args[0]->IsString()) return throwTypeError(isolate, "Expected string");
    std::optional<Utf8> path, entryPoint;
    if (!toText(args, connection->environment, "extension", args[0], path)) return;
    if (args[1]->IsString() && !toText(args, connection->environment, "entryPoint", args[1], entryPoint)) return;
    if (!connection->open()) return throwError(isolate, "Can't do this on a closed database");
    char *message = nullptr;
    if (sqlite3_load_extension(connection->db, path->data, entryPoint && entryPoint->length ? entryPoint->data : nullptr, &message) != SQLITE_OK) {
        throwError(isolate, message ? message : sqlite3_errmsg(connection->db));
    }
    sqlite3_free(message);
    /* As after define() */
    std::fill_n(connection->recent, Connection::RECENT, nullptr);
}

/* fileControl(name, operation, argument) */
static void fileControl(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Connection *connection = getConnection(args);
    if (!connection) return;
    if (!args[1]->IsNumber()) return throwError(isolate, "Expected number");
    int operation = args[1]->Int32Value(isolate->GetCurrentContext()).FromMaybe(0);
    if (!connection->open()) return;
    std::optional<Utf8> name;
    if (args[0]->IsString() && !toText(args, connection->environment, "zDbName", args[0], name)) return;

    /* SQLite writes where the argument points without asking. -1 asks for the value of those that set one */
    union {
        int64_t number;
        char *string;
    } own = {-1};
    void *argument = &own;
    if (args[2]->IsNumber()) {
        own.number = args[2]->Int32Value(isolate->GetCurrentContext()).FromMaybe(0);
    } else if (args[2]->IsArrayBufferView()) {
        Local<ArrayBufferView> view = args[2].As<ArrayBufferView>();
        if (view->Buffer()->WasDetached()) return throwError(isolate, "TypedArray is detached");
        if (view->ByteLength() < sizeof(own)) return throwError(isolate, "TypedArray must be at least 8 bytes");
        argument = (char *) view->Buffer()->Data() + view->ByteOffset();
    } else if (!args[2]->IsNullOrUndefined()) {
        return throwError(isolate, "Expected result to be a number, null or a TypedArray");
    } else if (operation == SQLITE_FCNTL_SET_LOCKPROXYFILE) {
        argument = nullptr;
    }

    /* These give a string that the caller frees */
    bool isString = argument == &own && (operation == SQLITE_FCNTL_VFSNAME || operation == SQLITE_FCNTL_TEMPFILENAME);
    if (isString) own.string = nullptr;
    int status = sqlite3_file_control(connection->db, name ? name->data : nullptr, operation, argument);
    if (isString) sqlite3_free(own.string);
    if (status == SQLITE_ERROR) return throwSqliteError(connection);
    args.GetReturnValue().Set(status);
}

/* define(name, argumentCount, flags, safeIntegers, function) and, of an aggregate, (..., step, start, inverse, result) */
static void define(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    Connection *connection = getConnection(args);
    std::optional<Utf8> name;
    if (!connection || !toText(args, connection->environment, "name", args[0], name)) return;
    if (!connection->open()) return throwError(isolate, "Database has closed");
    bool isAggregate = args.Length() > 5;
    for (int i = 4; i < args.Length(); i++) {
        if (i != 5 && !args[i]->IsFunction() && !(i > 5 && args[i]->IsUndefined())) return throwTypeError(isolate, "Expected a function");
    }

    UserFunction *function = new UserFunction { connection, std::string(name->data, name->length), args[3]->IsTrue() };
    setWeak(isolate, function->function, args[4]);
    int argumentCount = args[1]->Int32Value(context).FromMaybe(0), flags = SQLITE_UTF8 | args[2]->Int32Value(context).FromMaybe(0), status;
    if (isAggregate) {
        function->start.Reset(isolate, args[5]);
        if (args[5]->IsObject()) function->start.SetWeak();
        setWeak(isolate, function->inverse, args[6]);
        setWeak(isolate, function->result, args[7]);
        bool isWindow = !function->inverse.IsEmpty();
        status = sqlite3_create_window_function(connection->db, name->data, argumentCount, flags, function, UserFunction::step, UserFunction::finish,
            isWindow ? UserFunction::current : nullptr, isWindow ? UserFunction::stepBack : nullptr, UserFunction::destroy);
    } else {
        status = sqlite3_create_function_v2(connection->db, name->data, argumentCount, flags, function, UserFunction::run, nullptr, nullptr, UserFunction::destroy);
    }
    if (status == SQLITE_OK) {
        /* It can stand for a call that another one was chosen for, which SQLite does not count as a change */
        std::fill_n(connection->recent, Connection::RECENT, nullptr);
        return;
    }
    /* For a name or a count that it does not take SQLite leaves no message */
    if ((sqlite3_errcode(connection->db) & 0xff) == (status & 0xff)) throwSqliteError(connection);
    else throwSqliteError(connection->environment, status, sqlite3_errstr(status));
}

/* setHooks(onInsert, onUpdate, onDelete, database, safeIntegers): all at once, undefined for none */
static void setHooks(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Connection *connection = getConnection(args);
    if (!connection) return;
    if (!connection->open()) return throwError(isolate, "Database has closed");
    bool hasHook = false;
    for (int i = 0; i < 3; i++) {
        setWeak(isolate, connection->hooks[i], args[i]->IsFunction() ? args[i] : Undefined(isolate).As<Value>());
        hasHook |= args[i]->IsFunction();
    }
    setWeak(isolate, connection->database, args[3]);
    connection->safeIntegersInHooks = args[4]->IsTrue();
    sqlite3_update_hook(connection->db, hasHook ? callHook : nullptr, connection);
}

}

#endif
