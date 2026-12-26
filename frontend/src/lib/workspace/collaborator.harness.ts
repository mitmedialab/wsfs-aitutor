/**
 * What `collaborator.ts`'s tests call: this machine's copies of rooms, over
 * `fake-indexeddb` -- a fresh, empty IndexedDB for every test, installed as
 * the global `y-indexeddb` reaches for. Reopening a copy is a new document
 * persisted under the same entry, which is all a new tab is to this module.
 * Imported as a type only.
 */
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { onTestFinished } from "vitest";
import * as Y from "yjs";
import { copyName, keepCopiesOf, persist, wasInAnOldRoom } from "./collaborator";

/** Put `value` where `name` was on `on`, and put the original back after the test. */
const replaceProperty = (on: object, name: string, value: unknown) => {
  const real = Object.getOwnPropertyDescriptor(on, name);
  Object.defineProperty(on, name, { configurable: true, writable: true, value });
  onTestFinished(() => {
    if (real) Object.defineProperty(on, name, real);
    else delete (on as Record<string, unknown>)[name];
  });
};

const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

/** An empty IndexedDB of this test's own, and the first generation after it. */
const disk = () => {
  replaceProperty(globalThis, "indexedDB", new IDBFactory());
  replaceProperty(globalThis, "IDBKeyRange", IDBKeyRange);
  onTestFinished(() => keepCopiesOf(""));
};

/**
 * Open this machine's copy of `entry` in a new document, add `addedText` to its
 * text, close it, and say what the text was on opening.
 */
const visit = async (entry: string, addedText = "") => {
  const doc = new Y.Doc();
  const copy = persist(entry, doc);
  await copy.whenLoaded;
  const textOnOpen = doc.getText("t").toString();
  if (addedText) doc.getText("t").insert(textOnOpen.length, addedText);
  await copy.stop();
  doc.destroy();
  /**
   * `y-indexeddb` goes on tidying the copy (dropping the updates the flush
   * made redundant) after the flush says it is done; let it finish, as a
   * person between two tabs would.
   */
  await tick();
  return textOnOpen;
};

/**
 * One machine across two changes of service: it types into the first
 * generation's room, the deployment is reset, it types into the second's,
 * and then -- as a deployment rolled back would -- the first comes back.
 */
export const acrossGenerations = async () => {
  disk();
  keepCopiesOf(null);
  await visit("E-1", "typed before ");
  const first = await visit("E-1");
  keepCopiesOf("G-2");
  const next = await visit("E-1", "typed after");
  const nextAgain = await visit("E-1");
  keepCopiesOf(undefined);
  const back = await visit("E-1");
  return { first, next, nextAgain, back };
};

/**
 * Ada types in a file, Ben has it open on the same computer, and Ada comes
 * back; then the service changes. What each finds, and whether each had typed
 * in an old room.
 */
export const twoPeople = async () => {
  disk();
  keepCopiesOf(null, "ada");
  await visit("E-1", "Ada's");
  keepCopiesOf(null, "ben");
  const ben = await visit("E-2");
  const benInAdas = await visit("E-1");
  keepCopiesOf(null, "ada");
  const ada = await visit("E-1");
  keepCopiesOf("G-2", "cleo");
  const cleoTyped = await wasInAnOldRoom("E-1");
  keepCopiesOf("G-2", "ada");
  return { ben: ben + benInAdas, ada, cleoTyped, adaTyped: await wasInAnOldRoom("E-1") };
};

/** Whether a file typed in before a change of service is in an old room: before it, after it, and once typed in again. */
export const inAnOldRoom = async () => {
  disk();
  onTestFinished(() => keepCopiesOf(""));
  keepCopiesOf(null);
  await visit("E-1", "typed before ");
  const before = await wasInAnOldRoom("E-1");
  keepCopiesOf("G-2");
  const after = await wasInAnOldRoom("E-1");
  const neverOpened = await wasInAnOldRoom("E-2");
  await visit("E-1", "typed after");
  return { before, after, neverOpened, typedAgain: await wasInAnOldRoom("E-1") };
};

/** The names copies are kept under, in the first generation and a later one. */
export const namesOf = (generation: string | null) => {
  keepCopiesOf(generation);
  onTestFinished(() => keepCopiesOf(""));
  return copyName("E-1");
};

/**
 * This machine's copy of one room, typed into and then put down twice -- as
 * a second teardown, or a browser tearing the page down around the first,
 * would. What each `stop` did, and what the copy holds after.
 */
export const stopTwice = async () => {
  disk();
  const doc = new Y.Doc();
  const copy = persist("E-1", doc);
  await copy.whenLoaded;
  doc.getText("t").insert(0, "typed");
  const outcome = (pendingStop: Promise<void>) =>
    pendingStop.then(
      () => "resolved",
      (reason: Error) => `rejected: ${reason.name}`,
    );
  const once = await outcome(copy.stop());
  const twice = await outcome(copy.stop());
  doc.destroy();
  await tick();
  return { once, twice, keptText: await visit("E-1") };
};

/** Type each of `texts` into `doc`; answers those that reached a listener after the copy's, as a provider is. */
const typeInto = async (doc: Y.Doc, texts: string[], between: () => Promise<void> = async () => {}) => {
  const reachedTheRoom: string[] = [];
  let typing = "";
  doc.on("update", (_: Uint8Array, origin: unknown) => {
    if (origin === "typed") reachedTheRoom.push(typing);
  });
  for (const text of texts) {
    typing = text;
    doc.transact(() => doc.getText("t").insert(doc.getText("t").length, `${text} `), "typed");
    await between();
  }
  return reachedTheRoom;
};

/**
 * Site data cleared after the first of three changes: every connection is
 * closed and the copy is gone. Which changes reached the room, and what the
 * next tab to open the file finds kept.
 */
export const clearUnderACopy = async () => {
  disk();
  const factory = indexedDB as unknown as IDBFactory;
  const open = factory.open.bind(factory);
  const requests: ReturnType<typeof open>[] = [];
  factory.open = (...given) => {
    const request = open(...given);
    requests.push(request);
    return request;
  };
  const doc = new Y.Doc();
  const copy = persist("E-1", doc);
  await copy.whenLoaded;
  const reachedTheRoom = await typeInto(doc, ["before", "after", "and more"], async () => {
    await tick();
    if (requests.length > 1) return;
    for (const request of requests) request.result.close();
    await new Promise((resolve) => (factory.deleteDatabase(copyName("E-1")).onsuccess = resolve));
  });
  await copy.stop();
  doc.destroy();
  await tick();
  return { reachedTheRoom, keptText: await visit("E-1") };
};

/**
 * A page that types, and closes before IndexedDB has taken any of it: what
 * the next two visits find, and what is left in `localStorage` after them.
 */
export const closeBeforeTheDisk = async () => {
  disk();
  localStorage.clear();
  await visit("E-1", "typed");
  const doc = new Y.Doc();
  const copy = persist("E-1", doc);
  await copy.whenLoaded;
  const confirmed = Y.encodeStateVector(doc);
  const { add } = IDBObjectStore.prototype;
  replaceProperty(IDBObjectStore.prototype, "add", () => ({})); // asked, and never answered
  doc.getText("t").insert("typed".length, ", and last");
  copy.keepAsThePageGoes?.(Y.encodeStateAsUpdate(doc, confirmed));
  Object.assign(IDBObjectStore.prototype, { add });
  return { onOpen: await visit("E-1"), again: await visit("E-1"), notesLeft: localStorage.length };
};

/** A room's copy where there is no IndexedDB: what is typed, as a provider hears it. */
export const openWithoutADisk = async () => {
  disk();
  replaceProperty(globalThis, "indexedDB", undefined);
  const doc = new Y.Doc();
  const copy = persist("E-1", doc);
  await copy.whenLoaded;
  const reachedTheRoom = await typeInto(doc, ["typed"]);
  await copy.stop();
  return { reachedTheRoom };
};
