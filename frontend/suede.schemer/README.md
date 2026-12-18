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
- **A union of titled single values is one select** (`titledChoice` in
  `nodes.ts`). Each branch a `const` or an `enum` of one, with its `title`
  (`{ "const": "never", "title": "Never" }`), makes an `enum` node with
  `labels`, so the field is one drop-down of those titles. It was a choice of
  "Type" (by title), then a select of the one value the type allowed.
- **An enum offering null shows "not set" as that choice** (`enumShown`,
  `onEnumChange` in `components/defaults/common.ts`, and `Field.svelte`). Left
  out of the data, it is that choice, chosen; it has no opt-in or opt-out
  button; and choosing null for an optional field leaves the field out rather
  than writing `null`.
- **A value or null is that value, optional** (`variant` in `nodes.ts`).
  pydantic's `x: str | None = None` is drawn as the string, opted in and out
  like any optional field, not as a choice between a string and a null.

Everything else is as upstream has it.
