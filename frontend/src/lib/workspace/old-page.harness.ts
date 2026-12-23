/** Drives `reopener` for the examples in `old-page.ts`: one open file, and a disk that takes a while. */
import { onTestFinished } from "vitest";
import { anythingUnsaved, forgetAll, hold, release } from "../wsfs/unsaved";
import { keepOnLeaving } from "./leaving";
import type { OpenFile } from "./open-file.svelte";
import type { Id } from "./tree-model";
import { reopener } from "./old-page";

/** An old page with something typed, on the disk once it was asked to keep it `writtenAfter` times. */
export const openAgain = async ({ writtenAfter }: { writtenAfter: number | "never" }) => {
  let asked = 0;
  let reloads = 0;
  let keysTakenBefore: number | undefined;
  const file = {
    sharedText: { keepWhatWasTyped: () => void ((asked += 1) === writtenAfter && release("MAIN")), rescueWhatWasTyped: () => {} },
  } as unknown as OpenFile;
  onTestFinished(keepOnLeaving(new Map([["MAIN" as Id, file]]), () => {}));
  onTestFinished(forgetAll);
  hold("MAIN");
  const openThisAgain = reopener({
    patienceMs: 300,
    takeNoMore: () => void (keysTakenBefore ??= asked),
    reload: () => {
      reloads += 1;
    },
  });
  openThisAgain();
  openThisAgain();
  await new Promise((wake) => setTimeout(wake, 40));
  for (let waited = 0; reloads === 0 && waited < 1_000; waited += 10) await new Promise((wake) => setTimeout(wake, 10));
  const wasWritten = writtenAfter !== "never" && asked >= writtenAfter;
  await new Promise((wake) => setTimeout(wake, 100));
  return { reloads, wasWritten, asks: anythingUnsaved(), keysTakenBefore };
};
