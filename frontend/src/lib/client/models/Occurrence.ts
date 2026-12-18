/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * When one transaction happened, in both clocks that saw it.
 *
 * Two clocks because they answer different questions and disagree for honest
 * reasons. `minted_at` is the client's, and it is when the USER acted -- which,
 * after a week offline, is the only one that means anything to them. `accepted_at`
 * is this server's, and it is when the change entered the workspace and became
 * something other clients could see. An offline session makes the gap between
 * them days wide, and neither number is the other's approximation.
 */
export type Occurrence = {
    minted_at?: (string | null);
    offset?: (number | null);
    accepted_at: (string | null);
};

