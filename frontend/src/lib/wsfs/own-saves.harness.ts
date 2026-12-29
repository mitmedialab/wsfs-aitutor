/**
 * A person's own saves, one after another, through a whole client and a server
 * that judges as the real one does: what the file holds in the end when the
 * connection, the page or another tab comes between them. Imported by
 * `workspace.ts` as types only.
 */
import { onTestFinished, vi } from "vitest";
import { readFrom } from "./adapters/adapters.harness";
import { filesystem } from "./adapters/kernel";
import { inMemory } from "./bytes";
import { typed } from "./fixtures.harness";
import { judgingServer, tick } from "./judging-server.harness";
import { collectDigests, createInMemoryStorage } from "./kept";
import { MOST_TEXT } from "./outbox";
import { noNotes } from "./stash.harness";
import { connect, type Options } from "./workspace";

const TIMING = { watchdogMs: 60_000, minBackoffMs: 5, maxBackoffMs: 20 };
/** Long enough that a save after it is kept as its difference. */
const LONG = "a line that is long enough for a difference to be the smaller\n".repeat(4);

type Server = ReturnType<typeof judgingServer>;
const visit = async (transport: Options["transport"], more: Partial<Options> = {}) => {
  const workspace = connect({ workspace: "WS-1", transport, timing: TIMING, ...more });
  onTestFinished(() => workspace.stop());
  await tick(50);
  return workspace;
};
type Visit = Awaited<ReturnType<typeof visit>>;

const save = (workspace: Visit, text: string) =>
  void workspace.write("f", text).settled.catch(() => undefined);

const until = async (isSo: () => boolean) => {
  for (let n = 0; n < 200 && !isSo(); n += 1) await tick();
};

/** A file saved, and that save waiting as a program reads the file and writes a line more. */
export const reopenWithASaveWaiting = async (trouble: "no connection" | "saves turned away") => {
  const server = judgingServer({ f: "title\n" });
  const me = server.client();
  const workspace = await visit(me.transport);
  if (trouble === "no connection") me.online(false);
  else me.way.takesSaves = false;
  save(workspace, "title\nfirst\n");
  await tick(30);
  const read = await workspace.read("f");
  const shown = read?.kind === "text" ? read.text : "";
  save(workspace, `${shown}second\n`);
  await tick(30);
  me.online(true);
  me.way.takesSaves = true;
  await until(() => server.text("f").includes("second"));
  return { shown, file: server.text("f") };
};

/** A program that reads a file nobody has open and writes it back with a line more, faster than the stream says so. */
export const appendTwice = async () => {
  const server = judgingServer({ f: "" });
  const me = server.client();
  const files = filesystem(await visit(me.transport), () => () => undefined);
  me.holdStream();
  for (const line of ["run 1\n", "run 2\n"]) {
    const read = await readFrom(files, "f");
    await files.put("f", `${read}${line}`, read);
  }
  return { file: server.text("f"), readBack: await readFrom(files, "f") };
};

/** A program writes a line more to what it read before its person typed, and their save still waits. */
export const writeBesideAWaitingSave = async () => {
  const server = judgingServer({ f: "title\n" });
  const me = server.client();
  const workspace = await visit(me.transport);
  const files = filesystem(workspace, () => () => undefined);
  const read = await readFrom(files, "f");
  me.online(false);
  save(workspace, "title\ntyped\n");
  const told = Promise.resolve(files.put("f", `${read}row\n`, read)).then(() => "done", (reason: Error) => reason.message);
  await tick(30);
  const shown = await readFrom(files, "f");
  me.online(true);
  return { shown, told: await told, file: server.text("f"), shownThen: await readFrom(files, "f") };
};

/** Three saves, of which the first lands and is heard of before the connection, or the page, goes. */
export const cutBetweenSaves = async (what: "the connection" | "the page") => {
  const server = judgingServer({ f: "start\n" });
  const me = server.client();
  const [disk, bytes] = [createInMemoryStorage(), inMemory()];
  const workspace = await visit(me.transport, { bytes, outboxStore: disk.outboxStore });
  const submit = me.transport.submit;
  let isFirst = true;
  me.transport.submit = async (...given) => {
    if (!isFirst) throw new Error("cut");
    isFirst = false;
    return submit(...given);
  };
  for (const more of ["1\n", "1\n2\n", "1\n2\n3\n"]) save(workspace, LONG + more);
  await tick(60);
  me.transport.submit = submit;
  if (what === "the connection") {
    me.online(false);
    me.online(true);
  } else {
    workspace.stop();
    await visit(server.client().transport, { bytes, outboxStore: disk.outboxStore, restoredOutbox: disk.restoreOutbox() });
  }
  await until(() => server.text("f").endsWith("3\n"));
  return { file: server.text("f").slice(LONG.length), refused: server.refused.length };
};

/**
 * Two tabs of one browser have a file open. One dies with two saves that never
 * went. The other's save lands, and is what the file is at, but its stream says
 * nothing of that yet. A third tab finds all three waiting on the disk. Which of
 * them the server has in the end.
 */
export const takeOverFromADeadTab = async () => {
  const server = judgingServer({ f: "start\n" });
  const [disk, bytes] = [createInMemoryStorage(), inMemory()];
  const kept = { bytes, outboxStore: disk.outboxStore };
  const [dying, living] = [server.client(), server.client()];
  const [first, second] = [await visit(dying.transport, kept), await visit(living.transport, kept)];
  const { document, version: since } = await first.openDocument("E-f");
  dying.way.takesSaves = false;
  living.holdStream();
  const update = new Uint8Array([0, 0]);
  const sent: string[] = [];
  const say = async (workspace: Visit, text: string) => {
    const { transaction, settled } = workspace.save("E-f", typed(text, { document, since, update }));
    settled.catch(() => undefined);
    sent.push(transaction);
    await tick(30);
  };
  await say(first, "start\none\n");
  await say(first, "start\none\ntwo\n");
  await say(second, "start\nthree\n");
  first.stop();
  await visit(server.client().transport, { ...kept, restoredOutbox: disk.restoreOutbox() });
  await tick(300);
  return { kept: sent.map((transaction) => server.everHad.get(transaction)), file: server.text("f") };
};

/**
 * What somebody typed is saved on the version before a classmate's, which this
 * page has heard of, and a program here adds a line to what the file shows.
 */
export const writeAfterASaveBeside = async () => {
  const server = judgingServer({ f: "start\n" });
  const me = server.client();
  const workspace = await visit(me.transport);
  const { document, version: since } = await workspace.openDocument("E-f");
  server.store("f", "start\ntheirs\n");
  await tick();
  me.way.takesSaves = false;
  const save = workspace.save("E-f", typed("start\nmine\n", { document, since, update: new Uint8Array([0, 0]) }));
  save.settled.catch(() => undefined);
  const read = await workspace.read("f");
  const shown = read?.kind === "text" ? read.text : "";
  const write = workspace.write("f", `${shown}run 1\n`);
  write.settled.catch(() => undefined);
  await tick();
  me.way.takesSaves = true;
  await until(() => server.everHad.has(write.transaction));
  return { shown, file: server.text("f"), beside: server.everHad.get(save.transaction), refused: server.refused };
};

/**
 * With no connection: three saves of a file, one behind another, a snapshot
 * right after the last, and a run against it. What the server has in the end of
 * the snapshot and the run, and what became of the save that it names.
 */
export const snapshotWithNoConnection = async (
  then: "the connection is back" | "the page dies" | "the page dies before the last save is written down" | "the browser loses the saves",
  meanwhile: "nobody else saves" | "a classmate saves" | "the file is made again",
) => {
  noNotes();
  const server = judgingServer({ f: LONG });
  const me = server.client();
  const [disk, bytes] = [createInMemoryStorage(), inMemory()];
  const lost: string[] = [];
  const kept = { bytes, outboxStore: disk.outboxStore, onLoss: (entries: { transaction: string }[]) => void lost.push(...entries.map(({ transaction }) => transaction)) };
  const workspace = await visit(me.transport, kept);
  const { document, version } = await workspace.openDocument("E-f");
  me.online(false);
  let last = { transaction: version, typed: typed("") };
  const saveOne = (text: string) => {
    const one = typed(text, { document, since: last.transaction, update: new Uint8Array([0, 0]) });
    const { transaction, settled } = workspace.save("E-f", one);
    settled.catch(() => undefined);
    last = { transaction, typed: one };
  };
  saveOne(`${LONG}1\n`);
  saveOne(`${LONG}1\n2\n`);
  await until(() => disk.restoreOutbox().entries.length === 2);
  saveOne(`${LONG}1\n2\n3\n`);
  const snapshot = workspace.snapshot(["E-f"]);
  snapshot.settled.catch(() => undefined);
  const isOnDisk = disk.restoreOutbox().entries.some(({ request }) => request.transaction === snapshot.transaction);
  const run = workspace.recordExecution("E-f", snapshot.transaction, ["printed"], true);
  run.settled.catch(() => undefined);
  if (meanwhile === "a classmate saves") server.store("f", `${LONG}theirs\n`);
  if (meanwhile === "the file is made again") server.makeAgain("f");

  const diesAt = disk.restoreOutbox();
  if (then === "the page dies before the last save is written down") workspace.rescue("E-f", last.typed, last.transaction);
  await tick(300);
  if (then === "the browser loses the saves") await bytes.forget(collectDigests(disk.restoreOutbox().entries));
  if (then === "the connection is back" || then === "the browser loses the saves") me.online(true);
  else {
    workspace.stop();
    const isEarly = then === "the page dies before the last save is written down";
    const next = await visit(server.client().transport, { ...kept, restoredOutbox: isEarly ? diesAt : disk.restoreOutbox() });
    // As `recoverRuns` does with the note of a run that was queued as well.
    if (!isEarly) void next.recordExecution("E-f", snapshot.transaction, ["printed"], true, { transaction: run.transaction }).settled.catch(() => undefined);
    await next.recover();
  }
  const isLost = then === "the browser loses the saves";
  await until(() => server.runs.size > 0 && (isLost || server.everHad.has(last.transaction)));
  await tick(100);
  const text = server.everHad.get(last.transaction);
  const named = server.snapshots.get(snapshot.transaction)?.get("E-f");
  return {
    isOnDisk,
    names: named === last.transaction ? "the last save" : named,
    screen: server.everHad.get(named ?? "")?.slice(LONG.length) ?? null,
    save: text === undefined ? "never came" : server.versionIds("f").includes(last.transaction) ? "the file's" : server.refused.includes(text) ? "refused" : "beside",
    run: server.runs.get(run.transaction) === snapshot.transaction ? "against it" : "nowhere",
    isLost: lost.includes(last.transaction),
    waiting: disk.restoreOutbox().entries.filter(({ request }) => request.op === "snapshot" || request.op === "execute").length,
  };
};

/**
 * A snapshot of a file that has something of this client's in the queue that nobody
 * is shown: a write that a classmate's version came before, or a text to be kept
 * beside the file. What a reader is shown, and what the version that the snapshot
 * names says.
 */
export const snapshotOfWhatIsShown = async (hidden: "a write that came too late" | "a draft") => {
  const server = judgingServer({ f: "start\n" });
  const me = server.client();
  const workspace = await visit(me.transport);
  await workspace.read("f");
  me.way.takesSaves = false;
  const waiting = hidden === "a draft" ? workspace.keep("E-f", "kept\n") : workspace.write("f", "start\nmine\n");
  waiting.settled.catch(() => undefined);
  await tick();
  if (hidden !== "a draft") server.store("f", "start\ntheirs\n");
  await tick();
  const shown = await workspace.read("f");
  const { transaction, settled } = workspace.snapshot(["E-f"]);
  settled.catch(() => undefined);
  me.way.takesSaves = true;
  await until(() => server.snapshots.has(transaction) && server.everHad.has(waiting.transaction));
  const named = await workspace.at("E-f", server.snapshots.get(transaction)!.get("E-f")!);
  const said = [shown, named].map((one) => (one?.kind === "text" ? one.text : ""));
  return { shown: said[0], named: said[1] };
};

/**
 * A snapshot of a file and of one that was made here, which the server has not
 * heard of yet: which of the two it has them in, and whether it can read the new
 * one. An earlier page left it behind another as large as a request may be, so it
 * is on screen before the server is told of it.
 */
export const snapshotOfANewFile = async (how: "its create is slow" | "an earlier page made it") => {
  const server = judgingServer({ f: "start\n" });
  const [disk, bytes] = [createInMemoryStorage(), inMemory()];
  const kept = { bytes, outboxStore: disk.outboxStore };
  const NEW = "made here\n".repeat(100);
  const make = async (workspace: Visit, name: string, text: string) => {
    const { entry, settled } = workspace.create(name, text);
    settled.catch(() => undefined);
    await until(() => workspace.entries().has(entry));
    return entry;
  };
  const me = server.client();
  let workspace = await visit(me.transport, kept);
  let entry: string;
  if (how === "its create is slow") {
    const { submit } = me.transport;
    me.transport.submit = async (...given) => {
      if (given[1].op === "create") await tick(200);
      return submit(...given);
    };
    entry = await make(workspace, "new", NEW);
  } else {
    me.online(false);
    await make(workspace, "large", "x".repeat(MOST_TEXT - 500));
    entry = await make(workspace, "new", NEW);
    workspace.stop();
    const { transport } = server.client();
    const { initialize } = transport;
    let asked = 0;
    transport.initialize = async (...given) => {
      if ((asked += 1) === 2) await tick(200);
      return initialize(...given);
    };
    workspace = await visit(transport, { ...kept, restoredOutbox: disk.restoreOutbox() });
    await until(() => workspace.entries().has(entry));
  }
  const isHeardOf = server.names().includes("new");
  const { transaction, settled } = workspace.snapshot(["E-f", entry]);
  settled.catch(() => undefined);
  await until(() => server.snapshots.has(transaction));
  const names = server.snapshots.get(transaction);
  return {
    isHeardOf,
    names: [...(names?.keys() ?? [])].map((id) => (id === entry ? "new" : id === "E-f" ? "f" : id)),
    isReadable: names?.get(entry) === server.versionIds("new")[0] && server.text("new") === NEW,
  };
};

/** A snapshot that the server refuses, of nothing it has, and the run made against it: what it has of them, what still waits, and what the console says. */
export const dropWhatIsRefused = async (how: "on its answer" | "by a reconnect") => {
  const said: string[] = [];
  const warn = vi.spyOn(console, "warn").mockImplementation((...words) => void said.push(words.join(" ")));
  onTestFinished(() => warn.mockRestore());
  const server = judgingServer({ f: "start\n" });
  const me = server.client();
  const disk = createInMemoryStorage();
  const workspace = await visit(me.transport, { outboxStore: disk.outboxStore });
  if (how === "by a reconnect") me.online(false);
  const { transaction, settled } = workspace.snapshot([]);
  settled.catch(() => undefined);
  workspace.recordExecution("E-f", transaction, [], true).settled.catch(() => undefined);
  const queued = disk.restoreOutbox().entries.length;
  await tick(50);
  me.online(true);
  await until(() => disk.restoreOutbox().entries.length === 0);
  return { queued, waiting: disk.restoreOutbox().entries.length, has: server.snapshots.size + server.runs.size, said };
};

/** The same numbers for the same seed. */
const random = (seed: number) => {
  const most = 2 ** 31 - 1;
  let at = seed * 7919;
  return () => (at = (at * 48271) % most) / most;
};

const linesOf = (text: string): string[] => text.match(/[^\n]*\n/g) ?? [];

/**
 * One person's page, a classmate and a bad connection, at random. Nobody takes
 * a line out, so a version that lacks a line of the one before it lost it. What
 * the person saves is what a room would give: all their own lines, and all of
 * the classmate's that this page had heard of.
 */
const spendABadAfternoon = async (seed: number, server: Server) => {
  const pick = random(seed);
  const [disk, bytes] = [createInMemoryStorage(), inMemory()];
  const lost: string[] = [];
  const saves = new Map<string, string>();
  let me = server.client();
  /** A page that is killed asks nothing more, and touches the disk no more. */
  let kill = () => {};
  const open = () => {
    me = server.client();
    let isAlive = true;
    kill = () => void (isAlive = false);
    const { submit, initialize } = me.transport;
    // Some answers are lost once the server has done as it was asked.
    const mayLoseTheAnswer = <Given extends unknown[], T>(ask: (...given: Given) => Promise<T>) => async (...given: Given) => {
      if (!isAlive) return new Promise<never>(() => {});
      const answer = await ask(...given);
      await tick(pick() * 6);
      if (!isAlive) return new Promise<never>(() => {});
      if (pick() < 0.2) throw new Error("answer lost");
      return answer;
    };
    me.transport.submit = mayLoseTheAnswer(submit);
    me.transport.initialize = mayLoseTheAnswer(initialize);
    return connect({
      workspace: "WS-1",
      transport: me.transport,
      timing: { watchdogMs: 60_000, minBackoffMs: 2, maxBackoffMs: 6 },
      bytes: { ...bytes, forget: async (digests) => (isAlive ? bytes.forget(digests) : undefined) },
      outboxStore: {
        recordChange: (change) => void (isAlive && disk.outboxStore.recordChange(change)),
        recordAnswers: (answers) => void (isAlive && disk.outboxStore.recordAnswers(answers)),
      },
      restoredOutbox: disk.restoreOutbox(),
      onLoss: (entries) => lost.push(...entries.map(({ why }) => why)),
    });
  };
  let workspace = open();
  await tick(40);
  let known = linesOf(server.text("f"));
  const mine: string[] = [];
  for (let step = 0; step < 40; step += 1) {
    const heard = server.versionIds("f").indexOf(workspace.entries().get("E-f")?.content_version ?? "");
    if (heard >= 0) known = [...new Set([...known, ...linesOf(server.versions("f")[heard]!)])];
    const what = pick();
    if (what < 0.5 && workspace.entries().has("E-f")) {
      mine.push(`mine ${mine.length}\n`);
      const text = [...known, ...mine.filter((line) => !known.includes(line))].join("");
      const { transaction, settled } = workspace.write("f", text);
      settled.catch(() => undefined);
      saves.set(transaction, text);
    } else if (what < 0.62) server.store("f", `${server.text("f")}theirs ${step}\n`);
    else if (what < 0.74) me.online(false);
    else if (what < 0.9) me.online(true);
    else {
      const { entries, answeredTransactions } = disk.restoreOutbox();
      const written = new Set([...entries.map(({ request }) => request.transaction), ...answeredTransactions]);
      // Killed before the save was in the outbox at all: the room's own copy is what has these.
      for (const transaction of saves.keys()) if (!written.has(transaction)) saves.delete(transaction);
      kill();
      workspace.stop();
      workspace = open();
      await tick(10);
    }
    await tick(pick() * 12);
  }
  me.online(true);
  await tick(300); // what was asked for last is hashed before it is in the outbox
  // A reconnect sends what is left at once; a save that keeps failing waits up to half a minute by itself.
  for (let n = 0; n < 60 && disk.restoreOutbox().entries.length > 0; n += 1) {
    me.online(false);
    me.online(true);
    await tick(150);
  }
  if (disk.restoreOutbox().entries.length > 0) lost.push("still waiting");
  workspace.stop();
  const versions = server.versions("f");
  versions.slice(1).forEach((text, n) => {
    if (linesOf(versions[n]!).some((line) => !text.includes(line))) lost.push(`version ${n + 1} took a line out`);
  });
  const kept = new Set([...versions, ...server.refused]);
  if ([...saves.values()].some((text) => !kept.has(text))) lost.push("a save is nowhere");
  if (new Set(server.versionIds("f")).size !== versions.length) lost.push("stored twice");
  return lost.map((what) => `${seed}: ${what}`);
};

/** What forty bad afternoons lost. */
export const badAfternoons = async () => {
  const starter = Array.from({ length: 12 }, (_, n) => `starter line ${n} of this file, long enough\n`).join("");
  const lost = await Promise.all(
    Array.from({ length: 40 }, (_, n) => spendABadAfternoon(n + 1, judgingServer({ f: starter }))),
  );
  return lost.flat();
};

/**
 * More made with no connection than one request may carry, each of it a size
 * that is taken: what the server has once the workspace is opened again, how
 * many times it was asked, and whether it was all sent.
 */
export const openWithMoreThanOneRequestCarries = async () => {
  const server = judgingServer({ f: "title\n" });
  const me = server.client();
  const bytes = inMemory();
  const disk = createInMemoryStorage();
  const before = await visit(me.transport, { bytes, outboxStore: disk.outboxStore });
  me.online(false);
  const names = ["a", "b", "c"];
  for (const name of names) void before.create(name, "1,2,3,4\n".repeat(3 * 2 ** 20)).settled.catch(() => undefined);
  await until(() => disk.restoreOutbox().entries.length === names.length);
  before.stop();

  const again = server.client();
  again.way.mostBytes = 70_000_000;
  let asked = 0;
  const { initialize } = again.transport;
  again.transport.initialize = (...given) => ((asked += 1), initialize(...given));
  const after = await visit(again.transport, { bytes, outboxStore: disk.outboxStore, restoredOutbox: disk.restoreOutbox() });
  await until(() => after.index().paths().length > names.length && disk.restoreOutbox().entries.length === 0);
  return { files: server.names().sort(), asked, waiting: disk.restoreOutbox().entries.length };
};
