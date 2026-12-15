<!--
  @component
  The frame every simple admin panel sits in: the panel's fields, then an
  Execute button.

  Execute calls `execute` with the History's `addHistory`, and shows a spinner
  until it settles. A rejection is shown over the panel, as the error's text,
  and stays there even after a later run succeeds.
-->
<script lang="ts">
    import { getAddHistory, type AddHistory } from "../..";

    interface Props {
        /**
         * What Execute does. Handed the History's `addHistory`, which is
         * `undefined` if the panel was mounted without one in its context.
         */
        execute: (addHistory: AddHistory) => Promise<any>;
        /** The panel's fields. */
        children?: import('svelte').Snippet;
    }

    let { execute, children }: Props = $props();

    const addHistory = getAddHistory();

    let executing = $state(false);
    let error: string | null = $state(null);

    const fire = () => {
        executing = true;
        execute(addHistory)
            .then(() => {
                executing = false;
            })
            .catch((e) => {
                executing = false;
                error = e;
            });
    };
</script>

<div class="w-full h-full flex flex-col">
    <div class="flex-grow flex flex-col">
        {@render children?.()}
    </div>

    <div class="w-full flex flex-col gap-2 mt-4">
        <button class="btn btn-primary w-full" onclick={fire}>
            Execute
        </button>
    </div>

    <div class="w-full h-full absolute left-0 top-0 pointer-events-none">
        {#if error}
            <div class="alert alert-error">{error}</div>
        {/if}
        {#if executing}
            <span class="loading loading-bars loading-lg w-1/2 h-1/2"></span>
        {/if}
    </div>
</div>
