/**
 * How hard the tutor is asked to think, and which settings this model has.
 *
 * THE LEVELS ARE HANDED IN, NOT DISCOVERED. The four models behind the tutor
 * offer four different sets -- one of them cannot be told to stop thinking at
 * all -- so a control drawn from a list compiled into this client would offer
 * settings that do not exist. What is offered is settled on the server, long
 * before anybody opens a workspace, and arrives with everything else the
 * session needs to start: see `endpoints.py`, which asks the tutor, and
 * `Workspace.svelte`, which passes the answer down.
 *
 * WHICH IS WHY THERE IS NO CLAMPING HERE, and no request. An earlier version
 * took a single configured LEVEL and had to fetch the model's real set to
 * check it against -- a round trip, a loading state, a control that could not
 * be drawn until it arrived, and a rule for what to do when the two
 * disagreed. Being given the set instead deletes all four problems: a level
 * that cannot be picked is one that was never drawn.
 *
 * WHAT THE PERSON IS ACTUALLY CHOOSING is how long they are willing to wait.
 * More thinking is slower and often better, and neither half of that is worth
 * hiding from them -- a tutor that takes eight seconds over "why is this
 * indented wrong" has misread the moment, and one that takes two over a
 * genuine logic bug has too.
 *
 * NOT REMEMBERED BETWEEN VISITS, unlike the text size. Where a workspace opens
 * is a decision its course made, and a value left in this browser last week
 * would quietly outrank an instructor's setting for a session they are running
 * now. Within a sitting it stays put, which is the part somebody notices.
 */

import { THINKING, type Thinking as Level } from "../wsfs/contract";

export class Thinking {
  /**
   * The levels this model has, least first -- empty until told, which is also
   * what a model with nothing to choose between looks like. Either way the
   * control draws nothing, rather than a dead one.
   */
  offered = $state<Level[]>([]);

  /** What the next question will be asked at, or nothing while unknown. */
  level = $state<Level | undefined>(undefined);

  constructor(offered: readonly string[] = []) {
    this.told(offered);
  }

  /**
   * What this model offers, as the server named them.
   *
   * FILTERED THROUGH `THINKING` RATHER THAN TAKEN AS GIVEN, which does two
   * jobs at once: it puts them in the order a slider has to draw them in
   * whatever order they arrived, and it drops a word this client does not
   * know -- a level added on a server that has been deployed ahead of this
   * page. Showing a level whose label and meaning are unknown here would be
   * worse than not offering it yet.
   */
  told(offered: readonly string[]) {
    const levels = THINKING.filter((one) => offered.includes(one));
    this.offered = levels;
    /**
     * KEPT IF IT SURVIVED. Somebody who chose `high` should not be dropped to
     * the default because the list was set again with `high` still in it.
     */
    this.level =
      this.level !== undefined && levels.includes(this.level)
        ? this.level
        : levels[0];
  }

  /** Whether there is anything to choose between. Drives whether it is drawn. */
  get choosable(): boolean {
    return this.offered.length > 1;
  }

  /** Where the chosen level sits along `offered` -- what a slider is set to. */
  get at(): number {
    const found = this.level === undefined ? -1 : this.offered.indexOf(this.level);
    return found < 0 ? 0 : found;
  }

  set at(index: number) {
    const held = this.offered[Math.min(this.offered.length - 1, Math.max(0, index))];
    if (held !== undefined) this.level = held;
  }
}
