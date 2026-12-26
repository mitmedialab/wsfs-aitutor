/**
 * Content-addressed bytes.
 *
 * An outbox entry is a row of pointers: the payload it would send lives here,
 * under its sha256. Two writes of the same content cost one copy, a blob is
 * verifiable against its own name, and a queue that has been offline all day
 * is a list of hashes rather than a list of documents.
 */
export type Digest = string;

/**
 * Where an outbox keeps the payloads its rows name. {@link inMemory} for
 * tests, or the IndexedDB store `startPersistence` opens.
 */
export type Store = {
  /**
   * Keep `content` under its sha256, and resolve to that digest. Text is
   * kept as its UTF-8 bytes.
   *
   * @param at The digest, when the caller has already computed it -- which
   *   it has whenever it needed to write the row that NAMES these bytes
   *   before storing them. Hashing a payload twice is the only alternative.
   */
  put: (content: Uint8Array | string, at?: Digest) => Promise<Digest>;
  /** The bytes under `digest`, or undefined if they are not here. */
  read: (digest: Digest) => Promise<Uint8Array | undefined>;
  /** The bytes under `digest` decoded as UTF-8, or undefined if they are not here. */
  text: (digest: Digest) => Promise<string | undefined>;
  /** Let these go. A store may keep any that something still names. */
  forget: (digests: Iterable<Digest>) => Promise<void>;
};

const encoder = new TextEncoder();
/** Every character there is: a byte order mark, too, which `TextDecoder` leaves out unless told not to. */
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const bytesOf = (content: Uint8Array | string) =>
  typeof content === "string" ? encoder.encode(content) : content;

/** Bytes, as JSON carries them. */
export const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

export const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (one) => one.charCodeAt(0));

const hex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/**
 * The server verifies a blob against its own name, so this has to be sha256
 * and it has to be the platform's.
 *
 * `crypto.subtle` exists only on a secure origin -- https, or localhost.
 * Reached over plain http at an IP address, the whole namespace is simply
 * absent, and the failure is otherwise a `TypeError` about reading `digest`
 * of undefined, which says nothing about the cause. Anything that needs
 * another kind of key can pass its own `Store`.
 */
export const digestOf = async (
  content: Uint8Array | string,
): Promise<Digest> => {
  if (typeof crypto === "undefined" || crypto.subtle === undefined) {
    throw new Error(
      "crypto.subtle is unavailable, so content cannot be hashed. " +
        "Browsers withhold it from insecure origins: serve this over https, " +
        "or reach it on localhost.",
    );
  }
  return hex(
    await crypto.subtle.digest("SHA-256", bytesOf(content) as BufferSource),
  );
};

/**
 * The store the browser has before IndexedDB is wired up, and the one tests
 * use. Losing it loses queued payloads, which is why it is not the default
 * anywhere a user can reach.
 */
export const inMemory = (): Store => {
  const bytesByDigest = new Map<Digest, Uint8Array>();
  return {
    put: async (content, at) => {
      const digest = at ?? (await digestOf(content));
      bytesByDigest.set(digest, bytesOf(content));
      return digest;
    },
    read: async (digest) => bytesByDigest.get(digest),
    text: async (digest) => {
      const bytes = bytesByDigest.get(digest);
      return bytes === undefined ? undefined : decoder.decode(bytes);
    },
    forget: async (digests) => {
      for (const digest of digests) bytesByDigest.delete(digest);
    },
  };
};

/** UTF-8 bytes as text. */
export const asText = (bytes: Uint8Array) => decoder.decode(bytes);
/** Text as UTF-8 bytes. */
export const asBytes = (text: string) => encoder.encode(text);

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type {
  Expect,
  Invoke,
  Table,
  Throws,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { roundTrip, sameTextOnce, withoutSubtle } from "./bytes.harness";

declare namespace digestOf {
  /** sha256, as hex: the server verifies a blob against exactly this name */
  export type Cases = Table<
    typeof digestOf,
    [
      [args: [content: "hello"], expected: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"],
      [args: [content: ""], expected: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ]
  >;

  /**
   * On an insecure origin `crypto.subtle` is simply absent, and the failure
   * says so -- rather than a TypeError about reading `digest` of undefined.
   */
  export type Insecure = Throws<Invoke<typeof withoutSubtle, []>, "insecure origins">;
}

declare namespace inMemory {
  /** put, read back as text and as bytes, then forgotten */
  export type RoundTrip = Expect<
    Invoke<typeof roundTrip, [text: "print('hi')"]>,
    "=",
    {
      digest: "c2d0a5e0790d97a015387a995c0d0b5eb3e88138466586fc980787c9b1731eb8";
      text: "print('hi')";
      bytes: 11;
      afterForget: undefined;
    }
  >;

  /**
   * Content-addressed: the same text twice, as a string and as bytes, is one
   * copy under one name -- forgetting it once forgets it for both.
   */
  export type OneCopy = Expect<
    Invoke<typeof sameTextOnce, []>,
    "=",
    { same: true; goneForBoth: true }
  >;
}

declare namespace asText {
  /** a byte order mark is a character of the text: a save is a difference from it, counted in characters */
  export type ByteOrderMark = Expect<Invoke<typeof asText, [bytes: Invoke<typeof asBytes, [text: "\ufeffada"]>]>, "=", "\ufeffada">;

  /** the two directions are each other's inverse, emoji included */
  export type Inverse = Expect<
    Invoke<typeof asText, [bytes: Invoke<typeof asBytes, [text: "héllo 👋"]>]>,
    "=",
    "héllo 👋"
  >;
}
