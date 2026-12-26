/**
 * What `room.svelte.ts`'s and `rooms.ts`'s tests call: a register of rooms
 * over a workspace, a collaboration service and a host that all answer in
 * memory, and a disk whose flush a test can hold open. Nothing is sent
 * anywhere. Imported by both as a type only.
 */
import { expect, onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import type { Change, Workspace } from "../wsfs";
import { connectToFake } from "../wsfs/workspace.harness";
import { createHost } from "./collaborator";
import { Room, type Enter, type Host, type Persist, type Provider } from "./room.svelte";
import { Rooms } from "./rooms";
import { CONTENT } from "./room-text";

/** A provider that has the document already, or never will. */
export const provider = (synced: boolean): Provider => ({
  synced,
  once: () => {},
  watch: () => () => {},
  ahead: () => false,
  waitForHandOver: async () => {},
  destroy: () => {},
});

type TestRooms = {
  rooms: Rooms;
  /** How many times a room joined the collaboration service. */
  enters: () => number;
  /** How many times a room read the file at a version. */
  reads: () => number;
};

/**
 * A register of rooms. `stop` is what putting a room's copy down does;
 * `synced` says whether each provider handed out, in turn, has the document.
 */
const createRooms = ({
  stop = async () => {},
  synced = [true],
  answered = async () => {},
  settled = () => {},
  left = () => {},
}: {
  stop?: (entry: string) => Promise<void>;
  synced?: boolean[];
  /** `Workspace.answered`: when the server has answered a transaction. */
  answered?: (transaction: string, within?: number) => Promise<void>;
  /** Told each time a room asks the host to settle it. One that throws is a host that cannot. */
  settled?: () => void;
  /** Told each time a room leaves the service. */
  left?: () => void;
} = {}): TestRooms => {
  let enterCount = 0;
  let reads = 0;
  const workspace = {
    watch: () => () => {},
    entries: () => new Map(),
    index: () => ({ paths: () => [], at: () => undefined }),
    at: async () => {
      reads += 1;
      return { kind: "text", text: "" };
    },
    answered,
  } as unknown as Workspace;
  const enter: Enter = () => {
    enterCount += 1;
    return { provider: provider(synced[enterCount - 1] ?? true), leave: left };
  };
  const host: Host = {
    settle: async () => {
      settled();
      return "V-1";
    },
    open: () => host.settle("E-1"),
    isWhole: async () => true,
    markStored: async () => {},
    handOver: async () => {},
  };
  const persist: Persist = (entry) => ({ whenLoaded: Promise.resolve(), stop: () => stop(entry) });
  const rooms = new Rooms(workspace, enter, host, persist);
  return { rooms, enters: () => enterCount, reads: () => reads };
};

/**
 * A file's tab is shut and the same file opened again while the first room
 * is still flushing to disk -- then the flush finishes.
 */
export const reopenWhileClosing = async () => {
  let finishFlush!: () => void;
  const pendingFlush = new Promise<void>((resolve) => (finishFlush = resolve));
  const { rooms } = createRooms({ stop: () => pendingFlush });
  const first = await rooms.open("E-1");
  const pendingClose = rooms.close("E-1");
  const second = await rooms.open("E-1");
  finishFlush();
  await pendingClose;
  return {
    fresh: second !== first,
    registered: rooms.get("E-1") === second,
    speaksFor: rooms.speaksFor("E-1"),
  };
};

/**
 * A file closed (or the whole workspace put away) while the host has yet to
 * answer for its room; then it answers. How often the service was joined, and
 * left, by a page that no longer shows the file.
 */
export const closeWhileOpening = async ({ everything }: { everything: boolean }) => {
  let left = 0;
  const { rooms, enters } = createRooms({ left: () => (left += 1) });
  let answer!: (version: string) => void;
  Object.assign(rooms.host, { open: () => new Promise((resolve) => (answer = resolve)) });
  let isWanted = true;
  const opening = rooms.openWhenItCan("E-1", () => isWanted);
  await vi.waitFor(() => expect(answer).toBeDefined());
  isWanted = everything;
  await (everything ? rooms.dispose() : rooms.close("E-1"));
  answer("V-1");
  const isShown = (await opening) !== undefined;
  return { isShown, stillJoined: enters() - left };
};

/** Two rooms put away together, one of whose copies cannot be flushed. */
export const disposeWithOneBrokenFlush = async () => {
  const flushedEntries: string[] = [];
  const { rooms } = createRooms({
    stop: async (entry) => {
      if (entry === "E-1") throw new Error("store already closing");
      flushedEntries.push(entry);
    },
  });
  await rooms.open("E-1");
  await rooms.open("E-2");
  const outcome = await rooms.dispose().then(
    () => "resolved",
    () => "rejected",
  );
  return { outcome, flushedEntries, roomCount: rooms.byEntry.size, gone: rooms.gone };
};

/** Two callers attach one room at once: how many times it joined the service. */
export const attachTwiceAtOnce = async () => {
  const { rooms, enters } = createRooms();
  const room = new Room("E-1", rooms);
  await Promise.all([room.attach(), room.attach()]);
  return { enterCount: enters(), attached: room.attached };
};

/**
 * The first provider never receives the document, so the first attach gives
 * up after 30s; then somebody attaches again.
 */
export const attachAgainAfterGivingUp = async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { rooms, enters } = createRooms({ synced: [false, true] });
  const room = new Room("E-1", rooms);
  const first = room.attach().then(
    () => "attached",
    (reason: Error) => reason.message,
  );
  await vi.advanceTimersByTimeAsync(30_000);
  const second = await room.attach().then(
    () => "attached",
    (reason: Error) => reason.message,
  );
  return { first: await first, second, enterCount: enters(), attached: room.attached };
};

/**
 * A room that is not attached hears that its file was written: what it read,
 * and whether it may write the file back, before and after it attaches and
 * catches up.
 */
export const hearWhileDetached = async () => {
  const { rooms, reads } = createRooms();
  const room = new Room("E-1", rooms);
  room.hear("T-2");
  await Promise.resolve();
  const readThen = reads();
  await room.attach();
  const speaksOnAttaching = room.speaks;
  await room.catchUp();
  return { readThen, speaksOnAttaching, speaksAfterCatchingUp: room.speaks };
};

/**
 * An attached room hears of a write this tab made outside it -- a restored
 * version -- while the server has not answered it yet. In what order the
 * answer came and the room asked the host to bring it up to date.
 */
export const hearOwnWriteBeforeItsAnswer = async () => {
  let answer!: () => void;
  const answer_ = new Promise<void>((resolve) => (answer = resolve));
  const happened: string[] = [];
  const { rooms } = createRooms({
    answered: (transaction) => (transaction === "T-2" ? answer_ : Promise.resolve()),
    settled: () => void happened.push("settled"),
  });
  const room = new Room("E-1", rooms);
  await room.attach();
  room.hear("T-2");
  // Long enough for the read, and for a room that does not wait to settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
  happened.push("answered");
  answer();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return happened;
};

/**
 * A room typed in and stored, before the service confirms the typing or after:
 * what was stored, whether as the room's own write that names all this
 * document holds, and what was handed over.
 */
export const storeWhileHandingOver = async ({ ahead }: { ahead: boolean }) => {
  const stored: { text: string; inRoom: boolean; saysAllItHolds: boolean }[] = [];
  const handedOver: string[] = [];
  const { rooms } = createRooms();
  Object.assign(rooms, { enter: () => ({ provider: { ...provider(true), ahead: () => ahead }, leave: () => {} }) });
  Object.assign(rooms.host, {
    handOver: async (_: string, update: Uint8Array) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, update);
      handedOver.push(doc.getText(CONTENT).toString());
    },
  });
  Object.assign(rooms.workspace, {
    writeShared: (_: string, text: string, _mime?: string, { inRoom = false, roomState = "" }: { inRoom?: boolean; roomState?: string } = {}) => {
      const named = Y.decodeStateVector(Uint8Array.from(atob(roomState), (character) => character.charCodeAt(0)));
      stored.push({ text, inRoom, saysAllItHolds: named.get(room.doc.clientID) === "typed".length });
      return { transaction: "T-1", settled: Promise.resolve({ rejected: false }) };
    },
  });
  const room = await rooms.open("E-1");
  room.text.insert(0, "typed");
  await room.send().settled;
  return { stored, handedOver };
};

/**
 * Typing the service has not confirmed, since it is away, in a room that then
 * hears of a write from outside, which the host can't carry into it for the
 * same reason. What the next store does: becomes the file, or is kept.
 */
export const storeBehindTheFile = async () => {
  const { rooms } = createRooms({
    settled: () => {
      if (isAway) throw new Error("503");
    },
  });
  let isAway = false;
  const done: string[] = [];
  Object.assign(rooms, { enter: () => ({ provider: { ...provider(true), ahead: () => isAway }, leave: () => {} }) });
  Object.assign(rooms.host, { handOver: async () => void done.push("handed over") });
  const answer = (what: string) => () => (done.push(what), { transaction: "T-3", settled: Promise.resolve({ rejected: false }) });
  Object.assign(rooms.workspace, { writeShared: answer("written over the file"), keep: answer("kept as a draft") });
  isAway = true;
  const room = new Room("E-1", rooms);
  await room.attach();
  room.text.insert(0, "typed");
  room.hear("T-2");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await room.send().settled;
  await room.dispose();
  return done;
};

/**
 * The service is away, and the host with it for a few seconds, just as a room
 * hears of a write. Nothing in the file is news to it. What a store does then,
 * and half a minute after the host is back, the service being still away.
 */
export const storeOnceTheHostIsBack = async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  let isHostAway = true;
  const { rooms } = createRooms({
    settled: () => {
      if (isHostAway) throw new Error("502");
    },
  });
  const done: string[] = [];
  const answer = (what: string) => () => (done.push(what), { transaction: "T-3", settled: Promise.resolve({ rejected: false }) });
  Object.assign(rooms.workspace, {
    entries: () => new Map([["E-1", { content_version: "V-1" }]]),
    writeShared: answer("the file"),
    keep: answer("a draft"),
  });
  let isAway = false;
  Object.assign(rooms, {
    enter: () => ({ provider: { ...provider(true), get synced() { return !isAway; }, ahead: () => isAway }, leave: () => {} }),
  });
  const room = new Room("E-1", rooms);
  await room.attach();
  room.ready = true;
  isAway = true;
  room.hear("V-1");
  await vi.advanceTimersByTimeAsync(20);
  await room.send().settled;
  isHostAway = false;
  await vi.advanceTimersByTimeAsync(30_000);
  await room.send().settled;
  await room.dispose();
  return done;
};

/**
 * A room hears of somebody's write just as the connection goes, so what is
 * typed next is kept as a draft, and its file is then closed. `minutes` later
 * the connection is back, unless `putAway` closed the workspace meanwhile.
 * `isSave`: the room had heard nothing, so what is typed is an ordinary save.
 * It waits for the connection, and is refused if somebody else, whose
 * connection is well, stored meanwhile. `isAlone`: there is nobody else.
 * `isOnline`: there is a connection all along, and the save is refused at once.
 *
 * What the file says before and after, how often the room was joined, and the
 * rooms the page is still in.
 */
export const closeWhileBehind = async ({
  minutes,
  putAway = false,
  isSave = false,
  isAlone = !isSave,
  isOnline = false,
}: {
  minutes: number;
  putAway?: boolean;
  isSave?: boolean;
  isAlone?: boolean;
  isOnline?: boolean;
}) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  onTestFinished(() => void vi.restoreAllMocks());
  let [isAway, joined, joins, file] = [false, 0, 0, "a\n"];
  const [service, copy] = [new Y.Doc(), new Y.Doc()];
  service.getText(CONTENT).insert(0, file);
  // As the client's own does, it says nothing of whether there was an answer.
  const answer = async (within = Infinity) => {
    for (const until = Date.now() + within; isAway && Date.now() < until; )
      await new Promise((resolve) => setTimeout(resolve, 500));
  };
  const theirs = () => {
    service.getText(CONTENT).insert(0, "theirs\n");
    file = service.getText(CONTENT).toString();
  };
  const { rooms } = createRooms({
    answered: async (transaction, within) => (["T-draft", "V-2"].includes(transaction) ? answer(within) : undefined),
    settled: () => {
      if (isAway) throw new Error("502");
    },
  });
  const enter: Enter = (_, doc) => {
    joined += 1;
    joins += 1;
    const isReached = !isAway;
    if (isReached) {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(service));
      Y.applyUpdate(service, Y.encodeStateAsUpdate(doc));
    }
    return { provider: { ...provider(isReached), ahead: () => isAway }, leave: () => void (joined -= 1) };
  };
  const persist: Persist = (_, doc) => {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(copy));
    return { whenLoaded: Promise.resolve(), stop: async () => Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc)) };
  };
  Object.assign(rooms, { enter, persist });
  Object.assign(rooms.workspace, {
    entries: () => new Map([["E-1", { content_version: "V-1" }]]),
    index: () => ({ paths: () => ["main.py"], at: () => ({ id: "E-1" }) }),
    read: async () => ({ kind: "text", text: file }),
    unansweredSince: () => undefined,
    keep: () => ({ transaction: "T-draft", settled: answer().then(() => ({ rejected: false })) }),
    clearDrafts: async () => {},
    // The server's rule: a save made before the file said what it does now is refused.
    writeShared: (_: string, text: string) => {
      const madeOn = file;
      const land = () => (file === madeOn ? ((file = text), { rejected: false }) : { rejected: true });
      if (!isAway) return { transaction: "V-1", settled: Promise.resolve().then(land) };
      void answer().then(land);
      return { transaction: "V-2", settled: Promise.reject(new Error("502")) };
    },
  });
  const room = await rooms.open("E-1");
  isAway = !isOnline;
  if (!isSave) room.hear("V-1");
  await vi.advanceTimersByTimeAsync(20);
  room.text.insert(2, "typed\n");
  const isDraft = room.send().held;
  if (isOnline && !isAlone) theirs();
  await rooms.close("E-1");
  if (putAway) await rooms.dispose();
  if (!isOnline && !isAlone) theirs();
  await vi.advanceTimersByTimeAsync(minutes * 60_000);
  const before = file;
  isAway = false;
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  return { isDraft, before, after: file, joins, stillJoined: joined };
};

/**
 * A file opened whose room says `room` (null: the service lost it, and has an
 * empty one). `written` is what a program adds to the file just after the room
 * is joined; the service has it once the host answers, and brings it only to
 * whoever joins after that. `filled`: the host fills a lost room when it is
 * opened a second time.
 *
 * What the document says once open, what was stored, and how many times the
 * room was joined.
 */
export const openARoom = async ({
  file,
  room,
  written,
  filled,
}: {
  file: string;
  room: string | null;
  written?: string;
  filled?: boolean;
}) => {
  const service = new Y.Doc();
  const say = (text: string) => service.getText(CONTENT).insert(service.getText(CONTENT).length, text);
  if (room !== null) {
    say(room === "" ? file : room);
    if (room === "") service.getText(CONTENT).delete(0, file.length);
  }
  let version = "V-1";
  let joins = 0;
  let opens = 0;
  const stored: string[] = [];
  const workspace = {
    watch: () => () => {},
    entries: () => new Map(),
    index: () => ({ paths: () => ["main.py"], at: () => ({ id: "E-1" }) }),
    read: async () => ({ kind: "text", text: file }),
    writeShared: (_: string, text: string) => {
      stored.push(text);
      return { transaction: "T-1", settled: Promise.resolve({ rejected: false }) };
    },
  } as unknown as Workspace;
  const enter: Enter = (_, doc) => {
    joins += 1;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(service));
    return { provider: provider(true), leave: () => {} };
  };
  const host: Host = {
    settle: async () => {
      if (written !== undefined && joins === 1 && version === "V-1") {
        file += written;
        say(written);
        version = "V-2";
      }
      return version;
    },
    open: async () => {
      opens += 1;
      if (filled && opens === 2) say(file);
      return version;
    },
    isWhole: async () => true,
    markStored: async () => {},
    handOver: async () => {},
  };
  const persist: Persist = () => ({ whenLoaded: Promise.resolve(), stop: async () => {} });
  const opened = new Rooms(workspace, enter, host, persist).open("E-1");
  const outcome = await opened.then(
    (open) => ({ text: open.text.toString() }),
    (reason: Error) => ({ failed: reason.message }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20)); // for the store, which opening does not wait for
  return { ...outcome, stored, joins };
};

/**
 * A file open on this page and still, which somebody then stores without its
 * last line, though every screen shows it: a laptop that was offline sends
 * what it had. What this page stores in the half minute after, and whether it
 * says meanwhile, and at the end, that there is text the file does not say.
 * `owedMeanwhile`: whether that is something it was asked to store itself.
 *
 * `isCarriedLate`: the host still has to put that store into the room, and
 * its line reaches this document a moment after the host says so. `isUnheard`:
 * nothing told the room of that store; it finds the file ahead when it looks.
 * `isStubborn`: whatever is stored, the server keeps another text.
 * `authorBackAfter`: the store had a line that its author's browser has yet to
 * bring to the room, and does so many ms later. Until then the host answers a
 * member who asks that the room is not whole.
 */
export const storeWhatTheFileLacks = async ({
  readonly = false,
  isLive = true,
  isCarriedLate = false,
  isUnheard = false,
  isStubborn = false,
  authorBackAfter,
}: {
  readonly?: boolean;
  isLive?: boolean;
  isCarriedLate?: boolean;
  isUnheard?: boolean;
  isStubborn?: boolean;
  authorBackAfter?: number;
} = {}) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const whole = "a\nb\n";
  let [text, version, standing] = [whole, "V-1", "V-1"];
  const stored: string[] = [];
  let hear: (changes: Change[]) => void = () => {};
  /** The file at a new version, heard as the stream says it. */
  const write = (next: string, isHeard = true) => {
    text = next;
    version = `V-${Number(version.slice(2)) + 1}`;
    if (isHeard) hear([{ kind: "write", entry: "E-1", by: version } as Change]);
  };
  const workspace = {
    watch: (listener: typeof hear) => ((hear = listener), () => {}),
    entries: () => new Map([["E-1", { content_version: version }]]),
    index: () => ({ paths: () => ["main.py"], at: () => ({ id: "E-1" }) }),
    at: async () => ({ kind: "text", text }),
    read: async () => ({ kind: "text", text }),
    readCached: () => ({ kind: "text", text }),
    readConfirmed: () => ({ kind: "text", text }),
    answered: async () => {},
    unansweredSince: () => undefined,
    writeShared: (_: string, next: string) => {
      stored.push(next);
      const settled = Promise.resolve().then(() => {
        write(isStubborn ? "a\n" : next);
        standing = version;
        return { rejected: false };
      });
      return { transaction: `V-${Number(version.slice(2)) + 1}`, settled };
    },
  } as unknown as Workspace;
  const carry = (doc: Y.Doc) => doc.getText(CONTENT).insert(0, "c\n");
  let document!: Y.Doc;
  const enter: Enter = (_, doc) => {
    document = doc;
    doc.getText(CONTENT).insert(0, whole);
    return { provider: { ...provider(true), get synced() { return isLive || standing === "V-1"; } }, leave: () => {} };
  };
  const host: Host = {
    settle: async () => {
      if (isCarriedLate && standing !== version) setTimeout(carry, 100, document);
      return (standing = version);
    },
    open: async () => standing,
    isWhole: async () => !isWaitedFor,
    markStored: async () => {},
    handOver: async () => {},
  };
  let isWaitedFor = false;
  const persist: Persist = () => ({ whenLoaded: Promise.resolve(), stop: async () => {} });
  const room = await new Rooms(workspace, enter, host, persist, readonly).open("E-1");
  await vi.advanceTimersByTimeAsync(10_000);
  const storedBefore = stored.length;
  if (authorBackAfter !== undefined) {
    isWaitedFor = true;
    setTimeout(() => ((isWaitedFor = false), carry(document)), authorBackAfter);
  }
  write(isCarriedLate || isWaitedFor ? "c\na\n" : "a\n", !isUnheard);
  if (isUnheard) room.checkOnceQuiet();
  await vi.advanceTimersByTimeAsync(1_000);
  const saidMeanwhile = room.unstoredSince() !== undefined;
  const owedMeanwhile = room.unstoredSince({ own: true }) !== undefined;
  await vi.advanceTimersByTimeAsync(30_000);
  return { stored: stored.slice(storedBefore), saidMeanwhile, owedMeanwhile, saidAtTheEnd: room.unstoredSince() !== undefined };
};

/**
 * A file opened while the collaboration service is away, then back: the host
 * cannot settle its room at first, then the first provider never has the
 * document, and the second does. And one whose tab is closed after the first failure.
 */
export const openThroughAnOutage = async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  onTestFinished(() => void vi.restoreAllMocks());

  const visit = async (failures: number, isWanted: () => boolean) => {
    let [settles, left] = [0, 0];
    const { rooms, enters } = createRooms({
      synced: [false, true],
      settled: () => {
        if ((settles += 1) <= failures) throw new Error("502");
      },
      left: () => (left += 1),
    });
    const opening = rooms.openWhenItCan("E-1", isWanted);
    await vi.advanceTimersByTimeAsync(60_000);
    const room = await opening;
    return { room, settles, joined: enters(), left };
  };
  // Settled three times after that: once for each provider, and once to catch up.
  const { room, settles, joined, left } = await visit(1, () => true);
  let asked = 0;
  const closed = await visit(1, () => (asked += 1) === 0);
  return {
    opened: { ready: room?.ready === true, settles, joined, left },
    closedMeanwhile: { opened: closed.room !== undefined, settles: closed.settles },
  };
};

/**
 * A file whose room holds a line the file has not got, opened while the
 * server answers no save: whether its room opens, and how many saves went out.
 */
export const openWhileSavesGoUnanswered = async () => {
  const { rooms } = createRooms();
  let saves = 0;
  const enter: Enter = (_, doc) => {
    doc.getText(CONTENT).insert(0, "a line, and another");
    return { provider: provider(true), leave: () => {} };
  };
  Object.assign(rooms, { enter });
  Object.assign(rooms.workspace, {
    index: () => ({ paths: () => ["main.py"], at: () => ({ id: "E-1" }) }),
    read: async () => ({ kind: "text", text: "a line" }),
    writeShared: () => ((saves += 1), { transaction: "T-1", settled: new Promise(() => {}) }),
  });
  const opened = await Promise.race([
    rooms.open("E-1").then((room) => room.ready),
    new Promise<string>((resolve) => setTimeout(resolve, 200, "still opening")),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 20)); // for the save, which nobody waits for
  return { opened, saves };
};

/**
 * A room whose first words the service confirmed, typed into again, and the
 * page going -- before or after the rest is confirmed. What is handed over is
 * read back by a document that has only the first words. `kept`: whether this
 * machine was given the same.
 */
export const leaveWhileAhead = async ({ ahead }: { ahead: boolean }) => {
  let isAhead = false;
  let changed = () => {};
  const { rooms } = createRooms();
  const enter: Enter = () => ({
    provider: {
      ...provider(true),
      ahead: () => isAhead,
      watch: (onChange) => ((changed = onChange), () => {}),
    },
    leave: () => {},
  });
  let handedOver: { update: Uint8Array; keepalive?: boolean } | undefined;
  let rescued: unknown;
  let kept: Uint8Array | undefined;
  const persist: Persist = () => ({
    whenLoaded: Promise.resolve(),
    stop: async () => {},
    keepAsThePageGoes: (update) => void (kept = update),
  });
  Object.assign(rooms, { enter, persist });
  Object.assign(rooms.host, {
    handOver: async (_: string, update: Uint8Array, options?: { keepalive?: boolean }) =>
      void (handedOver = { update, ...options }),
  });
  Object.assign(rooms.workspace, {
    rescue: (_: string, text: string, options: object) => void (rescued = { text, ...options }),
  });
  const room = new Room("E-1", rooms);
  await room.recall();
  await room.attach();
  room.text.insert(0, "confirmed, ");
  changed();
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(room.doc));
  room.text.insert(room.text.length, "typed last");
  isAhead = ahead;
  changed();
  room.storeAsThePageGoes();
  // Alone, the rest is not the document: a full copy would be.
  const isWhole = handedOver && Y.decodeUpdate(handedOver.update).structs.length > 1;
  if (handedOver) Y.applyUpdate(theirs, handedOver.update);
  const missing = isWhole ? "everything" : theirs.getText("content").toString().slice("confirmed, ".length);
  return { handedOver: handedOver && { missing, keepalive: handedOver.keepalive }, kept: kept !== undefined && kept === handedOver?.update, rescued };
};

/**
 * A room the host filled, whose service goes away and does not come back at
 * the first try: what the host was handed, as text. `typed` was put at its
 * beginning here, or so many characters deleted there, and confirmed.
 */
export const loseTheService = async ({ typed = "", deletes = 0 }: { typed?: string; deletes?: number }) => {
  let isSynced = true;
  let changed = () => {};
  const { rooms } = createRooms();
  const enter: Enter = () => ({
    provider: {
      ...provider(true),
      get synced() {
        return isSynced;
      },
      watch: (onChange) => ((changed = onChange), () => {}),
    },
    leave: () => {},
  });
  const handedOver: string[] = [];
  Object.assign(rooms, { enter });
  Object.assign(rooms.host, {
    handOver: async (_: string, update: Uint8Array) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, update);
      handedOver.push(doc.getText(CONTENT).toString());
    },
  });
  const theirs = new Y.Doc();
  theirs.getText(CONTENT).insert(0, "and theirs");
  const room = new Room("E-1", rooms);
  await room.attach();
  Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(theirs));
  if (typed) room.text.insert(0, typed);
  if (deletes) room.text.delete(0, deletes);
  changed();
  isSynced = false;
  for (let attempt = 0; attempt < 3; attempt += 1) changed();
  return handedOver;
};

/**
 * A file opened whose room says "a", on a machine whose copy has a line typed
 * without a connection. The file has that line by now, from the saves this
 * visit sent again; asked to open the room, the host brings it to the file's
 * text where the room lacks some, as `Keeper.check` does.
 *
 * `refused`: the host takes no document, and brings nothing to the room
 * either. `readonly`: somebody who may not write, whose copy has only "a".
 * What the document says once open, and what the host was given.
 */
export const openAfterTypingOffline = async ({ readonly = false, refused = false }: { readonly?: boolean; refused?: boolean }) => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  onTestFinished(() => void vi.restoreAllMocks());
  const service = new Y.Doc();
  service.getText(CONTENT).insert(0, "a\n");
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(service));
  if (!readonly) copy.getText(CONTENT).insert(2, "typed offline\n");
  const file = copy.getText(CONTENT).toString();

  const given: string[] = [];
  const { rooms } = createRooms();
  const enter: Enter = (_, doc) => {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(service));
    Y.applyUpdate(service, Y.encodeStateAsUpdate(doc));
    return { provider: provider(true), leave: () => {} };
  };
  const persist: Persist = (_, doc) => {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(copy));
    return { whenLoaded: Promise.resolve(), stop: async () => {} };
  };
  Object.assign(rooms, { enter, persist, readonly });
  Object.assign(rooms.host, {
    handOver: async (_: string, update: Uint8Array) => {
      if (refused) throw new Error("413");
      const doc = new Y.Doc();
      Y.applyUpdate(doc, update);
      given.push(doc.getText(CONTENT).toString());
      Y.applyUpdate(service, update);
    },
    open: async () => {
      const said = service.getText(CONTENT);
      if (!refused && said.toString() !== file) said.insert(said.length, file.slice(said.length));
      return "V-1";
    },
  });
  Object.assign(rooms.workspace, {
    index: () => ({ paths: () => ["main.py"], at: () => ({ id: "E-1" }) }),
    read: async () => ({ kind: "text", text: file }),
  });
  const room = await rooms.open("E-1");
  return { text: room.text.toString(), given };
};

/**
 * An open file whose backend is out of reach for a while, though the
 * collaboration service is not; and nothing happens to the file after. Just
 * before, this tab stored it, or with `fromOutside` somebody else's write is
 * heard. Whether the room is caught up at the end of the outage, and two
 * minutes later.
 */
export const outlastAnOutage = async ({ seconds, fromOutside = false }: { seconds: number; fromOutside?: boolean }) => {
  const { workspace, transport, requests, offline, push } = await connectToFake({
    files: { "MAIN@V-1": { kind: "text", text: "a\n" } },
  });
  let isAway = false;
  let version = "V-1";
  const answerForRoom = async () => {
    if (isAway) throw new Error("offline");
    return version;
  };
  Object.assign(transport, { settleRoom: answerForRoom, openRoom: answerForRoom });
  const service = new Y.Doc();
  service.getText(CONTENT).insert(0, "a\n");
  const enter: Enter = (_, doc) => {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(service));
    return { provider: provider(true), leave: () => {} };
  };
  const persist: Persist = () => ({ whenLoaded: Promise.resolve(), stop: async () => {} });
  const rooms = new Rooms(workspace, enter, createHost(workspace), persist);
  const announce = (transaction: string) => {
    version = transaction;
    push({ type: "write", id: "MAIN", transaction, value: { content_version: transaction } as never });
  };

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  onTestFinished(() => void vi.useRealTimers());
  const pass = async (duration: number) => {
    for (let gone = 0; gone < duration; gone += 0.5) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise((resolve) => setImmediate(resolve)); // the disk's own turn
    }
  };

  const opening = rooms.open("MAIN");
  await pass(0.5);
  const room = await opening;
  isAway = true;
  if (fromOutside) announce("V-2");
  else {
    offline(true);
    room.text.insert(2, "typed\n");
    void room.send();
  }
  await pass(seconds);
  const duringOutage = room.isCaughtUp;

  isAway = false;
  offline(false);
  await pass(60);
  for (const request of requests) if (request.op === "write" && !request.draft) announce(request.transaction);
  await pass(60);
  return { duringOutage, after: room.isCaughtUp };
};
