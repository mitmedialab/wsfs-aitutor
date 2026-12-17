/**
 * What the two adapters' tests call: each, over a real client connected to
 * the stand-in server in `workspace.harness.ts` (`main.py` and an empty
 * `lib/`). Imported by `files.ts` and `kernel.ts` as types only.
 */
import { connected } from "../workspace.harness";
import { provider } from "./files";
import { filesystem } from "./kernel";
import type { FileOverride } from ".";

/** An optional method of the kernel's filesystem that this one must have. */
const must = <T>(method: T | undefined, name: string): T => {
  if (method === undefined) throw new Error(`the filesystem has no ${name}`);
  return method;
};

const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

/** A door holding `main.py` open with what somebody is typing, and taking every write. */
const door = (takenPaths: string[]): FileOverride => ({
  get: (path) => (path === "main.py" ? "typed, unsaved é" : undefined),
  put: (path) => (takenPaths.push(path), true),
});

export const providing = async () => {
  const { workspace, requests } = await connected();
  const files = provider(workspace);
  const announced: string[] = [];
  files.watch((change) => void announced.push(`${change.kind} ${change.path}`));
  const read = await files.read("main.py");
  const missing = await files.read("nope.py").catch((error: Error) => error.message);
  await files.write("main.py", "new text");
  await files.write("lib/made.py", "made");
  await tick();
  const takenPaths: string[] = [];
  const overridden = provider(workspace, door(takenPaths));
  const before = requests.length;
  await overridden.write("main.py", "through the door");
  return {
    paths: [...files.paths()].sort(),
    read,
    missing,
    sent: requests.slice(0, before).map((one) => one.op),
    announced,
    door: { read: await overridden.read("main.py"), taken: takenPaths, sentThroughIt: requests.length - before },
  };
};

export const kernel = async () => {
  const { workspace, requests } = await connected();
  const fs = filesystem(workspace);
  const takenPaths: string[] = [];
  const opened = filesystem(workspace, door(takenPaths));
  await workspace.read("main.py"); // what warming would have done, so `stat` can answer
  const result = {
    getFolder: await fs.get("lib"),
    getMissing: await fs.get("nope.py"),
    getFile: await fs.get("main.py"),
    getOpen: await opened.get("main.py"),
    root: (await must(fs.listDirectory, "listDirectory")(""))?.sort(),
    ofAFile: await must(fs.listDirectory, "listDirectory")("main.py"),
    statFolder: await must(fs.stat, "stat")("lib"),
    statFile: await must(fs.stat, "stat")("main.py"),
    statOpen: await must(opened.stat, "stat")("main.py"),
  };
  await fs.put("lib/sub", null);
  await opened.put("main.py", "through the door");
  return { ...result, sent: requests.map((one) => one.op), taken: takenPaths };
};
