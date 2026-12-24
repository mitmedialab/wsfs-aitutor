/**
 * A 2D linear transformation: a `.matrix` file is JSON -- a 2x2 matrix, and
 * vectors to watch it act on.
 *
 *     { "title": "A shear",
 *       "notes": "Which line stays put?",
 *       "matrix": [[1, 1], [0, 1]],
 *       "vectors": [{ "id": "v", "label": "v", "x": 1, "y": 2, "by": "" }] }
 *
 * `matrix` is ROW-MAJOR, as `np.array` takes it: its columns are where î and
 * ĵ land (`linear.ts`). A vector's `x`, `y` are where it starts; the editor
 * draws where A sends it. `by` is "tutor" for a vector the tutor added.
 *
 * Text (merging by character when two people type at once): the title, the
 * notes and a vector's label. A number is one side's or the other's.
 */
import type { Format } from "../../json/document";
import type { Json } from "../../json/parse";
import { apply, det, describeEigen, format, formatMatrix, formatVector, inverse, kind, trace, type Matrix } from "./linear";

export type Arrow = { id: string; label: string; x: number; y: number; by: string };

export type Transformation = { title: string; notes: string; matrix: Matrix; vectors: Arrow[] };

const text = (value: unknown) => (typeof value === "string" ? value : "");
const finite = (value: unknown, otherwise: number) => (typeof value === "number" && Number.isFinite(value) ? value : otherwise);
const object = (value: unknown): Record<string, Json> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, Json>) : {};

/** `[[a, b], [c, d]]` from whatever the file holds; the identity's entry for anything missing. */
const readMatrix = (value: unknown): Matrix => {
  const rows = Array.isArray(value) ? value : [];
  const row = (index: number) => (Array.isArray(rows[index]) ? (rows[index] as unknown[]) : []);
  return [
    [finite(row(0)[0], 1), finite(row(0)[1], 0)],
    [finite(row(1)[0], 0), finite(row(1)[1], 1)],
  ];
};

export const MATRIX: Format<Transformation> = {
  policy: {
    text: (path, kind) =>
      kind === "string" &&
      ((path.length === 1 && (path[0] === "title" || path[0] === "notes")) ||
        (path.length === 3 && path[0] === "vectors" && path[2] === "label")),
  },
  keyedLists: [["vectors"]],
  empty: () => ({ title: "", notes: "", matrix: [[1, 0], [0, 1]], vectors: [] }),
  read: (value: Json | undefined): Transformation => {
    const root = object(value);
    const seenIds = new Set<string>();
    const vectors: Arrow[] = [];
    for (const raw of Array.isArray(root.vectors) ? root.vectors : []) {
      const one = object(raw);
      const id = text(one.id);
      if (id === "" || seenIds.has(id)) continue;
      seenIds.add(id);
      vectors.push({ id, label: text(one.label), x: finite(one.x, 0), y: finite(one.y, 0), by: text(one.by) });
    }
    return { title: text(root.title), notes: text(root.notes), matrix: readMatrix(root.matrix), vectors };
  },
};

/** A short random id for a new vector: two people adding one at once make two. */
export const newId = () => Math.random().toString(36).slice(2, 8);

/** What to call a new vector: v1, v2, ... the first not taken. */
export const freshLabel = (vectors: readonly Pick<Arrow, "id" | "label">[]) => {
  const used = new Set(vectors.flatMap(({ id, label }) => [id, label]));
  for (let n = 1; ; n++) if (!used.has(`v${n}`)) return `v${n}`;
};

/**
 * The transformation in words: what the tutor reads, and what a person
 * would say looking at it. Every number is the editor's own, so the tutor
 * and the picture agree.
 */
export const describe = ({ title, notes, matrix, vectors }: Transformation): string[] => {
  const [[a, b], [c, d]] = matrix;
  const determinant = det(matrix);
  const inv = inverse(matrix);
  const area =
    Math.abs(determinant) < 1e-9
      ? "det 0: areas go to nothing"
      : `det ${format(determinant)}: areas ${Math.abs(determinant) === 1 ? "are kept" : `scale by ${format(Math.abs(determinant))}`}${determinant < 0 ? ", and the plane is flipped over" : ""}`;
  return [
    `Linear transformation: ${title || "untitled"}`,
    `A = ${formatMatrix(matrix)} (row by row): î lands on ${formatVector([a, c])}, ĵ on ${formatVector([b, d])}`,
    `It is ${kind(matrix)}.`,
    `${area}; trace ${format(trace(matrix))}`,
    describeEigen(matrix),
    inv ? `inverse ${formatMatrix(inv)}` : "no inverse",
    ...vectors.map(
      (vector) =>
        `vector ${vector.label || vector.id}${vector.by === "tutor" ? " (the tutor's)" : ""}: ${formatVector([vector.x, vector.y])} goes to ${formatVector(apply(matrix, [vector.x, vector.y]))}`,
    ),
    ...(notes.trim() ? [`notes: ${notes.trim()}`] : []),
  ];
};

import type { Configure, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { crowd } from "./format.harness";

declare namespace MATRIX {
  /** several people at once: every copy ends the same, a file that reads, with every vector nobody removed */
  export type Crowd = Configure<{ timeout: 60_000 }, Table<
    typeof crowd,
    [
      [args: [seeds: 150, rounds: 4, hear: 0.4, people: 5], expected: { wrong: [] }],
      [args: [seeds: 20, rounds: 30, hear: 0.7, people: 3], expected: { wrong: [] }],
    ]
  >>;

  /** a file a person mistyped is read as much as can be: the identity's entries for what is missing, duplicate and id-less vectors left out */
  export type ReadsWhatItCan = Table<
    typeof MATRIX.read,
    [
      [args: [value: {}], expected: { title: ""; notes: ""; matrix: [[1, 0], [0, 1]]; vectors: [] }],
      [
        args: [value: { title: "Half"; matrix: [[0.5]]; vectors: [{ id: "a"; x: 1 }, { id: "a"; x: 2 }, { x: 3 }] }],
        expected: { title: "Half"; notes: ""; matrix: [[0.5, 0], [0, 1]]; vectors: [{ id: "a"; label: ""; x: 1; y: 0; by: "" }] },
      ],
    ]
  >;
}

declare namespace describe {
  /** what the tutor is told */
  export type Words = Table<
    typeof describe,
    [
      [
        args: [
          transformation: {
            title: "A shear";
            notes: "Which line stays put?";
            matrix: [[1, 1], [0, 1]];
            vectors: [{ id: "v"; label: "v"; x: 1; y: 2; by: "" }, { id: "w"; label: "w"; x: -1; y: 0; by: "tutor" }];
          },
        ],
        expected: [
          "Linear transformation: A shear",
          "A = [[1, 1], [0, 1]] (row by row): î lands on (1, 0), ĵ on (1, 1)",
          "It is a shear: one line stays put and the rest slide along it.",
          "det 1: areas are kept; trace 2",
          "eigenvalue 1 (twice), only along (1, 0)",
          "inverse [[1, -1], [0, 1]]",
          "vector v: (1, 2) goes to (3, 2)",
          "vector w (the tutor's): (-1, 0) goes to (-1, 0)",
          "notes: Which line stays put?",
        ],
      ],
      [
        args: [transformation: { title: ""; notes: ""; matrix: [[0, 1], [1, 0]]; vectors: [] }],
        expected: [
          "Linear transformation: untitled",
          "A = [[0, 1], [1, 0]] (row by row): î lands on (0, 1), ĵ on (1, 0)",
          "It is a reflection across the line at 45°.",
          "det -1: areas are kept, and the plane is flipped over; trace 0",
          "eigenvalues 1 along (0.707, 0.707) and -1 along (0.707, -0.707)",
          "inverse [[0, 1], [1, 0]]",
        ],
      ],
    ]
  >;
}
