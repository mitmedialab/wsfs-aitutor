/**
 * What `reclaim.ts`'s tests call: a store and a browser that say what a test
 * tells them to. Imported by `reclaim.ts` as a type only.
 */
import { onTestFinished } from "vitest";
import { write } from "./fixtures.harness";
import type { Entry } from "./outbox";
import { alone as aloneOf, headroom, splitByUse, sweep, type Payload } from "./reclaim";

const makeRow = (workspace: string, content: string, basis?: string[]): { workspace: string; entry: Entry } => ({
  workspace,
  entry: { ...write("E", `TX-${content}`), content, ...(basis === undefined ? {} : { basis }) },
});

const stored = (...keys: string[]): Payload[] => keys.map((key) => ({ workspace: key.slice(0, 3), digest: key.slice(4), size: 10 }));
const keysOf = (payloads: Payload[]) => payloads.map(({ workspace, digest }) => `${workspace}:${digest}`);

export const splitPayloads = () => {
  const { garbage, named } = splitByUse(
    stored("W-1:ORPHAN", "W-1:NAMED", "W-1:MADE-FROM", "W-1:NAMED-IN-W1", "W-2:NAMED-IN-W1"),
    [makeRow("W-1", "NAMED", ["MADE-FROM"]), makeRow("W-1", "NAMED-IN-W1")],
  );
  return { garbage: keysOf(garbage), named: keysOf(named) };
};

export const sweepStore = async (garbage: boolean, crowdedAfter: boolean) => {
  let droppedPayloads: string[] = [];
  const payloads = [
    ...(garbage ? [{ workspace: "W-1", digest: "ORPHAN", size: 40 }] : []),
    { workspace: "W-1", digest: "NAMED", size: 20 },
    { workspace: "W-2", digest: "ALSO-NAMED", size: 10 },
  ];
  const verdict = await sweep(
    {
      sweepBytes: async (split) => {
        const found = split(payloads, [makeRow("W-1", "NAMED"), makeRow("W-2", "ALSO-NAMED")]);
        droppedPayloads = keysOf(found.garbage);
        return found;
      },
    },
    async () => ({ usage: crowdedAfter ? 99 : 1, quota: 100 }),
  );
  return { verdict, droppedPayloads };
};

const replace = (name: "storage" | "locks", value: unknown) => {
  const real = Object.getOwnPropertyDescriptor(navigator, name);
  Object.defineProperty(navigator, name, { configurable: true, value });
  onTestFinished(() => {
    if (real) Object.defineProperty(navigator, name, real);
    else delete (navigator as unknown as Record<string, unknown>)[name];
  });
};

export const headroomWhen = (says: "estimate" | "nothing" | "half" | "throws") => {
  replace(
    "storage",
    says === "nothing"
      ? undefined
      : {
          estimate: async () => {
            if (says === "throws") throw new Error("denied");
            return says === "half" ? { usage: 5 } : { usage: 5, quota: 100 };
          },
        },
  );
  return headroom();
};

export const alone = (locks: "absent" | "free" | "held") => {
  replace(
    "locks",
    locks === "absent"
      ? undefined
      : {
          request: async (
            _name: string,
            _options: unknown,
            work: (lock: object | null) => Promise<unknown>,
          ) => work(locks === "free" ? {} : null),
        },
  );
  return aloneOf(async () => "worked", "otherwise");
};
