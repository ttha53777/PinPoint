/** Below this many files, a run that isn't on a terminal prints no progress. */
const LOG_MIN_FILES = 100;

export interface ProgressOutput {
  write(text: string): unknown;
  isTTY?: boolean;
}

/**
 * Indexing progress for the CLI. Goes to stderr, so stdout stays just the
 * answer. On a terminal it's one line, rewritten in place and erased at the
 * end; elsewhere (CI, an agent's shell) it's a line per quarter of a large run.
 */
export class IndexProgress {
  private lineShown = false;
  private quarter = -1;

  constructor(private out: ProgressOutput) {}

  readonly update = (done: number, total: number): void => {
    if (this.out.isTTY) {
      if (done >= total) return this.clear();
      const pct = Math.floor((done / total) * 100);
      this.out.write(`\r\x1b[K${label(done, total)} (${pct}%)`);
      this.lineShown = true;
      return;
    }
    if (total < LOG_MIN_FILES) return;
    if (done === 0) this.quarter = -1; // a refresh can have a second pass
    const quarter = Math.floor((done / total) * 4);
    if (quarter === this.quarter) return;
    this.quarter = quarter;
    this.out.write(`${label(done, total)}\n`);
  };

  /** Erase the progress line, so whatever prints next starts on a clean one. */
  clear(): void {
    if (this.lineShown) this.out.write("\r\x1b[K");
    this.lineShown = false;
  }
}

const label = (done: number, total: number) => `pinpoint: indexing ${done} of ${total} files`;
