/**
 * What `loop.ts`'s tests call: the loop on Vitest's fake clock, with jitter
 * pinned to the top of its range, and what it did when. Imported by `loop.ts`
 * as a type only.
 */
import { onTestFinished, vi } from "vitest";
import { jitter, run, type Cycle } from "./loop";

export const jitterBounds = (delay: number) => {
  const draws = Array.from({ length: 2_000 }, () => jitter(delay));
  return {
    inside: draws.every((one) => one >= delay / 2 && one <= delay),
    spread: Math.max(...draws) - Math.min(...draws) > delay / 4,
  };
};

const TIMING = { watchdogMs: 1_000, minBackoffMs: 100, maxBackoffMs: 400 };

export const timeline = async (
  scenario: "refusing" | "dropping" | "swallowed" | "heartbeating" | "nudged" | "stopped mid-reconcile",
) => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(1);
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const startTime = Date.now();
  const log: string[] = [];
  const at = (what: string) => log.push(`${what}@${Date.now() - startTime}`);
  let tokens = 0;
  let stop = () => {};

  const cycle: Cycle = {
    reconcile: async () => {
      at("reconcile");
      if (scenario === "refusing") throw new Error("503");
      if (scenario === "stopped mid-reconcile") {
        await Promise.resolve(); // `run` has returned, and `stop` is the loop's
        stop();
      }
      return `T-${(tokens += 1)}`;
    },
    follow: (token, alive, until) => {
      at(`follow ${token}`);
      // taken back WHILE OPEN, as opposed to tidied away after it had ended
      let open = true;
      until.addEventListener("abort", () => open && at("taken back"));
      if (scenario === "dropping") return Promise.resolve().then(() => void (open = false));
      if (scenario === "heartbeating") {
        const heartbeat = setInterval(alive, 500);
        until.addEventListener("abort", () => clearInterval(heartbeat));
      }
      return new Promise<void>((end) =>
        until.addEventListener("abort", () => {
          open = false;
          end();
        }),
      );
    },
    onFailure: () => at("failed"),
  };

  const loop = run(cycle, TIMING);
  stop = loop.stop;
  if (scenario === "nudged") {
    await vi.advanceTimersByTimeAsync(300);
    loop.nudge();
    await vi.advanceTimersByTimeAsync(150);
  } else {
    const horizon = { refusing: 1_200, dropping: 250, swallowed: 1_150, heartbeating: 3_000 };
    await vi.advanceTimersByTimeAsync(horizon[scenario as keyof typeof horizon] ?? 50);
  }
  const logBeforeStop = [...log]; // before stopping, which takes back whatever is open
  loop.stop();
  return logBeforeStop;
};
