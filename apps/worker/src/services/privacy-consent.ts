/**
 * ミニアプリの「記録」の利用目的への同意 (GATE-3) — gate と判定。
 *
 * gate `PRIVACY_CONSENT_ENABLED` (既定 off)。off のとき:
 *   - 同意の API (GET/POST) は 404 (未登録のパスと同じ。呼ぶ画面も出ない)
 *   - 記録の書き込み・LINE の食事写真・月ごとのまとめ・栄養のおすすめは今までどおり
 *   - D1 (privacy_consents) に一切触れない (migration 081 未適用でも無害)
 *
 * on のとき:
 *   - 未同意の人の記録の書き込みは 409 `consent_required` (読む API はそのまま)
 *   - LINE に送られた食事の写真は保存せず、ミニアプリでの同意を案内する
 *   - 月ごとの食事レポート・週ごとの栄養のおすすめは同意済みの人だけを対象にする
 *
 * 既に取った記録は消さない (本人には見せ続ける)。消すのは保持期間 (record-retention.ts) だけ。
 */

import { getPrivacyConsent, isActiveConsent, activeConsentExistsSql } from '@line-crm/db';

/** 受け付ける同意の種類と版。版を上げると全員にもう一度同意の画面が出る。 */
export const RECORDS_CONSENT_TYPE = 'records_v1';
export const RECORDS_POLICY_VERSION = '2026-12';

/** 受け付ける (種類 → 版) の表。ここに無い組み合わせは 400。 */
const KNOWN_CONSENTS: Readonly<Record<string, readonly string[]>> = {
  [RECORDS_CONSENT_TYPE]: [RECORDS_POLICY_VERSION],
};

export const CONSENT_REQUIRED_ERROR = 'consent_required';

export const PRIVACY_POLICY_URL = 'https://naturism-diet.com/policies/privacy-policy';

/** LINE のトークに食事の写真が届いたが未同意のときの返信の本文 (ミニアプリの URL は呼び出し側で足す)。 */
export const CONSENT_REQUIRED_PHOTO_REPLY =
  '記録として残すには、ミニアプリで記録のご利用に同意してください';

type ConsentEnv = { PRIVACY_CONSENT_ENABLED?: string } | undefined | null;

export function isPrivacyConsentEnabled(env: ConsentEnv): boolean {
  return env?.PRIVACY_CONSENT_ENABLED === 'true';
}

export function isKnownConsent(consentType: unknown, policyVersion: unknown): boolean {
  if (typeof consentType !== 'string' || typeof policyVersion !== 'string') return false;
  if (!Object.prototype.hasOwnProperty.call(KNOWN_CONSENTS, consentType)) return false;
  return KNOWN_CONSENTS[consentType]!.includes(policyVersion);
}

/** 友だちが今の版の記録の同意を済ませているか (gate を見ない素の判定)。 */
export async function hasRecordsConsent(db: D1Database, friendId: string): Promise<boolean> {
  const row = await getPrivacyConsent(db, friendId, RECORDS_CONSENT_TYPE);
  return isActiveConsent(row, RECORDS_POLICY_VERSION);
}

/**
 * 記録を書き込む前の判定。true = 同意が要るのにまだ無い (= 書き込まない)。
 * gate off なら D1 を読まずに false。
 */
export async function needsRecordsConsent(
  env: ConsentEnv & { DB: D1Database },
  friendId: string,
): Promise<boolean> {
  if (!isPrivacyConsentEnabled(env)) return false;
  return !(await hasRecordsConsent(env.DB, friendId));
}

/**
 * 集計の絞り込み (gate on のときだけ使う)。WHERE に `AND ${sql}` で足し、params を bind する。
 * @param friendIdColumn 外側のクエリの友だち id の列 (固定文字列のみ)
 */
export function recordsConsentFilter(friendIdColumn: string): { sql: string; params: string[] } {
  return {
    sql: activeConsentExistsSql(friendIdColumn),
    params: [RECORDS_CONSENT_TYPE, RECORDS_POLICY_VERSION],
  };
}

/** ミニアプリの「記録」タブへの URL。LIFF_URL が無ければ null。 */
export function recordsTabUrl(liffUrl: string | undefined | null): string | null {
  const base = (liffUrl ?? '').trim();
  if (!base) return null;
  return `${base}${base.includes('?') ? '&' : '?'}page=intake`;
}
