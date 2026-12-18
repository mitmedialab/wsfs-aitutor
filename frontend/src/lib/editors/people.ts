/**
 * The colors other people in a shared file are drawn in: their carets and
 * selections in the code editor (`code/presence.ts`), their cursors on the
 * whiteboard (`whiteboard/binding.ts`).
 *
 * BY THEIR YJS CLIENT ID IN THE FILE'S ROOM, which every member already
 * knows, so nothing about a color is sent and every member draws a person
 * in the same one. A person has the same color on a board and in that
 * board's text; another file is another room, and may give them another.
 */
export const COLORS = ["#e03131", "#1971c2", "#2f9e44", "#f08c00", "#9c36b5", "#0c8599"] as const;

/** Which of `COLORS` the client with this id is drawn in. */
export const colorIndexOf = (client: number): number => Math.abs(client) % COLORS.length;

/** The color the client with this id is drawn in. */
export const colorOf = (client: number): string => COLORS[colorIndexOf(client)];
