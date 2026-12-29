/** What `SyncState.svelte`'s test snippets are handed, as `h`. Imported as a type only. */
export { sleep } from "$lib/harness";

/** An open file whose room is open and live, that is typed in and answered for when the test says. */
export const standInFile = () => {
  let since: number | undefined;
  let dirty = $state(false);
  return {
    get dirty() {
      return dirty;
    },
    readonly: false,
    room: { ready: true, isLive: true, isCaughtUp: true, notInFileSince: () => undefined, refusal: () => undefined, replacement: undefined } as never,
    unansweredSince: () => since,
    /** Something was typed, `ago` milliseconds back. */
    type: (ago = 0) => {
      since = Date.now() - ago;
      dirty = true;
    },
    /** The server answered for all of it. */
    answer: () => {
      since = undefined;
      dirty = false;
    },
  };
};

/** An open file whose document isn't here yet. */
export const openingFile = () => ({
  dirty: false,
  readonly: false,
  room: { ready: false, isLive: false, isCaughtUp: false, notInFileSince: () => undefined, refusal: () => undefined, replacement: undefined } as never,
  unansweredSince: () => undefined,
});

export const titleOf = (panel: HTMLElement) => panel.querySelector<HTMLElement>('[data-region="sync-state"]')?.title;

const text = (panel: HTMLElement, region: string) =>
  (panel.querySelector(`[data-region="${region}"]`)?.textContent ?? "").replace(/\s+/g, " ").trim();

/** What is on screen, and what a screen reader was last told. */
export const said = (panel: HTMLElement) => ({
  shown: text(panel, "sync-state"),
  announced: text(panel, "sync-announcement"),
});
