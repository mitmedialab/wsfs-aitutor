<!--
  @component
  A `.beat` file, open: a step sequencer's grid, played as it is edited.

  A view of the file's TEXT -- the shared `Y.Text` its room holds and
  Monaco edits -- read and written through `JsonDocument` with the beat's
  format (`format.ts`). A step toggled is one element of one list changed
  in the file, so two people toggling different steps both keep theirs; a
  track's name is typed as its keystrokes, so two people typing in it
  keep both.

  Playing is each browser's own (`audio.ts`), and reads the beat as it is
  at every step: what anybody changes is heard the next time round.
-->
<script lang="ts">
  import type { EditorProps } from "../../documents/views";
  import type Self from "./BeatView.svelte";
  import type { Test } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "../../documents/open-document.harness";
  import { onDestroy } from "svelte";
  import Play from "@lucide/svelte/icons/play";
  import Square from "@lucide/svelte/icons/square";
  import Up from "@lucide/svelte/icons/arrow-up";
  import Down from "@lucide/svelte/icons/arrow-down";
  import Trash from "@lucide/svelte/icons/trash-2";
  import Plus from "@lucide/svelte/icons/plus";
  import Volume from "@lucide/svelte/icons/volume-2";
  import Muted from "@lucide/svelte/icons/volume-x";
  import { Button } from "../../components/ui/button";
  import type { Segment } from "../../json/parse";
  import { OpenDocument } from "../../documents/open-document.svelte";
  import TextProblem from "../../documents/TextProblem.svelte";
  import UndoTutor from "../../documents/UndoTutor.svelte";
  import {
    BEAT,
    DEGREES,
    LENGTHS,
    ROOTS,
    SCALE_NAMES,
    SCALES,
    SOUNDS,
    convertSteps,
    describe,
    isDrum,
    newTrack,
    noteName,
    setStep,
    type Scale,
    type Sound,
    type Track,
  } from "./format";
  import { Player } from "./audio";

  const props: EditorProps = $props();
  const view = new OpenDocument(() => props, BEAT, { name: "beat", describe, picture: () => grid });
  const { doc, fields, readonly } = view;
  const beat = $derived(view.value);

  let playhead = $state<number | undefined>(undefined);
  let playing = $state(false);
  /** The tempo while its slider is held: written when it is let go. */
  let draggedTempo = $state<number | undefined>(undefined);
  let newSound = $state<Sound>("lead");
  let grid = $state<HTMLElement>();

  const player = new Player(
    () => doc.value,
    (step) => (playhead = step),
  );

  onDestroy(() => player.destroy());

  /** A track as the text says it now, found by id: its place may have changed since the grid was drawn. */
  const live = (id: string): Track | undefined => {
    const track = doc.current.tracks.find((one) => one.id === id);
    const at = doc.placeOf("tracks", id);
    return track && at !== undefined ? { ...track, at } : undefined;
  };

  const toggle = (gridTrack: Track, step: number) => {
    const track = live(gridTrack.id);
    if (readonly || !track) return;
    setStep(doc, track.at, step, track.steps[step] ? 0 : 1);
  };

  const note = (gridTrack: Track, step: number, degree: number) => {
    const track = live(gridTrack.id);
    if (readonly || !track) return;
    setStep(doc, track.at, step, track.steps[step] === degree ? null : degree);
  };

  /** Set one field of a track, wherever it is now. */
  const setTrack = (gridTrack: Track, field: string, value: Parameters<typeof doc.set>[1]) => {
    const track = live(gridTrack.id);
    if (!readonly && track) doc.edit([{ op: "set", path: ["tracks", track.at, field], value }]);
  };

  const set = (path: Segment[], value: Parameters<typeof doc.set>[1]) => {
    if (!readonly) doc.edit([{ op: "set", path, value }]);
  };

  const changeSound = (gridTrack: Track, sound: Sound) => {
    const track = live(gridTrack.id);
    if (readonly || !track || sound === track.sound) return;
    const edits = [{ op: "set" as const, path: ["tracks", track.at, "sound"], value: sound }];
    // Across drums and melodies a step means something else: hits keep their places.
    if (isDrum(sound) !== isDrum(track.sound))
      edits.push({ op: "set" as const, path: ["tracks", track.at, "steps"], value: convertSteps(track.steps, sound) as never });
    doc.edit(edits);
  };

  const addTrack = () => {
    if (readonly) return;
    const list = doc.node(["tracks"]);
    doc.edit([{ op: "insert", path: ["tracks"], index: list?.children.length ?? 0, value: newTrack(newSound, beat.length) }]);
  };

  const move = (gridTrack: Track, by: -1 | 1) => {
    const track = live(gridTrack.id);
    if (readonly || !track) return;
    doc.edit([{ op: "move", path: ["tracks"], from: track.at, to: track.at + by }]);
  };

  const play = async () => {
    if (player.playing) {
      player.stop();
      playing = false;
    } else {
      playing = true;
      await player.start();
    }
  };

  const tempo = $derived(draggedTempo ?? beat.tempo);
  const melodic = (track: Track) => !isDrum(track.sound);
  const degrees = Array.from({ length: DEGREES }, (_, n) => DEGREES - 1 - n);
</script>

<div class="beat" data-region="beat" use:view.root>
  <TextProblem {view} noun="beat" shows="The beat shows" reveal={props.reveal} />

  <header class="head">
    <input
      class="title"
      placeholder="Untitled beat"
      readonly={readonly}
      aria-label="Title"
      data-region="beat-title"
      use:fields.edit={["title"]}
    />
    <div class="controls">
      <Button size="sm" variant={playing ? "secondary" : "default"} onclick={play} data-region="play" data-playing={playing}>
        {#if playing}<Square class="size-3.5" /> Stop{:else}<Play class="size-3.5" /> Play{/if}
      </Button>
      <label class="field" title="Beats per minute: how fast the loop goes round">
        <span>Tempo</span>
        <input
          type="range"
          min="40"
          max="220"
          value={tempo}
          disabled={readonly}
          oninput={(event) => (draggedTempo = Number(event.currentTarget.value))}
          onchange={(event) => {
            set(["tempo"], Number(event.currentTarget.value));
            draggedTempo = undefined;
          }}
          data-region="tempo"
        />
        <input
          type="number"
          class="number"
          min="40"
          max="220"
          value={tempo}
          disabled={readonly}
          onchange={(event) => {
            const value = Math.round(Number(event.currentTarget.value));
            if (Number.isFinite(value)) set(["tempo"], Math.min(220, Math.max(40, value)));
          }}
          data-region="tempo-number"
        />
        <span class="muted">bpm</span>
      </label>
      <label class="field">
        <span>Scale</span>
        <select value={beat.scale} disabled={readonly} onchange={(event) => set(["scale"], event.currentTarget.value)} data-region="scale">
          {#each Object.keys(SCALES) as scale (scale)}
            <option value={scale}>{SCALE_NAMES[scale as Scale]}</option>
          {/each}
        </select>
        <select value={beat.root} disabled={readonly} onchange={(event) => set(["root"], event.currentTarget.value)} data-region="root" aria-label="Root note">
          {#each ROOTS as one (one)}
            <option value={one}>{one}</option>
          {/each}
        </select>
      </label>
      <label class="field">
        <span>Steps</span>
        <select value={String(beat.length)} disabled={readonly} onchange={(event) => set(["length"], Number(event.currentTarget.value))} data-region="length">
          {#each LENGTHS as one (one)}
            <option value={String(one)}>{one}</option>
          {/each}
        </select>
      </label>
      <UndoTutor {view} />
    </div>
    <p class="explain">
      Each column is a sixteenth note; four make a beat. Melodic tracks can only play notes of the {SCALE_NAMES[beat.scale].toLowerCase()} scale on {beat.root},
      so any notes you pick fit together -- change the scale or root to hear the same pattern in a new mood.
    </p>
  </header>

  <div class="scroller">
    <div class="grid" bind:this={grid} style={`--steps: ${beat.length}`} data-region="beat-grid">
      {#each beat.tracks as track (track.id)}
        <section class="track" class:muted-track={track.mute} data-region="track" data-track={track.at} data-id={track.id} data-sound={track.sound}>
          <div class="label">
            <input
              class="name"
              readonly={readonly}
              aria-label="Track name"
              data-region="track-name"
              use:fields.edit={["tracks", track.id, "name"]}
            />
            <div class="row">
              <select value={track.sound} disabled={readonly} onchange={(event) => changeSound(track, event.currentTarget.value as Sound)} data-region="track-sound" aria-label="Sound">
                {#each SOUNDS as sound (sound)}
                  <option value={sound}>{sound}</option>
                {/each}
              </select>
              <input
                type="range"
                class="volume"
                min="0"
                max="1"
                step="0.05"
                value={track.volume}
                disabled={readonly}
                aria-label="Volume"
                onchange={(event) => setTrack(track, "volume", Number(event.currentTarget.value))}
                data-region="track-volume"
              />
            </div>
            <div class="row">
              <Button size="icon-xs" variant="ghost" title={track.mute ? "Unmute" : "Mute"} disabled={readonly} onclick={() => setTrack(track, "mute", !track.mute)} data-region="track-mute" data-muted={track.mute}>
                {#if track.mute}<Muted />{:else}<Volume />{/if}
              </Button>
              <Button size="icon-xs" variant="ghost" title="Move up" disabled={readonly || track.at === 0} onclick={() => move(track, -1)} data-region="track-up"><Up /></Button>
              <Button size="icon-xs" variant="ghost" title="Move down" disabled={readonly || track === beat.tracks.at(-1)} onclick={() => move(track, 1)} data-region="track-down"><Down /></Button>
              <Button size="icon-xs" variant="ghost" title="Delete this track" disabled={readonly} onclick={() => {
                  const now = live(track.id);
                  if (now) doc.edit([{ op: "remove", path: ["tracks", now.at] }]);
                }} data-region="track-delete"><Trash /></Button>
            </div>
          </div>
          {#if melodic(track)}
            <div class="roll" data-region="roll">
              {#each degrees as degree (degree)}
                <div class="steps">
                  <span class="note" class:root-note={degree % SCALES[beat.scale].length === 0}>{noteName(beat, degree)}</span>
                  {#each track.steps as step, n (n)}
                    <button
                      type="button"
                      class="cell melodic"
                      class:on={step === degree}
                      class:group={n % 4 === 0}
                      class:now={playhead === n}
                      disabled={readonly}
                      aria-label={`${track.name}, step ${n + 1}, ${noteName(beat, degree)}`}
                      onclick={() => note(track, n, degree)}
                      data-region="step"
                      data-track={track.at}
                      data-step={n}
                      data-degree={degree}
                      data-on={step === degree}
                    ></button>
                  {/each}
                </div>
              {/each}
            </div>
          {:else}
            <div class="steps">
              <span class="note"></span>
              {#each track.steps as step, n (n)}
                <button
                  type="button"
                  class="cell"
                  class:on={step === 1}
                  class:group={n % 4 === 0}
                  class:now={playhead === n}
                  disabled={readonly}
                  aria-label={`${track.name}, step ${n + 1}`}
                  onclick={() => toggle(track, n)}
                  data-region="step"
                  data-track={track.at}
                  data-step={n}
                  data-on={step === 1}
                ></button>
              {/each}
            </div>
          {/if}
        </section>
      {/each}
      {#if playhead !== undefined}
        <span class="playhead" data-region="playhead" data-step={playhead} aria-hidden="true">step {playhead + 1}</span>
      {/if}
    </div>
    {#if !readonly}
      <div class="adder">
        <select bind:value={newSound} data-region="add-track-sound" aria-label="Sound for the new track">
          {#each SOUNDS as sound (sound)}
            <option value={sound}>{sound}</option>
          {/each}
        </select>
        <Button size="xs" variant="ghost" onclick={addTrack} data-region="add-track"><Plus class="size-3" /> Track</Button>
      </div>
    {/if}
  </div>
</div>

<style>
  .beat {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    width: 100%;
  }
  .head {
    padding: 0.5rem 0.75rem 0.25rem;
    border-bottom: 1px solid var(--color-border, #e5e7eb);
  }
  .title {
    width: 100%;
    font-size: 1rem;
    font-weight: 600;
    background: transparent;
    border: none;
    outline: none;
    color: inherit;
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.875rem;
    margin-top: 0.25rem;
  }
  .field {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .field select,
  .label select {
    font-size: 0.75rem;
    background: transparent;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.25rem;
    color: inherit;
  }
  .number {
    width: 3.25rem;
    font-size: 0.75rem;
    background: transparent;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.25rem;
    padding: 0 0.25rem;
    color: inherit;
  }
  .muted {
    opacity: 0.8;
  }
  .explain {
    margin: 0.375rem 0 0;
    font-size: 0.6875rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .scroller {
    flex: 1 1 auto;
    overflow: auto;
    padding: 0.5rem 0.75rem 2rem;
  }
  .grid {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    width: max-content;
    background: var(--color-background, #fff);
    padding: 0.25rem;
  }
  .track {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.375rem;
    padding: 0.25rem 0.375rem;
    background: var(--color-card, transparent);
  }
  .track.muted-track .steps {
    opacity: 0.45;
  }
  .label {
    width: 9.5rem;
    flex-shrink: 0;
    position: sticky;
    left: 0;
    background: var(--color-card, var(--color-background, #fff));
    z-index: 1;
  }
  .name {
    width: 100%;
    font-size: 0.8125rem;
    font-weight: 500;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 0.25rem;
    padding: 0 0.25rem;
    color: inherit;
  }
  .name:focus {
    border-color: var(--color-border, #e5e7eb);
    outline: none;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }
  .volume {
    width: 4.5rem;
  }
  .roll {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .steps {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .note {
    width: 1.75rem;
    flex-shrink: 0;
    font-family: ui-monospace, monospace;
    font-size: 0.625rem;
    color: var(--color-muted-foreground, #6b7280);
    text-align: right;
    padding-right: 0.25rem;
  }
  .note.root-note {
    font-weight: 700;
  }
  .cell {
    width: 1.375rem;
    height: 1.375rem;
    border-radius: 0.25rem;
    border: 1px solid var(--color-border, #d1d5db);
    background: var(--color-muted, #f3f4f6);
    padding: 0;
    cursor: pointer;
  }
  .cell.melodic {
    height: 0.75rem;
    border-radius: 0.125rem;
  }
  .cell.group {
    margin-left: 0.375rem;
  }
  .cell.on {
    background: var(--color-primary, #2563eb);
    border-color: var(--color-primary, #2563eb);
  }
  .cell.now {
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--color-amber-500, #f59e0b) 70%, transparent);
  }
  .cell:disabled {
    cursor: default;
  }
  .playhead {
    position: absolute;
    right: 0.25rem;
    bottom: -1.25rem;
    font-size: 0.625rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .adder {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    margin-top: 0.5rem;
    font-size: 0.75rem;
  }
  .adder select {
    font-size: 0.75rem;
    background: transparent;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.25rem;
    color: inherit;
  }
</style>

<!--
  TESTS. Text that does not read leaves the beat as it last was, so what it
  shows does not change: the notice has to be told apart from that.
-->
{#snippet saysWhereItsTextIsBroken(BeatView: typeof Self, pocket: { root: HTMLElement; shown?: number }, h: typeof harness, test: Test)}
  {@const text = h.textOf({ title: "One", name: "One" })}
  <div bind:this={pocket.root}>
    <BeatView entry="entry-1" path="song.beat" {text} reveal={(offset) => (pocket.shown = offset)} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await h.frames();
    expect(h.region(pocket.root, "beat-problem")).toBe(null);
    h.insertBefore(text, '"title"', "oops ");
    await waitFor(() => expect(h.region(pocket.root, "beat-problem")?.textContent).toContain("problem on line 2"));
    h.region(pocket.root, "beat-problem")!.click();
    expect(pocket.shown).toBeGreaterThan(0);
  })}
{/snippet}
