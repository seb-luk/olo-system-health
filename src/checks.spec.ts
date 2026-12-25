import { createLogger, type LogRecord, memoryOutput } from 'olo-logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHealth, type HealthOptions } from './index.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const readyHealth = (options: HealthOptions = {}) => {
  const health = createHealth(options);
  health.ready();
  return health;
};

const pending = () => new Promise<never>(() => {});

describe('probe ready with checks', () => {
  it('leaves out checks when none is registered', async () => {
    expect(await readyHealth().probe('ready')).toEqual({ status: 200, state: 'ready' });
  });

  it('passes when every check passes', async () => {
    const health = readyHealth();
    health.check('neo4j', async () => {});
    health.check('mongodb', () => 'anything');

    expect(await health.probe('ready')).toEqual({
      status: 200,
      state: 'ready',
      checks: { neo4j: 'passed', mongodb: 'passed' },
    });
  });

  it('is 503 when a check rejects or throws, also something that is not an Error', async () => {
    const health = readyHealth();
    health.check('rejects', () => Promise.reject(new Error('down')));
    health.check('throws', () => {
      throw new Error('down');
    });
    health.check('text', () => {
      throw 'down';
    });
    health.check('ok', () => undefined);

    expect(await health.probe('ready')).toEqual({
      status: 503,
      state: 'ready',
      checks: { rejects: 'failed', throws: 'failed', text: 'failed', ok: 'passed' },
    });
  });

  it('stays ready when only a check fails that is not critical', async () => {
    const health = readyHealth({ timeout: 100, maxAge: 0 });
    let neo4j = () => {};
    health.check('neo4j', () => neo4j(), { critical: true });
    health.check('search', () => Promise.reject(new Error('down')), { critical: false });
    health.check('slow', pending, { critical: false });
    const probe = async () => {
      const report = health.probe('ready');
      await vi.advanceTimersByTimeAsync(100);
      return report;
    };
    expect(await probe()).toEqual({
      status: 200,
      state: 'ready',
      checks: { neo4j: 'passed', search: 'failed', slow: 'timedOut' },
    });
    neo4j = () => {
      throw new Error('down');
    };
    expect(await probe()).toMatchObject({ status: 503, checks: { neo4j: 'failed', search: 'failed' } });
  });

  it('marks a check that takes longer than the timeout as timedOut', async () => {
    const health = readyHealth({ timeout: 100 });
    health.check('slow', pending);

    const report = health.probe('ready');
    await vi.advanceTimersByTimeAsync(100);

    expect(await report).toEqual({ status: 503, state: 'ready', checks: { slow: 'timedOut' } });
  });

  it('uses the timeout of the check over the default', async () => {
    const health = readyHealth({ timeout: 100 });
    health.check('slow', () => new Promise((resolve) => setTimeout(resolve, 200)), { timeout: 500 });

    const report = health.probe('ready');
    await vi.advanceTimersByTimeAsync(200);

    expect((await report).checks).toEqual({ slow: 'passed' });
  });

  it('leaves a check that rejects after its timeout without an unhandled rejection', async () => {
    const health = readyHealth({ timeout: 100 });
    health.check('late', () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 200)));

    const report = health.probe('ready');
    await vi.advanceTimersByTimeAsync(300);

    expect((await report).checks).toEqual({ late: 'timedOut' });
  });

  it('does not make the app fail', async () => {
    const shutdown = { isRunning: false, run: vi.fn() };
    const health = readyHealth({ shutdown });
    health.check('neo4j', () => Promise.reject(new Error('down')));

    await health.probe('ready');

    expect(health.state).toBe('ready');
    expect(health.accepting).toBe(true);
    expect(shutdown.run).not.toHaveBeenCalled();
  });

  it('has no error texts in the report', async () => {
    const health = readyHealth();
    health.check('neo4j', () => Promise.reject(new Error('neo4j://secret-host:7687 refused')));

    const response = await health.response('ready');

    expect(await response.text()).not.toContain('secret-host');
  });
});

describe('when checks run', () => {
  it('runs a check at most once per maxAge', async () => {
    const fn = vi.fn();
    const health = readyHealth({ maxAge: 1_000 });
    health.check('neo4j', fn);

    await health.probe('ready');
    await vi.advanceTimersByTimeAsync(999);
    await health.probe('ready');
    expect(fn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await health.probe('ready');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('uses the maxAge of the check over the default', async () => {
    const fn = vi.fn();
    const health = readyHealth({ maxAge: 1_000 });
    health.check('neo4j', fn, { maxAge: 0 });

    await health.probe('ready');
    await health.probe('ready');

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('shares one run between probes that arrive while it runs', async () => {
    let finish = () => {};
    const fn = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const health = readyHealth();
    health.check('neo4j', fn);

    const one = health.probe('ready');
    const two = health.probe('ready');
    await vi.advanceTimersByTimeAsync(0);
    finish();

    expect((await one).checks).toEqual({ neo4j: 'passed' });
    expect((await two).checks).toEqual({ neo4j: 'passed' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('runs no checks while the app is not ready', async () => {
    const fn = vi.fn();
    const health = createHealth();
    health.check('neo4j', fn);

    expect(await health.probe('ready')).toEqual({ status: 503, state: 'starting' });
    health.fail('broken');
    expect(await health.probe('ready')).toEqual({ status: 503, state: 'failed' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('never runs checks for the probe live', async () => {
    const fn = vi.fn();
    const health = readyHealth();
    health.check('neo4j', fn);

    expect(await health.probe('live')).toEqual({ status: 200, state: 'ready' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('reports the state after the checks, if it changed while they ran', async () => {
    const shutdown = { isRunning: false, run: vi.fn() };
    const health = readyHealth({ shutdown });
    health.check('neo4j', () => {
      shutdown.isRunning = true;
    });

    expect(await health.probe('ready')).toEqual({ status: 503, state: 'stopping' });
  });

  it('starts no timer in the background', async () => {
    const health = readyHealth();
    health.check('neo4j', () => undefined);

    await health.probe('ready');

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('check', () => {
  it('returns a function that removes the check', async () => {
    const health = readyHealth();
    const remove = health.check('neo4j', () => Promise.reject(new Error('down')));

    remove();
    remove();

    expect(await health.probe('ready')).toEqual({ status: 200, state: 'ready' });
  });

  it('throws a TypeError for a name that is registered already', () => {
    const health = createHealth();
    health.check('neo4j', () => undefined);

    expect(() => health.check('neo4j', () => undefined)).toThrow(TypeError);
  });

  it('accepts the name again after the check was removed, and the old remove function leaves the new one', async () => {
    const health = readyHealth();
    const removeOld = health.check('neo4j', () => undefined);
    removeOld();
    health.check('neo4j', () => Promise.reject(new Error('down')));

    removeOld();

    expect((await health.probe('ready')).checks).toEqual({ neo4j: 'failed' });
  });
});

describe('logging', () => {
  const setupLog = () => {
    const output = memoryOutput();
    const logger = createLogger({ app: 'test', outputs: [output] });
    const find = (filter: (record: LogRecord) => boolean) => output.records.filter(filter);
    return { logger, find };
  };

  it('logs a passing check as a debug operation', async () => {
    const { logger, find } = setupLog();
    const health = readyHealth({ logger });
    health.check('neo4j', () => undefined);

    await health.probe('ready');

    const [record] = find((r) => r.operation === 'health.check');
    expect(record).toMatchObject({ level: 'debug', outcome: 'success', attributes: { check: 'neo4j' } });
  });

  it('adds a warn note to the operation of a failing check', async () => {
    const { logger, find } = setupLog();
    const health = readyHealth({ logger });
    health.check('neo4j', () => Promise.reject(new Error('down')));

    await health.probe('ready');

    const end = find((r) => r.operation === 'health.check' && r.outcome !== undefined)[0];
    const note = find((r) => r.message === 'Check failed')[0];
    expect(end).toMatchObject({ outcome: 'failed', result: { message: 'down' } });
    expect(note).toMatchObject({ level: 'warn', spanId: end?.spanId });
  });

  it('adds a warn note to the operation of a check that timed out', async () => {
    const { logger, find } = setupLog();
    const health = readyHealth({ logger, timeout: 100 });
    health.check('neo4j', pending);

    const report = health.probe('ready');
    await vi.advanceTimersByTimeAsync(100);
    await report;

    expect(find((r) => r.message === 'Check timed out')[0]).toMatchObject({
      level: 'warn',
      attributes: { timeout: 100 },
    });
  });

  it('writes health.recovered when a check passes after it had failed', async () => {
    const { logger, find } = setupLog();
    const health = readyHealth({ logger, maxAge: 0 });
    let down = true;
    health.check('neo4j', () => (down ? Promise.reject(new Error('down')) : undefined));

    await health.probe('ready');
    await health.probe('ready');
    down = false;
    await health.probe('ready');
    await health.probe('ready');

    expect(find((r) => r.operation === 'health.recovered')).toEqual([
      expect.objectContaining({ attributes: { check: 'neo4j' } }),
    ]);
  });
});
