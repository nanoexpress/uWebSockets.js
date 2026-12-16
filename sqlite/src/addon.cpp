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

/* SQLite for lib/binding.js, which makes the API of `bun:sqlite` out of it */

#include "Database.h"

using namespace Sqlite;

/* kindOf(value): 1 for an array, 2 for an object whose properties are named parameters, 0 for what is a value itself */
static void kindOf(const FunctionCallbackInfo<Value> &args) {
    Local<Value> value = args[0];
    int kind = 0;
    if (value->IsArray()) {
        kind = 1;
    } else if (value->IsProxy() || value->IsArgumentsObject()) {
        kind = 2;
    } else if (value->IsObject()) {
        bool isValue = value->IsFunction() || value->IsArrayBufferView() || value->IsArrayBuffer() || value->IsSharedArrayBuffer() || value->IsDate() ||
            value->IsMap() || value->IsSet() || value->IsWeakMap() || value->IsWeakSet() || value->IsMapIterator() || value->IsSetIterator() ||
            value->IsPromise() || value->IsRegExp() || value->IsNativeError() || value->IsGeneratorObject() || value->IsModuleNamespaceObject() ||
            value->IsStringObject() || value->IsNumberObject() || value->IsBooleanObject();
        kind = isValue ? 0 : 2;
    }
    args.GetReturnValue().Set(kind);
}

static void isConstructor(const FunctionCallbackInfo<Value> &args) {
    args.GetReturnValue().Set(args[0]->IsObject() && args[0].As<Object>()->IsConstructor());
}

static void isRejected(const FunctionCallbackInfo<Value> &args) {
    args.GetReturnValue().Set(args[0]->IsPromise() && args[0].As<Promise>()->State() == Promise::kRejected);
}

struct Method {
    const char *name;
    FunctionCallback callback, setter;
    bool isGetter;
};

/* An object to copy, with these methods. They throw when they are called on any other object, and nobody else makes one */
static Local<Object> createInstance(Isolate *isolate, const char *className, int fields, std::initializer_list<Method> methods) {
    Local<FunctionTemplate> type = FunctionTemplate::New(isolate, [](const FunctionCallbackInfo<Value> &args) {
        throwTypeError(args.GetIsolate(), "Illegal constructor");
    });
    type->SetClassName(String::NewFromUtf8(isolate, className).ToLocalChecked());
    type->InstanceTemplate()->SetInternalFieldCount(fields);
    Local<Signature> signature = Signature::New(isolate, type);
    for (const Method &method : methods) {
        Local<String> name = String::NewFromUtf8(isolate, method.name, NewStringType::kInternalized).ToLocalChecked();
        Local<FunctionTemplate> function = FunctionTemplate::New(isolate, method.callback, {}, signature, 0, ConstructorBehavior::kThrow), setter;
        if (method.setter) setter = FunctionTemplate::New(isolate, method.setter, {}, signature, 1, ConstructorBehavior::kThrow);
        if (method.isGetter) type->PrototypeTemplate()->SetAccessorProperty(name, function, setter);
        else type->PrototypeTemplate()->Set(name, function);
    }
    return type->InstanceTemplate()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
}

/* setFunctions(describeError, createNulError, bindSlowly) */
static void setFunctions(const FunctionCallbackInfo<Value> &args) {
    Environment *environment = (Environment *) args.Data().As<External>()->Value();
    environment->describeError.Reset(args.GetIsolate(), args[0].As<Function>());
    environment->createNulError.Reset(args.GetIsolate(), args[1].As<Function>());
    environment->bind.Reset(args.GetIsolate(), args[2].As<Function>());
}

NODE_MODULE_INIT() {
    Isolate *isolate = Isolate::GetCurrent();
    Environment *environment = new Environment { isolate };

    environment->connectionObject.Reset(isolate, createInstance(isolate, "Connection", 1, {
        {"prepare", prepare}, {"run", runAll}, {"close", close}, {"serialize", serialize}, {"loadExtension", loadExtension},
        {"fileControl", fileControl}, {"define", define}, {"setHooks", setHooks}, {"checkIdle", checkIdle},
        {"isInTransaction", isInTransaction, nullptr, true}, {"number", getNumber, nullptr, true},
    }));
    environment->statementObject.Reset(isolate, createInstance(isolate, "Statement", 2, {
        {"all", all}, {"more", more<false>}, {"raw", raw}, {"moreRaw", more<true>}, {"get", get}, {"run", run}, {"iterate", iterate},
        {"next", next}, {"value", getValue}, {"end", end}, {"bind", bind}, {"parameterNames", getParameterNames}, {"shape", getShape}, {"finalize", finalizeStatement},
        {"checkIdle", checkStatementIdle}, {"toString", toText}, {"columns", getColumns, nullptr, true}, {"columnsCount", getColumnCount, nullptr, true},
        {"columnTypes", getColumnTypes, nullptr, true}, {"declaredTypes", getDeclaredTypes, nullptr, true},
        {"paramsCount", getParameterCount, nullptr, true}, {"readonly", isReadonly, nullptr, true},
        {"isFinalized", isFinalized, nullptr, true}, {"safeIntegers", getSafeIntegers, setSafeIntegers, true},
    }));

    const size_t numbersStart = STATE_LENGTH * sizeof(double), integersStart = numbersStart + CHUNK * sizeof(double);
    const size_t kindsStart = integersStart + CHUNK * sizeof(int32_t), placesStart = kindsStart + CHUNK * sizeof(int32_t), placesLength = CHUNK * 3;
    Local<ArrayBuffer> shared = ArrayBuffer::New(isolate, placesStart + placesLength * sizeof(int32_t));
    environment->sharedBuffer.Reset(isolate, shared);
    environment->state = (double *) shared->Data();
    environment->numbers = (double *) ((char *) shared->Data() + numbersStart);
    environment->integers = (int32_t *) ((char *) shared->Data() + integersStart);
    environment->kinds = (int32_t *) ((char *) shared->Data() + kindsStart);
    environment->sharedBlobs.places = (int32_t *) ((char *) shared->Data() + placesStart);

    Local<External> data = External::New(isolate, environment);
    auto set = [&](const char *name, Local<Value> value) {
        exports.As<Object>()->Set(context, String::NewFromUtf8(isolate, name).ToLocalChecked(), value).Check();
    };
    auto setFunction = [&](const char *name, FunctionCallback callback) {
        set(name, Function::New(context, callback, data, 0, ConstructorBehavior::kThrow).ToLocalChecked());
    };
    setFunction("open", open);
    setFunction("deserialize", deserialize);
    setFunction("kindOf", kindOf);
    setFunction("isConstructor", isConstructor);
    setFunction("isRejected", isRejected);
    setFunction("setFunctions", setFunctions);
    set("state", Float64Array::New(shared, 0, STATE_LENGTH));
    set("numbers", Float64Array::New(shared, numbersStart, CHUNK));
    set("integers", Int32Array::New(shared, integersStart, CHUNK));
    set("kinds", Int32Array::New(shared, kindsStart, CHUNK));
    set("blobPlaces", Int32Array::New(shared, placesStart, placesLength));
    set("locksBuffers", Boolean::New(isolate, SharedBlobs::CAN_LOCK));

    node::AtExit(node::GetCurrentEnvironment(context), closeAll, environment);
}
