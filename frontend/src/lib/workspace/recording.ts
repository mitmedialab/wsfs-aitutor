/**
 * Every run of a file, recorded: a snapshot of what the person could see as
 * it started, then what it printed, against that snapshot.
 *
 * The host hears each run on `Model` as `execution`; the server is told it
 * as two transactions through the outbox. The snapshot is `snapshot.ts`'s;
 * a file's terminal (`Runner.svelte`) is what reports a run starting.
 */
import type { Output } from "../kernels/python";
import type { Submission, Workspace } from "../wsfs";
import { WithEvents } from "../with-events";
import type { Id } from "./tree-model";
import type { OpenFile } from "./open-file.svelte";
import type { Outcome } from "./Runner.svelte";
import { submitSnapshot, type Snapshot, type SnapshotOptions } from "./snapshot";

/**
 * What a workspace tells its host. `execution` fires each time a file has
 * been run, with the snapshot it ran against, what it printed and how it
 * ended -- before the run is recorded on the server.
 */
export class Model extends WithEvents<{
  execution: [
    entry: Id,
    snapshot: Submission,
    output: Output.Specific[],
    outcome: Outcome,
  ];
}> {}

/** One run as its terminal reports it starting: the file, the run's marker, and how it will end. */
export type RunStart = {
  entry: string | undefined;
  at: string;
  result: Promise<Outcome>;
};

/**
 * A run, recorded: a snapshot of what the person could see, and then the
 * output against it. Both are transactions, so both go through the outbox
 * and survive being offline -- which is the only reason either is worth
 * recording at all.
 *
 * The snapshot is taken as the run STARTS, because that is the state the
 * output is evidence about; taking it afterwards would name whatever the
 * file had become by then.
 */
export const createRunRecorder = ({
  workspace,
  snapshot,
  openFiles,
  model,
  reportAction,
}: {
  workspace: Pick<Workspace, "snapshot" | "recordExecution">;
  snapshot: (options?: SnapshotOptions) => Snapshot;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
  /** Where each run is announced as `execution`. */
  model: Model;
  /** Said to the add-ons as `action`. */
  reportAction: (kind: string, what?: Record<string, unknown>) => void;
}) =>
  async ({ entry, at, result }: RunStart) => {
    if (entry === undefined) return;
    /**
     * STARTING a run is acting, and it is not the same event as finishing
     * one. A program that takes a minute used to leave the person who
     * started it looking idle for that minute.
     */
    reportAction("run", { entry });
    /**
     * What ran is what was on screen, so unsaved typing is stored first and
     * the snapshot names that write. See `submitSnapshot`.
     */
    const { files, submission } = submitSnapshot(workspace, snapshot);
    const outcome = await result;
    const open = openFiles.get(entry)?.sharedText;
    const outputs = open?.executions.at(-1)?.outputs ?? [];
    model.fire("execution", entry, submission, outputs, outcome);
    /**
     * Awaited so an execution never names a snapshot that was refused.
     * EVERY RUN IS RECORDED: if the snapshot is refused anyway -- by a server
     * older than this client, say -- the run goes against one naming only
     * confirmed versions instead of being dropped.
     */
    let against = submission;
    let answer = await submission.settled;
    if (answer.rejected) {
      against = workspace.snapshot(files, { confirmedOnly: true });
      answer = await against.settled;
    }
    if (answer.rejected) return;
    const execution = workspace.recordExecution(
      entry,
      against.transaction,
      outputs,
      outcome.ok,
    );
    /**
     * Stamped onto the run it belongs to, by the marker the runner keyed it
     * with. Without this the panel knows a file has been run three times and
     * cannot name any of them, which is exactly what attaching one needs.
     */
    const sharedText = openFiles.get(entry)?.sharedText;
    if (sharedText !== undefined)
      sharedText.executions = sharedText.executions.map((one) =>
        one.at === at ? { ...one, transaction: execution.transaction } : one,
      );
  };
