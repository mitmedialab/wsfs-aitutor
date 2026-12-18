/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * A registered LMS, as the admin page shows and edits it. Fields are
 * those of `lti.models.LtiPlatform`; blanks are refused (422).
 */
export type LtiPlatformEntry = {
    id?: (string | null);
    name: string;
    issuer: string;
    client_id: string;
    auth_url: string;
    jwks_url: string;
    deployments: Array<string>;
    trust_email?: boolean;
};

