# olo-system-health

Knows whether your app can take requests, and tells the platform that runs it, such as Kubernetes or a load balancer. It runs your setups once, checks what your app needs while it runs, and stops the app in order when it is broken.

> [!NOTE]
> This repository is a public distribution mirror of `olo-system-health`. Core development takes place in a private monorepo; commits here correspond to tagged releases and verified syncs.

## Installation

```sh
npm install olo-system-health
```

The package is ESM only, and runs in browsers and server runtimes. It uses the web standard `Response`. It logs through [`olo-logger`](https://github.com/seb-luk/olo-logger) and stops the app through [`olo-shutdown`](https://github.com/seb-luk/olo-shutdown).

## Use it in an app

Create one monitor in your app, next to the logger and the shutdown controller:

```ts
import { createLogger, jsonOutput } from 'olo-logger';
import { createShutdown } from 'olo-shutdown';
import { handleSignals } from 'olo-shutdown/node';
import { createHealth } from 'olo-system-health';

const logger = createLogger({ app: 'olo-content', outputs: [jsonOutput()] });
const shutdown = createShutdown({ logger });
const health = createHealth({ logger, shutdown });

// Start the server first, so it answers the probes while the app starts.
const webserver = app.listen(3000);
handleSignals(shutdown, { uncaught: true });

health.check('neo4j', () => neo4j.verify());

await health.setup('clusters.setup', () => clusters.setup())();
await health.setup('universe.setup', () => createMainUniverse(clusters))();
health.ready();
```

| Option | Meaning | Default |
| --- | --- | --- |
| `logger` | Where setups, checks and changes of state are logged | silent |
| `shutdown` | The controller of `olo-shutdown`. `fail` calls its `run`. | none |
| `timeout` | Milliseconds a check may take before it counts as `timedOut` | `2_000` |
| `maxAge` | Milliseconds the result of a check is reused for | `5_000` |

## States

| State | When | `live` | `ready` |
| --- | --- | --- | --- |
| `starting` | From `createHealth` until `ready()` | 200 | 503 |
| `ready` | After `ready()` | 200 | 200 if every critical check passes |
| `stopping` | While the shutdown runs, however it started | 200 | 503 |
| `failed` | After `fail()`, or when a critical setup fails | 503 | 503 |

- **`failed` is final.** The app stops, and the platform starts a new one.
- **`stopping` stays live,** so the platform doesn't kill the app before its shutdown has finished. The probe `ready` fails at once, so no new requests arrive.
- **`health.state`** is the current state, and **`health.accepting`** is `true` while it is `ready`.

## Setups

`setup` returns a function that runs your setup until it has succeeded once:

```ts
const setupIndexes = health.setup('search.indexes', () => createIndexes(engine));

await setupIndexes(); // runs createIndexes, as the operation search.indexes
await setupIndexes(); // returns the same value at once
```

- Calls while it runs share one run.
- A failure rejects with the error of your function. The next call tries again, so the setup must be safe to repeat.
- A setup is critical by default: if it fails, the app fails. Pass `{ critical: false }` for one that may fail and be tried again later.
- A setup doesn't make the app ready. Call `health.ready()` after the last one.

## Checks

A check tells whether something your app needs works now, such as a database:

```ts
const remove = health.check('neo4j', () => neo4j.verify(), { timeout: 1_000 });
```

- **A check that throws or rejects fails.** One that takes longer than `timeout` is `timedOut`.
- **Checks run only for the probe `ready`,** when a probe asks for them, and never in the background. A result is reused for `maxAge`, and probes that arrive while a check runs share its result.
- **A failing check makes the app not ready, but not failed.** The database may come back, and restarting the app wouldn't help.
- **With `critical: false`, the app stays ready** when the check fails, and the report still shows it. Use it for something that the app can do without, such as a search engine.
- **The probe `live` never runs checks.**
- **Each check has its own name.** A second check with the same name throws a `TypeError`. The returned function removes the check.

## Probes and routes

`probe` returns a report, and `response` the same report as a JSON `Response` with `cache-control: no-store`:

```ts
await health.probe('ready');
// { status: 503, state: 'ready', checks: { neo4j: 'passed', mongodb: 'failed' } }
```

A report has no error texts, because the endpoints are often public. The reason is in the log.

The package doesn't depend on a web framework, so your app writes the routes. With a framework that uses the standard `Request` and `Response`, such as Hono:

```ts
app.get('/system/health', () => health.response('live'));
app.get('/system/ready', () => health.response('ready'));

app.use(async (c, next) => {
  if (!health.accepting) return c.json(renderResult(unavailable, { phrases, locale }), 503);
  await next();
});
```

`unavailable` is a result of [`olo-message`](https://github.com/seb-luk/olo-message) with the message `common_serviceUnavailable`, which your app renders like any other. With Koa:

```ts
router.get('/system/ready', async (ctx) => {
  const report = await health.probe('ready');
  ctx.status = report.status;
  ctx.body = report;
});
```

## Failures

Call `fail` when your app is broken:

```ts
health.fail('search.engine', error);
```

It logs the event `health.failed` with the reason and the error, and calls `shutdown.run('health.failure', error)` once. Without a shutdown controller, it only changes the state. Calling it again does nothing.

Packages don't get the monitor. A database client throws from `verify()`, and your app decides whether that means the app is broken. A single failed request doesn't. Uncaught errors stop the app through `handleSignals(shutdown, { uncaught: true })` of `olo-shutdown/node`.

## Logging

| Record | When |
| --- | --- |
| An operation with the name of the setup | Each run of a setup |
| The event `health.ready` | `ready()` |
| The event `health.failed` | `fail()` |
| The operation `health.check` at `debug`, with a `warn` note if it fails | Each run of a check |
| The event `health.recovered` | A check passes after it had failed |

## Moving from the old packages

| Old | New |
| --- | --- |
| `new OloSystemHealth()`, shared through static fields | `createHealth({ logger, shutdown })`, created once by the app |
| `setSystemReady()` | `ready()` |
| `setSystemFailure()` | `fail(reason, cause)` |
| `setOptions({ shutdownOnFailure: true })`, which sends `SIGTERM` | Pass `shutdown`. `fail` calls its `run`. |
| `systemReady()`, `systemHealthy()` | `probe('ready')`, `probe('live')` |
| `systemAvailable()` | `accepting` |
| `KoaSystemRoutes`, `koaOloSystemHealth()` | Routes and middleware of the app, with `probe`, `response` and `accepting` |
| `new OloSetup(routine, { critical }).getSetupMethod()` from `olo-setup` | `health.setup(name, routine, { critical })` |
| A setup returns a `MessageKey` | A setup returns its value or rejects |
| `systemHealth` as a dependency of the database clients | Clients throw, and the app calls `fail` |

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
```
