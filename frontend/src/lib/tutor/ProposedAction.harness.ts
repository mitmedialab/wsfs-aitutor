/**
 * What `ProposedAction.svelte`'s test snippets are handed, as `h`.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import type { Choice, Part } from "./conversation.svelte";
import type { ChangeOutcome } from "./tools";

export { offers, press, settle, stateOf, statusOf } from "./ProposedChange.harness";

type ToolPart = Extract<Part, { type: "tool" }>;

/** Two things for the board, offered. */
export const ADD: ToolPart = {
  type: "tool",
  id: "a1",
  name: "edit_document",
  input: {
    edits: [
      { op: "insert", path: "items", value: { type: "note", text: "x = 3" } },
      { op: "insert", path: "items", value: { type: "math", latex: "y=2x" } },
    ],
  },
  result: { ok: true, text: "Offered.", images: [], data: { status: "proposed", path: "lesson.board" } },
};

/** Two changes to a deck of cards, offered. */
export const EDIT: ToolPart = {
  type: "tool",
  id: "a2",
  name: "edit_document",
  input: {
    edits: [
      { op: "set", path: "cards[2].back", value: "Paris" },
      { op: "remove", path: ["cards", 4] },
    ],
    why: "Fixes the capital.",
  },
  result: { ok: true, text: "Offered.", images: [], data: { status: "proposed", path: "deck.cards" } },
};

/** The same changes, made when the tutor asked: the student lets it change their files without asking. */
export const EDIT_MADE_AT_ONCE: ToolPart = {
  ...EDIT,
  id: "a3",
  result: { ok: true, text: "Changed.", images: [], data: { status: "applied", path: "deck.cards" } },
};

/** The things for the board, added on an earlier visit: the transcript read back says so. */
export const APPLIED_ADD: ToolPart = { ...ADD, id: "a4", choice: "applied" };

/** The changes to the deck, dismissed on an earlier visit. */
export const DISMISSED_EDIT: ToolPart = { ...EDIT, id: "a5", choice: "dismissed" };

/**
 * A `make` that keeps each call's path, answering each with
 * `answer`, and `recordChoice`, which keeps what the card said the student did.
 */
export const makeRecorder = (answer: ChangeOutcome = { ok: true, text: "Done." }) => {
  const calls: string[] = [];
  const choices: Choice[] = [];
  const make = async (_edits: unknown, path: string) => (calls.push(path), answer);
  return { make, calls, recordChoice: (choice: Choice) => void choices.push(choice), choices };
};

/** The changes the card lists, a line each. */
export const linesOf = (card: HTMLElement) =>
  [...card.querySelectorAll<HTMLElement>('[data-region="proposal-lines"] li')].map((line) => line.textContent);
