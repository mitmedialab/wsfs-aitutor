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

<Executor {execute}>
  <div class="p-2">
    <CourseSelect bind:courseID />
    <CourseEventSelect {courseID} bind:courseEventID />
  </div>
</Executor>
