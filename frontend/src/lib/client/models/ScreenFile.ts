/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { EditorView } from './EditorView';
/**
 * One file on the person's screen as they asked, and what its editor
 * showed. Every panel showing one counts, side by side included; a file
 * shown twice is here once.
 */
export type ScreenFile = {
    entry: string;
    path: string;
    editor: EditorView;
};

