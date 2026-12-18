/** What `events.ts`'s tests run. Imported there as a type only. */
import { Events } from "./events";

/**
 * Three listeners on one event, the first of which stops listening after the
 * first time; with `hasThrowingListener`, a fourth in the middle that throws each time.
 */
export const sayToThreeListeners = (hasThrowingListener: boolean) => {
  let reportCount = 0;
  const events = new Events<{ ping: number }>(() => (reportCount += 1));
  const values: number[] = [];
  const stop = events.on("ping", (n) => values.push(n));
  if (hasThrowingListener)
    events.on("ping", () => {
      throw new Error("a mistake in an add-on");
    });
  events.on("ping", (n) => values.push(n * 10));
  events.say("ping", 1);
  stop();
  events.say("ping", 2);
  return { values, reportCount };
};

/**
 * Two listeners, the first of which, the first time it hears, adds a third
 * and stops the second; said twice.
 */
export const changeListenersWhileSaying = () => {
  const events = new Events<{ ping: number }>();
  const lines: string[] = [];
  let hasChanged = false;
  events.on("ping", (n) => {
    lines.push(`first ${n}`);
    if (hasChanged) return;
    hasChanged = true;
    events.on("ping", (m) => lines.push(`added ${m}`));
    stopSecond();
  });
  const stopSecond = events.on("ping", (n) => lines.push(`second ${n}`));
  events.say("ping", 1);
  events.say("ping", 2);
  return lines;
};
