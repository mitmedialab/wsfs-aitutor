/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * What one path needed doing to it.
 *
 * UNCHANGED is the one worth having a word for. It is not a failure and not
 * a no-op the caller should ignore -- it is this function's whole claim to
 * being safe to run repeatedly, and a caller watching for churn wants to see
 * that the second run was all of these.
 */
export type Change = 'created' | 'written' | 'unchanged' | 'deleted';
