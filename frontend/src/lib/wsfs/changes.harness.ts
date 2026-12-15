/**
 * What `changes.ts`'s tests call: two moments of one workspace, by name, and
 * the changes between them. Imported by `changes.ts` as a type only.
 */
import { between } from "./changes";
import { snapshot } from "./confirmed";
import { of } from "./effective";
import { create, entry, folder, rename } from "./fixtures.harness";
import type { Metadata } from "./contract";
import type { Entry } from "./outbox";

type Moment = { confirmed: Metadata[]; queued?: Entry[] };

const ONE = entry("E-1", "one.py");

const SCENARIOS: Record<string, [before: Moment, after: Moment]> = {
  "own rename confirmed": [
    { confirmed: [ONE], queued: [rename("E-1", "renamed.py", "TX-1")] },
    { confirmed: [{ ...ONE, name: "renamed.py", name_version: "TX-1" }] },
  ],
  "own rename refused": [
    { confirmed: [ONE], queued: [rename("E-1", "renamed.py", "TX-1")] },
    { confirmed: [ONE] },
  ],
  "their rename": [
    { confirmed: [ONE] },
    { confirmed: [{ ...ONE, name: "theirs.py", name_version: "TX-THEIRS" }] },
  ],
  "parent spelled differently": [
    { confirmed: [{ ...ONE, parent: undefined } as Metadata] },
    { confirmed: [{ ...ONE, parent: null }] },
  ],
  reparented: [
    { confirmed: [ONE] },
    { confirmed: [{ ...ONE, parent: "F-1", parent_version: "TX-2" }] },
  ],
  removed: [
    { confirmed: [ONE] },
    { confirmed: [{ ...ONE, deleted: true, deleted_version: "TX-2" }] },
  ],
  restored: [
    { confirmed: [{ ...ONE, deleted: true, deleted_version: "TX-2" }] },
    { confirmed: [{ ...ONE, deleted: false, deleted_version: "TX-3" }] },
  ],
  written: [
    { confirmed: [ONE] },
    { confirmed: [{ ...ONE, content_version: "TX-2" }] },
  ],
  "folder renamed": [
    { confirmed: [folder("E-1", "lib")] },
    { confirmed: [folder("E-1", "src", { name_version: "TX-2" })] },
  ],
  appeared: [{ confirmed: [ONE] }, { confirmed: [ONE, entry("E-2", "two.py")] }],
  "one leaves as another takes its name": [
    { confirmed: [ONE, entry("E-3", "three.py")] },
    {
      confirmed: [
        entry("E-2", "one.py"),
        entry("E-3", "three.py", { content_version: "TX-4" }),
      ],
    },
  ],
  "own create refused": [
    { confirmed: [ONE], queued: [create("E-9", "nine.py", "TX-C")] },
    { confirmed: [ONE] },
  ],
};

export const scenario = (name: string) => {
  const [before, after] = SCENARIOS[name]!;
  return between(
    of(snapshot(before.confirmed), before.queued ?? []),
    of(snapshot(after.confirmed), after.queued ?? []),
  );
};
