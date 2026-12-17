/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
export type routes__admin__course_event__CreateCourseEvent__Request = {
    course_id: string;
    name: string;
    description: string;
    chat_endpoint: string;
    release_local?: (string | null);
    time_zone?: string;
    error_on_duplicate?: boolean;
};

