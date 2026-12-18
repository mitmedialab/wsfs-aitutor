/**
 * What `reclaim.ts`'s tests call: a store and a browser that say what a test
 * tells them to. Imported by `reclaim.ts` as a type only.
 */
import { onTestFinished } from "vitest";
import { write } from "./fixtures.harness";
import type { Entry } from "./outbox";
import { alone as aloneOf, collectable, headroom, sweep } from "./reclaim";

const makeRow = (workspace: string, digest: string): { workspace: string; entry: Entry } => ({
  workspace,
  entry: { ...write("E", `TX-${digest}`), content: digest },
});

const START_TIME = 1_000;

const PAYLOADS = [
  { workspace: "W-1", digest: "ORPHAN", size: 40, at: 10 },
  { workspace: "W-1", digest: "NAMED", size: 20, at: 10 },
  // named, but by a row in ANOTHER workspace: the store is scoped
  { workspace: "W-2", digest: "NAMED-IN-W1", size: 5, at: 10 },
  // too new to be sure of
  { workspace: "W-1", digest: "JUST-ARRIVED", size: 7, at: 1_500 },
  // predates timestamps, so predates this pass
  { workspace: "W-1", digest: "UNTIMED", size: 3 },
];

export const collectGarbage = () =>
  collectable(PAYLOADS, [makeRow("W-1", "NAMED"), makeRow("W-1", "NAMED-IN-W1")], START_TIME).map(
    (one) => `${one.workspace}:${one.digest}`,
  );

export const sweepStore = async (garbage: boolean, crowdedAfter: boolean) => {
  const droppedPayloads: string[] = [];
  const payloads = [
    ...(garbage ? [{ workspace: "W-1", digest: "ORPHAN", size: 40, at: 10 }] : []),
    { workspace: "W-1", digest: "NAMED", size: 20, at: 10 },
    { workspace: "W-2", digest: "ALSO-NAMED", size: 10, at: 10 },
  ];
  const verdict = await sweep(
    {
      listQueuedRows: async () => [makeRow("W-1", "NAMED"), makeRow("W-2", "ALSO-NAMED")],
      payloads: async () => payloads,
      drop: async (of) => void droppedPayloads.push(...of.map((one) => `${one.workspace}:${one.digest}`)),
    },
    async () => ({ usage: crowdedAfter ? 99 : 1, quota: 100 }),
    () => START_TIME,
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
