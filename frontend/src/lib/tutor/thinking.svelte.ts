/**
 * How hard the tutor is asked to think, and which settings this model has.
 *
 * THE LEVELS ARE HANDED IN, NOT DISCOVERED. The four models behind the tutor
 * offer different sets -- two of them have no `off` -- so a control drawn
 * from a list compiled into this client would offer settings that do not
 * exist. What is offered is settled on the server, long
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

import { THINKING_LEVELS, type ThinkingLevel as Level } from "../wsfs/contract";

/**
 * The thinking levels one model offers, and the one chosen for the next
 * question: what {@link ThinkingSlider} draws and sets. Made empty and
 * {@link ThinkingLevels.setLevels} what the model offers once the server has said.
 */
export class ThinkingLevels {
  /**
   * The levels this model has, least first -- empty until told, which is also
   * what a model with nothing to choose between looks like. Either way the
   * control draws nothing, rather than a dead one.
   */
  levels = $state<Level[]>([]);

  /** What the next question will be asked at, or nothing while unknown. */
  level = $state<Level | undefined>(undefined);

  constructor(names: readonly string[] = []) {
    this.setLevels(names);
  }

  /**
   * What this model offers, as the server named them.
   *
   * FILTERED THROUGH `THINKING_LEVELS` RATHER THAN TAKEN AS GIVEN, which does two
   * jobs at once: it puts them in the order a slider has to draw them in
   * whatever order they arrived, and it drops a word this client does not
   * know -- a level added on a server that has been deployed ahead of this
   * page. Showing a level whose label and meaning are unknown here would be
   * worse than not offering it yet.
   *
   * The chosen level is kept if it is still offered, and is otherwise the
   * least one offered. See the tests under `ThinkingLevels` below.
   */
  setLevels(names: readonly string[]) {
    const levels = THINKING_LEVELS.filter((one) => names.includes(one));
    this.levels = levels;
    // Somebody who chose `high` is not dropped to the default because the
    // list was set again with `high` still in it.
    this.level =
      this.level !== undefined && levels.includes(this.level)
        ? this.level
        : levels[0];
  }

  /** Whether there is anything to choose between. Drives whether it is drawn. */
  get choosable(): boolean {
    return this.levels.length > 1;
  }

  /**
   * Where the chosen level sits along `levels` -- what a slider is set to.
   * Set past either end, it holds the level at that end.
   */
  get at(): number {
    const position = this.level === undefined ? -1 : this.levels.indexOf(this.level);
    return position < 0 ? 0 : position;
  }

  set at(index: number) {
    const level = this.levels[Math.min(this.levels.length - 1, Math.max(0, index))];
    if (level !== undefined) this.level = level;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { offerLevels, chooseThenSetLevels, slideTo } from "./thinking.harness";

declare namespace ThinkingLevels {
  /** what is offered is in THINKING_LEVELS's order, without words this client does not know, and the least is chosen */
  export type OfferedLevels = Table<
    typeof offerLevels,
    [
      [args: [names: ["high", "off", "medium"]], expected: { levels: ["off", "medium", "high"]; level: "off"; choosable: true }],
      [args: [names: ["low", "turbo", "high"]], expected: { levels: ["low", "high"]; level: "low"; choosable: true }],
      /** one level is nothing to choose between, and is not drawn */
      [args: [names: ["medium"]], expected: { levels: ["medium"]; level: "medium"; choosable: false }],
      [args: [names: []], expected: { levels: []; level: null; choosable: false }],
    ]
  >;

  /** told again, the chosen level is kept while it is still offered, and is otherwise the least one */
  export type NewLevels = Table<
    typeof chooseThenSetLevels,
    [
      [args: [first: ["off", "low", "high"], choice: "high", then: ["low", "high"]], expected: "high"],
      [args: [first: ["off", "low", "high"], choice: "high", then: ["off", "low"]], expected: "off"],
      [args: [first: ["off", "low", "high"], choice: "low", then: []], expected: null],
    ]
  >;

  /** the slider's position picks a level, held at the ends rather than lost past them */
  export type SliderPosition = Table<
    typeof slideTo,
    [
      [args: [to: 1], expected: { level: "low"; at: 1 }],
      [args: [to: 9], expected: { level: "high"; at: 3 }],
      [args: [to: -2], expected: { level: "off"; at: 0 }],
    ]
  >;
}
