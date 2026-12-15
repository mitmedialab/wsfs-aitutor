<!--
  @component
  Edits a course event's workspace settings (`WorkspaceConfig`, such as
  whether the tutor answers), as a form drawn from the server's schema. Press
  the form's own submit first, then Execute.

  **Calls** `GET /admin/workspace/config/schema`, `GET /admin/workspace/config`
  and `POST /admin/workspace/config`.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { request, type APIResponse } from "$lib/api";
  import type { WorkspaceConfig } from "$lib/client";
  import { type AddHistory } from "..";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import { type Schema } from "@sjsf/form";

  import Form from "./utils/form/Form.svelte";

  let courseID: string = $state("");
  let courseEventID: string = $state("");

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

  let form: WorkspaceConfig | undefined;

  const execute = async (add: AddHistory) => {
    if (!form) return add("error", "No value to update, hit submit first");
    if (!courseEventID) return add("error", "No course event selected");
    request("workspaceConfigSet", "body", {
      course_event_id: courseEventID,
      config: form,
    })
      .then((result) => {
        add("success", "Workspace config updated");
      })
      .catch((e) => {
        console.error(e);
        add("error", "Failed to update workspace config");
      });
  };
</script>

<Executor {execute}>
  {#await Promise.all( [schemaPromise, configPromise] ) then [schema, initialValue]}
    <CourseSelect bind:courseID />
    <CourseEventSelect {courseID} bind:courseEventID />
    <div class="p-1">
      <Form
        {schema}
        initialValue={initialValue ?? undefined}
        onSubmit={(value) => (form = value)}
      />
    </div>
  {/await}
</Executor>
