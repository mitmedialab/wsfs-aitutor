/**
 * The page going away, or out of sight, keeps what was typed in every open
 * file, and what the runs still going have printed.
 *
 * A tab being closed keeps its own file's typing (`OpenFile` in
 * `open-file.svelte.ts`); nothing closes the tabs when the whole page goes,
 * so this does it for all of them at once. `Workspace.svelte` listens for as
 * long as it is up.
 */
import type { Id } from "./tree-model";
import type { OpenFile } from "./open-file.svelte";

/** The open files of every workspace on the page. */
const onThisPage = new Set<ReadonlyMap<Id, OpenFile>>();

/** Queue what was typed in every open file, now: the page is about to be opened again (`old-page.ts`). */
export const keepEverythingTyped = (): void =>
  onThisPage.forEach((openFiles) => openFiles.forEach((open) => open.sharedText?.keepWhatWasTyped()));

/**
 * Keep every open file's typing when the page is hidden or goes; returns what
 * stops listening. Nothing happens outside a browser.
 *
 * `afterwards` is called when the page or the workspace goes, once the typing
 * is on its way: what a browser takes from a page as it goes is limited, and
 * the typing comes first. Not for a page kept to come back to
 * (`event.persisted`), whose programs go on where they were.
 */
export const keepOnLeaving = (openFiles: ReadonlyMap<Id, OpenFile>, afterwards: () => void): (() => void) => {
  /**
   * The page going away is a close that nobody clicked.
   *
   * A panel being shut is where unsaved typing is put away, and nothing
   * shuts the panels when the whole page goes -- but "I typed the last bit
   * and then closed the browser" is an ordinary way to stop working, and it
   * has to keep the last bit.
   *
   * `pagehide` rather than `beforeunload`, for the reason the debouncer
   * gives: registering `beforeunload` disqualifies the page from the
   * back/forward cache in several browsers, and this needs no prompt.
   *
   * RESCUE RATHER THAN THE ORDINARY KEEP, which is the whole of the fix
   * here: the ordinary one queues, and queueing is a round trip to
   * IndexedDB that a dying document never returns from. See
   * `rescueWhatWasTyped`.
   */
  const keepWhatNobodySaved = (event: PageTransitionEvent) => {
    openFiles.forEach((open) => open.sharedText?.rescueWhatWasTyped());
    if (!event.persisted) afterwards();
  };

  /**
   * HIDDEN IS THE LAST MOMENT ANYTHING IS PROMISED.
   *
   * `pagehide` is not guaranteed: a tab discarded under memory pressure, a
   * phone where the browser is swapped out, a window closed by the system
   * -- several of those get `visibilitychange` and nothing else, and it is
   * the only event the spec suggests treating as the end of a session.
   *
   * The ORDINARY keep here, not the rescue: the page is still alive and may
   * well come back, so this wants the outbox and its retries rather than a
   * single unacknowledged shot. Being cheap when nothing is dirty is what
   * makes it safe to run on every tab switch -- both of these start by
   * asking, and a file whose text has already left is not asked twice.
   */
  const keepBeforeHidden = () => {
    if (document.visibilityState !== "hidden") return;
    openFiles.forEach((open) => open.sharedText?.keepWhatWasTyped());
  };

  if (typeof window === "undefined") return () => {};
  onThisPage.add(openFiles);
  window.addEventListener("pagehide", keepWhatNobodySaved);
  document.addEventListener("visibilitychange", keepBeforeHidden);
  return () => {
    onThisPage.delete(openFiles);
    window.removeEventListener("pagehide", keepWhatNobodySaved);
    document.removeEventListener("visibilitychange", keepBeforeHidden);
    afterwards();
  };
};
