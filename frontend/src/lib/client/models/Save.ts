/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * What was typed into a file that is open, as the characters it is.
 *
 * A `Write` says the whole text a file is to have, and has to have read the
 * text it replaces. This says only what its author's document has that the
 * server's may not, so it presents no version, can't be out of date, and
 * takes out nothing but what somebody deleted. The file's text is read from
 * the document once the update is in it, so the version this makes may say
 * more than its author's screen did (`Acknowledgment.digest`).
 */
export type Save = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    document: string;
    update: string;
};

