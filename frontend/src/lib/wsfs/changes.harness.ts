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

type Moment = { confirmedEntries: Metadata[]; queuedItems?: Entry[] };

const ONE = entry("E-1", "one.py");

const SCENARIOS: Record<string, [before: Moment, after: Moment]> = {
  "own rename confirmed": [
    { confirmedEntries: [ONE], queuedItems: [rename("E-1", "renamed.py", "TX-1")] },
    { confirmedEntries: [{ ...ONE, name: "renamed.py", name_version: "TX-1" }] },
  ],
  "own rename refused": [
    { confirmedEntries: [ONE], queuedItems: [rename("E-1", "renamed.py", "TX-1")] },
    { confirmedEntries: [ONE] },
  ],
  "their rename": [
    { confirmedEntries: [ONE] },
    { confirmedEntries: [{ ...ONE, name: "theirs.py", name_version: "TX-THEIRS" }] },
  ],
  "parent spelled differently": [
    { confirmedEntries: [{ ...ONE, parent: undefined } as Metadata] },
    { confirmedEntries: [{ ...ONE, parent: null }] },
  ],
  reparent: [
    { confirmedEntries: [ONE] },
    { confirmedEntries: [{ ...ONE, parent: "F-1", parent_version: "TX-2" }] },
  ],
  removal: [
    { confirmedEntries: [ONE] },
    { confirmedEntries: [{ ...ONE, deleted: true, deleted_version: "TX-2" }] },
  ],
  restoration: [
    { confirmedEntries: [{ ...ONE, deleted: true, deleted_version: "TX-2" }] },
    { confirmedEntries: [{ ...ONE, deleted: false, deleted_version: "TX-3" }] },
  ],
  write: [
    { confirmedEntries: [ONE] },
    { confirmedEntries: [{ ...ONE, content_version: "TX-2" }] },
  ],
  "folder renamed": [
    { confirmedEntries: [folder("E-1", "lib")] },
    { confirmedEntries: [folder("E-1", "src", { name_version: "TX-2" })] },
  ],
  appearance: [{ confirmedEntries: [ONE] }, { confirmedEntries: [ONE, entry("E-2", "two.py")] }],
  "one leaves as another takes its name": [
    { confirmedEntries: [ONE, entry("E-3", "three.py")] },
    {
      confirmedEntries: [
        entry("E-2", "one.py"),
        entry("E-3", "three.py", { content_version: "TX-4" }),
      ],
    },
  ],
  "own create refused": [
    { confirmedEntries: [ONE], queuedItems: [create("E-9", "nine.py", "TX-C")] },
    { confirmedEntries: [ONE] },
  ],
};

export const scenario = (name: string) => {
  const [before, after] = SCENARIOS[name]!;
  return between(
    of(snapshot(before.confirmedEntries), before.queuedItems ?? []),
    of(snapshot(after.confirmedEntries), after.queuedItems ?? []),
  );
};
