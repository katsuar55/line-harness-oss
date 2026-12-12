/**
 * GATE-3 の DB 層 — 実 SQLite (packages/db/schema.sql をそのまま流す) で検証する。
 *
 *   - privacy_consents (migration 081): 再同意で行が増えない・撤回後/版違いの再同意・有効判定・EXISTS 句
 *   - record-retention: 最後に記録した日の選び方 (4 テーブルの最大)・境界・上限・古い順、
 *     cutoff より前の行だけを数える/消す (選んだ後に増えた新しい記録は消さない)
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  getPrivacyConsent,
  upsertPrivacyConsent,
  isActiveConsent,
  activeConsentExistsSql,
  listStaleRecordFriendIds,
  getFriendLastRecordDate,
  planFriendRecordDeletion,
  planCounts,
  deletePlannedFriendRecords,
} from '@line-crm/db';
import { createSchemaDb, asD1, insertFriend } from './helpers/sqlite-d1.js';
import type { SqliteDatabase } from './helpers/sqlite-d1.js';

let raw: SqliteDatabase;
let db: D1Database;

beforeEach(() => {
  raw = createSchemaDb();
  db = asD1(raw);
  for (const id of ['F1', 'F2', 'F3', 'F4']) insertFriend(raw, id);
});

function count(sql: string, ...params: unknown[]): number {
  return Number((raw.prepare(sql).get(...params) as { n: number }).n);
}

// ─── 記録を作る (created_at は各テーブルの実際の書式に合わせる) ───
function addHealth(friendId: string, createdAt: string, logDate = createdAt.slice(0, 10)): void {
  raw.prepare(
    `INSERT INTO health_logs (friend_id, log_date, created_at) VALUES (?, ?, ?)`,
  ).run(friendId, logDate, createdAt);
}
function addIntake(friendId: string, createdAt: string): void {
  raw.prepare(
    `INSERT INTO intake_logs (friend_id, logged_at, created_at) VALUES (?, ?, ?)`,
  ).run(friendId, createdAt, createdAt);
}
function addFood(friendId: string, id: string, createdAt: string, imageUrl: string | null = null): void {
  raw.prepare(
    `INSERT INTO food_logs (id, friend_id, ate_at, image_url, created_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(id, friendId, createdAt, imageUrl, createdAt);
}
function addStats(friendId: string, date: string, lastUpdated: string): void {
  raw.prepare(
    `INSERT INTO daily_food_stats (friend_id, date, last_updated) VALUES (?, ?, ?)`,
  ).run(friendId, date, lastUpdated);
}

function addReport(friendId: string, yearMonth: string, generatedAt: string): void {
  raw.prepare(
    `INSERT INTO monthly_food_reports (friend_id, year_month, summary_text, generated_at) VALUES (?, ?, 'まとめ', ?)`,
  ).run(friendId, yearMonth, generatedAt);
}
function addReco(friendId: string, id: string, generatedAt: string): void {
  raw.prepare(
    `INSERT INTO nutrition_recommendations (id, friend_id, generated_at, deficit_json, sku_suggestions_json, ai_message)
     VALUES (?, ?, ?, '[]', '[]', 'おすすめ')`,
  ).run(id, friendId, generatedAt);
}

describe('privacy_consents', () => {
  it('初回の同意で 1 行できる', async () => {
    await upsertPrivacyConsent(db, { friendId: 'F1', consentType: 'records_v1', policyVersion: '2026-12' }, 'c1', '2026-12-13T10:00:00.000+09:00');
    const row = await getPrivacyConsent(db, 'F1', 'records_v1');
    expect(row).toMatchObject({ id: 'c1', friend_id: 'F1', policy_version: '2026-12', revoked_at: null });
    expect(isActiveConsent(row, '2026-12')).toBe(true);
  });

  it('同じ版の再同意では行が増えず、最初に同意した時刻が残る', async () => {
    await upsertPrivacyConsent(db, { friendId: 'F1', consentType: 'records_v1', policyVersion: '2026-12' }, 'c1', '2026-12-13T10:00:00.000+09:00');
    await upsertPrivacyConsent(db, { friendId: 'F1', consentType: 'records_v1', policyVersion: '2026-12' }, 'c2', '2026-12-14T10:00:00.000+09:00');
    expect(count(`SELECT COUNT(*) AS n FROM privacy_consents WHERE friend_id = 'F1'`)).toBe(1);
    const row = await getPrivacyConsent(db, 'F1', 'records_v1');
    expect(row?.consented_at).toBe('2026-12-13T10:00:00.000+09:00');
  });

  it('撤回後の再同意は同じ行を有効に戻す (時刻は更新)', async () => {
    await upsertPrivacyConsent(db, { friendId: 'F1', consentType: 'records_v1', policyVersion: '2026-12' }, 'c1', '2026-12-13T10:00:00.000+09:00');
    raw.prepare(`UPDATE privacy_consents SET revoked_at = '2026-12-20T00:00:00' WHERE friend_id = 'F1'`).run();
    expect(isActiveConsent(await getPrivacyConsent(db, 'F1', 'records_v1'), '2026-12')).toBe(false);

    await upsertPrivacyConsent(db, { friendId: 'F1', consentType: 'records_v1', policyVersion: '2026-12' }, 'c9', '2026-12-21T10:00:00.000+09:00');
    const row = await getPrivacyConsent(db, 'F1', 'records_v1');
    expect(count(`SELECT COUNT(*) AS n FROM privacy_consents`)).toBe(1);
    expect(row).toMatchObject({ id: 'c1', revoked_at: null, consented_at: '2026-12-21T10:00:00.000+09:00' });
    expect(isActiveConsent(row, '2026-12')).toBe(true);
  });

  it('版が上がったら古い版の同意は有効とみなさず、新しい版の同意で更新される', async () => {
    await upsertPrivacyConsent(db, { friendId: 'F1', consentType: 'records_v1', policyVersion: '2026-12' });
    expect(isActiveConsent(await getPrivacyConsent(db, 'F1', 'records_v1'), '2027-04')).toBe(false);
    await upsertPrivacyConsent(db, { friendId: 'F1', consentType: 'records_v1', policyVersion: '2027-04' });
    expect(count(`SELECT COUNT(*) AS n FROM privacy_consents`)).toBe(1);
    expect(isActiveConsent(await getPrivacyConsent(db, 'F1', 'records_v1'), '2027-04')).toBe(true);
  });

  it('未同意は null / 有効でない', async () => {
    const row = await getPrivacyConsent(db, 'F2', 'records_v1');
    expect(row).toBeNull();
    expect(isActiveConsent(row, '2026-12')).toBe(false);
  });

  it('EXISTS 句は「今の版・未撤回」の友だちだけを残す', async () => {
    await upsertPrivacyConsent(db, { friendId: 'F1', consentType: 'records_v1', policyVersion: '2026-12' });
    await upsertPrivacyConsent(db, { friendId: 'F2', consentType: 'records_v1', policyVersion: '2026-01-old' });
    await upsertPrivacyConsent(db, { friendId: 'F3', consentType: 'records_v1', policyVersion: '2026-12' });
    raw.prepare(`UPDATE privacy_consents SET revoked_at = '2026-12-20' WHERE friend_id = 'F3'`).run();
    const { results } = await db
      .prepare(`SELECT f.id FROM friends AS f WHERE ${activeConsentExistsSql('f.id')} ORDER BY f.id`)
      .bind('records_v1', '2026-12')
      .all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(['F1']);
  });

  it('EXISTS 句の列名に識別子以外を渡すと例外 (SQL に利用者の入力を混ぜない)', () => {
    expect(() => activeConsentExistsSql('f.id; DROP TABLE friends')).toThrow();
  });

  it('別名なしの列名は拒否する (副問い合わせ内で pc.friend_id に解決され全員が同意済みに見える事故の防止)', () => {
    expect(() => activeConsentExistsSql('friend_id')).toThrow();
    expect(() => activeConsentExistsSql('pc.friend_id')).toThrow();
  });
});

describe('record-retention の DB 層', () => {
  const CUTOFF = '2025-12-13';

  it('最後に記録した日 = 4 テーブルの最大。cutoff より前の人だけ・古い順', async () => {
    // F1: 全部古い (最後 2025-06-01) → 対象
    addHealth('F1', '2025-05-01T09:00:00.000+09:00');
    addIntake('F1', '2025-06-01T09:00:00.000+09:00');
    // F2: health は古いが food が新しい → 対象外
    addHealth('F2', '2024-01-01T09:00:00.000+09:00');
    addFood('F2', 'fd-2', '2026-11-30T12:00:00.000');
    // F3: 境界ちょうど (2025-12-13) は残す / F4: 前日 (2025-12-12) は対象
    addIntake('F3', '2025-12-13T00:00:01.000+09:00');
    addHealth('F4', '2025-12-12T23:59:59.000+09:00');

    expect(await listStaleRecordFriendIds(db, CUTOFF, 10)).toEqual(['F1', 'F4']);
  });

  it('食事記録を消して集計だけ残った人も、集計の最終更新日で対象になる', async () => {
    addStats('F1', '2024-03-01', '2024-03-01T20:00:00.000');
    addStats('F2', '2026-12-01', '2026-12-01T20:00:00.000');
    expect(await listStaleRecordFriendIds(db, CUTOFF, 10)).toEqual(['F1']);
  });

  it('上限 limit で切る (最も古い人から)', async () => {
    addHealth('F1', '2025-03-01T09:00:00.000+09:00');
    addHealth('F2', '2025-01-01T09:00:00.000+09:00');
    addHealth('F3', '2025-02-01T09:00:00.000+09:00');
    expect(await listStaleRecordFriendIds(db, CUTOFF, 2)).toEqual(['F2', 'F3']);
  });

  it('記録の無い人・新しい人は対象にならない', async () => {
    addHealth('F1', '2026-12-10T09:00:00.000+09:00');
    expect(await listStaleRecordFriendIds(db, CUTOFF, 10)).toEqual([]);
  });

  it('getFriendLastRecordDate は 4 テーブルの最大 (記録が無ければ null)', async () => {
    addHealth('F1', '2025-01-01T09:00:00.000+09:00');
    addStats('F1', '2025-03-02', '2025-03-02T20:00:00.000');
    addFood('F1', 'fd-1', '2025-02-01T12:00:00.000');
    expect(await getFriendLastRecordDate(db, 'F1')).toBe('2025-03-02');
    expect(await getFriendLastRecordDate(db, 'F2')).toBeNull();
  });

  function seedMixed(): void {
    addHealth('F1', '2025-01-01T09:00:00.000+09:00');
    addIntake('F1', '2025-01-02T09:00:00.000+09:00');
    addFood('F1', 'fd-a', '2025-01-03T12:00:00.000', 'https://w.example/images/food/fd-a.jpg');
    addFood('F1', 'fd-b', '2025-01-04T12:00:00.000', null);
    addFood('F1', 'fd-c', '2025-01-05T12:00:00.000', 'https://w.example/images/food/fd-c.jpg');
    addStats('F1', '2025-01-06', '2025-01-06T12:00:00.000');
    addHealth('F2', '2025-01-01T09:00:00.000+09:00'); // 他人は巻き込まない
  }

  it('計画: cutoff より前の行を古い順に全部 (上限内なら truncated=false)', async () => {
    seedMixed();
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 100, maxImages: 100 });
    expect(planCounts(plan)).toEqual({ health: 1, intake: 1, food: 3, stats: 1, reports: 0, recommendations: 0 });
    expect(plan.foodRows.map((r) => r.id)).toEqual(['fd-a', 'fd-b', 'fd-c']);
    expect(plan.truncated).toBe(false);
  });

  it('計画: 行の上限で古い方から切る', async () => {
    seedMixed();
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 3, maxImages: 100 });
    expect(planCounts(plan)).toEqual({ health: 1, intake: 1, food: 1, stats: 0, reports: 0, recommendations: 0 });
    expect(plan.foodRows.map((r) => r.id)).toEqual(['fd-a']);
    expect(plan.truncated).toBe(true);
  });

  it('計画: 画像の上限で切る (画像の無い行は画像の上限を使わない)', async () => {
    seedMixed();
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 100, maxImages: 1 });
    expect(plan.foodRows.map((r) => r.id)).toEqual(['fd-a', 'fd-b']);
    expect(plan.statsDates).toEqual([]);
    expect(plan.truncated).toBe(true);
  });

  it('削除: 計画した行だけを消す (計画外の古い行・他人の行は残る)', async () => {
    seedMixed();
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 3, maxImages: 100 });
    expect(await deletePlannedFriendRecords(db, 'F1', CUTOFF, plan)).toEqual({ health: 1, intake: 1, food: 1, stats: 0, reports: 0, recommendations: 0 });
    expect(count(`SELECT COUNT(*) AS n FROM food_logs WHERE friend_id = 'F1'`)).toBe(2);
    expect(count(`SELECT COUNT(*) AS n FROM daily_food_stats WHERE friend_id = 'F1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM health_logs WHERE friend_id = 'F2'`)).toBe(1);
  });

  it('削除: 計画の後に本人が記録していたら、過去の記録も 1 行も消さない (NOT EXISTS)', async () => {
    seedMixed();
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 100, maxImages: 100 });
    addIntake('F1', '2026-12-13T08:00:00.000+09:00'); // 計画の後に記録
    expect(await deletePlannedFriendRecords(db, 'F1', CUTOFF, plan)).toEqual({ health: 0, intake: 0, food: 0, stats: 0, reports: 0, recommendations: 0 });
    expect(count(`SELECT COUNT(*) AS n FROM food_logs WHERE friend_id = 'F1'`)).toBe(3);
    expect(count(`SELECT COUNT(*) AS n FROM health_logs WHERE friend_id = 'F1'`)).toBe(1);
  });

  it('削除: 4 テーブルは 1 トランザクション (途中で失敗したら全部戻る)', async () => {
    seedMixed();
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 100, maxImages: 100 });
    // health_logs の削除だけ失敗させる
    raw.exec(`CREATE TRIGGER boom BEFORE DELETE ON health_logs BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    await expect(deletePlannedFriendRecords(db, 'F1', CUTOFF, plan)).rejects.toThrow();
    expect(count(`SELECT COUNT(*) AS n FROM food_logs WHERE friend_id = 'F1'`)).toBe(3);
    expect(count(`SELECT COUNT(*) AS n FROM daily_food_stats WHERE friend_id = 'F1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM intake_logs WHERE friend_id = 'F1'`)).toBe(1);
  });

  it('削除: 多い行は D1 の bind 上限に収まるよう分けて消す', async () => {
    for (let i = 0; i < 200; i++) addFood('F3', `fd-many-${String(i).padStart(3, '0')}`, '2025-01-01T12:00:00.000');
    const plan = await planFriendRecordDeletion(db, 'F3', CUTOFF, { maxRows: 1000, maxImages: 1000 });
    expect(plan.foodRows).toHaveLength(200);
    expect(await deletePlannedFriendRecords(db, 'F3', CUTOFF, plan)).toEqual({ health: 0, intake: 0, food: 200, stats: 0, reports: 0, recommendations: 0 });
  });
});

describe('記録から作った物 (月ごとの食事レポート・栄養のおすすめ)', () => {
  const CUTOFF = '2025-12-13';

  it('「最後に記録した日」には含めない: 記録が古ければ、新しいレポート / おすすめがあっても対象', async () => {
    addHealth('F1', '2025-01-01T09:00:00.000+09:00');
    addReport('F1', '2026-11', '2026-12-01T09:00:00.000');
    addReco('F1', 'rc-new', '2026-12-08T10:00:00.000');
    expect(await listStaleRecordFriendIds(db, CUTOFF, 10)).toEqual(['F1']);
    expect(await getFriendLastRecordDate(db, 'F1')).toBe('2025-01-01');
  });

  it('記録が無く、古い作った物だけが残る人も対象 (新しい物だけなら対象外)', async () => {
    addReport('F1', '2024-11', '2024-12-01T09:00:00.000');
    addReco('F2', 'rc-2', '2026-12-08T10:00:00.000');
    addHealth('F3', '2026-12-10T09:00:00.000+09:00');
    addReco('F3', 'rc-3', '2024-01-01T10:00:00.000'); // 最近記録している人は対象外
    expect(await listStaleRecordFriendIds(db, CUTOFF, 10)).toEqual(['F1']);
  });

  it('計画: 作成日 (generated_at) が cutoff より前の行だけを入れる', async () => {
    addHealth('F1', '2025-01-01T09:00:00.000+09:00');
    addReport('F1', '2024-12', '2025-01-01T09:00:00.000');
    addReport('F1', '2026-11', '2026-12-01T09:00:00.000'); // 期限より後に作られた → 残す
    addReco('F1', 'rc-old', '2025-02-01T10:00:00.000');
    addReco('F1', 'rc-new', '2026-12-08T10:00:00.000');
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 100, maxImages: 100 });
    expect(plan.reportMonths).toEqual(['2024-12']);
    expect(plan.recommendationIds).toEqual(['rc-old']);
    expect(await deletePlannedFriendRecords(db, 'F1', CUTOFF, plan)).toEqual({
      health: 1, intake: 0, food: 0, stats: 0, reports: 1, recommendations: 1,
    });
    expect(count(`SELECT COUNT(*) AS n FROM monthly_food_reports WHERE friend_id = 'F1'`)).toBe(1);
    expect((raw.prepare(`SELECT id FROM nutrition_recommendations`).all() as Array<{ id: string }>).map((r) => r.id)).toEqual(['rc-new']);
  });

  it('計画: 作った物も行の上限に数える (古い順)', async () => {
    addHealth('F1', '2025-01-01T09:00:00.000+09:00');
    addReport('F1', '2024-12', '2025-01-02T09:00:00.000');
    addReco('F1', 'rc-a', '2025-01-03T10:00:00.000');
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 2, maxImages: 100 });
    expect(planCounts(plan)).toEqual({ health: 1, intake: 0, food: 0, stats: 0, reports: 1, recommendations: 0 });
    expect(plan.truncated).toBe(true);
  });

  it('削除: 計画の後に本人が記録していたら、作った物も消さない (NOT EXISTS)', async () => {
    addHealth('F1', '2025-01-01T09:00:00.000+09:00');
    addReport('F1', '2024-12', '2025-01-01T09:00:00.000');
    addReco('F1', 'rc-a', '2025-01-03T10:00:00.000');
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 100, maxImages: 100 });
    addIntake('F1', '2026-12-13T08:00:00.000+09:00');
    const deleted = await deletePlannedFriendRecords(db, 'F1', CUTOFF, plan);
    expect(deleted.reports + deleted.recommendations + deleted.health).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM monthly_food_reports`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM nutrition_recommendations`)).toBe(1);
  });

  it('削除: 作った物の削除が失敗したら、記録も含めて全部戻る (1 トランザクション)', async () => {
    addHealth('F1', '2025-01-01T09:00:00.000+09:00');
    addReco('F1', 'rc-a', '2025-01-03T10:00:00.000');
    const plan = await planFriendRecordDeletion(db, 'F1', CUTOFF, { maxRows: 100, maxImages: 100 });
    raw.exec(`CREATE TRIGGER boom BEFORE DELETE ON nutrition_recommendations BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    await expect(deletePlannedFriendRecords(db, 'F1', CUTOFF, plan)).rejects.toThrow();
    expect(count(`SELECT COUNT(*) AS n FROM health_logs WHERE friend_id = 'F1'`)).toBe(1);
  });
});
