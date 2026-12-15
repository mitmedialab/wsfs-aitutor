/**
 * What `content.ts`'s tests call: a cache over a fetch that counts, and says
 * what a test tells it to. Imported by `content.ts` as a type only.
 */
import { asBytes } from "./bytes";
import { cache, textOf, type Payload } from "./content";
import type { Metadata } from "./contract";

const entry = (version: string | null) =>
  ({ id: "E-1", type: "file", content_version: version }) as unknown as Metadata;

const text = (said: string): Payload => ({ kind: "text", text: said });

export const forgetsFailures = async () => {
  let asked = 0;
  const held = cache(async () => {
    asked += 1;
    if (asked === 1) throw new Error("503");
    return text("the file");
  });
  const first = await held.read(entry("V-1")).catch((reason) => String(reason));
  const second = await held.read(entry("V-1"));
  return { first, asked, second };
};

export const sharesInFlight = async () => {
  let asked = 0;
  let answer: (payload: Payload) => void = () => {};
  const held = cache(() => {
    asked += 1;
    return new Promise<Payload>((settle) => (answer = settle));
  });
  const readers = [held.read(entry("V-2")), held.read(entry("V-2")), held.read(entry("V-2"))];
  answer(text("shared"));
  const all = await Promise.all(readers);
  return { asked, allText: all.every((one) => one?.kind === "text") };
};

export const stillCaches = async () => {
  let asked = 0;
  const held = cache(async () => {
    asked += 1;
    return text("once");
  });
  await held.read(entry("V-3"));
  await held.read(entry("V-3"));
  await held.read(entry("V-3"));
  return { asked, holding: held.holding(entry("V-3")) };
};

export const remembered = async () => {
  let asked = 0;
  const held = cache(async () => {
    asked += 1;
    return text("from the server");
  });
  held.remember("TX-MINE", text("typed offline"));
  return { asked, read: await held.read(entry("TX-MINE")) };
};

export const forgetting = async () => {
  let asked = 0;
  const held = cache(async () => {
    asked += 1;
    return text("again");
  });
  await held.read(entry("V-1"));
  held.forget("E-1");
  await held.read(entry("V-1"));
  return { asked };
};

export const prefetchSwallows = async () => {
  let asked = 0;
  const held = cache(async () => {
    asked += 1;
    throw new Error("503");
  });
  await held.prefetch(entry("V-1"));
  await held.prefetch(entry("V-1"));
  return { settled: "quietly", asked };
};

export const noVersionNoRead = async () => {
  let asked = 0;
  const held = cache(async () => {
    asked += 1;
    return text("never");
  });
  return { read: await held.read(entry(null)), asked };
};

export const textOfBinary = (said: string) =>
  textOf({ kind: "binary", bytes: asBytes(said), mime: "text/plain" });
