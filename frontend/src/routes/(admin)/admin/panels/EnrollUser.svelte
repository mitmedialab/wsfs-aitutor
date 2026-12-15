<script lang="ts">
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";

  let user_id = $state("");
  let course_id = $state("");

  const execute = async (add: AddHistory) => {
    const response = await request("userEnroll", "body", {
      user_id,
      course_id,
    });
    add(`Enroll User -- ${user_id} to ${course_id}`, response);
  };
</script>

<Executor {execute}>
  <div>
    <CourseSelect bind:courseID={course_id} />
    <Input bind:value={user_id} label="User ID" />
  </div>
</Executor>
