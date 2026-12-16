/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * A whiteboard the person had open when they asked, as the tutor is to
 * see it: a short description of every shape on it, and a picture.
 *
 * PRESENT ONLY WHEN A BOARD IS OPEN, and its presence is what turns on the
 * board's tools (graphs, figures, editing the board), beside the workspace
 * tools every question is offered (`code_tutor.py`).
 */
export type BoardShown = {
    entry?: (string | null);
    path?: string;
    summary?: Record<string, any>;
    picture?: (string | null);
};

