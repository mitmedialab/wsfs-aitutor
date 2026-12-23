/** What `room-store.ts`'s tests call: one room's stores, answered as the test says. Imported as a type only. */
import { onTestFinished, vi } from "vitest";
import type { Room } from "./room.svelte";
import { RoomStore } from "./room-store";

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
    text: { toString: () => text },
    trouble: undefined as unknown,
    replacement: "a file that is gone, so that a held store is not handed over as well",
    rooms: {
      path: () => "main.py",
      workspace: {
        readCached: () => ({ kind: "text", text: file }),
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
