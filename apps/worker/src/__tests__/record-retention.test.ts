/**
 * GATE-3: 記録の保持期間 (最後の利用から 12 か月で削除) の cron — 実 SQLite + 偽の R2 で検証。
 *
 *   - gate off は D1 にも R2 にも触れない / 時間帯の判定 (JST 03:50-03:54) と FORCE
 *   - 対象の選び方 (最後の利用日)・1 回の上限・DRY_RUN (数えるだけ)
 *   - 画像 → 行 の順。画像が消せない人は行も残す (翌日に再挑戦)
 *   - 監査ログ・cron_run_logs には件数だけ (友だち id・URL を出さない)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  processRecordRetention,
  isRecordRetentionWindow,
  retentionCutoffDate,
  foodImageKeyFromUrl,
} from '../services/record-retention.js';
import { createSchemaDb, asD1, insertFriend } from './helpers/sqlite-d1.js';
import type { SqliteDatabase } from './helpers/sqlite-d1.js';

// JST 2026-12-13 03:52 = UTC 2026-12-12 18:52 (窓の中)
const IN_WINDOW = new Date('2026-12-12T18:52:00.000Z');
// JST 2026-12-13 04:10 (窓の外)
const OUT_OF_WINDOW = new Date('2026-12-12T19:10:00.000Z');

let raw: SqliteDatabase;
let db: D1Database;
let r2Deleted: string[];
let r2: { delete: ReturnType<typeof vi.fn> };

beforeEach(() => {
  raw = createSchemaDb();
  db = asD1(raw);
  for (const id of ['F1', 'F2', 'F3', 'F4']) insertFriend(raw, id);
  r2Deleted = [];
  r2 = {
    delete: vi.fn(async (keys: string | string[]) => {
      r2Deleted.push(...(Array.isArray(keys) ? keys : [keys]));
    }),
  };
});

function n(sql: string): number {
  return Number((raw.prepare(sql).get() as { n: number }).n);
}

/** 1 人ぶんの古い記録 (最後の利用 = lastDate) を作る */
function seedOld(friendId: string, lastDate: string, withImage = true): void {
  raw.prepare(`INSERT INTO health_logs (friend_id, log_date, created_at) VALUES (?, ?, ?)`)
    .run(friendId, lastDate, `${lastDate}T08:00:00.000+09:00`);
  raw.prepare(`INSERT INTO intake_logs (friend_id, logged_at, created_at) VALUES (?, ?, ?)`)
    .run(friendId, `${lastDate}T08:00:00.000+09:00`, `${lastDate}T08:00:00.000+09:00`);
  raw.prepare(`INSERT INTO food_logs (id, friend_id, ate_at, image_url, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(
      `fd-${friendId}`,
      friendId,
      `${lastDate}T12:00:00.000`,
      withImage ? `https://w.example/images/food/fd-${friendId}.jpg` : null,
      `${lastDate}T12:00:00.000`,
    );
  raw.prepare(`INSERT INTO daily_food_stats (friend_id, date, last_updated) VALUES (?, ?, ?)`)
    .run(friendId, lastDate, `${lastDate}T12:00:00.000`);
}

function envOn(extra: Record<string, string> = {}) {
  return { DB: db, IMAGES: r2 as unknown as R2Bucket, RECORD_RETENTION_ENABLED: 'true', ...extra };
}

describe('gate と時間帯', () => {
  it('gate off は D1 にも R2 にも触れない', async () => {
    const exploding = { prepare: () => { throw new Error('DB must not be touched'); } } as unknown as D1Database;
    const r = await processRecordRetention({ DB: exploding, IMAGES: r2 as unknown as R2Bucket }, { now: IN_WINDOW });
    expect(r.triggered).toBe(false);
    expect(r2.delete).not.toHaveBeenCalled();
  });

  it('窓の外は何もしない / FORCE で bypass', async () => {
    seedOld('F1', '2025-01-10');
    expect((await processRecordRetention(envOn(), { now: OUT_OF_WINDOW })).triggered).toBe(false);
    expect(n(`SELECT COUNT(*) AS n FROM health_logs`)).toBe(1);

    const r = await processRecordRetention(envOn({ RECORD_RETENTION_FORCE: 'true' }), { now: OUT_OF_WINDOW });
    expect(r.triggered).toBe(true);
    expect(n(`SELECT COUNT(*) AS n FROM health_logs`)).toBe(0);
  });

  it('isRecordRetentionWindow は JST 03:50-03:54 だけ true', () => {
    expect(isRecordRetentionWindow(new Date('2026-12-12T18:50:00.000Z'))).toBe(true);
    expect(isRecordRetentionWindow(new Date('2026-12-12T18:54:59.000Z'))).toBe(true);
    expect(isRecordRetentionWindow(new Date('2026-12-12T18:49:59.000Z'))).toBe(false);
    expect(isRecordRetentionWindow(new Date('2026-12-12T18:55:00.000Z'))).toBe(false);
  });
});

describe('削除', () => {
  it('最後の利用から 12 か月を過ぎた人だけ、4 テーブルと画像を消す', async () => {
    seedOld('F1', '2025-12-12'); // cutoff (2025-12-13) の前日 → 対象
    seedOld('F2', '2025-12-13'); // ちょうど 12 か月 → 残す
    seedOld('F3', '2024-06-01'); // 古い → 対象
    seedOld('F4', '2024-06-01'); // 古いが最近も記録している → 残す
    raw.prepare(`INSERT INTO intake_logs (friend_id, logged_at, created_at) VALUES ('F4', '2026-12-01', '2026-12-01T08:00:00.000+09:00')`).run();

    const r = await processRecordRetention(envOn(), { now: IN_WINDOW });
    expect(r).toMatchObject({
      triggered: true,
      dryRun: false,
      friends: 2,
      rows: { health: 2, intake: 2, food: 2, stats: 2 },
      images: 2,
      errors: 0,
      capped: false,
    });
    expect(r2Deleted.sort()).toEqual(['food/fd-F1.jpg', 'food/fd-F3.jpg']);
    for (const t of ['health_logs', 'intake_logs', 'food_logs', 'daily_food_stats']) {
      expect(n(`SELECT COUNT(*) AS n FROM ${t} WHERE friend_id IN ('F1','F3')`)).toBe(0);
      expect(n(`SELECT COUNT(*) AS n FROM ${t} WHERE friend_id = 'F2'`)).toBe(1);
    }
    expect(n(`SELECT COUNT(*) AS n FROM intake_logs WHERE friend_id = 'F4'`)).toBe(2);
  });

  it('1 回の上限で止め、続きは次の回に回す (古い人から)', async () => {
    seedOld('F1', '2024-03-01');
    seedOld('F2', '2024-01-01');
    seedOld('F3', '2024-02-01');
    const first = await processRecordRetention(envOn(), { now: IN_WINDOW, maxFriendsPerRun: 2 });
    expect(first).toMatchObject({ friends: 2, capped: true });
    expect(n(`SELECT COUNT(*) AS n FROM health_logs WHERE friend_id = 'F1'`)).toBe(1); // 一番新しい人が残る

    const second = await processRecordRetention(envOn(), { now: IN_WINDOW, maxFriendsPerRun: 2 });
    expect(second).toMatchObject({ friends: 1, capped: false });
    expect(n(`SELECT COUNT(*) AS n FROM health_logs`)).toBe(0);
  });

  it('DRY_RUN は数えるだけで消さない (R2 も触らない)', async () => {
    seedOld('F1', '2024-06-01');
    seedOld('F3', '2024-06-01', false);
    const r = await processRecordRetention(envOn({ RECORD_RETENTION_DRY_RUN: 'true' }), { now: IN_WINDOW });
    expect(r).toMatchObject({ dryRun: true, friends: 2, rows: { health: 2, intake: 2, food: 2, stats: 2 }, images: 1 });
    expect(r2.delete).not.toHaveBeenCalled();
    expect(n(`SELECT COUNT(*) AS n FROM health_logs`)).toBe(2);
    expect(n(`SELECT COUNT(*) AS n FROM food_logs`)).toBe(2);
    const audit = raw.prepare(`SELECT action FROM audit_logs`).all() as Array<{ action: string }>;
    expect(audit.map((a) => a.action)).toEqual(['cron.record_retention.dry_run']);
  });

  it('画像が消せない人は行も残す (翌日に再挑戦)。他の人は進める', async () => {
    seedOld('F1', '2024-06-01');
    seedOld('F3', '2024-07-01');
    r2.delete.mockImplementationOnce(async () => { throw new Error('R2 down'); });
    const r = await processRecordRetention(envOn(), { now: IN_WINDOW });
    expect(r).toMatchObject({ friends: 2, errors: 1, images: 1 });
    expect(n(`SELECT COUNT(*) AS n FROM food_logs WHERE friend_id = 'F1'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM food_logs WHERE friend_id = 'F3'`)).toBe(0);
  });

  it('画像があるのに bucket が無いときも行を残す (画像の場所を失わない)', async () => {
    seedOld('F1', '2024-06-01');
    const r = await processRecordRetention({ DB: db, RECORD_RETENTION_ENABLED: 'true' }, { now: IN_WINDOW });
    expect(r.errors).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM food_logs`)).toBe(1);
  });

  it('監査ログ・cron_run_logs には件数だけを残す (友だち id・URL を出さない)', async () => {
    seedOld('F1', '2024-06-01');
    const logSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await processRecordRetention(envOn(), { now: IN_WINDOW });

    const audit = raw.prepare(`SELECT action, actor_type, metadata, target_id FROM audit_logs`).all() as Array<Record<string, string | null>>;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'cron.record_retention.run', actor_type: 'cron', target_id: null });
    expect(JSON.parse(audit[0]!.metadata!)).toMatchObject({ friends: 1, healthLogs: 1, images: 1, dryRun: false });

    const cron = raw.prepare(`SELECT job_name, metrics_json FROM cron_run_logs`).all() as Array<Record<string, string>>;
    expect(cron.map((c) => c.job_name)).toEqual(['record-retention']);

    const everything = JSON.stringify([audit, cron, logSpy.mock.calls]);
    expect(everything).not.toContain('F1');
    expect(everything).not.toContain('fd-F1');
    expect(everything).not.toContain('w.example');
    logSpy.mockRestore();
  });

  it('対象が 0 人の日は監査ログを書かない (cron_run_logs の生存記録だけ)', async () => {
    await processRecordRetention(envOn(), { now: IN_WINDOW });
    expect(n(`SELECT COUNT(*) AS n FROM audit_logs`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM cron_run_logs WHERE job_name = 'record-retention'`)).toBe(1);
  });
});

describe('helpers', () => {
  it.each([
    ['2026-12-13T00:00:00.000Z', 12, '2025-12-13'],
    // UTC 15:00 = JST 翌日 0:00
    ['2026-12-12T15:00:00.000Z', 12, '2025-12-13'],
    ['2026-03-31T03:00:00.000Z', 1, '2026-02-28'],
    ['2028-02-29T03:00:00.000Z', 12, '2027-02-28'],
    ['2026-01-15T03:00:00.000Z', 12, '2025-01-15'],
  ])('retentionCutoffDate(%s, %i) = %s', (iso, months, expected) => {
    expect(retentionCutoffDate(new Date(iso), months)).toBe(expected);
  });

  it.each([
    ['https://w.example/images/food/abc-123.jpg', 'food/abc-123.jpg'],
    ['https://w.example/api/images/food/abc-123.png?x=1', 'food/abc-123.png'],
    ['https://w.example/images/food/abc.webp#frag', 'food/abc.webp'],
    ['https://w.example/images/food/../secret.jpg', null],
    ['https://w.example/images/other/abc.jpg', null],
    ['https://evil.example/x.jpg', null],
    ['', null],
  ])('foodImageKeyFromUrl(%s) = %s', (url, expected) => {
    expect(foodImageKeyFromUrl(url)).toBe(expected);
  });
});
