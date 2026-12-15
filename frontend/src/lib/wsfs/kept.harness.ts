/** What `kept.ts`'s tests call. Imported by `kept.ts` as a type only. */
import { referenced, remembering } from "./kept";
import { write } from "./fixtures.harness";
import type { Entry } from "./outbox";

const held = (transaction: string, content?: string, basis?: string): Entry => ({
  ...write("E-1", transaction),
  ...(content ? { content } : {}),
  ...(basis ? { basis: { after: "TX-0", content: basis } } : {}),
});

export const keptAcrossALoad = () => {
  const { kept, restored } = remembering({ entries: [held("TX-1", "D-0")], recorded: ["TX-0"] });
  kept.moved({ written: [held("TX-2"), held("TX-3")] });
  // TX-1 is answered; TX-2, chained behind it, is handed its digest -- one change
  kept.moved({ written: [held("TX-2", undefined, "D-1")], gone: ["TX-1"] });
  kept.answered(["TX-1"]);
  const now = restored();
  return {
    entries: now.entries.map((one) => one.request.transaction),
    amended: now.entries[0]?.basis?.content,
    recorded: now.recorded,
  };
};

export const referencedBy = () => [
  ...referenced([held("TX-1", "D-1"), held("TX-2", "D-2", "D-0"), held("TX-3", "D-1")]),
];
