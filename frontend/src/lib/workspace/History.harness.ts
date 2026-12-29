/**
 * What `History.svelte`'s test snippets are handed, as `h`.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import * as Y from "yjs";
import { documents } from "../documents/registry.svelte";
import { layout } from "../json/document";
import type { Workspace } from "../wsfs";
import type { HistoryVersion } from "../wsfs/history";
import { describeVersion, when } from "./versions";

export { sleep } from "$lib/harness";

/** What `describeVersion` says of one, but for when: the server took it, unless it is told otherwise. */
export const describeOne = (one: Partial<HistoryVersion>) => {
  const version = { transaction: "V", at: at("2026-12-18T10:00:00Z"), standing: "applied", kind: "text", size: 1, why: null, ...one } as HistoryVersion;
  return describeVersion(version).slice(`${when(version)}, `.length);
};

const at = (acceptedAt: string | null) => ({ minted_at: null, offset: null, accepted_at: acceptedAt });

/**
 * A file two people wrote, newest first: a write of mine not sent yet, one
 * the server refused, then the versions it took -- what both typed at once,
 * merged, then one by a partner, and the first by me. Those two are from before
 * a version said where it came from.
 */
export const VERSIONS: HistoryVersion[] = [
  { transaction: "Q-1", at: at(null), standing: "queued", origin: "leaving", kind: "text", size: null, why: null },
  { transaction: "R-1", at: at("2026-12-18T10:03:00Z"), standing: "refused", origin: "run", kind: "text", size: 5, why: "stale" },
  { transaction: "M-1", at: at("2026-12-18T10:02:30Z"), standing: "applied", origin: "merge", kind: "text", size: 6, why: null },
  {
    transaction: "V-2",
    at: at("2026-12-18T10:02:00Z"),
    standing: "applied",
    kind: "text",
    size: 4,
    why: null,
    saved_by: "bob@example.edu",
  },
  {
    transaction: "V-1",
    at: at("2026-12-18T10:01:00Z"),
    standing: "applied",
    kind: "text",
    size: 3,
    why: null,
    saved_by: "ada@example.edu",
  },
];

/** A workspace whose one file has `versions` as its history, all on one page. */
export const workspace = (versions: HistoryVersion[] = VERSIONS) =>
  ({
    history: async () => ({ versions, more: false, hasServerAnswered: true }),
    read: async () => ({ kind: "text", text: "now" }),
  }) as unknown as Workspace;

/**
 * A file with a save that went out again as its page went: refused then, taken
 * on the next visit. And one refused both times. Two rows to a page.
 */
export const workspaceWithSavesSentTwice = () => {
  const row = (transaction: string, minute: number, standing: "applied" | "refused"): HistoryVersion => ({
    transaction,
    at: at(`2026-12-18T10:0${minute}:00Z`),
    standing,
    kind: "text",
    size: 1,
    why: null,
  });
  const rows = [
    row("TAKEN", 6, "applied"),
    row("REFUSED", 5, "refused"),
    row("REFUSED", 4, "refused"),
    row("REFUSED", 3, "refused"),
    row("TAKEN", 2, "refused"),
    row("V-1", 1, "applied"),
  ];
  return {
    history: async (_: string, { before }: { before?: string } = {}) => {
      const left = rows.filter((one) => before === undefined || one.at.accepted_at! < before);
      return { versions: left.slice(0, 2), more: left.length > 2, hasServerAnswered: true };
    },
    read: async () => ({ kind: "text", text: "now" }),
  } as unknown as Workspace;
};

/** What becomes of a student's saves while a write waits for the documents' host, between two versions of others; and a draft they were given when a file was deleted. */
export const VERSIONS_BESIDE: HistoryVersion[] = [
  { transaction: "M-1", at: at("2026-12-18T10:02:30Z"), standing: "applied", origin: "merge", kind: "text", size: 6, why: null },
  { transaction: "B-2", at: at("2026-12-18T10:02:20Z"), standing: "draft", origin: "typing", kind: "text", size: 5, why: "somebody else had changed the file", saved_by: null },
  { transaction: "V-1", at: at("2026-12-18T10:02:10Z"), standing: "applied", origin: "tutor", kind: "text", size: 3, why: null, saved_by: "ada@example.edu" },
  { transaction: "B-1", at: at("2026-12-18T10:02:00Z"), standing: "draft", origin: "typing", kind: "text", size: 4, why: "somebody else had changed the file", saved_by: null },
  { transaction: "D-1", at: at("2026-12-18T10:01:00Z"), standing: "draft", origin: "typing", kind: "text", size: 4, why: null, saved_by: null },
];

/**
 * A file with a version of somebody else's under the id of a save of the reader's,
 * which was refused for that and is kept for them. What was read, and put back.
 */
export const workspaceWithATakenId = () => {
  const held: Record<string, string> = { X: deckText("Theirs"), "K-1": deckText("Mine") };
  const restored: unknown[][] = [];
  const versions: HistoryVersion[] = [
    { transaction: "X", kept: "K-1", at: at("2026-12-18T10:02:00Z"), standing: "refused", origin: "typing", kind: "text", size: 4, why: "that id is already in use" },
    { transaction: "X", at: at("2026-12-18T10:01:00Z"), standing: "applied", origin: "typing", kind: "text", size: 6, why: null, saved_by: "bob@example.edu" },
  ];
  const workspace = {
    history: async () => ({ versions, more: false, hasServerAnswered: true }),
    read: async () => ({ kind: "text", text: "now" }),
    at: async (_: string, transaction: string, kept?: string | null) => ({ kind: "text", text: held[kept ?? transaction] }),
    restore: async (_: string, ...what: unknown[]) => {
      restored.push(what);
      return { settled: Promise.resolve({ rejected: false }) };
    },
  } as unknown as Workspace;
  return { workspace, restored };
};

/** Pick a row by its place, where two have one transaction. */
export const pickRow = (at: number) => document.querySelectorAll<HTMLElement>('[data-region="version"]')[at]?.click();

/** Each version listed that the file never was, as `[transaction, what became of it, why, that in full]`. */
export const listStandings = () =>
  [...document.querySelectorAll<HTMLElement>('[data-region="version"]')].flatMap((row) => {
    const standing = row.querySelector('[data-region="standing"]')?.textContent?.trim();
    const why = row.querySelector<HTMLElement>('[data-region="why"]');
    return standing === undefined ? [] : [[row.dataset.transaction, standing, why?.textContent?.trim() ?? null, why?.title ?? null]];
  });

/** Each version listed, as `[transaction, where it came from, who saved it]`: null where it says neither. */
export const listVersions = (): [string | undefined, string | null, string | null][] =>
  [...document.querySelectorAll<HTMLElement>('[data-region="version"]')].map((row) => [
    row.dataset.transaction,
    row.querySelector('[data-region="origin"]')?.textContent?.trim() ?? null,
    row.querySelector('[data-region="saved-by"]')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
  ]);

const deckText = (title: string) => `${layout({ title, about: "", cards: [] })}\n`;

/** The title a deck's text gives it. */
export const titleOf = (text: Y.Text) => (JSON.parse(text.toString()) as { title: string }).title;

/**
 * A deck two people saved, titled "First" and then "Second", and "Now" in the
 * editor; `pageSize` versions to a page.
 */
export const deckOverTime = (pageSize = 10) => {
  const held: Record<string, string> = { "V-2": deckText("Second"), "V-1": deckText("First") };
  const rows = VERSIONS.filter(({ transaction }) => transaction in held).map((one) => ({
    ...one,
    size: one.transaction === "V-1" ? 100 : 115,
  }));
  const text = new Y.Doc().getText("content");
  const write = (title: string) =>
    text.doc!.transact(() => {
      text.delete(0, text.length);
      text.insert(0, deckText(title));
    });
  write("Now");
  const restored: string[] = [];
  const workspace = {
    history: async (_: string, { before }: { before?: string } = {}) => {
      const left = rows.filter((one) => before === undefined || one.at.accepted_at! < before);
      return { versions: left.slice(0, pageSize), more: left.length > pageSize, hasServerAnswered: true };
    },
    at: async (_: string, transaction: string) => ({ kind: "text", text: held[transaction] }),
    restore: async (_: string, transaction: string) => {
      restored.push(transaction);
      return { settled: Promise.resolve({ rejected: false }) };
    },
  } as unknown as Workspace;
  return { workspace, text, write, restored, firstSize: 100 };
};

const region = (name: string) => document.querySelector<HTMLElement>(`[data-region="${name}"]`);

/** What each version says of its size. */
export const sizes = () => [...document.querySelectorAll('[data-region="size"]')].map((one) => one.textContent?.trim());

export const pick = (transaction: string) => document.querySelector<HTMLElement>(`[data-region="version"][data-transaction="${transaction}"]`)?.click();
export const press = (name: string) => region(name)?.click();

export const compareWith = (value: string) => {
  const select = region("compare-with") as HTMLSelectElement;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};

/** The version the pane is on, or null when there is none. */
export const pane = () => region("version-pane")?.dataset.transaction ?? null;

/** The titles of the decks drawn in a region, left to right. */
export const titlesIn = (name: string) =>
  [...(region(name)?.querySelectorAll<HTMLInputElement>('[data-region="deck-title"]') ?? [])].map((input) => input.value);

/** What the two sides of a comparison are called, left then right. */
export const sides = () => ["older", "newer"].map((side) => region(side)?.textContent?.trim());

export const findsForTutor = (path: string) => documents.find(path) !== undefined;
