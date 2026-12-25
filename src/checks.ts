import type { Logger } from 'olo-logger';
import type { CheckOptions, CheckResult } from './types.js';

interface Entry {
  readonly fn: () => unknown;
  readonly timeout: number;
  readonly maxAge: number;
  readonly critical: boolean;
  result?: CheckResult;
  /** When the last result arrived, from `Date.now()`. */
  at: number;
  running?: Promise<CheckResult> | undefined;
}

const noop = () => {};

/** The checks of one monitor: registration, the cache, the timeout and logging. */
export function createChecks(logger: Logger, defaults: { readonly timeout: number; readonly maxAge: number }) {
  const entries = new Map<string, Entry>();

  const add = (name: string, fn: () => unknown, options: CheckOptions = {}): (() => void) => {
    if (entries.has(name)) throw new TypeError(`olo-system-health: a check named "${name}" is registered already`);
    const entry: Entry = {
      fn,
      timeout: options.timeout ?? defaults.timeout,
      maxAge: options.maxAge ?? defaults.maxAge,
      critical: options.critical ?? true,
      at: 0,
    };
    entries.set(name, entry);
    return () => {
      if (entries.get(name) === entry) entries.delete(name);
    };
  };

  // The level is fixed when the operation starts, so a passing check stays at `debug`, and a failing one adds a `warn`
  // note to its operation.
  const measure = (name: string, entry: Entry): Promise<CheckResult> =>
    logger.run('health.check', { attributes: { check: name }, level: 'debug' }, async (op) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'timedOut'>((resolve) => {
        timer = setTimeout(() => resolve('timedOut'), entry.timeout);
      });
      const work = new Promise((resolve) => resolve(entry.fn()));
      // A check that ends after its timeout is left to end on its own, without an unhandled rejection.
      work.catch(noop);
      try {
        const result = await Promise.race([work.then(() => 'passed' as const), timedOut]);
        if (result === 'timedOut') {
          op.warn('Check timed out', { timeout: entry.timeout });
          op.fail(new Error(`Timed out after ${entry.timeout} ms`));
        }
        return result;
      } catch (error) {
        op.warn('Check failed');
        op.fail(error);
        return 'failed';
      } finally {
        clearTimeout(timer);
      }
    });

  const get = (name: string, entry: Entry): CheckResult | Promise<CheckResult> => {
    if (entry.running) return entry.running;
    if (entry.result !== undefined && Date.now() - entry.at < entry.maxAge) return entry.result;
    const previous = entry.result;
    entry.running = measure(name, entry).then((result) => {
      entry.result = result;
      entry.at = Date.now();
      entry.running = undefined;
      if (result === 'passed' && previous !== undefined && previous !== 'passed') {
        logger.event('health.recovered', { check: name });
      }
      return result;
    });
    return entry.running;
  };

  /** Runs every check that has no fresh result. `passed` ignores those that aren't critical. `undefined` if no check is registered. */
  const run = async (): Promise<{ results: Record<string, CheckResult>; passed: boolean } | undefined> => {
    if (entries.size === 0) return undefined;
    const list = [...entries];
    const results = await Promise.all(list.map(([name, entry]) => get(name, entry)));
    return {
      results: Object.fromEntries(list.map(([name], index) => [name, results[index] ?? 'failed'])),
      passed: list.every(([, { critical }], index) => !critical || results[index] === 'passed'),
    };
  };

  return { add, run };
}
