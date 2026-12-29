/**
 * What `going-runs.ts`'s tests call: pages of one browser, each with runs
 * going, over jsdom's `localStorage` and one set of locks, and what reaches
 * the server's record. Imported by `going-runs.ts` as a type only.
 */
import { onTestFinished, vi } from "vitest";
import type { Output } from "../kernels/python";
import { save } from "../wsfs/fixtures.harness";
import { listStashed, stash } from "../wsfs/stash";
import { createGoingRuns, recoverRuns } from "./going-runs";

const line = (text: string) => ({ output_type: "stream", name: "stdout", text }) as Output.Specific;

/** The Web Locks of one browser, as far as a run uses them. */
const createLocks = () => {
  const held = new Set<string>();
  const request = async (name: string, ...rest: unknown[]) => {
    const callback = rest.at(-1) as (lock: unknown) => unknown;
    if (held.has(name)) return callback(null);
    held.add(name);
    try {
      return await callback({ name });
    } finally {
      held.delete(name);
    }
  };
  /** Every lock let go, as when the page holding them is killed. */
  return { locks: { request } as unknown as LockManager, killPage: () => held.clear() };
};

type Recorded = { transaction: number; ok: boolean; leaving: boolean; printed: string; at: (number | null)[] };

const listNotes = () =>
  Object.keys(localStorage)
    .filter((key) => key.startsWith("wsfs:run:"))
    .map((key) => localStorage.getItem(key) ?? "");

/** One browser with the workspace open: its pages share the storage, the locks and the server. */
const openBrowser = () => {
  vi.useFakeTimers({ now: 0 });
  localStorage.clear();
  onTestFinished(() => {
    vi.useRealTimers();
    localStorage.clear();
  });
  const { locks, killPage } = createLocks();
  const recorded: Recorded[] = [];
  const transactions: string[] = [];
  const workspace = {
    keptUnder: "WS",
    recordExecution: (
      _entry: string,
      _snapshot: string,
      outputs: unknown[],
      ok: boolean,
      { transaction = "", leaving = false }: { transaction?: string; leaving?: boolean } = {},
    ) => {
      if (!transactions.includes(transaction)) transactions.push(transaction);
      const texts = outputs as { text: string; at?: number }[];
      recorded.push({
        transaction: transactions.indexOf(transaction),
        ok,
        leaving,
        printed: texts.map((one) => one.text).join(""),
        at: texts.map((one) => one.at ?? null),
      });
      return { transaction, settled: Promise.resolve({ rejected: false } as never) };
    },
  };
  return {
    recorded,
    locks,
    killPage,
    page: () => createGoingRuns(workspace, { locks }),
    recover: () => recoverRuns(workspace, { locks }),
  };
};

/** A program that prints a numbered line every `everyMs`, watched for `ms`. */
const start = async (page: ReturnType<typeof createGoingRuns>, everyMs: number, ms: number) => {
  const printed: Output.Specific[] = [];
  const run = page.begin({ entry: "E", snapshot: "S", outputs: () => printed });
  const timer = setInterval(() => printed.push(line(`${printed.length + 1} `)), everyMs);
  await vi.advanceTimersByTimeAsync(ms);
  clearInterval(timer);
  return { run, printed };
};

export const closeWhileRunning = async () => {
  const { page, recover, recorded } = openBrowser();
  const first = page();
  await start(first, 100, 1_650);
  first.leave();
  await vi.advanceTimersByTimeAsync(0);
  const sent = [...recorded];
  await recover();
  return { sent, onTheNextVisit: recorded.slice(1), notesLeft: listNotes().length };
};

export const killWhileRunning = async (ms: number) => {
  const { page, killPage, recover, recorded } = openBrowser();
  await start(page(), 1_000, ms);
  killPage();
  await recover();
  return { printed: recorded.map((one) => one.printed), notesLeft: listNotes().length };
};

export const openAnotherTab = async () => {
  const { page, recover, recorded } = openBrowser();
  await start(page(), 1_000, 10_000);
  await recover();
  return { recorded: recorded.length, notesLeft: listNotes().length };
};

export const endWell = async () => {
  const { page } = openBrowser();
  const { run } = await start(page(), 400, 2_500);
  const outputs = run.end(true) as { text: string; at?: number }[];
  const notes = listNotes().map((one) => (JSON.parse(one) as { ok: boolean }).ok);
  run.forget();
  return { outputs: outputs.map(({ text, at }) => [text, at ?? null]), notes, notesLeft: listNotes().length };
};

export const printTooMuch = async () => {
  const { page, killPage, recover, recorded } = openBrowser();
  const printed = Array.from({ length: 5_000 }, (_, i) => line(`${i} ${"x".repeat(100)}\n`));
  page().begin({ entry: "E", snapshot: "S", outputs: () => printed });
  await vi.advanceTimersByTimeAsync(1_000);
  const isSmall = (listNotes()[0]?.length ?? 0) < 250_000;
  killPage();
  await recover();
  const text = recorded[0]?.printed ?? "";
  return { isSmall, saysSo: /^\[\d+ earlier outputs were not kept\.\]/.test(text), endsWithTheLast: text.includes("4999 x") };
};

/**
 * A page closed on a program that prints without end, in one workspace after
 * another that nobody comes back to, and then somebody's typing in a long file,
 * which goes to the same few megabytes.
 */
export const closeOnManyLoudPrograms = async (workspaces: number) => {
  const { locks } = openBrowser();
  const printed = Array.from({ length: 3_000 }, (_, i) => line(`${i} ${"x".repeat(100)}\n`));
  const recordExecution = () => ({ transaction: "", settled: Promise.resolve({ rejected: false } as never) });
  for (let i = 0; i < workspaces; i += 1) {
    const page = createGoingRuns({ keptUnder: `WS-${i}`, recordExecution }, { locks });
    page.begin({ entry: "E", snapshot: `S-${i}`, outputs: () => printed });
    await vi.advanceTimersByTimeAsync(10);
    page.leave();
  }
  stash("WS", { entry: "E", save: save("E", "TX", `${"a long file\n".repeat(25_000)}typed last`), at: 0, session: "S" });
  const snapshots = listNotes().map((one) => (JSON.parse(one) as { snapshot: string }).snapshot);
  return { typing: listStashed("WS").map((one) => String(one.save.content).slice(-10)), hasTheLastRun: snapshots.includes(`S-${workspaces - 1}`) };
};
