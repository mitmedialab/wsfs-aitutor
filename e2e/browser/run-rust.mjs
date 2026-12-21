/**
 * Rust in a real browser: the C/C++ kernel given `.rs` files, which it
 * compiles with rustc built to WebAssembly (`frontend/src/lib/kernels/rust/`),
 * with a workspace held in memory.
 *
 *   - hello world, and the time a first run and a later one take
 *   - the standard library: collections, iterators, traits, threads and
 *     channels
 *   - a crate across files: `mod shapes;` finds `shapes.rs` beside it
 *   - reading stdin asks the terminal, line by line, and the end of input
 *     (ctrl+D) ends `lines()`
 *   - a borrow-checker error is reported with the file and line, as the
 *     workspace names it; a warning is shown and the program still runs
 *   - a panic prints its message and is an error; `process::exit(3)` is a
 *     non-zero exit
 *   - Stop ends a program that never would
 *
 * IMPORTS THE APP'S OWN SOURCE, through the vite dev server (`/src/...`), so
 * it needs the stack up in development, not a built frontend.
 *
 *   node e2e/browser/run-rust.mjs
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
  await page.goto(`${APP}/login`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  await page
    .waitForLoadState("networkidle", { timeout: 90_000 })
    .catch(() => {});
  await page.waitForTimeout(1500);
  const runs = () =>
    page.evaluate(async () => {
      const { CppKernel, END_OF_INPUT } =
        await import("/src/lib/kernels/cpp/index.ts");
      const run = async (files, path, { answers = [], stopAfter } = {}) => {
        const fs = {
          get: async (p) =>
            p === "" || Object.keys(files).some((f) => f.startsWith(p + "/"))
              ? { directory: true }
              : files[p],
          listDirectory: async (dir) => {
            const prefix = dir ? dir + "/" : "";
            const names = new Set();
            for (const f of Object.keys(files))
              if (f.startsWith(prefix))
                names.add(f.slice(prefix.length).split("/")[0]);
            return [...names];
          },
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
        const job = kernel.run({ code: files[path], path: `/${path}` });
        if (stopAfter) setTimeout(job.interrupt, stopAfter);
        const outputs = await job.result;
        kernel.dispose();
        const stream = (name) =>
          outputs
            .filter((o) => o.output_type === "stream" && o.name === name)
            .map((o) => o.text)
            .join("");
        const errors = outputs
          .filter((o) => o.output_type === "error")
          .map((o) => `${o.ename}: ${o.evalue}`);
        return {
          out: stream("stdout"),
          err: stream("stderr"),
          errors,
          asked,
          ms: Math.round(performance.now() - started),
        };
      };
      return {
        first: await run(
          { "hello.rs": 'fn main() {\n    println!("Hello, Rust");\n}\n' },
          "hello.rs",
        ),
        again: await run(
          { "hello.rs": 'fn main() {\n    println!("again");\n    print!("no newline");\n}\n' },
          "hello.rs",
        ),
        std: await run(
          {
            "std.rs": `use std::collections::HashMap;
use std::sync::mpsc;
use std::thread;

trait Shape { fn area(&self) -> f64; }
struct Square(f64);
impl Shape for Square { fn area(&self) -> f64 { self.0 * self.0 } }

fn main() {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for word in "the cat the dog the end".split_whitespace() {
        *counts.entry(word).or_insert(0) += 1;
    }
    println!("the: {}", counts["the"]);
    let evens: Vec<u32> = (1..=10).filter(|n| n % 2 == 0).map(|n| n * n).collect();
    println!("{:?}", evens);
    let shapes: Vec<Box<dyn Shape>> = vec![Box::new(Square(2.0)), Box::new(Square(3.0))];
    println!("area {}", shapes.iter().map(|s| s.area()).sum::<f64>());
    let (tx, rx) = mpsc::channel();
    let handles: Vec<_> = (1..=4).map(|n| { let tx = tx.clone(); thread::spawn(move || tx.send(n * n).unwrap()) }).collect();
    drop(tx);
    for h in handles { h.join().unwrap(); }
    println!("sum {}", rx.iter().sum::<u32>());
}
`,
          },
          "std.rs",
        ),
        modules: await run(
          {
            "geometry/main.rs":
              'mod shapes;\n\nfn main() {\n    let r = shapes::Rect { w: 3.0, h: 4.0 };\n    println!("{} {}", r.area(), shapes::VERSION);\n}\n',
            "geometry/shapes.rs":
              'pub const VERSION: &str = "v1";\n\npub struct Rect { pub w: f64, pub h: f64 }\n\nimpl Rect {\n    pub fn area(&self) -> f64 { self.w * self.h }\n}\n',
          },
          "geometry/main.rs",
        ),
        input: await run(
          {
            "guess.rs": `use std::io::{self, BufRead, Write};

fn main() {
    print!("Your name? ");
    io::stdout().flush().unwrap();
    let mut name = String::new();
    io::stdin().read_line(&mut name).unwrap();
    println!("Hello, {}", name.trim());
    let total: i32 = io::stdin().lock().lines().map(|l| l.unwrap().trim().parse::<i32>().unwrap_or(0)).sum();
    println!("total {}", total);
}
`,
          },
          "guess.rs",
          { answers: ["Ferris", "2", "5"] },
        ),
        borrow: await run(
          {
            "week-2/borrow.rs":
              'fn main() {\n    let s = String::from("hi");\n    let t = s;\n    println!("{} {}", s, t);\n}\n',
          },
          "week-2/borrow.rs",
        ),
        warning: await run(
          {
            "warn.rs":
              'fn main() {\n    let unused = 1;\n    println!("ran");\n}\n',
          },
          "warn.rs",
        ),
        panics: await run(
          {
            "panic.rs":
              'fn main() {\n    let xs: Vec<i32> = Vec::new();\n    println!("{}", xs[3]);\n}\n',
          },
          "panic.rs",
        ),
        exits: await run(
          { "exit.rs": "fn main() {\n    std::process::exit(3);\n}\n" },
          "exit.rs",
        ),
        stopped: await run(
          {
            "spin.rs":
              "fn main() {\n    let mut n: u64 = 0;\n    loop { n = n.wrapping_add(1); }\n}\n",
          },
          "spin.rs",
          { stopAfter: 3000 },
        ),
      };
    });
  const ran = await runs().catch(async (error) => {
    if (!/context was destroyed/.test(String(error))) throw error;
    await page
      .waitForLoadState("networkidle", { timeout: 90_000 })
      .catch(() => {});
    return runs();
  });

  const show = (r) => JSON.stringify(r);
  check(
    ran.first.out.endsWith("Hello, Rust\n") && ran.first.errors.length === 0,
    "hello world",
    show(ran.first),
  );
  check(
    ran.first.out.startsWith("Loading Rust"),
    "the first run says Rust is loading",
    show(ran.first),
  );
  check(
    ran.again.out === "again\nno newline",
    "a later run does not load it again, and output with no newline at the end is shown",
    show(ran.again),
  );
  check(
    ran.std.out === "the: 3\n[4, 16, 36, 64, 100]\narea 13\nsum 30\n",
    "collections, iterators, traits, threads and channels",
    show(ran.std),
  );
  check(
    ran.modules.out === "12 v1\n",
    "mod shapes; finds shapes.rs beside it",
    show(ran.modules),
  );
  check(
    ran.input.out === "Hello, Ferris\ntotal 7\n" &&
      ran.input.asked[0] === "Your name? " &&
      ran.input.errors.length === 0,
    "reading stdin asks the terminal, and the end of input ends lines()",
    show(ran.input),
  );
  check(
    /borrow of moved value: `s`/.test(ran.borrow.err) &&
      /week-2\/borrow\.rs:4:\d+/.test(ran.borrow.err) &&
      ran.borrow.errors.join().includes("CompileError"),
    "a borrow-checker error names the file and line as the workspace does",
    show(ran.borrow),
  );
  check(
    /unused variable: `unused`/.test(ran.warning.err) &&
      ran.warning.out === "ran\n" &&
      ran.warning.errors.length === 0,
    "a warning is shown and the program runs",
    show(ran.warning),
  );
  check(
    /index out of bounds/.test(ran.panics.err) &&
      /panic\.rs:3/.test(ran.panics.err) &&
      ran.panics.errors.length === 1,
    "a panic prints its message and is an error",
    show(ran.panics),
  );
  check(
    /status 3/.test(ran.exits.errors.join()),
    "process::exit(3) is a non-zero exit",
    show(ran.exits),
  );
  check(
    ran.stopped.errors.some((e) => e.startsWith("Stopped")) &&
      ran.stopped.ms < 15000,
    "Stop ends a loop that never would",
    show(ran.stopped),
  );
  console.log(
    `  first run ${ran.first.ms} ms (fetching and compiling rustc), then ${ran.again.ms} ms`,
  );
  code = finish();
} catch (error) {
  console.error(error);
} finally {
  await browser.close();
}
process.exit(code);
