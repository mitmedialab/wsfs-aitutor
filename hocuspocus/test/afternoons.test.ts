/**
 * Afternoons at random with everything going wrong: this service stopped or
 * killed, the backend away, people leaving and coming back with what they typed
 * offline, writes from outside, and somebody whose browser only reaches the
 * backend. Every word typed has a number, and in the end each is in the file, in
 * its document and on every screen, once.
 *
 * `AFTERNOONS=200 npm test` goes on for longer.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";

import { buildSeed, CONTENT } from "../src/seed.ts";
import { NAME, textOf, until, wait, World } from "./people.ts";

const AFTERNOONS = Number(process.env.AFTERNOONS ?? 12);

const spend = async (seed: number) => {
  let last = seed * 7919;
  const pick = (n: number) => (last = (last * 48271) % 0x7fffffff) % n;
  const world = await new World().start();
  try {
    await spendIn(world, seed, pick);
  } finally {
    await world.stop();
  }
};

const spendIn = async (world: World, seed: number, pick: (n: number) => number) => {
  const { backend } = world;
  const { port } = world.service;
  let words = 0;
  const word = () => `<${(words += 1)}>`;
  /** A place between two words. */
  const place = (text: string) => {
    const places = [0, ...[...text.matchAll(/>/g)].map(({ index }) => index + 1), text.length];
    return places[pick(places.length)] as number;
  };

  const people = ["ada", "ben", "cy"].map((name) => ({ name, here: world.join(name) as ReturnType<World["join"]> | undefined, doc: new Y.Doc() }));
  for (const person of people) person.doc = (person.here as ReturnType<World["join"]>).doc;
  // Her browser gives the backend all it has, and can't reach this service.
  const dee = new Y.Doc();
  Y.applyUpdate(dee, buildSeed(NAME, backend.seed));
  let given = Y.encodeStateVector(dee);

  for (let step = 0; step < 40; step += 1) {
    const person = people[pick(people.length)] as (typeof people)[number];
    const what = pick(20);
    if (what < 9) {
      // Nobody types in a file that says nothing yet, unless it is seeded there, as a browser does.
      if (textOf(person.doc) === "") Y.applyUpdate(person.doc, buildSeed(NAME, backend.seed));
      person.doc.getText(CONTENT).insert(place(textOf(person.doc)), word());
    } else if (what < 12) {
      dee.getText(CONTENT).insert(place(textOf(dee)), word());
      backend.handIn(Y.encodeStateAsUpdate(dee, given));
      given = Y.encodeStateVector(dee);
      if (pick(2) === 0) await world.ask("pull").catch(() => undefined);
    } else if (what < 14) {
      // The file says it at once, whatever becomes of its document.
      backend.write(place(backend.text), word());
      if (pick(3) > 0) await world.ask("pull").catch(() => undefined);
    } else if (what < 16) {
      person.here?.leave();
      person.here = person.here === undefined ? world.join(person.name, { doc: person.doc }) : undefined;
    } else if (what === 16) backend.mood = backend.mood !== "here" ? "here" : (["away", "busy"] as const)[pick(2)] as "away";
    else if (what === 17) {
      await world.service.stop(pick(2) * 50);
      await wait(pick(60));
      await world.serve(port, 200);
    } else if (what === 18) {
      // The backend is slow to say what waits, once: people leave and come meanwhile.
      let slow = 1;
      const ms = 100 + pick(400);
      backend.onLoad = async () => void ((slow -= 1) === 0 && (await wait(ms)));
      void world.ask("pull").catch(() => undefined);
    }
    await wait(pick(40));
  }

  backend.mood = "here";
  for (const person of people) person.here ??= world.join(person.name, { doc: person.doc });
  const all = Array.from({ length: words }, (_, n) => `<${n + 1}>`);
  const isWhole = (text: string) => all.every((one) => text.split(one).length === 2);
  const texts = () => [backend.text, backend.kept, ...people.map(({ doc }) => textOf(doc))];
  await world.service.documents.sweep().catch(() => undefined);
  await until("quiet", () => new Set(texts()).size === 1 && isWhole(backend.text) && backend.waiting.length === 0, 6_000).catch(() => {
    const missing = all.filter((one) => !backend.text.includes(one));
    const twice = all.filter((one) => backend.text.split(one).length > 2);
    assert.fail(`afternoon ${seed}: missing ${missing}, twice ${twice}, waiting ${backend.waiting.length}, refused as superseded ${backend.superseded}, ${JSON.stringify(world.service.documents.say())}\n${texts().join("\n---\n")}`);
  });
};

for (let seed = 1; seed <= AFTERNOONS; seed += 4)
  test(`afternoons ${seed} to ${seed + 3}`, async () => void (await Promise.all([0, 1, 2, 3].map((n) => spend(seed + n)))));
