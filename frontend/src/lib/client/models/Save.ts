/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * What one person's screen said of a file they have open, at one moment.
 *
 * KEPT AS IT IS, whatever becomes of it: never merged with what others typed,
 * never altered, and never dropped because somebody else typed too. A
 * snapshot names it by its transaction (`Snapshot`).
 *
 * It becomes what the file says if its author knew what the file said before
 * (`content_version`). Otherwise it is kept beside the file, and answered
 * `Acknowledgment.draft`. What everybody typed together is worked out by the
 * documents' host (`hocuspocus/`), from `update`.
 */
export type Save = {
    transaction: string;
    id: string;
    offset?: (number | null);
    op?: string;
    document: string;
    content_version: string;
    content: string;
    update: string;
    live?: boolean;
};

