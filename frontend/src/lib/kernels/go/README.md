# go

Go in the browser: [yaegi](https://github.com/traefik/yaegi), an interpreter
for Go written in Go, compiled to WebAssembly (`GOOS=wasip1`), run by the same
worker that runs a compiled C or C++ program (`../cpp/run.worker.ts`). The
C/C++ kernel takes `.go` files too (`../cpp/CppKernel.ts`), so the terminal,
Stop, `input` and the files a program writes all work as they do for C++.

- **Where it comes from.** `frontend/config/go-kernel/yaegi/` is a small Go
  program (`main.go`) around yaegi, pinned in its `go.mod`. The frontend's
  build (and `npm run dev`) builds it into `yaegi.wasm` here, which git
  ignores; `config/go-kernel/vite.js` says how, and with which Go.
- **What runs.** The file's folder, as one package, as `go run .` would, so
  a program may be split across files. A folder of separate exercises, each
  with its own `func main`, runs only the file asked for.
- **What Go refuses that yaegi would not.** A variable declared and not used,
  and an import not used, are compile errors as they are for `go build`: the
  wrapper type-checks for those two before yaegi runs anything.
- **What is there.** The standard library of Go 1.22 (`fmt`, `strings`,
  `sort`, `math`, `time`, goroutines and channels, `sync`, generics...).
  Reading the console (`fmt.Scan`, `bufio.Scanner` on `os.Stdin`) asks in the
  terminal. Files the program writes are kept in the workspace.
- **What is not.** Modules outside the standard library (no `go get`), `cgo`,
  `unsafe` tricks, and the network. A program that never stops is stopped by
  Stop, which ends its worker.
- **How fast.** Interpreted: fine for learning and for exercises, a few times
  slower than compiled Go for heavy loops. The first run in a page fetches
  the interpreter (about 8 MB compressed); later runs start in well under a
  second.

To try it: open a `.go` file with a `package main` and a `func main`, and
press Run. `e2e/browser/run-go.mjs` checks it in a real browser.
