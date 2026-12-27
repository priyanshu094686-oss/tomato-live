import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { DbClient } from '../../src/db/pool.js';
import { signActorToken, verifyActorToken } from '../../src/modules/auth/jwt.js';
import { createAuthenticateHook, requireRoles } from '../../src/modules/auth/middleware.js';

function makeTestEnv(overrides: Record<string, string> = {}) {
  return loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-key-12345',
    ENABLE_EVAL: 'true',
    ...overrides,
  });
}

function makeMockDb(queryImpl?: DbClient['query']): DbClient {
  return {
    query: vi.fn(queryImpl ?? (async () => ({ rows: [], rowCount: 0 } as never))) as DbClient['query'],
  };
}

describe('Phase 1: Setup, Auth, Validation, Error Format, OpenAPI, Eval', () => {
  it('returns health check 200', async () => {
    const app = await buildApp({ db: makeMockDb(), env: makeTestEnv() });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('serves OpenAPI docs at /docs and /docs/json', async () => {
    const app = await buildApp({ db: makeMockDb(), env: makeTestEnv() });
    const docsRes = await app.inject({ method: 'GET', url: '/docs/static/index.html' });
    const jsonRes = await app.inject({ method: 'GET', url: '/docs/json' });

    expect([200, 302]).toContain(docsRes.statusCode);
    expect(jsonRes.statusCode).toBe(200);
    const spec = jsonRes.json();
    expect(spec.info.title).toBe('Tomato Live API');
    expect(spec.paths['/api/eval/actors']).toBeDefined();
    await app.close();
  });

  it('returns unified error format {"error":{"code","message"}} for 404', async () => {
    const app = await buildApp({ db: makeMockDb(), env: makeTestEnv() });
    const res = await app.inject({ method: 'GET', url: '/does-not-exist' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
      },
    });
    await app.close();
  });

  it('returns unified error format for Zod validation errors', async () => {
    const app = await buildApp({ db: makeMockDb(), env: makeTestEnv() });
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { role: 'invalid_role', name: '' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body).toHaveProperty('error.code', 'VALIDATION_ERROR');
    expect(typeof body.error.message).toBe('string');
    await app.close();
  });

  it('disables POST /api/eval/actors when ENABLE_EVAL=false', async () => {
    const app = await buildApp({
      db: makeMockDb(),
      env: makeTestEnv({ ENABLE_EVAL: 'false' }),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { role: 'customer', name: 'Alice' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: { code: 'NOT_FOUND', message: 'Route not found' },
    });
    await app.close();
  });

  it('creates actor and rider record via POST /api/eval/actors and returns valid JWT', async () => {
    const riderId = '11111111-1111-4111-8111-111111111111';
    const env = makeTestEnv({ ENABLE_EVAL: 'true' });
    const db = makeMockDb(async (sql) => {
      if (sql.includes('INSERT INTO actors')) {
        return {
          rows: [{ id: riderId, role: 'rider', name: 'Ravi', email: 'ravi@example.com' }],
          rowCount: 1,
        } as never;
      }
      return { rows: [], rowCount: 1 } as never;
    });

    const app = await buildApp({ db, env });
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { role: 'rider', name: 'Ravi', email: 'ravi@example.com', capacity: 2 },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.actor).toEqual({
      id: riderId,
      role: 'rider',
      name: 'Ravi',
      email: 'ravi@example.com',
      capacity: 2,
    });
    expect(typeof body.token).toBe('string');

    const claims = verifyActorToken(body.token, env.JWT_SECRET);
    expect(claims).toEqual({ id: riderId, role: 'rider', name: 'Ravi' });
    expect(db.query).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('enforces JWT auth and role guards with unified error format', async () => {
    const env = makeTestEnv();
    const app = await buildApp({ db: makeMockDb(), env });

    app.get(
      '/test-admin',
      { preHandler: [createAuthenticateHook(env.JWT_SECRET), requireRoles('admin')] },
      async () => ({ ok: true }),
    );

    const noAuth = await app.inject({ method: 'GET', url: '/test-admin' });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json().error.code).toBe('UNAUTHORIZED');

    const customerToken = signActorToken(
      { id: '22222222-2222-4222-8222-222222222222', role: 'customer', name: 'Bob' },
      env.JWT_SECRET,
    );
    const forbidden = await app.inject({
      method: 'GET',
      url: '/test-admin',
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('FORBIDDEN');

    const adminToken = signActorToken(
      { id: '33333333-3333-4333-8333-333333333333', role: 'admin', name: 'Root' },
      env.JWT_SECRET,
    );
    const allowed = await app.inject({
      method: 'GET',
      url: '/test-admin',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ ok: true });

    await app.close();
  });

  it('includes all required tables and dispatch partial unique index in initial migration', async () => {
    const sql = await fs.readFile(
      path.resolve(process.cwd(), 'src/db/migrations/001_initial_schema.sql'),
      'utf8',
    );
    for (const table of ['actors', 'riders', 'orders', 'payment_events', 'dispatch_offers', 'support_logs']) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(sql).toContain('uq_pending_offer_per_order');
    expect(sql).toContain("WHERE status = 'PENDING'");
  });
});
