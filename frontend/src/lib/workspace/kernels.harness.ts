/**
 * What `kernels.ts`'s tests call: a C++ program run by the runner a page has, whose
 * compiler and worker are stand-ins: it ends at once, with the files it wrote.
 * Imported by `kernels.ts` as a type only.
 */
import { vi } from "vitest";
import type { CompileRequest, CompileResponse } from "../kernels/cpp/compile.worker";
import type { RunRequest, RunResponse } from "../kernels/cpp/run.worker";
import type { Output } from "../kernels/python";
import { holding } from "./holding";
import { cppRunnerFor } from "./kernels";
import { OpenFile } from "./open-file.svelte";
import { openFilesOverride } from "./override";
import { createWorld, pass } from "./world.harness";

/** What the next program writes, given the files it was started with. */
let program: (files: Record<string, Uint8Array>) => Record<string, string> = () => ({});
/** What happens as it runs. */
let meanwhile: () => Promise<void> = async () => undefined;

/** The compiler's worker, and those that run a program: a program ends at once. */
class FakeWorker {
  #tell: (event: unknown) => void = () => undefined;
  terminate() {}
  addEventListener(type: string, listener: (event: unknown) => void) {
    if (type === "message") this.#tell = listener;
  }
  postMessage(request: CompileRequest | RunRequest) {
    const answer = async () => {
      if ("sources" in request) return { type: "result", id: request.id, log: "", wasm: new Uint8Array() } satisfies CompileResponse;
      await meanwhile();
      const writtenFiles = Object.entries(program(request.files)).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }));
      return { type: "exit", code: 0, writtenFiles } satisfies RunResponse;
    };
    setTimeout(async () => this.#tell({ data: await answer() }), 10);
  }
}

const lastLine = (output: Output.Specific) =>
  output.output_type === "stream" ? String(output.text).trimEnd() : output.output_type === "error" ? `${output.ename}: ${output.evalue}` : output.output_type;

/**
 * A C++ program writes `one` and `two` as it ends, while the backend is away, and
 * `two` is open in a tab. `isStopped`: its person presses Stop, and types in `two`.
 * Then the backend is back. What the terminal said the program waits for, all that it
 * had printed as it ended, and what the files say in the end.
 */
export const endWhileTheBackendIsAway = async (isStopped: boolean) => {
  vi.stubGlobal("Worker", FakeWorker);
  const { server, openPage, backendAway } = createWorld({ one: "1\n", two: "2\n" });
  const page = await openPage();
  const file = new OpenFile({ id: "E-two", path: "two" } as never, page.rooms, {}, page.workspace, false);
  file.share("2\n", server.versionIds("two")[0]!);
  await pass(3_000);
  for (const name of ["one", "two"]) await page.workspace.read(name);
  const override = openFilesOverride({ mapping: { of: (path: string) => `E-${path}` } as never, openFiles: new Map([["E-two", file]]) });
  const runner = cppRunnerFor(page.workspace, override);
  backendAway(true, [page]);

  program = () => ({ one: "1 by the program\n", two: "2 by the program\n" });
  const printed: string[] = [];
  let waitsFor: string | undefined;
  let job: { result: Promise<Output.Specific[]>; interrupt: () => void } | undefined;
  const run = runner.use(async (kernel) => {
    holding.by(kernel, (wait) => (waitsFor = wait && `${wait.doing} ${wait.path}`));
    job = kernel.run({ code: "int main() {}", path: "main.cpp" });
    printed.push(...(await job.result).map(lastLine));
  });
  await pass(5_000);
  const waited = waitsFor;
  if (isStopped) {
    job!.interrupt();
    await pass(1_000);
    await run;
    page.type("typed after Stop\n", { name: "two" });
    await pass(20_000);
  }
  backendAway(false, [page]);
  await pass(60_000);
  await run;
  return { waited, stillWaits: waitsFor !== undefined, printed, one: server.text("one"), two: server.text("two") };
};

/**
 * A C++ program adds a line to `closed` and to `open`, which is open in a tab, and makes
 * `made`. As it runs, a classmate types in the first two, and makes a file of that name
 * too. It also adds a line to its own source, in which they had typed since Run was pressed. What the terminal said, what the files say in the end, and what was kept in the
 * history of whoever ran it.
 */
export const endBesideAClassmate = async () => {
  vi.stubGlobal("Worker", FakeWorker);
  const { server, openPage } = createWorld({ closed: "a\n", open: "a\n", "main.cpp": "int main() {}\n// CLASSMATE\n" });
  const classmate = await openPage(undefined, { by: "classmate" });
  const page = await openPage();
  for (const name of ["closed", "open", "main.cpp"]) await page.workspace.read(name);
  const file = new OpenFile({ id: "E-open", path: "open" } as never, page.rooms, {}, page.workspace, false);
  file.share("a\n", server.versionIds("open")[0]!);
  await pass(3_000);
  const override = openFilesOverride({ mapping: { of: (path: string) => `E-${path}` } as never, openFiles: new Map([["E-open", file]]) });

  program = (files) => ({ made: "row\n", ...Object.fromEntries(["closed", "main.cpp", "open"].map((name) => [name, `${new TextDecoder().decode(files[name])}row\n`])) });
  meanwhile = async () => {
    meanwhile = async () => undefined;
    for (const name of ["closed", "open"]) {
      await classmate.open(name);
      classmate.type("CLASSMATE\n", { name });
    }
    classmate.workspace.create("made", "CLASSMATE\n");
    await pass(3_000);
  };
  const printed: string[] = [];
  const run = cppRunnerFor(page.workspace, override).use(async (kernel) => void printed.push(...(await kernel.run({ code: "int main() {}\n", path: "main.cpp" }).result).map(lastLine)));
  await pass(60_000);
  await run;
  return { printed, source: server.text("main.cpp"), closed: server.text("closed"), open: server.text("open"), made: server.text("made"), inHistory: [...server.refused] };
};
