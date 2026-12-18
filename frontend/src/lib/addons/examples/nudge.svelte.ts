import type { WorkspaceAddOn, WorkspaceHandle } from "../index";
import { createComponentSnippet } from "../drawn";
import NudgeBanner from "./NudgeBanner.svelte";

export type NudgeOptions = {
  /** How long without anything done before the banner shows. */
  seconds?: number;
  /** What is put to the tutor, as if the person had asked it. */
  question?: string;
};

/** What the nudge puts to the tutor unless given another `question`. */
export const QUESTION =
  "I have been stuck for a little while. Can you give me a small hint about what to try next, without giving the answer away?";

/** The idle nudge itself; see {@link nudge}. `idle` is what its banner draws from. */
export class Nudge implements WorkspaceAddOn {
  /** Whether the person has done nothing for `seconds`: the banner shows while it is so. */
  idle = $state(false);
  readonly seconds: number;
  readonly question: string;
  readonly banner = createComponentSnippet(NudgeBanner, { nudge: this });

  #workspace: WorkspaceHandle | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor({ seconds = 120, question = QUESTION }: NudgeOptions = {}) {
    this.seconds = seconds;
    this.question = question;
  }

  attach = (workspace: WorkspaceHandle) => {
    this.#workspace = workspace;
    this.#wait();
    const stop = workspace.on("action", () => this.#wait());
    return () => {
      stop();
      clearTimeout(this.#timer);
      this.#workspace = undefined;
      this.idle = false;
    };
  };

  /** The banner's button: put the question to the tutor, and start counting again. */
  ask = async () => {
    const workspace = this.#workspace;
    if (workspace === undefined) return;
    const fileOnScreen = workspace.readFileOnScreen();
    this.#wait();
    await workspace.tutor.ask(
      this.question,
      `The student had done nothing in the workspace for ${this.seconds} seconds, ` +
        `then asked for a hint from a banner` +
        (fileOnScreen ? `, with ${fileOnScreen.path} on screen.` : "."),
    );
  };

  #wait() {
    this.idle = false;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => (this.idle = true), this.seconds * 1_000);
  }
}

/**
 * AN IDLE NUDGE: after `seconds` in which the person has done nothing in the
 * workspace, a banner offers to ask the tutor for a hint, and asks when it
 * is clicked. Anything the person does puts the banner away and starts the
 * count again.
 *
 * What it shows of the seam: hearing `action`, a `banner` drawn from state
 * the add-on keeps, and `tutor.ask` with `readFileOnScreen()` as context.
 *
 * Turn it on in development with `?addons=nudge`.
 */
export const nudge = (options?: NudgeOptions): WorkspaceAddOn => new Nudge(options);

import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { timeline } from "./nudge.harness";

declare namespace nudge {
  /**
   * On a clock: quiet for the whole of `seconds` shows the banner, and
   * anything done puts it away and starts the count again -- so somebody
   * who keeps working never sees it. Asking puts it away too, and once
   * detached it never comes back.
   */
  export type Timeline = Expect<
    Invoke<typeof timeline, []>,
    "=",
    {
      atAttach: false;
      quietForTwentyNine: false;
      quietForThirty: true;
      afterAction: false;
      busyForAMinute: false;
      quietAgain: true;
      afterQuestion: false;
      prompts: [
        {
          prompt: "Any hint?";
          context: "The student had done nothing in the workspace for 30 seconds, then asked for a hint from a banner.";
        },
      ];
      longAfterDetach: false;
    }
  >;
}
