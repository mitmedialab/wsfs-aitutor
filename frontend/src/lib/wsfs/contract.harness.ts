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
  THINKING_LEVEL_LABELS,
  THINKING_LEVELS,
  type Metadata,
  type SubmittedRequest,
} from "./contract";

export const opChangesNothing = (op: SubmittedRequest["op"]) =>
  changesNothing({ op } as SubmittedRequest);

export const opIs = (op: SubmittedRequest["op"]) => ({
  create: isCreate({ op } as SubmittedRequest),
  write: isWrite({ op } as SubmittedRequest),
});

export const entryIs = (type: Metadata["type"], deleted: boolean | undefined) => {
  const entry = { type, ...(deleted === undefined ? {} : { deleted }) } as Metadata;
  return { live: isLive(entry), folder: isFolder(entry) };
};

export const labelsOf = () => THINKING_LEVELS.map((level) => THINKING_LEVEL_LABELS[level].label);
