# Rust, in the browser

A `.rs` file has a Run button. The file is compiled by **rustc itself**, built
to WebAssembly, and the program runs in the page. Nothing is sent to a server.
It uses the same terminal as C++ and Go (`../cpp/CppKernel.ts`): output
streams as it is written, `stdin` asks the terminal for a line when the
program reads one, and Stop stops it.

## Where the compiler comes from

[rust-playground-inbrowser](https://github.com/ryancbuckley/rust-playground-inbrowser)
(Apache-2.0) compiles rustc for `wasm32-wasip1-threads`, using bjorn3's
patches. It uses Cranelift instead of LLVM for code generation, and the
[Wild](https://github.com/davidlattimore/wild) linker, also compiled to
WebAssembly. It publishes the result as a static site, and this kernel uses
three files from it:

| file | size | what it is |
|---|---|---|
| `rustc.wasm.gz` | 23 MB (98 MB unpacked) | the compiler (rust nightly-2026-10-19) |
| `wild.wasm.gz` | 2 MB | the linker |
| `sysroot.bundle` | 33 MB | the standard library, compiled for wasm32-wasip1-threads |

`config/rust-kernel/vite.js` downloads them at a pinned commit into
`frontend/.rust-kernel/` and checks each one's SHA-256. It then copies them
to `toolchain/` here (gitignored), and Vite serves them as hashed assets that
browsers keep. Building rustc for WebAssembly yourself takes hours and about
32 GB of memory, which is why they are downloaded and not built. To move to a
newer toolchain, change `COMMIT` and the hashes in that file.
`toolchain/licenses.html` lists the licenses of everything compiled into
these files.

## The pieces

- `vendor/` holds the playground's browser kernel: `kernel.js`, `fs.js` and
  `thread-worker.js`, a WASI preview 1 + wasi-threads runtime with an
  in-memory filesystem, where each thread is a worker. They are copied as
  they are, under their `LICENSE` (Apache-2.0), with one change: a read of
  piped stdin that finds nothing calls `onStdinWait`. That lets the terminal
  ask its person for a line only when the program wants one. The change is
  marked `CHANGED for wsfs-aitutor`.
- `toolchain.worker.ts` is adapted from the playground's
  `kernel/kernel-worker.js`. It loads the toolchain once, compiles a crate
  and runs the program. One worker serves the whole page.
- `compiler.ts` is the page's side: `warm`, `isLoaded` and `run`.

## What a program can do

- **The standard library**, all of it, threads included: the page is
  cross-origin isolated, which shared memory needs.
- **More than one file**: every `.rs` file under the folder of the file
  being run is given to rustc, so `mod shapes;` finds `shapes.rs` beside it,
  as Cargo would. Diagnostics name files as the workspace does
  (`guess.rs:12:5`).
- **Reading input**: `std::io::stdin().read_line(&mut s)` asks the terminal.
- **Panics** print their message and stop the program.

It **cannot** (yet):

- **Use crates from crates.io.** The playground can (it ships 351 of
  play.rust-lang.org's crates, 124 MB more), but they are not wired in here.
  `rand`, for the Rust book's guessing game, is the one most missed; for
  now, a fixed secret number or one from `std::time` will do.
- **Open the workspace's files** with `std::fs`.
- **Run tests** (`#[test]`) or formatting (rustfmt). The playground's worker
  can do both, and adding them is a matter of messages.

## Timing

The first Run on a page downloads about 58 MB, which browsers then cache,
and it compiles the compiler. Opening a `.rs` file starts that
(`CppKernel.warm`). Measured in headless Chrome on a 4-core sandbox, with
the files served locally (so not counting the download): the first hello
world took 1.3 s, compiling the compiler included; after that hello world
takes about 0.15 s, and a program using threads, channels and trait objects
about 1.1 s (`e2e/browser/run-rust.mjs` prints these).

## Requirements

Cross-origin isolation (COOP and COEP, which `backend/main.py` sends) and a
browser with WebAssembly threads and exception handling: current Chrome,
Firefox and Safari. Peak memory is about 200 MB for rustc and up to 4 GB of
reserved address space for a program.
