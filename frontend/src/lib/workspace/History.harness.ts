/**
 * What `History.svelte`'s test snippets are handed, as `h`.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import type { Workspace } from "../wsfs";
import type { HistoryVersion } from "../wsfs/history";

export { sleep } from "$lib/harness";

const at = (acceptedAt: string | null) => ({ minted_at: null, offset: null, accepted_at: acceptedAt });

/**
 * A file two people wrote, newest first: a write of mine not sent yet, one
 * the server refused, then the versions it took -- the newest by a partner,
 * the first by me.
 */
export const VERSIONS: HistoryVersion[] = [
  { transaction: "Q-1", at: at(null), standing: "queued", kind: "text", size: null, why: null },
  { transaction: "R-1", at: at("2026-12-18T10:03:00Z"), standing: "refused", kind: "text", size: 5, why: "stale" },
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
  } as unknown as Workspace;
};

/** Each version listed, as `[transaction, who saved it]`: null where it names nobody. */
export const listVersions = (): [string | undefined, string | null][] =>
  [...document.querySelectorAll<HTMLElement>('[data-region="version"]')].map((row) => [
    row.dataset.transaction,
    row.querySelector('[data-region="saved-by"]')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
  ]);
