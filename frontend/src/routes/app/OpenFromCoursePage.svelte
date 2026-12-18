<!--
  @component
  What somebody sees when they reach the workspace without naming an
  activity: every course they are enrolled in, each with the activities they
  may open, as `GET /activity/all` lists them.

  A WORKSPACE IS ALWAYS ABOUT SOMETHING. Each one is opened for one piece of
  coursework, which decides its starter files, its problem text and the
  tutor's instructions. Arriving without one named is not an error; the page
  just doesn't know which workspace to open yet, so this offers the choice.

  - **One section per course,** in name order. The person's role in it is
    shown, and a course they administer links to `/admin`.
  - **An activity they may open** is a link to `?activity=<slug>` (or its id
    when it has no slug). One not released yet is listed with when it opens,
    on the clock of the zone staff set it in ("Tue, Jan 5, 2027, 9:00 AM
    EST"), so everybody reads the time the course announced.
  - **No courses:** says how one gets into a course.
  - **Who is signed in,** with "Sign out", once the page knows (`account`):
    the dialog covers the header, and with it the account menu.

  NOT DISMISSIBLE, and that is not an oversight: there is nothing behind it.
  A dialog that can be closed onto an empty page would leave somebody looking
  at a blank screen with no way back.
-->
<script lang="ts" module>
  import type { EnrolledCourse } from "$lib/client";

  /** How a role is shown. */
  const ROLE: Record<EnrolledCourse["role"], string> = {
    student: "Student",
    assistant: "Assistant",
    instructor: "Instructor",
  };

  /**
   * When an activity opens, on a clock in the zone its release was set in:
   * "Tue, Jan 5, 2027, 9:00 AM EST". Formatting only: the server sent the
   * instant. A zone this browser doesn't know is shown as UTC.
   */
  const opens = (iso: string, zone: string) => {
    const options: Intl.DateTimeFormatOptions = {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    };
    try {
      return new Date(iso).toLocaleString(undefined, { ...options, timeZone: zone });
    } catch {
      return new Date(iso).toLocaleString(undefined, { ...options, timeZone: "UTC" });
    }
  };
</script>

<script lang="ts">
  import GraduationCapIcon from "@lucide/svelte/icons/graduation-cap";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import * as Dialog from "$lib/components/ui/dialog";
  import { Badge } from "$lib/components/ui/badge";
  import { request } from "$lib/api";
  import { displayNameOf, signOut as endSessions, type Account } from "$lib/account";
  import { NAME } from "$lib/name";
  import type Self from "./OpenFromCoursePage.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./backend.harness";

  let {
    account = null,
    signOut = endSessions,
  }: {
    /** Who is signed in, once known. */
    account?: Account | null;
    /** Ends the sessions and leaves the page; false if it couldn't. A test hands in its own. */
    signOut?: () => Promise<boolean>;
  } = $props();

  const coursesRequest = request("activitiesAll").then(({ courses }) => courses);
  let isSignOutRefused = $state(false);
</script>

<Dialog.Root open={true}>
  <Dialog.Content
    class="max-h-[85dvh] overflow-y-auto sm:max-w-lg"
    showCloseButton={false}
    interactOutsideBehavior="ignore"
    escapeKeydownBehavior="ignore"
    data-region="open-from-course-page"
  >
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2">
        <GraduationCapIcon class="size-5 shrink-0" />
        Choose what to work on
      </Dialog.Title>
      <Dialog.Description class="pt-1 text-left">
        {NAME} opens one workspace per piece of coursework, set up with its own
        files and problem. Pick one below, or follow the link your course page
        gives you.
      </Dialog.Description>
    </Dialog.Header>

    {#await coursesRequest}
      <p class="text-muted-foreground text-sm">Loading your courses…</p>
    {:then courses}
      {#if courses.length === 0}
        <p class="text-sm" data-region="no-courses">
          You aren't in any course yet. Follow the link your course gives you:
          one from your course's learning platform signs you up as you arrive.
          Otherwise, ask your instructor to enroll you.
        </p>
      {/if}

      <div class="flex flex-col gap-4" data-region="courses">
        {#each courses as course (course.id)}
          <section data-course={course.name} data-course-id={course.id} aria-label={course.name}>
            <header class="flex items-center gap-2">
              <h3 class="min-w-0 truncate font-medium">{course.name}</h3>
              <Badge variant="secondary" data-region="role">{ROLE[course.role]}</Badge>
              {#if course.administers}
                <a
                  href="/admin"
                  data-sveltekit-reload
                  class="text-muted-foreground hover:text-foreground ml-auto inline-flex items-center gap-1 text-xs"
                  data-region="manage"
                >
                  <SettingsIcon class="size-3" /> Manage
                </a>
              {/if}
            </header>

            {#if course.activities.length === 0}
              <p class="text-muted-foreground mt-1 text-xs">No activities yet.</p>
            {:else}
              <ul class="mt-1.5 flex flex-col gap-1">
                {#each course.activities as activity (activity.id)}
                  <li>
                    {#if activity.available}
                      <!--
                        `data-sveltekit-reload` IS LOAD-BEARING: the link
                        differs from this address only by its query, and the
                        work of opening a workspace happens in `onMount`,
                        which a query change doesn't run again. RELATIVE, so
                        it opens this deployment's workspace.
                      -->
                      <a
                        href="?activity={activity.slug ?? activity.id}"
                        data-sveltekit-reload
                        class="hover:bg-muted block rounded-md border px-3 py-1.5 text-sm"
                        data-region="activity"
                        data-activity={activity.slug ?? activity.id}
                      >
                        {activity.name}
                      </a>
                    {:else}
                      <span
                        class="text-muted-foreground block rounded-md border border-dashed px-3 py-1.5 text-sm"
                        data-region="activity-later"
                      >
                        {activity.name}
                        <span class="text-xs">· opens {opens(activity.released_at, activity.time_zone)}</span>
                      </span>
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
          </section>
        {/each}
      </div>
    {:catch}
      <p class="text-destructive text-sm" role="alert">
        Your courses couldn't be loaded. Reload the page to try again.
      </p>
    {/await}

    <p class="text-muted-foreground text-xs">
      Your work is kept in each activity's workspace: opening it again, from
      here or from your course page, brings it back.
    </p>

    {#if account}
      <footer
        class="text-muted-foreground flex flex-wrap items-center gap-x-1 border-t pt-3 text-xs"
        data-region="picker-account"
      >
        Signed in as <span class="text-foreground font-medium">{displayNameOf(account)}</span>
        <button
          type="button"
          class="hover:text-foreground ml-auto underline-offset-2 hover:underline"
          onclick={async () => (isSignOutRefused = !(await signOut()))}>Sign out</button
        >
        {#if isSignOutRefused}
          <span class="text-destructive w-full" role="alert">Couldn't sign out.</span>
        {/if}
      </footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<!--
  TESTS, against the backend stubbed where the generated client sits (see
  `backend.harness.ts`). The dialog is portaled out of the snippet, so it is
  looked for in the document.
-->

<!--
  Each course is its own section, one with no activities included; the
  person's role shows; only a course they administer links to `/admin`; an open
  activity links by its slug (or id), and one not released yet says when it
  opens, on its own zone's clock.
-->
{#snippet listsEachCourseWithTheRoleInIt(
  OpenFromCoursePage: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const stub = h.stubCourses()}
  <div bind:this={pocket.panel}><OpenFromCoursePage /></div>
  {test(async ({ expect, note, capture }) => {
    await h.sleep(300);
    const sections = [...document.querySelectorAll<HTMLElement>("[data-course-id]")];
    const summary = sections.map((section) => ({
      id: section.dataset.courseId,
      role: h.text(section.querySelector('[data-region="role"]')!),
      manage: section.querySelector('[data-region="manage"]')?.getAttribute("href") ?? null,
      open: [...section.querySelectorAll('[data-region="activity"]')].map((a) => a.getAttribute("href")),
      later: [...section.querySelectorAll('[data-region="activity-later"]')].map(h.text),
    }));
    note(JSON.stringify(summary, null, 1));
    await capture();

    expect(stub.count).toBe(1);
    expect(summary.map(({ id, role, manage, open }) => ({ id, role, manage, open }))).toEqual([
      { id: "COURSE-A", role: "Student", manage: null, open: ["?activity=week-1"] },
      { id: "COURSE-A2", role: "Student", manage: null, open: [] },
      { id: "COURSE-B", role: "Instructor", manage: "/admin", open: ["?activity=EV-3"] },
    ]);
    expect(summary[0].later).toHaveLength(1);
    // 13:00 UTC is 9:00 in New York, where it was set; the year is shown.
    expect(summary[0].later[0]).toMatch(/^Week 2: Loops · opens .*Sep 8, 2099.* 9:00.*EDT$/);
    expect(h.text(sections[1])).toContain("No activities yet.");
  })}
{/snippet}

<!-- Somebody in no course is told how to get into one, not shown nothing. -->
{#snippet noCoursesSaysHowToJoinOne(
  OpenFromCoursePage: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const stub = h.stubCourses([])}
  <div bind:this={pocket.panel}><OpenFromCoursePage /></div>
  {test(async ({ expect, note }) => {
    await h.sleep(300);
    note(h.textIn("no-courses"));
    expect(stub.count).toBe(1);
    expect(h.textIn("no-courses")).toContain("You aren't in any course yet.");
    expect(document.querySelectorAll("[data-course-id]")).toHaveLength(0);
  })}
{/snippet}

<!--
  Once the page knows who is signed in, the dialog says so and offers to sign
  out: it covers the header, where the account menu is.
-->
{#snippet saysWhoIsSignedIn(
  OpenFromCoursePage: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const stub = h.stubCourses()}
  {@const signOutCalls = { count: 0 }}
  <div bind:this={pocket.panel}>
    <OpenFromCoursePage
      account={{ email: "ada@example.edu", administers: false }}
      signOut={async () => {
        signOutCalls.count++;
        return true;
      }}
    />
  </div>
  {test(async ({ expect, user }) => {
    await h.sleep(300);
    expect(stub.count).toBe(1);
    expect(h.textIn("picker-account")).toBe("Signed in as ada@example.edu Sign out");
    await user.click(h.clickable(h.surface("picker-account")!, "Sign out"));
    expect(signOutCalls.count).toBe(1);
  })}
{/snippet}

<!-- A failed request says so, and how to try again. -->
{#snippet aFailureSaysSo(
  OpenFromCoursePage: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const stub = h.stubCourses("fail")}
  <div bind:this={pocket.panel}><OpenFromCoursePage /></div>
  {test(async ({ expect }) => {
    await h.sleep(300);
    const alert = document.querySelector('[data-region="open-from-course-page"] [role="alert"]');
    expect(stub.count).toBe(1);
    expect(alert && h.text(alert)).toBe("Your courses couldn't be loaded. Reload the page to try again.");
  })}
{/snippet}
