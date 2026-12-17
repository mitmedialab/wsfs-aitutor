<!--
  @component
  Edits a course event's workspace settings (`WorkspaceConfig`, such as
  whether the tutor answers), as a form drawn from the server's schema. The
  form's own button saves them, once they are valid, and says whether it did.

  **Calls** `GET /admin/workspace/config/schema`, `GET /admin/workspace/config`
  and `POST /admin/workspace/config`.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import type { WorkspaceConfig } from "$lib/client";
  import { getAddHistory } from "..";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import { type Schema } from "@sjsf/form";
  import type Self from "./UpdateWorkspaceConfig.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./panel.harness";

  import Form from "./utils/form/Form.svelte";

  let courseID: string = $state("");
  let courseEventID: string = $state("");

  const addHistory = getAddHistory();

  const schemaPromise: Promise<Schema> = request("workspaceConfigSchema");
  const configPromise: Promise<WorkspaceConfig | null> | undefined = $derived(
    courseEventID
      ? request("workspaceConfigGet", "query", {
          courseEventId: courseEventID,
        }).catch((e) => {
          console.error(e);
          return null;
        })
      : undefined
  );

  let saving = $state(false);
  /** What the last save came to, shown under the form. */
  let notice: { ok: boolean; text: string } | undefined = $state();

  const save = async (config: WorkspaceConfig) => {
    if (!courseEventID) {
      notice = { ok: false, text: "Choose an activity first." };
      return;
    }
    saving = true;
    notice = undefined;
    try {
      await request("workspaceConfigSet", "body", { course_event_id: courseEventID, config });
      addHistory?.("Workspace settings saved", { course_event_id: courseEventID, config });
      notice = { ok: true, text: "Saved." };
    } catch (e) {
      const text = `Couldn't save: ${e instanceof Error ? e.message : String(e)}`;
      addHistory?.("Workspace settings not saved", text);
      notice = { ok: false, text };
    } finally {
      saving = false;
    }
  };
</script>

<div class="w-full h-full flex flex-col">
  {#await Promise.all( [schemaPromise, configPromise] ) then [schema, initialValue]}
    <CourseSelect bind:courseID />
    <CourseEventSelect {courseID} bind:courseEventID />
    <div class="p-1">
      <Form
        {schema}
        initialValue={initialValue ?? undefined}
        submit="Save settings"
        onSubmit={(value) => void save(value as WorkspaceConfig)}
      />
    </div>
    {#if saving}
      <span class="loading loading-dots" data-region="saving"></span>
    {/if}
    {#if notice}
      <div class="alert {notice.ok ? 'alert-success' : 'alert-error'}" data-region="saved" data-ok={notice.ok}>
        {notice.text}
      </div>
    {/if}
  {/await}
</div>

<!-- TESTS, against the admin routes in memory (see `panel.harness.ts`). -->

<!--
  One press saves: the form's own button, once an activity is chosen, sends
  the settings as the form holds them -- starting from what the server has --
  and the panel says it saved.
-->
{#snippet savesWithItsOwnButton(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({
      workspaceConfigSchema: () => ({ type: "object", properties: { tutor: { type: "boolean", title: "Tutor" } } }),
      coursesList: () => h.COURSES,
      courseEventsForCourse: () => [{ id: "E1", name: "Week 1" }],
      workspaceConfigGet: () => ({ tutor: true }),
      workspaceConfigSet: () => ({}),
    });
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);
      await user.click(panel.combobox("Course event"));
      await user.click(panel.option("Week 1"));
      await h.sleep(50);
      await user.click(panel.button("Save settings"));
      await h.sleep(50);

      expect(server.to("workspaceConfigSet").map(({ args }) => args.requestBody)).toEqual([
        { course_event_id: "E1", config: { tutor: true } },
      ]);
      expect(panel.root.querySelector('[data-region="saved"]')?.textContent?.trim()).toBe("Saved.");
      expect(panel.history.map(({ title }) => title)).toEqual(["Workspace settings saved"]);
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}

<!--
  A setting's description is shown beside it: the guest-link switch says who
  a guest link lets in, which is the one thing an admin must know before
  turning it on.
-->
{#snippet showsWhatASettingDoes(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user, note }) => {
    const server = h.serve({
      workspaceConfigSchema: () => ({
        type: "object",
        properties: {
          guest_links: {
            type: "boolean",
            title: "Guest links",
            default: false,
            description: "Anyone holding the link gets in, even if they are blocked.",
          },
        },
      }),
      coursesList: () => h.COURSES,
      courseEventsForCourse: () => [{ id: "E1", name: "Week 1" }],
      workspaceConfigGet: () => ({ guest_links: false }),
    });
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);
      await user.click(panel.combobox("Course event"));
      await user.click(panel.option("Week 1"));
      await h.sleep(50);
      const text = panel.root.textContent ?? "";
      note(text.replace(/\s+/g, " ").trim());
      expect(text).toContain("Guest links");
      expect(text).toContain("Anyone holding the link gets in, even if they are blocked.");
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
      workspaceConfigSchema: () => ({ type: "object", properties: { tutor: { type: "boolean", title: "Tutor" } } }),
      coursesList: () => h.COURSES,
      courseEventsForCourse: () => [{ id: "E1", name: "Week 1" }],
      workspaceConfigGet: () => ({ tutor: false }),
      workspaceConfigSet: () => {
        throw h.refusal(403, "Not yours");
      },
    });
    const panel = h.mounted(Panel);
    try {
      await h.sleep(10);
      await user.click(panel.combobox("Course"));
      await user.click(panel.option("Intro to Programming"));
      await h.sleep(10);
      await user.click(panel.combobox("Course event"));
      await user.click(panel.option("Week 1"));
      await h.sleep(50);
      await user.click(panel.button("Save settings"));
      await h.sleep(50);

      const savedNote = panel.root.querySelector('[data-region="saved"]');
      expect(savedNote?.getAttribute("data-ok")).toBe("false");
      expect(savedNote?.textContent).toContain("Couldn't save");
      expect(savedNote?.textContent).toContain("Not yours");
    } finally {
      panel.done();
      server.restore();
    }
  })}
{/snippet}
