/**
 * The page's one compiler.
 *
 * Started when someone first has a C++ file open, because the toolchain is a
 * hundred megabytes and nobody who only writes Python should pay for it. It is
 * never torn down: instantiating it again is the whole cost of a first run.
 */
import CompileWorker from "./compile.worker?worker";
import type { CompileRequest, CompileResponse } from "./compile.worker";

let worker: Worker | undefined;
let next = 0;
const pendingCompiles = new Map<
  number,
  { resolve: (r: Extract<CompileResponse, { type: "result" }>) => void; reject: (reason: Error) => void; progress?: (f: number) => void }
>();

const startWorker = () => {
  if (worker) return worker;
  worker = new CompileWorker();
  worker.addEventListener("message", (event: MessageEvent<CompileResponse>) => {
    const message = event.data;
    const holder = pendingCompiles.get(message.id);
    if (!holder) return;
    if (message.type === "progress") holder.progress?.(message.fraction);
    else {
      pendingCompiles.delete(message.id);
      holder.resolve(message);
    }
  });
  // Its code couldn't be fetched, say. Whoever compiles next has another one made.
  worker.addEventListener("error", () => {
    worker?.terminate();
    worker = undefined;
    for (const { reject } of pendingCompiles.values()) reject(new Error("the C++ compiler could not be loaded"));
    pendingCompiles.clear();
  });
  return worker;
};

export type CompileResult = { wasm: Uint8Array | null; log: string };

/** Fetch and instantiate the toolchain ahead of the first run. */
export const warm = () => {
  void compile(
    { files: { "warm.c": "int main(void){return 0;}" }, sources: ["warm.c"], directory: "", language: "c" },
  ).catch(() => undefined);
};

export const compile = (
  request: Omit<CompileRequest, "id">,
  progress?: (fraction: number) => void,
): Promise<CompileResult> =>
  new Promise((resolve, reject) => {
    const id = next++;
    pendingCompiles.set(id, { resolve: ({ wasm, log }) => resolve({ wasm, log }), reject, progress });
    startWorker().postMessage({ ...request, id } satisfies CompileRequest);
  });
