/**
 * ミニアプリの「記録」の保持期間 (GATE-3): 最後の利用から 12 か月で自動削除する日次 cron。
 *
 * 対象: 友だちごとの「記録の最後の利用日」(health_logs / intake_logs / food_logs の作成日、
 *   daily_food_stats の最終更新日のうち一番新しい日) が 12 か月より前の人の
 *   health_logs / intake_logs / food_logs / daily_food_stats と、food_logs が持つ画像 (R2 `food/<id>.<ext>`)。
 *
 * 設計 (conversation-log-cleanup.ts と同じ型):
 *   - gate `RECORD_RETENTION_ENABLED` (既定 off = D1 にも R2 にも触れない)
 *   - JST 03:50-03:54 の 1 tick だけ動く (03:00〜03:40 の cleanup 系列とずらす)。
 *     `RECORD_RETENTION_FORCE='true'` で時間帯の判定を bypass (手動・テスト用)
 *   - 1 回に処理する友だちの数に上限 (Workers の時間・D1 クエリ数の制限)。続きは翌日
 *   - `RECORD_RETENTION_DRY_RUN='true'` は数えてログに出すだけで消さない
 *   - 画像を先に消し、成功した人だけ DB の行を消す (行を先に消すと画像の場所が分からなくなり残り続ける)
 *   - 監査ログ (audit_logs) と cron_run_logs には件数だけを残す。友だち id や URL は出さない
 *   - 失敗しても throw しない (cron 全体を止めない)
 */

import {
  countFriendRecordsBefore,
  deleteFriendRecordsBefore,
  insertCronRunLog,
  listFriendFoodImageUrlsBefore,
  listStaleRecordFriendIds,
} from '@line-crm/db';
import type { FriendRecordCounts } from '@line-crm/db';
import { auditSystem } from './audit-logger.js';

export interface RecordRetentionEnv {
  DB: D1Database;
  IMAGES?: Pick<R2Bucket, 'delete'>;
  RECORD_RETENTION_ENABLED?: string;
  RECORD_RETENTION_DRY_RUN?: string;
  RECORD_RETENTION_FORCE?: string;
}

export interface RecordRetentionOptions {
  /** 現在時刻 (テスト用) */
  now?: Date;
  /** 保持月数 (既定 12) */
  retentionMonths?: number;
  /** 1 回に処理する友だちの上限 (既定 20) */
  maxFriendsPerRun?: number;
}

export interface RecordRetentionResult {
  triggered: boolean;
  dryRun: boolean;
  /** 対象に選ばれた友だちの数 */
  friends: number;
  /** 消した (DRY_RUN なら消す予定の) 行数 */
  rows: FriendRecordCounts;
  /** 消した (DRY_RUN なら消す予定の) 画像の数 */
  images: number;
  /** 処理できなかった友だちの数 (翌日に再挑戦) */
  errors: number;
  /** 上限に達した = まだ残っているかもしれない */
  capped: boolean;
}

export const RECORD_RETENTION_JOB_NAME = 'record-retention';
const TRIGGER_HOUR = 3;
const TRIGGER_MINUTE_FROM = 50;
const TRIGGER_MINUTE_TO_EXCLUSIVE = 55;
const DEFAULT_RETENTION_MONTHS = 12;
const DEFAULT_MAX_FRIENDS_PER_RUN = 20;
const MAX_FRIENDS_HARD_LIMIT = 200;
/** R2 の delete(keys[]) は 1 回 1,000 件まで */
const R2_DELETE_CHUNK = 1000;

const ZERO_ROWS: FriendRecordCounts = { health: 0, intake: 0, food: 0, stats: 0 };

export async function processRecordRetention(
  env: RecordRetentionEnv,
  options: RecordRetentionOptions = {},
): Promise<RecordRetentionResult> {
  const dryRun = env.RECORD_RETENTION_DRY_RUN === 'true';
  const idle: RecordRetentionResult = {
    triggered: false,
    dryRun,
    friends: 0,
    rows: { ...ZERO_ROWS },
    images: 0,
    errors: 0,
    capped: false,
  };
  if (env.RECORD_RETENTION_ENABLED !== 'true') return idle;

  const now = options.now ?? new Date();
  if (env.RECORD_RETENTION_FORCE !== 'true' && !isRecordRetentionWindow(now)) return idle;

  const retentionMonths = options.retentionMonths ?? DEFAULT_RETENTION_MONTHS;
  const maxFriends = clampMaxFriends(options.maxFriendsPerRun ?? DEFAULT_MAX_FRIENDS_PER_RUN);
  const cutoffDate = retentionCutoffDate(now, retentionMonths);

  let friendIds: string[];
  try {
    friendIds = await listStaleRecordFriendIds(env.DB, cutoffDate, maxFriends);
  } catch (err) {
    console.error('[record-retention] select failed', err instanceof Error ? err.name : 'unknown');
    return { ...idle, triggered: true, errors: 1 };
  }

  let rows: FriendRecordCounts = { ...ZERO_ROWS };
  let images = 0;
  let errors = 0;

  for (const friendId of friendIds) {
    try {
      const keys = (await listFriendFoodImageUrlsBefore(env.DB, friendId, cutoffDate))
        .map(foodImageKeyFromUrl)
        .filter((k): k is string => k !== null);

      if (dryRun) {
        rows = addCounts(rows, await countFriendRecordsBefore(env.DB, friendId, cutoffDate));
        images += keys.length;
        continue;
      }

      // 画像 → 行 の順。画像が消せない (bucket 未設定・R2 エラー) 人は行も残して翌日に再挑戦する。
      if (keys.length > 0) {
        if (!env.IMAGES) throw new Error('IMAGES bucket not bound');
        for (let i = 0; i < keys.length; i += R2_DELETE_CHUNK) {
          await env.IMAGES.delete(keys.slice(i, i + R2_DELETE_CHUNK));
        }
      }
      images += keys.length;
      rows = addCounts(rows, await deleteFriendRecordsBefore(env.DB, friendId, cutoffDate));
    } catch (err) {
      errors++;
      console.error('[record-retention] friend failed', err instanceof Error ? err.name : 'unknown');
    }
  }

  const result: RecordRetentionResult = {
    triggered: true,
    dryRun,
    friends: friendIds.length,
    rows,
    images,
    errors,
    capped: friendIds.length >= maxFriends,
  };

  // 件数だけを残す (友だち id・URL・中身は出さない)
  const metrics = {
    dryRun,
    retentionMonths,
    cutoffDate,
    friends: result.friends,
    healthLogs: rows.health,
    intakeLogs: rows.intake,
    foodLogs: rows.food,
    dailyFoodStats: rows.stats,
    images,
    errors,
    capped: result.capped,
  };
  console.info(`[record-retention] ${JSON.stringify(metrics)}`);

  if (result.friends > 0 || errors > 0) {
    await auditSystem(env.DB, {
      action: dryRun ? 'cron.record_retention.dry_run' : 'cron.record_retention.run',
      actorType: 'cron',
      result: errors > 0 ? 'failure' : 'success',
      metadata: metrics,
    });
  }

  try {
    await insertCronRunLog(env.DB, {
      jobName: RECORD_RETENTION_JOB_NAME,
      status: errors > 0 ? 'partial' : 'success',
      metrics,
      errorSummary: errors > 0 ? `${errors} friend(s) failed` : undefined,
    });
  } catch (err) {
    console.error('[record-retention] self-record failed', err instanceof Error ? err.name : 'unknown');
  }

  return result;
}

// ============================================================
// helpers
// ============================================================

export function isRecordRetentionWindow(now: Date): boolean {
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  return (
    jst.getUTCHours() === TRIGGER_HOUR &&
    jst.getUTCMinutes() >= TRIGGER_MINUTE_FROM &&
    jst.getUTCMinutes() < TRIGGER_MINUTE_TO_EXCLUSIVE
  );
}

/**
 * 保持期限の日付 (JST の YYYY-MM-DD)。最後の利用日がこの日より前なら削除の対象。
 * 例: now = 2026-12-13 (JST), 12 か月 → '2025-12-13'。月末は JS の繰り上がりに任せず、
 * その月の最終日に丸める (3/31 の 1 か月前 = 2/28)。
 */
export function retentionCutoffDate(now: Date, months: number): string {
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  const y = jst.getUTCFullYear();
  const m = jst.getUTCMonth() - months;
  const targetYear = y + Math.floor(m / 12);
  const targetMonth = ((m % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(jst.getUTCDate(), lastDay);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${targetYear}-${pad(targetMonth + 1)}-${pad(day)}`;
}

/**
 * food_logs.image_url から R2 の key (`food/<id>.<ext>`) を取り出す。
 * webhook は `<WORKER_URL>/images/food/<id>.<ext>` を書く (旧形式 `/api/images/` も許容)。
 * 形が合わないもの (外部 URL・traversal) は null = R2 を触らない。
 */
export function foodImageKeyFromUrl(imageUrl: string): string | null {
  const idx = imageUrl.indexOf('/images/food/');
  if (idx < 0) return null;
  const key = imageUrl.slice(idx + '/images/'.length).split('?')[0]!.split('#')[0]!;
  return /^food\/[A-Za-z0-9-]+\.[a-z0-9]+$/.test(key) ? key : null;
}

function addCounts(a: FriendRecordCounts, b: FriendRecordCounts): FriendRecordCounts {
  return {
    health: a.health + b.health,
    intake: a.intake + b.intake,
    food: a.food + b.food,
    stats: a.stats + b.stats,
  };
}

function clampMaxFriends(n: number): number {
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(Math.floor(n), MAX_FRIENDS_HARD_LIMIT);
}

export const __test__ = {
  TRIGGER_HOUR,
  TRIGGER_MINUTE_FROM,
  DEFAULT_RETENTION_MONTHS,
  DEFAULT_MAX_FRIENDS_PER_RUN,
};
