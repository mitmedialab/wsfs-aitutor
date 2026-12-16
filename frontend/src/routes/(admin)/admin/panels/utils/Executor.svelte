<!--
  @component
  The frame every simple admin panel sits in: the panel's fields, then one
  button, labelled with what the panel does (`action`).

  The button calls `execute` with the History's `addHistory`, and shows a
  spinner until it settles. A rejection is shown over the panel, as the
  error's text, until the button is pressed again.
-->
<script lang="ts">
    import { getAddHistory, type AddHistory } from "../..";

    interface Props {
        /**
         * What the button does. Handed the History's `addHistory`, which is
         * `undefined` if the panel was mounted without one in its context.
         */
        execute: (addHistory: AddHistory) => Promise<any>;
        /**
         * The button's text: what pressing it does, as a verb -- "Copy",
         * "Save details". Browser scripts find the button by
         * `data-region="panel-action"`, not by this.
         */
        action: string;
        /** The panel's fields. */
        children?: import('svelte').Snippet;
    }

    let { execute, action, children }: Props = $props();

    const addHistory = getAddHistory();

    let executing = $state(false);
    let error: string | null = $state(null);

    const fire = () => {
        executing = true;
        error = null;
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
        <button class="btn btn-primary w-full" data-region="panel-action" onclick={fire}>
            {action}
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
