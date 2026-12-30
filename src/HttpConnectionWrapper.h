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

#ifndef ADDON_HTTPCONNECTIONWRAPPER_H
#define ADDON_HTTPCONNECTIONWRAPPER_H

#include "App.h"
#include "Utilities.h"
#include "SocketMethods.h"

#include <v8.h>
using namespace v8;

/* A connection with all its requests. Their getConnection() gives one object for it, which routes get from then on */
struct HttpConnectionWrapper : SocketMethods<HttpConnectionWrapper> {

    /* The internal field of a res that filter() gave which has the socket once its handler returned: for what is of the
     * connection, and not of a response */
    static constexpr int RES_CONNECTION = 2;

    /* What JavaScript has of a connection, until that closes or leaves HTTP: then these objects lose the socket */
    struct Data : uWS::HttpConnectionData {
        Isolate *isolate;
        /* Empty until getConnection() is called */
        NoexceptPersistent<Object> connection;
        struct CloseHandler {
            NoexceptPersistent<Function> function;
            /* Whether it is given the object of the connection as well, see onClose */
            bool takesConnection;
        };
        std::vector<CloseHandler> closeHandlers;
        std::vector<NoexceptPersistent<Object>> filterResponses;

        Data(Isolate *isolate) : isolate(isolate) {}

        ~Data() {
            invalidate();
        }

        void invalidate() {
            HandleScope hs(isolate);
            if (!connection.IsEmpty()) {
                setInternalPointer(connection.Get(isolate), nullptr);
            }
            for (auto &response : filterResponses) {
                setInternalPointer(response.Get(isolate), nullptr, RES_CONNECTION);
            }
        }

        /* Calls JavaScript */
        void callCloseHandlers(uintmax_t bytesRead, uintmax_t bytesWritten) {
            HandleScope hs(isolate);
            auto handlers = std::move(closeHandlers);
            Local<Value> argv[] = {Number::New(isolate, (double) bytesRead), Number::New(isolate, (double) bytesWritten), connection.Get(isolate)};
            for (auto &handler : handlers) {
                CallJS(isolate, handler.function.Get(isolate), handler.takesConnection ? 3 : 2, argv);
            }
        }
    };

    static Data *getData(auto *res) {
        return (Data *) res->getConnectionData().get();
    }

    static Data *makeData(Isolate *isolate, auto *res) {
        if (!getData(res)) {
            res->getConnectionData() = std::make_unique<Data>(isolate);
        }
        return getData(res);
    }

    /* Called by the app for each connection that closes, before all else is */
    static void close(auto *res) {
        Data *data = getData(res);
        if (data && !data->connection.IsEmpty()) {
            data->invalidate();
            data->callCloseHandlers(res->getBytesRead(), res->getBytesWritten());
        }
    }

    /* Has upgrade() take the connection out of HTTP, which moves the socket. Once a body is under way it ends the response
     * instead, and the connection stays */
    static void leave(auto *res, auto &&upgrade) {
        if (!res->canUpgrade()) {
            upgrade();
            return;
        }
        std::unique_ptr<uWS::HttpConnectionData> connectionData = std::move(res->getConnectionData());
        Data *data = (Data *) connectionData.get();
        uintmax_t bytesRead = res->getBytesRead(), bytesWritten = res->getBytesWritten();
        if (data) {
            data->invalidate();
        }
        upgrade();
        if (data) {
            data->callCloseHandlers(bytesRead, bytesWritten);
        }
    }

    /* The object of the connection, one that is made now if it has none */
    template <bool SSL>
    static Local<Object> getObject(PerContextData *perContextData, uWS::HttpResponse<SSL> *res) {
        Isolate *isolate = perContextData->isolate;
        Data *data = makeData(isolate, res);
        if (data->connection.IsEmpty()) {
            Local<Object> object = perContextData->connectionTemplate[SSL].Get(isolate)->Clone();
            setInternalPointer(object, res);
            data->connection.Reset(isolate, object);
        }
        return data->connection.Get(isolate);
    }

    template <bool SSL>
    static inline uWS::HttpResponse<SSL> *getSocket(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = (uWS::HttpResponse<SSL> *) getInternalPointer(args.This());
        if (!res) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, "Invalid access of closed uWS.HttpConnection.", NewStringType::kNormal).ToLocalChecked())));
        }
        return res;
    }

    /* Takes nothing, returns nothing. Calls the close handlers. The Express layer gives true for a request whose handler is
     * running and has written: that is not sent. Another true behind it keeps it when answers in front of it wait */
    template <bool SSL>
    static void close(const FunctionCallbackInfo<Value> &args) {
        if (auto *res = getSocket<SSL>(args)) {
            if (args[0]->IsTrue()) {
                res->closeConnectionWithoutResponse(args[1]->IsTrue());
            } else {
                res->closeConnection();
            }
        }
    }

    /* As close, once all is sent */
    template <bool SSL>
    static void end(const FunctionCallbackInfo<Value> &args) {
        if (auto *res = getSocket<SSL>(args)) {
            res->endConnection();
        }
    }

    /* Takes a function of the bytes read and written, called beside those of earlier calls. Returns this. With true behind
     * it, which the Express layer gives, the function gets the connection too: then one does for all of them */
    template <bool SSL>
    static void onClose(const FunctionCallbackInfo<Value> &args) {
        auto *res = getSocket<SSL>(args);
        if (res && !notAFunction(args, 0)) {
            getData(res)->closeHandlers.push_back({NoexceptPersistent<Function>(args.GetIsolate(), Local<Function>::Cast(args[0])), args[1]->IsTrue()});
            args.GetReturnValue().Set(args.This());
        }
    }

    template <bool SSL>
    static void getBytesRead(const FunctionCallbackInfo<Value> &args) {
        if (auto *res = getSocket<SSL>(args)) {
            args.GetReturnValue().Set((double) res->getBytesRead());
        }
    }

    template <bool SSL>
    static void getBytesWritten(const FunctionCallbackInfo<Value> &args) {
        if (auto *res = getSocket<SSL>(args)) {
            args.GetReturnValue().Set((double) res->getBytesWritten());
        }
    }

    static void getX509Certificate(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        if (auto *res = getSocket<true>(args)) {
            std::string certificate = extractX509PemCertificate((SSL *) res->getNativeHandle());
            args.GetReturnValue().Set(String::NewFromUtf8(isolate, certificate.c_str(), NewStringType::kNormal).ToLocalChecked());
        }
    }

    template <bool SSL>
    static Local<Object> init(Isolate *isolate) {
        Local<FunctionTemplate> connectionTemplate = FunctionTemplate::New(isolate);
        connectionTemplate->SetClassName(String::NewFromUtf8(isolate, SSL ? "uWS.SSLHttpConnection" : "uWS.HttpConnection", NewStringType::kNormal).ToLocalChecked());
        connectionTemplate->InstanceTemplate()->SetInternalFieldCount(1);
        /* Called on what is not a connection of this kind (a method taken off its object), a method throws a TypeError */
        Local<Signature> signature = Signature::New(isolate, connectionTemplate);

        auto method = [&](const char *name, FunctionCallback callback) {
            connectionTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, name, NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, callback, Local<Value>(), signature));
        };
        method("close", close<SSL>);
        method("end", end<SSL>);
        method("onClose", onClose<SSL>);
        method("getBytesRead", getBytesRead<SSL>);
        method("getBytesWritten", getBytesWritten<SSL>);
        SocketMethods::init<SSL>(method);
        if constexpr (SSL) {
            method("getX509Certificate", getX509Certificate);
        }

        return connectionTemplate->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
    }
};

#endif
