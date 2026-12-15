/** What `document.ts`'s tests call. Imported by `document.ts` as a type only. */
import * as Y from "yjs";

import { DECK, type Deck } from "../cards/format";
import { JsonDocument, layout, parsePath } from "./document";

const DECK_TEXT = `${layout({
  title: "Cells",
  about: "",
  cards: [
    { id: "a", front: "What does a mitochondrion do?", back: "Makes ATP", hint: "", box: 1, seen: 0, missed: 0, by: "" },
    { id: "b", front: "What holds the DNA?", back: "The nucleus", hint: "", box: 2, seen: 1, missed: 0, by: "" },
  ],
})}\n`;

/** Two clients of one deck, each with its own `JsonDocument`; `hear` passes what one did to the other. */
const two = () => {
  const docs = [new Y.Doc(), new Y.Doc()];
  docs[0].getText("t").insert(0, DECK_TEXT);
  Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]));
  const decks = docs.map((doc) => new JsonDocument<Deck>(doc.getText("t"), DECK, { schedule: (callback) => callback() }));
  const hear = () => {
    for (let round = 0; round < 4; round++) {
      Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0], Y.encodeStateVector(docs[1])));
      Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[1], Y.encodeStateVector(docs[0])));
      for (const deck of decks) deck.flush();
    }
  };
  return { docs, decks, hear, done: () => decks.forEach((deck) => deck.destroy()) };
};

export const paths = () => [
  parsePath("cards[2].back"),
  parsePath("tracks.0.steps.4"),
  parsePath('meta["a.b"].c'),
  parsePath(["cells", 1, "source"]),
];

/**
 * The tutor rewrites a card's back while the person types at its end: both
 * are there. Then the person undoes: only their typing goes. Then "undo the
 * tutor's change": only the tutor's goes.
 */
export const tutorAndPerson = () => {
  const { decks, hear, done } = two();
  const [person, tutorSide] = decks;
  // The person types at the end of card b's back, a character at a time.
  for (const typed of [" (in eukaryotes)"]) person.type(["cards", 1, "back"], person.value.cards[1].back + typed);
  // At the same moment, in the other browser, the tutor rewrites its start.
  const told = tutorSide.edit([{ op: "set", path: "cards[1].back", value: "Inside the nucleus" }], "tutor");
  hear();
  const merged = person.value.cards[1].back;
  const same = person.text.toString() === tutorSide.text.toString();
  person.undo();
  hear();
  const afterPersonUndo = tutorSide.value.cards[1].back;
  const canUndo = tutorSide.canUndoTutor;
  tutorSide.undoTutor();
  hear();
  const afterTutorUndo = person.value.cards[1].back;
  done();
  return { told, merged, same, afterPersonUndo, canUndo, afterTutorUndo };
};

/**
 * The tutor reads the deck, and thinks. Meanwhile the person types at the end
 * of card b's back and adds a card at the top. Then the tutor's edits arrive,
 * worked out from what it read: card b's back rewritten, card a's front
 * rewritten -- by index, as it read them.
 */
export const staleTutor = () => {
  const { decks, hear, done } = two();
  const [person, tutorSide] = decks;
  const read = tutorSide.text.toString();
  person.type(["cards", 1, "back"], `${person.value.cards[1].back} (in eukaryotes)`);
  person.edit([{ op: "insert", path: "cards", index: 0, value: { id: "n", front: "New", back: "", hint: "", box: 1, seen: 0, missed: 0, by: "" } }]);
  hear();
  const told = tutorSide.edit(
    [
      { op: "set", path: "cards[1].back", value: "Inside the nucleus" },
      { op: "set", path: "cards[0].front", value: "What does a mitochondrion make?" },
    ],
    "tutor",
    read,
  );
  hear();
  const cards = person.value.cards.map((card) => `${card.id}: ${card.front} / ${card.back}`);
  done();
  return { told, cards };
};

/** The tutor's edit to a card the person removed while it was thinking: refused, not done to whatever card took its place. */
export const tutorOnRemoved = () => {
  const { decks, hear, done } = two();
  const [person, tutorSide] = decks;
  const read = tutorSide.text.toString();
  person.edit([{ op: "remove", path: "cards[0]" }]);
  hear();
  const told = tutorSide.edit([{ op: "set", path: "cards[0].back", value: "Mitochondria" }], "tutor", read);
  hear();
  const backs = person.value.cards.map((card) => card.back);
  done();
  return { told, backs };
};

/** A batch worked out from an old read: its own new card at the top, then that card's front set -- index 0 is the tutor's card, not the person's. */
export const staleBatch = () => {
  const { decks, hear, done } = two();
  const [person, tutorSide] = decks;
  const read = tutorSide.text.toString();
  person.edit([{ op: "insert", path: "cards", index: 1, value: { id: "p", front: "Person's", back: "", hint: "", box: 1, seen: 0, missed: 0, by: "" } }]);
  hear();
  const told = tutorSide.edit(
    [
      { op: "insert", path: "cards", index: 0, value: { id: "t", front: "", back: "", hint: "", box: 1, seen: 0, missed: 0, by: "tutor" } },
      { op: "set", path: "cards[0].front", value: "The tutor's" },
      { op: "set", path: "cards[2].back", value: "The nucleus, inside a membrane" },
    ],
    "tutor",
    read,
  );
  hear();
  const cards = person.value.cards.map((card) => `${card.id}: ${card.front} / ${card.back}`);
  done();
  return { told, cards };
};

/** A tutor's batch: a new card, a fixed front, a removed card -- in order, each against the deck as the one before left it. */
export const batch = () => {
  const { decks, hear, done } = two();
  const [tutorSide, person] = decks;
  const told = tutorSide.edit(
    [
      { op: "insert", path: "cards", value: { id: "c", front: "What makes proteins?", back: "Ribosomes", hint: "", box: 1, seen: 0, missed: 0, by: "tutor" } },
      { op: "set", path: ["cards", 0, "front"], value: "What does a mitochondrion make?" },
      { op: "remove", path: "cards[1]" },
      { op: "set", path: "cards[9].back", value: "nope" },
    ],
    "tutor",
  );
  hear();
  const result = {
    told,
    fronts: person.value.cards.map((card) => card.front),
    by: person.value.cards.map((card) => card.by),
    valid: (() => {
      try {
        JSON.parse(person.text.toString());
        return true;
      } catch {
        return false;
      }
    })(),
  };
  done();
  return result;
};

/** Both move one card at once: it is moved once, on both. */
export const bothMove = () => {
  const { decks, hear, done } = two();
  decks[0].move(["cards"], 1, 0);
  decks[1].move(["cards"], 1, 0);
  hear();
  const ids = decks.map((deck) => deck.value.cards.map((card) => card.id).join(","));
  const same = decks[0].text.toString() === decks[1].text.toString();
  done();
  return { ids, same };
};

/**
 * One person types into card b's back and hint while the other moves card b
 * to the top, neither having seen the other: the typing is in the moved
 * card, once, on both sides.
 */
export const typedWhileMoved = (
  back: string | string[] = "The nucleus (in eukaryotes)",
  hint = "Not the cytoplasm",
  /** The mover hears each keystroke on its own, as it would over a network, rather than all at once. */
  apart = false,
) => {
  const { docs, decks, hear, done } = two();
  const [typist, mover] = decks;
  const moved = mover.move(["cards"], 1, 0).ok;
  const typed = () => {
    if (!apart) return;
    Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0], Y.encodeStateVector(docs[1])));
    mover.flush();
  };
  for (const value of [back].flat()) {
    typist.type(["cards", 1, "back"], value);
    typed();
  }
  typist.type(["cards", 1, "hint"], hint);
  typed();
  hear();
  const cards = (deck: JsonDocument<Deck>) => deck.value.cards.map((card) => `${card.id}: ${card.back} / ${card.hint}`);
  const result = { moved, cards: cards(typist), same: typist.text.toString() === mover.text.toString() };
  done();
  return result;
};
