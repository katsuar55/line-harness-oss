/**
 * ミニアプリの「記録」の利用目的への同意 API (GATE-3)。
 *
 *   GET  /api/liff/privacy/consent — 同意の状態
 *   POST /api/liff/privacy/consent — 同意を記録する ({ consentType, policyVersion })
 *
 * 認証: liffAuthMiddleware (/api/liff/* 自動)。liffUser 不在は 401。
 * gate PRIVACY_CONSENT_ENABLED (既定 off):
 *   - GET  は常に { required: false } (= 同意不要) を返し D1 を読まない
 *   - POST は 404 (呼ぶ画面が出ないので inert。D1 に書かない)
 * 知らない種類・版は 400。同じ人の再同意は 1 行に収束する (upsertPrivacyConsent)。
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

function getFriendId(c: { get: (key: string) => unknown }): string | null {
  const user = c.get('liffUser') as { friendId?: string } | undefined;
  return user?.friendId ?? null;
}

liffPrivacyConsent.get('/api/liff/privacy/consent', async (c) => {
  try {
    const friendId = getFriendId(c);
    if (!friendId) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const base = {
      consentType: RECORDS_CONSENT_TYPE,
      policyVersion: RECORDS_POLICY_VERSION,
      policyUrl: PRIVACY_POLICY_URL,
    };
    if (!isPrivacyConsentEnabled(c.env)) {
      return c.json({ success: true, data: { ...base, required: false, consented: false } });
    }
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
    if (!isPrivacyConsentEnabled(c.env)) return c.json({ success: false, error: 'Not found' }, 404);

    let body: { consentType?: unknown; policyVersion?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'invalid_body' }, 400);
    }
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
