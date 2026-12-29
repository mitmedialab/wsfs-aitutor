/**
 * What the two adapters' tests call: each, over a real client connected to
 * the stand-in server in `workspace.harness.ts` (`main.py` and an empty
 * `lib/`). Imported by `files.ts` and `kernel.ts` as types only.
 */
import { onTestFinished } from "vitest";
import type { Contents } from "../../kernels/python";
import { ID_TAKEN } from "../contract";
import { http, Refusal } from "../transport";
import { connectToFake } from "../workspace.harness";
import { provider } from "./files";
import { filesystem } from "./kernel";
import type { FileOverride, Hold } from ".";

/** What a program reads as it opens a file, and hands back when it writes that. */
export const readFrom = async (fs: ReturnType<typeof filesystem>, path = "main.py") => (await fs.get(path)) as string;

/** An optional method of the kernel's filesystem that this one must have. */
const requireMethod = <T>(method: T | undefined, name: string): T => {
  if (method === undefined) throw new Error(`the filesystem has no ${name}`);
  return method;
};

const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

/** A door holding `main.py` open with what somebody is typing, and taking every write. */
const door = (takenPaths: string[]): FileOverride => ({
  get: (path) => (path === "main.py" ? { text: "typed, unsaved é", version: undefined } : undefined),
  put: (path) => (takenPaths.push(path), true),
});

export const driveProvider = async () => {
  const { workspace, requests } = await connectToFake();
  const files = provider(workspace);
  const announcements: string[] = [];
  files.watch((change) => void announcements.push(`${change.kind} ${change.path}`));
  const read = await files.read("main.py");
  const missing = await files.read("nope.py").catch((error: Error) => error.message);
  await files.write("main.py", "new text");
  await files.write("lib/made.py", "made");
  await tick();
  const takenPaths: string[] = [];
  const overriddenFiles = provider(workspace, door(takenPaths));
  const before = requests.length;
  await overriddenFiles.write("main.py", "through the door");
  return {
    paths: [...files.paths()].sort(),
    read,
    missing,
    requestOps: requests.slice(0, before).map((one) => one.op),
    announcements,
    door: { read: await overriddenFiles.read("main.py"), takenPaths, requestsThroughIt: requests.length - before },
  };
};

export const kernel = async () => {
  const { workspace, requests } = await connectToFake();
  const hold: Hold = () => () => undefined;
  const fs = filesystem(workspace, hold);
  const takenPaths: string[] = [];
  const overriddenFs = filesystem(workspace, hold, door(takenPaths));
  const result = {
    getFolder: await fs.get("lib"),
    getMissing: await fs.get("nope.py"),
    getFile: await fs.get("main.py"),
    getOpen: await overriddenFs.get("main.py"),
    root: (await requireMethod(fs.listDirectory, "listDirectory")(""))?.sort(),
    ofAFile: await requireMethod(fs.listDirectory, "listDirectory")("main.py"),
    statFolder: await requireMethod(fs.stat, "stat")("lib"),
    statFile: await requireMethod(fs.stat, "stat")("main.py"),
    statOpen: await requireMethod(overriddenFs.stat, "stat")("main.py"),
  };
  await fs.put("lib/sub", null, null);
  await overriddenFs.put("main.py", "through the door", await readFrom(overriddenFs));
  return { ...result, requestOps: requests.map((one) => one.op), takenPaths };
};

type Ruling = "taken" | "refused" | "read-only" | "the id is taken" | "turned away";
type Change = "write" | "bytes" | "create" | "folder" | "move" | "delete";

/**
 * A program makes a change, and the server answers the tries at it with `rulings`,
 * the last of them for ever. What the program was told, how many changes the
 * server was sent, and what was said of the program's wait. `stopped`: it is
 * stopped once the first try is over, or `at once`, before there was one, and the
 * server takes everything after that, of which only what was sent since is counted.
 * `isBuiltOn`: something else on the page had written the same file by then.
 */
export const changeFromAProgram = async (
  change: Change,
  rulings: Ruling[],
  { stopped = false, isBuiltOn = false }: { stopped?: boolean | "at once"; isBuiltOn?: boolean } = {},
) => {
  let tries = 0;
  let isBack = false;
  const { workspace, requests, presentations, transport } = await connectToFake({
    answer: () => {
      const ruling = isBack ? "taken" : rulings[Math.min(tries++, rulings.length - 1)];
      if (ruling === "turned away") throw new Error("busy");
      if (ruling === "the id is taken") return { rejected: true, reason: ID_TAKEN };
      if (ruling === "read-only") return { rejected: true, reason: "this workspace is read-only for you" };
      return ruling === "refused" ? { rejected: true, reason: "content was already updated", version: "V-9" } : { rejected: false };
    },
  });
  const store = transport.store;
  if (change === "bytes")
    transport.store = async (...args) => {
      if (!isBack && rulings[Math.min(tries++, rulings.length - 1)] === "turned away") throw new Error("busy");
      return store(...args);
    };
  const waits: string[] = [];
  let withdraw: (() => void) | undefined;
  const holdFrom = { isTold: false };
  const fs = filesystem(workspace, (wait) => {
    if (!holdFrom.isTold) return () => undefined;
    waits.push(`${wait.doing} ${wait.path}`);
    withdraw = wait.withdraw;
    return () => void waits.push("over");
  });
  const read = await readFrom(fs);
  holdFrom.isTold = true;
  let told: string | undefined;
  const changing = {
    write: () => fs.put("main.py", "written", read),
    bytes: () => fs.put("main.py", new Uint8Array([0, 255]), read),
    create: () => fs.put("new.py", "written", null),
    folder: () => fs.put("made", null, null),
    move: () => requireMethod(fs.move, "move")({ from: "main.py", to: "moved.py" }),
    delete: () => requireMethod(fs.delete, "delete")("main.py"),
  }[change]();
  const over = Promise.resolve(changing).then(
    () => (told = "done"),
    (reason: Error) => (told = reason.message),
  );
  while (stopped === "at once" ? withdraw === undefined : tries === 0) await (stopped === "at once" ? undefined : tick(5));
  if (stopped !== "at once") await tick(5);
  if (isBuiltOn) {
    workspace.write("main.py", "written, and more").settled.catch(() => undefined);
    await tick(5);
  }
  const atFirst = told;
  const since = { requests: stopped ? requests.length : 0, presentations: presentations.length };
  if (stopped) {
    withdraw!();
    await over;
    isBack = true;
    workspace.nudge();
    await tick(1500); // longer than it takes to try again
  }
  await over;
  const asked = [...requests.slice(since.requests), ...presentations.slice(since.presentations).flat()];
  const sent = new Set(asked.map(({ transaction }) => transaction)).size;
  return { ...(atFirst === undefined ? { waited: true } : {}), told, sent, waits, left: workspace.unansweredSince("MAIN") !== undefined };
};

/**
 * A program is stopped when a request with its change has already been made, over the
 * transport as it is (`http`), which makes tries of its own. `when`: the server had
 * turned that request away and the next try was waited for; it had refused its token
 * and a new one was asked for (also: that of an Initialize which presents the change);
 * or it was still being answered, and was then turned away or taken. `after`: how many
 * requests were made with the change once it was stopped, though the server takes
 * everything by then.
 */
export const stopBetweenTries = async (
  change: "write" | "create",
  when: "turned away" | "token refused" | "Initialize's token refused" | "on its way, then turned away" | "on its way, then taken",
) => {
  const original = globalThis.fetch;
  onTestFinished(() => void (globalThis.fetch = original));
  const { workspace, transport } = await connectToFake();
  let requests = 0;
  let stop: () => void;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  const { initialize } = transport;
  globalThis.fetch = (async (_: string, { body }: RequestInit) => {
    if (String(body).includes('"written"')) requests += 1;
    else return new Response(JSON.stringify(await initialize("WS-1", [])));
    const isFirst = requests === 1;
    if (isFirst && when.startsWith("on its way")) await stopped;
    const status = !isFirst || when === "on its way, then taken" ? 200 : when.endsWith("token refused") ? 401 : 503;
    return new Response(JSON.stringify({ rejected: false }), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const wire = http("/wsfs", async () => ({}), async () => (await stopped, true), { attempts: 4, minDelayMs: 100, maxDelayMs: 100 });
  if (when === "Initialize's token refused") {
    transport.initialize = wire.initialize;
    transport.submit = () => Promise.reject(new Error("busy"));
  } else transport.submit = wire.submit;
  let withdraw: (() => void) | undefined;
  const fs = filesystem(workspace, (wait) => {
    if (wait.doing !== "read") withdraw = wait.withdraw;
    return () => undefined;
  });
  const read = await readFrom(fs);
  const told = Promise.resolve(change === "write" ? fs.put("main.py", "written", read) : fs.put("new.py", "written", null)).then(
    () => "done",
    (reason: Error) => reason.message,
  );
  while (withdraw === undefined) await tick(5);
  if (when === "Initialize's token refused") workspace.nudge();
  while (requests === 0) await tick(5);
  await tick(10);
  const before = requests;
  withdraw();
  stop!();
  const result = { told: await told };
  await tick(1500); // longer than the transport, and then the queue, take to try again
  return { ...result, after: requests - before, left: workspace.unansweredSince("MAIN") !== undefined };
};

/** The editor writes a file, which the server refuses in the end. */
export const refuseTheEditor = async () => {
  const { workspace } = await connectToFake({ answer: () => ({ rejected: true, reason: "content was already updated", version: "V-9" }) });
  return provider(workspace).write("main.py", "written").then(() => "done", (reason: Error) => reason.message);
};

/**
 * The text of `main.py` can't be had, and a program does `steps`, one after another.
 * What it was told of each. `busy`: the first three times it is asked for; `stays busy`:
 * every time, and the program is stopped meanwhile; `can't`: the first time, and the
 * server says that it can't be read, not that it is busy. `moved on`: it could be had
 * until the program had read it, and a classmate has saved since. Also what its waits
 * were, and which requests the server was sent.
 */
export const readWhatCantBeRead = async (how: "busy" | "stays busy" | "can't" | "moved on, and stays busy" | "moved on, and can't", steps: ("stat" | "get" | "put")[]) => {
  const { workspace, requests, transport, push } = await connectToFake();
  const { content } = transport;
  await tick();
  let failures = { busy: 3, "stays busy": Infinity, "can't": 1, "moved on, and stays busy": 0, "moved on, and can't": 0 }[how];
  transport.content = async (...given) => {
    if (failures-- > 0) throw how.endsWith("can't") ? new Refusal("GET main.py: 500", { isFinal: true }) : new Error("busy");
    return content(...given);
  };
  const waits: string[] = [];
  let withdraw: (() => void) | undefined;
  const fs = filesystem(workspace, (wait) => {
    waits.push(`${wait.doing} ${wait.path}`);
    withdraw = wait.withdraw;
    return () => void waits.push("over");
  });
  // What was warmed as the page opened says nothing here: this is of a version that wasn't.
  push({ type: "write", id: "MAIN", transaction: "V-2", value: "V-2" });
  const told: unknown[] = [];
  let read: Contents | null = null;
  for (const step of steps) {
    const doing = {
      stat: () => fs.stat!("main.py"),
      get: async () => (read = await readFrom(fs)),
      put: async () => void (await fs.put("main.py", "written", read)),
    }[step];
    const over = Promise.resolve(doing()).then((answer) => told.push(answer ?? "done"), (reason: Error) => told.push(reason.message));
    if (how.endsWith("stays busy") && withdraw !== undefined) {
      await tick();
      withdraw();
    }
    await over;
    if (how.startsWith("moved on") && step === "get") {
      failures = Infinity;
      withdraw = undefined;
      push({ type: "write", id: "MAIN", transaction: "V-3", value: "V-3" });
    }
  }
  return { told, waits, sent: requests.map((one) => `${one.op}${"draft" in one && one.draft ? " beside" : ""}`) };
};
