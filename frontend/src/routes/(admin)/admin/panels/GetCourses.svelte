<!--
  @component
  Lists the courses this person may administer, into the History: every course
  for a platform admin, and the courses they staff for anybody else.

  **Calls** `GET /admin/course/list`.
  **For** platform admins and course staff.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import { getAddHistory } from "..";
  import Executor from "./utils/Executor.svelte";

  const addHistory = getAddHistory();

  const execute = async () => {
    const response = await request("coursesList");
    addHistory("Get Courses", response);
  };
</script>

<Executor {execute} action="List courses"></Executor>
