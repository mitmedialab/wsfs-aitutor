/**
 * What `collaborator.ts`'s tests call: this machine's copies of rooms, over
 * `fake-indexeddb` -- a fresh, empty IndexedDB for every test, installed as
 * the global `y-indexeddb` reaches for. Reopening a copy is a new document
 * persisted under the same entry, which is all a new tab is to this module.
 * Imported as a type only.
 */
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { onTestFinished } from "vitest";
import * as Y from "yjs";
import { copyName, keepCopiesOf, persisting } from "./collaborator";

/** Put `value` where `name` was on `on`, and put the original back after the test. */
const replacing = (on: object, name: string, value: unknown) => {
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
  replacing(globalThis, "indexedDB", new IDBFactory());
  replacing(globalThis, "IDBKeyRange", IDBKeyRange);
  onTestFinished(() => keepCopiesOf(""));
};

/**
 * Open this machine's copy of `entry` in a new document, add `typing` to its
 * text, close it, and say what the text was on opening.
 */
const visit = async (entry: string, typing = "") => {
  const doc = new Y.Doc();
  const kept = persisting(entry, doc);
  await kept.loaded;
  const found = doc.getText("t").toString();
  if (typing) doc.getText("t").insert(found.length, typing);
  await kept.stop();
  doc.destroy();
  /**
   * `y-indexeddb` goes on tidying the copy (dropping the updates the flush
   * made redundant) after the flush says it is done; let it finish, as a
   * person between two tabs would.
   */
  await tick();
  return found;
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
export const stoppedTwice = async () => {
  disk();
  const doc = new Y.Doc();
  const kept = persisting("E-1", doc);
  await kept.loaded;
  doc.getText("t").insert(0, "typed");
  const outcome = (stopping: Promise<void>) =>
    stopping.then(
      () => "resolved",
      (reason: Error) => `rejected: ${reason.name}`,
    );
  const once = await outcome(kept.stop());
  const twice = await outcome(kept.stop());
  doc.destroy();
  await tick();
  return { once, twice, kept: await visit("E-1") };
};
