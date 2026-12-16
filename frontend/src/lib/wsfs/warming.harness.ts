/**
 * What `warming.ts`'s tests call: a workspace's entries as warming is allowed
 * to see them, and a fetch that records what it was asked for. Imported by
 * `warming.ts` as a type only.
 */
import { onTestFinished } from "vitest";
import type { Id, Metadata } from "./contract";
import { warming, type Warm } from "./warming";

const workspace = (...entries: [Id, string | null][]) => {
  const map = new Map<Id, Metadata>();
  for (const [id, version] of entries)
    map.set(id, { id, type: "file", content_version: version } as never);
  return map;
};

const file = (id: Id, version: string): Metadata =>
  ({ id, type: "file", content_version: version }) as never;

/** Fast enough that a test is a test rather than a wait. */
const SETTLING = { idleMs: 10, maxWaitMs: 40 };
const NEVER = { idleMs: 10_000, maxWaitMs: 20_000 };

const settled = (ms = 90) => new Promise((wake) => setTimeout(wake, ms));

const started = (warm: Warm) => {
  const running = warming(warm);
  onTestFinished(() => running.stop());
  return running;
};

export const coalescesABacklog = async () => {
  const entries = workspace(["E-1", "V-1"]);
  const asked: (string | null)[] = [];
  const warm = started({
    current: (id) => entries.get(id),
    fetch: async (entry) => void asked.push(entry.content_version ?? null),
    settling: SETTLING,
  });
  // a reconnect replaying 25 saves: each event moves the entry on and asks for it, as `applied` does
  for (let n = 1; n <= 25; n += 1) {
    entries.set("E-1", file("E-1", `V-${n}`));
    warm.wanted(entries.get("E-1"));
  }
  await settled();
  return asked;
};

export const resolvesLate = async () => {
  const entries = workspace(["E-1", "V-1"]);
  const asked: (string | null)[] = [];
  const warm = started({
    current: (id) => entries.get(id),
    fetch: async (entry) => void asked.push(entry.content_version ?? null),
    settling: SETTLING,
  });
  warm.wanted(entries.get("E-1"));
  entries.set("E-1", file("E-1", "V-9"));
  await settled();
  return asked;
};

export const boundedFanOut = async () => {
  const many: [Id, string][] = [];
  for (let n = 0; n < 60; n += 1) many.push([`E-${n}`, "V-1"]);
  const entries = workspace(...many);
  let running = 0;
  let most = 0;
  let done = 0;
  const release: (() => void)[] = [];
  const warm = started({
    current: (id) => entries.get(id),
    fetch: () => {
      running += 1;
      most = Math.max(most, running);
      return new Promise<void>((go) =>
        release.push(() => {
          running -= 1;
          done += 1;
          go();
        }),
      );
    },
    settling: SETTLING,
    atOnce: 6,
  });
  // what `snapshot.entries.forEach(readied)` does on every open
  for (const entry of entries.values()) warm.wanted(entry);
  await settled();
  while (done < 60) {
    while (release.length > 0) release.shift()!();
    await new Promise((next) => setTimeout(next, 0));
  }
  return { most, done };
};

export const departedSkipped = async () => {
  const entries = workspace(["E-1", "V-1"], ["E-2", "V-1"]);
  const asked: Id[] = [];
  const warm = started({
    current: (id) => entries.get(id),
    fetch: async (entry) => void asked.push(entry.id),
    settling: SETTLING,
  });
  warm.wanted(entries.get("E-1"));
  warm.wanted(entries.get("E-2"));
  entries.delete("E-1"); // deleted while the burst was settling
  await settled();
  return asked;
};

export const filesOnly = async () => {
  const asked: Id[] = [];
  const folder = { id: "F-1", type: "folder", content_version: null } as never;
  const warm = started({
    current: () => folder,
    fetch: async (entry) => void asked.push(entry.id),
    settling: SETTLING,
  });
  warm.wanted(folder);
  await settled();
  return asked;
};

export const failureIsNotFatal = async () => {
  const entries = workspace(["E-1", "V-1"], ["E-2", "V-1"], ["E-3", "V-1"]);
  const asked: Id[] = [];
  let loose = 0;
  const noticed = () => void (loose += 1);
  window.addEventListener("unhandledrejection", noticed);
  process.on("unhandledRejection", noticed);
  onTestFinished(() => {
    window.removeEventListener("unhandledrejection", noticed);
    process.off("unhandledRejection", noticed);
  });
  const warm = started({
    current: (id) => entries.get(id),
    fetch: async (entry) => {
      asked.push(entry.id);
      if (entry.id === "E-1") throw new Error("503");
    },
    settling: SETTLING,
    atOnce: 1,
  });
  for (const entry of entries.values()) warm.wanted(entry);
  await settled();
  return { asked: asked.sort(), loose };
};

export const settleFlushes = async () => {
  const entries = workspace(["E-1", "V-4"]);
  const asked: (string | null)[] = [];
  const warm = started({
    current: (id) => entries.get(id),
    fetch: async (entry) => void asked.push(entry.content_version ?? null),
    settling: NEVER,
  });
  warm.wanted(entries.get("E-1"));
  const before = [...asked];
  warm.settle();
  await Promise.resolve();
  return { before, after: asked };
};

export const noFlushOnHide = async () => {
  const entries = workspace(["E-1", "V-1"], ["E-2", "V-1"]);
  const asked: Id[] = [];
  const warm = started({
    current: (id) => entries.get(id),
    fetch: async (entry) => void asked.push(entry.id),
    settling: NEVER,
  });
  warm.wanted(entries.get("E-1"));
  warm.wanted(entries.get("E-2"));
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  onTestFinished(() => void delete (document as { visibilityState?: string }).visibilityState);
  document.dispatchEvent(new Event("visibilitychange"));
  await settled(60);
  return asked;
};

export const wantedAfterStop = () => {
  const entries = workspace(["E-1", "V-1"]);
  const warm = warming({ current: (id) => entries.get(id), fetch: async () => {}, settling: SETTLING });
  warm.stop();
  try {
    warm.wanted(entries.get("E-1"));
    return "did not throw";
  } catch (error) {
    return String(error);
  }
};

export const boundIsABound = async () => {
  const entries = workspace(["E-1", "V-1"], ["E-2", "V-1"], ["E-3", "V-1"]);
  let running = 0;
  let most = 0;
  const release: (() => void)[] = [];
  const warm = started({
    current: (id) => entries.get(id),
    fetch: () => {
      running += 1;
      most = Math.max(most, running);
      return new Promise<void>((go) =>
        release.push(() => {
          running -= 1;
          go();
        }),
      );
    },
    settling: SETTLING,
    atOnce: 1,
  });
  warm.wanted(entries.get("E-1"));
  warm.wanted(entries.get("E-2"));
  await settled(60);
  // a third arrives exactly as the first finishes
  release.shift()!();
  warm.wanted(entries.get("E-3"));
  await settled(60);
  while (release.length > 0) release.shift()!();
  return { most };
};
