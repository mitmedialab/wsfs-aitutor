// The Go toolchain the browser runs: yaegi, an interpreter for Go written in
// Go, with the standard library's symbols, built for WASI (GOOS=wasip1) so
// the worker that runs a compiled C++ program runs it too
// (frontend/src/lib/kernels/cpp/run.worker.ts).
//
//	yaegi path/to/main.go
//
// runs the file's folder as one package, as `go run .` would, so a program may
// be split across files. If another file in the folder has its own func main
// (a folder of separate exercises), only the file is run.
//
// Before running, the files are type-checked for the two mistakes the Go
// compiler refuses and yaegi lets by: a variable declared and not used, and a
// package imported and not used. Everything else yaegi reports itself.
package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"strings"

	"github.com/traefik/yaegi/interp"
	"github.com/traefik/yaegi/stdlib"
	"github.com/traefik/yaegi/stdlib/unrestricted"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: yaegi path/to/main.go")
		os.Exit(2)
	}
	entry := filepath.Clean(os.Args[1])
	files := packageOf(entry)
	if refused := unused(files); len(refused) > 0 {
		for _, line := range refused {
			fmt.Fprintln(os.Stderr, line)
		}
		os.Exit(1)
	}
	// Unrestricted, so os.Exit and log.Fatal exit rather than panic: the
	// program runs in a worker under WASI, with nothing beyond its files to
	// reach, and `go run` would exit.
	i := interp.New(interp.Options{
		GoPath:       "/nonexistent",
		Stdin:        os.Stdin,
		Stdout:       os.Stdout,
		Stderr:       os.Stderr,
		Unrestricted: true,
	})
	for _, symbols := range []interp.Exports{stdlib.Symbols, unrestricted.Symbols} {
		if err := i.Use(symbols); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
	}
	target := entry
	if len(files) > 1 {
		// yaegi reads a folder as a package when its path is relative and
		// ends in a slash.
		target = "./" + filepath.Dir(entry) + "/"
	}
	// A panic's error names the program's line and what panicked; its stack
	// would be the interpreter's, not the program's, so it is left out.
	if _, err := i.EvalPath(target); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
}

// The files run together: the entry and, unless one of them has a main of
// its own, the other package main files beside it, tests left out.
func packageOf(entry string) []string {
	files := []string{entry}
	matches, _ := filepath.Glob(filepath.Join(filepath.Dir(entry), "*.go"))
	for _, path := range matches {
		if filepath.Clean(path) == entry || strings.HasSuffix(path, "_test.go") {
			continue
		}
		source, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, source, parser.PackageClauseOnly)
		if err != nil || file.Name.Name != "main" {
			continue
		}
		if hasMain(path, source) {
			return []string{entry}
		}
		files = append(files, path)
	}
	return files
}

func hasMain(path string, source []byte) bool {
	file, err := parser.ParseFile(token.NewFileSet(), path, source, 0)
	if err != nil {
		return false
	}
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Recv == nil && fn.Name.Name == "main" {
			return true
		}
	}
	return false
}

// "declared and not used" and "imported and not used", in the compiler's
// words and places. Imports are stood in for by empty packages, so the
// checker's other complaints (every use of them) are not ours to report.
func unused(paths []string) []string {
	fset := token.NewFileSet()
	var files []*ast.File
	for _, path := range paths {
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return nil // yaegi reports a syntax error better than nothing
		}
		files = append(files, file)
	}
	var refused []string
	config := types.Config{
		Importer: standIn{},
		Error: func(err error) {
			if e, ok := err.(types.Error); ok && (strings.Contains(e.Msg, "declared and not used") || strings.Contains(e.Msg, "imported and not used")) {
				refused = append(refused, e.Error())
			}
		},
	}
	config.Check("main", fset, files, nil)
	return refused
}

type standIn struct{}

func (standIn) Import(path string) (*types.Package, error) {
	pkg := types.NewPackage(path, filepath.Base(path))
	pkg.MarkComplete()
	return pkg, nil
}
