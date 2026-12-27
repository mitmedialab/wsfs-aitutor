/** What is asked of the backend (`backend/routes/internal_documents.py`), which keeps each file's document and can't read it. */

/** One file's document: the file, and the version the document began at, which is its name. */
export type Room = { entry: string; name: string };

/** What a browser handed the backend, in the order it came. */
export type Waiting = { id: number; update: string; user: string | null };

export type Stored = { state: string | null; seed: string | null; revision: number; updates: Waiting[] };

export type Store = {
  state: string;
  text: string;
  revision: number;
  /** Nobody is typing: what the text says now is worth a version, if the file says something else. */
  quiet: boolean;
  /** The last of `Waiting` that is in `state`. */
  absorbed: number | null;
  /** Who typed last. */
  user: string | null;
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

  constructor(url: string, secret: string) {
    this.#url = url;
    this.#secret = secret;
  }

  load({ entry, name }: Room): Promise<Stored> {
    return this.#ask("GET", `${entry}/${name}`);
  }

  /** Answers what has come in beyond `absorbed`. */
  store({ entry, name }: Room, what: Store): Promise<{ updates: Waiting[] }> {
    return this.#ask("PUT", `${entry}/${name}`, what);
  }

  /** The documents that browsers handed something in for, which nobody has taken in. */
  waiting(): Promise<Room[]> {
    return this.#ask("GET", "waiting");
  }

  async #ask<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers = { authorization: `Bearer ${this.#secret}`, "content-type": "application/json" };
    const answer = await fetch(`${this.#url}/internal/documents/${path}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(ANSWER_MS),
    }).catch((problem: unknown) => {
      console.error(`backend: ${method} ${path}: ${problem instanceof Error ? (problem.cause ?? problem.message) : problem}`);
      throw new Refusal("away");
    });
    if (answer.ok) return (await answer.json()) as T;
    await answer.body?.cancel();
    if (answer.status === 409) throw new Refusal("other-document");
    if (answer.status === 404) throw new Refusal("not-text");
    console.error(`backend: ${method} ${path}: ${answer.status}`);
    throw new Refusal("away");
  }
}
