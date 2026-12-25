import type { Logger } from 'olo-logger';
import type { Shutdown } from 'olo-shutdown';

/**
 * Where the app is in its life.
 * - `starting`: setups run, and the app doesn't take requests yet
 * - `ready`: the app takes requests
 * - `stopping`: the shutdown has started
 * - `failed`: the app is broken and stops. This is final.
 */
export type HealthState = 'starting' | 'ready' | 'stopping' | 'failed';

/**
 * What the platform asks.
 * - `live`: does the process work? The platform restarts it otherwise.
 * - `ready`: does the app take requests now? The platform sends none otherwise.
 */
export type ProbeKind = 'live' | 'ready';

/** How a check went. */
export type CheckResult = 'passed' | 'failed' | 'timedOut';

/** The answer for a probe. It has no error texts, because the endpoints are often public. */
export type HealthReport = Readonly<{
  /** `200` if the probe passed, also if a check failed that isn't critical, and `503` if not. */
  status: 200 | 503;
  state: HealthState;
  /** The result of each check, only for `ready`, while the state is `ready` and checks are registered. */
  checks?: Readonly<Record<string, CheckResult>>;
}>;

/** What the monitor needs of the `olo-shutdown` controller. */
export type HealthShutdown = Pick<Shutdown, 'run' | 'isRunning'>;

/** Options of `createHealth`. */
export interface HealthOptions {
  /** Where setups, checks and changes of state are logged. Default: silent. */
  logger?: Logger;
  /** The shutdown controller. `fail` calls its `run`, and the state is `stopping` while it runs. Default: none. */
  shutdown?: HealthShutdown;
  /** Milliseconds a check may take before it counts as `timedOut`. Default: `2_000`. */
  timeout?: number;
  /** Milliseconds the result of a check is reused for. Default: `5_000`. */
  maxAge?: number;
}

/** Options of `setup`. */
export interface SetupOptions {
  /** If `true`, a failure makes the app fail. Default: `true`. */
  critical?: boolean;
}

/** Options of `check`. They replace those of `createHealth` for this check. */
export interface CheckOptions {
  /** Milliseconds the check may take before it counts as `timedOut`. */
  timeout?: number;
  /** Milliseconds its result is reused for. */
  maxAge?: number;
  /**
   * If `false`, the app can do without what is checked: a failure is in the report, but the app stays ready.
   * Default: `true`.
   */
  critical?: boolean;
}

/** What `createHealth` returns. The app creates one and passes it on. */
export interface HealthMonitor {
  /**
   * Returns a function that runs `fn` until it has succeeded once.
   *
   * Calls while it runs share one run, and after a success every call returns the same value. A failure rejects
   * with the error of `fn`, and the next call tries again. A critical setup that fails calls `fail`.
   * @param name - The name of the operation the setup runs as, such as `clusters.setup`
   */
  setup<T>(name: string, fn: () => T | PromiseLike<T>, options?: SetupOptions): () => Promise<T>;
  /**
   * Registers a check for the probe `ready`, and returns a function that removes it.
   * @param name - The name of the check in reports and in the log, such as `neo4j`
   * @throws TypeError if a check with this name is registered already
   */
  check(name: string, fn: () => unknown, options?: CheckOptions): () => void;
  /** The app has started. Calling it again, or after `fail`, does nothing. */
  ready(): void;
  /**
   * The app is broken: logs it, and calls `run('health.failure', cause)` of the shutdown controller. Calling it again
   * does nothing.
   * @param reason - What failed, such as the name of a setup
   * @param cause - The error, if there is one
   */
  fail(reason: string, cause?: unknown): void;
  /** The current state. */
  readonly state: HealthState;
  /** `true` while the state is `ready`. It runs no checks, so middleware can read it on every request. */
  readonly accepting: boolean;
  /** Runs the checks if needed and returns the report. Never rejects. */
  probe(kind: ProbeKind): Promise<HealthReport>;
  /** The report as a JSON `Response`, with `cache-control: no-store`. Never rejects. */
  response(kind: ProbeKind): Promise<Response>;
}
