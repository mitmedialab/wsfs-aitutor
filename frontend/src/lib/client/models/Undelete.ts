/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Bring a deleted entry back, as it was: its name, its folder, its text
 * and its history. A folder brings back what was deleted with it, and not
 * what had been deleted from it before.
 *
 * NO TOKEN. It asks for the entry to be there, whichever deletion took it
 * away, and takes nothing from anybody: there is no change it could be told
 * it has not seen. An entry that is there already is acknowledged.
 *
 * What stands in its way moves IT, never what is there now. A name taken
 * since gives it the next free one, as a create gets (`notes (2).md`), and
 * a folder that is gone too puts it at the workspace's top level. A client
 * hears of either as a change of place just before the entry is back.
 */
export type Undelete = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
};

