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
import type { Metadata, Response, StreamEvent, Submitted, Write } from "./contract";
import { entry, folder } from "./fixtures.harness";
import { remembering } from "./kept";
import { offset } from "./minted";
import type { Entry } from "./outbox";
import { forget, stash, stashed, STALE_MS } from "./stash";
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

const text = (said: string): Payload => ({ kind: "text", text: said });

const server = ({
  answer = () => ({ rejected: false }),
  tree = [entry("MAIN", "main.py"), folder("LIB", "lib")],
  files = {},
}: Server = {}) => {
  const sent: Submitted[] = [];
  const asked: string[] = [];
  /** What each Initialize was presented, in order: one list per reconcile. */
  const presented: Submitted[][] = [];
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
      presented.push(outbox),
      {
        token: "T",
        entries: tree.map((one) => ({ ...one })),
        applied: outbox.map(({ transaction }) => transaction),
        rejected: [],
      }
    ),
    submit: async (_: string, request: Submitted) => {
      if (down) throw new Error("offline");
      sent.push(request);
      return answer(request);
    },
    content: async (_: string, id: string, version: string) => {
      asked.push(id);
      const held = files[`${id}@${version}`] ?? text(`server's ${id}`);
      if (held instanceof Error) throw held;
      return held;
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
    toolAnswered: logged("toolAnswered"),
    conversation: logged("conversation"),
  } as unknown as Transport;

  const push = (event: Partial<StreamEvent>) =>
    stream?.event({ transaction: "T", value: null, ...event } as StreamEvent);
  /** Requests fail as a dropped connection does. The stream is left as it was. */
  const offline = (is: boolean) => void (down = is);
  return { transport, sent, asked, presented, calls, tree, push, offline };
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

const said = (payload: Payload | undefined) => (payload?.kind === "text" ? payload.text : undefined);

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
  const tidy = () => stashed("WS-1").forEach((note) => forget("WS-1", note.entry));
  tidy();
  onTestFinished(tidy);
};

/** What a fresh client sees once it has reconciled: the server's tree, and its files' text. */
export const opened = async () => {
  const { workspace, asked } = await connected();
  return {
    paths: workspace.index().paths().sort(),
    read: (await workspace.read("main.py"))?.kind === "text",
    asked,
  };
};

/**
 * A create, from the moment it is asked for until the stream carries it:
 * the ids come back at once, the entry shows before the server has answered,
 * reads back without asking anybody, and the confirmation that cancels the
 * overlay is announced as acceptance and nothing else.
 */
export const creating = async () => {
  const { workspace, heard, sent, asked, push } = await connected();
  heard.length = 0;
  const made = workspace.create("lib/new.py", "hi");
  const synchronous = typeof made.entry === "string" && typeof made.transaction === "string";
  await tick();
  const shown = workspace.index().paths().sort();
  const appeared = heard.flat().filter((one) => one.kind === "appeared" && one.by === made.transaction).length;
  const readBack = await workspace.read("lib/new.py");
  await made.settled;
  heard.length = 0;
  const request = sent[0] as Submitted & { name: string; parent: string };
  push({
    type: "create",
    id: made.entry,
    transaction: made.transaction,
    value: {
      ...entry(made.entry, "new.py", { parent: "LIB" }),
      name_version: made.transaction,
      parent_version: made.transaction,
      deleted_version: made.transaction,
      content_version: made.transaction,
    } as Metadata,
  });
  await tick();
  return {
    synchronous,
    shown,
    appeared,
    sent: { op: request.op, name: request.name, parent: request.parent },
    readBack: readBack?.kind === "text" ? readBack.text : undefined,
    // what warming fetched for the files already there is not this read
    askedTheServer: asked.filter((id) => id === made.entry).length,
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
  const { workspace, transport, sent } = await connected();
  let notesWhenAsked = -1;
  let keepalive: boolean | undefined;
  const submit = transport.submit;
  transport.submit = (workspace, request, options) => {
    notesWhenAsked = stashed("WS-1").length;
    keepalive = options?.keepalive;
    return submit(workspace, request, options);
  };
  workspace.rescue("MAIN", "the last few seconds");
  const beforeYielding = sent.length;
  await tick();
  const [note] = stashed("WS-1");
  return {
    notesWhenAsked,
    beforeYielding,
    keepalive,
    request: { op: sent[0]?.op, ...wire(sent[0]!) },
    note: { entry: note?.entry, basis: note?.basis, text: note?.text },
  };
};

/** A folder and an entry nobody has heard of have no token to follow: nothing is kept or sent. */
export const rescuingNothing = async () => {
  noNotes();
  const { workspace, sent } = await connected();
  workspace.rescue("LIB", "a folder has no text");
  workspace.rescue("NOPE", "never heard of it");
  await tick();
  return { sent: sent.length, notes: stashed("WS-1").length };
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
  return { threw, notes: stashed("WS-1").map((note) => note.text) };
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
  note("STALE", "a fortnight ago", STALE_MS + 1); // nobody has written since, but long ago

  const moved = { content_version: "V-2" };
  const { workspace, sent } = await connected({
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
    sent: sent.map(wire),
    notesLeft: stashed("WS-1").map((one) => one.entry),
  };
};

// ── restore and drafts ──────────────────────────────────────────────────────

/** An old version put back, as an ordinary write, on a file a document speaks for. */
export const restoring = async () => {
  const { workspace, sent } = await connected({
    shared: (id) => id === "MAIN",
    files: { "MAIN@V-0": text("what it said then") },
  });
  const restored = await workspace.restore("MAIN", "V-0");
  const answer = await restored.settled;
  return {
    request: { op: sent[0]?.op, ...wire(sent[0]!) },
    sameTransaction: sent[0]?.transaction === restored.transaction,
    rejected: answer.rejected,
  };
};

/** A binary version cannot be put back by a write. */
export const restoringBytes = async () => {
  const { workspace, sent } = await connected({
    files: { "MAIN@PIC": { kind: "binary", bytes: new Uint8Array([1]), mime: "image/png" } },
  });
  try {
    await workspace.restore("MAIN", "PIC");
    return { refused: "no", sent: sent.length };
  } catch (error) {
    return { refused: (error as Error).message.split(",")[0], sent: sent.length };
  }
};

/** A draft, then the write that shares the same work. */
export const keeping = async () => {
  const memory = remembering();
  const { workspace, sent } = await connected({
    answer: (request) => ((request as Write).draft ? { rejected: false, draft: true } : { rejected: false }),
    kept: memory.kept,
  });
  const draft = workspace.keep("MAIN", "reached nobody");
  const answer = await draft.settled;
  await tick();
  const queuedAfterDraft = memory.restored().entries.length;
  const recorded = memory.restored().recorded.includes(draft.transaction);
  await workspace.write("main.py", "reached everybody").settled;
  return {
    answer,
    queuedAfterDraft,
    recorded,
    read: said(await workspace.read("main.py")),
    wire: sent.map(wire),
  };
};

/** The file is deleted underneath somebody, and their unstored work is kept by entry. */
export const keepingADeletedFile = async () => {
  const { workspace, sent, push } = await connected();
  const removing = workspace.remove("main.py");
  await removing.settled;
  push({ type: "delete", id: "MAIN", transaction: removing.transaction, value: true });
  await tick();
  const pathGone = workspace.index().at("main.py") === undefined;
  await workspace.keep("MAIN", "unstored work").settled;
  return { pathGone, kept: wire(sent[1]!) };
};

// ── content, across writes ──────────────────────────────────────────────────

/** What a file reads as while its write is queued, once the stream carries it, and once somebody else writes. */
export const readingAcrossWrites = async () => {
  const { workspace, asked, push } = await connected({ files: { "MAIN@THEIRS": text("their text") } });
  const asking = () => asked.filter((id) => id === "MAIN").length;
  const writing = workspace.write("main.py", "new text");
  await writing.settled;
  const whileQueued = said(await workspace.read("main.py"));
  const before = asking();
  push({ type: "write", id: "MAIN", transaction: writing.transaction });
  await tick();
  const ownConfirmed = said(workspace.holding("main.py"));
  const askedForOwn = asking() - before;
  push({ type: "write", id: "MAIN", transaction: "THEIRS" });
  await tick();
  return {
    whileQueued,
    ownConfirmed,
    askedForOwn,
    afterTheirs: said(await workspace.read("main.py")),
  };
};

/** A version only this client holds, and one only the server does. */
export const atVersions = async () => {
  const { workspace, asked } = await connected({ files: { "MAIN@V-0": text("older") } });
  const writing = workspace.write("main.py", "only here");
  await writing.settled; // answered; queued until the stream carries it
  const before = asked.length;
  const queued = await workspace.at("MAIN", writing.transaction);
  const askedForQueued = asked.length - before;
  return { queued, askedForQueued, older: await workspace.at("MAIN", "V-0") };
};

/** A binary write's bytes are stored, under the hash the write names, before the write goes. */
export const writingBytes = async () => {
  const { workspace, transport, sent, calls } = await connected();
  const order: string[] = [];
  const submit = transport.submit;
  transport.submit = (...args) => (order.push(`submit after ${calls.length} stored`), submit(...args));
  await workspace.write("main.py", new Uint8Array([104, 105]), "application/octet-stream").settled;
  const [, , stored, , mime] = calls.find(([method]) => method === "store") ?? [];
  const { content } = sent[0] as Write;
  return {
    order,
    stored: { mime },
    content: content.type === "binary" ? { ...content, hash: content.hash === stored } : content,
  };
};

/**
 * A file made, showing, and typed into while the server is slow to answer
 * the create: what is on the wire before that answer, and after.
 */
export const writingWhileCreating = async () => {
  let answerTheCreate = () => {};
  const createAnswered = new Promise<void>((go) => (answerTheCreate = go));
  const { workspace, sent } = await connected({
    answer: async (request) => (request.op === "create" && (await createAnswered), { rejected: false }),
  });
  const made = workspace.create("lib/new.py", "");
  await tick(); // captured, sent, and showing -- not yet answered
  const typing = workspace.write("lib/new.py", "typed");
  await tick();
  const beforeTheAnswer = sent.map(({ op }) => op);
  answerTheCreate();
  await typing.settled;
  const write = sent[1] as Write | undefined;
  return {
    beforeTheAnswer,
    afterTheAnswer: sent.map(({ op }) => op),
    against: write?.content_version === made.transaction ? "the create" : write?.content_version,
  };
};

/** A file made, then written by path on the very next line: what goes out, and for which entry. */
export const writingOnTheNextLine = async () => {
  const { workspace, sent } = await connected();
  const made = workspace.create("lib/new.py", "");
  const typing = workspace.write("lib/new.py", "typed at once");
  await Promise.all([made.settled, typing.settled]);
  // Sorted: both creates hash their payload first, and which finishes first varies.
  return sent
    .map((request) => ({ op: request.op, entry: request.id === made.entry ? "the one made" : "another" }))
    .sort((a, b) => (a.op + a.entry).localeCompare(b.op + b.entry));
};

/** A path nobody holds is a create, whichever method asked for it. */
export const writingANewPath = async () => {
  const { workspace, sent } = await connected();
  await workspace.write("lib/fresh.py", "x").settled;
  const request = sent[0] as Submitted & { name: string; parent: string; type: string };
  return { op: request.op, type: request.type, name: request.name, parent: request.parent, paths: workspace.index().paths().sort() };
};

/** A folder and a delete: the folder shows at once, the delete presents every token it saw. */
export const foldersAndDeletes = async () => {
  const { workspace, sent } = await connected();
  const made = workspace.folder("lib/sub");
  const shown = workspace.index().paths().sort();
  await made.settled;
  await workspace.remove("main.py").settled;
  const [create, remove] = sent as [Submitted & Record<string, unknown>, Submitted & Record<string, unknown>];
  return {
    shown,
    create: { op: create.op, type: create.type, name: create.name, parent: create.parent, content: create.content },
    remove: { op: remove.op, id: remove.id, seen: remove.seen },
  };
};

/** The write a shared document makes, by entry, after the file was renamed under it. */
export const sharing = async () => {
  const { workspace, sent, push } = await connected({ shared: (id) => id === "MAIN" });
  push({ type: "name", id: "MAIN", transaction: "V-2", value: "renamed.py" });
  await tick();
  await workspace.shares("MAIN", "from the room", undefined, { inRoom: true }).settled;
  await workspace.shares("MAIN", "from a panel").settled;
  return {
    paths: workspace.index().paths().sort(),
    wire: sent.map((request) => {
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
  const told = await workspace.history("MAIN", asking === "later" ? { before: "V-1" } : {});
  return {
    ...told,
    versions: told.versions.map((one) => ({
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
  const memory = remembering();
  const { workspace, sent, presented, offline } = await connected({ kept: memory.kept });
  offline(true);
  const writing = workspace.write("main.py", "typed offline");
  const caller = await writing.settled.then(
    () => "answered",
    (error: Error) => error.message,
  );
  const keptWhileOffline = memory.restored().entries.map(({ request }) => request.transaction === writing.transaction);
  offline(false);
  workspace.nudge();
  await tick(60);
  return {
    caller,
    keptWhileOffline,
    replayed: presented.at(-1)?.map((request) => ({ ...wire(request), mine: request.transaction === writing.transaction })),
    keptAfterwards: memory.restored().entries.length,
    recorded: memory.restored().recorded.includes(writing.transaction),
    sentByThePump: sent.length,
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
  const lost: string[] = [];
  const { presented, sent } = await connected({
    tree: [entry("MAIN", "main.py"), entry("NOTES", "notes.md")],
    bytes,
    restored: {
      entries: [leftBehind("MAIN", "TX-KEPT", digest), leftBehind("NOTES", "TX-LOST", "no-such-digest")],
      recorded: [],
    },
    lost: (entries) => void lost.push(...entries.map(({ transaction }) => transaction)),
  });
  await tick();
  return {
    presented: presented[0]?.map((request) => ({ transaction: request.transaction, ...wire(request) })),
    lost,
    sentByThePump: sent.length,
  };
};

/** How many times Initialize runs again after one refusal, by the route the refused request took. */
export const startsOver = async (reason: string, via: "move" | "write") => {
  const { workspace, presented } = await connected({ answer: () => ({ rejected: true, reason }) });
  const before = presented.length;
  const going = via === "move" ? workspace.move("main.py", "lib/main.py") : workspace.write("main.py", "x");
  await going.settled;
  await tick(60);
  return { reconciled: presented.length - before };
};

// ── the room host ───────────────────────────────────────────────────────────

/** Opening a room on a file made a moment ago: nothing is asked until the server has heard of it. */
export const roomForANewFile = async () => {
  const { workspace, calls, push } = await connected();
  const made = workspace.create("lib/new.py", "hi");
  await made.settled;
  const settling = workspace.room.settle(made.entry);
  await tick();
  const beforeTheStream = calls.filter(([method]) => method === "settleRoom").length;
  push({ type: "create", id: made.entry, transaction: made.transaction, value: entry(made.entry, "new.py", { parent: "LIB" }) });
  const answer = await settling;
  return {
    beforeTheStream,
    answer,
    asked: calls.filter(([method]) => method === "settleRoom").map(([, ws, id]) => [ws, id === made.entry]),
  };
};

/** The same wait, ended by a reconnect whose snapshot names the entry rather than by its event. */
export const roomAfterAReconnect = async () => {
  const { workspace, calls, tree } = await connected();
  const made = workspace.create("lib/new.py", "hi");
  await made.settled;
  const settling = workspace.room.settle(made.entry);
  await tick();
  const beforeTheSnapshot = calls.filter(([method]) => method === "settleRoom").length;
  tree.push(entry(made.entry, "new.py", { parent: "LIB" }));
  workspace.nudge();
  return { beforeTheSnapshot, answer: await settling };
};

/** A create the server refused is never confirmed: the wait gives up at thirty seconds and asks anyway. */
export const roomGivesUp = async () => {
  const { workspace, calls } = await connected({
    answer: (request) => (request.op === "create" ? { rejected: true, reason: "no such parent" } : { rejected: false }),
  });
  const made = workspace.create("lib/new.py", "hi");
  await made.settled;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const asked = () => calls.filter(([method]) => method === "settleRoom").length;
  const settling = workspace.room.settle(made.entry);
  await vi.advanceTimersByTimeAsync(29_999);
  const justBefore = asked();
  await vi.advanceTimersByTimeAsync(1);
  const answer = await settling;
  return { justBefore, atThirtySeconds: asked(), answer };
};

/** The rest of the room host, and a settle for an entry the server already holds. */
export const roomCalls = async () => {
  const { workspace, calls } = await connected();
  const settled = await workspace.room.settle("MAIN");
  await workspace.room.warm("MAIN");
  await workspace.room.stored("MAIN", "V-2");
  await workspace.room.handOver("MAIN", new Uint8Array([1, 2, 3]));
  return {
    settled,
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
const offsetOf = (told: unknown) => {
  const given = (told as { offset?: number }).offset;
  return given === undefined ? "absent" : given === offset() ? "filled" : given;
};

/** The tutor's calls: what a question is sent with when the caller leaves things out, and when it does not. */
export const tutoring = async () => {
  const { workspace, calls } = await connected();
  await workspace.tutor.ask({ text: "why?" } as never);
  await workspace.tutor.ask({ text: "why?" } as never);
  await workspace.tutor.ask({ text: "again", message: "M-1", offset: 61 } as never);
  workspace.tutor.hear("K");
  await workspace.tutor.toolAnswered("K", "C-1", { ok: true } as never);
  await workspace.tutor.said({ limit: 5 });
  const [first, second, third] = calls.filter(([method]) => method === "ask").map(([, , asking]) => asking as { message: string });
  return {
    minted: [typeof first?.message, first?.message !== second?.message],
    offsets: [offsetOf(first), offsetOf(third)],
    given: third?.message,
    rest: calls.filter(([method]) => method !== "ask"),
  };
};

// ── snapshot ──────────────────────────────────────────────────────────────────

/**
 * A server that holds its answer to every write until told, so a test can
 * look at what has gone out while a write is still in flight.
 */
const holdingWrites = (ruling: Response = { rejected: false }) => {
  const held: (() => void)[] = [];
  const answer: Answering = (request) =>
    request.op === "write"
      ? new Promise<Response>((answered) => held.push(() => answered(ruling)))
      : { rejected: false };
  const release = async () => {
    held.splice(0).forEach((answered) => answered());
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
  const { workspace, sent } = await connected({ answer });
  const write = workspace.write("main.py", "typed just now");
  await tick();
  const taken = workspace.snapshot(["MAIN"]);
  await tick();
  const beforeTheAnswer = sent.map((one) => one.op);
  await release();
  const answered = await taken.settled;
  const snapshot = named(sent.find((one) => one.op === "snapshot")!);
  return {
    beforeTheAnswer,
    after: sent.map((one) => one.op),
    named: snapshot.content === write.transaction ? "the write" : snapshot.content,
    rejected: answered.rejected,
  };
};

/** A write the caller has only just made, named through `stored`. */
export const snapshotOfStored = async () => {
  const { answer, release } = holdingWrites();
  const { workspace, sent } = await connected({ answer });
  const draft = workspace.keep("MAIN", "kept as a draft");
  const taken = workspace.snapshot(["MAIN"], { stored: new Map([["MAIN", draft.transaction]]) });
  await tick();
  const beforeTheAnswer = sent.map((one) => one.op);
  await release();
  await taken.settled;
  const snapshot = named(sent.find((one) => one.op === "snapshot")!);
  return { beforeTheAnswer, named: snapshot.content === draft.transaction ? "the draft" : snapshot.content };
};

/** Nothing of this client's own in the way: it goes at once, as it always did. */
export const snapshotWithNothingToWaitFor = async () => {
  const { workspace, sent } = await connected();
  workspace.snapshot(["MAIN"]);
  return named(sent[0]);
};

/** `confirmedOnly` names what the server has confirmed, and waits for nothing. */
export const snapshotConfirmedOnly = async () => {
  const { answer } = holdingWrites();
  const { workspace, sent } = await connected({ answer });
  workspace.write("main.py", "typed just now");
  await tick();
  workspace.snapshot(["MAIN"], { confirmedOnly: true });
  return named(sent.find((one) => one.op === "snapshot")!);
};

/**
 * A write that is never answered, and a create that never is either: after
 * the wait, the file is named at its confirmed version and the new file is
 * left out -- the server has heard of neither.
 */
export const snapshotGivesUpWaiting = async () => {
  const never: Answering = (request) =>
    request.op === "snapshot" ? { rejected: false } : new Promise<Response>(() => {});
  const { workspace, sent } = await connected({ answer: never, snapshotWaits: 50 });
  workspace.write("main.py", "typed just now");
  const made = workspace.create("lib/new.py", "brand new");
  await tick();
  const taken = workspace.snapshot(["MAIN", made.entry]);
  await tick();
  const waited = !sent.some((one) => one.op === "snapshot");
  await taken.settled;
  return { waited, ...named(sent.find((one) => one.op === "snapshot")!) };
};
