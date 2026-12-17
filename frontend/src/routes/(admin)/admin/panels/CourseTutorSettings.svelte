<!--
  @component
  Edits how the tutor behaves across a course (`TutorConfig`): whether it may
  change students' work, keeps notes, runs code of its own, which model
  answers and which thinking levels students may choose between. Each
  activity's own settings (the "Workspace settings" panel) hold over these;
  a setting left "Not set" here falls to the server's default.

  How the tutor TEACHES is not a setting: it is the course's
  `/course/TUTOR.md`, and an activity's `/activity/TUTOR.md`, written in the
  app like any other file. See `TUTOR.md` at the root of the repository.

  **Calls** `GET /admin/course/tutor-config/schema`,
  `GET /admin/course/tutor-config` and `POST /admin/course/tutor-config`.
  **For** platform admins, and a course's assistants and instructors for that course.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import type { TutorConfig } from "$lib/client";
  import { getAddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import { type Schema } from "@sjsf/form";
  import type Self from "./CourseTutorSettings.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./panel.harness";

  import Form from "./utils/form/Form.svelte";

  let courseID: string = $state("");

  const addHistory = getAddHistory();

  const schemaPromise: Promise<Schema> = request("courseTutorConfigSchema");
  const configPromise: Promise<TutorConfig | null> | undefined = $derived(
    courseID
      ? request("courseTutorConfigGet", "query", { courseId: courseID }).catch((e) => {
          console.error(e);
          return null;
        })
      : undefined,
  );

  let saving = $state(false);
  /** What the last save came to, shown under the form. */
  let notice: { ok: boolean; text: string } | undefined = $state();

  const save = async (config: TutorConfig) => {
    if (!courseID) {
      notice = { ok: false, text: "Choose a course first." };
      return;
    }
    saving = true;
    notice = undefined;
    try {
      await request("courseTutorConfigSet", "body", { course_id: courseID, config });
      addHistory?.("Course tutor settings saved", { course_id: courseID, config });
      notice = { ok: true, text: "Saved." };
    } catch (e) {
      const text = `Couldn't save: ${e instanceof Error ? e.message : String(e)}`;
      addHistory?.("Course tutor settings not saved", text);
      notice = { ok: false, text };
    } finally {
      saving = false;
    }
  };
</script>

<div class="w-full h-full flex flex-col">
  <CourseSelect bind:courseID />
  {#if courseID}
    <!-- Keyed by course, so choosing another starts the form from that one's settings. -->
    {#key courseID}
      {#await Promise.all([schemaPromise, configPromise]) then [schema, initialValue]}
        <div class="p-1">
          <Form
            {schema}
            initialValue={initialValue ?? undefined}
            submit="Save settings"
            onSubmit={(value) => void save(value as TutorConfig)}
          />
        </div>
      {/await}
    {/key}
  {/if}
  {#if saving}
    <span class="loading loading-dots" data-region="saving"></span>
  {/if}
  {#if notice}
    <div class="alert {notice.ok ? 'alert-success' : 'alert-error'}" data-region="saved" data-ok={notice.ok}>
      {notice.text}
    </div>
  {/if}
</div>

<!-- TESTS, against the admin routes in memory (see `panel.harness.ts`). -->

<!--
  One press saves: once a course is chosen, the form starts from what the
  server has for it, and its own button sends the settings as the form holds
  them, and the panel says it saved.
-->
{#snippet savesForTheCourseChosen(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      courseTutorConfigSchema: () => ({
        type: "object",
        properties: {
          changes: {
            title: "Changes to the student's work",
            oneOf: [
              { type: "null", enum: [null], title: "Not set" },
              { type: "string", enum: ["never"], title: "Never" },
              { type: "string", enum: ["offer"], title: "Offer each change" },
            ],
            default: null,
          },
        },
      }),
      coursesList: () => h.COURSES,
      courseTutorConfigGet: () => ({ changes: "offer" }),
      courseTutorConfigSet: ({ requestBody }: { requestBody: { config: unknown } }) => requestBody.config,
    });
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      expect(panel.root.textContent).not.toContain("Save settings");
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(50);
      expect(server.to("courseTutorConfigGet").map(({ args }) => args)).toEqual([{ courseId: "K1" }]);
      await user.click(panel.button("Save settings"));
      await h.sleep(50);

      expect(server.to("courseTutorConfigSet").map(({ args }) => args.requestBody)).toEqual([
        { course_id: "K1", config: { changes: "offer" } },
      ]);
      expect(panel.root.querySelector('[data-region="saved"]')?.textContent?.trim()).toBe("Saved.");
      expect(panel.history.map(({ title }) => title)).toEqual(["Course tutor settings saved"]);
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}

<!-- A refused save says so, with the server's reason, where the form is. -->
{#snippet saysWhenItCouldNotSave(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      courseTutorConfigSchema: () => ({ type: "object", properties: { notes: { type: ["boolean", "null"], title: "Notes" } } }),
      coursesList: () => h.COURSES,
      courseTutorConfigGet: () => ({ notes: false }),
      courseTutorConfigSet: () => {
        throw h.refusal(422, "The tutor does not answer with gpt-0.");
      },
    });
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(50);
      await user.click(panel.button("Save settings"));
      await h.sleep(50);

      const savedNote = panel.root.querySelector('[data-region="saved"]');
      expect(savedNote?.getAttribute("data-ok")).toBe("false");
      expect(savedNote?.textContent).toContain("Couldn't save");
      expect(savedNote?.textContent).toContain("The tutor does not answer with gpt-0.");
      expect(panel.history.map(({ title }) => title)).toEqual(["Course tutor settings not saved"]);
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}
