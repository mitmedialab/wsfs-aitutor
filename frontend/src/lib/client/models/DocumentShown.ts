/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * A structured document the person had on screen when they asked -- a
 * flashcard deck, a beat, a notebook, a JSON file -- as the tutor is to see
 * it: the file's own JSON text, what it says in words, and a picture of
 * the editor the person is looking at.
 *
 * THE SAME DOCUMENT, TWO WAYS. A person works in an editor made for the
 * format; the tutor works on the text underneath, which models read and
 * write well, and looks at the picture to see what the person sees.
 *
 * PRESENT ONLY WHEN SUCH A DOCUMENT IS OPEN (and no board is), and its
 * presence is what turns on the document tools. See `document_tutor.py`.
 */
export type DocumentShown = {
    entry?: (string | null);
    path?: string;
    format?: string;
    text?: string;
    description?: string;
    picture?: (string | null);
};

