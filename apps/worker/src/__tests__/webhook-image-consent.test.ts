/**
 * GATE-3: LINE のトークに送られた食事の写真と、記録の同意 (PRIVACY_CONSENT_ENABLED)。
 *
 *   - gate on かつ未同意 → 保存しない (food_logs / ダウンロード / R2 / 解析なし)。
 *     返信でミニアプリ (LIFF_URL?page=intake) での同意を案内する
 *   - gate on かつ同意済み → 今までどおり保存
 *   - gate on で同意の確認が失敗 → 保存しない側に倒す
 *   - gate off → 同意を一切見ずに今までどおり保存
 *
 * モックの組み立ては webhook-image.test.ts と同じ (vi.mock は file scope なので複製している)。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function computeSignature(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
  let binary = '';
  for (const byte of sig) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// ---------------------------------------------------------------------------
// Captured I/O
// ---------------------------------------------------------------------------

const capturedReplies: Array<{ replyToken: string; messages: unknown[] }> = [];
const capturedPushes: Array<{ to: string; messages: unknown[] }> = [];

interface MockFriend {
  id: string;
  line_user_id: string;
  display_name: string | null;
  is_following: boolean;
  score: number;
  created_at: string;
  user_id: string | null;
}
const friendsDb: Map<string, MockFriend> = new Map();

const insertFoodLogMock = vi.fn();
const updateFoodLogAnalysisMock = vi.fn();
const markFoodLogFailedMock = vi.fn();
const setFoodLogImageUrlMock = vi.fn();
const getPrivacyConsentMock = vi.fn();

const downloadLineContentMock = vi.fn();
const analyzeFoodImageMock = vi.fn();

// LineContentError / FoodAnalyzerError need the real classes so `instanceof` checks work
class FakeLineContentError extends Error {
  constructor(message: string, public readonly code: string, public readonly status?: number) {
    super(message);
    this.name = 'LineContentError';
  }
}
class FakeFoodAnalyzerError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'FoodAnalyzerError';
  }
}

// ---------------------------------------------------------------------------
// Mocks (top-level)
// ---------------------------------------------------------------------------

vi.mock('@line-crm/line-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/line-sdk')>();
  return {
    ...actual,
    verifySignature: actual.verifySignature,
    LineClient: class MockLineClient {
      constructor(public readonly token: string) {}
      async replyMessage(replyToken: string, messages: unknown[]): Promise<void> {
        capturedReplies.push({ replyToken, messages });
      }
      async pushMessage(to: string, messages: unknown[]): Promise<void> {
        capturedPushes.push({ to, messages });
      }
      async getProfile() {
        return { displayName: 'Test', userId: 'U_x' };
      }
      async showLoadingAnimation(): Promise<void> {}
    },
  };
});

vi.mock('@line-crm/db', () => ({
  jstNow: () => '2026-04-27T12:00:00+09:00',
  upsertFriend: vi.fn(),
  updateFriendFollowStatus: vi.fn(),
  getFriendByLineUserId: vi.fn(async (_db: unknown, userId: string) => {
    return friendsDb.get(userId) ?? null;
  }),
  getScenarios: vi.fn(async () => []),
  enrollFriendInScenario: vi.fn(),
  getScenarioSteps: vi.fn(async () => []),
  advanceFriendScenario: vi.fn(),
  completeFriendScenario: vi.fn(),
  upsertChatOnMessage: vi.fn(),
  getLineAccounts: vi.fn(async () => []),
  getLineAccountByBotUserId: vi.fn(async () => null),
  setLineAccountBotUserId: vi.fn(),
  setFriendMetadataField: vi.fn(),
  insertFoodLog: (...args: unknown[]) => insertFoodLogMock(...args),
  setFoodLogImageUrl: (...args: unknown[]) => setFoodLogImageUrlMock(...args),
  updateFoodLogAnalysis: (...args: unknown[]) => updateFoodLogAnalysisMock(...args),
  markFoodLogFailed: (...args: unknown[]) => markFoodLogFailedMock(...args),
  recordWebhookDelivery: vi.fn(async () => true),
  getPrivacyConsent: (...args: unknown[]) => getPrivacyConsentMock(...args),
  isActiveConsent: (row: { revoked_at: string | null; policy_version: string } | null, v: string) =>
    !!row && row.revoked_at === null && row.policy_version === v,
  activeConsentExistsSql: () => 'EXISTS (SELECT 1)',
}));

vi.mock('../services/event-bus.js', () => ({
  fireEvent: vi.fn(async () => {}),
}));

vi.mock('../services/food-analyzer.js', () => ({
  analyzeFoodImage: (...args: unknown[]) => analyzeFoodImageMock(...args),
  FoodAnalyzerError: FakeFoodAnalyzerError,
}));

vi.mock('../services/line-content.js', () => ({
  downloadLineContent: (...args: unknown[]) => downloadLineContentMock(...args),
  LineContentError: FakeLineContentError,
}));

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

let app: Hono;

beforeEach(async () => {
  capturedReplies.length = 0;
  capturedPushes.length = 0;
  friendsDb.clear();
  insertFoodLogMock.mockReset();
  updateFoodLogAnalysisMock.mockReset();
  markFoodLogFailedMock.mockReset();
  setFoodLogImageUrlMock.mockReset();
  downloadLineContentMock.mockReset();
  analyzeFoodImageMock.mockReset();
  getPrivacyConsentMock.mockReset();
  getPrivacyConsentMock.mockResolvedValue(null);

  // Default success behaviors
  insertFoodLogMock.mockResolvedValue({});
  setFoodLogImageUrlMock.mockResolvedValue(undefined);
  updateFoodLogAnalysisMock.mockResolvedValue(undefined);
  markFoodLogFailedMock.mockResolvedValue(undefined);

  const { webhook } = await import('../routes/webhook.js');
  app = new Hono();
  app.route('/', webhook);
});

afterEach(() => {
  vi.clearAllMocks();
});

const TEST_SECRET = 'test-channel-secret';
const TEST_TOKEN = 'test-access-token';

function createMockD1(): D1Database {
  const stmt = {
    bind: vi.fn().mockReturnThis(),
    run: vi.fn().mockResolvedValue({ success: true }),
    first: vi.fn().mockResolvedValue(null),
    all: vi.fn().mockResolvedValue({ results: [] }),
  };
  return {
    prepare: vi.fn().mockReturnValue(stmt),
    exec: vi.fn(),
    batch: vi.fn(),
    dump: vi.fn(),
  } as unknown as D1Database;
}

function makeImageMessageBody(userId: string, messageId: string): object {
  return {
    destination: 'U_bot_default',
    events: [
      {
        type: 'message',
        replyToken: `reply-${messageId}`,
        timestamp: Date.now(),
        source: { type: 'user', userId },
        message: {
          type: 'image',
          id: messageId,
          contentProvider: { type: 'line' },
        },
        webhookEventId: `evt-${messageId}`,
        deliveryContext: { isRedelivery: false },
        mode: 'active',
      },
    ],
  };
}

interface PostOpts {
  anthropicKey?: string | undefined;
  db?: D1Database;
  /** 食事データの外国 AI 送信 gate。既定 true (= 従来の解析経路を検証)。false で未設定。 */
  foodAiForeign?: boolean;
  consentOn?: boolean;
  liffUrl?: string;
}

async function postImageWebhook(body: object, opts: PostOpts = {}): Promise<Response> {
  const rawBody = JSON.stringify(body);
  const sig = await computeSignature(TEST_SECRET, rawBody);
  const env = {
    DB: opts.db ?? createMockD1(),
    AI: null,
    LINE_CHANNEL_SECRET: TEST_SECRET,
    LINE_CHANNEL_ACCESS_TOKEN: TEST_TOKEN,
    API_KEY: 'test-api',
    LIFF_URL: opts.liffUrl ?? '',
    ...(opts.consentOn ? { PRIVACY_CONSENT_ENABLED: 'true' } : {}),
    LINE_CHANNEL_ID: '',
    LINE_LOGIN_CHANNEL_ID: '',
    LINE_LOGIN_CHANNEL_SECRET: '',
    WORKER_URL: 'https://worker.example.com',
    ANTHROPIC_API_KEY: opts.anthropicKey,
    FOOD_AI_FOREIGN_ENABLED: opts.foodAiForeign === false ? undefined : 'true',
    IMAGES: undefined, // skip R2 path in tests
  };
  const req = new Request('http://localhost/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Line-Signature': sig },
    body: rawBody,
  });
  const pending: Array<Promise<unknown>> = [];
  const res = await app.fetch(req, env, {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p.catch(() => {}));
    },
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext);
  // Drain background work so assertions can observe its effects
  await Promise.all(pending);
  return res;
}

function seedFriend(userId: string): MockFriend {
  const f: MockFriend = {
    id: `friend-${userId}`,
    line_user_id: userId,
    display_name: 'TestUser',
    is_following: true,
    score: 0,
    created_at: '2026-04-01',
    user_id: null,
  };
  friendsDb.set(userId, f);
  return f;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const LIFF = 'https://liff.line.me/1234567890-abcdefgh';

function okAnalyzer(): void {
  downloadLineContentMock.mockResolvedValue({ bytes: new Uint8Array([1, 2, 3]), contentType: 'image/jpeg', size: 3 });
  analyzeFoodImageMock.mockResolvedValue({
    calories: 600, protein_g: 20, fat_g: 25, carbs_g: 80, items: [{ name: 'カレー', qty: '1皿' }],
  });
}

function replyTexts(): string[] {
  return capturedReplies.flatMap((r) => r.messages as Array<{ type: string; text?: string }>).map((m) => m.text ?? '');
}

describe('食事の写真 × 記録の同意 (GATE-3)', () => {
  it('gate on・未同意: 保存せず、ミニアプリでの同意を案内する', async () => {
    seedFriend('U_c1');
    okAnalyzer();
    const res = await postImageWebhook(makeImageMessageBody('U_c1', 'm1'), { anthropicKey: 'sk', consentOn: true, liffUrl: LIFF });
    expect(res.status).toBe(200);

    expect(getPrivacyConsentMock).toHaveBeenCalledWith(expect.anything(), 'friend-U_c1', 'records_v1');
    expect(insertFoodLogMock).not.toHaveBeenCalled();
    expect(downloadLineContentMock).not.toHaveBeenCalled();
    expect(analyzeFoodImageMock).not.toHaveBeenCalled();
    expect(setFoodLogImageUrlMock).not.toHaveBeenCalled();
    expect(capturedPushes).toHaveLength(0);

    const texts = replyTexts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('記録として残すには、ミニアプリで記録のご利用に同意してください');
    expect(texts[0]).toContain(`${LIFF}?page=intake`);
  });

  it('gate on・未同意・LIFF_URL 未設定: 案内の文だけを返す (壊れた URL を出さない)', async () => {
    seedFriend('U_c2');
    await postImageWebhook(makeImageMessageBody('U_c2', 'm2'), { anthropicKey: 'sk', consentOn: true, liffUrl: '' });
    expect(insertFoodLogMock).not.toHaveBeenCalled();
    expect(replyTexts()).toEqual(['記録として残すには、ミニアプリで記録のご利用に同意してください']);
  });

  it('gate on・撤回済み / 古い版の同意は未同意として扱う', async () => {
    seedFriend('U_c3');
    getPrivacyConsentMock.mockResolvedValueOnce({ policy_version: '2026-12', revoked_at: '2026-12-20T00:00:00' });
    await postImageWebhook(makeImageMessageBody('U_c3', 'm3a'), { anthropicKey: 'sk', consentOn: true, liffUrl: LIFF });
    getPrivacyConsentMock.mockResolvedValueOnce({ policy_version: '2020-01', revoked_at: null });
    await postImageWebhook(makeImageMessageBody('U_c3', 'm3b'), { anthropicKey: 'sk', consentOn: true, liffUrl: LIFF });
    expect(insertFoodLogMock).not.toHaveBeenCalled();
  });

  it('gate on・同意の確認が失敗 (D1 エラー): 保存しない側に倒す', async () => {
    seedFriend('U_c4');
    getPrivacyConsentMock.mockRejectedValueOnce(new Error('no such table: privacy_consents'));
    await postImageWebhook(makeImageMessageBody('U_c4', 'm4'), { anthropicKey: 'sk', consentOn: true, liffUrl: LIFF });
    expect(insertFoodLogMock).not.toHaveBeenCalled();
    expect(downloadLineContentMock).not.toHaveBeenCalled();
  });

  it('gate on・同意済み: 今までどおり保存して解析する', async () => {
    seedFriend('U_c5');
    okAnalyzer();
    getPrivacyConsentMock.mockResolvedValue({ policy_version: '2026-12', revoked_at: null });
    await postImageWebhook(makeImageMessageBody('U_c5', 'm5'), { anthropicKey: 'sk', consentOn: true, liffUrl: LIFF });
    expect(insertFoodLogMock).toHaveBeenCalledTimes(1);
    expect(downloadLineContentMock).toHaveBeenCalledTimes(1);
    expect(updateFoodLogAnalysisMock).toHaveBeenCalledTimes(1);
    expect(replyTexts().join('')).not.toContain('同意してください');
  });

  it('gate off: 同意を見ずに今までどおり保存する', async () => {
    seedFriend('U_c6');
    okAnalyzer();
    await postImageWebhook(makeImageMessageBody('U_c6', 'm6'), { anthropicKey: 'sk', liffUrl: LIFF });
    expect(getPrivacyConsentMock).not.toHaveBeenCalled();
    expect(insertFoodLogMock).toHaveBeenCalledTimes(1);
    expect(updateFoodLogAnalysisMock).toHaveBeenCalledTimes(1);
  });
});
