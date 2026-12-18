<!--
  @component
  A `.molecule` file, open: a molecular model kit on a canvas.

  Pick an element and click to place an atom; drag out of an atom to bond
  it to another (or to a new atom where you let go); click a bond to make
  it double, triple, single again. Beside it, what chemistry says about
  what is built: the formula, the molar mass, the molecule's name once it
  is right, and every atom whose bonds do not add up -- said as a teacher
  would ("this carbon has 5 bonds; carbon makes 4"). The Lewis view draws
  the lone pairs and formal charges those same counts give.

  A view of the file's TEXT (the shared `Y.Text` its room holds and Monaco
  edits), read and written through `JsonDocument` with the molecule's
  format, every gesture one edit (`actions.ts`). Bonds that a group's
  concurrent edits leave pointing at nothing are tidied out of the file
  once it is quiet (`tidy.ts`).
-->
<script lang="ts">
  import type { EditorProps } from "../../documents/views";
  import { onDestroy, onMount, untrack } from "svelte";
  import Undo from "@lucide/svelte/icons/undo-2";
  import Alert from "@lucide/svelte/icons/triangle-alert";
  import Sparkles from "@lucide/svelte/icons/sparkles";
  import Trash from "@lucide/svelte/icons/trash-2";
  import Check from "@lucide/svelte/icons/check";
  import { Button } from "../../components/ui/button";
  import { holdFocus } from "../../documents/focus";
  import { characterEdit } from "../../json/compile";
  import { JsonDocument } from "../../json/document";
  import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../../documents/registry.svelte";
  import {
    ELEMENTS,
    bondAngles,
    bondCounts,
    electrons,
    formulaParts,
    charge as netCharge,
    molarMass,
    openAngles,
    pieces,
    problems as chemistryProblems,
    recognize,
    formatCharge,
  } from "./chemistry";
  import { HEIGHT, MOLECULE, WIDTH, current, describe, type Atom, type Molecule } from "./format";
  import { bondAtoms, changeCharge, cycleBond, fillHydrogens, moveAtom, placeAtom, removeAtom, setElement, unbond } from "./actions";
  import { Tidier } from "./tidy";

  /** What every document editor is given: see `EditorProps`. */
  type Props = EditorProps;

  let { entry, path, text, readonly = false, reportWrite, reveal }: Props = $props();

  // Once: the panel mounts a new view for a new room (`{#key}`), and readonly does not change under one.
  const doc = new JsonDocument(untrack(() => text), MOLECULE, {
    readonly: untrack(() => readonly),
    onWrite: () => reportWrite?.(),
    schedule: (callback) => requestAnimationFrame(callback),
  });
  const tidier = new Tidier(doc, { onWrite: () => reportWrite?.() });

  let molecule = $state.raw<Molecule>(doc.value);
  let textProblems = $state.raw(doc.problems);
  let canUndoTutor = $state(doc.canUndoTutor);
  let root = $state<HTMLElement>();
  let svg = $state<SVGSVGElement>();

  /** The palette's element: what a click on the canvas places. */
  let element = $state("C");
  let tool = $state<"build" | "move" | "erase">("build");
  let lewis = $state(true);
  let selectedId = $state<string | undefined>(undefined);

  /** A gesture under way: an atom being dragged, or a bond being drawn out of one. */
  type Gesture =
    | { kind: "move"; id: string; x: number; y: number; hasMoved: boolean }
    | { kind: "bond"; from: string; x: number; y: number; startX: number; startY: number }
    | { kind: "place"; x: number; y: number };
  let gesture = $state<Gesture | undefined>(undefined);

  // ── text fields, kept in step with the text (as the beat's and the deck's are) ──
  const fields = new Map<string, { node: HTMLInputElement | HTMLTextAreaElement; value: (now: Molecule) => string }>();
  const sync = (node: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    if (node.value === value) return;
    const change = characterEdit(0, node.value, value);
    const moveCaret = (at: number) =>
      at <= change.offset ? at : at >= change.offset + change.length ? at + change.content.length - change.length : change.offset + change.content.length;
    const focused = document.activeElement === node;
    const [start, stop] = [node.selectionStart ?? 0, node.selectionEnd ?? 0];
    node.value = value;
    if (focused) node.setSelectionRange(moveCaret(start), moveCaret(stop));
  };
  const syncFields = () => {
    if (fields.size === 0) return;
    const now = current(doc);
    for (const { node, value } of fields.values()) sync(node, value(now));
  };
  const observer = () => syncFields();
  untrack(() => text).observe(observer);

  const unsubscribe = doc.subscribe(() => {
    molecule = doc.value;
    textProblems = doc.problems;
    canUndoTutor = doc.canUndoTutor;
    if (selectedId && !doc.value.atoms.some((atom) => atom.id === selectedId)) selectedId = undefined;
    syncFields();
  });

  /** The name or the notes, typed as their keystrokes. */
  const textField = (node: HTMLInputElement | HTMLTextAreaElement, key: "name" | "notes") => {
    node.dataset.focusKey = key;
    node.value = current(doc)[key];
    fields.set(key, { node, value: (now) => now[key] });
    const input = () => {
      if (!doc.type([key], node.value).ok) sync(node, current(doc)[key]);
    };
    node.addEventListener("input", input);
    return {
      destroy() {
        node.removeEventListener("input", input);
        fields.delete(key);
      },
    };
  };

  let handle: DocumentHandle | undefined;
  onMount(() => (root ? holdFocus(root) : undefined));
  onMount(() => {
    if (!readonly && text.toString().trim() === "") doc.begin();
    molecule = doc.value;
    handle = readThenEdit({
      entry,
      path,
      format: "molecule",
      text: () => text.toString(),
      describe: () => describe(doc.value),
      picture: () => pictureOf(root),
      edit: (edits, lastRead) => doc.edit(edits, "tutor", lastRead),
    });
    documents.register(handle);
  });
  onDestroy(() => {
    text.unobserve(observer);
    if (handle) documents.unregister(entry, handle);
    unsubscribe();
    tidier.destroy();
    doc.destroy();
  });

  // ── chemistry of what is built ──
  const counts = $derived(bondCounts(molecule));
  const wrong = $derived(chemistryProblems(molecule));
  const wrongBy = $derived(new Map(wrong.map((one) => [one.atom, one])));
  const name = $derived(recognize(molecule));
  const parts = $derived(formulaParts(molecule));
  const total = $derived(netCharge(molecule));
  const groups = $derived(pieces(molecule).length);
  const byId = $derived(new Map(molecule.atoms.map((atom) => [atom.id, atom])));
  const madeByTutor = $derived(molecule.atoms.some((atom) => atom.by === "tutor") || molecule.bonds.some((bond) => bond.by === "tutor"));

  /** Where an atom is drawn: where it is being dragged to, while it is. */
  const spot = (atom: Atom) => (gesture?.kind === "move" && gesture.id === atom.id ? { x: gesture.x, y: gesture.y } : { x: atom.x, y: atom.y });
  const radius = (element: string) => (element === "H" ? 11 : 16);

  /** The canvas, grown to take in any atom placed outside it (the tutor's, say). */
  const view = $derived.by(() => {
    let [x0, y0, x1, y1] = [0, 0, WIDTH, HEIGHT];
    for (const atom of molecule.atoms) {
      x0 = Math.min(x0, atom.x - 30);
      y0 = Math.min(y0, atom.y - 30);
      x1 = Math.max(x1, atom.x + 30);
      y1 = Math.max(y1, atom.y + 30);
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  });

  /** A pointer's place on the canvas, in the molecule's units. */
  const point = (event: PointerEvent) => {
    const matrix = svg?.getScreenCTM();
    if (!svg || !matrix) return { x: 0, y: 0 };
    const at = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    return { x: at.x, y: at.y };
  };

  const atomAt = (x: number, y: number, except?: string) =>
    molecule.atoms.find((atom) => atom.id !== except && Math.hypot(atom.x - x, atom.y - y) <= radius(atom.element) + 6);

  // ── gestures ──
  const downOnAtom = (event: PointerEvent, atom: Atom) => {
    if (readonly || event.button !== 0) return;
    event.stopPropagation();
    svg?.setPointerCapture(event.pointerId);
    const at = point(event);
    if (tool === "erase") {
      removeAtom(doc, atom.id);
      return;
    }
    if (tool === "move" || event.shiftKey) gesture = { kind: "move", id: atom.id, x: atom.x, y: atom.y, hasMoved: false };
    else gesture = { kind: "bond", from: atom.id, x: at.x, y: at.y, startX: at.x, startY: at.y };
  };

  const downOnBond = (event: PointerEvent, id: string) => {
    if (readonly || event.button !== 0) return;
    event.stopPropagation();
    if (tool === "erase") unbond(doc, id);
    else cycleBond(doc, id);
  };

  const downOnCanvas = (event: PointerEvent) => {
    if (event.button !== 0) return;
    selectedId = undefined;
    if (readonly || tool !== "build") return;
    svg?.setPointerCapture(event.pointerId);
    const at = point(event);
    gesture = { kind: "place", x: at.x, y: at.y };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!gesture) return;
    const at = point(event);
    if (gesture.kind === "move") gesture = { ...gesture, x: at.x, y: at.y, hasMoved: true };
    else if (gesture.kind === "bond") gesture = { ...gesture, x: at.x, y: at.y };
  };

  const up = (event: PointerEvent) => {
    const active = gesture;
    gesture = undefined;
    if (!active) return;
    const at = point(event);
    if (active.kind === "move") {
      if (active.hasMoved) moveAtom(doc, active.id, at.x, at.y);
      else selectedId = active.id;
    } else if (active.kind === "bond") {
      const target = atomAt(at.x, at.y, active.from);
      if (target) bondAtoms(doc, active.from, target.id);
      else if (Math.hypot(at.x - active.startX, at.y - active.startY) > 22) placeAtom(doc, element, at.x, at.y, { bondTo: active.from });
      else selectedId = active.from;
    } else if (active.kind === "place") {
      const placement = placeAtom(doc, element, at.x, at.y);
      if (placement.ok) selectedId = placement.id;
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (readonly || !selectedId) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      removeAtom(doc, selectedId);
      selectedId = undefined;
      event.preventDefault();
    }
  };

  const selectedAtom = $derived(selectedId ? byId.get(selectedId) : undefined);

  /** Two short lines either side of a bond's line, or three, for a double or a triple. */
  const lines = (a: { x: number; y: number }, b: { x: number; y: number }, order: number) => {
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const [nx, ny] = [-(b.y - a.y) / length, (b.x - a.x) / length];
    const offsets = order === 1 ? [0] : order === 2 ? [-3.5, 3.5] : [-5.5, 0, 5.5];
    return offsets.map((off) => ({ x1: a.x + nx * off, y1: a.y + ny * off, x2: b.x + nx * off, y2: b.y + ny * off }));
  };

  /** Where an atom's lone pairs (and an unpaired electron) are drawn: in the widest gaps between its bonds. */
  const dots = (atom: Atom) => {
    const count = electrons(atom.element, counts.get(atom.id) ?? 0, atom.charge);
    const slots = count.lonePairs + (count.unpaired ? 1 : 0);
    if (!lewis || slots === 0) return [];
    const where = spot(atom);
    const r = radius(atom.element) + 6;
    return openAngles(bondAngles(molecule, atom.id), slots).flatMap((angle, n) => {
      const radians = (angle * Math.PI) / 180;
      const [cx, cy] = [where.x + Math.cos(radians) * r, where.y + Math.sin(radians) * r];
      const [px, py] = [-Math.sin(radians) * 3, Math.cos(radians) * 3];
      return n < count.lonePairs
        ? [
            { x: cx + px, y: cy + py },
            { x: cx - px, y: cy - py },
          ]
        : [{ x: cx, y: cy }];
    });
  };

  const PALETTE = ["H", "C", "N", "O", "F", "Cl", "Br", "I", "S", "P", "B", "Si", "Na"];
</script>

<!-- Only noting which document was touched last, for the tutor: not an interaction of its own. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="molecule" data-region="molecule" bind:this={root} onpointerdown={() => documents.markActive(entry)} onfocusin={() => documents.markActive(entry)}>
  {#if textProblems.length > 0}
    <button type="button" class="notice" data-region="molecule-problem" title="Show it in the text" onclick={() => textProblems[0] && reveal?.(textProblems[0].offset)}>
      <Alert class="size-3.5 shrink-0" />
      <span>The file's text has a problem on line {textProblems[0].line}: {textProblems[0].message}. The molecule shows how it last read.</span>
    </button>
  {/if}

  <div class="head">
    <input class="title" placeholder="Name this molecule" disabled={readonly} use:textField={"name"} data-region="molecule-name" aria-label="Name" />
    {#if canUndoTutor}
      <Button size="xs" variant="outline" onclick={() => doc.undoTutor()} data-region="undo-tutor" title="Take back the tutor's last change, and only that">
        <Undo class="size-3" /> Undo the tutor's change
      </Button>
    {/if}
  </div>

  <div class="body">
    <div class="kit">
      {#if !readonly}
        <div class="toolbar" role="toolbar" aria-label="Tools">
          <div class="tools">
            {#each [["build", "Build", "Click to place an atom; drag out of an atom to bond it"], ["move", "Move", "Drag atoms (or Shift-drag while building)"], ["erase", "Erase", "Click an atom or a bond to remove it"]] as [value, label, hint] (value)}
              <button type="button" class="tool" class:on={tool === value} title={hint} onclick={() => (tool = value as typeof tool)} data-region={`tool-${value}`} aria-pressed={tool === value}>{label}</button>
            {/each}
          </div>
          <div class="palette" data-region="palette">
            {#each PALETTE as symbol (symbol)}
              <button
                type="button"
                class="element"
                class:on={element === symbol}
                style={`--fill: ${ELEMENTS[symbol].color}; --ink: ${ELEMENTS[symbol].ink}`}
                title={ELEMENTS[symbol].name}
                onclick={() => {
                  element = symbol;
                  tool = "build";
                }}
                data-region="palette-element"
                data-element={symbol}
              >
                {symbol}
              </button>
            {/each}
          </div>
          <label class="lewis"><input type="checkbox" bind:checked={lewis} data-region="lewis-toggle" /> Lewis view</label>
          <Button size="xs" variant="ghost" onclick={() => fillHydrogens(doc)} data-region="fill-hydrogens" title="Add hydrogens to every atom that wants more bonds">+ H</Button>
        </div>
      {/if}

      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <svg
        bind:this={svg}
        class="canvas"
        class:erasing={tool === "erase"}
        viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
        preserveAspectRatio="xMidYMid meet"
        tabindex="0"
        role="application"
        aria-label="Molecule canvas"
        onpointerdown={downOnCanvas}
        onpointermove={onPointerMove}
        onpointerup={up}
        onpointercancel={() => (gesture = undefined)}
        onkeydown={onKeyDown}
        data-region="molecule-canvas"
      >
        {#each molecule.bonds as bond (bond.id)}
          {@const a = byId.get(bond.a)}
          {@const b = byId.get(bond.b)}
          {#if a && b}
            <g class="bond" class:tutor={bond.by === "tutor"} data-region="bond" data-id={bond.id} data-order={bond.order} onpointerdown={(event) => downOnBond(event, bond.id)}>
              {#each lines(spot(a), spot(b), bond.order) as line, n (n)}
                <line {...line} class="stick" />
              {/each}
              <line x1={spot(a).x} y1={spot(a).y} x2={spot(b).x} y2={spot(b).y} class="hit" />
            </g>
          {/if}
        {/each}
        {#if gesture?.kind === "bond"}
          {@const from = byId.get(gesture.from)}
          {#if from}<line x1={from.x} y1={from.y} x2={gesture.x} y2={gesture.y} class="drawing" />{/if}
        {/if}
        {#each molecule.atoms as atom (atom.id)}
          {@const at = spot(atom)}
          {@const elementInfo = ELEMENTS[atom.element]}
          {@const problem = wrongBy.get(atom.id)}
          <g
            class="atom"
            class:selected={selectedId === atom.id}
            data-region="atom"
            data-id={atom.id}
            data-element={atom.element}
            data-problem={problem?.state ?? ""}
            onpointerdown={(event) => downOnAtom(event, atom)}
          >
            <title>{problem ? problem.message : `${elementInfo.name}${atom.charge ? `, charge ${formatCharge(atom.charge)}` : ""}`}</title>
            {#if problem}<circle cx={at.x} cy={at.y} r={radius(atom.element) + 5} class="wrong" />{/if}
            {#if atom.by === "tutor"}<circle cx={at.x} cy={at.y} r={radius(atom.element) + 3} class="tutor-ring" data-region="tutor-badge" />{/if}
            <circle cx={at.x} cy={at.y} r={radius(atom.element)} fill={elementInfo.color} class="ball" />
            <text x={at.x} y={at.y} fill={elementInfo.ink} class="symbol">{atom.element}</text>
            {#if atom.charge}
              <text x={at.x + radius(atom.element) + 2} y={at.y - radius(atom.element) + 2} class="charge">{formatCharge(atom.charge)}</text>
            {/if}
          </g>
          {#each dots(atom) as dot, n (n)}
            <circle cx={dot.x} cy={dot.y} r="1.8" class="electron" />
          {/each}
        {/each}
      </svg>
    </div>

    <aside class="facts" data-region="molecule-facts">
      <div class="formula" data-region="formula" data-formula={parts.map(({ symbol, count }) => `${symbol}${count === 1 ? "" : count}`).join("") + (total ? formatCharge(total) : "")}>
        {#if parts.length === 0}
          <span class="muted">No atoms yet</span>
        {:else}
          {#each parts as { symbol, count } (symbol)}{symbol}{#if count > 1}<sub>{count}</sub>{/if}{/each}{#if total}<sup>{formatCharge(total)}</sup>{/if}
        {/if}
      </div>
      <div class="muted" data-region="molar-mass">{molarMass(molecule)} g/mol · {molecule.atoms.length} atoms{groups > 1 ? ` · ${groups} separate pieces` : ""}</div>
      {#if name}
        <div class="named" data-region="recognized"><Check class="size-3.5" /> This is {name}</div>
      {/if}
      {#if wrong.length > 0}
        <ul class="wrongs" data-region="valence-problems">
          {#each wrong as one (one.atom)}
            <li>
              <button type="button" onclick={() => (selectedId = one.atom)} data-region="valence-problem" data-atom={one.atom}>
                <span class="tag" style={`--fill: ${ELEMENTS[one.element].color}; --ink: ${ELEMENTS[one.element].ink}`}>{one.element}</span>
                {one.message}
              </button>
            </li>
          {/each}
        </ul>
      {:else if molecule.atoms.length > 0}
        <div class="ok" data-region="valence-ok">Every atom's bonds add up.</div>
      {/if}

      {#if selectedAtom && !readonly}
        {@const count = electrons(selectedAtom.element, counts.get(selectedAtom.id) ?? 0, selectedAtom.charge)}
        <section class="chosen" data-region="selected-atom" data-id={selectedAtom.id}>
          <div class="row">
            <strong>{ELEMENTS[selectedAtom.element].name}</strong>
            <span class="muted">{count.bonds} of {count.usualBonds} bonds · {count.lonePairs} lone pair{count.lonePairs === 1 ? "" : "s"}</span>
          </div>
          <div class="row">
            <span class="muted">Charge</span>
            <Button size="icon-xs" variant="outline" onclick={() => changeCharge(doc, selectedAtom.id, -1)} data-region="charge-down" title="One more electron">−</Button>
            <span data-region="charge">{selectedAtom.charge === 0 ? "0" : formatCharge(selectedAtom.charge)}</span>
            <Button size="icon-xs" variant="outline" onclick={() => changeCharge(doc, selectedAtom.id, 1)} data-region="charge-up" title="One fewer electron">+</Button>
            <span class="grow"></span>
            <Button size="icon-xs" variant="ghost" onclick={() => removeAtom(doc, selectedAtom.id)} data-region="atom-delete" title="Remove this atom and its bonds"><Trash /></Button>
          </div>
          <div class="row wrap">
            <span class="muted">Make it</span>
            {#each PALETTE.filter((one) => one !== selectedAtom.element) as symbol (symbol)}
              <button type="button" class="tag" style={`--fill: ${ELEMENTS[symbol].color}; --ink: ${ELEMENTS[symbol].ink}`} onclick={() => setElement(doc, selectedAtom.id, symbol)} data-region="change-element" data-element={symbol}>{symbol}</button>
            {/each}
          </div>
        </section>
      {/if}

      {#if madeByTutor}
        <div class="muted legend"><Sparkles class="size-3" /> Dashed rings: added by the tutor</div>
      {/if}

      <textarea class="notes" placeholder="Notes -- what is this molecule, what did you notice?" rows="3" disabled={readonly} use:textField={"notes"} data-region="molecule-notes" aria-label="Notes"></textarea>
      <p class="hint muted">
        Drag from one atom to another to bond them -- or into empty space for a new atom. Click a bond for double or triple. Shift-drag moves an atom; Delete removes the selectedId one.
      </p>
    </aside>
  </div>
</div>

<style>
  .molecule {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    width: 100%;
  }
  .notice {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
    width: 100%;
    padding: 0.375rem 0.75rem;
    border-bottom: 1px solid var(--color-border, #e5e7eb);
    background: #fffbeb;
    color: #92400e;
    font-size: 0.75rem;
    text-align: left;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem 0.25rem;
    border-bottom: 1px solid var(--color-border, #e5e7eb);
  }
  .title {
    flex: 1;
    font-size: 1rem;
    font-weight: 600;
    background: transparent;
    border: none;
    outline: none;
    color: inherit;
  }
  .body {
    display: flex;
    flex: 1;
    min-height: 0;
  }
  .kit {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.375rem 0.75rem;
    padding: 0.375rem 0.75rem;
    border-bottom: 1px solid var(--color-border, #e5e7eb);
    font-size: 0.75rem;
  }
  .tools {
    display: flex;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.375rem;
    overflow: hidden;
  }
  .tool {
    padding: 0.125rem 0.5rem;
  }
  .tool.on {
    background: var(--color-primary, #111827);
    color: var(--color-primary-foreground, #fff);
  }
  .palette {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
  }
  .element,
  .tag {
    min-width: 1.75rem;
    height: 1.5rem;
    padding: 0 0.25rem;
    border-radius: 999px;
    background: var(--fill);
    color: var(--ink);
    border: 1px solid rgb(0 0 0 / 0.25);
    font-weight: 600;
    font-size: 0.75rem;
  }
  .element.on {
    outline: 2px solid #2563eb;
    outline-offset: 1px;
  }
  .lewis {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }
  .canvas {
    flex: 1;
    min-height: 0;
    width: 100%;
    background-color: #fcfcfd;
    background-image: radial-gradient(circle, #e5e7eb 1px, transparent 1px);
    background-size: 24px 24px;
    touch-action: none;
    user-select: none;
    outline: none;
    cursor: crosshair;
  }
  .canvas.erasing {
    cursor: not-allowed;
  }
  .stick {
    stroke: #374151;
    stroke-width: 2.5;
    stroke-linecap: round;
  }
  .bond.tutor .stick {
    stroke: #7c3aed;
  }
  .hit {
    stroke: transparent;
    stroke-width: 14;
    cursor: pointer;
  }
  .drawing {
    stroke: #2563eb;
    stroke-width: 2;
    stroke-dasharray: 4 3;
    pointer-events: none;
  }
  .atom {
    cursor: grab;
  }
  .ball {
    stroke: rgb(0 0 0 / 0.35);
    stroke-width: 1;
  }
  .atom.selected .ball {
    stroke: #2563eb;
    stroke-width: 3;
  }
  .symbol {
    font-size: 13px;
    font-weight: 700;
    text-anchor: middle;
    dominant-baseline: central;
    pointer-events: none;
  }
  .charge {
    font-size: 11px;
    font-weight: 700;
    fill: #111827;
    pointer-events: none;
  }
  .wrong {
    fill: none;
    stroke: #dc2626;
    stroke-width: 2;
    stroke-dasharray: 3 2;
  }
  .tutor-ring {
    fill: none;
    stroke: #7c3aed;
    stroke-width: 1.5;
    stroke-dasharray: 2 2;
  }
  .electron {
    fill: #111827;
    pointer-events: none;
  }
  .facts {
    width: 16rem;
    flex-shrink: 0;
    overflow-y: auto;
    padding: 0.75rem;
    border-left: 1px solid var(--color-border, #e5e7eb);
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    font-size: 0.8125rem;
  }
  .formula {
    font-size: 1.5rem;
    font-weight: 600;
    letter-spacing: 0.02em;
  }
  .muted {
    color: var(--color-muted-foreground, #6b7280);
    font-size: 0.75rem;
  }
  .named {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    color: #15803d;
    font-weight: 600;
  }
  .ok {
    color: #15803d;
    font-size: 0.75rem;
  }
  .wrongs {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .wrongs button {
    display: flex;
    gap: 0.375rem;
    align-items: flex-start;
    text-align: left;
    color: #b91c1c;
    font-size: 0.75rem;
  }
  .chosen {
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.375rem;
    padding: 0.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 0.375rem;
  }
  .row.wrap {
    flex-wrap: wrap;
  }
  .grow {
    flex: 1;
  }
  .legend {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }
  .notes {
    width: 100%;
    resize: vertical;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.375rem;
    padding: 0.375rem;
    font-size: 0.8125rem;
    background: transparent;
    color: inherit;
  }
  .hint {
    line-height: 1.4;
  }
</style>
