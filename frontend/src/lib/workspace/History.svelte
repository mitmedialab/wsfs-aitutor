<!--
  @component
  A dialog listing what one file has said, newest first -- unsent work, then
  the server's versions, drafts and refusals -- with a way to look at any of
  them and to restore one as a new write. Each version the server took says
  who saved it. Open it by binding `open`.

  ```svelte
  <History {workspace} entry={id} path="main.py" bind:open />
  ```
-->
<script lang="ts">
  /**
   * What this file has said, and a way back to any of it.
   *
   * The list a person opens when work seems to have gone. It is deliberately
   * not only what the server accepted: their own unsent writes come first,
   * because a user asking where their work went is usually asking about
   * exactly those, and their drafts and refusals are in it too -- a refusal
   * is the one place a lost compare-and-swap leaves what they typed.
   *
   * RESTORING IS A NEW WRITE, and the dialog says so rather than calling it
   * an undo. Nothing is rewound: the version restored from is still in this
   * list afterwards, and a restore can be refused like any other write if
   * somebody moved the file on meanwhile.
   */
  import Clock from "@lucide/svelte/icons/clock";
  import Eye from "@lucide/svelte/icons/eye";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import { listOnce, type HistoryVersion } from "../wsfs/history";
  import type { Workspace } from "../wsfs";
  import type { Id } from "../wsfs/contract";
  import { Badge } from "../components/ui/badge";
  import { Button } from "../components/ui/button";
  import * as Dialog from "../components/ui/dialog";
  import { localize } from "../wsfs/minted";
  import { untrack } from "svelte";
  import type Self from "./History.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./History.harness";

  let {
    workspace,
    entry,
    path,
    open = $bindable(false),
    onRestore,
  }: {
    /** The open workspace. */
    workspace: Workspace;
    /** The file, by id: its history follows it through renames. */
    entry: Id;
    /** Its path now, for the dialog's title. */
    path: string;
    /** Whether the dialog is showing. Bindable; the list loads each time it opens. */
    open?: boolean;
    /** Told what was put back, so a caller can say so where the file is. */
    onRestore?: (version: string) => void;
  } = $props();

  const PAGE = 10;

  let versions = $state<HistoryVersion[]>([]);
  let more = $state(false);
  /** Whether the server answered. False means this list is the outbox alone. */
  let serverAnswered = $state(true);
  let isReading = $state(false);
  let failure = $state<string | undefined>(undefined);
  let restoringTransaction = $state<string | undefined>(undefined);

  /**
   * The version being looked at, and what it says.
   *
   * Restoring is a change to the file, and asking somebody to make one from a
   * timestamp and a character count is asking them to guess. Reading is how
   * you find out whether this is the version you meant.
   */
  let shownTransaction = $state<string | undefined>(undefined);
  let versionText = $state<string | undefined>(undefined);
  let isReadingVersion = $state(false);

  const look = async (version: HistoryVersion) => {
    if (shownTransaction === version.transaction) {
      /** Clicking the open one closes it: the list is the thing being used. */
      shownTransaction = undefined;
      versionText = undefined;
      return;
    }
    shownTransaction = version.transaction;
    versionText = undefined;
    isReadingVersion = true;
    try {
      const payload = await workspace.at(entry, version.transaction);
      versionText =
        payload.kind === "text"
          ? payload.text
          : `${payload.mime} — ${payload.bytes.byteLength} bytes, which cannot be shown here.`;
    } catch (reason) {
      versionText = reason instanceof Error ? reason.message : String(reason);
    } finally {
      isReadingVersion = false;
    }
  };

  /**
   * The cursor is the OLDEST accepted time on show, and queued work has none
   * -- it has not been accepted by anybody. So paging is anchored to the last
   * row the server actually gave us, and unsent work never moves the window.
   * A row not listed, its write being listed already (`listOnce`), counts too.
   */
  let oldest: string | undefined;

  const read = async (again: boolean) => {
    if (isReading) return;
    isReading = true;
    failure = undefined;
    try {
      const before = again ? oldest : undefined;
      const page = await workspace.history(entry, { before, limit: PAGE });
      oldest = page.versions.findLast((one) => one.at.accepted_at !== null)?.at.accepted_at ?? before;
      versions = listOnce(again ? [...versions, ...page.versions] : page.versions);
      more = page.more;
      serverAnswered = page.hasServerAnswered;
    } catch (reason) {
      failure = reason instanceof Error ? reason.message : String(reason);
    } finally {
      isReading = false;
    }
  };

  /**
   * Re-read whenever it is opened rather than once: the queued half changes
   * as writes drain, and a list that was right when the dialog was first
   * opened would quietly stop being right.
   *
   * UNTRACKED, because reading writes state that reading looks at -- so an
   * effect that watched it would answer its own write and go round for ever.
   * The only thing this depends on is being opened.
   */
  $effect(() => {
    if (!open) return;
    untrack(() => void read(false));
  });

  const restore = async (version: HistoryVersion) => {
    restoringTransaction = version.transaction;
    failure = undefined;
    try {
      const { settled } = await workspace.restore(entry, version.transaction);
      const answer = await settled;
      if (answer.rejected) {
        failure = `That version was not put back: ${answer.reason}`;
        return;
      }
      onRestore?.(version.transaction);
      open = false;
    } catch (reason) {
      failure = reason instanceof Error ? reason.message : String(reason);
    } finally {
      restoringTransaction = undefined;
    }
  };

  /**
   * When the USER acted, shown on the clock they were looking at.
   *
   * `minted_at` rather than `accepted_at`: after a week offline the two are days
   * apart, and the one a person recognizes is the moment they typed it. Falls
   * back to the server's only when the client said nothing.
   */
  const when = (one: HistoryVersion) => {
    const stamp = localize(one.at);
    if (stamp !== undefined) return stamp.local.toUTCString().slice(0, 22);
    return one.at.accepted_at === null
      ? "just now"
      : new Date(one.at.accepted_at).toUTCString().slice(0, 22);
  };

  const standingLabels: Record<HistoryVersion["standing"], string> = {
    queued: "not sent yet",
    applied: "saved",
    draft: "kept here",
    refused: "not accepted",
  };

  const tone = (standing: HistoryVersion["standing"]) =>
    standing === "applied"
      ? "secondary"
      : standing === "refused"
        ? "destructive"
        : "outline";

  /** Sentinel at the end of the list: seeing it is asking for the next page. */
  let sentinel = $state<HTMLElement | undefined>(undefined);
  $effect(() => {
    const element = sentinel;
    if (element === undefined || element === null || !more) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((one) => one.isIntersecting)) void read(true);
    });
    observer.observe(element);
    return () => observer.disconnect();
  });
</script>

<Dialog.Root bind:open>
  <!--
    A COLUMN, not the grid the dialog is by default.
    A grid with no rows declared gives every child an `auto` track, so the
    list below sizes to its whole content, overflows the dialog's height, and
    is clipped by it -- which looks exactly like a panel that will not scroll,
    because that is what it is. The list needs a track that is bounded before
    `overflow-auto` on it means anything.
  -->
  <Dialog.Content
    class="flex max-h-[80dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
  >
    <Dialog.Header class="shrink-0 border-b px-5 py-4">
      <Dialog.Title class="flex items-center gap-2 text-base">
        <Clock class="size-4" />
        History of <span class="font-mono text-sm">{path}</span>
      </Dialog.Title>
      <Dialog.Description>
        Everything this file has said, newest first — including your own unsent
        and unaccepted writes. View one to see what it held; putting it back is
        a new change, not an undo.
      </Dialog.Description>
    </Dialog.Header>

    <div class="min-h-0 flex-1 overflow-auto px-2 py-2" data-region="history">
      {#if !serverAnswered}
        <p
          class="text-muted-foreground px-3 py-2 text-xs"
          data-region="history-partial"
        >
          The server could not be reached, so this is only what has not been
          sent yet from this browser.
        </p>
      {/if}
      {#if failure}
        <p
          class="text-destructive px-3 py-2 text-sm"
          data-region="history-failed"
        >
          {failure}
        </p>
      {/if}

      {#each versions as version (version.transaction)}
        <div
          class="rounded-md"
          data-region="version"
          data-standing={version.standing}
          data-transaction={version.transaction}
        >
          <div
            class="hover:bg-muted/60 flex items-center gap-3 rounded-md px-3 py-2"
          >
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <Badge variant={tone(version.standing)} class="shrink-0">
                  {standingLabels[version.standing]}
                </Badge>
                <span class="text-muted-foreground truncate text-xs">
                  {when(version)}
                </span>
              </div>
              {#if version.why}
                <p class="text-muted-foreground mt-1 truncate text-xs">
                  {version.why}
                </p>
              {/if}
              {#if version.saved_by}
                <!-- Who saved it, as the app shows a person. Only a version
                     the workspace took names anybody: an unsent write, a
                     draft and a refusal are always the reader's own. -->
                <p
                  class="text-muted-foreground mt-1 truncate text-xs"
                  data-region="saved-by"
                  title={version.saved_by}
                >
                  by {version.saved_by}
                </p>
              {/if}
            </div>
            <span
              class="text-muted-foreground shrink-0 font-mono text-[0.7rem]"
            >
              {version.size === null ? "" : `${version.size} chars`}
            </span>
            <Button
              size="xs"
              variant="ghost"
              data-region="preview-toggle"
              onclick={() => look(version)}
            >
              <Eye />
              {shownTransaction === version.transaction ? "Hide" : "View"}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              data-region="restore"
              disabled={restoringTransaction !== undefined || version.kind !== "text"}
              onclick={() => restore(version)}
            >
              <RotateCcw />
              {restoringTransaction === version.transaction ? "Putting back…" : "Restore"}
            </Button>
          </div>

          {#if shownTransaction === version.transaction}
            <div class="px-3 pb-3" data-region="preview">
              {#if isReadingVersion}
                <p class="text-muted-foreground text-xs">Reading…</p>
              {:else}
                <pre
                  class="bg-muted/60 max-h-56 overflow-auto rounded-md p-3 font-mono text-[0.72rem] leading-relaxed whitespace-pre-wrap">{versionText}</pre>
              {/if}
            </div>
          {/if}
        </div>
      {:else}
        {#if !isReading}
          <p class="text-muted-foreground px-3 py-6 text-center text-sm">
            Nothing has been written to this file yet.
          </p>
        {/if}
      {/each}

      {#if more}
        <div bind:this={sentinel} class="p-2">
          <!-- A button as well as the observer: an observer that never fires
               -- a hidden panel, a browser that does not run it -- would
               leave the rest of the history unreachable with nothing to
               click. -->
          <Button
            variant="outline"
            size="sm"
            class="w-full"
            data-region="load-more"
            disabled={isReading}
            onclick={() => read(true)}
          >
            {isReading ? "Loading…" : "Load more"}
          </Button>
        </div>
      {/if}
    </div>
  </Dialog.Content>
</Dialog.Root>

<!--
  TESTS. Each version the workspace took names who saved it; a refusal and an
  unsent write are the reader's own, and name nobody. A save the server was
  sent more than once is listed once, as what became of it.
-->
{#snippet eachSavedVersionSaysWhoSavedIt(
  History: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel}>
    <History workspace={h.workspace()} entry="E-1" path="main.py" open={true} />
  </div>
  {test(async ({ expect, user }) => {
    await h.sleep(100);
    expect(h.listVersions()).toEqual([
      ["Q-1", null],
      ["R-1", null],
      ["V-2", "by bob@example.edu"],
      ["V-1", "by ada@example.edu"],
    ]);
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}

{#snippet aSaveSentTwiceIsListedOnce(
  History: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel}>
    <History workspace={h.workspaceWithSavesSentTwice()} entry="E-1" path="main.py" open={true} />
  </div>
  {test(async ({ expect, user }) => {
    await h.sleep(100);
    for (let page = 0; page < 5; page += 1) {
      document.querySelector<HTMLElement>('[data-region="load-more"]')?.click();
      await h.sleep(50);
    }
    expect(h.listVersions().map(([transaction]) => transaction)).toEqual(["TAKEN", "REFUSED", "V-1"]);
    expect(document.querySelector('[data-transaction="TAKEN"]')?.getAttribute("data-standing")).toBe("applied");
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}
