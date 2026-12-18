<script lang="ts">
  import type { Field } from "../../Field.svelte";
  import { enumLabel, enumShown, onEnumChange } from "../../defaults/common.js";
  import PlaceholderOption from "../../defaults/PlaceholderOption.svelte";
  import Label from "./Label.svelte";

  let { node, model, parent }: Field.Props<"enum"> = $props();
</script>

<Label {node} {model} item={parent === "array"}>
  <select
    value={enumShown(node, model)}
    disabled={!model.editable}
    onchange={onEnumChange(node, model)}
  >
    <PlaceholderOption />
    {#each node.options as option, i}
      <option value={String(option)}>{enumLabel(node, i)}</option>
    {/each}
  </select>
</Label>
