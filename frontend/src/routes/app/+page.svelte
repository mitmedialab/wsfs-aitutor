<!--
  @component
  The workspace page, at `/app/?activity=<slug>`.

  What the address says:

  - `activity`: the piece of coursework, by its slug or its activity's
    encoded id. Without one, the person is signed in and shown
    `OpenFromCoursePage`, which lists their courses' activities, instead of a
    workspace.
  - `user`: the encoded id of the workspace's owner, for a workspace shared
    with this person (`GET /workspace/default/owner`). Without it, the page
    opens the person's own (`GET /workspace/default`), and offers to share it.
  - `addons` (development only): example add-ons by name, such as
    `?addons=logger,nudge`. See `ADDONS.md`.

  Somebody not signed in is sent to `/login/` and brought back. Opening the
  workspace itself is `OpenWorkspace.svelte`'s, which a framed page
  (`/app/embed/`) shares: this page decides what to open from the address,
  and draws the header around it from the server's answer. The loading
  screen in `app.html` is told how far opening has got, and taken down
  however it ends.
-->
<script lang="ts">
  import { onMount } from "svelte";
  import WorkspaceFrame from "$lib/workspace/shell/WorkspaceFrame.svelte";
  import { authorizeOrRedirect, request } from "$lib/api";
  import type { routes__workspace__files__OpenFiles__Response } from "$lib/client";
  import { page } from "$app/state";

  import OpenFromCoursePage from "./OpenFromCoursePage.svelte";
  import ShareWorkspace from "./ShareWorkspace.svelte";
  import SubscribedWorkspaces from "./SubscribedWorkspaces.svelte";
  import FilesMenu from "./FilesMenu.svelte";
  import OpenWorkspace from "./OpenWorkspace.svelte";
  import { describeFailure, type OpenResponse, type Target } from "./opening";
  import { filesNamed, type Files } from "./sharing";
  import AccountMenu from "$lib/components/AccountMenu.svelte";
  import { fetchAccount, type Account } from "$lib/account";
  import Call from "$lib/call/Call.svelte";
  import { dev } from "$app/environment";
  import { examplesNamed } from "$lib/addons/examples";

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

  /**
   * Where this page is, for the Files menu: the activity and, when it is
   * somebody else's, whose -- and which of the activity's file systems is
   * open, if not the work itself (`&files=`). `notes` arrives with the
   * workspace: whether the tutor keeps notes here at all.
   */
  let here = $state<{ activity: string; user?: string; files?: Files; notes?: boolean }>();
  let event = $state("");
  let course = $state("");

  /** What this page opens, once the person is signed in and the address names some coursework. */
  let target = $state<Target>();
  /** Why the page could not get as far as opening anything. */
  let failure = $state<string | undefined>(undefined);

  /**
   * Whether this page has no coursework to open, and should say where to find
   * some. See `OpenFromCoursePage`.
   */
  let needsCoursePage = $state(false);

  const at = (stage: Stage) => window.__startup?.at(stage);

  let encodedId = $state<string>();

  /**
   * What the header needs to offer sharing, and the rule for whether it may.
   *
   * ARRIVING WITHOUT AN OWNER IS THE TEST. A link that names one is somebody
   * else's workspace being visited; a link that names only the activity is
   * your own, because that is the only way the route hands you yours. So the
   * Share button is shown by the absence of a parameter rather than by asking
   * the backend a second time for something the URL already said.
   */
  let shareSettings = $state<{
    workspaceId: string;
    activity: string;
    user: string;
    /** Whether a link to this reaches classmates, or only instructors. */
    peerToPeer: boolean;
    /** Whether the activity lets its owner make a guest link as well. */
    guestLinks: boolean;
  }>();
  /**
   * Whether this workspace is currently closed to everyone but its owner.
   *
   * Not the same as whether THIS session may write (`readonly`, which
   * `OpenWorkspace` reads off the answer) -- an owner is never read-only to
   * themselves, so that one is always false on the page the share button
   * appears on. This is the setting itself, read
   * back so the toggle opens showing what is true rather than showing `off`
   * and quietly undoing it on the first click.
   */
  let forOthers = $state(false);
  /** Who is signed in, for the header's account menu, once known. */
  let account = $state<Account | null>(null);
  /**
   * Whether anybody but its owner can be in this workspace, which is when a
   * call in it has somebody to talk to. Somebody else's workspace always is:
   * it could not have opened for you otherwise.
   */
  let shared = $state(false);
  const isCallOffered = $derived(callsAvailable && shared && encodedId !== undefined);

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

      /**
       * Which of the activity's OTHER file systems, if any: its own files,
       * its course's, or the tutor's notes (`backend/routes/filesystems.py`).
       * They open exactly as work does, from a different route.
       */
      const files = filesNamed(page.url.searchParams.get("files"));

      const url = new URL(page.url.href);
      if (activity) url.searchParams.set("activity", activity);
      if (user) url.searchParams.set("user", user);
      if (files) url.searchParams.set("files", files);

      at("identity");
      // Not signed in: on its way to `/login/`, and still opening until then.
      if (
        !(await authorizeOrRedirect({
          route: { id: pathname as any },
          url,
        }))
      )
        return;
      // Beside opening the workspace, not before it: only the header waits.
      void fetchAccount().then((signedInAccount) => (account = signedInAccount));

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
        window.__startup?.finish();
        return;
      }

      here = { activity, user: user ?? undefined, files };
      // `OpenWorkspace` takes it from here, and takes the loading screen down.
      target = { activity, user: user ?? undefined, files };
    } catch (reason) {
      failure = describeFailure(reason);
      window.__startup?.finish();
    }
  };

  /**
   * What the header says, from the server's answer: whose workspace, in
   * which activity and course, and whether it may be shared.
   */
  const fillHeader = (response: OpenResponse) => {
    const { activity, user, files } = target!;
    const {
      course_name,
      activity_name,
      workspace: { peer_to_peer, config },
    } = response;

    event = activity_name;
    course = course_name;

    const ownerEmail = "email" in response ? response.email : undefined;
    // Somebody else's, whose owner a guest isn't told.
    title = files
      ? (response as routes__workspace__files__OpenFiles__Response).title
      : ownerEmail
        ? `${ownerEmail}'s workspace`
        : user
          ? "Shared workspace"
          : "Your workspace";

    /**
     * Notes off is a menu without the tutor's folders: there is nothing of
     * this activity's in them to look at. Nor for somebody with no tutor
     * here (`tutor`), who has no notes of its.
     */
    here = { ...here!, notes: response.tutor && (response.tutor_notes ?? true) };
    encodedId = response.workspace_id;
    shared = files ? false : Boolean(user) || response.workspace.shared;

    // Only a person's own work is shared; other files open by course role.
    if (!user && !files) {
      forOthers = response.workspace.readonly_filesystem;
      shareSettings = {
        workspaceId: response.workspace_id,
        activity: activity!,
        user: response.encoded_user_id,
        peerToPeer: peer_to_peer,
        guestLinks: config.guest_links ?? false,
      };
    }
  };

  onMount(start);
</script>

<!--
  What this app puts on the shell's header strip, one control to a side.

  SUBSCRIPTIONS GO LEFT, with the navigation, because that is what it does --
  it is a list of other workspaces and every entry in it leaves this one. It
  is always there, since a list of what has been shared with you is worth
  reaching from any workspace, including one that turns out to be empty.

  A GUEST GOES NOWHERE ELSE. Somebody let in by a guest link reaches this
  workspace and nothing more, so neither list is offered them: both would
  only come back empty.

  SHARE GOES RIGHT, beside the mode toggle, because it acts on the workspace
  in front of you rather than taking you off it. Unlike its neighbor it is
  conditional: it appears only once the route has confirmed this workspace is
  the one it hands an owner -- see `shareSettings` above -- so it never flickers
  into existence beside somebody else's files.

  CALL GOES RIGHT TOO, before Share, for the same reason: it is about the
  workspace in front of you. It appears only where a call could have somebody
  in it -- a shared workspace, in a deployment with calls configured -- and
  for an owner the moment sharing succeeds.
-->
{#snippet destinations()}
  {#if !account?.guest}
    <SubscribedWorkspaces />
    {#if here}<FilesMenu {...here} />{/if}
  {/if}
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
  {#if isCallOffered}
    <Call workspaceId={encodedId!} />
  {/if}
  {#if shareSettings}
    <ShareWorkspace
      workspaceId={shareSettings.workspaceId}
      activity={shareSettings.activity}
      user={shareSettings.user}
      peerToPeer={shareSettings.peerToPeer}
      guestLinks={shareSettings.guestLinks}
      readonly={forOthers}
      onshare={() => (shared = true)}
    />
  {/if}
{/snippet}

{#snippet accountMenu()}
  {#if account}<AccountMenu {account} />{/if}
{/snippet}

<!-- The frame fills whatever it is given, so the page is what says "all of
     it" -- a test gives it a card-sized box instead. -->
<div class="h-dvh w-full">
  <WorkspaceFrame
    {title}
    {event}
    {course}
    {destinations}
    actions={shareSettings || isCallOffered ? onTheRight : undefined}
    account={accountMenu}
  >
    {#if needsCoursePage}
      <OpenFromCoursePage {account} />
    {:else if failure}
      <p class="text-destructive p-4 text-sm">{failure}</p>
    {:else if target}
      <OpenWorkspace {target} {addons} onopen={fillHeader} />
    {:else}
      <!-- Covered by the loading screen in `app.html` until this resolves. -->
      <p class="text-muted-foreground p-4 text-sm">Opening your workspace…</p>
    {/if}
  </WorkspaceFrame>
</div>
