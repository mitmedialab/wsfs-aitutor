# Linear transformations (`.matrix`)

A `.matrix` file is a 2x2 matrix, and the editor draws it as **what it does
to the plane**. The grid bends the way A says. The tips of A's two columns
(where î and ĵ land) are dots you can drag, and the numbers follow. Type the
numbers instead and the picture follows. It is for learning linear algebra
the way it shows up in Python: every number on screen is also in the NumPy
code beside it, with what NumPy will print as a comment on each line. Paste
that code into a `.py` file and Run: NumPy loads in the browser, and the two
can be compared line for line.

What it shows:

- **The grid, before and after.** The faint grid is the plane before A; the
  blue one is after. The slider (and **▶ Play**) moves from the identity to A,
  `between` in `linear.ts`. The slider is this tab's alone and is not saved.
- **The unit square, carried.** Its area is |det A|. Yellow means A keeps the
  plane's orientation; purple means it flips it (det < 0). When det is 0 the
  square is flat and A has no inverse.
- **Eigenvector lines** (orange, dashed): the lines A only stretches, each
  labeled with its λ. A rotation has none; a shear has one.
- **Vectors.** Each is drawn where it starts (dashed, with a hollow dot to
  drag) and where A sends it (solid, labeled `Av`).
- **What it is**, in words: a rotation by 30°, a reflection across the line
  at 45°, a shear, a squash, and so on (`kind`). Also det, trace,
  eigenvalues and the inverse; **use it** sets A to A⁻¹, to see it undo.

## The file

```json
{
  "title": "A shear",
  "notes": "Which line stays put?",
  "matrix": [[1, 1], [0, 1]],
  "vectors": [{ "id": "v", "label": "v", "x": 1, "y": 2, "by": "" }]
}
```

`matrix` is **row by row**, as `np.array` takes it, so its **columns** are
where î and ĵ land. A vector the tutor adds has `"by": "tutor"` and is drawn
in purple. A file that is missing something (a hand-written one) is read as
far as it goes: the identity's entries fill in for missing numbers.

Two people can work on one file at once. The title, the notes and a vector's
label merge by character. A number is one person's or the other's, and a drag
is written once, when it is let go.

## What the tutor sees

`describe` in `format.ts`: the matrix, where î and ĵ land, what kind it is,
det and trace, the eigenvalues and eigenvectors, the inverse, and every
vector's image. All of these come from the same functions that draw the
picture, so the tutor and the student see the same numbers. The tutor can add
or move vectors, or change A, with `edit_document`.

## The code

- `linear.ts`: the mathematics (`apply`, `det`, `eigen`, `inverse`, `kind`,
  `between`) and `numpy`, the code beside the picture. Each has its tests at
  the bottom: `npx vitest run src/lib/editors/matrix`.
- `format.ts`: the file (`MATRIX`: what is text, a tolerant read) and
  `describe`.
- `MatrixView.svelte`: the editor, and its tests (snippets at the bottom).

## Ideas for a first activity

Start a student on `[[1, 0], [0, 1]]` with one vector, and ask:

1. Drag î to (2, 0). What happened to `v`, and what does `print(A @ v)` say?
2. Make a matrix whose square turns purple. What is det A?
3. Find a matrix with no orange lines. What do its eigenvalues look like in
   NumPy?
4. Make det A = 0. What does `np.linalg.inv(A)` do, and why?
