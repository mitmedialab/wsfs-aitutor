/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
import type { SeededPerson } from './SeededPerson';
/**
 * Signing in by email alone, with no password: development only.
 *
 * The page posts the email to `GET /dev/session`, which sets the same cookie
 * a real sign-in sets. See `test_development_sign_in_is_offered_only_in_development`.
 */
export type DevelopmentSignIn = {
    people: Array<SeededPerson>;
};

