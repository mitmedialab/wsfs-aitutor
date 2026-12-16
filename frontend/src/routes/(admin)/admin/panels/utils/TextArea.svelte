<!--
  @component
  A bordered text area, for the admin panels.
-->
<script lang="ts">
  interface Props {
    /** Bindable. */
    value: string;
    placeholder?: string;
  }

  let { value = $bindable(), placeholder = "" }: Props = $props();
</script>

<textarea class="textarea textarea-bordered" {placeholder} bind:value
></textarea>
