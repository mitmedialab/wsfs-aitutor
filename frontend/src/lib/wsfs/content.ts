/**
 * Reading a file, in the order the answers are trustworthy.
 *
 *   1. the cache, keyed by the content token the last event announced
 *   2. the server
 *
 * The cache is keyed by TOKEN rather than by id, which is what makes it
 * correct without an invalidation step: a `write` event advances the token, so
 * the cache line for the old one simply stops being asked for.
 *
 * WHO ELSE to trust is not decided here. An editor holding a buffer somebody
 * is typing into knows something this does not, and it is the consumer that
 * knows it has one -- so preferring it is the consumer's rule to write, over
 * the top of this.
 */
import { asText } from "./bytes";
import type { Id, Metadata, Version } from "./contract";

export type Payload =
  | { kind: "text"; text: string }
  | { kind: "binary"; bytes: Uint8Array; mime: string; missing?: boolean };

export type Fetch = (entry: Id, version: Version) => Promise<Payload>;

export type Content = {
  /** What the file holds now, from wherever can answer soonest. */
  read: (entry: Metadata) => Promise<Payload | undefined>;
  /** What is already in hand, with no network and no waiting. */
  peek: (entry: Metadata) => Payload | undefined;
  /**
   * Pull an entry's content into the cache before anybody asks for it, so the
   * kernel's synchronous filesystem calls can be answered out of state rather
   * than out of a request it would have to block on.
   */
  prefetch: (entry: Metadata) => Promise<void>;
  /**
   * What a write this client just queued put there, under the token it will
   * be recorded against.
   *
   * The token is the transaction id, which the client minted and the server
   * records unchanged -- so this line is right before the server has heard of
   * it and stays right afterwards. Without it a file cannot be read back
   * until it is confirmed, which is the one thing an offline client cannot
   * wait for.
   */
  remember: (version: Version, content: Payload) => void;
  forget: (entry: Id) => void;
};

const toKey = (entry: Metadata) => entry.content_version ?? undefined;

export const cache = (fetch: Fetch): Content => {
  const payloads = new Map<Version, Payload>();
  const byEntry = new Map<Id, Version>();
  const arrivals = new Map<Version, Promise<Payload>>();

  const lookUp = (version: Version | undefined) =>
    version === undefined ? undefined : payloads.get(version);

  /**
   * One request per version, however many callers want it -- and the entry in
   * `arrivals` is dropped WHETHER OR NOT it succeeded.
   *
   * Dropping it only on success is the same line of code minus a `finally`,
   * and it fails in a way nobody would guess from reading it: a fetch that
   * rejects stays in the map for ever, so every later read of that version is
   * handed the same settled rejection and never reaches the network again.
   * One refused request -- a blip, a proxy hiccup, a 503 from a server
   * shedding load it will not be shedding a second later -- and that version
   * of that file is unreadable in this tab until somebody reloads the page.
   *
   * The transport retries before it gives up, so arriving here means the
   * server was unreachable for several seconds. That is worth forgetting and
   * asking again, which is exactly what forgetting it allows.
   */
  const fetchOnce = async (entry: Metadata, version: Version) => {
    const already = arrivals.get(version);
    if (already) return already;
    const request = fetch(entry.id, version)
      .then((content) => {
        payloads.set(version, content);
        byEntry.set(entry.id, version);
        return content;
      })
      .finally(() => arrivals.delete(version));
    arrivals.set(version, request);
    return request;
  };

  const peek = (entry: Metadata) => lookUp(toKey(entry));

  return {
    peek,
    remember: (version, content) => {
      payloads.set(version, content);
    },
    forget: (entry) => {
      const version = byEntry.get(entry);
      if (version !== undefined) payloads.delete(version);
      byEntry.delete(entry);
    },
    read: async (entry) => {
      const inHand = peek(entry);
      if (inHand) return inHand;
      const version = toKey(entry);
      return version === undefined ? undefined : fetchOnce(entry, version);
    },
    prefetch: async (entry) => {
      if (peek(entry)) return;
      const version = toKey(entry);
      if (version !== undefined)
        await fetchOnce(entry, version).catch(() => undefined);
    },
  };
};

export const textOf = (content: Payload) =>
  content.kind === "text" ? content.text : asText(content.bytes);

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  forgetsFailures,
  forgetEntry,
  noVersionNoRead,
  prefetchSwallows,
  rememberWrite,
  sharesInFlight,
  stillCaches,
  textOfBinary,
} from "./content.harness";

declare namespace cache {
  /**
   * A version that failed to arrive is asked for again.
   *
   * THE WHOLE POINT. Keeping the rejected promise under its version made one
   * refused request permanent: every later read was handed the same failure
   * and never reached the network, so a file stayed unreadable in this tab
   * until somebody reloaded the page.
   */
  export type ForgetsFailures = Expect<
    Invoke<typeof forgetsFailures, []>,
    "=",
    { first: "Error: 503"; fetches: 2; second: { kind: "text"; text: "the file" } }
  >;

  /**
   * Many readers of one version still make one request: forgetting a failure
   * must not have cost the deduplication that stops a replayed backlog asking
   * for the same version once per caller.
   */
  export type SharesInFlight = Expect<
    Invoke<typeof sharesInFlight, []>,
    "=",
    { fetches: 1; allText: true }
  >;

  /** a version already in hand is answered without asking */
  export type StillCaches = Expect<
    Invoke<typeof stillCaches, []>,
    "=",
    { fetches: 1; inHand: { kind: "text"; text: "once" } }
  >;

  /**
   * What a write this client just queued put there, under the token it will
   * be recorded against, reads back before the server has heard of it --
   * the one thing an offline client cannot wait for.
   */
  export type RememberedWrite = Expect<
    Invoke<typeof rememberWrite, []>,
    "=",
    { fetches: 0; read: { kind: "text"; text: "typed offline" } }
  >;

  /** forgetting an entry drops what it held, so the next read asks again */
  export type ForgottenEntry = Expect<Invoke<typeof forgetEntry, []>, "=", { fetches: 2 }>;

  /** a prefetch is an optimization: a failure is swallowed, and a second one still asks */
  export type Prefetch = Expect<
    Invoke<typeof prefetchSwallows, []>,
    "=",
    { outcome: "quietly"; fetches: 2 }
  >;

  /** an entry with no content token -- a folder, a create with nothing in it -- has nothing to read */
  export type NoVersion = Expect<Invoke<typeof noVersionNoRead, []>, "=", { read: undefined; fetches: 0 }>;
}

declare namespace textOf {
  export type Text = Expect<Invoke<typeof textOf, [content: { kind: "text"; text: "hi" }]>, "=", "hi">;
  export type Binary = Expect<Invoke<typeof textOfBinary, [text: "bytes"]>, "=", "bytes">;
}
