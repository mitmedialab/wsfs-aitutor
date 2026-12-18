<!--
  @component
  Shows and sets an activity's slug: the `activity=` in a link to its
  workspace. The server refuses a slug that is already taken, by any event.

  **Calls** `GET /admin/activity/slug` and `POST /admin/activity/slug`.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import ActivitySelect from "./utils/ActivitySelect.svelte";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Input from "./utils/Input.svelte";

  let courseID = $state("");
  let activityID = $state("");
  let value: string = $state("");

  const execute = async (addHistory: AddHistory) => {
    if (!activityID || !Boolean(value)) {
      return addHistory("error", "Invalid input");
    }

    request("activitySlugSet", "query", {
      activityId: activityID,
      slug: value,
    })
      .then((response) => {
        addHistory("success", JSON.stringify(response));
      })
      .catch((e) => {
        console.error(e);
        addHistory("error", "Failed to set the activity's slug");
      });
  };
</script>

<Executor {execute} action="Save link">
  Existing:
  {#await request( "activitySlugGet", "query", { activityId: activityID } )}
    <span class="loading loading-spinner loading-md"></span>
  {:then slug}
    {slug}
  {:catch error}
    <span class="error">{error.message}</span>
  {/await}
  <CourseSelect bind:courseID />
  <ActivitySelect {courseID} bind:activityID />
  <Input label="slug" bind:value />
</Executor>
