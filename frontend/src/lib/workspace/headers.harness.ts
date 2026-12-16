/**
 * What `headers.ts`'s tests call. The table is module state, so each test
 * writes under names no other test uses. Imported by `headers.ts` as a type
 * only.
 */
import { headerFor, setHeaderFor } from "./headers";

/** A header written for `written`, asked for at `asked`. */
export const headerAt = (written: string, asked: string) => {
  setHeaderFor(written, "## Greet somebody");
  return headerFor(asked);
};
