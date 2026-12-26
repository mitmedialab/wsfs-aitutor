/**
 * A page opened before the rooms were made anew (COLLABORATION.md, "Changing
 * service") is in rooms nobody else joins any more. The server does nothing it
 * asks (412, `backend/utils/old_pages.py`), so it opens again, by itself. So
 * does the page of somebody after whom another person signed in in this browser
 * (`makeWay` in `api.ts`): what waits is theirs, and is sent when they are back.
 *
 * WHAT WAS TYPED GOES FIRST TO THE DISK. Its saves are queued there
 * (`wsfs/indexed.ts`) and sent by the page that opens next. This machine's
 * copy of the old room is of no use to that page, so whatever is in the room
 * alone would stay behind. And the page takes no more keys: one pressed after
 * the last look would show, and be gone.
 */
import { anythingUnsaved, forgetAll } from "../wsfs/unsaved";
import { keepEverythingTyped } from "./leaving";

/** How long the disk is waited for before opening again without it. */
const PATIENCE_MS = 5_000;

/** Makes the function that opens this page again: once, however often it is called. */
export const reopener = ({
  takeNoMore = () => void (document.documentElement.inert = true),
  reload = () => location.reload(),
  patienceMs = PATIENCE_MS,
}: { takeNoMore?: () => void; reload?: () => void; patienceMs?: number } = {}): (() => void) => {
  let hasBegun = false;
  return () => {
    if (hasBegun) return;
    hasBegun = true;
    takeNoMore();
    void (async () => {
      const giveUpAt = Date.now() + patienceMs;
      do {
        keepEverythingTyped();
        await new Promise((wake) => setTimeout(wake, 50));
      } while (anythingUnsaved() && Date.now() < giveUpAt);
      // Or the browser asks whether to leave, and somebody who stays goes on typing where nobody hears it.
      forgetAll();
      reload();
    })();
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `old-page.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { openAgain } from "./old-page.harness";

declare namespace reopener {
  /**
   * The page opens again once, when what was typed is on the disk, and without
   * the browser asking. It stops taking keys before it first looks. A disk that never answers is not waited for for ever.
   */
  export type OpensAgain = Table<
    typeof openAgain,
    [
      [args: [{ writtenAfter: 1 }], expected: { reloads: 1; wasWritten: true; asks: false; keysTakenBefore: 0 }],
      [args: [{ writtenAfter: 4 }], expected: { reloads: 1; wasWritten: true; asks: false; keysTakenBefore: 0 }],
      [args: [{ writtenAfter: "never" }], expected: { reloads: 1; wasWritten: false; asks: false; keysTakenBefore: 0 }],
    ]
  >;
}
