<!--
  @component
  Lists the events associated with a course event, into the History.

  **Calls** `GET /admin/course_event/associations`.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";

  let courseID: string = $state("");
  let courseEventID: string = $state("");
  const execute = async (add: AddHistory) => {
    const response = await request("courseEventAssociations", "query", {
      courseEventIdStr: courseEventID,
    });
    add(`Get Course Event Associations -- ${courseEventID}`, response);
  };
</script>

<Executor {execute} action="Show links">
  <div class="p-2">
    <CourseSelect bind:courseID />
    <CourseEventSelect {courseID} bind:courseEventID />
  </div>
</Executor>
