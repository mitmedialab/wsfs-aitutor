/**
 * What `content.ts`'s tests call: a cache over a fetch that counts, and says
 * what a test tells it to. Imported by `content.ts` as a type only.
 */
import { asBytes } from "./bytes";
import { cache, textOf, type Payload } from "./content";
import type { Metadata } from "./contract";

const entry = (version: string | null) =>
  ({ id: "E-1", type: "file", content_version: version }) as unknown as Metadata;

const text = (body: string): Payload => ({ kind: "text", text: body });

export const forgetsFailures = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    if (fetches === 1) throw new Error("503");
    return text("the file");
  });
  const first = await content.read(entry("V-1")).catch((reason) => String(reason));
  const second = await content.read(entry("V-1"));
  return { first, asked: fetches, second };
};

export const sharesInFlight = async () => {
  let fetches = 0;
  let answer: (payload: Payload) => void = () => {};
  const content = cache(() => {
    fetches += 1;
    return new Promise<Payload>((settle) => (answer = settle));
  });
  const readers = [content.read(entry("V-2")), content.read(entry("V-2")), content.read(entry("V-2"))];
  answer(text("shared"));
  const all = await Promise.all(readers);
  return { asked: fetches, allText: all.every((one) => one?.kind === "text") };
};

export const stillCaches = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    return text("once");
  });
  await content.read(entry("V-3"));
  await content.read(entry("V-3"));
  await content.read(entry("V-3"));
  return { asked: fetches, holding: content.holding(entry("V-3")) };
};

export const remembered = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    return text("from the server");
  });
  content.remember("TX-MINE", text("typed offline"));
  return { asked: fetches, read: await content.read(entry("TX-MINE")) };
};

export const forgetting = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    return text("again");
  });
  await content.read(entry("V-1"));
  content.forget("E-1");
  await content.read(entry("V-1"));
  return { asked: fetches };
};

export const prefetchSwallows = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    throw new Error("503");
  });
  await content.prefetch(entry("V-1"));
  await content.prefetch(entry("V-1"));
  return { settled: "quietly", asked: fetches };
};

export const noVersionNoRead = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    return text("never");
  });
  return { read: await content.read(entry(null)), asked: fetches };
};

export const textOfBinary = (body: string) =>
  textOf({ kind: "binary", bytes: asBytes(body), mime: "text/plain" });
