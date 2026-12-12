/**
 * GATE-3: 記録の同意 API と、記録を書き込む API の 409 consent_required — 実 SQLite で検証。
 *
 *   - GET/POST /api/liff/privacy/consent (gate off/on・知らない種類/版は 400・再同意で行が増えない)
 *   - POST /api/liff/intake / health/log / food/log / coach/regenerate:
 *       gate on かつ未同意 → 409 consent_required で書き込まない / 同意後は書ける / gate off は従来どおり
 *   - 読む API (自分の記録の表示) は未同意でも今までどおり返す
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';
import { liffPrivacyConsent } from '../routes/liff-privacy-consent.js';
import { liffPortal } from '../routes/liff-portal.js';
import { RECORDS_CONSENT_TYPE, RECORDS_POLICY_VERSION } from '../services/privacy-consent.js';
import { createSchemaDb, asD1, insertFriend } from './helpers/sqlite-d1.js';
import type { SqliteDatabase } from './helpers/sqlite-d1.js';

let raw: SqliteDatabase;
let db: D1Database;

function buildApp(): Hono<Env> {
  const app = new Hono<Env>();
  // 本物の liffAuthMiddleware の代わり: ヘッダの friend id を liffUser に載せる (無ければ 401 相当)
  app.use('/api/liff/*', async (c, next) => {
    const friendId = c.req.header('x-test-friend');
    if (friendId) {
      (c as unknown as { set: (k: string, v: unknown) => void }).set('liffUser', {
        lineUserId: `U_${friendId}`,
        friendId,
        shopifyCustomerId: null,
      });
    }
    return next();
  });
  app.route('/', liffPrivacyConsent);
  app.route('/', liffPortal);
  return app;
}

function envOf(on: boolean, dbOverride?: D1Database): Record<string, unknown> {
  return { DB: dbOverride ?? db, ...(on ? { PRIVACY_CONSENT_ENABLED: 'true' } : {}) };
}

async function call(
  method: 'GET' | 'POST',
  path: string,
  opts: { on: boolean; friendId?: string | null; body?: unknown; dbOverride?: D1Database },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.friendId !== null) headers['x-test-friend'] = opts.friendId ?? 'F1';
  const res = await buildApp().request(
    path,
    { method, headers, body: method === 'POST' ? JSON.stringify(opts.body ?? {}) : undefined },
    envOf(opts.on, opts.dbOverride),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function count(sql: string): number {
  return Number((raw.prepare(sql).get() as { n: number }).n);
}

/** prepare を呼ばれたら落ちる DB (= gate off で D1 に触れないことの証明) */
const explodingDb = {
  prepare() {
    throw new Error('DB must not be touched');
  },
} as unknown as D1Database;

const CONSENT_BODY = { consentType: RECORDS_CONSENT_TYPE, policyVersion: RECORDS_POLICY_VERSION };

beforeEach(() => {
  raw = createSchemaDb();
  db = asD1(raw);
  insertFriend(raw, 'F1');
  insertFriend(raw, 'F2');
});

describe('GET /api/liff/privacy/consent', () => {
  it('gate off は 404 (未登録のパスと同じ応答) で、D1 を読まない', async () => {
    const r = await call('GET', '/api/liff/privacy/consent', { on: false, dbOverride: explodingDb });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ success: false, error: 'Not found' });
  });

  it('gate on・未同意 → required: true', async () => {
    const r = await call('GET', '/api/liff/privacy/consent', { on: true });
    expect(r.json.data).toMatchObject({
      required: true,
      consented: false,
      consentType: RECORDS_CONSENT_TYPE,
      policyVersion: RECORDS_POLICY_VERSION,
      policyUrl: 'https://naturism-diet.com/policies/privacy-policy',
    });
  });

  it('gate on・同意済み → required: false / consented: true', async () => {
    await call('POST', '/api/liff/privacy/consent', { on: true, body: CONSENT_BODY });
    const r = await call('GET', '/api/liff/privacy/consent', { on: true });
    expect(r.json.data).toMatchObject({ required: false, consented: true });
  });

  it('liffUser が無ければ 401', async () => {
    const r = await call('GET', '/api/liff/privacy/consent', { on: true, friendId: null });
    expect(r.status).toBe(401);
  });
});

describe('POST /api/liff/privacy/consent', () => {
  it('gate off は 404 で D1 に書かない', async () => {
    const r = await call('POST', '/api/liff/privacy/consent', { on: false, body: CONSENT_BODY, dbOverride: explodingDb });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ success: false, error: 'Not found' });
  });

  it.each([
    ['知らない種類', { consentType: 'marketing_v1', policyVersion: RECORDS_POLICY_VERSION }],
    ['知らない版', { consentType: RECORDS_CONSENT_TYPE, policyVersion: '1999-01' }],
    ['種類なし', { policyVersion: RECORDS_POLICY_VERSION }],
    ['版が文字列でない', { consentType: RECORDS_CONSENT_TYPE, policyVersion: 202612 }],
    ['__proto__', { consentType: '__proto__', policyVersion: RECORDS_POLICY_VERSION }],
  ])('%s → 400 で書かない', async (_label, body) => {
    const r = await call('POST', '/api/liff/privacy/consent', { on: true, body });
    expect(r.status).toBe(400);
    expect(count(`SELECT COUNT(*) AS n FROM privacy_consents`)).toBe(0);
  });

  it.each([
    ['null', 'null'],
    ['配列', JSON.stringify([CONSENT_BODY])],
    ['文字列', JSON.stringify('records_v1')],
    ['数値', '42'],
    ['JSON でない', '{not json'],
  ])('本文が %s → 400 invalid_body で書かない', async (_label, bodyText) => {
    const res = await buildApp().request(
      '/api/liff/privacy/consent',
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-friend': 'F1' }, body: bodyText },
      envOf(true),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: 'invalid_body' });
    expect(count(`SELECT COUNT(*) AS n FROM privacy_consents`)).toBe(0);
  });

  it('同意を記録し、同じ人の再同意で行が増えない', async () => {
    const r1 = await call('POST', '/api/liff/privacy/consent', { on: true, body: CONSENT_BODY });
    const r2 = await call('POST', '/api/liff/privacy/consent', { on: true, body: CONSENT_BODY });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.json.data).toMatchObject({ consented: true, required: false });
    expect(count(`SELECT COUNT(*) AS n FROM privacy_consents WHERE friend_id = 'F1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM privacy_consents WHERE friend_id = 'F2'`)).toBe(0);
  });

  it('liffUser が無ければ 401', async () => {
    const r = await call('POST', '/api/liff/privacy/consent', { on: true, friendId: null, body: CONSENT_BODY });
    expect(r.status).toBe(401);
  });
});

// ─── 記録を書き込む API ───

function foodBody() {
  return { ateAt: new Date().toISOString(), rawText: 'サラダ' };
}

const WRITES: Array<{ label: string; path: string; body: () => unknown; table: string | null }> = [
  { label: '服用の記録', path: '/api/liff/intake', body: () => ({ productName: 'naturism Blue', mealType: 'breakfast' }), table: 'intake_logs' },
  { label: '体調の記録', path: '/api/liff/health/log', body: () => ({ weight: 55.2, mood: 'good', note: 'メモ' }), table: 'health_logs' },
  { label: '食事の記録', path: '/api/liff/food/log', body: foodBody, table: 'food_logs' },
  { label: '栄養のおすすめの再生成', path: '/api/liff/coach/regenerate', body: () => ({}), table: null },
];

describe('記録を書き込む API — gate on かつ未同意は 409 consent_required', () => {
  it.each(WRITES)('$label: 409 で書き込まない', async ({ path, body, table }) => {
    const r = await call('POST', path, { on: true, body: body() });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ success: false, error: 'consent_required' });
    if (table) expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
  });

  it.each(WRITES)('$label: 同意した後は書ける', async ({ path, body, table }) => {
    await call('POST', '/api/liff/privacy/consent', { on: true, body: CONSENT_BODY });
    const r = await call('POST', path, { on: true, body: body() });
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);
    if (table) expect(count(`SELECT COUNT(*) AS n FROM ${table} WHERE friend_id = 'F1'`)).toBe(1);
  });

  it.each(WRITES)('$label: 別の人の同意では書けない', async ({ path, body }) => {
    await call('POST', '/api/liff/privacy/consent', { on: true, friendId: 'F2', body: CONSENT_BODY });
    const r = await call('POST', path, { on: true, body: body() });
    expect(r.status).toBe(409);
  });

  it.each(WRITES)('$label: gate off は同意なしでも今までどおり書ける (privacy_consents を読まない)', async ({ path, body, table }) => {
    raw.exec('DROP TABLE privacy_consents'); // migration 081 未適用の本番と同じ状態でも動く
    const r = await call('POST', path, { on: false, body: body() });
    expect(r.status).toBe(200);
    if (table) expect(count(`SELECT COUNT(*) AS n FROM ${table} WHERE friend_id = 'F1'`)).toBe(1);
  });
});

describe('読む API は未同意でも今までどおり返す (記録は消さず、本人に見せ続ける)', () => {
  beforeEach(() => {
    raw.prepare(`INSERT INTO health_logs (friend_id, log_date, weight, created_at) VALUES ('F1', date('now'), 55, '2026-12-01T09:00:00.000+09:00')`).run();
    raw.prepare(`INSERT INTO food_logs (id, friend_id, ate_at, raw_text, created_at) VALUES ('fd1', 'F1', '2026-12-01T12:00:00', 'カレー', '2026-12-01T12:00:00')`).run();
  });

  it('体調の記録の一覧', async () => {
    const r = await call('POST', '/api/liff/health/logs', { on: true, body: { days: 3650 } });
    expect(r.status).toBe(200);
    expect((r.json.data as { logs: unknown[] }).logs).toHaveLength(1);
  });

  it('食事の記録の一覧', async () => {
    const r = await call('GET', '/api/liff/food/logs', { on: true });
    expect(r.status).toBe(200);
    expect((r.json.data as { logs: unknown[] }).logs).toHaveLength(1);
  });

  it('服用の連続記録', async () => {
    const r = await call('POST', '/api/liff/intake/streak', { on: true, body: { days: 30 } });
    expect(r.status).toBe(200);
  });
});
