/**
 * The key a shortcut is pressed with: Cmd on a Mac, where Ctrl+B is "back one
 * character" and Ctrl+Shift+V is nothing of ours, and Ctrl everywhere else.
 */
const isMac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");

/** What it is called on this computer. */
export const COMMAND_KEY = isMac ? "Cmd" : "Ctrl";

/** Whether a key was pressed with it, and with no other but perhaps Shift. */
export const isCommand = ({ ctrlKey, metaKey, altKey }: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey">, onMac = isMac) =>
  !altKey && ctrlKey === !onMac && metaKey === onMac;

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace isCommand {
  export type Keys = Table<
    typeof isCommand,
    [
      [args: [key: { ctrlKey: true; metaKey: false; altKey: false }, onMac: false], expected: true],
      [args: [key: { ctrlKey: true; metaKey: false; altKey: false }, onMac: true], expected: false],
      [args: [key: { ctrlKey: false; metaKey: true; altKey: false }, onMac: true], expected: true],
      [args: [key: { ctrlKey: false; metaKey: true; altKey: false }, onMac: false], expected: false],
      [args: [key: { ctrlKey: true; metaKey: false; altKey: true }, onMac: false], expected: false],
    ]
  >;
}
