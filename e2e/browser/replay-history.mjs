/**
 * Replays what a storm recorded (`RECORD=<path>`): each tab's history of one
 * file's document, update by update, to find WHO first broke the text.
 *
 *   RECORD=/tmp/run.json PEOPLE=3 ONLY=molecule node e2e/browser/storm.mjs
 *   node e2e/browser/replay-history.mjs /tmp/run.molecule.json          # where each tab's text stopped reading
 *   node e2e/browser/replay-history.mjs /tmp/run.molecule.json around   # and the updates either side of it
 *
 * Every update is attributed by the Yjs client that made its content: one of
 * the tabs (and, for that tab's own, what made it -- `settling`,
 * `repairing`, `tidying`, `structured`, ...), or NOT a tab, which is the
 * server carrying a stored write into the room. That last is how the molecule
 * storms' corruption was found: the first text that did not read came from
 * the server, not from any tab.
 */
import { readFileSync } from "node:fs";
import * as Y from "../../frontend/node_modules/yjs/dist/yjs.mjs";

const [, , path, mode = "summary"] = process.argv;
if (!path) {
  console.log("usage: node e2e/browser/replay-history.mjs <recording.json> [around]");
  process.exit(2);
}
const recording = JSON.parse(readFileSync(path, "utf8"));
const reads = (text) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};
const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
/** What changed between two texts: one span, from the first difference to the last. */
const change = (before, after) => {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { at: start, removed: before.slice(start, before.length - end), inserted: after.slice(start, after.length - end) };
};
const short = (text, most = 140) => JSON.stringify(text).slice(0, most);

const tabs = new Set(recording.histories.flatMap((history) => Object.values(history).flatMap((log) => log.map((one) => one.client))));
const finals = [];
recording.histories.forEach((history, n) => {
  const name = recording.names[n];
  for (const [entry, log] of Object.entries(history)) {
    const doc = new Y.Doc({ gc: false });
    const text = doc.getText("content");
    let before = "";
    let lastReading = -1;
    let firstBreak;
    const steps = log.map((one, i) => {
      const update = bytes(one.update);
      const makers = [...new Set(Y.decodeUpdate(update).structs.map((struct) => struct.id.client))];
      Y.applyUpdate(doc, update);
      const after = text.toString();
      const by = makers.some((client) => !tabs.has(client)) ? "SERVER" : one.local ? `${name}:${one.by}` : `from ${makers.map((client) => recording.names[recording.histories.findIndex((h) => Object.values(h).some((l) => l.some((r) => r.client === client)))] ?? client).join(",") || "deletions"}`;
      const step = { i, t: one.t - log[0].t, by, ok: reads(after), ...change(before, after) };
      if (step.ok) lastReading = i;
      else if (firstBreak === undefined && i > 0 && reads(before)) firstBreak = step;
      before = after;
      return step;
    });
    finals.push(before);
    console.log(`${name} ${entry}: ${log.length} updates; last reading at #${lastReading}; final text reads: ${reads(before)}; same as the stored file: ${before === recording.file}`);
    if (firstBreak) console.log(`  first broken by #${firstBreak.i} (+${firstBreak.t} ms) ${firstBreak.by}: at ${firstBreak.at} -${short(firstBreak.removed)} +${short(firstBreak.inserted)}`);
    const servers = steps.filter((step) => step.by === "SERVER");
    if (servers.length) console.log(`  the server wrote ${servers.length} update(s) into the room: #${servers.map((step) => step.i).join(", #")}`);
    if (mode === "around" && firstBreak)
      for (const step of steps.slice(Math.max(0, firstBreak.i - 4), firstBreak.i + 6))
        console.log(`    #${step.i} +${step.t} ${step.by} reads=${step.ok} @${step.at} -${short(step.removed, 100)} +${short(step.inserted, 100)}`);
  }
});
console.log(`every tab ends on the same text: ${finals.every((one) => one === finals[0])}`);
