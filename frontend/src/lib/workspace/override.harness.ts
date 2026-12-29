/**
 * What `override.ts`'s tests call: a program that writes a file somebody has
 * open. The file is its room's text; what is around that in a tab is a
 * stand-in. Imported by `override.ts` as a type only.
 */
import * as Y from "yjs";

import type { Contents } from "../kernels/python";
import { readFrom } from "../wsfs/adapters/adapters.harness";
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
 * What the program does, as Python and a C++ program do it: it reads the file as it opens
 * it, and hands that back with what it writes. `opens it empty`: it says nothing of what
 * it read. `holds it open`: it opens it to add to it, and reads it a second time before it
 * does. `never saw`: it goes by there being no such file. `long before`: the kernel had
 * looked at the file before the program began, and only that.
 */
type Program =
  | "adds a line"
  | "holds it open, reads it again, and adds a line"
  | "holds it open, asks for its size, and adds a line"
  | "opens it empty, and writes over it"
  | "opens it empty, and writes what its tab shows"
  | "looks long before, and writes over it twice"
  | "never saw it, and writes over it"
  | "changes a line"
  | "writes it back"
  | "adds two lines, one by one"
  | "adds two lines to what it holds"
  | "makes a picture of it, and another of that"
  | "deletes it"
  | "never saw it, and deletes it";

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
  const openIt = () => readFrom(files, "f");
  if (does.includes("long before")) await files.stat!("f");
  const read = does.includes("never saw") || does.includes("long before") ? null : await openIt();
  if (tab !== "opening" && tab !== "typed in, and closed since") await typeBeside();
  if (tab === "opened since") await open();
  if (tab.endsWith("closed since")) {
    openFiles.get("E-f")!.sharedText!.dispose();
    openFiles.delete("E-f");
    await pass(3_000);
  }
  const told: string[] = [];
  const write = async <Value extends Contents>(value: Value, madeFrom: Contents | null) => {
    const writing = Promise.resolve(files.put("f", value, madeFrom)).then(() => told.push("done"), (reason: Error) => told.push(reason.message));
    await pass(5_000);
    await writing;
    return value;
  };
  const remove = async () => {
    const removing = Promise.resolve(files.delete!("f", read ?? undefined)).then(() => told.push("done"), (reason: Error) => told.push(reason.message));
    await pass(5_000);
    await removing;
  };
  if (does.includes("reads it again")) await openIt();
  if (does.includes("asks for its size")) await files.stat!("f");
  if (does.endsWith("deletes it")) await remove();
  else if (does.endsWith("adds a line")) await write(`${read}row\n`, read);
  else if (does === "changes a line") await write(String(read).replace("one", "ONE"), read);
  else if (does === "writes it back") await write(String(read), read);
  else if (does.endsWith("what its tab shows")) await write(openFiles.get("E-f")!.sharedText!.source, read);
  else if (does.startsWith("makes a picture")) {
    await write(new Uint8Array([0, 1]), read);
    await write(new Uint8Array([0, 2]), new Uint8Array([0, 1]));
  } else if (does === "adds two lines, one by one") {
    await write(`${read}row 1\n`, read);
    const again = await openIt();
    await write(`${again}row 2\n`, again);
  } else if (does === "adds two lines to what it holds") {
    const held = await write(`${read}row 1\n`, read);
    await write(`${held}row 2\n`, held);
  } else if (does.endsWith("twice")) await write("over again\n", await write("over\n", await openIt()));
  else await write("over\n", read);
  await pass(60_000);
  return { ...(does.startsWith("opens it empty") || read === null ? {} : { read }), told, says: page.workspace.index().at("f") && server.text("f"), inHistory: [...server.refused] };
};
