/** What `room-store.ts`'s tests call: one room's stores, answered as the test says. Imported as a type only. */
import { onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import type { Room } from "./room.svelte";
import { RoomStore } from "./room-store";
import { Refusal } from "../wsfs/transport";

type Step = "accepted" | "refused" | "held" | "sent" | "answered" | "written by somebody else";

/** After each step, whether the room says it holds text that is not its file's. */
export const unstoredThrough = async (steps: Step[]) => {
  vi.useFakeTimers(); // a refused store is tried again a moment later; these end before that
  onTestFinished(() => void vi.useRealTimers());
  let file = "what the file said first";
  let answer: (outcome: { rejected: boolean }) => void = () => {};
  let text = "what the file said first";
  const room = {
    entry: "E-1",
    doc: new Y.Doc(),
    text: { toString: () => text },
    trouble: undefined as unknown,
    replacement: "a file that is gone, so that a held store is not handed over as well",
    rooms: {
      path: () => "main.py",
      workspace: {
        readConfirmed: () => ({ kind: "text", text: file }),
        keep: () => ({ transaction: "TX", settled: Promise.resolve() }),
        writeShared: (_: string, sent: string) => ({
          transaction: "TX",
          settled: new Promise((resolve) => {
            answer = (outcome) => {
              if (!outcome.rejected) file = sent;
              resolve(outcome);
            };
          }),
        }),
      },
    },
  };
  const store = new RoomStore(room as unknown as Room);
  const unstored: boolean[] = [];
  for (const step of steps) {
    if (step === "written by somebody else") file = text;
    else if (step === "answered") answer({ rejected: false });
    else {
      room.trouble = step === "held" ? { message: "not reaching anybody", passing: true } : undefined;
      text += ", and more";
      store.send();
      if (step === "accepted" || step === "refused") answer({ rejected: step === "refused" });
    }
    await vi.advanceTimersByTimeAsync(0);
    unstored.push(store.unstoredSince() !== undefined);
  }
  return unstored;
};

/**
 * A store whose first `refusals` tries the server turns away, for a file that
 * goes on saying less than the room: in ms, when each try was sent.
 */
export const storesAfterRefusals = async (refusals: number) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const start = Date.now();
  const sentAt: number[] = [];
  const room = {
    entry: "E-1",
    doc: new Y.Doc(),
    text: { toString: () => "typed" },
    isHandingOver: false,
    storeWhatNobodyStored: async () => void store.send(),
    rooms: {
      workspace: {
        writeShared: () => {
          sentAt.push(Date.now() - start);
          return { transaction: "TX", settled: Promise.resolve({ rejected: sentAt.length <= refusals }) };
        },
      },
    },
  };
  const store = new RoomStore(room as unknown as Room);
  store.send();
  await vi.advanceTimersByTimeAsync(60_000);
  return sentAt;
};

/**
 * A store made while the service is away, for a host that can't be reached
 * either until `hostBackAt`, when the store lands. In ms: when each hand-over
 * was asked of the host, and when it took one. `then`: what happens at 1500.
 */
export const handsOver = async ({
  hostBackAt,
  isFirstNeverAnswered = false,
  then,
}: {
  hostBackAt: number;
  isFirstNeverAnswered?: boolean;
  then?: "the service has it" | "the file is closed" | "the host refuses it";
}) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const start = Date.now();
  const at = () => Date.now() - start;
  const doc = new Y.Doc();
  doc.getText("text").insert(0, "typed while both were away");
  const asked: number[] = [];
  const taken: number[] = [];
  let isRefused = false;
  let land: (answer: { rejected: boolean }) => void = () => {};
  const room = {
    entry: "E-1",
    doc,
    text: doc.getText("text"),
    isLive: false,
    isHandingOver: true,
    isClosing: false,
    rooms: {
      host: {
        handOver: async () => {
          asked.push(at());
          if (isFirstNeverAnswered && asked.length === 1) return new Promise(() => {});
          if (isRefused) throw new Refusal("POST /updates: 413", { isFinal: true });
          if (at() < hostBackAt) throw new Error("the host is away");
          taken.push(at());
        },
      },
      workspace: { writeShared: () => ({ transaction: "TX", settled: new Promise((resolve) => (land = resolve)) }) },
    },
  };
  new RoomStore(room as unknown as Room).send();
  setTimeout(() => land({ rejected: false }), hostBackAt);
  if (then !== undefined)
    setTimeout(() => {
      if (then === "the file is closed") Object.assign(room, { isClosing: true, isHandingOver: false });
      else if (then === "the host refuses it") isRefused = true;
      else Object.assign(room, { isLive: true, isHandingOver: false });
    }, 1500);
  await vi.advanceTimersByTimeAsync(60_000);
  return { asked: asked.length, takenWithin: taken.map((one) => one - hostBackAt) };
};
