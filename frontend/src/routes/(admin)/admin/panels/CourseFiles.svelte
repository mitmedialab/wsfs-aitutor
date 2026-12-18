<!--
  @component
  A course's own files (`/course`), as the workspace shows them, in the
  panel: pick a course. Its `settings.json` opens first, as a form: its name
  and the tutor's settings across the course, which each activity's settings
  hold over (see "settings.json" in `FILESYSTEMS.md`). Beside the files, what
  the tutor is told about teaching across the course, from the course's
  files alone, asked again after the files change.

  What "Course tutor settings" did is this file now.

  **Calls** `GET /admin/course/list` and `POST /admin/tutor/instructions/preview`;
  the frame opens `GET /workspace/files?kind=course` (`/app/embed/`).
  **For** platform admins, and a course's assistants and instructors for that course.
-->
<script lang="ts">
  import CourseSelect from "./utils/CourseSelect.svelte";
  import SettingsAndFiles from "./utils/SettingsAndFiles.svelte";
  import type Self from "./CourseFiles.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./panel.harness";

  let courseID = $state("");
</script>

<div class="flex flex-col gap-3 p-4" data-region="course-files">
  <CourseSelect bind:courseID />

  {#if courseID}
    <SettingsAndFiles framed={{ files: "course", course: courseID, open: "settings.json" }} title="The course's files" />
  {:else}
    <p class="text-sm opacity-70" data-region="course-files-pick">
      Pick a course to open its files with its settings first.
    </p>
  {/if}
</div>

<!-- TESTS, against the admin routes in memory (see `panel.harness.ts`). -->

<!--
  Picking a course frames its files with its settings opened first, and
  previews what the course's own files tell the tutor: by the course, not by
  any activity.
-->
{#snippet opensTheCoursesFilesSettingsFirst(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      coursesList: () => h.COURSES,
      tutorInstructionsPreview: () => ({
        parts: [{ path: "/course/TUTOR.md", text: "Ask before you tell." }],
        characters: 20,
        skipped: [],
      }),
    });
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      expect(panel.root.querySelector('[data-region="files-frame"]')).toBeNull();
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);

      const frame = panel.root.querySelector<HTMLIFrameElement>('[data-region="files-frame"]')!;
      expect(frame.getAttribute("src")).toBe("/app/embed/?files=course&course=K1&open=settings.json");
      expect(server.to("tutorInstructionsPreview").map(({ args }) => args.requestBody)).toEqual([{ course_id: "K1" }]);
      expect(h.taught(panel.root)).toEqual({
        parts: ["/course/TUTOR.md · 20 characters"],
        characters: "20 characters in all, in 1 part.",
        skipped: [],
      });
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}
