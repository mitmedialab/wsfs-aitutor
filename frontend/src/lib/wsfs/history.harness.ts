/**
 * What `history.ts`'s tests call: one file's queue and the server's account
 * of it, merged, reduced to what a reader sees. Imported as a type only.
 */
import type { Version_ } from "./contract";
import { enqueue, write } from "./fixtures.harness";
import { mergeHistory } from "./history";

const A = "01a01976-a100-7000-8000-000000000001";
const B = "01a01976-a101-7000-8000-000000000002";

const server = (transaction: string, standing: string, acceptedAt: string, size: number | null): Version_ =>
  ({ transaction, standing, kind: "text", size, why: null, at: { minted_at: null, offset: null, accepted_at: acceptedAt } }) as never;

export const mergeOneFile = (alsoAnswered = false) =>
  mergeHistory(
    [
      write("E-1", A),
      // another file's write, and a rename of this one: neither is a version of it
      write("E-2", "OTHER"),
      enqueue({ op: "rename", id: "E-1", name: "x.py", transaction: "R-1" } as never),
      write("E-1", B),
    ],
    "E-1",
    [
      ...(alsoAnswered ? [server(A, "applied", "2026-08-19T10:00:01Z", 12)] : []),
      server("S-2", "applied", "2026-08-19T09:00:00Z", 10),
      server("S-1", "refused", "2026-08-19T08:00:00Z", null),
    ],
  ).map((one) => ({
    transaction: one.transaction,
    standing: one.standing,
    size: one.size,
    minted_at: one.at.minted_at ?? null,
    accepted_at: one.at.accepted_at ?? null,
  }));
