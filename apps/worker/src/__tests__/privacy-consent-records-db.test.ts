/**
 * GATE-3 の DB 層 — 実 SQLite (packages/db/schema.sql をそのまま流す) で検証する。
 *
 *   - privacy_consents (migration 081): 再同意で行が増えない・撤回後/版違いの再同意・有効判定・EXISTS 句
 *   - record-retention: 最後の利用日の選び方 (4 テーブルの最大)・境界・上限・古い順、
 *     cutoff より前の行だけを数える/消す (選んだ後に増えた新しい記録は消さない)
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  getPrivacyConsent,
  upsertPrivacyConsent,
  isActiveConsent,
  activeConsentExistsSql,
  listStaleRecordFriendIds,
  countFriendRecordsBefore,
  listFriendFoodImageUrlsBefore,
  deleteFriendRecordsBefore,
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

  it('最後の利用日 = 4 テーブルの最大。cutoff より前の人だけ・古い順', async () => {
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

  it('数える・画像を拾う・消す はいずれも cutoff より前の行だけ (後から増えた記録は消さない)', async () => {
    addHealth('F1', '2025-01-01T09:00:00.000+09:00');
    addIntake('F1', '2025-01-02T09:00:00.000+09:00');
    addIntake('F1', '2025-01-03T09:00:00.000+09:00');
    addFood('F1', 'fd-a', '2025-01-04T12:00:00.000', 'https://w.example/images/food/fd-a.jpg');
    addFood('F1', 'fd-b', '2025-01-05T12:00:00.000', null);
    addStats('F1', '2025-01-04', '2025-01-04T12:00:00.000');
    // 選んだ後に本人が新しく記録した、という状況
    addIntake('F1', '2026-12-13T08:00:00.000+09:00');
    addFood('F1', 'fd-new', '2026-12-13T08:00:00.000', 'https://w.example/images/food/fd-new.jpg');
    // 他人の古い記録は巻き込まない
    addHealth('F2', '2025-01-01T09:00:00.000+09:00');

    expect(await countFriendRecordsBefore(db, 'F1', CUTOFF)).toEqual({ health: 1, intake: 2, food: 2, stats: 1 });
    expect(await listFriendFoodImageUrlsBefore(db, 'F1', CUTOFF)).toEqual(['https://w.example/images/food/fd-a.jpg']);

    expect(await deleteFriendRecordsBefore(db, 'F1', CUTOFF)).toEqual({ health: 1, intake: 2, food: 2, stats: 1 });
    expect(count(`SELECT COUNT(*) AS n FROM intake_logs WHERE friend_id = 'F1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM food_logs WHERE friend_id = 'F1' AND id = 'fd-new'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM food_logs WHERE friend_id = 'F1'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM health_logs WHERE friend_id = 'F2'`)).toBe(1);
  });
});
