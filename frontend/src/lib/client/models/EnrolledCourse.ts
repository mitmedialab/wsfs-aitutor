/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { ActivityEntry } from './ActivityEntry';
/**
 * A course the asker is enrolled in, and what they see of it.
 */
export type EnrolledCourse = {
    id: string;
    name: string;
    role: 'student' | 'assistant' | 'instructor';
    administers: boolean;
    activities: Array<ActivityEntry>;
};

