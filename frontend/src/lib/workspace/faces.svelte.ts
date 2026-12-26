/**
 * How a file with something drawn beside its text is looked at: the text, what
 * is drawn from it, or both side by side. For a Markdown file and its preview,
 * and a `.tree.json` file and its structure (`BESIDE` in `documents/views.ts`).
 *
 * What was chosen last is remembered in this browser, for each kind of file,
 * and the next file of that kind opens so. A file already open keeps its own.
 */

/** The text only, what is drawn only, or the two side by side. */
export type Face = "text" | "drawn" | "both";

/** The narrowest panel the two fit in side by side, at the usual text size. */
export const WIDE_ENOUGH = 560;

const KEY = "wsfs:face:";

const isFace = (value: unknown): value is Face => value === "text" || value === "drawn" || value === "both";

const readStored = (kind: string): Face | undefined => {
  try {
    const stored = globalThis.localStorage?.getItem(`${KEY}${kind}`);
    return isFace(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
};

const keep = (kind: string, face: Face) => {
  try {
    globalThis.localStorage?.setItem(`${KEY}${kind}`, face);
  } catch {
    /** A browser refusing to store this is not a reason to refuse to show it. */
  }
};

/**
 * One open file's: `shown` is what is on screen, reactive.
 *
 * IN A PANEL TOO NARROW FOR BOTH, where what is drawn can stand for the text
 * (`standsForText`), only one of the two is shown, the text to begin with.
 * Turning to the other does not forget that both were wanted: they are side by
 * side again as soon as there is room.
 */
export class Faces {
  readonly #kind: string;
  #chosen = $state<Face>("both");
  /** Which is in front while both are wanted and don't fit. */
  #front = $state<"text" | "drawn">("text");
  /** What `flip` goes back to from what is drawn. */
  #before: "text" | "both" = "text";
  /** Whether the panel is too narrow for both. Told by the panel. */
  isNarrow = $state(false);

  /** `kind` is what is drawn, `markdown` say, and what the choice is remembered under. */
  constructor(kind: string) {
    this.#kind = kind;
    this.#chosen = readStored(kind) ?? "both";
  }

  get shown(): Face {
    return this.#chosen === "both" && this.isNarrow ? this.#front : this.#chosen;
  }

  choose(face: Face) {
    if (this.shown !== "drawn") this.#before = this.shown;
    if (face !== "both") this.#front = face;
    if (this.#chosen === "both" && this.isNarrow) return;
    this.#chosen = face;
    keep(this.#kind, face);
  }

  /** To what is drawn, alone, and back to how it was before. */
  flip() {
    this.choose(this.shown === "drawn" ? this.#before : "drawn");
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { shownThrough, reopened, refuseStorage } from "./faces.harness";

declare namespace Faces {
  /** What is shown after each thing done, from a file of a kind never chosen for. */
  export type Turns = Table<
    typeof shownThrough,
    [
      [args: [steps: ["text", "drawn", "both"]], expected: ["both", "text", "drawn", "both"]],
      /** the shortcut goes to what is drawn, and back to how it was */
      [args: [steps: ["flip", "flip"]], expected: ["both", "drawn", "both"]],
      [args: [steps: ["text", "flip", "flip"]], expected: ["both", "text", "drawn", "text"]],
      /** opened on what is drawn: back is the text */
      [args: [steps: ["flip"], remembered: "drawn"], expected: ["drawn", "text"]],
      /** too narrow for both: the text first, then either; both again with room */
      [args: [steps: ["narrow", "flip", "flip", "wide"]], expected: ["both", "text", "drawn", "text", "both"]],
      [args: [steps: ["narrow", "drawn", "wide"]], expected: ["both", "text", "drawn", "both"]],
      /** chosen alone, it is alone however wide the panel is */
      [args: [steps: ["drawn", "narrow", "wide"]], expected: ["both", "drawn", "drawn", "drawn"]],
      [args: [steps: ["narrow", "text"], remembered: "drawn"], expected: ["drawn", "drawn", "text"]],
    ]
  >;

  /** The next file of the kind opens as the last was left. One only turned while too narrow has chosen nothing, and what isn't a face is nothing. */
  export type Remembered = Expect<Invoke<typeof reopened, []>, "=", { same: "drawn"; other: "both"; nonsense: "both" }>;

  /** A browser that refuses to store it still turns. */
  export type StorageRefused = Expect<Invoke<typeof refuseStorage, []>, "=", "drawn">;
}
