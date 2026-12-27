/** What `format.ts`'s tests call. Imported by `format.ts` as a type only. */
import * as Y from "yjs";

import { random } from "../../json/parse.harness";
import { editInTurn, hearSome, leaveHalfDone, openTogether, settleAll as settle, tryPairs, type ByHand, type Person as PersonWith } from "../../json/people.harness";
import { JsonDocument, layout, type DocEdit } from "../../json/document";
import type { Json } from "../../json/parse";
import { DECK, BOXES, type Deck } from "./format";
import { Ledger, countLost, total, type Account, type Cause } from "../../json/ledger.harness";

/** A small deck, as `begin` lays one out. */
export const START = `${layout({
  title: "Cells",
  about: "Biology, unit 2",
  cards: [
    { id: "a", front: "What makes energy?", back: "Mitochondria", hint: "", box: 1, seen: 0, missed: 0, by: "" },
    { id: "b", front: "Holds DNA?", back: "The nucleus", hint: "control center", box: 2, seen: 1, missed: 0, by: "" },
    { id: "c", front: "Makes proteins?", back: "Ribosomes", hint: "", box: 1, seen: 0, missed: 0, by: "" },
  ],
} as Json)}\n`;

type Person = PersonWith<{ deck: JsonDocument<Deck> }>;

const people = (count: number, initial = START, ledger?: Ledger): Person[] =>
  openTogether(count, initial, (text) => ({ deck: new JsonDocument(text, DECK, { schedule: () => {} }) }), ledger);

const settleAll = (all: Person[], ledger?: Ledger) => settle(all, (one) => one.deck, ledger);

type Field = "front" | "back" | "hint";

/** Something a person does to a deck. */
export type Act =
  | { type: string; card: string; field: Field; at: number }
  | { erase: number; card: string; field: Field; at: number }
  | { title: string; at: number }
  | { add: string | null; id: string; front?: string }
  | { remove: string }
  | { move: string; by: -1 | 1 }
  | { grade: string; correct: boolean }
  | { tutor: DocEdit[] }
  | { raw: string; at: string };

/**
 * The deck as the person's editor reads it now: straight from the text when
 * it reads cleanly, as the view's boxes are kept; its last good deck
 * otherwise. Not settled -- the app settles once a frame, not per keystroke.
 */
const now = (person: Person): Deck => person.deck.current;

/** Do `act` as the deck's editor would -- typing a keystroke at a time -- or, for `raw`, as Monaco would. */
export const perform = (person: Person, act: Act): boolean => {
  const { deck, text } = person;
  const indexOf = (id: string) => now(person).cards.findIndex((card) => card.id === id);
  if ("type" in act || "erase" in act) {
    const steps = "type" in act ? [...act.type] : Array.from({ length: act.erase }, () => "");
    let at = act.at;
    for (const char of steps) {
      const index = indexOf(act.card);
      if (index < 0) return false;
      const oldValue = now(person).cards[index][act.field];
      const where = Math.min(at, oldValue.length);
      const next = char === "" ? (where >= oldValue.length ? oldValue.slice(0, -1) : oldValue.slice(0, where) + oldValue.slice(where + 1)) : oldValue.slice(0, where) + char + oldValue.slice(where);
      if (!deck.type(["cards", index, act.field], next, oldValue).ok) return false;
      at = where + (char === "" ? 0 : 1);
    }
    return true;
  }
  if ("title" in act) {
    let at = act.at;
    for (const char of act.title) {
      const oldTitle = now(person).title;
      const where = Math.min(at, oldTitle.length);
      if (!deck.type(["title"], oldTitle.slice(0, where) + char + oldTitle.slice(where), oldTitle).ok) return false;
      at = where + 1;
    }
    return true;
  }
  if ("add" in act) {
    const after = act.add === null ? -1 : indexOf(act.add);
    const card = { id: act.id, front: act.front ?? "", back: "", hint: "", box: 1, seen: 0, missed: 0, by: "" };
    return deck.edit([{ op: "insert", path: ["cards"], index: after + 1, value: card }]).ok;
  }
  if ("remove" in act) {
    const index = indexOf(act.remove);
    return index >= 0 && deck.edit([{ op: "remove", path: ["cards", index] }]).ok;
  }
  if ("move" in act) {
    const index = indexOf(act.move);
    return index >= 0 && deck.edit([{ op: "move", path: ["cards"], from: index, to: index + act.by }]).ok;
  }
  if ("grade" in act) {
    const index = indexOf(act.grade);
    if (index < 0) return false;
    const card = now(person).cards[index];
    return deck.edit([
      { op: "set", path: ["cards", index, "box"], value: act.correct ? Math.min(BOXES, card.box + 1) : 1 },
      { op: "set", path: ["cards", index, "seen"], value: card.seen + 1 },
      ...(act.correct ? [] : [{ op: "set" as const, path: ["cards", index, "missed"], value: card.missed + 1 }]),
    ]).ok;
  }
  if ("tutor" in act) return deck.edit(act.tutor, "tutor").ok;
  // Typing into the file's text in Monaco: after the first occurrence of `at`, a keystroke at a time.
  const offset = text.toString().indexOf(act.at);
  if (offset < 0) return false;
  for (let n = 0; n < act.raw.length; n++) text.insert(offset + act.at.length + n, act.raw[n]);
  return true;
};

/** Whether a deck's text is one this format writes: parses, cards with unique ids and every field its type. */
export const valid = (text: string): string | undefined => {
  let value: { title?: unknown; about?: unknown; cards?: Record<string, unknown>[] };
  try {
    value = JSON.parse(text);
  } catch (error) {
    return `does not parse: ${String(error)}`;
  }
  if (typeof value.title !== "string" || typeof value.about !== "string") return "no title or about";
  if (!Array.isArray(value.cards)) return "no cards";
  const ids = new Set<string>();
  for (const card of value.cards) {
    if (typeof card.id !== "string" || ids.has(card.id)) return `card id ${String(card.id)} missing or twice`;
    ids.add(card.id);
    for (const field of ["front", "back", "hint", "by"])
      if (typeof card[field] !== "string") return `card ${card.id}: ${field} is not text`;
    for (const field of ["box", "seen", "missed"])
      if (typeof card[field] !== "number" || !Number.isInteger(card[field])) return `card ${card.id}: ${field} is not a whole number`;
    if ((card.box as number) < 1 || (card.box as number) > BOXES) return `card ${card.id}: box ${card.box}`;
  }
  return undefined;
};

const listCards = (person: Person) =>
  Object.fromEntries(now(person).cards.map((card) => [card.id, `${card.front} | ${card.back}`]));

/** Each person does one thing before hearing the others; then all hear and settle. */
export const together = (...acts: Act[]) => {
  const all = people(acts.length);
  acts.forEach((act, n) => perform(all[n], act));
  settleAll(all);
  const texts = all.map((one) => one.text.toString());
  const deck = now(all[0]);
  return {
    same: new Set(texts).size === 1,
    valid: valid(texts[0]) ?? true,
    cards: listCards(all[0]),
    ids: deck.cards.map((card) => card.id),
  };
};

/** Both grade one card at once: what it ends as. */
export const gradeTogether = (a: boolean, b: boolean) => {
  const all = people(2);
  perform(all[0], { grade: "b", correct: a });
  perform(all[1], { grade: "b", correct: b });
  settleAll(all);
  const texts = all.map((one) => one.text.toString());
  const card = now(all[0]).cards.find((one) => one.id === "b")!;
  return {
    same: new Set(texts).size === 1,
    valid: valid(texts[0]) ?? true,
    /** One person's grade, whole: box 3 and seen 2 (got), or box 1, seen 2, missed 1 (not yet). */
    oneGrade: (card.box === 3 && card.seen === 2) || (card.box === 1 && card.seen === 2),
  };
};

/** The tutor's changes are its own: taken back without the person's typing. */
export const tutorUndo = () => {
  const [one] = people(1);
  perform(one, { type: "!!", card: "a", field: "back", at: 12 });
  perform(one, { tutor: [{ op: "set", path: "cards[2].back", value: "Ribosomes, on the rough ER" }] });
  const before = { can: one.deck.canUndoTutor, back: now(one).cards[2].back };
  one.deck.undoTutor();
  return {
    before,
    after: { can: one.deck.canUndoTutor, back: now(one).cards[2].back, mine: now(one).cards[0].back },
  };
};

/** A card moved, and one press of undo, for the tutor and for a person: the card is back where it was, and there is nothing more to take back. */
export const undoMove = (by: "tutor" | "person") => {
  const [one] = people(1);
  one.deck.edit([{ op: "move", path: "cards", from: 0, to: 2 }], by);
  const order = () => now(one).cards.map((card) => card.id).join(" ");
  const moved = order();
  const undo = () => (by === "tutor" ? one.deck.undoTutor() : one.deck.undo());
  undo();
  const undone = order();
  undo();
  return { moved, undone, again: order() };
};

/**
 * A card added or moved, somebody else typing in it, and undo pressed: what
 * undo answers, whether everybody has one deck that reads, what the card's
 * back says, and whether a card can still be added. `isTypingOn`: they are
 * still typing, and undo is pressed before the next letter is heard.
 */
export const undoWhatWasTypedIn = (by: "tutor" | "person", what: "insert" | "move", { isAtOnce = false, isTypingOn = false } = {}) => {
  const all = people(2);
  const [one, other] = all;
  const added = { id: "n1", front: "New", back: "Yes", hint: "", box: 1, seen: 0, missed: 0, by: "" };
  one.deck.edit([what === "insert" ? { op: "insert", path: "cards", index: 0, value: added } : { op: "move", path: "cards", from: 0, to: 1 }], by);
  const id = what === "insert" ? "n1" : "a";
  if (!isAtOnce) settleAll(all);
  perform(other, { type: "!!", card: id, field: "back", at: 0 });
  settleAll(all);
  if (isTypingOn) perform(other, { type: "m", card: id, field: "back", at: 2 });
  const undone = by === "tutor" ? one.deck.undoTutor() : one.deck.undo();
  settleAll(all);
  const texts = all.map(({ text }) => text.toString());
  return {
    undone: undone.ok || undone.why,
    same: texts[0] === texts[1],
    valid: valid(texts[0]) ?? true,
    back: now(one).cards.find((card) => card.id === id)?.back,
    goesOn: one.deck.edit([{ op: "insert", path: "cards", index: 0, value: { ...added, id: "n2" } }]).ok,
  };
};

/**
 * Undo pressed again and again after somebody typed in what the last step
 * added: what each press answers, which cards are left, and whether the presses
 * that did nothing wrote anything. With `isRestored`, the card they typed in is
 * one that was removed and put back by an undo.
 */
export const undoPastWhatWasTypedIn = ({ isRestored = false } = {}) => {
  const all = people(2);
  const [one, other] = all;
  const added = { id: "n1", front: "New", back: "Yes", hint: "", box: 1, seen: 0, missed: 0, by: "" };
  one.deck.edit([{ op: "remove", path: "cards[2]" }]);
  one.deck.edit([{ op: "insert", path: "cards", index: 0, value: added }]);
  if (isRestored) {
    one.deck.edit([{ op: "remove", path: "cards[0]" }]);
    one.deck.undo();
  }
  settleAll(all);
  perform(other, { type: "!!", card: "n1", field: "back", at: 0 });
  settleAll(all);
  let writes = 0;
  one.doc.on("update", () => writes++);
  const press = () => {
    writes = 0;
    const outcome = one.deck.undo();
    return `${outcome.ok || outcome.why}, ${writes === 0 ? "nothing written" : "written"}`;
  };
  const presses = [press(), press(), press()];
  settleAll(all);
  return { presses, cards: now(other).cards.map((card) => `${card.id}: ${card.back}`) };
};

/** Things one person can do to `START`, covering each kind of act at either end. */
const ACTS: Act[] = [
  { type: "xy", card: "a", field: "back", at: 0 },
  { type: "!", card: "a", field: "back", at: 12 },
  { type: "zz", card: "b", field: "front", at: 4 },
  { type: "\n", card: "c", field: "hint", at: 0 },
  { erase: 3, card: "a", field: "back", at: 2 },
  { title: " 101", at: 5 },
  { add: null, id: "n1", front: "First" },
  { add: "c", id: "n2" },
  { add: "a", id: "n3", front: "Mid" },
  { remove: "a" },
  { remove: "c" },
  { move: "b", by: -1 },
  { move: "b", by: 1 },
  { move: "c", by: -1 },
  { grade: "a", correct: true },
  { grade: "a", correct: false },
  { tutor: [{ op: "set", path: "cards[0].back", value: "Mitochondria (the powerhouse)" }] },
  { tutor: [{ op: "insert", path: "cards", value: { id: "t1", front: "Tutor's", back: "card", hint: "", box: 1, seen: 0, missed: 0, by: "tutor" } }] },
  { raw: "Q", at: '"back": "Ribo' },
  { raw: "7", at: '"seen": ' },
];

/** Every ordered pair of `ACTS` at once: those that did not end as one valid deck. */
export const everyPair = () =>
  tryPairs(ACTS, (a, b) => {
    const result = together(a, b);
    if (!result.same) return "diverged";
    return result.valid === true ? undefined : String(result.valid);
  });

/** A random act on whatever the deck says now. */
const randomAct = (person: Person, next: () => number, nextId: () => string): Act => {
  const cards = now(person).cards;
  if (cards.length === 0) return { add: null, id: nextId() };
  const card = cards[Math.floor(next() * cards.length)];
  const field = (["front", "back", "hint"] as const)[Math.floor(next() * 3)];
  const at = Math.floor(next() * (card[field].length + 1));
  const roll = next();
  if (roll < 0.4) return { type: ["a", "bc", "\n", "é", '"q"'][Math.floor(next() * 5)], card: card.id, field, at };
  if (roll < 0.5) return { erase: 1 + Math.floor(next() * 3), card: card.id, field, at };
  if (roll < 0.58) return { add: next() < 0.2 ? null : card.id, id: nextId() };
  if (roll < 0.65) return { remove: card.id };
  if (roll < 0.73) return { move: card.id, by: next() < 0.5 ? -1 : 1 };
  if (roll < 0.85) return { grade: card.id, correct: next() < 0.6 };
  if (roll < 0.9) return { title: "t", at: Math.floor(next() * 3) };
  const index = cards.indexOf(card);
  return { tutor: [{ op: "set", path: `cards[${index}].${field}`, value: `${card[field]} (tutor)` }] };
};

/**
 * THE PROPERTY: two to three people working in one deck for `rounds`
 * rounds, hearing each other at the rate `hear`, every client settling. At
 * the end everybody holds the same text, and it is a deck. The sessions
 * that did not, with why.
 */
export const soak = (seeds: number, rounds: number, hear: number, crowd: number, endings?: [number, string][]) => {
  const bad: string[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const next = random(seed * 7919);
    let nextId = 0;
    const all = people(crowd);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        if (next() < 0.3) continue;
        perform(person, randomAct(person, next, () => `s${seed}-${nextId++}`));
      }
      hearSome(all, next, hear, (to) => to.deck.flush());
    }
    settleAll(all);
    const texts = all.map((one) => one.text.toString());
    if (new Set(texts).size !== 1) bad.push(`seed ${seed}: diverged`);
    else {
      const why = valid(texts[0]);
      if (why !== undefined) {
        bad.push(`seed ${seed}: ${why}`);
        endings?.push([seed, texts[0]]);
      }
    }
  }
  return bad;
};

/** How a soak ends: none diverged, and no more than `most` sessions invalid. */
export const holdsUp = (seeds: number, rounds: number, hear: number, most: number, crowd: number) => {
  const bad = soak(seeds, rounds, hear, crowd);
  return {
    divergences: bad.filter((one) => one.endsWith("diverged")).length,
    fewInvalid: bad.length <= most,
  };
};

/** A soak's invalid endings, for looking at. */
export const soakBad = (seeds: number, rounds: number, hear: number, crowd: number) => soak(seeds, rounds, hear, crowd);

/**
 * For finding out why a soak ends badly: the first round after which
 * everybody, hearing everything and settling, ends invalid -- with the
 * acts of that round and everybody's state, merged and NOT settled.
 */
export const firstBreak = (seed: number, rounds: number, hear: number, crowd: number) => {
  const next = random(seed * 7919);
  let nextId = 0;
  const all = people(crowd);
  for (let round = 0; round < rounds; round++) {
    const acts: string[] = [];
    for (const [n, person] of all.entries()) {
      if (next() < 0.3) continue;
      const act = randomAct(person, next, () => `s${seed}-${nextId++}`);
      acts.push(`${n + 1}: ${JSON.stringify(act)}`);
      perform(person, act);
    }
    hearSome(all, next, hear, (to) => to.deck.flush());
    const clones = all.map((one) => {
      const doc = new Y.Doc();
      doc.clientID = one.doc.clientID;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(one.doc));
      return { doc, text: doc.getText("content"), deck: new JsonDocument(doc.getText("content"), DECK, { schedule: () => {} }) };
    });
    settleAll(clones);
    const why = valid(clones[0].text.toString());
    if (why !== undefined) {
      const mergedDoc = new Y.Doc();
      for (const one of all) Y.applyUpdate(mergedDoc, Y.encodeStateAsUpdate(one.doc));
      return { round, acts, why, states: all.map((one) => one.text.toString()), mergedDoc };
    }
  }
  return undefined;
};

/**
 * What became of everybody's typing in `seeds` soaks (see `Ledger`): every
 * letter typed is used once, so each is kept, deleted by somebody who meant
 * to, gone with what it was typed into -- or LOST.
 */
export const losses = (seeds: number, rounds: number, hear: number, crowd: number): Account =>
  total(Array.from({ length: seeds }, (_, n) => lossesIn(n + 1, rounds, hear, crowd)));

/** One session of `losses`; `watch` is told each thing done, for finding where something went. */
export const lossesIn = (
  seed: number,
  rounds: number,
  hear: number,
  crowd: number,
  watch?: (label: string, texts: string[]) => void,
): Account => {
  {
    const next = random(seed * 7919);
    let nextId = 0;
    const ledger = new Ledger();
    const all = people(crowd, START, ledger);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        if (next() < 0.3) continue;
        const act = randomAct(person, next, () => `s${seed}-${nextId++}`);
        let performedAct: Act = act;
        if ("type" in act) {
          ledger.cause = "type";
          perform(person, (performedAct = { ...act, type: ledger.freshen(act.type, act.card) }));
        } else if ("title" in act) {
          ledger.cause = "type";
          perform(person, (performedAct = { ...act, title: ledger.freshen(act.title, "title") }));
        } else {
          ledger.cause = "erase" in act ? "erase" : "remove" in act ? "remove" : "move" in act ? "move" : "tutor" in act ? "tutor" : "other";
          // What they had seen when they did it -- if they could: moving the top one up does nothing.
          const stateVector = Y.encodeStateVector(person.doc);
          if (perform(person, act)) {
            if ("remove" in act) ledger.recordDestruction(act.remove, "remove", stateVector);
            if ("move" in act) ledger.recordDestruction(act.move, "move", stateVector);
          }
        }
        watch?.(`${round} c${person.doc.clientID} ${JSON.stringify(performedAct)}`, all.map((one) => one.text.toString()));
      }
      hearSome(all, next, hear, (to, from) => {
        ledger.cause = "settle";
        to.deck.flush();
        watch?.(`${round} c${to.doc.clientID} hears c${from.doc.clientID}`, all.map((one) => one.text.toString()));
      });
    }
    settleAll(all, ledger);
    watch?.("all settled", all.map((one) => one.text.toString()));
    const final = all[0].text.toString();
    let ids = new Set<string>();
    try {
      ids = new Set(DECK.read(JSON.parse(final) as Json).cards.map((card) => card.id));
    } catch {
      // Not a deck at the end: nothing is alive, and what is missing is counted as gone with it.
    }
    return ledger.account(final, (container) => container === "title" || ids.has(container));
  }
};

/** A loss soak, as the tests check it: how many characters were lost, and no more than `most`. */
export const fewLost = (seeds: number, rounds: number, hear: number, crowd: number, most: number) => {
  const account = losses(seeds, rounds, hear, crowd);
  return { lossWithinBound: countLost(account) <= most || `${countLost(account)} lost of ${account.typed}: ${account.examples.join("; ")}` };
};

/** People editing the text beside a deck by hand in turn, and what settling took out (`editInTurn`). */
export const inTurn = (people: number, sessions: number) =>
  editInTurn(people, sessions, START, (text) => new JsonDocument(text, DECK, { schedule: () => {} }));

/** What one person begins in the text beside a deck, and leaves. */
const HALF_DONE = {
  "an id to type again": [{ find: '"id": "b"', skip: 6, remove: 3 }],
  "a new card": [{ find: '"cards": [', skip: 10, type: '\n    {\n      "id": "mine",\n      "front": "A long question",\n      "back": "and its ans' }],
  "a line in place of another": [
    { find: '"id": "b",\n', skip: 10, remove: 1 },
    { find: '"back": "The', type: '"back": "Chromosomes",\n      ' },
    { find: '"back": "The', remove: 22 },
    { find: '  "back": "Chr', remove: 2 },
  ],
} satisfies Record<string, ByHand[]>;

/** That, `minutes` after two people typed in one place of another card at once: what isn't as they left it (`leaveHalfDone`). */
export const halfDone = (what: keyof typeof HALF_DONE, minutes: number) =>
  leaveHalfDone(START, "makes energy", minutes, HALF_DONE[what], (text) => ({ deck: new JsonDocument(text, DECK, { schedule: () => {} }) }), (one) => one.deck);
