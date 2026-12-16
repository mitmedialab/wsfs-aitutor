/**
 * Backend tests in the editor's Testing view, run on the warm pytest server
 * (backend/quicktest): a ▶ beside every `test_*` in `backend/**​/__tests__/*.py`,
 * results and failures in place, one test in about half a second.
 *
 * Discovery is static -- a module-level `def test_*` / `async def test_*` is a
 * test -- so the tree is there before any server is, and follows the file as
 * you type. A run hands pytest node ids to `backend/quicktest/client.py --json`
 * and maps the events it streams back onto the tree.
 */
import * as vscode from "vscode";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const TEST_FILES = "backend/**/__tests__/*.py";
const NOT_TESTS = new Set(["__init__.py", "fixture.py"]);
const TEST_DEF = /^(?:async[ \t]+)?def[ \t]+(test_\w*)[ \t]*\(/gm;

type Kind = "dir" | "file" | "test";
interface Meta {
  kind: Kind;
  backend: string;
  /** What pytest is given: a directory, a file, or `file::test`, relative to `backend/`. */
  nodeid: string;
}

type Event =
  | { event: "output"; text: string }
  | { event: "started"; nodeid: string }
  | {
      event: "test";
      nodeid: string;
      outcome: "passed" | "failed" | "error" | "skipped";
      duration: number;
      message?: string;
      longrepr?: string;
      /** What the test printed and logged, in labelled sections. */
      output?: string;
      location?: { path: string; line: number; message: string } | null;
    }
  | { event: "debugging"; host: string; port: number }
  | { event: "exit"; code: number };

export function activate(context: vscode.ExtensionContext): void {
  const backends = (vscode.workspace.workspaceFolders ?? [])
    .map((folder) => ({ folder, backend: path.join(folder.uri.fsPath, "backend") }))
    .filter(({ backend }) => fs.existsSync(path.join(backend, "quicktest", "client.py")));
  if (backends.length === 0) return;

  const controller = vscode.tests.createTestController("backendTests", "Backend tests (warm)");
  context.subscriptions.push(controller);

  const meta = new WeakMap<vscode.TestItem, Meta>();
  const byId = new Map<string, vscode.TestItem>();
  const key = (backend: string, nodeid: string) => `${backend}|${nodeid}`;

  const clientOf = (backend: string) => path.join(backend, "quicktest", "client.py");

  /**
   * The directory holding the `debugpy` that the Python Debugger extension
   * ships, or `undefined`. A debug run imports it when the backend's venv has
   * none of its own, and it is the same debugpy the editor attaches with.
   */
  function bundledDebugpy(): string | undefined {
    const debuggerExtension = vscode.extensions.getExtension("ms-python.debugpy");
    if (!debuggerExtension) return undefined;
    const libs = path.join(debuggerExtension.extensionPath, "bundled", "libs");
    return fs.existsSync(path.join(libs, "debugpy")) ? libs : undefined;
  }

  // ── the tree ────────────────────────────────────────────────────────────────

  /** The collection a file's item belongs in: one item per directory, with
   *  `__tests__` folded away so `routes/chat/__tests__/x.py` sits under
   *  `routes › chat`. With several checkouts open, each gets a root. */
  function parentOf(backend: string, rel: string): vscode.TestItemCollection {
    let collection = controller.items;
    if (backends.length > 1) {
      const id = key(backend, ".");
      let root = byId.get(id);
      if (!root) {
        root = controller.createTestItem(id, path.basename(path.dirname(backend)), vscode.Uri.file(backend));
        meta.set(root, { kind: "dir", backend, nodeid: "." });
        byId.set(id, root);
        collection.add(root);
      }
      collection = root.children;
    }
    const dirs: string[] = [];
    for (const segment of path.dirname(rel).split(path.sep)) {
      if (segment === "." || segment === "") continue;
      dirs.push(segment);
      if (segment === "__tests__") continue;
      const nodeid = dirs.join("/");
      const id = key(backend, nodeid);
      let item = byId.get(id);
      if (!item) {
        item = controller.createTestItem(id, segment, vscode.Uri.file(path.join(backend, ...dirs)));
        meta.set(item, { kind: "dir", backend, nodeid });
        byId.set(id, item);
        collection.add(item);
      }
      collection = item.children;
    }
    return collection;
  }

  function backendOf(file: string): string | undefined {
    return backends.find(({ backend }) => file.startsWith(backend + path.sep))?.backend;
  }

  function remove(item: vscode.TestItem): void {
    item.children.forEach(remove);
    byId.delete(item.id);
    (item.parent?.children ?? controller.items).delete(item.id);
  }

  function parse(uri: vscode.Uri, text?: string): void {
    const file = uri.fsPath;
    const backend = backendOf(file);
    if (!backend || NOT_TESTS.has(path.basename(file)) || file.includes(`${path.sep}.venv${path.sep}`)) return;
    const rel = path.relative(backend, file);
    const nodeid = rel.split(path.sep).join("/");
    const id = key(backend, nodeid);

    if (text === undefined) {
      const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
      try {
        text = open ? open.getText() : fs.readFileSync(file, "utf8");
      } catch {
        const gone = byId.get(id);
        if (gone) remove(gone);
        return;
      }
    }

    const tests: vscode.TestItem[] = [];
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
    const lineAt = (offset: number) => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    for (const match of text.matchAll(TEST_DEF)) {
      const name = match[1];
      const testId = key(backend, `${nodeid}::${name}`);
      const test = byId.get(testId) ?? controller.createTestItem(testId, name, uri);
      const line = lineAt(match.index ?? 0);
      test.range = new vscode.Range(line, 0, line, match[0].length);
      meta.set(test, { kind: "test", backend, nodeid: `${nodeid}::${name}` });
      tests.push(test);
    }

    let fileItem = byId.get(id);
    if (tests.length === 0) {
      if (fileItem) remove(fileItem);
      return;
    }
    if (!fileItem) {
      fileItem = controller.createTestItem(id, path.basename(file), uri);
      meta.set(fileItem, { kind: "file", backend, nodeid });
      byId.set(id, fileItem);
      parentOf(backend, rel).add(fileItem);
    }
    const kept = new Set(tests.map((t) => t.id));
    fileItem.children.forEach((child) => {
      if (!kept.has(child.id)) byId.delete(child.id);
    });
    for (const test of tests) byId.set(test.id, test);
    fileItem.children.replace(tests);
  }

  async function discover(): Promise<void> {
    for (const { folder } of backends) {
      const files = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, TEST_FILES),
        "**/{.venv,node_modules}/**",
      );
      for (const uri of files) parse(uri);
    }
  }

  controller.resolveHandler = async (item) => {
    if (!item) await discover();
  };

  for (const { folder } of backends) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, TEST_FILES));
    watcher.onDidCreate((uri) => parse(uri));
    watcher.onDidChange((uri) => parse(uri));
    watcher.onDidDelete((uri) => parse(uri));
    context.subscriptions.push(watcher);
  }

  // Re-read a test file as it is typed in, so the ▶ stays on its `def`.
  const pending = new Map<string, NodeJS.Timeout>();
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument(({ document }) => {
      const file = document.uri.fsPath;
      if (!file.endsWith(".py") || !file.includes(`${path.sep}__tests__${path.sep}`) || !backendOf(file)) return;
      clearTimeout(pending.get(file));
      pending.set(
        file,
        setTimeout(() => {
          pending.delete(file);
          parse(document.uri, document.getText());
        }, 250),
      );
    }),
  );

  // ── running ─────────────────────────────────────────────────────────────────

  function leavesOf(item: vscode.TestItem, into: vscode.TestItem[] = []): vscode.TestItem[] {
    if (meta.get(item)?.kind === "test") into.push(item);
    else item.children.forEach((child) => leavesOf(child, into));
    return into;
  }

  /** The item an event is about: a parametrized `test[x]` is reported on `test`. */
  function itemFor(backend: string, nodeid: string): vscode.TestItem | undefined {
    return byId.get(key(backend, nodeid.replace(/\[.*\]$/, "")));
  }

  function messageFor(event: Extract<Event, { event: "test" }>): vscode.TestMessage {
    // What it printed goes with the failure, where it is read: the peek.
    const said = (event.longrepr || event.message || event.outcome) + (event.output ? `\n\n${event.output}` : "");
    const message = new vscode.TestMessage(said);
    if (event.location) {
      message.location = new vscode.Location(
        vscode.Uri.file(event.location.path),
        new vscode.Position(Math.max(0, event.location.line - 1), 0),
      );
    }
    return message;
  }

  /**
   * Attach the Python debugger to a run that is waiting for one.
   *
   * Stopping the debugger stops the run: an attach session that ends leaves
   * the process running, and a test nobody is watching any more is one that
   * should not go on holding the server.
   */
  async function attach(
    run: vscode.TestRun,
    folder: vscode.WorkspaceFolder,
    where: { host: string; port: number },
    stop: () => void,
  ): Promise<void> {
    const name = `Backend test (${where.port})`;
    const ended = vscode.debug.onDidTerminateDebugSession((session) => {
      if (session.name !== name) return;
      ended.dispose();
      // A run that finished ends the session too, at about the moment its
      // last results are on their way: give them a moment before stopping.
      setTimeout(stop, 1000);
    });
    const started = await vscode.debug.startDebugging(
      folder,
      { type: "debugpy", request: "attach", name, connect: where, justMyCode: false },
      { testRun: run },
    );
    if (!started) {
      ended.dispose();
      run.appendOutput("Could not start the Python debugger (is the Python Debugger extension installed?)\r\n");
      stop();
    }
  }

  async function runOn(
    run: vscode.TestRun,
    { folder, backend }: { folder: vscode.WorkspaceFolder; backend: string },
    args: string[],
    leaves: vscode.TestItem[],
    token: vscode.CancellationToken,
    debug: boolean,
  ): Promise<void> {
    for (const leaf of leaves) run.enqueued(leaf);
    const flags = debug ? ["--json", "--debug"] : ["--json"];
    const debugpy = debug ? bundledDebugpy() : undefined;
    const env = debugpy ? { ...process.env, QUICKTEST_DEBUGPY_PATH: debugpy } : process.env;
    const child = spawn("python3", [clientOf(backend), ...flags, ...args], { cwd: backend, env });
    const stop = () => {
      if (child.exitCode === null) child.kill("SIGTERM");
    };
    const cancel = token.onCancellationRequested(stop);
    child.stderr.on("data", (data: Buffer) => run.appendOutput(data.toString().replace(/\r?\n/g, "\r\n")));

    const reported = new Set<vscode.TestItem>();
    /** Parametrized tests: every case lands on one item, so report it once, worst case first. */
    const cases = new Map<vscode.TestItem, Extract<Event, { event: "test" }>[]>();
    let output = "";
    let code: number | undefined;
    /** The test running now, which live output is attached to. Runs are one at a time. */
    let running: vscode.TestItem | undefined;

    const report = (item: vscode.TestItem, event: Extract<Event, { event: "test" }>, ms: number) => {
      reported.add(item);
      switch (event.outcome) {
        case "passed":
          return run.passed(item, ms);
        case "skipped":
          return run.skipped(item);
        case "failed":
          return run.failed(item, messageFor(event), ms);
        case "error":
          return run.errored(item, messageFor(event), ms);
      }
    };

    const lines = readline.createInterface({ input: child.stdout });
    for await (const line of lines) {
      let event: Event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.event === "output") {
        output += event.text;
        run.appendOutput(event.text.replace(/\r?\n/g, "\r\n"), undefined, running);
      } else if (event.event === "debugging") {
        void attach(run, folder, { host: event.host, port: event.port }, stop);
      } else if (event.event === "started") {
        const item = itemFor(backend, event.nodeid);
        running = item;
        if (item && !reported.has(item)) run.started(item);
      } else if (event.event === "test") {
        running = undefined;
        const item = itemFor(backend, event.nodeid);
        if (!item) continue;
        if (/\[.*\]$/.test(event.nodeid)) {
          cases.set(item, [...(cases.get(item) ?? []), event]);
        } else {
          report(item, event, event.duration * 1000);
          // A test module that failed to import: every test in it errored.
          if (meta.get(item)?.kind === "file") for (const leaf of leavesOf(item)) report(leaf, event, 0);
        }
      } else if (event.event === "exit") {
        code = event.code;
      }
    }
    await new Promise((resolve) => (child.exitCode !== null ? resolve(null) : child.on("close", resolve)));
    cancel.dispose();

    const rank = { error: 3, failed: 2, passed: 1, skipped: 0 } as const;
    for (const [item, events] of cases) {
      const worst = events.reduce((a, b) => (rank[b.outcome] > rank[a.outcome] ? b : a));
      report(item, worst, events.reduce((sum, e) => sum + e.duration, 0) * 1000);
    }

    // Nothing reported for a test that was asked for, and pytest did not
    // finish normally (the app failed to import, a usage error, the server
    // died): say why on each of them rather than leaving them blank.
    if (!token.isCancellationRequested && code !== 0 && code !== 1 && code !== 5) {
      const why = new vscode.TestMessage(output.trim() || `the run ended with code ${code ?? "(none)"}`);
      for (const leaf of leaves) if (!reported.has(leaf)) run.errored(leaf, why);
    }
  }

  async function runHandler(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    debug = false,
  ): Promise<void> {
    const run = controller.createTestRun(request);
    try {
      for (const { folder, backend } of backends) {
        const mine = (items: readonly vscode.TestItem[]) => items.filter((i) => meta.get(i)?.backend === backend);
        const all: vscode.TestItem[] = [];
        controller.items.forEach((i) => all.push(i));
        const included = request.include ? mine(request.include) : mine(all);
        if (included.length === 0) continue;
        const args = request.include
          ? included.map((i) => meta.get(i)!.nodeid).filter((n) => n !== ".")
          : [];
        for (const excluded of mine(request.exclude ?? [])) args.push("--deselect", meta.get(excluded)!.nodeid);
        const leaves = included.flatMap((i) => leavesOf(i));
        await runOn(run, { folder, backend }, args, leaves, token, debug);
        if (token.isCancellationRequested) break;
      }
    } finally {
      run.end();
    }
  }

  controller.createRunProfile("Run", vscode.TestRunProfileKind.Run, (request, token) => runHandler(request, token), true);
  /**
   * The same run, under the Python debugger: the run's process waits for it
   * to attach before pytest starts, so a breakpoint on a test's first line is
   * hit. Breakpoints in the app's code work too -- it is the same process.
   */
  controller.createRunProfile(
    "Debug",
    vscode.TestRunProfileKind.Debug,
    (request, token) => runHandler(request, token, true),
    true,
  );

  // ── commands ────────────────────────────────────────────────────────────────

  const client = (backend: string, ...args: string[]) =>
    new Promise<string>((resolve) => {
      const child = spawn("python3", [clientOf(backend), ...args], { cwd: backend, env: process.env });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.on("close", () => resolve(out.trim()));
    });

  context.subscriptions.push(
    vscode.commands.registerCommand("backendTests.restartServer", async () => {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Restarting the warm test server…" },
        () => Promise.all(backends.map(({ backend }) => client(backend, "--restart"))),
      );
    }),
    vscode.commands.registerCommand("backendTests.showLog", async () => {
      const log = await client(backends[0].backend, "--log-path");
      if (fs.existsSync(log)) await vscode.window.showTextDocument(vscode.Uri.file(log));
      else vscode.window.showInformationMessage("The warm test server has not written a log yet.");
    }),
  );

  void discover();
}

export function deactivate(): void {}
