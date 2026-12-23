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
- **Crates**: the 351 that play.rust-lang.org offers (its top 100, the Rust
  Cookbook's, and what they depend on), among them `rand`, `serde` with
  `derive`, `serde_json`, `regex`, `itertools`, `num`, `rayon`, `chrono`,
  `anyhow` and `clap`. There is no `Cargo.toml`: a program uses a crate by
  naming it (`use rand::Rng;`, `regex::Regex::new(…)`). See below.
- **Tests**: Run on a file with `#[test]` functions and no `main` runs its
  tests, as `cargo test` would for a library (the Rust book's chapter 11):
  every test, `#[should_panic]` and `#[ignore]` included, then cargo's report.
  A file with a `main` and tests too, as a Rustlings exercise is, has a Test
  button beside Run in its terminal: Run runs `main`, and Test runs the
  tests instead. See below.

It **cannot** (yet):

- **Use a crate that is not in the set**, or another version of one, or
  networking (`reqwest` and the like are left out of the set).
- **Open the workspace's files** with `std::fs`.
- **Run benchmarks or doctests**, or format (rustfmt). The playground's
  worker can format, and adding it is a matter of messages.

## Tests

The standard library here is built with `panic=abort`, so a failing test
aborts the process it runs in, and WASI cannot start a process of its own
for each test, as libtest does under `panic=abort` elsewhere. So `tests.ts`
and the worker do what libtest cannot: they compile the harness once
(`--test`), list its tests, and run each in a process of its own from that
one module, so a failure ends only its own test. The report is cargo's:

```
running 5 tests
test tests::adds ... ok
test tests::adds_wrongly ... FAILED
test tests::does_not_panic ... FAILED
test tests::expensive ... ignored
test tests::greater_than_100 ... ok

failures:

---- tests::adds_wrongly ----
thread 'main' (1) panicked at adder.rs:25:9:
assertion `left == right` failed
  left: 4
 right: 5

---- tests::does_not_panic ----
note: test did not panic as expected

test result: FAILED. 2 passed; 2 failed; 1 ignored
```

Test is offered when the file being run has a `main` and a `#[test]` or
`#[cfg(test)]` (`hasTestsBesideMain` in `tests.ts`), so a `#[cfg(test)] mod
tests;` whose tests are in `tests.rs` counts; the terminal reads the file
again as it is typed. It runs the same harness as above (`tests` in the run
message): `--test` builds it without calling `main`, as `cargo test` does.

What a passing test prints is not shown, as cargo does not show it.
libtest ignores `#[should_panic]` tests on WebAssembly, since it cannot
catch the panic. So before compiling, their attribute is blanked out (with
spaces, so the compiler's line numbers stay right), and each is judged from
the source: it passes when it aborts with a panic containing its
`expected` text. Five tests take about 0.4 s, compiling included.

## Crates

The playground's project prebuilds the crates for the same rustc: an
`.rlib` per library, and each proc macro (`serde_derive`, `clap_derive`, …)
compiled to WebAssembly, which rustc runs itself (`-Zwasm-proc-macros`).
`config/rust-kernel/vite.js` downloads them, about 124 MB in 694 files, into
`frontend/static/rust-crates/` (gitignored), served at `/rust-crates/`. Their
`index.json` is pinned by its SHA-256, each file is checked against the hash
the index gives it, and the set as a whole against one SHA-256.

A page fetches only what a program uses (`crates.ts`): every file is a lazy
file in the kernel's filesystem, and rustc is given `--extern` only for the
crates whose names appear in the program's source, so it opens those and
what they depend on. The first time, the terminal says
`Downloading crate rand 0.10.3…` for each crate it needs; the files are
then kept in the browser's Cache Storage.

Where a crate has two versions, the newer one has the crate's name and the
older one the name with its version: `rand` is 0.10, and `rand_0_8_8` is the
0.8 that the Rust book's guessing game is written for. The book's code works
with this line at the top:

```rust
extern crate rand_0_8_8 as rand;
```

`static/rust-crates/index.json` lists every crate, its version and the name
a program uses for it.

## Timing

The first Run on a page downloads about 58 MB, which browsers then cache,
and it compiles the compiler. Opening a `.rs` file starts that
(`CppKernel.warm`). Measured in headless Chrome on a 4-core sandbox, with
the files served locally (so not counting the download): the first hello
world took 1.3 s, compiling the compiler included; after that hello world
takes about 0.15 s, and a program using threads, channels and trait objects
about 1.1 s. With crates: rand 0.65 s the first time (its download
included), 0.3–0.4 s after; serde with derive and serde_json 1.1 s; regex
and itertools 0.8–0.9 s (`e2e/browser/run-rust.mjs` prints these).

## Requirements

Cross-origin isolation (COOP and COEP, which `backend/main.py` sends) and a
browser with WebAssembly threads, exception handling and `Atomics.waitAsync`:
Chrome 95, Safari 16.4 or Firefox 145, or newer. Peak memory is about 200 MB
for rustc and up to 4 GB of reserved address space for a program.
