import { createLogger, type LogRecord, memoryOutput } from 'olo-logger';
import { createShutdown } from 'olo-shutdown';
import { describe, expect, it, vi } from 'vitest';
import { createHealth, type HealthShutdown } from './index.js';

const setupLog = () => {
  const output = memoryOutput();
  const logger = createLogger({ app: 'test', outputs: [output] });
  const find = (operation: string): LogRecord[] => output.records.filter((r) => r.operation === operation);
  return { logger, records: output.records, find };
};

const mockShutdown = () => {
  const shutdown = {
    isRunning: false,
    run: vi.fn(async () => {
      shutdown.isRunning = true;
      return { ok: false, failed: [], skipped: [], timedOut: false };
    }),
  };
  return shutdown;
};

describe('state', () => {
  it('starts as starting: live passes, ready does not', async () => {
    const health = createHealth();

    expect(health.state).toBe('starting');
    expect(health.accepting).toBe(false);
    expect(await health.probe('live')).toEqual({ status: 200, state: 'starting' });
    expect(await health.probe('ready')).toEqual({ status: 503, state: 'starting' });
  });

  it('is ready after ready(), and logs it once', async () => {
    const { logger, find } = setupLog();
    const health = createHealth({ logger });

    health.ready();
    health.ready();

    expect(health.state).toBe('ready');
    expect(health.accepting).toBe(true);
    expect(await health.probe('ready')).toEqual({ status: 200, state: 'ready' });
    expect(find('health.ready')).toHaveLength(1);
  });

  it('is stopping while the shutdown runs, however it started, and stays live', async () => {
    const shutdown = mockShutdown();
    const health = createHealth({ shutdown });
    health.ready();

    shutdown.isRunning = true;

    expect(health.state).toBe('stopping');
    expect(health.accepting).toBe(false);
    expect(await health.probe('live')).toEqual({ status: 200, state: 'stopping' });
    expect(await health.probe('ready')).toEqual({ status: 503, state: 'stopping' });
  });

  it('follows a real shutdown controller', async () => {
    const shutdown = createShutdown();
    const health = createHealth({ shutdown });
    health.ready();

    const done = shutdown.run('SIGTERM');

    expect(health.state).toBe('stopping');
    await done;
    expect(health.state).toBe('stopping');
  });

  it('keeps two monitors apart', () => {
    const one = createHealth();
    const two = createHealth();

    one.ready();
    two.fail('broken');

    expect(one.state).toBe('ready');
    expect(two.state).toBe('failed');
  });
});

describe('fail', () => {
  it('fails both probes, and ready() changes nothing afterwards', async () => {
    const health = createHealth();

    health.fail('broken');
    health.ready();

    expect(health.state).toBe('failed');
    expect(health.accepting).toBe(false);
    expect(await health.probe('live')).toEqual({ status: 503, state: 'failed' });
    expect(await health.probe('ready')).toEqual({ status: 503, state: 'failed' });
  });

  it('wins over a running shutdown', () => {
    const shutdown = mockShutdown();
    const health = createHealth({ shutdown });

    health.fail('broken');

    expect(shutdown.isRunning).toBe(true);
    expect(health.state).toBe('failed');
  });

  it('calls run of the shutdown controller once, with the cause', () => {
    const shutdown = mockShutdown();
    const health = createHealth({ shutdown });
    const cause = new Error('disk full');

    health.fail('disk', cause);
    health.fail('again', new Error('other'));

    expect(shutdown.run).toHaveBeenCalledTimes(1);
    expect(shutdown.run).toHaveBeenCalledWith('health.failure', cause);
  });

  it('passes a cause even without one, so the shutdown fails', async () => {
    const shutdown = createShutdown();
    const health = createHealth({ shutdown });

    health.fail('broken');

    expect((await shutdown.done).ok).toBe(false);
  });

  it('logs the reason and the cause once', () => {
    const { logger, find } = setupLog();
    const health = createHealth({ logger });

    health.fail('disk', new Error('disk full'));
    health.fail('again');

    const records = find('health.failed');
    expect(records).toHaveLength(1);
    expect(records[0]?.attributes).toMatchObject({ reason: 'disk', cause: { message: 'disk full' } });
  });

  it('only changes the state without a shutdown controller', () => {
    const health = createHealth();

    expect(() => health.fail('broken')).not.toThrow();
    expect(health.state).toBe('failed');
  });

  it('never throws, even if the controller does', () => {
    const throwing: HealthShutdown = {
      isRunning: false,
      run: () => {
        throw new Error('broken controller');
      },
    };
    const rejecting: HealthShutdown = { isRunning: false, run: () => Promise.reject(new Error('broken controller')) };

    expect(() => createHealth({ shutdown: throwing }).fail('broken')).not.toThrow();
    expect(() => createHealth({ shutdown: rejecting }).fail('broken')).not.toThrow();
  });
});

describe('setup', () => {
  it('runs fn once and then returns the same value', async () => {
    const fn = vi.fn(async () => ({ indexes: 3 }));
    const health = createHealth();
    const run = health.setup('search.indexes', fn);

    const first = await run();
    const second = await run();

    expect(first).toEqual({ indexes: 3 });
    expect(second).toBe(first);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('shares one run between calls while it runs', async () => {
    let finish = (_: string) => {};
    const fn = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const run = createHealth().setup('slow', fn);

    const one = run();
    const two = run();
    finish('done');

    expect(await one).toBe('done');
    expect(await two).toBe('done');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('accepts a synchronous fn', async () => {
    const run = createHealth().setup('sync', () => 7);

    expect(await run()).toBe(7);
  });

  it('rejects with the error of fn, and tries again on the next call', async () => {
    const error = new Error('not yet');
    const fn = vi.fn<() => Promise<string>>().mockRejectedValueOnce(error).mockResolvedValueOnce('done');
    const run = createHealth().setup('flaky', fn, { critical: false });

    await expect(run()).rejects.toBe(error);
    expect(await run()).toBe('done');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('tries again after fn threw synchronously', async () => {
    let calls = 0;
    const run = createHealth().setup(
      'sync',
      () => {
        calls += 1;
        if (calls === 1) throw new Error('first');
        return 'second';
      },
      { critical: false },
    );

    await expect(run()).rejects.toThrow('first');
    expect(await run()).toBe('second');
  });

  it('makes the app fail when a critical setup fails, which is the default', async () => {
    const shutdown = mockShutdown();
    const health = createHealth({ shutdown });
    const error = new Error('no universe');
    const run = health.setup('universe.setup', () => Promise.reject(error));

    await expect(run()).rejects.toBe(error);

    expect(health.state).toBe('failed');
    expect(shutdown.run).toHaveBeenCalledWith('health.failure', error);
  });

  it('leaves the app as it is when a setup that is not critical fails', async () => {
    const shutdown = mockShutdown();
    const health = createHealth({ shutdown });
    const run = health.setup('graph.setup', () => Promise.reject(new Error('later')), { critical: false });

    await expect(run()).rejects.toThrow('later');

    expect(health.state).toBe('starting');
    expect(shutdown.run).not.toHaveBeenCalled();
  });

  it('calls run of the controller once when two critical setups fail', async () => {
    const shutdown = mockShutdown();
    const health = createHealth({ shutdown });

    await expect(health.setup('one', () => Promise.reject(new Error('one')))()).rejects.toThrow();
    await expect(health.setup('two', () => Promise.reject(new Error('two')))()).rejects.toThrow();

    expect(shutdown.run).toHaveBeenCalledTimes(1);
  });

  it('does not make the app ready', async () => {
    const health = createHealth();

    await health.setup('clusters.setup', () => undefined)();

    expect(health.state).toBe('starting');
  });

  it('runs as an operation with its name and whether it is critical', async () => {
    const { logger, find } = setupLog();
    const health = createHealth({ logger });

    await health.setup('clusters.setup', () => undefined)();
    await expect(
      health.setup('graph.setup', () => Promise.reject(new Error('x')), { critical: false })(),
    ).rejects.toThrow();

    expect(find('clusters.setup')[0]).toMatchObject({ outcome: 'success', attributes: { critical: true } });
    expect(find('graph.setup')[0]).toMatchObject({ outcome: 'failed', attributes: { critical: false } });
  });
});

describe('response', () => {
  it('is the report as JSON, with no-store', async () => {
    const health = createHealth();

    const response = await health.response('ready');

    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 503, state: 'starting' });
  });
});
