/** What `bytes.ts`'s tests call. Imported by `bytes.ts` as a type only. */
import { onTestFinished } from "vitest";
import { digestOf, inMemory } from "./bytes";

/** `digestOf` on an origin with no `crypto.subtle`, which is what plain http at an IP is. */
export const withoutSubtle = () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { getRandomValues: crypto.getRandomValues.bind(crypto) },
  });
  onTestFinished(() => {
    if (real) Object.defineProperty(globalThis, "crypto", real);
  });
  return digestOf("anything");
};

export const roundTrip = async (text: string) => {
  const store = inMemory();
  const digest = await store.put(text);
  const readText = await store.text(digest);
  const bytes = (await store.read(digest))?.byteLength;
  await store.forget([digest]);
  return { digest, text: readText, bytes, afterForget: await store.text(digest) };
};

export const sameTextOnce = async () => {
  const store = inMemory();
  const one = await store.put("same");
  const two = await store.put(new TextEncoder().encode("same"));
  await store.forget([one]);
  return { same: one === two, goneForBoth: (await store.read(two)) === undefined };
};
