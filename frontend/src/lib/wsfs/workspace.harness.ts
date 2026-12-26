/**
 * What `workspace.ts`'s tests call: a whole client, connected to a transport
 * that keeps its server in a few maps and a stream it can push events down.
 * Imported as a type only, by `workspace.ts` and by the modules `connect` is
 * made of whose tests go through it: `mutations.ts`, `snapshots.ts` and
 * `rescue.ts`.
 */
import { onTestFinished, vi } from "vitest";
import { freshAside, leaveNote } from "./aside.harness";
import { inMemory } from "./bytes";
import type { Change } from "./changes";
import type { Payload } from "./content";
import type { Metadata, Response, StreamEvent, SubmittedRequest, WatchedState, Write } from "./contract";
import { entry, folder } from "./fixtures.harness";
import { createInMemoryStorage } from "./kept";
import { offset } from "./minted";
import type { Entry } from "./outbox";
import { forget, stash, listStashed, STALE_MS } from "./stash";
import type { StreamListener, Transport } from "./transport";
import { connect, type Options } from "./workspace";

const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

type Answerer = (request: SubmittedRequest) => Response | Promise<Response>;

type Server = {
  /** How the server answers a submitted request. Accepts everything unless told. */
  answer?: Answerer;
  /** The tree Initialize hands back. A test may change it before a reconnect. */
  tree?: Metadata[];
  /** What a file held, by `id@version`; anything else reads `server's <id>`. An Error is a read that fails. */
  files?: Record<string, Payload | Error>;
};

const text = (content: string): Payload => ({ kind: "text", text: content });

const server = ({
  answer = () => ({ rejected: false }),
  tree = [entry("MAIN", "main.py"), folder("LIB", "lib")],
  files = {},
}: Server = {}) => {
  const requests: SubmittedRequest[] = [];
  const contentReads: string[] = [];
  /** What each Initialize was presented, in order: one list per reconcile. */
  const presentations: SubmittedRequest[][] = [];
  /** Every other call, as `[method, workspace, ...arguments]`. */
  const calls: unknown[][] = [];
  let down = false;
  let stream: StreamListener | undefined;

  const logCall =
    (method: string, answer?: unknown) =>
    async (...args: unknown[]) => (calls.push([method, ...args]), answer);

  const transport = {
    /** Adjudicates everything it is presented by accepting it; the tree is whatever the test says. */
    initialize: async (_: string, outbox: SubmittedRequest[]) => (
      presentations.push(outbox),
      {
        token: "T",
        entries: tree.map((one) => ({ ...one })),
        applied_transactions: outbox.map(({ transaction }) => transaction),
        rejected_transactions: [],
      }
    ),
    submit: async (_: string, request: SubmittedRequest) => {
      if (down) throw new Error("offline");
      requests.push(request);
      return answer(request);
    },
    content: async (_: string, id: string, version: string) => {
      contentReads.push(id);
      const payload = files[`${id}@${version}`] ?? text(`server's ${id}`);
      if (payload instanceof Error) throw payload;
      return payload;
    },
    history: async (_: string, __: string, page: { before?: string }) => {
      if (down) throw new Error("offline");
      calls.push(["history", page]);
      const at = { minted_at: null, offset: null, accepted_at: "2026-01-01T00:00:00Z" };
      return {
        versions: [{ transaction: page.before ? "V-0" : "V-1", at, standing: "applied", kind: "text", size: 4, why: null }],
        more: page.before === undefined,
      };
    },
    follow: (_: string, __: string, listener: StreamListener) => {
      stream = listener;
      listener.alive();
      return { close: () => {} };
    },
    store: logCall("store"),
    clearDrafts: logCall("clearDrafts"),
    storeAsset: logCall("storeAsset"),
    fetchAsset: logCall("fetchAsset", new Blob(["abc"])),
    settleRoom: logCall("settleRoom", "V-ROOM"),
    openRoom: logCall("openRoom", "V-ROOM"),
    isRoomWhole: logCall("isRoomWhole", true),
    warmRoom: logCall("warmRoom"),
    reportRoomStore: logCall("reportRoomStore"),
    handOver: logCall("handOver"),
    ask: logCall("ask", { token: "K" }),
    hear: logCall("hear"),
    stopAnswer: logCall("stopAnswer"),
    submitToolAnswer: logCall("submitToolAnswer"),
    submitCardChoice: logCall("submitCardChoice"),
    readSent: logCall("readSent"),
    readTool: logCall("readTool"),
    conversation: logCall("conversation"),
  } as unknown as Transport;

  const push = (event: Partial<StreamEvent>) =>
    stream?.event({ transaction: "T", value: null, ...event } as StreamEvent);
  /** The stream says where a watched file stands. */
  const tell = (state: Partial<WatchedState> & { name: string }) => stream?.onWatchedState?.(state as WatchedState);
  /** Requests fail as a dropped connection does. The stream is left as it was. */
  const offline = (is: boolean) => void (down = is);
  return { transport, requests, contentReads, presentations, calls, tree, push, tell, offline };
};

/** A reconnect comes round at once rather than after half a second of backoff. */
const QUICKLY = { watchdogMs: 60_000, minBackoffMs: 1, maxBackoffMs: 4 };

export const connectToFake = async ({
  answer,
  tree,
  files,
  ...options
}: Server & Partial<Omit<Options, "workspace" | "transport">> = {}) => {
  const fake = server({ answer, tree, files });
  const workspace = connect({ workspace: "WS-1", transport: fake.transport, timing: QUICKLY, ...options });
  onTestFinished(() => workspace.stop());
  const announcements: Change[][] = [];
  workspace.watch((changes) => void announcements.push([...changes]));
  await tick();
  return { workspace, announcements, ...fake };
};

const body = (payload: Payload | undefined) => (payload?.kind === "text" ? payload.text : undefined);

const wire = (request: SubmittedRequest) => {
  const write = request as Write;
  return {
    id: write.id,
    against: write.content_version,
    text: write.content.type === "text" ? write.content.content : undefined,
    draft: write.draft,
  };
};

/** The rescue notes `stash.ts` writes for `WS-1`, cleared before and after. */
const noNotes = () => {
  const tidy = () => listStashed("WS-1").forEach((note) => forget("WS-1", note.entry));
  tidy();
  onTestFinished(tidy);
};

/** What a fresh client sees once it has reconciled: the server's tree, and its files' text. */
export const openFresh = async () => {
  const { workspace, contentReads } = await connectToFake();
  return {
    paths: workspace.index().paths().sort(),
    read: (await workspace.read("main.py"))?.kind === "text",
    contentReads,
  };
};

/**
 * Where the watched files stand, as the stream says it: a listener hears
 * each state as it comes, and one that starts listening later hears the
 * newest of each file at once. Nothing of it is a change to the tree.
 */
export const hearWatchedFromTheStream = async () => {
  const { workspace, announcements, tell } = await connectToFake();
  announcements.length = 0;
  const early: string[] = [];
  workspace.followWatchedFiles((state) => void early.push(`${state.name}@${state.current}`));
  tell({ name: "settings.json", current: "V-1" });
  tell({ name: "settings.json", current: "V-2" });
  tell({ name: "course.json", current: "V-7" });
  const late: string[] = [];
  const stop = workspace.followWatchedFiles((state) => void late.push(`${state.name}@${state.current}`));
  stop();
  tell({ name: "settings.json", current: "V-3" });
  await tick();
  return { early, late, changes: announcements.length };
};

/**
 * A create, from the moment it is asked for until the stream carries it:
 * the ids come back at once, the entry shows before the server has answered,
 * reads back without asking anybody, and the confirmation that cancels the
 * overlay is announced as acceptance and nothing else.
 */
export const createEndToEnd = async () => {
  const { workspace, announcements, requests, contentReads, push } = await connectToFake();
  announcements.length = 0;
  const creation = workspace.create("lib/new.py", "hi");
  const synchronous = typeof creation.entry === "string" && typeof creation.transaction === "string";
  // It shows once its text is hashed, which on a busy machine takes longer than any one tick.
  while (!workspace.index().paths().includes("lib/new.py")) await tick();
  const paths = workspace.index().paths().sort();
  const appearances = announcements.flat().filter((one) => one.kind === "appearance" && one.by === creation.transaction).length;
  const textReadBack = await workspace.read("lib/new.py");
  await creation.settled;
  announcements.length = 0;
  const request = requests[0] as SubmittedRequest & { name: string; parent: string };
  push({
    type: "create",
    id: creation.entry,
    transaction: creation.transaction,
    value: {
      ...entry(creation.entry, "new.py", { parent: "LIB" }),
      name_version: creation.transaction,
      parent_version: creation.transaction,
      deleted_version: creation.transaction,
      content_version: creation.transaction,
    } as Metadata,
  });
  await tick();
  return {
    synchronous,
    paths,
    appearances,
    request: { op: request.op, name: request.name, parent: request.parent },
    textReadBack: textReadBack?.kind === "text" ? textReadBack.text : undefined,
    // what warming fetched for the files already there is not this read
    serverReads: contentReads.filter((id) => id === creation.entry).length,
    afterTheStream: announcements.flat().map((one) => one.kind),
  };
};

/** A move the server refuses: shown at once, then taken back, saying so. */
export const moveAndRefuse = async () => {
  const { workspace, announcements } = await connectToFake({ answer: () => ({ rejected: true, reason: "stale" }) });
  announcements.length = 0;
  const submission = workspace.move("main.py", "lib/main.py");
  // read before anything is awaited: this server answers at once
  const during = workspace.index().paths().sort();
  const answer = await submission.settled;
  await tick();
  return {
    during,
    after: workspace.index().paths().sort(),
    answer: answer.rejected,
    retractions: announcements
      .flat()
      .filter((one) => one.retraction === submission.transaction)
      .map((one) => one.kind),
  };
};

/** A file with a shared document open cannot be written around it. */
export const writeAroundShared = async () => {
  const { workspace } = await connectToFake({ isShared: (id) => id === "MAIN" });
  try {
    workspace.write("main.py", "around the room");
    return "written";
  } catch (error) {
    return (error as Error).message.split(",")[0];
  }
};

// ── rescue, and the notes it leaves ─────────────────────────────────────────

/**
 * The last attempt as a page goes away: the note is written before the
 * request is made, and the request is made before anything can yield.
 */
export const rescueAsThePageGoes = async () => {
  noNotes();
  const { workspace, transport, requests } = await connectToFake();
  let notesWhenAsked = -1;
  let keepalive: boolean | undefined;
  const submit = transport.submit;
  transport.submit = (workspace, request, options) => {
    notesWhenAsked = listStashed("WS-1").length;
    keepalive = options?.keepalive;
    return submit(workspace, request, options);
  };
  workspace.rescue("MAIN", "the last few seconds");
  const beforeYielding = requests.length;
  await tick();
  const [note] = listStashed("WS-1");
  return {
    notesWhenAsked,
    beforeYielding,
    keepalive,
    request: { op: requests[0]?.op, ...wire(requests[0]!) },
    note: { entry: note?.entry, basis: note?.basis, text: note?.text },
  };
};

/**
 * The same for text the file's room holds: with nothing on its way; with a
 * write on its way that says something older, and one behind it the server has
 * not heard of; and with one on its way that says the same.
 */
export const rescueWhatTheRoomHolds = async () => {
  noNotes();
  const leave = async (typed: string[], text: string, { answer = () => new Promise(() => {}), isAtOnce = false }: { answer?: Answerer; isAtOnce?: boolean } = {}) => {
    let keepalive: boolean | undefined;
    const { workspace, transport, requests } = await connectToFake({ answer });
    const submit = transport.submit;
    transport.submit = (id, request, options) => ((keepalive = options?.keepalive), submit(id, request, options));
    const sent = typed.map((one) => workspace.writeShared("MAIN", one).transaction);
    if (!isAtOnce) await tick();
    const before = requests.length;
    workspace.rescue("MAIN", text, { inRoom: true });
    const [request] = requests.slice(before) as Write[];
    if (request === undefined) return "nothing sent";
    const { against, text: said } = wire(request);
    if (request.transaction === sent[0]) return { again: said, shared: request.shared, keepalive, against };
    return { text: said, shared: request.shared, keepalive, against: against === sent[0] ? "what is on its way" : against };
  };
  return {
    alone: await leave([], "typed last"),
    behindOthers: await leave(["typed", "typed la"], "typed last"),
    alreadyGoing: await leave(["typed last"], "typed last"),
    notQueuedYet: await leave(["typed last"], "typed last", { isAtOnce: true }),
    alreadyAnswered: await leave(["typed last"], "typed last", { answer: () => ({ rejected: false }) }),
    tooLarge: await leave([], "x".repeat(70_000)).then((one) => typeof one === "object" && one.keepalive),
    notes: listStashed("WS-1").length,
  };
};

/**
 * An older version put back, and the page gone before the server has answered
 * for it: the room, which the server has yet to give it to, still says what
 * the file did, or that and what was typed since. What is sent as it goes.
 */
export const rescueJustAfterARestore = async (isTyped: boolean) => {
  noNotes();
  const { workspace, requests } = await connectToFake({ answer: () => new Promise(() => {}), files: { "MAIN@V-0": text("as it was") } });
  await workspace.read("main.py");
  await workspace.restore("MAIN", "V-0");
  await tick();
  const saysOf = (all: SubmittedRequest[]) => all.map((one) => wire(one).text);
  const sentBefore = saysOf(requests);
  workspace.rescue("MAIN", isTyped ? "server's MAIN, and more" : "server's MAIN", { inRoom: true });
  return { sentBefore, sentAsItGoes: saysOf(requests.slice(sentBefore.length)) };
};

/** A folder and an entry nobody has heard of have no token to follow: nothing is kept or sent. */
export const rescueNothing = async () => {
  noNotes();
  const { workspace, requests } = await connectToFake();
  workspace.rescue("LIB", "a folder has no text");
  workspace.rescue("NOPE", "never heard of it");
  await tick();
  return { requests: requests.length, notes: listStashed("WS-1").length };
};

/** With no network, the request fails quietly and the note is what is left. */
export const rescueOffline = async () => {
  noNotes();
  const { workspace, offline } = await connectToFake();
  offline(true);
  let hasThrown = false;
  try {
    workspace.rescue("MAIN", "typed on a train");
  } catch {
    hasThrown = true;
  }
  await tick();
  return { hasThrown, notes: listStashed("WS-1").map((note) => note.text) };
};

/**
 * One note of each kind, left by a session that never came back, and what
 * the next one makes of them.
 */
export const recoverNotes = async () => {
  noNotes();
  const now = Date.now();
  const note = (entry: string, text: string, ago: number) =>
    stash("WS-1", { entry, basis: "V-1", text, at: now - ago });
  note("MAIN", "typed last", 1); // nobody has written since
  note("SAME", "the same", 2); // moved on, to what the note says
  note("THEIRS", "mine", 3); // moved on, to something else
  note("BROKEN", "unreadable", 4); // moved on, and the server cannot say to what
  note("GONE", "orphan", 5); // no such entry
  note("STALE", "two weeks ago", STALE_MS + 1); // nobody has written since, but long ago

  const movedOn = { content_version: "V-2" };
  const { workspace, requests } = await connectToFake({
    tree: [
      entry("MAIN", "main.py"),
      entry("SAME", "same.py", movedOn),
      entry("THEIRS", "theirs.py", movedOn),
      entry("BROKEN", "broken.py", movedOn),
      entry("STALE", "stale.py"),
    ],
    files: {
      "SAME@V-2": text("the same"),
      "THEIRS@V-2": text("theirs"),
      "BROKEN@V-2": new Error("503"),
    },
  });
  const recovery = await workspace.recover();
  await tick();
  return {
    ...recovery,
    requests: requests.map(wire),
    notesLeft: listStashed("WS-1").map((one) => one.entry),
  };
};

/** What `Options.merge` is in the app, near enough: both people's added lines. */
const mergeLines = (base: string, ours: string, theirs: string) => theirs.replace(base, ours);

/**
 * Typing that no room held, left by pages that died, one that closed
 * properly (and so left two notes) and one that is still open.
 */
export const recoverTypingNoRoomHeld = async () => {
  await freshAside({ livePages: ["OPEN-TAB"] });
  const base = "a = 1\n";
  const left = (page: string, entry: string, text: string, at: number) =>
    leaveNote(page, { entry, basis: "V-1", text, base, at });
  const now = Date.now();
  await left("CRASHED", "MAIN", "a = 1\nb = 2\n", now - 9); // nobody has written since
  await left("CRASHED-TOO", "MAIN", "a = 1\nz = 0\n", now - 10);
  await left("CRASHED", "THEIRS", "a = 1\nb = 2\n", now - 8); // somebody added a line above
  await left("OPEN-TAB", "MAIN", "a = 1\nin the other tab\n", now - 7);
  // Closed properly: its last timer's note, and the one it left as it went.
  await left("CLOSED", "TWICE", "a = 1\nb = 2\n", now - 6);
  stash("WS-1", { entry: "TWICE", basis: "V-1", text: "a = 1\nb = 2\nc = 3\n", base, at: now - 5, session: "CLOSED" });

  const { workspace, requests } = await connectToFake({
    tree: [entry("MAIN", "main.py"), entry("THEIRS", "theirs.py", { content_version: "V-2" }), entry("TWICE", "twice.py")],
    files: { "MAIN@V-1": text(base), "THEIRS@V-2": text("# theirs\n" + base), "TWICE@V-1": text(base) },
    merge: mergeLines,
  });
  const { replayedEntries, contestedNotes } = await workspace.recover();
  await tick();
  // Another page's lock is gone with it, so what it left is offered next time -- and nothing else is.
  const { listAside } = await import("./aside");
  return {
    replayedEntries,
    contestedNotes,
    written: Object.fromEntries(requests.map(wire).map(({ id, text }) => [id, text])),
    notesLeft: [...listStashed("WS-1"), ...(await listAside("WS-1"))].map((one) => one.entry),
  };
};

/**
 * Two pages that went with one file open: one closed, whose last write the
 * server cannot be asked about just now, and one that crashed, whose note is
 * put back. What is still on this machine for the next visit.
 */
export const recoverOneOfTwo = async () => {
  await freshAside();
  noNotes();
  const at = Date.now();
  await leaveNote("CRASHED", { entry: "MAIN", basis: "V-1", text: "a\nin the crashed tab\n", base: "a\n", at: at - 5 });
  stash("WS-1", { entry: "MAIN", basis: "V-1", text: "a\nin the closed tab\n", base: "a\n", at, transaction: "T-LAST", session: "CLOSED" });
  const { workspace } = await connectToFake({
    files: { "MAIN@V-1": text("a\n") },
    merge: mergeLines,
    answer: ({ transaction }) => {
      if (transaction === "T-LAST") throw new Error("busy");
      return { rejected: false };
    },
  });
  const { replayedEntries } = await workspace.recover();
  return { replayedEntries, notesLeft: listStashed("WS-1").map((one) => one.text) };
};

/**
 * Typing that no room held, put back while a classmate is storing the same
 * file: once as the server is asked about the note's own write, and once more
 * as what was merged is on its way. The server takes a write only against the
 * version the file is at.
 */
export const recoverWhileAClassmateStores = async () => {
  await freshAside();
  noNotes();
  const base = "a = 1\n";
  stash("WS-1", { entry: "MAIN", basis: "V-1", text: base + "mine\n", base, at: Date.now(), transaction: "T-LAST", session: "CLOSED" });
  const says: Record<string, string> = { "V-1": base, "V-2": "one\n" + base, "V-3": "one\ntwo\n" + base, "V-4": "one\ntwo\nthree\n" + base };
  let now = "V-2";
  let push: Awaited<ReturnType<typeof connectToFake>>["push"];
  const storeTo = (version: string) => {
    now = version;
    push({ type: "write", id: "MAIN", transaction: version });
  };
  const client = await connectToFake({
    tree: [entry("MAIN", "main.py", { content_version: "V-2" })],
    files: Object.fromEntries(Object.entries(says).map(([version, says]) => [`MAIN@${version}`, text(says)])),
    merge: mergeLines,
    answer: async (request) => {
      const { against, text: said } = wire(request);
      if (now === "V-2") storeTo("V-3");
      else if (now === "V-3") storeTo("V-4");
      await tick();
      if (request.transaction === "T-LAST" || against !== now) return { rejected: true, draft: false, reason: "content was already updated", version: now };
      says[(now = request.transaction)] = said!;
      return { rejected: false };
    },
  });
  push = client.push;
  const { replayedEntries, contestedNotes } = await client.workspace.recover();
  await tick();
  return { replayedEntries, contestedNotes, file: says[now], notesLeft: listStashed("WS-1").length };
};

/** A note whose write landed, or was refused, in a file written again since. */
export const recoverWhatLandedLongAgo = async (isRefused = false) => {
  noNotes();
  stash("WS-1", { entry: "MAIN", basis: "V-1", text: "typed last", at: Date.now(), transaction: "T-LAST", session: "CLOSED" });
  const { workspace, requests } = await connectToFake({
    tree: [entry("MAIN", "main.py", { content_version: "V-3" })],
    files: { "MAIN@V-3": text("typed since, at home") },
    ...(isRefused ? { answer: async () => ({ rejected: true, draft: false, reason: "stale" }) } : {}),
  });
  const { landedEntries, contestedNotes } = await workspace.recover();
  return {
    landedEntries,
    contestedNotes,
    sameTransaction: requests.length === 1 && requests[0]!.transaction === "T-LAST",
    notesLeft: listStashed("WS-1").map((one) => one.entry),
  };
};

/** Typing no room held, as the page goes: with what the file now says in hand, and without. */
export const rescueTypingNoRoomHeld = async () => {
  noNotes();
  const base = "a = 1\n";
  const { workspace, requests } = await connectToFake({
    tree: [entry("MAIN", "main.py", { content_version: "V-2" }), entry("AWAY", "away.py")],
    files: { "MAIN@V-2": text("# theirs\n" + base), "AWAY@V-1": new Error("503") },
    merge: mergeLines,
  });
  await workspace.read("main.py");
  workspace.rescue("MAIN", "a = 1\nb = 2\n", { base });
  await tick();
  const sent = wire(requests[0]!).text;
  requests.length = 0;
  workspace.rescue("AWAY", "typed blind", { base });
  await tick();
  return {
    sent,
    unknown: { requests: requests.length, note: listStashed("WS-1").find((one) => one.entry === "AWAY")?.text },
  };
};

// ── restore and drafts ──────────────────────────────────────────────────────

/** An old version put back, as an ordinary write, on a file a document speaks for. */
export const restoreOldVersion = async () => {
  const { workspace, requests } = await connectToFake({
    isShared: (id) => id === "MAIN",
    files: { "MAIN@V-0": text("what it said then") },
  });
  const restoration = await workspace.restore("MAIN", "V-0");
  const answer = await restoration.settled;
  return {
    request: { op: requests[0]?.op, ...wire(requests[0]!) },
    sameTransaction: requests[0]?.transaction === restoration.transaction,
    rejected: answer.rejected,
  };
};

/** A binary version cannot be put back by a write. */
export const restoreBytes = async () => {
  const { workspace, requests } = await connectToFake({
    files: { "MAIN@PIC": { kind: "binary", bytes: new Uint8Array([1]), mime: "image/png" } },
  });
  try {
    await workspace.restore("MAIN", "PIC");
    return { refusal: "no", requests: requests.length };
  } catch (error) {
    return { refusal: (error as Error).message.split(",")[0], requests: requests.length };
  }
};

/** A draft, then the write that shares the same work. */
export const keepThenShare = async () => {
  const memory = createInMemoryStorage();
  const { workspace, requests } = await connectToFake({
    answer: (request) => ((request as Write).draft ? { rejected: false, draft: true } : { rejected: false }),
    outboxStore: memory.outboxStore,
  });
  const draft = workspace.keep("MAIN", "reached nobody");
  const answer = await draft.settled;
  await tick();
  const queueAfterDraft = memory.restoreOutbox().entries.length;
  const isRecorded = memory.restoreOutbox().answeredTransactions.includes(draft.transaction);
  const read = body(await workspace.read("main.py"));
  await workspace.write("main.py", "reached everybody").settled;
  return {
    answer,
    queueAfterDraft,
    isRecorded,
    read,
    wire: requests.map(wire),
  };
};

/** The file is deleted underneath somebody, and their unstored work is kept by entry. */
export const keepADeletedFile = async () => {
  const { workspace, requests, push } = await connectToFake();
  const removal = workspace.remove("main.py");
  await removal.settled;
  push({ type: "delete", id: "MAIN", transaction: removal.transaction, value: true });
  await tick();
  const pathGone = workspace.index().at("main.py") === undefined;
  await workspace.keep("MAIN", "unstored work").settled;
  return { pathGone, keptRequest: wire(requests[1]!) };
};

// ── content, across writes ──────────────────────────────────────────────────

/** What a file reads as while its write is queued, once the stream carries it, and once somebody else writes. */
export const readAcrossWrites = async () => {
  const { workspace, contentReads, push } = await connectToFake({ files: { "MAIN@THEIRS": text("their text") } });
  const countReads = () => contentReads.filter((id) => id === "MAIN").length;
  await workspace.read("main.py");
  const submission = workspace.write("main.py", "new text");
  await submission.settled;
  const whileQueued = body(await workspace.read("main.py"));
  const confirmedMeanwhile = body(workspace.readConfirmed("main.py"));
  const before = countReads();
  push({ type: "write", id: "MAIN", transaction: submission.transaction });
  await tick();
  const onceOwnConfirmed = body(workspace.readCached("main.py"));
  const readsForOwn = countReads() - before;
  push({ type: "write", id: "MAIN", transaction: "THEIRS" });
  await tick();
  return {
    whileQueued,
    confirmedMeanwhile,
    onceOwnConfirmed,
    readsForOwn,
    afterTheirs: body(await workspace.read("main.py")),
  };
};

/** A version only this client holds, and one only the server does. */
export const atVersions = async () => {
  const { workspace, contentReads } = await connectToFake({ files: { "MAIN@V-0": text("older") } });
  const submission = workspace.write("main.py", "only here");
  await submission.settled; // answered; queued until the stream carries it
  const before = contentReads.length;
  const payload = await workspace.at("MAIN", submission.transaction);
  const readsForQueued = contentReads.length - before;
  return { queuedPayload: payload, readsForQueued, older: await workspace.at("MAIN", "V-0") };
};

/** A binary write's bytes are stored, under the hash the write names, before the write goes. */
export const writeBytes = async () => {
  const { workspace, transport, requests, calls } = await connectToFake();
  const order: string[] = [];
  const submit = transport.submit;
  transport.submit = (...args) => (order.push(`submit after ${calls.length} stored`), submit(...args));
  await workspace.write("main.py", new Uint8Array([104, 105]), "application/octet-stream").settled;
  const [, , storedBytes, , mime] = calls.find(([method]) => method === "store") ?? [];
  const { content } = requests[0] as Write;
  return {
    order,
    storeCall: { mime },
    content: content.type === "binary" ? { ...content, hash: content.hash === storedBytes } : content,
  };
};

/**
 * A file made, showing, and typed into while the server is slow to answer
 * the create: what is on the wire before that answer, and after.
 */
export const writeWhileCreating = async () => {
  let answerTheCreate = () => {};
  const createAnswer = new Promise<void>((go) => (answerTheCreate = go));
  const { workspace, requests } = await connectToFake({
    answer: async (request) => (request.op === "create" && (await createAnswer), { rejected: false }),
  });
  const creation = workspace.create("lib/new.py", "");
  await tick(); // captured, sent, and showing -- not yet answered
  const typedWrite = workspace.write("lib/new.py", "typed");
  await tick();
  const beforeTheAnswer = requests.map(({ op }) => op);
  answerTheCreate();
  await typedWrite.settled;
  const write = requests[1] as Write | undefined;
  return {
    beforeTheAnswer,
    afterTheAnswer: requests.map(({ op }) => op),
    against: write?.content_version === creation.transaction ? "the create" : write?.content_version,
  };
};

const until = async (condition: () => boolean, within = 4_000) => {
  for (const from = Date.now(); !condition() && Date.now() - from < within; ) await tick();
};

/**
 * A folder, a file in it and two saves of the file, all made while the server
 * is away and the stream does not notice: what reached the server once it was
 * back, in the order it did, when it accepts the file or refuses it.
 */
export const createThroughAnOutage = async (ruling: "accepted" | "refused") => {
  const { workspace, requests, offline } = await connectToFake({
    answer: (request) =>
      request.op === "create" && request.type === "file" && ruling === "refused"
        ? { rejected: true, reason: "a file is there already" }
        : { rejected: false },
  });
  offline(true);
  const settled: Promise<unknown>[] = [workspace.folder("made").settled];
  await tick(); // showing, so that something can be put in it
  const file = workspace.create("made/new.py", "");
  settled.push(file.settled);
  // It shows once its text is hashed, and a write to a path that shows nothing makes a file of its own.
  while (!workspace.index().paths().includes("made/new.py")) await tick();
  settled.push(workspace.write("made/new.py", "typed").settled);
  settled.push(workspace.write("made/new.py", "typed on").settled);
  const caller = await Promise.race([settled[0]!.then(() => "answered", () => "told it failed"), tick(200)]);
  const whileAway = requests.length;
  offline(false);
  await until(() => requests.length === 4);
  await tick(50);
  return {
    caller,
    whileAway,
    then: requests.map((request) =>
      request.op === "write" && request.content.type === "text" ? request.content.content : `${request.op} ${(request as { type?: string }).type}`,
    ),
    waiting: workspace.unansweredSince(file.entry),
  };
};

/** A write turned away until the server is itself again, about half a second later. */
export const saveTurnedAwayAtFirst = async () => {
  let isBusy = true;
  const { workspace } = await connectToFake({
    answer: () => {
      if (isBusy) throw new Error("busy");
      return { rejected: false };
    },
  });
  const before = workspace.unansweredSince("MAIN");
  const from = Date.now();
  const { transaction, settled } = workspace.write("main.py", "typed");
  const atOnce = workspace.unansweredSince("MAIN");
  await settled.catch(() => undefined);
  const since = workspace.unansweredSince("MAIN");
  const otherFile = workspace.unansweredSince("LIB");
  isBusy = false;
  await workspace.answered(transaction, 3_000);
  return {
    before,
    atOnce: atOnce !== undefined && atOnce >= from ? "since it was made" : atOnce,
    whileTurnedAway: since !== undefined && since >= from && since <= Date.now() ? "since it was made" : since,
    otherFile,
    onceAnswered: workspace.unansweredSince("MAIN"),
    unsettled: workspace.unsettled([transaction]),
  };
};

/**
 * Two saves of one file while the server turns this page away, sent by
 * another window of the same workspace, which found them in the outbox. Only
 * the stream says so here.
 */
export const savesAnotherWindowSent = async () => {
  const { workspace, push } = await connectToFake({
    answer: () => {
      throw new Error("busy");
    },
  });
  const first = workspace.write("main.py", "one");
  const second = workspace.write("main.py", "two");
  let answer: Response | undefined;
  second.settled.then((one) => (answer = one), () => undefined);
  await first.settled.catch(() => undefined);
  // Queued by then, which is where the other window finds the second.
  await tick();
  const before = workspace.unansweredSince("MAIN") !== undefined;
  for (const { transaction } of [first, second]) push({ type: "write", id: "MAIN", transaction });
  await tick();
  return { before, after: workspace.unansweredSince("MAIN"), answer };
};

/** A file made, then written by path on the very next line: what goes out, and for which entry. */
export const writeOnTheNextLine = async () => {
  const { workspace, requests } = await connectToFake();
  const creation = workspace.create("lib/new.py", "");
  const typedWrite = workspace.write("lib/new.py", "typed at once");
  await Promise.all([creation.settled, typedWrite.settled]);
  // Sorted: both creates hash their payload first, and which finishes first varies.
  return requests
    .map((request) => ({ op: request.op, entry: request.id === creation.entry ? "the one made" : "another" }))
    .sort((a, b) => (a.op + a.entry).localeCompare(b.op + b.entry));
};

/** A path nobody holds is a create, whichever method asked for it. */
export const writeANewPath = async () => {
  const { workspace, requests } = await connectToFake();
  await workspace.write("lib/fresh.py", "x").settled;
  const request = requests[0] as SubmittedRequest & { name: string; parent: string; type: string };
  return { op: request.op, type: request.type, name: request.name, parent: request.parent, paths: workspace.index().paths().sort() };
};

/** A new file of `character` over and over: 65 MB of it, or 40 MB of one that takes two bytes to send. */
export const writeMoreThanARequestHolds = async (character: string, megabytes?: number) => {
  const memory = createInMemoryStorage();
  const { workspace, requests } = await connectToFake({ outboxStore: memory.outboxStore });
  const size = (megabytes ?? (character === "x" ? 65 : 40)) * 2 ** 20;
  const refusal = await workspace.create("big.txt", character.repeat(size)).settled.then(
    () => null,
    (reason: Error) => reason.message,
  );
  await tick();
  return { refusal, requests: requests.length, queued: memory.restoreOutbox().entries.length };
};

/** A folder and a delete: the folder shows at once, the delete presents every token it saw. */
export const foldersAndDeletes = async () => {
  const { workspace, requests } = await connectToFake();
  const creation = workspace.folder("lib/sub");
  const paths = workspace.index().paths().sort();
  await creation.settled;
  await workspace.remove("main.py").settled;
  const [create, remove] = requests as [SubmittedRequest & Record<string, unknown>, SubmittedRequest & Record<string, unknown>];
  return {
    paths,
    create: { op: create.op, type: create.type, name: create.name, parent: create.parent, content: create.content },
    remove: { op: remove.op, id: remove.id, seen_versions: remove.seen_versions },
  };
};

/** A deleted file asked for back: shown when the stream says so and as it says, and never queued, so a server that is away is told of at once. */
export const undeleteAFile = async () => {
  const memory = createInMemoryStorage();
  const { workspace, requests, push, offline } = await connectToFake({ outboxStore: memory.outboxStore });
  push({ type: "delete", id: "MAIN", transaction: "V-9", value: true });
  await tick();
  offline(true);
  const whileAway = await workspace.undelete("MAIN").then(
    () => "answered",
    () => "threw",
  );
  offline(false);
  const answer = await workspace.undelete("MAIN");
  const { op, id } = requests.at(-1) as SubmittedRequest;
  const beforeTheStream = workspace.index().paths();
  push({ type: "name", id: "MAIN", transaction: "V-10", value: "main (2).py" });
  push({ type: "delete", id: "MAIN", transaction: "V-11", value: false });
  await tick();
  return {
    whileAway,
    queued: memory.restoreOutbox().entries.length,
    answer,
    request: { op, id },
    beforeTheStream: beforeTheStream.includes("main.py"),
    after: workspace.index().paths().filter((path) => path.startsWith("main")),
  };
};

/** The write a shared document makes, by entry, after the file was renamed under it. */
export const writeSharedAfterARename = async () => {
  const { workspace, requests, push } = await connectToFake({ isShared: (id) => id === "MAIN" });
  push({ type: "name", id: "MAIN", transaction: "V-2", value: "renamed.py" });
  await tick();
  await workspace.writeShared("MAIN", "from the room", undefined, { inRoom: true }).settled;
  await workspace.writeShared("MAIN", "from a panel").settled;
  return {
    paths: workspace.index().paths().sort(),
    wire: requests.map((request) => {
      const { id, text } = wire(request);
      return { id, text, shared: (request as Write).shared };
    }),
  };
};

// ── history ─────────────────────────────────────────────────────────────────

/** One queued write, then the history asked for: first page, first page offline, a later page. */
export const historyOf = async (scenario: "first" | "offline" | "later") => {
  const { workspace, offline } = await connectToFake();
  if (scenario === "offline") offline(true);
  const submission = workspace.write("main.py", "not yet sent");
  await submission.settled.catch(() => undefined);
  const page = await workspace.history("MAIN", scenario === "later" ? { before: "V-1" } : {});
  return {
    ...page,
    versions: page.versions.map((one) => ({
      transaction: one.transaction === submission.transaction ? "the write" : one.transaction,
      standing: one.standing,
    })),
  };
};

// ── reconnecting ────────────────────────────────────────────────────────────

/**
 * A write made offline, then the connection back: what Initialize is shown,
 * what is still written down afterwards, and whether anything went twice.
 */
export const replayOnReconnect = async () => {
  const memory = createInMemoryStorage();
  const { workspace, requests, presentations, offline } = await connectToFake({ outboxStore: memory.outboxStore });
  offline(true);
  const submission = workspace.write("main.py", "typed offline");
  const caller = await submission.settled.then(
    () => "answered",
    (error: Error) => error.message,
  );
  const outboxWhileOffline = memory.restoreOutbox().entries.map(({ request }) => request.transaction === submission.transaction);
  offline(false);
  workspace.nudge();
  await tick(60);
  return {
    caller,
    outboxWhileOffline,
    replay: presentations.at(-1)?.map((request) => ({ ...wire(request), mine: request.transaction === submission.transaction })),
    outboxAfterwards: memory.restoreOutbox().entries.length,
    isRecorded: memory.restoreOutbox().answeredTransactions.includes(submission.transaction),
    pumpRequests: requests.length,
  };
};

/** A queued write as a previous page load left it: its text in the byte store, under `content`. */
const leaveBehind = (id: string, transaction: string, content: string) =>
  ({
    session: "EARLIER",
    at: "2026-01-01T00:00:00.000Z",
    request: { op: "write", transaction, id, content_version: "V-1", content: null, draft: false },
    content,
  }) as unknown as Entry;

/** A client started with the outbox a previous load left, one row of which has lost its bytes. */
export const afterAReload = async () => {
  const bytes = inMemory();
  const digest = await bytes.put("typed before the reload");
  const lostPaths: string[] = [];
  const { presentations, requests } = await connectToFake({
    tree: [entry("MAIN", "main.py"), entry("NOTES", "notes.md")],
    bytes,
    restoredOutbox: {
      entries: [leaveBehind("MAIN", "TX-KEPT", digest), leaveBehind("NOTES", "TX-LOST", "no-such-digest")],
      answeredTransactions: [],
    },
    onLoss: (entries) => void lostPaths.push(...entries.map(({ transaction }) => transaction)),
  });
  await tick();
  return {
    presentation: presentations[0]?.map((request) => ({ transaction: request.transaction, ...wire(request) })),
    lostTransactions: lostPaths,
    pumpRequests: requests.length,
  };
};

/** How many times Initialize runs again after one refusal, by the route the refused request took. */
export const countRestarts = async (reason: string, via: "move" | "write") => {
  const { workspace, presentations } = await connectToFake({ answer: () => ({ rejected: true, reason }) });
  const before = presentations.length;
  const submission = via === "move" ? workspace.move("main.py", "lib/main.py") : workspace.write("main.py", "x");
  await submission.settled;
  await tick(60);
  return { reconciliations: presentations.length - before };
};

// ── the room host ───────────────────────────────────────────────────────────

/** Opening a room on a file made a moment ago: nothing is asked until the server has heard of it. */
export const roomForANewFile = async () => {
  const { workspace, calls, push } = await connectToFake();
  const creation = workspace.create("lib/new.py", "hi");
  await creation.settled;
  const settlement = workspace.room.settle(creation.entry);
  await tick();
  const beforeTheStream = calls.filter(([method]) => method === "settleRoom").length;
  push({ type: "create", id: creation.entry, transaction: creation.transaction, value: entry(creation.entry, "new.py", { parent: "LIB" }) });
  const answer = await settlement;
  return {
    beforeTheStream,
    answer,
    settleCalls: calls.filter(([method]) => method === "settleRoom").map(([, ws, id]) => [ws, id === creation.entry]),
  };
};

/** The same wait, ended by a reconnect whose snapshot names the entry rather than by its event. */
export const roomAfterAReconnect = async () => {
  const { workspace, calls, tree } = await connectToFake();
  const creation = workspace.create("lib/new.py", "hi");
  await creation.settled;
  const settlement = workspace.room.settle(creation.entry);
  await tick();
  const beforeTheSnapshot = calls.filter(([method]) => method === "settleRoom").length;
  tree.push(entry(creation.entry, "new.py", { parent: "LIB" }));
  workspace.nudge();
  return { beforeTheSnapshot, answer: await settlement };
};

/**
 * Offline, a file is made and written; then the stream comes back, and both
 * are answered as the queue is presented, before either is sent again. What
 * whoever waits for the write is told: a program that wrote it, say.
 */
export const answerAWriteByReconnecting = async () => {
  const { workspace, offline, requests } = await connectToFake();
  offline(true);
  const creation = workspace.create("lib/new.py", "hi");
  await creation.settled.catch(() => undefined);
  const write = workspace.write("lib/new.py", "hi, and more");
  await tick();
  offline(false);
  workspace.nudge();
  const answer = await Promise.race([write.settled, tick(2_000).then(() => "never told")]);
  return { answer, sentBesides: requests.length };
};

/**
 * The server comes back before the stream does, and saves made meanwhile land
 * by themselves: `before` the reconnect asks, or `during` it, or during it
 * with somebody else's behind them. No event ever says so, since the stream
 * begins after them. What becomes of the next two saves.
 *
 * This server judges as the real one does: a save is taken only after the
 * version the file stands at, and one it has already is answered again.
 */
export const saveAfterAnOutage = async (landing: "before" | "during" | "during, and somebody else's") => {
  let head = "V-MAIN";
  const landed: string[] = [];
  const answer = (request: SubmittedRequest): Response => {
    const { transaction, content_version } = request as Write;
    if (landed.includes(transaction)) return { rejected: false };
    if (content_version !== head) return { rejected: true, reason: "content was already updated", version: head };
    landed.push((head = transaction));
    return { rejected: false };
  };
  const tree = [entry("MAIN", "main.py", { content_version: head })];
  const { workspace, offline, transport, presentations, push } = await connectToFake({ answer, tree });
  const { initialize } = transport;
  const landsAll = async (count: number) => {
    while (landed.length < count) await tick();
  };
  const reconnected = Promise.withResolvers<void>();
  transport.initialize = async (...presented) => {
    if (landing !== "before") offline(false);
    await landsAll(3);
    if (landing === "during, and somebody else's") head = "V-THEIRS";
    tree[0]!.content_version = head;
    setTimeout(() => reconnected.resolve(), 20);
    return initialize(...presented);
  };

  offline(true);
  for (const text of ["one", "two", "three"])
    void workspace.write("main.py", text).settled.catch(() => undefined);
  await tick();
  if (landing === "before") {
    offline(false);
    await landsAll(3);
  }
  workspace.nudge();
  await reconnected.promise;

  const answers: string[] = [];
  for (const text of ["four", "five"]) {
    const save = workspace.write("main.py", text);
    const { rejected } = await save.settled;
    if (!rejected) push({ type: "write", id: "MAIN", transaction: save.transaction });
    answers.push(rejected ? "refused" : "stored");
  }
  return { presented: presentations.at(-1)?.length, answers };
};

/**
 * Three saves typed with no connection, and a classmate's stored meanwhile:
 * what the file says once the page is back, and how many of the three the
 * server took. It judges as the real one does.
 */
export const savesTypedWhileAClassmateStored = async () => {
  let head = "V-MAIN";
  const said: Record<string, string> = {};
  const answer = (request: SubmittedRequest): Response => {
    const { transaction, content_version, content } = request as Write;
    if (content_version !== head) return { rejected: true, reason: "content was already updated", version: head };
    said[(head = transaction)] = (content as { content: string }).content;
    return { rejected: false };
  };
  const tree = [entry("MAIN", "main.py", { content_version: head })];
  const { workspace, offline } = await connectToFake({ answer, tree });
  offline(true);
  for (const text of ["one", "one two", "one two three"])
    void workspace.write("main.py", text).settled.catch(() => undefined);
  await tick();
  tree[0]!.content_version = head = "V-THEIRS";
  said[head] = "a classmate's lines";
  offline(false);
  workspace.nudge();
  await tick(60);
  return { file: said[head], taken: Object.keys(said).length - 1 };
};

/** A create the server refused is never confirmed: the wait gives up at thirty seconds and asks anyway. */
export const settleWithoutTheEntry = async () => {
  const { workspace, calls } = await connectToFake({
    answer: (request) => (request.op === "create" ? { rejected: true, reason: "no such parent" } : { rejected: false }),
  });
  const creation = workspace.create("lib/new.py", "hi");
  await creation.settled;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const contentReads = () => calls.filter(([method]) => method === "settleRoom").length;
  const settlement = workspace.room.settle(creation.entry);
  await vi.advanceTimersByTimeAsync(29_999);
  const justBefore = contentReads();
  await vi.advanceTimersByTimeAsync(1);
  const answer = await settlement;
  return { justBefore, atThirtySeconds: contentReads(), answer };
};

/** The rest of the room host, and a settle for an entry the server already holds. */
export const roomCalls = async () => {
  const { workspace, calls } = await connectToFake();
  const version = await workspace.room.settle("MAIN");
  await workspace.room.open("MAIN");
  await workspace.room.isWhole("MAIN");
  await workspace.room.warm("MAIN");
  await workspace.room.reportStore("MAIN", "V-2");
  await workspace.room.handOver("MAIN", new Uint8Array([1, 2, 3]));
  return {
    settledVersion: version,
    calls: calls.map((call) => call.map((one) => (one instanceof Uint8Array ? [...one] : one))),
  };
};

// ── everything else that is passed through ──────────────────────────────────

/** Assets named by their sha256, and drafts cleared, scoped to this workspace. */
export const forwardCalls = async () => {
  const { workspace, calls } = await connectToFake();
  const digest = await workspace.assets.put(new Uint8Array([97, 98, 99]), "image/png", "whiteboard");
  const blob = await workspace.assets.get(digest);
  await workspace.clearDrafts(["TX-1", "TX-2"]);
  return {
    digest,
    blob: blob instanceof Blob,
    calls: calls.map((call) => call.map((one) => (one instanceof Uint8Array ? [...one] : one))),
  };
};

/** `page.offset` as one of: left out, filled in with this machine's, or the caller's own. */
const offsetOf = (page: unknown) => {
  const stampedOffset = (page as { offset?: number }).offset;
  return stampedOffset === undefined ? "absent" : stampedOffset === offset() ? "filled" : stampedOffset;
};

/** The tutor's calls: what a question is sent with when the caller leaves things out, and when it does not. */
export const callTheTutor = async () => {
  const { workspace, calls } = await connectToFake();
  await workspace.tutor.ask({ text: "why?" } as never);
  await workspace.tutor.ask({ text: "why?" } as never);
  await workspace.tutor.ask({ text: "again", message_id: "M-1", offset: 61 } as never);
  workspace.tutor.hear("K");
  await workspace.tutor.stop("M-1");
  await workspace.tutor.submitToolAnswer("K", "C-1", { ok: true } as never);
  await workspace.tutor.submitCardChoice({ message_id: "M-1", call: "C-1", choice: "dismissed" });
  await workspace.tutor.readSent("M-1", { entry: "E-1", picture: true });
  await workspace.tutor.readTool("M-1", "C-1");
  await workspace.tutor.transcript({ limit: 5 });
  const [first, second, third] = calls.filter(([method]) => method === "ask").map(([, , query]) => query as { message_id: string });
  return {
    mintedIds: [typeof first?.message_id, first?.message_id !== second?.message_id],
    offsets: [offsetOf(first), offsetOf(third)],
    givenId: third?.message_id,
    rest: calls.filter(([method]) => method !== "ask"),
  };
};

// ── snapshot ──────────────────────────────────────────────────────────────────

/**
 * A server that holds its answer to every write until told, so a test can
 * look at what has gone out while a write is still in flight.
 */
const holdWrites = (ruling: Response = { rejected: false }) => {
  const payload: (() => void)[] = [];
  const answer: Answerer = (request) =>
    request.op === "write"
      ? new Promise<Response>((resolve) => payload.push(() => resolve(ruling)))
      : { rejected: false };
  const release = async () => {
    payload.splice(0).forEach((resume) => resume());
    await tick();
  };
  return { answer, release };
};

type RequestSummary = { op: string; content?: string | null; entries?: string[] };
const summarize = (request: SubmittedRequest): RequestSummary => {
  if (request.op !== "snapshot") return { op: request.op };
  const entries = (request as SubmittedRequest & { entries: { id: string; content_version: string | null }[] }).entries;
  return { op: "snapshot", content: entries[0]?.content_version, entries: entries.map((one) => one.id) };
};

/**
 * A snapshot taken while a write to the file is still in flight: what had
 * gone out before the write was answered, and what the snapshot named once
 * it went -- `"the write"` for the write's own transaction.
 */
export const snapshotBehindAWrite = async (ruling: "accepted" | "refused") => {
  const { answer, release } = holdWrites(
    ruling === "accepted" ? { rejected: false } : { rejected: true, reason: "stale" },
  );
  const { workspace, requests } = await connectToFake({ answer });
  const write = workspace.write("main.py", "typed just now");
  // It goes once its text is hashed, which on a busy machine takes longer than any one tick.
  while (requests.length === 0) await tick();
  const submission = workspace.snapshot(["MAIN"]);
  await tick();
  const beforeTheAnswer = requests.map((one) => one.op);
  await release();
  const response = await submission.settled;
  const snapshot = summarize(requests.find((one) => one.op === "snapshot")!);
  return {
    beforeTheAnswer,
    after: requests.map((one) => one.op),
    namedVersion: snapshot.content === write.transaction ? "the write" : snapshot.content,
    rejected: response.rejected,
  };
};

/** A run recorded against a snapshot whose first sending failed: what reached the server, in the order it did. */
export const runBehindAFailedSnapshot = async () => {
  let failures = 1;
  const { workspace, requests } = await connectToFake({
    answer: (request) => {
      if (request.op === "snapshot" && failures-- > 0) throw new Error("offline");
      return { rejected: false };
    },
  });
  const { transaction, settled } = workspace.snapshot(["MAIN"]);
  await settled.catch(() => undefined);
  await workspace.recordExecution("MAIN", transaction, [], true).settled;
  return requests.map((one) => one.op);
};

/** A write the caller has only just made, named through `storedTransactions`. */
export const snapshotOfStored = async () => {
  const { answer, release } = holdWrites();
  const { workspace, requests } = await connectToFake({ answer });
  const draft = workspace.keep("MAIN", "kept as a draft");
  const submission = workspace.snapshot(["MAIN"], { storedTransactions: new Map([["MAIN", draft.transaction]]) });
  await tick();
  const beforeTheAnswer = requests.map((one) => one.op);
  await release();
  await submission.settled;
  const snapshot = summarize(requests.find((one) => one.op === "snapshot")!);
  return { beforeTheAnswer, namedVersion: snapshot.content === draft.transaction ? "the draft" : snapshot.content };
};

/** Nothing of this client's own in the way: it goes at once, as it always did. */
export const snapshotWithNothingToWaitFor = async () => {
  const { workspace, requests } = await connectToFake();
  workspace.snapshot(["MAIN"]);
  return summarize(requests[0]);
};

/** `confirmedOnly` names what the server has confirmed, and waits for nothing. */
export const snapshotConfirmedOnly = async () => {
  const { answer } = holdWrites();
  const { workspace, requests } = await connectToFake({ answer });
  workspace.write("main.py", "typed just now");
  await tick();
  workspace.snapshot(["MAIN"], { confirmedOnly: true });
  return summarize(requests.find((one) => one.op === "snapshot")!);
};

/**
 * A write that is never answered, and a create that never is either: after
 * the wait, the file is named at its confirmed version and the new file is
 * left out -- the server has heard of neither.
 */
export const snapshotGivesUpWaiting = async () => {
  const never: Answerer = (request) =>
    request.op === "snapshot" ? { rejected: false } : new Promise<Response>(() => {});
  const { workspace, requests } = await connectToFake({ answer: never, snapshotWaitMs: 50 });
  workspace.write("main.py", "typed just now");
  const creation = workspace.create("lib/new.py", "brand new");
  await tick();
  const submission = workspace.snapshot(["MAIN", creation.entry]);
  await tick();
  const hasWaited = !requests.some((one) => one.op === "snapshot");
  await submission.settled;
  return { hasWaited, ...summarize(requests.find((one) => one.op === "snapshot")!) };
};
