/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { StarterFileSetting } from './StarterFileSetting';
import type { TutorConfig } from './TutorConfig';
/**
 * Settings an instructor sets per activity, stored as JSON.
 *
 * Add a field here for anything an experiment needs to switch per activity:
 * a new field with a default needs no migration, since rows written before it
 * existed read back with the default.
 */
export type WorkspaceConfig = {
    /**
     * Off, a question to the tutor is answered with a short refusal instead: for an exam, say.
     */
    tutor_enabled?: boolean;
    /**
     * Lets the owner of each workspace in this activity make a guest link. Anyone holding the link gets into that one workspace with no account, and so does anyone signed in who opens it, even if they are not in the course, are blocked from this activity, or could not join because it isn't peer-to-peer. Turning this off ends every guest link in the activity.
     */
    guest_links?: boolean;
    /**
     * How the tutor behaves in this activity. A setting left unset here is the course's. How it teaches is in the activity's TUTOR.md file, and the course's.
     */
    tutor?: TutorConfig;
    starter_files?: Array<StarterFileSetting>;
    layout?: 'full' | 'file_and_chat' | 'chat';
    layout_file?: (string | null);
};

