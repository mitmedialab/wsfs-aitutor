<!--
  @component
  A copy of a course event: its description, settings and starter files, under
  a new name, in its own course or another (next term's, say). Workspaces,
  access blocks and associations are not copied.

  **Calls** `GET /admin/course_event/update` (to suggest the name) and
  `POST /admin/course_event/clone`.
  **For** platform admins, and course staff copying between courses they staff.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import { DateInput } from "date-picker-svelte";
  import { untrack } from "svelte";
  import type { AddHistory } from "..";
  import Checkbox from "./utils/Checkbox.svelte";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";

  let courseID: string = $state("");
  let courseEventID: string = $state("");
  let elsewhere: boolean = $state(false);
  let targetCourseID: string = $state("");
  let name: string = $state("");
  let date = $state(new Date());

  $effect(() => {
    const id = courseEventID;
    if (!id) return;
    request("courseEventUpdateGet", "query", { courseEventIdStr: id }).then(
      (details) => {
        if (untrack(() => courseEventID) === id) name = details.name;
      },
    );
  });

  $effect(() => {
    if (date) untrack(() => date.setHours(0, 0, 0, 0));
  });

  const execute = async (addHistory: AddHistory) => {
    const response = await request("courseEventClone", "body", {
      course_event_id: courseEventID,
      name,
      course_id: elsewhere ? targetCourseID : undefined,
      iso_date: date.toISOString(),
    });
    addHistory(`Clone Course Event -- ${name}`, response);
  };
</script>

<Executor {execute} action="Copy">
  <div class="flex flex-col gap-2">
    <span class="label-text">Copy</span>
    <CourseSelect bind:courseID />
    <CourseEventSelect {courseID} bind:courseEventID />
    <Checkbox label="Into another course" bind:checked={elsewhere} />
    {#if elsewhere}
      <CourseSelect bind:courseID={targetCourseID} />
    {/if}
    <Input label="Name" bind:value={name} />
    <DateInput bind:value={date} timePrecision={null} />
  </div>
</Executor>
