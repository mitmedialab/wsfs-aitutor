/**
 * What a page still had to save when it went. It is noted on this machine
 * (`stash.ts`) and sent once more in a request that outlives the page
 * (`Workspace.rescue`), and the next page to open the workspace sends the note
 * again (`Workspace.recover`). A save is taken once, however often it arrives.
 *
 * `connect` (`workspace.ts`) hands both out on the `Workspace` it returns.
 */
import { ENTRY_UNKNOWN, ID_TAKEN, type Id, type Transaction, type Version } from "./contract";
import { mint, session } from "./identity";
import { DEFAULTS, jitter, type Timing } from "./loop";
import { offset } from "./minted";
import { toKept, toSave } from "./mutations";
import { sizeInJson } from "./outbox";
import { forget, listStashed, STALE_MS, stash, type StashedSave } from "./stash";
import type { Transport } from "./transport";
import type { Workspace } from "./types";

/**
 * What a browser takes in requests that outlive their page, all of them
 * together, is 64KB, and it refuses one that is larger outright. A larger one
 * is sent the ordinary way, which may still get out before the page is gone.
 */
const fitsKeepalive = (note: StashedSave) => sizeInJson(note.save) < 60_000;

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
}): Pick<Workspace, "rescue" | "recover" | "stop"> & {
  /** `Workspace.rescueBeside`, of a file that was at `version`. */
  rescueBeside: (entry: Id, version: Version, text: string, transaction?: Transaction) => void;
} => {
  const send = ({ save }: StashedSave, options: { keepalive?: boolean } = {}) => transport.submit(workspace, save, options);

  let isStopped = false;
  let wake = () => {};
  const wait = (ms: number) =>
    new Promise<void>((resume) => {
      const timer = setTimeout(resume, ms);
      wake = () => (clearTimeout(timer), resume());
    });

  /** THE NOTE FIRST, THE REQUEST SECOND: the note can't fail, and the request may never be made. */
  const leave = (entry: Id, save: StashedSave["save"]) => {
    const note: StashedSave = { entry, save: { ...save, offset: offset() }, at: Date.now(), session };
    stash(keptUnder, note);
    void send(note, { keepalive: fitsKeepalive(note) }).catch(() => undefined);
  };

  return {
    rescue: (entry, typed, transaction = mint()) => leave(entry, toSave(entry, transaction, typed)),
    rescueBeside: (entry, version, text, transaction = mint()) => leave(entry, toKept(entry, transaction, version, text, "leaving")),

    recover: async () => {
      const inHistory: Id[] = [];
      let waiting = listStashed(keptUnder);
      for (let delay = timing.minBackoffMs; ; delay = Math.min(delay * 2, timing.maxBackoffMs)) {
        const unanswered: StashedSave[] = [];
        for (let note of waiting) {
          let answer = await send(note).catch(() => undefined);
          // Somebody else used its id. It is in the history, and goes to the file under another, once.
          if (answer?.rejected && answer.reason === ID_TAKEN && note.save.op === "save") {
            note = { ...note, save: { ...note.save, transaction: mint() } };
            stash(keptUnder, note);
            answer = await send(note).catch(() => undefined);
          }
          if (answer === undefined) {
            unanswered.push(note);
            continue;
          }
          // Of a file the server lost there is no history to have it in. It is kept until somebody who has the file open makes it again.
          const isLost = answer.rejected && answer.reason === ENTRY_UNKNOWN;
          if (isLost && Date.now() - note.at < STALE_MS) continue;
          if ((answer.rejected || note.save.op === "write") && !isLost) inHistory.push(note.entry);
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
   * the page goes. Of a file that the server doesn't have, it waits for the
   * visit after, for two weeks. Nobody is told that something is in the history
   * that isn't.
   */
  export type Again = Table<
    typeof leaveWithASave,
    [
      [args: ["taken"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; idsUsed: 1; inHistory: 0; notesLeft: 0 }],
      [args: ["refused"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; idsUsed: 1; inHistory: 1; notesLeft: 0 }],
      [args: ["no such file"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; idsUsed: 1; inHistory: 0; notesLeft: 1 }],
      [args: ["no such file, weeks later"], expected: { sent: Sent; isSentAgain: true; timesSent: 1; idsUsed: 1; inHistory: 0; notesLeft: 0 }],
      [args: ["no answer", "taken"], expected: { sent: Sent; isSentAgain: true; timesSent: 2; idsUsed: 1; inHistory: 0; notesLeft: 0 }],
      [args: ["the id is taken", "taken"], expected: { sent: Sent; isSentAgain: true; timesSent: 2; idsUsed: 2; inHistory: 0; notesLeft: 0 }],
      [args: ["the id is taken", "the id is taken"], expected: { sent: Sent; isSentAgain: true; timesSent: 2; idsUsed: 2; inHistory: 1; notesLeft: 0 }],
      [args: ["no answer"], expected: { sent: Sent; isSentAgain: true; timesSent: "until the page goes"; idsUsed: 1; inHistory: 0; notesLeft: 1 }],
    ]
  >;
  type Sent = { op: "save"; transaction: "T-1"; origin: "leaving"; keepalive: true; notesWhenAsked: 1; beforeYielding: 1 };
}
