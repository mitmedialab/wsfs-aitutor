/**
 * The wire, spoken.
 *
 * Nothing here decides anything. It is handed where the router is mounted and
 * how to authenticate, because both belong to whoever mounted it, and it
 * turns the generated shapes into requests.
 */
import { jitter, watchdog } from "./loop";
import type { Payload } from "./content";
import type {
  History,
  Id,
  Response,
  Snapshot,
  StreamEvent,
  SubmittedRequest,
  Transaction,
  Version,
  AnswerEvent,
  ToolAnswer,
  QueryReceipt,
  UserQuery,
  CardChoice,
  SentRead,
  Transcript,
  WatchedState,
} from "./contract";

/**
 * The headers that authenticate a request, asked for before every request.
 *
 * Called per request rather than once, so a token refreshed between two
 * requests is used by the second. See {@link Reauthorizer} for a token the
 * server refused.
 */
export type Authorizer = () => HeadersInit | Promise<HeadersInit>;

/**
 * Get a token that works, having just been told the last one did not.
 *
 * Optional, and what it is for is the case `Authorizer` cannot cover: a token
 * that looked live to the client and was refused anyway -- a clock adrift, a
 * signing key changed under a running server, a session ended somewhere else.
 * False means there is no getting one, and the refusal stands.
 */
export type Reauthorizer = () => Promise<boolean>;

const REFUSED_AUTH = 401;

/** What {@link Transport.follow} reports to, as the event stream is read. */
export type StreamListener = {
  /** Any traffic at all, heartbeats included -- what a watchdog is armed on. */
  alive: () => void;
  /** One event from the stream, in the order the server sent it. */
  event: (event: StreamEvent) => void;
  /**
   * Where one of the workspace's watched files stands (an `event: watched`):
   * told for each as the stream opens, and again each time the server checks
   * one. Not a change to a file, so never handed to `event`.
   */
  onWatchedState?: (state: WatchedState) => void;
  /**
   * The stream is over: refused, broken, or ended by the server. Called at
   * most once, and never after `close`.
   */
  onFailure: (reason: unknown) => void;
};

/** An open event stream. `close` ends it without calling `onFailure`. */
export type Subscription = { close: () => void };

/**
 * Every request the workspace client makes, scoped by workspace and
 * authorized alike. {@link http} is the one implementation that talks to a
 * server; a test hands `connect` a fake of its own.
 *
 * `submit` answers a refusal (409) as a rejected `Response` rather than
 * throwing. Any other failure, from any method, rejects.
 */
export type Transport = {
  /**
   * Replay the outbox and get the whole tree as the server holds it.
   *
   * The server applies what it has not seen and says which transactions it
   * applied or rejected. The snapshot's `token` is what {@link follow} opens
   * the event stream with, and it is good for one stream. Not retried here:
   * the sync loop retries it.
   */
  initialize: (workspace: Id, outbox: SubmittedRequest[]) => Promise<Snapshot>;
  /**
   * `keepalive` is for the last write of a session, made as the page is going
   * away. An ordinary fetch is canceled along with the document that made
   * it, so the work a person typed in the seconds before they closed the tab
   * never leaves the machine -- see `Workspace.rescue`. Bodies are capped at
   * 64KB across all in-flight keepalive requests, which is why it is the
   * exception and not the rule.
   */
  submit: (
    workspace: Id,
    request: SubmittedRequest,
    options?: { keepalive?: boolean },
  ) => Promise<Response>;
  /**
   * A file's content: as it stands, or at `version`.
   *
   * Bytes whose row is kept and whose blob is gone come back with
   * `missing: true` rather than as an error.
   */
  content: (workspace: Id, entry: Id, version?: Version) => Promise<Payload>;
  /**
   * Upload bytes under their sha256, before a write names them.
   *
   * Idempotent. Throws if the server refuses them (a hash that does not
   * match, say), so no write ever names bytes the server does not hold.
   */
  store: (
    workspace: Id,
    digest: string,
    bytes: Uint8Array,
    mime: string,
  ) => Promise<void>;
  /** Tell the server these drafts' work has since reached everybody else. */
  clearDrafts: (workspace: Id, transactions: Transaction[]) => Promise<void>;
  /**
   * Bytes that belong to the workspace without being a FILE in it: a picture
   * on a whiteboard, a figure the tutor drew. Stored like any blob (by hash,
   * once per deployment) and recorded as this workspace's, which is what lets
   * `fetchAsset` -- the ordinary blob read -- serve them back.
   */
  storeAsset: (
    workspace: Id,
    digest: string,
    bytes: Uint8Array,
    mime: string,
    purpose: string,
  ) => Promise<void>;
  /** Bytes stored with {@link storeAsset}, by their sha256. */
  fetchAsset: (workspace: Id, digest: string) => Promise<Blob>;
  /**
   * The collaboration room for one entry, as this host serves it.
   *
   * ON THE TRANSPORT, with everything else that talks to the server. These
   * were bare `fetch` calls to a path built by hand, which is how they went
   * on calling routes that had moved -- and, once found, how they went on
   * calling them without the caller's authorization. One door, one base URL,
   * one auth story.
   *
   * Makes the room exist and fills it if it has to. Resolves to the version
   * of the file the room now holds, or null for a file no room can hold
   * (bytes, or a deleted entry).
   */
  settleRoom: (workspace: Id, entry: Id) => Promise<Version | null>;

  /** `settleRoom` for somebody about to join: the server reads the room itself, and puts back what the service lost. */
  openRoom: (workspace: Id, entry: Id) => Promise<Version | null>;

  /**
   * Whether the room has all that its file says: the server reads it. False
   * while the browser that stored the file last has still to bring the room
   * what it stored; the server gives up on that one after a while.
   */
  isRoomWhole: (workspace: Id, entry: Id) => Promise<boolean>;
  /**
   * Ask the server to fill this entry's room in the background, so the first
   * open is quick. Resolves once the server has accepted the job, not once
   * the room is full.
   */
  warmRoom: (workspace: Id, entry: Id) => Promise<void>;
  /**
   * Tell the server a member of this room just wrote the file at `version`,
   * so other members settling afterwards find nothing to do.
   */
  reportRoomStore: (workspace: Id, entry: Id, version: Version) => Promise<void>;
  /**
   * Have the server put this client's own Yjs update into the room, for when
   * the server is reachable and the collaboration service is not. Safe to
   * send more than once: an update merges once however it arrives. `keepalive`
   * as for {@link submit}.
   */
  handOver: (
    workspace: Id,
    entry: Id,
    update: Uint8Array,
    options?: { keepalive?: boolean },
  ) => Promise<void>;
  /** What this file has said, newest first, as far back as `before`. */
  history: (
    workspace: Id,
    entry: Id,
    page: { before?: string; limit?: number },
  ) => Promise<History>;
  /**
   * Open the event stream with the token {@link initialize} handed back.
   *
   * Returns at once; what arrives is reported to `listener`. A stream that
   * ends for any reason is reported to `onFailure`, and the caller goes back
   * through `initialize` for a new token: a token is good for one stream.
   */
  follow: (workspace: Id, token: string, listener: StreamListener) => Subscription;
  /**
   * Put a question to the tutor, and be told where to hear the answer. Asking
   * the same one again (`message_id`) is told where to hear the same answer.
   */
  ask: (workspace: Id, query: UserQuery) => Promise<QueryReceipt>;
  /**
   * The answer, delta by delta, until it ends.
   *
   * An async iterator rather than a subscription, because unlike the event
   * stream this one ENDS, and a caller wants to await the end of it. Read with
   * `fetch` for the same reason the event stream is -- see `read` below -- and
   * for one more: `EventSource` reconnects on its own, and a reconnect here
   * would replay an answer somebody has already read.
   */
  hear: (workspace: Id, token: string) => AsyncIterable<AnswerEvent>;
  /** The browser's result for a tool the tutor asked it to use. */
  submitToolAnswer: (
    workspace: Id,
    token: string,
    call: string,
    answer: ToolAnswer,
  ) => Promise<void>;
  /** Stop the answer to `message`: whoever hears it hears it end, with what was said. */
  stopAnswer: (workspace: Id, message: Id) => Promise<void>;
  /** What the person did with a change the tutor offered: applied or dismissed. */
  submitCardChoice: (workspace: Id, cardChoice: CardChoice) => Promise<void>;
  /**
   * What one read that went with a question gave the tutor (`Turn.sent`),
   * made again at the snapshot the question was asked at: for the panel to
   * show exactly what the tutor was given.
   */
  readSent: (workspace: Id, message: Id, read: SentRead) => Promise<ToolAnswer>;
  /**
   * What one of the tutor's own reads gave it while answering `message`,
   * the call `call`: made again when it was kept by reference
   * (`backend/llms/tutor/kept.py`), as it was kept otherwise.
   */
  readTool: (workspace: Id, message: Id, call: string) => Promise<ToolAnswer>;
  /** This person's conversation here, newest first. */
  conversation: (
    workspace: Id,
    page: { before?: string; limit?: number },
  ) => Promise<Transcript>;
};

/**
 * What a request the server refused is thrown as.
 *
 * Its `message` is for whoever reads a log: the method, the path, the status.
 * `sentence` is the server's own, for the person, where it wrote one: a limit
 * on what the tutor may be asked (`backend/llms/tutor/limits.py`), the only
 * thing here that is answered 429. `isFinal`: the same request would be
 * refused again, where a server that was only busy may take it later.
 */
export class Refusal extends Error {
  readonly sentence: string | undefined;
  readonly isFinal: boolean;

  constructor(message: string, { sentence, isFinal = false }: { sentence?: string; isFinal?: boolean } = {}) {
    super(message);
    this.name = "Refusal";
    this.sentence = sentence;
    this.isFinal = isFinal;
  }
}

const CONFLICT = 409;
const TOO_MANY = 429;
/** The row is here but its bytes are gone -- see `blob_response` server side. */
const GONE = 410;
/** Bytes the server won't keep: a file too large, or a day's allowance used up. */
const TOO_LARGE = 413;
/** This page was opened before the rooms were made anew (`backend/utils/old_pages.py`). */
const OLD_PAGE = 412;

/** Bytes the server refused to keep. Its message is for the person whose they are. */
export class NotStored extends Error {}

const json = async <T>(response: Response_) => (await response.json()) as T;

/** The sentence of a refusal (`detail`), when it has one: a proxy's own page has none. */
const readSentence = async (response: Response_) => {
  const { detail } = await json<{ detail?: unknown }>(response).catch(() => ({ detail: undefined }));
  return typeof detail === "string" ? detail : undefined;
};

type Response_ = globalThis.Response;

/**
 * Statuses that mean "not now", as opposed to "not ever".
 *
 * 429 and 503 are a server declining work it could do -- the admission gate
 * in front of the connection pool answers 503 -- and 502/504 are a proxy
 * saying it never got an answer. 408 is a request that ran out of time.
 *
 * 500 IS DELIBERATELY ABSENT. It means the server broke, not that it is
 * busy, and the overwhelming majority of those are deterministic: sending the
 * same request twice more produces the same traceback twice more, three log
 * lines where one would have done, and no better outcome for anybody.
 */
const TRANSIENT = new Set([408, 425, 429, 502, 503, 504]);

/**
 * Methods safe to send again with no thought about what the first one did.
 *
 * A POST is not on this list and gets no retry unless its call site says so,
 * because most of the ones here happen to be replayable and one is not:
 * asking the tutor twice starts answering twice. Opting in per route is what
 * makes that a decision somebody made rather than one they inherited -- and a
 * route added later gets the safe behavior by not thinking about it.
 */
const REPLAYABLE_BY_METHOD = new Set(["GET", "HEAD", "PUT"]);

export type SendOptions = RequestInit & {
  /**
   * Whether sending this again can do no harm beyond the sending.
   *
   * Defaults to what the method implies. Set it on a POST whose effect is
   * named by something the CLIENT minted -- a transaction id, a content
   * hash, an update carrying its own identity -- because the server records
   * that unchanged and a second copy lands on the same thing as the first.
   */
  replayable?: boolean;
  /** A refusal the caller reads itself, handed back like a 409 rather than thrown. */
  readable?: number;
};

export type RetryPolicy = {
  /** Requests sent, including the first. */
  attempts: number;
  minDelayMs: number;
  maxDelayMs: number;
  /**
   * How long a save may take, retries included, before it is given up as a
   * failure. See `submit`.
   */
  submitTimeoutMs?: number;
  /**
   * The slowest upload a save is still given time for, in bytes a second.
   * A save bigger than `submitTimeoutMs` allows at this speed is given as
   * long as it needs at it. See `submitDeadline`.
   */
  slowestUploadBytesPerSecond?: number;
  /**
   * How long the stream of an answer may bring nothing, its heartbeats
   * included, before its connection is taken to be gone. The server sends one
   * every five seconds (`HEARTBEAT_SECONDS` in `backend/llms/tutor/routes.py`).
   */
  hearingWatchdogMs?: number;
};

/**
 * Deliberately shorter than `loop.ts`'s ladder. That backoff is for a stream
 * nobody is waiting on and can afford to reach thirty seconds. This one runs
 * inside a call somebody made -- a file being opened, a save going out -- so
 * the whole ladder has to fit inside the time a person will sit looking at a
 * spinner. Three retries at 250/500/1000ms is about a second and a half.
 */
export const RETRY_POLICY: RetryPolicy = {
  attempts: 4,
  minDelayMs: 250,
  maxDelayMs: 4_000,
  submitTimeoutMs: 30_000,
  slowestUploadBytesPerSecond: 16_000,
  hearingWatchdogMs: 15_000,
};

/**
 * How long one save is given: `submitTimeoutMs`, or the time its body takes
 * to send at the slowest upload still provided for, whichever is longer.
 *
 * THE LIMIT IS FOR A SERVER THAT NEVER ANSWERS, not for a body that takes a
 * while to leave. A fixed limit cannot tell those apart, and gets the second
 * wrong for ever: every retry is cut off at the same point, so a 5MB file on
 * a slow uplink never arrives at all -- where with no limit it took a few
 * minutes. Every ordinary save is far under the limit at any speed, and gets
 * exactly `submitTimeoutMs`.
 */
export const submitDeadline = (bytes: number, retryPolicy: RetryPolicy) =>
  retryPolicy.submitTimeoutMs === undefined
    ? undefined
    : Math.max(
        retryPolicy.submitTimeoutMs,
        retryPolicy.slowestUploadBytesPerSecond
          ? Math.ceil((bytes * 1_000) / retryPolicy.slowestUploadBytesPerSecond)
          : 0,
      );

/**
 * A signal that aborts after `ms`, as `AbortSignal.timeout` does -- which
 * Safari has only from 16 and Chrome from 103. Without it every save threw
 * before leaving, and was retried for ever, on browsers that ran everything
 * else here. Same reason, so a caller cannot tell which one it got.
 */
export const timeoutSignal = (ms: number): AbortSignal => {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(
    () => controller.abort(new DOMException("signal timed out", "TimeoutError")),
    ms,
  );
  return controller.signal;
};

/**
 * Said at the call sites that mean it, so the reason is next to the request
 * rather than in a table somewhere else.
 */
const REPLAYABLE = { replayable: true } as const;

const sleep = (ms: number) => new Promise<void>((wake) => setTimeout(wake, ms));

/**
 * About how many bytes a request is on the wire: its JSON's length. Text is
 * counted a character a byte, which undercounts what is not ASCII by at most
 * a factor of three -- inside the margin `slowestUploadBytesPerSecond` is.
 * Only a write carrying a whole file's text is long enough for this to matter.
 */
const sizeOf = (request: unknown) => JSON.stringify(request).length;

const isAborted = (signal?: AbortSignal | null) => signal?.aborted === true;

/**
 * How long the server asked to be left alone, if it said.
 *
 * Both spellings the header allows: seconds, and an HTTP date. A server that
 * has bothered to say knows more about when it will be ready than any local
 * guess does, so this wins over the backoff whenever it is longer.
 */
const readRetryAfter = (response: Response_ | undefined) => {
  const header = response?.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const when = Date.parse(header);
  return Number.isNaN(when) ? undefined : Math.max(0, when - Date.now());
};

const readPayload = async (response: Response_): Promise<Payload> => {
  const mime =
    response.headers.get("content-type") ?? "application/octet-stream";
  if (!mime.startsWith("application/json")) {
    return {
      kind: "binary",
      bytes: new Uint8Array(await response.arrayBuffer()),
      mime,
      // 410: the store no longer has these bytes, and the body is empty.
      missing: response.status === GONE,
    };
  }
  const body = (await response.json()) as { content: string };
  return { kind: "text", text: body.content };
};

/**
 * SSE read with `fetch` rather than `EventSource`, for two reasons.
 *
 * `EventSource` reconnects on its own, and it reconnects to the same URL --
 * which carries a token that was spent the first time. Every reconnection has
 * to go back through Initialize for a fresh one.
 *
 * And `EventSource` drops comment lines, so the heartbeats are invisible to
 * it. A watchdog armed on messages alone cannot tell a quiet workspace from a
 * proxy quietly eating the stream, which is the exact failure it is for.
 *
 * A message without an `event:` line is a change to a file. One named
 * `watched` is where a watched file stands; any other name is one this
 * client doesn't know, and is skipped.
 */
const read = async (body: ReadableStream<Uint8Array>, listener: StreamListener) => {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let pending = "";
  /** The `event:` of the message being read, until the blank line that ends it. */
  let eventName: string | undefined;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    listener.alive();
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "") eventName = undefined;
      else if (line.startsWith("event: ")) eventName = line.slice("event: ".length);
      else if (!line.startsWith("data: ")) continue;
      else if (eventName === undefined) listener.event(JSON.parse(line.slice("data: ".length)) as StreamEvent);
      else if (eventName === "watched_state") listener.onWatchedState?.(JSON.parse(line.slice("data: ".length)) as WatchedState);
    }
  }
};

/**
 * What `body` brings, until it ends or whoever reads it stops, and then the
 * connection is given back. Throws once it has brought nothing for `silentMs`:
 * a proxy that goes on holding the connection to a server that died, or a
 * network that is gone, looks like a tutor that is thinking, for ever.
 */
const readWhileAlive = async function* (body: ReadableStream<Uint8Array>, silentMs = RETRY_POLICY.hearingWatchdogMs!) {
  const reader = body.getReader();
  const guard = watchdog(silentMs);
  const silence = guard.expiry.then((): never => {
    throw new Error("The connection to the tutor was lost.");
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), silence]);
      if (done) return;
      guard.reset();
      yield value;
    }
  } finally {
    guard.stop();
    void reader.cancel().catch(() => undefined);
  }
};

/**
 * The {@link Transport} that talks to a wsfs router over HTTP.
 *
 * @param base Where the router is mounted. A trailing slash is ignored.
 * @param authorize Headers for each request.
 * @param reauthorize Called once when a request is refused with 401; true
 *   means try again with whatever `authorize` now returns.
 * @param retryPolicy How transient failures (no answer, 408/425/429/502/503/504)
 *   are retried. Only GET, HEAD, PUT and the POSTs marked replayable are
 *   retried; 500 never is.
 * @param onOldPage Called when a request is refused because this page was
 *   opened under an earlier generation of rooms (412): nothing it asks will
 *   be done, so it should be opened again.
 *
 * @example
 * const transport = http(API_BASE + "/wsfs", authorizedHeaders, reauthorize);
 */
export const http = (
  base: string,
  authorize: Authorizer,
  reauthorize?: Reauthorizer,
  retryPolicy: RetryPolicy = RETRY_POLICY,
  onOldPage?: () => void,
): Transport => {
  const at = (path: string) => `${base.replace(/\/$/, "")}${path}`;
  const workspaces = (workspace: Id) => `/workspaces/${workspace}`;

  const once = async (path: string, init: RequestInit) =>
    fetch(at(path), {
      ...init,
      headers: { ...(await authorize()), ...(init.headers ?? {}) },
    });

  /**
   * A request, sent again if it was refused for its token or met a server
   * that was not ready for it.
   *
   * TWO RESENDS, FOR TWO DIFFERENT REASONS, and they compose rather than
   * share a budget.
   *
   * A 401 is resent once, whatever the method. That is safe for anything: a
   * request refused for its token was refused BEFORE it did anything, so the
   * second cannot repeat an effect the first had. Without it, a client whose
   * session had quietly lapsed spent its loop presenting the same dead token
   * until somebody reloaded the page.
   *
   * A transient failure -- no answer at all, or one of `TRANSIENT` -- is
   * resent up to `RETRY_POLICY.attempts`, backing off and JITTERED, and only if
   * the request is replayable. The jitter is the point rather than a detail:
   * a server sheds load when many clients want it at once, so a fixed delay
   * would gather exactly those clients into a second wave the same size as
   * the first. Spreading them is what turns shedding into recovery instead of
   * into a slower oscillation.
   *
   * A response that is merely a refusal the CALLER should see -- a 409, a
   * 403, a 404 -- is not a failure of the request and is handed back or
   * thrown immediately. Retrying those would only delay the answer.
   */
  const send = async (path: string, { replayable, readable, ...init }: SendOptions = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    const mayReplay = replayable ?? REPLAYABLE_BY_METHOD.has(method);
    const createRefusal = (how: { sentence?: string; isFinal?: boolean } = {}) =>
      new Refusal(`${method} ${path}: ${status ?? "no answer"}`, how);

    let hasReauthorized = false;
    let attempts = 0;
    let status: number | undefined;

    for (;;) {
      let response: Response_ | undefined;
      let failure: unknown;
      try {
        response = await once(path, init);
        status = response.status;
      } catch (reason) {
        // An abort is the caller changing its mind, not the server failing.
        if (isAborted(init.signal)) throw reason;
        failure = reason;
        status = undefined;
      }

      if (response?.status === REFUSED_AUTH && !hasReauthorized) {
        hasReauthorized = true;
        if (await reauthorize?.()) continue; // outside the retry budget
      }
      if (response && (response.ok || [CONFLICT, GONE, readable].includes(response.status))) {
        return response;
      }
      if (response?.status === OLD_PAGE) onOldPage?.();
      if (response && !TRANSIENT.has(response.status)) throw createRefusal({ isFinal: true });

      const sentence = response?.status === TOO_MANY ? await readSentence(response) : undefined;
      // Nothing else will read this body. Canceling it hands the connection back
      // now rather than whenever the collector gets to it, which matters
      // most in exactly the case that produced it: a server short of them.
      void response?.body?.cancel().catch(() => undefined);

      attempts += 1;
      // A server that said why to a person was not merely busy, and will say it again.
      if (!mayReplay || sentence !== undefined || attempts >= retryPolicy.attempts || isAborted(init.signal)) {
        throw response ? createRefusal({ sentence }) : failure;
      }

      const backoff = Math.min(
        retryPolicy.minDelayMs * 2 ** (attempts - 1),
        retryPolicy.maxDelayMs,
      );
      /**
       * The server's number is a FLOOR, and the jitter goes above it.
       *
       * Jittering the way the backoff is jittered would return 50-100% of it,
       * so `Retry-After: 2` would be honored by coming back after one second
       * -- which is not honoring it, and the gate that sent it is still
       * draining. Spreading is still wanted, so it is added rather than
       * multiplied: the wait is never shorter than asked and never identical
       * across clients.
       */
      const requestedDelay = readRetryAfter(response);
      await sleep(
        requestedDelay === undefined
          ? jitter(backoff)
          : requestedDelay + Math.random() * Math.min(requestedDelay, retryPolicy.maxDelayMs),
      );
      if (isAborted(init.signal)) throw response ? createRefusal() : failure;
    }
  };

  const post = (path: string, body: unknown, init: SendOptions = {}) =>
    send(path, {
      ...init,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  /**
   * Bytes PUT at `path`. A refusal is THROWN, so the write that would name
   * these bytes is never made. `send` hands a 409 back to be read, and this
   * used to read nothing: a hash mismatch resolved as though stored, and the
   * write went on to name bytes the server had refused -- a file whose content
   * is gone the moment anybody reads it.
   *
   * What a 413 says is a sentence for the person, and is the message as it is.
   */
  const putBytes = async (path: string, bytes: Uint8Array, mime: string) => {
    const response = await send(path, {
      method: "PUT",
      headers: {
        "content-type": mime,
        "content-length": String(bytes.byteLength),
      },
      body: bytes as BodyInit,
      readable: TOO_LARGE,
    });
    if (response.ok) return;
    const body = (await response.json().catch(() => undefined)) as { reason?: string } | undefined;
    if (response.status === TOO_LARGE) throw new NotStored(body?.reason ?? "It is too large.");
    throw new Error(`blob: ${response.status}${body?.reason ? ` (${body.reason})` : ""}`);
  };

  return {
    initialize: async (workspace, outbox) =>
      json<Snapshot>(
        /**
         * NOT replayable, though it plainly is: `loop.ts` already re-enters
         * Initialize on every failure, backing off 500ms to 30s and resetting
         * only once a stream is established. Retrying here as well would send
         * four Initializes per loop cycle instead of one -- quadrupling
         * demand in the window a shedding server least wants it, and putting
         * the outbox on the wire four times to learn the same thing.
         *
         * The stream is left out of `send` entirely for the same reason.
         */
        await post(`${workspaces(workspace)}/initialize`, { outbox }),
      ),

    /**
     * BOUNDED IN TIME. A save that is never answered used to wait for ever,
     * and its file's whole chain with it -- the pump sends one write per file
     * at a time, so nothing behind it moved, not even after a reconnect. Given
     * up after `submitTimeoutMs`, it is a failure like any other, and the pump
     * tries it again. Sending it twice is safe: the server records a
     * transaction once.
     */
    submit: async (workspace, request, { keepalive = false } = {}) => {
      const deadline = submitDeadline(sizeOf(request), retryPolicy);
      return json<Response>(
        await post(`${workspaces(workspace)}/transactions`, request, {
          ...REPLAYABLE,
          keepalive,
          ...(deadline === undefined ? {} : { signal: timeoutSignal(deadline) }),
        }),
      );
    },

    clearDrafts: async (workspace, transactions) => {
      await post(
        `${workspaces(workspace)}/drafts/cleared`,
        { transactions },
        REPLAYABLE,
      );
    },

    settleRoom: async (workspace, entry) =>
      (
        await json<{ base: Version | null }>(
          await post(`${workspaces(workspace)}/rooms/${entry}`, {}, REPLAYABLE),
        )
      ).base,

    openRoom: async (workspace, entry) =>
      (
        await json<{ base: Version | null }>(
          await post(`${workspaces(workspace)}/rooms/${entry}/open`, {}, REPLAYABLE),
        )
      ).base,

    isRoomWhole: async (workspace, entry) =>
      (
        await json<{ whole: boolean }>(
          await post(`${workspaces(workspace)}/rooms/${entry}/whole`, {}, REPLAYABLE),
        )
      ).whole,

    warmRoom: async (workspace, entry) => {
      await post(`${workspaces(workspace)}/rooms/${entry}/warm`, {}, REPLAYABLE);
    },

    reportRoomStore: async (workspace, entry, version) => {
      await post(
        `${workspaces(workspace)}/rooms/${entry}/stored`,
        { version },
        REPLAYABLE,
      );
    },

    handOver: async (workspace, entry, update, { keepalive = false } = {}) => {
      await send(`${workspaces(workspace)}/rooms/${entry}/updates`, {
        ...REPLAYABLE,
        keepalive,
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: update as BodyInit,
      });
    },

    /**
     * REPLAYABLE, because the question carries its own id: the server has it
     * or does not, and one it has is answered with the answer it has. Nobody
     * is asked twice, and nobody pays twice.
     */
    ask: async (workspace, query) =>
      json<QueryReceipt>(await post(`${workspaces(workspace)}/chat`, query, REPLAYABLE)),

    hear: async function* (workspace, token) {
      const response = await send(
        `${workspaces(workspace)}/chat/stream?token=${encodeURIComponent(token)}`,
      );
      if (response.body === null) return;
      const decoder = new TextDecoder();
      let pending = "";
      for await (const value of readWhileAlive(response.body, retryPolicy.hearingWatchdogMs)) {
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const event = JSON.parse(line.slice("data: ".length)) as AnswerEvent;
          yield event;
          /**
           * Read no further once it has ended. Nothing follows it, and
           * holding the body open would hold a connection for nothing.
           */
          if (event.type === "end") return;
        }
      }
    },

    conversation: async (workspace, { before, limit }) => {
      const query = new URLSearchParams();
      if (before !== undefined) query.set("before", before);
      if (limit !== undefined) query.set("limit", String(limit));
      return json<Transcript>(
        await send(`${workspaces(workspace)}/chat?${query.toString()}`),
      );
    },

    history: async (workspace, entry, { before, limit }) => {
      const query = new URLSearchParams();
      if (before !== undefined) query.set("before", before);
      if (limit !== undefined) query.set("limit", String(limit));
      return json<History>(
        await send(
          `${workspaces(workspace)}/entries/${entry}/history?${query.toString()}`,
        ),
      );
    },

    content: async (workspace, entry, version) => {
      const query = version === undefined ? "" : `?content=${version}`;
      return readPayload(
        await send(`${workspaces(workspace)}/entries/${entry}/content${query}`),
      );
    },

    store: (workspace, digest, bytes, mime) =>
      putBytes(`${workspaces(workspace)}/blobs/${digest}`, bytes, mime),

    submitToolAnswer: async (workspace, token, call, answer) => {
      await post(
        `${workspaces(workspace)}/chat/tools?token=${encodeURIComponent(token)}&call=${encodeURIComponent(call)}`,
        answer,
      );
    },

    stopAnswer: async (workspace, message) => {
      await post(`${workspaces(workspace)}/chat/${message}/stop`, {}, REPLAYABLE);
    },

    /**
     * REPLAYABLE, unlike the tool's answer above: the server keeps one choice
     * per card and answers the same one again the same way, so a resend can
     * only say what was already said.
     */
    submitCardChoice: async (workspace, cardChoice) => {
      await post(`${workspaces(workspace)}/chat/choices`, cardChoice, { replayable: true });
    },

    readTool: async (workspace, message, call) =>
      json<ToolAnswer>(await send(`${workspaces(workspace)}/chat/${message}/tools/${encodeURIComponent(call)}`)),

    readSent: async (workspace, message, { entry, execution, picture }) => {
      const query = new URLSearchParams({ entry });
      if (execution) query.set("execution", execution);
      if (picture) query.set("picture", "true");
      return json<ToolAnswer>(
        await send(`${workspaces(workspace)}/chat/${message}/sent?${query.toString()}`),
      );
    },

    storeAsset: (workspace, digest, bytes, mime, purpose) =>
      putBytes(
        `${workspaces(workspace)}/assets/${digest}?purpose=${encodeURIComponent(purpose)}`,
        bytes,
        mime,
      ),

    fetchAsset: async (workspace, digest) => {
      const response = await send(`${workspaces(workspace)}/blobs/${digest}`);
      if (!response.ok) throw new Error(`asset: ${response.status}`);
      return response.blob();
    },

    follow: (workspace, token, listener) => {
      const controller = new AbortController();
      void (async () => {
        try {
          const stream = `${workspaces(workspace)}/stream?token=${token}`;
          const openStream = () =>
            once(stream, { signal: controller.signal });
          /**
           * The stream is not sent through `send`: a 401 here is not retried
           * in place, because the token in the URL was minted by an
           * Initialize that has already happened. Re-authorizing is still
           * worth doing -- the loop comes round to Initialize in a moment,
           * and it should find a live token when it gets there.
           */
          let response = await openStream();
          if (response.status === REFUSED_AUTH && (await reauthorize?.())) {
            response = await openStream();
          }
          if (!response.ok || response.body === null) {
            throw new Error(`stream: ${response.status}`);
          }
          listener.alive();
          await read(response.body, listener);
          listener.onFailure(new Error("stream ended"));
        } catch (reason) {
          if (!controller.signal.aborted) listener.onFailure(reason);
        }
      })();
      return { close: () => controller.abort() };
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type {
  Expect,
  Invoke,
  Table,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  answerWith,
  askUntilHeard,
  sendAuthorized,
  binaryContent,
  followStream,
  hearAnswer,
  hearSilence,
  initializeOnce,
  lapsedTokenThenBusy,
  onTheWire,
  readRefusal,
  refusalsAreAnswers,
  runRetries,
  retryAfterIsAFloor,
  submitOne,
  submitNeverAnswered,
  submitWithoutAbortSignalTimeout,
  measureSubmitDeadline,
} from "./transport.harness";

declare namespace http {
  /**
   * An ordinary write is an ordinary request: absent or false, the normal
   * path must not spend the 64KB budget the browser shares between every
   * keepalive request on the page.
   */
  export type SubmitPlain = Expect<
    Invoke<typeof submitOne, [keepalive: false]>,
    "=",
    { requests: 1; path: "/wsfs/workspaces/WS-1/transactions"; keepalive: false; carries: true }
  >;

  /**
   * A rescue write is made to outlive the document. Without it the last
   * write of a session is canceled along with the page that made it, which
   * is how typing into a new file and reloading ended with an empty file and
   * no version to recover.
   */
  export type SubmitKeepalive = Expect<
    Invoke<typeof submitOne, [keepalive: true]>,
    "=",
    { requests: 1; path: "/wsfs/workspaces/WS-1/transactions"; keepalive: true; carries: true }
  >;

  export type Retries = Table<
    typeof runRetries,
    [
      /**
       * A read the server was too busy for is asked again. The admission gate
       * answers 503 while it drains; a client that gave up on the first would
       * show an empty file for a server that was busy for a quarter of a second.
       */
      [args: [name: "busy, busy, fine"], expected: { requests: 3; outcome: "text" }],
      /**
       * Asking again has a limit: four, not for ever. A server that is down
       * stays down, and a client that never stops asking is the load that
       * keeps it that way.
       */
      [args: [name: "busy for ever"], expected: { requests: 4; outcome: "thrown" }],
      /**
       * A request that never reached a server is asked again: a dropped
       * connection is not an answer, and a tab that woke on a train should not
       * need a reload to read its own file.
       */
      [args: [name: "unreachable, unreachable, fine"], expected: { requests: 3; outcome: "text" }],
      /**
       * A write whose id the client minted is sent again: the transaction id
       * came from here and the server records it unchanged, so the second copy
       * lands on the same write as the first.
       */
      [args: [name: "submit: busy, fine"], expected: { requests: 2; outcome: "answered" }],
    ]
  >;

  /**
   * A question to the tutor is sent again when it got no answer, or the
   * server was busy: every time with the id it had the first time, by which
   * the server knows it and gives the one answer it has.
   */
  export type AskAgain = Expect<
    Invoke<typeof askUntilHeard, []>,
    "=",
    { requests: 3; ids: ["M-1", "M-1", "M-1"]; token: "K" }
  >;

  /**
   * A question over a limit is refused with the server's sentence for the
   * person, at once: asking again would be told the same. A page some proxy
   * answered with has no sentence, and is only a server not ready.
   */
  export type RefusedAsk = Table<
    typeof readRefusal,
    [
      [args: [body: '{"detail":"Ask again in 10 minutes."}'], expected: { requests: 1; sentence: "Ask again in 10 minutes." }],
      [args: [body: "<html>Too many requests</html>"], expected: { requests: 4; sentence: null }],
    ]
  >;

  /**
   * An answer the caller asked for is not second-guessed. A refusal is an
   * answer; only "not now" is worth asking twice, and a 500 is the server
   * broken rather than the server busy. A 409 is handed back to the caller,
   * the rest thrown.
   */
  export type Refusals = Table<
    typeof refusalsAreAnswers,
    [
      [args: [status: 409], expected: { requests: 1; hasThrown: false }],
      [args: [status: 403], expected: { requests: 1; hasThrown: true }],
      [args: [status: 404], expected: { requests: 1; hasThrown: true }],
      [args: [status: 500], expected: { requests: 1; hasThrown: true }],
    ]
  >;

  /**
   * A lapsed token is refreshed without spending the retry budget: three
   * requests -- the refused one, the one after re-authorizing, and the retry
   * of the 503. The re-auth must not eat an attempt the busy server still
   * needs.
   */
  export type LapsedTokenThenBusy = Expect<
    Invoke<typeof lapsedTokenThenBusy, []>,
    "=",
    { refreshes: 1; requests: 3 }
  >;

  /**
   * The server saying how long to wait is waited out. A FLOOR, not a
   * suggestion: the backoff would have been 1ms, and jittering the server's
   * number the way the backoff is jittered would have come back after half of
   * it -- while the gate that sent it was still draining. Never less than
   * asked; spread out above it.
   */
  export type RetryAfterIsAFloor = Expect<
    Invoke<typeof retryAfterIsAFloor, []>,
    "=",
    { requests: 2; atLeastASecond: true; underTwoAndAHalf: true }
  >;

  /**
   * Initialize is not retried here, because the loop already retries it:
   * `loop.ts` re-enters Initialize on every failure with its own 500ms to 30s
   * ladder, and retrying here too would put four Initializes -- four copies of
   * the whole outbox -- on the wire per loop cycle, in the window a shedding
   * server can least afford them.
   */
  export type InitializeOnce = Expect<
    Invoke<typeof initializeOnce, []>,
    "=",
    { requests: 1; outcome: "thrown" }
  >;

  /** what is not JSON is bytes, and a 410 is bytes the store no longer has */
  export type Binary = Table<
    typeof binaryContent,
    [
      [args: [status: 200], expected: { kind: "binary"; mime: "image/png"; length: 3; missing: false }],
      [args: [status: 410], expected: { kind: "binary"; mime: "image/png"; length: 0; missing: true }],
    ]
  >;

  /** the caller's authorization goes on every request, under its own headers */
  export type Authorization = Expect<
    Invoke<typeof sendAuthorized, []>,
    "=",
    { authorization: "Bearer T"; "content-type": "application/json" }
  >;

  /**
   * The event stream, read with `fetch`: the stream opening, and every chunk
   * after it -- heartbeat comments included -- is life for the watchdog (one
   * plus seven here), every unnamed `data:` line is an event, one under
   * `event: watched` is where a watched file stands and never an event, one
   * under a name this client doesn't know is skipped, lines split across
   * chunks are put back together, and the end of the stream is a failure
   * the loop re-enters on.
   */
  export type Follow = Expect<
    Invoke<typeof followStream, []>,
    "=",
    { alive: 8; events: ["E-1", "E-2", "E-3"]; watchedNames: ["settings.json"]; failure: "stream ended" }
  >;

  /** the tutor's answer, delta by delta, read no further once it has ended */
  export type Hear = Expect<Invoke<typeof hearAnswer, []>, "=", ["delta", "end"]>;

  /**
   * A stream that brings nothing at all is given up, and the connection with
   * it. One that only says it is there, while the tutor thinks, is not.
   */
  export type HearNothing = Expect<
    Invoke<typeof hearSilence, []>,
    "=",
    { thinking: ["delta", "end"]; silent: ["delta", "given back", "The connection to the tutor was lost."] }
  >;

  // ── every endpoint, on the wire ────────────────────────────────────────────
  //
  // Each row is one call as the server's route reads it (`backend/wsfs/main.py`,
  // `backend/llms/tutor/routes.py`): the method, the URL under the base the
  // router is mounted at, every header -- the caller's `Bearer T` on all of
  // them -- and the body, JSON read back or bytes by their numbers.

  /** a JSON POST, answered by the route that takes a JSON body */
  type Json<Url extends string, Body, Keepalive extends boolean = false> = {
    requests: 1;
    method: "POST";
    url: Url;
    headers: { authorization: "Bearer T"; "content-type": "application/json" };
    body: Body;
    keepalive: Keepalive;
  };

  /** a GET, which carries nothing but who is asking */
  type GetRequest<Url extends string> = {
    requests: 1;
    method: "GET";
    url: Url;
    headers: { authorization: "Bearer T" };
    body: null;
    keepalive: false;
  };

  export type Wire = Table<
    typeof onTheWire,
    [
      /**
       * Initialize carries the outbox under `outbox`, the one field
       * `InitializeRequest` has: what this client still holds unanswered is
       * replayed in that order before the snapshot is taken.
       */
      [args: [call: "initialize"], expected: Json<"/wsfs/workspaces/WS-1/initialize", { outbox: [] }>],
      /**
       * Content with no version asks for the newest: the route reads a missing
       * `content` as "whatever the entry says now", and a client opening a
       * file it has no token for yet has nothing else to ask with.
       */
      [args: [call: "content"], expected: GetRequest<"/wsfs/workspaces/WS-1/entries/E-1/content">],
      /**
       * Content at a version names it as `content`, the query parameter the
       * route reads -- not `version`, which the route would ignore and answer
       * with the newest instead.
       */
      [args: [call: "content at a version"], expected: GetRequest<"/wsfs/workspaces/WS-1/entries/E-1/content?content=V-1">],
      /**
       * History is paged by `before`, encoded, and `limit`; the server clamps
       * the limit to 1-100 and pages by time rather than offset so that rows
       * arriving while somebody reads are neither shown twice nor skipped.
       */
      [
        args: [call: "history"],
        expected: GetRequest<"/wsfs/workspaces/WS-1/entries/E-1/history?before=2026-01-01T00%3A00%3A00Z&limit=5">,
      ],
      /**
       * History with nothing to page by leaves both off and lets the server's
       * defaults stand. The trailing `?` is harmless to the route and is what
       * the code sends.
       */
      [args: [call: "history, unbounded"], expected: GetRequest<"/wsfs/workspaces/WS-1/entries/E-1/history?">],
      /** The conversation is paged the same way, at `/chat` read with a GET. */
      [args: [call: "conversation"], expected: GetRequest<"/wsfs/workspaces/WS-1/chat?before=2026-01-01T00%3A00%3A00Z&limit=5">],
      /** ...and with nothing to page by, the same trailing `?`. */
      [args: [call: "conversation, unbounded"], expected: GetRequest<"/wsfs/workspaces/WS-1/chat?">],
      /** What went with a question is read again with a GET under it, by entry, and by run or picture when one went. */
      [args: [call: "readSent"], expected: GetRequest<"/wsfs/workspaces/WS-1/chat/M-1/sent?entry=E-1&execution=X-1">],
      [args: [call: "readSent, a picture"], expected: GetRequest<"/wsfs/workspaces/WS-1/chat/M-1/sent?entry=E-1&picture=true">],
      /** One of the tutor's reads is read again under its answer, by call id, encoded: the id is the model's. */
      [args: [call: "readTool"], expected: GetRequest<"/wsfs/workspaces/WS-1/chat/M-1/tools/read_file%3A0">],
      /**
       * Bytes are PUT at their hash, with their mime and their length. The
       * length is not decoration: the route refuses a body that does not
       * declare one (413), because without it the only way to learn the size
       * is to buffer the very thing the limit exists to stop.
       */
      [
        args: [call: "store"],
        expected: {
          requests: 1;
          method: "PUT";
          url: "/wsfs/workspaces/WS-1/blobs/D-1";
          headers: { authorization: "Bearer T"; "content-type": "image/png"; "content-length": "3" };
          body: [1, 2, 3];
          keepalive: false;
        },
      ],
      /**
       * An asset is PUT the same way at `/assets/`, its purpose in the query
       * and encoded -- the route keeps 32 characters of it and records the mime
       * from `content-type`, so both have to arrive as said.
       */
      [
        args: [call: "storeAsset"],
        expected: {
          requests: 1;
          method: "PUT";
          url: "/wsfs/workspaces/WS-1/assets/D-1?purpose=tutor%20figure";
          headers: { authorization: "Bearer T"; "content-type": "image/png"; "content-length": "3" };
          body: [1, 2, 3];
          keepalive: false;
        },
      ],
      /**
       * An asset is read back at `/blobs/`, the ordinary blob read: there is
       * no `/assets/` GET, and the route serves it because storing it recorded
       * it as this workspace's.
       */
      [args: [call: "fetchAsset"], expected: GetRequest<"/wsfs/workspaces/WS-1/blobs/D-1">],
      /** Cleared drafts are named by transaction, under `transactions`, as `ClearedDrafts` reads them. */
      [args: [call: "clearDrafts"], expected: Json<"/wsfs/workspaces/WS-1/drafts/cleared", { transactions: ["TX-1"] }>],
      /**
       * Settling a room is a POST with an empty JSON body: the route takes
       * nothing but the path, and the body is only there because `post`
       * always sends one.
       */
      [args: [call: "settleRoom"], expected: Json<"/wsfs/workspaces/WS-1/rooms/E-1", {}>],
      /** Opening is the same, at `/open`, and so are asking whether it is whole, at `/whole`, and warming, at `/warm`. */
      [args: [call: "openRoom"], expected: Json<"/wsfs/workspaces/WS-1/rooms/E-1/open", {}>],
      [args: [call: "isRoomWhole"], expected: Json<"/wsfs/workspaces/WS-1/rooms/E-1/whole", {}>],
      [args: [call: "warmRoom"], expected: Json<"/wsfs/workspaces/WS-1/rooms/E-1/warm", {}>],
      /** Telling the host where a room's file now stands is `{ version }`, as `StoredVersion` reads it. */
      [args: [call: "reportRoomStore"], expected: Json<"/wsfs/workspaces/WS-1/rooms/E-1/stored", { version: "V-1" }>],
      /**
       * A document update is handed over as raw bytes, not JSON: the route
       * forwards the body to the collaboration server uninterpreted. No
       * `content-length` is set here, unlike `store` -- the browser declares
       * it for a byte body, and the route refuses one that arrives without.
       */
      [
        args: [call: "handOver"],
        expected: {
          requests: 1;
          method: "POST";
          url: "/wsfs/workspaces/WS-1/rooms/E-1/updates";
          headers: { authorization: "Bearer T"; "Content-Type": "application/octet-stream" };
          body: [7, 8, 9];
          keepalive: false;
        },
      ],
      /** A question is the `UserQuery` it was given, verbatim, at `/chat`. */
      [args: [call: "ask"], expected: Json<"/wsfs/workspaces/WS-1/chat", { message_id: "M-1"; text: "why?" }>],
      /** The answer is heard with a GET at `/chat/stream`, the token in the query. */
      [args: [call: "hear"], expected: GetRequest<"/wsfs/workspaces/WS-1/chat/stream?token=TOKEN">],
      /**
       * A tool's answer names its generation and its call in the query,
       * BOTH ENCODED -- the token is the server's and the call id the model's,
       * and neither is promised to be URL-safe -- with the answer as the body.
       */
      [
        args: [call: "submitToolAnswer"],
        expected: Json<"/wsfs/workspaces/WS-1/chat/tools?token=T%2F1%20%26&call=C-1", { ok: true; text: "ran" }>,
      ],
      /** An answer is stopped by the question it is to. */
      [args: [call: "stopAnswer"], expected: Json<"/wsfs/workspaces/WS-1/chat/M-1/stop", {}>],
      /** What the person did with an offered change is its `CardChoice`, verbatim, at `/chat/choices`. */
      [
        args: [call: "submitCardChoice"],
        expected: Json<"/wsfs/workspaces/WS-1/chat/choices", { message_id: "M-1"; call: "C-1"; choice: "applied" }>,
      ],
      /**
       * The event stream is a GET at `/stream`, the single-use token in the
       * query. The authorization goes too, though the route does not read it:
       * the token is the credential there, because `EventSource` -- which the
       * route was shaped for -- cannot carry a header.
       */
      [args: [call: "follow"], expected: GetRequest<"/wsfs/workspaces/WS-1/stream?token=TOKEN">],
    ]
  >;

  // ── how each answer is read ─────────────────────────────────────────────────
  //
  // Each row scripts the server's answers in order and says how many requests
  // went out and what the caller was handed -- the value, `null` for nothing,
  // or the message it threw. A thrown message names the path under the base.

  /**
   * Blobs: what a store and a read make of each thing the routes say.
   */
  export type Blobs = Table<
    typeof answerWith,
    [
      /** bytes the server already had, or has now: nothing to hand back */
      [args: [call: "store", script: [200]], expected: { requests: 1; result: null }],
      /**
       * A hash mismatch (409) is THROWN, with the server's reason when it
       * gives one, so the write that would name those bytes is never made.
       * It used to resolve as though stored.
       */
      [args: [call: "store", script: [409]], expected: { requests: 1; error: "blob: 409" }],
      [
        args: [call: "store", script: [{ status: 409; json: { rejected: true; reason: "hash mismatch" } }]],
        expected: { requests: 1; error: "blob: 409 (hash mismatch)" },
      ],
      /**
       * Too large (413) is thrown at once: a bigger file will not get smaller
       * by asking again. The server's sentence is the message, for the person;
       * a proxy that refused it first gives none.
       */
      [
        args: [call: "store", script: [{ status: 413; json: { rejected: true; reason: "A file can be 64 MB at most." } }]],
        expected: { requests: 1; error: "A file can be 64 MB at most." },
      ],
      [args: [call: "store", script: [413]], expected: { requests: 1; error: "It is too large." }],
      /**
       * A busy server is asked again: a PUT is replayable by its method, and
       * storing by hash is idempotent, so the second copy lands where the
       * first would have.
       */
      [args: [call: "store", script: [503, 200]], expected: { requests: 2; result: null }],
      /** An asset is refused as a file is. */
      [args: [call: "storeAsset", script: [409]], expected: { requests: 1; error: "blob: 409" }],
      [args: [call: "storeAsset", script: [413]], expected: { requests: 1; error: "It is too large." }],
      /** busy is asked again, as any PUT is */
      [args: [call: "storeAsset", script: [503, 200]], expected: { requests: 2; result: null }],
      /** the bytes, whatever the route says their type is, as a `Blob` */
      [
        args: [call: "fetchAsset", script: [{ status: 200; bytes: [1, 2, 3]; type: "application/octet-stream" }]],
        expected: { requests: 1; result: { blob: 3 } },
      ],
      /**
       * Not this workspace's, or not in the store (404 -- the route answers
       * both the same, so a hash learned elsewhere buys nothing): thrown at
       * once, not asked again.
       */
      [args: [call: "fetchAsset", script: [404]], expected: { requests: 1; error: "GET /workspaces/WS-1/blobs/D-1: 404" }],
      /**
       * 410 is handed back by `send` and thrown by the asset's own check.
       * The blob route never says 410 today -- it answers a missing blob 404
       * -- but `content` does for the same loss, and this is what reading one
       * here would do.
       */
      [args: [call: "fetchAsset", script: [410]], expected: { requests: 1; error: "asset: 410" }],
      /**
       * Text is the JSON body's `content`, and only that: the `version`
       * beside it is the token the caller already asked with.
       */
      [
        args: [call: "content", script: [{ status: 200; json: { content: "print(1)"; version: "V-1" } }]],
        expected: { requests: 1; result: { kind: "text"; text: "print(1)" } },
      ],
      /**
       * Bytes whose row survives and whose store does not: 410 with the
       * file's own mime and no body, handed back as an empty binary that says
       * it is missing, so the viewer can say "file not found" rather than
       * hang on "Opening ..." -- see `backend/README.md`, "Blob storage".
       */
      [
        args: [call: "content", script: [{ status: 410; type: "image/png" }]],
        expected: { requests: 1; result: { kind: "binary"; bytes: 0; mime: "image/png"; missing: true } },
      ],
    ]
  >;

  /**
   * Rooms: the four calls that keep an entry's collaboration room in step
   * with its file, all replayable POSTs.
   */
  export type Rooms = Table<
    typeof answerWith,
    [
      /** the stored write the room's text descends from */
      [
        args: [call: "settleRoom", script: [{ status: 200; json: { base: "V-9" } }]],
        expected: { requests: 1; result: "V-9" },
      ],
      /**
       * A null base is an answer, not a failure: it is what a file a room
       * cannot hold says -- bytes, or a deletion -- and is handed back as null.
       */
      [
        args: [call: "settleRoom", script: [{ status: 200; json: { base: null } }]],
        expected: { requests: 1; result: null },
      ],
      /**
       * An entry that is not this workspace's (404) is thrown at once: being
       * let into one workspace does not make another's entry yours.
       */
      [args: [call: "settleRoom", script: [404]], expected: { requests: 1; error: "POST /workspaces/WS-1/rooms/E-1: 404" }],
      /**
       * Busy is asked again, though it is a POST: settling is idempotent, so
       * the call site says so with `REPLAYABLE`.
       */
      [
        args: [call: "settleRoom", script: [503, { status: 200; json: { base: "V-9" } }]],
        expected: { requests: 2; result: "V-9" },
      ],
      /** warming is answered 202 before the work starts, and nothing is read from it */
      [args: [call: "warmRoom", script: [202]], expected: { requests: 1; result: null }],
      /** a busy warm is asked again, and the second is free */
      [args: [call: "warmRoom", script: [503, 202]], expected: { requests: 2; result: null }],
      /** the host told where the file stands: 204, nothing to read */
      [args: [call: "reportRoomStore", script: [204]], expected: { requests: 1; result: null }],
      /** a busy one is told again: the version is the client's, and saying it twice says the same thing */
      [args: [call: "reportRoomStore", script: [503, 204]], expected: { requests: 2; result: null }],
      /** handed over: 204 */
      [args: [call: "handOver", script: [204]], expected: { requests: 1; result: null }],
      /**
       * Sent again if it never arrived: the update carries its own
       * identities, so it merges exactly once however many times it lands.
       */
      [args: [call: "handOver", script: ["unreachable", 204]], expected: { requests: 2; result: null }],
      /** from a page of an earlier generation of rooms (412): thrown, and the page is told, once a request */
      [args: [call: "handOver", script: [412]], expected: { requests: 1; error: "POST /workspaces/WS-1/rooms/E-1/updates: 412"; oldPage: 1 }],
      /** too large for the route (413) is thrown, and not sent again */
      [
        args: [call: "handOver", script: [413]],
        expected: { requests: 1; error: "POST /workspaces/WS-1/rooms/E-1/updates: 413" },
      ],
      /** cleared drafts are named by id, so a busy one is told again too */
      [args: [call: "clearDrafts", script: [503, 204]], expected: { requests: 2; result: null }],
    ]
  >;

  /**
   * The tutor: POSTs that are not replayable unless somebody said so, and
   * GETs that are.
   */
  export type Tutor = Table<
    typeof answerWith,
    [
      /** a stop is said again to a busy server: stopping twice is stopping */
      [args: [call: "stopAnswer", script: [503, 204]], expected: { requests: 2; result: null }],
      /**
       * A model or thinking level the tutor does not offer (422) is thrown:
       * the route refuses it before anything is written.
       */
      [args: [call: "ask", script: [422]], expected: { requests: 1; error: "POST /workspaces/WS-1/chat: 422" }],
      /**
       * Nothing being answered under the token (404) is thrown at once. The
       * stream is a GET, but a token the server has retired will not come
       * back by asking for it again.
       */
      [args: [call: "hear", script: [404]], expected: { requests: 1; error: "GET /workspaces/WS-1/chat/stream?token=TOKEN: 404" }],
      /**
       * A busy one IS asked again: reading the answer does not spend the
       * token, so a second read picks up the same generation.
       */
      [args: [call: "hear", script: [503, 200]], expected: { requests: 2; result: [] }],
      /**
       * Nothing waiting for that call (404) is thrown at once: the
       * generation has ended or already has its answer.
       */
      [args: [call: "submitToolAnswer", script: [404]], expected: { requests: 1; error: "POST /workspaces/WS-1/chat/tools?token=T%2F1%20%26&call=C-1: 404" }],
      /**
       * Busy is thrown too, once: a tool's answer is a POST nobody marked
       * replayable, and the route answers a second copy of an answer it has
       * already claimed 404 anyway.
       */
      [args: [call: "submitToolAnswer", script: [503]], expected: { requests: 1; error: "POST /workspaces/WS-1/chat/tools?token=T%2F1%20%26&call=C-1: 503" }],
      /** A choice IS sent again when the server is busy: saying it twice says it once. */
      [args: [call: "submitCardChoice", script: [503, 204]], expected: { requests: 2; result: null }],
      /** A question that is not the caller's (404) is thrown at once. */
      [args: [call: "submitCardChoice", script: [404]], expected: { requests: 1; error: "POST /workspaces/WS-1/chat/choices: 404" }],
      /** reading the conversation is a GET, so a busy one is asked again */
      [
        args: [call: "conversation", script: [503, { status: 200; json: { turns: []; more: false } }]],
        expected: { requests: 2; result: { turns: []; more: false } },
      ],
      /** ...and so is reading a file's history */
      [
        args: [call: "history", script: [503, { status: 200; json: { versions: []; more: false } }]],
        expected: { requests: 2; result: { versions: []; more: false } },
      ],
    ]
  >;

  /**
   * A refused token, and the stream: re-authorizing is once, and outside the
   * retry budget, whatever the method.
   */
  export type Reauthorization = Table<
    typeof answerWith,
    [
      /**
       * With nobody to ask for a new token, a 401 stands, and is thrown
       * rather than presented again.
       */
      [args: [call: "settleRoom", script: [401]], expected: { requests: 1; error: "POST /workspaces/WS-1/rooms/E-1: 401" }],
      /** asked and refused, the same */
      [args: [call: "settleRoom", script: [401], reauthorizes: false], expected: { requests: 1; error: "POST /workspaces/WS-1/rooms/E-1: 401" }],
      /** asked and given, the request is sent once more and the answer read */
      [
        args: [call: "settleRoom", script: [401, { status: 200; json: { base: "V-9" } }], reauthorizes: true],
        expected: { requests: 2; result: "V-9" },
      ],
      /**
       * EVEN A QUESTION TO THE TUTOR, which is never sent twice for being
       * busy: a request refused for its token was refused before it did
       * anything, so the second cannot start a second answer.
       */
      [
        args: [call: "ask", script: [401, { status: 200; json: { message_id: "M-1"; token: "TOKEN" } }], reauthorizes: true],
        expected: { requests: 2; result: { message_id: "M-1"; token: "TOKEN" } },
      ],
      /** and Initialize, which is not retried here for anything else */
      [
        args: [call: "initialize", script: [401, { status: 200; json: { token: "TOKEN" } }], reauthorizes: true],
        expected: { requests: 2; result: { token: "TOKEN" } },
      ],
      /**
       * A stream the server will not open is a failure the loop hears, not
       * a throw and not a retry: the loop goes back through Initialize for a
       * fresh token, so asking again here would only spend a dead one.
       */
      [args: [call: "follow", script: [404]], expected: { requests: 1; result: { failure: "stream: 404" } }],
      /** ...and the same when it never reached a server */
      [args: [call: "follow", script: ["unreachable"]], expected: { requests: 1; result: { failure: "Failed to fetch" } }],
      /** a refused stream token, with no new authorization to be had, fails the same way */
      [args: [call: "follow", script: [401], reauthorizes: false], expected: { requests: 1; result: { failure: "stream: 401" } }],
      /**
       * Re-authorized, the stream is OPENED AGAIN WITH THE SAME TOKEN. LOOKS
       * WRONG: the route reads no authorization at all -- its only 401 is
       * `claim_token` refusing an invalid or spent stream token -- so the
       * second request presents the token that was just refused and is
       * refused again. The comment above `follow`'s 401 handling says it is
       * "not retried in place"; the code does retry it. Re-authorizing is
       * still worth doing for the Initialize that follows; the second open is
       * not. Pinned as it is; reported.
       */
      [args: [call: "follow", script: [401], reauthorizes: true], expected: { requests: 2; result: { failure: "stream: 401" } }],
    ]
  >;
}

declare namespace http.submit {
  /**
   * A save the server never answers is given up after `submitTimeoutMs`, as
   * a failure the pump retries -- not waited on for ever with its file's
   * whole chain behind it. One request: a timeout is the end of this call,
   * not a reason to send again inside it.
   */
  export type UnansweredSubmit = Expect<
    Invoke<typeof submitNeverAnswered, []>,
    "=",
    { ending: "TimeoutError"; requests: 1; withinASecond: true }
  >;
  /**
   * The same, on a browser without `AbortSignal.timeout` (Safari before 16,
   * Chrome before 103): given up in the same time, with the same reason.
   */
  export type UnansweredSubmitOnAnOlderBrowser = Expect<
    Invoke<typeof submitWithoutAbortSignalTimeout, []>,
    "=",
    { ending: "TimeoutError"; requests: 1; withinASecond: true; isTimeoutRestored: true }
  >;
  /**
   * The deadline the wire was handed, in milliseconds, for a write carrying
   * a file of so many characters. Small is exactly `submitTimeoutMs`, as
   * before; big is given time to leave at 16KB a second (5MB: 312.5s, and
   * a few milliseconds for the rest of the request).
   */
  export type DeadlineOfASmallWrite = Expect<
    Invoke<typeof measureSubmitDeadline, [characters: 100]>,
    "=",
    { ms: 30_000 }
  >;
  export type DeadlineOfABigWrite = Expect<
    Invoke<typeof measureSubmitDeadline, [characters: 5_000_000]>,
    "=",
    { seconds: 312 }
  >;
}

declare namespace submitDeadline {
  export type Cases = Table<
    typeof submitDeadline,
    [
      /** anything that leaves inside the limit at the slowest speed: the limit, unchanged */
      [args: [bytes: 0, retryPolicy: { attempts: 4; minDelayMs: 250; maxDelayMs: 4000; submitTimeoutMs: 30000; slowestUploadBytesPerSecond: 16000 }], expected: 30000],
      [args: [bytes: 480000, retryPolicy: { attempts: 4; minDelayMs: 250; maxDelayMs: 4000; submitTimeoutMs: 30000; slowestUploadBytesPerSecond: 16000 }], expected: 30000],
      /** past it: the time it takes at that speed */
      [args: [bytes: 5000000, retryPolicy: { attempts: 4; minDelayMs: 250; maxDelayMs: 4000; submitTimeoutMs: 30000; slowestUploadBytesPerSecond: 16000 }], expected: 312500],
      /** no speed given: the limit alone, as it was */
      [args: [bytes: 5000000, retryPolicy: { attempts: 4; minDelayMs: 250; maxDelayMs: 4000; submitTimeoutMs: 30000 }], expected: 30000],
      /** no limit: none */
      [args: [bytes: 5000000, retryPolicy: { attempts: 4; minDelayMs: 250; maxDelayMs: 4000 }], expected: undefined],
    ]
  >;
}
