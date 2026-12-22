/// <reference types="node" />

/**
 * TWO SMALL CHANGES TO THE LANGUAGE SERVER'S WORKER, made as it is copied
 * (`vite.js`): `pyright/createFile` takes the files it creates.
 *
 * WHY. The server keeps its own filesystem in memory, inside its worker, and
 * the browser edition gives only two ways into it: `initializationOptions.files`,
 * read once when the server starts, and `pyright/createFile`, which makes a
 * path exist with nothing in it -- the text arrives as an open document. That
 * is right for the student's own files, which an editor has open anyway
 * (`demand.ts`). It is wrong for a package's: numpy is 130 stub files, and
 * opening each as a document would have the server check every one of them,
 * and re-analyze the workspace once per file. With these, one notification
 * carries a whole package (`files`: path to text), lands in the server's
 * filesystem and its background workers' alike, and is analyzed once
 * (`packages.ts`). The server also adds them to the files it seeds a new
 * background worker with, which otherwise are only those it started with:
 * a worker started after a package arrived would check every file as if the
 * package were not there. A notification with neither `files` nor `text` does
 * exactly what it did.
 *
 * WHY A PATCH, NOT A FORK. The package is pinned (`browser-basedpyright`,
 * exactly, in package.json) and each change below must match exactly once,
 * or the build stops and says which. An upgrade that moves either line fails
 * loudly here rather than quietly losing every package's types. The change is
 * worth proposing upstream: then this file goes.
 */

/** Each change: what it is for, the text it replaces, and with what. */
export const CHANGES = [
  {
    why: "the server applies the files a createFile carries, and keeps them for workers it starts later",
    from: 'this.serverOptions.serviceProvider.fs().apply({[n]:""})',
    to: '(e.files&&(this._initialFiles={...this._initialFiles,...e.files}),this.serverOptions.serviceProvider.fs().apply(e.files??{[n]:e.text??""}))',
  },
  {
    why: "its background workers apply them too",
    from: 'case"createFile":{let n=g.Uri.parse((0,d.deserialize)(e.data).uri,this.serviceProvider).getPath();this.realFs.apply({[n]:""});break}',
    to: 'case"createFile":{let r=(0,d.deserialize)(e.data),n=g.Uri.parse(r.uri,this.serviceProvider).getPath();this.realFs.apply(r.files??{[n]:r.text??""});break}',
  },
];

/**
 * The worker's code with `CHANGES` made. Throws, naming the change, when one
 * does not match exactly once.
 *
 * @param {string} code
 * @returns {string}
 */
export const patchServerWorker = (code) => {
  let patched = code;
  for (const { why, from, to } of CHANGES) {
    const count = patched.split(from).length - 1;
    if (count !== 1)
      throw new Error(
        `browser-basedpyright's worker has changed: "${why}" matches ${count} times, not once. ` +
          "See frontend/config/editor/pyright-patch.js.",
      );
    patched = patched.replace(from, to);
  }
  return patched;
};
