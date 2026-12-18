<!--
  @component
  A button listing every workspace somebody has shared with this user,
  grouped by course and then by owner. Each entry is a link that opens it.

  FETCHED ON OPEN rather than on mount: this is a list somebody goes
  looking for, it changes while they are not looking at it, and a workspace
  page has enough to do on load without a request nobody has asked for.
  Re-fetched on every open for the same reason -- a subscription made in
  another tab a minute ago should be in here.

  **Calls** `GET /workspace/subscribed`.
-->
<script lang="ts">
  import LibraryIcon from "@lucide/svelte/icons/library";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import UserIcon from "@lucide/svelte/icons/circle-user";
  import { Button } from "$lib/components/ui/button";
  import * as Popover from "$lib/components/ui/popover";
  import * as Tooltip from "$lib/components/ui/tooltip";
  import type Self from "./SubscribedWorkspaces.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./backend.harness";
  import {
    subscribedWorkspaces,
    workspaceUrl,
    type Subscription,
    type SubscriptionsByCourse,
  } from "./sharing";

  let open = $state(false);
  let subscriptionRequest = $state<Promise<SubscriptionsByCourse> | undefined>(undefined);

  const courses = (byCourse: SubscriptionsByCourse) =>
    Object.entries(byCourse).filter(([, workspaces]) => workspaces.length > 0);

  type OwnerGroup = {
    email: string;
    encodedId: string;
    isOwner: boolean;
    events: Subscription[];
  };

  /**
   * A course's workspaces, gathered under whoever owns them.
   *
   * THE SLUG IS THE ENTRY, and the two things above it are the two questions
   * you narrow by to find one: which course, then whose. A flat list keyed by
   * owner could not say which sitting of the course a row was for, and the
   * same person owning several in one course made that ambiguity the common
   * case rather than a corner of it.
   *
   * Insertion order is kept, which is the server's -- it sorts by course and
   * then by owner email, so the grouping comes out alphabetical without this
   * having to sort anything a second time.
   */
  const owners = (workspaces: Subscription[]): OwnerGroup[] => {
    const byOwner = new Map<string, OwnerGroup>();
    for (const one of workspaces) {
      const owner = byOwner.get(one.owner_encoded_id) ?? {
        email: one.owner_email,
        encodedId: one.owner_encoded_id,
        isOwner: one.is_owner,
        events: [],
      };
      owner.events.push(one);
      byOwner.set(one.owner_encoded_id, owner);
    }
    return [...byOwner.values()];
  };

  const linkTo = (workspace: Subscription) =>
    workspaceUrl({
      activity: workspace.activity_slug,
      user: workspace.is_owner ? undefined : workspace.owner_encoded_id,
    });

  /**
   * A FULL NAVIGATION, not a client-side one.
   *
   * The workspace is booted once, in `onMount` -- a document store, a room, a
   * Python runtime and a filesystem -- and none of it is rebuilt by the query
   * string changing underneath it. Following one of these with `goto` would
   * put a different activity in the URL and leave the old workspace on the
   * screen, which is the worst of both. Let the page start over.
   */
  const go = (workspace: Subscription) => {
    open = false;
    window.location.assign(linkTo(workspace));
  };
</script>

<Popover.Root
  bind:open
  onOpenChange={(isOpen) => {
    if (isOpen) subscriptionRequest = subscribedWorkspaces();
  }}
>
  <Tooltip.Provider delayDuration={200}>
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Popover.Trigger>
            {#snippet child({ props: trigger })}
              <!-- Labeled and sized to match Share on the other end of the
                   strip. See the note there. -->
              <Button
                {...props}
                {...trigger}
                variant="ghost"
                size="default"
                aria-label="Workspaces shared with you"
              >
                <LibraryIcon class="size-4.5" />
                Workspaces
              </Button>
            {/snippet}
          </Popover.Trigger>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="bottom">Shared with you</Tooltip.Content>
    </Tooltip.Root>
  </Tooltip.Provider>

  <!-- Aligned to the START, because this button lives at the LEFT end of the
       header: `end` would hang the panel off toward the middle of the strip
       instead of under the thing that opened it. -->
  <Popover.Content align="start" class="w-80 p-0" data-region="subscriptions">
    <div class="flex flex-col gap-1 border-b px-3 py-2.5">
      <h2 class="text-sm leading-none font-semibold">Shared with you</h2>
      <p class="text-muted-foreground text-xs">
        Workspaces you have been given a link to.
      </p>
    </div>

    {#await subscriptionRequest}
      <div
        class="text-muted-foreground flex items-center gap-2 px-3 py-4 text-xs"
      >
        <LoaderIcon class="size-3.5 animate-spin" />
        Looking…
      </div>
    {:then byCourse}
      {@const grouped = courses(byCourse ?? {})}
      {#if grouped.length === 0}
        <p class="text-muted-foreground px-3 py-4 text-xs">
          Nothing yet. A workspace appears here once somebody shares one with
          you and you have opened it.
        </p>
      {:else}
        <!--
          CAPPED AND SCROLLING, and the cap has to be on the thing that
          scrolls. `max-h` on a wrapper leaves the list free to grow inside
          it, which is how this came out taller than the popover it was drawn
          in; the height and the `overflow` belong to the same element.
        -->
        <div
          class="max-h-72 overflow-y-auto overscroll-contain py-1"
          data-region="subscription-list"
        >
          {#each grouped as [course, workspaces] (course)}
            <h3
              class="text-muted-foreground px-3 pt-2 pb-1 text-(length:--text-2xs) font-semibold tracking-[0.08em] uppercase"
            >
              {course}
            </h3>
            {#each owners(workspaces) as owner (owner.encodedId)}
              <p
                class="text-muted-foreground flex items-center gap-1.5 px-3 pt-1.5 pb-0.5 text-xs"
                data-region="subscription-owner"
              >
                <UserIcon class="size-3.5 shrink-0" aria-hidden="true" />
                <span class="min-w-0 truncate">{owner.email}</span>
                <!-- Said plainly, because your own workspace among a list of
                     other people's is the one that needs explaining. -->
                {#if owner.isOwner}
                  <span class="shrink-0">(you)</span>
                {/if}
              </p>
              <!-- Slug AND position. The slug looks like it should be enough
                   and is not: a user could once make more than one workspace
                   under the same activity, so it repeats and Svelte
                   refuses a duplicate key. The index separates two rows that
                   are otherwise identical. -->
              {#each owner.events as workspace, at (`${workspace.activity_slug}/${at}`)}
                <button
                  type="button"
                  class="hover:bg-muted focus-visible:bg-muted flex w-full items-center gap-2 py-1 pr-3 pl-8 text-left outline-none"
                  onclick={() => go(workspace)}
                >
                  <span class="min-w-0 flex-1 truncate text-sm">
                    {workspace.activity_slug}
                  </span>
                </button>
              {/each}
            {/each}
          {/each}
        </div>
      {/if}
    {:catch}
      <p class="text-destructive px-3 py-4 text-xs">
        That list could not be loaded. Close this and try again.
      </p>
    {/await}
  </Popover.Content>
</Popover.Root>

<!--
  TESTS, against the backend stubbed where the generated client sits (see
  `backend.harness.ts`). The list is portaled into the top layer, so it is
  looked for in the document rather than under the snippet.
-->

<!--
  Subscriptions load on open, grouped by course. Three levels: the course,
  then whose, then the sitting you click.
-->
{#snippet loadsOnOpenByCourse(
  SubscribedWorkspaces: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub()}
  <div bind:this={pocket.panel} class="p-2">
    <SubscribedWorkspaces />
  </div>
  {test(async ({ expect, note, capture, user, context }) => {
    await h.sleep(100);
    expect(calls.length).toBe(0);
    await user.click(h.clickable(pocket.panel, "Workspaces shared with you"));
    await h.sleep(300);

    const list = h.surface("subscriptions")!;
    const courses = [...list.querySelectorAll("h3")].map(h.text);
    const people = [
      ...list.querySelectorAll('[data-region="subscription-owner"]'),
    ].map(h.text);
    const events = [...list.querySelectorAll("button")].map(h.text);
    note(`courses → ${courses.join(" | ")}`);
    note(`owners → ${people.join(" | ")}`);
    note(`events → ${events.join(" | ")}`);
    await capture();

    expect(calls.map((call) => call.name)).toEqual(["subscribed"]);
    expect(courses).toEqual(["Intro to Programming Fall 2026", "Linear Algebra Fall 2026"]);
    expect(people).toEqual([
      "ada@example.edu",
      "you@example.edu (you)",
      "grace@example.edu",
    ]);
    expect(events).toEqual(["inclass-week-1", "lab-2", "inclass-week-1", "lab-3"]);
  })}
{/snippet}

<!-- An empty list says so, rather than drawing nothing. -->
{#snippet emptySaysSo(
  SubscribedWorkspaces: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub({ subscriptions: {} })}
  <div bind:this={pocket.panel} class="p-2">
    <SubscribedWorkspaces />
  </div>
  {test(async ({ expect, note, capture, user, context }) => {
    await h.sleep(100);
    await user.click(h.clickable(pocket.panel, "Workspaces shared with you"));
    await h.sleep(300);
    note(`said → ${h.textIn("subscriptions")}`);
    expect(calls.map((call) => call.name)).toEqual(["subscribed"]);
    expect(h.textIn("subscriptions")).toContain("Nothing yet");
  })}
{/snippet}

<!--
  Two workspaces under one activity both draw: the shape the old design
  left behind, which keyed on owner-and-event alone collides, and Svelte
  throws on the duplicate rather than drawing the second.
-->
{#snippet duplicatesBothDraw(
  SubscribedWorkspaces: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub({ subscriptions: h.DUPLICATES })}
  <div bind:this={pocket.panel} class="p-2">
    <SubscribedWorkspaces />
  </div>
  {test(async ({ expect, note, capture, user, context }) => {
    await h.sleep(100);
    await user.click(h.clickable(pocket.panel, "Workspaces shared with you"));
    await h.sleep(300);
    const entries = [
      ...h.surface("subscriptions")!.querySelectorAll("button"),
    ].map(h.text);
    note(`entries → ${entries.join(" | ")}`);
    await capture();

    expect(calls.map((call) => call.name)).toEqual(["subscribed"]);
    expect(entries).toEqual(["inclass-week-1", "inclass-week-1"]);
    // One owner heading over both, not one heading each.
    expect(
      h
        .surface("subscriptions")!
        .querySelectorAll('[data-region="subscription-owner"]').length,
    ).toBe(1);
  })}
{/snippet}

<!--
  A long list scrolls instead of growing past the panel. There IS more than
  fits -- otherwise this proves nothing -- and what does not fit is reachable
  by scrolling rather than drawn past the bottom of the panel. Heights, so a
  real browser.
-->
{#snippet longListScrolls(
  SubscribedWorkspaces: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const calls = h.stub({ subscriptions: h.MANY })}
  <div bind:this={pocket.panel} class="p-2">
    <SubscribedWorkspaces />
  </div>
  {test(async ({ expect, note, capture, user, context }) => {
    await h.sleep(100);
    h.needsRealLayout(context, "it measures the list against its scroller");
    await user.click(h.clickable(pocket.panel, "Workspaces shared with you"));
    await h.sleep(400);

    const list = h.surface("subscriptions")!;
    const scroller = list.querySelector(
      '[data-region="subscription-list"]',
    ) as HTMLElement;
    note(
      `scroller ${scroller.clientHeight}px holding ${scroller.scrollHeight}px, popover ${list.getBoundingClientRect().height}px`,
    );
    await capture();

    expect(calls.map((call) => call.name)).toEqual(["subscribed"]);
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
    expect(getComputedStyle(scroller).overflowY).toBe("auto");
    // The panel is bounded by the scroller, not stretched by the list.
    expect(list.getBoundingClientRect().height).toBeLessThan(window.innerHeight);
  })}
{/snippet}
