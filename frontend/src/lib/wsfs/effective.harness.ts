/** What `effective.ts`'s tests call. Imported by `effective.ts` as a type only. */
import { snapshot } from "./confirmed";
import { live, of } from "./effective";
import { create, entry, move, remove, rename, write } from "./fixtures.harness";

const confirmOneFile = () =>
  snapshot([entry("E-1", "one.py", { modified_at: { minted_at: null, offset: null, accepted_at: "confirmed" } } as never)]);

const QUEUED_OPS = {
  rename: () => rename("E-1", "renamed.py", "TX-1"),
  move: () => move("E-1", "moved.py", "F-1", "TX-1"),
  delete: () => remove("E-1", "TX-1"),
  write: () => write("E-1", "TX-1"),
  create: () => create("E-2", "new.py", "TX-1", "hello"),
  "create-without-content": () => create("E-2", "new.py", "TX-1", null),
  "create-already-confirmed": () => create("E-1", "one.py", "TX-1", "hello"),
};

/** One queued op over `one.py`: what the view says of the entry it touches, and who it credits. */
export const overlayOne = (op: keyof typeof QUEUED_OPS) => {
  const item = QUEUED_OPS[op]();
  const id = (item.request as { id: string }).id;
  const effective = of(confirmOneFile(), [item]);
  const metadata = effective.view.get(id)!;
  return {
    entry: {
      name: metadata.name,
      parent: metadata.parent ?? null,
      deleted: metadata.deleted === true,
      name_version: metadata.name_version,
      content_version: metadata.content_version ?? null,
      accepted_at: metadata.modified_at?.accepted_at ?? null,
    },
    authorship: effective.authorship.get(id),
  };
};

export const queueForAnUnseenEntry = () => {
  const effective = of(confirmOneFile(), [rename("E-1", "a.py", "TX-1"), rename("NEVER", "b.py", "TX-2")]);
  return { queuedTransactions: [...effective.queuedTransactions], inView: [...effective.view.keys()] };
};

export const liveNames = () =>
  live(snapshot([entry("A", "kept.py"), entry("B", "gone.py", { deleted: true })])).map(
    (one) => one.name,
  );
