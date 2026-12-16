<!--
  @component
  A labelled one-line text field, for the admin panels.
-->
<script lang="ts">
    interface Props {
        label: string;
        /** Bindable. */
        value: string;
    }

    let { label, value = $bindable() }: Props = $props();
</script>

<label class="input input-bordered flex items-center gap-2">
    {label}
    <input type="text" class="grow" bind:value />
</label>
