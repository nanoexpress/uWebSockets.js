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

#ifndef ADDON_SOCKETMETHODS_H
#define ADDON_SOCKETMETHODS_H

#include "Utilities.h"

#include <v8.h>
using namespace v8;

/* The methods of uWS.RawSocket and uWS.HttpConnection that are the same. WRAPPER::getSocket gives the native socket of
 * the object a method is called on, or throws and returns null */
template <typename WRAPPER>
struct SocketMethods {

    /* Takes a boolean */
    template <bool SSL>
    static void setNoDelay(const FunctionCallbackInfo<Value> &args) {
        if (auto *socket = WRAPPER::template getSocket<SSL>(args)) {
            socket->setNoDelay(args[0]->BooleanValue(args.GetIsolate()));
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes a boolean and the seconds until the first probe */
    template <bool SSL>
    static void setKeepAlive(const FunctionCallbackInfo<Value> &args) {
        /* Read first: a valueOf may close the socket */
        int32_t delay = 0;
        if (!args[1]->IsUndefined() && !args[1]->Int32Value(args.GetIsolate()->GetCurrentContext()).To(&delay)) {
            return;
        }
        if (auto *socket = WRAPPER::template getSocket<SSL>(args)) {
            socket->setKeepAlive(args[0]->BooleanValue(args.GetIsolate()), delay);
            args.GetReturnValue().Set(args.This());
        }
    }

    /* An ArrayBuffer, or with true as argument, which the Express layer gives, a string */
    static void returnAddress(const FunctionCallbackInfo<Value> &args, std::string_view address) {
        if (args[0]->IsTrue()) {
            args.GetReturnValue().Set(String::NewFromOneByte(args.GetIsolate(), (const uint8_t *) address.data(), NewStringType::kNormal, (int) address.length()).ToLocalChecked());
        } else {
            args.GetReturnValue().Set(ArrayBuffer_NewCopy(args.GetIsolate(), (void *) address.data(), address.length()));
        }
    }

    template <bool SSL>
    static void getRemoteAddressAsText(const FunctionCallbackInfo<Value> &args) {
        if (auto *socket = WRAPPER::template getSocket<SSL>(args)) {
            returnAddress(args, socket->getRemoteAddressAsText());
        }
    }

    template <bool SSL>
    static void getRemotePort(const FunctionCallbackInfo<Value> &args) {
        if (auto *socket = WRAPPER::template getSocket<SSL>(args)) {
            args.GetReturnValue().Set(socket->getRemotePort());
        }
    }

    template <bool SSL>
    static void getLocalAddressAsText(const FunctionCallbackInfo<Value> &args) {
        if (auto *socket = WRAPPER::template getSocket<SSL>(args)) {
            returnAddress(args, socket->getLocalAddressAsText());
        }
    }

    template <bool SSL>
    static void getLocalPort(const FunctionCallbackInfo<Value> &args) {
        if (auto *socket = WRAPPER::template getSocket<SSL>(args)) {
            args.GetReturnValue().Set(socket->getLocalPort());
        }
    }

    /* method(name, callback) puts one on the template of the object */
    template <bool SSL>
    static void init(auto &&method) {
        method("setNoDelay", setNoDelay<SSL>);
        method("setKeepAlive", setKeepAlive<SSL>);
        method("getRemoteAddressAsText", getRemoteAddressAsText<SSL>);
        method("getRemotePort", getRemotePort<SSL>);
        method("getLocalAddressAsText", getLocalAddressAsText<SSL>);
        method("getLocalPort", getLocalPort<SSL>);
    }
};

#endif
