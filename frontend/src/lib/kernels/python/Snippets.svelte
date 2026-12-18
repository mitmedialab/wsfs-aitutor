<script lang="ts" module>
  import { type Output, accessor, is } from "./output";
  import { NAME } from "$lib/name";

  /**
   * The chunk as its own line, with the newline that ended it taken off.
   *
   * A chunk is drawn in a block element, and a block already ends its line --
   * so a trailing newline left in the text would draw a second, empty one
   * under every line of stderr. Stdout arrives here already split (the kernel
   * hands over a line at a time, newline removed), so this only ever has work
   * to do for the batched streams. ONE newline, never a run of them: two
   * newlines at the end of a chunk mean a genuine blank line, and that blank
   * line is the program's, not ours to swallow.
   */
  const oneLine = (text: string) =>
    text.endsWith("\n") ? text.slice(0, -1) : text;

  /**
   * Just putting HTML with script tags on the DOM will not get them evaluated.
   * Using this hack we execute them anyway.
   * @param element
   */
  const evalScriptTagsHack = (element: Element) =>
    element
      .querySelectorAll('script[type|="text/javascript"]')
      .forEach(function (e) {
        if (e.textContent !== null) eval(e.textContent);
      });

  export const output = {
    unknownOutput,
    stream,
    displayData,
    executeResult,
    errorResult,
    any,
  };
</script>

{#snippet unknownOutput(identifier: string | Output.Any, detail: string)}
  <div>
    Unrecognized {typeof identifier === "string"
      ? identifier
      : identifier.output_type} ({detail}). Please contact the {NAME}
    maintainers and/or your professor.
  </div>
{/snippet}

{#snippet stream(output: Output.Stream)}
  {@const access = accessor(output)}
  {@const text = access.out ?? access.err}

  {#if Array.isArray(text)}
    {#each text as chunk}
      {@render row(chunk)}
    {/each}
  {:else if typeof text === "string"}
    {@render row(text)}
  {:else}
    {@render unknownOutput("stream", JSON.stringify(typeof text))}
  {/if}

  <!--
    PRE-WRAP, NOT PRE-LINE. `pre-line` keeps newlines but collapses every run
    of spaces and tabs into one, so `print("U     U")` reaches the screen as
    "U U" -- indentation, columns and ASCII art all quietly flattened. Wrap,
    rather than plain `pre`, so a long line still folds into a narrow panel.

    The minimum height is what makes `print()` visible: a blank line arrives
    as the empty string, and an empty block is zero pixels tall unless it is
    told to stand a line high.
  -->
  {#snippet row(text: string)}
    <div style="white-space: pre-wrap; min-height: 1lh">{oneLine(text)}</div>
  {/snippet}
{/snippet}

{#snippet displayData(output: Output.DisplayData)}
  {@const access = accessor(output)}
  {#if access.image}
    <img src={access.image} alt="display output" />
  {:else}
    {@render unknownOutput(output, JSON.stringify(Object.keys(output.data)))}
  {/if}
{/snippet}

{#snippet executeResult(output: Output.ExecuteResult)}
  {@const access = accessor(output)}
  {#if access.html}
    <div {@attach evalScriptTagsHack}>
      {@html access.html}
    </div>
  {:else if access.plain}
    <div style="white-space: pre-wrap; min-height: 1lh">
      {oneLine(access.plain)}
    </div>
  {:else}
    {@render unknownOutput(output, JSON.stringify(Object.keys(output.data)))}
  {/if}
{/snippet}

{#snippet errorResult(output: Output.Error)}
  <strong>{output.ename}: {output.evalue}</strong>
  <!--
    Written tight, with no newline or indent between the tag and the text:
    Svelte preserves whitespace inside `<pre>` exactly as it is typed, so the
    template's own indentation used to be prepended to every traceback line
    and a blank line dropped between each pair of them -- which puts the `^^^`
    markers under the wrong characters, the one place they have a job to do.
  -->
  <pre style="white-space: pre-wrap">{output.traceback.join("\n")}</pre>
{/snippet}

{#snippet any(output: Output.Any)}
  {#if is(output, "stream")}
    {@render stream(output)}
  {:else if is(output, "display_data")}
    {@render displayData(output)}
  {:else if is(output, "execute_result")}
    {@render executeResult(output)}
  {:else if is(output, "error")}
    {@render errorResult(output)}
  {:else}
    {@render unknownOutput("output_type", output.output_type)}
  {/if}
{/snippet}
