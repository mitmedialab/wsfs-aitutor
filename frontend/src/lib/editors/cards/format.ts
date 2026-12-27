/**
 * A flashcard deck, `.cards`: what is in the file, and how it is read.
 *
 *   {
 *     "title": "Photosynthesis",
 *     "about": "For Thursday's quiz",
 *     "cards": [
 *       {
 *         "id": "k3f9a2",
 *         "front": "What does chlorophyll absorb?",
 *         "back": "Mostly red and blue light; it reflects green.",
 *         "hint": "Why are leaves green?",
 *         "box": 2,
 *         "seen": 3,
 *         "missed": 1
 *       }
 *     ]
 *   }
 *
 * The title, the about, and a card's front, back and hint are TEXT: two
 * people typing in one merge character by character. Everything else --
 * where a card is in study (`box`, 1 to 5, Leitner's boxes), how often it
 * was seen and missed -- one side wins. Cards are told apart by `id`, so
 * two people moving one card at once leave one card.
 *
 * Study progress is in the file, on purpose: the tutor reads the same file,
 * and which cards keep being missed is the most useful thing it can know.
 */
import type { Format } from "../../json/document";
import type { Json, Segment } from "../../json/parse";

/** One flashcard, as {@link DECK} reads it from the file. */
export type Card = {
  /** Tells cards apart, so that two people moving or removing one card at once leave one card. */
  id: string;
  /** The question side. Text: typing in it merges character by character. */
  front: string;
  /** The answer side. Text. */
  back: string;
  /** Shown on request while studying, before the back. Text; empty for none. */
  hint: string;
  /** Leitner box: 1 is "still learning", 5 is "knows it". */
  box: number;
  /** How many times it has been studied. */
  seen: number;
  /** How many of those the answer was not known: what the tutor reads to see what is hard. */
  missed: number;
  /** Who made it, when it was not the person: `tutor`. Empty otherwise. */
  by: string;
};

/** A `.cards` file, as {@link DECK} reads it. The title and about are text. */
export type Deck = { title: string; about: string; cards: Card[] };

/** How many Leitner boxes there are: a card's `box` is 1 to `BOXES`. */
export const BOXES = 5;

const TEXT = new Set(["front", "back", "hint"]);

/** A short random id for a new card. */
export const newId = () => Math.random().toString(36).slice(2, 8);

/** A new card: in the first box, never seen, made by the person. */
export const newCard = (front = "", back = ""): Card => ({
  id: newId(),
  front,
  back,
  hint: "",
  box: 1,
  seen: 0,
  missed: 0,
  by: "",
});

const text = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown, least: number, most: number, otherwise: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(most, Math.max(least, Math.round(value))) : otherwise;

/**
 * The deck's format, for `JsonDocument`: the title, the about and a
 * card's front, back and hint are text; cards are keyed by `id`; a new file
 * is one empty card; and `read` takes any JSON without throwing (see the
 * `Read` tests below).
 */
export const DECK: Format<Deck> = {
  policy: {
    text: (path: Segment[], kind) =>
      kind === "string" &&
      ((path.length === 1 && (path[0] === "title" || path[0] === "about")) ||
        (path.length === 3 && path[0] === "cards" && TEXT.has(String(path[2])))),
  },
  keyedLists: [["cards"]],
  empty: () => ({ title: "", about: "", cards: [newCard()] }),
  read: (value: Json | undefined): Deck => {
    const object = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
    const seenIds = new Set<string>();
    const cards: Card[] = [];
    for (const one of Array.isArray(object.cards) ? object.cards : []) {
      if (one === null || typeof one !== "object" || Array.isArray(one)) continue;
      const id = text(one.id);
      if (id === "" || seenIds.has(id)) continue;
      seenIds.add(id);
      cards.push({
        id,
        front: text(one.front),
        back: text(one.back),
        hint: text(one.hint),
        box: count(one.box, 1, BOXES, 1),
        seen: count(one.seen, 0, 1e6, 0),
        missed: count(one.missed, 0, 1e6, 0),
        by: text(one.by),
      });
    }
    return { title: text(object.title), about: text(object.about), cards };
  },
};

/** Where a card is in the file's list -- its index, which is what a path says. */
export const indexOf = (deck: Deck, id: string) => deck.cards.findIndex((card) => card.id === id);

/**
 * What to study next: the lowest box first, the least seen within it, and
 * never the card just shown when there is another.
 */
export const nextCard = (deck: Deck, after?: string): Card | undefined => {
  const ready = deck.cards.filter((card) => card.front.trim() !== "" || card.back.trim() !== "");
  const studyOrder = [...ready].sort((a, b) => a.box - b.box || a.seen - b.seen || indexOf(deck, a.id) - indexOf(deck, b.id));
  return studyOrder.find((card) => card.id !== after) ?? studyOrder[0];
};

/** How many cards are in each box, 1 to 5. */
export const boxes = (deck: Deck) => {
  const counts = Array.from({ length: BOXES }, () => 0);
  for (const card of deck.cards) counts[card.box - 1]++;
  return counts;
};

/** A deck as a reader -- a person skimming, or a model -- wants it: one block per card. */
export const describe = (deck: Deck) => {
  const lines = [`Deck: ${deck.title || "(untitled)"}${deck.about ? ` -- ${deck.about}` : ""}`, `${deck.cards.length} cards; in boxes 1-${BOXES}: ${boxes(deck).join(", ")}`];
  deck.cards.forEach((card, index) => {
    lines.push(
      `\n[${index}] id ${card.id}, box ${card.box}, seen ${card.seen}, missed ${card.missed}${card.by ? `, made by ${card.by}` : ""}`,
      `  front: ${card.front || "(empty)"}`,
      `  back:  ${card.back || "(empty)"}`,
      ...(card.hint ? [`  hint:  ${card.hint}`] : []),
    );
  });
  return lines.join("\n");
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure, Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { everyPair, fewLost, gradeTogether, halfDone, holdsUp, inTurn, together, tutorUndo, undoMove, undoPastWhatWasTypedIn, undoWhatWasTypedIn } from "./format.harness";

declare namespace DECK {
  /** two people at once, each a keystroke at a time, then hearing each other and settling */
  export type Together = Table<
    typeof together,
    [
      /** a card added after one that is moved, typed in and removed at once: the new card stays */
      [
        args: [
          { move: "b"; by: -1 },
          { type: '"q"'; card: "a"; field: "back"; at: 1 },
          { add: "a"; id: "n0"; front: "New" },
          { remove: "a" },
        ],
        expected: {
          same: true;
          valid: true;
          cards: { b: "Holds DNA? | The nucleus"; n0: "New | "; c: "Makes proteins? | Ribosomes" };
          ids: ["b", "n0", "c"];
        },
      ],
      /** both typing on one card's back keep both */
      [
        args: [{ type: "xy"; card: "a"; field: "back"; at: 0 }, { type: "!"; card: "a"; field: "back"; at: 12 }],
        expected: {
          same: true;
          valid: true;
          cards: { a: "What makes energy? | xyMitochondria!"; b: "Holds DNA? | The nucleus"; c: "Makes proteins? | Ribosomes" };
          ids: ["a", "b", "c"];
        },
      ],
      /** editing different cards: both kept */
      [
        args: [{ type: "zz"; card: "b"; field: "front"; at: 4 }, { type: "Q"; card: "c"; field: "back"; at: 3 }],
        expected: {
          same: true;
          valid: true;
          cards: { a: "What makes energy? | Mitochondria"; b: "Holdzzs DNA? | The nucleus"; c: "Makes proteins? | RibQosomes" };
          ids: ["a", "b", "c"];
        },
      ],
      /** removing beats changing: typing into a card somebody deletes goes with it */
      [
        args: [{ remove: "a" }, { type: "zz"; card: "a"; field: "back"; at: 3 }],
        expected: {
          same: true;
          valid: true;
          cards: { b: "Holds DNA? | The nucleus"; c: "Makes proteins? | Ribosomes" };
          ids: ["b", "c"];
        },
      ],
      /** ...even typing with quotes in it, which is written `\"` */
      [
        args: [{ remove: "b" }, { type: '"q"'; card: "b"; field: "back"; at: 3 }],
        expected: {
          same: true;
          valid: true;
          cards: { a: "What makes energy? | Mitochondria"; c: "Makes proteins? | Ribosomes" };
          ids: ["a", "c"];
        },
      ],
      /** both moving one card at once: it moves once */
      [
        args: [{ move: "b"; by: -1 }, { move: "b"; by: -1 }],
        expected: {
          same: true;
          valid: true;
          cards: { b: "Holds DNA? | The nucleus"; a: "What makes energy? | Mitochondria"; c: "Makes proteins? | Ribosomes" };
          ids: ["b", "a", "c"];
        },
      ],
      /** the tutor rewriting a back (by a written path) while a person types in it: both kept */
      [
        args: [
          { tutor: [{ op: "set"; path: "cards[1].back"; value: "The nucleus, inside a membrane" }] },
          { type: "!"; card: "b"; field: "back"; at: 11 },
        ],
        expected: {
          same: true;
          valid: true;
          cards: {
            a: "What makes energy? | Mitochondria";
            b: "Holds DNA? | The nucleus, inside a membrane!";
            c: "Makes proteins? | Ribosomes";
          };
          ids: ["a", "b", "c"];
        },
      ],
    ]
  >;

  /** both grading one card at once: one person's grade, whole, never glued numbers */
  export type TwoGradesAtOnce = Table<
    typeof gradeTogether,
    [
      [args: [true, true], expected: { same: true; valid: true; oneGrade: true }],
      [args: [true, false], expected: { same: true; valid: true; oneGrade: true }],
      [args: [false, false], expected: { same: true; valid: true; oneGrade: true }],
    ]
  >;

  /** reading a file: junk and cards with no id are skipped, the first copy of an id is the one read, and the numbers are whole and in range */
  export type Read = Table<
    typeof DECK.read,
    [
      [
        args: [value: { title: 7; cards: [{ id: "a"; front: "Q"; box: 9; seen: -2; missed: 2.6 }, { front: "no id" }, { id: "a"; front: "copy" }, ["junk"]] }],
        expected: { title: ""; about: ""; cards: [{ id: "a"; front: "Q"; back: ""; hint: ""; box: 5; seen: 0; missed: 3; by: "" }] },
      ],
      /** a box that is not a number is the first box */
      [
        args: [value: { about: "Quiz"; cards: [{ id: "b"; back: "A"; box: "3"; by: "tutor" }] }],
        expected: { title: ""; about: "Quiz"; cards: [{ id: "b"; front: ""; back: "A"; hint: ""; box: 1; seen: 0; missed: 0; by: "tutor" }] },
      ],
    ]
  >;

  /** the tutor's change is taken back on its own, and the person's typing stays */
  export type TutorUndo = Expect<
    Invoke<typeof tutorUndo, []>,
    "=",
    {
      before: { can: true; back: "Ribosomes, on the rough ER" };
      after: { can: false; back: "Ribosomes"; mine: "Mitochondria!!" };
    }
  >;

  /** a move is one step to take back, though it is written as a removal and an insertion */
  export type UndoMove = Table<
    typeof undoMove,
    [
      [args: ["tutor"], expected: { moved: "b c a"; undone: "a b c"; again: "a b c" }],
      [args: ["person"], expected: { moved: "b c a"; undone: "a b c"; again: "a b c" }],
    ]
  >;

  /** a card that somebody has typed in since is not taken back, nor is anything written: their words would be left between the cards, and no program could read the deck */
  export type UndoWhatWasTypedIn = Table<
    typeof undoWhatWasTypedIn,
    [
      [args: ["tutor", "insert"], expected: { undone: "something was written in it since"; same: true; valid: true; back: "!!Yes"; goesOn: true }],
      [args: ["tutor", "move"], expected: { undone: "something was written in it since"; same: true; valid: true; back: "!!Mitochondria"; goesOn: true }],
      [args: ["person", "insert"], expected: { undone: "something was written in it since"; same: true; valid: true; back: "!!Yes"; goesOn: true }],
      [args: ["person", "move"], expected: { undone: "something was written in it since"; same: true; valid: true; back: "!!Mitochondria"; goesOn: true }],
      [args: ["tutor", "move", { isAtOnce: true }], expected: { undone: "something was written in it since"; same: true; valid: true; back: "!!Mitochondria"; goesOn: true }],
      [args: ["tutor", "insert", { isTypingOn: true }], expected: { undone: "something was written in it since"; same: true; valid: true; back: "!!mYes"; goesOn: true }],
      [args: ["person", "move", { isTypingOn: true }], expected: { undone: "something was written in it since"; same: true; valid: true; back: "!!mMitochondria"; goesOn: true }],
    ]
  >;

  /** a step that can't be taken back writes nothing and is passed over: the next press takes back the one before it */
  export type UndoPastWhatWasTypedIn = Table<
    typeof undoPastWhatWasTypedIn,
    [
      [args: [], expected: { presses: ["something was written in it since, nothing written", "true, written", "nothing to undo, nothing written"]; cards: ["n1: !!Yes", "a: Mitochondria", "b: The nucleus", "c: Ribosomes"] }],
      [args: [{ isRestored: true }], expected: { presses: ["something was written in it since, nothing written", "true, written", "nothing to undo, nothing written"]; cards: ["n1: !!Yes", "a: Mitochondria", "b: The nucleus", "c: Ribosomes"] }],
    ]
  >;

  /**
   * every pair of 20 things two people (or the tutor) can do at once --
   * typing at either end, Enter, erasing, retitling, adding, removing and
   * moving cards, grading, the tutor's edits, typing into the file's text --
   * ends as one deck
   */
  export type EveryPair = Expect<Invoke<typeof everyPair, []>, "=", { tried: 400; bad: [] }>;

  /**
   * people editing the text beside the cards by hand, each hearing the others
   * before every key: nothing they wrote is ever taken out, not even a comma
   */
  export type InTurn = Configure<{ timeout: 60_000 }, Table<
    typeof inTurn,
    [
      [args: [people: 1, sessions: 40], expected: { letters: 0; commas: 0; first: "" }],
      [args: [people: 2, sessions: 40], expected: { letters: 0; commas: 0; first: "" }],
    ]
  >>;

  /**
   * what one person begins in the text and leaves, just after two typed in one
   * place of another card and ten minutes later: nobody's browser takes it out
   */
  export type HalfDone = Configure<{ timeout: 30_000 }, Table<
    typeof halfDone,
    [
      [args: ["an id to type again", minutes: 0], expected: ""],
      [args: ["an id to type again", minutes: 10], expected: ""],
      [args: ["a new card", minutes: 0], expected: ""],
      [args: ["a new card", minutes: 10], expected: ""],
      [args: ["a line in place of another", minutes: 0], expected: ""],
      [args: ["a line in place of another", minutes: 10], expected: ""],
    ]
  >>;

  /**
   * two and three people doing anything -- with quotes and Enter in what
   * they type -- for 30 rounds: nobody diverges, and the deck almost always
   * stays one
   */
  /** Heavy on purpose: many sessions, many rounds. */
  export type Soak = Configure<{ timeout: 30_000 }, Table<
    typeof holdsUp,
    [
      [args: [seeds: 30, rounds: 30, hear: 0.95, most: 1, crowd: 2], expected: { divergences: 0; fewInvalid: true }],
      [args: [seeds: 30, rounds: 30, hear: 0.9, most: 4, crowd: 3], expected: { divergences: 0; fewInvalid: true }],
      [args: [seeds: 30, rounds: 30, hear: 0.5, most: 10, crowd: 3], expected: { divergences: 0; fewInvalid: true }],
    ]
  >>;

  /**
   * LOSS: of everything typed by a group, nothing is gone that nobody chose
   * to remove -- every letter is erased by someone who saw it, gone with a
   * card somebody removed or moved at that moment, or still there
   * (`json/ledger.harness.ts`)
   */
  export type Loss = Configure<{ timeout: 60_000 }, Table<
    typeof fewLost,
    [
      [args: [seeds: 30, rounds: 30, hear: 0.9, crowd: 3, most: 0], expected: { lossWithinBound: true }],
      [args: [seeds: 30, rounds: 40, hear: 0.5, crowd: 5, most: 0], expected: { lossWithinBound: true }],
    ]
  >>;
}
