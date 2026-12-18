/**
 * What `warming.ts`'s tests call: a workspace's entries as warming is allowed
 * to see them, and a fetch that records what it was asked for. Imported by
 * `warming.ts` as a type only.
 */
import { onTestFinished } from "vitest";
import type { Id, Metadata } from "./contract";
import { createWarmer, type WarmerOptions } from "./warming";

const workspace = (...entries: [Id, string | null][]) => {
  const map = new Map<Id, Metadata>();
  for (const [id, version] of entries)
    map.set(id, { id, type: "file", content_version: version } as never);
  return map;
};

const file = (id: Id, version: string): Metadata =>
  ({ id, type: "file", content_version: version }) as never;

/** Fast enough that a test is a test rather than a wait. */
const QUICK_DELAYS = { idleMs: 10, maxWaitMs: 40 };
const NEVER = { idleMs: 10_000, maxWaitMs: 20_000 };

const settle = (ms = 90) => new Promise((wake) => setTimeout(wake, ms));

const startWarmer = (options: WarmerOptions) => {
  const warmer = createWarmer(options);
  onTestFinished(() => warmer.stop());
  return warmer;
};

export const coalescesABacklog = async () => {
  const entries = workspace(["E-1", "V-1"]);
  const requests: (string | null)[] = [];
  const warmer = startWarmer({
    current: (id) => entries.get(id),
    fetch: async (entry) => void requests.push(entry.content_version ?? null),
    settleDelays: QUICK_DELAYS,
  });
  // a reconnect replaying 25 saves: each event moves the entry on and asks for it, as `applyEvent` does
  for (let n = 1; n <= 25; n += 1) {
    entries.set("E-1", file("E-1", `V-${n}`));
    warmer.request(entries.get("E-1"));
  }
  await settle();
  return requests;
};

export const resolvesLate = async () => {
  const entries = workspace(["E-1", "V-1"]);
  const requests: (string | null)[] = [];
  const warmer = startWarmer({
    current: (id) => entries.get(id),
    fetch: async (entry) => void requests.push(entry.content_version ?? null),
    settleDelays: QUICK_DELAYS,
  });
  warmer.request(entries.get("E-1"));
  entries.set("E-1", file("E-1", "V-9"));
  await settle();
  return requests;
};

export const boundedFanOut = async () => {
  const many: [Id, string][] = [];
  for (let n = 0; n < 60; n += 1) many.push([`E-${n}`, "V-1"]);
  const entries = workspace(...many);
  let runningCount = 0;
  let most = 0;
  let completions = 0;
  const release: (() => void)[] = [];
  const warmer = startWarmer({
    current: (id) => entries.get(id),
    fetch: () => {
      runningCount += 1;
      most = Math.max(most, runningCount);
      return new Promise<void>((go) =>
        release.push(() => {
          runningCount -= 1;
          completions += 1;
          go();
        }),
      );
    },
    settleDelays: QUICK_DELAYS,
    atOnce: 6,
  });
  // what `snapshot.entries.forEach(warmEntry)` does on every open
  for (const entry of entries.values()) warmer.request(entry);
  await settle();
  while (completions < 60) {
    while (release.length > 0) release.shift()!();
    await new Promise((next) => setTimeout(next, 0));
  }
  return { most, completions };
};

export const departedSkipped = async () => {
  const entries = workspace(["E-1", "V-1"], ["E-2", "V-1"]);
  const requests: Id[] = [];
  const warmer = startWarmer({
    current: (id) => entries.get(id),
    fetch: async (entry) => void requests.push(entry.id),
    settleDelays: QUICK_DELAYS,
  });
  warmer.request(entries.get("E-1"));
  warmer.request(entries.get("E-2"));
  entries.delete("E-1"); // deleted while the burst was settling
  await settle();
  return requests;
};

export const filesOnly = async () => {
  const requests: Id[] = [];
  const folder = { id: "F-1", type: "folder", content_version: null } as never;
  const warmer = startWarmer({
    current: () => folder,
    fetch: async (entry) => void requests.push(entry.id),
    settleDelays: QUICK_DELAYS,
  });
  warmer.request(folder);
  await settle();
  return requests;
};

export const failureIsNotFatal = async () => {
  const entries = workspace(["E-1", "V-1"], ["E-2", "V-1"], ["E-3", "V-1"]);
  const requests: Id[] = [];
  let loose = 0;
  const countRejection = () => void (loose += 1);
  window.addEventListener("unhandledrejection", countRejection);
  process.on("unhandledRejection", countRejection);
  onTestFinished(() => {
    window.removeEventListener("unhandledrejection", countRejection);
    process.off("unhandledRejection", countRejection);
  });
  const warmer = startWarmer({
    current: (id) => entries.get(id),
    fetch: async (entry) => {
      requests.push(entry.id);
      if (entry.id === "E-1") throw new Error("503");
    },
    settleDelays: QUICK_DELAYS,
    atOnce: 1,
  });
  for (const entry of entries.values()) warmer.request(entry);
  await settle();
  return { requests: requests.sort(), loose };
};

export const settleFlushes = async () => {
  const entries = workspace(["E-1", "V-4"]);
  const requests: (string | null)[] = [];
  const warmer = startWarmer({
    current: (id) => entries.get(id),
    fetch: async (entry) => void requests.push(entry.content_version ?? null),
    settleDelays: NEVER,
  });
  warmer.request(entries.get("E-1"));
  const before = [...requests];
  warmer.settle();
  await Promise.resolve();
  return { before, after: requests };
};

export const noFlushOnHide = async () => {
  const entries = workspace(["E-1", "V-1"], ["E-2", "V-1"]);
  const requests: Id[] = [];
  const warmer = startWarmer({
    current: (id) => entries.get(id),
    fetch: async (entry) => void requests.push(entry.id),
    settleDelays: NEVER,
  });
  warmer.request(entries.get("E-1"));
  warmer.request(entries.get("E-2"));
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  onTestFinished(() => void delete (document as { visibilityState?: string }).visibilityState);
  document.dispatchEvent(new Event("visibilitychange"));
  await settle(60);
  return requests;
};

export const requestAfterStop = () => {
  const entries = workspace(["E-1", "V-1"]);
  const warmer = createWarmer({ current: (id) => entries.get(id), fetch: async () => {}, settleDelays: QUICK_DELAYS });
  warmer.stop();
  try {
    warmer.request(entries.get("E-1"));
    return "did not throw";
  } catch (error) {
    return String(error);
  }
};

export const boundIsABound = async () => {
  const entries = workspace(["E-1", "V-1"], ["E-2", "V-1"], ["E-3", "V-1"]);
  let runningCount = 0;
  let most = 0;
  const release: (() => void)[] = [];
  const warmer = startWarmer({
    current: (id) => entries.get(id),
    fetch: () => {
      runningCount += 1;
      most = Math.max(most, runningCount);
      return new Promise<void>((go) =>
        release.push(() => {
          runningCount -= 1;
          go();
        }),
      );
    },
    settleDelays: QUICK_DELAYS,
    atOnce: 1,
  });
  warmer.request(entries.get("E-1"));
  warmer.request(entries.get("E-2"));
  await settle(60);
  // a third arrives exactly as the first finishes
  release.shift()!();
  warmer.request(entries.get("E-3"));
  await settle(60);
  while (release.length > 0) release.shift()!();
  return { most };
};
