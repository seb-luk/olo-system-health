/**
 * The global APIs the package uses beyond standard JavaScript. Browsers and server runtimes all have them.
 *
 * Only `tsconfig.lib.json` reads this file. It checks the package without DOM and Node types, so a global that is
 * missing here can't be used by accident. With DOM or Node types, the real declarations are used instead.
 *
 * In the monorepo, `tsconfig.lib.json` also reads the globals of `olo-shutdown`, because its source is part of the
 * program. They declare the same timers, which is allowed. The standalone repository has only this file.
 */

declare function setTimeout(handler: () => void, timeout?: number): unknown;
declare function clearTimeout(id: unknown): void;

interface Response {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

declare const Response: {
  new (body: string, init: { status: number; headers: Record<string, string> }): Response;
};
