/**
 * What `override.ts`'s tests call: a program that writes a file somebody has
 * open. The file is its room's text; what is around that in a tab is a
 * stand-in. Imported by `override.ts` as a type only.
 */
import * as Y from "yjs";

import { filesystem } from "../wsfs/adapters/kernel";
import { OpenFile } from "./open-file.svelte";
import { openFilesOverride } from "./override";
import { createWorld, pass } from "./world.harness";

/** A file open in a tab that says `source`, and what a program sees of it. */
export const openInATab = (source: string, readonly = false, replacement?: { mime: string }) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, source);
  let stores = 0;
  const sharedText = {
    room: { text, replacement },
    get source() {
      return text.toString();
    },
    store: async () => void (stores += 1),
  };
  const override = openFilesOverride({
    mapping: { of: () => "FILE" } as never,
    openFiles: new Map([["FILE", { sharedText, readonly }]]) as never,
  });
  return { override, text, countStores: () => stores };
};

/** A program writes `values` into the file, one after another: what it reads back after each, and how many versions are stored. */
export const writeFromAProgram = (source: string, values: string[]) => {
  const { override, countStores } = openInATab(source);
  let madeFrom = source;
  const readBack = values.map((value) => {
    if (!override.put("data.csv", value, madeFrom)) throw new Error("not taken");
    return (madeFrom = override.get("data.csv")!.text);
  });
  return { readBack, stores: countStores() };
};

/** The same in the tab of somebody who may only read it: whether the write is taken here, and what the file says after. */
export const writeFromAReadersProgram = (source: string, value: string) => {
  const { override, text, countStores } = openInATab(source, true);
  const isTaken = override.put("data.csv", value, source);
  return { isTaken, says: text.toString(), stores: countStores() };
};

/** A program reads and writes a file that an image was written over while it was open: what is read and taken here, and what the tab says. */
export const writeOverAnOpenFileOfBytes = () => {
  const { override, text } = openInATab("x,y\n", false, { mime: "image/png" });
  return { read: override.get("data.csv"), isTaken: override.put("data.csv", "1,2\n", "x,y\n"), says: text.toString() };
};

/** Where the file is on the page whose program it is: in no tab, or in one, also since only after the program read it or until then; `typed in`: by this person just before that, and no classmate types; `opening`: in one whose document takes long to come. */
type Tab = "closed" | "open" | "opened since" | "closed since" | "typed in, and closed since" | "opening";
/**
 * What the program does: it reads the file and writes that with a line more, or as it was,
 * or it writes it without having read it. `looks`: it asks for its size before, as Python
 * does when a program opens a file. `begins`: only then does it begin, on a kernel that
 * had looked at the file long before.
 */
type Program = "adds a line" | "looks again, and adds a line" | "begins, looks, and writes over it twice" | "changes a line" | "writes it back" | "writes over it" | "looks, and writes over it" | "looks, and writes what its tab shows" | "adds two lines, one by one";

/**
 * A program on one page writes a file that says "a\none\n", in which a classmate typed
 * a line more since the program read it (`opening`: since the panel did). What the
 * program read last and was told of each write, what the file says in the end, and
 * what was kept in the history of whoever ran it.
 */
export const writeBesideAClassmate = async (tab: Tab, does: Program, types = "CLASSMATE\n") => {
  const { server, openPage } = createWorld({ f: "a\none\n" });
  const classmate = await openPage(undefined, { by: "classmate" });
  await classmate.open();
  const page = await openPage();
  await page.workspace.read("f");
  const { openDocument } = page.client.transport;
  if (tab === "opening") page.client.transport.openDocument = async (...given) => (await new Promise((wake) => setTimeout(wake, 60_000)), openDocument(...given));
  const openFiles = new Map<string, OpenFile>();
  const open = async () => {
    const file = new OpenFile({ id: "E-f", path: "f" } as never, page.rooms, {}, page.workspace, false);
    file.share(server.text("f"), server.versionIds("f").at(-1)!);
    openFiles.set("E-f", file);
    await pass(2_000);
  };
  const typeBeside = async () => (classmate.type(types), await pass(3_000));
  if (tab === "opening") {
    // Somebody typed in it before, so its document can't begin here.
    classmate.type("two\n");
    await pass(3_000);
  }
  if (tab !== "closed" && tab !== "opened since") await open();
  if (tab === "opening") await typeBeside();

  const files = filesystem(page.workspace, () => () => undefined, openFilesOverride({ mapping: { of: () => "E-f" } as never, openFiles }));
  if (tab === "typed in, and closed since") {
    const { text } = openFiles.get("E-f")!.sharedText!.room!;
    text.insert(text.length, "own\n");
  }
  let read: unknown;
  if (does.startsWith("begins") || does.startsWith("looks, ")) await files.stat!("f");
  else if (does !== "writes over it") read = await files.get("f");
  if (tab !== "opening" && tab !== "typed in, and closed since") await typeBeside();
  if (tab === "opened since") await open();
  if (tab.endsWith("closed since")) {
    openFiles.get("E-f")!.sharedText!.dispose();
    openFiles.delete("E-f");
    await pass(3_000);
  }
  const told: string[] = [];
  const write = async (text: string) => {
    const writing = Promise.resolve(files.put("f", text)).then(() => told.push("done"), (reason: Error) => told.push(reason.message));
    await pass(5_000);
    await writing;
  };
  if (does.startsWith("begins")) files.beginRun();
  if (does.startsWith("begins") || does.startsWith("looks again")) await files.stat!("f");
  if (does.endsWith("adds a line")) await write(`${read}row\n`);
  else if (does === "changes a line") await write(String(read).replace("one", "ONE"));
  else if (does === "writes it back") await write(String(read));
  else if (does === "looks, and writes what its tab shows") await write(openFiles.get("E-f")!.sharedText!.source);
  else if (does === "adds two lines, one by one") {
    await write(`${read}row 1\n`);
    await write(`${await files.get("f")}row 2\n`);
  } else await write("over\n");
  if (does.endsWith("twice")) await write("over again\n");
  await pass(60_000);
  return { ...(read === undefined ? {} : { read }), told, says: server.text("f"), inHistory: [...server.refused] };
};
