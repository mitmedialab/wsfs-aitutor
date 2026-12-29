<!--
  @component
  A dialog listing what one file has said, newest first -- unsent work, then
  the server's versions, and the reader's own drafts, refusals and saves that
  were kept beside the file. Each says where it came from
  (typing, a run, a question to the tutor), and each that the server took who
  saved it and how much it added or took away. Pick one to see it
  as the file is seen, compare it with the file now or with another version,
  or put it back as a new write (`VersionPane.svelte`). Open it by binding
  `open`.

  ```svelte
  <History {workspace} entry={id} path="main.py" text={room.text} bind:open />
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
   * is the one place a lost compare-and-swap leaves what they typed. So are
   * their saves that were kept beside the file, marked as that: what their
   * screen said while somebody else had changed the file, and the file never did.
   *
   * RESTORING IS A NEW WRITE, and the dialog says so rather than calling it
   * an undo. Nothing is rewound: the version restored from is still in this
   * list afterwards, and a restore can be refused like any other write if
   * somebody moved the file on meanwhile.
   */
  import Clock from "@lucide/svelte/icons/clock";
  import type * as Y from "yjs";
  import { gatherBursts, listOnce, rowOf, versionBefore, type HistoryVersion } from "../wsfs/history";
  import type { Payload, Workspace } from "../wsfs";
  import type { Id } from "../wsfs/contract";
  import { Badge } from "../components/ui/badge";
  import { Button } from "../components/ui/button";
  import * as Dialog from "../components/ui/dialog";
  import VersionPane from "./VersionPane.svelte";
  import { explainStanding, nameOrigin, nameSaver, nameStanding, when, type Look } from "./versions";
  import { untrack } from "svelte";
  import type Self from "./History.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./History.harness";

  let {
    workspace,
    entry,
    path,
    text,
    open = $bindable(false),
    onRestore,
  }: {
    /** The open workspace. */
    workspace: Workspace;
    /** The file, by id: its history follows it through renames. */
    entry: Id;
    /** Its path now, for the dialog's title. */
    path: string;
    /**
     * The file's shared text, once its room is open: "the file now", as it
     * changes. Read from the workspace when not given.
     */
    text?: Y.Text;
    /** Whether the dialog is showing. Bindable; the list loads each time it opens. */
    open?: boolean;
    /** Told what was put back, so a caller can say so where the file is. */
    onRestore?: (version: string) => void;
  } = $props();

  const PAGE = 50;

  let versions = $state<HistoryVersion[]>([]);
  let more = $state(false);
  /** Whether the server answered. False means this list is the outbox alone. */
  let serverAnswered = $state(true);
  let isReading = $state(false);
  let failure = $state<string | undefined>(undefined);
  let restoringTransaction = $state<string | undefined>(undefined);

  /**
   * The version being looked at. Restoring is a change to the file, and
   * asking somebody to make one from a timestamp and a character count is
   * asking them to guess: seeing it is how you find out whether this is the
   * version you meant.
   */
  let chosenRow = $state<string | undefined>(undefined);

  /** Bursts of saves opened up, by the newest in each. */
  let openedBursts = $state<Record<string, boolean>>({});
  const bursts = $derived(gatherBursts(versions));
  /**
   * What is listed: one version for each burst, or all of an opened one. A
   * version is compared with the one LISTED before it, which is what its
   * reader sees there.
   */
  const listed = $derived(bursts.flatMap((burst) => (openedBursts[rowOf(burst[0])] ? burst : burst.slice(0, 1))));
  const burstSizes = $derived(new Map(bursts.map((burst) => [rowOf(burst[0]), burst.length])));
  const chosen = $derived(listed.find((one) => rowOf(one) === chosenRow));
  /** How it is looked at: the same for the next one picked. */
  let look = $state<Look>({ mode: "view", against: "now", asText: false });

  /** What each version held: it never changes, so each is read once. */
  const contents = new Map<string, Promise<Payload>>();
  const readVersion = (version: HistoryVersion) => {
    const row = rowOf(version);
    const known = contents.get(row);
    if (known) return known;
    const reading = workspace.at(entry, version.transaction, version.kept);
    contents.set(row, reading);
    reading.catch(() => contents.delete(row));
    return reading;
  };

  /** What the file says now, followed while the dialog is open. */
  let now = $state<string | undefined>(undefined);
  $effect(() => {
    if (!open) return;
    const shared = text;
    if (shared) {
      const follow = () => (now = shared.toString());
      follow();
      shared.observe(follow);
      return () => shared.unobserve(follow);
    }
    let isWanted = true;
    void workspace.read(path).then(
      (payload) => isWanted && (now = payload?.kind === "text" ? payload.text : undefined),
      () => isWanted && (now = undefined),
    );
    return () => (isWanted = false);
  });

  /** The arrow keys go from one version to the next. */
  const step = (event: KeyboardEvent) => {
    const rows = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[data-region="version"]')];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "ArrowDown" ? rows[at + 1] : event.key === "ArrowUp" ? rows[at - 1] : undefined;
    if (at < 0 || !next) return;
    event.preventDefault();
    next.focus();
    next.click();
  };

  /** How many characters a version added or took away, when what it was written over is listed. */
  const changeIn = (version: HistoryVersion) => {
    const before = version.standing === "applied" ? versionBefore(listed, version)?.size : undefined;
    return version.size === null || before == null ? undefined : version.size - before;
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
    untrack(() => {
      chosenRow = undefined;
      openedBursts = {};
      contents.clear();
      void read(false);
    });
  });

  const restore = async (version: HistoryVersion) => {
    restoringTransaction = version.transaction;
    failure = undefined;
    try {
      const { settled } = await workspace.restore(entry, version.transaction, version.kept);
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
  <Dialog.Content class="flex h-[88dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(88rem,calc(100%-2rem))]">
    <Dialog.Header class="shrink-0 border-b px-5 py-4">
      <Dialog.Title class="flex items-center gap-2 text-base">
        <Clock class="size-4" />
        History of <span class="font-mono text-sm">{path}</span>
      </Dialog.Title>
      <Dialog.Description>
        Everything this file has said, newest first — and what only you had:
        your own changes that were not sent yet, not accepted, or kept beside
        the file. Pick one to see what it held, or to compare it
        with the file now; putting it back is a new change, not an undo.
      </Dialog.Description>
      {#if failure}
        <p class="text-destructive text-sm" data-region="history-failed">{failure}</p>
      {/if}
    </Dialog.Header>

    <!-- The list beside the version, or above it where there is no room. -->
    <div class="flex min-h-0 flex-1 flex-col md:flex-row">
      <!-- svelte-ignore a11y_no_static_element_interactions (the rows are buttons; the arrows are a shortcut between them) -->
      <div
        class="max-h-[35%] min-h-0 shrink-0 overflow-auto border-b p-2 md:max-h-none md:w-72 md:border-r md:border-b-0"
        data-region="history"
        onkeydown={step}
      >
        {#if !serverAnswered}
          <p class="text-muted-foreground px-3 py-2 text-xs" data-region="history-partial">
            The server could not be reached, so this is only what has not been
            sent yet from this browser.
          </p>
        {/if}

        {#each listed as version (rowOf(version))}
          {@const change = changeIn(version)}
          {@const others = openedBursts[rowOf(version)] ? 0 : (burstSizes.get(rowOf(version)) ?? 1) - 1}
          <button
            type="button"
            class="hover:bg-muted/60 aria-[current=true]:bg-muted flex w-full flex-col gap-1 rounded-md px-3 py-2 text-left"
            aria-current={rowOf(version) === chosenRow}
            data-region="version"
            data-standing={version.standing}
            data-transaction={version.transaction}
            onclick={() => (chosenRow = rowOf(version))}
          >
            <span class="flex w-full items-center gap-2">
              <span class="min-w-0 flex-1 truncate text-xs">{when(version)}</span>
              {#if version.size !== null}
                <span
                  class="text-muted-foreground shrink-0 font-mono text-[0.7rem]"
                  data-region="size"
                  title="{version.size} characters"
                >
                  {change === undefined ? `${version.size} chars` : change < 0 ? `−${-change}` : `+${change}`}
                </span>
              {/if}
            </span>
            {#if nameStanding(version)}
              <Badge variant={version.standing === "refused" ? "destructive" : "outline"} data-region="standing">{nameStanding(version)}</Badge>
            {/if}
            {#if version.why}
              <span class="text-muted-foreground w-full truncate text-xs" data-region="why" title={explainStanding(version)}>{version.why}</span>
            {/if}
            {#if nameOrigin(version) || nameSaver(version)}
              <!-- Where it came from, and who saved it, as the app shows a
                   person. Only a version the workspace took names anybody: an
                   unsent write, a draft (one kept beside the file too) and a refusal
                   are always the reader's own, and merged typing is nobody's. -->
              <span class="text-muted-foreground flex w-full gap-1 text-xs">
                {#if nameOrigin(version)}
                  <span class="shrink-0" data-region="origin">{nameOrigin(version)}</span>
                {/if}
                {#if nameSaver(version)}
                  <span class="truncate" data-region="saved-by" title={version.saved_by}>{nameSaver(version)}</span>
                {/if}
              </span>
            {/if}
          </button>
          {#if others > 0}
            <button
              type="button"
              class="text-muted-foreground hover:text-foreground px-3 pb-1 text-xs underline-offset-2 hover:underline"
              data-region="show-saves"
              onclick={() => (openedBursts[rowOf(version)] = true)}
            >
              {others === 1 ? "and a save" : `and ${others} saves`} in the two minutes before
            </button>
          {/if}
        {:else}
          {#if !isReading}
            <p class="text-muted-foreground px-3 py-6 text-center text-sm">Nothing has been written to this file yet.</p>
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

      {#if chosen}
        <VersionPane
          {workspace}
          {entry}
          {path}
          version={chosen}
          versions={listed}
          {more}
          {now}
          bind:look
          read={readVersion}
          onMore={() => void read(true)}
          onRestore={() => restore(chosen)}
          isRestoring={restoringTransaction !== undefined}
        />
      {:else}
        <p class="text-muted-foreground m-auto max-w-xs p-6 text-center text-sm">
          Pick a version to see it here. The up and down arrows go from one to the next.
        </p>
      {/if}
    </div>
  </Dialog.Content>
</Dialog.Root>

<!--
  TESTS. Each version says where it came from, and each the workspace took names
  who saved it; a refusal and an unsent write are the reader's own, and name
  nobody. Nor does merged typing. A reader's own saves that were kept beside the
  file are listed, and said to be that. A save the server was
  sent more than once is listed once, as what became of it, and one whose id is
  somebody else's version is listed beside that, each with its own text. A version is drawn
  as its file is, read-only, and compared with the older one on the left; the
  drawn files are decks, since Monaco (`TextView.svelte`) needs a page.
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
      ["Q-1", "leaving", null],
      ["R-1", "run", null],
      ["M-1", "merged typing", null],
      ["V-2", null, "by bob@example.edu"],
      ["V-1", null, "by ada@example.edu"],
    ]);
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}

{#snippet whatWasKeptBesideTheFileSaysSo(
  History: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel}>
    <History workspace={h.workspace(h.VERSIONS_BESIDE)} entry="E-1" path="main.py" open={true} />
  </div>
  {test(async ({ expect, user }) => {
    await h.sleep(100);
    // Two saves of a few seconds are one row, though the tutor wrote between them.
    expect(h.listVersions()).toEqual([
      ["M-1", "merged typing", null],
      ["B-2", "typing", null],
      ["V-1", "tutor", "for ada@example.edu"],
      ["D-1", "typing", null],
    ]);
    expect(h.listStandings()).toEqual([
      [
        "B-2",
        "kept beside the file",
        "somebody else had changed the file",
        "Somebody else had changed the file. This is what your screen said, kept for you. It did not become a version of the file.",
      ],
      ["D-1", "kept here", null, null],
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

{#snippet whatWasKeptUnderAnotherSIdIsListedBesideTheirs(
  History: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const taken = h.workspaceWithATakenId()}
  <div bind:this={pocket.panel}>
    <History workspace={taken.workspace} entry="E-1" path="words.cards" open={true} />
  </div>
  {test(async ({ expect, user, waitFor }) => {
    await waitFor(() => expect(h.listVersions()).toEqual([["X", "typing", null], ["X", "typing", "by bob@example.edu"]]));
    h.pickRow(1);
    await waitFor(() => expect(h.titlesIn("preview")).toEqual(["Theirs"]), { timeout: 10_000 });
    h.pickRow(0);
    await waitFor(() => expect(h.titlesIn("preview")).toEqual(["Mine"]), { timeout: 10_000 });
    h.press("restore");
    await waitFor(() => expect(taken.restored).toEqual([["X", "K-1"]]));
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}

{#snippet aVersionIsDrawnAsItsFileIs(
  History: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const deck = h.deckOverTime()}
  <div bind:this={pocket.panel}>
    <History workspace={deck.workspace} entry="E-1" path="words.cards" text={deck.text} open={true} />
  </div>
  {test(async ({ expect, user, waitFor }) => {
    await waitFor(() => expect(h.sizes()).toEqual(["+15", `${deck.firstSize} chars`]));
    expect(h.pane()).toBe(null);

    h.pick("V-2");
    // The deck's editor is loaded now, which takes a busy machine more than a second.
    await waitFor(() => expect(h.titlesIn("preview")).toEqual(["Second"]), { timeout: 10_000 });
    expect(h.findsForTutor("words.cards")).toBe(false);
    h.press("mode-compare");
    await waitFor(() => expect(h.titlesIn("comparison")).toEqual(["Second", "Now"]));
    expect(h.sides()).toEqual(["Fri, 18 Dec 2026 10:02:00, by bob@example.edu", "The file now"]);

    h.compareWith("before");
    await waitFor(() => expect(h.titlesIn("comparison")).toEqual(["First", "Second"]));
    expect(h.sides()).toEqual(["Fri, 18 Dec 2026 10:01:00, by ada@example.edu", "Fri, 18 Dec 2026 10:02:00, by bob@example.edu"]);

    // The same way of looking, for the next one picked.
    h.pick("V-1");
    await waitFor(() => expect(h.sides()[0]).toBe("Nothing: this is the first version"));

    // The older one stays on the left whichever of the two was picked.
    h.compareWith("V-2");
    await waitFor(() => expect(h.titlesIn("comparison")).toEqual(["First", "Second"]));

    h.compareWith("now");
    await waitFor(() => expect(h.titlesIn("comparison")).toEqual(["First", "Now"]));
    deck.write("Later");
    await waitFor(() => expect(h.titlesIn("comparison")).toEqual(["First", "Later"]));

    h.press("restore");
    await waitFor(() => expect(deck.restored).toEqual(["V-1"]));
    await waitFor(() => expect(h.pane()).toBe(null));
    expect(h.titleOf(deck.text)).toBe("Later");
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}

{#snippet theOneBeforeIsFetchedWhenItIsNotListed(
  History: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const deck = h.deckOverTime(1)}
  <div bind:this={pocket.panel}>
    <History workspace={deck.workspace} entry="E-1" path="words.cards" text={deck.text} open={true} />
  </div>
  {test(async ({ expect, user, waitFor }) => {
    await waitFor(() => expect(h.listVersions().map(([transaction]) => transaction)).toEqual(["V-2"]));
    h.pick("V-2");
    await waitFor(() => expect(h.pane()).toBe("V-2"));
    h.press("mode-compare");
    await waitFor(() => expect(h.sides()[1]).toBe("The file now"));
    h.compareWith("before");
    await waitFor(() => expect(h.titlesIn("comparison")).toEqual(["First", "Second"]), { timeout: 10_000 });
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}
