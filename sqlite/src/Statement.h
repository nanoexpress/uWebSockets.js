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

#ifndef SQLITE_STATEMENT_H
#define SQLITE_STATEMENT_H

/* What lib/statement.js calls of a statement. Each method is safe in any order and with any argument: users reach them
 * through `statement.native` */

#include "Connection.h"

namespace Sqlite {

/* Values that go to JavaScript at once: rows of get() are made of one array, rows of all() of some of this length */
static const int CHUNK = 4096;

/* The statement of a call that needs one which is not finalized. Null when it threw. Another one may have taken over what
 * SQLite compiled for it, then it has no `stmt` */
static inline Statement *getRecord(const FunctionCallbackInfo<Value> &args) {
    void *pointer = getPointer(args.This());
    if (!pointer || pointer == &CLOSED_WITH_DATABASE) {
        throwError(args.GetIsolate(), pointer ? "Database has closed" : "Statement has finalized");
        return nullptr;
    }
    Statement *statement = (Statement *) pointer;
    return isIdle(statement->connection) ? statement : nullptr;
}

/* The same for a call that uses `stmt` */
static inline Statement *getStatement(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getRecord(args);
    return statement && (statement->stmt || restore(statement)) ? statement : nullptr;
}

/* Throws why the statement failed and ends the run */
static void fail(Statement *statement) {
    Connection *connection = statement->connection;
    if (!connection->thrown) throwSqliteError(connection);
    connection->thrown = true;
    sqlite3_reset(statement->stmt);
    connection->thrown = false;
}

static inline bool reset(Statement *statement) {
    if (std::exchange(statement->ready, true)) return true;
    if (sqlite3_reset(statement->stmt) == SQLITE_OK && !statement->connection->thrown) return true;
    fail(statement);
    return false;
}

/* The parameters from the first on. Those from one that cannot be bound on are NULL */
template <class Values>
static bool bindValues(Connection *connection, sqlite3_stmt *stmt, const Values &values, int count, bool safeIntegers) {
    Isolate *isolate = connection->environment->isolate;
    for (int i = 0; i < count; i++) {
        int status = setValue(isolate, Parameter { stmt, i + 1 }, values[i], safeIntegers);
        if (status == SQLITE_OK) continue;
        if (status == UNSUPPORTED) throwTypeError(isolate, "Binding expected string, TypedArray, boolean, number, bigint or null");
        else if (status != THROWN) throwSqliteError(connection);
        for (int rest = status == THROWN ? 0 : i; rest < sqlite3_bind_parameter_count(stmt); rest++) sqlite3_bind_null(stmt, rest + 1);
        return false;
    }
    return true;
}

static bool checkCount(Isolate *isolate, int expected, int count) {
    if (count == expected) return true;
    throwError(isolate, Exception::Error, "SQLite query expected " + std::to_string(expected) + " values, received " + std::to_string(count));
    return false;
}

/* The arguments of a call, from one on */
struct Arguments {
    const FunctionCallbackInfo<Value> &args;
    int first;

    Local<Value> operator[](int i) const { return args[first + i]; }
};

/* Starts a run. The arguments from `first` on are the values of all parameters. Without any, those of the last run stay */
static inline Statement *start(const FunctionCallbackInfo<Value> &args, int first = 0) {
    Statement *statement = getRecord(args);
    if (!statement) return nullptr;
    int count = args.Length() - first;
    if (!statement->stmt) {
        /* A wrong number of values is an error also of SQL that does not compile any more */
        if (count > 0 && !checkCount(args.GetIsolate(), (int) statement->parameters.size(), count)) {
            for (sqlite3_value *&value : statement->parameters) sqlite3_value_free(std::exchange(value, nullptr));
            return nullptr;
        }
        if (!restore(statement)) return nullptr;
    }
    if (!reset(statement)) return nullptr;
    if (count <= 0) return statement;
    if (!checkCount(args.GetIsolate(), sqlite3_bind_parameter_count(statement->stmt), count)) {
        sqlite3_clear_bindings(statement->stmt);
        return nullptr;
    }
    return bindValues(statement->connection, statement->stmt, Arguments { args, first }, count, statement->safeIntegers) ? statement : nullptr;
}

/* True on a row, false at the end. When it threw, the statement is null */
static inline bool step(Statement *&statement) {
    statement->ready = false;
    int status = sqlite3_step(statement->stmt);
    if (!statement->connection->thrown) {
        if (status == SQLITE_ROW) return true;
        if (status == SQLITE_DONE) return false;
    }
    fail(statement);
    statement = nullptr;
    return false;
}

/* The blobs of one call that share a buffer. Those of one that runs inside of another do not */
class Blobs {
    Environment *environment;

public:
    SharedBlobs *shared = nullptr;

    Blobs(Environment *environment) : environment(environment) {
        if (std::exchange(environment->sharedBlobsTaken, true)) return;
        shared = &environment->sharedBlobs;
        shared->count = 0;
    }

    ~Blobs() {
        if (shared) environment->sharedBlobsTaken = false;
    }

    int count() const { return shared ? shared->count : 0; }
};

typedef MaybeLocal<Value> (*Conversion)(Isolate *, sqlite3_value *, SharedBlobs *, int);

/* A value of the current row. When it threw, the statement is null */
template <Conversion CONVERT>
static inline bool readColumn(Statement *&statement, int column, Local<Value> &value, int index, const Blobs &blobs) {
    if (CONVERT(statement->connection->environment->isolate, getColumn(statement->stmt, column), blobs.shared, index).ToLocal(&value)) return true;
    statement->connection->thrown = true;
    fail(statement);
    statement = nullptr;
    return false;
}

/* Adds the values of the current row */
template <Conversion CONVERT>
static inline bool readRow(Statement *&statement, int columns, Local<Value> *values, int count, const Blobs &blobs) {
    for (int i = 0; i < columns; i++) {
        if (!readColumn<CONVERT>(statement, i, values[count + i], count + i, blobs)) return false;
    }
    return true;
}

/* What JavaScript has to know of the values that a call returns. Only a step that prepares the statement again changes its
 * columns, which is the first one of a run */
static inline void setState(Statement *statement, int columns, bool hasMore, int sharedBlobs) {
    double *state = statement->connection->environment->state;
    if (sqlite3_stmt_status(statement->stmt, SQLITE_STMTSTATUS_REPREPARE, 1)) statement->reshaped = true;
    state[RESHAPED] = statement->reshaped;
    state[COLUMNS] = columns;
    state[HAS_MORE] = hasMore;
    state[SHARED_BLOBS] = sharedBlobs;
}

/* Returns the values of the next rows one after the other, as many as fit into a chunk */
template <Conversion CONVERT>
static void readRows(const FunctionCallbackInfo<Value> &args, Statement *statement) {
    uintptr_t storage[CHUNK];
    Local<Value> *values = (Local<Value> *) storage;
    int count = 0, columns = 0;
    Blobs blobs(statement->connection->environment);
    bool hasMore = step(statement);
    if (hasMore) {
        columns = sqlite3_column_count(statement->stmt);
        do {
            if (!readRow<CONVERT>(statement, columns, values, count, blobs)) return;
            count += columns;
        } while (count + columns <= CHUNK && (hasMore = step(statement)));
    }
    if (!statement) return;
    setState(statement, columns, hasMore, blobs.count());
    args.GetReturnValue().Set(Array::New(args.GetIsolate(), values, count));
}

/* The values of all() and values(), and of raw() */
static void all(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = start(args);
    if (!statement) return;
    if (statement->safeIntegers) readRows<toValue<true>>(args, statement);
    else readRows<toValue<false>>(args, statement);
}

static void raw(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = start(args);
    if (statement) readRows<toRawBytes>(args, statement);
}

/* What is left of them */
template <bool RAW>
static void more(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getStatement(args);
    if (!statement || !sqlite3_stmt_busy(statement->stmt)) return;
    if (RAW) readRows<toRawBytes>(args, statement);
    else if (statement->safeIntegers) readRows<toValue<true>>(args, statement);
    else readRows<toValue<false>>(args, statement);
}

/* The number of this run of the statement */
static int getRun(Statement *statement) {
    return statement->earlierRuns + sqlite3_stmt_status(statement->stmt, SQLITE_STMTSTATUS_RUN, 0);
}

/* The row, or undefined without one. The first argument makes it of its values, where those do not have to go through an
 * array, which would take V8 as long as a short query. Without it they come as an array, and a single value as such */
static void get(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = start(args, 1);
    if (!statement) return;
    Isolate *isolate = args.GetIsolate();
    double *state = statement->connection->environment->state;
    Blobs blobs(statement->connection->environment);
    bool isRow = step(statement);
    if (!statement || !isRow) return;
    uintptr_t storage[CHUNK];
    Local<Value> *values = (Local<Value> *) storage;
    int columns = sqlite3_column_count(statement->stmt);
    if (!(statement->safeIntegers ? readRow<toValue<true>>(statement, columns, values, 0, blobs) : readRow<toValue<false>>(statement, columns, values, 0, blobs))) return;
    /* INSERT ... RETURNING has made its changes by the first row. To reset it is to commit them */
    if (!reset(statement)) return;
    setState(statement, columns, false, blobs.count());
    state[IS_MADE] = columns > 1 && args[0]->IsFunction() && !statement->reshaped && !blobs.count();
    if (columns == 1) return args.GetReturnValue().Set(values[0]);
    if (!state[IS_MADE]) return args.GetReturnValue().Set(Array::New(isolate, values, columns));
    Local<Value> row;
    if (args[0].As<Function>()->Call(isolate->GetCurrentContext(), Undefined(isolate), columns, values).ToLocal(&row)) args.GetReturnValue().Set(row);
}

/* Returns a value of the current row */
static void returnColumn(const FunctionCallbackInfo<Value> &args, Statement *statement, int column) {
    Blobs blobs(statement->connection->environment);
    Local<Value> value;
    if (!(statement->safeIntegers ? readColumn<toValue<true>>(statement, column, value, 0, blobs) : readColumn<toValue<false>>(statement, column, value, 0, blobs))) return;
    statement->connection->environment->state[SHARED_BLOBS] = blobs.count();
    args.GetReturnValue().Set(value);
}

static inline bool isInt32(sqlite3_int64 number) {
    return number == (int32_t) number;
}

/* -0 is none */
static inline bool isInt32(double number) {
    return number >= INT32_MIN && number <= INT32_MAX && number == (int32_t) number && (number != 0 || !std::signbit(number));
}

/* A number of the row that an iteration is on. V8 makes an object of each that it reads from an array of doubles */
template <class Number>
static inline void setNumber(Environment *environment, int column, Number number) {
    bool isInteger = isInt32(number);
    environment->kinds[column] = isInteger ? INTEGER : NUMBER;
    if (isInteger) environment->integers[column] = (int32_t) number;
    else environment->numbers[column] = (double) number;
}

/* Steps to the next row of an iteration and stays on it. Its numbers and NULLs are in shared memory then, where they cost V8
 * nothing. Returns the first of its other values, or null without one, and undefined without a row */
static void readNext(const FunctionCallbackInfo<Value> &args, Statement *statement) {
    Environment *environment = statement->connection->environment;
    bool isRow = step(statement);
    if (!statement) return;
    environment->state[RUN] = getRun(statement);
    if (!isRow) return;
    int columns = sqlite3_column_count(statement->stmt), returned = columns;
    for (int i = 0; i < columns; i++) {
        sqlite3_value *value = getColumn(statement->stmt, i);
        int type = sqlite3_value_type(value);
        if (type == SQLITE_INTEGER && !statement->safeIntegers) setNumber(environment, i, sqlite3_value_int64(value));
        else if (type == SQLITE_FLOAT) setNumber(environment, i, sqlite3_value_double(value));
        else if (type == SQLITE_NULL) environment->kinds[i] = NOTHING;
        else if (returned == columns) environment->kinds[returned = i] = RETURNED;
        else environment->kinds[i] = OTHER;
    }
    setState(statement, columns, true, 0);
    if (returned == columns) args.GetReturnValue().SetNull();
    else returnColumn(args, statement, returned);
}

static void iterate(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = start(args);
    if (statement) readNext(args, statement);
}

/* next(run) goes on, end(run) leaves the row */
static void next(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getRecord(args);
    if (!statement) return;
    /* A run that could not bind its parameters has reset the statement and has no number */
    if (!statement->stmt || !args[0]->IsInt32() || args[0].As<Int32>()->Value() != getRun(statement) || !sqlite3_stmt_busy(statement->stmt)) {
        return throwError(args.GetIsolate(), "This iterator was invalidated: its statement was run again. Use db.prepare() to get a statement with a cursor of its own.");
    }
    readNext(args, statement);
}

/* value(column): one of the OTHER values of the row */
static void getValue(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getRecord(args);
    if (!statement || !statement->stmt || !args[0]->IsInt32()) return;
    int column = args[0].As<Int32>()->Value();
    if (column >= 0 && column < sqlite3_data_count(statement->stmt)) returnColumn(args, statement, column);
}

/* end() leaves whatever run there is */
static void end(const FunctionCallbackInfo<Value> &args) {
    void *pointer = getPointer(args.This());
    if (!pointer || pointer == &CLOSED_WITH_DATABASE) return;
    Statement *statement = getRecord(args);
    if (!statement || !statement->stmt) return;
    if (args[0]->IsUndefined() || (args[0]->IsInt32() && args[0].As<Int32>()->Value() == getRun(statement))) reset(statement);
}

/* Rows that a statement which can write has changed itself, not its triggers. SQLite keeps the count of an earlier one
 * when this one counted nothing */
static int64_t getChanges(sqlite3 *db, int64_t totalBefore) {
    return sqlite3_total_changes64(db) == totalBefore ? 0 : sqlite3_changes64(db);
}

/* COMMIT writes only for a full-text index, which counts and is none of the user's changes */
static int64_t getTotalChanges(sqlite3 *db, sqlite3_stmt *stmt) {
    return sqlite3_stmt_readonly(stmt) ? -1 : sqlite3_total_changes64(db);
}

/* Returns lastInsertRowid */
static void setChanges(const FunctionCallbackInfo<Value> &args, Connection *connection, int64_t changes, bool safeIntegers) {
    connection->environment->state[CHANGES] = (double) changes;
    int64_t rowid = sqlite3_last_insert_rowid(connection->db);
    if (safeIntegers) args.GetReturnValue().Set(BigInt::New(args.GetIsolate(), rowid));
    else if (rowid == (int32_t) rowid) args.GetReturnValue().Set((int32_t) rowid);
    else args.GetReturnValue().Set((double) rowid);
}

static void run(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = start(args);
    if (!statement) return;
    Connection *connection = statement->connection;
    int64_t totalBefore = getTotalChanges(connection->db, statement->stmt);
    while (step(statement));
    if (statement) setChanges(args, connection, totalBefore < 0 ? 0 : getChanges(connection->db, totalBefore), statement->safeIntegers);
}

/* bind(values, isWhole): for what cannot be given as arguments, see bindSlowly() in JavaScript. Values that are not the
 * whole of them are followed by an error */
static void bind(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Statement *statement = getStatement(args);
    if (!statement || !reset(statement)) return;
    sqlite3_clear_bindings(statement->stmt);
    if (!args[0]->IsArray()) return;
    Local<Array> array = args[0].As<Array>();
    int count = (int) array->Length();
    if (args[1]->IsTrue() && count && !checkCount(isolate, sqlite3_bind_parameter_count(statement->stmt), count)) return;
    LocalVector<Value> values(isolate, count);
    for (int i = 0; i < count; i++) {
        if (!array->Get(isolate->GetCurrentContext(), i).ToLocal(&values[i])) return;
    }
    /* A getter of an array can have finalized it */
    if (getStatement(args) == statement) bindValues(statement->connection, statement->stmt, values, count, statement->safeIntegers);
}

/* Names of the parameters, null for "?" */
static void getParameterNames(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Statement *statement = getStatement(args);
    if (!statement) return;
    int count = sqlite3_bind_parameter_count(statement->stmt);
    LocalVector<Value> names(isolate, count);
    for (int i = 0; i < count; i++) {
        const char *name = sqlite3_bind_parameter_name(statement->stmt, i + 1);
        if (!name) names[i] = Null(isolate);
        else if (!toString(isolate, name).ToLocal(&names[i])) return;
    }
    args.GetReturnValue().Set(Array::New(isolate, names.data(), names.size()));
}

/* A text of each column, or null */
static void getColumnTexts(const FunctionCallbackInfo<Value> &args, sqlite3_stmt *stmt, const char *(*text)(sqlite3_stmt *, int)) {
    Isolate *isolate = args.GetIsolate();
    int count = sqlite3_column_count(stmt);
    LocalVector<Value> texts(isolate, count);
    for (int i = 0; i < count; i++) {
        const char *of = text(stmt, i);
        if (!of) texts[i] = Null(isolate);
        else if (!toString(isolate, of).ToLocal(&texts[i])) return;
    }
    args.GetReturnValue().Set(Array::New(isolate, texts.data(), texts.size()));
}

static void getColumns(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getStatement(args);
    if (statement) getColumnTexts(args, statement->stmt, sqlite3_column_name);
}

/* The names of the columns with a zero between them. They stay until state[RESHAPED] */
static void getShape(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getStatement(args);
    if (!statement) return;
    statement->reshaped = false;
    std::string names;
    for (int i = 0, count = sqlite3_column_count(statement->stmt); i < count; i++) {
        if (i) names.push_back(0);
        const char *name = sqlite3_column_name(statement->stmt, i);
        if (name) names += name;
    }
    Local<String> joined;
    if (toString(args.GetIsolate(), names.data(), names.length()).ToLocal(&joined)) args.GetReturnValue().Set(joined);
}

static void getDeclaredTypes(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getStatement(args);
    if (statement) getColumnTexts(args, statement->stmt, sqlite3_column_decltype);
}

static const char *nameOfType(sqlite3_stmt *stmt, int column) {
    static const char *names[] = {"INTEGER", "FLOAT", "TEXT", "BLOB", "NULL"};
    return names[(sqlite3_stmt_busy(stmt) ? sqlite3_column_type(stmt, column) : SQLITE_NULL) - 1];
}

/* Of the values in the first row: it is read for them */
static void getColumnTypes(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getStatement(args);
    if (!statement) return;
    if (!sqlite3_stmt_readonly(statement->stmt)) {
        return throwError(args.GetIsolate(), "columnTypes is not available for non-read-only statements (INSERT, UPDATE, DELETE, etc.)");
    }
    if (!reset(statement)) return;
    step(statement);
    if (!statement) return;
    getColumnTexts(args, statement->stmt, nameOfType);
    statement->connection->thrown = true;
    sqlite3_reset(statement->stmt);
    statement->connection->thrown = false;
}

static void getColumnCount(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getStatement(args);
    if (statement) args.GetReturnValue().Set(sqlite3_column_count(statement->stmt));
}

static void getParameterCount(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getStatement(args);
    if (statement) args.GetReturnValue().Set(sqlite3_bind_parameter_count(statement->stmt));
}

static void isReadonly(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getStatement(args);
    if (statement) args.GetReturnValue().Set((bool) sqlite3_stmt_readonly(statement->stmt));
}

static void getSafeIntegers(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getRecord(args);
    if (statement) args.GetReturnValue().Set(statement->safeIntegers);
}

static void setSafeIntegers(const FunctionCallbackInfo<Value> &args) {
    Statement *statement = getRecord(args);
    if (statement) statement->safeIntegers = args[0]->BooleanValue(args.GetIsolate());
}

static void isFinalized(const FunctionCallbackInfo<Value> &args) {
    void *pointer = getPointer(args.This());
    args.GetReturnValue().Set(!pointer || pointer == &CLOSED_WITH_DATABASE);
}

static void finalizeStatement(const FunctionCallbackInfo<Value> &args) {
    void *pointer = getPointer(args.This());
    if (!pointer || pointer == &CLOSED_WITH_DATABASE) return;
    Statement *statement = getRecord(args);
    if (!statement) return;
    Connection *connection = statement->connection;
    finalize(statement);
    closeIfDrained(connection);
    connection->thrown = false;
}

/* Throws when a function of the user runs, also of one that is finalized */
static void checkStatementIdle(const FunctionCallbackInfo<Value> &args) {
    isIdle((Connection *) getPointer(args.This()->GetInternalField(1).As<Value>().As<Object>()));
}

/* The SQL with the values of the parameters in it, empty once finalized */
static void toText(const FunctionCallbackInfo<Value> &args) {
    void *pointer = getPointer(args.This());
    Statement *statement = !pointer || pointer == &CLOSED_WITH_DATABASE ? nullptr : (Statement *) pointer;
    if (statement && !statement->stmt && !restore(statement)) return;
    char *sql = statement ? sqlite3_expanded_sql(statement->stmt) : nullptr;
    Local<String> text;
    if (toString(args.GetIsolate(), sql).ToLocal(&text)) args.GetReturnValue().Set(text);
    sqlite3_free(sql);
}

}

#endif
