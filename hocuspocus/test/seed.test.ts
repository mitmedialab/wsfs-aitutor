import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";

import { buildSeed } from "../src/seed.ts";
import { encode, NAME, textOf } from "./people.ts";

test("a seed is the same bytes everywhere: the frontend's test holds these too", () => {
  assert.equal(encode(buildSeed(NAME, "héllo\r\nwörld 🎉\rend")), "AQHN14qRAgAEAQdjb250ZW50FmjDqWxsbwp3w7ZybGQg8J+OiQplbmQA");
  assert.equal(encode(buildSeed(NAME, "")), "AAA=");
});

test("a file seeded here and in a browser says its text once", () => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, buildSeed(NAME, "one\r\ntwo\r\n"));
  Y.applyUpdate(doc, buildSeed(NAME, "one\ntwo\n"));
  assert.equal(textOf(doc), "one\ntwo\n");
});
