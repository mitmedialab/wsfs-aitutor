/**
 * What a page still had to save when it went. It is noted on this machine
 * (`stash.ts`) and sent once more in a request that outlives the page
 * (`Workspace.rescue`), and the next page to open the workspace sends the note
 * again (`Workspace.recover`). A save is taken once, however often it arrives.
 *
 * `connect` (`workspace.ts`) hands both out on the `Workspace` it returns.
 */
import { toBase64 } from "./bytes";
import { ENTRY_UNKNOWN, isUnread, type Id, type SubmittedRequest } from "./contract";
import { mint, session } from "./identity";
import { DEFAULTS, jitter, type Timing } from "./loop";
import { offset } from "./minted";
import { sizeInJson } from "./outbox";
import { forget, listStashed, STALE_MS, stash, type StashedSave } from "./stash";
import type { Transport } from "./transport";
import type { Workspace } from "./types";

/**
 * What a browser takes in requests that outlive their page, all of them
 * together, is 64KB, and it refuses one that is larger outright. A larger one
 * is sent the ordinary way, which may still get out before the page is gone.
 */
const fitsKeepalive = (text: string) => sizeInJson(text) < 60_000;

/** The last attempt as a page goes, and the notes it leaves acted on. */
export const rescueAndRecovery = ({
  workspace,
  keptUnder,
  transport,
  timing = DEFAULTS,
}: {
  workspace: Id;
  /** See `Options.keptUnder`. */
  keptUnder: Id;
  transport: Transport;
  /** How long to wait before a note with no answer is sent again: as the sync loop does. */
  timing?: Timing;
}): Pick<Workspace, "rescue" | "recover" | "stop"> => {
  const send = ({ entry, transaction, document, update }: StashedSave, options: { keepalive?: boolean } = {}) =>
    transport.submit(workspace, { op: "save", transaction, id: entry, document, update, offset: offset() } as SubmittedRequest, options);

  let isStopped = false;
  let wake = () => {};
  const wait = (ms: number) =>
    new Promise<void>((resume) => {
      const timer = setTimeout(resume, ms);
      wake = () => (clearTimeout(timer), resume());
    });

  return {
    /** THE NOTE FIRST, THE REQUEST SECOND: the note can't fail, and the request may never be made. */
    rescue: (entry, document, update, transaction = mint()) => {
      const note: StashedSave = { entry, transaction, document, update: toBase64(update), at: Date.now(), session };
      stash(keptUnder, note);
      void send(note, { keepalive: fitsKeepalive(note.update) }).catch(() => undefined);
    },

    recover: async () => {
      const inHistory: Id[] = [];
      let waiting = listStashed(keptUnder);
      for (let delay = timing.minBackoffMs; ; delay = Math.min(delay * 2, timing.maxBackoffMs)) {
        const unanswered: StashedSave[] = [];
        for (const note of waiting) {
          const answer = await send(note).catch(() => undefined);
          if (answer === undefined) {
            unanswered.push(note);
            continue;
          }
          // Kept until the file is opened: this machine's copy of the document has what it builds on, and says the rest.
          const isUnkept = answer.rejected && isUnread(answer.reason);
          if (isUnkept && Date.now() - note.at < STALE_MS) continue;
          if (answer.rejected && !isUnkept && answer.reason !== ENTRY_UNKNOWN) inHistory.push(note.entry);
          forget(keptUnder, note);
        }
        waiting = unanswered;
        if (waiting.length === 0 || isStopped) return { inHistory };
        await wait(jitter(delay));
        if (isStopped) return { inHistory };
      }
    },

    stop: () => ((isStopped = true), wake()),
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of `workspace.ts` (`e2e/clients/run.mts`).
// Each goes through a whole client, from `connect`: see `workspace.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { leaveWithASave } from "./workspace.harness";

declare namespace connect.rescue {
  /**
   * Noted before it is asked for, and asked for before anything yields, in a
   * request that outlives the page: a page being torn down runs no
   * continuation. The next page sends it again under the same name, so it is
   * taken once. The note goes when the server has it, in the file or in its
   * author's history. With no answer it is sent again, until there is one or
   * the page goes, and with an answer that something it builds on is missing it
   * waits for the visit after, for two weeks. Nobody is told that something is
   * in the history that isn't.
   */
  export type Again = Table<
    typeof leaveWithASave,
    [
      [args: ["taken"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; inHistory: 0; notesLeft: 0 }],
      [args: ["refused"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; inHistory: 1; notesLeft: 0 }],
      [args: ["incomplete"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; inHistory: 0; notesLeft: 1 }],
      [args: ["incomplete, weeks later"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; inHistory: 0; notesLeft: 0 }],
      [args: ["no such file"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; inHistory: 0; notesLeft: 0 }],
      [args: ["no answer", "taken"], expected: { sent: Sent; isSentAgain: true; timesSent: 2; inHistory: 0; notesLeft: 0 }],
      [args: ["no answer"], expected: { sent: Sent; isSentAgain: true; timesSent: "until the page goes"; inHistory: 0; notesLeft: 1 }],
    ]
  >;
  type Sent = { op: "save"; transaction: "T-1"; keepalive: true; notesWhenAsked: 1; beforeYielding: 1 };
}
