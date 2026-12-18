<!--
  @component
  An activity's own files (`/activity`), as the workspace shows them, in the
  panel: pick a course, then one of its activities. Its `settings.json` opens
  first, as a form: name, link name, when it opens, peer-to-peer, guest
  links, starter files, layout and the tutor (see "settings.json" in
  `FILESYSTEMS.md`). Starter files are files here that the settings name;
  drag files or folders onto the tree to add them. Beside the files, what the
  tutor is told about teaching here, asked again after the files change.

  What "Set up an activity", "Starter files", "Activity details", "Activity
  link" and "Workspace settings" did, each in a form of its own, is this file
  now. Making an activity is still "New activity" (`CreateActivity`).

  **Calls** `GET /admin/course/list`, `GET /admin/for_course`, and
  `POST /admin/tutor/instructions/preview`; the frame opens
  `GET /workspace/files?kind=activity` (`/app/embed/`).
  **For** platform admins, and a course's assistants and instructors for that course.
-->
<script lang="ts">
  import ActivitySelect from "./utils/ActivitySelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import SettingsAndFiles from "./utils/SettingsAndFiles.svelte";
  import type Self from "./ActivityFiles.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./panel.harness";

  let courseID = $state("");
  let activityID = $state("");
</script>

<div class="flex flex-col gap-3 p-4" data-region="activity-files">
  <div class="flex flex-wrap items-center gap-2">
    <!-- Another course, another list: the activity chosen was the last course's. -->
    <CourseSelect
      bind:courseID={
        () => courseID,
        (chosen) => {
          if (chosen !== courseID) activityID = "";
          courseID = chosen;
        }
      }
    />
    <ActivitySelect {courseID} bind:activityID />
  </div>

  {#if courseID && activityID}
    <SettingsAndFiles
      framed={{ files: "activity", activity: activityID, open: "settings.json" }}
      title="The activity's files"
    />
  {:else}
    <p class="text-sm opacity-70" data-region="activity-files-pick">
      Pick a course, then one of its activities, to open its files with its settings first. Starter files
      are files here that the settings name: drag files or folders onto the file tree to add them.
    </p>
  {/if}
</div>

<!-- TESTS, against the admin routes in memory (see `panel.harness.ts`). -->

<!--
  Picking an activity frames its files with its settings opened first, and
  beside them what the tutor is told: the default teaching (no path), then
  the activity's file, how long it all is, and what the list names that is
  not told.
-->
{#snippet opensTheActivitysFilesSettingsFirst(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      coursesList: () => h.COURSES,
      activitiesForCourse: () => [h.listed("E1", "Week 1")],
      tutorInstructionsPreview: () => h.TAUGHT,
    });
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      expect(panel.root.querySelector('[data-region="files-frame"]')).toBeNull();
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);
      await user.click(panel.combobox("Activity"));
      await user.click(panel.option("Week 1"));
      await h.sleep(10);

      const frame = panel.root.querySelector<HTMLIFrameElement>('[data-region="files-frame"]')!;
      expect(frame.getAttribute("src")).toBe("/app/embed/?files=activity&activity=E1&open=settings.json");
      expect(server.to("tutorInstructionsPreview").map(({ args }) => args.requestBody)).toEqual([
        { activity_id: "E1" },
      ]);
      expect(h.taught(panel.root)).toEqual({
        parts: ["The default teaching · 48 characters", "/activity/TUTOR.md · 28 characters"],
        characters: "76 characters in all, in 2 parts.",
        skipped: ["/course/TUTOR.md"],
      });
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}

<!--
  Refresh asks again; so does a change said from inside the frame, once the
  changes settle; and another course clears the activity, frame and all.
-->
{#snippet asksAgainAfterAChange(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      coursesList: () => ({ courses: [...h.COURSES.courses, { id: "K2", name: "Data Structures" }] }),
      activitiesForCourse: () => [h.listed("E1", "Week 1")],
      tutorInstructionsPreview: () => h.TAUGHT,
    });
    const panel = h.mounted(Panel);
    const asked = () => server.to("tutorInstructionsPreview").length;
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);
      await user.click(panel.combobox("Activity"));
      await user.click(panel.option("Week 1"));
      await h.sleep(10);
      expect(asked()).toBe(1);

      await user.click(panel.root.querySelector<HTMLElement>('[data-region="instruction-refresh"]')!);
      await h.sleep(10);
      expect(asked()).toBe(2);

      const frame = panel.root.querySelector<HTMLIFrameElement>('[data-region="files-frame"]')!;
      h.saidFrom(frame);
      await h.sleep(100);
      expect(asked()).toBe(2);
      await h.sleep(2100);
      expect(asked()).toBe(3);

      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Data Structures"));
      await h.sleep(10);
      expect(panel.root.querySelector('[data-region="files-frame"]')).toBeNull();
      expect(panel.root.querySelector('[data-region="activity-files-pick"]')).not.toBeNull();
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}

<!-- A preview the server refuses says why, in the server's words. -->
{#snippet saysWhyThePreviewFailed(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      coursesList: () => h.COURSES,
      activitiesForCourse: () => [h.listed("E1", "Week 1")],
      tutorInstructionsPreview: () => {
        throw h.refusal(403, "You may not administer this course.");
      },
    });
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);
      await user.click(panel.combobox("Activity"));
      await user.click(panel.option("Week 1"));
      await h.sleep(10);
      expect(panel.root.querySelector('[data-region="instruction-failed"]')?.textContent?.trim()).toBe(
        "You may not administer this course.",
      );
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}
