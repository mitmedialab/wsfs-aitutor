<!--
  @component
  One workspace, opened, and drawn: asked of the server (`opening.ts`), its
  queue of unsent work kept in this browser, its rooms joined through the
  deployment's collaboration service, and the client connected; then
  `WorkspacePane`, or why it could not open. Fills its parent's height.

  ```svelte
  <OpenWorkspace target={{ activity: "lab-2" }} onopen={(response) => (title = response.activity_name)} />
  ```

  WHAT EVERY PAGE THAT SHOWS A WORKSPACE DOES, in one place: the workspace
  page (`/app/`, under its header) and a framed one (`/app/embed/`, the
  course's or an activity's files in an admin panel). The page decides what
  to open and draws what goes around it; `onopen` hands it the server's
  answer for its header.

  READ ONCE, as it mounts. `target` names what to open, and opening another
  is mounting this again, as the workspace page's links do with a full load.

  The page has already signed the person in (`authorizeOrRedirect`). The
  loading screen in `app.html` is told how far opening has got, and taken
  down however it ends. The server puts the activity's starter files in the
  workspace before it answers (see `backend/routes/workspace/starter_files.py`),
  so this places none: it only shows above each one the text its settings
  name for it (`headers.ts`).
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { beforeNavigate } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import WorkspacePane from "$lib/workspace/shell/WorkspacePane.svelte";
  import type { Layout } from "$lib/workspace/Workspace.svelte";
  import { recoverRuns } from "$lib/workspace/going-runs";
  import {
    connect,
    http,
    type StorageTrouble,
    type Reclamation,
    type Workspace as Client,
    keepUnder,
    startPersistence,
    anythingUnsaved,
  } from "$lib/wsfs";
  import { authorizedHeaders, openAgainWith, reauthorize, request, signedInAs } from "$lib/api";
  import { setHeaders } from "$lib/workspace/headers";
  import { merge, type Enter } from "$lib/workspace/room.svelte";
  import { collaboration } from "$lib/workspace/collaboration";
  import { createHost, persist, wasInAnOldRoom } from "$lib/workspace/collaborator";
  import { Rooms } from "$lib/workspace/rooms";
  import { handOverUnsent, keptInHistoryOnly, lastUnsentTyping, storeWhatRoomsHold, withOldRoomsSaves } from "$lib/workspace/unsent-rooms";
  import { reopener } from "$lib/workspace/old-page";
  import { setDesmosAvailable, setDesmosScript } from "$lib/editors/whiteboard/desmos";
  import { allowEditors } from "$lib/documents/views";
  import type { WorkspaceAddOn } from "$lib/addons";
  import type { Changes } from "$lib/tutor/consent.svelte";
  import type { ChatText } from "$lib/tutor/Assistant.svelte";
  import { load, openAtStart, describeFailure, readPaneSettings, type OpenResponse, type Target } from "./opening";

  let {
    target,
    openPath,
    addons = [],
    onopen,
    onchange,
  }: {
    /** What to open. Read once, as this mounts. */
    target: Target;
    /** A file to open as the workspace opens, once it is there: `settings.json`, say. */
    openPath?: string;
    /** See `Workspace.svelte` and `ADDONS.md`. Read once, as the workspace opens. */
    addons?: WorkspaceAddOn[];
    /** Handed the server's answer as soon as it has one, before the workspace connects. */
    onopen?: (response: OpenResponse) => void;
    /** Told whenever the workspace's files change, by anybody. */
    onchange?: () => void;
  } = $props();

  const BACKEND = API_BASE + "/wsfs";
  /** Whiteboards load Desmos from the backend, which holds its API key. */
  setDesmosScript(API_BASE + "/desmos.js");
  request("desmosAvailable").then(
    ({ available }) => setDesmosAvailable(available),
    () => {},
  );

  let workspace = $state<Client | undefined>(undefined);
  let failure = $state<string | undefined>(undefined);

  /**
   * How far opening has got, told to the thing already on screen.
   *
   * NOT SVELTE STATE, because what is showing this is not Svelte: the spinner
   * lives in `app.html` and has been on screen since the first frame, long
   * before this component existed. All that is left for the app to do is say
   * where it has got to, and eventually to take it down.
   *
   * OPTIONAL CHAINING THROUGHOUT. A test, or a story, or any host that renders
   * this inside a different document has no such element, and a workspace
   * that would not open without its own loading screen would be a poor trade.
   */
  const at = (stage: Stage) => window.__startup?.at(stage);

  /**
   * The two things about storage a user has to be told, and neither of them
   * is an error the app can recover from on their behalf.
   */
  let storage = $state<StorageTrouble | undefined>(undefined);
  /**
   * What the last pass at making room found. Only ONE of its answers is worth
   * a person's attention, and it is not the one about having succeeded.
   */
  let room = $state<Reclamation>({ phase: "idle" });
  let unwatch: (() => void) | undefined;
  let unhear: (() => void) | undefined;

  /**
   * Queued work whose bytes are gone. An event, not a state -- it happened
   * once, to particular changes -- so it is said the way this app says
   * things that happen, and it does not dismiss itself.
   */
  const cannotBeSent = (count: number) =>
    toast.error(count === 1 ? "A change could not be sent" : `${count} changes could not be sent`, {
      description:
        "They were queued here and can no longer be read back. Anything you typed and did not see arrive may need typing again.",
      duration: Number.POSITIVE_INFINITY,
    });

  /**
   * Its tab closed under whoever was in it, and nothing on screen would say
   * why. Kept until it is dismissed: they may have been looking away.
   */
  const wasDeleted = ({ path, bringBack }: { path: string; bringBack: () => Promise<void> }) =>
    toast.warning(`“${path}” was deleted`, {
      description:
        "Its tab has closed. It was deleted by somebody you share this workspace with, by a program, or by you in another window.",
      duration: Number.POSITIVE_INFINITY,
      // Somebody who may only read may not bring back either.
      action: readonly ? undefined : {
        label: "Bring it back",
        onClick: () =>
          bringBack().catch((reason) => {
            console.error(`could not bring ${path} back`, reason);
            toast.error(`“${path}” could not be brought back`, {
              description: "Try again from Deleted files, under the list of files.",
            });
          }),
      },
    });

  let enter = $state<Enter>();
  let readonly = $state(false);
  /** Whether this person has the tutor here. See `readPaneSettings` in `opening.ts`. */
  let tutor = $state(true);
  let chat = $state<ChatText | undefined>(undefined);
  let tutorModel = $state<string | undefined>(undefined);
  let tutorThinking = $state<string[] | undefined>(undefined);
  let tutorChanges = $state<Changes | undefined>(undefined);
  /** What the workspace shows of itself. See `readPaneSettings` in `opening.ts`. */
  let layout = $state<Layout>({ kind: "full" });

  /** The page's add-ons, and the one that opens `openPath`. */
  const attachedAddons = $derived(openPath ? [...addons, openAtStart(openPath)] : addons);

  const start = async () => {
    try {
      at("workspace");
      const response = await load(target);
      onopen?.(response);
      const paneSettings = readPaneSettings(response);
      readonly = paneSettings.readonly;
      tutor = paneSettings.tutor;
      chat = paneSettings.chat;
      tutorModel = paneSettings.tutorModel;
      tutorThinking = paneSettings.tutorThinking;
      tutorChanges = paneSettings.tutorChanges;
      layout = paneSettings.layout;

      setHeaders(response.starter_files);
      // Which editors this deployment offers (`EDITORS`), before any file opens.
      allowEditors(response.editors);

      at("connecting");
      const keptUnder = keepUnder(response.raw_workspace_id, signedInAs());
      const persistence = await startPersistence(keptUnder, (issue, roomIssue) => {
        storage = issue;
        room = roomIssue;
      });
      unwatch = persistence.unwatch;

      // Whichever service this deployment chose (`COLLABORATION`): its own
      // rooms under `none`, Y-Sweet or Liveblocks otherwise.
      enter = (await collaboration()).enter;
      const openAgain = reopener();
      openAgainWith(openAgain);
      const transport = http(BACKEND, authorizedHeaders, reauthorize, undefined, openAgain);
      // Before `connect`, which sends the saves these rooms made.
      // Asked first: handing over looks for today's copies, and leaves empty ones behind.
      const restoredOutbox = await withOldRoomsSaves(persistence.database.restoredOutbox, wasInAnOldRoom);
      const withoutCopy = readonly
        ? []
        : await handOverUnsent(persistence.database.restoredOutbox, {
            persist,
            handOver: (entry, update) => transport.handOver(response.raw_workspace_id, entry, update),
          });
      const client = connect({
        workspace: response.raw_workspace_id,
        keptUnder,
        transport,
        bytes: persistence.database.bytes,
        outboxStore: persistence.database.outboxStore,
        restoredOutbox,
        onLoss: (entries) => cannotBeSent(entries.length),
        merge,
      });
      workspace = client;
      if (!readonly) void storeWhatRoomsHold(lastUnsentTyping(restoredOutbox), new Rooms(client, enter, createHost(client), persist));
      void keptInHistoryOnly(withoutCopy, client).then((count) => count && wentToHistory(count));
      recoverWhatTheLastSessionLeft(client);
      if (onchange) unhear = client.watch(() => onchange());
    } catch (reason) {
      failure = describeFailure(reason);
    } finally {
      /**
       * IN `finally`, so that every way out of this takes the spinner with it:
       * a workspace opened, or a failure caught. A screen that stayed up over
       * the second would hide the very thing the person needs to read.
       *
       * The one case it deliberately does NOT cover is an await that never
       * settles: the page really is still opening then, and saying so is
       * right.
       */
      window.__startup?.finish();
    }
  };

  /**
   * The notes the last visit left behind, acted on once the snapshot is in.
   *
   * ON THE FIRST CHANGE, because every question `recover` asks is about
   * what the server currently holds, and until the first snapshot lands this
   * client believes the workspace is empty -- so a note would look like it
   * belonged to a file that no longer exists, and be thrown away for it.
   *
   * The watch is dropped immediately afterwards: this is a question with one
   * answer per session, and asking it again on every later change would keep
   * re-reading a store that is by then empty.
   */
  const recoverWhatTheLastSessionLeft = (client: Client) => {
    let hasAsked = false;
    const stop = client.watch(() => {
      if (hasAsked) return;
      hasAsked = true;
      stop();
      void client
        .recover()
        .then(({ replayedEntries, contestedNotes }) => {
          if (replayedEntries.length) couldBeSaved(replayedEntries.length);
          const inHistory = contestedNotes.filter((note) => note.inHistory).length;
          if (inHistory) wentToHistory(inHistory);
          if (contestedNotes.length > inHistory) couldNotBeSaved(contestedNotes.length - inHistory);
        })
        .catch(() => undefined);
      void recoverRuns(client).catch(() => undefined);
    });
  };

  /**
   * Said, rather than done quietly, because it is evidence of something the
   * app got wrong: this text should have been sent when it was typed.
   */
  const couldBeSaved = (count: number) =>
    toast.success(count === 1 ? "Recovered unsaved work" : `Recovered ${count} unsaved files`, {
      description: "Typing from your last visit had not reached the server. It has been sent now.",
    });

  /** The file had moved on, so the server kept the text as a version of it that did not become its content. */
  const wentToHistory = (count: number) =>
    toast.warning(count === 1 ? "Some unsaved work is in its file's history" : `Unsaved work is in the history of ${count} files`, {
      description:
        "The file had changed since you typed it, so it didn't replace the newer work. Open the file's history to read it or put it back: it is marked “not accepted”.",
      duration: Number.POSITIVE_INFINITY,
    });

  /**
   * The case where nothing can be done on the user's behalf.
   *
   * The file has moved on since this text was typed, so putting it back would
   * take away whatever replaced it -- which might be their own work from
   * another tab. It stays where it is; this says so rather than choosing.
   */
  const couldNotBeSaved = (count: number) =>
    toast.warning(
      count === 1
        ? "Some unsaved work could not be restored"
        : `${count} files have unsaved work that could not be restored`,
      {
        description:
          "The file changed after it was typed, so restoring it would overwrite newer work. Nothing has been lost -- ask for it before clearing this browser's data.",
        duration: Number.POSITIVE_INFINITY,
      },
    );

  /**
   * THE HALF `beforeunload` CANNOT SEE.
   *
   * The package raises the browser's own prompt when the document is going
   * away, which covers a closed tab, a typed URL and a reload. It does not
   * cover a link followed inside the app: SvelteKit swaps the page out
   * without the document ever unloading, so no `beforeunload` fires and the
   * workspace is destroyed with its unsent typing still in it.
   *
   * `willUnload` is how that same navigation is told apart from the one the
   * browser has already asked about -- prompting twice for one departure is
   * worse than not prompting at all.
   *
   * Refused rather than delayed, deliberately. `cancel()` is synchronous and
   * there is nothing to await here either; what a person gets is the choice
   * to stay, and staying is what lets the ordinary write finish.
   */
  beforeNavigate((navigation) => {
    if (navigation.willUnload || !anythingUnsaved()) return;
    const leave = confirm("Some of your work has not been saved yet. Leave this page anyway?");
    if (!leave) navigation.cancel();
  });

  onMount(start);
  onDestroy(() => {
    unhear?.();
    unwatch?.();
    workspace?.stop();
  });
</script>

{#if failure}
  <p class="text-destructive p-4 text-sm" data-region="open-failed">{failure}</p>
{:else if workspace && enter}
  <WorkspacePane
    {workspace}
    {enter}
    {storage}
    {room}
    {tutor}
    {chat}
    {tutorModel}
    {tutorThinking}
    {tutorChanges}
    {layout}
    {readonly}
    addons={attachedAddons}
    onFileDeleted={wasDeleted}
  />
{:else}
  <!-- Covered by the loading screen in `app.html` until this resolves,
       and left as words for the moment between it going and a workspace
       arriving. -->
  <p class="text-muted-foreground p-4 text-sm">Opening your workspace…</p>
{/if}
