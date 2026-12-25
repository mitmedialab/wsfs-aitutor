/**
 * Every run of a file, recorded: a snapshot of what the person could see as
 * it started, then what it printed, against that snapshot.
 *
 * The host hears each run on `Model` as `execution`; the server is told it
 * as two transactions through the outbox. The snapshot is `snapshot.ts`'s;
 * a file's terminal (`Runner.svelte`) is what reports a run starting. Until
 * a run ends, what it has printed is kept by `going-runs.ts`.
 */
import { coalesce, fromKernel, holdOutputs, type Put } from "../editors/notebook/outputs";
import type { Output } from "../kernels/python";
import type { Submission, Workspace } from "../wsfs";
import { WithEvents } from "../with-events";
import type { GoingRuns } from "./going-runs";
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

/**
 * One run as its terminal reports it starting: the file, the run's marker, how
 * it will end, and what it has printed so far -- all of it once it has ended,
 * whether or not its file is still open.
 */
export type RunStart = {
  entry: string | undefined;
  at: string;
  result: Promise<Outcome>;
  outputs: () => Output.Specific[];
};

/** How long a run waits for its pictures to be stored before it keeps them itself. */
const PICTURE_WAIT_MS = 5_000;

/**
 * What a run printed and drew, as it is kept: like a notebook's outputs,
 * lines joined and each picture stored once in the workspace, named by its
 * digest. A plot is written as base64 again at every run otherwise, and every
 * printed line as an object of its own.
 *
 * TEXT STAYS WITH THE RUN however long, unlike a notebook's: the tutor reads
 * it from there, and no file has to stay small for it.
 *
 * A PICTURE THAT CANNOT BE STORED STAYS WITH THE RUN TOO -- offline, or for
 * somebody who may only read the workspace, whose runs are recorded and whose
 * uploads may not be. And one that is slow to store is not waited for: until
 * it is recorded, a run is only in this browser (`going-runs.ts`).
 */
const keepOutputs = (outputs: Output.Any[], put: Put, waitMs: number) => {
  const printedOutputs = outputs.map(fromKernel);
  const keepInline = () => coalesce(printedOutputs);
  return Promise.race([
    holdOutputs(printedOutputs, put, { purpose: "run-output", limit: Infinity }).catch(keepInline),
    new Promise<void>((resolve) => setTimeout(resolve, waitMs)).then(keepInline),
  ]);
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
  goingRuns,
  model,
  reportAction,
  pictureWaitMs = PICTURE_WAIT_MS,
}: {
  workspace: Pick<Workspace, "snapshot" | "recordExecution" | "assets">;
  snapshot: (options?: SnapshotOptions) => Snapshot;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
  /** Keeps what a run has printed until the server has it. */
  goingRuns: Pick<GoingRuns, "begin">;
  /** Where each run is announced as `execution`. */
  model: Model;
  /** Said to the add-ons as `action`. */
  reportAction: (kind: string, what?: Record<string, unknown>) => void;
  pictureWaitMs?: number;
}) =>
  async ({ entry, at, result, outputs }: RunStart) => {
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
    const run = goingRuns.begin({ entry, snapshot: submission.transaction, outputs });
    const outcome = await result;
    const printed = run.end(outcome.ok);
    model.fire("execution", entry, submission, outputs(), outcome);
    /** Begun while the snapshot is still on its way, so it rarely adds a wait. */
    const keeping = keepOutputs(printed as Output.Any[], workspace.assets.put, pictureWaitMs);
    /**
     * Awaited so an execution never names a snapshot that was refused.
     * EVERY RUN IS RECORDED: if the snapshot is refused anyway -- by a server
     * older than this client, say -- the run goes against one naming only
     * confirmed versions instead of being dropped. One that could not be
     * sent yet is in the outbox, and the run goes in behind it.
     */
    const isRefused = async ({ settled }: Submission) =>
      (await settled.catch(() => undefined))?.rejected === true;
    let against = submission;
    if (await isRefused(against)) {
      against = workspace.snapshot(files, { confirmedOnly: true });
      if (await isRefused(against)) return run.forget();
    }
    const execution = workspace.recordExecution(
      entry,
      against.transaction,
      await keeping,
      outcome.ok,
      { transaction: run.transaction },
    );
    void execution.settled.then(run.forget, () => undefined);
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

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `recording.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { recordOnce, recordRun } from "./recording.harness";

declare namespace createRunRecorder {
  /**
   * What the run printed is recorded whether or not its file is still open,
   * under the name it was given as it started; against a snapshot of what the
   * server knows, if it refused the first. Once recorded, nothing is kept here.
   */
  export type Recorded = Table<
    typeof recordOnce,
    [
      [
        args: [tab: "open", firstSnapshot: "kept"],
        expected: {
          recorded: [
            ["announced", 1],
            ["E", "S-1", [{ output_type: "stream"; name: "stdout"; text: "hello\n" }], true, "RUN"],
          ];
          kept: 0;
          onTheTerminal: "RUN";
        },
      ],
      [
        args: [tab: "closed", firstSnapshot: "refused"],
        expected: {
          recorded: [
            ["announced", 1],
            ["E", "S-2", [{ output_type: "stream"; name: "stdout"; text: "hello\n" }], true, "RUN"],
          ];
          kept: 0;
          onTheTerminal: null;
        },
      ],
      /** a snapshot that could not be sent yet is still on its way, and so is the run */
      [
        args: [tab: "open", firstSnapshot: "not sent"],
        expected: {
          recorded: [
            ["announced", 1],
            ["E", "S-1", [{ output_type: "stream"; name: "stdout"; text: "hello\n" }], true, "RUN"],
          ];
          kept: 0;
          onTheTerminal: "RUN";
        },
      ],
    ]
  >;
}

declare namespace RecordedRun {
  /** its lines are joined, its plot is stored before it is recorded and named by digest, and the host still hears what the kernel said */
  export type Stored = Expect<
    Invoke<typeof recordRun, ["stores"]>,
    "=",
    {
      happened: ["stored a plot, image/png, run-output", "recorded against S-1"];
      toldTheHost: [6];
      kept: [
        'stdout: "loading\\n\\ndrawing\\n", 17',
        {
          "text/plain": "[image/png, 1 KB, held in the workspace]";
          "application/vnd.wsfs.asset+json": {
            held: { "image/png": { digest: "D-1"; size: 6; encoding: "base64" } };
            plain: "added";
          };
        },
        'stdout: "xxxxxxxxxxxxxxxxxxxxxxx, 20001',
        'stderr: "careful\\n", 8',
      ];
    }
  >;

  /** a store that refuses, as for somebody who may only read, leaves the plot in the run */
  export type Refused = Expect<
    Invoke<typeof recordRun, ["refuses"]>,
    "=",
    {
      happened: ["recorded against S-1"];
      toldTheHost: [6];
      kept: [
        'stdout: "loading\\n\\ndrawing\\n", 17',
        { "image/png": "data:image/png;base64,YSBwbG90" },
        'stdout: "xxxxxxxxxxxxxxxxxxxxxxx, 20001',
        'stderr: "careful\\n", 8',
      ];
    }
  >;

  /** a store that never answers does not keep the run from being recorded */
  export type Unanswered = Expect<
    Invoke<typeof recordRun, ["never answers"]>,
    "=",
    {
      happened: ["recorded against S-1"];
      toldTheHost: [6];
      kept: [
        'stdout: "loading\\n\\ndrawing\\n", 17',
        { "image/png": "data:image/png;base64,YSBwbG90" },
        'stdout: "xxxxxxxxxxxxxxxxxxxxxxx, 20001',
        'stderr: "careful\\n", 8',
      ];
    }
  >;
}
