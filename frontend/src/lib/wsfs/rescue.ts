/**
 * Work typed in the last seconds before a page goes, and what the next
 * session does with it: the one unacknowledged write made as the page goes
 * (`Workspace.rescue`), beside a note left on this machine (`stash.ts`), and
 * the notes acted on once the next session has its first snapshot
 * (`Workspace.recover`).
 *
 * `connect` (`workspace.ts`) lends these its state as `Wiring` and hands
 * them out on the `Workspace` it returns.
 */
import type { Content } from "./content";
import type { Id, SubmittedRequest } from "./contract";
import type * as effective from "./effective";
import { mint } from "./identity";
import { offset } from "./minted";
import { TEXT, type Mutations } from "./mutations";
import { forget, stash, listStashed, STALE_MS } from "./stash";
import type { Transport } from "./transport";
import type { Recovery, Workspace } from "./types";

/** What rescue and recovery read and write through, lent by `connect`. */
export type Wiring = {
  workspace: Id;
  transport: Transport;
  content: Content;
  /** What this client shows at the moment of asking: confirmed, with queued work laid over. */
  view: () => effective.View;
  /** An ordinary write, through the pump: `writeEntry` in `mutations.ts`. */
  written: Mutations["writeEntry"];
};

/** The last attempt as a page goes, and the notes it leaves acted on. */
export const rescueAndRecovery = (
  wiring: Wiring,
): Pick<Workspace, "rescue" | "recover"> => {
  const { workspace, transport, content, view, written } = wiring;

  return {
    rescue: (entry, text) => {
      const metadata = view().get(entry);
      const version = metadata?.content_version;
      // Nothing to follow means nothing the server would accept, and there is
      // no time here to go and find out what it should have been.
      if (metadata === undefined || version == null) return;
      /**
       * THE NOTE FIRST, THE REQUEST SECOND, and the order is the point.
       *
       * `stash` is synchronous, so it has finished by the time the next line
       * runs; the request may never be made at all -- no network, a server
       * that is down, a browser that decided this page had had enough. Doing
       * the certain thing before the uncertain one is what makes the text
       * survive the cases `keepalive` cannot reach.
       */
      stash(workspace, { entry, basis: version, text, at: Date.now() });
      void transport
        .submit(
          workspace,
          {
            op: "write",
            transaction: mint(),
            id: entry,
            content_version: version,
            content: { type: "text", content: text },
            draft: false,
            offset: offset(),
          } as SubmittedRequest,
          { keepalive: true },
        )
        .catch(() => undefined);
    },

    recover: async () => {
      const answer: Recovery = { replayedEntries: [], landedEntries: [], contestedNotes: [] };
      for (const note of listStashed(workspace)) {
        const metadata = view().get(note.entry);

        /**
         * Gone, or too old to act on without being asked.
         *
         * Two weeks is not a judgment about how long work matters; it is
         * how long a note that nobody ever came back for should be allowed to
         * sit in a store this small before it is somebody else's problem.
         */
        if (metadata === undefined || Date.now() - (note.at ?? 0) > STALE_MS) {
          forget(workspace, note.entry);
          continue;
        }

        /**
         * NOBODY HAS WRITTEN SINCE. Then the difference between the note and
         * the file is this person's own last few seconds of typing, and
         * nothing else -- which is exactly what makes replaying it safe.
         */
        if (metadata.content_version === note.basis) {
          void written(metadata, note.text, TEXT).settled.catch(() => undefined);
          forget(workspace, note.entry);
          answer.replayedEntries.push(note.entry);
          continue;
        }

        /**
         * Somebody has. Usually that somebody is the rescue write this note
         * was taken beside, which landed after all -- so the file already
         * says what the note says, and the note has done its job by being
         * unnecessary. Asked of the CONTENT rather than the version, because
         * the version moving is what both cases look like.
         */
        try {
          const now = await content.read(metadata);
          if (now?.kind === "text" && now.text === note.text) {
            forget(workspace, note.entry);
            answer.landedEntries.push(note.entry);
            continue;
          }
        } catch {
          /* Cannot say. Then it is contested, which is the careful answer. */
        }

        /**
         * KEPT, NOT APPLIED. Something else is on top of this file, and
         * writing the note over it would be this session taking away work it
         * never saw. The note stays where it is so it can be offered.
         */
        answer.contestedNotes.push({ entry: note.entry, text: note.text });
      }
      return answer;
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of `workspace.ts` (`e2e/clients/run.mts`).
// Each goes through a whole client, from `connect`: see `workspace.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  recoverNotes,
  rescueAsThePageGoes,
  rescueNothing,
  rescueOffline,
} from "./workspace.harness";

declare namespace connect.rescue {
  /**
   * THE NOTE FIRST, THE REQUEST SECOND. The note is already in storage when
   * the request is asked for, because the request may never be made at all
   * and the note is the half that cannot fail. And the request is made before
   * anything yields -- a page being torn down does not run a continuation --
   * as a keepalive write against the token the file was showing.
   */
  export type NoteFirst = Expect<
    Invoke<typeof rescueAsThePageGoes, []>,
    "=",
    {
      notesWhenAsked: 1;
      beforeYielding: 1;
      keepalive: true;
      request: { op: "write"; id: "MAIN"; against: "V-1"; text: "the last few seconds"; draft: false };
      note: { entry: "MAIN"; basis: "V-1"; text: "the last few seconds" };
    }
  >;

  /**
   * Nothing to follow is nothing the server would accept: a folder has no
   * content token and an unknown entry has no token at all, and there is no
   * time here to find out what it should have been.
   */
  export type NothingToFollow = Expect<Invoke<typeof rescueNothing, []>, "=", { requests: 0; notes: 0 }>;

  /**
   * With no network the request fails, and it fails quietly -- a page going
   * away has nobody to tell -- and the note is what the next session finds.
   */
  export type Offline = Expect<
    Invoke<typeof rescueOffline, []>,
    "=",
    { hasThrown: false; notes: ["typed on a train"] }
  >;
}

declare namespace connect.recover {
  /**
   * Every kind of note, and what the next session does with it.
   *
   * Replayed only where nobody has written since -- then the difference is
   * this person's own last seconds, and putting it back takes nothing away.
   * Where the file moved on to exactly the note's text, the rescue write
   * landed after all and the note was only a spare. Where it moved on to
   * something else, or the server cannot say what it holds, the note is
   * CONTESTED and kept to be offered: writing it would take away work this
   * session never saw. An entry that is gone, and a note two weeks old
   * (even one nobody has written over), are dropped.
   */
  export type EveryKind = Expect<
    Invoke<typeof recoverNotes, []>,
    "=",
    {
      replayedEntries: ["MAIN"];
      landedEntries: ["SAME"];
      contestedNotes: [{ entry: "THEIRS"; text: "mine" }, { entry: "BROKEN"; text: "unreadable" }];
      requests: [{ id: "MAIN"; against: "V-1"; text: "typed last"; draft: false }];
      notesLeft: ["THEIRS", "BROKEN"];
    }
  >;
}
