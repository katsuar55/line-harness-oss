/**
 * GATE-3: ミニアプリの同意のシート (records-consent fragment) — emit の形と client JS の動き。
 *
 *   - gate off: portal / food / coach の HTML に同意の部品が 1 byte も出ない
 *   - gate on: 決まった文面・リンク・ボタンが出る / 吐き出された JS が parse できる /
 *     fragment の JS にバックスラッシュ・バッククォートが無い
 *   - client JS を実際に評価: 未同意で記録しようとするとシート・同意後に止めた操作を続ける・
 *     「今はしない」で入力は止まったまま・同意不要/同意済みならそのまま進む・409 でシート
 */
import { describe, it, expect, vi } from 'vitest';
import type { Hono } from 'hono';
import { liffPages } from '../routes/liff-pages.js';
import { liffFoodPage } from '../routes/liff-food-page.js';
import { liffCoachPage } from '../routes/liff-coach-page.js';
import {
  recordsConsentJs,
  recordsConsentHtml,
  RECORDS_CONSENT_BODY,
} from '../routes/liff-portal-fragments/records-consent.js';

const BASE_ENV = { LIFF_URL: 'https://liff.line.me/1234567890-abcdefgh', WORKER_URL: 'https://example.workers.dev' };
const ON_ENV = { ...BASE_ENV, PRIVACY_CONSENT_ENABLED: 'true' };

const PAGES: Array<{ path: string; router: Hono }> = [
  { path: '/liff/portal', router: liffPages as unknown as Hono },
  { path: '/liff/food', router: liffFoodPage as unknown as Hono },
];

async function render(router: Hono, path: string, env: Record<string, string>): Promise<string> {
  const res = await router.request(path, {}, env as unknown as Record<string, unknown>);
  expect(res.status).toBe(200);
  return res.text();
}

function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
}

describe('emit の形', () => {
  it.each([...PAGES, { path: '/liff/coach', router: liffCoachPage as unknown as Hono }])(
    '$path — gate off / "false" では同意の部品を出さず、HTML は同一',
    async ({ path, router }) => {
      const off = await render(router, path, BASE_ENV);
      const offFalse = await render(router, path, { ...BASE_ENV, PRIVACY_CONSENT_ENABLED: 'false' });
      expect(offFalse).toBe(off);
      for (const marker of ['rc-sheet', 'rcEnsure', 'rcOnRecordTab', 'rcOnConsentRequired', 'consent_required', '記録のご利用']) {
        expect(off).not.toContain(marker);
      }
    },
  );

  it.each(PAGES)('$path — gate on で決まった文面・リンク・ボタンが出る', async ({ path, router }) => {
    const html = await render(router, path, ON_ENV);
    expect(html).toContain('記録のご利用について');
    expect(html).toContain(RECORDS_CONSENT_BODY);
    expect(html).toContain('href="https://naturism-diet.com/policies/privacy-policy"');
    expect(html).toContain('>プライバシーポリシー<');
    expect(html).toContain('>同意して記録する<');
    expect(html).toContain('>今はしない<');
    // 文面はオーナー決定のまま (句読点まで)
    expect(RECORDS_CONSENT_BODY).toBe(
      '体重・体調・お通じ・気分・食事の内容と写真・服用の記録は、あなたがご自身の様子を見返し、グラフや月ごとのまとめをお届けするために使います。入力は任意です。病気や治療、お薬のことは書かないでください。記録は最後に記録した日から12か月で自動で削除します。',
    );
  });

  it.each(PAGES)('$path — gate on でも吐き出された JS が parse でき、script は打ち切られていない', async ({ path, router }) => {
    const html = await render(router, path, ON_ENV);
    const opens = (html.match(/<script\b/gi) ?? []).length;
    const closes = (html.match(/<\/script[\s/>]/gi) ?? []).length;
    expect(closes).toBe(opens);
    for (const src of inlineScripts(html)) {
      expect(() => new Function(src)).not.toThrow();
    }
  });

  it('portal — gate on で記録の入口 3 つと「記録」タブ・409 の保険に同意の確認が入る', async () => {
    const html = await render(liffPages as unknown as Hono, '/liff/portal', ON_ENV);
    expect(html).toContain('if (!(await rcEnsure(logIntake))) return;');
    expect(html).toContain('if (!(await rcEnsure(function () { logMeal(mealType); }))) return;');
    expect(html).toContain('if (!(await rcEnsure(saveHealthLog))) return;');
    expect(html).toContain("loadHealthData(); rcOnRecordTab(); }");
    expect(html).toContain("if (res.status === 409 && json && json.error === 'consent_required') { rcOnConsentRequired(null); }");
  });

  it('food — gate on で送信前の確認・開いたときの確認・409 の保険が入る', async () => {
    const html = await render(liffFoodPage as unknown as Hono, '/liff/food', ON_ENV);
    expect(html).toContain('if (!(await rcEnsure(submitManual))) return;');
    expect(html).toContain('rcOnRecordTab();');
    expect(html).toContain("rcOnConsentRequired(submitManual)");
  });

  it('coach — gate on で 409 を日本語で案内する', async () => {
    const html = await render(liffCoachPage as unknown as Hono, '/liff/coach', ON_ENV);
    expect(html).toContain('if (r.status === 409) {');
  });

  it('fragment の JS / HTML にバックスラッシュ・バッククォートが無い', () => {
    const js = recordsConsentJs({ consentType: 'records_v1', policyVersion: '2026-12' });
    for (const src of [js, recordsConsentHtml()]) {
      expect(src).not.toContain('\\');
      expect(src).not.toContain('`');
    }
  });

  it('種類・版に英数字と - _ 以外を渡すと例外 (JS の文字列に安全に埋め込む)', () => {
    expect(() => recordsConsentJs({ consentType: "x'; alert(1); '", policyVersion: '1' })).toThrow();
  });
});

// ─── client JS の動き ───

interface FakeEl {
  style: { display: string };
  disabled: boolean;
  href: string;
  classList: { add: (c: string) => void; remove: (c: string) => void; has: (c: string) => boolean };
  focus: () => void;
}

function fakeEl(): FakeEl {
  const set = new Set<string>();
  return {
    style: { display: 'none' },
    disabled: false,
    href: 'https://naturism-diet.com/policies/privacy-policy',
    classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), has: (c) => set.has(c) },
    focus: () => undefined,
  };
}

interface Api {
  rcEnsure: (retry?: unknown) => Promise<boolean>;
  rcOnRecordTab: () => void;
  rcOnConsentRequired: (retry?: unknown) => void;
  rcAgree: () => Promise<void>;
  rcDecline: () => void;
}

function harness(opts: { state: 'required' | 'consented' | 'not_required' | 'error'; postOk?: boolean; demo?: boolean }) {
  const els: Record<string, FakeEl> = { 'rc-sheet': fakeEl(), 'rc-agree': fakeEl(), 'rc-policy': fakeEl() };
  const toasts: string[] = [];
  const calls: Array<{ method: string; path: string; body: unknown; auth: string | undefined }> = [];
  const fetchMock = vi.fn(async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const path = url.replace('https://api.example', '');
    calls.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : null, auth: init.headers['Authorization'] });
    if (init.method === 'GET') {
      if (opts.state === 'error') throw new Error('network');
      const data = {
        required: opts.state === 'required',
        consented: opts.state === 'consented',
      };
      return { status: 200, json: async () => ({ success: true, data }) };
    }
    const ok = opts.postOk !== false;
    return { status: ok ? 200 : 500, json: async () => (ok ? { success: true, data: { consented: true } } : { success: false }) };
  });
  const document = { getElementById: (id: string) => els[id] ?? null };
  const factory = new Function(
    'document', 'fetch', 'showToast', 'idToken', 'API_BASE', 'isDemo', 'liff',
    recordsConsentJs({ consentType: 'records_v1', policyVersion: '2026-12' }) +
      '\nreturn { rcEnsure: rcEnsure, rcOnRecordTab: rcOnRecordTab, rcOnConsentRequired: rcOnConsentRequired, rcAgree: rcAgree, rcDecline: rcDecline };',
  );
  const api = factory(document, fetchMock, (m: string) => toasts.push(m), 'id-token-x', 'https://api.example', !!opts.demo, undefined) as Api;
  const sheetOpen = () => els['rc-sheet']!.style.display === 'flex';
  return { api, els, toasts, calls, fetchMock, sheetOpen };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('client JS の動き', () => {
  it('未同意で記録しようとするとシートを出して止める → 同意すると止めた操作を続ける', async () => {
    const h = harness({ state: 'required' });
    const retry = vi.fn();
    expect(await h.api.rcEnsure(retry)).toBe(false);
    expect(h.sheetOpen()).toBe(true);
    expect(retry).not.toHaveBeenCalled();

    await h.api.rcAgree();
    expect(h.sheetOpen()).toBe(false);
    expect(retry).toHaveBeenCalledTimes(1);
    const post = h.calls.find((c) => c.method === 'POST')!;
    expect(post.path).toBe('/api/liff/privacy/consent');
    expect(post.body).toMatchObject({ consentType: 'records_v1', policyVersion: '2026-12', idToken: 'id-token-x' });
    expect(post.auth).toBe('Bearer id-token-x');

    // 同意後はそのまま進める (状態の再取得もしない)
    expect(await h.api.rcEnsure(retry)).toBe(true);
    expect(h.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('「今はしない」: シートを閉じ、止めた操作は続けない。次に記録しようとするとまたシート', async () => {
    const h = harness({ state: 'required' });
    const retry = vi.fn();
    await h.api.rcEnsure(retry);
    h.api.rcDecline();
    expect(h.sheetOpen()).toBe(false);
    expect(retry).not.toHaveBeenCalled();
    expect(h.toasts.at(-1)).toContain('これまでの記録はご覧いただけます');

    expect(await h.api.rcEnsure(retry)).toBe(false);
    expect(h.sheetOpen()).toBe(true);
  });

  it('「記録」タブを開くと未同意ならシート。「今はしない」の後はタブを開くたびには出さない', async () => {
    const h = harness({ state: 'required' });
    h.api.rcOnRecordTab();
    await flush();
    expect(h.sheetOpen()).toBe(true);
    h.api.rcDecline();
    h.api.rcOnRecordTab();
    await flush();
    expect(h.sheetOpen()).toBe(false);
  });

  it.each(['consented', 'not_required'] as const)('%s: シートを出さずにそのまま進む', async (state) => {
    const h = harness({ state });
    h.api.rcOnRecordTab();
    await flush();
    expect(h.sheetOpen()).toBe(false);
    expect(await h.api.rcEnsure(vi.fn())).toBe(true);
  });

  it('状態が取れない (通信失敗) ときは進める (最終判定はサーバの 409)', async () => {
    const h = harness({ state: 'error' });
    expect(await h.api.rcEnsure(vi.fn())).toBe(true);
    expect(h.sheetOpen()).toBe(false);
  });

  it('サーバの 409 でシートを出し、同意後に止めた操作を続ける', async () => {
    const h = harness({ state: 'consented' });
    const retry = vi.fn();
    h.api.rcOnConsentRequired(retry);
    expect(h.sheetOpen()).toBe(true);
    await h.api.rcAgree();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('409 で続ける操作が無いとき: 同意の後に「もう一度記録してください」と出す', async () => {
    const h = harness({ state: 'consented' });
    h.api.rcOnConsentRequired(null);
    expect(h.sheetOpen()).toBe(true);
    await h.api.rcAgree();
    expect(h.sheetOpen()).toBe(false);
    expect(h.toasts.at(-1)).toBe('同意しました。もう一度記録してください');
  });

  it('「記録」タブを開いて同意したとき (止めた操作なし) は、もう一度を頼まない', async () => {
    const h = harness({ state: 'required' });
    h.api.rcOnRecordTab();
    await flush();
    await h.api.rcAgree();
    expect(h.toasts.at(-1)).toBe('ありがとうございます。記録できるようになりました');
  });

  it('文面は実装 (最後に記録した日から 12 か月) と一致する', () => {
    expect(RECORDS_CONSENT_BODY).toContain('最後に記録した日から12か月');
    expect(RECORDS_CONSENT_BODY).not.toContain('最後のご利用');
  });

  it('同意の記録に失敗したらシートを開いたまま、止めた操作も続けない', async () => {
    const h = harness({ state: 'required', postOk: false });
    const retry = vi.fn();
    await h.api.rcEnsure(retry);
    await h.api.rcAgree();
    expect(h.sheetOpen()).toBe(true);
    expect(retry).not.toHaveBeenCalled();
    expect(h.toasts.at(-1)).toContain('通信に失敗しました');
  });

  it('demo モードでは何も聞かずに進む (通信しない)', async () => {
    const h = harness({ state: 'required', demo: true });
    expect(await h.api.rcEnsure(vi.fn())).toBe(true);
    h.api.rcOnRecordTab();
    await flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });
});
