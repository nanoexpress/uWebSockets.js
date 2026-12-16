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

#ifndef ADDON_ASYNC_CALLBACK_H
#define ADDON_ASYNC_CALLBACK_H

#include <node.h>
#include <v8.h>

/* A callback that a function was given, to be called later in the async context of that call: AsyncLocalStorage has the
 * stores it had there, and async hooks see the function's name. Made and called on the thread of the isolate */
class AsyncCallback {
    v8::Isolate *isolate;
    /* the callback is its resource */
    node::AsyncResource async;
#if NODE_MAJOR_VERSION < 26
    /* The async context frame of the call, where AsyncLocalStorage keeps its stores on Node 24 (and on Node 22 with
     * --experimental-async-context-frame); the AsyncResource of Node 26 keeps it itself */
    v8::Global<v8::Value> frame;
#endif

public:
    AsyncCallback(v8::Isolate *isolate, v8::Local<v8::Function> callback, const char *name)
        : isolate(isolate), async(isolate, callback, name) {
#if NODE_MAJOR_VERSION < 26
        frame.Reset(isolate, isolate->GetContinuationPreservedEmbedderData());
#endif
    }

    /* Needs a HandleScope and a context. What process.nextTick and promises have queued runs afterwards, unless this is
     * called from JavaScript, which an exception then goes on to; else it is uncaught. Calls instead, when given, in the
     * place of the callback */
    void call(int argc, v8::Local<v8::Value> *argv, v8::Local<v8::Function> instead = v8::Local<v8::Function>()) {
        v8::Local<v8::Object> resource = async.get_resource();
        v8::Local<v8::Function> callback = instead.IsEmpty() ? resource.As<v8::Function>() : instead;
#if NODE_MAJOR_VERSION < 26
        /* What AsyncResource::MakeCallback does, in the frame of the call, which MakeCallback of Node 22 and 24 leaves
         * out. CallbackScope takes every exception for uncaught: one that goes on to JavaScript is kept from it */
        bool fromJavaScript = v8::StackTrace::CurrentStackTrace(isolate, 1)->GetFrameCount() != 0;
        v8::Local<v8::Value> exception;
        {
            node::CallbackScope scope(isolate, resource, {async.get_async_id(), async.get_trigger_async_id()});
            v8::Local<v8::Value> outer = isolate->GetContinuationPreservedEmbedderData();
            isolate->SetContinuationPreservedEmbedderData(frame.Get(isolate));
            if (fromJavaScript) {
                v8::TryCatch tryCatch(isolate);
                callback->Call(isolate->GetCurrentContext(), resource, argc, argv).IsEmpty();
                /* not when the worker is being terminated */
                if (tryCatch.CanContinue()) {
                    exception = tryCatch.Exception();
                }
            } else {
                callback->Call(isolate->GetCurrentContext(), resource, argc, argv).IsEmpty();
            }
            isolate->SetContinuationPreservedEmbedderData(outer);
        }
        if (!exception.IsEmpty()) {
            isolate->ThrowException(exception);
        }
#else
        async.MakeCallback(callback, argc, argv).IsEmpty();
#endif
    }
};

#endif
