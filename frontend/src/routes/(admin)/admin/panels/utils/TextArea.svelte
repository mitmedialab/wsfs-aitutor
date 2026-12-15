<script lang="ts">
  interface Props {
    value: string;
    placeholder?: string;
  }

  let { value = $bindable(), placeholder = "" }: Props = $props();
</script>

<textarea class="textarea textarea-bordered" {placeholder} bind:value
></textarea>
