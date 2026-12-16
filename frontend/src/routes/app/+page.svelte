<!--
  @component
  The workspace page, at `/app/?activity=<slug>`.

  What the address says:

  - `activity`: the piece of coursework, by its slug or its course event's
    encoded id. Without one, the person is signed in and shown
    `OpenFromCoursePage` instead of a workspace.
  - `user`: the encoded id of the workspace's owner, for a workspace shared
    with this person (`GET /workspace/default/owner`). Without it, the page
    opens the person's own (`GET /workspace/default`), and offers to share it.
  - `addons` (development only): example add-ons by name, such as
    `?addons=logger,nudge`. See `ADDONS.md`.

  Somebody not signed in is sent to `/login/` and brought back. A new
  workspace gets its activity's starter files before it connects. The
  loading screen in `app.html` is told how far opening has got, and taken
  down however it ends.
-->
<script lang="ts" module>
  import { normalize } from "$lib/wsfs/paths";
  /**
   * Puts an activity's starter files into a new workspace, before anything
   * connects.
   *
   * BEFORE `connect`, so the client meets these files in the entries its
   * Initialize returns rather than as a burst of creates arriving over the
   * stream while it is still building its first picture of the workspace.
   *
   * SAFE TO LOSE THE RACE, which is what lets this key off a `new` flag that
   * is a hint rather than a lock. The route only ever ADDS: it cannot delete
   * and it will not overwrite, so two tabs opening the same new workspace at
   * once cannot clobber one another -- whichever arrives second is told
   * `unchanged` for files that match and refused for the rest, and neither is
   * a reason to stop.
   *
   * ONLY WHEN NEW, though the call would be safe to repeat, because a student
   * who deleted a file they were finished with should not find it back the
   * next morning.
   */
  const placeStartingFiles = async (
    id: string,
    files: Record<string, string>,
    couldNotBePlaced: (paths: string[]) => any,
  ) => {
    /**
     * Straight at the service, not through `request`: this is the first
     * endpoint here that takes a path parameter AND a body, and `request`'s
     * "body" mode sends `{ requestBody: data }` alone -- the workspace id
     * would be dropped on the floor. Its only other job, re-authorising
     * mid-flight, has just been done by `authorizeOrRedirect` above.
     */
    const { refused = [] } =
      await DefaultService.addFilesWsfsWorkspacesWorkspaceIdFilesPost({
        workspaceId: id,
        requestBody: { files },
      });
    if (refused.length) couldNotBePlaced(refused.map(({ path }) => path));
  };

  const filterOnValidStarterPath = ({ path }: StarterFile) => {
    const valid = Boolean(path);
    if (!valid)
      window.alert(
        `This workspace has an invalid configuration for its starter paths. Please alert your instructor`,
      );
    return valid;
  };

  const raceToInitFilesystem = (
    starterFiles: StarterFile[],
    id: string,
    workspace: Client,
    couldNotBePlaced: (paths: string[]) => any,
  ) => {
    /** By path, folders and all: a starter file in `week1/` goes in `week1/`. */
    const starterFileContentByPath = starterFiles
      .filter(filterOnValidStarterPath)
      .reduce(
        (acc, { path, content }) => acc.set(normalize(path), content),
        new Map<string, string>(),
      );

    const tryPlaceUnappeared = () => {
      try {
        if (starterFileContentByPath.size > 0)
          placeStartingFiles(
            id,
            Object.fromEntries(starterFileContentByPath.entries()),
            couldNotBePlaced,
          );
      } catch (e) {
        console.error(`Could not place ${starterFileContentByPath.keys()}`, e);
      }
    };

    let executed = false;

    const unsubscribeAppearance = workspace.watch((changed) => {
      if (executed) return unsubscribeAppearance();

      const index = workspace.index();
      for (const change of changed)
        if (change.kind === "appeared") {
          const path = index.of(change.entry);
          if (path !== undefined) starterFileContentByPath.delete(path);
        }

      tryPlaceUnappeared();
      unsubscribeAppearance();
      executed = true;
    });

    const AWAIT_APPEARANCE_DELAY_MS = 2000;
    setTimeout(() => {
      if (!executed) tryPlaceUnappeared();
      executed = true;
    }, AWAIT_APPEARANCE_DELAY_MS);
  };

  /**
   * The course pages a person arriving without an activity is pointed to.
   * See `OpenFromCoursePage`. Empty here: a deployment lists its own.
   */
  const COURSES: Course[] = [];
</script>

<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import WorkspaceFrame from "$lib/workspace/shell/WorkspaceFrame.svelte";
  import WorkspacePane from "$lib/workspace/shell/WorkspacePane.svelte";
  import {
    connect,
    http,
    type Faltering,
    type Keeping,
    type Reclamation,
    type Workspace as Client,
    startPersistence,
    anythingUnsaved,
  } from "$lib/wsfs";
  import { toast } from "svelte-sonner";
  import {
    authorizedHeaders,
    authorizeOrRedirect,
    reauthorize,
    request,
  } from "$lib/api";
  import {
    ApiError,
    DefaultService,
    type StarterFile,
    type routes__workspace__endpoints__DefaultWorkspaceForCourseEvent__Response,
    type routes__workspace__endpoints__DefaultWorkspaceForCourseEventOfUser__Response,
  } from "$lib/client";
  import { page } from "$app/state";
  import { beforeNavigate } from "$app/navigation";
  import { setHeaderFor } from "$lib/workspace/headers";
  import type { Enter } from "$lib/workspace/room.svelte";
  import { collaboration } from "$lib/workspace/collaboration";

  import OpenFromCoursePage, { type Course } from "./OpenFromCoursePage.svelte";
  import ShareWorkspace from "./ShareWorkspace.svelte";
  import { setDesmosAvailable, setDesmosScript } from "$lib/whiteboard/desmos";
  import SubscribedWorkspaces from "./SubscribedWorkspaces.svelte";
  import Call from "$lib/call/Call.svelte";
  import { dev } from "$app/environment";
  import { examplesNamed } from "$lib/addons/examples";

  const BACKEND = API_BASE + "/wsfs";
  /** Whiteboards load Desmos from the backend, which holds its API key. */
  setDesmosScript(API_BASE + "/desmos.js");
  request("desmosAvailable").then(
    ({ available }) => setDesmosAvailable(available),
    () => {},
  );
  /** Whether this deployment offers calls (`ZOOM_VIDEO_SDK_*`). See `Call`. */
  let callsAvailable = $state(false);
  request("callAvailable").then(
    ({ available }) => (callsAvailable = available),
    () => {},
  );

  /**
   * Example add-ons, in development only: `?addons=logger,nudge`. Read once,
   * as the page opens. See `ADDONS.md`.
   */
  const addons = dev ? examplesNamed(page.url.searchParams.get("addons")) : [];

  /** What this page is looking at. A real host reads it off the route. */
  let title = $state("");
  let event = $state("");
  let course = $state("");

  let workspace = $state<Client | undefined>(undefined);
  let failure = $state<string | undefined>(undefined);

  /**
   * Whether this page has no coursework to open, and should say where to find
   * some. See `OpenFromCoursePage`.
   */
  let needsCoursePage = $state(false);

  /**
   * How far opening this page has got, told to the thing already on screen.
   *
   * NOT SVELTE STATE, because what is showing this is not Svelte: the spinner
   * lives in `app.html` and has been on screen since the first frame, long
   * before this component existed. All that is left for the app to do is say
   * where it has got to, and eventually to take it down.
   *
   * OPTIONAL CHAINING THROUGHOUT. A test, or a story, or any host that renders
   * this route inside a different document has no such element, and a page
   * that would not open without its own loading screen would be a poor trade.
   */
  const at = (stage: Stage) => window.__starting?.at(stage);

  /**
   * The two things about storage a user has to be told, and neither of them
   * is an error the app can recover from on their behalf.
   */
  let storage = $state<Faltering | undefined>(undefined);
  /**
   * What the last pass at making room found. Only ONE of its answers is worth
   * a person's attention, and it is not the one about having succeeded.
   */
  let room = $state<Reclamation>({ phase: "idle" });
  let unwatch: (() => void) | undefined;
  let kept: Keeping | undefined;

  /**
   * Queued work whose bytes are gone. An event, not a state -- it happened
   * once, to particular changes -- so it is said the way this app says
   * things that happen, and it does not dismiss itself.
   */
  const cannotBeSent = (count: number) =>
    toast.error(
      count === 1
        ? "A change could not be sent"
        : `${count} changes could not be sent`,
      {
        description:
          "They were queued here and can no longer be read back. Anything you typed and did not see arrive may need typing again.",
        duration: Number.POSITIVE_INFINITY,
      },
    );

  /**
   * A file the activity expects that the workspace would not have.
   *
   * Not fatal, and not silent either. The workspace opens and everything
   * else in it works, so blanking the page would be trading a whole session
   * for one missing file -- but the file is the thing the student was going
   * to write in, so nobody finds out by not being told.
   */
  const couldNotBePlaced = (paths: string[]) =>
    toast.error(
      paths.length === 1
        ? `${paths[0]} could not be added`
        : `${paths.length} files could not be added`,
      {
        description: `The workspace opened without ${paths.join(", ")}. Anything that was going to be written there has nowhere to go yet.`,
        duration: Number.POSITIVE_INFINITY,
      },
    );

  let entering = $state<Enter>();
  let system = $state<string>();
  let readonly = $state(false);
  let encodedId = $state<string>();

  let tutorModel = $state<string | undefined>(undefined);
  let tutorThinking = $state<string[] | undefined>(undefined);

  /**
   * What the header needs to offer sharing, and the rule for whether it may.
   *
   * ARRIVING WITHOUT AN OWNER IS THE TEST. A link that names one is somebody
   * else's workspace being visited; a link that names only the activity is
   * your own, because that is the only way the route hands you yours. So the
   * Share button is shown by the absence of a parameter rather than by asking
   * the backend a second time for something the URL already said.
   */
  let sharing = $state<{
    workspaceId: string;
    activity: string;
    user: string;
    /** Whether a link to this reaches classmates, or only instructors. */
    peerToPeer: boolean;
  }>();
  /**
   * Whether this workspace is currently closed to everyone but its owner.
   *
   * Not the same as `readonly` above, which is whether THIS session may write
   * -- an owner is never read-only to themselves, so that one is always false
   * on the page the share button appears on. This is the setting itself, read
   * back so the toggle opens showing what is true rather than showing `off`
   * and quietly undoing it on the first click.
   */
  let forOthers = $state(false);
  /**
   * Whether anybody but its owner can be in this workspace, which is when a
   * call in it has somebody to talk to. Somebody else's workspace always is:
   * it could not have opened for you otherwise.
   */
  let shared = $state(false);
  const calling = $derived(callsAvailable && shared && encodedId !== undefined);

  const start = async () => {
    try {
      const { pathname } = window.location;

      /**
       * Which piece of coursework this workspace is for: the URL's, and only
       * the URL's.
       *
       * A term is lectures, in-class work, problem sets and quizzes, and
       * reopening last week's would be as wrong as guessing one: whichever it
       * was, it is not what the person came back for, and the workspace would
       * come up with the wrong problem and the wrong files under a URL that
       * named nothing. So no remembering and no default -- an address without
       * an activity is answered by `OpenFromCoursePage`.
       */
      const activity = page.url.searchParams.get("activity") ?? undefined;

      const user = page.url.searchParams.get("user");

      const url = new URL(page.url.href);
      if (activity) url.searchParams.set("activity", activity);
      if (user) url.searchParams.set("user", user);

      at("identity");
      await authorizeOrRedirect({
        route: { id: pathname as any },
        url,
      });

      if (!activity) {
        /**
         * NOT AN ERROR. Nothing has gone wrong -- somebody has arrived without
         * saying which piece of work they are here for, and what they need is
         * the link that would have said. A red failure message would tell
         * them the software is broken.
         *
         * `return` rather than throw, so `failure` stays unset and the dialog
         * is the only thing on the page.
         */
        needsCoursePage = true;
        return;
      }

      at("workspace");

      type Response =
        | routes__workspace__endpoints__DefaultWorkspaceForCourseEventOfUser__Response
        | routes__workspace__endpoints__DefaultWorkspaceForCourseEvent__Response;

      const response: Response = user
        ? await request("courseEventDefaultGetOwner", "query", {
            owner: user,
            slugOrCourseEventId: activity,
          })
        : await request("courseEventDefaultGet", "query", {
            slugOrCourseEventId: activity,
          });

      const {
        raw_workspace_id: id,
        new: _new,
        starter_files,
        course_name,
        course_event_name,
        workspace: { peer_to_peer },
      } = response;

      event = course_event_name;
      course = course_name;

      const ownerEmail = "email" in response ? response.email : undefined;
      title = ownerEmail ? `${ownerEmail}'s workspace` : "Your workspace";

      readonly =
        ("readonly" satisfies keyof routes__workspace__endpoints__DefaultWorkspaceForCourseEventOfUser__Response) in
        response
          ? (response["readonly"] ?? false)
          : false;
      system = response.course_event_description;
      /**
       * BOTH STRAIGHT FROM THE ANSWER: the server is what resolved the model,
       * and it sent the levels that go with it. A client that chose either
       * would be in the business of pairing a model with levels it cannot
       * know.
       *
       * `?? undefined` because null is a decision rather than a gap: the
       * workspace then runs the server's own model, and no thinking control
       * at all.
       */
      tutorModel = response.model ?? undefined;
      tutorThinking = response.thinking ?? undefined;
      encodedId = response.workspace_id;
      shared = Boolean(user) || response.workspace.shared;

      if (!user) {
        forOthers = response.workspace.readonly_filesystem;
        sharing = {
          workspaceId: response.workspace_id,
          activity,
          user: response.encoded_user_id,
          peerToPeer: peer_to_peer,
        };
      }

      if (_new)
        try {
          at("files");
          await placeStartingFiles(
            id,
            starter_files.filter(filterOnValidStarterPath).reduce(
              (acc, { path, content }) => {
                acc[path] = content;
                return acc;
              },
              {} as Record<string, string>,
            ),
            couldNotBePlaced,
          );
        } catch (e) {
          console.error("Failed to place starter files", e);
        }

      for (const { path, metadata } of starter_files)
        if (metadata) setHeaderFor(path, metadata);

      at("connecting");
      const [persistence] = await Promise.all([
        startPersistence(id, (issue, reclaiming) => {
          storage = issue;
          room = reclaiming;
        }),
      ]);

      unwatch = persistence.unwatch;

      // Whichever service this deployment chose (`COLLABORATION`): its own
      // rooms under `none`, Y-Sweet or Liveblocks otherwise.
      entering = (await collaboration()).enter;
      workspace = connect({
        workspace: id,
        transport: http(BACKEND, authorizedHeaders, reauthorize),
        bytes: persistence.database.bytes,
        kept: persistence.database.kept,
        restored: persistence.database.restored,
        lost: (entries) => cannotBeSent(entries.length),
      });
      raceToInitFilesystem(starter_files, id, workspace, couldNotBePlaced);
      recoverWhatTheLastSessionLeft(workspace);
    } catch (reason) {
      failure =
        reason instanceof ApiError && typeof reason.body?.detail === "string"
          ? reason.body.detail
          : reason instanceof Error
            ? reason.message
            : String(reason);
    } finally {
      /**
       * IN `finally`, so that every way out of this takes the spinner with it.
       * There are three -- a workspace opened, a failure caught, and the early
       * return for somebody who arrived without naming any coursework -- and a
       * screen that stayed up over the last two would hide the very thing the
       * person needs to read.
       *
       * The one case it deliberately does NOT cover is an await that never
       * settles: the page really is still opening then, and saying so is
       * right.
       */
      window.__starting?.done();
    }
  };

  /**
   * The notes the last visit left behind, acted on once the snapshot is in.
   *
   * ON THE FIRST CHANGE, because every question `recovered` asks is about
   * what the server currently holds, and until the first snapshot lands this
   * client believes the workspace is empty -- so a note would look like it
   * belonged to a file that no longer exists, and be thrown away for it.
   *
   * The watch is dropped immediately afterwards: this is a question with one
   * answer per session, and asking it again on every later change would keep
   * re-reading a store that is by then empty.
   */
  const recoverWhatTheLastSessionLeft = (client: Client) => {
    let asked = false;
    const stop = client.watch(() => {
      if (asked) return;
      asked = true;
      stop();
      void client
        .recovered()
        .then(({ replayed, contested }) => {
          if (replayed.length) couldBeSaved(replayed.length);
          if (contested.length) couldNotBeSaved(contested.length);
        })
        .catch(() => undefined);
    });
  };

  /**
   * Said, rather than done quietly, because it is evidence of something the
   * app got wrong: this text should have been sent when it was typed.
   */
  const couldBeSaved = (count: number) =>
    toast.success(
      count === 1
        ? "Recovered unsaved work"
        : `Recovered ${count} unsaved files`,
      {
        description:
          "Typing from your last visit had not reached the server. It has been sent now.",
      },
    );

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
    const leave = confirm(
      "Some of your work has not been saved yet. Leave this page anyway?",
    );
    if (!leave) navigation.cancel();
  });

  onMount(start);
  /**
   * Put down, and then waited for.
   *
   * A page that is navigating away can wait for the queue's bookkeeping to
   * reach the disk, and a page that is being killed cannot -- so the one that
   * can, does. Without it an answer still on its way is simply lost, and the
   * next visit calls work that is safely on the server unsettled.
   */
  onDestroy(() => {
    unwatch?.();
    workspace?.stop();
    void kept?.flushed();
  });
</script>

<!--
  What this app puts on the shell's header strip, one control to a side.

  SUBSCRIPTIONS GO LEFT, with the navigation, because that is what it does --
  it is a list of other workspaces and every entry in it leaves this one. It
  is always there, since a list of what has been shared with you is worth
  reaching from any workspace, including one that turns out to be empty.

  SHARE GOES RIGHT, beside the mode toggle, because it acts on the workspace
  in front of you rather than taking you off it. Unlike its neighbour it is
  conditional: it appears only once the route has confirmed this workspace is
  the one it hands an owner -- see `sharing` above -- so it never flickers
  into existence beside somebody else's files.

  CALL GOES RIGHT TOO, before Share, for the same reason: it is about the
  workspace in front of you. It appears only where a call could have somebody
  in it -- a shared workspace, in a deployment with calls configured -- and
  for an owner the moment sharing succeeds.
-->
{#snippet destinations()}
  <SubscribedWorkspaces />
{/snippet}

<!--
  PASSED OR NOT PASSED, rather than passed-and-empty.

  The strip draws a divider before whatever the host puts on its right, and a
  snippet that renders nothing still counts as something to divide from -- so
  a workspace that is not yours would get a rule floating beside the mode
  toggle with nothing on the other side of it. A snippet is a value; handing
  over `undefined` when there is nothing to show says so properly.
-->
{#snippet onTheRight()}
  {#if calling}
    <Call workspaceId={encodedId!} />
  {/if}
  {#if sharing}
    <ShareWorkspace
      workspaceId={sharing.workspaceId}
      activity={sharing.activity}
      user={sharing.user}
      peerToPeer={sharing.peerToPeer}
      readonly={forOthers}
      onshared={() => (shared = true)}
    />
  {/if}
{/snippet}

<!-- The frame fills whatever it is given, so the page is what says "all of
     it" -- a test gives it a card-sized box instead. -->
<div class="h-dvh w-full">
  <WorkspaceFrame
    {title}
    {event}
    {course}
    {destinations}
    actions={sharing || calling ? onTheRight : undefined}
  >
    {#if needsCoursePage}
      <OpenFromCoursePage courses={COURSES} />
    {:else if failure}
      <p class="text-destructive p-4 text-sm">{failure}</p>
    {:else if workspace && entering && system !== undefined && system !== null}
      <WorkspacePane
        {workspace}
        {entering}
        {storage}
        {room}
        {system}
        {tutorModel}
        {tutorThinking}
        {readonly}
        {addons}
      />
    {:else}
      <!-- Covered by the loading screen in `app.html` until this resolves,
           and left as words for the moment between it going and a workspace
           arriving. -->
      <p class="text-muted-foreground p-4 text-sm">Opening your workspace…</p>
    {/if}
  </WorkspaceFrame>
</div>
