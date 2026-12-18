/**
 * What the two adapters' tests call: each, over a real client connected to
 * the stand-in server in `workspace.harness.ts` (`main.py` and an empty
 * `lib/`). Imported by `files.ts` and `kernel.ts` as types only.
 */
import { connectToFake } from "../workspace.harness";
import { provider } from "./files";
import { filesystem } from "./kernel";
import type { FileOverride } from ".";

/** An optional method of the kernel's filesystem that this one must have. */
const requireMethod = <T>(method: T | undefined, name: string): T => {
  if (method === undefined) throw new Error(`the filesystem has no ${name}`);
  return method;
};

const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

/** A door holding `main.py` open with what somebody is typing, and taking every write. */
const door = (takenPaths: string[]): FileOverride => ({
  get: (path) => (path === "main.py" ? "typed, unsaved é" : undefined),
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
  const fs = filesystem(workspace);
  const takenPaths: string[] = [];
  const overriddenFs = filesystem(workspace, door(takenPaths));
  await workspace.read("main.py"); // what warming would have done, so `stat` can answer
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
  await fs.put("lib/sub", null);
  await overriddenFs.put("main.py", "through the door");
  return { ...result, requestOps: requests.map((one) => one.op), takenPaths };
};
