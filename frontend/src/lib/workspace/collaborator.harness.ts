/**
 * What `collaborator.ts`'s tests call: this machine's copies of rooms, over
 * `fake-indexeddb` -- a fresh, empty IndexedDB for every test, installed as
 * the global `y-indexeddb` reaches for. Reopening a copy is a new document
 * kept under the same name, which is all a new tab is to this module.
 * Imported as a type only.
 */
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { onTestFinished } from "vitest";
import * as Y from "yjs";
import { copyName, keepCopiesFor, persist } from "./collaborator";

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

/** An empty IndexedDB of this test's own, and nobody's name on it after. */
const disk = () => {
  replaceProperty(globalThis, "indexedDB", new IDBFactory());
  replaceProperty(globalThis, "IDBKeyRange", IDBKeyRange);
  localStorage.clear();
  onTestFinished(() => (keepCopiesFor(), localStorage.clear()));
};

/**
 * Open this machine's copy of `entry`'s `document` in a new one, add `addedText` to its
 * text, close it, and say what the text was on opening.
 */
const visit = async (entry: string, addedText = "", document = "D-1") => {
  const doc = new Y.Doc();
  const copy = persist.keep(entry, document, doc);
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

/** Ada types in a file, Ben opens it on the same computer, and Ada comes back: what each finds. */
export const twoPeople = async () => {
  disk();
  keepCopiesFor("ada");
  await visit("E-1", "Ada's");
  keepCopiesFor("ben");
  const ben = await visit("E-1");
  keepCopiesFor("ada");
  return { ben, ada: await visit("E-1") };
};

/** A file is typed in, and then opened with another document. Which of them this machine says it has, each time, and what is in the second. */
export const twoDocuments = async () => {
  disk();
  const had = [persist.documentsOf("E-1")];
  await visit("E-1", "the first's", "D-1");
  had.push(persist.documentsOf("E-1").sort());
  const second = await visit("E-1", "", "D-2");
  had.push(persist.documentsOf("E-1").sort());
  return { had, second };
};

/** One tab puts elsewhere what the copy has, while another is open on it: which copies are known of as it does, after, and if the other types as it does, or after. */
export const handOver = async () => {
  disk();
  const [other, doc] = [new Y.Doc(), new Y.Doc()];
  const others = persist.keep("E-1", "D-1", other);
  const copy = persist.keep("E-1", "D-1", doc);
  await Promise.all([others.whenLoaded, copy.whenLoaded]);
  const type = () => other.getText("t").insert(0, "typed ");
  const known = () => persist.documentsOf("E-1");
  type();
  let isDone = copy.handOver();
  const meanwhile = known();
  isDone();
  const then = known();
  type();
  const typedLater = known();
  isDone = copy.handOver();
  type();
  isDone();
  const typedMeanwhile = known();
  await Promise.all([others.stop(), copy.stop()]);
  return { meanwhile, then, typedMeanwhile, typedLater };
};

/**
 * This machine's copy of one room, typed into and then put down twice -- as
 * a second teardown, or a browser tearing the page down around the first,
 * would. What each `stop` did, and what the copy holds after.
 */
export const stopTwice = async () => {
  disk();
  const doc = new Y.Doc();
  const copy = persist.keep("E-1", "D-1", doc);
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
  const copy = persist.keep("E-1", "D-1", doc);
  await copy.whenLoaded;
  const reachedTheRoom = await typeInto(doc, ["before", "after", "and more"], async () => {
    await tick();
    if (requests.length > 1) return;
    for (const request of requests) request.result.close();
    await new Promise((resolve) => (factory.deleteDatabase(copyName("E-1", "D-1")).onsuccess = resolve));
  });
  await copy.stop();
  doc.destroy();
  await tick();
  return { reachedTheRoom, keptText: await visit("E-1") };
};

/** A room's copy where there is no IndexedDB: what is typed, as a provider hears it. */
export const openWithoutADisk = async () => {
  disk();
  replaceProperty(globalThis, "indexedDB", undefined);
  const doc = new Y.Doc();
  const copy = persist.keep("E-1", "D-1", doc);
  await copy.whenLoaded;
  const reachedTheRoom = await typeInto(doc, ["typed"]);
  await copy.stop();
  return { reachedTheRoom };
};
