<!--
  @component
  Turns a UUID into the short encoded id the app and its URLs use, or back.

  **Calls** `GET /admin/encode` or `GET /admin/decode`.
  **For** platform admins only (`PLATFORM_ONLY` in `offered.ts`).
-->
<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";

  let value = $state("");
  let type: "encode" | "decode" = $state("encode");
</script>

<Executor
  action="Convert"
  execute={async (add) => {
    const response =
      type === "encode"
        ? await request("adminEncode", "query", { uuid: value })
        : await request("adminDecode", "query", { encoded: value });
    add(`${type} -- ${value}`, response);
  }}
>
  <div>
    <Input label="query" bind:value />
    <select bind:value={type} class="select select-bordered">
      <option value="encode">Encode</option>
      <option value="decode">Decode</option>
    </select>
  </div>
</Executor>
