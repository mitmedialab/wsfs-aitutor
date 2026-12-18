/**
 * What `watched.svelte.ts`'s type tests call. Test code: imported as a type
 * by the module it tests, and a value only in the test suede.nests generates.
 * Every version, time and person is made up.
 */
import { onTestFinished, vi } from "vitest";
import type { WatchedState } from "../../client";
import { WatchedFiles } from "./watched.svelte";

/** `settings.json`, checked at `checked`, holding and looked at `version`, with that schema hash. */
const state = (version: string, checked: string | null, hash = "H-1"): WatchedState => ({
  name: "settings.json",
  title: "Activity settings",
  current: version,
  checked_at: checked,
  checked_version: checked === null ? null : { version, saved_at: checked, saved_by: "ada@example.edu" },
  problems: [],
  in_effect: null,
  in_effect_since: null,
  schema_hash: hash,
  schema: { type: "object" },
});

/**
 * A `WatchedFiles` on fake timers whose list answers when the test says
 * (`answer`), told by a made-up workspace: `tell` is its stream, `hold` it
 * showing a new version of `settings.json`.
 */
const watching = () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const answers: ((states: WatchedState[]) => void)[] = [];
  const listeners = new Set<(state: WatchedState) => void>();
  const changes = new Set<() => void>();
  let held: string | undefined;
  const watched = new WatchedFiles("workspace-1", {
    fetch: () => new Promise((answered) => answers.push(answered)),
    told: {
      watched: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
      version: (name) => (name === "settings.json" ? held : undefined),
      changed: (listener) => (changes.add(listener), () => void changes.delete(listener)),
    },
  });
  return {
    watched,
    asked: () => answers.length,
    answer: async (states: WatchedState[], which = answers.length - 1) => {
      answers[which]!(states);
      await vi.advanceTimersByTimeAsync(0);
    },
    tell: (one: WatchedState) => listeners.forEach((listener) => listener(one)),
    hold: (version: string) => ((held = version), changes.forEach((changed) => changed())),
    /** How `settings.json` stands now: the version it holds, and the one looked at last. */
    now: () => {
      const one = watched.at("settings.json");
      return one && `${one.current}/${one.checked_version?.version ?? "-"}`;
    },
  };
};

/**
 * Asked once, and never again however long it waits: no timer is left once
 * the list has answered, and an hour on nothing has been fetched.
 */
export const askedOnce = async () => {
  const { asked, answer } = watching();
  const before = vi.getTimerCount();
  await answer([state("V-1", "2026-12-02T09:00:00Z")]);
  const after = vi.getTimerCount();
  await vi.advanceTimersByTimeAsync(3_600_000);
  return { asked: asked(), timersWhileAsking: before, timersAfter: after, timersAnHourOn: vi.getTimerCount() };
};

/**
 * The newer of two states stands, by when the server checked, to the
 * microsecond: one the stream told before the list answered outlasts the
 * list's older answer; one told after it, but checked before, is not let
 * over it; one checked later is.
 */
export const theNewerStands = async () => {
  const { answer, tell, now } = watching();
  tell(state("V-2", "2026-12-02T09:00:00.000002Z"));
  await answer([state("V-1", "2026-12-02T09:00:00.000001Z")]);
  const overtaken = now();
  tell(state("V-0", "2026-12-02T09:00:00Z"));
  const late = now();
  tell(state("V-3", "2026-12-02T09:00:01Z"));
  return { overtaken, late, newer: now() };
};

/**
 * Which version the file holds is the workspace's to say, once it shows
 * one; until then, the server's.
 */
export const currentIsTheWorkspaces = async () => {
  const { answer, hold, now } = watching();
  await answer([state("V-1", "2026-12-02T09:00:00Z")]);
  const before = now();
  hold("V-2");
  return { before, held: now() };
};

/** A failed list knows of no file, and a list asked again over an older one that answers late keeps the newer. */
export const newestAsked = async () => {
  const { watched, asked, answer, now } = watching();
  void watched.refresh();
  await answer([state("V-2", "2026-12-02T09:00:01Z")], 1);
  await answer([state("V-1", "2026-12-02T09:00:00Z")], 0);
  return { asked: asked(), now: now() };
};
