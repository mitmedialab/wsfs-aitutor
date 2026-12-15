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

<Executor {execute}></Executor>
