import { silentLogger } from 'olo-logger';
import { createChecks } from './checks.js';
import type { HealthMonitor, HealthOptions, HealthReport, HealthState, ProbeKind, SetupOptions } from './types.js';

const noop = () => {};

/**
 * Creates the health monitor of an app. The app creates one and passes it on.
 *
 * The state starts as `starting`. The app calls `ready()` after its setups, and `fail()` when it is broken.
 */
export function createHealth(options: HealthOptions = {}): HealthMonitor {
  const logger = options.logger ?? silentLogger;
  const { shutdown } = options;
  const checks = createChecks(logger, { timeout: options.timeout ?? 2_000, maxAge: options.maxAge ?? 5_000 });
  let started = false;
  let failed = false;

  const state = (): HealthState => {
    if (failed) return 'failed';
    if (shutdown?.isRunning) return 'stopping';
    return started ? 'ready' : 'starting';
  };

  const fail = (reason: string, cause?: unknown): void => {
    if (failed) return;
    failed = true;
    logger.event('health.failed', { reason, cause });
    if (!shutdown) return;
    try {
      // `run` never rejects, but the monitor must not throw if a controller of an app does.
      Promise.resolve(shutdown.run('health.failure', cause)).catch(noop);
    } catch {
      // The failure is in the log already.
    }
  };

  const ready = (): void => {
    if (started || failed) return;
    started = true;
    logger.event('health.ready');
  };

  const setup = <T>(name: string, fn: () => T | PromiseLike<T>, { critical = true }: SetupOptions = {}) => {
    let done: { value: T } | undefined;
    let running: Promise<T> | undefined;

    const attempt = async (): Promise<T> => {
      try {
        const value = await logger.run(name, { attributes: { critical } }, () => fn());
        done = { value };
        return value;
      } catch (error) {
        if (critical) fail(name, error);
        throw error;
      }
    };

    return (): Promise<T> => {
      if (done) return Promise.resolve(done.value);
      running ??= attempt().finally(() => {
        running = undefined;
      });
      return running;
    };
  };

  const probe = async (kind: ProbeKind): Promise<HealthReport> => {
    if (kind === 'live') {
      const current = state();
      return { status: current === 'failed' ? 503 : 200, state: current };
    }
    if (state() !== 'ready') return { status: 503, state: state() };
    const results = await checks.run();
    // The state may have changed while the checks ran.
    const current = state();
    const passed = current === 'ready' && Object.values(results ?? {}).every((result) => result === 'passed');
    if (current !== 'ready' || !results) return { status: passed ? 200 : 503, state: current };
    return { status: passed ? 200 : 503, state: current, checks: results };
  };

  const response = async (kind: ProbeKind): Promise<Response> => {
    const report = await probe(kind);
    return new Response(JSON.stringify(report), {
      status: report.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  };

  return {
    setup,
    check: checks.add,
    ready,
    fail,
    get state() {
      return state();
    },
    get accepting() {
      return state() === 'ready';
    },
    probe,
    response,
  };
}
