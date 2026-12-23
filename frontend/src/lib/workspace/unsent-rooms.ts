/**
 * What an earlier visit typed and never got out, put into its files' rooms
 * before its saves are sent again.
 *
 * A page that lost its connection and was closed leaves its typing twice: in
 * this machine's copy of the room, and as saves in the outbox. `connect`
 * sends the saves, and the server then finds files ahead of their rooms, and
 * brings the rooms to the files' text in characters of its own. When a file is
 * opened, this machine's copy brings the characters that were typed beside
 * them, and the file says all of it twice. So the rooms are given the copies
 * first: they merge once, however many ways they arrive.
 *
 * `Room.handOverWhatWasKept` does the same for one file as it is opened.
 * COLLABORATION.md, "When the service loses something", has the whole story.
 */
import * as Y from "yjs";
import type { RestoredOutbox } from "../wsfs/kept";
import type { Host, Persist } from "./room-types";

/** The files whose rooms made a save that no server has answered. */
const filesOfUnsentStores = ({ entries, answeredTransactions }: RestoredOutbox): string[] => {
  const answered = new Set<string>(answeredTransactions);
  const files = entries
    .map(({ request }) => request as { id?: string; shared?: boolean; transaction: string })
    .filter(({ id, shared, transaction }) => id !== undefined && shared === true && !answered.has(transaction))
    .map(({ id }) => id!);
  return [...new Set(files)];
};

/**
 * Give the host this machine's copy of every room the outbox still has saves
 * of. Awaited before `connect`; never rejects, and never takes longer than
 * `patienceMs`, because a workspace that does not open is worse than a line
 * that is there twice.
 */
export const handOverUnsent = async (
  outbox: RestoredOutbox,
  { persist, handOver, patienceMs = 5_000 }: { persist: Persist; handOver: Host["handOver"]; patienceMs?: number },
): Promise<void> => {
  const give = async (entry: string) => {
    const doc = new Y.Doc();
    const { whenLoaded, stop } = persist(entry, doc);
    try {
      await whenLoaded;
      if (Y.encodeStateVector(doc).length > 1) await handOver(entry, Y.encodeStateAsUpdate(doc));
    } finally {
      await stop();
      doc.destroy();
    }
  };
  const all = Promise.allSettled(filesOfUnsentStores(outbox).map(give));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([all, new Promise((resolve) => (timer = setTimeout(resolve, patienceMs)))]);
  clearTimeout(timer);
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `unsent-rooms.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { comeBackTo } from "./unsent-rooms.harness";

declare namespace handOverUnsent {
  /**
   * Each file with an unanswered save of its room is handed over once, as this
   * machine has it: not one that was answered, one written outside a room, or
   * one there is no copy of. A host that refuses, or never answers, is waited
   * for no longer than that.
   */
  export type ComingBack = Table<
    typeof comeBackTo,
    [
      [args: [{ unsent: ["A", "A", "B"]; copies: { A: "typed offline"; B: "and here" } }], expected: { given: { A: "typed offline"; B: "and here" }; stopped: 2 }],
      [args: [{ unsent: ["A"]; answered: ["A"]; copies: { A: "typed offline" } }], expected: { given: {}; stopped: 0 }],
      [args: [{ unsent: ["A"]; shared: false; copies: { A: "typed offline" } }], expected: { given: {}; stopped: 0 }],
      [args: [{ unsent: ["A"]; copies: {} }], expected: { given: {}; stopped: 1 }],
      [args: [{ unsent: ["A", "B"]; copies: { A: "refused"; B: "and here" } }], expected: { given: { B: "and here" }; stopped: 2 }],
      [args: [{ unsent: ["A"]; copies: { A: "unanswered" } }], expected: { given: {}; stopped: 0 }],
    ]
  >;
}
