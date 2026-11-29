import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  installGracefulShutdown,
  shutdownTimeoutMs,
} from './graceful-shutdown';

function harness(close: () => Promise<void>, timeoutMs = 8000) {
  const target = new EventEmitter();
  const exit = vi.fn();
  const log = vi.fn();
  const app = { close: vi.fn(close) };
  const remove = installGracefulShutdown(app, {
    timeoutMs,
    exit,
    log,
    target: target as unknown as Pick<NodeJS.Process, 'on' | 'off'>,
  });
  return { target, exit, log, app, remove };
}

describe('installGracefulShutdown', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('closes the app on SIGTERM and exits 0', async () => {
    const h = harness(() => Promise.resolve());
    h.target.emit('SIGTERM', 'SIGTERM');
    await vi.runAllTimersAsync();
    expect(h.app.close).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledWith(0);
    expect(h.exit).toHaveBeenCalledTimes(1);
  });

  it('handles SIGINT the same way', async () => {
    const h = harness(() => Promise.resolve());
    h.target.emit('SIGINT', 'SIGINT');
    await vi.runAllTimersAsync();
    expect(h.exit).toHaveBeenCalledWith(0);
  });

  it('waits for close (in-flight requests) before exiting', async () => {
    let finish!: () => void;
    const h = harness(() => new Promise<void>((resolve) => { finish = resolve; }));
    h.target.emit('SIGTERM', 'SIGTERM');
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.exit).not.toHaveBeenCalled();
    finish();
    await vi.runAllTimersAsync();
    expect(h.exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 at the deadline when close hangs (never left for SIGKILL)', async () => {
    const h = harness(() => new Promise<void>(() => {}), 5000);
    h.target.emit('SIGTERM', 'SIGTERM');
    await vi.advanceTimersByTimeAsync(4999);
    expect(h.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.exit).toHaveBeenCalledWith(1);
  });

  it('exits 1 when close rejects, and clears the deadline', async () => {
    const h = harness(() => Promise.reject(new Error('pool busy')));
    h.target.emit('SIGTERM', 'SIGTERM');
    await vi.runAllTimersAsync();
    expect(h.exit).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledWith(1);
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining('pool busy'));
  });

  it('a second signal while closing does not close twice', async () => {
    const h = harness(() => Promise.resolve());
    h.target.emit('SIGTERM', 'SIGTERM');
    h.target.emit('SIGTERM', 'SIGTERM');
    h.target.emit('SIGINT', 'SIGINT');
    await vi.runAllTimersAsync();
    expect(h.app.close).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledTimes(1);
  });

  it('the returned function removes the handlers', async () => {
    const h = harness(() => Promise.resolve());
    h.remove();
    h.target.emit('SIGTERM', 'SIGTERM');
    await vi.runAllTimersAsync();
    expect(h.app.close).not.toHaveBeenCalled();
  });
});

describe('shutdownTimeoutMs', () => {
  it('defaults below the Docker stop timeout of 10 s', () => {
    expect(shutdownTimeoutMs({} as NodeJS.ProcessEnv)).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBeLessThan(10_000);
  });

  it('reads SHUTDOWN_TIMEOUT_MS and ignores garbage', () => {
    expect(shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: '3000' } as NodeJS.ProcessEnv)).toBe(3000);
    expect(shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: 'abc' } as NodeJS.ProcessEnv)).toBe(
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
    );
    expect(shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: '0' } as NodeJS.ProcessEnv)).toBe(
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
    );
  });
});
