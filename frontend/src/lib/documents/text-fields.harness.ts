/** What `text-fields.ts`'s tests call. Imported by it as a type only. */
import * as Y from "yjs";
import { JsonDocument, layout, type Format } from "../json/document";
import type { Json } from "../json/parse";
import { DECK } from "../editors/cards/format";
import { TextFields, textAt, type Field } from "./text-fields";

const A = { id: "a", front: "What makes energy?", back: "Mitochondria" };
const B = { id: "b", front: "Holds DNA?", back: "The nucleus", hint: "" };
const START = `${layout({ title: "Cells", count: 7, about: "", cards: [A, B] } as Json)}\n`;

type State = "clean" | "broken elsewhere" | "read-only";

/** One person's open deck, with a box on `field`; `other` is somebody else's hand in the same text. */
const open = (state: State, field: Field) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, START);
  const other = (at: number, removed: number, inserted: string) =>
    text.doc!.transact(() => {
      text.delete(at, removed);
      text.insert(at, inserted);
    }, "somebody else");
  const at = (what: string) => text.toString().indexOf(what);
  const doc = new JsonDocument(text, DECK as Format<unknown>, { schedule: () => {}, settle: false, readonly: state === "read-only" });
  if (state === "broken elsewhere") other(at('"about"'), 0, "oops ");
  const fields = new TextFields(doc);
  const box = document.createElement("input");
  document.body.append(box);
  fields.edit(box, field);
  const type = (value: string) => {
    box.value = value;
    box.dispatchEvent(new Event("input"));
  };
  return { text, doc, box, type, other, at };
};

/** Type `value` into the box on `field`: what the box and the file say after. */
export const typeInto = (state: State, field: Field, value: string) => {
  const { doc, box, type } = open(state, field);
  type(value);
  return { box: box.value, file: textAt(doc, field) ?? null };
};

/** Somebody else types at the title's end while the caret here is after its first word; then this person types at its start. */
export const typeTogether = (state: State) => {
  const { doc, box, type, other, at } = open(state, ["title"]);
  box.focus();
  box.setSelectionRange(5, 5);
  other(at('Cells"') + 5, 0, " (unit 2)");
  const [before, caret] = [box.value, box.selectionStart];
  type(`My ${box.value}`);
  return { before, caret, file: textAt(doc, ["title"]) ?? null, box: box.value };
};

/** Somebody else types at both edges of what is selected here, the title's second word; then this person types over it. */
export const typeOver = () => {
  const { doc, box, type, other, at } = open("clean", ["title"]);
  type("My Cells here");
  box.focus();
  box.setSelectionRange(3, 8);
  other(at("Cells here"), 0, "tiny ");
  other(at(" here"), 0, "!");
  const [from, to] = [box.selectionStart ?? 0, box.selectionEnd ?? 0];
  const selected = box.value.slice(from, to);
  type(`${box.value.slice(0, from)}notes${box.value.slice(to)}`);
  return { selected, file: textAt(doc, ["title"]) ?? null };
};

/** Card b is taken out of the text and put back first, by somebody else, while its front is open here; then it is typed into. */
export const afterMove = () => {
  const { text, box, type, other, at } = open("clean", ["cards", "b", "front"]);
  const written = (JSON.parse(START) as { cards: unknown[] }).cards;
  const listAt = at('"cards"');
  const put = (cards: unknown[]) => other(listAt, text.toString().lastIndexOf("]") + 1 - listAt, `"cards": ${JSON.stringify(cards)}`);
  put([written[0]]);
  const whileGone = box.value;
  put([written[1], written[0]]);
  type("Holds the DNA?");
  const { cards } = JSON.parse(text.toString()) as { cards: { id: string; front: string }[] };
  return { whileGone, fronts: cards.map((card) => `${card.id}: ${card.front}`), box: box.value };
};
