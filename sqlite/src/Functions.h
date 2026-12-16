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

#ifndef SQLITE_FUNCTIONS_H
#define SQLITE_FUNCTIONS_H

/* Functions of the user that SQLite calls: of function(), of aggregate() and the hooks.
 *
 * What one throws stays pending in V8 while SQLite gives up the statement, and then leaves the call that ran it. Until
 * then nothing of JavaScript runs: Connection::thrown.
 * The handles are weak, the object of the connection holds the functions (see lib/binding.js): strong ones would keep
 * a database for ever that a function of its own refers to. */

#include "Connection.h"

namespace Sqlite {

/* SQLITE_MAX_FUNCTION_ARG and the accumulator */
static const int MAX_ARGUMENTS = 1001;

template <class T>
static inline void setWeak(Isolate *isolate, Global<T> &global, Local<Value> value) {
    if (value.IsEmpty() || value->IsNullOrUndefined()) return global.Reset();
    global.Reset(isolate, value.As<T>());
    global.SetWeak();
}

/* A function in SQL. With `step` it is an aggregate, and then `start` is the first accumulator or makes it */
struct UserFunction {
    Connection *connection;
    std::string name;
    bool safeIntegers;
    Global<Function> function, inverse, result;
    Global<Value> start;

    /* Of one group, in the memory that SQLite gives an aggregate, which starts as zeroes */
    struct Accumulator {
        Global<Value> value;
        bool started, isWindow;
    };

    static UserFunction *of(sqlite3_context *context) {
        return (UserFunction *) sqlite3_user_data(context);
    }

    bool mayRun(sqlite3_context *context) {
        if (!connection->mute && !connection->thrown) return true;
        sqlite3_result_error(context, "", 0);
        return false;
    }

    MaybeLocal<Value> call(sqlite3_context *context, Local<Function> function, int count = 0, Local<Value> *arguments = nullptr) {
        Isolate *isolate = connection->environment->isolate;
        MaybeLocal<Value> result;
        bool busy = std::exchange(connection->busy, true);
        if (!function.IsEmpty()) result = function->Call(isolate->GetCurrentContext(), Undefined(isolate), count, arguments);
        connection->busy = busy;
        if (result.IsEmpty()) fail(context);
        return result;
    }

    void fail(sqlite3_context *context) {
        connection->thrown = true;
        sqlite3_result_error(context, "", 0);
    }

    bool toArguments(sqlite3_context *context, int count, sqlite3_value **values, Local<Value> *arguments) {
        Isolate *isolate = connection->environment->isolate;
        for (int i = 0; i < count; i++) {
            if (!(safeIntegers ? toValue<true>(isolate, values[i]) : toValue<false>(isolate, values[i])).ToLocal(&arguments[i])) {
                fail(context);
                return false;
            }
        }
        return true;
    }

    void setResult(sqlite3_context *context, Local<Value> value) {
        int status = setValue(connection->environment->isolate, Result { context }, value, safeIntegers);
        if (status == SQLITE_OK) return;
        if (status == UNSUPPORTED) throwError(connection->environment->isolate, Exception::TypeError, "User-defined function " + name + "() returned an invalid value");
        fail(context);
    }

    static void run(sqlite3_context *context, int count, sqlite3_value **values) {
        UserFunction *self = of(context);
        Isolate *isolate = self->connection->environment->isolate;
        if (!self->mayRun(context)) return;
        HandleScope scope(isolate);
        uintptr_t storage[MAX_ARGUMENTS];
        Local<Value> *arguments = (Local<Value> *) storage, result;
        if (self->toArguments(context, count, values, arguments) && self->call(context, self->function.Get(isolate), count, arguments).ToLocal(&result)) self->setResult(context, result);
    }

    /* Null when there is none: no memory, or `start` threw */
    Accumulator *getAccumulator(sqlite3_context *context) {
        Isolate *isolate = connection->environment->isolate;
        Accumulator *accumulator = (Accumulator *) sqlite3_aggregate_context(context, sizeof(Accumulator));
        if (!accumulator || accumulator->started) return accumulator;
        new (accumulator) Accumulator();
        accumulator->started = true;
        Local<Value> first = start.IsEmpty() ? Null(isolate).As<Value>() : start.Get(isolate);
        if (first->IsFunction() && !call(context, first.As<Function>()).ToLocal(&first)) return nullptr;
        accumulator->value.Reset(isolate, first);
        return accumulator;
    }

    void accumulate(sqlite3_context *context, const Global<Function> &function, int count, sqlite3_value **values) {
        Isolate *isolate = connection->environment->isolate;
        if (!mayRun(context)) return;
        HandleScope scope(isolate);
        Accumulator *accumulator = getAccumulator(context);
        if (!accumulator) return;
        uintptr_t storage[MAX_ARGUMENTS];
        Local<Value> *arguments = (Local<Value> *) storage, next;
        arguments[0] = accumulator->value.Get(isolate);
        if (!toArguments(context, count, values, arguments + 1) || !call(context, function.Get(isolate), count + 1, arguments).ToLocal(&next)) return;
        /* One that returns nothing changed the accumulator itself */
        if (!next->IsUndefined()) accumulator->value.Reset(isolate, next);
    }

    /* The result so far. A window function gives all its results this way, and then finish() only ends it */
    void conclude(sqlite3_context *context, bool isWindow) {
        Isolate *isolate = connection->environment->isolate;
        if (!mayRun(context)) return;
        HandleScope scope(isolate);
        Accumulator *accumulator = getAccumulator(context);
        if (!accumulator || (accumulator->isWindow && !isWindow)) return;
        accumulator->isWindow = isWindow;
        Local<Value> value = accumulator->value.Get(isolate);
        if (result.IsEmpty() || call(context, result.Get(isolate), 1, &value).ToLocal(&value)) setResult(context, value);
    }

    static void step(sqlite3_context *context, int count, sqlite3_value **values) { of(context)->accumulate(context, of(context)->function, count, values); }
    static void stepBack(sqlite3_context *context, int count, sqlite3_value **values) { of(context)->accumulate(context, of(context)->inverse, count, values); }
    static void current(sqlite3_context *context) { of(context)->conclude(context, true); }

    static void finish(sqlite3_context *context) {
        of(context)->conclude(context, false);
        Accumulator *accumulator = (Accumulator *) sqlite3_aggregate_context(context, 0);
        if (accumulator && accumulator->started) accumulator->~Accumulator();
    }

    static void destroy(void *self) { delete (UserFunction *) self; }
};

static Local<Value> toRowid(Isolate *isolate, int64_t rowid, bool safeIntegers) {
    if (safeIntegers) return BigInt::New(isolate, rowid);
    return Number::New(isolate, (double) rowid);
}

static int hookOf(int operation) {
    return operation == SQLITE_INSERT ? 0 : operation == SQLITE_UPDATE ? 1 : 2;
}

static void callHook(void *connectionPointer, int operation, const char *schema, const char *table, sqlite3_int64 rowid) {
    Connection *connection = (Connection *) connectionPointer;
    const Global<Function> &hook = connection->hooks[hookOf(operation)];
    if (connection->mute || connection->thrown || hook.IsEmpty()) return;
    Isolate *isolate = connection->environment->isolate;
    HandleScope scope(isolate);
    TryCatch tryCatch(isolate);
    Local<Value> database = connection->database.Get(isolate), name, schemaName;
    if (toString(isolate, table).ToLocal(&name) && toString(isolate, schema).ToLocal(&schemaName)) {
        Local<Value> arguments[] = {database, name, toRowid(isolate, rowid, connection->safeIntegersInHooks), schemaName};
        bool busy = std::exchange(connection->busy, true);
        bool hasReturned = !hook.Get(isolate)->Call(isolate->GetCurrentContext(), database, 4, arguments).IsEmpty();
        connection->busy = busy;
        if (hasReturned) return;
    }
    if (tryCatch.HasTerminated()) {
        /* The thread is to stop: nothing more runs, also not the rest of the statement */
        connection->thrown = true;
        isolate->TerminateExecution();
    } else {
        /* The statement goes on whatever the hook does: as an exception that nobody catches */
        node::FatalException(isolate, tryCatch);
    }
}

}

#endif
