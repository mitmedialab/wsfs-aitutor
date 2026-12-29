/**
 * What `contract.ts`'s tests call: its predicates, asked of the one field each
 * reads, so a test can name a request or an entry by that field alone.
 * Imported by `contract.ts` as a type only.
 */
import contractOfTheServer from "../../../../backend/wsfs/contract.py?raw";
import {
  ALREADY_WRITTEN,
  changesNothing,
  ENTRY_UNKNOWN,
  ID_TAKEN,
  isFolder,
  isLive,
  NOT_SEEN,
  OTHER_DOCUMENT,
  THINKING_LEVEL_LABELS,
  THINKING_LEVELS,
  UNSOUND,
  type Metadata,
  type SubmittedRequest,
} from "./contract";

export const opChangesNothing = (op: SubmittedRequest["op"]) =>
  changesNothing({ op } as SubmittedRequest);

export const entryIs = (type: Metadata["type"], deleted: boolean | undefined) => {
  const entry = { type, ...(deleted === undefined ? {} : { deleted }) } as Metadata;
  return { live: isLive(entry), folder: isFolder(entry) };
};

export const labelsOf = () => THINKING_LEVELS.map((level) => THINKING_LEVEL_LABELS[level].label);

/** Whether each refusal and reason that the browser looks for is as the server says it. */
export const saidByTheServer = () => {
  const said = (name: string) => new RegExp(`^    ${name} = "(.*)"$`, "m").exec(contractOfTheServer)?.[1];
  return {
    UNSOUND: said("UNKNOWN_VERSION") === UNSOUND,
    OTHER_DOCUMENT: said("OTHER_DOCUMENT") === OTHER_DOCUMENT,
    NOT_SEEN: said("NOT_SEEN") === NOT_SEEN,
    ALREADY_WRITTEN: said("ALREADY_WRITTEN") === ALREADY_WRITTEN,
    ENTRY_UNKNOWN: said("ENTRY_UNKNOWN") === ENTRY_UNKNOWN,
    ID_TAKEN: said("ID_TAKEN") === ID_TAKEN,
  };
};
