/** What the tests of `CppKernel.ts` call: runs whose compiler never comes. Imported as a type only. */
import { vi } from "vitest";
import CppKernel from "./CppKernel";

/**
 * Two C++ programs are run, one after the other. The compiler's worker can't be loaded,
 * or it is and never answers, and each run is stopped. How each run ended, and how
 * often a compiler was asked for.
 */
export const runWithNoCompiler = async (how: "can't be loaded" | "never answers, and is stopped") => {
  let made = 0;
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      constructor() {
        super();
        made += 1;
        if (how === "can't be loaded") setTimeout(() => this.dispatchEvent(new Event("error")), 10);
      }
      postMessage() {}
      terminate() {}
    },
  );
  const kernel = new CppKernel({ fs: { get: () => undefined, listDirectory: () => [] }, input: () => "", onStop: () => undefined });
  const ended: unknown[] = [];
  for (let n = 0; n < 2; n += 1) {
    const job = kernel.run({ code: "int main() {}", path: "main.cpp" });
    await new Promise((wake) => setTimeout(wake, 100));
    if (how !== "can't be loaded") job.interrupt();
    const outputs = await Promise.race([job.result, new Promise<undefined>((wake) => setTimeout(wake, 1_000))]);
    ended.push(outputs === undefined ? "still running" : outputs.map((one) => (one.output_type === "error" ? `${one.ename}: ${one.evalue}` : one.output_type)).join());
  }
  return { ended, made };
};
