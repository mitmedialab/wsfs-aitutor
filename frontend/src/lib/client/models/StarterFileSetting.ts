/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * One of an activity's starter files, as its settings name it
 * (`starter_files` in `/activity/settings.json`): a file or a folder in
 * the activity's files, and the markdown file shown above it in each
 * student's work. Titled and described for the staff who read the form.
 */
export type StarterFileSetting = {
    /**
     * A file in this activity's files, /activity/main.py, or a folder and everything in it, /activity/data/. Each student's work is given it once, at the same path.
     */
    path: string;
    /**
     * A markdown file in this activity's files, /activity/INSTRUCTIONS.md, shown above this starter file in each student's work, and named to the tutor when the file is on screen. For a folder, above each file in it.
     */
    metadata?: (string | null);
};

