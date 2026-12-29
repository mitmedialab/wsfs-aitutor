/** What `saved.ts`'s tests call: how long each thing has waited, rather than since when. Imported as a type only. */
import { describe, type Facts } from "./saved";

const NOW = 1_000_000;

type Waits = Partial<Pick<Facts, "isOpen" | "isCaughtUp" | "replacedBy">> & {
  unansweredFor?: number;
  cutOffFor?: number;
  notInFileFor?: number;
  refusedFor?: number;
};

/** The label for a file that is open and saved, but for what `waits` says. */
export const label = ({ unansweredFor, cutOffFor, notInFileFor, refusedFor, ...facts }: Waits) => {
  const since = (wait: number | undefined) => (wait === undefined ? undefined : NOW - wait);
  return describe(
    {
      isOpen: true,
      isCaughtUp: true,
      replacedBy: undefined,
      ...facts,
      unansweredSince: since(unansweredFor),
      cutOffSince: since(cutOffFor),
      refusal: refusedFor === undefined ? undefined : { since: NOW - refusedFor },
      notInFileSince: since(notInFileFor),
    },
    NOW,
  ).label;
};
