/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
/**
 * A structured document the person had on screen when they asked -- a
 * flashcard deck, a beat, a notebook, a JSON file: the file's own JSON
 * text, what it says in words, and a picture of the editor the person is
 * looking at, all as they were then.
 *
 * THE SAME DOCUMENT, TWO WAYS. A person works in an editor made for the
 * format; the tutor works on the text underneath, which models read and
 * write well, and looks at the picture to see what the person sees.
 *
 * SENT WHOLE ONLY WHEN SMALL. The question tells the tutor what the
 * document is and how big, and carries a small one in words and as its
 * text; the tutor reads the rest, and sees the picture, with
 * `read_document` (`screen.py`), which answers from this.
 *
 * PRESENT ONLY WHEN SUCH A DOCUMENT IS OPEN (and no board is), and its
 * presence is what brings the document kit. See `document.py`.
 */
export type DocumentShown = {
    entry?: (string | null);
    path?: string;
    format?: string;
    text?: string;
    description?: string;
    picture?: (string | null);
};

