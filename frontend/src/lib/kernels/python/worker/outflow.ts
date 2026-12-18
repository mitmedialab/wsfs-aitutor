import { is, make, type Output } from "../output";

/**
 * What a run sends to the page, paced by the page rather than by a clock.
 *
 * Every line is posted as soon as it is printed -- until the page falls
 * behind. The page acknowledges each batch from its own animation frame (see
 * `Kernel.ts`), so "behind" means more than `ALLOWANCE` batches posted and not
 * yet drawn. From then on lines are held and go out together once the page
 * has caught up, which makes a flood cost one message per frame on whatever
 * display and machine this is, while a program that prints a line a second
 * never waits at all.
 *
 * The acknowledgment is read from shared memory at every push, because the
 * worker's event loop does not run while Python has the thread. When Python
 * does yield (`await`, a sleep, the end of the run), the page's `acknowledgment`
 * message reaches the worker and releases anything held.
 *
 * A run is also capped at `MOST_LINES_PER_RUN` lines; the rest are counted and
 * reported as the run's last line while the program keeps going.
 */
export class Outflow {
  /** Batches that may be in flight before lines are held for the next frame. */
  static readonly ALLOWANCE = 32;
  static readonly MOST_LINES_PER_RUN = 5_000;

  #pending: Output.Specific[] = [];
  #postCount = 0;
  #lines = 0;
  #dropCount = 0;

  constructor(
    private readonly post: (outputs: Output.Specific[]) => void,
    /** How many batches the page has drawn, from shared memory. */
    private readonly countShown: () => number,
  ) {}

  begin() {
    this.#pending = [];
    this.#lines = 0;
    this.#dropCount = 0;
  }

  push(output: Output.Specific) {
    if (!is(output, "stream")) {
      this.#pending.push(output);
      this.flush();
      return;
    }
    if (this.#lines >= Outflow.MOST_LINES_PER_RUN) {
      this.#dropCount += 1;
      return;
    }
    this.#lines += 1;
    this.#pending.push(output);
    this.release();
  }

  /** Post what is held if the page is keeping up. */
  release() {
    const inFlight = (this.#postCount - this.countShown()) | 0;
    if (inFlight < Outflow.ALLOWANCE) this.flush();
  }

  /** Post what is held now, whether or not the page is keeping up. */
  flush() {
    if (this.#pending.length === 0) return;
    const batch = this.#pending;
    this.#pending = [];
    this.#postCount = (this.#postCount + 1) | 0;
    this.post(batch);
  }

  end() {
    if (this.#dropCount > 0)
      this.#pending.push(
        make(
          "stream",
          "err",
          `… ${this.#dropCount.toLocaleString()} more lines of output were not shown`,
        ),
      );
    this.#dropCount = 0;
    this.flush();
  }
}
