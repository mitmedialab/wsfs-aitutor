/** What `format.ts`'s tests call. Imported by `format.ts` as a type only. */
import * as Y from "yjs";

import { random } from "../../json/parse.harness";
import { JsonDocument, layout } from "../../json/document";
import type { Json } from "../../json/parse";
import { BEAT, describe, newTrack, setStep, type Beat, type Sound, type WrittenBeat } from "./format";
import { Ledger, countLost, total, type Account, type Cause } from "../../json/ledger.harness";

/** A small beat with ids that do not change, as a file holds it. */
export const BEGIN: WrittenBeat = {
  title: "Groove",
  tempo: 100,
  length: 8,
  scale: "minor-pentatonic",
  root: "A",
  tracks: [
    { id: "k", name: "Kick", sound: "kick", volume: 0.9, mute: false, steps: [1, 0, 0, 0, 1, 0, 0, 0] },
    { id: "s", name: "Snare", sound: "snare", volume: 0.8, mute: false, steps: [0, 0, 1, 0, 0, 0, 1, 0] },
    { id: "b", name: "Bass", sound: "bass", volume: 0.7, mute: false, steps: [0, null, null, null, 3, null, null, null] },
  ],
};
export const START = `${layout(BEGIN as unknown as Json)}\n`;

type Person = { doc: Y.Doc; text: Y.Text; beat: JsonDocument<Beat> };

const people = (count: number, initial = START, ledger?: Ledger): Person[] => {
  const docs: Y.Doc[] = [];
  for (let n = 1; n <= count; n++) {
    // A ledger reads what was deleted, which garbage collection would have thrown away.
    const doc = new Y.Doc({ gc: ledger === undefined });
    doc.clientID = n;
    docs.push(doc);
  }
  docs[0].getText("content").insert(0, initial);
  for (const doc of docs.slice(1)) Y.applyUpdate(doc, Y.encodeStateAsUpdate(docs[0]));
  docs.forEach((doc, n) => ledger?.watch(doc.getText("content"), n + 1));
  return docs.map((doc) => ({
    doc,
    text: doc.getText("content"),
    // Nothing scheduled: the tests say when each client reads and settles (`flush`).
    beat: new JsonDocument(doc.getText("content"), BEAT, { schedule: () => {} }),
  }));
};

const exchange = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

/** Everybody hears everybody and settles, until nothing more happens. */
const settleAll = (all: Person[], ledger?: Ledger) => {
  let hasRepaired = false;
  const as = (cause: Cause) => ledger && (ledger.cause = cause);
  for (let round = 0; round < 8; round++) {
    for (const a of all) for (const b of all) if (a !== b) exchange(a.doc, b.doc);
    const before = all.map((one) => one.text.toString()).join("\u0000");
    as("settle");
    for (const one of all) one.beat.flush();
    if (all.map((one) => one.text.toString()).join("\u0000") === before) {
      // Quiet: what the last resort waits for, once.
      if (hasRepaired) return;
      hasRepaired = true;
      as("repair");
      for (const one of all) one.beat.repair();
    }
  }
  for (const a of all) for (const b of all) if (a !== b) exchange(a.doc, b.doc);
  as("settle");
  for (const one of all) one.beat.flush();
};

/** Something a person does to a beat. Tracks are named by id, as the view keeps them. */
export type Act =
  | { toggle: string; step: number }
  | { note: string; step: number; degree: number | null }
  | { name: string; type: string; at: number }
  | { erase: string; at: number }
  | { tempo: number }
  | { over: "tempo"; typedText: string }
  | { remove: string }
  | { move: string; by: -1 | 1 }
  | { add: Sound; id: string }
  | { sound: string; to: Sound }
  | { tutor: string; value: Json };

/** Do `act` as the beat's view would: a toggle is one element set, a name typed a key at a time. */
export const perform = (person: Person, act: Act): boolean => {
  const { beat: doc, text } = person;
  doc.flush();
  const track = (id: string) => doc.value.tracks.find((one) => one.id === id);
  if ("toggle" in act) {
    const one = track(act.toggle);
    return one !== undefined && setStep(doc, one.at, act.step, one.steps[act.step] ? 0 : 1).ok;
  }
  if ("note" in act) {
    const one = track(act.note);
    return one !== undefined && setStep(doc, one.at, act.step, act.degree).ok;
  }
  if ("name" in act) {
    let at = act.at;
    for (const char of act.type) {
      doc.flush();
      const one = track(act.name);
      if (one === undefined) return false;
      const where = Math.min(at, one.name.length);
      if (!doc.type(["tracks", one.at, "name"], one.name.slice(0, where) + char + one.name.slice(where), one.name).ok) return false;
      at = where + 1;
    }
    return true;
  }
  if ("erase" in act) {
    const one = track(act.erase);
    if (one === undefined || one.name.length === 0) return false;
    const where = Math.min(act.at, one.name.length - 1);
    return doc.type(["tracks", one.at, "name"], one.name.slice(0, where) + one.name.slice(where + 1), one.name).ok;
  }
  if ("tempo" in act) return doc.edit([{ op: "set", path: ["tempo"], value: act.tempo }]).ok;
  if ("over" in act) {
    // As Monaco does it: the number selected, then typed over a key at a time.
    const node = doc.node(["tempo"]);
    if (node?.kind !== "number") return false;
    Y.transact(person.doc, () => text.delete(node.offset, node.length));
    let at = node.offset;
    for (const char of act.typedText) text.insert(at++, char);
    return true;
  }
  if ("remove" in act) {
    const one = track(act.remove);
    return one !== undefined && doc.edit([{ op: "remove", path: ["tracks", one.at] }]).ok;
  }
  if ("move" in act) {
    const one = track(act.move);
    return one !== undefined && doc.edit([{ op: "move", path: ["tracks"], from: one.at, to: one.at + act.by }]).ok;
  }
  if ("add" in act) {
    const list = doc.node(["tracks"]);
    return doc.edit([{ op: "insert", path: ["tracks"], index: list?.children.length ?? 0, value: { ...newTrack(act.add, 8), id: act.id } as unknown as Json }]).ok;
  }
  if ("sound" in act) {
    const one = track(act.sound);
    return one !== undefined && doc.edit([{ op: "set", path: ["tracks", one.at, "sound"], value: act.to }]).ok;
  }
  if ("tutor" in act) return doc.edit([{ op: "set", path: act.tutor, value: act.value }], "tutor").ok;
  return false;
};

/** Why a text is not a beat anybody can read as one, or undefined if it is. */
export const valid = (text: string): string | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return `does not parse: ${(error as Error).message}`;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "not an object";
  const object = value as Record<string, unknown>;
  if (typeof object.tempo !== "number" || object.tempo < 40 || object.tempo > 220) return `tempo ${JSON.stringify(object.tempo)}`;
  if (!Array.isArray(object.tracks)) return "no tracks";
  const ids = new Set<string>();
  for (const track of object.tracks as Record<string, unknown>[]) {
    if (track === null || typeof track !== "object") return "a track is not an object";
    if (typeof track.id !== "string") return "a track has no id";
    if (ids.has(track.id)) return `two tracks are ${track.id}`;
    ids.add(track.id);
    if (!Array.isArray(track.steps)) return `${track.id} has no steps`;
    if (typeof track.name !== "string") return `${track.id} has no name`;
  }
  return undefined;
};

/** A beat, briefly: each track's steps as a grid, by id. */
const summary = (beat: Beat) =>
  Object.fromEntries([
    ["tempo", beat.tempo],
    ["order", beat.tracks.map((one) => one.id).join(",")],
    ...beat.tracks.map((one) => [one.id, `${one.name}: ${one.steps.map((step) => (step === null ? "." : String(step))).join("")}`]),
  ]);

/** Two people doing one thing each at the same moment, heard, and settled. */
export const together = (a: Act, b: Act) => {
  const [one, two] = people(2);
  perform(one, a);
  perform(two, b);
  settleAll([one, two]);
  const texts = [one.text.toString(), two.text.toString()];
  const why = valid(texts[0]);
  return {
    same: texts[0] === texts[1],
    valid: why ?? true,
    ...(why === undefined ? summary(one.beat.value) : {}),
  };
};

/** The starter, as the view begins an empty file: what a person sees first, as the tutor reads it. */
export const describeStarter = () => {
  const [one] = people(1);
  return describe(one.beat.value);
};

/** An empty file begins as the starter: a readable beat, its steps one line a track. */
export const beginEmpty = () => {
  const [one] = people(1, "");
  const hasBegun = one.beat.begin();
  one.beat.flush();
  const text = one.text.toString();
  return {
    hasBegun,
    valid: valid(text) ?? true,
    tracks: one.beat.value.tracks.map((track) => track.sound).join(","),
    oneLineSteps: text.split("\n").filter((line) => line.includes('"steps"')).every((line) => line.trim().endsWith("],") || line.trim().endsWith("]")),
  };
};

/** Writing a step past the end of a short list: the list is filled in up to it. */
export const pastTheEnd = () => {
  const short = START.replace("[1, 0, 0, 0, 1, 0, 0, 0]", "[1, 0]");
  const [one] = people(1, short);
  one.beat.flush();
  const ok = setStep(one.beat, 0, 5, 1).ok;
  one.beat.flush();
  return { ok, kick: JSON.parse(one.text.toString()).tracks[0].steps, readBack: one.beat.value.tracks[0].steps.join("") };
};

/** The things people do, for every pair of them at once. */
const ACTS: Act[] = [
  { toggle: "k", step: 1 },
  { toggle: "k", step: 4 },
  { note: "b", step: 1, degree: 2 },
  { note: "b", step: 1, degree: 5 },
  { name: "k", type: "Big ", at: 0 },
  { name: "k", type: "!", at: 4 },
  { erase: "k", at: 1 },
  { tempo: 120 },
  { over: "tempo", typedText: "96" },
  { remove: "k" },
  { remove: "b" },
  { move: "b", by: -1 },
  { move: "k", by: 1 },
  { add: "lead", id: "L" },
  { sound: "s", to: "clap" },
  { tutor: "tracks[0].steps[2]", value: 1 },
];

export const everyPair = () => {
  const bad: string[] = [];
  let tried = 0;
  for (const a of ACTS)
    for (const b of ACTS) {
      tried++;
      const result = together(a, b);
      if (!result.same || result.valid !== true)
        bad.push(`${JSON.stringify(a)} + ${JSON.stringify(b)}: ${result.same ? result.valid : "diverged"}`);
    }
  return { tried, bad };
};

/** A random act on whatever the beat says now. */
const randomAct = (person: Person, next: () => number, nextId: () => string): Act | undefined => {
  person.beat.flush();
  const tracks = person.beat.value.tracks;
  if (tracks.length === 0) return { add: (["kick", "bass"] as const)[Math.floor(next() * 2)], id: nextId() };
  const track = tracks[Math.floor(next() * tracks.length)];
  const step = Math.floor(next() * 8);
  const roll = next();
  if (roll < 0.35) return { toggle: track.id, step };
  if (roll < 0.45) return { note: track.id, step, degree: next() < 0.2 ? null : Math.floor(next() * 8) };
  if (roll < 0.6) return { name: track.id, type: ["a", "bc", " ", "é"][Math.floor(next() * 4)], at: Math.floor(next() * (track.name.length + 1)) };
  if (roll < 0.65) return { erase: track.id, at: Math.floor(next() * Math.max(1, track.name.length)) };
  if (roll < 0.7) return { tempo: 60 + Math.floor(next() * 120) };
  if (roll < 0.73) return { over: "tempo", typedText: String(60 + Math.floor(next() * 120)) };
  if (roll < 0.78) return { remove: track.id };
  if (roll < 0.85) return { move: track.id, by: next() < 0.5 ? -1 : 1 };
  if (roll < 0.92) return { add: (["kick", "hat", "lead", "pluck"] as const)[Math.floor(next() * 4)], id: nextId() };
  if (roll < 0.96) return { sound: track.id, to: (["kick", "snare", "bass", "lead"] as const)[Math.floor(next() * 4)] };
  return { tutor: `tracks[${track.at}].steps[${step}]`, value: next() < 0.5 ? 1 : 0 };
};

export const soak = (seeds: number, rounds: number, hear: number, crowd?: number, skip: string[] = [], endings?: string[]) => {
  const bad: string[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const next = random(seed * 7919);
    let nextId = 0;
    const count = crowd ?? 2 + (seed % 3);
    const all = people(count);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        if (next() < 0.3) continue;
        const act = randomAct(person, next, () => `t${seed}-${nextId++}`);
        if (act !== undefined && !skip.some((kind) => kind in act)) perform(person, act);
      }
      for (const from of all)
        for (const to of all) {
          if (from === to || next() >= hear) continue;
          exchange(from.doc, to.doc);
          to.beat.flush();
        }
    }
    settleAll(all);
    const texts = all.map((one) => one.text.toString());
    if (new Set(texts).size !== 1) bad.push(`seed ${seed}: diverged`);
    else {
      const why = valid(texts[0]);
      if (why !== undefined) bad.push(`seed ${seed}: ${why}`);
      if (why !== undefined) endings?.push(texts[0]);
    }
  }
  return bad;
};

/** The final texts of invalid soak sessions, for looking at. */
export const soakTexts = (seeds: number, rounds: number, hear: number, crowd?: number) => {
  const out: string[] = [];
  soak(seeds, rounds, hear, crowd, [], out);
  return out;
};

/** How a soak ends: none diverged, and no more than `most` sessions invalid. */
export const holdsUp = (seeds: number, rounds: number, hear: number, most: number, crowd?: number) => {
  const bad = soak(seeds, rounds, hear, crowd);
  return {
    diverged: bad.filter((one) => one.endsWith("diverged")).length,
    fewInvalid: bad.length <= most,
  };
};

/**
 * For looking into one soak session: the first round after which everybody
 * settling at once no longer ends valid, with what was done in it and the
 * texts before it.
 */
export const firstLoss = (seed: number, rounds: number, hear: number, crowd: number) => {
  const next = random(seed * 7919);
  let nextId = 0;
  const all = people(crowd);
  const settledCopy = () => {
    const copies = all.map((one, n) => {
      const doc = new Y.Doc();
      doc.clientID = n + 1;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(one.doc));
      return { doc, text: doc.getText("content"), beat: new JsonDocument(doc.getText("content"), BEAT, { schedule: () => {} }) };
    });
    settleAll(copies);
    return copies[0].text.toString();
  };
  let before = all.map((one) => one.text.toString());
  let states: string[] = [];
  for (let round = 0; round < rounds; round++) {
    states = all.map((one) => Buffer.from(Y.encodeStateAsUpdate(one.doc)).toString("base64"));
    const performedActs: string[] = [];
    for (const [n, person] of all.entries()) {
      if (next() < 0.3) continue;
      const act = randomAct(person, next, () => `t${seed}-${nextId++}`);
      if (act !== undefined) performedActs.push(`${n + 1}: ${JSON.stringify(act)} -> ${perform(person, act)}`);
    }
    const deliveries: string[] = [];
    for (const from of all)
      for (const to of all) {
        if (from === to || next() >= hear) continue;
        exchange(from.doc, to.doc);
        to.beat.flush();
        deliveries.push(`${from.doc.clientID}->${to.doc.clientID}`);
      }
    const ending = settledCopy();
    if (valid(ending) !== undefined) return { round, acts: performedActs, deliveries, before, after: all.map((one) => one.text.toString()), ending, states, afterStates: all.map((one) => Buffer.from(Y.encodeStateAsUpdate(one.doc)).toString("base64")) };
    before = all.map((one) => one.text.toString());
  }
  return undefined;
};

/**
 * What became of everybody's typing in track names over `seeds` soaks (see
 * `Ledger`): each letter is kept, deleted by somebody who meant to, gone with
 * its track -- or LOST.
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
  const next = random(seed * 7919);
  let nextId = 0;
  const ledger = new Ledger();
  const all = people(crowd, START, ledger);
  const texts = () => all.map((one) => one.text.toString());
  for (let round = 0; round < rounds; round++) {
    for (const person of all) {
      if (next() < 0.3) continue;
      const act = randomAct(person, next, () => `t${seed}-${nextId++}`);
      if (act === undefined) continue;
      let performedAct: Act = act;
      if ("name" in act) {
        ledger.cause = "type";
        perform(person, (performedAct = { ...act, type: ledger.freshen(act.type, act.name) }));
      } else {
        ledger.cause = "erase" in act ? "erase" : "remove" in act ? "remove" : "move" in act ? "move" : "tutor" in act ? "tutor" : "other";
        // What they had seen when they did it -- if they could: moving the top one up does nothing.
        const stateVector = Y.encodeStateVector(person.doc);
        if (perform(person, act)) {
          if ("remove" in act) ledger.recordDestruction(act.remove, "remove", stateVector);
          if ("move" in act) ledger.recordDestruction(act.move, "move", stateVector);
        }
      }
      watch?.(`${round} c${person.doc.clientID} ${JSON.stringify(performedAct)}`, texts());
    }
    for (const from of all)
      for (const to of all) {
        if (from === to || next() >= hear) continue;
        exchange(from.doc, to.doc);
        ledger.cause = "settle";
        to.beat.flush();
        watch?.(`${round} c${to.doc.clientID} hears c${from.doc.clientID}`, texts());
      }
  }
  settleAll(all, ledger);
  all[0].beat.flush();
  watch?.("all settled", texts());
  const ids = new Set(all[0].beat.value.tracks.map((track) => track.id));
  return ledger.account(all[0].text.toString(), (container) => ids.has(container));
};

/** A loss soak, as the tests check it: no more than `most` characters lost. */
export const fewLost = (seeds: number, rounds: number, hear: number, crowd: number, most: number) => {
  const account = losses(seeds, rounds, hear, crowd);
  return { lost: countLost(account) <= most || `${countLost(account)} lost of ${account.typed}: ${account.examples.join("; ")}` };
};
