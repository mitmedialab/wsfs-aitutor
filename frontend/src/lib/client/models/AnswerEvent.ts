/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * One line of the answer stream.
 *
 * TWO KINDS, and the second is not a courtesy. A delta is a piece; `end`
 * carries the whole text and whatever went wrong, so a client that joined
 * late, missed a frame, or wants to check what it assembled has the answer
 * itself rather than only the pieces of it.
 */
export type AnswerEvent = {
    type: 'delta' | 'end' | 'tool' | 'tool_result';
    delta?: string;
    text?: string;
    failure?: (string | null);
    cut_short?: ('stopped' | 'interrupted' | null);
    tool?: (Record<string, any> | null);
};

