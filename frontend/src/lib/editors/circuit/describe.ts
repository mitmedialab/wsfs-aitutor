/**
 * A circuit as a reader -- a model, or a person who cannot see the board --
 * takes it in: what is joined to what, and what every meter would read.
 *
 * Positions alone do not say what is in series and what is in parallel; a
 * model would have to work the grid out. So the description names NODES --
 * the points wire joins into one -- and says each part is between two of
 * them, with the solved current, voltage and power. "Why is my bulb dim"
 * is then a question about this text, which is what models are good at.
 */
import { NAMES, UNITS, reading, type Circuit, type Part } from "./format";
import { glow, key, solve, type Solution } from "./solve";

const letter = (n: number) => (n < 26 ? String.fromCharCode(65 + n) : `N${n}`);

const flow = (part: Part, solution: Solution) => {
  const amps = solution.current.get(part.id) ?? 0;
  if (!Number.isFinite(amps)) return "SHORT CIRCUIT (no limit to the current)";
  if (amps === 0) return "no current";
  const [from, to] = amps > 0 ? [part.from, part.to] : [part.to, part.from];
  return `${reading(Math.abs(amps), "A")} flowing [${from}] -> [${to}]`;
};

/**
 * The circuit in words, for the tutor: its parts by node, with every
 * current, voltage and power, and what is wrong. Solves it unless a
 * solution is given.
 */
export const describe = (circuit: Circuit, solution: Solution = solve(circuit.parts)) => {
  const lines = [`Circuit: ${circuit.title || "(untitled)"}`];
  if (circuit.notes) lines.push(`Notes: ${circuit.notes}`);
  lines.push(
    `${circuit.parts.length} parts on a grid of points [column, row], in the file as parts[i]. Points joined by wire (or a closed switch, or an ammeter) are one NODE; node voltages are measured from a battery's negative end.`,
  );
  const members = new Map<number, string[]>();
  for (const [name, n] of solution.node) members.set(n, [...(members.get(n) ?? []), `[${name}]`]);
  const nodes = [...members.entries()].sort((a, b) => a[0] - b[0]);
  if (nodes.length > 0)
    lines.push(
      `Nodes: ${nodes
        .map(([n, names]) => `${letter(n)} at ${reading(solution.voltage.get(names[0].slice(1, -1)) ?? 0, "V")}: ${names.join(" ")}`)
        .join("; ")}`,
    );
  const nodeOf = (point: Part["from"]) => letter(solution.node.get(key(point)) ?? 0);
  for (const part of circuit.parts) {
    const name = `${NAMES[part.kind].toLowerCase()} (id ${part.id}${part.label ? `, "${part.label}"` : ""}${part.by ? `, made by ${part.by}` : ""})`;
    const units = UNITS[part.kind];
    const value = units ? ` ${reading(part.value, units.unit)}` : "";
    const ends =
      part.kind === "battery"
        ? `- end [${part.from}] (node ${nodeOf(part.from)}), + end [${part.to}] (node ${nodeOf(part.to)})`
        : `[${part.from}] (node ${nodeOf(part.from)}) to [${part.to}] (node ${nodeOf(part.to)})`;
    let what = flow(part, solution);
    if (part.kind === "switch") what = `${part.closed ? "closed" : "OPEN"}, ${what}`;
    if (part.kind === "voltmeter") what = `reads ${reading(solution.across.get(part.id) ?? 0, "V")} (+ end minus - end)`;
    if (part.kind === "ammeter") what = `reads ${reading(solution.current.get(part.id) ?? 0, "A")}`;
    if (part.kind === "resistor" || part.kind === "bulb") {
      const power = glow(part, solution);
      what += `, ${reading(Math.abs(solution.across.get(part.id) ?? 0), "V")} across it, ${reading(power.watts, "W")}`;
      if (part.kind === "bulb") what += power.brightness === 0 ? ", dark" : `, glowing at ${Math.round(power.brightness * 100)}%`;
    }
    lines.push(`[${part.at}] ${name}${value}, ${ends}: ${what}`);
  }
  if (solution.issues.length > 0) {
    lines.push("Problems:");
    for (const issue of solution.issues) lines.push(`- ${issue.message}: ${issue.parts.join(", ")}`);
  }
  return lines.join("\n");
};
