<!--
  @component
  A `.matrix` file, open: a 2x2 matrix as what it does to the plane. The grid
  bends as A says; drag the tips of î and ĵ (A's columns) and the numbers
  follow, or type the numbers and the picture follows. Vectors show where A
  sends them, the eigenvector lines stay put, and the NumPy that checks it
  all is beside it, its comments the numbers on screen.

  A view of the file's TEXT through `JsonDocument` with the format in
  `format.ts`, as the reading is: a drag writes once, when it is let go, and
  the slider that plays A from the identity is this tab's alone.
-->
<script lang="ts">
  import type * as Y from "yjs";
  import type { EditorProps } from "../../documents/views";
  import type { Json, Segment } from "../../json/parse";
  import { holdFocus } from "../../documents/focus";
  import { onDestroy, onMount, untrack } from "svelte";
  import { characterEdit } from "../../json/compile";
  import { JsonDocument } from "../../json/document";
  import { valueOf } from "../../json/parse";
  import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../../documents/registry.svelte";
  import { MATRIX, describe, freshId, type Arrow, type Transformation } from "./format";
  import {
    apply,
    between,
    columns,
    det,
    eigen,
    format,
    formatMatrix,
    formatVector,
    fromColumns,
    inverse,
    kind,
    describeEigen,
    numpy,
    trace,
    type Matrix,
    type Vector,
  } from "./linear";
  import type Self from "./MatrixView.svelte";
  import type { Test } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./MatrixView.harness";

  let { entry, path, text, readonly = false, onWrite }: EditorProps = $props();

  const doc = new JsonDocument(untrack(() => text), MATRIX, {
    readonly: untrack(() => readonly),
    onWrite: () => onWrite?.(),
    schedule: (callback) => requestAnimationFrame(callback),
  });

  let value = $state.raw<Transformation>(doc.value);
  let problems = $state(doc.problems);
  let root = $state<HTMLElement>();

  // --- Text: the title, the notes, each vector's label --------------------
  // Typed as the reading's answers are: a keystroke is written as the
  // difference between what its box showed and what it shows now, so
  // somebody else's typing in the same box is kept.

  type Box = HTMLInputElement | HTMLTextAreaElement;
  /** The text boxes, by what they show: "title", "notes", "label:<id>". */
  const boxes = new Map<string, { node: Box; read: (from: Transformation) => string | undefined }>();
  const shownText = new WeakMap<Box, string>();

  const sync = (node: Box, next: string) => {
    shownText.set(node, next);
    if (node.value === next) return;
    const change = characterEdit(0, node.value, next);
    const mapOffset = (at: number) =>
      at <= change.offset
        ? at
        : at >= change.offset + change.length
          ? at + change.content.length - change.length
          : change.offset + change.content.length;
    const focused = document.activeElement === node;
    const [start, stop] = [node.selectionStart ?? 0, node.selectionEnd ?? 0];
    node.value = next;
    if (focused) node.setSelectionRange(mapOffset(start), mapOffset(stop));
  };
  const syncAll = (from: Transformation = value) => {
    for (const { node, read } of boxes.values()) {
      const next = read(from);
      if (next !== undefined) sync(node, next);
    }
  };

  /** Somebody else's typing goes into the boxes at once, not on the next frame (see the reading's view). */
  const onChange = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === doc.structuredEditor.origin) return;
    const projection = doc.projection;
    if (projection.root === undefined || projection.problems.length > 0) return;
    syncAll(MATRIX.read(valueOf(projection.root)));
  };
  untrack(() => text).observe(onChange);

  const unsubscribe = doc.subscribe(() => {
    value = doc.value;
    syncAll();
  });
  const unwatch = doc.structuredEditor.subscribe(() => (problems = doc.problems));

  const handle: DocumentHandle = readThenEdit({
    entry: untrack(() => entry),
    path: untrack(() => path),
    format: "matrix",
    text: () => text.toString(),
    describe: () => describe(doc.value).join("\n"),
    picture: () => pictureOf(root),
    edit: (edits, lastRead) => doc.edit(edits, "tutor", lastRead),
  });

  onMount(() => {
    // A new, empty file becomes the identity, to drag from.
    if (!readonly && text.toString().trim() === "") doc.begin();
    documents.register(handle);
    return root ? holdFocus(root) : undefined;
  });
  onDestroy(() => {
    untrack(() => text).unobserve(onChange);
    documents.unregister(handle.entry, handle);
    unsubscribe();
    unwatch();
    doc.destroy();
  });

  /** Where a vector is in the file's text right now. */
  const indexNow = (id: string) =>
    doc.node(["vectors"])?.children.findIndex((item) => item.children.find((child) => child.key?.name === "id")?.value === id) ?? -1;

  /** Set a key of the file, adding it if a hand-written file left it out. */
  const setTop = (key: string, next: Json) =>
    doc.node([key]) ? doc.edit([{ op: "set", path: [key], value: next }]) : doc.edit([{ op: "add", path: [], key, value: next }]);

  /** A text box: filled once, then kept in step by `sync` and written from by `write`. */
  const field = (node: Box, spec: { key: string; read: (from: Transformation) => string | undefined; path: () => Segment[] | undefined }) => {
    const first = spec.read(doc.value) ?? "";
    node.value = first;
    shownText.set(node, first);
    node.dataset.focusKey = spec.key;
    boxes.set(spec.key, { node, read: spec.read });
    const write = () => {
      const at = spec.path();
      if (at === undefined) return;
      if (at.length === 1 && doc.node(at) === undefined) {
        if (setTop(at[0] as string, node.value).ok) shownText.set(node, node.value);
        return;
      }
      if (doc.type(at, node.value, shownText.get(node)).ok) shownText.set(node, node.value);
      else sync(node, spec.read(doc.value) ?? node.value);
    };
    node.addEventListener("input", write);
    return {
      destroy: () => {
        node.removeEventListener("input", write);
        if (boxes.get(spec.key)?.node === node) boxes.delete(spec.key);
      },
    };
  };
  const labelPath = (id: string) => () => {
    const index = indexNow(id);
    return index < 0 ? undefined : ["vectors", index, "label"];
  };

  // --- The matrix -------------------------------------------------------

  /** A matrix being dragged: drawn at once, written when it is let go. */
  let dragged = $state.raw<Matrix | undefined>(undefined);
  const matrix = $derived(dragged ?? value.matrix);
  /** How far from the identity to A this tab is showing: 1 is A itself. Not written. */
  let t = $state(1);
  const shown = $derived(between(matrix, t));

  const writeMatrix = (next: Matrix) => setTop("matrix", next as unknown as Json);

  const setEntry = (row: 0 | 1, column: 0 | 1, raw: string) => {
    const number = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(number)) return;
    const next = value.matrix.map((r) => [...r]) as Matrix;
    next[row][column] = number;
    writeMatrix(next);
  };

  const PRESETS: { name: string; matrix: Matrix }[] = [
    { name: "Identity", matrix: [[1, 0], [0, 1]] },
    { name: "Rotate 90°", matrix: [[0, -1], [1, 0]] },
    { name: "Rotate 30°", matrix: [[0.866, -0.5], [0.5, 0.866]] },
    { name: "Shear", matrix: [[1, 1], [0, 1]] },
    { name: "Reflect", matrix: [[0, 1], [1, 0]] },
    { name: "Stretch", matrix: [[2, 0], [0, 0.5]] },
    { name: "Symmetric", matrix: [[2, 1], [1, 2]] },
    { name: "Squash", matrix: [[1, 2], [0.5, 1]] },
  ];

  /** Play A from the identity, in this tab. */
  let playing = 0;
  const play = () => {
    cancelAnimationFrame(playing);
    const start = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, (now - start) / 1200);
      t = progress < 0.5 ? 2 * progress * progress : 1 - (-2 * progress + 2) ** 2 / 2;
      if (progress < 1) playing = requestAnimationFrame(step);
    };
    t = 0;
    playing = requestAnimationFrame(step);
  };
  onDestroy(() => cancelAnimationFrame(playing));

  // --- The vectors ------------------------------------------------------

  /** A vector being dragged, by id: drawn at once, written when let go. */
  let draggedVector = $state.raw<{ id: string; at: Vector } | undefined>(undefined);
  const vectors = $derived(
    value.vectors.map((one): Arrow => (draggedVector?.id === one.id ? { ...one, x: draggedVector.at[0], y: draggedVector.at[1] } : one)),
  );

  const addVector = () => {
    const id = freshId(value.vectors.map((one) => one.id));
    const vector = { id, label: id, x: 1, y: 2, by: "" };
    if (doc.node(["vectors"])) doc.edit([{ op: "insert", path: ["vectors"], value: vector }]);
    else setTop("vectors", [vector]);
  };
  const removeVector = (id: string) => {
    const index = indexNow(id);
    if (index >= 0) doc.edit([{ op: "remove", path: ["vectors", index] }]);
  };
  const setCoordinate = (id: string, axis: "x" | "y", raw: string) => {
    const number = Number(raw);
    const index = indexNow(id);
    if (index < 0 || raw.trim() === "" || !Number.isFinite(number)) return;
    doc.edit([{ op: "set", path: ["vectors", index, axis], value: number }]);
  };
  const moveVector = (id: string, [x, y]: Vector) => {
    const index = indexNow(id);
    if (index >= 0)
      doc.edit([
        { op: "set", path: ["vectors", index, "x"], value: x },
        { op: "set", path: ["vectors", index, "y"], value: y },
      ]);
  };

  // --- The plane --------------------------------------------------------
  // World coordinates in a viewBox of -R..R: x right, y up, so a point is
  // drawn at (x, -y).

  const R = 5;
  const GRID = 12;
  let svg = $state<SVGSVGElement>();

  const sx = (x: number) => x;
  const sy = (y: number) => -y;
  const at = ([x, y]: Vector) => `${sx(x)},${sy(y)}`;

  /** The grid A makes of the plane's lines: x = k and y = k, carried. */
  const lines = $derived.by(() => {
    const out: { from: Vector; to: Vector; axis: boolean }[] = [];
    for (let k = -GRID; k <= GRID; k++) {
      out.push({ from: apply(shown, [k, -GRID]), to: apply(shown, [k, GRID]), axis: k === 0 });
      out.push({ from: apply(shown, [-GRID, k]), to: apply(shown, [GRID, k]), axis: k === 0 });
    }
    return out;
  });
  const basis = $derived(columns(shown));
  const area = $derived(det(shown));
  const values = $derived(eigen(matrix));
  const eigenLines = $derived.by((): { along: Vector; λ: number }[] => {
    if (values.kind === "two") return values.vectors.map((along, index) => ({ along, λ: values.values[index] }));
    if (values.kind === "one line") return [{ along: values.vector, λ: values.value }];
    return [];
  });

  /** Where a pointer is on the plane, snapped to halves (or tenths, with Shift). */
  const pointOn = (event: PointerEvent): Vector => {
    const box = svg!.getBoundingClientRect();
    const scale = (2 * R) / Math.min(box.width, box.height);
    const [cx, cy] = [box.left + box.width / 2, box.top + box.height / 2];
    const step = event.shiftKey ? 0.1 : 0.5;
    const snap = (n: number) => Math.round(Math.round(n / step) * step * 1000) / 1000;
    return [snap((event.clientX - cx) * scale), snap(-(event.clientY - cy) * scale)];
  };

  type Grip = { kind: "î" | "ĵ" } | { kind: "vector"; id: string };
  let grip: Grip | undefined;

  const grab = (event: PointerEvent, which: Grip) => {
    if (readonly) return;
    event.preventDefault();
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    grip = which;
    // Dragging shows A itself, not part of the way there.
    cancelAnimationFrame(playing);
    t = 1;
    documents.markActive(entry);
  };
  const drag = (event: PointerEvent) => {
    if (!grip) return;
    const point = pointOn(event);
    if (grip.kind === "vector") draggedVector = { id: grip.id, at: point };
    else {
      const [i, j] = columns(matrix);
      dragged = grip.kind === "î" ? fromColumns(point, j) : fromColumns(i, point);
    }
  };
  const drop = () => {
    if (!grip) return;
    if (grip.kind === "vector" && draggedVector) moveVector(draggedVector.id, draggedVector.at);
    else if (dragged) writeMatrix(dragged);
    grip = undefined;
    dragged = undefined;
    draggedVector = undefined;
  };

  const copied = $state({ when: 0 });
  const code = $derived(numpy(matrix, vectors));
  const copy = async () => {
    await navigator.clipboard?.writeText(code);
    copied.when = Date.now();
    setTimeout(() => (copied.when = 0), 1500);
  };

  const inv = $derived(inverse(matrix));
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="matrix"
  data-region="matrix"
  bind:this={root}
  onpointerdown={() => documents.markActive(entry)}
  onfocusin={() => documents.markActive(entry)}
>
  <header>
    <input
      class="title"
      placeholder="Untitled transformation"
      disabled={readonly}
      aria-label="Title"
      data-region="matrix-title"
      use:field={{ key: "title", read: (from) => from.title, path: () => ["title"] }}
    />
    {#if problems.length > 0}
      <p class="problem" data-region="matrix-problem">
        The file's text has a problem on line {problems[0].line}: {problems[0].message}. This is the matrix as it last read cleanly.
      </p>
    {/if}
  </header>

  <div class="body">
    <figure class="plane">
      <svg
        bind:this={svg}
        viewBox="{-R} {-R} {2 * R} {2 * R}"
        role="img"
        aria-label="The plane under A: {kind(matrix)}"
        data-region="plane"
        onpointermove={drag}
        onpointerup={drop}
        onpointercancel={drop}
      >
        <defs>
          <!-- In the plane's units, not the stroke's (the viewBox is only 10 across), and one per color. -->
          {#each [["i", "var(--i)"], ["j", "var(--j)"], ["v", "var(--v)"], ["t", "var(--t)"]] as [name, color] (name)}
            <marker
              id="head-{entry}-{name}"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerUnits="userSpaceOnUse"
              markerWidth="0.32"
              markerHeight="0.32"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L10,5 L0,10 z" fill={color} />
            </marker>
          {/each}
        </defs>

        <!-- The plane before A: still there, faint, to compare with. -->
        {#each { length: 2 * R + 1 } as _, n (n)}
          <line class="before" x1={n - R} y1={-R} x2={n - R} y2={R} />
          <line class="before" x1={-R} y1={n - R} x2={R} y2={n - R} />
        {/each}

        <!-- The unit square, carried: its area is det A, and its color says whether A flips the plane. -->
        <polygon
          class="square"
          data-sign={Math.abs(area) < 1e-9 ? "zero" : area > 0 ? "plus" : "minus"}
          points="0,0 {at(basis[0])} {at([basis[0][0] + basis[1][0], basis[0][1] + basis[1][1]])} {at(basis[1])}"
        />

        {#each lines as line, n (n)}
          <line class="after" class:axis={line.axis} x1={sx(line.from[0])} y1={sy(line.from[1])} x2={sx(line.to[0])} y2={sy(line.to[1])} />
        {/each}

        {#if t === 1}
          {#each eigenLines as { along, λ }, n (n)}
            <line class="eigen" x1={sx(-20 * along[0])} y1={sy(-20 * along[1])} x2={sx(20 * along[0])} y2={sy(20 * along[1])} />
            <text class="eigen-label" x={sx(4.2 * along[0])} y={sy(4.2 * along[1]) - 0.15}>λ = {format(λ)}</text>
          {/each}
        {/if}

        <!-- Each vector: where it starts (dashed) and where A sends it. -->
        {#each vectors as vector (vector.id)}
          {@const image = apply(shown, [vector.x, vector.y])}
          <g class="vector" data-region="vector" data-id={vector.id} data-tutor={vector.by === "tutor"}>
            <line class="v-before" x1="0" y1="0" x2={sx(vector.x)} y2={sy(vector.y)} />
            <line class="v-after" x1="0" y1="0" x2={sx(image[0])} y2={sy(image[1])} marker-end="url(#head-{entry}-{vector.by === 'tutor' ? 't' : 'v'})" />
            <text x={sx(image[0]) + 0.15} y={sy(image[1]) - 0.15}>A{vector.label || vector.id}</text>
            <circle
              class="grip v-grip"
              cx={sx(vector.x)}
              cy={sy(vector.y)}
              r="0.14"
              data-region="vector-grip"
              onpointerdown={(event) => grab(event, { kind: "vector", id: vector.id })}
            />
            <text class="faint" x={sx(vector.x) + 0.15} y={sy(vector.y) + 0.35}>{vector.label || vector.id}</text>
          </g>
        {/each}

        <!-- A's columns: where î and ĵ land. Drag them to change A. -->
        {#each [{ name: "î" as const, tip: basis[0] }, { name: "ĵ" as const, tip: basis[1] }] as { name, tip } (name)}
          <g class="basis" data-basis={name}>
            <line x1="0" y1="0" x2={sx(tip[0])} y2={sy(tip[1])} marker-end="url(#head-{entry}-{name === 'î' ? 'i' : 'j'})" />
            <circle
              class="grip"
              cx={sx(tip[0])}
              cy={sy(tip[1])}
              r="0.18"
              data-region="basis-grip"
              data-basis={name}
              onpointerdown={(event) => grab(event, { kind: name })}
            />
            <text x={sx(tip[0]) + 0.2} y={sy(tip[1]) + 0.1}>A{name}</text>
          </g>
        {/each}
      </svg>
      <figcaption>
        <label class="slider">
          <span>I</span>
          <input type="range" min="0" max="1" step="0.01" bind:value={t} aria-label="From the identity to A" data-region="matrix-t" />
          <span>A</span>
        </label>
        <button type="button" onclick={play} data-region="matrix-play">▶ Play</button>
        <span class="hint">{readonly ? "" : "Drag a dot. Shift for tenths."}</span>
      </figcaption>
    </figure>

    <aside class="panel">
      <section class="numbers">
        <div class="grid" data-region="matrix-entries">
          <span class="bracket">A =</span>
          <div class="cells">
            {#each [0, 1] as const as row (row)}
              {#each [0, 1] as const as column (column)}
                <input
                  type="number"
                  step="0.1"
                  class:i={column === 0}
                  class:j={column === 1}
                  value={format(matrix[row][column])}
                  disabled={readonly}
                  aria-label="row {row + 1}, column {column + 1}"
                  data-focus-key="cell:{row}{column}"
                  onchange={(event) => setEntry(row, column, event.currentTarget.value)}
                />
              {/each}
            {/each}
          </div>
        </div>
        <p class="columns">Columns: î lands on <b class="i">{formatVector([matrix[0][0], matrix[1][0]])}</b>, ĵ on <b class="j">{formatVector([matrix[0][1], matrix[1][1]])}</b></p>
        {#if !readonly}
          <div class="presets">
            {#each PRESETS as preset (preset.name)}
              <button type="button" onclick={() => writeMatrix(preset.matrix)}>{preset.name}</button>
            {/each}
          </div>
        {/if}
      </section>

      <section class="facts" data-region="matrix-facts">
        <p class="kind">It is {kind(matrix)}.</p>
        <dl>
          <dt>det A</dt>
          <dd data-region="matrix-det">{format(det(matrix))}</dd>
          <dt>trace</dt>
          <dd>{format(trace(matrix))}</dd>
          <dt>eigen</dt>
          <dd>{describeEigen(matrix)}</dd>
          <dt>A⁻¹</dt>
          <dd>
            {#if inv}
              {formatMatrix(inv)}
              {#if !readonly}<button type="button" class="small" onclick={() => writeMatrix(inv)}>use it</button>{/if}
            {:else}
              none: det A is 0
            {/if}
          </dd>
        </dl>
      </section>

      <section class="vectors">
        <h3>Vectors</h3>
        {#each vectors as vector (vector.id)}
          {@const image = apply(matrix, [vector.x, vector.y])}
          <div class="row" data-region="vector-row" data-id={vector.id}>
            <input
              class="label"
              disabled={readonly}
              aria-label="Name of vector {vector.id}"
              use:field={{ key: `label:${vector.id}`, read: (from) => from.vectors.find((one) => one.id === vector.id)?.label, path: labelPath(vector.id) }}
            />
            <span>=</span>
            <input type="number" step="0.5" value={format(vector.x)} disabled={readonly} aria-label="x" onchange={(event) => setCoordinate(vector.id, "x", event.currentTarget.value)} />
            <input type="number" step="0.5" value={format(vector.y)} disabled={readonly} aria-label="y" onchange={(event) => setCoordinate(vector.id, "y", event.currentTarget.value)} />
            <span class="image">→ A·{vector.label || vector.id} = {formatVector(image)}</span>
            {#if vector.by === "tutor"}<span class="by">tutor</span>{/if}
            {#if !readonly}<button type="button" class="small" aria-label="Remove {vector.label || vector.id}" onclick={() => removeVector(vector.id)}>✕</button>{/if}
          </div>
        {/each}
        {#if !readonly}<button type="button" class="small" onclick={addVector} data-region="add-vector">+ vector</button>{/if}
      </section>

      <section class="code">
        <h3>
          In NumPy
          <button type="button" class="small" onclick={copy}>{copied.when ? "Copied" : "Copy"}</button>
        </h3>
        <pre data-region="matrix-numpy">{code}</pre>
        <p class="hint">Paste it into a <code>.py</code> file and Run: each comment is what this page says it will print.</p>
      </section>

      <section class="notes">
        <h3>Notes</h3>
        <textarea
          rows="3"
          placeholder="What do you notice?"
          disabled={readonly}
          data-region="matrix-notes"
          use:field={{ key: "notes", read: (from) => from.notes, path: () => ["notes"] }}
        ></textarea>
      </section>
    </aside>
  </div>
</div>

<style>
  .matrix {
    --i: #2f7d4f;
    --j: #c0392b;
    --v: #3b6fd8;
    --t: #8e44ad;
    height: 100%;
    overflow: auto;
    padding: 12px clamp(12px, 3vw, 32px) 40px;
    font-size: 14px;
    color: var(--foreground);
    background: var(--background);
  }
  header {
    margin-bottom: 8px;
  }
  .title {
    width: 100%;
    font-size: 20px;
    font-weight: 700;
    border: none;
    background: transparent;
    padding: 4px 0;
  }
  .body {
    display: flex;
    flex-wrap: wrap;
    gap: 20px;
    align-items: flex-start;
  }
  .plane {
    flex: 1 1 320px;
    /* Square, and never taller than the space under the title. */
    max-width: min(560px, calc(100vh - 220px));
    min-width: 260px;
    margin: 0;
  }
  svg {
    width: 100%;
    aspect-ratio: 1;
    display: block;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--background);
    touch-action: none;
    user-select: none;
  }
  svg line {
    vector-effect: non-scaling-stroke;
  }
  .before {
    stroke: var(--muted-foreground);
    stroke-opacity: 0.18;
    stroke-width: 1;
  }
  .after {
    stroke: var(--v);
    stroke-opacity: 0.35;
    stroke-width: 1;
  }
  .after.axis {
    stroke: var(--foreground);
    stroke-opacity: 0.6;
    stroke-width: 1.5;
  }
  .square {
    stroke: none;
  }
  .square[data-sign="plus"] {
    fill: color-mix(in srgb, #f1c40f 30%, transparent);
  }
  .square[data-sign="minus"] {
    fill: color-mix(in srgb, #9b59b6 30%, transparent);
  }
  .eigen {
    stroke: #e67e22;
    stroke-width: 1.5;
    stroke-dasharray: 6 4;
  }
  .eigen-label {
    fill: #e67e22;
  }
  text {
    font-size: 0.3px;
    font-family: ui-monospace, Menlo, monospace;
    fill: var(--foreground);
    pointer-events: none;
  }
  text.faint {
    fill: var(--muted-foreground);
  }
  .basis line {
    stroke: currentColor;
    stroke-width: 3;
  }
  .basis[data-basis="î"] {
    color: var(--i);
  }
  .basis[data-basis="ĵ"] {
    color: var(--j);
  }
  .basis text {
    fill: currentColor;
    font-weight: 700;
  }
  .grip {
    fill: currentColor;
    stroke: var(--background);
    stroke-width: 0.04;
    cursor: grab;
  }
  .vector {
    color: var(--v);
  }
  .vector[data-tutor="true"] {
    color: var(--t);
  }
  .v-before {
    stroke: currentColor;
    stroke-opacity: 0.5;
    stroke-width: 1.5;
    stroke-dasharray: 3 3;
  }
  .v-after {
    stroke: currentColor;
    stroke-width: 2.5;
  }
  .v-grip {
    fill: var(--background);
    stroke: currentColor;
    stroke-width: 0.05;
  }
  .vector text {
    fill: currentColor;
  }
  figcaption {
    display: flex;
    gap: 12px;
    align-items: center;
    margin-top: 8px;
    flex-wrap: wrap;
  }
  .slider {
    display: flex;
    gap: 6px;
    align-items: center;
    font-family: ui-monospace, Menlo, monospace;
  }
  .hint {
    font-size: 12px;
    color: var(--muted-foreground);
  }
  .panel {
    flex: 1 1 280px;
    /* Its long lines of code scroll, rather than pushing it under the plane. */
    min-width: 0;
    grid-template-columns: minmax(0, 1fr);
    max-width: 520px;
    display: grid;
    gap: 14px;
  }
  h3 {
    font-weight: 700;
    margin: 0 0 6px;
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .grid {
    display: flex;
    gap: 10px;
    align-items: center;
  }
  .bracket {
    font-family: ui-monospace, Menlo, monospace;
    font-size: 18px;
  }
  .cells {
    display: grid;
    grid-template-columns: 80px 80px;
    gap: 6px;
    padding: 6px 10px;
    border-left: 2px solid var(--foreground);
    border-right: 2px solid var(--foreground);
    border-radius: 6px;
  }
  input[type="number"] {
    width: 100%;
    padding: 4px 6px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--background);
    font-family: ui-monospace, Menlo, monospace;
  }
  .cells input.i {
    border-color: var(--i);
  }
  .cells input.j {
    border-color: var(--j);
  }
  b.i {
    color: var(--i);
  }
  b.j {
    color: var(--j);
  }
  .columns {
    margin: 6px 0;
    font-size: 13px;
  }
  .presets {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  button {
    padding: 3px 10px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--muted);
    font-size: 12.5px;
  }
  button.small {
    padding: 1px 8px;
    font-size: 12px;
  }
  .kind {
    font-weight: 600;
    margin: 0 0 6px;
  }
  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 2px 12px;
    margin: 0;
    font-size: 13px;
  }
  dt {
    color: var(--muted-foreground);
    font-family: ui-monospace, Menlo, monospace;
  }
  dd {
    margin: 0;
    font-family: ui-monospace, Menlo, monospace;
  }
  .row {
    display: grid;
    grid-template-columns: 60px auto 64px 64px 1fr auto auto;
    gap: 6px;
    align-items: center;
    margin-bottom: 4px;
  }
  .row .label {
    padding: 3px 6px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--background);
    font-family: ui-monospace, Menlo, monospace;
  }
  .image {
    font-family: ui-monospace, Menlo, monospace;
    font-size: 12.5px;
    color: var(--v);
    white-space: nowrap;
  }
  .by {
    font-size: 11px;
    color: #8e44ad;
  }
  pre {
    background: var(--muted);
    padding: 8px 12px;
    border-radius: 6px;
    overflow-x: auto;
    font-family: ui-monospace, Menlo, monospace;
    font-size: 12.5px;
    margin: 0;
  }
  textarea {
    width: 100%;
    padding: 6px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--background);
    font: inherit;
  }
  .problem {
    margin: 6px 0;
    padding: 6px 10px;
    border-radius: 6px;
    font-size: 13px;
    background: color-mix(in srgb, #c0392b 10%, transparent);
  }
</style>

<!--
  TESTS. What the panel says and draws for the matrix in the file, and that
  what a person types writes only what changed.
-->
{#snippet showsTheMatrix(MatrixView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  <div bind:this={pocket.root}>
    <MatrixView entry="entry-1" path="shear.matrix" text={h.textOf(h.SHEAR)} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.det(pocket.root)).toBe("1"));
    expect(h.kindOf(pocket.root)).toBe("It is a shear: one line stays put and the rest slide along it.");
    expect(h.entries(pocket.root)).toEqual(["1", "1", "0", "1"]);
    expect(h.vectorIds(pocket.root)).toEqual(["v"]);
    expect(h.numpyOf(pocket.root)).toContain("print(A @ v)                   # (3, 2)");
  })}
{/snippet}

{#snippet typingAnEntryWritesIt(MatrixView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const text = h.textOf(h.SHEAR)}
  <div bind:this={pocket.root}>
    <MatrixView entry="entry-1" path="shear.matrix" {text} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.det(pocket.root)).toBe("1"));
    h.typeEntry(pocket.root, 1, "0");
    await waitFor(() => expect(h.fileOf(text).matrix).toEqual([[1, 0], [0, 1]]));
    await waitFor(() => expect(h.kindOf(pocket.root)).toBe("It is the identity: nothing moves."));
  })}
{/snippet}

{#snippet anEmptyFileIsTheIdentity(MatrixView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const text = h.emptyText()}
  <div bind:this={pocket.root}>
    <MatrixView entry="entry-1" path="new.matrix" {text} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.fileOf(text).matrix).toEqual([[1, 0], [0, 1]]));
    expect(h.fileOf(text).vectors).toEqual([]);
  })}
{/snippet}
