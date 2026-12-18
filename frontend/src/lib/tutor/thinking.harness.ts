/**
 * What `thinking.svelte.ts`'s tests call. Imported by it as a type only.
 * `null` stands for no level, where the class says `undefined`.
 */
import type { ThinkingLevel as Level } from "../wsfs/contract";
import { Thinking } from "./thinking.svelte";

/** Told what a model offers, by name: what it then offers and has chosen. */
export const offered = (names: string[]) => {
  const thinking = new Thinking(names);
  return { offered: thinking.levels, level: thinking.level ?? null, choosable: thinking.choosable };
};

/** A level chosen, then the model's offer told again: the level after. */
export const retold = (first: string[], choice: Level, then: string[]): Level | null => {
  const thinking = new Thinking(first);
  thinking.level = choice;
  thinking.told(then);
  return thinking.level ?? null;
};

/** Every level offered, and the slider set to a position. */
export const slid = (to: number) => {
  const thinking = new Thinking(["off", "low", "medium", "high"]);
  thinking.at = to;
  return { level: thinking.level ?? null, at: thinking.at };
};
