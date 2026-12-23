/**
 * What `early-typing.ts`'s tests call: one file's typing over a whole client
 * connected to a server in memory (`../wsfs/workspace.harness.ts`), with
 * this computer's disk a fresh `fake-indexeddb`. The room is a document that
 * says what the file does, as the server fills one. Imported as a type only.
 */
import * as Y from "yjs";
import type { Write } from "../wsfs/contract";
import { freshAside, listNotes } from "../wsfs/aside.harness";
import { entry } from "../wsfs/fixtures.harness";
import { connectToFake } from "../wsfs/workspace.harness";
import { EarlyTyping } from "./early-typing";
import { merge } from "./room-text";

const BASE = "a = 1\n";
const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

const roomSaying = (text: string) => {
  const room = new Y.Doc().getText("content");
  room.insert(0, text);
  return room;
};

/** `main.py`, open in an editor that says `editor.text`, with no room. */
const openFile = async (now = BASE) => {
  await freshAside();
  const fake = await connectToFake({
    tree: [entry("MAIN", "main.py")],
    files: { "MAIN@V-1": { kind: "text", text: now } },
    merge,
  });
  await fake.workspace.read("main.py");
  const editor = { text: BASE };
  const typing = new EarlyTyping(fake.workspace, "MAIN", BASE, () => editor.text);
  /** What was written as the file's text, oldest first. */
  const writes = () =>
    fake.requests
      .filter((request): request is Write => request.op === "write" && request.draft !== true)
      .map(({ content }) => (content.type === "text" ? content.content : undefined));
  const drafts = () => fake.requests.filter((request) => (request as Write).draft === true).length;
  return { ...fake, editor, typing, writes, drafts };
};

/** Typed, stored twice on the timer, and typed in once more while the room is taking it in. */
export const openLate = async () => {
  const { editor, typing, drafts, calls } = await openFile();
  editor.text = "a = 1\nb = 2\n";
  typing.keep();
  typing.keep(); // asked again with nothing new: the same draft
  await tick();
  editor.text = "a = 1\nb = 2\nc =";
  typing.keep();
  await tick();
  const room = roomSaying(BASE);
  const carried = typing.carryInto(room, () => true, () => undefined);
  editor.text = "a = 1\nb = 2\nc = 3\n";
  await carried;
  await typing.clearDrafts();
  const cleared = calls.filter(([method]) => method === "clearDrafts").flatMap(([, , drafts]) => drafts as string[]);
  return { room: room.toString(), notesLeft: await listNotes(), drafts: drafts(), cleared: cleared.length };
};

export const typeWhileSomebodyWrites = async () => {
  const { editor, typing } = await openFile();
  editor.text = "a = 1\nb = 2\n";
  typing.keep();
  await tick();
  const room = roomSaying("# theirs\n" + BASE);
  await typing.carryInto(room, () => true, () => undefined);
  return room.toString();
};

/** The page goes with nothing said; another one opens the workspace. */
export const dieAndComeBack = async () => {
  const { editor, typing, workspace } = await openFile();
  editor.text = "a = 1\nb = 2\n";
  typing.keep();
  await tick();
  workspace.stop();

  const { onAnotherPage } = await import("../wsfs/aside.harness");
  const { replayedEntries, requests } = await onAnotherPage(async () => {
    const { connectToFake } = await import("../wsfs/workspace.harness");
    const next = await connectToFake({
      tree: [entry("MAIN", "main.py")],
      files: { "MAIN@V-1": { kind: "text", text: BASE } },
      merge,
    });
    const { replayedEntries } = await next.workspace.recover();
    await tick();
    return { replayedEntries, requests: next.requests };
  });
  const [write] = requests as Write[];
  return {
    replayedEntries,
    file: write?.content.type === "text" ? write.content.content : undefined,
    notesLeft: await listNotes(),
  };
};

export const closeTheTab = async () => {
  const { editor, typing, writes } = await openFile("# theirs\n" + BASE);
  editor.text = "a = 1\nb = 2\n";
  typing.keep();
  await tick();
  typing.store("main.py");
  await tick();
  return { file: writes().at(-1), notesLeft: await listNotes() };
};
