/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * A course in an LMS that has launched this tool (`LtiContext`).
 */
export type LtiContextEntry = {
    id: string;
    platform_id: string;
    platform: string;
    deployment_id: string;
    context_id: string;
    title: (string | null);
    label: (string | null);
    course_id: (string | null);
    last_launch_at: string;
};

