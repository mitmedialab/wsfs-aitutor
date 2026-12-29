/** What `kept.ts`'s tests call. Imported by `kept.ts` as a type only. */
import { collectDigests, createInMemoryStorage } from "./kept";
import { write } from "./fixtures.harness";
import type { Entry } from "./outbox";

const makeEntry = (transaction: string, content?: string, basis?: string[]): Entry => ({
  ...write("E-1", transaction),
  ...(content ? { content } : {}),
  ...(basis ? { basis } : {}),
});

export const keepAcrossALoad = () => {
  const { outboxStore, restoreOutbox } = createInMemoryStorage({ entries: [makeEntry("TX-1", "D-0")], answeredTransactions: ["TX-0"] });
  outboxStore.recordChange({ entries: [{ ...makeEntry("TX-2"), after: "TX-1" }, makeEntry("TX-3")] });
  // TX-1 is answered; TX-2, made after it, says so no longer -- one change
  outboxStore.recordChange({ entries: [makeEntry("TX-2")], removals: ["TX-1"] });
  outboxStore.recordAnswers(["TX-1"]);
  const now = restoreOutbox();
  return {
    entries: now.entries.map((one) => one.request.transaction),
    after: now.entries[0]?.after,
    answeredTransactions: now.answeredTransactions,
  };
};

export const collectFromRows = () => [
  ...collectDigests([makeEntry("TX-1", "D-1"), makeEntry("TX-2", "D-2", ["D-0", "D-1"]), makeEntry("TX-3", "D-1")]),
];
