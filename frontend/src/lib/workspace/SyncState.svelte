<!--
  @component
  A word or two in the editor's toolbar for whether the text on screen is
  the file yet -- Syncing, Catching up, Synced, Offline or Not syncing -- with
  the reason in its title. Always there, so it never moves the code.
-->
<script lang="ts">
  /**
   * Whether what is on screen is the file yet.
   *
   * WHY THIS EXISTS. Opening a file is five waits -- recall, settle, attach,
   * catch up, store -- and the editor is bound and showing text from partway
   * through the first of them. So there is a window, short but perfectly
   * visible on a slow network, in which a person is reading and typing into a
   * RECALLED copy: the last thing this browser had, which is not yet the last
   * thing the server has. When `catchUp` finishes, the document becomes the
   * file, and the text on screen changes under them.
   *
   * That is the whole of what students reported as "somebody else edited my
   * work". Nobody did. What they saw was their own file at an earlier moment,
   * for a second or two, and then the file. Read that way it is not even a
   * fault -- it is a CRDT converging, which is the thing that makes the editor
   * safe to type into while it is still catching up. What was missing was
   * anything on screen that said so, which left "an edit I did not make"
   * as the only available explanation.
   *
   * SO IT IS SAID AT REST, not only when something is wrong. `Room.trouble`
   * next door already interrupts for the states worth interrupting about, and
   * it is deliberately silent the rest of the time. A person who has just
   * watched their code change does not need an interruption -- they need
   * somewhere to look that tells them what just happened, and it has to be
   * there BEFORE they look, which means it has to be there always.
   *
   * IT MUST NOT MOVE THE CODE. It lives in the toolbar row, which is on screen
   * whatever this says, so no state of this pushes a line of the file
   * anywhere. That rules out the obvious design -- a banner that appears while
   * syncing -- because that banner would shift every line down at exactly the
   * moment the reader is trying to work out whether the lines changed.
   */
  import CheckIcon from "@lucide/svelte/icons/cloud-check";
  import OfflineIcon from "@lucide/svelte/icons/cloud-off";
  import SyncingIcon from "@lucide/svelte/icons/refresh-cw";
  import ReplacedIcon from "@lucide/svelte/icons/triangle-alert";
  import type { Room } from "./room.svelte";

  type Params = {
    /** The room for the open file, once it has one. */
    room: Room | undefined;
  };

  let { room }: Params = $props();

  type Look = "settled" | "working" | "stuck";

  /**
   * ONE STATE, IN THE ROOM'S OWN ORDER OF SEVERITY. The room exposes four
   * facts -- `replacement`, `ready`, `attached`, `speaks` -- and they are not
   * independent: a detached room is also not ready, and a replaced one is
   * neither. Showing them as four chips would put three of them on screen at
   * once and leave the reader to work out which one to believe, so they are
   * resolved here, worst first.
   */
  const state = $derived.by((): { look: Look; label: string; why: string } => {
    /**
     * NO ROOM YET AND A ROOM NOT READY ARE THE SAME ANSWER, and saying them
     * as two states would be a distinction drawn for the code's benefit.
     *
     * `SharedTextFile.room` is only assigned once `rooms.open` resolves --
     * synced AND reconciled -- and `SharedTextFile.openingRoom` is read out of the
     * pool BEFORE `open` puts the room in it, so on a file's first open it is
     * undefined too. So for the entire window this indicator exists to
     * describe, there is no room object to ask. What matters to the person
     * reading is identical either way: the text on screen is not confirmed to
     * be the file yet, and it may change.
     */
    if (room === undefined || !room.ready)
      return {
        look: "working",
        label: "Syncing",
        why: "Still catching up with the server. What is on screen is the last copy this browser had, so it may change in a moment when the newer one arrives — that is this file's own history catching up, not somebody else's edit.",
      };

    if (room.replacement !== undefined)
      return {
        look: "stuck",
        label: "Not syncing",
        why: `Somebody wrote ${room.replacement.mime} over this file. What is on screen is a picture of a file that is no longer there, and it is no longer being synced.`,
      };

    /**
     * WRITTEN, AND CURRENTLY UNREACHABLE, and that is worth saying here rather
     * than leaving for the next person to discover from a state they never see.
     *
     * `Room.attached` is set true when the provider first syncs and set false
     * only by `detach()`, which nothing calls except `dispose()`. The
     * `Provider` contract in `room-types.ts` has no connection-status signal
     * at all -- `synced`, `ahead`, `waitForHandOver`, `destroy` -- so a room CANNOT
     * be told the socket died. Pull the network and this stays "Synced", which
     * is a lie the old `trouble` banner tells too.
     *
     * Left in place because it is the correct rendering of the correct fact,
     * and because the fix is upstream of here: give `Provider` a status
     * subscription (Liveblocks has one -- `getStatus()` and
     * `events.syncStatus`, both already used in `collaboration/liveblocks.ts`) and clear
     * `attached` from it. This branch then starts working on its own.
     */
    if (!room.attached)
      return {
        look: "stuck",
        label: "Offline",
        why: "Not reaching the server. Keep typing — your work is kept here and goes out when the connection comes back.",
      };

    if (!room.speaks)
      return {
        look: "working",
        label: "Catching up",
        why: "Sending your recent typing. It is kept until it lands.",
      };

    return {
      look: "settled",
      label: "Synced",
      why: "What is on screen is what the server has.",
    };
  });
</script>

<!--
  `title` rather than a tooltip component: this has to be readable by somebody
  who is confused and hunting, including via a screen reader, and it must not
  need a hover to be *present*. `aria-live="polite"` so the change is announced
  rather than only drawn -- the transition out of "Syncing" is the moment the
  text on screen changes, which is the one a person most needs told about.
-->
<span
  class="flex shrink-0 items-center gap-1 px-1.5 text-xs whitespace-nowrap {state.look ===
  'settled'
    ? 'text-muted-foreground/70'
    : state.look === 'working'
      ? 'text-amber-700 dark:text-amber-400'
      : 'text-destructive'}"
  data-region="sync-state"
  data-sync={state.label.toLowerCase().replace(/ /g, "-")}
  title="{state.label} — {state.why}"
  aria-live="polite"
>
  {#if state.look === "settled"}
    <CheckIcon class="size-3.5 shrink-0" />
  {:else if state.look === "stuck"}
    {#if state.label === "Offline"}
      <OfflineIcon class="size-3.5 shrink-0" />
    {:else}
      <ReplacedIcon class="size-3.5 shrink-0" />
    {/if}
  {:else}
    <!-- Spun only while it is actually working, so that a still icon means a
         still file. `motion-reduce` because a permanent spinner is exactly the
         thing a person who turned animation off turned it off for. -->
    <SyncingIcon class="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
  {/if}
  <span>{state.label}</span>
</span>
