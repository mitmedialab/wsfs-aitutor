<script lang="ts">
  import { run } from "svelte/legacy";

  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import SanitizableTextArea from "./utils/SanitizableTextArea.svelte";

  let courseID: string = $state("");
  let courseEventID: string = $state("");
  let value: string = $state("");

  run(() => {
    if (courseID && courseEventID) {
      request("courseEventDescriptionGet", "query", {
        courseEventId: courseEventID,
      }).then((response) => (value = response));
    }
  });

  const execute = async (add: AddHistory) => {
    const response = await request("courseEventDescriptionPost", "body", {
      course_event_id: courseEventID,
      description: value,
    });
    add(`Set Course Event Description -- ${courseEventID}`, response);
  };
</script>

<Executor {execute}>
  <CourseSelect bind:courseID />
  <CourseEventSelect {courseID} bind:courseEventID />
  <SanitizableTextArea bind:value />
</Executor>
