/**
 * ミニアプリの「記録」の保持期間 (GATE-3): 最後に記録した日から 12 か月で削除する DB 層。
 *
 * 「最後に記録した日」= 友だちごとの health_logs / intake_logs / food_logs の作成日
 * (+ daily_food_stats の最終更新日) のうち一番新しい日 (JST の YYYY-MM-DD)。
 * daily_food_stats も含めるのは、食事記録を消した後に残った集計だけの行も対象にするため
 * (含めない方向にずらすと、その行は永久に消えない)。
 *
 * 日付の比較は先頭 10 文字 (YYYY-MM-DD) で行う。各テーブルの created_at は
 * jstNow() (+09:00 付き) と DEFAULT の strftime (接尾辞なし) が混在するが、
 * どちらも JST の日付で始まるので先頭 10 文字の文字列比較で整合する。
 *
 * 削除の守り (対象を選んでから消すまでの間に本人が記録した場合):
 *   - 消すのは planFriendRecordDeletion が選んだ「cutoff より前の行」だけ (id を指定)
 *   - さらに DELETE 自体に「その人に cutoff 以降の記録が 1 行も無いこと」(NOT EXISTS) を付ける。
 *     本人がまた使い始めていたら 1 行も消さない (= 過去の記録も残す)
 *   - 4 テーブルの DELETE は db.batch で 1 トランザクションにまとめる
 */

export interface FriendRecordCounts {
  health: number;
  intake: number;
  food: number;
  stats: number;
}

/** 削除の計画 (1 人ぶん)。各配列は消す行の識別子 (daily_food_stats は date)。 */
export interface FriendDeletionPlan {
  healthIds: string[];
  intakeIds: string[];
  foodRows: Array<{ id: string; imageUrl: string | null }>;
  statsDates: string[];
  /** 上限で切ったため、この人の cutoff より前の行がまだ残る */
  truncated: boolean;
}

/** D1 の 1 文あたりの bind 上限 (100) に収めるための IN 句の大きさ */
const IN_CHUNK = 90;

/** 「この人に cutoff 以降の記録がある」副問い合わせ (?1 = friendId, ?2 = cutoffDate) */
const RECENT_USE_EXISTS = `EXISTS (
    SELECT 1 FROM health_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) >= ?2
    UNION ALL
    SELECT 1 FROM intake_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) >= ?2
    UNION ALL
    SELECT 1 FROM food_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) >= ?2
    UNION ALL
    SELECT 1 FROM daily_food_stats WHERE friend_id = ?1 AND substr(last_updated, 1, 10) >= ?2
  )`;

/**
 * 最後に記録した日が cutoffDate (YYYY-MM-DD, JST) より前の友だち id を、古い順に最大 limit 件。
 */
export async function listStaleRecordFriendIds(
  db: D1Database,
  cutoffDate: string,
  limit: number,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT friend_id, MAX(d) AS last_used
         FROM (
           SELECT friend_id, substr(created_at, 1, 10) AS d FROM health_logs
           UNION ALL
           SELECT friend_id, substr(created_at, 1, 10) AS d FROM intake_logs
           UNION ALL
           SELECT friend_id, substr(created_at, 1, 10) AS d FROM food_logs
           UNION ALL
           SELECT friend_id, substr(last_updated, 1, 10) AS d FROM daily_food_stats
         )
        GROUP BY friend_id
       HAVING MAX(d) < ?
        ORDER BY last_used ASC, friend_id ASC
        LIMIT ?`,
    )
    .bind(cutoffDate, limit)
    .all<{ friend_id: string; last_used: string }>();
  return (results ?? []).map((r) => r.friend_id);
}

/** 友だちの「最後に記録した日」(JST YYYY-MM-DD)。記録が無ければ null。 */
export async function getFriendLastRecordDate(
  db: D1Database,
  friendId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT MAX(d) AS last_used FROM (
         SELECT substr(created_at, 1, 10) AS d FROM health_logs WHERE friend_id = ?1
         UNION ALL
         SELECT substr(created_at, 1, 10) AS d FROM intake_logs WHERE friend_id = ?1
         UNION ALL
         SELECT substr(created_at, 1, 10) AS d FROM food_logs WHERE friend_id = ?1
         UNION ALL
         SELECT substr(last_updated, 1, 10) AS d FROM daily_food_stats WHERE friend_id = ?1
       )`,
    )
    .bind(friendId)
    .first<{ last_used: string | null }>();
  return row?.last_used ?? null;
}

/**
 * 1 人ぶんの削除の計画を立てる: cutoff より前の行を古い順に、
 * 行の数が maxRows・画像の付いた食事記録の数が maxImages に収まるところまで選ぶ。
 * 残りは truncated = true (翌日に続き)。
 */
export async function planFriendRecordDeletion(
  db: D1Database,
  friendId: string,
  cutoffDate: string,
  limits: { maxRows: number; maxImages: number },
): Promise<FriendDeletionPlan> {
  const plan: FriendDeletionPlan = { healthIds: [], intakeIds: [], foodRows: [], statsDates: [], truncated: false };
  if (limits.maxRows <= 0) {
    plan.truncated = true;
    return plan;
  }
  // maxRows + 1 件まで読み、超えたかどうかで truncated を判定する
  const { results } = await db
    .prepare(
      `SELECT t, k, img, d FROM (
         SELECT 'health' AS t, id AS k, NULL AS img, created_at AS d FROM health_logs
          WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2
         UNION ALL
         SELECT 'intake' AS t, id AS k, NULL AS img, created_at AS d FROM intake_logs
          WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2
         UNION ALL
         SELECT 'food' AS t, id AS k, image_url AS img, created_at AS d FROM food_logs
          WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2
         UNION ALL
         SELECT 'stats' AS t, date AS k, NULL AS img, last_updated AS d FROM daily_food_stats
          WHERE friend_id = ?1 AND substr(last_updated, 1, 10) < ?2
       )
       ORDER BY substr(d, 1, 10) ASC, t ASC, k ASC
       LIMIT ?3`,
    )
    .bind(friendId, cutoffDate, limits.maxRows + 1)
    .all<{ t: 'health' | 'intake' | 'food' | 'stats'; k: string; img: string | null; d: string }>();

  let rows = 0;
  let images = 0;
  for (const r of results ?? []) {
    if (rows >= limits.maxRows) {
      plan.truncated = true;
      break;
    }
    if (r.t === 'food' && r.img) {
      if (images >= limits.maxImages) {
        plan.truncated = true;
        break;
      }
      images++;
    }
    rows++;
    if (r.t === 'health') plan.healthIds.push(r.k);
    else if (r.t === 'intake') plan.intakeIds.push(r.k);
    else if (r.t === 'food') plan.foodRows.push({ id: r.k, imageUrl: r.img });
    else plan.statsDates.push(r.k);
  }
  return plan;
}

/** 計画の行数 */
export function planCounts(plan: FriendDeletionPlan): FriendRecordCounts {
  return {
    health: plan.healthIds.length,
    intake: plan.intakeIds.length,
    food: plan.foodRows.length,
    stats: plan.statsDates.length,
  };
}

/**
 * 計画の行を 4 テーブルから 1 トランザクション (db.batch) で消し、消した件数を返す。
 * どの DELETE にも「その人に cutoff 以降の記録が無いこと」を付けるので、
 * 本人がまた記録を始めていたら 0 件で終わる (過去の記録も消さない)。
 */
export async function deletePlannedFriendRecords(
  db: D1Database,
  friendId: string,
  cutoffDate: string,
  plan: FriendDeletionPlan,
): Promise<FriendRecordCounts> {
  type Part = { table: keyof FriendRecordCounts; stmt: D1PreparedStatement };
  const parts: Part[] = [];
  const add = (table: keyof FriendRecordCounts, sqlHead: string, keys: string[]) => {
    for (let i = 0; i < keys.length; i += IN_CHUNK) {
      const chunk = keys.slice(i, i + IN_CHUNK);
      const placeholders = chunk.map((_, j) => `?${j + 3}`).join(', ');
      parts.push({
        table,
        stmt: db
          .prepare(`${sqlHead} (${placeholders}) AND NOT ${RECENT_USE_EXISTS}`)
          .bind(friendId, cutoffDate, ...chunk),
      });
    }
  };
  add('stats', `DELETE FROM daily_food_stats WHERE friend_id = ?1 AND substr(last_updated, 1, 10) < ?2 AND date IN`, plan.statsDates);
  add('food', `DELETE FROM food_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2 AND id IN`, plan.foodRows.map((r) => r.id));
  add('intake', `DELETE FROM intake_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2 AND id IN`, plan.intakeIds);
  add('health', `DELETE FROM health_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2 AND id IN`, plan.healthIds);

  const counts: FriendRecordCounts = { health: 0, intake: 0, food: 0, stats: 0 };
  if (parts.length === 0) return counts;
  const results = await db.batch(parts.map((p) => p.stmt));
  results.forEach((res, i) => {
    counts[parts[i]!.table] += (res as { meta?: { changes?: number } }).meta?.changes ?? 0;
  });
  return counts;
}
