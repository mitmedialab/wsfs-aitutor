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
  return { first, fetches, second };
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
  return { fetches, allText: all.every((one) => one?.kind === "text") };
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
  return { fetches, inHand: content.peek(entry("V-3")) };
};

export const rememberWrite = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    return text("from the server");
  });
  content.remember("E-1", "TX-MINE", text("typed offline"));
  return { fetches, read: await content.read(entry("TX-MINE")) };
};

/** A thousand saves of one file, each letting go of all but it and the one before. */
export const keepTheNewest = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    return text("again");
  });
  const versions = Array.from({ length: 1000 }, (_, n) => `V-${n}`);
  versions.forEach((version, n) => {
    content.remember("E-1", version, text(version));
    content.keepOnly("E-1", [version, versions[n - 1] ?? null]);
  });
  const held = versions.filter((version) => content.peek(entry(version)) !== undefined);
  await content.read(entry("V-1"));
  return { held, fetchedAgain: fetches === 1 };
};

export const prefetchSwallows = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    throw new Error("503");
  });
  await content.prefetch(entry("V-1"));
  await content.prefetch(entry("V-1"));
  return { outcome: "quietly", fetches };
};

export const noVersionNoRead = async () => {
  let fetches = 0;
  const content = cache(async () => {
    fetches += 1;
    return text("never");
  });
  return { read: await content.read(entry(null)), fetches };
};

export const textOfBinary = (body: string) =>
  textOf({ kind: "binary", bytes: asBytes(body), mime: "text/plain" });
