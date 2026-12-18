<!--
  @component
  Lists the activities associated with an activity, into the History.

  **Calls** `GET /admin/activity/associations`.
  **For** platform admins, and a course's assistants and instructors for that course's activities.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import ActivitySelect from "./utils/ActivitySelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";

  let courseID: string = $state("");
  let activityID: string = $state("");
  const execute = async (add: AddHistory) => {
    const response = await request("activityAssociations", "query", {
      activityIdStr: activityID,
    });
    add(`Get Activity Associations -- ${activityID}`, response);
  };
</script>

<Executor {execute} action="Show links">
  <div class="p-2">
    <CourseSelect bind:courseID />
    <ActivitySelect {courseID} bind:activityID />
  </div>
</Executor>
