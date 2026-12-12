/**
 * GATE-3: 記録の保持期間 (最後に記録した日から 12 か月で削除) の cron — 実 SQLite + 偽の R2 で検証。
 *
 *   - gate off は D1 にも R2 にも触れない / 時間帯の判定 (JST 03:50-03:54) と FORCE
 *   - 対象の選び方 (最後に記録した日)・1 回の上限・DRY_RUN (数えるだけ)
 *   - 画像 → 行 の順。画像が消せない人は行も残す (翌日に再挑戦)
 *   - 監査ログ・cron_run_logs には件数だけ (友だち id・URL を出さない)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  processRecordRetention,
  isRecordRetentionWindow,
  retentionCutoffDate,
  ownedFoodImageKey,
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

/** 1 人ぶんの古い記録 (最後に記録した日 = lastDate) を作る */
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
  return { DB: db, IMAGES: r2 as unknown as R2Bucket, WORKER_URL: 'https://w.example', RECORD_RETENTION_ENABLED: 'true', ...extra };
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
  it('最後に記録した日から 12 か月を過ぎた人だけ、4 テーブルと画像を消す', async () => {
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
    const r = await processRecordRetention({ DB: db, WORKER_URL: 'https://w.example', RECORD_RETENTION_ENABLED: 'true' }, { now: IN_WINDOW });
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
    ['自分の Worker・その行の id', 'https://w.example/images/food/abc-123.jpg', 'abc-123', 'food/abc-123.jpg'],
    ['クエリは無視', 'https://w.example/images/food/abc-123.png?x=1', 'abc-123', 'food/abc-123.png'],
    ['別の行の id', 'https://w.example/images/food/other-9.jpg', 'abc-123', null],
    ['id の前方一致だけ', 'https://w.example/images/food/abc-1234.jpg', 'abc-123', null],
    ['別のホスト', 'https://evil.example/images/food/abc-123.jpg', 'abc-123', null],
    ['同じホストの別ポート', 'https://w.example:8443/images/food/abc-123.jpg', 'abc-123', null],
    ['/api/images/food/ (古い形も消す)', 'https://w.example/api/images/food/abc-123.jpg', 'abc-123', 'food/abc-123.jpg'],
    ['/api/images/food/ でも別の行の id', 'https://w.example/api/images/food/other-9.jpg', 'abc-123', null],
    ['/api/images/ の別のパス', 'https://w.example/api/images/abc-123.jpg', 'abc-123', null],
    ['traversal', 'https://w.example/images/food/abc-123.jpg/../../x', 'abc-123', null],
    ['拡張子に記号', 'https://w.example/images/food/abc-123.j%2Fg', 'abc-123', null],
    ['URL でない', 'not a url', 'abc-123', null],
  ])('ownedFoodImageKey: %s', (_label, url, id, expected) => {
    expect(ownedFoodImageKey(url, id, 'https://w.example')).toBe(expected);
  });

  it('ownedFoodImageKey: WORKER_URL が無ければ確かめられないので null', () => {
    expect(ownedFoodImageKey('https://w.example/images/food/a.jpg', 'a', undefined)).toBeNull();
  });
});

describe('レビュー指摘への守り', () => {
  it('持ち主を確かめられない画像は消さずに飛ばす (行は消す)', async () => {
    raw.prepare(`INSERT INTO food_logs (id, friend_id, ate_at, image_url, created_at) VALUES
      ('fd-own', 'F1', '2025-01-01', 'https://w.example/images/food/fd-own.jpg', '2025-01-01T12:00:00.000'),
      ('fd-x', 'F1', '2025-01-01', 'https://w.example/images/food/fd-own.jpg', '2025-01-01T12:00:00.000'),
      ('fd-y', 'F1', '2025-01-01', 'https://evil.example/images/food/fd-y.jpg', '2025-01-01T12:00:00.000')`).run();
    const r = await processRecordRetention(envOn(), { now: IN_WINDOW });
    expect(r2Deleted).toEqual(['food/fd-own.jpg']);
    expect(r).toMatchObject({ images: 1, imagesSkipped: 2, rows: { food: 3 } });
    expect(n(`SELECT COUNT(*) AS n FROM food_logs`)).toBe(0);
  });

  it('選んだ後に本人が記録したら、R2 も行も触らずに飛ばす', async () => {
    seedOld('F1', '2024-06-01');
    // 計画のクエリが終わった直後に本人が記録した、という状況を作る
    const racing = {
      ...db,
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        if (!sql.includes('SELECT t, k, img, d')) return stmt;
        return {
          bind: (...p: unknown[]) => {
            const b = (stmt as unknown as { bind: (...x: unknown[]) => { all: () => Promise<unknown> } }).bind(...p);
            return {
              all: async () => {
                const res = await b.all();
                raw.prepare(`INSERT INTO intake_logs (friend_id, logged_at, created_at) VALUES ('F1', '2026-12-13', '2026-12-13T03:51:00.000+09:00')`).run();
                return res;
              },
            };
          },
        };
      },
      batch: db.batch.bind(db),
    } as unknown as D1Database;
    const r = await processRecordRetention({ ...envOn(), DB: racing }, { now: IN_WINDOW });
    expect(r).toMatchObject({ skippedActive: 1, images: 0, rows: { health: 0, intake: 0, food: 0, stats: 0 } });
    expect(r2.delete).not.toHaveBeenCalled();
    expect(n(`SELECT COUNT(*) AS n FROM health_logs WHERE friend_id = 'F1'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM food_logs WHERE friend_id = 'F1'`)).toBe(1);
  });

  it('D1 の削除が失敗しても行は全部残り、翌日に画像と行をやり直せる', async () => {
    seedOld('F1', '2024-06-01');
    raw.exec(`CREATE TRIGGER boom BEFORE DELETE ON health_logs BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    const first = await processRecordRetention(envOn(), { now: IN_WINDOW });
    expect(first.errors).toBe(1);
    expect(r2Deleted).toEqual(['food/fd-F1.jpg']);
    for (const t of ['health_logs', 'intake_logs', 'food_logs', 'daily_food_stats']) {
      expect(n(`SELECT COUNT(*) AS n FROM ${t} WHERE friend_id = 'F1'`)).toBe(1);
    }
    raw.exec('DROP TRIGGER boom');
    const second = await processRecordRetention(envOn(), { now: IN_WINDOW });
    expect(second).toMatchObject({ errors: 0, rows: { health: 1, intake: 1, food: 1, stats: 1 } });
    expect(r2Deleted).toEqual(['food/fd-F1.jpg', 'food/fd-F1.jpg']);
  });

  it('画像の数の上限: 合計を超えたら止め、残りは翌日', async () => {
    for (const f of ['F1', 'F2', 'F3']) seedOld(f, '2024-06-01');
    const r = await processRecordRetention(envOn(), { now: IN_WINDOW, maxImagesPerRun: 2 });
    expect(r).toMatchObject({ images: 2, capped: true });
    expect(r2Deleted).toHaveLength(2);
    expect(n(`SELECT COUNT(*) AS n FROM food_logs`)).toBe(1);
  });

  it('行の数の上限: 1 人の量が上限を超えたら古い行から上限ぶんだけ消し、残りは翌日', async () => {
    for (let i = 0; i < 7; i++) {
      raw.prepare(`INSERT INTO food_logs (id, friend_id, ate_at, image_url, created_at) VALUES (?, 'F1', '2024-01-01', ?, ?)`)
        .run(`fd-${i}`, `https://w.example/images/food/fd-${i}.jpg`, `2024-01-0${i + 1}T12:00:00.000`);
    }
    const first = await processRecordRetention(envOn(), { now: IN_WINDOW, maxRowsPerRun: 3 });
    expect(first).toMatchObject({ rows: { food: 3 }, images: 3, capped: true });
    expect(r2Deleted).toEqual(['food/fd-0.jpg', 'food/fd-1.jpg', 'food/fd-2.jpg']);
    expect((raw.prepare(`SELECT id FROM food_logs ORDER BY id`).all() as Array<{ id: string }>).map((x) => x.id))
      .toEqual(['fd-3', 'fd-4', 'fd-5', 'fd-6']);

    const second = await processRecordRetention(envOn(), { now: IN_WINDOW, maxRowsPerRun: 3 });
    expect(second).toMatchObject({ rows: { food: 3 }, capped: true });
    const third = await processRecordRetention(envOn(), { now: IN_WINDOW, maxRowsPerRun: 3 });
    expect(third).toMatchObject({ rows: { food: 1 }, capped: false });
    expect(n(`SELECT COUNT(*) AS n FROM food_logs`)).toBe(0);
  });
});

describe('記録から作った物 (月ごとの食事レポート・栄養のおすすめ)', () => {
  function addDerived(friendId: string, generatedDate: string, suffix: string): void {
    raw.prepare(`INSERT INTO monthly_food_reports (friend_id, year_month, summary_text, generated_at) VALUES (?, ?, 'まとめ', ?)`)
      .run(friendId, `${generatedDate.slice(0, 7)}`, `${generatedDate}T09:00:00.000`);
    raw.prepare(`INSERT INTO nutrition_recommendations (id, friend_id, generated_at, deficit_json, sku_suggestions_json, ai_message) VALUES (?, ?, ?, '[]', '[]', 'x')`)
      .run(`rc-${friendId}-${suffix}`, friendId, `${generatedDate}T10:00:00.000`);
  }

  it('記録と同じ人の、期限より前に作られた物を消し、件数を監査ログに残す', async () => {
    seedOld('F1', '2024-06-01');
    addDerived('F1', '2024-07-01', 'old');
    seedOld('F2', '2026-11-01'); // 最近記録している人のは残す
    addDerived('F2', '2024-07-01', 'old');
    const r = await processRecordRetention(envOn(), { now: IN_WINDOW });
    expect(r.rows).toEqual({ health: 1, intake: 1, food: 1, stats: 1, reports: 1, recommendations: 1 });
    expect(n(`SELECT COUNT(*) AS n FROM monthly_food_reports WHERE friend_id = 'F1'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM nutrition_recommendations WHERE friend_id = 'F1'`)).toBe(0);
    expect(n(`SELECT COUNT(*) AS n FROM monthly_food_reports WHERE friend_id = 'F2'`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM nutrition_recommendations WHERE friend_id = 'F2'`)).toBe(1);

    const audit = raw.prepare(`SELECT metadata FROM audit_logs`).get() as { metadata: string };
    expect(JSON.parse(audit.metadata)).toMatchObject({ monthlyFoodReports: 1, nutritionRecommendations: 1 });
    expect(audit.metadata).not.toContain('rc-F1');
  });

  it('上限で記録だけ先に消えても、翌日に残った作った物を消す', async () => {
    seedOld('F1', '2024-06-01');
    addDerived('F1', '2024-07-01', 'old');
    const first = await processRecordRetention(envOn(), { now: IN_WINDOW, maxRowsPerRun: 4 });
    expect(first).toMatchObject({ capped: true, rows: { reports: 0, recommendations: 0 } });
    expect(n(`SELECT COUNT(*) AS n FROM health_logs`)).toBe(0);
    const second = await processRecordRetention(envOn(), { now: IN_WINDOW, maxRowsPerRun: 4 });
    expect(second).toMatchObject({ rows: { reports: 1, recommendations: 1 } });
    expect(n(`SELECT COUNT(*) AS n FROM nutrition_recommendations`)).toBe(0);
  });

  it('DRY_RUN は作った物も数えるだけで消さない', async () => {
    seedOld('F1', '2024-06-01');
    addDerived('F1', '2024-07-01', 'old');
    const r = await processRecordRetention(envOn({ RECORD_RETENTION_DRY_RUN: 'true' }), { now: IN_WINDOW });
    expect(r.rows).toMatchObject({ reports: 1, recommendations: 1 });
    expect(n(`SELECT COUNT(*) AS n FROM monthly_food_reports`)).toBe(1);
    expect(n(`SELECT COUNT(*) AS n FROM nutrition_recommendations`)).toBe(1);
  });
});
