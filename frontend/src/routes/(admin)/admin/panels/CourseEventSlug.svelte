<!--
  @component
  Shows and sets a course event's slug: the `activity=` in a link to its
  workspace. The server refuses a slug that is already taken, by any event.

  **Calls** `GET /admin/course_event/slug` and `POST /admin/course_event/slug`.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Input from "./utils/Input.svelte";

  let courseID = $state("");
  let courseEventID = $state("");
  let value: string = $state("");

  const execute = async (addHistory: AddHistory) => {
    if (!courseEventID || !Boolean(value)) {
      return addHistory("error", "Invalid input");
    }

    request("courseEventSlugSet", "query", {
      courseEventId: courseEventID,
      slug: value,
    })
      .then((response) => {
        addHistory("success", JSON.stringify(response));
      })
      .catch((e) => {
        console.error(e);
        addHistory("error", "Failed to set the course event's slug");
      });
  };
</script>

<Executor {execute} action="Save link">
  Existing:
  {#await request( "courseEventSlugGet", "query", { courseEventId: courseEventID } )}
    <span class="loading loading-spinner loading-md"></span>
  {:then slug}
    {slug}
  {:catch error}
    <span class="error">{error.message}</span>
  {/await}
  <CourseSelect bind:courseID />
  <CourseEventSelect {courseID} bind:courseEventID />
  <Input label="slug" bind:value />
</Executor>
