import { ALREADY_WRITTEN, ENTRY_UNKNOWN, type Version } from "../contract";
import { jitter } from "../loop";
import { LostBytes } from "../outbox";
import { NotReached, Refusal } from "../transport";
import type { Submission, Workspace } from "../types";
import { Withdrawn } from "../waiting";
import { RETRY } from "../writes";

const DONE = { save: "saved", make: "made", move: "moved", delete: "deleted" };

/** What a program waits for: what it does to which file, and how to give up on it. */
export type Wait = { doing: keyof typeof DONE | "read"; path: string; withdraw: () => void };

/**
 * Told of each wait as it begins. Returns what to call once it is over.
 *
 * NOTHING HERE ENDS A WAIT BY ITSELF, so whoever passes one answers for that somebody
 * can: a program that is stopped has each of its waits withdrawn, or its write would be
 * made whenever the server is back, over whatever was typed by then.
 */
export type Hold = (wait: Wait) => () => void;

/** Why the server refused a change, for whoever's program made it. */
const sayRefusal = (what: string, isText: boolean, reason: string) => {
  const why = reason === ALREADY_WRITTEN ? "somebody else had changed it" : reason;
  const isKept = isText && reason !== ENTRY_UNKNOWN;
  return `${what}: ${why}.${isKept ? " What was written is in the file's History." : ""}`;
};

/** What a wait of a program's is withdrawn by: `aborted` once it was, and `stopped` resolves as it is. */
const beginWait = (wait: Omit<Wait, "withdraw">, hold: Hold) => {
  const stopping = new AbortController();
  const stopped = new Promise((wake) => stopping.signal.addEventListener("abort", wake));
  const isOver = hold({ ...wait, withdraw: () => stopping.abort() });
  /** Until it is time for the `n`th try more, or nobody wants one. */
  const pause = (n: number) =>
    Promise.race([stopped, new Promise((wake) => setTimeout(wake, jitter(Math.min(RETRY.minMs * 2 ** n, RETRY.maxMs))))]);
  return { signal: stopping.signal, stopped, isOver, pause };
};

/**
 * Read what isn't here yet, for a program, however long the server is busy or out of
 * reach. Rejects with a sentence if the server has said that it can't be read, or as
 * `Withdrawn` once the program is stopped: NEVER AS IF THERE WERE NO SUCH FILE, or the
 * program makes it anew.
 */
export const readInTheEnd = async <T>(read: () => Promise<T>, { path, hold }: { path: string; hold: Hold }): Promise<T> => {
  const wait = beginWait({ doing: "read", path }, hold);
  try {
    for (let tries = 0; ; tries += 1) {
      const answer = await Promise.race([
        wait.stopped.then(() => ({ reason: new Withdrawn(`${path} was not read: the program was stopped.`) as unknown })),
        read().then((said) => ({ said }), (reason: unknown) => ({ reason })),
      ]);
      if ("said" in answer) return answer.said;
      const { reason } = answer;
      if (reason instanceof Withdrawn) throw reason;
      if (reason instanceof LostBytes || (reason instanceof Refusal && reason.isFinal))
        throw new Error(`${path} can't be read (${reason.message}).`);
      await wait.pause(tries);
    }
  } finally {
    wait.isOver();
  }
};

/**
 * Make a change, and wait for what the server says of it in the end. Answers the
 * change that was made.
 *
 * WHOEVER WAITS IS NEVER TOLD "FAILED" OF A CHANGE THAT MAY STILL BE MADE, AND
 * NEVER "DONE" OF ONE THAT WAS REFUSED. A program that was told its write failed
 * stopped, and the write, still queued, emptied the file a moment later. So a
 * server that is busy or out of reach is waited for, however long that takes:
 * `hold` says so to whoever can stop it. Rejects with a sentence for the person
 * whose program it is.
 */
export const makeChange = async <Made extends Submission>(
  workspace: Pick<Workspace, "outcome" | "withdraw">,
  { doing, path, change, hold }: { doing: keyof typeof DONE; path: string; change: () => Made; hold: Hold },
): Promise<Made> => {
  const { signal, isOver, pause } = beginWait({ doing, path }, hold);
  const failed = `${path} was not ${DONE[doing]}`;
  try {
    for (let tries = 0; ; tries += 1) {
      const submission = change();
      const withdraw = () => workspace.withdraw(submission.transaction);
      signal.addEventListener("abort", withdraw);
      const outcome = await workspace.outcome(submission).catch((reason: unknown) => ({ reason }));
      signal.removeEventListener("abort", withdraw);
      if ("rejected" in outcome) {
        if (outcome.rejected) throw new Error(sayRefusal(failed, doing === "save", outcome.reason));
        return submission;
      }
      if (outcome.reason instanceof Withdrawn)
        throw new Error(`The program was stopped before the server had answered, so ${path} may not have been ${DONE[doing]}.`);
      // Bytes go to the server before the write that names them, which was not made.
      if (outcome.reason instanceof NotReached) await pause(tries);
      if (signal.aborted) throw new Error(`${failed}: the program was stopped.`);
      if (!(outcome.reason instanceof NotReached))
        throw new Error(`${failed}: ${outcome.reason instanceof Error ? outcome.reason.message : outcome.reason}`);
    }
  } finally {
    isOver();
  }
};

/**
 * The door every write to a file goes through.
 *
 * A shared document is only the truth about a file while everything that
 * changed that file went through it -- so anything else that writes has to
 * come here first and be given the chance to become an edit rather than a
 * replacement. What actually happens behind this is the consumer's business:
 * this client has no opinion about CRDTs and holds no reference to one.
 *
 * The answer is whether the door took it. `true` means the write has been
 * dealt with and the workspace must not send one; `false` means the ordinary
 * path applies. Nothing here fails a write -- a door that could refuse would
 * be a door that can lose data.
 */
export type FileOverride = {
  /**
   * What this file says right now, if the door is holding it, and the version that
   * says the same, if one does: what is being typed is in none yet.
   *
   * Synchronous because the kernel's filesystem calls are, and Python blocks
   * on them. A door that would have to fetch answers `undefined`.
   */
  get: (path: string) => { text: string; version: Version | undefined } | undefined;

  /**
   * Text becoming the file's content. Bytes don't come here: they can't become
   * edits, and are written the ordinary way.
   *
   * `madeFrom` is what the file said to whoever made `value`. Only what they changed of
   * that is changed, so that what was typed since stays. None for the editor, whose
   * text is made of what it shows.
   */
  put: (path: string, value: string, madeFrom: string | undefined) => boolean;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { changeFromAProgram, refuseTheEditor, stopBetweenTries } from "./adapters.harness";

type Kept = "What was written is in the file's History.";

declare namespace makeChange {
  /** A program goes on when its change is made, on whichever try, and one that is refused in the end raises, on whichever try that was. */
  export type InTheEnd = Table<
    typeof changeFromAProgram,
    [
      [args: ["write", ["taken"]], expected: { told: "done"; sent: 1; waits: ["save main.py", "over"]; left: false }],
      [args: ["write", ["turned away", "turned away", "taken"]], expected: { waited: true; told: "done"; sent: 1; waits: ["save main.py", "over"]; left: false }],
      [args: ["bytes", ["turned away", "turned away", "taken"]], expected: { waited: true; told: "done"; sent: 1; waits: ["save main.py", "over"]; left: false }],
      [args: ["create", ["turned away", "taken"]], expected: { waited: true; told: "done"; sent: 1; waits: ["make new.py", "over"]; left: false }],
      [args: ["folder", ["turned away", "taken"]], expected: { waited: true; told: "done"; sent: 1; waits: ["make made", "over"]; left: false }],
      [args: ["move", ["turned away", "taken"]], expected: { waited: true; told: "done"; sent: 1; waits: ["move main.py", "over"]; left: false }],
      [args: ["delete", ["turned away", "taken"]], expected: { waited: true; told: "done"; sent: 1; waits: ["delete main.py", "over"]; left: false }],
      [
        args: ["write", ["refused"]],
        expected: { told: `main.py was not saved: somebody else had changed it. ${Kept}`; sent: 1; waits: ["save main.py", "over"]; left: false },
      ],
      [
        args: ["create", ["read-only"]],
        expected: { told: "new.py was not made: this workspace is read-only for you."; sent: 1; waits: ["make new.py", "over"]; left: false },
      ],
      [
        args: ["write", ["the id is taken"]],
        expected: { told: `main.py was not saved: that id is already in use. ${Kept}`; sent: 1; waits: ["save main.py", "over"]; left: false },
      ],
      [
        args: ["write", ["turned away", "refused"]],
        expected: { waited: true; told: `main.py was not saved: somebody else had changed it. ${Kept}`; sent: 1; waits: ["save main.py", "over"]; left: false },
      ],
      [
        args: ["delete", ["turned away", "refused"]],
        expected: { waited: true; told: "main.py was not deleted: somebody else had changed it."; sent: 1; waits: ["delete main.py", "over"]; left: false },
      ],
    ]
  >;

  /** What a stopped program waited for is never sent again, though the server is back. */
  export type Stopped = Table<
    typeof changeFromAProgram,
    [
      [
        args: ["write", ["turned away"], { stopped: true }],
        expected: { waited: true; told: "The program was stopped before the server had answered, so main.py may not have been saved."; sent: 0; waits: ["save main.py", "over"]; left: false },
      ],
      [
        args: ["bytes", ["turned away"], { stopped: true }],
        expected: { waited: true; told: "main.py was not saved: the program was stopped."; sent: 0; waits: ["save main.py", "over"]; left: false },
      ],
      [
        args: ["create", ["turned away"], { stopped: true }],
        expected: { waited: true; told: "The program was stopped before the server had answered, so new.py may not have been made."; sent: 0; waits: ["make new.py", "over"]; left: false },
      ],
      [
        args: ["delete", ["turned away"], { stopped: true }],
        expected: { waited: true; told: "The program was stopped before the server had answered, so main.py may not have been deleted."; sent: 0; waits: ["delete main.py", "over"]; left: false },
      ],
      [
        args: ["write", ["taken"], { stopped: "at once" }],
        expected: { waited: true; told: "The program was stopped before the server had answered, so main.py may not have been saved."; sent: 0; waits: ["save main.py", "over"]; left: false },
      ],
      /** Unless something was made on top of it here: that goes with it. */
      [
        args: ["write", ["turned away"], { stopped: true; isBuiltOn: true }],
        expected: { waited: true; told: "The program was stopped before the server had answered, so main.py may not have been saved."; sent: 2; waits: ["save main.py", "over"]; left: false },
      ],
    ]
  >;

  /** Nor by the transport, which had a request with it turned away and was about to try again. One that was already made may land. */
  export type StoppedBetweenTries = Table<
    typeof stopBetweenTries,
    [
      [args: ["write", "turned away"], expected: { told: "The program was stopped before the server had answered, so main.py may not have been saved."; after: 0; left: false }],
      [args: ["create", "turned away"], expected: { told: "The program was stopped before the server had answered, so new.py may not have been made."; after: 0; left: false }],
      [args: ["write", "token refused"], expected: { told: "The program was stopped before the server had answered, so main.py may not have been saved."; after: 0; left: false }],
      [args: ["write", "Initialize's token refused"], expected: { told: "The program was stopped before the server had answered, so main.py may not have been saved."; after: 0; left: false }],
      [args: ["write", "on its way, then turned away"], expected: { told: "The program was stopped before the server had answered, so main.py may not have been saved."; after: 0; left: false }],
      [args: ["write", "on its way, then taken"], expected: { told: "The program was stopped before the server had answered, so main.py may not have been saved."; after: 0; left: false }],
    ]
  >;

  /** The editor is told the same. */
  export type OfTheEditor = Expect<Invoke<typeof refuseTheEditor, []>, "=", `main.py was not saved: somebody else had changed it. ${Kept}`>;
}
