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

#ifndef ADDON_PROCESSOR_CHECK_H
#define ADDON_PROCESSOR_CHECK_H

/* On x64 the addon is compiled for AVX2, BMI2 and FMA (-march=x86-64-v3 in build.c). On a processor or in a virtual
 * machine without them its first such instruction would end the process with "Illegal instruction" and no other word.
 * This runs before any other code of the addon, is itself compiled for every x64 processor, and says what is missing.
 * With glibc 2.33 and later it does not come to that: dlopen refuses the addon and require() throws (build.c).
 *
 * The instructions are tried, not looked up with CPUID: an emulator can run what it does not list */
#if defined(__x86_64__) && defined(__AVX2__) && !defined(_WIN32)

#include <csetjmp>
#include <csignal>
#include <cstdio>
#include <unistd.h>

static sigjmp_buf illegalInstruction;

__attribute__((target("arch=x86-64"))) static void onIllegalInstruction(int) {
    siglongjmp(illegalInstruction, 1);
}

/* 101 is the first priority that is not reserved: before all constructors without one */
__attribute__((constructor(101), target("arch=x86-64"))) static void checkProcessor() {
    struct sigaction action = {}, previous;
    action.sa_handler = onIllegalInstruction;
    /* the jump out of the handler does not unblock the signal */
    action.sa_flags = SA_NODEFER;
    sigaction(SIGILL, &action, &previous);

    volatile bool avx2 = false, bmi2 = false, fma = false;
    if (!sigsetjmp(illegalInstruction, 0)) {
        __asm__ volatile("vpaddd %%ymm0, %%ymm0, %%ymm0\n\tvzeroupper" ::: "xmm0");
        avx2 = true;
    }
    if (!sigsetjmp(illegalInstruction, 0)) {
        __asm__ volatile("rorx $1, %%eax, %%eax" ::: "eax");
        bmi2 = true;
    }
    if (!sigsetjmp(illegalInstruction, 0)) {
        __asm__ volatile("vfmadd132ss %%xmm0, %%xmm0, %%xmm0" ::: "xmm0");
        fma = true;
    }
    sigaction(SIGILL, &previous, nullptr);

    if (!avx2 || !bmi2 || !fma) {
        dprintf(STDERR_FILENO, "uWebSockets.js cannot run here: the processor or the virtual machine lacks%s%s%s. On x64 it needs AVX2, BMI2 and FMA "
            "(x86-64-v3: Intel since Haswell, AMD since Excavator).\n", avx2 ? "" : " AVX2", bmi2 ? "" : " BMI2", fma ? "" : " FMA");
        _exit(1);
    }
}

#endif

#endif
