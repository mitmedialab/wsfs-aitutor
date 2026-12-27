/**
 * What `stash.ts`'s tests call, against jsdom's real `localStorage`, cleared
 * of every note before and after. Imported by `stash.ts` as a type only.
 */
import { onTestFinished } from "vitest";
import { save } from "./fixtures.harness";
import { forget, listStashed, stash, type StashedSave } from "./stash";

export const noNotes = () => {
  const tidy = () => {
    for (const key of Object.keys(localStorage)) if (key.startsWith("wsfs:save:")) localStorage.removeItem(key);
  };
  tidy();
  onTestFinished(tidy);
};

const note = (entry: string, text: string, at: number, session = "page"): StashedSave => ({ entry, save: save(entry, `T-${at}`, text), at, session });

export const roundTrip = () => {
  noNotes();
  stash("WS-A", note("E-1", "typed\r\n\t\u{1F642}", 1, "page 1"));
  stash("WS-A", note("E-1", "typed too", 2, "page 2"));
  stash("WS-A", note("E-2", "also", 3, "page 2"));
  stash("WS-B", note("E-3", "elsewhere", 4));
  const list = () => listStashed("WS-A").map(({ entry, session }) => `${entry} ${session}`);
  const mine = list();
  const oldest = listStashed("WS-A").at(-1)?.save;
  forget("WS-A", note("E-1", "", 0, "page 2"));
  return { mine, oldest, theirs: listStashed("WS-B").length, afterForget: list() };
};

export const readBesideMalformedRows = () => {
  noNotes();
  // bad, good, bad, good -- in storage order
  localStorage.setItem("wsfs:save:WS-D:E-1:page", "{ not json");
  stash("WS-D", note("E-2", "good", 2));
  localStorage.setItem("wsfs:save:WS-D:E-3:page", JSON.stringify({ nope: 1 }));
  stash("WS-D", note("E-4", "good", 4));
  const found = listStashed("WS-D").map((one) => one.entry);
  return { found, rowsLeft: Object.keys(localStorage).filter((key) => key.startsWith("wsfs:save:WS-D")).length };
};

export const noStorage = () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get: () => {
      throw new DOMException("blocked", "SecurityError");
    },
  });
  onTestFinished(() => {
    if (real) Object.defineProperty(globalThis, "localStorage", real);
  });
  let hasThrown = false;
  try {
    stash("WS-E", note("E-1", "x", 1));
    forget("WS-E", note("E-1", "x", 1));
  } catch {
    hasThrown = true;
  }
  return { notes: listStashed("WS-E"), hasThrown };
};
