/**
 * Go in a real browser: the C/C++ kernel given `.go` files, which it runs on
 * yaegi (`frontend/src/lib/kernels/go/`), with a workspace held in memory.
 *
 *   - hello world, and the time a first run and a later one take
 *   - goroutines, channels, `sync.WaitGroup` and `time.Sleep`
 *   - a package split across files in one folder; a folder of exercises,
 *     each with its own `main`, runs only the file asked for
 *   - reading the console asks the terminal, line by line, and the end of
 *     input (ctrl+D) ends a `bufio.Scanner`
 *   - files the program writes are put back into the workspace
 *   - a variable or an import not used is refused, as `go build` would; a
 *     type error is reported with its line; a panic ends the run with an
 *     error; `os.Exit(3)` is a non-zero exit
 *   - Stop ends a program that never would
 *
 * IMPORTS THE APP'S OWN SOURCE, through the vite dev server (`/src/...`), so
 * it needs the stack up in development, not a built frontend.
 *
 *   node e2e/browser/run-go.mjs
 */
import { APP, launch, newContext } from "./agent.mjs";
import { check, finish } from "./collab.mjs";

const browser = await launch();
let code = 1;
try {
  const page = await (await newContext(browser)).newPage();
  page.on("console", (message) => {
    if (message.type() === "error") console.log(`  [page] ${message.text()}`);
  });
  // Any page of the app: it is the dev server's origin, cross-origin
  // isolated, that the kernel needs.
  await page.goto(`${APP}/login`, { waitUntil: "domcontentloaded", timeout: 90_000 });
  // The page may move on by itself (and vite reloads it the first time it
  // bundles a dependency); a navigation would take the runs with it.
  await page.waitForLoadState("networkidle", { timeout: 90_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const runs = () => page.evaluate(async () => {
    const { CppKernel, END_OF_INPUT } = await import("/src/lib/kernels/cpp/index.ts");
    const run = async (files, path, { answers = [], stopAfter } = {}) => {
      const put = {};
      const fs = {
        get: async (p) => (p === "" || Object.keys(files).some((f) => f.startsWith(p + "/")) ? { directory: true } : files[p]),
        listDirectory: async (dir) => {
          const prefix = dir ? dir + "/" : "";
          const names = new Set();
          for (const f of Object.keys(files)) if (f.startsWith(prefix)) names.add(f.slice(prefix.length).split("/")[0]);
          return [...names];
        },
        put: async (p, contents) => void (put[p] = contents),
      };
      const asked = [];
      const kernel = new CppKernel({
        fs,
        input: async (prompt) => {
          asked.push(prompt);
          return answers.length ? answers.shift() : END_OF_INPUT;
        },
      });
      const started = performance.now();
      const job = kernel.run({ code: files[path], path });
      if (stopAfter) setTimeout(job.interrupt, stopAfter);
      const outputs = await job.result;
      kernel.dispose();
      const stream = (name) => outputs.filter((o) => o.output_type === "stream" && o.name === name).map((o) => o.text).join("");
      const errors = outputs.filter((o) => o.output_type === "error").map((o) => `${o.ename}: ${o.evalue}`);
      return { out: stream("stdout"), err: stream("stderr"), errors, asked, put, ms: Math.round(performance.now() - started) };
    };
    const main = (body, imports = ["fmt"]) =>
      `package main\n\nimport (\n${imports.map((i) => `\t"${i}"\n`).join("")})\n\nfunc main() {\n${body}\n}\n`;
    return {
      first: await run({ "main.go": main('\tfmt.Println("Hello, Go")') }, "main.go"),
      again: await run({ "main.go": main('\tfmt.Println("again")') }, "main.go"),
      goroutines: await run(
        {
          "main.go": main(
            `\tvar wg sync.WaitGroup
\tsquares := make(chan int, 4)
\tfor i := 1; i <= 4; i++ {
\t\twg.Add(1)
\t\tgo func(n int) { defer wg.Done(); time.Sleep(20 * time.Millisecond); squares <- n * n }(i)
\t}
\twg.Wait()
\tclose(squares)
\tsum := 0
\tfor s := range squares {
\t\tsum += s
\t}
\tfmt.Println("sum", sum)`,
            ["fmt", "sync", "time"],
          ),
        },
        "main.go",
      ),
      package: await run(
        {
          "shapes/main.go": main('\tfmt.Println(Area(Rect{3, 4}), Version)'),
          "shapes/rect.go": "package main\n\nconst Version = \"v1\"\n\ntype Rect struct{ W, H float64 }\n\nfunc Area(r Rect) float64 { return r.W * r.H }\n",
        },
        "shapes/main.go",
      ),
      exercises: await run(
        {
          "ex/one.go": main('\tfmt.Println("one")'),
          "ex/two.go": main('\tfmt.Println("two")'),
        },
        "ex/two.go",
      ),
      input: await run(
        {
          "main.go": main(
            `\tfmt.Print("Your name? ")
\tvar name string
\tfmt.Scanln(&name)
\tfmt.Println("Hello,", name)
\tscanner := bufio.NewScanner(os.Stdin)
\ttotal := 0
\tfor scanner.Scan() {
\t\tn, _ := strconv.Atoi(scanner.Text())
\t\ttotal += n
\t}
\tfmt.Println("total", total)`,
            ["bufio", "fmt", "os", "strconv"],
          ),
        },
        "main.go",
        { answers: ["Ada", "2", "5"] },
      ),
      writes: await run(
        { "main.go": main('\tos.WriteFile("out/result.txt", []byte("42\\n"), 0o644)\n\tfmt.Println("wrote")', ["fmt", "os"]), "out/keep.txt": "x" },
        "main.go",
      ),
      unused: await run({ "main.go": main("\tx := 1", ["fmt", "os"]) }, "main.go"),
      typeError: await run({ "main.go": main('\tfmt.Println("a" + 1)') }, "main.go"),
      panics: await run({ "main.go": main("\tvar xs []int\n\tfmt.Println(xs[3])") }, "main.go"),
      exits: await run({ "main.go": main("\tos.Exit(3)", ["os"]) }, "main.go"),
      stopped: await run({ "main.go": main("\tfor {\n\t}", []) }, "main.go", { stopAfter: 1500 }),
    };
  });
  const ran = await runs().catch(async (error) => {
    if (!/context was destroyed/.test(String(error))) throw error;
    await page.waitForLoadState("networkidle", { timeout: 90_000 }).catch(() => {});
    return runs();
  });

  const show = (r) => JSON.stringify({ ...r, put: Object.keys(r.put) });
  check(ran.first.out.endsWith("Hello, Go\n") && ran.first.errors.length === 0, "hello world", show(ran.first));
  check(ran.first.out.startsWith("Loading Go"), "the first run says Go is loading", show(ran.first));
  check(ran.again.out === "again\n", "a later run does not load it again", show(ran.again));
  check(ran.goroutines.out === "sum 30\n", "goroutines, channels, a WaitGroup and Sleep", show(ran.goroutines));
  check(ran.package.out === "12 v1\n", "a package split across files in a folder", show(ran.package));
  check(ran.exercises.out === "two\n" && ran.exercises.errors.length === 0, "a folder of exercises runs only the one asked for", show(ran.exercises));
  check(
    ran.input.out === "Hello, Ada\ntotal 7\n" && ran.input.asked[0] === "Your name? " && ran.input.asked.length === 4,
    "reading the console asks the terminal, and the end of input ends a Scanner",
    show(ran.input),
  );
  check(
    ran.writes.out === "wrote\n" && ran.writes.put["out/result.txt"] === "42\n" && !("out/keep.txt" in ran.writes.put),
    "a file the program writes is put back, and only that",
    show(ran.writes),
  );
  check(
    /x declared and not used/.test(ran.unused.err) && /"fmt" imported and not used/.test(ran.unused.err) && ran.unused.errors.length === 1,
    "a variable or an import not used is refused",
    show(ran.unused),
  );
  check(/main\.go:\d+:\d+: .*mismatched types/.test(ran.typeError.err), "a type error is reported with its line", show(ran.typeError));
  check(/index out of range/.test(ran.panics.err) && ran.panics.errors.length === 1, "a panic is an error", show(ran.panics));
  check(/status 3/.test(ran.exits.errors.join()), "os.Exit(3) is a non-zero exit", show(ran.exits));
  check(ran.stopped.errors.some((e) => e.startsWith("Stopped")) && ran.stopped.ms < 5000, "Stop ends a loop that never would", show(ran.stopped));
  console.log(`  first run ${ran.first.ms} ms (fetching and compiling Go), then ${ran.again.ms} ms`);
  code = finish();
} catch (error) {
  console.error(error);
} finally {
  await browser.close();
}
process.exit(code);
