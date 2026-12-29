/**
 * What this service sends the backend and reads from it is written twice: in
 * `src/backend.ts` here, and in `backend/routes/internal_documents.py` and
 * `backend/wsfs/host.py` there. `backend-shapes.json` is the backend's own
 * account of its shapes (written by `python -m scripts.write_backend_shapes`
 * in `backend/`, where a test fails when it is out of date). This holds what
 * the service really sends, and what the tests' backend answers, to it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import * as Y from "yjs";

import { readToken, type Pass } from "../src/token.ts";
import { ROOM, until, World, type FakeBackend } from "./people.ts";

type Schema = {
  $ref?: string;
  $defs?: Record<string, Schema>;
  anyOf?: Schema[];
  type?: string;
  format?: string;
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
};
const SHAPES = JSON.parse(readFileSync(new URL("backend-shapes.json", import.meta.url), "utf8")) as Record<string, Schema>;
/** What the backend's own code made: a token it signed with `secret`, and what it posts to this service. */
type Examples = { secret: string; token: string; pass: Pass; pull: unknown; close: { user: string | null }[] };
const EXAMPLES = (SHAPES as { examples?: Examples }).examples;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** What is wrong with `value` as `schema` has it, as much of JSON Schema as pydantic writes. Nothing: it fits. */
const faults = (schema: Schema, value: unknown, defs: Record<string, Schema>, at: string): string[] => {
  if (schema.$ref !== undefined) return faults(defs[schema.$ref.split("/").at(-1) as string] as Schema, value, defs, at);
  if (schema.anyOf !== undefined) {
    const each = schema.anyOf.map((one) => faults(one, value, defs, at));
    return each.some((found) => found.length === 0) ? [] : [`${at}: fits none of ${schema.anyOf.length}: ${each.flat().join("; ")}`];
  }
  if (schema.const !== undefined) return value === schema.const ? [] : [`${at}: not ${JSON.stringify(schema.const)}`];
  if (schema.enum !== undefined) return schema.enum.includes(value) ? [] : [`${at}: ${JSON.stringify(value)} is none of ${JSON.stringify(schema.enum)}`];
  const is: Record<string, boolean> = {
    null: value === null,
    string: typeof value === "string",
    boolean: typeof value === "boolean",
    integer: Number.isInteger(value),
    number: typeof value === "number",
    array: Array.isArray(value),
    object: typeof value === "object" && value !== null && !Array.isArray(value),
  };
  if (schema.type !== undefined && is[schema.type] !== true) return [`${at}: ${JSON.stringify(value)} is no ${schema.type}`];
  if (schema.format === "uuid" && !UUID.test(value as string)) return [`${at}: ${value} is no uuid`];
  if (schema.type === "array" && schema.items !== undefined)
    return (value as unknown[]).flatMap((one, n) => faults(schema.items as Schema, one, defs, `${at}[${n}]`));
  if (schema.type !== "object" || schema.properties === undefined) return [];
  const { properties, required = [] } = schema;
  const given = value as Record<string, unknown>;
  return [
    ...required.filter((name) => !(name in given)).map((name) => `${at}.${name}: missing`),
    // Which the backend would pass over without a word.
    ...Object.keys(given).filter((name) => !(name in properties)).map((name) => `${at}.${name}: the backend knows no such thing`),
    ...Object.entries(given).flatMap(([name, one]) => (name in properties ? faults(properties[name] as Schema, one, defs, `${at}.${name}`) : [])),
  ];
};
const fits = (name: string, value: unknown) => {
  const schema = SHAPES[name];
  assert.ok(schema !== undefined, `backend-shapes.json has no ${name}`);
  assert.deepEqual(faults(schema, value, schema.$defs ?? {}, name), []);
};

let world: World;
let backend: FakeBackend;
beforeEach(async () => {
  world = await new World().start();
  backend = world.backend;
});
afterEach(() => world.stop());

test("what is stored, and what is asked of a write, is as the backend has it", async () => {
  const ada = world.join("ada");
  await until("open", ada.isSent);
  backend.handIn(Y.encodeStateAsUpdate(ada.doc));
  backend.write(4, "two\n");
  await world.service.documents.pull(ROOM);
  ada.type(0, "typed ");
  await until("all of it stored", () => backend.text === "typed one\ntwo\n" && backend.waiting.length === 0);
  assert.ok(backend.stores.some(({ wrote }) => wrote !== null) && backend.stores.some(({ absorbed }) => absorbed.length > 0));
  for (const store of backend.stores) fits("StoreRequest", store);
  assert.equal(backend.merged.length, 1);
  for (const asked of backend.merged) fits("MergeRequest", asked);
});

test("the tests' backend answers as the backend does", async () => {
  backend.handIn(Y.encodeStateAsUpdate(new Y.Doc()));
  backend.write(4, "two\n");
  const { updates } = backend.document as { updates: unknown[] };
  assert.equal(updates.length, 2);
  for (const row of updates) fits("HandedIn", row);
  fits("StoredDocument", backend.document);
  fits("StoreAnswer", { updates, includes: backend.includes });
  backend.missedMs = 0;
  const waiting = await world.service.documents.sweep().then(() => backend.listed);
  assert.equal(waiting.length, 1);
  for (const one of waiting) fits("Waiting", one);
  await world.service.documents.pull(ROOM);
  await until("asked where the write goes", () => backend.answeredMerge !== undefined);
  fits("MergeAnswer", backend.answeredMerge);
  backend.mood = "deleted";
  fits("StoredDocument", backend.document);
  assert.equal((backend.document as { includes: unknown }).includes, null);
});

test("no shape here names something the backend's has not", () => {
  // Each of these is read in `src/`: were one gone from the backend's shape, nothing above would say so.
  const read: Record<string, string[]> = {
    StoredDocument: ["state", "seed", "revision", "updates", "includes"],
    HandedIn: ["key", "kind", "update", "base", "after"],
    StoreAnswer: ["updates", "includes"],
    MergeAnswer: ["edits"],
    Waiting: ["entry", "name", "since"],
  };
  for (const [name, fields] of Object.entries(read))
    assert.deepEqual(fields.filter((field) => !(field in (SHAPES[name]?.properties ?? {}))), [], name);
});

test("a token the backend signed is read here, every word of it", () => {
  assert.ok(EXAMPLES !== undefined, "backend-shapes.json has no examples");
  const { secret, token, pass } = EXAMPLES;
  assert.deepEqual(Object.keys(pass).sort(), ["exp", "room", "user", "write"]);
  assert.deepEqual(readToken(secret, token, pass.room), pass);
  assert.equal(readToken(`${secret}.`, token, pass.room), undefined);
});

test("what the backend posts to tell this service of a document is taken", async () => {
  assert.ok(EXAMPLES !== undefined, "backend-shapes.json has no examples");
  const { pull, close } = EXAMPLES;
  assert.deepEqual((await world.ask("pull", pull)).status, 200);
  const [everybody, one] = [close.find(({ user }) => user === null), close.find(({ user }) => user !== null)];
  assert.ok(everybody !== undefined && one !== undefined && one.user !== null);
  for (const body of close) assert.deepEqual(Object.keys(body), ["user"]);
  // Somebody the backend's example names, and somebody else.
  const [named, other] = [world.join(one.user), world.join("ada")];
  await until("open", () => named.isSent() && other.isSent());
  assert.equal((await world.ask("close", one)).status, 200);
  await until("the one is told", () => named.closed.includes("access-changed"));
  assert.deepEqual(other.closed, []);
  assert.equal((await world.ask("close", everybody)).status, 200);
  await until("everybody is told", () => other.closed.includes("document-over"));
});
