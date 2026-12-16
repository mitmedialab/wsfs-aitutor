<!--
  @component
  A labelled checkbox, for the admin panels.
-->
<script lang="ts">
    interface Props {
        /** Bindable. */
        checked: boolean;
        label: string;
    }

    let { checked = $bindable(), label }: Props = $props();
</script>

<div class="form-control">
    <label class="label cursor-pointer">
        <span class="label-text">{label}</span>
        <input type="checkbox" bind:checked class="checkbox" />
    </label>
</div>
