/** What `tutor-question.ts`'s tests call: a question asked where the server answers its snapshot and the saves in that, or doesn't. Imported as a type only. */
import { onTestFinished, vi } from "vitest";
import type { Response } from "../wsfs/contract";
import { createTutorAsker } from "./tutor-question";

/** How many seconds a question waited, and whether it named its snapshot. */
export const askWhile = async ({ snapshot, saves }: { snapshot: "taken" | "refused" | "not sent" | "unanswered"; saves: "answered" | "unanswered" }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 0 });
  onTestFinished(() => void vi.useRealTimers());
  const never = new Promise<never>(() => {});
  const settled: Promise<Response> =
    snapshot === "unanswered" ? never : snapshot === "not sent" ? Promise.reject(new Error("offline")) : Promise.resolve({ rejected: snapshot === "refused" } as Response);
  const asked: { names: string | null; afterSeconds: number }[] = [];
  const ask = createTutorAsker({
    workspace: { snapshot: () => ({ transaction: "S-1", settled }), whenAnswered: () => (saves === "answered" ? Promise.resolve() : never) } as never,
    snapshot: () => ({ takenAt: new Date(0), entries: [], visible: [] }),
    openFiles: new Map(),
    runs: {} as never,
    conversation: {
      ask: async (_: string, { workspaceSnapshotId }: { workspaceSnapshotId?: string }) =>
        void asked.push({ names: workspaceSnapshotId ?? null, afterSeconds: Date.now() / 1000 }),
    } as never,
    reportAction: () => {},
    settings: () => ({ model: undefined, thinking: undefined }),
  });
  void ask("why?");
  await vi.advanceTimersByTimeAsync(60_000);
  return asked;
};

/** Somebody asks with one file in focus, and turns to another while the snapshot is on its way: which the question says was in focus. */
export const lookElsewhere = async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 0 });
  onTestFinished(() => void vi.useRealTimers());
  const entries = ["main.py", "notes.md"].map((path) => ({ entry: `E-${path}`, path, versions: { content: "V-1" }, open: true, visible: true }));
  let focused = "E-main.py";
  let said: { focusedPath?: string } = {};
  const ask = createTutorAsker({
    workspace: { snapshot: () => ({ transaction: "S-1", settled: new Promise(() => {}) }), whenAnswered: async () => undefined } as never,
    snapshot: () => ({ takenAt: new Date(0), entries: entries as never, visible: [] }),
    openFiles: new Map(),
    focusedEntry: () => focused,
    runs: {} as never,
    conversation: { ask: async (_: string, { focusedPath }: { focusedPath?: string }) => void (said = { focusedPath }) } as never,
    reportAction: () => {},
    settings: () => ({ model: undefined, thinking: undefined }),
  });
  void ask("why?");
  focused = "E-notes.md";
  await vi.advanceTimersByTimeAsync(60_000);
  return said;
};
