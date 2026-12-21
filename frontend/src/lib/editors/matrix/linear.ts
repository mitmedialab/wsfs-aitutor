/**
 * The linear algebra of a 2x2 matrix, for the `.matrix` editor: what a
 * matrix does to the plane, said in numbers and in words, and the NumPy that
 * computes the same.
 *
 * A matrix is ROW-MAJOR, `[[a, b], [c, d]]`, exactly as `np.array` takes it.
 * Its COLUMNS are where the basis vectors land: î = (1, 0) goes to (a, c)
 * and ĵ = (0, 1) to (b, d). That is the whole idea the editor is built on:
 * drag î and ĵ, and every other point follows, because (x, y) = x·î + y·ĵ.
 */

export type Vector = [x: number, y: number];
export type Matrix = [[a: number, b: number], [c: number, d: number]];

/** Small enough to be zero: entries are typed or dragged to two decimals. */
const EPSILON = 1e-9;
const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;

export const IDENTITY: Matrix = [
  [1, 0],
  [0, 1],
];

/** A v: x·(first column) + y·(second column). */
export const apply = ([[a, b], [c, d]]: Matrix, [x, y]: Vector): Vector => [a * x + b * y, c * x + d * y];

/** How much A scales areas, and (by its sign) whether it flips the plane over. */
export const det = ([[a, b], [c, d]]: Matrix) => a * d - b * c;

export const trace = ([[a], [, d]]: Matrix) => a + d;

/** Where î and ĵ land: A's columns. */
export const columns = ([[a, b], [c, d]]: Matrix): [i: Vector, j: Vector] => [
  [a, c],
  [b, d],
];

/** The matrix whose columns are `i` and `j`. */
export const fromColumns = ([a, c]: Vector, [b, d]: Vector): Matrix => [
  [a, b],
  [c, d],
];

/** A⁻¹, or `undefined` when A squashes the plane (det 0) and nothing undoes it. */
export const inverse = (m: Matrix): Matrix | undefined => {
  const determinant = det(m);
  if (Math.abs(determinant) < EPSILON) return undefined;
  const [[a, b], [c, d]] = m;
  // `-0 / 2` is -0, which a person never writes and NumPy prints as "-0.".
  const clean = (x: number) => (x === 0 ? 0 : x);
  return [
    [clean(d / determinant), clean(-b / determinant)],
    [clean(-c / determinant), clean(a / determinant)],
  ];
};

/**
 * The way from the identity to A, `t` of the way along: (1 - t)·I + t·A.
 * At 0 nothing has moved; at 1 it is A. Drawn as t goes, it is the plane
 * being carried, which is the picture to have of "a matrix".
 */
export const between = (m: Matrix, t: number): Matrix => {
  const s = 1 - t;
  return [
    [s + t * m[0][0], t * m[0][1]],
    [t * m[1][0], s + t * m[1][1]],
  ];
};

export type Eigen =
  /** Two different real eigenvalues, each with a line it stretches along. */
  | { kind: "two"; values: [number, number]; vectors: [Vector, Vector] }
  /** One eigenvalue, twice, and only one line it keeps (a shear is the example). */
  | { kind: "one line"; value: number; vector: Vector }
  /** A = λI: every vector is an eigenvector. */
  | { kind: "every vector"; value: number }
  /** Complex eigenvalues re ± im·i: no line is kept (a rotation turns them all). */
  | { kind: "complex"; re: number; im: number };

/** A unit vector along `v`, pointing right (or up), so the same line reads the same. */
const direction = ([x, y]: Vector): Vector => {
  const length = Math.hypot(x, y);
  const [ux, uy] = [x / length, y / length];
  return ux < -EPSILON || (Math.abs(ux) < EPSILON && uy < 0) ? [-ux, -uy] : [ux, uy];
};

/** A vector A sends to λ times itself: a solution of (A - λI)v = 0. */
const eigenvectorFor = ([[a, b], [c, d]]: Matrix, λ: number): Vector => {
  if (Math.abs(b) > EPSILON) return direction([b, λ - a]);
  if (Math.abs(c) > EPSILON) return direction([λ - d, c]);
  // Diagonal: the axes themselves.
  return Math.abs(a - λ) < Math.abs(d - λ) ? [1, 0] : [0, 1];
};

/** The eigenvalues and eigenvectors of A: the lines it only stretches. */
export const eigen = (m: Matrix): Eigen => {
  const half = trace(m) / 2;
  const discriminant = half * half - det(m);
  if (discriminant < -EPSILON) return { kind: "complex", re: half, im: Math.sqrt(-discriminant) };
  if (Math.abs(discriminant) <= EPSILON) {
    const [[a, b], [c, d]] = m;
    if (Math.abs(b) < EPSILON && Math.abs(c) < EPSILON && near(a, d)) return { kind: "every vector", value: half };
    return { kind: "one line", value: half, vector: eigenvectorFor(m, half) };
  }
  const root = Math.sqrt(discriminant);
  const values: [number, number] = [half + root, half - root];
  return { kind: "two", values, vectors: [eigenvectorFor(m, values[0]), eigenvectorFor(m, values[1])] };
};

/** A number as a person writes it: at most three decimals, no trailing zeros, never "-0". */
export const format = (n: number) => {
  const rounded = Math.round(n * 1000) / 1000;
  return Object.is(rounded, -0) || rounded === 0 ? "0" : String(rounded);
};

export const formatVector = ([x, y]: Vector) => `(${format(x)}, ${format(y)})`;
export const formatMatrix = ([[a, b], [c, d]]: Matrix) => `[[${format(a)}, ${format(b)}], [${format(c)}, ${format(d)}]]`;

const degrees = (radians: number) => format((radians * 180) / Math.PI);

/**
 * What A does, in words: the name a textbook would give it, where it has
 * one. Checked in the order a person would recognize them.
 */
export const kind = (m: Matrix): string => {
  const [[a, b], [c, d]] = m;
  const determinant = det(m);
  if (near(a, 1) && near(b, 0) && near(c, 0) && near(d, 1)) return "the identity: nothing moves";
  if ([a, b, c, d].every((x) => near(x, 0))) return "the zero matrix: the whole plane goes to the origin";
  if (Math.abs(determinant) < 1e-6) return "a squash: the plane flattens onto a line, so it has no inverse";
  // Columns of length 1 at right angles: lengths and angles are kept.
  const orthonormal = near(a * a + c * c, 1) && near(b * b + d * d, 1) && near(a * b + c * d, 0);
  if (orthonormal && determinant > 0) return `a rotation by ${degrees(Math.atan2(c, a))}°`;
  if (orthonormal) return `a reflection across the line at ${degrees(Math.atan2(c, a) / 2)}°`;
  if (near(b, 0) && near(c, 0)) {
    if (near(a, d)) return `a scaling: everything ${format(a)} times as far from the origin`;
    return `a stretch: x by ${format(a)} and y by ${format(d)}`;
  }
  const values = eigen(m);
  if (values.kind === "one line" && near(values.value, 1)) return "a shear: one line stays put and the rest slide along it";
  if (values.kind === "complex") return "a turn with a stretch: no line through the origin stays where it was";
  if (near(b, c)) return "a stretch along two lines at right angles (it is symmetric)";
  return "a general linear map";
};

/** What A's eigenvalues are, said briefly. */
export const describeEigen = (m: Matrix): string => {
  const values = eigen(m);
  switch (values.kind) {
    case "two":
      return `eigenvalues ${format(values.values[0])} along ${formatVector(values.vectors[0])} and ${format(values.values[1])} along ${formatVector(values.vectors[1])}`;
    case "one line":
      return `eigenvalue ${format(values.value)} (twice), only along ${formatVector(values.vector)}`;
    case "every vector":
      return `eigenvalue ${format(values.value)} for every vector`;
    case "complex":
      return `complex eigenvalues ${format(values.re)} ± ${format(values.im)}i: no real eigenvectors`;
  }
};

/** A Python list literal of `n`: whole numbers without a point, as a person would type them. */
const py = (n: number) => format(n);

/**
 * The same, in NumPy: the code a student would write to check what the
 * picture shows. The comments are what this file computes, so the two can be
 * compared line for line.
 */
export const numpy = (m: Matrix, vectors: { label: string; x: number; y: number }[] = []): string => {
  const [[a, b], [c, d]] = m;
  const width = Math.max(...[a, b, c, d].map((n) => py(n).length));
  const cell = (n: number) => py(n).padStart(width);
  const lines = [
    "import numpy as np",
    "",
    `A = np.array([[${cell(a)}, ${cell(b)}],`,
    `              [${cell(c)}, ${cell(d)}]])`,
    "",
    `print(A[:, 0], A[:, 1])        # where î and ĵ land: ${formatVector([a, c])} ${formatVector([b, d])}`,
  ];
  const names = new Set<string>();
  for (const vector of vectors) {
    const name = /^[A-Za-z_]\w*$/.test(vector.label) && !names.has(vector.label) && vector.label !== "A" ? vector.label : `v${names.size + 1}`;
    names.add(name);
    lines.push(`${name} = np.array([${py(vector.x)}, ${py(vector.y)}])`);
    lines.push(`print(A @ ${name})${" ".repeat(Math.max(1, 20 - name.length))}# ${formatVector(apply(m, [vector.x, vector.y]))}`);
  }
  lines.push(`print(np.linalg.det(A))        # ${format(det(m))}`);
  const values = eigen(m);
  lines.push(
    `print(np.linalg.eigvals(A))    # ${
      values.kind === "two"
        ? `${format(values.values[0])}, ${format(values.values[1])}`
        : values.kind === "complex"
          ? `${format(values.re)} ± ${format(values.im)}j`
          : `${format(values.value)}, ${format(values.value)}`
    }`,
  );
  const inv = inverse(m);
  lines.push(
    inv
      ? `print(np.linalg.inv(A))        # ${formatMatrix(inv)}`
      : "# np.linalg.inv(A) raises LinAlgError: det(A) is 0, so A has no inverse",
  );
  return lines.join("\n");
};

import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace apply {
  /** A v is x times the first column plus y times the second */
  export type ColumnsCombined = Table<
    typeof apply,
    [
      [args: [m: [[1, 1], [0, 1]], v: [1, 2]], expected: [3, 2]],
      [args: [m: [[0, -1], [1, 0]], v: [1, 0]], expected: [0, 1]],
      [args: [m: [[2, 0], [0, 3]], v: [1, 1]], expected: [2, 3]],
    ]
  >;
}

declare namespace det {
  /** the area the unit square becomes, negative when the plane is flipped */
  export type Area = Table<
    typeof det,
    [
      [args: [m: [[2, 0], [0, 3]]], expected: 6],
      [args: [m: [[1, 1], [0, 1]]], expected: 1],
      [args: [m: [[0, 1], [1, 0]]], expected: -1],
      [args: [m: [[1, 2], [2, 4]]], expected: 0],
    ]
  >;
}

declare namespace inverse {
  export type Undoes = Table<
    typeof inverse,
    [
      [args: [m: [[2, 0], [0, 4]]], expected: [[0.5, 0], [0, 0.25]]],
      [args: [m: [[1, 1], [0, 1]]], expected: [[1, -1], [0, 1]]],
      /** a squash has none */
      [args: [m: [[1, 2], [2, 4]]], expected: undefined],
    ]
  >;
}

declare namespace between {
  /** from the identity to A: nothing moved, half way, all the way */
  export type Along = Table<
    typeof between,
    [
      [args: [m: [[3, 2], [0, 5]], t: 0], expected: [[1, 0], [0, 1]]],
      [args: [m: [[3, 2], [0, 5]], t: 0.5], expected: [[2, 1], [0, 3]]],
      [args: [m: [[3, 2], [0, 5]], t: 1], expected: [[3, 2], [0, 5]]],
    ]
  >;
}

declare namespace eigen {
  export type Lines = Table<
    typeof eigen,
    [
      /** a stretch: the axes, by how much each is stretched */
      [args: [m: [[2, 0], [0, 3]]], expected: { kind: "two"; values: [3, 2]; vectors: [[0, 1], [1, 0]] }],
      /** a shear keeps one line, the x axis */
      [args: [m: [[1, 1], [0, 1]]], expected: { kind: "one line"; value: 1; vector: [1, 0] }],
      /** scaling keeps every line */
      [args: [m: [[2, 0], [0, 2]]], expected: { kind: "every vector"; value: 2 }],
      /** a quarter turn keeps none */
      [args: [m: [[0, -1], [1, 0]]], expected: { kind: "complex"; re: 0; im: 1 }],
    ]
  >;
}

declare namespace kind {
  /** what a textbook would call it */
  export type Names = Table<
    typeof kind,
    [
      [args: [m: [[1, 0], [0, 1]]], expected: "the identity: nothing moves"],
      [args: [m: [[0, -1], [1, 0]]], expected: "a rotation by 90°"],
      [args: [m: [[1, 0], [0, -1]]], expected: "a reflection across the line at 0°"],
      [args: [m: [[2, 0], [0, 2]]], expected: "a scaling: everything 2 times as far from the origin"],
      [args: [m: [[3, 0], [0, 0.5]]], expected: "a stretch: x by 3 and y by 0.5"],
      [args: [m: [[1, 1.5], [0, 1]]], expected: "a shear: one line stays put and the rest slide along it"],
      [args: [m: [[1, 2], [2, 4]]], expected: "a squash: the plane flattens onto a line, so it has no inverse"],
      [args: [m: [[2, 1], [1, 2]]], expected: "a stretch along two lines at right angles (it is symmetric)"],
      [args: [m: [[1, -2], [1, 1]]], expected: "a turn with a stretch: no line through the origin stays where it was"],
    ]
  >;
}

declare namespace numpy {
  /** the NumPy that checks the picture, with what it prints beside each line */
  export type Code = Table<
    typeof numpy,
    [
      [
        args: [m: [[1, 1], [0, 1]], vectors: [{ label: "v"; x: 1; y: 2 }]],
        expected: `import numpy as np

A = np.array([[1, 1],
              [0, 1]])

print(A[:, 0], A[:, 1])        # where î and ĵ land: (1, 0) (1, 1)
v = np.array([1, 2])
print(A @ v)                   # (3, 2)
print(np.linalg.det(A))        # 1
print(np.linalg.eigvals(A))    # 1, 1
print(np.linalg.inv(A))        # [[1, -1], [0, 1]]`,
      ],
      /** a squash says why it has no inverse */
      [
        args: [m: [[1, 2], [2, 4]], vectors: []],
        expected: `import numpy as np

A = np.array([[1, 2],
              [2, 4]])

print(A[:, 0], A[:, 1])        # where î and ĵ land: (1, 2) (2, 4)
print(np.linalg.det(A))        # 0
print(np.linalg.eigvals(A))    # 5, 0
# np.linalg.inv(A) raises LinAlgError: det(A) is 0, so A has no inverse`,
      ],
    ]
  >;
}
