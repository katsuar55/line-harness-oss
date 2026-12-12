-- Migration 081: privacy_consents — ミニアプリの「記録」の利用目的への同意の記録 (GATE-3)
--
-- 目的:
--   ミニアプリの記録 (health_logs / intake_logs / food_logs + 写真 / daily_food_stats) を
--   「本人の見返し・グラフ・月ごとのまとめ」に使うことへの同意を、友だちごとに残す。
--   既に取った記録は消さない。同意した人の分だけを集計・月ごとのまとめに使う。
--
-- 設計:
--   - consent_type は当面 'records_v1' だけ (受け付ける種類・版はアプリ側で固定。未知は 400)。
--   - UNIQUE(friend_id, consent_type): 同じ人の再同意で行を増やさない (upsert で上書き)。
--     版が上がったとき・撤回後の再同意は同じ行の policy_version / consented_at を更新し
--     revoked_at を NULL に戻す。
--   - revoked_at: 撤回の時刻 (NULL = 有効)。撤回の API は今回は作らない (列だけ先に用意)。
--   - 時刻は他テーブルと同じ JST ローカル ISO (タイムゾーン接尾辞なし)。
--   - additive only (CREATE TABLE IF NOT EXISTS のみ = 既存テーブル・既存行に触れない)。
--
-- 有効化の順番:
--   ① 本 migration を適用 → ② コードを deploy (gate PRIVACY_CONSENT_ENABLED 既定 off = 無害)
--   → ③ PRIVACY_CONSENT_ENABLED=true。②より前に③をしない (テーブルが無いと記録の API が 500)。
--
-- 適用方法 (= cwd: apps/worker):
--   npx wrangler d1 execute naturism-line-crm --remote --file ..\..\packages\db\migrations\081_privacy_consents.sql

CREATE TABLE IF NOT EXISTS privacy_consents (
  id             TEXT PRIMARY KEY,
  friend_id      TEXT NOT NULL REFERENCES friends(id) ON DELETE CASCADE,
  consent_type   TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  consented_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  revoked_at     TEXT,
  UNIQUE (friend_id, consent_type)
);

-- 集計の絞り込み (EXISTS ... WHERE friend_id = ? AND consent_type = ?) は UNIQUE の自動 index で足りる。
