<!--
  @component
  One version of a file, for the History dialog: what it held (View), or how
  it differs from another (Compare) -- the file as it is now, the version
  before it, or any other listed -- and the button that puts it back.

  The older of the two is always on the left. Text is compared line by line.
  A file with an editor of its own (a board, a deck) is drawn twice, side by
  side, until somebody asks for its text. One that is text with something that
  stands for it (a Markdown file) is drawn to look at, and compared as text.
-->
<script lang="ts">
  import Columns from "@lucide/svelte/icons/columns-2";
  import Eye from "@lucide/svelte/icons/eye";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import { untrack } from "svelte";
  import { besideFor, viewFor } from "../documents/views";
  import type { Payload, Workspace } from "../wsfs";
  import type { Id } from "../wsfs/contract";
  import { rowOf, versionBefore, type HistoryVersion } from "../wsfs/history";
  import { Button } from "../components/ui/button";
  import VersionContent from "./VersionContent.svelte";
  import { describeVersion, type Look } from "./versions";

  type Props = {
    workspace: Workspace;
    /** The file, by id. */
    entry: Id;
    /** Its path now. */
    path: string;
    /** The version looked at. */
    version: HistoryVersion;
    /** Every version listed, newest first: what it can be compared with. */
    versions: HistoryVersion[];
    /** Whether there are older ones not listed yet. */
    more: boolean;
    /** What the file says now, as it changes; `undefined` when it is not text or could not be read. */
    now: string | undefined;
    /** How versions are looked at, kept from one to the next. */
    look: Look;
    /** What a version held. */
    read: (version: HistoryVersion) => Promise<Payload>;
    /** List the next older ones. */
    onMore: () => void;
    /** Put this version back. */
    onRestore: () => void;
    /** Some version is being put back. */
    isRestoring: boolean;
  };

  let { workspace, entry, path, version, versions, more, now, look = $bindable(), read, onMore, onRestore, isRestoring }: Props =
    $props();

  /** Files drawn by an editor of their own have two faces: the drawing and its text. */
  const isDrawn = $derived(viewFor(path) !== undefined);
  const hasTwoFaces = $derived(isDrawn || (look.mode === "view" && besideFor(path)?.standsForText));

  /** What it is compared with; never itself. */
  const comparedWith = $derived(look.against === rowOf(version) ? "now" : look.against);
  const previous = $derived(versionBefore(versions, version));
  const other = $derived(
    comparedWith === "now"
      ? undefined
      : comparedWith === "before"
        ? previous
        : versions.find((one) => rowOf(one) === comparedWith),
  );
  const isPreviousListed = $derived(previous !== undefined || !more);
  $effect(() => {
    if (look.mode === "compare" && comparedWith === "before" && versions && !isPreviousListed) untrack(onMore);
  });

  /** What a version held, read again whenever `wanted` is another. */
  const contentOf = (wanted: () => HistoryVersion | undefined) => {
    let content = $state.raw<{ payload?: Payload; failure?: string }>({});
    const row = $derived.by(() => {
      const version = wanted();
      return version && rowOf(version);
    });
    $effect(() => {
      const version = row === undefined ? undefined : untrack(wanted);
      let isWanted = true;
      content = {};
      if (version === undefined) return;
      read(version).then(
        (payload) => isWanted && (content = { payload }),
        (reason) => isWanted && (content = { failure: reason instanceof Error ? reason.message : String(reason) }),
      );
      return () => (isWanted = false);
    });
    return () => content;
  };
  const held = contentOf(() => version);
  const otherHeld = contentOf(() => (look.mode === "compare" ? other : undefined));

  type Side = { key: string; label: string; payload?: Payload; failure?: string };
  const asPayload = (text: string): Payload => ({ kind: "text", text });
  const chosen = $derived<Side>({ key: rowOf(version), label: describeVersion(version), ...held() });
  const opposite = $derived.by((): Side => {
    if (comparedWith === "now")
      return now === undefined
        ? { key: "now", label: "The file now", failure: "What the file says now could not be read." }
        : { key: "now", label: "The file now", payload: asPayload(now) };
    if (other) return { key: rowOf(other), label: describeVersion(other), ...otherHeld() };
    if (comparedWith === "before" && isPreviousListed)
      return { key: "nothing", label: "Nothing: this is the first version", payload: asPayload("") };
    return { key: "", label: "" };
  });
  /** The list is newest first, so what is further down it is older. */
  const isOppositeOlder = $derived(
    comparedWith === "before" || (other !== undefined && versions.indexOf(other) > versions.indexOf(version)),
  );
  const sides = $derived<[Side, Side]>(isOppositeOlder ? [opposite, chosen] : [chosen, opposite]);

  const textOf = (side: Side) => (side.payload?.kind === "text" ? side.payload.text : undefined);
  const [older, newer] = $derived([textOf(sides[0]), textOf(sides[1])]);
  /** Line by line, when both are text and nobody would rather see them drawn. */
  const isByLine = $derived(older !== undefined && newer !== undefined && (!isDrawn || look.asText));

  const loadText = () => import("../editors/code/TextView.svelte").then((m) => m.default);
</script>

{#snippet content(side: Side)}
  {#if side.payload}
    {#key side.key}
      <VersionContent {workspace} {entry} {path} payload={side.payload} asText={look.asText} />
    {/key}
  {:else}
    <p class="text-muted-foreground p-3 text-xs">{side.failure ?? "Reading…"}</p>
  {/if}
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-region="version-pane" data-transaction={version.transaction}>
  <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
    <div class="flex" role="group" aria-label="How to look at this version">
      <Button
        size="xs"
        variant={look.mode === "view" ? "secondary" : "ghost"}
        aria-pressed={look.mode === "view"}
        data-region="mode-view"
        onclick={() => (look.mode = "view")}><Eye /> View</Button
      >
      <Button
        size="xs"
        variant={look.mode === "compare" ? "secondary" : "ghost"}
        aria-pressed={look.mode === "compare"}
        data-region="mode-compare"
        onclick={() => (look.mode = "compare")}><Columns /> Compare</Button
      >
    </div>
    {#if look.mode === "compare"}
      <label class="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
        with
        <select
          class="border-input bg-background text-foreground h-6 max-w-64 min-w-0 rounded-md border px-1.5 text-xs"
          data-region="compare-with"
          value={comparedWith}
          onchange={(event) => (look.against = event.currentTarget.value)}
        >
          <option value="now">the file now</option>
          <option value="before">the version before it</option>
          {#each versions.filter((one) => one !== version) as one (rowOf(one))}
            <option value={rowOf(one)}>{describeVersion(one)}</option>
          {/each}
        </select>
      </label>
    {/if}
    {#if hasTwoFaces}
      <label class="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-xs select-none">
        <input type="checkbox" data-region="as-text" bind:checked={look.asText} />
        As text
      </label>
    {/if}
    <Button
      size="xs"
      variant="outline"
      class="ml-auto"
      data-region="restore"
      disabled={isRestoring || version.kind !== "text"}
      onclick={onRestore}
    >
      <RotateCcw />
      {isRestoring ? "Putting back…" : "Restore this version"}
    </Button>
  </div>

  {#if look.mode === "view"}
    <div class="min-h-0 flex-1 overflow-auto" data-region="preview">{@render content(chosen)}</div>
  {:else}
    {#if older !== undefined && older === newer}
      <p class="text-muted-foreground shrink-0 border-b px-3 py-1.5 text-xs" data-region="same">These two are the same.</p>
    {/if}
    <div class="flex min-h-0 flex-1 flex-col" data-region="comparison">
      <div class="text-muted-foreground flex shrink-0 border-b text-xs">
        {#each sides as side, at (at)}
          <p class="min-w-0 flex-1 truncate px-3 py-1.5" data-region={at === 0 ? "older" : "newer"} title={side.label}>{side.label}</p>
        {/each}
      </div>
      {#if isByLine}
        <div class="min-h-0 flex-1">
          {#await loadText()}
            <p class="text-muted-foreground p-3 text-xs">Comparing…</p>
          {:then TextView}
            <TextView {path} older={older ?? ""} text={newer ?? ""} />
          {:catch}
            <p class="text-destructive p-3 text-xs">The comparison could not be loaded. Reload the page to try again; the file is safe.</p>
          {/await}
        </div>
      {:else}
        <div class="flex min-h-0 flex-1 divide-x">
          {#each sides as side, at (at)}
            <div class="min-w-0 flex-1 overflow-auto">{@render content(side)}</div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>
