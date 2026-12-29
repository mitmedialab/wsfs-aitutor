/** What is asked of the backend (`backend/routes/internal_documents.py`), which keeps each file's document and can't read it. */

/** One file's document: the file, and the version the document began at, which is its name. */
export type Room = { entry: string; name: string };

/** At `at` in the text, `remove` UTF-16 units go and then `insert` comes. */
export type Edit = { at: number; remove: number; insert: string };

/** What somebody wrote in the file from outside: the version it replaced, and the one it made. */
export type Write = { base: string; after: string };

/**
 * What waits for a document, oldest first: what a browser handed the backend
 * (`update`), and a write from outside that is the file's text and not yet in its
 * document. Each is listed every time until a store lets it go by its `key`,
 * which no two ever have, also not after the backend's database was put back
 * to an earlier day. Nothing here reads `id`, which only orders the list.
 */
export type Waiting = { key: string } & ({ kind: "update"; update: string } | ({ kind: "write" } & Write));

/**
 * `includes`: the newest version of the file that a document has which has all
 * that was ever stored of it and every update in `updates`. That is what the
 * file says, unless a write waits: then it is what the oldest of those replaced.
 */
export type Listed = { updates: Waiting[]; includes: string | null };

export type Stored = Listed & { state: string | null; seed: string | null; revision: number };

export type Store = {
  state: string;
  text: string;
  revision: number;
  /**
   * Nobody is typing: what the text says now is worth a version, if the file says
   * something else. That version is nobody's: no one screen said it.
   */
  quiet: boolean;
  /** The updates of `Waiting` that are in `state`, by their keys: exactly those are let go. */
  absorbed: string[];
  /** The one write of `Waiting` that `state` has, by its key: it is let go as this is stored. */
  wrote: string | null;
};

/**
 * Why somebody can't have a document, as their browser hears it:
 *  - `other-document`: the file has another one by now;
 *  - `not-text`: there is no such file, or it isn't text;
 *  - `not-allowed`: their token isn't good, or isn't any more;
 *  - `away`: the backend didn't answer. Ask again later.
 *
 * No `Error`: Hocuspocus logs those with where they came from, and most of these are ordinary.
 */
export class Refusal {
  readonly reason: "other-document" | "not-text" | "not-allowed" | "away";
  constructor(reason: Refusal["reason"]) {
    this.reason = reason;
  }
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const ROOM = new RegExp(`^(${UUID})-(${UUID})$`);

export const readRoom = (said: string): Room => {
  const [, entry, name] = ROOM.exec(said) ?? [];
  if (entry === undefined || name === undefined) throw new Refusal("not-text");
  return { entry, name };
};

/** Longer than a write waits for the lock on a busy workspace. */
const ANSWER_MS = 30_000;

export class Backend {
  readonly #url: string;
  readonly #secret: string;
  readonly #answerMs: number;
  /** When it last answered anything but that it is not there (502 to 504) or that it doesn't know this service (401). */
  answeredAt?: number;
  /** It didn't when it was last asked. */
  isAway = false;
  /** Its last answer was that it doesn't take this service's secret. */
  refuses = false;

  constructor(url: string, secret: string, answerMs = ANSWER_MS) {
    this.#url = url;
    this.#secret = secret;
    this.#answerMs = answerMs;
  }

  load({ entry, name }: Room): Promise<Stored> {
    return this.#ask("GET", `${entry}/${name}`);
  }

  /** Answers all that still waits once this is stored. */
  store({ entry, name }: Room, what: Store): Promise<Listed> {
    return this.#ask("PUT", `${entry}/${name}`, what);
  }

  /**
   * The documents this service is to look at, the one that has waited longest
   * first, and since when each has: something waits for them that nobody has
   * taken in, or their file says something else than they do.
   */
  waiting(): Promise<(Room & { since: string })[]> {
    return this.#ask("GET", "waiting");
  }

  /**
   * Where what a write changed (`base` to `after`) goes in `text`, which is what
   * the document says now: in order, not over each other. Nothing if the backend
   * can't read the write any more. It may be asked again.
   */
  async merge({ entry }: Room, what: { text: string } & Write): Promise<Edit[] | null> {
    const answer = await this.#ask<{ edits: Edit[] } | null>("POST", "merge", { entry, ...what }, "/internal");
    return answer === null ? null : answer.edits;
  }

  async #ask<T>(method: string, path: string, body?: unknown, under = "/internal/documents"): Promise<T> {
    const headers = { authorization: `Bearer ${this.#secret}`, "content-type": "application/json" };
    const answer = await fetch(`${this.#url}${under}/${path}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(this.#answerMs),
    }).catch((problem: unknown) => {
      console.error(`backend: ${method} ${path}: ${problem instanceof Error ? (problem.cause ?? problem.message) : problem}`);
      this.isAway = true;
      throw new Refusal("away");
    });
    this.refuses = answer.status === 401;
    // Not there, as a proxy says it while it restarts. A 500 is its own trouble with one question.
    this.isAway = [502, 503, 504].includes(answer.status) || this.refuses;
    if (!this.isAway) this.answeredAt = Date.now();
    if (answer.ok) return (await answer.json()) as T;
    await answer.body?.cancel();
    if (answer.status === 410 && under === "/internal") return null as T;
    if (answer.status === 409) throw new Refusal("other-document");
    if (answer.status === 404) throw new Refusal("not-text");
    console.error(`backend: ${method} ${path}: ${answer.status}`);
    throw new Refusal("away");
  }
}
