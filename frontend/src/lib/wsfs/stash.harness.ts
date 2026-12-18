/**
 * What `stash.ts`'s tests call, against jsdom's real `localStorage`, cleared
 * of every stash note before and after. Imported by `stash.ts` as a type only.
 */
import { onTestFinished } from "vitest";
import { forget, stash, listStashed } from "./stash";

const clean = () => {
  const tidy = () => {
    for (const key of Object.keys(localStorage))
      if (key.startsWith("wsfs:stash:")) localStorage.removeItem(key);
  };
  tidy();
  onTestFinished(tidy);
};

const note = (entry: string, text: string, at: number) => ({ entry, basis: "V-1", text, at });

export const roundTrip = () => {
  clean();
  stash("WS-A", note("E-1", "typed", 1));
  stash("WS-A", note("E-2", "also", 2));
  stash("WS-B", note("E-3", "elsewhere", 3));
  const mine = listStashed("WS-A");
  const result = {
    mine: mine.map((one) => one.entry),
    text: mine.find((one) => one.entry === "E-1")?.text,
    theirs: listStashed("WS-B").length,
  };
  forget("WS-A", "E-1");
  return { ...result, afterForget: listStashed("WS-A").map((one) => one.entry) };
};

export const readMalformedRows = () => {
  clean();
  localStorage.setItem("wsfs:stash:WS-C:E-1", "{ not json");
  localStorage.setItem("wsfs:stash:WS-C:E-2", JSON.stringify({ nope: 1 }));
  stash("WS-C", note("E-3", "good", 3));
  return {
    keptEntries: listStashed("WS-C").map((one) => one.entry),
    badRowGone: localStorage.getItem("wsfs:stash:WS-C:E-1") === null,
  };
};

export const skipsNothing = () => {
  clean();
  // bad, good, bad, good -- in storage order
  localStorage.setItem("wsfs:stash:WS-D:E-1", "{");
  stash("WS-D", note("E-2", "good", 2));
  localStorage.setItem("wsfs:stash:WS-D:E-3", "{");
  stash("WS-D", note("E-4", "good", 4));
  return listStashed("WS-D")
    .map((one) => one.entry)
    .sort();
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
  const throws = (act: () => void) => {
    try {
      act();
      return false;
    } catch {
      return true;
    }
  };
  return {
    notes: listStashed("WS-E"),
    stashThrew: throws(() => stash("WS-E", note("E-1", "x", 1))),
    forgetThrew: throws(() => forget("WS-E", "E-1")),
  };
};
