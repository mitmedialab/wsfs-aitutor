/**
 * Two people who use one browser, one after the other, in a workspace that is
 * both of theirs: what the first leaves waiting is theirs. Imported by
 * `kept.ts` as a type only.
 */
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { persistenceMechanism } from "./indexed";
import { judgingServer, tick } from "./judging-server.harness";
import { keepUnder } from "./kept";
import { connect } from "./workspace";

/**
 * Ada types with no connection and goes. Ben signs in, opens the same
 * workspace and goes, and Ada comes back. `inBetween` is what the file says
 * once Ben has been there, and `savedBy` is whose its last version is.
 */
export const takeTurns = async (what: "a save waiting" | "typing as the page went") => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  localStorage.clear();
  onTestFinished(() => (vi.unstubAllGlobals(), localStorage.clear()));
  const server = judgingServer({ f: "start\n" });

  const visit = async (person: string) => {
    const { transport, online } = server.client(person);
    const keptUnder = keepUnder("WS-1", person);
    const store = await persistenceMechanism(keptUnder);
    const { bytes, outboxStore, restoredOutbox } = store;
    const timing = { watchdogMs: 60_000, minBackoffMs: 5, maxBackoffMs: 20 };
    const workspace = connect({ workspace: "WS-1", keptUnder, transport, timing, bytes, outboxStore, restoredOutbox });
    await tick(50);
    await workspace.recover();
    await tick(50);
    return { workspace, online, leave: async () => (await store.flush(), workspace.stop()) };
  };

  const ada = await visit("ada");
  ada.online(false);
  await ada.workspace.read("f");
  if (what === "a save waiting") ada.workspace.write("f", "start\nAda's\n").settled.catch(() => undefined);
  else {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(server.document("f")));
    doc.getText("content").insert("start\n".length, "Ada's\n");
    ada.workspace.rescue("E-f", server.documentName("f"), Y.encodeStateAsUpdate(doc));
  }
  await tick(30);
  await ada.leave();
  await (await visit("ben")).leave();
  const inBetween = server.text("f");
  await (await visit("ada")).leave();
  return { inBetween, file: server.text("f"), savedBy: server.savedBy("f") };
};
