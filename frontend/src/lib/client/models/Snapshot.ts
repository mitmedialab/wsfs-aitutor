/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { SeenEntry } from './SeenEntry';
/**
 * A claim that the workspace looked like this.
 *
 * NOT A MUTATION. It changes nothing about any entry, so it presents no
 * token, cannot conflict, and is not in the event stream. What it can be
 * refused for is naming no entry of this workspace. An entry that isn't here
 * is left out. A VERSION THAT ISN'T HERE IS KEPT AS NAMED: it may be a save
 * that arrives after the snapshot, and reads back as that save's text then,
 * whether the save became what the file says, was kept beside it or was
 * refused (`ReconstructedEntry.unresolved_versions` until then).
 *
 * `id` is inherited and unused: a snapshot is about the workspace rather
 * than about one entry. It carries the transaction's own id so that dedup,
 * the outbox and `utc_offset` all work exactly as they do for everything
 * else.
 */
export type Snapshot = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    entries: Array<SeenEntry>;
};

