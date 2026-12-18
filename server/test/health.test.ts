import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { makeApp } from './helpers.js';
import { createShutdown } from '../src/lifecycle.js';
import { createLogger } from '../src/logger.js';

describe('/livez and /readyz', () => {
  it('answers /livez without touching the database', async () => {
    const ctx = makeApp();
    ctx.db.close();
    const res = await request(ctx.app).get('/livez');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'alive' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers /readyz after pinging the database', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/readyz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready' });
  });

  it('answers 503 on /readyz when the database cannot be reached, and logs why', async () => {
    const ctx = makeApp();
    ctx.db.close();
    const res = await request(ctx.app).get('/readyz');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'unavailable' });
    expect(ctx.logs.some((l) => l.event === 'readiness.failed')).toBe(true);
  });

  it('answers 503 on /readyz while shutting down, but stays alive', async () => {
    const ctx = makeApp();
    ctx.readiness.shuttingDown = true;
    expect((await request(ctx.app).get('/readyz')).status).toBe(503);
    expect((await request(ctx.app).get('/readyz')).body).toEqual({ status: 'shutting_down' });
    expect((await request(ctx.app).get('/livez')).status).toBe(200);
  });

  it('keeps the existing /api/health route', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
  });
});

describe('shutdown', () => {
  afterEach(() => vi.useRealTimers());

  function parts() {
    const lines: string[] = [];
    const calls: string[] = [];
    let onClose: ((error?: Error) => void) | undefined;
    const server = {
      close: vi.fn((callback?: (error?: Error) => void) => { calls.push('close'); onClose = callback; return server as any; }),
      closeIdleConnections: vi.fn(() => { calls.push('closeIdle'); }),
      closeAllConnections: vi.fn(() => { calls.push('closeAll'); }),
    };
    const db = { close: vi.fn(() => { calls.push('db.close'); }) };
    const exit = vi.fn((code: number) => { calls.push(`exit:${code}`); });
    const readiness = { shuttingDown: false };
    const logger = createLogger({ level: 'info' }, { write: (line: string) => { lines.push(line); } });
    return { server, db, exit, readiness, logger, calls, lines, finish: (error?: Error) => onClose?.(error) };
  }

  it('fails readiness, stops the server, drops idle connections, then closes the database and exits 0', () => {
    const p = parts();
    const shutdown = createShutdown({ server: p.server, db: p.db, logger: p.logger, readiness: p.readiness, timeoutMs: 10_000, exit: p.exit });
    shutdown('SIGTERM');
    expect(p.readiness.shuttingDown).toBe(true);
    expect(p.calls).toEqual(['close', 'closeIdle']);
    expect(p.db.close).not.toHaveBeenCalled();

    p.finish();
    expect(p.calls).toEqual(['close', 'closeIdle', 'db.close', 'exit:0']);
    expect(p.lines.join('')).toContain('shutdown.completed');
  });

  it('ignores a second signal while shutting down', () => {
    const p = parts();
    const shutdown = createShutdown({ server: p.server, db: p.db, logger: p.logger, readiness: p.readiness, timeoutMs: 10_000, exit: p.exit });
    shutdown('SIGTERM');
    shutdown('SIGINT');
    expect(p.server.close).toHaveBeenCalledTimes(1);
  });

  it('forces the exit after the timeout when connections never drain', () => {
    vi.useFakeTimers();
    const p = parts();
    const shutdown = createShutdown({ server: p.server, db: p.db, logger: p.logger, readiness: p.readiness, timeoutMs: 10_000, exit: p.exit });
    shutdown('SIGTERM');
    vi.advanceTimersByTime(9_999);
    expect(p.exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(p.calls).toContain('closeAll');
    expect(p.exit).toHaveBeenCalledWith(1);
    expect(p.lines.join('')).toContain('shutdown.forced');
  });

  it('does not force the exit once the server has closed', () => {
    vi.useFakeTimers();
    const p = parts();
    const shutdown = createShutdown({ server: p.server, db: p.db, logger: p.logger, readiness: p.readiness, timeoutMs: 10_000, exit: p.exit });
    shutdown('SIGINT');
    p.finish();
    vi.advanceTimersByTime(60_000);
    expect(p.exit).toHaveBeenCalledTimes(1);
    expect(p.exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 when the server or the database does not close cleanly', () => {
    const failing = parts();
    createShutdown({ server: failing.server, db: failing.db, logger: failing.logger, readiness: failing.readiness, timeoutMs: 10_000, exit: failing.exit })('SIGTERM');
    failing.finish(new Error('close failed'));
    expect(failing.exit).toHaveBeenCalledWith(1);

    const dbFails = parts();
    dbFails.db.close.mockImplementation(() => { throw new Error('locked'); });
    createShutdown({ server: dbFails.server, db: dbFails.db, logger: dbFails.logger, readiness: dbFails.readiness, timeoutMs: 10_000, exit: dbFails.exit })('SIGTERM');
    dbFails.finish();
    expect(dbFails.exit).toHaveBeenCalledWith(1);
  });

  it('closes a real server and database in order', async () => {
    const ctx = makeApp();
    const server = ctx.app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const done = new Promise<number>((resolve) => {
      createShutdown({ server, db: ctx.db, logger: ctx.logger, readiness: ctx.readiness, timeoutMs: 5_000, exit: resolve })('SIGTERM');
    });
    expect(await done).toBe(0);
    expect(server.listening).toBe(false);
    expect(() => ctx.db.prepare('SELECT 1;').get()).toThrow();
  });
});
