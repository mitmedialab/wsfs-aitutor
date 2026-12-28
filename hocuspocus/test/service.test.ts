import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import * as Y from "yjs";

import { buildSeed, CONTENT } from "../src/seed.ts";
import { encode, NAME, ROOM, textOf, until, wait, World, type FakeBackend } from "./people.ts";

let world: World;
let backend: FakeBackend;
beforeEach(async () => {
  world = await new World().start();
  backend = world.backend;
});
afterEach(() => world.stop());

/** Something typed at the end of the file by somebody who couldn't reach this service. */
const typedAlone = (what: string) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, buildSeed(NAME, backend.seed));
  const before = Y.encodeStateVector(doc);
  doc.getText(CONTENT).insert(textOf(doc).length, what);
  return { doc, update: Y.encodeStateAsUpdate(doc, before) };
};

const open = async (user: string) => {
  const person = world.join(user);
  await until(`${user} has it open`, person.isSent);
  return person;
};

test("two people type, both see it, and the backend has it a moment later, once", async () => {
  const [ada, ben] = [await open("ada"), await open("ben")];
  ada.type(4, "two\n");
  await until("ben sees it", () => ben.text() === "one\ntwo\n");
  ben.type(8, "three\n");
  await until("it is stored", () => backend.text === "one\ntwo\nthree\n");
  assert.equal(backend.kept, "one\ntwo\nthree\n");
  assert.ok(!("user" in (backend.stores.at(-1) as object)), "the version is nobody's: no one screen said it");
});

test("somebody who never stops typing is stored all the same, and what they say makes a version once they stop", async () => {
  const ada = await open("ada");
  for (let n = 0; n < 30; n += 1, await wait(25)) ada.type(0, "x");
  assert.ok(backend.stores.length >= 1, "stored meanwhile");
  assert.equal(backend.versions.length, 0);
  await until("quiet", () => backend.versions.length === 1);
  assert.equal(backend.text, `${"x".repeat(30)}one\n`);
});

test("the last thing typed before everybody leaves is stored, and the document is put down", async () => {
  const ada = await open("ada");
  ada.type(0, "bye ");
  await until("sent", ada.isSent);
  ada.leave();
  await until("put down", () => world.loaded === 0);
  assert.equal(backend.text, "bye one\n");
});

test("a document opens with its state, and with what waits at the backend", async () => {
  const { doc } = typedAlone("typed before\n");
  backend.state = encode(Y.encodeStateAsUpdate(doc));
  for (const more of ["and ", "later: "]) {
    const before = Y.encodeStateVector(doc);
    doc.getText(CONTENT).insert(more === "and " ? 0 : 4, more);
    backend.handIn(Y.encodeStateAsUpdate(doc, before));
  }
  const ada = world.join("ada");
  await until("she has all of it", () => ada.text() === "and later: one\ntyped before\n");
  await until("the backend is told", () => backend.waiting.length === 0);
  assert.equal(backend.text, "and later: one\ntyped before\n");
});

test("whoever opened the file offline and typed brings it, and nothing is there twice", async () => {
  const { doc } = typedAlone("typed on a train\n");
  const ben = await open("ben");
  ben.type(0, "zero\n");
  const ada = world.join("ada", { doc });
  await until("both have both", () => ada.text() === "zero\none\ntyped on a train\n" && ben.text() === ada.text());
  await until("stored", () => backend.text === ada.text());
});

test("what was handed in by a browser that is here too is said once, and the backend can forget it", async () => {
  const { doc, update } = typedAlone("once\n");
  const ada = world.join("ada", { doc });
  await until("open", ada.isSent);
  backend.handIn(update);
  await world.ask("pull");
  await until("taken in", () => backend.waiting.length === 0);
  assert.equal(backend.kept, "one\nonce\n");
  assert.equal(ada.text(), "one\nonce\n");
});

test("a save made the file say less than its document does: told of it, the document is stored and the file says it all", async () => {
  const ada = await open("ada");
  ada.type(0, "theirs ");
  await until("a version", () => backend.text === "theirs one\n");
  const { length } = backend.stores;
  backend.text = "one\n"; // Somebody's screen, which had not got it yet.
  await world.ask("pull");
  await until("a version again", () => backend.text === "theirs one\n");
  await wait(300);
  assert.equal(backend.stores.length, length + 1);
});

test("a save as somebody pauses, and the document is stored once", async () => {
  const ada = await open("ada");
  const before = Y.encodeStateVector(ada.doc);
  ada.type(0, "typed ");
  backend.handIn(Y.encodeStateAsUpdate(ada.doc, before));
  await world.ask("pull");
  await until("a version", () => backend.text === "typed one\n" && backend.waiting.length === 0);
  await wait(300);
  assert.equal(backend.stores.length, 1);
});

test("a save that a store under way finds waiting costs one store more, and being told of it none", async () => {
  const ada = await open("ada");
  const before = Y.encodeStateVector(ada.doc);
  ada.type(0, "typed ");
  backend.mood = "locked";
  const { asked } = backend;
  await until("its store is under way", () => backend.asked > asked);
  backend.handIn(Y.encodeStateAsUpdate(ada.doc, before));
  await world.ask("pull");
  await until("asked what waits", () => backend.asked > asked + 1);
  backend.mood = "here";
  await until("a version", () => backend.text === "typed one\n" && backend.waiting.length === 0);
  await wait(300);
  assert.equal(backend.stores.length, 2);
});

test("pull takes in what waits for a file nobody has open, and puts it down again", async () => {
  backend.handIn(typedAlone("handed in\n").update);
  assert.equal((await world.ask("pull")).status, 200);
  await until("in the file", () => backend.text === "one\nhanded in\n" && backend.waiting.length === 0);
  await until("put down", () => world.loaded === 0);
});

test("what was typed in a file while it was deleted is in it once it is back", async () => {
  const ada = await open("ada");
  backend.mood = "deleted";
  ada.type(0, "word ");
  await until("stored", () => backend.kept === "word one\n" && backend.stores.at(-1)?.quiet === true);
  await wait(200);
  assert.equal(backend.text, "one\n");
  backend.mood = "here";
  await world.ask("pull");
  await until("a version", () => backend.text === "word one\n");
});

test("what waited while this service was away is taken in as it starts, and later without being told", async () => {
  await world.service.stop(0);
  const { doc, update } = typedAlone("a\n");
  backend.handIn(update);
  await world.serve(0, 100);
  await until("as it starts", () => backend.text === "one\na\n");
  const before = Y.encodeStateVector(doc);
  doc.getText(CONTENT).insert(0, "b\n");
  backend.handIn(Y.encodeStateAsUpdate(doc, before));
  await until("later", () => backend.text === "b\none\na\n");
});

test("an update that can't be read is left out, and what comes after it isn't", async () => {
  backend.handIn(new Uint8Array([9, 9, 9, 9]));
  backend.handIn(typedAlone("good\n").update);
  await world.ask("pull");
  await until("in the file", () => backend.text === "one\ngood\n" && backend.waiting.length === 0);
});

test("a store answered with what came meanwhile takes that in, and only then is there a version", async () => {
  const ada = await open("ada");
  backend.handIn(typedAlone("from ben\n").update);
  ada.type(0, "x");
  await until("ada sees it", () => ada.text() === "xone\nfrom ben\n");
  await until("stored", () => backend.waiting.length === 0 && backend.versions.length > 0);
  assert.deepEqual(backend.versions, ["xone\nfrom ben\n"]);
});

test("while the backend is away nothing is put down, and all of it is stored once it is back", async () => {
  const ada = await open("ada");
  backend.mood = "away";
  ada.type(0, "kept ");
  await until("sent", ada.isSent);
  await wait(200); // It has failed by now, with her here,
  ada.leave();
  await wait(400); // and with nobody here.
  assert.equal(world.loaded, 1);
  backend.mood = "here";
  await until("stored", () => backend.text === "kept one\n");
  await until("put down", () => world.loaded === 0);
});

test("a document that failed to open opens when it is asked for again", async () => {
  backend.mood = "away";
  const ada = world.join("ada");
  await until("refused", () => ada.refused.includes("away"));
  backend.mood = "here";
  await until("open", () => ada.text() === "one\n");
});

test("this service dies with something unstored: whoever is here brings it back, once", async () => {
  const [ada, ben] = [await open("ada"), await open("ben")];
  const { port } = world.service;
  backend.mood = "away"; // So nothing can be stored on the way out.
  ada.type(0, "ada ");
  await until("ben has it", () => ben.text() === "ada one\n");
  assert.equal((await world.service.stop(0)).length, 1);
  ben.type(0, "ben ");
  ada.type(ada.text().length, "offline\n");
  backend.mood = "here";
  await world.serve(port);
  await until("all of it, once", () => backend.text === "ben ada one\noffline\n");
  await until("on every screen", () => ada.text() === backend.text && ben.text() === backend.text);
});

test("stopped, it stores what is open first", async () => {
  const ada = await open("ada");
  ada.type(0, "last ");
  await until("sent", ada.isSent);
  assert.deepEqual(await world.service.stop(2_000), []);
  assert.equal(backend.text, "last one\n");
});

test("stopped while somebody types, what they had typed is a version, at the first try", async () => {
  const ada = await open("ada");
  ada.type(0, "last ");
  await until("sent", ada.isSent);
  assert.deepEqual(await world.service.stop(0), []);
  assert.equal(backend.versions.at(-1), "last one\n");
});

test("what an earlier process stored and didn't live to make a version of is made one as the file is opened", async () => {
  const { doc } = typedAlone("typed\n");
  backend.keepUnfinished({ state: encode(Y.encodeStateAsUpdate(doc)), text: textOf(doc), revision: 5, absorbed: null });
  assert.equal(backend.text, "one\n");
  await open("ada");
  await until("a version", () => backend.text === "one\ntyped\n");
});

test("stopped with nothing stored, it goes on with nothing", async () => {
  const ada = await open("ada");
  backend.mood = "away";
  ada.type(0, "lost here ");
  await until("sent", ada.isSent);
  assert.equal((await world.service.stop(0)).length, 1);
  await wait(50); // For what was under way.
  const { asked } = backend;
  await wait(400); // Longer than it waits between two tries.
  assert.equal(backend.asked, asked);
});

test("a write from outside is merged under what somebody types meanwhile: both are there, the write once", async () => {
  const [ada, ben] = [await open("ada"), await open("ben")];
  backend.mergeMs = 80;
  backend.write(4, "two\n");
  assert.equal((await world.ask("pull")).status, 200);
  await until("asked where it goes", () => backend.merges === 1);
  ada.type(0, "typed since 🎉\n");
  await until("on both screens", () => ada.text() === "typed since 🎉\none\ntwo\n" && ben.text() === ada.text());
  await until("a version", () => backend.text === ada.text() && backend.kept === ada.text());
  assert.deepEqual(backend.versions, [ada.text()]);
  assert.deepEqual([backend.merges, backend.waiting.length], [1, 0]);
  assert.deepEqual(backend.stores.flatMap(({ wrote }) => wrote ?? []), [1]);
});

test("a write is in the stored document before it is on anybody's screen", async () => {
  const ada = await open("ada");
  let onScreen = "";
  backend.onKept = ({ wrote }) => void (wrote === null || (onScreen = ada.text()));
  backend.write(0, "zero\n", 0);
  await world.service.documents.pull(ROOM);
  await until("on her screen", () => ada.text() === "zero\none\n");
  assert.equal(onScreen, "one\n");
  const [first] = backend.stores.filter(({ wrote }) => wrote !== null);
  assert.deepEqual([first?.text, first?.quiet], ["zero\none\n", false]);
});

test("this service dies after a write was stored and before anybody had it: it is there once, with what they typed", async () => {
  const [ada, ben] = [await open("ada"), await open("ben")];
  const { port } = world.service;
  backend.onKept = ({ wrote }) => (wrote === null ? undefined : ((backend.mood = "away"), "silent"));
  backend.write(4, "two\n");
  void world.ask("pull");
  await until("stored with the write", () => backend.mood === "away");
  ada.type(0, "ada ");
  await until("ben has it", () => ben.text() === "ada one\n");
  await world.service.stop(0);
  await wait(50); // For what was under way.
  backend.onKept = undefined;
  backend.mood = "here";
  await world.serve(port);
  await until("all of it, once", () => backend.text === "ada one\ntwo\n" && backend.kept === backend.text);
  await until("on every screen", () => ada.text() === backend.text && ben.text() === backend.text);
  assert.deepEqual([backend.merges, backend.waiting.length], [1, 0]);
});

test("a store with a write whose answer is lost is made again, and the write is there once", async () => {
  const ada = await open("ada");
  let lost = 0;
  backend.onKept = ({ wrote }) => (wrote !== null && (lost += 1) === 1 ? "silent" : undefined);
  backend.write(4, "two\n");
  void world.ask("pull");
  await until("on her screen", () => ada.text() === "one\ntwo\n");
  await until("stored", () => backend.kept === "one\ntwo\n" && backend.waiting.length === 0);
  assert.deepEqual([backend.merges, lost], [1, 2]);
  await wait(300);
  assert.deepEqual(backend.versions, []);
});

test("this service dies before a write was stored: it waits, and is merged once by the next", async () => {
  const ada = await open("ada");
  const { port } = world.service;
  backend.onMerge = () => void (backend.mood = "away");
  backend.write(4, "two\n");
  void world.ask("pull");
  await until("asked where it goes", () => backend.mood === "away");
  await wait(50);
  await world.service.stop(0);
  await wait(50); // For what was under way.
  assert.deepEqual([ada.text(), backend.waiting.length, backend.stores.length], ["one\n", 1, 0]);
  backend.onMerge = undefined;
  backend.mood = "here";
  await world.serve(port);
  await until("on her screen", () => ada.text() === "one\ntwo\n");
  await until("stored", () => backend.kept === "one\ntwo\n" && backend.waiting.length === 0);
  assert.equal(backend.merges, 2);
});

test("two writes in a row are merged in their order, each in what the one before left", async () => {
  const ada = await open("ada");
  backend.write(4, "two\n");
  backend.write(8, "three\n");
  backend.write(0, "ONE", 3);
  await world.service.documents.pull(ROOM);
  await until("on her screen", () => ada.text() === "ONE\ntwo\nthree\n");
  await until("stored", () => backend.kept === ada.text() && backend.waiting.length === 0);
  assert.deepEqual(backend.stores.flatMap(({ wrote }) => wrote ?? []), [1, 2, 3]);
  assert.equal(backend.merges, 3);
  await wait(300);
  assert.deepEqual(backend.versions, []); // The file said so already.
});

test("a write of a file nobody has open is merged into its document, which is put down again", async () => {
  backend.handIn(typedAlone("handed in\n").update);
  backend.write(0, "zero\n");
  await world.service.documents.pull(ROOM);
  await until("put down", () => world.loaded === 0);
  assert.deepEqual([backend.kept, backend.waiting.length], ["zero\none\nhanded in\n", 0]);
  assert.deepEqual(backend.versions, ["zero\none\nhanded in\n"]);
});

test("while the backend can't say where a write goes, what people type is stored, and the write is merged once it can", async () => {
  const ada = await open("ada");
  backend.merging = "fails";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  ada.type(0, "ada ");
  await until("stored", () => backend.kept === "ada one\n");
  await wait(300);
  // No version while it waits, and no store after store.
  assert.deepEqual([backend.versions, backend.waiting.length, ada.text()], [[], 1, "ada one\n"]);
  const { asked } = backend;
  await wait(300);
  assert.equal(backend.asked, asked);
  backend.merging = "here";
  await world.service.documents.pull(ROOM);
  await until("on her screen", () => ada.text() === "ada one\ntwo\n");
  await until("a version", () => backend.text === ada.text() && backend.waiting.length === 0);
  assert.deepEqual(backend.versions, ["ada one\ntwo\n"]);
});

test("a write waiting does not keep a document that nobody has open", async () => {
  backend.merging = "fails";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  await until("put down", () => world.loaded === 0);
  assert.equal(backend.waiting.length, 1);
  backend.merging = "here";
  await world.service.documents.sweep();
  await until("merged", () => backend.kept === "one\ntwo\n" && backend.waiting.length === 0 && world.loaded === 0);
});

test("a write the backend can't read any more is let go, and the file says what its document does", async () => {
  const ada = await open("ada");
  backend.merging = "gone";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  await until("let go", () => backend.waiting.length === 0);
  await until("a version", () => backend.text === "one\n");
  assert.deepEqual([ada.text(), backend.merges], ["one\n", 1]);
});

test("a write listed again and again while it is merged is merged once", async () => {
  const ada = await open("ada");
  backend.mergeMs = 150;
  backend.write(4, "two\n");
  for (let n = 0; n < 4; n += 1) {
    void world.ask("pull");
    ada.type(0, `${n}`);
    await wait(30);
  }
  await until("on her screen", () => ada.text() === "3210one\ntwo\n");
  await until("stored", () => backend.text === ada.text() && backend.waiting.length === 0);
  assert.equal(backend.merges, 1);
});

test("what no file may have is taken out of the document too", async () => {
  const ada = await open("ada");
  ada.type(4, "a\r\nb\rc\0d\n");
  await until("stored", () => backend.text === "one\na\nb\nc\ufffdd\n");
  await until("and on her screen", () => ada.text() === backend.text);
});

test("what is no text is taken out of the document too, whoever put it there", async () => {
  const [ada, ben] = [await open("ada"), await open("ben")];
  const text = ada.doc.getText(CONTENT);
  ada.doc.transact(() => {
    text.insertEmbed(2, { picture: "of something" });
    text.insertEmbed(4, new Y.Map([["in", "the text"]]));
    text.insert(4, "typed ");
    text.format(0, 1, { bold: true });
    ada.doc.getMap("more").set("a", new Y.Text("hidden"));
    ada.doc.getArray("list").push([1, 2]);
  });
  const onlyText = (doc: Y.Doc) => {
    const delta = doc.getText(CONTENT).toDelta() as { insert: unknown; attributes?: object }[];
    return delta.every(({ insert, attributes }) => typeof insert === "string" && attributes === undefined);
  };
  await until("stored", () => backend.text.includes("typed "));
  for (const { doc } of [ada, ben]) {
    await until("only text is left", () => onlyText(doc) && doc.getMap("more").size === 0 && doc.getArray("list").length === 0);
    assert.equal(textOf(doc), backend.text);
  }
  assert.equal(backend.text.replace("typed ", ""), "one\n");
  const kept = new Y.Doc();
  Y.applyUpdate(kept, new Uint8Array(Buffer.from(backend.state as string, "base64")));
  assert.ok(onlyText(kept) && kept.getMap("more").size === 0 && kept.getArray("list").length === 0);
});

test("a write goes where it was meant in a document that is tidied first", async () => {
  const ada = await open("ada");
  const put = (at: number) => ada.doc.getText(CONTENT).insertEmbed(at, { picture: "of something" });
  ada.doc.transact(() => {
    put(0);
    ada.type(1, "abc\r\ndef\n");
  });
  await until("stored", () => backend.text === "abc\ndef\none\n");
  // Merged before the next store has seen to it.
  backend.write(4, "DEF", 3);
  put(0);
  ada.type(1, "\r");
  await until("sent", ada.isSent);
  await world.service.documents.pull(ROOM);
  const text = "\nabc\nDEF\none\n";
  await until("on her screen", () => ada.text() === text && ada.doc.getText(CONTENT).length === text.length);
  await until("stored", () => backend.text === text);
});

test("a file with another document: nobody is let in, and whoever was in is told", async () => {
  const ada = await open("ada");
  backend.mood = "other";
  ada.type(0, "x");
  await until("told", () => ada.closed.includes("document-over"));
  await until("put down", () => world.loaded === 0);
  const ben = world.join("ben");
  await until("refused", () => ben.refused.includes("other-document"));
});

test("a room that is no text file's is refused", async () => {
  for (const room of [`${NAME}-${NAME}`, "nonsense"]) {
    const ada = world.join("ada", { room });
    await until("refused", () => ada.refused.includes("not-text"));
  }
});

test("somebody who may only read sees what is typed, and what they type goes nowhere", async () => {
  const ada = await open("ada");
  const guest = world.join("guest", { write: false });
  await until("open", () => guest.text() === "one\n");
  guest.type(0, "no ");
  ada.type(4, "yes\n");
  await until("the guest sees it", () => guest.text() === "no one\nyes\n");
  await until("stored", () => backend.text === "one\nyes\n");
  assert.equal(ada.text(), "one\nyes\n");
});

test("a token that ran out lets nobody in", async () => {
  const late = world.join("ada", { exp: Date.now() / 1000 - 1 });
  await until("refused", () => late.refused.includes("not-allowed"));
  assert.equal(late.text(), "");
});

test("whoever joined is put out as their token runs out, loses nothing, and is back with a new one", async () => {
  const ada = world.join("ada", { exp: Date.now() / 1000 + 0.3 });
  const ben = await open("ben");
  await until("open", ada.isSent);
  await until("ada is told", () => ada.closed.includes("token-expired"));
  assert.deepEqual(ben.closed, []);
  ada.type(0, "typed after ");
  await wait(200);
  assert.equal(ben.text(), "one\n"); // Nobody lets her in with the old one.
  assert.equal(world.service.documents.hocuspocus.documents.get(ROOM)?.getConnectionsCount(), 1);
  const again = world.join("ada", { doc: ada.doc });
  await until("back", () => again.isSent() && ben.text() === "typed after one\n");
});

test("a token that runs out while its document is opened lets nobody stay", async () => {
  backend.mood = "locked";
  const ada = world.join("ada", { exp: Date.now() / 1000 + 0.2 });
  await wait(300);
  backend.mood = "here";
  await until("told", () => ada.closed.includes("token-expired"));
});

test("somebody who left before their token ran out is let go of", async () => {
  const ada = world.join("ada", { exp: Date.now() / 1000 + 0.3 });
  await until("open", ada.isSent);
  ada.leave();
  const again = await open("ada");
  await wait(400);
  assert.deepEqual(again.closed, []);
});

test("one person is put out, what they had typed stays, and they may come back", async () => {
  const [ada, ben] = [await open("ada"), await open("ben")];
  ada.type(0, "a ");
  await until("ben has it", () => ben.text() === "a one\n");
  assert.equal((await world.ask("close", { user: "ada" })).status, 200);
  await until("ada is told", () => ada.closed.includes("access-changed"));
  assert.deepEqual(ben.closed, []);
  ben.type(0, "b ");
  await ada.provider.authenticate();
  await until("back", () => ada.text() === "b a one\n");
});

test("each store is later than the one before, of an earlier process too", async () => {
  backend.revision = (Date.now() + 60_000) * 1000; // A clock that was ahead.
  const ada = await open("ada");
  ada.type(0, "1");
  await until("stored", () => backend.text === "1one\n");
  ada.type(0, "2");
  await until("stored again", () => backend.text === "21one\n");
  const revisions = backend.stores.map(({ revision }) => revision);
  assert.deepEqual(revisions, revisions.toSorted((a, b) => a - b));
});

test("it says how many documents the backend lacks something of, and for how long", async () => {
  const say = async () => (await fetch(`http://localhost:${world.service.port}/health`)).json() as Promise<Record<string, number>>;
  const ada = await open("ada");
  assert.deepEqual(await say(), { documents: 1, connections: 1, unstored: 0, oldestUnstoredSeconds: 0 });
  backend.mood = "away";
  ada.type(0, "typed ");
  await until("sent", ada.isSent);
  await wait(1100);
  const { unstored, oldestUnstoredSeconds } = await say();
  assert.deepEqual([unstored, oldestUnstoredSeconds], [1, 1]);
  backend.mood = "here";
  await until("stored", () => backend.text === "typed one\n");
  assert.equal((await say()).unstored, 0);
});

test("only the backend may ask", async () => {
  for (const what of ["pull", "close"]) assert.equal((await world.ask(what, {}, { secret: "guess" })).status, 401);
  for (const what of ["nothing", "read", "edit"]) assert.equal((await world.ask(what)).status, 404);
  const health = await fetch(`http://localhost:${world.service.port}/health`);
  assert.deepEqual(await health.json(), { documents: 0, connections: 0, unstored: 0, oldestUnstoredSeconds: 0 });
});
