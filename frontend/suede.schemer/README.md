# suede.schemer, vendored

A copy of the `release` branch of
[suede.schemer](https://github.com/pmalacho-mit/suede.schemer) at the commit
`.gitrepo` names: a Svelte 5 library that draws a JSON Schema as a form. The
upstream README (on its `main` branch) says how to use it. This app draws the
files it acts on with it (`src/lib/editors/settings/`).

What it looks for beside itself (`.suede/.dependencies/`) is linked to the
copies this app already has: `../suede.nests.schemer` is `../suede.nests`, and
`../suede.sweater-vest.schemer` is `../suede.sweater-vest` (a few commits newer
than the one its record names, which only adds an install script). Its own
tests run in this app's Vitest suite.

## Changes here

- **The array buttons go through the model.** `SchemaModel` has two more
  methods, `insert(node, index, value)` and `removeAt(node, index)`, and the
  push, insert and splice actions (`components/defaults/common.ts`) call them,
  where they used to change the array `model.get` handed back. So a model
  that keeps its data somewhere else (the settings editor's writes into a
  shared JSON text) sees every change by overriding `set`, `remove`,
  `insert` and `removeAt`. A plain `Model` behaves as before.
- **A union's default goes only to the variants it fits** (`variant` in
  `nodes.ts`). It went to each, so pydantic's `x: str | None = None`
  (`anyOf` a string and a null, `default: null`) gave the string variant a
  null default, and `root` threw "Invalid default value" for the whole
  schema.

Everything else is as upstream has it.
