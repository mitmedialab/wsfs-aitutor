/**
 * What `transport.ts`'s tests call: `fetch`, replaced for one test and
 * answering from a script, and what the transport made of it. Imported by
 * `transport.ts` as a type only.
 */
import { onTestFinished } from "vitest";
import type { StreamEvent, SubmittedRequest, WatchedState } from "./contract";
import { http, Refusal, RETRY_POLICY, type RetryPolicy, type Transport } from "./transport";

/**
 * What the NEXT call gets: a status (and headers), a body, or a failure
 * standing in for a request that never reached a server at all. The last
 * entry repeats, so a test says only as much as it cares about.
 */
type Answer =
  | { status: number; headers?: Record<string, string>; body?: BodyInit }
  | "unreachable";

type SeenRequest = { url: string; init: RequestInit };

/**
 * Answered with no body at all: 410 because that is how the server says the
 * bytes are gone, and the rest because `Response` refuses to be built with
 * a body for them -- the routes that answer 204 really do send nothing.
 */
const BODILESS = new Set([204, 205, 304, 410]);

const fetchScripted = (...script: Answer[]) => {
  const requests: SeenRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string, init: RequestInit = {}) => {
    const answer = script[Math.min(requests.length, script.length - 1)]!;
    requests.push({ url: String(url), init });
    if (answer === "unreachable") return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(
      new Response(
        answer.body ??
          (BODILESS.has(answer.status) ? null : JSON.stringify({ rejected: false, content: "hi" })),
        {
          status: answer.status,
          headers: { "content-type": "application/json", ...(answer.headers ?? {}) },
        },
      ),
    );
  }) as typeof fetch;
  onTestFinished(() => void (globalThis.fetch = original));
  return requests;
};

/** Short enough that a whole ladder fits in a test rather than a coffee break. */
const IMPATIENT: RetryPolicy = { attempts: 4, minDelayMs: 1, maxDelayMs: 4 };

const transport = (retryPolicy = IMPATIENT, reauthorize?: () => Promise<boolean>) =>
  http("/wsfs", async () => ({}), reauthorize, retryPolicy);

const outcome = async (act: () => Promise<unknown>) => {
  try {
    const result = await act();
    return result && typeof result === "object" && "kind" in result ? String(result.kind) : "answered";
  } catch {
    return "thrown";
  }
};

const write = (): SubmittedRequest =>
  ({
    op: "write",
    transaction: "TX-1",
    id: "ENTRY-1",
    content_version: "V-1",
    content: { type: "text", content: "print('hi')" },
    draft: false,
  }) as never;

export const submitOne = async (keepalive: boolean) => {
  const requests = fetchScripted({ status: 200 });
  await transport().submit("WS-1", write(), keepalive ? { keepalive: true } : undefined);
  return {
    requests: requests.length,
    path: requests[0]!.url,
    keepalive: requests[0]!.init.keepalive ?? false,
    carries: String(requests[0]!.init.body).includes("print('hi')"),
  };
};

const RETRIES: Record<string, { script: Answer[]; act: "content" | "submit" }> = {
  "busy, busy, fine": {
    script: [{ status: 503, headers: { "retry-after": "0" } }, { status: 503 }, { status: 200 }],
    act: "content",
  },
  "busy for ever": { script: [{ status: 503 }], act: "content" },
  "unreachable, unreachable, fine": {
    script: ["unreachable", "unreachable", { status: 200 }],
    act: "content",
  },
  "submit: busy, fine": { script: [{ status: 503 }, { status: 200 }], act: "submit" },
};

export const runRetries = async (name: string) => {
  const { script, act } = RETRIES[name]!;
  const requests = fetchScripted(...script);
  const wire = transport();
  const result = await outcome(() =>
    act === "content" ? wire.content("WS-1", "E-1", "V-1") : wire.submit("WS-1", write()),
  );
  return { requests: requests.length, outcome: result };
};

export const askUntilHeard = async () => {
  const requests = fetchScripted("unreachable", { status: 503 }, { status: 200, body: '{"message_id":"M-1","token":"K"}' });
  const { token } = await transport().ask("WS-1", { message_id: "M-1", text: "why?" });
  const ids = requests.map(({ init }) => (JSON.parse(String(init.body)) as { message_id: string }).message_id);
  return { requests: requests.length, ids, token };
};

/** A question answered 429 with this body: what the refusal says to the person. */
export const readRefusal = async (body: string) => {
  const requests = fetchScripted({ status: 429, body });
  const reason: unknown = await transport().ask("WS-1", { message_id: "M-1", text: "why?" } as never).catch((one) => one);
  return { requests: requests.length, sentence: (reason instanceof Refusal ? reason.sentence : undefined) ?? null };
};

export const refusalsAreAnswers = async (status: number) => {
  const requests = fetchScripted({ status });
  const result = await outcome(() => transport().content("WS-1", "E-1", "V-1"));
  return { requests: requests.length, hasThrown: result === "thrown" };
};

export const lapsedTokenThenBusy = async () => {
  const requests = fetchScripted({ status: 401 }, { status: 503 }, { status: 200 });
  let refreshes = 0;
  await transport(IMPATIENT, async () => (refreshes += 1) > 0).content("WS-1", "E-1", "V-1");
  return { refreshes, requests: requests.length };
};

export const retryAfterIsAFloor = async () => {
  const requests = fetchScripted({ status: 503, headers: { "retry-after": "1" } }, { status: 200 });
  const startedAt = performance.now();
  await transport({ attempts: 3, minDelayMs: 1, maxDelayMs: 5_000 }).content("WS-1", "E-1", "V-1");
  const elapsed = performance.now() - startedAt;
  return { requests: requests.length, atLeastASecond: elapsed >= 1_000, underTwoAndAHalf: elapsed < 2_500 };
};

export const initializeOnce = async () => {
  const requests = fetchScripted({ status: 503 });
  const result = await outcome(() => transport().initialize("WS-1", []));
  return { requests: requests.length, outcome: result };
};

export const binaryContent = async (status: number) => {
  fetchScripted({
    status,
    headers: { "content-type": "image/png" },
    ...(status === 410 ? {} : { body: new Uint8Array([1, 2, 3]) }),
  });
  const payload = await transport().content("WS-1", "E-1", "V-1");
  return payload.kind === "binary"
    ? { kind: payload.kind, mime: payload.mime, length: payload.bytes.length, missing: payload.missing ?? false }
    : payload;
};

export const sendAuthorized = async () => {
  const requests = fetchScripted({ status: 200 });
  await http("/wsfs/", async () => ({ authorization: "Bearer T" })).submit("WS-1", write());
  return requests[0]!.init.headers as Record<string, string>;
};

/** A body that arrives in the chunks given, then ends. */
const streamChunks = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

const event = (id: string) =>
  `data: ${JSON.stringify({ type: "write", id, transaction: "T", value: null })}\n`;

/** Where a watched file stands, as the stream names it: an event of its own. */
const formatWatched = (name: string) => `event: watched_state\ndata: ${JSON.stringify({ name, title: "Settings" })}\n\n`;

export const followStream = async () => {
  const half = event("E-2");
  fetchScripted({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: streamChunks(
      ": heartbeat\n\n",
      event("E-1"),
      half.slice(0, 10),
      half.slice(10),
      `\n${formatWatched("settings.json")}`,
      `event: someday\n${event("E-9")}\n`,
      `${event("E-3")}\n`,
    ),
  });
  let alive = 0;
  const events: string[] = [];
  const watchedNames: string[] = [];
  const failure = await new Promise<string>((resolve) => {
    transport().follow("WS-1", "TOKEN", {
      alive: () => void (alive += 1),
      event: (one: StreamEvent) => void events.push(one.id),
      onWatchedState: (one: WatchedState) => void watchedNames.push(one.name),
      onFailure: (reason) => resolve(reason instanceof Error ? reason.message : String(reason)),
    });
  });
  return { alive, events, watchedNames, failure };
};

export const hearAnswer = async () => {
  const line = (type: string) => `data: ${JSON.stringify({ type, delta: "x", text: "x" })}\n`;
  fetchScripted({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: streamChunks(line("delta"), line("end"), line("delta")),
  });
  const result: string[] = [];
  for await (const one of transport().hear("WS-1", "TOKEN")) result.push(one.type);
  return result;
};

/** An answer with a long pause in it, heartbeats and all; and one that goes silent for good. */
export const hearSilence = async () => {
  const line = (type: string) => `data: ${JSON.stringify({ type, delta: "x", text: "x" })}\n`;
  const result: string[] = [];
  const body = (...said: [at: number, text: string][]) =>
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const [at, text] of said) setTimeout(() => controller.enqueue(new TextEncoder().encode(text)), at);
      },
      cancel: () => void result.push("given back"),
    });
  const hear = async (stream: ReadableStream<Uint8Array>) => {
    fetchScripted({ status: 200, headers: { "content-type": "text/event-stream" }, body: stream });
    result.length = 0;
    try {
      for await (const one of transport({ ...IMPATIENT, hearingWatchdogMs: 400 }).hear("WS-1", "TOKEN")) result.push(one.type);
    } catch (reason) {
      result.push((reason as Error).message);
    }
    return [...result];
  };
  const heartbeats = [100, 200, 300, 400, 500].map((at): [number, string] => [at, ": hb\n\n"]);
  const thinking = await hear(body([0, line("delta")], ...heartbeats, [600, line("end")]));
  const silent = await hear(body([0, line("delta")]));
  return { thinking: thinking.filter((one) => one !== "given back"), silent };
};

// ── every endpoint, on the wire and answered ────────────────────────────────

/** One call on the transport, named the way a test names it. */
const CALLS = {
  initialize: (wire) => wire.initialize("WS-1", []),
  content: (wire) => wire.content("WS-1", "E-1"),
  "what was kept": (wire) => wire.content("WS-1", "E-1", "V-1", "K-1"),
  "content at a version": (wire) => wire.content("WS-1", "E-1", "V-1"),
  history: (wire) => wire.history("WS-1", "E-1", { before: "2026-01-01T00:00:00Z", limit: 5 }),
  "history, unbounded": (wire) => wire.history("WS-1", "E-1", {}),
  conversation: (wire) => wire.conversation("WS-1", { before: "2026-01-01T00:00:00Z", limit: 5 }),
  "conversation, unbounded": (wire) => wire.conversation("WS-1", {}),
  store: (wire) => wire.store("WS-1", "D-1", new Uint8Array([1, 2, 3]), "image/png"),
  storeAsset: (wire) =>
    wire.storeAsset("WS-1", "D-1", new Uint8Array([1, 2, 3]), "image/png", "tutor figure"),
  fetchAsset: async (wire) => ({ blob: (await wire.fetchAsset("WS-1", "D-1")).size }),
  openDocument: (wire) => wire.openDocument("WS-1", "E-1"),
  ask: (wire) => wire.ask("WS-1", { message_id: "M-1", text: "why?" }),
  hear: async (wire) => {
    const result: string[] = [];
    for await (const one of wire.hear("WS-1", "TOKEN")) result.push(one.type);
    return result;
  },
  stopAnswer: (wire) => wire.stopAnswer("WS-1", "M-1"),
  submitToolAnswer: (wire) => wire.submitToolAnswer("WS-1", "T/1 &", "C-1", { ok: true, text: "ran" }),
  submitCardChoice: (wire) => wire.submitCardChoice("WS-1", { message_id: "M-1", call: "C-1", choice: "applied" }),
  readSent: (wire) => wire.readSent("WS-1", "M-1", { entry: "E-1", execution: "X-1", picture: false }),
  "readSent, a picture": (wire) => wire.readSent("WS-1", "M-1", { entry: "E-1", picture: true }),
  readTool: (wire) => wire.readTool("WS-1", "M-1", "read_file:0"),
  follow: (wire) =>
    new Promise((resolve) =>
      wire.follow("WS-1", "TOKEN", {
        alive: () => undefined,
        event: () => undefined,
        onFailure: (reason) => resolve({ failure: reason instanceof Error ? reason.message : String(reason) }),
      }),
    ),
} satisfies Record<string, (wire: Transport) => Promise<unknown>>;

type CallName = keyof typeof CALLS;

/** A body as a test can spell it: JSON read back, bytes as their numbers. */
const describeBody = (body: RequestInit["body"]) =>
  body === undefined || body === null
    ? null
    : typeof body === "string"
      ? (JSON.parse(body) as unknown)
      : body instanceof Uint8Array
        ? [...body]
        : String(body);

/**
 * What one call put on the wire, whole: the method (fetch's own default,
 * GET, when it named none), the URL, every header -- the caller's
 * authorization among them -- the body, and whether it was asked to outlive
 * the page.
 */
export const onTheWire = async (call: CallName) => {
  const requests = fetchScripted({ status: 200 });
  await CALLS[call](http("/wsfs", async () => ({ authorization: "Bearer T" })));
  const [{ url, init }] = requests as [SeenRequest];
  return {
    requests: requests.length,
    method: init.method ?? "GET",
    url,
    headers: init.headers as Record<string, string>,
    body: describeBody(init.body),
    keepalive: init.keepalive ?? false,
  };
};

/**
 * One scripted answer: a bare status, a status with the JSON or bytes it
 * carries, or no answer at all.
 */
type ScriptStep =
  | number
  | "unreachable"
  | { status: number; json?: unknown; bytes?: number[]; type?: string };

const toAnswer = (one: ScriptStep): Answer =>
  typeof one === "number" || one === "unreachable"
    ? one === "unreachable"
      ? one
      : { status: one }
    : {
        status: one.status,
        ...(one.type ? { headers: { "content-type": one.type } } : {}),
        ...(one.json !== undefined ? { body: JSON.stringify(one.json) } : {}),
        ...(one.bytes ? { body: new Uint8Array(one.bytes) } : {}),
      };

/** What the caller was handed, spelled: bytes by their length, nothing as null. */
const spellOut = (value: unknown): unknown =>
  value === undefined
    ? null
    : value instanceof Object && "bytes" in value && value.bytes instanceof Uint8Array
      ? { ...value, bytes: value.bytes.length }
      : value;

/**
 * How a call reads the answers it is given, in order: how many requests it
 * sent, and what it resolved to or the message it threw. `reauthorizes` is
 * what a re-authorization reports when asked; absent, there is none to ask.
 * `oldPage` is how often the page was told that it is one.
 */
export const answerWith = async (call: CallName, script: ScriptStep[], reauthorizes?: boolean) => {
  const requests = fetchScripted(...script.map(toAnswer));
  let oldPage = 0;
  const wire = http(
    "/wsfs",
    async () => ({}),
    reauthorizes === undefined ? undefined : async () => reauthorizes,
    IMPATIENT,
    () => void (oldPage += 1),
  );
  try {
    // Awaited before `requests` is counted: an object literal reads its fields
    // in order, and the count would be taken before anything was sent.
    const result = spellOut(await CALLS[call](wire));
    return { requests: requests.length, result };
  } catch (reason) {
    const error = reason instanceof Error ? reason.message : String(reason);
    return { requests: requests.length, error, ...(oldPage ? { oldPage } : {}) };
  }
};

/**
 * A save the server never answers: how it ends, how many requests it made,
 * and roughly how long it took. The fake `fetch` hangs until its signal
 * aborts, as a real one does.
 */
export const submitNeverAnswered = async () => {
  const original = globalThis.fetch;
  let sends = 0;
  globalThis.fetch = ((_: string, init: RequestInit = {}) => {
    sends += 1;
    return new Promise((_, reject) => {
      const signal = init.signal;
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  }) as typeof fetch;
  onTestFinished(() => void (globalThis.fetch = original));
  const wire = http("/wsfs", async () => ({}), undefined, { ...IMPATIENT, submitTimeoutMs: 60 });
  const startedAt = Date.now();
  const ending = await wire
    .submit("WS-1", { op: "write", transaction: "TX-1" } as never)
    .then(
      () => "answered",
      (reason: Error) => reason.name,
    );
  return { ending, requests: sends, withinASecond: Date.now() - startedAt < 1000 };
};

/**
 * A file's document asked for over a line that goes quiet: before anything of
 * the answer comes, after half of it, or not at all, only slowly (a piece
 * every 25ms, and the whole in more than the 60ms a silence may last).
 */
export const openOnABadLine = async (line: "silent" | "silent halfway" | "slow") => {
  const original = globalThis.fetch;
  onTestFinished(() => void (globalThis.fetch = original));
  const pieces = ['{"version":', '"V-9",', '"document":"D-1",', '"seed":null,', '"updates":["AA=="]}'];
  globalThis.fetch = ((_: string, { signal }: RequestInit = {}) =>
    new Promise((answer, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
      if (line === "silent") return;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise((wake) => setTimeout(wake, 25));
          if (line === "silent halfway" && pieces.length === 3) return new Promise(() => {});
          controller.enqueue(new TextEncoder().encode(pieces.shift()));
          if (pieces.length === 0) controller.close();
        },
      });
      answer(new Response(body, { status: 200 }));
    })) as typeof fetch;
  const wire = http("/wsfs", async () => ({}), undefined, { ...IMPATIENT, submitTimeoutMs: 60 });
  const opening = wire.openDocument("WS-1", "E-1").then(
    ({ version }) => version as string,
    (reason: Error) => reason.name,
  );
  return Promise.race([opening, new Promise<string>((wake) => setTimeout(() => wake("still waiting"), 1000))]);
};

/**
 * `submitNeverAnswered` on a browser without `AbortSignal.timeout`: taken
 * away for the one test, and whether it was put back afterwards.
 */
export const submitWithoutAbortSignalTimeout = async () => {
  const originalTimeout = AbortSignal.timeout;
  // Standing in for Safari 15 and Chrome 102.
  Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true, writable: true });
  let outcome;
  try {
    outcome = await submitNeverAnswered();
  } finally {
    Object.defineProperty(AbortSignal, "timeout", { value: originalTimeout, configurable: true, writable: true });
  }
  return { ...outcome, isTimeoutRestored: AbortSignal.timeout === originalTimeout };
};

/**
 * The deadline a write carrying `characters` of text was sent with, under
 * the transport's real settings: what `AbortSignal.timeout` was asked for.
 * The server answers at once.
 */
export const measureSubmitDeadline = async (characters: number) => {
  const originalTimeout = AbortSignal.timeout;
  let timeoutMs = -1;
  Object.defineProperty(AbortSignal, "timeout", {
    value: (ms: number) => ((timeoutMs = ms), new AbortController().signal),
    configurable: true,
    writable: true,
  });
  onTestFinished(() => void Object.defineProperty(AbortSignal, "timeout", { value: originalTimeout, configurable: true, writable: true }));
  fetchScripted({ status: 200 });
  await http("/wsfs", async () => ({}), undefined, RETRY_POLICY).submit("WS-1", {
    op: "write",
    transaction: "TX-1",
    content: { type: "text", content: "x".repeat(characters) },
  } as never);
  return timeoutMs === RETRY_POLICY.submitTimeoutMs ? { ms: timeoutMs } : { seconds: Math.floor(timeoutMs / 1000) };
};
