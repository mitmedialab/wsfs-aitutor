<!--
  @component
  A `.circuit` file, open: a breadboard of DC parts, solved as it is
  built -- current flowing through every part, bulbs glowing by the power
  they get, and what is wrong (a short, an open loop) said in words.

  A view of the file's TEXT -- the shared `Y.Text` its room holds and
  Monaco edits -- read and written through `JsonDocument` with the
  circuit's format (`format.ts`). Placing a part is one item added to the
  file's list; dragging an end sets one point, whole; a label is typed as
  its keystrokes, so two people typing in it keep both. The solving is
  each browser's own (`solve.ts`), from whatever the file says now.

  WHAT IT IS FOR. Ohm's law, series and parallel, and why a bulb is dim
  are things to SEE: the moving dots are the current, slower where it is
  smaller; a second bulb in series halves both glows; a wire across a bulb
  puts it out. Select a part to read its current, voltage and power, and
  the V = I x R that ties them.
-->
<script lang="ts">
  import type { EditorProps } from "../../documents/views";
  import { onDestroy, onMount, untrack } from "svelte";
  import { holdFocus } from "../../documents/focus";
  import Trash from "@lucide/svelte/icons/trash-2";
  import Undo from "@lucide/svelte/icons/undo-2";
  import Alert from "@lucide/svelte/icons/triangle-alert";
  import Sparkles from "@lucide/svelte/icons/sparkles";
  import Swap from "@lucide/svelte/icons/arrow-left-right";
  import { Button } from "../../components/ui/button";
  import { characterEdit } from "../../json/compile";
  import { JsonDocument } from "../../json/document";
  import { valueOf, type Segment } from "../../json/parse";
  import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../../documents/registry.svelte";
  import {
    CIRCUIT,
    COLUMNS,
    KINDS,
    NAMES,
    ROWS,
    UNITS,
    fieldNow,
    newPart,
    placeOf,
    reading,
    samePoint,
    type Circuit,
    type Kind,
    type Part,
    type Point,
  } from "./format";
  import { glow, key, solve, type Solution } from "./solve";
  import { describe } from "./describe";

  /** What every document editor is given: see `EditorProps`. */
  type Props = EditorProps;

  let { entry, path, text, readonly = false, reportWrite, reveal }: Props = $props();

  // Once: the panel mounts a new view for a new room (`{#key}`), and readonly does not change under one.
  const doc = new JsonDocument(untrack(() => text), CIRCUIT, {
    readonly: untrack(() => readonly),
    onWrite: () => reportWrite?.(),
    schedule: (callback) => requestAnimationFrame(callback),
  });

  let circuit = $state.raw<Circuit>(doc.value);
  let problems = $state.raw(doc.problems);
  let canUndoTutor = $state(doc.canUndoTutor);
  const solution: Solution = $derived(solve(circuit.parts));

  /** What the person has picked to place. */
  let kindToPlace = $state<Kind>("wire");
  let selectedId = $state<string | undefined>(undefined);
  let readings = $state(true);
  /** A part being drawn: from where, to where the pointer is. */
  let draft = $state<{ from: Point; to: Point } | undefined>(undefined);
  /** A part, or one end of it, being dragged: where it would go. */
  let drag = $state<{ id: string; end: "from" | "to" | "both"; start: Point; at: Point } | undefined>(undefined);
  let hoveredPoint = $state<Point | undefined>(undefined);
  let root = $state<HTMLElement>();
  let board = $state<HTMLElement>();
  let svg = $state<SVGSVGElement>();

  const STEP = 56;
  const PAD = 30;
  const WIDTH = PAD * 2 + (COLUMNS - 1) * STEP;
  const HEIGHT = PAD * 2 + (ROWS - 1) * STEP;
  const px = (point: Point) => [PAD + point[0] * STEP, PAD + point[1] * STEP] as const;

  /** Text inputs, kept in step with the file on every change. */
  const fields = new Map<string, { node: HTMLInputElement | HTMLTextAreaElement; value: () => string }>();

  /** Put what the text now says into a field, keeping the caret where it was relative to the text around it. */
  const sync = (node: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    if (node.value === value) return;
    const change = characterEdit(0, node.value, value);
    const moveCaret = (at: number) =>
      at <= change.offset
        ? at
        : at >= change.offset + change.length
          ? at + change.content.length - change.length
          : change.offset + change.content.length;
    const focused = document.activeElement === node;
    const [start, stop] = [node.selectionStart ?? 0, node.selectionEnd ?? 0];
    node.value = value;
    if (focused) node.setSelectionRange(moveCaret(start), moveCaret(stop));
  };

  /** The circuit as the text says it THIS MOMENT, as the beat's fields are kept: not a frame behind. */
  const current = (): Circuit => {
    const projection = doc.projection;
    return projection.root !== undefined && projection.problems.length === 0 ? CIRCUIT.read(valueOf(projection.root)) : doc.value;
  };
  const syncFields = () => {
    for (const { node, value } of fields.values()) sync(node, value());
  };
  const observer = () => syncFields();
  untrack(() => text).observe(observer);

  const unsubscribe = doc.subscribe(() => {
    circuit = doc.value;
    problems = doc.problems;
    canUndoTutor = doc.canUndoTutor;
    if (selectedId && !circuit.parts.some((part) => part.id === selectedId)) selectedId = undefined;
    syncFields();
  });

  let handle: DocumentHandle | undefined;
  onMount(() => (root ? holdFocus(root) : undefined));
  onMount(() => {
    if (!readonly && text.toString().trim() === "") doc.begin();
    circuit = doc.value;
    handle = readThenEdit({
      entry,
      path,
      format: "circuit",
      text: () => text.toString(),
      describe: () => describe(doc.value),
      picture: () => pictureOf(board),
      edit: (edits, lastRead) => doc.edit(edits, "tutor", lastRead),
    });
    documents.register(handle);
  });
  onDestroy(() => {
    text.unobserve(observer);
    if (handle) documents.unregister(entry, handle);
    unsubscribe();
    doc.destroy();
  });

  /** Where a text field is in the file now: its part found by id in the text, wherever that is. */
  const labelPath = (id: string): Segment[] | undefined => {
    const at = placeOf(doc, id);
    return at === undefined ? undefined : ["parts", at, "label"];
  };
  const fieldPath = (field: string): Segment[] | undefined => (field.startsWith("label:") ? labelPath(field.slice(6)) : [field]);
  const fieldValue = (field: string): string => {
    const path = fieldPath(field);
    const otherwise = field.startsWith("label:")
      ? (current().parts.find((one) => one.id === field.slice(6))?.label ?? "")
      : String(current()[field as "title" | "notes"] ?? "");
    return path ? fieldNow(doc, path, otherwise) : otherwise;
  };

  /**
   * A text field in step with a string the format calls text, typed as its
   * keystrokes. `key` names the field -- `title`, `notes`, or `label:<id>` --
   * and is what keeps the keyboard in it when somebody else changes the
   * board (`holdFocus`).
   */
  const textField = (node: HTMLInputElement | HTMLTextAreaElement, field: string) => {
    let binding = field;
    node.dataset.focusKey = binding;
    node.value = fieldValue(binding);
    fields.set(binding, { node, value: () => fieldValue(binding) });
    const input = () => {
      const path = fieldPath(binding);
      const outcome = path ? doc.type(path, node.value) : { ok: false };
      if (!outcome.ok) sync(node, fieldValue(binding));
    };
    node.addEventListener("input", input);
    return {
      update(next: string) {
        if (next === binding) return;
        if (fields.get(binding)?.node === node) fields.delete(binding);
        binding = next;
        node.dataset.focusKey = binding;
        fields.set(binding, { node, value: () => fieldValue(binding) });
        sync(node, fieldValue(binding));
      },
      destroy() {
        node.removeEventListener("input", input);
        if (fields.get(binding)?.node === node) fields.delete(binding);
      },
    };
  };

  // ── writing ────────────────────────────────────────────────────────────────

  const place = (from: Point, to: Point) => {
    if (readonly || samePoint(from, to)) return;
    const part = newPart(kindToPlace, from, to);
    const list = doc.node(["parts"]);
    // Not selected after: its end handles would take the next press on its dots, which is where the next part starts.
    doc.edit([{ op: "insert", path: ["parts"], index: list?.children.length ?? 0, value: part }]);
  };

  /** Set fields of a part, wherever it is in the file now. */
  const setPart = (id: string, values: Partial<Pick<Part, "from" | "to" | "value" | "closed">>) => {
    const at = placeOf(doc, id);
    if (readonly || at === undefined) return;
    doc.edit(Object.entries(values).map(([field, value]) => ({ op: "set" as const, path: ["parts", at, field], value: value as never })));
  };

  const remove = (id: string) => {
    const at = placeOf(doc, id);
    if (readonly || at === undefined) return;
    doc.edit([{ op: "remove", path: ["parts", at] }]);
    if (selectedId === id) selectedId = undefined;
  };

  // ── pointing ───────────────────────────────────────────────────────────────

  /** The grid point nearest the pointer. */
  const pointAt = (event: PointerEvent): Point => {
    const box = svg!.getBoundingClientRect();
    const x = ((event.clientX - box.left) / box.width) * WIDTH;
    const y = ((event.clientY - box.top) / box.height) * HEIGHT;
    return [
      Math.min(COLUMNS - 1, Math.max(0, Math.round((x - PAD) / STEP))),
      Math.min(ROWS - 1, Math.max(0, Math.round((y - PAD) / STEP))),
    ];
  };

  /** The pointer's place on the board, in its own units. */
  const boardAt = (event: PointerEvent) => {
    const box = svg!.getBoundingClientRect();
    return [((event.clientX - box.left) / box.width) * WIDTH, ((event.clientY - box.top) / box.height) * HEIGHT];
  };

  /** A part pressed on a dot: chosen when the press turns out to be a click rather than a draw. */
  let pressedPart: string | undefined;

  /**
   * One press, three meanings, in this order: on a selected part's END, that
   * end is dragged; on a DOT -- where parts connect, so very often the end of
   * a part already there -- a new part is drawn from it (a click there, with
   * no drawing, selects the part under it); anywhere else on a part, the
   * whole part is dragged.
   */
  const press = (event: PointerEvent) => {
    if (event.button !== 0) return;
    // The board takes the keyboard, so Delete and Escape reach it after a click on a part.
    svg?.focus({ preventScroll: true });
    const target = event.target as Element;
    const partId = target.closest<SVGGElement>('[data-region="part"]')?.dataset.id;
    const part = partId === undefined ? undefined : current().parts.find((one) => one.id === partId);
    const at = pointAt(event);
    const end = target.closest<SVGElement>('[data-region="part-end"]');
    if (end && selectedId && !readonly) {
      const selection = current().parts.find((one) => one.id === selectedId);
      if (selection) drag = { id: selection.id, end: end.dataset.end as "from" | "to", start: at, at };
    } else {
      const [x, y] = boardAt(event);
      const [dx, dy] = px(at);
      if (Math.hypot(x - dx, y - dy) <= 14 || !part) {
        pressedPart = part?.id;
        selectedId = undefined;
        if (!readonly) draft = { from: at, to: at };
        else selectedId = pressedPart;
      } else {
        selectedId = part.id;
        if (!readonly) drag = { id: part.id, end: "both", start: at, at };
      }
    }
    if (draft || drag) svg?.setPointerCapture(event.pointerId);
  };

  const pointerMove = (event: PointerEvent) => {
    const at = pointAt(event);
    hoveredPoint = at;
    if (draft && !samePoint(draft.to, at)) draft = { ...draft, to: at };
    if (drag && !samePoint(drag.at, at)) drag = { ...drag, at };
  };

  const pointerUp = () => {
    if (draft) {
      if (samePoint(draft.from, draft.to)) selectedId = pressedPart;
      else place(draft.from, draft.to);
      draft = undefined;
      pressedPart = undefined;
    }
    if (drag) {
      const { id, end, start, at } = drag;
      drag = undefined;
      const part = current().parts.find((one) => one.id === id);
      if (!part || samePoint(start, at)) return;
      const by = [at[0] - start[0], at[1] - start[1]];
      const shiftPoint = (point: Point): Point => [
        Math.min(COLUMNS - 1, Math.max(0, point[0] + by[0])),
        Math.min(ROWS - 1, Math.max(0, point[1] + by[1])),
      ];
      if (end === "both") setPart(id, { from: shiftPoint(part.from), to: shiftPoint(part.to) });
      // An end dropped on the other end would fold the part to a point: refused.
      else if (!samePoint(at, end === "from" ? part.to : part.from)) setPart(id, { [end]: at });
    }
  };

  const keydown = (event: KeyboardEvent) => {
    const isTyping = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
    if (isTyping) return;
    if ((event.key === "Delete" || event.key === "Backspace") && selectedId) {
      event.preventDefault();
      remove(selectedId);
    }
    if (event.key === "Escape") selectedId = undefined;
  };

  // ── drawing ────────────────────────────────────────────────────────────────

  /** A part as drawn while something is being dragged: where it would land. */
  const positionOf = (part: Part): { from: Point; to: Point } => {
    if (!drag || drag.id !== part.id) return part;
    const by = [drag.at[0] - drag.start[0], drag.at[1] - drag.start[1]];
    const shift = (point: Point): Point => [point[0] + by[0], point[1] + by[1]];
    if (drag.end === "both") return { from: shift(part.from), to: shift(part.to) };
    return drag.end === "from" ? { from: drag.at, to: part.to } : { from: part.from, to: drag.at };
  };

  const geometry = (from: Point, to: Point) => {
    const [x1, y1] = px(from);
    const [x2, y2] = px(to);
    const length = Math.hypot(x2 - x1, y2 - y1);
    const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
    // Text beside an upright part, above and below a level one: never across its line.
    const upright = Math.abs(y2 - y1) > Math.abs(x2 - x1);
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const above = upright ? { x: cx + 18, y: cy - 4, anchor: "start" as const } : { x: cx, y: cy - 18, anchor: "middle" as const };
    const below = upright ? { x: cx - 18, y: cy + 4, anchor: "end" as const } : { x: cx, y: cy + 30, anchor: "middle" as const };
    return { x1, y1, x2, y2, cx, cy, length, angle, above, below };
  };

  /** How fast the dots move: quicker for more current, so it can be seen. */
  const speed = (amps: number) => (Number.isFinite(amps) ? Math.min(8, Math.max(0.35, 1.2 / Math.abs(amps))) : 0.25);
  const SYMBOL = 26;
  const issueOf = (id: string) => solution.issues.find((issue) => issue.parts.includes(id));
  const selectedPart = $derived(circuit.parts.find((part) => part.id === selectedId));
  const chosenAmps = $derived(selectedPart ? (solution.current.get(selectedPart.id) ?? 0) : 0);
  const chosenVolts = $derived(selectedPart ? (solution.across.get(selectedPart.id) ?? 0) : 0);
  const issueLabel = (issue: Solution["issues"][number]) =>
    issue.parts.map((id) => {
      const part = circuit.parts.find((one) => one.id === id);
      return part ? part.label || NAMES[part.kind].toLowerCase() : id;
    });
  const hoveredVolts = $derived(hoveredPoint && solution.voltage.has(key(hoveredPoint)) ? solution.voltage.get(key(hoveredPoint)) : undefined);
  const flow = (amps: number) => (Number.isFinite(amps) ? reading(Math.abs(amps), "A") : "short!");
</script>

<!-- Only noting which document was touched last, for the tutor, and the board's keys: not an interaction of its own. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="circuit"
  data-region="circuit"
  bind:this={root}
  onpointerdown={() => documents.markActive(entry)}
  onfocusin={() => documents.markActive(entry)}
  onkeydown={keydown}
>
  {#if problems.length > 0}
    <button
      type="button"
      class="notice flex w-full items-start gap-2 border-b px-3 py-1.5 text-left text-xs"
      data-region="circuit-problem"
      title="Show it in the text"
      onclick={() => problems[0] && reveal?.(problems[0].offset)}
    >
      <Alert class="mt-0.5 size-3.5 shrink-0" />
      <span>
        The file's text has a problem on line {problems[0].line}: {problems[0].message}. The circuit shows how it last
        was until it is fixed.
      </span>
    </button>
  {/if}

  <header class="head">
    <input class="title" placeholder="Untitled circuit" readonly={readonly} aria-label="Title" data-region="circuit-title" use:textField={"title"} />
    <div class="controls">
      {#if !readonly}
        <div class="palette" role="radiogroup" aria-label="Part to place">
          {#each KINDS as kind (kind)}
            <button
              type="button"
              class="kind"
              class:on={kindToPlace === kind}
              role="radio"
              aria-checked={kindToPlace === kind}
              title={`Place a ${NAMES[kind].toLowerCase()}: drag from one dot to another`}
              onclick={() => {
                // Choosing what to place is starting to place: a part's end handles would sit on the dots to draw from.
                kindToPlace = kind;
                selectedId = undefined;
              }}
              data-region="place-kind"
              data-kind={kind}
            >
              <svg viewBox="-16 -10 32 20" width="28" height="18" aria-hidden="true">
                {@render symbol(kind, kind === "bulb" ? 0.6 : 0, true)}
              </svg>
              <span>{NAMES[kind]}</span>
            </button>
          {/each}
        </div>
      {/if}
      <label class="toggle"><input type="checkbox" bind:checked={readings} data-region="show-readings" /> Readings</label>
      {#if canUndoTutor && !readonly}
        <Button size="xs" variant="outline" onclick={() => doc.undoTutor()} data-region="undo-tutor" title="Take back the tutor's last change, and only that">
          <Undo class="size-3" /> Undo the tutor's change
        </Button>
      {/if}
    </div>
    <p class="explain">
      Drag from one dot to another to place a {NAMES[kindToPlace].toLowerCase()}. Parts that meet at a dot are connected. The moving dots
      are the current -- faster means more. Click a part to read it; drag it or its ends to move it.
    </p>
  </header>

  <div class="body">
    <div class="board" bind:this={board} data-region="circuit-board" style={`--board-width: ${WIDTH}px`}>
      <svg
        bind:this={svg}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        width={WIDTH}
        height={HEIGHT}
        role="application"
        aria-label="Breadboard"
        tabindex="-1"
        onpointerdown={press}
        onpointermove={pointerMove}
        onpointerup={pointerUp}
        onpointerleave={() => (hoveredPoint = undefined)}
      >
        {#each Array.from({ length: COLUMNS * ROWS }, (_, n) => [n % COLUMNS, Math.floor(n / COLUMNS)] as Point) as point (key(point))}
          {@const [x, y] = px(point)}
          <circle class="dot" cx={x} cy={y} r="2.5" data-region="grid-point" data-x={point[0]} data-y={point[1]} />
        {/each}

        {#each circuit.parts as part (part.id)}
          {@const where = positionOf(part)}
          {@const g = geometry(where.from, where.to)}
          {@const amps = solution.current.get(part.id) ?? 0}
          {@const issue = issueOf(part.id)}
          {@const brightness = part.kind === "bulb" ? glow(part, solution).brightness : 0}
          <g
            class="part"
            class:selected={selectedId === part.id}
            class:trouble={issue !== undefined && issue.kind !== "bypassed"}
            data-region="part"
            data-id={part.id}
            data-kind={part.kind}
            data-from={part.from.join(",")}
            data-to={part.to.join(",")}
            data-value={part.value}
            data-closed={part.closed}
            data-label={part.label}
            data-amps={Number.isFinite(amps) ? amps : "Infinity"}
            data-lit={brightness}
          >
            {#if g.length === 0}
              <circle cx={g.x1} cy={g.y1} r="10" class="folded" />
            {:else}
              <!-- what is easy to grab -->
              <line class="hit" x1={g.x1} y1={g.y1} x2={g.x2} y2={g.y2} />
              <g transform={`translate(${g.cx} ${g.cy}) rotate(${g.angle})`}>
                <line class="lead" x1={-g.length / 2} y1="0" x2={part.kind === "wire" ? g.length / 2 : -SYMBOL / 2} y2="0" />
                {#if part.kind !== "wire"}
                  <line class="lead" x1={SYMBOL / 2} y1="0" x2={g.length / 2} y2="0" />
                  {@render symbol(part.kind, brightness, part.closed)}
                {/if}
                {#if amps !== 0}
                  <line
                    class="current"
                    class:short={!Number.isFinite(amps)}
                    x1={-g.length / 2}
                    y1="0"
                    x2={g.length / 2}
                    y2="0"
                    style={`animation-duration: ${speed(amps)}s; animation-direction: ${amps < 0 ? "reverse" : "normal"}`}
                    data-region="current"
                  />
                {/if}
              </g>
              {#if readings && (part.kind !== "wire" || !Number.isFinite(amps))}
                <text class="reading" x={g.above.x} y={g.above.y} text-anchor={g.above.anchor} data-region="part-reading">
                  {#if part.kind === "voltmeter"}{reading(solution.across.get(part.id) ?? 0, "V")}{:else}{flow(amps)}{/if}
                </text>
              {/if}
              {#if part.label}
                <text class="label" x={g.below.x} y={g.below.y} text-anchor={g.below.anchor}>{part.label}</text>
              {/if}
              {#if part.by === "tutor"}
                <text class="tutor" x={g.cx + 16} y={g.cy - 10} data-region="tutor-badge">✦</text>
              {/if}
            {/if}
          </g>
        {/each}

        <!-- A selected part's ends, above every part, so the part drawn after it cannot cover them. -->
        {#if selectedPart && !readonly}
          {@const where = positionOf(selectedPart)}
          {#each ["from", "to"] as const as end (end)}
            {@const [hx, hy] = px(where[end])}
            <circle class="handle" cx={hx} cy={hy} r="7" data-region="part-end" data-end={end} />
          {/each}
        {/if}

        {#if draft && !samePoint(draft.from, draft.to)}
          {@const g = geometry(draft.from, draft.to)}
          <line class="draft" x1={g.x1} y1={g.y1} x2={g.x2} y2={g.y2} />
        {/if}
        {#if hoveredPoint && hoveredVolts !== undefined && !draft && !drag}
          {@const [x, y] = px(hoveredPoint)}
          <g class="probe" data-region="point-voltage">
            <rect x={x + 8} y={y - 24} width="52" height="18" rx="4" />
            <text x={x + 34} y={y - 11} text-anchor="middle">{reading(hoveredVolts, "V")}</text>
          </g>
        {/if}
      </svg>
    </div>

    <aside class="side">
      {#if selectedPart}
        <section class="inspector" data-region="inspector" data-id={selectedPart.id}>
          <div class="row">
            <strong>{NAMES[selectedPart.kind]}</strong>
            {#if selectedPart.by === "tutor"}<span class="pill tutor"><Sparkles class="size-3" /> tutor</span>{/if}
            <span class="grow"></span>
            {#if !readonly}
              <Button size="icon-xs" variant="ghost" title="Swap its ends (turns a battery round)" onclick={() => setPart(selectedPart.id, { from: selectedPart.to, to: selectedPart.from })} data-region="part-reverse"><Swap /></Button>
              <Button size="icon-xs" variant="ghost" title="Remove this part" onclick={() => remove(selectedPart.id)} data-region="part-delete"><Trash /></Button>
            {/if}
          </div>
          <input class="field" placeholder="Label" readonly={readonly} aria-label="Label" data-region="part-label" use:textField={`label:${selectedPart.id}`} />
          {#if UNITS[selectedPart.kind]}
            {@const units = UNITS[selectedPart.kind]!}
            <label class="value">
              <span>{units.name}</span>
              <input
                type="number"
                min={units.least}
                max={units.most}
                step={selectedPart.kind === "battery" ? 0.5 : 1}
                value={selectedPart.value}
                disabled={readonly}
                onchange={(event) => {
                  const value = Number(event.currentTarget.value);
                  if (Number.isFinite(value)) setPart(selectedPart.id, { value: Math.min(units.most, Math.max(units.least, value)) });
                }}
                data-region="part-value"
              />
              <span>{units.unit}</span>
            </label>
          {/if}
          {#if selectedPart.kind === "switch"}
            <Button size="xs" variant="outline" disabled={readonly} onclick={() => setPart(selectedPart.id, { closed: !selectedPart.closed })} data-region="switch-flip" data-closed={selectedPart.closed}>
              {selectedPart.closed ? "Open the switch" : "Close the switch"}
            </Button>
          {/if}
          <dl class="meter" data-region="inspector-readings">
            <dt>Current</dt><dd data-region="inspector-current">{flow(chosenAmps)}</dd>
            <dt>Voltage across</dt><dd>{reading(Math.abs(chosenVolts), "V")}</dd>
            {#if selectedPart.kind === "resistor" || selectedPart.kind === "bulb"}
              <dt>Power</dt><dd>{reading(glow(selectedPart, solution).watts, "W")}</dd>
            {/if}
          </dl>
          {#if (selectedPart.kind === "resistor" || selectedPart.kind === "bulb") && Number.isFinite(chosenAmps)}
            <p class="ohm" data-region="ohms-law">
              V = I × R: {reading(Math.abs(chosenVolts), "V")} = {reading(Math.abs(chosenAmps), "A")} × {reading(selectedPart.value, "Ω")}
            </p>
          {/if}
          {#if issueOf(selectedPart.id)}
            <p class="warn">{issueOf(selectedPart.id)!.message}.</p>
          {/if}
        </section>
      {:else}
        <p class="hint">Select a part to read its current and voltage. Hover a dot to read the voltage there.</p>
      {/if}

      {#if solution.issues.length > 0}
        <section class="issues" data-region="circuit-issues">
          {#each solution.issues as issue, n (n)}
            <button type="button" class="issue" data-kind={issue.kind} onclick={() => (selectedId = issue.parts[0])}>
              <Alert class="size-3 shrink-0" />
              <span><strong>{issueLabel(issue).join(", ")}</strong>: {issue.message}</span>
            </button>
          {/each}
        </section>
      {/if}

      <label class="notes">
        <span>Notes</span>
        <textarea rows="4" placeholder="What do you predict? What happened?" readonly={readonly} data-region="circuit-notes" use:textField={"notes"}></textarea>
      </label>
    </aside>
  </div>
</div>

{#snippet symbol(kind: Kind, brightness: number, closed: boolean)}
  {#if kind === "battery"}
    <!-- the long plate is + (the `to` end) -->
    <line class="plate" x1="-4" y1="-6" x2="-4" y2="6" />
    <line class="plate long" x1="4" y1="-11" x2="4" y2="11" />
    <line class="lead" x1="-13" y1="0" x2="-4" y2="0" />
    <line class="lead" x1="4" y1="0" x2="13" y2="0" />
    <text class="sign" x="9" y="-8">+</text>
  {:else if kind === "resistor"}
    <polyline class="zigzag" points="-13,0 -10,-6 -5,6 0,-6 5,6 10,-6 13,0" />
  {:else if kind === "bulb"}
    <circle class="glow" r="13" style={`opacity: ${brightness}`} />
    <circle class="bulb" r="9" />
    <path class="filament" d="M -6 -6 L 6 6 M -6 6 L 6 -6" />
  {:else if kind === "switch"}
    <circle class="terminal" cx="-10" cy="0" r="2" />
    <circle class="terminal" cx="10" cy="0" r="2" />
    <line class="lever" x1="-10" y1="0" x2={closed ? 10 : 7} y2={closed ? 0 : -9} />
    <line class="lead" x1="-13" y1="0" x2="-10" y2="0" />
    <line class="lead" x1="10" y1="0" x2="13" y2="0" />
  {:else if kind === "ammeter" || kind === "voltmeter"}
    <circle class="meter-face" r="10" />
    <text class="meter-letter" y="4" text-anchor="middle">{kind === "ammeter" ? "A" : "V"}</text>
  {:else}
    <line class="lead" x1="-13" y1="0" x2="13" y2="0" />
  {/if}
{/snippet}

<style>
  .circuit {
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
  .palette {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
  }
  .kind {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.6875rem;
    padding: 0.125rem 0.375rem 0.125rem 0.125rem;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.375rem;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  .kind.on {
    border-color: var(--color-primary, #2563eb);
    background: color-mix(in oklab, var(--color-primary, #2563eb) 12%, transparent);
  }
  .toggle {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .explain {
    margin: 0.375rem 0 0;
    font-size: 0.6875rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .body {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    gap: 0.5rem;
    overflow: auto;
    padding: 0.5rem 0.75rem 1rem;
  }
  /* Scaled to the pane rather than scrolled in it: a scrolled board hides dots, and a press there misses. */
  .board {
    flex: 1 1 auto;
    min-width: 20rem;
    max-width: calc(var(--board-width) + 2px);
    background: var(--color-background, #fff);
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.5rem;
    align-self: flex-start;
  }
  .board > svg {
    width: 100%;
    height: auto;
  }
  svg {
    display: block;
    touch-action: none;
    user-select: none;
    cursor: crosshair;
  }
  .dot {
    fill: var(--color-muted-foreground, #9ca3af);
    opacity: 0.5;
  }
  .part {
    cursor: grab;
  }
  .part :global(line.lead),
  .part :global(.plate),
  .part :global(.zigzag),
  .part :global(.lever),
  .part :global(.bulb),
  .part :global(.filament),
  .part :global(.meter-face),
  .kind :global(line),
  .kind :global(polyline),
  .kind :global(circle),
  .kind :global(path) {
    stroke: var(--color-foreground, #111827);
    stroke-width: 2.25;
    fill: none;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .kind :global(line),
  .kind :global(polyline),
  .kind :global(circle),
  .kind :global(path) {
    stroke-width: 1.75;
  }
  .part :global(.plate.long),
  .kind :global(.plate.long) {
    stroke-width: 3;
  }
  :global(.circuit .sign) {
    font-size: 9px;
    fill: var(--color-foreground, #111827);
  }
  :global(.circuit .meter-face),
  :global(.circuit .bulb) {
    fill: var(--color-background, #fff);
  }
  :global(.circuit .glow) {
    fill: #facc15;
    stroke: none !important;
    filter: blur(2px);
  }
  :global(.circuit .terminal) {
    fill: var(--color-foreground, #111827);
  }
  :global(.circuit .meter-letter) {
    font-size: 11px;
    font-weight: 700;
    fill: var(--color-foreground, #111827);
  }
  .hit {
    stroke: transparent;
    stroke-width: 18;
  }
  .part.selected .hit {
    stroke: color-mix(in oklab, var(--color-primary, #2563eb) 18%, transparent);
  }
  .part.trouble :global(line.lead) {
    stroke: #dc2626;
  }
  .current {
    stroke: #f59e0b;
    stroke-width: 3.5;
    stroke-dasharray: 2 12;
    stroke-linecap: round;
    pointer-events: none;
    animation-name: flow;
    animation-timing-function: linear;
    animation-iteration-count: infinite;
  }
  .current.short {
    stroke: #dc2626;
  }
  @keyframes flow {
    from {
      stroke-dashoffset: 28;
    }
    to {
      stroke-dashoffset: 0;
    }
  }
  .reading {
    font-size: 11px;
    font-family: ui-monospace, monospace;
    fill: var(--color-primary, #2563eb);
    pointer-events: none;
  }
  .label {
    font-size: 11px;
    fill: var(--color-muted-foreground, #4b5563);
    pointer-events: none;
  }
  .tutor {
    font-size: 12px;
    fill: #8b5cf6;
  }
  .folded {
    fill: none;
    stroke: #dc2626;
    stroke-width: 2;
    stroke-dasharray: 3 3;
  }
  .handle {
    fill: var(--color-background, #fff);
    stroke: var(--color-primary, #2563eb);
    stroke-width: 2;
    cursor: move;
  }
  .draft {
    stroke: var(--color-primary, #2563eb);
    stroke-width: 2;
    stroke-dasharray: 6 4;
  }
  .probe rect {
    fill: var(--color-foreground, #111827);
    opacity: 0.85;
  }
  .probe text {
    font-size: 11px;
    fill: var(--color-background, #fff);
    font-family: ui-monospace, monospace;
  }
  .side {
    flex: 1 1 14rem;
    min-width: 12rem;
    max-width: 22rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    font-size: 0.8125rem;
  }
  .inspector {
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.5rem;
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
  .grow {
    flex: 1;
  }
  .field,
  .value input,
  .notes textarea {
    width: 100%;
    font-size: 0.8125rem;
    background: transparent;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.25rem;
    padding: 0.125rem 0.375rem;
    color: inherit;
  }
  .value {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .value input {
    width: 6rem;
  }
  .meter {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.125rem 0.5rem;
    margin: 0;
    font-size: 0.75rem;
  }
  .meter dt {
    color: var(--color-muted-foreground, #6b7280);
  }
  .meter dd {
    margin: 0;
    font-family: ui-monospace, monospace;
  }
  .ohm {
    margin: 0;
    font-size: 0.75rem;
    font-family: ui-monospace, monospace;
    color: var(--color-primary, #2563eb);
  }
  .warn {
    margin: 0;
    font-size: 0.75rem;
    color: #b91c1c;
  }
  .hint {
    margin: 0;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .issues {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .issue {
    display: flex;
    gap: 0.375rem;
    align-items: flex-start;
    text-align: left;
    font-size: 0.75rem;
    padding: 0.25rem 0.375rem;
    border-radius: 0.375rem;
    border: none;
    color: var(--color-amber-800, #92400e);
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 12%, transparent);
    cursor: pointer;
  }
  .issue[data-kind="short"] {
    color: #991b1b;
    background: color-mix(in oklab, #ef4444 12%, transparent);
  }
  .notes {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .pill.tutor {
    display: inline-flex;
    align-items: center;
    gap: 0.125rem;
    font-size: 0.6875rem;
    color: #7c3aed;
  }
  .notice {
    color: var(--color-amber-700, #b45309);
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 10%, transparent);
  }
</style>
