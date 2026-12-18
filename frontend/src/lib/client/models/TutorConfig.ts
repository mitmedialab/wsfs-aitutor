/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * How the tutor behaves, and what its chat says, set for a course and
 * for each activity. An activity's setting holds over its course's, and a
 * course's over the default; a setting left unset (None, or no levels) is
 * not set there. Resolved for a workspace by `routes/tutor_settings.py`.
 *
 * How the tutor TEACHES is not here: that is prose, in the course's and the
 * activity's `TUTOR.md` files (`llms/tutor/briefing.py`). These are the
 * switches, and the few words the chat shows a student before they ask.
 *
 * Each field's JSON schema is written out (`WithJsonSchema`) so the admin
 * form draws a choice for it, "not set" included, rather than a nullable
 * field it cannot draw. Each choice is a one-value `enum` with its type
 * (`_choice`) rather than a `const`: the form reads either as a choice, and
 * the generated TypeScript client can only spell the first.
 */
export type TutorConfig = {
    /**
     * Whether the tutor may change what the student is working on. Never: it can only say what it would change. Offer: each change is a card the student applies or dismisses. Offer, or apply when allowed: a student may also let it change their work without asking. The default is the last.
     */
    changes?: (null | 'never' | 'offer' | 'offer_or_apply');
    /**
     * Whether the tutor keeps its own files on each student: /tutor beside their work in an activity and /memory across the course, which the student can read. Off, it has neither, and cannot run files of its own. On by default.
     */
    notes?: (null | boolean);
    /**
     * Whether the tutor may run Python of its own, in the student's browser, to check something or draw a figure. It never runs or changes the student's own code either way. On by default.
     */
    runs_code?: (null | boolean);
    /**
     * Which model answers. The default is the server's.
     */
    model?: string | null;
    /**
     * Which thinking levels students may choose between, of those the model has. None ticked: not set here (every level the model has, by default).
     */
    thinking?: Array<'off' | 'low' | 'medium' | 'high'>;
    /**
     * The files that say how the tutor teaches, read in this order: paths in the course's files (/course/...) or the activity's (/activity/...). A file that isn't there yet is skipped. Not set: the course's list, or else /course/TUTOR.md then /activity/TUTOR.md.
     */
    instructions?: (Array<string> | null);
    /**
     * What the chat says before the first question is asked. "Ask the tutor" by default.
     */
    chat_title?: (string | null);
    /**
     * The line under that title. "It can read your files in this activity." by default.
     */
    chat_description?: (string | null);
    /**
     * What the box a question is typed in says while it is empty. "Ask a question…" by default.
     */
    chat_placeholder?: (string | null);
};

