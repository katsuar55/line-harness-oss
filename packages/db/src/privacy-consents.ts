/**
 * privacy_consents (migration 081) — ミニアプリの「記録」の利用目的への同意 (GATE-3)。
 *
 * 「有効な同意」= 撤回されておらず (revoked_at IS NULL)、版が今の版と一致している行。
 * 版が上がったら古い版の同意は有効とみなさない (= もう一度同意の画面を出す)。
 *
 * 集計 (月ごとのまとめ・栄養のおすすめ) の絞り込みも同じ定義を使う:
 * {@link activeConsentExistsSql} を WHERE に足し、consentType / policyVersion を bind する。
 */

import { jstNow } from './utils';

export interface PrivacyConsentRow {
  id: string;
  friend_id: string;
  consent_type: string;
  policy_version: string;
  consented_at: string;
  revoked_at: string | null;
}

/** 友だちの同意の行 (種類ごとに 1 行)。無ければ null。 */
export async function getPrivacyConsent(
  db: D1Database,
  friendId: string,
  consentType: string,
): Promise<PrivacyConsentRow | null> {
  return db
    .prepare(
      `SELECT id, friend_id, consent_type, policy_version, consented_at, revoked_at
         FROM privacy_consents
        WHERE friend_id = ? AND consent_type = ?`,
    )
    .bind(friendId, consentType)
    .first<PrivacyConsentRow>();
}

/** 行が「今の版の有効な同意」か。 */
export function isActiveConsent(
  row: Pick<PrivacyConsentRow, 'policy_version' | 'revoked_at'> | null,
  policyVersion: string,
): boolean {
  return !!row && row.revoked_at === null && row.policy_version === policyVersion;
}

/**
 * 同意を記録する。同じ人・同じ種類は 1 行に収束する (UNIQUE(friend_id, consent_type))。
 *   - 初回: INSERT
 *   - 撤回後 / 版が違う: 同じ行を今の版・今の時刻に更新し revoked_at を NULL に戻す
 *   - 同じ版で有効なまま: 何もしない (最初に同意した時刻を残す)
 */
export async function upsertPrivacyConsent(
  db: D1Database,
  input: { friendId: string; consentType: string; policyVersion: string },
  id: string = crypto.randomUUID(),
  now: string = jstNow(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO privacy_consents (id, friend_id, consent_type, policy_version, consented_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(friend_id, consent_type) DO UPDATE SET
         policy_version = excluded.policy_version,
         consented_at   = excluded.consented_at,
         revoked_at     = NULL
       WHERE privacy_consents.revoked_at IS NOT NULL
          OR privacy_consents.policy_version <> excluded.policy_version`,
    )
    .bind(id, input.friendId, input.consentType, input.policyVersion, now)
    .run();
}

/**
 * 「この友だちに今の版の有効な同意がある」を表す EXISTS 句。
 * bind は (consentType, policyVersion) の順で 2 つ。
 *
 * @param friendIdColumn 外側のクエリの友だち id の列。**別名付き** (例 `f.id` / `dfs.friend_id`) だけを受け付ける。
 *   別名なしの `friend_id` は副問い合わせの中で privacy_consents 自身の列に解決され、
 *   条件が常に真になる (= 全員が同意済みに見える) ため拒否する。
 *   呼び出し側の固定文字列だけを渡すこと (利用者の入力を渡さない)。
 */
export function activeConsentExistsSql(friendIdColumn: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(friendIdColumn) || friendIdColumn.startsWith('pc.')) {
    throw new Error('activeConsentExistsSql: invalid column name');
  }
  return `EXISTS (
            SELECT 1 FROM privacy_consents AS pc
             WHERE pc.friend_id = ${friendIdColumn}
               AND pc.consent_type = ?
               AND pc.policy_version = ?
               AND pc.revoked_at IS NULL
          )`;
}
