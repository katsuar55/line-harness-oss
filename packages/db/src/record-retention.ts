/**
 * ミニアプリの「記録」の保持期間 (GATE-3): 最後の利用から 12 か月で削除する DB 層。
 *
 * 「記録の最後の利用日」= 友だちごとの health_logs / intake_logs / food_logs の作成日
 * (+ daily_food_stats の最終更新日) のうち一番新しい日 (JST の YYYY-MM-DD)。
 * daily_food_stats も含めるのは、食事記録を消した後に残った集計だけの行も対象にするため
 * (含めない方向にずらすと、その行は永久に消えない)。
 *
 * 日付の比較は先頭 10 文字 (YYYY-MM-DD) で行う。各テーブルの created_at は
 * jstNow() (+09:00 付き) と DEFAULT の strftime (接尾辞なし) が混在するが、
 * どちらも JST の日付で始まるので先頭 10 文字の文字列比較で整合する。
 *
 * 削除は「cutoffDate より前に作られた行」だけに限る。対象を選んでから消すまでの間に
 * 本人が新しく記録しても、その新しい行は消さない (競合で今日の記録を消さない)。
 */

export interface FriendRecordCounts {
  health: number;
  intake: number;
  food: number;
  stats: number;
}

/**
 * 記録の最後の利用日が cutoffDate (YYYY-MM-DD, JST) より前の友だち id を、古い順に最大 limit 件。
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

/** cutoffDate より前に作られた、友だちの記録の件数 (DRY_RUN 用)。 */
export async function countFriendRecordsBefore(
  db: D1Database,
  friendId: string,
  cutoffDate: string,
): Promise<FriendRecordCounts> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM health_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2) AS health,
         (SELECT COUNT(*) FROM intake_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2) AS intake,
         (SELECT COUNT(*) FROM food_logs WHERE friend_id = ?1 AND substr(created_at, 1, 10) < ?2) AS food,
         (SELECT COUNT(*) FROM daily_food_stats WHERE friend_id = ?1 AND substr(last_updated, 1, 10) < ?2) AS stats`,
    )
    .bind(friendId, cutoffDate)
    .first<FriendRecordCounts>();
  return {
    health: Number(row?.health ?? 0),
    intake: Number(row?.intake ?? 0),
    food: Number(row?.food ?? 0),
    stats: Number(row?.stats ?? 0),
  };
}

/** cutoffDate より前に作られた食事記録が持つ画像 URL (NULL は除く)。 */
export async function listFriendFoodImageUrlsBefore(
  db: D1Database,
  friendId: string,
  cutoffDate: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT image_url FROM food_logs
        WHERE friend_id = ? AND substr(created_at, 1, 10) < ? AND image_url IS NOT NULL`,
    )
    .bind(friendId, cutoffDate)
    .all<{ image_url: string }>();
  return (results ?? []).map((r) => r.image_url);
}

/** cutoffDate より前に作られた友だちの記録を 4 テーブルから消し、消した件数を返す。 */
export async function deleteFriendRecordsBefore(
  db: D1Database,
  friendId: string,
  cutoffDate: string,
): Promise<FriendRecordCounts> {
  const run = async (sql: string): Promise<number> => {
    const res = await db.prepare(sql).bind(friendId, cutoffDate).run();
    return res.meta?.changes ?? 0;
  };
  const stats = await run(
    `DELETE FROM daily_food_stats WHERE friend_id = ? AND substr(last_updated, 1, 10) < ?`,
  );
  const food = await run(
    `DELETE FROM food_logs WHERE friend_id = ? AND substr(created_at, 1, 10) < ?`,
  );
  const intake = await run(
    `DELETE FROM intake_logs WHERE friend_id = ? AND substr(created_at, 1, 10) < ?`,
  );
  const health = await run(
    `DELETE FROM health_logs WHERE friend_id = ? AND substr(created_at, 1, 10) < ?`,
  );
  return { health, intake, food, stats };
}
