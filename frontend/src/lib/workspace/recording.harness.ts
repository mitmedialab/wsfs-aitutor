/** What `recording.ts`'s tests call: a file run in a workspace that writes down what it is told. */
import type { Output } from "../kernels/python";
import type { Submission } from "../wsfs";
import type { OpenFile } from "./open-file.svelte";
import { createRunRecorder, Model } from "./recording";

const PICTURE = `data:image/png;base64,${btoa("a plot")}`;

/** What the kernel gives for two lines, a plot, a line and an error line. */
const printed = (): Output.Specific[] => [
  { output_type: "stream", name: "stdout", text: "loading" },
  { output_type: "stream", name: "stdout", text: "" },
  { output_type: "stream", name: "stdout", text: "drawing" },
  { output_type: "display_data", data: { "image/png": PICTURE }, metadata: { width: 640 } },
  { output_type: "stream", name: "stdout", text: "x".repeat(20_000) },
  { output_type: "stream", name: "stderr", text: "careful" },
];

/**
 * One run of `main.py`, in a workspace that stores a picture as `store` says.
 * What was recorded, what the host was told, and in what order it happened.
 */
export const recordRun = async (store: "stores" | "refuses" | "never answers") => {
  const happened: string[] = [];
  const recorded: { outputs: unknown[]; ok: boolean }[] = [];
  const told: number[] = [];
  const answered = (transaction: string): Submission => ({
    transaction,
    settled: Promise.resolve({ rejected: false }) as Submission["settled"],
  });
  const model = new Model();
  model.subscribe({ execution: (_entry, _snapshot, outputs) => void told.push(outputs.length) });

  const record = createRunRecorder({
    workspace: {
      snapshot: () => answered("S-1"),
      recordExecution: (_entry, snapshot, outputs, ok) => {
        happened.push(`recorded against ${snapshot}`);
        recorded.push({ outputs, ok });
        return answered("X-1");
      },
      assets: {
        put: async (bytes, mime, purpose) => {
          if (store === "never answers") return new Promise<string>(() => {});
          // Longer than the snapshot takes, and the run still waits for it.
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (store === "refuses") throw new Error("PUT /assets: 403");
          happened.push(`stored ${new TextDecoder().decode(bytes)}, ${mime}, ${purpose}`);
          return "D-1";
        },
        get: async () => new Blob(),
      },
    },
    snapshot: () => ({ entries: [] }) as never,
    openFiles: new Map([["E-1", { sharedText: { executions: [{ at: "now", outputs: printed(), ok: true }] } } as unknown as OpenFile]]),
    goingRuns: { begin: ({ outputs }) => ({ transaction: "X-1", end: () => [...outputs()], forget: () => {} }) },
    model,
    reportAction: () => {},
    pictureWaitMs: 50,
  });
  await record({ entry: "E-1", at: "now", result: Promise.resolve({ ok: true } as never), outputs: printed });

  const [run] = recorded;
  return {
    happened,
    toldTheHost: told,
    kept: (run.outputs as Output.Any[]).map((one) =>
      one.output_type === "stream"
        ? `${one.name}: ${JSON.stringify(one.text).slice(0, 24)}, ${String(one.text).length}`
        : { ...(one.data as Record<string, unknown>) },
    ),
  };
};

/** A run whose file is open, or whose tab was closed before the program ended, and what became of its snapshot. */
export const recordOnce = async (tab: "open" | "closed", firstSnapshot: "kept" | "refused" | "not sent") => {
  const printed = [{ output_type: "stream", name: "stdout", text: "hello\n" }] as Output.Specific[];
  const sharedText = {
    executions: [{ at: "T", outputs: printed, ok: true }] as { at: string; outputs: unknown[]; ok: boolean; transaction?: string }[],
  };
  const openFiles = new Map(tab === "open" ? [["E", { sharedText } as unknown as OpenFile]] : []);
  const recorded: unknown[] = [];
  const model = new Model();
  model.subscribe({ execution: (_entry, _snapshot, outputs) => void recorded.push(["announced", outputs.length]) });
  let kept = 0;
  let snapshots = 0;
  const record = createRunRecorder({
    workspace: {
      snapshot: () => {
        snapshots += 1;
        const settled =
          firstSnapshot === "not sent"
            ? Promise.reject(new Error("offline"))
            : Promise.resolve({ rejected: firstSnapshot === "refused" && snapshots === 1 } as never);
        return { transaction: `S-${snapshots}`, settled };
      },
      recordExecution: (entry, snapshot, outputs, ok, { transaction = "" } = {}) => {
        recorded.push([entry, snapshot, outputs, ok, transaction]);
        return { transaction, settled: Promise.resolve({ rejected: false } as never) };
      },
      assets: { put: async () => "D", get: async () => new Blob() },
    },
    snapshot: () => ({ takenAt: new Date(0), entries: [], visible: [] }),
    openFiles,
    goingRuns: {
      begin: ({ outputs }) => {
        kept += 1;
        return { transaction: "RUN", end: () => [...outputs()], forget: () => void (kept -= 1) };
      },
    },
    model,
    reportAction: () => {},
  });
  await record({ entry: "E", at: "T", result: Promise.resolve({ ok: true }), outputs: () => printed });
  await Promise.resolve();
  return { recorded, kept, onTheTerminal: sharedText.executions[0]?.transaction ?? null };
};
