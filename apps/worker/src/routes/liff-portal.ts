import { Hono } from 'hono';
import { getShopifyAccessToken } from '../services/shopify-token.js';
import { issueCouponForFriend, WELCOME_VALID_DAYS } from '../services/shopify-coupon-issuer.js';
import { createAIRouterFromEnv } from '../services/ai-router-factory.js';
// read 系 handler 14 本の本体は services/portal-read.ts へ抽出済み (Ultraplan PR-2)。
// /api/liff/portal-bootstrap (routes/liff-portal-bootstrap.ts) が同じ関数群を並列実行する。
import {
  readRank,
  readCoupons,
  readFriendCoupon,
  readWelcomeCoupon,
  readReferralCoupon,
  readLinkCoupon,
  readReferralStats,
  readReferralRanking,
  readAmbassadorStatus,
  readTipToday,
  readProfile,
  readIntakeToday,
  readBadges,
  readLanguage,
} from '../services/portal-read.js';
import { generateAiResponse } from '../services/ai-response.js';
import { isSubscriptionDeliveryOrder, hasActiveSubscriptionContract } from '../services/reorder-guard.js';
import { buildShopContext, buildShopGrid, resolveShopBuyPlan, needsSubscriptionAck } from '../services/shop-buy.js';
import { check } from '../middleware/rate-limit.js';
import {
  countTodayAiAsks,
  jstDateString,
  AI_BURST_MAX,
  AI_BURST_WINDOW_MS,
  AI_DAILY_CAP,
  AI_QUESTION_MAX,
} from '../services/liff-ai-ask.js';
import {
  getFriendById,
  getShopifyOrders,
  getShopifyProducts,
  getShopifyOrderById,
  createIntakeLog,
  getIntakeLogs,
  getIntakeStreak,
  upsertIntakeReminder,
  addIntakeReminder,
  updateIntakeReminder,
  deleteIntakeReminder,
  getIntakeReminders,
  getIntakeReminder,
  createReferralLink,
  getReferralLink,
  getReferralLinkByRefCode,
  createReferralReward,
  createRecommendationResult,
  upsertHealthLog,
  getHealthLogs,
  getHealthTrends,
  getHealthSummary,
  enrollAmbassador,
  getAmbassador,
  submitAmbassadorFeedback,
  getAmbassadorFeedbacks,
  getPendingSurveys,
  getSurveyById,
  submitSurveyResponse,
  setFriendLanguage,
  getTipTranslation,
  insertFoodLog,
  updateFoodLogAnalysis,
  getFoodLogsByFriend,
  getFoodLogById,
  deleteFoodLog,
  getDailyFoodStatsForToday,
  getDailyFoodStatsRange,
  getMonthlyFoodReport,
  getLatestActiveRecommendation,
  markRecommendationStatus,
  jstNow,
} from '@line-crm/db';
import type {
  NutritionDeficit,
  NutritionRecommendation,
  SkuSuggestion,
} from '@line-crm/db';
import { analyzeFriendNutrition } from '../services/nutrition-analyzer.js';
import { generateAndStoreRecommendation } from '../services/nutrition-recommender.js';
import { needsRecordsConsent, CONSENT_REQUIRED_ERROR } from '../services/privacy-consent.js';
import type { Env } from '../index.js';

const liffPortal = new Hono<Env>();

// ─── Validation helpers ───
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_DAYS = 365;
const MAX_NOTE_LENGTH = 500;

function clampDays(days: unknown): number {
  const n = typeof days === 'number' ? days : 30;
  return Math.min(Math.max(1, n), MAX_DAYS);
}

function validateNote(note: unknown): string | undefined {
  if (typeof note !== 'string') return undefined;
  return note.slice(0, MAX_NOTE_LENGTH);
}

/**
 * 「未発行の welcome クーポンを救済してよい友だちか」= **最後に友だちになってから**
 * 券の寿命 (7 日) 以内か。呼び元は `last_refollowed_at ?? created_at` を渡す
 * (再フォローは created_at を保持するので、created_at だけ見ると正当な救済を落とす)。
 *
 * 値は JST の ISO 風文字列だが **タイムゾーン接尾辞を持たない**
 * (schema: `strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')`)。Workers は UTC で動くので
 * そのまま Date.parse すると 9 時間ぶんずれる。接尾辞が無いときは JST とみなして補う。
 *
 * 判定できない値 (null / 壊れた文字列) は **false** に倒す。救済は実クーポン発行 = 実費なので、
 * 「分からないなら出さない」が安全側 (出さない方は次回訪問で回復できるが、出した方は戻せない)。
 */
export function isWithinWelcomeRescueWindow(
  friendFollowedAt: string | null,
  nowMs: number = Date.now(),
): boolean {
  const raw = (friendFollowedAt ?? '').trim();
  if (!raw) return false;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(raw);
  const parsed = Date.parse(hasZone ? raw : `${raw}+09:00`);
  if (!Number.isFinite(parsed)) return false;
  const ageMs = nowMs - parsed;
  // 未来日 (時計ずれ) は「たった今 follow した」とみなす = 正当な救済を落とさない
  if (ageMs < 0) return true;
  return ageMs <= WELCOME_VALID_DAYS * 86_400_000;
}

// ─── Helper: get verified friend from liffUser middleware ───
function getLiffUser(c: { get: (key: string) => unknown }) {
  return c.get('liffUser') as
    | {
        lineUserId: string;
        friendId: string;
        shopifyCustomerId?: string | null;
        /**
         * 最後に友だちになった時刻 (= last_refollowed_at ?? created_at)。
         * JST・タイムゾーン接尾辞なし。救済の窓判定に使う。
         */
        followedAt?: string | null;
      }
    | undefined;
}

/**
 * 記録の書き込み前の同意の確認 (GATE-3)。gate PRIVACY_CONSENT_ENABLED off なら常に null (D1 を読まない)。
 * on かつ未同意なら 409 consent_required の応答を返す (呼び出し側はそれをそのまま返して書き込まない)。
 * 読む API (自分の記録の表示) では呼ばない — 記録は消さず本人には見せ続ける方針。
 */
async function consentRequiredResponse(
  c: { env: Env['Bindings']; json: (body: unknown, status: 409) => Response },
  friendId: string,
): Promise<Response | null> {
  if (!(await needsRecordsConsent(c.env, friendId))) return null;
  return c.json({ success: false, error: CONSENT_REQUIRED_ERROR }, 409);
}

// ═══════════════════════════════════════════════
// 第1段階: ランク・クーポン・再購入（既存データ活用）
// ═══════════════════════════════════════════════

/**
 * POST /api/liff/rank — ランク＋進捗バー＋特典
 * (本体 = services/portal-read.ts readRank。 linked は liffUser.shopifyCustomerId 由来)
 */
liffPortal.post('/api/liff/rank', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const data = await readRank({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('POST /api/liff/rank error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/coupons — 未使用クーポン一覧
 * (本体 = services/portal-read.ts readCoupons)
 */
liffPortal.post('/api/liff/coupons', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const data = await readCoupons({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('POST /api/liff/coupons error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/friend-coupon — LINE友だち限定クーポン (ランク不問の一律 % OFF)。
 * 管理トグルが ON かつコード設定済みのときだけ code/applyUrl を返す。
 * idToken 認証必須 (= LINE 友だちにのみコードを見せる「友だち限定」)。
 * (本体 = services/portal-read.ts readFriendCoupon)
 */
liffPortal.get('/api/liff/friend-coupon', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const data = await readFriendCoupon({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/liff/friend-coupon error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/welcome-coupon — 友だち追加時に発行済みの「あなた専用」welcomeクーポン。
 * 発行済 (line_friend_coupons, status='issued', 未失効) があれば code/値引/残り時間/購入リンクを返す。
 * idToken 認証必須 (= 本人の friendId に紐づくクーポンのみ)。 無ければ coupon:null。
 */
liffPortal.get('/api/liff/welcome-coupon', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // 本体 = services/portal-read.ts readWelcomeCoupon
    const data = await readWelcomeCoupon({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/liff/welcome-coupon error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/referral-coupon — 紹介した側 (referrer) が獲得した「あなた専用」実クーポン群。
 * 紹介先が購入するたびに 1 枚発行される (line_referral_coupons、 成立ごとに増える)。
 * gate off (= 機能未有効化) なら常に空 (= migration 068 未適用でも安全)。
 * idToken 認証必須 (= 本人の friendId に紐づくクーポンのみ)。
 * ※ referred (紹介された側) の ¥500 は welcome クーポン (/api/liff/welcome-coupon) がそれに当たる。
 */
liffPortal.get('/api/liff/referral-coupon', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // 本体 = services/portal-read.ts readReferralCoupon (gate off なら DB 不触の空 +
    // T3 pull 検算の fire-and-forget は waitUntil 経由で従来どおり)
    const data = await readReferralCoupon(
      {
        db: c.env.DB,
        env: c.env,
        waitUntil: (work) => {
          try { c.executionCtx.waitUntil(work); } catch { /* no exec ctx in tests */ }
        },
      },
      user,
    );
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/liff/referral-coupon error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/link-coupon — アカウント連携特典の ¥300 実クーポン (Sprint A-1)。
 * 連携完了時に issueLinkRewardCoupon (route hook) が発行した 1 friend 1 枚を返す。
 * gate off (= 機能未有効化) なら常に空 (= migration 078 未適用でも安全)。
 * idToken 認証必須 (= 本人の friendId に紐づくクーポンのみ)。
 */
liffPortal.get('/api/liff/link-coupon', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // 本体 = services/portal-read.ts readLinkCoupon (gate off なら DB 不触の coupon:null、
    // 表示額は台帳 line_link_coupons.discount_value の実値のまま)
    const data = await readLinkCoupon({ db: c.env.DB, env: c.env }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/liff/link-coupon error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/ask — ポータル内蔵AIチャット (LIFF Q&A)。
 * 実 Workers AI (generateAiResponse) を LIFF から呼び、トークに戻らず質問→回答を完結する。
 * コスト/DoSガード: ① burst (check: 1人 AI_BURST_MAX/分) ② daily cap (conversation_logs 当日数)。
 * idToken 認証必須。質問は conversation_logs に記録され未解決質問ループ(PR2)にも連動する。
 */
liffPortal.post('/api/liff/ask', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);
    if (!c.env.AI) {
      return c.json({ success: true, data: { answer: '申し訳ございません、ただいまAIをご利用いただけません。', layer: 'unavailable' } });
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) return c.json({ success: false, error: '質問を入力してください' }, 400);
    if (question.length > AI_QUESTION_MAX) {
      return c.json({ success: false, error: `質問は${AI_QUESTION_MAX}文字以内でお願いします` }, 400);
    }

    // Guard ①: burst (in-memory・1 friend 単位)
    const burst = check(`liff-ai:${user.friendId}`, AI_BURST_MAX, AI_BURST_WINDOW_MS);
    if (!burst.ok) {
      return c.json({ success: true, data: { answer: '少し時間をおいてからもう一度お試しください🙏', layer: 'rate-limited', retryAfter: burst.retryAfter } });
    }

    // Guard ②: 日次上限 (conversation_logs 当日数・LINE側AIと合算)
    const todayCount = await countTodayAiAsks(c.env.DB, user.friendId, jstDateString(Date.now()));
    if (todayCount >= AI_DAILY_CAP) {
      return c.json({ success: true, data: { answer: '本日のご質問の上限に達しました。詳しいご質問はカスタマーサポート(info@naturism-diet.com / 03-6411-5513)へお気軽にどうぞ。明日また自動応答をご利用いただけます。', layer: 'daily-cap' } });
    }

    const friend = await getFriendById(c.env.DB, user.friendId);
    const friendRecord = (friend ?? {}) as {
      score?: number;
      created_at?: string;
      birth_month?: number | null;
      age_group?: string | null;
      display_name?: string | null;
      line_account_id?: string | null;
    };
    const router = createAIRouterFromEnv(c.env as Parameters<typeof createAIRouterFromEnv>[0]);
    const aiResult = await generateAiResponse(
      router,
      c.env.DB,
      user.friendId,
      friendRecord.score ?? 0,
      friendRecord.created_at ?? '',
      question,
      c.env.AI_SYSTEM_PROMPT || undefined,
      {
        birthMonth: friendRecord.birth_month ?? null,
        ageGroup: friendRecord.age_group ?? null,
        displayName: friendRecord.display_name ?? null,
        lineAccountId: friendRecord.line_account_id ?? null,
      },
    );
    return c.json({ success: true, data: { answer: aiResult.text, layer: aiResult.layer } });
  } catch (err) {
    console.error('POST /api/liff/ask error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/reorder — 再購入用: 直近の注文情報+商品一覧
 */
liffPortal.post('/api/liff/reorder', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const recentOrders = await getShopifyOrders(c.env.DB, { friendId: user.friendId, limit: 3 });
    const products = await getShopifyProducts(c.env.DB, { status: 'active', limit: 10 });
    const storeDomain = c.env.SHOPIFY_STORE_DOMAIN || 'naturism-diet.com';
    // 二重購入ガード (採点②-1): 一覧では拒否せずフラグだけ付ける。
    // UI はこの 2 値の AND で確認ステップを出す (最終判定は create 側の 409 が正)
    const hasActiveContract = await hasActiveSubscriptionContract(c.env.DB, user.friendId);

    // Shop v2 グリッド (2026-08-23)。gate off では 1 度も計算しない (D1 read を増やさない)。
    // 一覧のラベルと購入 URL は同じ buildShopContext から派生させる = 乖離を構造的に防ぐ
    const shopV2On = c.env.LIFF_SHOP_V2_ENABLED === 'true';
    const shopGrid = shopV2On ? buildShopGrid(await buildShopContext(c.env.DB, user.friendId)) : null;

    return c.json({
      success: true,
      data: {
        hasActiveSubscriptionContract: hasActiveContract,
        // gate off では null (クライアントは従来描画のまま)
        shopGrid,
        recentOrders: recentOrders.map((o: Record<string, unknown>) => ({
          id: o.id,
          orderNumber: o.order_number,
          totalPrice: o.total_price,
          lineItems: o.line_items ? JSON.parse(o.line_items as string) : [],
          createdAt: o.created_at,
          fulfillmentStatus: o.fulfillment_status,
          isSubscriptionOrder: isSubscriptionDeliveryOrder(o.tags as string | null | undefined),
        })),
        products: products.map((p: any) => ({
          id: p.id,
          shopifyProductId: p.shopify_product_id,
          title: p.title,
          price: p.price,
          compareAtPrice: p.compare_at_price,
          imageUrl: p.image_url,
          handle: p.handle,
          storeUrl: `https://${storeDomain}/products/${p.handle}`,
        })),
      },
    });
  } catch (err) {
    console.error('POST /api/liff/reorder error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/reorder/create — Draft Order作成（ワンクリック再購入）
 *
 * body: { orderId?: string, items?: Array<{ variantId: string, quantity: number }> }
 *   - orderId: 過去の注文IDから全品目を再注文
 *   - items: 個別商品を指定して再注文
 *
 * Shopify Draft Orders API でチェックアウトURLを生成し返却
 */
/**
 * POST /api/liff/shop/buy — Shop v2 グリッドからの購入 (2026-08-23)。
 *
 * 🚨 なぜサーバを通すのか: cart permalink をクライアントに持たせると
 *   #269 の二重購入ガードが**構造的に到達不能**になる (サーバを 1 回も通らないため)。
 *   ここで判定してから URL を返すことで fail-closed を保つ。
 *
 * Draft Order は作らない = shopify_draft_orders を読みも書きもしないので、
 * #270 の 5 分窓 / reuse セマンティクスには一切触れない。
 *
 * variantId はクライアントから受け取らない — 受け取ると DOM 改変で任意商品の
 * カートを組めてしまう。productId だけを受け、variant はサーバが解決する。
 */
liffPortal.post('/api/liff/shop/buy', async (c) => {
  try {
    // gate off では存在しないことにする (UI を迂回した直 POST を塞ぐ)
    if (c.env.LIFF_SHOP_V2_ENABLED !== 'true') {
      return c.json({ success: false, error: 'Not found' }, 404);
    }
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // burst 対策のみ (Draft Order を作らないので 5 分窓は不要)
    const burst = check(`liff-shop-buy:${user.friendId}`, 10, 60_000);
    if (!burst.ok) {
      return c.json({ success: false, error: '操作が続いています。少し時間をおいてお試しください。' }, 429);
    }

    const { productId, acknowledgeSubscriptionDuplicate } = await c.req.json<{
      productId?: string;
      acknowledgeSubscriptionDuplicate?: unknown;
    }>();
    if (!productId || typeof productId !== 'string') {
      return c.json({ success: false, error: 'productId required' }, 400);
    }

    // 一覧時の値を信用せず**ここで再導出する** (送信直前の再導出)
    const ctx = await buildShopContext(c.env.DB, user.friendId);
    const product = ctx.productIndex.get(productId);
    if (!product) return c.json({ success: false, error: 'Product not found' }, 404);

    // ─── 二重購入ガード (#269 と同じ ack キー・同じ 409 コード) ───
    // 稼働契約があり、その商品が定期便で届いている / または商品を特定できない ("不明") 場合は
    // ack が無い限り止める。ack は boolean true のみ受理 (fail-closed)
    if (acknowledgeSubscriptionDuplicate !== true && needsSubscriptionAck(ctx, productId)) {
      return c.json(
        {
          success: false,
          code: 'subscription_duplicate',
          error: 'この商品は定期便でお届けしている可能性があります。定期便とは別の追加購入になるため、確認が必要です',
        },
        409,
      );
    }

    const plan = resolveShopBuyPlan(ctx, product);
    if (!plan.url) {
      // variant が解決できない商品 = カートを組めない。商品ページへ倒す
      return c.json({ success: false, error: 'この商品はストアのページからお求めください', code: 'no_variant' }, 422);
    }
    return c.json({ success: true, data: { url: plan.url, discounted: plan.discounted } });
  } catch (err) {
    console.error('[liff-portal] shop/buy failed:', err instanceof Error ? err.message : String(err));
    return c.json({ success: false, error: 'ご注文ページを開けませんでした' }, 500);
  }
});

liffPortal.post('/api/liff/reorder/create', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { orderId, items, shippingMethod, deliveryDate, deliveryTime, acknowledgeSubscriptionDuplicate } = await c.req.json<{
      orderId?: string;
      items?: Array<{ variantId: string; quantity: number }>;
      shippingMethod?: string;
      deliveryDate?: string;
      deliveryTime?: string;
      acknowledgeSubscriptionDuplicate?: unknown;
    }>();

    // Rate limit (同一ユーザー 5 分に 1 回) + A案 reuse (2026-08-22 Katsu 承認)。
    // 5 分窓は JS の実時刻 (Date.parse) で判定する。
    // ⚠️ 旧実装は `created_at > datetime('now','-5 minutes')` の**文字列比較**だった:
    //   created_at は jstNow() の 'YYYY-MM-DDTHH:mm:ss.sss+09:00'、比較相手は UTC の
    //   'YYYY-MM-DD HH:MM:SS'。日付が同じなら区切り文字 'T' > ' ' で常に「recent」となり、
    //   実質「UTC 日付が変わる JST 翌朝 9 時すぎまで 1 回」に化けていた (2026-08-22 実機で発覚)。
    const latestDraft = await c.env.DB
      .prepare(
        `SELECT invoice_url, source_order_id, status, created_at FROM shopify_draft_orders
         WHERE friend_id = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(user.friendId)
      .first<{ invoice_url: string | null; source_order_id: string | null; status: string | null; created_at: string }>();
    const latestDraftTs = latestDraft ? Date.parse(latestDraft.created_at) : Number.NaN;
    // parse 不能な行は「recent でない」に倒す — これは burst 対策であり、壊れた 1 行が
    // 以後の注文を永久に塞ぐ方が実害が大きい
    const hasRecentDraft =
      latestDraft != null && Number.isFinite(latestDraftTs) && Date.now() - latestDraftTs < 5 * 60_000;

    // ─── 配送オプション検証 (2026-07-30 再注文シート: 固定語彙のみ受理・自由入力は拒否) ───
    const SHIPPING_METHODS: Record<string, string> = { nekopos: 'ネコポス', takkyubin: '宅配便' };
    const DELIVERY_TIMES = ['午前中', '14〜16時', '16〜18時', '18〜20時', '19〜21時'];

    let shippingLabel: string | null = null;
    if (shippingMethod != null) {
      if (typeof shippingMethod !== 'string' || !SHIPPING_METHODS[shippingMethod]) {
        return c.json({ success: false, error: 'Invalid shippingMethod' }, 400);
      }
      shippingLabel = SHIPPING_METHODS[shippingMethod];
    }

    // ネコポスはポスト投函のため日時指定不可 — クライアントが無効化していてもサーバー側で落とす
    let dateAttr: string | null = null;
    let timeAttr: string | null = null;
    if (shippingMethod !== 'nekopos') {
      if (deliveryDate != null && deliveryDate !== '') {
        if (typeof deliveryDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) {
          return c.json({ success: false, error: 'Invalid deliveryDate' }, 400);
        }
        const requested = new Date(`${deliveryDate}T23:59:59+09:00`).getTime();
        const now = Date.now();
        if (!(requested > now) || requested > now + 61 * 24 * 3600 * 1000) {
          return c.json({ success: false, error: 'お届け希望日は明日〜60日先の範囲で指定してください' }, 400);
        }
        dateAttr = deliveryDate;
      }
      if (deliveryTime != null && deliveryTime !== '') {
        if (typeof deliveryTime !== 'string' || !DELIVERY_TIMES.includes(deliveryTime)) {
          return c.json({ success: false, error: 'Invalid deliveryTime' }, 400);
        }
        timeAttr = deliveryTime;
      }
    }

    // Build line items for draft order
    let lineItems: Array<{ variantId: string; quantity: number }> = [];

    if (orderId) {
      // Reorder from past order
      const order = await getShopifyOrderById(c.env.DB, orderId);
      // 所有権チェック (IDOR 防止): 自分にリンクされた注文のみ再注文可。
      // friend_id=NULL (未リンク注文) も `null !== friendId` で弾く。liff.ts:1144 と同パターン。
      if (!order || order.friend_id !== user.friendId) {
        return c.json({ success: false, error: 'Order not found' }, 404);
      }

      // ─── 二重購入ガード (採点②-1 HIGH, 2026-08-22 Katsu 決定 = 確認ステップ) ───
      // 定期便のお届け分 (subscription-id: タグ) × 稼働契約者は、ack が無い限り 409 で止める。
      // ack はサーバ側 fail-closed: boolean true のみ受理 (UI を迂回した直 POST でも 1 回は止まる)。
      // 解約済み契約者・通常注文の再注文は従来どおり (正当な再注文を殺さない)。
      if (
        isSubscriptionDeliveryOrder(order.tags as string | null | undefined) &&
        acknowledgeSubscriptionDuplicate !== true &&
        (await hasActiveSubscriptionContract(c.env.DB, user.friendId))
      ) {
        return c.json(
          {
            success: false,
            code: 'subscription_duplicate',
            error: 'このご注文は定期便でお届けした分です。定期便とは別の追加購入になるため、確認が必要です',
          },
          409,
        );
      }

      const parsed = order.line_items ? JSON.parse(order.line_items as string) : [];
      lineItems = parsed
        .filter((li: Record<string, unknown>) => li.variant_id)
        .map((li: Record<string, unknown>) => ({
          variantId: `gid://shopify/ProductVariant/${li.variant_id}`,
          quantity: Number(li.quantity) || 1,
        }));
    } else if (items && items.length > 0) {
      lineItems = items.map((item) => ({
        variantId: item.variantId.startsWith('gid://')
          ? item.variantId
          : `gid://shopify/ProductVariant/${item.variantId}`,
        quantity: Math.max(1, Math.min(99, item.quantity)),
      }));
    }

    if (lineItems.length === 0) {
      return c.json({ success: false, error: 'No items to reorder' }, 400);
    }

    // ─── A案 (2026-08-22 Katsu 承認): 5 分以内の再タップが「同一注文」なら 429 の
    // 行き止まりにせず、さきほど作成したご注文ページを開き直す (新しい draft は作らない)。
    // - 二重購入ガード (409) はこの手前で判定済み = reuse でもガードは迂回できない
    // - 別注文・items[] 直指定は従来どおり 429 — 別内容のページを「あなたのご注文です」と
    //   開かせない (誤購入の温床)。invoice_url の無い行も reuse 不可 → 429 に倒す
    // - reuse は status='open' のみ (Codex P2): 完了/キャンセル済み draft の invoice URL は
    //   もう受け付けないページ。現状 status を更新する同期は無い (常に 'open') が、
    //   将来 status 同期が入った瞬間に死んだページを開かせないよう先に塞ぐ
    if (hasRecentDraft) {
      if (orderId && latestDraft!.source_order_id === orderId && latestDraft!.invoice_url && latestDraft!.status === 'open') {
        return c.json({ success: true, data: { invoiceUrl: latestDraft!.invoice_url, reused: true } });
      }
      return c.json(
        { success: false, error: 'ご注文ページの作成は5分に1回までです。しばらくおいてからもう一度お試しください。' },
        429,
      );
    }

    // Get Shopify access token
    const accessToken = await getShopifyAccessToken(c.env.DB, c.env);
    const storeDomain = c.env.SHOPIFY_STORE_DOMAIN;
    if (!storeDomain) {
      return c.json({ success: false, error: 'Shopify not configured' }, 500);
    }

    // Look up customer email from friend's orders + 連携済みなら customer を直付け
    // (purchasingEntity で顧客に紐付けると invoice チェックアウトに住所が事前入力される)
    const recentOrders = await getShopifyOrders(c.env.DB, { friendId: user.friendId, limit: 1 });
    const customerEmail = recentOrders[0]?.email as string | undefined;
    const friendRow = await c.env.DB
      .prepare(`SELECT shopify_customer_id FROM friends WHERE id = ?`)
      .bind(user.friendId)
      .first<{ shopify_customer_id: string | null }>();
    const customerGid = friendRow?.shopify_customer_id
      ? `gid://shopify/Customer/${friendRow.shopify_customer_id}`
      : null;

    // 店舗スタッフが管理画面の注文詳細で読む配送メモ (customAttributes = note_attributes)
    const customAttributes = [
      ...(shippingLabel ? [{ key: '配送方法', value: shippingLabel }] : []),
      ...(dateAttr ? [{ key: '配送希望日', value: dateAttr }] : []),
      ...(timeAttr ? [{ key: '配送希望時間帯', value: timeAttr }] : []),
    ];

    // 2026-07-30: REST draft_orders.json → GraphQL draftOrderCreate へ移行。
    // 他の Shopify 連携 (account-link / rank-discount 等) と同じ GraphQL 2026-04 へ統一
    // (REST Admin API は legacy でアプリ種別によっては拒否される)。
    const draftInput: Record<string, unknown> = {
      lineItems: lineItems.map((li) => ({ variantId: li.variantId, quantity: li.quantity })),
      useCustomerDefaultAddress: true,
      tags: ['liff-reorder'],
      note: ['LIFF再購入', shippingLabel, dateAttr, timeAttr].filter(Boolean).join(' / '),
      ...(customAttributes.length > 0 ? { customAttributes } : {}),
      ...(customerGid
        ? { purchasingEntity: { customerId: customerGid } }
        : customerEmail
          ? { email: customerEmail }
          : {}),
    };

    const draftRes = await fetch(`https://${storeDomain}/admin/api/2026-04/graphql.json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': accessToken,
      },
      body: JSON.stringify({
        query: `mutation liffReorderDraft($input: DraftOrderInput!) {
          draftOrderCreate(input: $input) {
            draftOrder {
              id
              invoiceUrl
              status
              totalPriceSet { shopMoney { amount currencyCode } }
              lineItems(first: 20) { nodes { name quantity } }
            }
            userErrors { field message }
          }
        }`,
        variables: { input: draftInput },
      }),
    });

    if (!draftRes.ok) {
      const errBody = await draftRes.text();
      console.error('Shopify draftOrderCreate HTTP error:', draftRes.status, errBody.slice(0, 500));
      return c.json({ success: false, error: '再注文を作成できませんでした。時間をおいてお試しください' }, 502);
    }

    const draftJson = (await draftRes.json()) as {
      data?: {
        draftOrderCreate?: {
          draftOrder: {
            id: string;
            invoiceUrl: string;
            status: string;
            totalPriceSet?: { shopMoney?: { amount?: string; currencyCode?: string } };
            lineItems?: { nodes?: Array<Record<string, unknown>> };
          } | null;
          userErrors: Array<{ field: string[] | null; message: string }>;
        };
      };
      errors?: Array<{ message: string; extensions?: { code?: string } }>;
    };

    const created = draftJson.data?.draftOrderCreate;
    if (draftJson.errors?.length || !created?.draftOrder) {
      console.error(
        'Shopify draftOrderCreate failed:',
        JSON.stringify({ errors: draftJson.errors ?? [], userErrors: created?.userErrors ?? [] }).slice(0, 500),
      );
      // 権限不足 (write_draft_orders 未付与) は復旧手順が違うため区別して返す
      const denied = (draftJson.errors ?? []).some((e) => e.extensions?.code === 'ACCESS_DENIED');
      return c.json(
        {
          success: false,
          error: denied
            ? '再注文機能の準備中です。お手数ですがストアからご注文ください'
            : '再注文を作成できませんでした。時間をおいてお試しください',
        },
        502,
      );
    }

    const gqlDraft = created.draftOrder;
    const draft = {
      id: gqlDraft.id.replace('gid://shopify/DraftOrder/', ''),
      invoice_url: gqlDraft.invoiceUrl,
      status: String(gqlDraft.status || 'OPEN').toLowerCase(),
      total_price: gqlDraft.totalPriceSet?.shopMoney?.amount ?? '0',
      currency: gqlDraft.totalPriceSet?.shopMoney?.currencyCode ?? 'JPY',
      line_items: gqlDraft.lineItems?.nodes ?? [],
    };

    // Save to D1
    const draftId = crypto.randomUUID();
    await c.env.DB
      .prepare(
        `INSERT INTO shopify_draft_orders
         (id, friend_id, shopify_draft_order_id, invoice_url, status, total_price, currency, line_items, source_order_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        draftId,
        user.friendId,
        String(draft.id),
        draft.invoice_url,
        draft.status,
        Number(draft.total_price) || 0,
        draft.currency || 'JPY',
        JSON.stringify(draft.line_items),
        orderId ?? null,
        jstNow(),
        jstNow(),
      )
      .run();

    return c.json({
      success: true,
      data: {
        draftOrderId: draftId,
        shopifyDraftOrderId: String(draft.id),
        invoiceUrl: draft.invoice_url,
        totalPrice: Number(draft.total_price),
        currency: draft.currency || 'JPY',
      },
    });
  } catch (err) {
    console.error('POST /api/liff/reorder/create error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/fulfillments — 配送状況確認
 */
liffPortal.post('/api/liff/fulfillments', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { results } = await c.env.DB
      .prepare(
        `SELECT sf.*, so.order_number
         FROM shopify_fulfillments sf
         JOIN shopify_orders so ON so.shopify_order_id = sf.shopify_order_id
         WHERE sf.friend_id = ?
         ORDER BY sf.created_at DESC LIMIT 10`,
      )
      .bind(user.friendId)
      .all();

    // 2026-07-30 ゼロクリック配送状況: 発送前 (入金待ち/支払い済み/発送準備中) も
    // 最新注文の financial_status / fulfillment_status からカードに進捗を出せるよう、
    // 未発送でも最新注文 1 件を返す (発送済みなら fulfillments 側の hero が優先される)。
    const latestOrder = await c.env.DB
      .prepare(
        `SELECT order_number, financial_status, fulfillment_status, total_price, line_items, created_at
         FROM shopify_orders WHERE friend_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(user.friendId)
      .first<Record<string, unknown>>();

    return c.json({
      success: true,
      data: {
        fulfillments: (results ?? []).map((f: Record<string, unknown>) => ({
          id: f.id,
          orderNumber: f.order_number,
          trackingNumber: f.tracking_number,
          trackingUrl: f.tracking_url,
          trackingCompany: f.tracking_company,
          status: f.status,
          lineItems: f.line_items ? JSON.parse(f.line_items as string) : [],
          createdAt: f.created_at,
        })),
        latestOrder: latestOrder
          ? {
              orderNumber: latestOrder.order_number,
              financialStatus: latestOrder.financial_status,
              fulfillmentStatus: latestOrder.fulfillment_status,
              totalPrice: latestOrder.total_price,
              lineItems: latestOrder.line_items ? JSON.parse(latestOrder.line_items as string) : [],
              createdAt: latestOrder.created_at,
            }
          : null,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/fulfillments error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// 第3段階: 服用記録 + 体調記録
// ═══════════════════════════════════════════════

/**
 * POST /api/liff/intake — 服用ログ記録 (能動pull型)
 *
 * Phase 1 変更点:
 * - mealType (breakfast/lunch/dinner/snack) を受け取り、同日同 meal_type の重複登録を防止
 * - 新規登録時のみ event_bus に 'intake_log' イベントを発火し、スコアリングルールに繋げる
 * - 重複時は alreadyLogged: true を返し、UI 側で「すでに記録済」を表示
 */
liffPortal.post('/api/liff/intake', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);
    const consentBlock = await consentRequiredResponse(c, user.friendId);
    if (consentBlock) return consentBlock;

    const body = await c.req.json<{
      productName?: string;
      shopifyProductId?: string;
      note?: string;
      mealType?: 'breakfast' | 'lunch' | 'dinner' | 'snack';
    }>();

    // mealType validation (任意フィールドだが、指定されたら厳格にチェック)
    const validMealTypes = ['breakfast', 'lunch', 'dinner', 'snack'] as const;
    const mealType = body.mealType && validMealTypes.includes(body.mealType) ? body.mealType : undefined;

    const result = await createIntakeLog(c.env.DB, {
      friendId: user.friendId,
      productName: body.productName,
      shopifyProductId: body.shopifyProductId,
      note: validateNote(body.note),
      mealType,
    });

    // 新規記録時のみ event_bus でスコアリング発火 (重複時は発火しない = ポイント二重加算防止)
    if (!result.alreadyLogged) {
      const { fireEvent } = await import('../services/event-bus.js');
      const { buildEmailDispatchConfig } = await import('../services/email-dispatch-config.js');
      const fireP = fireEvent(
        c.env.DB,
        'intake_log',
        {
          friendId: user.friendId,
          eventData: { mealType: mealType ?? null, streakCount: result.streak_count },
        },
        undefined,
        undefined,
        buildEmailDispatchConfig(c.env),
      ).catch(() => undefined);
      // executionCtx は本番では存在するが、テスト環境では getter が throw する仕様。
      try {
        c.executionCtx.waitUntil(fireP);
      } catch {
        // テスト環境: fire-and-forget (Promise は async に解決される)
      }
    }

    return c.json({
      success: true,
      data: {
        id: result.id,
        streakCount: result.streak_count,
        loggedAt: result.logged_at,
        mealType: result.meal_type,
        alreadyLogged: result.alreadyLogged,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/intake error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/badges — Phase 2: 自分の獲得バッジ + 全バッジ + レベル
 *
 * Response:
 *   data.allBadges       全 active バッジ定義
 *   data.earnedBadges    自分の獲得バッジ (badge_code 配列)
 *   data.level           現在レベル (Math.floor(score / 100) + 1)
 *   data.score           現在スコア
 *   data.pointsToNext    次のレベルまでのポイント
 */
liffPortal.get('/api/liff/badges', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // 本体 = services/portal-read.ts readBadges
    const data = await readBadges({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/liff/badges error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/intake/today — 今日の各 meal_type 記録状況
 *
 * 能動pull UI 用に、朝/昼/夜/おやつの記録済み状態を一括取得。
 * LIFF Top 画面の「今日の服用」カードでこの API を叩いて○/●判定する。
 */
liffPortal.get('/api/liff/intake/today', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // 本体 = services/portal-read.ts readIntakeToday
    const data = await readIntakeToday({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/liff/intake/today error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/intake/streak — streak情報+履歴
 */
liffPortal.post('/api/liff/intake/streak', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { days } = await c.req.json<{ days?: number }>();
    const safeDays = clampDays(days);

    const streak = await getIntakeStreak(c.env.DB, user.friendId);
    const logs = await getIntakeLogs(c.env.DB, user.friendId, safeDays);

    return c.json({
      success: true,
      data: {
        ...streak,
        recentLogs: logs.map((l) => ({
          id: l.id,
          productName: l.product_name,
          streakCount: l.streak_count,
          loggedAt: l.logged_at,
        })),
      },
    });
  } catch (err) {
    console.error('POST /api/liff/intake/streak error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/intake/reminder — リマインダー設定
 */
liffPortal.post('/api/liff/intake/reminder', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { reminderTime, timezone, isActive } =
      await c.req.json<{
        reminderTime?: string;
        timezone?: string;
        isActive?: boolean;
      }>();

    // Validate reminderTime format (HH:MM)
    if (reminderTime && !TIME_RE.test(reminderTime)) {
      return c.json({ success: false, error: 'Invalid reminderTime format. Use HH:MM (00:00-23:59)' }, 400);
    }

    const result = await upsertIntakeReminder(c.env.DB, {
      friendId: user.friendId,
      reminderTime,
      timezone,
      isActive,
    });

    return c.json({
      success: true,
      data: {
        reminderTime: result.reminder_time,
        isActive: Boolean(result.is_active),
      },
    });
  } catch (err) {
    console.error('POST /api/liff/intake/reminder error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/intake/reminder — リマインダー設定取得
 */
liffPortal.get('/api/liff/intake/reminder', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const reminder = await getIntakeReminder(c.env.DB, user.friendId);

    return c.json({
      success: true,
      data: reminder
        ? { reminderTime: reminder.reminder_time, isActive: Boolean(reminder.is_active) }
        : null,
    });
  } catch (err) {
    console.error('GET /api/liff/intake/reminder error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ── 複数リマインダー管理API ──

/**
 * GET /api/liff/intake/reminders — 全リマインダー一覧取得
 */
liffPortal.get('/api/liff/intake/reminders', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const reminders = await getIntakeReminders(c.env.DB, user.friendId);
    return c.json({
      success: true,
      data: reminders.map((r) => ({
        id: r.id,
        label: r.label,
        reminderTime: r.reminder_time,
        isActive: Boolean(r.is_active),
      })),
    });
  } catch (err) {
    console.error('GET /api/liff/intake/reminders error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/intake/reminders/add — リマインダー追加（最大5件）
 */
liffPortal.post('/api/liff/intake/reminders/add', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { label, reminderTime } = await c.req.json<{ label?: string; reminderTime?: string }>();

    if (reminderTime && !TIME_RE.test(reminderTime)) {
      return c.json({ success: false, error: 'Invalid time format. Use HH:MM' }, 400);
    }

    const result = await addIntakeReminder(c.env.DB, {
      friendId: user.friendId,
      label,
      reminderTime,
    });

    return c.json({
      success: true,
      data: { id: result.id, label: result.label, reminderTime: result.reminder_time, isActive: Boolean(result.is_active) },
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'MAX_REMINDERS_REACHED') {
      return c.json({ success: false, error: 'リマインダーは最大5件までです' }, 400);
    }
    console.error('POST /api/liff/intake/reminders/add error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * PUT /api/liff/intake/reminders/:id — リマインダー更新
 */
liffPortal.put('/api/liff/intake/reminders/:id', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const reminderId = c.req.param('id');
    const { label, reminderTime, isActive } = await c.req.json<{ label?: string; reminderTime?: string; isActive?: boolean }>();

    if (reminderTime && !TIME_RE.test(reminderTime)) {
      return c.json({ success: false, error: 'Invalid time format. Use HH:MM' }, 400);
    }

    const result = await updateIntakeReminder(c.env.DB, {
      id: reminderId,
      friendId: user.friendId,
      label,
      reminderTime,
      isActive,
    });

    return c.json({
      success: true,
      data: { id: result.id, label: result.label, reminderTime: result.reminder_time, isActive: Boolean(result.is_active) },
    });
  } catch (err) {
    console.error('PUT /api/liff/intake/reminders/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * DELETE /api/liff/intake/reminders/:id — リマインダー削除
 */
liffPortal.delete('/api/liff/intake/reminders/:id', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const reminderId = c.req.param('id');
    await deleteIntakeReminder(c.env.DB, reminderId, user.friendId);
    return c.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/liff/intake/reminders/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// 体調記録
// ═══════════════════════════════════════════════

/**
 * POST /api/liff/health/log — 体調記録
 */
liffPortal.post('/api/liff/health/log', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);
    const consentBlock = await consentRequiredResponse(c, user.friendId);
    if (consentBlock) return consentBlock;

    const { logDate, weight, condition, skinCondition, meals, sleepHours, note, bowelForm, bowelCount, mood } =
      await c.req.json<{
        logDate?: string;
        weight?: number;
        condition?: string;
        skinCondition?: string;
        meals?: Record<string, string>;
        sleepHours?: number;
        note?: string;
        bowelForm?: string;
        bowelCount?: number;
        mood?: string;
      }>();

    // Validate logDate format
    const today = jstNow().slice(0, 10);
    let safeLogDate = today;
    if (logDate) {
      if (!DATE_RE.test(logDate)) {
        return c.json({ success: false, error: 'Invalid logDate format. Use YYYY-MM-DD' }, 400);
      }
      // Only allow dates within last 7 days to today
      const logDateMs = new Date(logDate + 'T00:00:00+09:00').getTime();
      const todayMs = new Date(today + 'T00:00:00+09:00').getTime();
      const sevenDaysAgo = todayMs - 7 * 86400000;
      if (logDateMs > todayMs || logDateMs < sevenDaysAgo) {
        return c.json({ success: false, error: 'logDate must be within the last 7 days' }, 400);
      }
      safeLogDate = logDate;
    }

    // Validate new fields
    const validBowelForms = ['hard', 'normal', 'soft'];
    const validMoods = ['great', 'good', 'normal', 'bad', 'terrible'];
    const safeBowelForm = bowelForm && validBowelForms.includes(bowelForm) ? bowelForm : undefined;
    const safeBowelCount = typeof bowelCount === 'number' && bowelCount >= 0 && bowelCount <= 10 ? bowelCount : undefined;
    const safeMood = mood && validMoods.includes(mood) ? mood : undefined;

    const result = await upsertHealthLog(c.env.DB, {
      friendId: user.friendId,
      logDate: safeLogDate,
      weight,
      condition,
      skinCondition,
      meals,
      sleepHours,
      note: validateNote(note),
      bowelForm: safeBowelForm,
      bowelCount: safeBowelCount,
      mood: safeMood,
    });

    return c.json({ success: true, data: result });
  } catch (err) {
    console.error('POST /api/liff/health/log error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/health/logs — 期間指定で記録一覧
 */
liffPortal.post('/api/liff/health/logs', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { days } = await c.req.json<{ days?: number }>();
    const safeDays = clampDays(days);

    const logs = await getHealthLogs(c.env.DB, user.friendId, safeDays);

    return c.json({
      success: true,
      data: {
        logs: logs.map((l) => ({
          ...l,
          meals: l.meals ? JSON.parse(l.meals) : null,
        })),
      },
    });
  } catch (err) {
    console.error('POST /api/liff/health/logs error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/health/trends — グラフ用推移データ
 */
liffPortal.post('/api/liff/health/trends', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { days } = await c.req.json<{ days?: number }>();
    const safeDays = clampDays(days);

    const trends = await getHealthTrends(c.env.DB, user.friendId, safeDays);

    return c.json({ success: true, data: { trends } });
  } catch (err) {
    console.error('POST /api/liff/health/trends error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/health/summary — 直近7日サマリー
 */
liffPortal.post('/api/liff/health/summary', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const summary = await getHealthSummary(c.env.DB, user.friendId);

    return c.json({ success: true, data: summary });
  } catch (err) {
    console.error('POST /api/liff/health/summary error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// 診断クイズ
// ═══════════════════════════════════════════════

/**
 * POST /api/liff/quiz/submit — 診断クイズ結果保存
 */
liffPortal.post('/api/liff/quiz/submit', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { answers } =
      await c.req.json<{ answers: Record<string, string | string[]> }>();

    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      return c.json({ success: false, error: 'answers is required' }, 400);
    }

    // Validate answer keys count (max 20 to prevent abuse)
    if (Object.keys(answers).length > 20) {
      return c.json({ success: false, error: 'Too many answer keys' }, 400);
    }

    // 値の形を検証: 文字列 (単一選択) or 文字列配列 (Q2 料理ランキング、最大5件)
    for (const value of Object.values(answers)) {
      const isValidString = typeof value === 'string' && value.length <= 100;
      const isValidArray =
        Array.isArray(value) &&
        value.length <= 5 &&
        value.every((v) => typeof v === 'string' && v.length <= 50);
      if (!isValidString && !isValidArray) {
        return c.json({ success: false, error: 'Invalid answer value' }, 400);
      }
    }

    const { scoreQuiz, NATURISM_QUIZ_CONFIG } = await import('../services/quiz-engine.js');
    const result = scoreQuiz(NATURISM_QUIZ_CONFIG, answers);

    await createRecommendationResult(c.env.DB, {
      friendId: user.friendId,
      quizAnswers: answers,
      recommendedProduct: result.recommendedProduct,
      scoreBreakdown: result.scores,
    });

    return c.json({
      success: true,
      data: {
        recommendedProduct: result.recommendedProduct,
        reason: result.reason,
        scores: result.scores,
        productInfo: result.productInfo,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/quiz/submit error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// 友だち紹介
// ═══════════════════════════════════════════════

/**
 * POST /api/liff/referral/generate — 紹介リンク生成
 */
liffPortal.post('/api/liff/referral/generate', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const existing = await getReferralLink(c.env.DB, user.friendId);
    if (existing) {
      const workerUrl = c.env.WORKER_URL || new URL(c.req.url).origin;
      return c.json({
        success: true,
        data: {
          refCode: existing.ref_code,
          url: `${workerUrl}/r/${existing.ref_code}`,
          isNew: false,
        },
      });
    }

    // Generate unique 8-char hex code (32 bits entropy)
    const refCode = `ref-${Array.from(crypto.getRandomValues(new Uint8Array(4)))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')}`;

    const link = await createReferralLink(c.env.DB, {
      friendId: user.friendId,
      refCode,
    });

    const workerUrl = c.env.WORKER_URL || new URL(c.req.url).origin;

    return c.json({
      success: true,
      data: {
        refCode: link.ref_code,
        url: `${workerUrl}/r/${link.ref_code}`,
        isNew: true,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/referral/generate error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/referral/stats — 紹介実績
 */
liffPortal.post('/api/liff/referral/stats', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // 本体 = services/portal-read.ts readReferralStats
    const data = await readReferralStats({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('POST /api/liff/referral/stats error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/referral/claim — 紹介成立処理
 *
 * LIFF起動時に ?ref=xxx パラメータがあれば呼び出される。
 * - 紹介リンク(refCode)から紹介者(referrer)を特定
 * - 自分自身を紹介できない
 * - 同じペアの重複記録を防止
 * - referral_rewards に記録
 */
liffPortal.post('/api/liff/referral/claim', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { refCode } = await c.req.json<{ refCode: string }>();
    if (!refCode || typeof refCode !== 'string') {
      return c.json({ success: false, error: 'refCode is required' }, 400);
    }

    // 紹介リンクを取得
    const link = await getReferralLinkByRefCode(c.env.DB, refCode);
    if (!link) {
      return c.json({ success: false, error: 'Invalid or inactive referral code' }, 400);
    }

    // 自己紹介防止
    if (link.friend_id === user.friendId) {
      return c.json({ success: false, error: 'Cannot refer yourself' }, 400);
    }

    // 重複チェック: この referred は既に「いずれかの referrer」から成立済か (= 1 referred に 1 referrer、 先着勝ち)。
    //   referrer 単位でなく referred 単位で弾く理由: 複数 referrer の link を claim できると、
    //   referred の 1 回の購入で全 referrer に ¥500 が出る「報酬増幅」を招くため (review HIGH)。
    const existing = await c.env.DB
      .prepare('SELECT id FROM referral_rewards WHERE referred_friend_id = ? LIMIT 1')
      .bind(user.friendId)
      .first<{ id: string }>();

    // 未発行の救済 (Codex P1/P2, 2026-08-24): 削除した格上げ機構は「welcome 行が無ければ直接
    //   発行する」救済も兼ねていた。招待文は被紹介者に ¥500 を約束するので、次の 2 ケースで
    //   「約束したのに 1 枚も届かない」が起きないよう救済だけ残す:
    //     ① claim が follow ハンドラの発行より先に走った (friends 行は発行の前に作られる)
    //     ② follow 時の Shopify 発行が失敗して null で終わった (本番実績 0 件だが経路は存在する)
    //
    //   🚨 **重複チェックより手前**に置くこと (Codex P2): 台帳への pending 記録が先に成功して
    //   救済だけ失敗すると、以降の claim は必ず alreadyClaimed で早期 return するため、
    //   救済を成立記録の後ろに置くと **1 度きりのチャンス**になる。一過性の Shopify 障害で
    //   永久にクーポンが届かなくなるので、再訪のたびに試せる位置に置く。
    //   issueCouponForFriend は既発行 row があればそれを返すので**呼ぶだけで冪等**。
    //   額は既定 (¥500) のまま = 紹介経由だけ優遇しない (2026-08-24 の方針)。
    //   push は送らない (welcome flow 側の通知に任せる = 2 連 push を作らない)。
    //
    //   ⚠️ 既知の受容リスク (Codex P2-2): follow ハンドラの発行と真に同時に走ると、
    //   issueCouponForFriend は Shopify 作成の**後**に UNIQUE で衝突するため、負けた側の
    //   Shopify 割引コードが台帳に載らないまま残る。コードは 31^8 の乱数で誰にも知られず
    //   7 日で失効するため実害は無いと判断し、follow の hot path を触る予約方式は採らない。
    //
    //   🚨 gate の内側に置くこと (採点ループ 2026-08-24): 削除前の格上げ機構は冒頭に
    //   `REFERRAL_REWARD_ENABLED !== 'true' → gated_off` を持っており、**実費 (Shopify の実クーポン
    //   発行) は gate の内側**にあった。ここを gate 非連動にすると、welcome 台帳を持たない
    //   友だち (本番 6,616 人中 約 6,580 人 = DMM から取り込んだ既存友だち) が紹介リンクを
    //   開くだけで ¥500 の実クーポンを取得できてしまい、意図しない一括配布になる。
    //   紹介リンクは誰でも生成でき SNS にも貼れるため、露出は友だち数がそのまま上限になる。
    //   🚨 救済の窓は「友だち追加から welcome 券の寿命 (7 日) 以内」に限る
    //   (Katsu 決定 2026-08-24)。救済の目的は**follow のときに出るはずだった券の回復**であり、
    //   7 日を過ぎた券はどのみち期限切れなので復活させる意味が無い。
    //   窓が無いと、welcome の自動発行が始まった 2026-05-24 より前から友だちだった人
    //   (本番 約 6,580 人 = DMM から引き継いだ既存友だち) が、誰かの紹介リンクを開くだけで
    //   ¥500 の実クーポンを取得できる。紹介リンクは誰でも生成でき SNS にも貼れるため、
    //   「休眠友だちへの一括配布」が我々の意図しないタイミングで始まってしまう。
    const referralRewardOn = c.env.REFERRAL_REWARD_ENABLED === 'true';
    const withinRescueWindow = isWithinWelcomeRescueWindow(user.followedAt ?? null);
    if (referralRewardOn && withinRescueWindow) {
      const rescueWork = issueCouponForFriend(c.env.DB, c.env, {
        friendId: user.friendId,
        validDays: WELCOME_VALID_DAYS,
      }).catch((err) => {
        console.error('[liff-portal] welcome coupon rescue failed:', err instanceof Error ? err.name : 'unknown');
        return null;
      });
      try { c.executionCtx.waitUntil(rescueWork); } catch { /* no exec ctx in tests */ }
    }

    // 被紹介者の手元にある welcome クーポンの実額 (台帳が唯一の正)。
    //   クライアントのトーストがこの値を使う — 定数を直書きすると ¥300 券の保有者に嘘をつく。
    //   救済は waitUntil の非同期なので、この時点で null (= まだ無い) こともある。
    //   line_friend_coupons は friend_id が UNIQUE (1 friend 1 枚) なので、この 1 行が welcome。
    //   紹介 (line_referral_coupons) / 連携 (line_link_coupons) は**別テーブル**で混ざらない。
    const welcomeRow = await c.env.DB
      .prepare(
        `SELECT discount_value FROM line_friend_coupons
          WHERE friend_id = ? AND status = 'issued'
          LIMIT 1`,
      )
      .bind(user.friendId)
      .first<{ discount_value: number | null }>()
      .catch(() => null);
    const welcomeDiscountValue =
      welcomeRow && Number.isFinite(Number(welcomeRow.discount_value)) && Number(welcomeRow.discount_value) > 0
        ? Number(welcomeRow.discount_value)
        : null;

    // 「まもなく届く」と言ってよいのは、実際に発行を走らせたときだけ (Codex P1, 2026-08-24)。
    //   gate off で救済を skip した場合に「お届けします」と言うと、何も予定されていないのに
    //   約束したことになる (しかも claim 成功で ref は URL から消えるため再試行もできない)。
    const couponPending = welcomeDiscountValue === null && referralRewardOn && withinRescueWindow;

    if (existing) {
      return c.json({
        success: true,
        data: { alreadyClaimed: true, rewardId: existing.id, welcomeDiscountValue, couponPending },
      });
    }

    // 紹介成立記録 (status='pending')。
    //   referred (紹介された側) の ¥500 は「友だち追加 welcome クーポン」(follow 時に既発行) が
    //   そのまま該当するため、ここでは新規クーポンを発行しない (= referred は ¥500 一枚)。
    //   2026-08-24: welcome を ¥500 へ戻したので、かつての「紹介経由だけ ¥300→¥500 に格上げ」
    //   (welcome-upgrade.ts) は不要になり削除した。claim の副作用は台帳への pending 記録のみ。
    //   referrer 報酬は referred がその welcome クーポンを「利用して購入」した時に、 orders webhook の
    //   coupon-redemption 経路 (processReferralRewardOnPurchase) が発行する。
    const reward = await createReferralReward(c.env.DB, {
      referrerFriendId: link.friend_id,
      referredFriendId: user.friendId,
    });

    return c.json({
      success: true,
      data: {
        alreadyClaimed: false,
        rewardId: reward.id,
        status: reward.status,
        welcomeDiscountValue,
        couponPending,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/referral/claim error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// アンバサダー
// ═══════════════════════════════════════════════

/**
 * POST /api/liff/ambassador/enroll — アンバサダー登録
 */
liffPortal.post('/api/liff/ambassador/enroll', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const { preferences } =
      await c.req.json<{
        preferences?: { survey_ok?: boolean; product_test_ok?: boolean; sns_share_ok?: boolean };
      }>();

    const result = await enrollAmbassador(c.env.DB, user.friendId, preferences);

    return c.json({ success: true, data: result });
  } catch (err) {
    console.error('POST /api/liff/ambassador/enroll error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/ambassador/status — アンバサダーステータス
 */
liffPortal.post('/api/liff/ambassador/status', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // 本体 = services/portal-read.ts readAmbassadorStatus (未登録なら data:null)
    const data = await readAmbassadorStatus({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('POST /api/liff/ambassador/status error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/ambassador/feedback — フィードバック送信
 */
liffPortal.post('/api/liff/ambassador/feedback', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const ambassador = await getAmbassador(c.env.DB, user.friendId);
    if (!ambassador || ambassador.status !== 'active') {
      return c.json({ success: false, error: 'Not an active ambassador' }, 403);
    }

    const body = await c.req.json<{
      type?: string;
      category?: string;
      content: string;
      rating?: number;
    }>();

    if (!body.content || body.content.trim().length === 0) {
      return c.json({ success: false, error: 'Content is required' }, 400);
    }
    if (body.content.length > 2000) {
      return c.json({ success: false, error: 'Content too long (max 2000 chars)' }, 400);
    }
    if (body.rating !== undefined && (body.rating < 1 || body.rating > 5)) {
      return c.json({ success: false, error: 'Rating must be 1-5' }, 400);
    }

    const validTypes = ['feedback', 'survey', 'product_review'];
    const validCategories = ['general', 'product', 'service', 'suggestion', 'other'];
    if (body.type && !validTypes.includes(body.type)) {
      return c.json({ success: false, error: 'Invalid type' }, 400);
    }
    if (body.category && !validCategories.includes(body.category)) {
      return c.json({ success: false, error: 'Invalid category' }, 400);
    }

    const result = await submitAmbassadorFeedback(c.env.DB, ambassador.id, user.friendId, {
      type: body.type,
      category: body.category,
      content: body.content.trim(),
      rating: body.rating,
    });

    return c.json({ success: true, data: result });
  } catch (err) {
    console.error('POST /api/liff/ambassador/feedback error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/ambassador/feedbacks — フィードバック履歴取得
 */
liffPortal.post('/api/liff/ambassador/feedbacks', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const ambassador = await getAmbassador(c.env.DB, user.friendId);
    if (!ambassador) {
      return c.json({ success: true, data: [] });
    }

    const feedbacks = await getAmbassadorFeedbacks(c.env.DB, ambassador.id);
    return c.json({ success: true, data: feedbacks });
  } catch (err) {
    console.error('POST /api/liff/ambassador/feedbacks error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// アンバサダー: アンケート回答
// ═══════════════════════════════════════════════

/**
 * POST /api/liff/ambassador/surveys — 未回答アンケート一覧取得
 */
liffPortal.post('/api/liff/ambassador/surveys', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const ambassador = await getAmbassador(c.env.DB, user.friendId);
    if (!ambassador || ambassador.status !== 'active') {
      return c.json({ success: true, data: [] });
    }

    const surveys = await getPendingSurveys(c.env.DB, ambassador.id);
    return c.json({
      success: true,
      data: surveys.map((s) => ({
        ...s,
        questions: JSON.parse(s.questions),
      })),
    });
  } catch (err) {
    console.error('POST /api/liff/ambassador/surveys error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/ambassador/survey/respond — アンケート回答送信
 */
liffPortal.post('/api/liff/ambassador/survey/respond', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const ambassador = await getAmbassador(c.env.DB, user.friendId);
    if (!ambassador || ambassador.status !== 'active') {
      return c.json({ success: false, error: 'Not an active ambassador' }, 403);
    }

    const body = await c.req.json<{ surveyId: string; answers: Record<string, unknown> }>();

    if (!body.surveyId || typeof body.surveyId !== 'string') {
      return c.json({ success: false, error: 'surveyId is required' }, 400);
    }
    if (!body.answers || typeof body.answers !== 'object') {
      return c.json({ success: false, error: 'answers is required as object' }, 400);
    }

    // Verify survey exists and is active
    const survey = await getSurveyById(c.env.DB, body.surveyId);
    if (!survey || survey.status !== 'active') {
      return c.json({ success: false, error: 'Survey not found or closed' }, 404);
    }

    const result = await submitSurveyResponse(
      c.env.DB,
      body.surveyId,
      ambassador.id,
      user.friendId,
      body.answers,
    );

    return c.json({ success: true, data: result });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '';
    if (errMsg.includes('UNIQUE constraint')) {
      return c.json({ success: false, error: 'Already responded to this survey' }, 409);
    }
    console.error('POST /api/liff/ambassador/survey/respond error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// 日替わりTips
// ═══════════════════════════════════════════════

/**
 * GET /api/liff/tips/today — 今日のTip（認証不要）
 */
liffPortal.get('/api/liff/tips/today', async (c) => {
  try {
    // 本体 = services/portal-read.ts readTipToday (公開 endpoint なので liffUser 不要)
    const tip = await readTipToday({ db: c.env.DB });

    if (!tip) {
      return c.json({
        success: true,
        data: null,
        message: '今日のTipはまだ登録されていません',
      });
    }

    return c.json({ success: true, data: tip });
  } catch (err) {
    console.error('GET /api/liff/tips/today error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// 多言語 (i18n)
// ═══════════════════════════════════════════════

/**
 * POST /api/liff/language — 言語設定取得
 */
liffPortal.post('/api/liff/language', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);
    // 本体 = services/portal-read.ts readLanguage
    const data = await readLanguage({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('POST /api/liff/language error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * PUT /api/liff/language — 言語設定変更
 */
liffPortal.put('/api/liff/language', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);
    const body = await c.req.json<{ lang: string }>();
    const validLangs = ['ja', 'en', 'ko', 'zh', 'th'];
    if (!body.lang || !validLangs.includes(body.lang)) {
      return c.json({ success: false, error: `lang must be one of: ${validLangs.join(', ')}` }, 400);
    }
    await setFriendLanguage(c.env.DB, user.friendId, body.lang);
    return c.json({ success: true, data: { lang: body.lang } });
  } catch (err) {
    console.error('PUT /api/liff/language error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/translate — AI翻訳 (on-demand)
 */
liffPortal.post('/api/liff/translate', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const body = await c.req.json<{ text: string; targetLang: string }>();
    if (!body.text || body.text.length > 2000) {
      return c.json({ success: false, error: 'text required (max 2000 chars)' }, 400);
    }
    const validLangs = ['ja', 'en', 'ko', 'zh', 'th'];
    if (!body.targetLang || !validLangs.includes(body.targetLang)) {
      return c.json({ success: false, error: 'Invalid targetLang' }, 400);
    }

    // Use AI translation service (Phase 5β-prep: AIRouter 経由)
    const [{ translateText }, { createAIRouterFromEnv }] = await Promise.all([
      import('../services/translate.js'),
      import('../services/ai-router-factory.js'),
    ]);
    const router = createAIRouterFromEnv(c.env);
    const translated = await translateText(
      c.env.DB,
      router,
      body.text,
      'ja',
      body.targetLang,
      'LINE CRM health supplement context',
    );

    return c.json({ success: true, data: { text: translated } });
  } catch (err) {
    console.error('POST /api/liff/translate error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ── 紹介ランキング ──

/**
 * GET /api/liff/referral/ranking — 紹介ランキング (display_name はマスク済み)。
 * 本体 = services/portal-read.ts readReferralRanking (SQL の実カラム名はそちらの静的ガードが固定)。
 */
liffPortal.get('/api/liff/referral/ranking', async (c) => {
  try {
    const limit = Math.min(Math.max(1, Number(c.req.query('limit')) || 10), 50);

    const data = await readReferralRanking({ db: c.env.DB }, limit);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/liff/referral/ranking error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ── プロフィール更新（gender/birthday） ──

const VALID_GENDERS = ['male', 'female', 'other', 'unspecified'];

liffPortal.put('/api/liff/profile', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const body = await c.req.json<{ gender?: string; birthday?: string }>();
    const updates: string[] = [];
    const values: (string | null)[] = [];

    if (body.gender !== undefined) {
      if (!VALID_GENDERS.includes(body.gender)) {
        return c.json({ success: false, error: `gender must be one of: ${VALID_GENDERS.join(', ')}` }, 400);
      }
      updates.push('gender = ?');
      values.push(body.gender);
    }

    if (body.birthday !== undefined) {
      if (body.birthday && !/^\d{4}-\d{2}-\d{2}$/.test(body.birthday)) {
        return c.json({ success: false, error: 'birthday must be YYYY-MM-DD format' }, 400);
      }
      updates.push('birthday = ?');
      values.push(body.birthday || null);
    }

    if (updates.length === 0) {
      return c.json({ success: false, error: 'No fields to update' }, 400);
    }

    const { jstNow: jst } = await import('@line-crm/db');
    updates.push('updated_at = ?');
    values.push(jst());
    values.push(user.friendId);

    await c.env.DB
      .prepare(`UPDATE friends SET ${updates.join(', ')} WHERE id = ?`)
      .bind(...values)
      .run();

    return c.json({ success: true, message: 'Profile updated' });
  } catch (err) {
    console.error('PUT /api/liff/profile error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

liffPortal.get('/api/liff/profile', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    // 本体 = services/portal-read.ts readProfile (行なしは {} — 既存挙動のまま)
    const data = await readProfile({ db: c.env.DB }, user);
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/liff/profile error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── Notification Preferences ───

/**
 * GET /api/liff/notification-prefs — 通知設定取得
 */
liffPortal.get('/api/liff/notification-prefs', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const prefs = await c.env.DB
      .prepare('SELECT restock_alert, delivery_complete, order_confirm, campaign_message, reorder_reminder FROM friend_notification_preferences WHERE friend_id = ?')
      .bind(user.friendId)
      .first<{ restock_alert: number; delivery_complete: number; order_confirm: number; campaign_message: number; reorder_reminder: number }>();

    // Default all on if no record
    return c.json({
      success: true,
      data: prefs || { restock_alert: 1, delivery_complete: 1, order_confirm: 1, campaign_message: 1, reorder_reminder: 1 },
    });
  } catch (err) {
    console.error('GET /api/liff/notification-prefs error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * PUT /api/liff/notification-prefs — 通知設定変更
 */
liffPortal.put('/api/liff/notification-prefs', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const body = await c.req.json<Record<string, unknown>>();
    const allowed = ['restock_alert', 'delivery_complete', 'order_confirm', 'campaign_message', 'reorder_reminder'];
    const now = new Date().toISOString();

    // Check existing
    const existing = await c.env.DB
      .prepare('SELECT id FROM friend_notification_preferences WHERE friend_id = ?')
      .bind(user.friendId)
      .first<{ id: string }>();

    if (existing) {
      const updates: string[] = [];
      const values: (string | number)[] = [];
      for (const key of allowed) {
        if (key in body) {
          updates.push(`${key} = ?`);
          values.push(body[key] ? 1 : 0);
        }
      }
      if (updates.length > 0) {
        updates.push('updated_at = ?');
        values.push(now, existing.id);
        await c.env.DB.prepare(`UPDATE friend_notification_preferences SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run();
      }
    } else {
      const id = crypto.randomUUID();
      await c.env.DB.prepare(
        `INSERT INTO friend_notification_preferences (id, friend_id, restock_alert, delivery_complete, order_confirm, campaign_message, reorder_reminder, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        id, user.friendId,
        body.restock_alert !== undefined ? (body.restock_alert ? 1 : 0) : 1,
        body.delivery_complete !== undefined ? (body.delivery_complete ? 1 : 0) : 1,
        body.order_confirm !== undefined ? (body.order_confirm ? 1 : 0) : 1,
        body.campaign_message !== undefined ? (body.campaign_message ? 1 : 0) : 1,
        body.reorder_reminder !== undefined ? (body.reorder_reminder ? 1 : 0) : 1,
        now, now,
      ).run();
    }

    return c.json({ success: true, message: 'Preferences updated' });
  } catch (err) {
    console.error('PUT /api/liff/notification-prefs error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── Subscription Reminders ───

/**
 * GET /api/liff/subscriptions — 定期購買リマインダー一覧
 */
liffPortal.get('/api/liff/subscriptions', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const subs = await c.env.DB
      .prepare(
        `SELECT id, product_title, interval_days, next_reminder_at, last_sent_at,
                is_active, created_at, shopify_product_id, interval_source, sample_size
         FROM subscription_reminders
         WHERE friend_id = ?
         ORDER BY is_active DESC, next_reminder_at ASC`,
      )
      .bind(user.friendId)
      .all<{
        id: string;
        product_title: string;
        interval_days: number;
        next_reminder_at: string;
        last_sent_at: string | null;
        is_active: number;
        created_at: string;
        shopify_product_id: string | null;
        interval_source: string | null;
        sample_size: number | null;
      }>();

    return c.json({ success: true, data: { subscriptions: subs.results || [] } });
  } catch (err) {
    console.error('GET /api/liff/subscriptions error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/subscriptions — 定期購買リマインダー作成
 */
liffPortal.post('/api/liff/subscriptions', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const body = await c.req.json<{ productTitle: string; intervalDays?: number; variantId?: string; sourceOrderId?: string }>();
    if (!body.productTitle) return c.json({ success: false, error: 'productTitle required' }, 400);

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const intervalDays = body.intervalDays || 30;
    const nextAt = new Date(Date.now() + intervalDays * 86400000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO subscription_reminders (id, friend_id, product_title, variant_id, interval_days, next_reminder_at, source_order_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, user.friendId, body.productTitle, body.variantId || null, intervalDays, nextAt, body.sourceOrderId || null, now, now).run();

    return c.json({ success: true, data: { id, nextReminderAt: nextAt } });
  } catch (err) {
    console.error('POST /api/liff/subscriptions error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * PUT /api/liff/subscriptions/:id — 定期購買リマインダー更新（間隔変更/停止）
 */
liffPortal.put('/api/liff/subscriptions/:id', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const subId = c.req.param('id');
    const body = await c.req.json<{ intervalDays?: number; isActive?: boolean }>();
    const now = new Date().toISOString();

    const updates: string[] = ['updated_at = ?'];
    const values: (string | number)[] = [now];

    if (body.intervalDays !== undefined) {
      updates.push('interval_days = ?');
      values.push(body.intervalDays);
      const nextAt = new Date(Date.now() + body.intervalDays * 86400000).toISOString();
      updates.push('next_reminder_at = ?');
      values.push(nextAt);
    }
    if (body.isActive !== undefined) {
      updates.push('is_active = ?');
      values.push(body.isActive ? 1 : 0);
    }

    values.push(subId, user.friendId);
    await c.env.DB.prepare(`UPDATE subscription_reminders SET ${updates.join(', ')} WHERE id = ? AND friend_id = ?`).bind(...values).run();

    return c.json({ success: true, message: 'Subscription updated' });
  } catch (err) {
    console.error('PUT /api/liff/subscriptions/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * DELETE /api/liff/subscriptions/:id — 定期購買リマインダー削除
 */
liffPortal.delete('/api/liff/subscriptions/:id', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const subId = c.req.param('id');
    await c.env.DB.prepare('DELETE FROM subscription_reminders WHERE id = ? AND friend_id = ?').bind(subId, user.friendId).run();

    return c.json({ success: true, message: 'Subscription deleted' });
  } catch (err) {
    console.error('DELETE /api/liff/subscriptions/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── FAQ ───

/**
 * GET /api/liff/faq — FAQ一覧
 */
liffPortal.get('/api/liff/faq', async (c) => {
  try {
    const faqs = await c.env.DB
      .prepare('SELECT id, question, answer, category FROM faq_items WHERE is_active = 1 ORDER BY sort_order ASC, created_at ASC')
      .all<{ id: string; question: string; answer: string; category: string }>();

    return c.json({ success: true, data: { faqs: faqs.results || [] } });
  } catch (err) {
    console.error('GET /api/liff/faq error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// Phase 3: Food Log (LIFF)
// ═══════════════════════════════════════════════

// ─── Food validation helpers ───
const FOOD_RAW_TEXT_MAX = 500;
const FOOD_CALORIES_MAX = 10000;
const FOOD_PFC_MAX = 1000;
const FOOD_STATS_RANGE_MAX_DAYS = 90;
const ISO8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/;
const YEAR_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * ISO8601 日付バリデーション + 妥当な時間範囲チェック。
 * 食事ログは「現在から ±7 日 (= 直前/直後 1 週間)」のみ許容する。
 * これにより 1970 年や 2099 年のような非現実的な日付による daily_food_stats
 * 汚染を防ぐ。
 */
const ATE_AT_PAST_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;   // 7日前まで遡れる
const ATE_AT_FUTURE_LIMIT_MS = 1 * 24 * 60 * 60 * 1000; // 1日先まで許容 (時差/誤入力対応)

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!ISO8601_RE.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  const nowMs = Date.now();
  if (ms < nowMs - ATE_AT_PAST_LIMIT_MS) return false;
  if (ms > nowMs + ATE_AT_FUTURE_LIMIT_MS) return false;
  return true;
}

function clampNumber(
  value: unknown,
  min: number,
  max: number,
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

/**
 * POST /api/liff/food/log — 手動入力で食事ログ登録
 * 数値が指定されていれば即 'completed' に遷移し daily_food_stats も加算。
 * 数値未指定なら 'pending' のまま (LIFF 上であとで栄養計算)。
 */
liffPortal.post('/api/liff/food/log', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);
    const consentBlock = await consentRequiredResponse(c, user.friendId);
    if (consentBlock) return consentBlock;

    const body = await c.req.json<{
      ateAt?: string;
      mealType?: string;
      rawText?: string;
      calories?: number;
      proteinG?: number;
      fatG?: number;
      carbsG?: number;
    }>();

    if (!isValidIsoDate(body.ateAt)) {
      return c.json({ success: false, error: 'ateAt must be ISO8601' }, 400);
    }

    const rawText =
      typeof body.rawText === 'string'
        ? body.rawText.slice(0, FOOD_RAW_TEXT_MAX)
        : null;
    const mealType = typeof body.mealType === 'string' ? body.mealType : null;

    // numeric fields: only keep when ALL ranges valid
    const calories =
      body.calories !== undefined
        ? clampNumber(body.calories, 0, FOOD_CALORIES_MAX)
        : null;
    const proteinG =
      body.proteinG !== undefined ? clampNumber(body.proteinG, 0, FOOD_PFC_MAX) : null;
    const fatG =
      body.fatG !== undefined ? clampNumber(body.fatG, 0, FOOD_PFC_MAX) : null;
    const carbsG =
      body.carbsG !== undefined ? clampNumber(body.carbsG, 0, FOOD_PFC_MAX) : null;

    const numericProvided =
      body.calories !== undefined ||
      body.proteinG !== undefined ||
      body.fatG !== undefined ||
      body.carbsG !== undefined;
    if (numericProvided) {
      // any provided value out of range → reject
      if (
        (body.calories !== undefined && calories === null) ||
        (body.proteinG !== undefined && proteinG === null) ||
        (body.fatG !== undefined && fatG === null) ||
        (body.carbsG !== undefined && carbsG === null)
      ) {
        return c.json(
          { success: false, error: 'numeric field out of range' },
          400,
        );
      }
    }

    const id = crypto.randomUUID();
    const log = await insertFoodLog(
      c.env.DB,
      {
        friendId: user.friendId,
        ateAt: body.ateAt,
        mealType,
        rawText,
        imageUrl: null,
      },
      id,
    );

    // Promote to 'completed' immediately when caller supplied nutrition values.
    if (numericProvided) {
      await updateFoodLogAnalysis(c.env.DB, id, {
        calories: calories ?? 0,
        protein_g: proteinG ?? 0,
        fat_g: fatG ?? 0,
        carbs_g: carbsG ?? 0,
        items: [],
        model_version: 'manual',
      });

      // Reflect updated values in returned object (best-effort, no extra DB read).
      log.total_calories = Math.round(calories ?? 0);
      log.total_protein_g = proteinG ?? 0;
      log.total_fat_g = fatG ?? 0;
      log.total_carbs_g = carbsG ?? 0;
      log.analysis_status = 'completed';
      log.ai_analysis = JSON.stringify({
        calories: calories ?? 0,
        protein_g: proteinG ?? 0,
        fat_g: fatG ?? 0,
        carbs_g: carbsG ?? 0,
        items: [],
        model_version: 'manual',
      });
    }

    return c.json({ success: true, data: log });
  } catch (err) {
    console.error('POST /api/liff/food/log error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/food/logs — 食事ログ履歴 (cursor pagination)
 */
liffPortal.get('/api/liff/food/logs', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const url = new URL(c.req.url);
    const limitParam = url.searchParams.get('limit');
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const fromDateRaw = url.searchParams.get('fromDate');
    const toDateRaw = url.searchParams.get('toDate');

    // YYYY-MM-DD または ISO8601 datetime を許容。SQL は文字列比較なのでどちらでも整合する。
    // format 不一致は 400 を返す (NaN/SQLi 防御)。
    const isAllowedDateLike = (s: string): boolean =>
      DATE_RE.test(s) || ISO8601_RE.test(s);
    if (fromDateRaw !== null && !isAllowedDateLike(fromDateRaw)) {
      return c.json(
        { success: false, error: 'fromDate must be YYYY-MM-DD or ISO8601' },
        400,
      );
    }
    if (toDateRaw !== null && !isAllowedDateLike(toDateRaw)) {
      return c.json(
        { success: false, error: 'toDate must be YYYY-MM-DD or ISO8601' },
        400,
      );
    }
    const fromDate = fromDateRaw ?? undefined;
    const toDate = toDateRaw ?? undefined;

    let limit = 20;
    if (limitParam !== null) {
      const parsed = Number.parseInt(limitParam, 10);
      if (Number.isFinite(parsed)) {
        limit = Math.min(Math.max(1, parsed), 100);
      }
    }

    const page = await getFoodLogsByFriend(c.env.DB, user.friendId, {
      limit,
      cursor,
      fromDate,
      toDate,
    });

    return c.json({ success: true, data: page });
  } catch (err) {
    console.error('GET /api/liff/food/logs error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * DELETE /api/liff/food/logs/:id — 食事ログ削除 (本人所有のみ)
 * 画像があれば R2 (IMAGES) からも best-effort で削除する。
 */
liffPortal.delete('/api/liff/food/logs/:id', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const id = c.req.param('id');
    // image_url を先に拾うために existing は読むが、所有権 + 削除はアトミックに
    // (friendId 引数で SQL レベルで保証)。TOCTOU 排除。
    const existing = await getFoodLogById(c.env.DB, id);
    if (!existing || existing.friend_id !== user.friendId) {
      // 他人 / 存在しない → どちらも 404 で存在を漏らさない
      return c.json({ success: false, error: 'Not found' }, 404);
    }

    const deleted = await deleteFoodLog(c.env.DB, id, user.friendId);
    if (!deleted) {
      // existing 取得後〜DELETE までに別経路で削除された場合 (race) も 404 で OK
      return c.json({ success: false, error: 'Not found' }, 404);
    }

    // R2 best-effort cleanup: only when image_url looks like an in-bucket key.
    if (existing.image_url && c.env.IMAGES) {
      try {
        const key = extractR2Key(existing.image_url);
        if (key) await c.env.IMAGES.delete(key);
      } catch (r2err) {
        console.error('food_log image R2 delete failed:', r2err);
      }
    }

    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/liff/food/logs/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * /api/images/:key 形式の URL から R2 key を抜き出す。
 *
 * セキュリティ: webhook (PR-3) が書く image_url は `food/<uuid>.<ext>` 接頭辞
 * のみ。それ以外 (path traversal "../" 含むキー、外部 URL、不正接頭辞) は null。
 */
function extractR2Key(imageUrl: string): string | null {
  const marker = '/api/images/';
  const idx = imageUrl.indexOf(marker);
  if (idx < 0) return null;
  const tail = imageUrl.slice(idx + marker.length);
  const key = tail.split('?')[0]?.split('#')[0];
  if (!key || key.length === 0) return null;
  // 接頭辞 / traversal 防御
  if (!key.startsWith('food/')) return null;
  if (key.includes('..') || key.includes('\\')) return null;
  return key;
}

/**
 * GET /api/liff/food/stats/today — 今日の食事集計 (PFC + カロリー)
 */
liffPortal.get('/api/liff/food/stats/today', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const stats = await getDailyFoodStatsForToday(c.env.DB, user.friendId);
    return c.json({ success: true, data: stats });
  } catch (err) {
    console.error('GET /api/liff/food/stats/today error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/food/stats/range — 期間集計 (グラフ表示用)
 * Query: from, to (YYYY-MM-DD)。期間最大 90 日。
 */
liffPortal.get('/api/liff/food/stats/range', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const url = new URL(c.req.url);
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if (!from || !DATE_RE.test(from) || !to || !DATE_RE.test(to)) {
      return c.json(
        { success: false, error: 'from and to must be YYYY-MM-DD' },
        400,
      );
    }
    if (from > to) {
      return c.json({ success: false, error: 'from must be <= to' }, 400);
    }
    const fromMs = Date.parse(`${from}T00:00:00Z`);
    const toMs = Date.parse(`${to}T00:00:00Z`);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
      return c.json({ success: false, error: 'invalid date' }, 400);
    }
    const diffDays = Math.floor((toMs - fromMs) / 86_400_000);
    if (diffDays > FOOD_STATS_RANGE_MAX_DAYS) {
      return c.json(
        { success: false, error: 'range exceeds 90 days' },
        400,
      );
    }

    const stats = await getDailyFoodStatsRange(c.env.DB, user.friendId, from, to);
    return c.json({ success: true, data: stats });
  } catch (err) {
    console.error('GET /api/liff/food/stats/range error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/liff/food/report/:yearMonth — 月次 AI レポート取得 (pull 型)
 * yearMonth: YYYY-MM。null の場合 (PR-7 で生成前) は data: null。
 */
liffPortal.get('/api/liff/food/report/:yearMonth', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const yearMonth = c.req.param('yearMonth');
    if (!YEAR_MONTH_RE.test(yearMonth)) {
      return c.json(
        { success: false, error: 'yearMonth must be YYYY-MM' },
        400,
      );
    }

    const report = await getMonthlyFoodReport(
      c.env.DB,
      user.friendId,
      yearMonth,
    );
    return c.json({ success: true, data: report });
  } catch (err) {
    console.error('GET /api/liff/food/report/:yearMonth error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ═══════════════════════════════════════════════
// Phase 4: Nutrition Coach (LIFF)
// ═══════════════════════════════════════════════

/** レコメンド再生成のクールダウン: 24h */
const COACH_REGENERATE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Parse JSON column safely. Always returns the fallback ([]) on error so the
 * LIFF UI can render even with corrupted historical rows.
 */
function safeJsonParseArray<T>(s: string | null | undefined): T[] {
  if (!s || typeof s !== 'string') return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

interface CoachLatestPayload {
  id: string;
  generated_at: string;
  ai_message: string;
  status: NutritionRecommendation['status'];
  deficits: NutritionDeficit[];
  suggestions: SkuSuggestion[];
}

function shapeRecommendation(row: NutritionRecommendation): CoachLatestPayload {
  return {
    id: row.id,
    generated_at: row.generated_at,
    ai_message: row.ai_message,
    status: row.status,
    deficits: safeJsonParseArray<NutritionDeficit>(row.deficit_json),
    suggestions: safeJsonParseArray<SkuSuggestion>(row.sku_suggestions_json),
  };
}

/**
 * GET /api/liff/coach/latest — 最新 active レコメンドを取得
 * 無ければ data: null を返す (LIFF 側でプレースホルダ表示)。
 */
liffPortal.get('/api/liff/coach/latest', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const row = await getLatestActiveRecommendation(c.env.DB, user.friendId);
    if (!row) {
      return c.json({ success: true, data: null });
    }
    return c.json({ success: true, data: shapeRecommendation(row) });
  } catch (err) {
    console.error('GET /api/liff/coach/latest error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/coach/dismiss — レコメンドを「却下」に遷移
 * Body: { id: string }
 *
 * 所有者ガード: latest active を SELECT して friend_id 一致を確認 (TOCTOU は
 * markRecommendationStatus 内の WHERE status='active' で最終ガード)。
 */
liffPortal.post('/api/liff/coach/dismiss', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const body = await c.req.json<{ id?: string }>().catch(() => ({} as { id?: string }));
    const id = typeof body.id === 'string' ? body.id : '';
    if (!id) {
      return c.json({ success: false, error: 'id is required' }, 400);
    }

    const row = await getLatestActiveRecommendation(c.env.DB, user.friendId);
    if (!row || row.id !== id || row.friend_id !== user.friendId) {
      return c.json({ success: false, error: 'Forbidden' }, 403);
    }

    await markRecommendationStatus(c.env.DB, id, 'dismissed');
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('POST /api/liff/coach/dismiss error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/coach/click — SKU カードクリックを記録
 * Body: { id: string, suggestionIndex?: number }
 *
 * 戻り値に `shopifyProductId` を含めるので LIFF 側はその値を `liff.openWindow`
 * に渡せる。SKU index が範囲外なら 400。
 */
liffPortal.post('/api/liff/coach/click', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);

    const body = await c.req
      .json<{ id?: string; suggestionIndex?: number }>()
      .catch(() => ({} as { id?: string; suggestionIndex?: number }));
    const id = typeof body.id === 'string' ? body.id : '';
    if (!id) {
      return c.json({ success: false, error: 'id is required' }, 400);
    }
    const idx =
      typeof body.suggestionIndex === 'number' && Number.isInteger(body.suggestionIndex)
        ? body.suggestionIndex
        : 0;

    const row = await getLatestActiveRecommendation(c.env.DB, user.friendId);
    if (!row || row.id !== id || row.friend_id !== user.friendId) {
      return c.json({ success: false, error: 'Forbidden' }, 403);
    }

    const suggestions = safeJsonParseArray<SkuSuggestion>(row.sku_suggestions_json);
    if (idx < 0 || idx >= suggestions.length) {
      return c.json({ success: false, error: 'suggestionIndex out of range' }, 400);
    }

    await markRecommendationStatus(c.env.DB, id, 'clicked');

    const sku = suggestions[idx];
    return c.json({
      success: true,
      data: {
        shopifyProductId: sku.shopifyProductId,
        productTitle: sku.productTitle,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/coach/click error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * POST /api/liff/coach/regenerate — レコメンド再生成
 *
 * - 24h クールダウン: 直近 active が 24h 以内なら 429
 * - analyzer.skipReason ('no_data' / 'insufficient_data') → skipped: true で返す
 * - deficits があれば recommender が AI コピー生成 + DB insert
 *
 * 注意: friendName は省略 (PR-3 が undefined を許容)。
 */
liffPortal.post('/api/liff/coach/regenerate', async (c) => {
  try {
    const user = getLiffUser(c);
    if (!user) return c.json({ success: false, error: 'Unauthorized' }, 401);
    const consentBlock = await consentRequiredResponse(c, user.friendId);
    if (consentBlock) return consentBlock;

    // 24h クールダウン
    const latest = await getLatestActiveRecommendation(c.env.DB, user.friendId);
    if (latest && latest.generated_at) {
      const lastMs = Date.parse(latest.generated_at);
      if (Number.isFinite(lastMs) && Date.now() - lastMs < COACH_REGENERATE_COOLDOWN_MS) {
        return c.json(
          {
            success: false,
            error: 'rate_limited',
            message: '次の再生成は 24 時間後から利用できます',
          },
          429,
        );
      }
    }

    const analysis = await analyzeFriendNutrition({
      db: c.env.DB,
      friendId: user.friendId,
    });

    if (analysis.skipReason) {
      return c.json({
        success: true,
        data: {
          skipped: true as const,
          reason: analysis.skipReason,
          daysWithData: analysis.daysWithData,
        },
      });
    }

    if (analysis.deficits.length === 0) {
      return c.json({
        success: true,
        data: {
          skipped: true as const,
          reason: 'no_deficit' as const,
          daysWithData: analysis.daysWithData,
        },
      });
    }

    const { createAIRouterFromEnv } = await import('../services/ai-router-factory.js');
    const result = await generateAndStoreRecommendation({
      db: c.env.DB,
      friendId: user.friendId,
      router: createAIRouterFromEnv(c.env),
      deficits: analysis.deficits,
    });

    if (!result) {
      // SKU map 全件不在 (運用ミス) — レコメンド出せず
      return c.json({
        success: true,
        data: {
          skipped: true as const,
          reason: 'no_sku' as const,
          daysWithData: analysis.daysWithData,
        },
      });
    }

    return c.json({
      success: true,
      data: {
        skipped: false as const,
        id: result.id,
        aiMessage: result.aiMessage,
        suggestions: result.suggestions,
        source: result.source,
        daysWithData: analysis.daysWithData,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/coach/regenerate error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { liffPortal };
