/**
 * GATE-3: 記録を使って作る・送る物は、gate on のとき同意済みの人だけを対象にする — 実 SQLite で検証。
 *
 *   - 月ごとの食事レポート (processMonthlyFoodReports, requireRecordsConsent)
 *   - 週ごとの栄養のおすすめ (processWeeklyCoachPush の候補, PRIVACY_CONSENT_ENABLED)
 *   gate off は従来どおり全員 (privacy_consents に触れない = テーブルが無くても動く)。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { upsertPrivacyConsent } from '@line-crm/db';
import { processMonthlyFoodReports } from '../services/monthly-food-report.js';
import { processWeeklyCoachPush } from '../services/weekly-coach-push.js';
import { RECORDS_CONSENT_TYPE, RECORDS_POLICY_VERSION } from '../services/privacy-consent.js';
import { createSchemaDb, asD1, insertFriend } from './helpers/sqlite-d1.js';
import type { SqliteDatabase } from './helpers/sqlite-d1.js';

let raw: SqliteDatabase;
let db: D1Database;

beforeEach(async () => {
  raw = createSchemaDb();
  db = asD1(raw);
  for (const id of ['F1', 'F2', 'F3']) insertFriend(raw, id);
  // F1 = 同意済み / F2 = 未同意 / F3 = 古い版の同意 (今の版では未同意扱い)
  await upsertPrivacyConsent(db, { friendId: 'F1', consentType: RECORDS_CONSENT_TYPE, policyVersion: RECORDS_POLICY_VERSION });
  await upsertPrivacyConsent(db, { friendId: 'F3', consentType: RECORDS_CONSENT_TYPE, policyVersion: '2000-01' });
});

function reportsFor(): string[] {
  return (raw.prepare(`SELECT friend_id FROM monthly_food_reports ORDER BY friend_id`).all() as Array<{ friend_id: string }>)
    .map((r) => r.friend_id);
}

describe('月ごとの食事レポート', () => {
  beforeEach(() => {
    for (const id of ['F1', 'F2', 'F3']) {
      raw.prepare(
        `INSERT INTO daily_food_stats (friend_id, date, total_calories, total_protein_g, total_fat_g, total_carbs_g, meal_count)
         VALUES (?, '2026-11-10', 1800, 60, 50, 250, 3)`,
      ).run(id);
    }
  });

  const NOW = '2026-12-01T09:00:00.000+09:00';

  it('requireRecordsConsent: true → 今の版に同意した人だけに作る', async () => {
    const r = await processMonthlyFoodReports(db, { nowOverride: NOW, forceTemplateOnly: true, requireRecordsConsent: true });
    expect(r.generated).toBe(1);
    expect(reportsFor()).toEqual(['F1']);
  });

  it('省略 (gate off) → 従来どおり全員。privacy_consents が無くても動く', async () => {
    raw.exec('DROP TABLE privacy_consents');
    const r = await processMonthlyFoodReports(db, { nowOverride: NOW, forceTemplateOnly: true });
    expect(r.generated).toBe(3);
    expect(reportsFor()).toEqual(['F1', 'F2', 'F3']);
  });
});

describe('週ごとの栄養のおすすめ (候補の絞り込み)', () => {
  const lineClient = { pushMessage: vi.fn(async () => undefined) };

  function baseEnv() {
    return { DB: db, LINE_CHANNEL_ACCESS_TOKEN: 'x' };
  }

  it('PRIVACY_CONSENT_ENABLED=true → 同意済みの人だけが候補', async () => {
    const r = await processWeeklyCoachPush({ ...baseEnv(), PRIVACY_CONSENT_ENABLED: 'true' }, { force: true, lineClient });
    expect(r.evaluated).toBe(1);
  });

  it('gate off → 従来どおり全員が候補。privacy_consents が無くても動く', async () => {
    raw.exec('DROP TABLE privacy_consents');
    const r = await processWeeklyCoachPush(baseEnv(), { force: true, lineClient });
    expect(r.evaluated).toBe(3);
  });
});
