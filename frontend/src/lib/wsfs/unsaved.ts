/**
 * Asking before a page with unsent work is left.
 *
 * WHAT THE PROMPT IS AND IS NOT. `beforeunload` runs synchronously and
 * nothing can be awaited inside it, so this does not buy time to save --
 * clicking "Leave" ends the page as immediately as it would have without it.
 * What it buys is the other answer: a person who did not mean to close the
 * tab gets to stay, and staying is what gives the ordinary write, with its
 * outbox and its retries, the time it needs. The last-resort paths still run
 * either way; see `Workspace.rescue` and `stash.ts`.
 *
 * The browser chooses the words. Every one of them has ignored a custom
 * string since about 2017 and shows its own "changes you made may not be
 * saved", so there is nothing here to write.
 *
 * REGISTERED ONLY WHILE SOMETHING IS AT RISK, which is the whole reason this
 * is a module and not one `addEventListener`. A page carrying a
 * `beforeunload` listener is disqualified from the back/forward cache in
 * several browsers -- the penalty is for HAVING the listener, not for firing
 * it -- and this app deliberately avoided it everywhere else for exactly that
 * reason. Holding the listener only for the seconds between a keystroke and
 * the write that carries it is what makes the trade worth taking: navigating
 * back into a workspace stays instant in every moment where there was nothing
 * to lose anyway.
 */
const atRisk = new Set<string>();

let detach: (() => void) | undefined;

const ask = (event: BeforeUnloadEvent) => {
  /**
   * Both, because they are two eras of the same API: `preventDefault` is what
   * the specification says now, and a truthy `returnValue` is what several
   * shipping browsers still read. Neither displays the value.
   */
  event.preventDefault();
  event.returnValue = "";
};

const attach = () => {
  if (detach !== undefined || typeof window === "undefined") return;
  window.addEventListener("beforeunload", ask);
  detach = () => window.removeEventListener("beforeunload", ask);
};

const release_ = () => {
  detach?.();
  detach = undefined;
};

/**
 * Says this file is holding text nobody else has yet.
 *
 * Keyed, and idempotent, because the question is about the WORKSPACE and the
 * answer is a set: two dirty files are one prompt, and the second one going
 * clean must not take the prompt away from the first.
 */
export const hold = (id: string): void => {
  atRisk.add(id);
  attach();
};

/** Says it is not any more, whichever way the text left. */
export const release = (id: string): void => {
  atRisk.delete(id);
  if (atRisk.size === 0) release_();
};

/** Whether anything is still holding work that has not been sent. */
export const anythingUnsaved = (): boolean => atRisk.size > 0;

/**
 * Each open workspace's queue, asked whether the server has yet to answer for
 * anything in it. Not a reason to ask before leaving -- a queue outlives its
 * page -- but one to say something before signing out, since nobody else can
 * send it from this computer.
 */
const queues = new Set<() => boolean>();

/** Have {@link everythingSent} ask this queue too. Returns the way to stop. */
export const countQueue = (hasUnanswered: () => boolean): (() => void) => {
  queues.add(hasUnanswered);
  return () => void queues.delete(hasUnanswered);
};

/**
 * Whether the server has answered for all that was done here, waiting a little
 * for it: what was typed a moment ago is usually a moment from being saved.
 */
export const everythingSent = async (withinMs = 5_000): Promise<boolean> => {
  const giveUpAt = Date.now() + withinMs;
  for (;;) {
    if (!anythingUnsaved() && ![...queues].some((hasUnanswered) => hasUnanswered())) return true;
    if (Date.now() >= giveUpAt) return false;
    await new Promise((wake) => setTimeout(wake, 100));
  }
};

/**
 * Forgets everything, and stops asking.
 *
 * For a workspace being torn down: its files are gone, so their claims on the
 * prompt are too, and leaving them behind would leave a page that asks about
 * work that no longer exists anywhere.
 */
export const forgetAll = (): void => {
  atRisk.clear();
  release_();
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { holdAndRelease, firePrompt, waitUntilSent } from "./unsaved.harness";

declare namespace hold {
  /**
   * The leaving prompt is registered only while work is at risk -- a page
   * carrying a `beforeunload` listener loses the back/forward cache whether
   * or not it fires. Two dirty files are ONE prompt, and the second going
   * clean must not take it away from the first; nothing dirty, and it is gone.
   */
  export type OnlyWhileAtRisk = Expect<
    Invoke<typeof holdAndRelease, []>,
    "=",
    [
      { step: "nothing held"; unsaved: false; listeners: 0 },
      { step: "one held"; unsaved: true; listeners: 1 },
      { step: "two held, one released"; unsaved: true; listeners: 1 },
      { step: "all released"; unsaved: false; listeners: 0 },
      { step: "held, then forgotten"; unsaved: false; listeners: 0 },
    ]
  >;

  /** what the listener does: both eras of the API, since the browser chooses the words */
  export type Prompts = Expect<
    Invoke<typeof firePrompt, []>,
    "=",
    { defaultPrevented: true; returnValue: "" }
  >;
}

declare namespace everythingSent {
  /** typing not yet queued counts, and so does a queue; either is waited for, and not for ever */
  export type Cases = Table<
    typeof waitUntilSent,
    [
      [args: [held: "nothing"], expected: true],
      [args: [held: "typing, for a moment"], expected: true],
      [args: [held: "a queue, for a moment"], expected: true],
      [args: [held: "a queue"], expected: false],
      [args: [held: "a queue whose workspace closed"], expected: true],
    ]
  >;
}
