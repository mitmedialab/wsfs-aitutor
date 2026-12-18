/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * The person pressed Apply (and it worked) or Dismiss on a card the
 * tutor offered. See `ChatChoice`.
 */
export type CardChoice = {
    message_id: string;
    call: string;
    choice: 'applied' | 'dismissed';
};

