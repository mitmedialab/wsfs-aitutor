/**
 * Running a crate's `#[test]` functions, as `cargo test` would, where the
 * standard library aborts on a panic.
 *
 * The toolchain's standard library is built with `panic=abort`, and WASI
 * cannot start a subprocess, so libtest cannot run a test in a process of its
 * own as it usually does under `panic=abort`. Run in-process
 * (`--force-run-in-process`), the first failing test would abort the whole
 * harness: no summary, and none of the tests after it. So the worker lists
 * the tests, runs each in a process of its own from the one compiled module,
 * and reports them as cargo does. This module is the part that is not
 * processes: reading the list, judging each test, and the report.
 *
 * `#[should_panic]` tests: libtest ignores them on every WebAssembly target,
 * since it cannot catch a panic there. So their attribute is blanked out
 * before the harness is compiled (`withoutShouldPanic`), libtest runs them as
 * ordinary tests, and each is judged by what its source said
 * (`shouldPanic`): it passes when it aborts with the panic it expected.
 */

/** Whether a crate's run should be its tests: `root` (the crate root) has no `main`, and it or one of `others` (the crate's other files) has `#[test]` functions. */
export const isTestCrate = (root: string, others: string[]) =>
  !/\bfn\s+main\s*\(/.test(stripComments(root)) &&
  [root, ...others].some((source) => /#\[\s*test\s*\]/.test(stripComments(source)));

/**
 * Whether a crate root has a `main` and tests as well, as a Rustlings
 * exercise does: Run runs `main`, so its tests are offered apart (Test, in
 * the terminal). A `#[cfg(test)]` counts as tests, for `#[cfg(test)] mod
 * tests;` with the tests in a file beside it.
 */
export const hasTestsBesideMain = (root: string) => {
  const code = stripComments(root);
  return /\bfn\s+main\s*\(/.test(code) && /#\[\s*(test|cfg\s*\(\s*test\s*\))\s*\]/.test(code);
};

/** `source` without its comments, so a `fn main` or `#[test]` in one does not count. Strings are left as they are. */
export const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/** The tests in the output of `<harness> --list --format=terse`: a `name: test` line each. */
export const listed = (output: string) =>
  output
    .split("\n")
    .map((line) => /^(.+): test$/.exec(line.trim())?.[1])
    .filter((name): name is string => name !== undefined);

/**
 * The `#[should_panic]` tests in `sources`, by function name: the text the
 * panic must contain (`expected = "..."`), or "" for any panic. A name is a
 * function's last path segment, so two modules' functions of one name share
 * an entry, the first one found.
 */
export const shouldPanic = (sources: string[]) => {
  // Nothing of its own to begin with: a test may be called `constructor`.
  const found: Record<string, string> = Object.create(null);
  const attribute =
    /#\[\s*should_panic(?:\s*\(\s*expected\s*=\s*"((?:[^"\\]|\\.)*)"\s*\))?\s*\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const source of sources)
    for (const [, expected, name] of stripComments(source).matchAll(attribute))
      found[name] ??= (expected ?? "").replace(/\\(.)/g, "$1");
  return found;
};

/**
 * `source` with its `#[should_panic]` attributes blanked out, a space for each
 * character but newlines, so that every line and column stays where it was
 * for the compiler's messages.
 */
export const withoutShouldPanic = (source: string) =>
  source.replace(SHOULD_PANIC, (attribute) => attribute.replace(/[^\n]/g, " "));

const SHOULD_PANIC = /#\[\s*should_panic(?:\s*\(\s*expected\s*=\s*"(?:[^"\\]|\\.)*"\s*\))?\s*\]/g;

export type Outcome = "ok" | "FAILED" | "ignored";

/**
 * How one test went, from its process: the exit code, what libtest's JSON
 * said of it (`ok`, `failed` or `ignored`, or nothing if the process aborted
 * before it could say), and what it wrote to stderr, for a `should_panic`
 * test's message. `expected` is the test's `shouldPanic` entry, if it has one.
 */
export const judge = (code: number, event: string | undefined, stderr: string, expected: string | undefined): Outcome => {
  if (event === "ignored") return "ignored";
  if (expected !== undefined)
    return code !== 0 && /panicked at/.test(stderr) && stderr.includes(expected) ? "ok" : "FAILED";
  return code === 0 && event !== "failed" ? "ok" : "FAILED";
};

/**
 * One test's stdout, split: libtest's JSON events (a line each, under
 * `--format=json`) and what the test itself printed (with `--nocapture`, in
 * between). Returns the test's final event (`ok`, `failed`, `ignored`) and
 * its own output.
 */
export const split = (stdout: string) => {
  let event: string | undefined;
  const own: string[] = [];
  for (const line of stdout.split(/(?<=\n)/)) {
    const parsed = parseEvent(line);
    if (parsed === undefined) own.push(line);
    else if (parsed.type === "test" && parsed.event !== "started") event = parsed.event;
  }
  return { event, output: own.join("") };
};

const parseEvent = (line: string): { type: string; event: string } | undefined => {
  if (!line.startsWith("{")) return undefined;
  try {
    const value = JSON.parse(line);
    return (value?.type === "test" || value?.type === "suite") && typeof value.event === "string" ? value : undefined;
  } catch {
    return undefined;
  }
};

/**
 * What a failed test printed, without the kernel's note that the aborted
 * program trapped, and for a `should_panic` test (`expected`), why it failed,
 * as cargo says it.
 */
export const failureText = (output: string, expected?: string) => {
  const text = output
    .split("\n")
    .filter((line) => !/^error: the program trapped/.test(line))
    .join("\n")
    .trim();
  if (expected === undefined) return text;
  const note = !/panicked at/.test(output)
    ? "note: test did not panic as expected"
    : `note: panic did not contain expected string\n expected substring: ${JSON.stringify(expected)}`;
  return text ? `${text}\n${note}` : note;
};

/** The last line of the report, as cargo writes it. */
export const summary = (passed: number, failed: number, ignored: number) =>
  `test result: ${failed ? "FAILED" : "ok"}. ${passed} passed; ${failed} failed; ${ignored} ignored`;

declare namespace shouldPanic {
  /** any panic, an expected message, attributes in between, and one commented out */
  export type Attributes = Table<
    typeof shouldPanic,
    [
      [
        args: [
          sources: [
            '#[test]\n#[should_panic]\nfn divides_by_zero() {}\n\n#[test]\n#[should_panic(expected = "less than or equal to 100")]\n#[ignore]\npub fn greater_than_100() {}\n\n// #[should_panic]\nfn commented_out() {}',
          ],
        ],
        expected: { divides_by_zero: ""; greater_than_100: "less than or equal to 100" },
      ],
      [args: [sources: ["#[test]\nfn adds() {}"]], expected: {}],
    ]
  >;
}

declare namespace split {
  /** libtest's events and the test's own output, apart; an aborted test says nothing of how it ended */
  export type Streams = Table<
    typeof split,
    [
      [
        args: [
          stdout: '{ "type": "suite", "event": "started", "test_count": 1 }\n{ "type": "test", "event": "started", "name": "tests::adds" }\nfour is 4\n{ "type": "test", "name": "tests::adds", "event": "ok" }\n{ "type": "suite", "event": "ok", "passed": 1 }\n',
        ],
        expected: { event: "ok"; output: "four is 4\n" },
      ],
      [args: [stdout: '{ "type": "test", "event": "started", "name": "t" }\n'], expected: { event: undefined; output: "" }],
    ]
  >;
}

declare namespace isTestCrate {
  /** tests run when there are some and no main to run instead */
  export type Crates = Table<
    typeof isTestCrate,
    [
      [args: [root: "pub fn add(a: i32, b: i32) -> i32 { a + b }\n#[test]\nfn adds() {}", others: []], expected: true],
      [args: [root: "fn main() {}\n#[test]\nfn adds() {}", others: []], expected: false],
      [args: [root: "fn main() {}", others: []], expected: false],
      [args: [root: "mod tests;", others: ["#[test] fn adds() {}"]], expected: true],
      [args: [root: "// fn main() {}\n#[test] fn adds() {}", others: []], expected: true],
      [args: [root: "fn main() {} // #[test]", others: []], expected: false],
    ]
  >;
}

declare namespace hasTestsBesideMain {
  /** a main with tests (inline, or a test module elsewhere) is offered Test; a main alone, tests alone, or commented-out ones are not */
  export type Roots = Table<
    typeof hasTestsBesideMain,
    [
      [args: [root: "fn main() {}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn you_can_assert() {}\n}"], expected: true],
      [args: [root: "fn main() {}\n#[test] fn adds() {}"], expected: true],
      [args: [root: "fn main() {}\n#[cfg(test)]\nmod tests;"], expected: true],
      [args: [root: "fn main() {}"], expected: false],
      [args: [root: "#[test]\nfn adds() {}"], expected: false],
      [args: [root: "fn main() {} // #[test]"], expected: false],
      [args: [root: "/* fn main() {} */\n#[test] fn adds() {}"], expected: false],
    ]
  >;
}

declare namespace listed {
  /** the names in `--list --format=terse` output, benchmarks left out */
  export type Lists = Table<
    typeof listed,
    [
      [args: [output: "tests::adds: test\ntests::fails: test\n"], expected: ["tests::adds", "tests::fails"]],
      [args: [output: "fast: bench\nadds: test\n\n"], expected: ["adds"]],
      [args: [output: ""], expected: []],
    ]
  >;
}

declare namespace judge {
  /** an ordinary test passes when its process exits 0; a should_panic test when it panics with what it expected */
  export type Outcomes = Table<
    typeof judge,
    [
      [args: [code: 0, event: "ok", stderr: "", expected: undefined], expected: "ok"],
      [args: [code: 134, event: undefined, stderr: "thread 'adds' panicked at a.rs:3:5:\nleft: 4", expected: undefined], expected: "FAILED"],
      [args: [code: 101, event: "failed", stderr: "", expected: undefined], expected: "FAILED"],
      [args: [code: 0, event: "ignored", stderr: "", expected: undefined], expected: "ignored"],
      [args: [code: 134, event: undefined, stderr: "thread 't' panicked at a.rs:2:5:\nattempt to divide by zero", expected: ""], expected: "ok"],
      [args: [code: 134, event: undefined, stderr: "thread 't' panicked at a.rs:2:5:\nless than or equal to 100", expected: "less than or equal to 100"], expected: "ok"],
      [args: [code: 134, event: undefined, stderr: "thread 't' panicked at a.rs:2:5:\ngreater than 1", expected: "less than or equal to 100"], expected: "FAILED"],
      [args: [code: 0, event: undefined, stderr: "", expected: ""], expected: "FAILED"],
      [args: [code: 0, event: "ok", stderr: "", expected: "less than or equal to 100"], expected: "FAILED"],
    ]
  >;
}

declare namespace withoutShouldPanic {
  /** the attribute becomes spaces, and the lines around it do not move */
  export type Blanked = Table<
    typeof withoutShouldPanic,
    [
      [args: [source: "#[test]\n#[should_panic]\nfn a() {}"], expected: "#[test]\n               \nfn a() {}"],
      [args: [source: '#[should_panic(expected = "x]")] fn b() {}'], expected: "                                 fn b() {}"],
      [args: [source: "#[test]\nfn c() {}"], expected: "#[test]\nfn c() {}"],
    ]
  >;
}

declare namespace failureText {
  /** the trap note goes; a should_panic test says why it failed */
  export type Texts = Table<
    typeof failureText,
    [
      [args: [output: "left: 4\nerror: the program trapped (unreachable)\n"], expected: "left: 4"],
      [args: [output: "", expected: "boom"], expected: "note: test did not panic as expected"],
      [
        args: [output: "thread 'main' panicked at a.rs:1:1:\nother\n", expected: "boom"],
        expected: 'thread \'main\' panicked at a.rs:1:1:\nother\nnote: panic did not contain expected string\n expected substring: "boom"',
      ],
    ]
  >;
}

declare namespace summary {
  /** cargo's last line */
  export type Lines = Table<
    typeof summary,
    [
      [args: [passed: 3, failed: 0, ignored: 1], expected: "test result: ok. 3 passed; 0 failed; 1 ignored"],
      [args: [passed: 2, failed: 1, ignored: 0], expected: "test result: FAILED. 2 passed; 1 failed; 0 ignored"],
    ]
  >;
}

import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
