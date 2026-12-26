/**
 * A person's own saves, one after another, through a whole client and a server
 * that judges as the real one does: what the file holds in the end when the
 * connection, the page or another tab comes between them. Imported by
 * `workspace.ts` and `rescue.ts` as types only.
 */
import { onTestFinished } from "vitest";
import { EarlyTyping } from "../workspace/early-typing";
import { filesystem } from "./adapters/kernel";
import { inMemory } from "./bytes";
import { judgingServer, tick } from "./judging-server.harness";
import { createInMemoryStorage } from "./kept";
import { forget, listStashed } from "./stash";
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
  void workspace.writeShared("E-f", text, undefined, { inRoom: true }).settled.catch(() => undefined);

const until = async (isSo: () => boolean) => {
  for (let n = 0; n < 200 && !isSo(); n += 1) await tick();
};

/** What a person typed into the file as it was shown, opened again with no room. */
const typeAgain = async (workspace: Visit, typed: string) => {
  const shown = await workspace.read("f");
  const base = shown?.kind === "text" ? shown.text : "";
  return { shown: base, early: new EarlyTyping(workspace, "E-f", base, () => base + typed) };
};

/** A file closed with its save waiting, opened again, typed in and closed again. */
export const reopenWithASaveWaiting = async (trouble: "no connection" | "saves turned away") => {
  const server = judgingServer({ f: "title\n" });
  const me = server.client();
  const workspace = await visit(me.transport);
  if (trouble === "no connection") me.online(false);
  else me.way.takesSaves = false;
  save(workspace, "title\nfirst\n");
  await tick(30);
  const { shown, early } = await typeAgain(workspace, "second\n");
  early.store("f");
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
  const files = filesystem(await visit(me.transport));
  me.holdStream();
  for (const line of ["run 1\n", "run 2\n"]) await files.put("f", `${await files.get("f")}${line}`);
  return { file: server.text("f"), readBack: await files.get("f") };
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

/** The page goes, with the last save of the room's text on its way, after a classmate's landed. */
export const leaveAfterTheirs = async () => {
  const server = judgingServer({ f: "start\n" });
  const me = server.client();
  const workspace = await visit(me.transport);
  const submit = me.transport.submit;
  me.transport.submit = () => new Promise(() => {});
  save(workspace, "start\nmine\n");
  await tick(30);
  server.store("f", "start\ntheirs\n");
  await tick();
  me.transport.submit = submit;
  workspace.rescue("E-f", "start\nmine\n", { inRoom: true });
  await tick(50);
  return { file: server.text("f"), refused: server.refused };
};

/** The page goes with typing that no room holds, on top of a save still on its way. */
export const leaveOverASaveOnItsWay = async () => {
  const tidy = () => listStashed("WS-1").forEach((note) => forget("WS-1", note.entry));
  tidy();
  onTestFinished(tidy);
  const server = judgingServer({ f: "title\n" });
  const me = server.client();
  const workspace = await visit(me.transport);
  const submit = me.transport.submit;
  let before: Promise<unknown> = Promise.resolve();
  me.transport.submit = (...given) => (before = before.then(() => tick(60)).then(() => submit(...given))) as ReturnType<typeof submit>;
  save(workspace, "title\nfirst\n");
  await tick(30);
  (await typeAgain(workspace, "second\n")).early.rescue();
  await until(() => server.versions("f").length === 3);
  workspace.stop();
  await (await visit(server.client().transport)).recover();
  return server.text("f");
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
      const { transaction, settled } = workspace.writeShared("E-f", text, undefined, { inRoom: true });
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
  return { files: server.names(), asked, waiting: disk.restoreOutbox().entries.length };
};
