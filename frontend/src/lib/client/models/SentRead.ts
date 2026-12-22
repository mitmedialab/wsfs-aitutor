/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * One read that went with a question before the tutor saw it, made as
 * its own tool would have made it at the question's snapshot
 * (`ChatPrefillRead`): a file's contents, a board's or a document's
 * picture (or an image file), or what a run printed. Which file, and
 * which run, by id: what it gave is read back from the snapshot, the
 * run's record and the question's pictures, never stored again.
 */
export type SentRead = {
    entry: string;
    execution?: (string | null);
    picture?: boolean;
};

