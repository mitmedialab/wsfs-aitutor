/**
 * What `history.ts`'s tests call: one file's queue and the server's account
 * of it, merged, reduced to what a reader sees. Imported as a type only.
 */
import { NOT_SEEN, type Origin, type Version_ } from "./contract";
import { enqueue, write } from "./fixtures.harness";
import { gatherBursts, mergeHistory, versionBefore, type HistoryVersion } from "./history";

const A = "01a01976-a100-7000-8000-000000000001";
const B = "01a01976-a101-7000-8000-000000000002";

const server = (transaction: string, standing: string, acceptedAt: string, size: number | null, origin: Origin): Version_ =>
  ({ transaction, standing, origin, kind: "text", size, why: null, at: { minted_at: null, offset: null, accepted_at: acceptedAt } }) as never;

export const mergeOneFile = (alsoAnswered = false) =>
  mergeHistory(
    [
      write("E-1", A),
      // another file's write, and a rename of this one: neither is a version of it
      write("E-2", "OTHER"),
      enqueue({ op: "rename", id: "E-1", name: "x.py", transaction: "R-1" } as never),
      { ...write("E-1", B), request: { ...write("E-1", B).request, origin: "restore" } as never },
    ],
    "E-1",
    [
      ...(alsoAnswered ? [server(A, "applied", "2026-08-19T10:00:01Z", 12, "write")] : []),
      server("S-2", "applied", "2026-08-19T09:00:00Z", 10, "run"),
      server("S-1", "refused", "2026-08-19T08:00:00Z", null, "typing"),
    ],
  ).map((one) => ({
    transaction: one.transaction,
    standing: one.standing,
    origin: one.origin ?? null,
    size: one.size,
    minted_at: one.at.minted_at ?? null,
    accepted_at: one.at.accepted_at ?? null,
  }));

/** What each of five versions, newest first, was written over. */
export const whatCameBefore = () => {
  const listed = (
    [
      ["queued", "queued"],
      ["V-3", "applied"],
      ["refused", "refused"],
      ["draft", "draft"],
      ["V-1", "applied"],
    ] as const
  ).map(([transaction, standing]) => ({ transaction, standing }) as HistoryVersion);
  return Object.fromEntries(
    listed.map((one) => [one.transaction, versionBefore(listed, one)?.transaction ?? null]),
  ) as { queued: string | null; "V-3": string | null; refused: string | null; draft: string | null; "V-1": string | null };
};

type Save = [name: string, seconds: number, size: number, by?: string, standing?: "applied" | "refused" | "draft" | "beside", origin?: Origin];

/** The rows `saves`, oldest first, are listed as: the names in each. */
export const gatherSaves = (saves: Save[]) => {
  const start = Date.parse("2026-12-18T10:00:00Z");
  const versions = saves.map(
    ([transaction, seconds, size, by = "ada", standing = "applied", origin = "typing"]) =>
      ({
        transaction,
        standing: standing === "beside" ? "draft" : standing,
        why: standing === "beside" ? NOT_SEEN : null,
        origin,
        kind: "text",
        size,
        saved_by: by,
        at: { minted_at: null, offset: null, accepted_at: new Date(start + seconds * 1000).toISOString() },
      }) as HistoryVersion,
  );
  return gatherBursts(versions.reverse()).map((burst) => burst.map((one) => one.transaction).join(" "));
};
