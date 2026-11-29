/**
 * Graceful shutdown for the API process.
 *
 * Without this, `docker stop` (and every `compose up --force-recreate`) waited
 * the full stop timeout and then SIGKILLed the API (exit 137): the process is
 * PID 1 in the image, SIGTERM is caught but nothing closes the Nest app, so
 * in-flight requests were cut instead of being allowed to finish.
 *
 * On the first SIGTERM/SIGINT this calls `app.close()` — which stops accepting
 * connections, lets in-flight requests finish, and runs the Nest lifecycle
 * hooks (onModuleDestroy / beforeApplicationShutdown / onApplicationShutdown)
 * — and then exits 0. A hard deadline (default 8 s, below Docker's default
 * 10 s stop timeout) exits 1 if closing hangs, so the orchestrator never has to
 * fall back to SIGKILL.
 *
 * `app.enableShutdownHooks()` is deliberately NOT used: after closing it
 * re-raises the signal on itself, and a PID 1 without a handler ignores that
 * signal, so the process would linger until SIGKILL anyway.
 */

export interface ClosableApp {
  close(): Promise<void>;
}

export interface GracefulShutdownOptions {
  /** Hard deadline for `app.close()`, in ms. Defaults to SHUTDOWN_TIMEOUT_MS or 8000. */
  timeoutMs?: number;
  signals?: NodeJS.Signals[];
  /** Injected in tests; defaults to `process.exit`. */
  exit?: (code: number) => void;
  log?: (message: string) => void;
  /** Injected in tests; defaults to `process`. */
  target?: Pick<NodeJS.Process, 'on' | 'off'>;
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8000;

export function shutdownTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env['SHUTDOWN_TIMEOUT_MS']);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SHUTDOWN_TIMEOUT_MS;
}

/**
 * Installs the signal handlers. Returns a function that removes them (tests).
 */
export function installGracefulShutdown(
  app: ClosableApp,
  options: GracefulShutdownOptions = {},
): () => void {
  const timeoutMs = options.timeoutMs ?? shutdownTimeoutMs();
  const signals = options.signals ?? ['SIGTERM', 'SIGINT'];
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const log = options.log ?? ((message: string) => console.log(message));
  const target = options.target ?? process;

  let closing = false;
  const handler = (signal: NodeJS.Signals) => {
    if (closing) return; // a second signal while closing changes nothing
    closing = true;
    log(`HAIP API: ${signal} received, closing (deadline ${timeoutMs} ms)`);

    const deadline = setTimeout(() => {
      log(`HAIP API: close did not finish within ${timeoutMs} ms, exiting`);
      exit(1);
    }, timeoutMs);
    deadline.unref?.();

    app.close().then(
      () => {
        clearTimeout(deadline);
        log('HAIP API: closed');
        exit(0);
      },
      (error: unknown) => {
        clearTimeout(deadline);
        log(`HAIP API: close failed: ${error instanceof Error ? error.message : String(error)}`);
        exit(1);
      },
    );
  };

  for (const signal of signals) target.on(signal, handler);
  return () => {
    for (const signal of signals) target.off(signal, handler);
  };
}
