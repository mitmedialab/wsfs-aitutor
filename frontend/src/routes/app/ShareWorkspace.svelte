<!--
  @component
  The owner's Share button: the link to their own workspace, and who may
  write in it.

  SHARING HAPPENS ON OPEN, not on a second click. A person who opened this
  came for the link, and a button that only reveals one after they press
  "Share" is a step that exists to be got past. The request is idempotent
  on the server -- it checks whether the workspace is already shared before
  doing anything -- so opening this twice costs nothing.

  **Calls** `POST /workspace/share` on each open, and
  `POST /workspace/set-readonly` when the toggle is turned.
-->
<script lang="ts">
  import ShareIcon from "@lucide/svelte/icons/share-2";
  import GraduationCapIcon from "@lucide/svelte/icons/graduation-cap";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import CheckIcon from "@lucide/svelte/icons/check";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import { Switch } from "$lib/components/ui/switch";
  import * as Popover from "$lib/components/ui/popover";
  import * as Tooltip from "$lib/components/ui/tooltip";
  import { toast } from "svelte-sonner";
  import type Self from "./ShareWorkspace.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./backend.harness";
  import {
    setWorkspaceReadonly,
    shareWorkspace,
    workspaceUrl,
  } from "./sharing";

  let {
    /** This workspace, spelled the way the endpoints expect it. */
    workspaceId,
    /** The course event in the URL, which is half of the link. */
    activity,
    /** The owner's encoded id, which is the other half. */
    user,
    /** Whether it is currently read-only for everyone but the owner. */
    readonly = false,
    /**
     * Whether this course event lets students open each other's workspaces.
     *
     * The link is the same either way -- what changes is who it opens for.
     * With this off, a classmate following it is turned away, and the only
     * people it works for are the ones teaching the course. Somebody sending
     * it to a friend has to be told that BEFORE they send it, which is the
     * whole reason this reaches the panel.
     */
    peerToPeer = true,
    /** Told once the server has said this workspace is shared. */
    onshared,
  }: {
    workspaceId: string;
    activity: string;
    user: string;
    readonly?: boolean;
    peerToPeer?: boolean;
    onshared?: () => void;
  } = $props();

  let open = $state(false);
  /** Undefined until the first open, so nothing is asked for unprompted. */
  let sharing = $state<Promise<unknown> | undefined>(undefined);
  /**
   * What this session has SET it to, which is nothing until somebody does.
   *
   * Seeding a `$state` from the prop instead would freeze the value this
   * component happened to mount with, and the setting arrives from the same
   * load that decides whether to mount it at all -- close enough to be a race
   * worth not having. Until the toggle is touched it simply shows what the
   * workspace says; after that it shows what was asked for.
   */
  let asked = $state<boolean | undefined>(undefined);
  const sealed = $derived(asked ?? readonly);
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const link = $derived(workspaceUrl({ activity, user }));
  const absolute = $derived(
    typeof window === "undefined" ? link : new URL(link, location.origin).href,
  );

  /**
   * CLEARED ON CLOSE, not on failure.
   *
   * Clearing it in the `catch` was the first shape of this and it is wrong in
   * a way worth remembering: `{#await}` given `undefined` is not a pending
   * promise, it is a settled one, so the branch that was supposed to say the
   * sharing failed never drew and the link appeared as though it had worked.
   * Emptying it when the popover closes gets the retry without the lie --
   * reopening asks again, which the endpoint is happy to be asked.
   */
  const share = (opening: boolean) => {
    if (!opening) {
      sharing = undefined;
      return;
    }
    sharing = shareWorkspace(workspaceId).then(
      () => onshared?.(),
    ).catch((trouble) => {
      toast.error("This workspace could not be shared", {
        description:
          "The link will not open for anyone else until it has been. Close this and try again.",
      });
      throw trouble;
    });
  };

  /**
   * The clipboard, or the selection if the browser will not have it.
   *
   * `navigator.clipboard` is a secure-context API, so a dev server reached at
   * anything other than localhost does not have one -- and a Copy button that
   * throws in exactly the setup somebody is testing in is worse than one that
   * hands them a selected field to press the shortcut on.
   */
  const copy = async (event: MouseEvent) => {
    const field = (event.currentTarget as HTMLElement)
      .closest("[data-region='share-link']")
      ?.querySelector("input");
    try {
      await navigator.clipboard.writeText(absolute);
      copied = true;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => (copied = false), 1800);
    } catch {
      if (field) {
        field.focus();
        select(field);
      }
      toast.info("Press copy to take the link", {
        description: "This browser will not hand it over on its own here.",
      });
    }
  };

  /**
   * All of it, with the START of it still on screen.
   *
   * A bare `select()` leaves the caret at the end, and the field is narrower
   * than the link -- so the popover opened on `...&user=ENCODED-ME`, which is
   * the half of a URL that tells a reader the least. `scrollLeft` is set back
   * explicitly rather than trusted to a backward selection: Chromium ignored
   * the direction here, and the two together cost one line.
   */
  const select = (field: HTMLInputElement) => {
    field.setSelectionRange(0, field.value.length, "backward");
    field.scrollLeft = 0;
  };

  const seal = async (next: boolean) => {
    const before = sealed;
    asked = next;
    try {
      await setWorkspaceReadonly(workspaceId, next);
    } catch {
      asked = before;
      toast.error(
        next
          ? "This workspace could not be made read-only"
          : "This workspace could not be made writable",
      );
    }
  };
</script>

<Popover.Root
  bind:open
  onOpenChange={share}
>
  <Tooltip.Provider delayDuration={200}>
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Popover.Trigger>
            {#snippet child({ props: trigger })}
              <!--
                LABELLED, and the label is why the size changed with it.

                Both of these were icon-only with a tooltip, which is a
                control you have to already know is there: a tooltip answers
                "what is this" for somebody who has stopped on it, and says
                nothing at all to somebody scanning the strip for a way to
                share. The word does that work; the tooltip stays because it
                says more than the word can.
              -->
              <Button
                {...props}
                {...trigger}
                variant="ghost"
                size="default"
                aria-label="Share this workspace"
              >
                <ShareIcon class="size-4.5" />
                Share
              </Button>
            {/snippet}
          </Popover.Trigger>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="bottom">Share</Tooltip.Content>
    </Tooltip.Root>
  </Tooltip.Provider>

  <Popover.Content align="end" class="w-80" data-region="share">
    <div class="flex flex-col gap-3">
      <div class="flex flex-col gap-1">
        <h2 class="text-sm leading-none font-semibold">Share this workspace</h2>
        <!-- WHO IT OPENS FOR, said where the link is, because that is the one
             fact somebody needs before they send it rather than after. -->
        <p class="text-muted-foreground text-xs">
          {peerToPeer
            ? "Anyone with the link can open your files."
            : "Only your course instructors can open this link."}
        </p>
      </div>

      <!-- A line of its own rather than a longer sentence above, because it
           is the answer to the question a person asks NEXT: they have read
           who it works for, and the thing they were about to do was send it
           to somebody it does not work for. -->
      {#if !peerToPeer}
        <p
          class="text-muted-foreground flex items-start gap-1.5 rounded-md border px-2.5 py-2 text-xs leading-snug"
          data-region="instructors-only"
        >
          <GraduationCapIcon class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            This course does not let students open each other's workspaces. A
            classmate following this link will be turned away.
          </span>
        </p>
      {/if}

      {#await sharing}
        <div
          class="text-muted-foreground flex items-center gap-2 py-1.5 text-xs"
        >
          <LoaderIcon class="size-3.5 animate-spin" />
          Opening it up…
        </div>
      {:then}
        <div class="flex gap-1.5" data-region="share-link">
          <!-- Readonly rather than disabled: it still has to be selectable
               for the browsers that will not give up their clipboard. -->
          <Input
            readonly
            value={absolute}
            class="h-8 flex-1 font-mono text-xs"
            aria-label="Link to this workspace"
            onfocus={(event) =>
              /* Selected so a keyboard copy works the moment this opens, and
                 BACKWARD so the field still shows the start of the link -- a
                 plain `select()` leaves the caret at the end, which scrolls
                 a long URL until all anyone can read is `&user=`. */
              select(event.currentTarget)}
          />
          <Button
            variant="outline"
            size="icon-sm"
            class="size-8 shrink-0"
            aria-label="Copy the link"
            onclick={copy}
          >
            {#if copied}<CheckIcon />{:else}<CopyIcon />{/if}
          </Button>
        </div>
      {:catch}
        <p class="text-destructive text-xs">
          It could not be shared. Close this and try again.
        </p>
      {/await}

      <!-- The one thing this decides that the link does not: what the people
           holding it are allowed to do once they are in. -->
      <div class="flex items-start justify-between gap-3 border-t pt-3">
        <label class="flex flex-col gap-0.5" for="share-readonly">
          <span class="text-sm leading-none font-medium">Read-only</span>
          <span class="text-muted-foreground text-xs">
            Others can open and download, but not change anything.
          </span>
        </label>
        <Switch
          id="share-readonly"
          class="mt-0.5 shrink-0"
          checked={sealed}
          onCheckedChange={seal}
        />
      </div>
    </div>
  </Popover.Content>
</Popover.Root>

<!--
  TESTS, against the backend stubbed where the generated client sits (see
  `backend.harness.ts`). The popover is portalled into the top layer, so what
  it says is looked for in the document rather than under the snippet.
-->

<!-- Opening share asks the backend once, and shows the link. -->
{#snippet openingAsksOnceAndShowsTheLink(
  ShareWorkspace: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub()}
  <div bind:this={pocket.panel} class="p-2">
    <ShareWorkspace
      workspaceId="WS-1"
      activity="inclass-week-1"
      user="ENCODED-ME"
    />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.sleep(100);
    expect(calls.length).toBe(0);

    await user.click(h.clickable(pocket.panel, "Share this workspace"));
    await h.sleep(250);

    const field = h.surface("share")?.querySelector("input");
    note(`asked → ${JSON.stringify(calls)}`);
    note(`link → ${field?.value}`);
    await capture();

    expect(calls.map((call) => call.name)).toEqual(["share"]);
    expect(calls[0]!.body).toEqual({ workspace_id: "WS-1" });
    expect(field?.value).toContain("/app/?activity=inclass-week-1&user=ENCODED-ME");
  })}
{/snippet}

<!--
  The toggle opens showing what the workspace already says. Mounted with
  `readonly`, so it must not open showing "off" and quietly turn sharing back
  on with the first click.
-->
{#snippet toggleOpensAsTheWorkspaceIs(
  ShareWorkspace: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub()}
  <div bind:this={pocket.panel} class="p-2">
    <ShareWorkspace
      workspaceId="WS-1"
      activity="inclass-week-1"
      user="ENCODED-ME"
      readonly
    />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.sleep(100);
    await user.click(h.clickable(pocket.panel, "Share this workspace"));
    await h.sleep(250);
    const toggle = h.surface("share")?.querySelector('[data-slot="switch"]');
    note(`state → ${toggle?.getAttribute("data-state")}`);
    await capture();

    expect(toggle?.getAttribute("data-state")).toBe("checked");
  })}
{/snippet}

<!-- Turning the toggle tells the backend. -->
{#snippet toggleTellsTheBackend(
  ShareWorkspace: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub()}
  <div bind:this={pocket.panel} class="p-2">
    <ShareWorkspace
      workspaceId="WS-1"
      activity="inclass-week-1"
      user="ENCODED-ME"
    />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.sleep(100);
    await user.click(h.clickable(pocket.panel, "Share this workspace"));
    await h.sleep(250);
    const toggle = h.surface("share")?.querySelector(
      '[data-slot="switch"]',
    ) as HTMLElement;
    await user.click(toggle);
    await h.sleep(200);

    note(`asked → ${JSON.stringify(calls)}`);
    await capture();

    expect(calls.map((call) => call.name)).toEqual(["share", "set-readonly"]);
    expect(calls[1]!.body).toEqual({ workspace_id: "WS-1", readonly: true });
    expect(toggle.getAttribute("data-state")).toBe("checked");
  })}
{/snippet}

<!-- A share that is refused says so, instead of offering a dead link. -->
{#snippet refusedSaysSo(
  ShareWorkspace: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub({ refusing: true })}
  <div bind:this={pocket.panel} class="p-2">
    <ShareWorkspace
      workspaceId="WS-1"
      activity="inclass-week-1"
      user="ENCODED-ME"
    />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.sleep(100);
    await user.click(h.clickable(pocket.panel, "Share this workspace"));
    await h.sleep(300);

    note(`said → ${h.textIn("share")}`);
    await capture();

    expect(h.textIn("share")).toContain("could not be shared");
    expect(h.surface("share")?.querySelector("input")).toBe(null);
  })}
{/snippet}

<!--
  A course without peer sharing says who the link opens for. The link and the
  toggle are unchanged -- what a course allows is not a reason to stop
  somebody sharing with the people it does allow.
-->
{#snippet instructorsOnly(
  ShareWorkspace: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub()}
  <div bind:this={pocket.panel} class="p-2">
    <ShareWorkspace
      workspaceId="WS-1"
      activity="inclass-week-1"
      user="ENCODED-ME"
      peerToPeer={false}
    />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.sleep(100);
    await user.click(h.clickable(pocket.panel, "Share this workspace"));
    await h.sleep(250);
    const said = h.textIn("share");
    note(`said → ${said}`);
    await capture();

    expect(said).toContain("Only your course instructors can open");
    expect(said).not.toContain("Anyone with the link");
    expect(
      h.surface("share")?.querySelector('[data-region="instructors-only"]'),
    ).not.toBe(null);
    expect(h.surface("share")?.querySelector("input")).not.toBe(null);
  })}
{/snippet}

<!-- A course with peer sharing is left as it was. -->
{#snippet peerToPeerAsItWas(
  ShareWorkspace: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub()}
  <div bind:this={pocket.panel} class="p-2">
    <ShareWorkspace
      workspaceId="WS-1"
      activity="inclass-week-1"
      user="ENCODED-ME"
      peerToPeer
    />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.sleep(100);
    await user.click(h.clickable(pocket.panel, "Share this workspace"));
    await h.sleep(250);
    const said = h.textIn("share");
    note(`said → ${said}`);

    expect(said).toContain("Anyone with the link can open your files");
    expect(
      h.surface("share")?.querySelector('[data-region="instructors-only"]'),
    ).toBe(null);
  })}
{/snippet}
