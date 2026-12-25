<!--
  @component
  A `.board` file, open: the whiteboard, in a Svelte panel.

  The board is a view of the file's TEXT -- the same shared `Y.Text` its
  room holds and Monaco edits, read and written as JSON records by
  `text-records.ts`. So it is stored, versioned and restored like any other
  file, and anybody can open its text beside it and edit that instead.

  Everything heavy (tldraw, React, Desmos) is imported here, lazily, the
  first time a board opens -- so no other page pays for it.
-->
<script lang="ts">
  import type * as Y from "yjs";
  import { onMount, untrack } from "svelte";
  import Alert from "@lucide/svelte/icons/triangle-alert";
  import type { AssetHost } from "./assets";
  import type { Awareness } from "./binding";
  import { documents } from "../../documents/registry.svelte";
  import { MOST_DOCUMENT_TEXT } from "../../tutor/screen-files";
  import type { Reading } from "./board-file";

  type Props = {
    /** The open file's id, which the board registers its handle for the tutor under. */
    entry: string;
    /** The file's path in the workspace. */
    path: string;
    /** The file's shared text: what the board reads and writes. */
    text: Y.Text;
    /** The room's awareness, for cursors; undefined while it reaches nobody. */
    awareness?: Awareness;
    /** Called after every write, so the file gets stored. */
    onWrite?: () => void;
    /** Show the board without letting anybody change it. */
    readonly?: boolean;
    /** An old version, shown beside the file: the tutor is not told of it. See `EditorProps.preview`. */
    preview?: boolean;
    /** Where pictures go and come from: the workspace's store. */
    assets: AssetHost;
    /** Who this is, for the cursor others see. Unnamed, by the room's client id, when not given. */
    user?: { id: string; name: string };
    /** Show this offset in the text -- where a problem is. */
    reveal?: (offset: number) => void;
  };

  let { entry, path, text, awareness, onWrite, readonly = false, preview = false, assets, user, reveal }: Props = $props();

  let host: HTMLDivElement;
  let failure = $state<string>();
  let reading = $state<Reading>();
  let mountedBoard: { update: (changes: { awareness?: Awareness }) => void; unmount: () => void } | undefined;

  onMount(() => {
    let gone = false;
    let stop: (() => void) | undefined;
    void (async () => {
      try {
        const [{ mountBoard }, board, { TextRecords }] = await Promise.all([
          import("./Whiteboard"),
          import("./operations"),
          import("./text-records"),
        ]);
        if (gone) return;
        const records = new TextRecords<import("tldraw").TLRecord>(text, {
          readonly,
          onWrite: () => onWrite?.(),
          schedule: (callback) => requestAnimationFrame(callback),
        });
        const unwatch = records.watch((now) => (reading = now));
        mountedBoard = mountBoard(host, {
          records,
          awareness: untrack(() => awareness),
          readonly,
          assets,
          user: user ?? { id: String(text.doc?.clientID ?? ""), name: "" },
          onEditor: (editor) => {
            if (preview) return;
            if (!editor) return documents.unregister(entry);
            documents.register({
              entry,
              path,
              format: "board",
              ...board.tutorsBoard(editor, assets, MOST_DOCUMENT_TEXT),
              describe: () => "",
              picture: () => board.picture(editor),
              addItem: (item) => board.add(editor, assets, [item], {}),
            });
          },
        });
        stop = () => {
          mountedBoard?.unmount();
          mountedBoard = undefined;
          unwatch();
          records.destroy();
        };
      } catch (reason) {
        failure = String(reason);
      }
    })();
    return () => {
      gone = true;
      if (!preview) documents.unregister(entry);
      stop?.();
    };
  });

  // A reconnect is a new provider, and a new awareness: cursors follow it.
  $effect(() => {
    const now = awareness;
    untrack(() => mountedBoard?.update({ awareness: now }));
  });

  const first = $derived(reading?.problems[0]);
</script>

<div class="frame">
  {#if reading && (reading.status === "not-a-board" || reading.problems.length > 0 || reading.heldIds.length > 0)}
    <button
      type="button"
      class="notice flex w-full items-start gap-2 border-b px-3 py-1.5 text-left text-xs"
      data-region="board-text-problem"
      title="Show it in the text"
      onclick={() => first && reveal?.(first.offset)}
    >
      <Alert class="mt-0.5 size-3.5 shrink-0" />
      <span>
        {#if reading.status === "not-a-board"}
          This file's text is not a board right now{first ? ` (line ${first.line}: ${first.message})` : ""}. The
          drawing shows how it last looked, and nothing done on it is kept until the text is fixed.
        {:else if reading.heldIds.length > 0}
          {reading.heldIds.length === 1 ? "One shape is" : `${reading.heldIds.length} shapes are`} being edited in the text{first
            ? ` (line ${first.line}: ${first.message})`
            : ""}, and shown as {reading.heldIds.length === 1 ? "it was" : "they were"} until it parses.
        {:else}
          The text has a problem{first ? ` on line ${first.line}: ${first.message}` : ""}. Shapes cannot be added or
          removed here until it is fixed.
        {/if}
      </span>
    </button>
  {/if}
  <!-- Touching the board makes it the one the tutor looks at. -->
  <div
    class="board"
    data-region="board"
    bind:this={host}
    onpointerdowncapture={() => !preview && documents.markActive(entry)}
  ></div>
</div>
{#if failure}
  <p class="text-destructive p-4 text-sm">The board could not open: {failure}</p>
{/if}

<style>
  .frame {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    width: 100%;
    height: 100%;
  }
  .board {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    width: 100%;
    /* tldraw stacks its panels up to the hundreds: a stack of their own, or they are drawn over a dialog. */
    isolation: isolate;
  }
  .notice {
    color: var(--color-amber-700, #b45309);
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 10%, transparent);
  }
  :global(.dark) .notice {
    color: var(--color-amber-400, #fbbf24);
  }
</style>
