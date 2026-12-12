/**
 * ミニアプリの「記録」の利用目的への同意 API (GATE-3)。
 *
 *   GET  /api/liff/privacy/consent — 同意の状態
 *   POST /api/liff/privacy/consent — 同意を記録する ({ consentType, policyVersion })
 *
 * 認証: liffAuthMiddleware (/api/liff/* 自動)。liffUser 不在は 401。
 * gate PRIVACY_CONSENT_ENABLED (既定 off):
 *   - GET / POST とも 404 (未登録のパスと同じ応答。D1 に触れない)。
 *     呼ぶ画面も off では emit されないので、off の間は「同意不要」と同じ扱いになる
 * 本文がオブジェクトでない (null・配列・文字列など) ときは 400 invalid_body、
 * 知らない種類・版は 400 unknown_consent。同じ人の再同意は 1 行に収束する (upsertPrivacyConsent)。
 */
import { Hono } from 'hono';
import type { Env } from '../index.js';
import { upsertPrivacyConsent } from '@line-crm/db';
import {
  RECORDS_CONSENT_TYPE,
  RECORDS_POLICY_VERSION,
  PRIVACY_POLICY_URL,
  hasRecordsConsent,
  isKnownConsent,
  isPrivacyConsentEnabled,
} from '../services/privacy-consent.js';

export const liffPrivacyConsent = new Hono<Env>();

/** gate off の応答。index.ts の app.notFound (未登録の /api/ パス) と同じ形にする。 */
function notFound(c: { json: (body: unknown, status: 404) => Response }): Response {
  return c.json({ success: false, error: 'Not found' }, 404);
}

function getFriendId(c: { get: (key: string) => unknown }): string | null {
  const user = c.get('liffUser') as { friendId?: string } | undefined;
  return user?.friendId ?? null;
}

liffPrivacyConsent.get('/api/liff/privacy/consent', async (c) => {
  try {
    const friendId = getFriendId(c);
    if (!friendId) return c.json({ success: false, error: 'Unauthorized' }, 401);

    if (!isPrivacyConsentEnabled(c.env)) return notFound(c);

    const base = {
      consentType: RECORDS_CONSENT_TYPE,
      policyVersion: RECORDS_POLICY_VERSION,
      policyUrl: PRIVACY_POLICY_URL,
    };
    const consented = await hasRecordsConsent(c.env.DB, friendId);
    return c.json({ success: true, data: { ...base, required: !consented, consented } });
  } catch (err) {
    console.error('GET /api/liff/privacy/consent error:', err instanceof Error ? err.name : 'unknown');
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

liffPrivacyConsent.post('/api/liff/privacy/consent', async (c) => {
  try {
    const friendId = getFriendId(c);
    if (!friendId) return c.json({ success: false, error: 'Unauthorized' }, 401);
    if (!isPrivacyConsentEnabled(c.env)) return notFound(c);

    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'invalid_body' }, 400);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ success: false, error: 'invalid_body' }, 400);
    }
    const body = parsed as { consentType?: unknown; policyVersion?: unknown };
    if (!isKnownConsent(body.consentType, body.policyVersion)) {
      return c.json({ success: false, error: 'unknown_consent' }, 400);
    }

    await upsertPrivacyConsent(c.env.DB, {
      friendId,
      consentType: body.consentType as string,
      policyVersion: body.policyVersion as string,
    });
    return c.json({
      success: true,
      data: {
        consentType: body.consentType,
        policyVersion: body.policyVersion,
        required: false,
        consented: true,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/privacy/consent error:', err instanceof Error ? err.name : 'unknown');
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});
