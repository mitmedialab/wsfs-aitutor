import assert from "node:assert/strict";
import { connect } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import * as Y from "yjs";

import { buildSeed, CONTENT } from "../src/seed.ts";
import type { Health } from "../src/documents.ts";
import { encode, ENTRY, NAME, ROOM, SECRET, textOf, until, wait, World, type FakeBackend } from "./people.ts";

let world: World;
let backend: FakeBackend;
beforeEach(async () => {
  world = await new World().start();
  backend = world.backend;
});
afterEach(() => world.stop());

const health = async () => {
  const answer = await fetch(`http://localhost:${world.service.port}/health`);
  return { status: answer.status, ...((await answer.json()) as Health) };
};

const includes = (version: string) => JSON.stringify({ includes: version });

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
  backend.saveOver("one\n"); // Somebody's screen, which had not got it yet.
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
  const stores = backend.stores.length;
  assert.deepEqual(await world.service.stop(300), []);
  assert.deepEqual([backend.versions.at(-1), backend.stores.length - stores], ["last one\n", 1]);
});

test("what an earlier process stored and didn't live to make a version of is made one as the file is opened", async () => {
  const { doc } = typedAlone("typed\n");
  backend.keepUnfinished({ state: encode(Y.encodeStateAsUpdate(doc)), text: textOf(doc), revision: 5 });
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
  const key = backend.write(4, "two\n");
  assert.equal((await world.ask("pull")).status, 200);
  await until("asked where it goes", () => backend.merges === 1);
  ada.type(0, "typed since 🎉\n");
  await until("on both screens", () => ada.text() === "typed since 🎉\none\ntwo\n" && ben.text() === ada.text());
  await until("a version", () => backend.text === ada.text() && backend.kept === ada.text());
  assert.deepEqual(backend.versions, [ada.text()]);
  assert.deepEqual([backend.merges, backend.waiting.length], [1, 0]);
  assert.deepEqual(backend.stores.flatMap(({ wrote }) => wrote ?? []), [key]);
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
  const keys = [backend.write(4, "two\n"), backend.write(8, "three\n"), backend.write(0, "ONE", 3)];
  await world.service.documents.pull(ROOM);
  await until("on her screen", () => ada.text() === "ONE\ntwo\nthree\n");
  await until("stored", () => backend.kept === ada.text() && backend.waiting.length === 0);
  assert.deepEqual(backend.stores.flatMap(({ wrote }) => wrote ?? []), keys);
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
  await until("listed as waiting", () => backend.isWaiting);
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

// A write this service has noted and not made yet, which the backend no longer knows of.

test("a write that waits no more and whose versions the backend has no more is forgotten, and the file has versions again", async () => {
  const ada = await open("ada");
  const day = backend.day;
  backend.merging = "fails";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  assert.equal(world.service.documents.say().unmerged, 1);
  backend.restore(day); // To before the write: it waits no more,
  backend.merging = "unknown"; // and its versions are gone.
  ada.type(0, "typed ");
  await world.service.documents.pull(ROOM);
  await until("a version", () => backend.text === "typed one\n");
  await until("told of it", () => ada.heard.includes(includes(backend.head)));
  assert.equal(world.service.documents.say().unmerged, 0);
});

test("a write the backend lists though it has no such versions holds up no typing, and is asked about only as it is listed", async () => {
  const ada = await open("ada");
  const day = backend.day;
  backend.merging = "unknown";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  ada.type(0, "typed ");
  await until("stored", () => backend.kept === "typed one\n");
  await wait(300);
  const { merges } = backend;
  await wait(300);
  // No version while the backend has it waiting, and nothing is asked again and again.
  assert.deepEqual([backend.versions, backend.waiting.length, backend.merges], [[], 1, merges]);
  assert.equal(world.service.documents.say().unmerged, 1);
  // Then it waits no more, which this service hears in the answer to a store, and from nobody else.
  backend.restore(day);
  ada.type(0, "more ");
  await until("a version", () => backend.text === "more typed one\n");
  assert.equal(world.service.documents.say().unmerged, 0);
});

test("a write that waits no more is kept while the backend only fails to say where it goes", async () => {
  await open("ada");
  const day = backend.day;
  backend.merging = "fails";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  backend.restore(day);
  for (let n = 0; n < 3; n += 1) await world.service.documents.pull(ROOM);
  await wait(200);
  assert.equal(world.service.documents.say().unmerged, 1);
});

test("an update that rests on characters this service lacks makes no version and no word of one, until they come", async () => {
  const ada = await open("ada");
  await until("told where she is", () => ada.heard.length > 0);
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, buildSeed(NAME, backend.seed));
  theirs.getText(CONTENT).insert(4, "lost ");
  const [first, had] = [Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(ada.doc)), Y.encodeStateVector(theirs)];
  theirs.getText(CONTENT).insert(9, "after\n");
  // Their save is the file's, and only the later half of what they typed was handed in.
  backend.handIn(Y.encodeStateAsUpdate(theirs, had));
  backend.saveOver(textOf(theirs));
  await world.service.documents.pull(ROOM);
  await wait(400);
  assert.deepEqual([ada.heard.includes(includes(backend.head)), backend.text, ada.text()], [false, "one\nlost after\n", "one\n"]);
  assert.ok(backend.stores.every(({ quiet }) => !quiet));
  backend.handIn(first);
  await world.service.documents.pull(ROOM);
  await until("told", () => ada.heard.includes(includes(backend.head)));
  assert.deepEqual([ada.text(), backend.text], ["one\nlost after\n", "one\nlost after\n"]);
});

/** A save whose later half alone was handed in: the document that takes it in is not whole until `first` comes. */
const halfHandedIn = () => {
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, buildSeed(NAME, backend.seed));
  const [seeded] = [Y.encodeStateVector(theirs)];
  theirs.getText(CONTENT).insert(4, "lost ");
  const [first, had] = [Y.encodeStateAsUpdate(theirs, seeded), Y.encodeStateVector(theirs)];
  theirs.getText(CONTENT).insert(9, "after\n");
  backend.handIn(Y.encodeStateAsUpdate(theirs, had));
  backend.saveOver(textOf(theirs));
  return first;
};

for (const who of ["somebody has open", "nobody has open"] as const)
  test(`a document ${who} that stays without what an update in it rests on is owed, though it is stored at every sweep`, async () => {
    await world.service.stop(0);
    await world.serve(0, 100);
    if (who === "somebody has open") await open("ada");
    const first = halfHandedIn();
    await until("known not to be whole", () => world.service.documents.say().incomplete === 1);
    const stored = backend.stores.length;
    await until("stored again and again", () => backend.stores.length >= stored + 3);
    assert.ok(backend.stores.every(({ quiet }) => !quiet));
    // The backend counts from the last store, so what waits there never grows old.
    await until("owed", async () => (await health()).why === "owed", 4_000);
    const { status, oldestIncompleteSeconds, oldestWaitingSeconds } = await health();
    assert.deepEqual([status, oldestIncompleteSeconds >= 2, oldestWaitingSeconds < 2], [503, true, true]);
    backend.handIn(first);
    await until("whole", () => world.service.documents.say().incomplete === 0);
    await until("well", async () => (await health()).why === null, 2_000);
    assert.equal(backend.text, "one\nlost after\n");
  });

test("after an update that can't be read, no version is said to be in the document", async () => {
  const ada = await open("ada");
  await until("told where she is", () => ada.heard.length > 0);
  ada.heard.length = 0;
  backend.handIn(new Uint8Array([1, 2, 3]));
  backend.saveOver("one\nunreadable\n");
  await world.service.documents.pull(ROOM);
  await until("let go", () => backend.waiting.length === 0);
  await wait(300);
  assert.deepEqual(ada.heard.filter((one) => one !== "update"), []);
});

test("an older list that is heard after a newer one takes no word back", async () => {
  const ada = await open("ada");
  await until("told where she is", () => ada.heard.length > 0);
  const old = backend.head;
  // What waits is read, and before that is answered a store makes a version.
  backend.onLoad = async () => {
    backend.onLoad = undefined;
    ada.type(0, "typed ");
    await until("a version", () => backend.text === "typed one\n");
    await until("told of it", () => ada.heard.includes(includes(backend.head)));
  };
  await world.service.documents.pull(ROOM);
  await wait(200);
  assert.notEqual(backend.head, old);
  assert.equal(ada.heard.filter((one) => one !== "update").at(-1), includes(backend.head));
});

test("of a file that is deleted no version is said, and none that is no version", async () => {
  const ada = await open("ada");
  await until("told where she is", () => ada.heard.length > 0);
  backend.mood = "deleted";
  ada.type(0, "typed ");
  await until("stored", () => backend.kept === "typed one\n");
  await wait(300);
  const ben = await open("ben");
  await wait(100);
  assert.deepEqual([...ada.heard, ...ben.heard].filter((one) => one !== "update" && one !== includes(backend.head)), []);
});

test("a write this service made that waits again is let go by a store that nobody asked for", async () => {
  const ada = await open("ada");
  const key = backend.write(4, "two\n");
  const day = backend.day;
  await world.service.documents.pull(ROOM);
  await until("merged", () => ada.text() === "one\ntwo\n" && backend.owedSince === null);
  backend.restore(day);
  // She types: the answer to that store lists the write again, and nothing else tells this service.
  ada.type(0, "typed ");
  await until("let go", () => backend.waiting.length === 0);
  await until("a version", () => backend.text === "typed one\ntwo\n");
  assert.deepEqual([backend.merges, backend.stores.filter(({ wrote }) => wrote === key).length], [1, 2]);
});

test("only so many writes are remembered as made: an older one that waits again is made again", async () => {
  await world.service.stop();
  world.remembered = 2;
  await world.serve(0);
  const ada = await open("ada");
  backend.write(4, "two\n");
  const day = backend.day;
  backend.write(0, "a ");
  backend.write(0, "b ");
  await world.service.documents.pull(ROOM);
  await until("merged", () => ada.text() === "b a one\ntwo\n" && backend.owedSince === null);
  // The first of three is forgotten. Put back to when it waited, it is made a second time.
  backend.restore(day);
  await world.service.documents.pull(ROOM);
  await until("made again", () => ada.text() === "b a one\ntwo\ntwo\n" && backend.waiting.length === 0);
  assert.equal(backend.merges, 4);
});

test("it is not well once the backend has listed a file as waiting for too long", async () => {
  await open("ada");
  backend.merging = "fails";
  backend.write(4, "two\n");
  (backend.waiting[0] as { at: number }).at -= 3_000;
  await world.service.documents.sweep();
  const { status, why, waiting, oldestWaitingSeconds, oldestUnmergedSeconds } = await health();
  assert.deepEqual([status, why, waiting, oldestWaitingSeconds, oldestUnmergedSeconds], [503, "owed", 1, 3, 0]);
});

test("the sweep sees to every file the backend lists, and not only to the first", async () => {
  const rooms = Array.from({ length: 12 }, () => backend.addOther());
  await world.service.documents.sweep();
  assert.equal(world.service.documents.say().waiting, 12);
  await until("each stored once, quietly", () => [...backend.others.values()].every(({ stores, isOwed }) => stores.length === 1 && !isOwed));
  await until("put down", () => world.loaded === 0);
  assert.equal(rooms.length, backend.others.size);
});

// A page is told which version of the file its document has, after the characters of it.

test("a page that joins is told which version it has, after it has it", async () => {
  const ada = await open("ada");
  ada.type(0, "typed ");
  await until("a version", () => backend.text === "typed one\n");
  const ben = world.join("ben");
  let had = "";
  ben.provider.on("stateless", () => void (had ||= ben.text()));
  await until("told", () => ben.heard.includes(includes(backend.head)));
  assert.equal(had, "typed one\n");
  assert.ok(ben.heard.indexOf("update") < ben.heard.indexOf(includes(backend.head)), ben.heard.join());
});

test("after a store that made a version, everybody is told of it, after what it says", async () => {
  const [ada, ben] = [await open("ada"), await open("ben")];
  const before = backend.head;
  ben.heard.length = 0;
  ada.type(0, "typed ");
  await until("a version", () => backend.text === "typed one\n");
  await until("told", () => ada.heard.includes(includes(backend.head)) && ben.heard.includes(includes(backend.head)));
  assert.notEqual(backend.head, before);
  assert.deepEqual(ben.heard, ["update", includes(backend.head)]);
});

test("a write is said to be in the document after its characters, and not before it is merged", async () => {
  const [ada, ben] = [await open("ada"), await open("ben")];
  await until("told where they are", () => ben.heard.includes(includes(backend.head)));
  ben.heard.length = 0;
  backend.merging = "fails";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  ada.type(0, "typed ");
  await until("stored", () => backend.kept === "typed one\n");
  await wait(300);
  // What was typed has come, and no word of a version: the file's is the write, which nobody has.
  assert.deepEqual([...new Set(ben.heard)], ["update"]);
  ben.heard.length = 0;
  let had = "";
  ben.provider.on("stateless", ({ payload }: { payload: string }) => void (payload === includes(backend.head) && (had ||= ben.text())));
  backend.merging = "here";
  await world.service.documents.pull(ROOM);
  await until("told", () => ben.heard.includes(includes(backend.head)));
  assert.equal(had, "typed one\ntwo\n");
  assert.equal(ben.heard[0], "update");
});

test("told of a save, everybody hears that they have it once what was handed in with it has come, whatever becomes of the store", async () => {
  const [, ben] = [await open("ada"), await open("ben")];
  await until("told where they are", () => ben.heard.includes(includes(backend.head)));
  ben.heard.length = 0;
  // Somebody saves who could not reach this service: their text is the file's, and what they typed waits.
  backend.handIn(typedAlone("theirs\n").update);
  backend.saveOver("one\ntheirs\n");
  backend.onLoad = () => void (backend.mood = "locked"); // So no store is answered.
  await world.ask("pull");
  await until("told", () => ben.heard.includes(includes(backend.head)));
  assert.deepEqual([ben.heard, ben.text(), backend.stores.length], [["update", includes(backend.head)], "one\ntheirs\n", 0]);
  backend.onLoad = undefined;
  backend.mood = "here";
});

test("a write whose store was not heard to be answered is not said to be in the document, though the backend lists it no more", async () => {
  const [, ben] = [await open("ada"), await open("ben")];
  await until("told where they are", () => ben.heard.includes(includes(backend.head)));
  ben.heard.length = 0;
  // The store with the write is kept and its answer lost, and the next one waits.
  backend.lockedFor = "PUT";
  backend.onKept = ({ wrote }) => (wrote === null ? undefined : ((backend.mood = "locked"), "silent"));
  backend.write(4, "two\n");
  void world.ask("pull");
  await until("kept", () => backend.mood === "locked");
  await world.service.documents.pull(ROOM).catch(() => undefined);
  await wait(100);
  assert.deepEqual([ben.heard, ben.text(), backend.waiting.length], [[], "one\n", 0]);
  backend.onKept = undefined;
  backend.mood = "here";
  await until("told", () => ben.heard.includes(includes(backend.head)));
  assert.deepEqual([ben.heard[0], ben.text()], ["update", "one\ntwo\n"]);
});

// What follows holds when the backend's database is put back to an earlier day under this service,
// which was not started again: ids are given out a second time, and what waited then waits again.

test("an update that gets an id this service has seen is taken in all the same, and not let go unseen", async () => {
  const ada = await open("ada");
  const day = backend.day;
  for (const what of ["1\n", "2\n", "3\n"]) backend.handIn(typedAlone(what).update);
  await world.service.documents.pull(ROOM);
  await until("taken in", () => backend.waiting.length === 0);
  backend.restore(day);
  backend.handIn(typedAlone("after\n").update);
  assert.equal(backend.waiting[0]?.id, 1);
  await world.service.documents.pull(ROOM);
  await until("let go", () => backend.waiting.length === 0);
  assert.ok(ada.text().includes("after\n") && backend.kept.includes("after\n"), ada.text());
  await until("in the file", () => backend.text === ada.text());
});

test("a write that gets an id this service has seen is merged all the same", async () => {
  const ada = await open("ada");
  const day = backend.day;
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  await until("merged", () => ada.text() === "one\ntwo\n" && backend.waiting.length === 0);
  await until("a store of it", () => backend.owedSince === null);
  backend.restore(day);
  backend.write(0, "zero\n");
  assert.equal(backend.waiting[0]?.id, 1);
  await world.service.documents.pull(ROOM);
  await until("merged", () => ada.text() === "zero\none\ntwo\n" && backend.waiting.length === 0);
  await until("in the file", () => backend.text === ada.text());
});

test("a store that is tried again names what it took in, and lets nothing else go that has its id by then", async () => {
  const ada = await open("ada");
  const day = backend.day;
  const first = backend.handIn(typedAlone("first\n").update);
  // Its store finds that waiting, takes it in, and the store that names it is not answered.
  backend.onKept = () => void (backend.mood = "away");
  ada.type(0, "typed ");
  await until("taken in", () => ada.text().includes("first\n"));
  backend.onKept = undefined;
  backend.restore(day);
  const second = backend.handIn(typedAlone("second\n").update);
  assert.deepEqual(backend.waiting.map(({ id }) => id), [1]);
  backend.mood = "here";
  await until("let go", () => backend.waiting.length === 0);
  assert.ok(ada.text().includes("second\n") && backend.kept.includes("second\n"), ada.text());
  const named = backend.stores.flatMap(({ absorbed }) => absorbed);
  assert.ok(named.includes(first) && named.includes(second));
});

test("a write that waits again though the document has it is let go again, and not merged again", async () => {
  const ada = await open("ada");
  const key = backend.write(4, "two\n");
  const day = backend.day;
  await world.service.documents.pull(ROOM);
  await until("merged", () => ada.text() === "one\ntwo\n" && backend.waiting.length === 0);
  backend.restore(day);
  assert.deepEqual(backend.waiting.map((row) => row.key), [key]);
  await world.service.documents.pull(ROOM);
  await until("let go", () => backend.waiting.length === 0);
  await until("a version", () => backend.owedSince === null);
  assert.deepEqual([ada.text(), backend.kept, backend.text, backend.merges], ["one\ntwo\n", "one\ntwo\n", "one\ntwo\n", 1]);
});

test("a list that was asked for before a write was made, and is heard after, has it merged no second time", async () => {
  const ada = await open("ada");
  backend.write(4, "two\n");
  // The list is asked for while the write waits, and answered once it has been made.
  const { document } = backend;
  const load = world.service.documents.pull(ROOM);
  await until("merged", () => ada.text() === "one\ntwo\n" && backend.waiting.length === 0);
  await load;
  Object.defineProperty(backend, "document", { get: () => ({ ...document, state: backend.state }), configurable: true });
  backend.mood = "locked";
  const late = world.service.documents.pull(ROOM);
  await wait(30);
  backend.mood = "here";
  await late;
  await wait(300);
  assert.deepEqual([ada.text(), backend.merges], ["one\ntwo\n", 1]);
});

test("a write is not made for anybody while the backend still lists it: its store was not taken", async () => {
  const ada = await open("ada");
  backend.onStore = ({ wrote }) => (wrote === null ? undefined : "stale");
  backend.write(4, "two\n");
  void world.ask("pull");
  await until("asked where it goes", () => backend.merges === 1);
  await wait(300);
  assert.deepEqual([ada.text(), backend.waiting.length], ["one\n", 1]);
  backend.onStore = undefined;
  await until("made", () => ada.text() === "one\ntwo\n" && backend.waiting.length === 0);
  assert.equal(backend.merges, 1);
});

test("the store that has a write has all that was typed and taken in since, and names no update it lacks", async () => {
  const ada = await open("ada");
  const said = (store: { state: string }) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(Buffer.from(store.state, "base64")));
    return textOf(doc);
  };
  let withWrite = "";
  let lacking = 0;
  const handedIn = new Map<string, string>();
  backend.onKept = (store) => {
    if (store.wrote !== null) withWrite = said(store);
    for (const key of store.absorbed) if (!said(store).includes(handedIn.get(key) as string)) lacking += 1;
  };
  backend.mergeMs = 300;
  backend.write(4, "two\n");
  void world.ask("pull");
  await until("asked where it goes", () => backend.merges === 1);
  handedIn.set(backend.handIn(typedAlone("handed in\n").update), "handed in\n");
  ada.type(0, "typed ");
  const isAll = (text: string) => ["typed one\n", "two\n", "handed in\n"].every((one) => text.split(one).length === 2);
  await until("made", () => isAll(ada.text()) && backend.waiting.length === 0);
  assert.ok(isAll(withWrite), withWrite);
  assert.equal(lacking, 0);
  await until("the file says it", () => backend.text === ada.text());
});

test("a token for one file opens no other", async () => {
  const other = `${ENTRY}-33333333-3333-4333-8333-33333333abcd`;
  const ada = world.join("ada", { tokenFor: other });
  await until("refused", () => ada.refused.includes("not-allowed"));
  await wait(100);
  assert.deepEqual([ada.text(), world.loaded], ["", 0]);
});

test("told of fifty saves at once, it asks the backend what waits twice", async () => {
  const ada = await open("ada");
  ada.type(0, "typed ");
  backend.mood = "locked";
  const pulls = Array.from({ length: 50 }, () => world.service.documents.pull(ROOM));
  await wait(50);
  backend.mood = "here";
  await Promise.all(pulls);
  await until("stored", () => backend.text === "typed one\n");
  assert.equal(backend.asks.filter((what) => what === "GET").length, 3); // With the one that opened it.
});

for (const mood of ["away", "busy", "silent"] as const)
  test(`told of a save while the backend is ${mood}, the document is stored once it is back, and is known to be owed meanwhile`, async () => {
    const ada = await open("ada");
    ada.type(0, "theirs ");
    await until("a version", () => backend.text === "theirs one\n");
    backend.saveOver("one\n");
    backend.mood = mood;
    await world.service.documents.pull(ROOM).then(() => assert.fail("it was not answered"), () => undefined);
    assert.equal(world.service.documents.say().unstored, 1);
    backend.mood = "here";
    await until("a version again", () => backend.text === "theirs one\n");
    await until("known to be stored", () => world.service.documents.say().unstored === 0);
  });

for (const mood of ["away", "busy", "silent"] as const)
  test(`a pull of a file nobody has open that fails while the backend is ${mood} is made again by itself`, async () => {
    backend.handIn(typedAlone("handed in\n").update);
    backend.mood = mood;
    await world.service.documents.pull(ROOM).then(() => assert.fail("it was not answered"), () => undefined);
    backend.mood = "here";
    await until("in the file", () => backend.text === "one\nhanded in\n" && backend.waiting.length === 0);
    await until("put down", () => world.loaded === 0);
  });

test("a file that says less than its document, which nobody has open and nothing waits for, is seen to by the sweep", async () => {
  const ada = await open("ada");
  ada.type(0, "theirs ");
  await until("a version", () => backend.text === "theirs one\n");
  ada.leave();
  await until("put down", () => world.loaded === 0);
  backend.saveOver("one\n");
  await until("listed", () => backend.isWaiting);
  await world.service.documents.sweep();
  assert.equal(world.service.documents.say().waiting, 1);
  await until("a version again", () => backend.text === "theirs one\n" && world.loaded === 0);
  await world.service.documents.sweep();
  assert.equal(world.service.documents.say().waiting, 0);
});

test("while the backend has no such versions for a write, what people type is stored and nothing is asked over and over", async () => {
  const ada = await open("ada");
  backend.merging = "unknown";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  ada.type(0, "ada ");
  await until("stored", () => backend.kept === "ada one\n");
  await wait(300);
  const { asked } = backend;
  await wait(300);
  assert.deepEqual([backend.asked, backend.waiting.length, world.service.documents.say().unmerged], [asked, 1, 1]);
});

test("it is not well until the backend has answered it, and is as soon as it has", async () => {
  await world.service.stop();
  backend.mood = "away";
  await world.serve(0);
  await wait(50);
  const { status, why, documents } = await health();
  assert.deepEqual([status, why, documents], [503, "backend-silent", 0]);
  backend.mood = "here";
  await until("well", async () => (await health()).status === 200, 1_000);
});

test("it is not well once the backend has said nothing for too long, and is again when it answers", async () => {
  await open("ada");
  backend.mood = "busy";
  void world.ask("pull");
  await wait(300);
  assert.equal((await health()).status, 200);
  await wait(400);
  const { status, why, backendSilentSeconds } = await health();
  assert.deepEqual([status, why, backendSilentSeconds], [503, "backend-silent", 0]);
  backend.mood = "here";
  await until("well", async () => (await health()).why === null, 1_000);
});

test("an answer that is not the backend's own is silence", async () => {
  await open("ada");
  backend.mood = "stranger";
  void world.ask("pull");
  await wait(700);
  const { status, why } = await health();
  assert.deepEqual([status, why], [503, "backend-silent"]);
  backend.mood = "here";
  await until("well", async () => (await health()).why === null, 1_000);
});

test("it is not well when the backend doesn't take its secret", async () => {
  await until("the first sweep is over", () => backend.asked > 0);
  backend.mood = "refuses";
  await world.ask("pull");
  await until("known", async () => (await health()).why === "backend-refuses");
  const { status, backendRefuses } = await health();
  assert.deepEqual([status, backendRefuses], [503, true]);
  backend.mood = "here";
  await until("well", async () => (await health()).status === 200, 1_000);
});

test("it is not well once a write has not been merged for too long", async () => {
  await open("ada");
  backend.merging = "fails";
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  const { status, unmerged } = await health();
  assert.deepEqual([status, unmerged], [200, 1]);
  await wait(2_100);
  await world.service.documents.sweep(); // Which the backend answers.
  const late = await health();
  assert.deepEqual([late.status, late.why, late.oldestUnmergedSeconds], [503, "owed", 2]);
  backend.merging = "here";
  await world.service.documents.pull(ROOM);
  await world.service.documents.sweep(); // Which no longer lists it.
  await until("well", async () => (await health()).why === null);
});

test("it says how many documents the backend lacks something of, and for how long", async () => {
  const say = async () => (await fetch(`http://localhost:${world.service.port}/health`)).json() as Promise<Record<string, number>>;
  const ada = await open("ada");
  assert.deepEqual(await say(), { ok: true, why: null, documents: 1, connections: 1, unstored: 0, oldestUnstoredSeconds: 0, unmerged: 0, oldestUnmergedSeconds: 0, waiting: 0, oldestWaitingSeconds: 0, incomplete: 0, oldestIncompleteSeconds: 0, backendSilentSeconds: 0, backendRefuses: false });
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
  await until("the backend has answered", () => backend.asked > 0);
  await wait(20);
  const health = await fetch(`http://localhost:${world.service.port}/health`);
  assert.deepEqual(await health.json(), { ok: true, why: null, documents: 0, connections: 0, unstored: 0, oldestUnstoredSeconds: 0, unmerged: 0, oldestUnmergedSeconds: 0, waiting: 0, oldestWaitingSeconds: 0, incomplete: 0, oldestIncompleteSeconds: 0, backendSilentSeconds: 0, backendRefuses: false });
});

for (const ben of ["is still there", "has gone too"] as const)
  test(`an answer that comes after its document was put down changes nothing of the file, when who came next ${ben}`, async () => {
    const ada = await open("ada");
    ada.type(0, "ADA ");
    await until("sent", ada.isSent);
    // Her save hands something in and has the backend asked once more, and this time it is slow to answer.
    backend.handIn(typedAlone("x\n").update);
    let slow = 1;
    backend.onLoad = async () => void ((slow -= 1) === 0 && (await wait(500)));
    const late = world.service.documents.pull(ROOM).catch(() => undefined);
    await until("asked", () => slow === 0);
    ada.leave();
    await until("put down", () => world.service.documents.say().documents === 0);
    const next = await open("ben");
    next.type(0, "BEN ");
    await until("stored", () => backend.text === "BEN ADA one\nx\n");
    if (ben === "has gone too") {
      next.leave();
      await until("put down", () => world.service.documents.say().documents === 0);
    }
    const stores = backend.stores.length;
    await late;
    await wait(1_000);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, new Uint8Array(Buffer.from(backend.state as string, "base64")));
    assert.deepEqual([backend.text, textOf(stored)], ["BEN ADA one\nx\n", "BEN ADA one\nx\n"]);
    // Not one store of the document that is no more.
    for (const { text } of backend.stores.slice(stores)) assert.equal(text, "BEN ADA one\nx\n");
  });

test("a store that a process that is no more had under way, and that lands after the next has loaded, is refused: its write is made once", async () => {
  const ada = await open("ada");
  const { port } = world.service;
  Object.assign(backend, { mood: "locked", lockedFor: "PUT" });
  backend.write(4, "two\n");
  void world.service.documents.pull(ROOM).catch(() => undefined);
  await until("the first has the write in a store under way", () => backend.merges === 1);
  await wait(50);
  await world.service.stop(0);
  await world.serve(port);
  await until("the next has loaded, and has the write in a store of its own", () => backend.merges === 2, 8_000);
  await wait(50);
  backend.mood = "here";
  await until("at rest", () => backend.waiting.length === 0 && backend.text === "one\ntwo\n" && ada.isSent());
  await wait(300);
  // A page may have any document the backend ever stored, and brings it.
  const seen = new Y.Doc();
  for (const { state } of backend.stores) Y.applyUpdate(seen, new Uint8Array(Buffer.from(state, "base64")));
  Y.applyUpdate(seen, Y.encodeStateAsUpdate(ada.doc));
  assert.deepEqual([textOf(seen), backend.text, ada.text()], ["one\ntwo\n", "one\ntwo\n", "one\ntwo\n"]);
});

test("refused a store because the backend has another for the document's loader, a process that lives says it has the document and stores", async () => {
  const ada = await open("ada");
  // As after its database was put back to a day before this was loaded.
  backend.loader = "33333333-3333-4333-8333-33333333abcd";
  backend.write(4, "two\n");
  ada.type(0, "typed ");
  // Nobody tells it of the write: it hears of it as it says that it has the document.
  await until("stored", () => backend.text === "typed one\ntwo\n" && backend.waiting.length === 0);
  assert.deepEqual([backend.superseded > 0, ada.closed, backend.merges], [true, [], 1]);
  // The store that was taken is newer than the list before it: everybody hears of the version it made.
  await until("told", () => ada.heard.includes(includes(backend.head)));
  const { superseded } = backend;
  ada.type(0, "more ");
  await until("stored again", () => backend.text === "more typed one\ntwo\n");
  assert.equal(backend.superseded, superseded);
});

test("only the loading of a document says who has it: a pull asks under no name", async () => {
  await open("ada");
  const { claims, loader } = backend;
  for (let n = 0; n < 3; n += 1) await world.service.documents.pull(ROOM);
  assert.deepEqual([claims, backend.claims, backend.loader], [1, 1, loader]);
});

test("a process that was stopped with a question under way asks nothing more once it is answered", async () => {
  const ada = await open("ada");
  const { port } = world.service;
  let slow = 1;
  backend.onLoad = async () => void ((slow -= 1) === 0 && (await wait(300)));
  void world.service.documents.pull(ROOM).catch(() => undefined);
  await until("asked", () => slow === 0);
  await world.service.stop(0);
  await world.serve(port);
  await until("open in the next", ada.isSent);
  ada.type(0, "typed ");
  await until("stored", () => backend.text === "typed one\n");
  await wait(400);
  const { asked } = backend;
  await wait(400);
  assert.equal(backend.asked, asked);
});

/** What another host that is alive does: it loads the document, and stores it with something of its own in it. */
const storeAsAnother = async (loader: string, what: string, at = 0, wrote: string | null = null) => {
  const where = `${world.backendUrl}/internal/documents/${ENTRY}/${NAME}`;
  const headers = { authorization: `Bearer ${SECRET}`, "content-type": "application/json" };
  const { state, revision } = (await (await fetch(`${where}?loader=${loader}`, { headers })).json()) as { state: string | null; revision: number };
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state === null ? buildSeed(NAME, backend.seed) : new Uint8Array(Buffer.from(state, "base64")));
  doc.getText(CONTENT).insert(at, what);
  const store = { state: encode(Y.encodeStateAsUpdate(doc)), text: textOf(doc), revision: Math.max(revision + 1, Date.now() * 1000), quiet: true, absorbed: [], wrote, loader };
  assert.equal((await fetch(where, { method: "PUT", headers, body: JSON.stringify(store) })).status, 200);
};

test("two hosts that live and take turns lose nothing of each other's: one that is refused takes in what the other stored", async () => {
  const ada = await open("ada");
  ada.type(0, "ada ");
  await until("stored", () => backend.text === "ada one\n");
  await storeAsAnother("33333333-3333-4333-8333-33333333abcd", "theirs ");
  assert.equal(backend.kept, "theirs ada one\n");
  const stores = backend.stores.length;
  ada.type(ada.text().length, "more\n");
  // The first store of hers that is taken has theirs in it: there is no moment at which the newest lacks it.
  await until("taken", () => backend.stores.length > stores);
  assert.deepEqual([backend.kept, backend.stores.at(stores)?.text], ["theirs ada one\nmore\n", "theirs ada one\nmore\n"]);
  await until("both", () => backend.kept === "theirs ada one\nmore\n" && backend.text === backend.kept && ada.text() === backend.kept);
  await storeAsAnother("33333333-3333-4333-8333-33333333abce", "again ");
  ada.type(ada.text().length, "end\n");
  await until("both again", () => backend.kept === "again theirs ada one\nmore\nend\n" && backend.text === backend.kept && ada.text() === backend.kept);
});

test("a write that another host made while this one asked where it goes is not made again by this one", async () => {
  const ada = await open("ada");
  backend.mergeMs = 300;
  const key = backend.write(4, "two\n");
  void world.service.documents.pull(ROOM).catch(() => undefined);
  await until("this one asks where the write goes", () => backend.merged.length === 1);
  // The other loads, makes the write in characters of its own, and stores: the write waits no more.
  await storeAsAnother("33333333-3333-4333-8333-33333333abcd", "two\n", 4, key);
  assert.deepEqual([backend.kept, backend.waiting.length], ["one\ntwo\n", 0]);
  await until("this one was refused, and stored", () => backend.superseded > 0 && backend.loader !== "33333333-3333-4333-8333-33333333abcd" && backend.stores.length >= 2);
  await wait(300);
  assert.deepEqual([backend.kept, backend.text, ada.text(), backend.merges], ["one\ntwo\n", "one\ntwo\n", "one\ntwo\n", 1]);
});

test("a write that another host made as this one was told where it goes is not stored twice with this one's copy", async () => {
  const ada = await open("ada");
  const key = backend.write(4, "two\n");
  // The other's store is taken between the answer to this one's question and this one's store of its copy.
  backend.onMerge = () => ((backend.onMerge = undefined), storeAsAnother("33333333-3333-4333-8333-33333333abcd", "two\n", 4, key));
  void world.service.documents.pull(ROOM).catch(() => undefined);
  await until("this one was refused, and stored", () => backend.superseded > 0 && backend.loader !== "33333333-3333-4333-8333-33333333abcd" && backend.stores.length >= 2);
  await wait(300);
  assert.deepEqual([backend.kept, backend.text, ada.text(), backend.merges], ["one\ntwo\n", "one\ntwo\n", "one\ntwo\n", 1]);
});

test("stopped while the backend never answers, it says what was not stored when its time is up, and not when the backend would have been given up on", async () => {
  const ada = await open("ada");
  backend.mood = "silent";
  ada.type(0, "typed ");
  await wait(150);
  const began = Date.now();
  const lost = await world.service.stop(200);
  assert.deepEqual([lost, Date.now() - began < 500], [[ROOM], true]);
});

test("a file whose document the backend won't begin is named in the log once, with what the backend said", async () => {
  const said: string[] = [];
  const { warn } = console;
  console.warn = (...all: unknown[]) => void said.push(all.join(" "));
  // (The sweep as it starts forgets what it said of files that wait no more.)
  await world.service.documents.sweep();
  try {
    backend.mood = "damaged";
    for (let n = 0; n < 3; n += 1) await world.service.documents.pull(ROOM).catch(() => undefined);
    backend.mood = "here";
    await world.service.documents.pull(ROOM);
    backend.mood = "damaged";
    await world.service.documents.pull(ROOM).catch(() => undefined);
  } finally {
    console.warn = warn;
  }
  const lines = said.filter((line) => line.includes(ROOM) && line.includes("its starting text can't be read"));
  // Once, and once more after it was well in between.
  assert.equal(lines.length, 2, said.join("\n"));
  assert.match(lines[0] as string, /404/);
});

test("the log says that a document is known not to be whole since this process saw it", async () => {
  const said: string[] = [];
  const { warn } = console;
  console.warn = (...all: unknown[]) => void said.push(all.join(" "));
  try {
    await open("ada");
    halfHandedIn();
    await world.service.documents.pull(ROOM);
    await until("known", () => world.service.documents.say().incomplete === 1);
  } finally {
    console.warn = warn;
  }
  assert.equal(said.filter((line) => line.includes("rests on characters that are missing") && line.includes("as this process first saw")).length, 1, said.join("\n"));
});

const upgrade = (host: string) =>
  `GET /collaboration HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 1).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`;

test("somebody who asks to join with a Host that is no address, and is gone before the answer, ends nothing", async () => {
  const thrown: unknown[] = [];
  const note = (problem: unknown) => void thrown.push(problem);
  process.on("uncaughtException", note).on("unhandledRejection", note);
  try {
    for (let round = 0; round < 5; round += 1) {
      for (let n = 0; n < 20; n += 1) {
        const socket = connect(world.service.port, "127.0.0.1").on("error", () => undefined);
        socket.write(upgrade("tutor.example.edu:99999"), () => socket.resetAndDestroy());
      }
      await wait(100);
    }
    assert.deepEqual(thrown, []);
  } finally {
    process.off("uncaughtException", note).off("unhandledRejection", note);
  }
  assert.equal((await health()).status, 200);
});

test("a Host that is no address is answered 400", async () => {
  const socket = connect(world.service.port, "127.0.0.1");
  let said = "";
  socket.on("data", (some) => (said += some));
  socket.write(upgrade("tutor.example.edu:99999"));
  await until("answered", () => said.includes("\r\n\r\n"));
  socket.destroy();
  assert.match(said, /^HTTP\/1\.1 400 /);
});

test("a connection that ends is no reason for this service to, and anything else nobody caught is", async () => {
  const { isOnlyAWire } = await import("../src/server.ts");
  const reset = await new Promise<unknown>((resolve) => connect(1, "127.0.0.1").on("error", resolve));
  assert.deepEqual([isOnlyAWire(Object.assign(new Error("write ECONNRESET"), { code: "ECONNRESET" })), isOnlyAWire(reset), isOnlyAWire(new TypeError("x is undefined")), isOnlyAWire(null)], [true, false, false, false]);
});
