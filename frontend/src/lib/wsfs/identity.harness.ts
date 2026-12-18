/** What `identity.ts`'s tests call. Imported by it as a type only. */
import { mint, session } from "./identity";
import { readMintTime } from "./minted";

export const mintBackToBack = (count: number) => {
  const ids = Array.from({ length: count }, () => mint());
  return ids.every((id, at) => at === 0 || ids[at - 1]! < id);
};

export const sessionIsV7 = () => readMintTime(session) instanceof Date;
