/** What pino needs from a destination: it calls `write` with one JSON line, newline included. */
export interface LogWriter {
  write(line: string): unknown;
}

// pino's numeric levels: error is 50, fatal 60.
const ERROR_LEVEL = 50;

/**
 * A pino destination that sends error and fatal lines to stderr and every other line to stdout. Vercel labels a log
 * line by the stream it came from, so Payload's errors then show as errors there. A line that is not JSON, or has no
 * numeric `level`, goes to stdout.
 */
export function createLevelSplitDestination(
  stdout: LogWriter = process.stdout,
  stderr: LogWriter = process.stderr
): LogWriter {
  return {
    write(line) {
      let level: unknown;
      try {
        level = (JSON.parse(line) as { level?: unknown } | null)?.level;
      } catch {
        // Not JSON: stdout.
      }
      return (typeof level === 'number' && level >= ERROR_LEVEL ? stderr : stdout).write(line);
    },
  };
}
