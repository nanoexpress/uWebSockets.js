/*
 * Authored by Alex Hultman, 2018-2026.
 * Intellectual property of third-party.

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

#include "App.h"
#include <tuple>
#include <mutex>
#include <unordered_set>
#include <unordered_map>
/* The sockets of a context are in a list only uSockets itself goes through */
extern "C" {
#include "internal/internal.h"
}
#ifndef _WIN32
#include <sys/socket.h>
#include <sys/un.h>
#include <fcntl.h>
#else
/* internal.h defines one for C */
#undef alignas
#include <afunix.h>
#endif
#include <v8.h>
#include "Utilities.h"
using namespace v8;

/* Lets go of the res and req a handler left for a next handler that did not come: the request
 * ended in a handler that is not JS, or in none. The res object is invalidated, as the JS handler
 * that took it over would have done by responding: whoever kept it must not reach a socket that
 * was closed or upgraded since */
static inline void dropYielded(PerContextData *perContextData, Isolate *isolate) {
    PerContextData::Yielded &yielded = perContextData->yielded;
    Local<Object> holder = yielded.holder.Get(isolate);
    Local<Value> resObject = holder->GetInternalField(0).As<Value>();
    if (yielded.res && resObject->IsObject()) {
        setInternalPointer(resObject.As<Object>(), nullptr);
    }
    holder->SetInternalField(0, Undefined(isolate));
    holder->SetInternalField(1, Undefined(isolate));
    holder->SetInternalField(2, Undefined(isolate));
    holder->SetInternalField(3, Undefined(isolate));
    perContextData->keptHeaders.req = nullptr;
    yielded.res = nullptr;
    yielded.holds = false;
}

/* A clone of the template that has ptr as its internal pointer. A clone takes the internal
 * fields of its original with it, so the pointer is set on the template, and only when it is not
 * the one set last: req is the same for every request the parser is called for at the same stack
 * depth, res for every request of a socket until another socket has one. That saves the call
 * into V8 that setting it on every clone takes, which costs half as much as cloning does */
static inline Local<Object> cloneWithPointer(Isolate *isolate, const NoexceptPersistent<Object> &templateObject, void *&templatePointer, void *ptr) {
    Local<Object> original = templateObject.Get(isolate);
    if (templatePointer != ptr) {
        setInternalPointer(original, ptr);
        templatePointer = ptr;
    }
    return original->Clone();
}

/* The res and req objects of a handler, and whether they were handed over: a handler that yielded
 * hands its own two objects to the next handler of the same request; any other gets new ones */
template <typename APP, typename RES, typename REQ>
static inline std::tuple<Local<Object>, Local<Object>, bool> getResReqObjects(PerContextData *perContextData, Isolate *isolate, RES *res, REQ *req) {
    if constexpr (!std::is_same<APP, uWS::H3App>::value) {
        PerContextData::Yielded &yielded = perContextData->yielded;
        if (yielded.res) {
            if (yielded.res == res && yielded.req == req && yielded.url == req->getUrl().data()) {
                yielded.res = nullptr;
                Local<Object> holder = yielded.holder.Get(isolate);
                Local<Object> resObject = holder->GetInternalField(0).template As<Value>().template As<Object>();
                Local<Object> reqObject = holder->GetInternalField(1).template As<Value>().template As<Object>();
                /* req was invalidated when its handler returned */
                setInternalPointer(reqObject, req);
                return {resObject, reqObject, true};
            }
            dropYielded(perContextData, isolate);
        }
    }

    Local<Object> resObject = cloneWithPointer(isolate, perContextData->resTemplate[getAppTypeIndex<APP>()], perContextData->resTemplatePointer[getAppTypeIndex<APP>()], res);
    Local<Object> reqObject = cloneWithPointer(isolate, perContextData->reqTemplate[getAppTypeIndex<APP>()], perContextData->reqTemplatePointer[getAppTypeIndex<APP>()], req);

    return {resObject, reqObject, false};
}

/* What getExpressHeaders() gives, the string of the request in front in the same read where the headers are the same */
static inline Local<String> getRepeatedHeaders(PerContextData *perContextData, Isolate *isolate, uWS::HttpRequest *req, bool *declaresBody) {
    PerContextData::KeptHeaders &kept = perContextData->keptHeaders;
    if (kept.req == req && req->hasKeptHeaders()) {
        const uint64_t *capitals = kept.capitals;
        auto header = req->begin();
        while (header != req->end() && header.capitals() == *capitals) {
            ++header;
            ++capitals;
        }
        if (!(header != req->end())) {
            *declaresBody = kept.declaresBody;
            return perContextData->yielded.holder.Get(isolate)->GetInternalField(3).As<Value>().As<String>();
        }
    }
    Local<String> headers = HttpRequestWrapper::expressHeaders(isolate, req, declaresBody);
    if (req->isFollowed()) {
        req->keepHeaders();
        size_t count = 0;
        for (auto header = req->begin(); header != req->end(); ++header) {
            if (count == PerContextData::KeptHeaders::MAX_COUNT) {
                kept.req = nullptr;
                return headers;
            }
            kept.capitals[count++] = header.capitals();
        }
        kept.req = req;
        kept.declaresBody = *declaresBody;
        perContextData->yielded.holder.Get(isolate)->SetInternalField(3, headers);
        perContextData->yielded.holds = true;
    }
    return headers;
}

/* Keeps the objects of a handler that yielded for the next handler of the request.
 * They are matched by res, req and where the url of the request lies in the receive buffer:
 * two requests parsed out of one chunk share res and req, but not that. A request whose last
 * handler yields leaves them behind; the loop post handler set up in Main drops those */
template <typename RES, typename REQ>
static inline void keepYielded(PerContextData *perContextData, Isolate *isolate, RES *res, REQ *req, Local<Object> resObject, Local<Object> reqObject) {
    PerContextData::Yielded &yielded = perContextData->yielded;
    yielded.res = res;
    yielded.req = req;
    yielded.url = req->getUrl().data();
    yielded.holds = true;
    /* Already there when they were handed over to this handler */
    Local<Object> holder = yielded.holder.Get(isolate);
    if (holder->GetInternalField(0) != resObject) {
        holder->SetInternalField(0, resObject);
        holder->SetInternalField(1, reqObject);
    }
}

/* Calls the handler of a route or of an upgrade. One that was handed its objects comes after
 * handlers that were called without MakeCallback, and is called so itself: the promise reactions
 * are run here as MakeCallback would, what process.nextTick queued by the loop post handler */
static inline void callRouteHandler(PerContextData *perContextData, Isolate *isolate, Local<Function> f, int argc, Local<Value> *argv, bool handedOver) {
    /* As CallJS does, with the receiver and the counter that PerContextData has at hand */
    Local<Object> global = perContextData->global.Get(isolate);
    int *insideCork = perContextData->insideCork;
    ++*insideCork;
    if (handedOver) {
        f->Call(isolate->GetCurrentContext(), global, argc, argv).IsEmpty();
        MicrotasksScope::PerformCheckpoint(isolate);
        perContextData->ticksPending = true;
    } else {
#if NODE_MAJOR_VERSION < 24
        /* AsyncLocalStorage.enterWith() keeps its store on the object a callback is made for, until Node.js 24: that is
         * the res of the request, as what is kept on the global object the next requests would find there */
        node::CallbackScope scope(isolate, argv[0].As<Object>(), {0, 0});
        f->Call(isolate->GetCurrentContext(), global, argc, argv).IsEmpty();
#else
        node::MakeCallback(isolate, global, f, argc, argv, {0, 0});
#endif
    }
    --*insideCork;
}

/* Calls the handler of a request that has others behind it in the same read, or their beginning. As in Node.js, whose
 * parser goes on without a stop, what it queued with process.nextTick and promises runs behind the handler of the last one,
 * or by the loop post handler. It runs at once when the response waits for it, as those behind wait for that, and when
 * the connection closes or leaves HTTP */
template <typename RES>
static inline void callFollowedHandler(PerContextData *perContextData, Isolate *isolate, RES *res, Local<Object> resObject, Local<Function> f, int argc, Local<Value> *argv) {
#if NODE_MAJOR_VERSION < 24
    /* There AsyncLocalStorage needs the callback scope of each */
    callRouteHandler(perContextData, isolate, f, argc, argv, false);
#else
    ++*perContextData->insideCork;
    f->Call(isolate->GetCurrentContext(), perContextData->global.Get(isolate), argc, argv).IsEmpty();
    /* The store that AsyncLocalStorage.enterWith() left is not that of the next request */
#if (V8_MAJOR_VERSION >= 14)
    isolate->SetContinuationPreservedEmbedderDataV2(Undefined(isolate));
#else
    isolate->SetContinuationPreservedEmbedderData(Undefined(isolate));
#endif
    constexpr bool SSL = std::is_same<RES, uWS::HttpResponse<true>>::value;
    /* An upgrade moved the socket: the response is no longer where it was */
    const bool hasLeft = perContextData->resTemplatePointer[SSL] != res;
    if (getInternalPointer(resObject) || hasLeft || us_socket_is_closed(SSL, (us_socket_t *) res) || res->closesConnection()) {
        RunPendingTicks(isolate);
    } else {
        perContextData->ticksPending = true;
    }
    --*perContextData->insideCork;
#endif
}

/* Called when the handler of a route returned */
template <typename APP, typename RES, typename REQ>
static inline void keepIfYielded(PerContextData *perContextData, Isolate *isolate, RES *res, REQ *req, Local<Object> resObject, Local<Object> reqObject) {
    if constexpr (!std::is_same<APP, uWS::H3App>::value) {
        if (req->getYield()) {
            keepYielded(perContextData, isolate, res, req, resObject, reqObject);
        }
        /* It closed the connection by the app or by its object, which do not know res: the socket is soon freed */
        if (getInternalPointer(resObject) && us_socket_is_closed(getAppTypeIndex<APP>(), (us_socket_t *) res)) {
            setInternalPointer(resObject, nullptr);
        }
        /* A thread that is ending calls no handler any more and cuts the one that runs: after worker.terminate(), and
         * after process.exit() or an uncaught exception in a worker thread. The request is then as µWS ends the whole
         * process for. It is the thread that ends: the connection is closed, as all of its connections soon are */
        if (!req->getYield() && getInternalPointer(resObject) && res->isUnanswered()) [[unlikely]] {
            if (cannotCallJS(isolate)) {
                setInternalPointer(resObject, nullptr);
                res->close();
            }
        }
    }
}

/* Routes cannot be added or removed by a use() handler: the router is in the middle of them */
static inline bool routesLocked(const FunctionCallbackInfo<Value> &args) {
    PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();
    if (perContextData->insideUseHandler) {
        args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::Error(String::NewFromUtf8(args.GetIsolate(), "Routes cannot be changed from inside a uWS.App.use handler.", NewStringType::kNormal).ToLocalChecked())));
        return true;
    }
    return false;
}

/* What became of the request in the use() handler that just returned */
enum UseOutcome : int {
    /* On to the next handler. The runner tests for 0 */
    USE_GOES_ON = 0,
    /* The handler responded, or attached an abort handler to respond later: the request is its own */
    USE_KEEPS,
    /* It threw, or returned a promise without either */
    USE_FAILED
};

static inline UseOutcome useHandlerOutcome(Local<Object> holder, Local<Object> resObject, uWS::HttpRequest *req, Local<Value> returned) {
    /* The JS object of res tells whether it responded: res itself may be gone by now */
    if (!getInternalPointer(resObject)) {
        return USE_KEEPS;
    }
    if (req->getYield()) {
        /* It says so itself. The abort handler it may have attached is not a claim on the request
         * then, also not for the handlers after it */
        req->setYield(false);
        holder->SetInternalField(2, resObject->GetInternalField(1));
        return USE_GOES_ON;
    }
    /* Field 1 of res is its abort handler */
    if (resObject->GetInternalField(1) != holder->GetInternalField(2)) {
        return USE_KEEPS;
    }
    /* Most handlers return nothing, which is told without a call into V8 */
    return !returned->IsUndefined() && returned->IsPromise() ? USE_FAILED : USE_GOES_ON;
}

/* What the runner of a UseChain calls after every handler: res, req, what the handler returned */
static void uWS_useHandlerOutcome(const FunctionCallbackInfo<Value> &args) {
    /* Its data is the holder itself, at hand without a call into V8 */
    args.GetReturnValue().Set((int) useHandlerOutcome(Local<Object>::Cast(args.Data()), Local<Object>::Cast(args[0]),
        (uWS::HttpRequest *) getInternalPointer(Local<Object>::Cast(args[1])), args[2]));
}

/* The runner is JS so that the handlers of a pattern cost one entry into JS and not one each: a call
 * from JS to JS is close to free, a call from C++ is most of what a handler of a few lines costs */
static inline Local<Function> createUseRunner(Isolate *isolate, Local<Object> holder) {
    Local<Context> context = isolate->GetCurrentContext();
    const char *source =
        "(function (outcome) {"
        "  return function (res, req, handlers) {"
        "    let result = 0;"
        "    for (let i = 0; i < handlers.length && result === 0; i++) {"
        "      const handler = handlers[i];"
        "      result = outcome(res, req, handler(res, req));"
        "    }"
        "    return result;"
        "  };"
        "})";
    Local<Function> factory = Local<Function>::Cast(Script::Compile(context, String::NewFromUtf8(isolate, source, NewStringType::kNormal).ToLocalChecked()).ToLocalChecked()->Run(context).ToLocalChecked());
    Local<Value> argv[] = {FunctionTemplate::New(isolate, uWS_useHandlerOutcome, holder)->GetFunction(context).ToLocalChecked()};
    return Local<Function>::Cast(factory->Call(context, context->Global(), 1, argv).ToLocalChecked());
}

/* uWS.App.use('/pattern', handler): a handler that runs before the routes and goes on to the next
 * handler by itself, unless it responded or attached an abort handler to respond later */
template <typename APP>
void uWS_App_use(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());
    Isolate *isolate = args.GetIsolate();

    if (routesLocked(args)) {
        return;
    }
    PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();

    NativeString pattern(isolate, args[0]);
    if (pattern.isInvalid(args)) {
        return;
    }

    /* The router has one handler per pattern and takes "/:a" and "/:b" for the same pattern */
    std::string key;
    for (size_t i = 0; i < pattern.getString().length(); i++) {
        key += pattern.getString()[i];
        if (i && pattern.getString()[i] == ':' && pattern.getString()[i - 1] == '/') {
            while (i + 1 < pattern.getString().length() && pattern.getString()[i + 1] != '/') {
                i++;
            }
        }
    }
    auto &chains = perContextData->useChains[app->getRouter()];

    /* Null removes the handlers of the pattern */
    if (args[1]->IsNull()) {
        app->use(std::string(pattern.getString()), nullptr);
        chains.erase(key);
        args.GetReturnValue().Set(args.This());
        return;
    }

    Callback checkedCallback(isolate, args[1]);
    if (checkedCallback.isInvalid(args)) {
        return;
    }
    Local<Function> handler = Local<Function>::Cast(args[1]);

    /* One more for a pattern that has some: the handler the router has for it calls this one too */
    auto it = chains.find(key);
    if (it != chains.end()) {
        PerContextData::UseChain *chain = &it->second;
        if (!chain->many) {
            if (perContextData->useRunner.IsEmpty()) {
                perContextData->useRunner.Reset(isolate, createUseRunner(isolate, perContextData->yielded.holder.Get(isolate)));
            }
            Local<Value> handlers[] = {chain->handlers.Get(isolate), handler};
            chain->handlers.Reset(isolate, Array::New(isolate, handlers, 2));
            chain->many = true;
        } else {
            Local<Array> handlers = Local<Array>::Cast(chain->handlers.Get(isolate));
            handlers->Set(isolate->GetCurrentContext(), handlers->Length(), handler).ToChecked();
        }
        args.GetReturnValue().Set(args.This());
        return;
    }

    PerContextData::UseChain *chain = &chains[key];
    chain->handlers.Reset(isolate, handler);

    app->use(std::string(pattern.getString()), [chain, perContextData](auto *res, auto *req) {
        Isolate *isolate = perContextData->isolate;
        HandleScope hs(isolate);

        auto [resObject, reqObject, handedOver] = getResReqObjects<APP>(perContextData, isolate, res, req);

        /* The abort handler res has by now, which a handler before this one may have attached */
        Local<Object> holder = perContextData->yielded.holder.Get(isolate);
        Local<Data> abortHandler = resObject->GetInternalField(1);
        if (holder->GetInternalField(2) != abortHandler) {
            holder->SetInternalField(2, abortHandler);
        }
        perContextData->yielded.holds = true;

        /* Called directly, MakeCallback costs more than a short handler does. What the handler
         * queued is run after the route, or by the loop post handler */
        Local<Context> context = isolate->GetCurrentContext();
        Local<Value> handlers = chain->handlers.Get(isolate);
        Local<Value> argv[] = {resObject, reqObject, handlers};
        Local<Value> returned;
        UseOutcome outcome = USE_FAILED;
        Local<Object> global = perContextData->global.Get(isolate);
        int *insideCork = perContextData->insideCork;
        ++*insideCork;
        perContextData->insideUseHandler = true;
        if (chain->many) {
            if (perContextData->useRunner.Get(isolate)->Call(context, global, 3, argv).ToLocal(&returned)) {
                outcome = (UseOutcome) returned.As<Int32>()->Value();
            }
        } else if (Local<Function>::Cast(handlers)->Call(context, global, 2, argv).ToLocal(&returned)) {
            outcome = useHandlerOutcome(holder, resObject, req, returned);
        }
        perContextData->insideUseHandler = false;
        --*insideCork;
        perContextData->ticksPending = true;

        /* Properly invalidate req */
        setInternalPointer(reqObject, nullptr);

        if (outcome == USE_GOES_ON) {
            req->setYield(true);
            keepYielded(perContextData, isolate, res, req, resObject, reqObject);
            return;
        }

        req->setYield(false);
        if (outcome == USE_FAILED) {
            /* It threw, or it is async and did not say what to do with the request before its first
             * await. Either way the request must not go on past it: this handler may be the one
             * that decides who gets in */
            if (!returned.IsEmpty()) {
                std::cerr << "Error: An async uWS.App.use handler must attach uWS.HttpResponse.onAborted before its first await, and respond. The request was closed." << std::endl;
            }
            if (getInternalPointer(resObject)) {
                setInternalPointer(resObject, nullptr);
                res->close();
            }
        }
    });

    args.GetReturnValue().Set(args.This());
}

/* Reads a number of the behavior of ws() as an int32, unless it is undefined. False when its getter or its
 * conversion threw: ws() then throws that, with nothing registered */
static inline bool readBehaviorNumber(Isolate *isolate, MaybeLocal<Value> maybeValue, std::optional<int32_t> &number) {
    Local<Value> value;
    if (!maybeValue.ToLocal(&value)) {
        return false;
    }
    if (!value->IsUndefined()) {
        int32_t converted;
        if (!value->Int32Value(isolate->GetCurrentContext()).To(&converted)) {
            return false;
        }
        number = converted;
    }
    return true;
}

/* Reads a handler of the behavior of ws(): a function, or undefined (null too) for none, kept as undefined.
 * False when its getter threw, or it is something else, which throws a TypeError */
static inline bool readBehaviorHandler(const FunctionCallbackInfo<Value> &args, MaybeLocal<Value> maybeValue, NoexceptPersistent<Function> &handler) {
    Local<Value> value;
    if (!maybeValue.ToLocal(&value)) {
        return false;
    }
    if (value->IsNull()) {
        value = Undefined(args.GetIsolate());
    }
    if (!value->IsUndefined() && !value->IsFunction()) {
        args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(args.GetIsolate(), "uWS.App.ws: the handlers of the behavior must be functions.", NewStringType::kNormal).ToLocalChecked())));
        return false;
    }
    handler.Reset(args.GetIsolate(), Local<Function>::Cast(value));
    return true;
}

/* uWS.App.ws('/pattern', behavior) */
template <typename APP>
void uWS_App_ws(const FunctionCallbackInfo<Value> &args) {

    /* pattern, behavior */
    if (missingArguments(2, args) || routesLocked(args)) {
        return;
    }

    Isolate *isolate = args.GetIsolate();

    PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();

    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);
    /* This one is default constructed with defaults */
    typename APP::template WebSocketBehavior<PerSocketData> behavior = {};

    NativeString pattern(args.GetIsolate(), args[0]);
    if (pattern.isInvalid(args)) {
        return;
    }
    /* A copy: the getters of the behavior run before it is used, and may change the buffer it is a view of */
    std::string patternCopy(pattern.getString());

    NoexceptPersistent<Function> upgradePf;
    NoexceptPersistent<Function> openPf;
    NoexceptPersistent<Function> messagePf;
    NoexceptPersistent<Function> drainPf;
    NoexceptPersistent<Function> closePf;
    NoexceptPersistent<Function> droppedPf;
    NoexceptPersistent<Function> pingPf;
    NoexceptPersistent<Function> pongPf;
    NoexceptPersistent<Function> subscriptionPf;

    /* Get the behavior object */
    if (args.Length() >= 2) {
        /* Undefined is the defaults: what else is not an object has no behavior to read */
        if (!args[1]->IsObject() && !args[1]->IsUndefined()) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "uWS.App.ws: the behavior must be an object.", NewStringType::kNormal).ToLocalChecked())));
            return;
        }
        Local<Object> behaviorObject = args[1]->IsObject() ? Local<Object>::Cast(args[1]) : Object::New(isolate);
        std::optional<int32_t> number;

        /* maxPayloadLength or default */
        MaybeLocal<Value> maybeMaxPayloadLength = behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "maxPayloadLength", NewStringType::kNormal).ToLocalChecked());
        if (!readBehaviorNumber(isolate, maybeMaxPayloadLength, number)) {
            return;
        }
        if (number) {
            behavior.maxPayloadLength = *number;
            number.reset();
        }

        /* idleTimeout or default */
        MaybeLocal<Value> maybeIdleTimeout = behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "idleTimeout", NewStringType::kNormal).ToLocalChecked());
        if (!readBehaviorNumber(isolate, maybeIdleTimeout, number)) {
            return;
        }
        if (number) {
            /* uWS ends the process on any other */
            if (*number && (*number < 8 || *number > 960)) {
                args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::RangeError(String::NewFromUtf8(isolate, "uWS.App.ws: idleTimeout must be 0, or from 8 to 960 seconds.", NewStringType::kNormal).ToLocalChecked())));
                return;
            }
            behavior.idleTimeout = *number;
            number.reset();
        }

        /* maxLifetime or default */
        MaybeLocal<Value> maybeMaxLifetime = behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "maxLifetime", NewStringType::kNormal).ToLocalChecked());
        if (!readBehaviorNumber(isolate, maybeMaxLifetime, number)) {
            return;
        }
        if (number) {
            /* Cap at 239 to avoid modulo wraparound in uSockets (240 % 240 == 0 == current timestamp, causing immediate timeout), and ensure non-negative */
            behavior.maxLifetime = std::max(0, std::min<int>(*number, 239));
            number.reset();
        }

        /* closeOnBackpressureLimit or default */
        MaybeLocal<Value> maybeCloseOnBackpressureLimit = behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "closeOnBackpressureLimit", NewStringType::kNormal).ToLocalChecked());
        if (!readBehaviorNumber(isolate, maybeCloseOnBackpressureLimit, number)) {
            return;
        }
        if (number) {
            behavior.closeOnBackpressureLimit = *number;
            number.reset();
        }

        /* sendPingsAutomatically or default */
        MaybeLocal<Value> maybeSendPingsAutomatically = behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "sendPingsAutomatically", NewStringType::kNormal).ToLocalChecked());
        if (!readBehaviorNumber(isolate, maybeSendPingsAutomatically, number)) {
            return;
        }
        if (number) {
            behavior.sendPingsAutomatically = *number;
            number.reset();
        }

        /* Compression or default, map from 0, 1, 2 to disabled, shared, dedicated. This is actually the enum */
        MaybeLocal<Value> maybeCompression = behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "compression", NewStringType::kNormal).ToLocalChecked());
        if (!readBehaviorNumber(isolate, maybeCompression, number)) {
            return;
        }
        if (number) {
            behavior.compression = (uWS::CompressOptions) *number;
            number.reset();
        }

        /* maxBackpressure or default */
        MaybeLocal<Value> maybeMaxBackpressure = behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "maxBackpressure", NewStringType::kNormal).ToLocalChecked());
        if (!readBehaviorNumber(isolate, maybeMaxBackpressure, number)) {
            return;
        }
        if (number) {
            behavior.maxBackpressure = *number;
            number.reset();
        }

        /* Upgrade */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "upgrade", NewStringType::kNormal).ToLocalChecked()), upgradePf)) {
            return;
        }
        /* Open */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "open", NewStringType::kNormal).ToLocalChecked()), openPf)) {
            return;
        }
        /* Message */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "message", NewStringType::kNormal).ToLocalChecked()), messagePf)) {
            return;
        }
        /* Drain */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "drain", NewStringType::kNormal).ToLocalChecked()), drainPf)) {
            return;
        }
        /* Close */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "close", NewStringType::kNormal).ToLocalChecked()), closePf)) {
            return;
        }
        /* Dropped */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "dropped", NewStringType::kNormal).ToLocalChecked()), droppedPf)) {
            return;
        }
        /* Ping */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "ping", NewStringType::kNormal).ToLocalChecked()), pingPf)) {
            return;
        }
        /* Pong */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "pong", NewStringType::kNormal).ToLocalChecked()), pongPf)) {
            return;
        }
    	/* Subscription */
        if (!readBehaviorHandler(args, behaviorObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "subscription", NewStringType::kNormal).ToLocalChecked()), subscriptionPf)) {
            return;
        }

    }

    /* Upgrade handler is always optional */
    if (upgradePf != Undefined(isolate)) {
        behavior.upgrade = [upgradePf = std::move(upgradePf), perContextData](auto *res, auto *req, auto *context) {
            /* The handler gets the key with a character for each byte, and upgrade() throws when it is not 24 bytes as UTF-8:
             * with a byte that is no ASCII this is no WebSocket, as with a key of another length */
            std::string_view key = req->getHeader("sec-websocket-key");
            if (!isAscii(key.data(), key.length())) {
                req->setYield(true);
                return;
            }

            Isolate *isolate = perContextData->isolate;
            HandleScope hs(isolate);

            /* Handed to JS, which hands it back to upgrade(): that takes no context it was not given */
            HttpResponseWrapper::upgradeContexts(std::is_same<APP, uWS::SSLApp>::value).insert((void *) context);

            Local<Function> upgradeLf = Local<Function>::New(isolate, upgradePf);
            auto [resObject, reqObject, handedOver] = getResReqObjects<APP>(perContextData, isolate, res, req);

            Local<Value> argv[3] = {resObject, reqObject, External::New(isolate, (void *) context)};
            callRouteHandler(perContextData, isolate, upgradeLf, 3, argv, handedOver);

            /* Properly invalidate req */
            //reqObject->SetAlignedPointerInInternalField(0, nullptr);
            setInternalPointer(reqObject, nullptr);

            keepIfYielded<APP>(perContextData, isolate, res, req, resObject, reqObject);

            /* µWS itself will terminate if not responded and not attached
            * onAborted handler, so we can assume it's done */
        };
    } else {
        /* As µWS itself does without one, but nothing opens on a connection that the route before this one closed, and the
         * objects of the connection hear of it */
        behavior.upgrade = [](auto *res, auto *req, auto *context) {
            if (us_socket_is_closed(getAppTypeIndex<APP>(), (us_socket_t *) res)) {
                return;
            }
            HttpConnectionWrapper::leave(res, [&]() {
                res->template upgrade<PerSocketData>({}, req->getHeader("sec-websocket-key"), req->getHeader("sec-websocket-protocol"),
                    req->getHeader("sec-websocket-extensions"), context);
            });
        };
    }

    /* Open handler is NOT optional for the wrapper */
    behavior.open = [openPf = std::move(openPf), perContextData](auto *ws) {
        Isolate *isolate = perContextData->isolate;
        HandleScope hs(isolate);

        /* Create a new websocket object */
        Local<Object> wsObject = perContextData->wsTemplate[getAppTypeIndex<APP>()].Get(isolate)->Clone();
        //wsObject->SetAlignedPointerInInternalField(0, ws);
        setInternalPointer(wsObject, ws);

        /* Retrieve temporary userData object */
        PerSocketData *perSocketData = (PerSocketData *) ws->getUserData();

        /* Copy entires from userData, only if we have it set (not the case for default constructor) */
        if (!perSocketData->socketPf.IsEmpty()) {
            /* socketPf points to a stack allocated NoexceptPersistent, or nullptr, at this point */
            Local<Object> userData = Local<Object>::New(isolate, perSocketData->socketPf);

            /* Merge userData and wsObject; this code is exceedingly horrible */
            Local<Array> keys;
            if (userData->GetOwnPropertyNames(isolate->GetCurrentContext()).ToLocal(&keys)) {
                for (int i = 0; i < keys->Length(); i++) {
                    wsObject->Set(isolate->GetCurrentContext(),
                        keys->Get(isolate->GetCurrentContext(), i).ToLocalChecked(),
                        userData->Get(isolate->GetCurrentContext(), keys->Get(isolate->GetCurrentContext(), i).ToLocalChecked()).ToLocalChecked()
                        ).ToChecked();
                }
            }

            /* Also copy symbol properties */
            Local<Array> symbols;
            if (userData->GetOwnPropertyNames(isolate->GetCurrentContext(), static_cast<PropertyFilter>(SKIP_STRINGS)).ToLocal(&symbols)) {
                for (int i = 0; i < symbols->Length(); i++) {
                    wsObject->Set(isolate->GetCurrentContext(),
                        symbols->Get(isolate->GetCurrentContext(), i).ToLocalChecked(),
                        userData->Get(isolate->GetCurrentContext(), symbols->Get(isolate->GetCurrentContext(), i).ToLocalChecked()).ToLocalChecked()
                        ).ToChecked();
                }
            }
        }

        /* Attach a new V8 object with pointer to us, to it */
        perSocketData->socketPf.Reset(isolate, wsObject);

        Local<Function> openLf = Local<Function>::New(isolate, openPf);
        if (!openLf->IsUndefined()) {
            Local<Value> argv[] = {wsObject};
            CallJS(isolate, openLf, 1, argv);
        }
    };

    /* Message handler is always optional */
    if (messagePf != Undefined(isolate)) {
        behavior.message = [messagePf = std::move(messagePf), isolate](auto *ws, std::string_view message, uWS::OpCode opCode) {
            HandleScope hs(isolate);

            Local<ArrayBuffer> messageArrayBuffer = ArrayBuffer_New(isolate, (void *) message.data(), message.length());

            PerSocketData *perSocketData = (PerSocketData *) ws->getUserData();
            Local<Value> argv[3] = {Local<Object>::New(isolate, perSocketData->socketPf),
                                    messageArrayBuffer,
                                    Boolean::New(isolate, opCode == uWS::OpCode::BINARY)};

            CallJS(isolate, Local<Function>::New(isolate, messagePf), 3, argv);

            /* Important: we clear the ArrayBuffer to make sure it is not invalidly used after return */
            messageArrayBuffer->Detach();
        };
    }

    /* Dropped handler is always optional (similar to message) */
    if (droppedPf != Undefined(isolate)) {
        behavior.dropped = [droppedPf = std::move(droppedPf), isolate](auto *ws, std::string_view message, uWS::OpCode opCode) {
            HandleScope hs(isolate);

            Local<ArrayBuffer> messageArrayBuffer = ArrayBuffer_New(isolate, (void *) message.data(), message.length());

            PerSocketData *perSocketData = (PerSocketData *) ws->getUserData();
            Local<Value> argv[3] = {Local<Object>::New(isolate, perSocketData->socketPf),
                                    messageArrayBuffer,
                                    Boolean::New(isolate, opCode == uWS::OpCode::BINARY)};

            CallJS(isolate, Local<Function>::New(isolate, droppedPf), 3, argv);

            /* Important: we clear the ArrayBuffer to make sure it is not invalidly used after return */
            messageArrayBuffer->Detach();
        };
    }

    /* Drain handler is always optional */
    if (drainPf != Undefined(isolate)) {
        behavior.drain = [drainPf = std::move(drainPf), isolate](auto *ws) {
            HandleScope hs(isolate);

            PerSocketData *perSocketData = (PerSocketData *) ws->getUserData();
            Local<Value> argv[1] = {Local<Object>::New(isolate, perSocketData->socketPf)
                                    };
            CallJS(isolate, Local<Function>::New(isolate, drainPf), 1, argv);
        };
    }

    /* Subscription handler is always optional */
    if (subscriptionPf != Undefined(isolate)) {
        behavior.subscription = [subscriptionPf = std::move(subscriptionPf), isolate](auto *ws, std::string_view topic, int newCount, int oldCount) {
            HandleScope hs(isolate);

            PerSocketData *perSocketData = (PerSocketData *) ws->getUserData();
            Local<Value> argv[4] = {Local<Object>::New(isolate, perSocketData->socketPf), ArrayBuffer_New(isolate, (void *) topic.data(), topic.length()), Integer::New(isolate, newCount), Integer::New(isolate, oldCount)};
            CallJS(isolate, Local<Function>::New(isolate, subscriptionPf), 4, argv);
        };
    }

    /* Ping handler is always optional */
    if (pingPf != Undefined(isolate)) {
        behavior.ping = [pingPf = std::move(pingPf), isolate](auto *ws, std::string_view message) {
            HandleScope hs(isolate);

            PerSocketData *perSocketData = (PerSocketData *) ws->getUserData();
            Local<Value> argv[2] = {Local<Object>::New(isolate, perSocketData->socketPf), ArrayBuffer_New(isolate, (void *) message.data(), message.length())};
            CallJS(isolate, Local<Function>::New(isolate, pingPf), 2, argv);
        };
    }

    /* Pong handler is always optional */
    if (pongPf != Undefined(isolate)) {
        behavior.pong = [pongPf = std::move(pongPf), isolate](auto *ws, std::string_view message) {
            HandleScope hs(isolate);

            PerSocketData *perSocketData = (PerSocketData *) ws->getUserData();
            Local<Value> argv[2] = {Local<Object>::New(isolate, perSocketData->socketPf), ArrayBuffer_New(isolate, (void *) message.data(), message.length())};
            CallJS(isolate, Local<Function>::New(isolate, pongPf), 2, argv);
        };
    }

    /* Close handler is NOT optional for the wrapper */
    behavior.close = [closePf = std::move(closePf), isolate](auto *ws, int code, std::string_view message) {
        HandleScope hs(isolate);

        Local<ArrayBuffer> messageArrayBuffer = ArrayBuffer_New(isolate, (void *) message.data(), message.length());
        PerSocketData *perSocketData = (PerSocketData *) ws->getUserData();
        Local<Object> wsObject = Local<Object>::New(isolate, perSocketData->socketPf);

        /* Invalidate this wsObject */
        //wsObject->SetAlignedPointerInInternalField(0, nullptr);
        setInternalPointer(wsObject, nullptr);

        /* Only call close handler if we have one set */
        Local<Function> closeLf = Local<Function>::New(isolate, closePf);
        if (!closeLf->IsUndefined()) {
            Local<Value> argv[3] = {wsObject, Integer::New(isolate, code), messageArrayBuffer};
            CallJS(isolate, closeLf, 3, argv);
        }

        /* This should technically not be required */
        perSocketData->socketPf.Reset();

        /* Again, here we clear the buffer to avoid strange bugs */
        messageArrayBuffer->Detach();
    };

    app->template ws<PerSocketData>(std::move(patternCopy), std::move(behavior));

    /* Return this */
    args.GetReturnValue().Set(args.This());
}

/* The instructions of a DeclarativeResponse, checked once when its route is added: the parser that runs them
 * for every request reads them without checks. Each must be whole, and the last one end(): without it there
 * would be no response, for which uWS ends the process. A header value is written with spaces for CR, LF and
 * NUL, as writeHeader writes it. Returns false after throwing */
static bool checkDeclarativeResponse(const FunctionCallbackInfo<Value> &args, std::string_view in, std::string &out) {
    Isolate *isolate = args.GetIsolate();
    const char *error = "A declarative response must be the ArrayBuffer that uWS.DeclarativeResponse.end() gives.";
    size_t i = 0;
    bool ended = false;
    while (i < in.length() && !ended) {
        unsigned char op = in[i];
        if (op == 0 || op == 5) {
            /* END, WRITE: two bytes of length */
            uint16_t length;
            if (i + 3 > in.length() || (memcpy(&length, in.data() + i + 1, 2), i + 3 + length > in.length())) {
                break;
            }
            out.append(in.substr(i, 3 + length));
            i += 3 + length;
            ended = op == 0;
        } else if (op == 1) {
            /* WRITE_HEADER: name and value, a byte of length each */
            size_t nameLength = i + 1 < in.length() ? (unsigned char) in[i + 1] : in.length();
            size_t valueLength = i + 2 + nameLength < in.length() ? (unsigned char) in[i + 2 + nameLength] : in.length();
            if (i + 3 + nameLength + valueLength > in.length()) {
                break;
            }
            std::string_view name = in.substr(i + 2, nameLength), value = in.substr(i + 3 + nameLength, valueLength);
            if (!HttpResponseWrapper::isToken(name)) {
                error = "A header name of a declarative response must be a token (RFC 9110 5.1).";
                break;
            }
            out.append(in.substr(i, 3 + nameLength));
            out.append(HttpResponseWrapper::hasLineBreak(value) ? HttpResponseWrapper::withSpaces(value) : std::string(value));
            i += 3 + nameLength + valueLength;
        } else if (op == 2) {
            /* WRITE_BODY */
            out += in[i++];
        } else if (op == 3 || op == 4 || op == 6 || op == 7) {
            /* WRITE_QUERY_VALUE, WRITE_HEADER_VALUE, WRITE_PARAMETER_VALUE, WRITE_STATUS: a byte of length */
            size_t length = i + 1 < in.length() ? (unsigned char) in[i + 1] : in.length();
            if (i + 2 + length > in.length()) {
                break;
            }
            std::string_view status = in.substr(i + 2, length);
            if (op == 7 && (!HttpResponseWrapper::isStatus(status) || HttpResponseWrapper::hasLineBreak(status))) {
                error = "The status of a declarative response must begin with a code from 100 to 999, as \"200 OK\", on one line.";
                break;
            }
            out.append(in.substr(i, 2 + length));
            i += 2 + length;
        } else {
            break;
        }
    }
    if (!ended || i != in.length()) {
        args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, error, NewStringType::kNormal).ToLocalChecked())));
        return false;
    }
    return true;
}

/* This method wraps get, post and all http methods. A route may have another handler for the requests that ask for an
 * upgrade; with describesRequest the one for all others gets what the Express layer needs of each request, see handlerOf */
template <typename APP, typename F>
void uWS_App_get(F f, const FunctionCallbackInfo<Value> &args, Local<Value> upgradeHandler = Local<Value>(), bool describesRequest = false) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    if (routesLocked(args)) {
        return;
    }

    /* Pattern */
    NativeString pattern(args.GetIsolate(), args[0]);
    if (pattern.isInvalid(args)) {
        return;
    }

    /* If the handler is null */
    if (args[1]->IsNull()) {
        (app->*f)(std::string(pattern.getString()), nullptr);
        args.GetReturnValue().Set(args.This());
        return;
    }

    /* If the handler is String */
    if (args[1]->IsArrayBuffer()) {
        NativeString constantString(args.GetIsolate(), args[1]);
        if (constantString.isInvalid(args)) {
            return;
        }
        std::string checkedResponse;
        if (!checkDeclarativeResponse(args, constantString.getString(), checkedResponse)) {
            return;
        }

        (app->*f)(std::string(pattern.getString()), [response = std::move(checkedResponse)](auto *res, auto *req) {
            

            if constexpr (!std::is_same<APP, uWS::H3App>::value) {

                /* Parse the DeclarativeResponse */
                std::string_view remainingInstructions(response.data(), response.length());
                while (remainingInstructions.length()) {
                    switch(remainingInstructions[0]) {
                        case 0: {
                            /* opCode END */
                            uint16_t length;
                            memcpy(&length, remainingInstructions.data() + 1, 2);
                            remainingInstructions.remove_prefix(3); // Skip opCode and length bytes
                            
                            res->end(remainingInstructions.substr(0, length));
                            remainingInstructions.remove_prefix(length);
                        }
                        break;
                        case 1: {
                            /* opCode WRITE_HEADER */
                            uint8_t keyLength;
                            memcpy(&keyLength, remainingInstructions.data() + 1, 1);
                            remainingInstructions.remove_prefix(2); // Skip opCode and key length bytes
                            
                            std::string_view keyString(remainingInstructions.data(), keyLength);
                            remainingInstructions.remove_prefix(keyLength);

                            uint8_t valueLength;
                            memcpy(&valueLength, remainingInstructions.data(), 1);
                            remainingInstructions.remove_prefix(1); // Skip value length bytes
                            
                            std::string_view valueString(remainingInstructions.data(), valueLength);
                            remainingInstructions.remove_prefix(valueLength);

                            res->writeHeader(keyString, valueString);
                        }
                        break;
                        case 2: {
                            /* opCode WRITE_BODY */
                            remainingInstructions.remove_prefix(1); // Skip opCode
                            //res->writeBody();
                        }
                        break;
                        case 3: {
                            /* opCode WRITE_QUERY_VALUE */
                            uint8_t keyLength;
                            memcpy(&keyLength, remainingInstructions.data() + 1, 1);
                            remainingInstructions.remove_prefix(2); // Skip opCode and key length bytes
                            
                            std::string_view keyString(remainingInstructions.data(), keyLength);
                            remainingInstructions.remove_prefix(keyLength);

                            res->write(req->getQuery(keyString));
                        }
                        break;
                        case 4: {
                            /* opCode WRITE_HEADER_VALUE */
                            uint8_t keyLength;
                            memcpy(&keyLength, remainingInstructions.data() + 1, 1);
                            remainingInstructions.remove_prefix(2); // Skip opCode and key length bytes
                            
                            std::string_view keyString(remainingInstructions.data(), keyLength);
                            remainingInstructions.remove_prefix(keyLength);

                            res->write(req->getHeader(keyString));
                        }
                        break;
                        case 5: {
                            /* opCode WRITE */
                            uint16_t length;
                            memcpy(&length, remainingInstructions.data() + 1, 2);
                            remainingInstructions.remove_prefix(3); // Skip opCode and length bytes
                            
                            std::string_view valueString(remainingInstructions.data(), length);
                            remainingInstructions.remove_prefix(length);

                            res->write(valueString);
                        }
                        break;
                        case 6: {
                            /* opCode WRITE_PARAMETER_VALUE */
                            uint8_t keyLength;
                            memcpy(&keyLength, remainingInstructions.data() + 1, 1);
                            remainingInstructions.remove_prefix(2); // Skip opCode and key length bytes
                            
                            std::string_view keyString(remainingInstructions.data(), keyLength);
                            remainingInstructions.remove_prefix(keyLength);

                            res->write(req->getParameter(keyString));
                        }
                        break;
                        case 7: {
                            /* opCode WRITE_STATUS */
                            uint8_t statusLength;
                            memcpy(&statusLength, remainingInstructions.data() + 1, 1);
                            remainingInstructions.remove_prefix(2); // Skip opCode and status length bytes
                            
                            std::string_view statusString(remainingInstructions.data(), statusLength);
                            remainingInstructions.remove_prefix(statusLength);

                            res->writeStatus(statusString);
                        }
                        break;
                    }
                }

            }
            

        });

        args.GetReturnValue().Set(args.This());
        return;
    }

    /* Handler */
    Callback checkedCallback(args.GetIsolate(), args[1]);
    if (checkedCallback.isInvalid(args)) {
        return;
    }
    NoexceptPersistent<Function> cb = checkedCallback.getFunction();

    /* This function requires perContextData */
    PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();

    /* DESCRIBED: behind res, req and the connection, or undefined, the handler gets true for GET or getCaseSensitiveMethod(),
     * then getFullUrl(), isAncient() and getExpressHeaders(), and of a body that getDeclaredBody() knows its type, or
     * undefined, and its length: as arguments they cost a fraction of the calls that would ask for them */
    auto handlerOf = [perContextData]<bool DESCRIBED>(NoexceptPersistent<Function> &&cb, std::bool_constant<DESCRIBED>) {
        return [cb = std::move(cb), perContextData](auto *res, auto *req) {
            Isolate *isolate = perContextData->isolate;
            HandleScope hs(isolate);

            auto [resObject, reqObject, handedOver] = getResReqObjects<APP>(perContextData, isolate, res, req);

            Local<Value> argv[DESCRIBED ? 9 : 3] = {resObject, reqObject};
            int argc = 2;
            if constexpr (!std::is_same<APP, uWS::H3App>::value) {
                HttpConnectionWrapper::Data *connectionData = HttpConnectionWrapper::getData(res);
                if (connectionData && !connectionData->connection.IsEmpty()) {
                    argv[argc++] = connectionData->connection.Get(isolate);
                }
            }
            if constexpr (DESCRIBED) {
                if (argc == 2) {
                    argv[argc++] = Undefined(isolate);
                }
                std::string_view method = req->getCaseSensitiveMethod();
                if (method == "GET") {
                    argv[argc++] = True(isolate);
                } else {
                    argv[argc++] = String::NewFromOneByte(isolate, (const uint8_t *) method.data(), NewStringType::kInternalized, (int) method.length()).ToLocalChecked();
                }
                argv[argc++] = HttpRequestWrapper::newUtf8String(isolate, req->getFullUrl());
                argv[argc++] = Boolean::New(isolate, req->isAncient());
                bool declaresBody;
                argv[argc++] = getRepeatedHeaders(perContextData, isolate, req, &declaresBody);
                if (declaresBody) {
                    HttpRequestWrapper::DeclaredBody body = HttpRequestWrapper::getDeclaredBody(req);
                    if (body.length >= 0) {
                        if (body.type.data()) {
                            argv[argc++] = String::NewFromOneByte(isolate, (const uint8_t *) body.type.data(), NewStringType::kInternalized, (int) body.type.length()).ToLocalChecked();
                        } else {
                            argv[argc++] = Undefined(isolate);
                        }
                        argv[argc++] = Number::New(isolate, body.length);
                    }
                }
                if (!declaresBody && !handedOver && req->isFollowed()) {
                    callFollowedHandler(perContextData, isolate, res, resObject, cb.Get(isolate), argc, argv);
                } else {
                    callRouteHandler(perContextData, isolate, cb.Get(isolate), argc, argv, handedOver);
                }
            } else {
                callRouteHandler(perContextData, isolate, cb.Get(isolate), argc, argv, handedOver);
            }

            /* Properly invalidate req */
            //reqObject->SetAlignedPointerInInternalField(0, nullptr);
            setInternalPointer(reqObject, nullptr);

            keepIfYielded<APP>(perContextData, isolate, res, req, resObject, reqObject);

            /* µWS itself will terminate if not responded and not attached
             * onAborted handler, so we can assume it's done */
        };
    };

    if constexpr (!std::is_same<APP, uWS::H3App>::value) {
        if (!upgradeHandler.IsEmpty() && !upgradeHandler->IsUndefined()) {
            Callback checkedUpgradeCallback(args.GetIsolate(), upgradeHandler);
            if (checkedUpgradeCallback.isInvalid(args)) {
                return;
            }
            auto routeTo = [&](auto &&requestHandler) {
                (app->*f)(std::string(pattern.getString()), [handler = std::move(requestHandler), upgradeHandler = handlerOf(checkedUpgradeCallback.getFunction(), std::false_type())](auto *res, auto *req) {
                    if (req->isUpgrade()) [[unlikely]] {
                        upgradeHandler(res, req);
                    } else {
                        handler(res, req);
                    }
                });
            };
            if (describesRequest) {
                routeTo(handlerOf(std::move(cb), std::true_type()));
            } else {
                routeTo(handlerOf(std::move(cb), std::false_type()));
            }
            args.GetReturnValue().Set(args.This());
            return;
        }
    }

    (app->*f)(std::string(pattern.getString()), handlerOf(std::move(cb), std::false_type()));

    args.GetReturnValue().Set(args.This());
}

/* The listen sockets that JavaScript has, by a number given to each instead of their address: one that is closed,
 * by us_listen_socket_close or by app.close(), is taken out, so that its number does nothing once the socket is
 * freed, also when another socket gets its memory then */
struct ListenSockets {
    struct Open {
        us_listen_socket_t *socket;
        void *app;
    };
    std::unordered_map<uintptr_t, Open> open;
    uintptr_t last = 0;

    static ListenSockets &ofThread() {
        static thread_local ListenSockets listenSockets;
        return listenSockets;
    }

    Local<Value> add(Isolate *isolate, us_listen_socket_t *socket, void *app) {
        open[++last] = {socket, app};
        return External::New(isolate, (void *) last);
    }

    /* The socket of a value from add, or nullptr when it is closed */
    us_listen_socket_t *find(Local<Value> value) {
        auto it = open.find((uintptr_t) Local<External>::Cast(value)->Value());
        return it == open.end() ? nullptr : it->second.socket;
    }

    void remove(Local<Value> value) {
        open.erase((uintptr_t) Local<External>::Cast(value)->Value());
    }

    void removeOf(void *app) {
        for (auto it = open.begin(); it != open.end(); ) {
            it = it->second.app == app ? open.erase(it) : std::next(it);
        }
    }
};

template <typename APP>
void uWS_App_close(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    app->close();
    ListenSockets::ofThread().removeOf(app);
    args.GetReturnValue().Set(args.This());
}

/* The HTTP connections of an app: how many there are, after closing none, the idle ones or all of them. With a port
 * only those accepted on it. WebSockets are in contexts of their own, and stay. A connection whose TLS handshake waits
 * for its turn is in a queue of the loop, not in the list of its context: it counts, and goes with all of them, but
 * it is not idle, as no request of it was served yet. With true as second argument, which the layer of src/express gives,
 * those that have sent nothing yet are closed in place of the idle ones */
enum Closing { CLOSE_NONE, CLOSE_IDLE, CLOSE_ALL };

template <typename APP, Closing CLOSING>
void uWS_App_connections(const FunctionCallbackInfo<Value> &args) {
    constexpr int SSL = std::is_same<APP, uWS::SSLApp>::value;
    APP *app = (APP *) getInternalPointer(args.This());

    int port = 0;
    if (!args[0]->IsUndefined() && !args[0]->Int32Value(args.GetIsolate()->GetCurrentContext()).To(&port)) {
        return;
    }
    auto counts = [onlyPort = !args[0]->IsUndefined(), port](us_socket_t *s) {
        return !onlyPort || us_socket_local_port(SSL, s) == port;
    };

    bool onlyUnused = args[1]->IsTrue();

    us_socket_context_t *context = app->getHttpContext();
    /* before isIdle() is asked: what waits to be sent keeps a connection from being idle */
    if constexpr (CLOSING != CLOSE_NONE) {
        uWS::AsyncSocket<SSL>::sendCorkedAgain(context);
    }
    int left = 0;
    if constexpr (CLOSING == CLOSE_ALL) {
        /* What closing one calls may close or upgrade any other: uSockets moves context->iterator on when the socket it
         * is at leaves the list. The sweep for timeouts goes by it too, and begins again when it is what called */
        bool isSweeping = context->iterator;
        context->iterator = context->head_sockets;
        while (us_socket_t *s = context->iterator) {
            if (counts(s)) {
                /* It sends what is done, where a handler of the socket itself closes all */
                ((uWS::HttpResponse<SSL> *) s)->close();
            } else {
                context->iterator = s->next;
            }
        }
        context->iterator = isSweeping ? context->head_sockets : nullptr;
        /* Those in the queue, from its beginning after each: what closing one calls may close any other */
        for (us_socket_t *s = context->loop->data.low_prio_head; s; ) {
            if (s->context == context && counts(s)) {
                us_socket_close(SSL, s, 0, nullptr);
                s = context->loop->data.low_prio_head;
            } else {
                s = s->next;
            }
        }
    } else {
        std::vector<us_socket_t *> idle;
        for (us_socket_t *s = context->head_sockets; s; s = s->next) {
            if (!counts(s)) {
                continue;
            }
            auto *data = (uWS::HttpResponseData<SSL> *) us_socket_ext(SSL, s);
            if (CLOSING == CLOSE_IDLE && (onlyUnused ? !data->bytesRead : data->isIdle())) {
                idle.push_back(s);
            } else {
                left++;
            }
        }
        for (us_socket_t *s = context->loop->data.low_prio_head; s; s = s->next) {
            if (s->context == context && counts(s)) {
                left++;
            }
        }
        /* One closed meanwhile keeps its memory until the loop goes on, and an idle one cannot be upgraded */
        for (us_socket_t *s : idle) {
            if (!us_socket_is_closed(SSL, s)) {
                us_socket_close(SSL, s, 0, nullptr);
            }
        }
    }
    args.GetReturnValue().Set(left);
}

template <typename APP>
void uWS_App_listen_unix(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    /* Require at least two arguments */
    if (missingArguments(2, args) || notAFunction(args, 0)) {
        return;
    }

    /* integer options is first (not implemented) */

    /* Callback is first */
    auto cb = [&args, isolate, app](auto *token) {
        /* Return a false boolean if listen failed */
        Local<Value> argv[] = {token ? ListenSockets::ofThread().add(isolate, token, app) : Local<Value>::Cast(Boolean::New(isolate, false))};
        /* Immediate call cannot be CallJS */
        Local<Function>::Cast(args[0])->Call(isolate->GetCurrentContext(), isolate->GetCurrentContext()->Global(), 1, argv).IsEmpty();
    };

    /* Path is last */
    std::string path;
    NativeString h(isolate, args[args.Length() - 1]);
    if (h.isInvalid(args)) {
        return;
    }
    path = h.getString();

    /* uSockets copies the path without looking at its length */
    if (path.length() >= sizeof(sockaddr_un::sun_path)) {
        cb((us_listen_socket_t *) nullptr);
    } else {
        app->listen(std::move(cb), path);
    }

    args.GetReturnValue().Set(args.This());
}

/* listen_fd(fd, backlog): the app accepts the connections of a socket that is bound already, on a duplicate of its
 * descriptor. Returns the listen socket, or the negated errno, as libuv has its errors. uSockets listens only
 * where it has bound itself: what us_socket_context_listen does after that is done here */
template <typename APP>
void uWS_App_listen_fd(const FunctionCallbackInfo<Value> &args) {
    constexpr int SSL = std::is_same<APP, uWS::SSLApp>::value;
    APP *app = (APP *) getInternalPointer(args.This());

    Isolate *isolate = args.GetIsolate();
    int32_t fd, backlog;
    if (!args[0]->Int32Value(isolate->GetCurrentContext()).To(&fd) || !args[1]->Int32Value(isolate->GetCurrentContext()).To(&backlog)) {
        return;
    }

#ifdef _WIN32
    args.GetReturnValue().Set(UV_ENOTSUP);
#else
    fd = fcntl(fd, F_DUPFD_CLOEXEC, 0);
    if (fd < 0 || listen(fd, backlog)) {
        args.GetReturnValue().Set(-errno);
        if (fd >= 0) {
            close(fd);
        }
        return;
    }

    us_socket_context_t *context = app->getHttpContext();
    us_listen_socket_t *listenSocket = (us_listen_socket_t *) us_create_poll(context->loop, 0, sizeof(us_listen_socket_t) - sizeof(us_poll_t));
    us_poll_init((us_poll_t *) listenSocket, fd, POLL_TYPE_SEMI_SOCKET);
    if (int error = us_poll_start((us_poll_t *) listenSocket, context->loop, LIBUS_SOCKET_READABLE)) {
        args.GetReturnValue().Set(error);
        close(fd);
        us_poll_free((us_poll_t *) listenSocket, context->loop);
        return;
    }

    listenSocket->s.timeout = 255;
    listenSocket->s.long_timeout = 255;
    listenSocket->s.low_prio_state = 0;
    us_internal_socket_context_link_listen_socket(context, listenSocket);

    /* What an accepted socket has behind its us_socket_t: the fields of TLS, if any, then the ones of HttpContext */
    size_t tls = (char *) us_socket_ext(SSL, &listenSocket->s) - (char *) us_socket_ext(0, &listenSocket->s);
    listenSocket->socket_ext_size = (unsigned int) (tls + sizeof(uWS::HttpResponseData<SSL>));

    args.GetReturnValue().Set(ListenSockets::ofThread().add(isolate, listenSocket, app));
#endif
}

template <typename APP>
void uWS_App_listen(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    /* Require at least two arguments */
    if (missingArguments(2, args) || notAFunction(args, args.Length() - 1)) {
        return;
    }

    /* Callback is last */
    auto cb = [&args, isolate, app](auto *token) {
        /* Return a false boolean if listen failed */
        Local<Value> argv[] = {token ? ListenSockets::ofThread().add(isolate, token, app) : Local<Value>::Cast(Boolean::New(isolate, false))};
        /* Immediate call cannot be CallJS */
        Local<Function>::Cast(args[args.Length() - 1])->Call(isolate->GetCurrentContext(), isolate->GetCurrentContext()->Global(), 1, argv).IsEmpty();
    };

    /* Host is first, if present (an empty host still takes that slot) */
    std::string host;
    int firstNumber = 0;
    if (!args[0]->IsNumber()) {
        NativeString h(isolate, args[0]);
        if (h.isInvalid(args)) {
            return;
        }
        host = h.getString();
        firstNumber = 1;
    }

    /* Port, options are in the middle, if present */
    std::vector<int> numbers;
    for (int i = firstNumber; i < args.Length() - 1; i++) {
        uint32_t number;
        if (!args[i]->Uint32Value(args.GetIsolate()->GetCurrentContext()).To(&number)) {
            return;
        }
        numbers.push_back(number);
    }

    /* We only use the most complete overload */
    app->listen(host, numbers.size() ? numbers[0] : 0,
                numbers.size() > 1 ? numbers[1] : 0, std::move(cb));

    args.GetReturnValue().Set(args.This());
}

/* filter(handler, wants): the layer of src/express gives a second function, asked with the count alone, and handler is only
 * called when it returns true. That costs a fraction of a call of handler. wants is called without MakeCallback, which runs
 * what is queued with process.nextTick and promises: it must queue nothing. That handler does not keep res, so nothing is
 * kept of it for the connection */
template <typename APP>
void uWS_App_filter(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    /* Handler */
    Callback checkedCallback(args.GetIsolate(), args[0]);
    if (checkedCallback.isInvalid(args)) {
        return;
    }
    NoexceptPersistent<Function> cb = checkedCallback.getFunction();

    NoexceptPersistent<Function> wants;
    if (!args[1]->IsUndefined()) {
        Callback checkedWants(args.GetIsolate(), args[1]);
        if (checkedWants.isInvalid(args)) {
            return;
        }
        wants = checkedWants.getFunction();
    }

    /* This function requires perContextData */
    PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();

    app->filter([cb = std::move(cb), wants = std::move(wants), perContextData](auto *res, int count) {
        Isolate *isolate = perContextData->isolate;
        HandleScope hs(isolate);

        if (!wants.IsEmpty()) {
            Local<Value> countValue = Integer::New(isolate, count), wanted;
            if (!wants.Get(isolate)->Call(isolate->GetCurrentContext(), Undefined(isolate), 1, &countValue).ToLocal(&wanted) || !wanted->IsTrue()) {
                return;
            }
        }

        /* A connection that opens may be closed already, by the filter before this one */
        auto isOpen = [res]() {
            return !us_socket_is_closed(getAppTypeIndex<APP>(), (us_socket_t *) res);
        };
        Local<Object> resObject = perContextData->resTemplate[getAppTypeIndex<APP>()].Get(isolate)->Clone();
        setInternalPointer(resObject, isOpen() ? res : nullptr);
        setInternalPointer(resObject, isOpen() ? nullptr : res, HttpConnectionWrapper::RES_CONNECTION);

        Local<Value> argv[] = {resObject, Local<Value>::Cast(Integer::New(isolate, count))};
        CallJS(isolate, cb.Get(isolate), 2, argv);

        /* From here on requests may come, and their responses have an object of their own */
        bool stays = wants.IsEmpty() && getInternalPointer(resObject) && isOpen();
        setInternalPointer(resObject, nullptr);
        setInternalPointer(resObject, stays ? res : nullptr, HttpConnectionWrapper::RES_CONNECTION);
        if (stays) {
            HttpConnectionWrapper::makeData(isolate, res)->filterResponses.emplace_back(isolate, resObject);
        }
    });

    args.GetReturnValue().Set(args.This());
}

/* Whether the handlers get the requests that expect something other than 100-continue. Returns this */
template <typename APP>
void uWS_App_leaveExpectations(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());

    app->leaveExpectations(args[0]->BooleanValue(args.GetIsolate()));

    args.GetReturnValue().Set(args.This());
}

/* Takes uWS::HttpTimeouts as an object: whole seconds, and the value of Keep-Alive. Returns this */
template <typename APP>
void uWS_App_setTimeouts(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());

    Isolate *isolate = args.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    if (!args[0]->IsObject()) {
        args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "uWS.App.setTimeouts: an object is expected.", NewStringType::kNormal).ToLocalChecked())));
        return;
    }
    Local<Object> object = args[0].As<Object>();

    uWS::HttpTimeouts timeouts;
    Local<Value> value;
    for (auto [name, seconds] : {std::pair("open", &timeouts.open), std::pair("idle", &timeouts.idle), std::pair("stall", &timeouts.stall), std::pair("head", &timeouts.head), std::pair("request", &timeouts.request)}) {
        if (!object->Get(context, String::NewFromUtf8(isolate, name, NewStringType::kInternalized).ToLocalChecked()).ToLocal(&value)) {
            return;
        }
        if (value->IsUndefined()) {
            continue;
        }
        if (!value->IsInt32() || value.As<Int32>()->Value() < 0) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::RangeError(String::NewFromUtf8(isolate, (std::string("uWS.App.setTimeouts: ") + name + " must be a whole number of seconds, from 0 to 2^31 - 1.").c_str(), NewStringType::kNormal).ToLocalChecked())));
            return;
        }
        *seconds = (unsigned int) value.As<Int32>()->Value();
    }
    if (!object->Get(context, String::NewFromUtf8(isolate, "keepAlive", NewStringType::kInternalized).ToLocalChecked()).ToLocal(&value)) {
        return;
    }
    if (!value->IsUndefined()) {
        NativeString keepAlive(isolate, value);
        if (keepAlive.isInvalid(args)) {
            return;
        }
        if (HttpResponseWrapper::hasLineBreak(keepAlive.getString())) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "uWS.App.setTimeouts: keepAlive must not have a line break.", NewStringType::kNormal).ToLocalChecked())));
            return;
        }
        timeouts.keepAlive = std::string(keepAlive.getString());
    }
    app->setTimeouts(std::move(timeouts));

    args.GetReturnValue().Set(args.This());
}

template <typename APP>
void uWS_App_domain(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    /* serverName */
    if (missingArguments(1, args)) {
        return;
    }

    NativeString serverName(isolate, args[0]);
    if (serverName.isInvalid(args)) {
        return;
    }

    app->domain(std::string(serverName.getString()));

    args.GetReturnValue().Set(args.This());
}

template <typename APP>
void uWS_App_publish(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    /* topic, message [isBinary, compress] */
    if (missingArguments(2, args)) {
        return;
    }

    NativeString topic(isolate, args[0]);
    if (topic.isInvalid(args)) {
        return;
    }

    NativeString message(isolate, args[1]);
    if (message.isInvalid(args)) {
        return;
    }

    bool ok = app->publish(topic.getString(), message.getString(), args[2]->BooleanValue(isolate) ? uWS::OpCode::BINARY : uWS::OpCode::TEXT, args[3]->BooleanValue(isolate));

    args.GetReturnValue().Set(ok);
}

template <typename APP>
void uWS_App_numSubscribers(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    /* topic */
    if (missingArguments(1, args)) {
        return;
    }

    NativeString topic(isolate, args[0]);
    if (topic.isInvalid(args)) {
        return;
    }

    args.GetReturnValue().Set((uint32_t) app->numSubscribers(topic.getString()));
}

/* This one modified per-thread static strings temporarily */
std::pair<uWS::SocketContextOptions, bool> readOptionsObject(const FunctionCallbackInfo<Value> &args, int index) {
    Isolate *isolate = args.GetIsolate();
    /* Read the options object if any */
    uWS::SocketContextOptions options = {};
    thread_local std::string keyFileName, certFileName, passphrase, dhParamsFileName, caFileName, sslCiphers;
    if (args.Length() > index && !args[index]->IsUndefined() && !args[index]->IsNull()) {

        if (!args[index]->IsObject()) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, "Options must be an object.", NewStringType::kNormal).ToLocalChecked())));
            return {};
        }

        Local<Object> optionsObject = Local<Object>::Cast(args[index]);
        /* An option whose getter throws makes the call throw that */
        Local<Value> value;

        /* Key file name */
        if (!optionsObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "key_file_name", NewStringType::kNormal).ToLocalChecked()).ToLocal(&value)) {
            return {};
        }
        NativeString keyFileNameValue(isolate, value);
        if (keyFileNameValue.isInvalid(args)) {
            return {};
        }
        if (keyFileNameValue.getString().length()) {
            keyFileName = keyFileNameValue.getString();
            options.key_file_name = keyFileName.c_str();
        }

        /* Cert file name */
        if (!optionsObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "cert_file_name", NewStringType::kNormal).ToLocalChecked()).ToLocal(&value)) {
            return {};
        }
        NativeString certFileNameValue(isolate, value);
        if (certFileNameValue.isInvalid(args)) {
            return {};
        }
        if (certFileNameValue.getString().length()) {
            certFileName = certFileNameValue.getString();
            options.cert_file_name = certFileName.c_str();
        }

        /* Passphrase */
        if (!optionsObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "passphrase", NewStringType::kNormal).ToLocalChecked()).ToLocal(&value)) {
            return {};
        }
        NativeString passphraseValue(isolate, value);
        if (passphraseValue.isInvalid(args)) {
            return {};
        }
        if (passphraseValue.getString().length()) {
            passphrase = passphraseValue.getString();
            options.passphrase = passphrase.c_str();
        }

        /* DH params file name */
        if (!optionsObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "dh_params_file_name", NewStringType::kNormal).ToLocalChecked()).ToLocal(&value)) {
            return {};
        }
        NativeString dhParamsFileNameValue(isolate, value);
        if (dhParamsFileNameValue.isInvalid(args)) {
            return {};
        }
        if (dhParamsFileNameValue.getString().length()) {
            dhParamsFileName = dhParamsFileNameValue.getString();
            options.dh_params_file_name = dhParamsFileName.c_str();
        }

        /* CA file name */
        if (!optionsObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "ca_file_name", NewStringType::kNormal).ToLocalChecked()).ToLocal(&value)) {
            return {};
        }
        NativeString caFileNameValue(isolate, value);
        if (caFileNameValue.isInvalid(args)) {
            return {};
        }
        if (caFileNameValue.getString().length()) {
            caFileName = caFileNameValue.getString();
            options.ca_file_name = caFileName.c_str();
        }

        /* ssl_prefer_low_memory_usage */
        if (!optionsObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "ssl_prefer_low_memory_usage", NewStringType::kNormal).ToLocalChecked()).ToLocal(&value)) {
            return {};
        }
        options.ssl_prefer_low_memory_usage = value->BooleanValue(isolate);

        /* ssl_ciphers */
        if (!optionsObject->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "ssl_ciphers", NewStringType::kNormal).ToLocalChecked()).ToLocal(&value)) {
            return {};
        }
        NativeString sslCiphersValue(isolate, value);
        if (sslCiphersValue.isInvalid(args)) {
            return {};
        }
        if (sslCiphersValue.getString().length()) {
            sslCiphers = sslCiphersValue.getString();
            options.ssl_ciphers = sslCiphers.c_str();
        }
    }

    return {options, true};
}

/* adoptSocket(fd, ip, duplicate): the app serves the connection of the descriptor, which is its own from then on, or with
 * duplicate stays the caller's, to close. ip is the address of the client in binary; without it the socket is asked */
template <typename APP>
void uWS_App_adoptSocket(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    int32_t fd;
    if (!args[0]->Int32Value(isolate->GetCurrentContext()).To(&fd)) {
        return;
    }
    /* The event loop ends the process on what it cannot poll: only a connected stream socket is taken */
#ifdef _WIN32
    /* a SOCKET, as uSockets takes it there; getsockopt says WSAENOTSOCK of anything else */
    SOCKET handle = (SOCKET) (intptr_t) fd;
    typedef int optionLength;
#else
    int handle = fd;
    typedef socklen_t optionLength;
#endif
    int type = 0, listening = 0;
    optionLength length = sizeof(type);
    /* macOS has no SO_ACCEPTCONN for getsockopt: there a socket that listens is one without a peer */
    auto isListening = [handle, &listening, &length]() {
        length = sizeof(listening);
        if (!getsockopt(handle, SOL_SOCKET, SO_ACCEPTCONN, (char *) &listening, &length)) {
            return listening != 0;
        }
        sockaddr_storage peer;
        optionLength peerLength = sizeof(peer);
        return getpeername(handle, (sockaddr *) &peer, &peerLength) != 0;
    };
    if (fd < 0 || getsockopt(handle, SOL_SOCKET, SO_TYPE, (char *) &type, &length) || type != SOCK_STREAM || isListening()) {
        args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "uWS.App.adoptSocket: the descriptor must be of a connected stream socket.", NewStringType::kNormal).ToLocalChecked())));
        return;
    }

    NativeString ip(isolate, args[1]);
    if (ip.isInvalid(args)) {
        return;
    }

#ifndef _WIN32
    if (args[2]->BooleanValue(isolate) && (fd = fcntl(fd, F_DUPFD_CLOEXEC, 0)) < 0) {
        args.GetReturnValue().Set(false);
        return;
    }
#endif

    bsd_addr_t remote;
    std::string_view address = ip.getString();
    if (!address.length() && !bsd_remote_addr(fd, &remote)) {
        address = {bsd_addr_get_ip(&remote), (size_t) bsd_addr_get_ip_length(&remote)};
    }

    app->adoptSocket(fd, address);

    args.GetReturnValue().Set(args.This());
}

/* The apps of all threads: a descriptor is the pointer of an app, handed to another thread as a number, and is
 * taken back only while it is one of an app of the same kind that exists */
static std::mutex appsMutex;
static std::unordered_set<void *> liveApps[2];

/* The app of the descriptor in args[0], or nullptr after throwing */
template <typename APP>
static APP *appOfDescriptor(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    double descriptor;
    if (!args[0]->NumberValue(isolate->GetCurrentContext()).To(&descriptor)) {
        return nullptr;
    }
    APP *receivingApp;
    memcpy(&receivingApp, &descriptor, sizeof(receivingApp));
    std::lock_guard<std::mutex> lock(appsMutex);
    if (!liveApps[std::is_same<APP, uWS::SSLApp>::value].count(receivingApp)) {
        args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "The descriptor must be one getDescriptor gave of an app of the same kind.", NewStringType::kNormal).ToLocalChecked())));
        return nullptr;
    }
    return receivingApp;
}

template <typename APP>
void uWS_App_removeChildApp(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    APP *receivingApp = appOfDescriptor<APP>(args);
    if (!receivingApp) {
        return;
    }

    app->removeChildApp(receivingApp);

    args.GetReturnValue().Set(args.This());
}

template <typename APP>
void uWS_App_addChildApp(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    APP *receivingApp = appOfDescriptor<APP>(args);
    if (!receivingApp) {
        return;
    }

    /* Todo: check the class type of args[0] must match class type of args.This() */
    //if (args[0])

    //std::cout << "addChildApp: " << receivingApp << std::endl;

    app->addChildApp(receivingApp);

    args.GetReturnValue().Set(args.This());
}

template <typename APP>
void uWS_App_getDescriptor(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();

    static_assert(sizeof(double) >= sizeof(app));

    //static thread_local std::unordered_set<NoexceptPersistent<Object>> persistentApps;

    NoexceptPersistent<Object> *persistentApp = new NoexceptPersistent<Object>;
    persistentApp->Reset(args.GetIsolate(), args.This());

    //persistentApps.emplace(persistentApp);

    double descriptor = 0;
    memcpy(&descriptor, &app, sizeof(app));

    //std::cout << "getDescriptor: " << app << std::endl;

    //std::cout << "Loop: " << app->getLoop() << std::endl;

    args.GetReturnValue().Set(descriptor);
}

template <typename APP>
void uWS_App_addServerName(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();
    NativeString hostnamePatternValue(isolate, args[0]);
    if (hostnamePatternValue.isInvalid(args)) {
        return;
    }
    std::string hostnamePattern;
    if (hostnamePatternValue.getString().length()) {
        hostnamePattern = hostnamePatternValue.getString();
    }

    auto [options, valid] = readOptionsObject(args, 1);
    if (!valid) {
        return;
    }

    app->addServerName(hostnamePattern.c_str(), options);

    args.GetReturnValue().Set(args.This());
}

template <typename APP>
void uWS_App_removeServerName(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

    Isolate *isolate = args.GetIsolate();
    NativeString hostnamePatternValue(isolate, args[0]);
    if (hostnamePatternValue.isInvalid(args)) {
        return;
    }
    std::string hostnamePattern;
    if (hostnamePatternValue.getString().length()) {
        hostnamePattern = hostnamePatternValue.getString();
    }

    /* The router stays for the connections made under the name, and so do the handlers use() keeps for it */
    app->removeServerName(hostnamePattern.c_str());

    args.GetReturnValue().Set(args.This());
}

template <typename APP>
void uWS_App_missingServerName(const FunctionCallbackInfo<Value> &args) {
    APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);
    Isolate *isolate = args.GetIsolate();

    if (notAFunction(args, 0)) {
        return;
    }
    NoexceptPersistent<Function> missingPf;
    missingPf.Reset(args.GetIsolate(), Local<Function>::Cast(args[0]));

    app->missingServerName([missingPf = std::move(missingPf), isolate](const char *hostname) {
        /* We hand a JavaScript string here */
        HandleScope hs(isolate);
        Local<Function> missingLf = Local<Function>::New(isolate, missingPf);
        Local<Value> argv[1] = {String::NewFromUtf8(isolate, hostname, NewStringType::kNormal).ToLocalChecked()};
        CallJS(isolate, missingLf, 1, argv);
    });

    args.GetReturnValue().Set(args.This());
}

/* The objects that those the handlers of this kind of app get are clones of. Most programs have apps of one kind: those of
 * the others would be some 100 kB of the JavaScript heap in each thread */
template <typename APP>
static void makeTemplates(PerContextData *perContextData, Local<External> externalPerContextData) {
    static constexpr int TYPE = getAppTypeIndex<APP>();
    if (!perContextData->reqTemplate[TYPE].IsEmpty()) {
        return;
    }
    Isolate *isolate = perContextData->isolate;
    perContextData->reqTemplate[TYPE].Reset(isolate, HttpRequestWrapper::init<TYPE>(isolate, externalPerContextData, perContextData->headerObjects.Get(isolate)));
    perContextData->resTemplate[TYPE].Reset(isolate, HttpResponseWrapper::init<TYPE>(isolate, externalPerContextData));
    if constexpr (TYPE != 2) {
        perContextData->bodyTemplate[TYPE].Reset(isolate, HttpRequestWrapper::initBody<TYPE>(isolate));
        perContextData->wsTemplate[TYPE].Reset(isolate, WebSocketWrapper::init<TYPE>(isolate));
        perContextData->connectionTemplate[TYPE].Reset(isolate, HttpConnectionWrapper::init<TYPE == 1>(isolate));
    }
    if constexpr (TYPE == 0) {
        /* of a route with a cache, which only this kind of app has */
        perContextData->resTemplate[3].Reset(isolate, HttpResponseWrapper::init<3>(isolate, externalPerContextData));
    }
    if constexpr (TYPE == 1) {
        perContextData->rawTemplate[1].Reset(isolate, RawSocketWrapper::init<true>(isolate));
    }
}

template <typename APP>
void uWS_App(const FunctionCallbackInfo<Value> &args) {

    Isolate *isolate = args.GetIsolate();
    Local<FunctionTemplate> appTemplate = FunctionTemplate::New(isolate);
    appTemplate->SetClassName(String::NewFromUtf8(isolate, std::is_same<APP, uWS::SSLApp>::value ? "uWS.SSLApp" : "uWS.App", NewStringType::kNormal).ToLocalChecked());

    auto [options, valid] = readOptionsObject(args, 0);
    if (!valid) {
        return;
    }

    APP *app;

    if constexpr (!std::is_same<APP, uWS::H3App>::value) {

        /* uSockets copies strings here */
        app = new APP(options);

        /* Throw if we failed to construct the app */
        if (app->constructorFailed()) {
            delete app;
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, "App construction failed", NewStringType::kNormal).ToLocalChecked())));
            return;
        }

        app->raw(RawSocketWrapper::behavior<std::is_same<APP, uWS::SSLApp>::value>(isolate));

        /* The first of the filters */
        app->filter([](auto *res, int count) {
            if (count < 0) {
                HttpConnectionWrapper::close(res);
            }
        });

    } else {

        appTemplate->SetClassName(String::NewFromUtf8(isolate, "uWS.H3App", NewStringType::kNormal).ToLocalChecked());

        app = new APP(options);
    }

    makeTemplates<APP>((PerContextData *) args.Data().As<External>()->Value(), args.Data().As<External>());

    appTemplate->InstanceTemplate()->SetInternalFieldCount(1);
    /* Called on what is not this app (a method taken off its object), a method throws a TypeError */
    Local<Signature> signature = Signature::New(isolate, appTemplate);


    /* All the http methods */
    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "get", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        
        /* Is this non-SSL? */
        if constexpr (std::is_same<APP, uWS::App>::value) {

            /* Did we get 3 arguments (cached registry)? */
            if (args.Length() == 3) {


                /* Grab the cache arguments */
                v8::Isolate* isolate = args.GetIsolate();
                v8::Local<v8::Context> context = isolate->GetCurrentContext();

                // 1. Ensure args[2] is an Object
                if (!args[2]->IsObject()) {
                    isolate->ThrowException(v8::Exception::TypeError(
                        v8::String::NewFromUtf8(isolate, "Cache options must be an object").ToLocalChecked()));
                    return;
                }

                v8::Local<v8::Object> optionsObj = args[2].template As<v8::Object>();

                // 2. Create V8 strings for the property names
                v8::Local<v8::String> lowerKey = v8::String::NewFromUtf8(isolate, "lowerExpiry").ToLocalChecked();
                v8::Local<v8::String> upperKey = v8::String::NewFromUtf8(isolate, "upperExpiry").ToLocalChecked();

                // 3. Extract properties safely with defaults if missing
                v8::Local<v8::Value> lowerVal;
                v8::Local<v8::Value> upperVal;

                unsigned int lowerExpiry = 0;
                unsigned int upperExpiry = 0;

                /* A getter that throws makes this throw, with nothing added */
                if (!optionsObj->Get(context, lowerKey).ToLocal(&lowerVal) || !optionsObj->Get(context, upperKey).ToLocal(&upperVal)) {
                    return;
                }

                if (lowerVal->IsNumber()) {
                    lowerExpiry = lowerVal->Uint32Value(context).ToChecked();
                }

                if (upperVal->IsNumber()) {
                    upperExpiry = upperVal->Uint32Value(context).ToChecked();
                }


                APP *app = (APP *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);

                if (routesLocked(args)) {
                    return;
                }

                /* Pattern */
                NativeString pattern(args.GetIsolate(), args[0]);
                if (pattern.isInvalid(args)) {
                    return;
                }

                /* Handler */
                Callback checkedCallback(args.GetIsolate(), args[1]);
                if (checkedCallback.isInvalid(args)) {
                    return;
                }
                NoexceptPersistent<Function> cb = checkedCallback.getFunction();

                /* This function requires perContextData */
                PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();

                app->get(std::string(pattern.getString()), [cb = std::move(cb), perContextData](auto *res, auto *req) {
                    Isolate *isolate = perContextData->isolate;
                    HandleScope hs(isolate);

                    /* The res of a cached route is of another class: it takes no objects over */
                    if (perContextData->yielded.res) {
                        dropYielded(perContextData, isolate);
                    }

                    // this needs to be cachedresponse wrapper (for both cached tcp and cached SSL?)
                    Local<Object> resObject = perContextData->resTemplate[/*getAppTypeIndex<APP>()*/3].Get(isolate)->Clone();
                    //resObject->SetAlignedPointerInInternalField(0, res);
                    setInternalPointer(resObject, res);
                    /* Its req.onData() has no response to get a body from */
                    perContextData->resTemplatePointer[getAppTypeIndex<APP>()] = nullptr;

                    Local<Object> reqObject = perContextData->reqTemplate[getAppTypeIndex<APP>()].Get(isolate)->Clone();
                    //reqObject->SetAlignedPointerInInternalField(0, req);
                    setInternalPointer(reqObject, req);

                    Local<Value> argv[] = {resObject, reqObject};
                    CallJS(isolate, cb.Get(isolate), 2, argv);

                    /* Properly invalidate req */
                    //reqObject->SetAlignedPointerInInternalField(0, nullptr);
                    setInternalPointer(reqObject, nullptr);

                    /* µWS itself will terminate if not responded and not attached
                    * onAborted handler, so we can assume it's done */
                }, {
                    .lowerExpiry = lowerExpiry,
                    .upperExpiry = upperExpiry
                });

                args.GetReturnValue().Set(args.This());


            } else {
                /* This is non-SSL but not using cache */
                //uWS_App_get<APP>(&uWS::TemplatedApp<false>::get, args);

                uWS_App_get<APP>(static_cast<APP && (APP::*)(std::string, uWS::MoveOnlyFunction<void(uWS::HttpResponse<false> *, uWS::HttpRequest *)> &&)>(&APP::get), args);
            }

        } else if constexpr (std::is_same<APP, uWS::SSLApp>::value) {
            /* This is SSL and not using cache */
            //uWS_App_get<APP>(&uWS::TemplatedApp<true>::get, args);

            uWS_App_get<APP>(static_cast<APP && (APP::*)(std::string, uWS::MoveOnlyFunction<void(uWS::HttpResponse<true> *, uWS::HttpRequest *)> &&)>(&APP::get), args);
        } else {
            /* H3App has no cache variant */
            uWS_App_get<APP>(&APP::get, args);
        }
       
    }, args.Data(), signature));

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "post", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::post, args);
    }, args.Data(), signature));

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "options", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::options, args);
    }, args.Data(), signature));

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "del", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::del, args);
    }, args.Data(), signature));

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "patch", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::patch, args);
    }, args.Data(), signature));

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "put", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::put, args);
    }, args.Data(), signature));

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "head", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::head, args);
    }, args.Data(), signature));

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "connect", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::connect, args);
    }, args.Data(), signature));

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "trace", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::trace, args);
    }, args.Data(), signature));

    /* Any http method */
    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "any", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, [](auto &args) {
        uWS_App_get<APP>(&APP::any, args, args[2], args[3]->IsTrue());
    }, args.Data(), signature));

    /* Handlers that run before all of the above */
    if constexpr (!std::is_same<APP, uWS::H3App>::value) {
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "use", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_use<APP>, args.Data(), signature));
    }

    appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "listen", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_listen<APP>, args.Data(), signature));
    
    if constexpr (!std::is_same<APP, uWS::H3App>::value) {

        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "close", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_close<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "listen_unix", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_listen_unix<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "listen_fd", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_listen_fd<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "filter", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_filter<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getConnections", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_connections<APP, CLOSE_NONE>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "closeIdleConnections", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_connections<APP, CLOSE_IDLE>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "closeAllConnections", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_connections<APP, CLOSE_ALL>, args.Data(), signature));

        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "setTimeouts", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_setTimeouts<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "leaveExpectations", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_leaveExpectations<APP>, args.Data(), signature));

        /* load balancing */
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "removeChildAppDescriptor", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_removeChildApp<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "addChildAppDescriptor", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_addChildApp<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getDescriptor", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_getDescriptor<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "adoptSocket", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_adoptSocket<APP>, args.Data(), signature));

        /* ws, listen */
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "ws", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_ws<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "publish", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_publish<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "numSubscribers", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_numSubscribers<APP>, args.Data(), signature));

        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "domain", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_domain<APP>, args.Data(), signature));

        /* SNI */
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "addServerName", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_addServerName<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "removeServerName", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_removeServerName<APP>, args.Data(), signature));
        appTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "missingServerName", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App_missingServerName<APP>, args.Data(), signature));

    }

    Local<Object> localApp = appTemplate->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
    //localApp->SetAlignedPointerInInternalField(0, app);
    setInternalPointer(localApp, app);

    PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();


    if constexpr (!std::is_same<APP, uWS::H3App>::value) {

        /* Add this to our delete list */
        if constexpr (std::is_same<APP, uWS::SSLApp>::value) {
            perContextData->sslApps.emplace_back(app);
        } else {
            perContextData->apps.emplace_back(app);
        }
        std::lock_guard<std::mutex> lock(appsMutex);
        liveApps[std::is_same<APP, uWS::SSLApp>::value].insert(app);

    }

    args.GetReturnValue().Set(localApp);

}
