/**
 * Every id this client sends, it mints.
 *
 * UUIDv7, from `uuid` -- the package rather than a hand-rolled one, for two
 * reasons that are not "it is fewer lines".
 *
 * It is monotonic WITHIN a millisecond. A hand-rolled v7 re-randomizes the
 * tail on every call, so two ids minted in the same tick have no order between
 * them; `uuid` carries a sequence counter, so a queue read back in id order is
 * the order it was written. That is a property this client leans on rather
 * than a nicety.
 *
 * And it needs only `crypto.getRandomValues`, not `crypto.randomUUID`. The
 * latter is the one that breaks on older browsers and in every non-secure
 * context; the former has been there since IE11.
 */
import { v7 } from "uuid";

/**
 * A new UUIDv7 for an entry or a transaction. Ids minted here sort in the
 * order they were minted, even within one millisecond, and carry the time
 * they were minted (see `readMintTime`).
 */
export const mint = v7;

/**
 * A page load's identity, stamped on outbox entries and drafts. An entry
 * carrying this session already produced an optimistic change on screen; one
 * carrying an older session survived a reload and certainly did not.
 */
export const session = mint();

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { mintBackToBack, sessionIsV7 } from "./identity.harness";

declare namespace mint {
  /**
   * Monotonic WITHIN a millisecond: a thousand ids minted back to back sort in
   * the order they were minted, which is the property a queue read back in id
   * order leans on.
   */
  export type Monotonic = Expect<Invoke<typeof mintBackToBack, [count: 1000]>, "=", true>;
}

declare namespace session {
  /** a page load's identity is itself a v7, so it carries when the page loaded */
  export type IsV7 = Expect<Invoke<typeof sessionIsV7, []>, "=", true>;
}
