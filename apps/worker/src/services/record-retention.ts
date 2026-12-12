/**
 * ミニアプリの「記録」の保持期間 (GATE-3): 最後に記録した日から 12 か月で自動削除する日次 cron。
 *
 * 対象: 友だちごとの「最後に記録した日」(health_logs / intake_logs / food_logs の作成日、
 *   daily_food_stats の最終更新日のうち一番新しい日) が 12 か月より前の人の
 *   health_logs / intake_logs / food_logs / daily_food_stats と、food_logs が持つ画像 (R2 `food/<id>.<ext>`)、
 *   記録から作った monthly_food_reports / nutrition_recommendations (2026-12-13 オーナー決定)。
 *   作った物は「最後に記録した日」の判定には含めない (自動で作る物で、本人が記録した日ではない)。
 *
 * 設計 (conversation-log-cleanup.ts と同じ型):
 *   - gate `RECORD_RETENTION_ENABLED` (既定 off = D1 にも R2 にも触れない)
 *   - JST 03:50-03:54 の 1 tick だけ動く (03:00〜03:40 の cleanup 系列とずらす)。
 *     `RECORD_RETENTION_FORCE='true'` で時間帯の判定を bypass (手動・テスト用)
 *   - 1 回の量に上限: 人数・画像の数 (既定 500)・行の数 (既定 5,000)。1 人の量が上限を超えるときは
 *     その人の古い行から上限の分だけを消し、残りは翌日
 *   - `RECORD_RETENTION_DRY_RUN='true'` は数えてログに出すだけで消さない
 *   - 監査ログ (audit_logs) と cron_run_logs には件数だけを残す。友だち id や URL は出さない
 *   - 失敗しても throw しない (cron 全体を止めない)
 *
 * 1 人ぶんの順番:
 *   ① 消す行を id で決める (planFriendRecordDeletion)
 *   ② R2 を消す直前に「最後に記録した日」をもう一度確かめ、cutoff 以降になっていたら飛ばす
 *   ③ 画像を消す。消すのは「その行の id のキー (`food/<id>.<ext>`) で、URL が自分の Worker の
 *      `/images/food/` を指す」ものだけ (持ち主の確認)。合わない URL の画像は触らない (行は消す)
 *   ④ 6 テーブルの行を db.batch で 1 トランザクションで消す。DELETE には「その人に cutoff 以降の
 *      記録が無い」条件も付いている (②と④の間に記録が始まっても過去の記録を消さない)
 *   R2 の削除は何度やっても結果が同じなので、③の後に④が失敗しても、翌日の実行で
 *   同じ行が選ばれて③④をやり直せばよい (行が残っている限り画像の場所は分かる)。
 */

import {
  deletePlannedFriendRecords,
  getFriendLastRecordDate,
  insertCronRunLog,
  listStaleRecordFriendIds,
  planCounts,
  planFriendRecordDeletion,
} from '@line-crm/db';
import type { FriendDeletionPlan, FriendRecordCounts } from '@line-crm/db';
import { auditSystem } from './audit-logger.js';

export interface RecordRetentionEnv {
  DB: D1Database;
  IMAGES?: Pick<R2Bucket, 'delete'>;
  /** 画像 URL の持ち主確認に使う (webhook が image_url を作るときの基準と同じ) */
  WORKER_URL?: string;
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
  /** 1 回に消す画像の上限 (既定 500) */
  maxImagesPerRun?: number;
  /** 1 回に消す行の上限 (6 テーブル合計・既定 5,000) */
  maxRowsPerRun?: number;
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
  /** 持ち主を確かめられず消さなかった画像の数 (行は消す) */
  imagesSkipped: number;
  /** 選んだ後に記録が始まっていたので飛ばした友だちの数 */
  skippedActive: number;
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
const DEFAULT_MAX_IMAGES_PER_RUN = 500;
const DEFAULT_MAX_ROWS_PER_RUN = 5000;
const MAX_FRIENDS_HARD_LIMIT = 200;
/** R2 の delete(keys[]) は 1 回 1,000 件まで */
const R2_DELETE_CHUNK = 1000;

const ZERO_ROWS: FriendRecordCounts = { health: 0, intake: 0, food: 0, stats: 0, reports: 0, recommendations: 0 };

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
    imagesSkipped: 0,
    skippedActive: 0,
    errors: 0,
    capped: false,
  };
  if (env.RECORD_RETENTION_ENABLED !== 'true') return idle;

  const now = options.now ?? new Date();
  if (env.RECORD_RETENTION_FORCE !== 'true' && !isRecordRetentionWindow(now)) return idle;

  const retentionMonths = options.retentionMonths ?? DEFAULT_RETENTION_MONTHS;
  const maxFriends = clampPositive(options.maxFriendsPerRun ?? DEFAULT_MAX_FRIENDS_PER_RUN, MAX_FRIENDS_HARD_LIMIT);
  const maxImages = clampPositive(options.maxImagesPerRun ?? DEFAULT_MAX_IMAGES_PER_RUN, DEFAULT_MAX_IMAGES_PER_RUN * 10);
  const maxRows = clampPositive(options.maxRowsPerRun ?? DEFAULT_MAX_ROWS_PER_RUN, DEFAULT_MAX_ROWS_PER_RUN * 10);
  const cutoffDate = retentionCutoffDate(now, retentionMonths);

  let friendIds: string[];
  try {
    friendIds = await listStaleRecordFriendIds(env.DB, cutoffDate, maxFriends);
  } catch (err) {
    console.error('[record-retention] select failed', err instanceof Error ? err.name : 'unknown');
    return { ...idle, triggered: true, errors: 1 };
  }

  let rows: FriendRecordCounts = { ...ZERO_ROWS };
  let rowsUsed = 0; // 上限の消費 (DRY_RUN でも計画の数で数える)
  let images = 0;
  let imagesSkipped = 0;
  let skippedActive = 0;
  let errors = 0;
  let capped = friendIds.length >= maxFriends;
  let processed = 0;

  for (const friendId of friendIds) {
    if (rowsUsed >= maxRows || images >= maxImages) {
      capped = true;
      break;
    }
    processed++;
    try {
      const plan = await planFriendRecordDeletion(env.DB, friendId, cutoffDate, {
        maxRows: maxRows - rowsUsed,
        maxImages: maxImages - images,
      });
      if (plan.truncated) capped = true;
      const { keys, skipped } = ownedImageKeys(plan, env.WORKER_URL);
      const planned = planCounts(plan);

      if (dryRun) {
        rows = addCounts(rows, planned);
        rowsUsed += sumCounts(planned);
        images += keys.length;
        imagesSkipped += skipped;
        continue;
      }

      // ② 選んでから今までに記録が始まっていないか (始まっていたらこの人は消さない)
      const lastUsed = await getFriendLastRecordDate(env.DB, friendId);
      if (lastUsed !== null && lastUsed >= cutoffDate) {
        skippedActive++;
        continue;
      }

      // ③ 画像 (持ち主を確かめたキーだけ)。bucket が無いのに消す画像がある人は行も残す
      //    (行を先に消すと画像の場所が分からなくなり、画像が残り続ける)。
      if (keys.length > 0) {
        if (!env.IMAGES) throw new Error('IMAGES bucket not bound');
        for (let i = 0; i < keys.length; i += R2_DELETE_CHUNK) {
          await env.IMAGES.delete(keys.slice(i, i + R2_DELETE_CHUNK));
        }
      }
      images += keys.length;
      imagesSkipped += skipped;

      // ④ 行 (1 トランザクション・cutoff 以降の記録があれば 0 件)。
      //    ここで失敗しても③は何度やっても同じ結果なので、翌日に同じ行を選んでやり直す。
      const deleted = await deletePlannedFriendRecords(env.DB, friendId, cutoffDate, plan);
      rows = addCounts(rows, deleted);
      rowsUsed += sumCounts(planned);
    } catch (err) {
      errors++;
      console.error('[record-retention] friend failed', err instanceof Error ? err.name : 'unknown');
    }
  }

  const result: RecordRetentionResult = {
    triggered: true,
    dryRun,
    friends: processed,
    rows,
    images,
    imagesSkipped,
    skippedActive,
    errors,
    capped,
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
    monthlyFoodReports: rows.reports,
    nutritionRecommendations: rows.recommendations,
    images,
    imagesSkipped,
    skippedActive,
    errors,
    capped,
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
 * 保持期限の日付 (JST の YYYY-MM-DD)。最後に記録した日がこの日より前なら削除の対象。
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
 * 食事記録 1 行の画像の R2 key。持ち主を確かめられたときだけ返す:
 *   - URL のオリジンが自分の Worker (WORKER_URL) と同じ
 *   - パスが `/images/food/<その行の id>.<拡張子>` ちょうど (webhook が書く形)
 * それ以外 (他の行の id・外部 URL・別のパス・WORKER_URL 未設定) は null = R2 を触らない。
 */
export function ownedFoodImageKey(
  imageUrl: string,
  foodLogId: string,
  workerUrl: string | undefined,
): string | null {
  if (!workerUrl || !foodLogId) return null;
  let url: URL;
  let base: URL;
  try {
    url = new URL(imageUrl);
    base = new URL(workerUrl);
  } catch {
    return null;
  }
  if (url.origin !== base.origin) return null;
  // 今の形 `/images/food/` と、古い形 `/api/images/food/` の両方を受ける
  // (古い形の行を飛ばすと、期限を過ぎた画像が R2 に残るため)
  const prefix = [`/images/food/${foodLogId}.`, `/api/images/food/${foodLogId}.`].find((p) =>
    url.pathname.startsWith(p),
  );
  if (!prefix) return null;
  const ext = url.pathname.slice(prefix.length);
  if (!/^[a-z0-9]+$/.test(ext)) return null;
  return `food/${foodLogId}.${ext}`;
}

function ownedImageKeys(
  plan: FriendDeletionPlan,
  workerUrl: string | undefined,
): { keys: string[]; skipped: number } {
  const keys: string[] = [];
  let skipped = 0;
  for (const row of plan.foodRows) {
    if (!row.imageUrl) continue;
    const key = ownedFoodImageKey(row.imageUrl, row.id, workerUrl);
    if (key) keys.push(key);
    else skipped++;
  }
  return { keys, skipped };
}

function addCounts(a: FriendRecordCounts, b: FriendRecordCounts): FriendRecordCounts {
  return {
    health: a.health + b.health,
    intake: a.intake + b.intake,
    food: a.food + b.food,
    stats: a.stats + b.stats,
    reports: a.reports + b.reports,
    recommendations: a.recommendations + b.recommendations,
  };
}

function sumCounts(c: FriendRecordCounts): number {
  return c.health + c.intake + c.food + c.stats + c.reports + c.recommendations;
}

function clampPositive(n: number, hardLimit: number): number {
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(Math.floor(n), hardLimit);
}

export const __test__ = {
  TRIGGER_HOUR,
  TRIGGER_MINUTE_FROM,
  DEFAULT_RETENTION_MONTHS,
  DEFAULT_MAX_FRIENDS_PER_RUN,
  DEFAULT_MAX_IMAGES_PER_RUN,
  DEFAULT_MAX_ROWS_PER_RUN,
};
