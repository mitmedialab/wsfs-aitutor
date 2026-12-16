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
const waiting = new Map<
  number,
  { done: (r: Extract<CompileResponse, { type: "done" }>) => void; progress?: (f: number) => void }
>();

const started = () => {
  if (worker) return worker;
  worker = new CompileWorker();
  worker.addEventListener("message", (event: MessageEvent<CompileResponse>) => {
    const message = event.data;
    const holder = waiting.get(message.id);
    if (!holder) return;
    if (message.type === "progress") holder.progress?.(message.fraction);
    else {
      waiting.delete(message.id);
      holder.done(message);
    }
  });
  return worker;
};

export type Compiled = { wasm: Uint8Array | null; log: string };

/** Fetch and instantiate the toolchain ahead of the first run. */
export const warm = () => {
  void compile(
    { files: { "warm.c": "int main(void){return 0;}" }, sources: ["warm.c"], directory: "", language: "c" },
  );
};

export const compile = (
  request: Omit<CompileRequest, "id">,
  progress?: (fraction: number) => void,
): Promise<Compiled> =>
  new Promise((resolve) => {
    const id = next++;
    waiting.set(id, { done: ({ wasm, log }) => resolve({ wasm, log }), progress });
    started().postMessage({ ...request, id } satisfies CompileRequest);
  });
