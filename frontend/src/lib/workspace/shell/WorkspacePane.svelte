<!--
  @component
  The workspace as a page shows it: `Workspace.svelte`, under a banner for
  storage trouble (`storage`, `room`) and any add-on's banner. Fills its
  parent's height.

  ```svelte
  <WorkspacePane {workspace} {enter} {storage} {room} />
  ```
-->
<script lang="ts">
  /**
   * The workspace, and anything that has to be said above it.
   *
   * A component rather than markup in the route, because the arrangement is
   * the part that broke: the notice is OPTIONAL, and a two-track grid with
   * one child puts that child in the `auto` track, which is zero high. The
   * whole workspace vanished below a header that looked perfectly fine.
   *
   * A column that grows says what is meant and does not depend on how many
   * children happen to be there. Being a component is what lets a test render
   * it both ways and measure.
   */
  import type { ComponentProps } from "svelte";
  import type { StorageTrouble, Reclamation, Workspace as WSFS } from "../../wsfs/";
  import Workspace, { Model, type Layout } from "../Workspace.svelte";
  import type { WorkspaceAddOn } from "../../addons";
  import type { Enter } from "../room.svelte";
  import type { Changes } from "../../tutor/consent.svelte";
  import type { ChatText } from "../../tutor/Assistant.svelte";

  let {
    workspace,
    enter,
    storage,
    room,
    tutor = true,
    chat,
    tutorModel,
    tutorThinking,
    tutorChanges,
    layout = { kind: "full" },
    readonly = false,
    addons = [],
    onFileDeleted,
    onKeptInHistory,
  }: {
    /** The open workspace, from `connect`. */
    workspace: WSFS;
    /** How a room joins its shared document: the collaboration service. */
    enter: Enter;
    /** What is wrong with writing the queue down, if anything. */
    storage?: StorageTrouble;
    /** What the last pass at making room found. */
    room?: Reclamation;
    /** Whether this person has the tutor here. See `Workspace.svelte`. */
    tutor?: boolean;
    /** What the chat says before anything is asked. See `Assistant.svelte`. */
    chat?: ChatText;
    /**
     * Which model answers here, or nothing for the server's default.
     *
     * Passed straight through, like the two below: this component
     * is the arrangement above the workspace and has no opinion about models.
     * See `Workspace.svelte` for why the prop is not called `model`.
     */
    tutorModel?: string;
    /**
     * Which thinking levels this workspace may offer, least first.
     *
     * Passed straight through with the model they belong to -- the two are a
     * pair, and this component has no opinion about either. See
     * `Workspace.svelte`.
     */
    tutorThinking?: string[];
    /** What the tutor may do with the work. See `Workspace.svelte`. */
    tutorChanges?: Changes;
    /** What is shown of the workspace. See `Workspace.svelte`. */
    layout?: Layout;
    /**
     * Whether or not the workspace is opened in readonly mode.
     *
     * Declared here AND handed on below, which is the whole of it: this sat
     * in the type without being destructured or passed, so a route setting it
     * got a workspace that had never heard of it -- every panel writable, the
     * tree offering rename and delete, and nothing to show for the setting
     * except a prop that type-checked.
     */
    readonly?: boolean;
    /**
     * See `Workspace` and `lib/addons`. Their banners are drawn here, under
     * the notices above, because this is the column that has room for them.
     */
    addons?: WorkspaceAddOn[];
    /** An open file was deleted by somebody else. See `Workspace.svelte`. */
    onFileDeleted?: ComponentProps<typeof Workspace>["onFileDeleted"];
    /** See `Workspace.svelte`. */
    onKeptInHistory?: ComponentProps<typeof Workspace>["onKeptInHistory"];
  } = $props();

  /**
   * Said only when the person can do something about it.
   *
   * A pass that freed space is housekeeping, not news. `short` is the one
   * answer that changes what they should do next, and it is about the NEXT
   * keystroke rather than about work already lost -- nothing here is gone,
   * which is why it does not go through the door `onLoss` uses.
   */
  const shortOf = $derived(room?.phase === "short" ? room : undefined);

  const model = new Model();
</script>

<div class="flex h-full min-h-0 flex-col" data-region="workspace-pane">
  <!--
    A banner rather than a toast, because it is not an event: for as long as
    it says this, everything typed here is going nowhere but this tab, and a
    notice that fades would stop saying so while it was still true.
  -->
  {#if storage}
    <p
      class="bg-destructive/10 text-destructive border-destructive/30 shrink-0 border-b px-3 py-2 text-sm"
      data-region="storage-trouble"
      title={storage.reason}
    >
      {storage.message}. It is still being sent as you type: keep this page open
      until each file says “Synced”{storage.full ? ", and free some space if you can" : ""}.
    </p>
  {/if}
  {#if shortOf}
    <p
      class="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
      data-region="out-of-room"
    >
      There is more unsent work here than this browser will hold. Reconnect so
      it can be saved, or close a workspace — until then, new changes may not be
      kept anywhere.
      {#if shortOf.workspaces.length > 1}
        Work is waiting in {shortOf.workspaces.length} workspaces.
      {/if}
    </p>
  {/if}
  {#each addons as addon, index (index)}
    {#if addon.banner}
      <div class="shrink-0" data-region="addon-banner">{@render addon.banner()}</div>
    {/if}
  {/each}
  <div class="min-h-0 flex-1" data-region="workspace-body">
    <Workspace
      {workspace}
      {enter}
      {model}
      {tutor}
      {chat}
      {tutorModel}
      {tutorThinking}
      {tutorChanges}
      {layout}
      {readonly}
      {addons}
      {onFileDeleted}
      {onKeptInHistory}
    />
  </div>
</div>
