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
    /**
     * Lets the owner of each workspace in this activity make a guest link. Anyone holding the link gets into that one workspace with no account, and so does anyone signed in who opens it, even if they are not in the course, are blocked from this activity, or could not join because it isn't peer-to-peer. Turning this off ends every guest link in the activity.
     */
    guest_links?: boolean;
};

