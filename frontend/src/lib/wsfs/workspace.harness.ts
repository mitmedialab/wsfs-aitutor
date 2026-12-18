/**
 * What `workspace.ts`'s tests call: a whole client, connected to a transport
 * that keeps its server in a few maps and a stream it can push events down.
 * Imported as a type only, by `workspace.ts` and by the modules `connect` is
 * made of whose tests go through it: `mutations.ts`, `snapshots.ts` and
 * `rescue.ts`.
 */
import { onTestFinished, vi } from "vitest";
import { inMemory } from "./bytes";
import type { Change } from "./changes";
import type { Payload } from "./content";
import type { Metadata, Response, StreamEvent, Submitted, Watched, Write } from "./contract";
import { entry, folder } from "./fixtures.harness";
import { createInMemoryStorage } from "./kept";
import { offset } from "./minted";
import type { Entry } from "./outbox";
import { forget, stash, listStashed, STALE_MS } from "./stash";
import type { Reading, Transport } from "./transport";
import { connect, type Options } from "./workspace";

const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

type Answering = (request: Submitted) => Response | Promise<Response>;

type Server = {
  /** How the server answers a submitted request. Accepts everything unless told. */
  answer?: Answering;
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
  const requests: Submitted[] = [];
  const contentReads: string[] = [];
  /** What each Initialize was presented, in order: one list per reconcile. */
  const presentations: Submitted[][] = [];
  /** Every other call, as `[method, workspace, ...arguments]`. */
  const calls: unknown[][] = [];
  let down = false;
  let stream: Reading | undefined;

  const logged =
    (method: string, answer?: unknown) =>
    async (...args: unknown[]) => (calls.push([method, ...args]), answer);

  const transport = {
    /** Adjudicates everything it is presented by accepting it; the tree is whatever the test says. */
    initialize: async (_: string, outbox: Submitted[]) => (
      presentations.push(outbox),
      {
        token: "T",
        entries: tree.map((one) => ({ ...one })),
        applied: outbox.map(({ transaction }) => transaction),
        rejected: [],
      }
    ),
    submit: async (_: string, request: Submitted) => {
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
    history: async (_: string, __: string, asking: { before?: string }) => {
      if (down) throw new Error("offline");
      calls.push(["history", asking]);
      const at = { minted: null, offset: null, accepted: "2026-01-01T00:00:00Z" };
      return {
        versions: [{ transaction: asking.before ? "V-0" : "V-1", at, standing: "applied", kind: "text", size: 4, why: null }],
        more: asking.before === undefined,
      };
    },
    follow: (_: string, __: string, reading: Reading) => {
      stream = reading;
      reading.alive();
      return { close: () => {} };
    },
    store: logged("store"),
    cleared: logged("cleared"),
    storeAsset: logged("storeAsset"),
    fetchAsset: logged("fetchAsset", new Blob(["abc"])),
    settleRoom: logged("settleRoom", "V-ROOM"),
    warmRoom: logged("warmRoom"),
    roomStored: logged("roomStored"),
    handOver: logged("handOver"),
    ask: logged("ask", { token: "K" }),
    hear: logged("hear"),
    submitToolAnswer: logged("submitToolAnswer"),
    submitCardChoice: logged("submitCardChoice"),
    conversation: logged("conversation"),
  } as unknown as Transport;

  const push = (event: Partial<StreamEvent>) =>
    stream?.event({ transaction: "T", value: null, ...event } as StreamEvent);
  /** The stream says where a watched file stands. */
  const tell = (state: Partial<Watched> & { name: string }) => stream?.watched?.(state as Watched);
  /** Requests fail as a dropped connection does. The stream is left as it was. */
  const offline = (is: boolean) => void (down = is);
  return { transport, requests, contentReads, presentations, calls, tree, push, tell, offline };
};

/** A reconnect comes round at once rather than after half a second of backoff. */
const QUICKLY = { watchdogMs: 60_000, minBackoffMs: 1, maxBackoffMs: 4 };

export const connected = async ({
  answer,
  tree,
  files,
  ...options
}: Server & Partial<Omit<Options, "workspace" | "transport">> = {}) => {
  const fake = server({ answer, tree, files });
  const workspace = connect({ workspace: "WS-1", transport: fake.transport, timing: QUICKLY, ...options });
  onTestFinished(() => workspace.stop());
  const heard: Change[][] = [];
  workspace.watch((changes) => void heard.push([...changes]));
  await tick();
  return { workspace, heard, ...fake };
};

const body = (payload: Payload | undefined) => (payload?.kind === "text" ? payload.text : undefined);

const wire = (request: Submitted) => {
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
export const opened = async () => {
  const { workspace, contentReads } = await connected();
  return {
    paths: workspace.index().paths().sort(),
    read: (await workspace.read("main.py"))?.kind === "text",
    asked: contentReads,
  };
};

/**
 * Where the watched files stand, as the stream says it: a listener hears
 * each state as it comes, and one that starts listening later hears the
 * newest of each file at once. Nothing of it is a change to the tree.
 */
export const watchedFromTheStream = async () => {
  const { workspace, heard, tell } = await connected();
  heard.length = 0;
  const early: string[] = [];
  workspace.watched((state) => void early.push(`${state.name}@${state.current}`));
  tell({ name: "settings.json", current: "V-1" });
  tell({ name: "settings.json", current: "V-2" });
  tell({ name: "course.json", current: "V-7" });
  const late: string[] = [];
  const stop = workspace.watched((state) => void late.push(`${state.name}@${state.current}`));
  stop();
  tell({ name: "settings.json", current: "V-3" });
  await tick();
  return { early, late, changes: heard.length };
};

/**
 * A create, from the moment it is asked for until the stream carries it:
 * the ids come back at once, the entry shows before the server has answered,
 * reads back without asking anybody, and the confirmation that cancels the
 * overlay is announced as acceptance and nothing else.
 */
export const creating = async () => {
  const { workspace, heard, requests, contentReads, push } = await connected();
  heard.length = 0;
  const creation = workspace.create("lib/new.py", "hi");
  const synchronous = typeof creation.entry === "string" && typeof creation.transaction === "string";
  await tick();
  const paths = workspace.index().paths().sort();
  const appeared = heard.flat().filter((one) => one.kind === "appeared" && one.by === creation.transaction).length;
  const readBack = await workspace.read("lib/new.py");
  await creation.settled;
  heard.length = 0;
  const request = requests[0] as Submitted & { name: string; parent: string };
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
    shown: paths,
    appeared,
    sent: { op: request.op, name: request.name, parent: request.parent },
    readBack: readBack?.kind === "text" ? readBack.text : undefined,
    // what warming fetched for the files already there is not this read
    askedTheServer: contentReads.filter((id) => id === creation.entry).length,
    afterTheStream: heard.flat().map((one) => one.kind),
  };
};

/** A move the server refuses: shown at once, then taken back, saying so. */
export const refusedMove = async () => {
  const { workspace, heard } = await connected({ answer: () => ({ rejected: true, reason: "stale" }) });
  heard.length = 0;
  const moving = workspace.move("main.py", "lib/main.py");
  // read before anything is awaited: this server answers at once
  const during = workspace.index().paths().sort();
  const answer = await moving.settled;
  await tick();
  return {
    during,
    after: workspace.index().paths().sort(),
    answer: answer.rejected,
    takenBack: heard
      .flat()
      .filter((one) => one.retracting === moving.transaction)
      .map((one) => one.kind),
  };
};

/** A file with a shared document open cannot be written around it. */
export const sharedRefusesWrite = async () => {
  const { workspace } = await connected({ shared: (id) => id === "MAIN" });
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
export const rescuing = async () => {
  noNotes();
  const { workspace, transport, requests } = await connected();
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

/** A folder and an entry nobody has heard of have no token to follow: nothing is kept or sent. */
export const rescuingNothing = async () => {
  noNotes();
  const { workspace, requests } = await connected();
  workspace.rescue("LIB", "a folder has no text");
  workspace.rescue("NOPE", "never heard of it");
  await tick();
  return { sent: requests.length, notes: listStashed("WS-1").length };
};

/** With no network, the request fails quietly and the note is what is left. */
export const rescuingOffline = async () => {
  noNotes();
  const { workspace, offline } = await connected();
  offline(true);
  let threw = false;
  try {
    workspace.rescue("MAIN", "typed on a train");
  } catch {
    threw = true;
  }
  await tick();
  return { threw, notes: listStashed("WS-1").map((note) => note.text) };
};

/**
 * One note of each kind, left by a session that never came back, and what
 * the next one makes of them.
 */
export const recovering = async () => {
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

  const moved = { content_version: "V-2" };
  const { workspace, requests } = await connected({
    tree: [
      entry("MAIN", "main.py"),
      entry("SAME", "same.py", moved),
      entry("THEIRS", "theirs.py", moved),
      entry("BROKEN", "broken.py", moved),
      entry("STALE", "stale.py"),
    ],
    files: {
      "SAME@V-2": text("the same"),
      "THEIRS@V-2": text("theirs"),
      "BROKEN@V-2": new Error("503"),
    },
  });
  const recovery = await workspace.recovered();
  await tick();
  return {
    ...recovery,
    sent: requests.map(wire),
    notesLeft: listStashed("WS-1").map((one) => one.entry),
  };
};

// ── restore and drafts ──────────────────────────────────────────────────────

/** An old version put back, as an ordinary write, on a file a document speaks for. */
export const restoring = async () => {
  const { workspace, requests } = await connected({
    shared: (id) => id === "MAIN",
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
export const restoringBytes = async () => {
  const { workspace, requests } = await connected({
    files: { "MAIN@PIC": { kind: "binary", bytes: new Uint8Array([1]), mime: "image/png" } },
  });
  try {
    await workspace.restore("MAIN", "PIC");
    return { refused: "no", sent: requests.length };
  } catch (error) {
    return { refused: (error as Error).message.split(",")[0], sent: requests.length };
  }
};

/** A draft, then the write that shares the same work. */
export const keeping = async () => {
  const memory = createInMemoryStorage();
  const { workspace, requests } = await connected({
    answer: (request) => ((request as Write).draft ? { rejected: false, draft: true } : { rejected: false }),
    kept: memory.outboxStore,
  });
  const draft = workspace.keep("MAIN", "reached nobody");
  const answer = await draft.settled;
  await tick();
  const queuedAfterDraft = memory.restoreOutbox().entries.length;
  const recorded = memory.restoreOutbox().answeredTransactions.includes(draft.transaction);
  await workspace.write("main.py", "reached everybody").settled;
  return {
    answer,
    queuedAfterDraft,
    recorded,
    read: body(await workspace.read("main.py")),
    wire: requests.map(wire),
  };
};

/** The file is deleted underneath somebody, and their unstored work is kept by entry. */
export const keepingADeletedFile = async () => {
  const { workspace, requests, push } = await connected();
  const removing = workspace.remove("main.py");
  await removing.settled;
  push({ type: "delete", id: "MAIN", transaction: removing.transaction, value: true });
  await tick();
  const pathGone = workspace.index().at("main.py") === undefined;
  await workspace.keep("MAIN", "unstored work").settled;
  return { pathGone, kept: wire(requests[1]!) };
};

// ── content, across writes ──────────────────────────────────────────────────

/** What a file reads as while its write is queued, once the stream carries it, and once somebody else writes. */
export const readingAcrossWrites = async () => {
  const { workspace, contentReads, push } = await connected({ files: { "MAIN@THEIRS": text("their text") } });
  const asking = () => contentReads.filter((id) => id === "MAIN").length;
  const writing = workspace.write("main.py", "new text");
  await writing.settled;
  const whileQueued = body(await workspace.read("main.py"));
  const before = asking();
  push({ type: "write", id: "MAIN", transaction: writing.transaction });
  await tick();
  const ownConfirmed = body(workspace.holding("main.py"));
  const askedForOwn = asking() - before;
  push({ type: "write", id: "MAIN", transaction: "THEIRS" });
  await tick();
  return {
    whileQueued,
    ownConfirmed,
    askedForOwn,
    afterTheirs: body(await workspace.read("main.py")),
  };
};

/** A version only this client holds, and one only the server does. */
export const atVersions = async () => {
  const { workspace, contentReads } = await connected({ files: { "MAIN@V-0": text("older") } });
  const writing = workspace.write("main.py", "only here");
  await writing.settled; // answered; queued until the stream carries it
  const before = contentReads.length;
  const payload = await workspace.at("MAIN", writing.transaction);
  const askedForQueued = contentReads.length - before;
  return { queued: payload, askedForQueued, older: await workspace.at("MAIN", "V-0") };
};

/** A binary write's bytes are stored, under the hash the write names, before the write goes. */
export const writingBytes = async () => {
  const { workspace, transport, requests, calls } = await connected();
  const order: string[] = [];
  const submit = transport.submit;
  transport.submit = (...args) => (order.push(`submit after ${calls.length} stored`), submit(...args));
  await workspace.write("main.py", new Uint8Array([104, 105]), "application/octet-stream").settled;
  const [, , storedBytes, , mime] = calls.find(([method]) => method === "store") ?? [];
  const { content } = requests[0] as Write;
  return {
    order,
    stored: { mime },
    content: content.type === "binary" ? { ...content, hash: content.hash === storedBytes } : content,
  };
};

/**
 * A file made, showing, and typed into while the server is slow to answer
 * the create: what is on the wire before that answer, and after.
 */
export const writingWhileCreating = async () => {
  let answerTheCreate = () => {};
  const createAnswered = new Promise<void>((go) => (answerTheCreate = go));
  const { workspace, requests } = await connected({
    answer: async (request) => (request.op === "create" && (await createAnswered), { rejected: false }),
  });
  const creation = workspace.create("lib/new.py", "");
  await tick(); // captured, sent, and showing -- not yet answered
  const typing = workspace.write("lib/new.py", "typed");
  await tick();
  const beforeTheAnswer = requests.map(({ op }) => op);
  answerTheCreate();
  await typing.settled;
  const write = requests[1] as Write | undefined;
  return {
    beforeTheAnswer,
    afterTheAnswer: requests.map(({ op }) => op),
    against: write?.content_version === creation.transaction ? "the create" : write?.content_version,
  };
};

/** A file made, then written by path on the very next line: what goes out, and for which entry. */
export const writingOnTheNextLine = async () => {
  const { workspace, requests } = await connected();
  const creation = workspace.create("lib/new.py", "");
  const typing = workspace.write("lib/new.py", "typed at once");
  await Promise.all([creation.settled, typing.settled]);
  // Sorted: both creates hash their payload first, and which finishes first varies.
  return requests
    .map((request) => ({ op: request.op, entry: request.id === creation.entry ? "the one made" : "another" }))
    .sort((a, b) => (a.op + a.entry).localeCompare(b.op + b.entry));
};

/** A path nobody holds is a create, whichever method asked for it. */
export const writingANewPath = async () => {
  const { workspace, requests } = await connected();
  await workspace.write("lib/fresh.py", "x").settled;
  const request = requests[0] as Submitted & { name: string; parent: string; type: string };
  return { op: request.op, type: request.type, name: request.name, parent: request.parent, paths: workspace.index().paths().sort() };
};

/** A folder and a delete: the folder shows at once, the delete presents every token it saw. */
export const foldersAndDeletes = async () => {
  const { workspace, requests } = await connected();
  const creation = workspace.folder("lib/sub");
  const paths = workspace.index().paths().sort();
  await creation.settled;
  await workspace.remove("main.py").settled;
  const [create, remove] = requests as [Submitted & Record<string, unknown>, Submitted & Record<string, unknown>];
  return {
    shown: paths,
    create: { op: create.op, type: create.type, name: create.name, parent: create.parent, content: create.content },
    remove: { op: remove.op, id: remove.id, seen: remove.seen },
  };
};

/** The write a shared document makes, by entry, after the file was renamed under it. */
export const sharing = async () => {
  const { workspace, requests, push } = await connected({ shared: (id) => id === "MAIN" });
  push({ type: "name", id: "MAIN", transaction: "V-2", value: "renamed.py" });
  await tick();
  await workspace.shares("MAIN", "from the room", undefined, { inRoom: true }).settled;
  await workspace.shares("MAIN", "from a panel").settled;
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
export const historyOf = async (asking: "first" | "offline" | "later") => {
  const { workspace, offline } = await connected();
  if (asking === "offline") offline(true);
  const writing = workspace.write("main.py", "not yet sent");
  await writing.settled.catch(() => undefined);
  const page = await workspace.history("MAIN", asking === "later" ? { before: "V-1" } : {});
  return {
    ...page,
    versions: page.versions.map((one) => ({
      transaction: one.transaction === writing.transaction ? "the write" : one.transaction,
      standing: one.standing,
    })),
  };
};

// ── reconnecting ────────────────────────────────────────────────────────────

/**
 * A write made offline, then the connection back: what Initialize is shown,
 * what is still written down afterwards, and whether anything went twice.
 */
export const replayedOnReconnect = async () => {
  const memory = createInMemoryStorage();
  const { workspace, requests, presentations, offline } = await connected({ kept: memory.outboxStore });
  offline(true);
  const writing = workspace.write("main.py", "typed offline");
  const caller = await writing.settled.then(
    () => "answered",
    (error: Error) => error.message,
  );
  const keptWhileOffline = memory.restoreOutbox().entries.map(({ request }) => request.transaction === writing.transaction);
  offline(false);
  workspace.nudge();
  await tick(60);
  return {
    caller,
    keptWhileOffline,
    replayed: presentations.at(-1)?.map((request) => ({ ...wire(request), mine: request.transaction === writing.transaction })),
    keptAfterwards: memory.restoreOutbox().entries.length,
    recorded: memory.restoreOutbox().answeredTransactions.includes(writing.transaction),
    sentByThePump: requests.length,
  };
};

/** A queued write as a previous page load left it: its text in the byte store, under `content`. */
const leftBehind = (id: string, transaction: string, content: string) =>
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
  const { presentations, requests } = await connected({
    tree: [entry("MAIN", "main.py"), entry("NOTES", "notes.md")],
    bytes,
    restored: {
      entries: [leftBehind("MAIN", "TX-KEPT", digest), leftBehind("NOTES", "TX-LOST", "no-such-digest")],
      answeredTransactions: [],
    },
    lost: (entries) => void lostPaths.push(...entries.map(({ transaction }) => transaction)),
  });
  await tick();
  return {
    presented: presentations[0]?.map((request) => ({ transaction: request.transaction, ...wire(request) })),
    lost: lostPaths,
    sentByThePump: requests.length,
  };
};

/** How many times Initialize runs again after one refusal, by the route the refused request took. */
export const startsOver = async (reason: string, via: "move" | "write") => {
  const { workspace, presentations } = await connected({ answer: () => ({ rejected: true, reason }) });
  const before = presentations.length;
  const going = via === "move" ? workspace.move("main.py", "lib/main.py") : workspace.write("main.py", "x");
  await going.settled;
  await tick(60);
  return { reconciled: presentations.length - before };
};

// ── the room host ───────────────────────────────────────────────────────────

/** Opening a room on a file made a moment ago: nothing is asked until the server has heard of it. */
export const roomForANewFile = async () => {
  const { workspace, calls, push } = await connected();
  const creation = workspace.create("lib/new.py", "hi");
  await creation.settled;
  const settling = workspace.room.settle(creation.entry);
  await tick();
  const beforeTheStream = calls.filter(([method]) => method === "settleRoom").length;
  push({ type: "create", id: creation.entry, transaction: creation.transaction, value: entry(creation.entry, "new.py", { parent: "LIB" }) });
  const answer = await settling;
  return {
    beforeTheStream,
    answer,
    asked: calls.filter(([method]) => method === "settleRoom").map(([, ws, id]) => [ws, id === creation.entry]),
  };
};

/** The same wait, ended by a reconnect whose snapshot names the entry rather than by its event. */
export const roomAfterAReconnect = async () => {
  const { workspace, calls, tree } = await connected();
  const creation = workspace.create("lib/new.py", "hi");
  await creation.settled;
  const settling = workspace.room.settle(creation.entry);
  await tick();
  const beforeTheSnapshot = calls.filter(([method]) => method === "settleRoom").length;
  tree.push(entry(creation.entry, "new.py", { parent: "LIB" }));
  workspace.nudge();
  return { beforeTheSnapshot, answer: await settling };
};

/** A create the server refused is never confirmed: the wait gives up at thirty seconds and asks anyway. */
export const roomGivesUp = async () => {
  const { workspace, calls } = await connected({
    answer: (request) => (request.op === "create" ? { rejected: true, reason: "no such parent" } : { rejected: false }),
  });
  const creation = workspace.create("lib/new.py", "hi");
  await creation.settled;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const contentReads = () => calls.filter(([method]) => method === "settleRoom").length;
  const settling = workspace.room.settle(creation.entry);
  await vi.advanceTimersByTimeAsync(29_999);
  const justBefore = contentReads();
  await vi.advanceTimersByTimeAsync(1);
  const answer = await settling;
  return { justBefore, atThirtySeconds: contentReads(), answer };
};

/** The rest of the room host, and a settle for an entry the server already holds. */
export const roomCalls = async () => {
  const { workspace, calls } = await connected();
  const version = await workspace.room.settle("MAIN");
  await workspace.room.warm("MAIN");
  await workspace.room.stored("MAIN", "V-2");
  await workspace.room.handOver("MAIN", new Uint8Array([1, 2, 3]));
  return {
    settled: version,
    calls: calls.map((call) => call.map((one) => (one instanceof Uint8Array ? [...one] : one))),
  };
};

// ── everything else that is passed through ──────────────────────────────────

/** Assets named by their sha256, and drafts cleared, scoped to this workspace. */
export const forwarded = async () => {
  const { workspace, calls } = await connected();
  const digest = await workspace.assets.put(new Uint8Array([97, 98, 99]), "image/png", "whiteboard");
  const blob = await workspace.assets.get(digest);
  await workspace.cleared(["TX-1", "TX-2"]);
  return {
    digest,
    blob: blob instanceof Blob,
    calls: calls.map((call) => call.map((one) => (one instanceof Uint8Array ? [...one] : one))),
  };
};

/** `told.offset` as one of: left out, filled in with this machine's, or the caller's own. */
const offsetOf = (page: unknown) => {
  const stamped = (page as { offset?: number }).offset;
  return stamped === undefined ? "absent" : stamped === offset() ? "filled" : stamped;
};

/** The tutor's calls: what a question is sent with when the caller leaves things out, and when it does not. */
export const tutoring = async () => {
  const { workspace, calls } = await connected();
  await workspace.tutor.ask({ text: "why?" } as never);
  await workspace.tutor.ask({ text: "why?" } as never);
  await workspace.tutor.ask({ text: "again", message_id: "M-1", offset: 61 } as never);
  workspace.tutor.hear("K");
  await workspace.tutor.submitToolAnswer("K", "C-1", { ok: true } as never);
  await workspace.tutor.submitCardChoice({ message_id: "M-1", call: "C-1", choice: "dismissed" });
  await workspace.tutor.transcript({ limit: 5 });
  const [first, second, third] = calls.filter(([method]) => method === "ask").map(([, , query]) => query as { message_id: string });
  return {
    minted: [typeof first?.message_id, first?.message_id !== second?.message_id],
    offsets: [offsetOf(first), offsetOf(third)],
    given: third?.message_id,
    rest: calls.filter(([method]) => method !== "ask"),
  };
};

// ── snapshot ──────────────────────────────────────────────────────────────────

/**
 * A server that holds its answer to every write until told, so a test can
 * look at what has gone out while a write is still in flight.
 */
const holdingWrites = (ruling: Response = { rejected: false }) => {
  const payload: (() => void)[] = [];
  const answer: Answering = (request) =>
    request.op === "write"
      ? new Promise<Response>((response) => payload.push(() => response(ruling)))
      : { rejected: false };
  const release = async () => {
    payload.splice(0).forEach((response) => response());
    await tick();
  };
  return { answer, release };
};

type Named = { op: string; content?: string | null; entries?: string[] };
const named = (request: Submitted): Named => {
  if (request.op !== "snapshot") return { op: request.op };
  const entries = (request as Submitted & { entries: { id: string; content_version: string | null }[] }).entries;
  return { op: "snapshot", content: entries[0]?.content_version, entries: entries.map((one) => one.id) };
};

/**
 * A snapshot taken while a write to the file is still in flight: what had
 * gone out before the write was answered, and what the snapshot named once
 * it went -- `"the write"` for the write's own transaction.
 */
export const snapshotBehindAWrite = async (ruling: "accepted" | "refused") => {
  const { answer, release } = holdingWrites(
    ruling === "accepted" ? { rejected: false } : { rejected: true, reason: "stale" },
  );
  const { workspace, requests } = await connected({ answer });
  const write = workspace.write("main.py", "typed just now");
  await tick();
  const submission = workspace.snapshot(["MAIN"]);
  await tick();
  const beforeTheAnswer = requests.map((one) => one.op);
  await release();
  const response = await submission.settled;
  const snapshot = named(requests.find((one) => one.op === "snapshot")!);
  return {
    beforeTheAnswer,
    after: requests.map((one) => one.op),
    named: snapshot.content === write.transaction ? "the write" : snapshot.content,
    rejected: response.rejected,
  };
};

/** A write the caller has only just made, named through `stored`. */
export const snapshotOfStored = async () => {
  const { answer, release } = holdingWrites();
  const { workspace, requests } = await connected({ answer });
  const draft = workspace.keep("MAIN", "kept as a draft");
  const submission = workspace.snapshot(["MAIN"], { stored: new Map([["MAIN", draft.transaction]]) });
  await tick();
  const beforeTheAnswer = requests.map((one) => one.op);
  await release();
  await submission.settled;
  const snapshot = named(requests.find((one) => one.op === "snapshot")!);
  return { beforeTheAnswer, named: snapshot.content === draft.transaction ? "the draft" : snapshot.content };
};

/** Nothing of this client's own in the way: it goes at once, as it always did. */
export const snapshotWithNothingToWaitFor = async () => {
  const { workspace, requests } = await connected();
  workspace.snapshot(["MAIN"]);
  return named(requests[0]);
};

/** `confirmedOnly` names what the server has confirmed, and waits for nothing. */
export const snapshotConfirmedOnly = async () => {
  const { answer } = holdingWrites();
  const { workspace, requests } = await connected({ answer });
  workspace.write("main.py", "typed just now");
  await tick();
  workspace.snapshot(["MAIN"], { confirmedOnly: true });
  return named(requests.find((one) => one.op === "snapshot")!);
};

/**
 * A write that is never answered, and a create that never is either: after
 * the wait, the file is named at its confirmed version and the new file is
 * left out -- the server has heard of neither.
 */
export const snapshotGivesUpWaiting = async () => {
  const never: Answering = (request) =>
    request.op === "snapshot" ? { rejected: false } : new Promise<Response>(() => {});
  const { workspace, requests } = await connected({ answer: never, snapshotWaits: 50 });
  workspace.write("main.py", "typed just now");
  const creation = workspace.create("lib/new.py", "brand new");
  await tick();
  const submission = workspace.snapshot(["MAIN", creation.entry]);
  await tick();
  const waited = !requests.some((one) => one.op === "snapshot");
  await submission.settled;
  return { waited, ...named(requests.find((one) => one.op === "snapshot")!) };
};
