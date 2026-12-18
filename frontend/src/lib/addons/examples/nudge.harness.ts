/** What `nudge.svelte.ts`'s tests run. Imported there as a type only. */
import { vi } from "vitest";
import { fakeWorkspace } from "../fake";
import { Nudge } from "./nudge.svelte";

/** A thirty-second nudge, on a fake clock, through a short session. */
export const timeline = async () => {
  vi.useFakeTimers();
  try {
    const { handle, say, prompts } = fakeWorkspace();
    const nudge = new Nudge({ seconds: 30, question: "Any hint?" });
    const act = () => say("action", { kind: "edit", what: {} });
    const detach = nudge.attach(handle);
    const atAttach = nudge.idle;
    vi.advanceTimersByTime(29_000);
    const quietForTwentyNine = nudge.idle;
    vi.advanceTimersByTime(1_000);
    const quietForThirty = nudge.idle;
    act();
    const afterAction = nudge.idle;
    for (let second = 0; second < 60; second += 20) {
      vi.advanceTimersByTime(20_000);
      act();
    }
    const busyForAMinute = nudge.idle;
    vi.advanceTimersByTime(30_000);
    const quietAgain = nudge.idle;
    await nudge.ask();
    const afterQuestion = nudge.idle;
    detach();
    vi.advanceTimersByTime(600_000);
    return {
      atAttach,
      quietForTwentyNine,
      quietForThirty,
      afterAction,
      busyForAMinute,
      quietAgain,
      afterQuestion,
      prompts,
      longAfterDetach: nudge.idle,
    };
  } finally {
    vi.useRealTimers();
  }
};
