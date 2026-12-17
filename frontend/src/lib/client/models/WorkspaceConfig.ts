/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * Settings an instructor sets per course event (activity), stored as JSON.
 *
 * Add a field here for anything an experiment needs to switch per activity:
 * a new field with a default needs no migration, since rows written before it
 * existed read back with the default.
 */
export type WorkspaceConfig = {
    tutor_enabled?: boolean;
    guest_links?: boolean;
};

