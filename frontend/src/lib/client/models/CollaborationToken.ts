/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Which service carries rooms here, and what its browser client needs.
 */
export type CollaborationToken = {
    provider: 'none' | 'y-sweet' | 'liveblocks';
    token?: (string | null);
    client_token?: (Record<string, any> | null);
    generation?: (string | null);
};

