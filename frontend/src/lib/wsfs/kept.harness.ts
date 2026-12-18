/** What `kept.ts`'s tests call. Imported by `kept.ts` as a type only. */
import { collectDigests, createInMemoryStorage } from "./kept";
import { write } from "./fixtures.harness";
import type { Entry } from "./outbox";

const makeEntry = (transaction: string, content?: string, basis?: string): Entry => ({
  ...write("E-1", transaction),
  ...(content ? { content } : {}),
  ...(basis ? { basis: { after: "TX-0", content: basis } } : {}),
});

export const keepAcrossALoad = () => {
  const { outboxStore, restoreOutbox } = createInMemoryStorage({ entries: [makeEntry("TX-1", "D-0")], answeredTransactions: ["TX-0"] });
  outboxStore.recordChange({ entries: [makeEntry("TX-2"), makeEntry("TX-3")] });
  // TX-1 is answered; TX-2, chained behind it, is handed its digest -- one change
  outboxStore.recordChange({ entries: [makeEntry("TX-2", undefined, "D-1")], removals: ["TX-1"] });
  outboxStore.recordAnswers(["TX-1"]);
  const now = restoreOutbox();
  return {
    entries: now.entries.map((one) => one.request.transaction),
    amendedBasis: now.entries[0]?.basis?.content,
    answeredTransactions: now.answeredTransactions,
  };
};

export const collectFromRows = () => [
  ...collectDigests([makeEntry("TX-1", "D-1"), makeEntry("TX-2", "D-2", "D-0"), makeEntry("TX-3", "D-1")]),
];
