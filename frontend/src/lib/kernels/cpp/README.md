# C and C++ in the browser

`CppKernel` compiles and runs `.c`/`.cpp`/`.cc` files entirely client side; the
server only serves static files. It runs `.go` files too, on an interpreter
rather than this compiler, in the same worker: see `../go/README.md`.

- **Compiler**: [`@yowasp/clang`](https://github.com/YoWASP/clang) -- clang, lld
  and a wasi-sdk sysroot (libc++, C++20) built for WebAssembly. About 100 MB,
  fetched the first time a C++ file is opened and then cached by the browser.
  It lives in one worker for the whole page (`compiler.ts`).
- **Runtime**: each run gets a fresh worker (`run.worker.ts`) executing the
  module under WASI (`@bjorn3/browser_wasi_shim`). `cin` blocks the worker on
  a `SharedArrayBuffer` until the terminal answers, so the page must be
  cross-origin isolated (the Python kernel already requires this). Stop ends the
  worker.
- **Files**: every workspace file is copied into the program's current
  directory before it runs, so `ifstream("data.csv")` works; files the program
  creates or changes (`report.txt`) are written back to the workspace when it
  ends, one after another. It is a snapshot taken at Run time (capped at 500 files /
  32 MB). A file that was left out, or couldn't be read, is not written over: the
  terminal says why. Each file goes back with what the program had been given of it
  (`madeFrom` of `put`), so that a host can tell if it was changed since. Stop also ends
  the writing back.
- **A run always ends.** With an error, if the compiler or what runs the program
  can't be loaded, and the next run asks for it again. Stop ends one that waits for
  either (`CppKernel.WithNoCompiler`).
- **Includes**: workspace headers are visible to `#include`, and sibling `.cpp`
  files without a `main` are compiled and linked in.
- **End of input**: ctrl+D in the input field, for `while (cin >> x)` loops.
- **Like g++**: built with `-O0`; `rand()`/`srand()` are glibc's generator
  (`runtime.cc`), so seeded sequences match the textbook.

## Limitations

- No exceptions: the shipped libc++ has no unwinder. `try`/`catch` compile, but
  a `throw` (including `vector::at` out of range) ends the program with g++'s
  "terminate called after throwing…" message.
- `long` and `size_t` are 32-bit (WebAssembly), unlike g++ on 64-bit Linux.
- Uninitialized locals read as 0 rather than garbage.
- No threads, sockets or subprocesses (WASI).
- A program that exits with a non-zero status is reported as an error run.
