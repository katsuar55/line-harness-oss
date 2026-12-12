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
 *   - 6 テーブルの DELETE は db.batch で 1 トランザクションにまとめる
 *
 * 記録から作った物 (2026-12-13 オーナー決定で対象に追加):
 *   - monthly_food_reports (月ごとの食事レポート) / nutrition_recommendations (栄養のおすすめ)
 *   - 消すのは記録と同じ人 (最後に記録した日が cutoff より前) の、cutoff より前に作られた行
 *   - 判定に使う列は両方とも generated_at = その行が作られた時刻。
 *     monthly_food_reports.year_month は「どの月のまとめか」(作成日ではない)、
 *     nutrition_recommendations の sent_at / clicked_at / converted_at は作った後の出来事なので使わない
 *   - 「最後に記録した日」の判定には含めない (cron が自動で作る物で、本人が記録した日ではない)
 *   - 他の表からの参照 (外部キー・id の保存) は無い (grep 済み)。週のコーチの「7 日以内に作成済み」の
 *     判定や管理画面の集計は期間で読むだけなので、12 か月より前の行が消えても壊れない
 */

export interface FriendRecordCounts {
  health: number;
  intake: number;
  food: number;
  stats: number;
  /** monthly_food_reports */
  reports: number;
  /** nutrition_recommendations */
  recommendations: number;
}

/** 削除の計画 (1 人ぶん)。各配列は消す行の識別子 (daily_food_stats は date)。 */
export interface FriendDeletionPlan {
  healthIds: string[];
  intakeIds: string[];
  foodRows: Array<{ id: string; imageUrl: string | null }>;
  statsDates: string[];
  /** monthly_food_reports の year_month */
  reportMonths: string[];
  /** nutrition_recommendations の id */
  recommendationIds: string[];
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
 *
 * 記録が 1 行も無く、cutoff より前に作られたレポート / おすすめだけが残っている人も対象にする
 * (最後に記録した日 = なし)。上限で記録だけ先に消えた人や、本人が食事記録を消した人の
 * 作った物が、選ばれなくなって永久に残るのを防ぐ。作った物は「最後に記録した日」には数えない。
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
           UNION ALL
           SELECT friend_id, NULL AS d FROM monthly_food_reports WHERE substr(generated_at, 1, 10) < ?1
           UNION ALL
           SELECT friend_id, NULL AS d FROM nutrition_recommendations WHERE substr(generated_at, 1, 10) < ?1
         )
        GROUP BY friend_id
       HAVING MAX(d) IS NULL OR MAX(d) < ?1
        ORDER BY last_used ASC, friend_id ASC
        LIMIT ?2`,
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
  const plan: FriendDeletionPlan = {
    healthIds: [],
    intakeIds: [],
    foodRows: [],
    statsDates: [],
    reportMonths: [],
    recommendationIds: [],
    truncated: false,
  };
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
         UNION ALL
         SELECT 'report' AS t, year_month AS k, NULL AS img, generated_at AS d FROM monthly_food_reports
          WHERE friend_id = ?1 AND substr(generated_at, 1, 10) < ?2
         UNION ALL
         SELECT 'reco' AS t, id AS k, NULL AS img, generated_at AS d FROM nutrition_recommendations
          WHERE friend_id = ?1 AND substr(generated_at, 1, 10) < ?2
       )
       ORDER BY substr(d, 1, 10) ASC, t ASC, k ASC
       LIMIT ?3`,
    )
    .bind(friendId, cutoffDate, limits.maxRows + 1)
    .all<{ t: 'health' | 'intake' | 'food' | 'stats' | 'report' | 'reco'; k: string; img: string | null; d: string }>();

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
    else if (r.t === 'stats') plan.statsDates.push(r.k);
    else if (r.t === 'report') plan.reportMonths.push(r.k);
    else plan.recommendationIds.push(r.k);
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
    reports: plan.reportMonths.length,
    recommendations: plan.recommendationIds.length,
  };
}

/**
 * 計画の行を 6 テーブルから 1 トランザクション (db.batch) で消し、消した件数を返す。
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
  add('reports', `DELETE FROM monthly_food_reports WHERE friend_id = ?1 AND substr(generated_at, 1, 10) < ?2 AND year_month IN`, plan.reportMonths);
  add('recommendations', `DELETE FROM nutrition_recommendations WHERE friend_id = ?1 AND substr(generated_at, 1, 10) < ?2 AND id IN`, plan.recommendationIds);

  const counts: FriendRecordCounts = { health: 0, intake: 0, food: 0, stats: 0, reports: 0, recommendations: 0 };
  if (parts.length === 0) return counts;
  const results = await db.batch(parts.map((p) => p.stmt));
  results.forEach((res, i) => {
    counts[parts[i]!.table] += (res as { meta?: { changes?: number } }).meta?.changes ?? 0;
  });
  return counts;
}
