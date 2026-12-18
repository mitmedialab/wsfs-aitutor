/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * A whiteboard the person had open when they asked: a short description
 * of every shape on it, and a picture of it, both as they were then.
 *
 * SENT WHOLE ONLY WHEN SMALL. The question tells the tutor what the board
 * is and how many items of each kind it holds, and carries the items of a
 * small board, and the picture of one with handwriting on it; the tutor
 * reads the rest with `read_board` (`screen.py`), which answers from this.
 *
 * PRESENT ONLY WHEN A BOARD IS OPEN, and its presence is what turns on the
 * board's tools (graphs, figures, editing the board), beside the workspace
 * tools every question is offered (`workspace.py`).
 */
export type BoardShown = {
    entry?: (string | null);
    path?: string;
    summary?: Record<string, any>;
    picture?: (string | null);
};

