<!--
  @component
  What a student sees when they reach the workspace without a course event:
  a dialog pointing them to their course page, with shortcuts to the
  activities they are most likely after.

  A WORKSPACE IS ALWAYS ABOUT SOMETHING. Every one of them is opened for a
  particular lecture or problem set, which is what decides the starter
  files, the problem text and the tutor's instructions -- so arriving with
  none of that named is not a broken page, it is a page that does not know
  which of a term's worth of workspaces it should be. There is nothing to
  recover and nothing to guess at.

  SO IT EXPLAINS RATHER THAN APOLOGISES. What this replaced was a thrown
  error, which told a student that something had gone wrong with the
  software when in fact they had simply arrived by the wrong door. What they
  need is the right door, which is why most of this component is links.

  NOT DISMISSIBLE, and that is not an oversight: there is nothing behind it.
  A dialog that can be closed onto an empty page would leave somebody
  looking at a blank screen with no way back.
-->
<script lang="ts" module>
  /** A shortcut to one piece of work, by its activity slug. */
  export type QuickLink = { name: string; activity: string };

  /**
   * A course whose page links to the workspace: where that page is, what it
   * is, and the handful of activities somebody is most likely to be after.
   */
  export type Course = {
    name: string;
    /** A line under the name: what the course is. */
    says: string;
    /** The course page, which links to every activity. */
    href: string;
    /** Shortcuts shown under the course's link. */
    quick: QuickLink[];
    /** More shortcuts, behind "See more". */
    older: QuickLink[];
  };
</script>

<script lang="ts">
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import GraduationCapIcon from "@lucide/svelte/icons/graduation-cap";
  import * as Dialog from "$lib/components/ui/dialog";
  import { Button } from "$lib/components/ui/button";
  import { NAME } from "$lib/name";

  let {
    /** The courses to point to, in order. A deployment lists its own. */
    courses,
  }: { courses: Course[] } = $props();

  const CHIP =
    "border-input hover:bg-muted hover:text-foreground text-muted-foreground focus-visible:ring-ring rounded-md border px-2 py-0.5 text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none";

  let showOlder = $state<Record<string, boolean>>({});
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
        Open {NAME} from your course page
      </Dialog.Title>
      <Dialog.Description class="pt-1 text-left">
        {NAME} opens one workspace per piece of coursework — a lecture, an
        in-class exercise, a problem set. Each one arrives set up with the
        right files and the right problem, so it has to be opened from the link
        for that particular piece of work.
      </Dialog.Description>
    </Dialog.Header>

    <p class="text-muted-foreground text-sm">
      Head to your course website and click through to the assignment you are
      working on. The link there will open {NAME} ready to go.
    </p>

    <div class="flex flex-col gap-3" data-region="courses">
      {#each courses as course (course.href)}
        <div data-course={course.name}>
          <Button
            variant="outline"
            href={course.href}
            class="h-auto w-full justify-between gap-3 py-2.5 text-left"
            data-region="course-link"
          >
            <span class="flex min-w-0 flex-col">
              <span class="font-medium">{course.name}</span>
              <span class="text-muted-foreground truncate text-xs font-normal">
                {course.says}
              </span>
            </span>
            <ExternalLinkIcon class="size-4 shrink-0" />
          </Button>

          <!--
            SECOND, AND SMALLER, than the link to the course page. The course
            page is the answer that keeps working -- it has every piece of work
            on it, including the ones added after this list was written -- and
            these are a shortcut past it for the handful somebody is most
            likely to be after. Drawn as what they are: a convenience under the
            real answer, not a replacement for it.
          -->
          {#if course.quick.length > 0}
            <div
              class="mt-1.5 flex flex-wrap items-center gap-1.5 pl-1"
              data-region="quick-links"
            >
              <span class="text-muted-foreground text-xs">Or jump to</span>
              {#each course.quick as one (one.activity)}
                <!--
                  `data-sveltekit-reload` IS LOAD-BEARING, not decoration.
                  These differ from the current address only by its query, so
                  SvelteKit would treat one as a navigation within the page it
                  is already on -- and the work of opening a workspace happens
                  in `onMount`, which a query change does not run again. The
                  address bar would update and nothing else would, leaving this
                  dialog sitting over a URL that looks like it should have
                  worked. This forces the full load that actually starts one.

                  RELATIVE, so the link is to this deployment rather than to
                  production. In production it resolves to exactly the address
                  the course page hands out; in development it opens the
                  workspace you are looking at instead of sending you to the
                  live site.
                -->
                <a
                  href="?activity={one.activity}"
                  data-sveltekit-reload
                  class={CHIP}
                  data-region="quick-link"
                  data-activity={one.activity}
                >
                  {one.name}
                </a>
              {/each}
              {#if course.older.length > 0}
                <button
                  type="button"
                  class="{CHIP} inline-flex items-center gap-1 border-dashed"
                  aria-expanded={showOlder[course.name] ?? false}
                  data-region="older-toggle"
                  onclick={() =>
                    (showOlder[course.name] = !showOlder[course.name])}
                >
                  {showOlder[course.name]
                    ? "See less"
                    : `See more (${course.older.length})`}
                  <ChevronDownIcon
                    class="size-3 transition-transform {showOlder[course.name]
                      ? 'rotate-180'
                      : ''}"
                  />
                </button>
              {/if}
            </div>
            {#if course.older.length > 0 && showOlder[course.name]}
              <div
                class="mt-1.5 flex flex-wrap items-center gap-1.5 pl-1"
                data-region="older-links"
              >
                <span class="text-muted-foreground text-xs">Older</span>
                {#each course.older as one (one.activity)}
                  <a
                    href="?activity={one.activity}"
                    data-sveltekit-reload
                    class={CHIP}
                    data-region="quick-link"
                    data-activity={one.activity}
                  >
                    {one.name}
                  </a>
                {/each}
              </div>
            {/if}
          {/if}
        </div>
      {/each}
    </div>

    <p class="text-muted-foreground text-xs">
      Already had a workspace open? Use the same link from your course page and
      your work will be there — nothing is lost by arriving here.
    </p>
  </Dialog.Content>
</Dialog.Root>
