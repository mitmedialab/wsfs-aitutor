/** What `events.ts`'s tests run. Imported there as a type only. */
import { Events } from "./events";

/**
 * Three listeners on one event, the first of which stops listening after the
 * first time; with `throwing`, a fourth in the middle that throws each time.
 */
export const heard = (throwing: boolean) => {
  let reported = 0;
  const events = new Events<{ ping: number }>(() => (reported += 1));
  const got: number[] = [];
  const stop = events.on("ping", (n) => got.push(n));
  if (throwing)
    events.on("ping", () => {
      throw new Error("a mistake in an add-on");
    });
  events.on("ping", (n) => got.push(n * 10));
  events.say("ping", 1);
  stop();
  events.say("ping", 2);
  return { got, reported };
};
