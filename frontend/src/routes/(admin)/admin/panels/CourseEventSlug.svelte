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
        addHistory("error", "Failed to update course event block");
      });
  };
</script>

<Executor {execute}>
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
