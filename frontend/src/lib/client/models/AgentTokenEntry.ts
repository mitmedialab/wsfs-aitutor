/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * An agent token as the admin page lists it: never the token itself.
 */
export type AgentTokenEntry = {
    id: string;
    name: string;
    issued_by: string;
    created_at: string;
    expires_at: string;
    revoked_at: (string | null);
    last_used_at: (string | null);
};

