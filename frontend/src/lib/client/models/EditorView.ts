/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * What one file's editor showed when the person asked, as the tutor is
 * told it.
 *
 * ONE SHAPE FOR EVERY EDITOR. A text editor says where the person is in
 * the file and leaves the file to be read at the snapshot; a whiteboard
 * or a structured document -- a flashcard deck, a beat, a notebook, a JSON
 * file -- carries its own content, as it was on screen, because its
 * editor holds more than the file says yet (unsaved typing) or says it
 * another way (a board's items). Both are on screen the same way, side by
 * side included, and the tutor is told about each.
 */
export type EditorView = {
    kind: string;
    visible_region?: (string | null);
    execution_ids?: Array<string>;
    model_text?: (string | null);
    description?: (string | null);
    picture_sha256?: (string | null);
};

