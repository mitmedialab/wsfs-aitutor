/**
 * What `contract.ts`'s tests call: its predicates, asked of the one field each
 * reads, so a test can name a request or an entry by that field alone.
 * Imported by `contract.ts` as a type only.
 */
import {
  changesNothing,
  isCreate,
  isFolder,
  isLive,
  isWrite,
  THINKING_LABELS,
  THINKING_LEVELS,
  type Metadata,
  type Submitted,
} from "./contract";

export const opChangesNothing = (op: Submitted["op"]) =>
  changesNothing({ op } as Submitted);

export const opIs = (op: Submitted["op"]) => ({
  create: isCreate({ op } as Submitted),
  write: isWrite({ op } as Submitted),
});

export const entryIs = (type: Metadata["type"], deleted: boolean | undefined) => {
  const entry = { type, ...(deleted === undefined ? {} : { deleted }) } as Metadata;
  return { live: isLive(entry), folder: isFolder(entry) };
};

export const labelsOf = () => THINKING_LEVELS.map((level) => THINKING_LABELS[level].label);
