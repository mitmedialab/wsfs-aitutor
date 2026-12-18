/**
 * Clang and lld, built for WebAssembly, behind a message.
 *
 * ONE OF THESE FOR THE WHOLE PAGE (see `compiler.ts`): the toolchain is a
 * hundred megabytes that the browser has to download, compile and instantiate,
 * and doing that once per run would make every run as slow as the first.
 */
import * as clang from "@yowasp/clang";
import runtime from "./runtime.cc?raw";

const { Exit } = clang;
/** The bundle exports `runClang`; its published types only list `commands`. */
const { runClang } = clang as unknown as { runClang: clang.Command };

export type CompileRequest = {
  id: number;
  /** Source files by path, relative to the directory the compiler runs in. */
  files: Record<string, string>;
  /** Paths of the files to compile; the rest are there to be `#include`d. */
  sources: string[];
  /** The directory (relative) that `#include "x.h"` is searched from. */
  directory: string;
  language: "c" | "c++";
};

export type CompileResponse =
  | { type: "progress"; id: number; fraction: number }
  | { type: "result"; id: number; wasm: Uint8Array | null; log: string };

/**
 * Linked into every C++ program: what g++ users expect of `rand()`, and a
 * graceful end for a `throw` (the libraries here have no unwinder). See the
 * file for the details.
 */
const STUB = "__runtime.cc";

const decoder = new TextDecoder();

const compile = async ({
  files,
  sources,
  directory,
  language,
  id,
}: CompileRequest): Promise<CompileResponse> => {
  let log = "";
  const collect = (bytes: Uint8Array | null) => {
    if (bytes) log += decoder.decode(bytes, { stream: true });
  };
  const cpp = language === "c++";
  const tree: Record<string, string> = { ...files };
  const inputs = [...sources];
  if (cpp) {
    tree[STUB] = runtime;
    inputs.push(STUB);
  }
  try {
    const out = await runClang(
      [
        cpp ? "clang++" : "clang",
        cpp ? "-std=c++20" : "-std=c17",
        // Unoptimized, like the book: no undefined behavior surprises (signed
        // overflow wraps, an unused loop is still a loop) and a quicker compile.
        "-O0",
        "-g0",
        "-Wall",
        "-Wno-unused-command-line-argument",
        ...(directory ? ["-I", directory] : []),
        "-I.",
        ...inputs,
        "-o",
        "program.wasm",
      ],
      tree,
      {
        stderr: collect,
        stdout: collect,
        decodeASCII: false,
        fetchProgress: ({ totalLength, doneLength }) =>
          postMessage({
            type: "progress",
            id,
            fraction: totalLength ? doneLength / totalLength : 0,
          } satisfies CompileResponse),
      },
    );
    const wasm = out?.["program.wasm"];
    return {
      type: "result",
      id,
      wasm: wasm instanceof Uint8Array ? wasm : null,
      log,
    };
  } catch (reason) {
    // A compile error is an `Exit` with the diagnostics already in `log`.
    if (!(reason instanceof Exit))
      log += `\n${reason instanceof Error ? reason.message : String(reason)}\n`;
    return { type: "result", id, wasm: null, log };
  }
};

addEventListener("message", async (event: MessageEvent<CompileRequest>) => {
  const response = await compile(event.data);
  const transfer =
    response.type === "result" && response.wasm ? [response.wasm.buffer] : [];
  postMessage(response, { transfer });
});
