/**
 * ミニアプリの「記録」の同意のシート (GATE-3)。
 *
 * gate `PRIVACY_CONSENT_ENABLED` (既定 off)。off の間、呼び出し側 (liff-pages.ts / liff-food-page.ts) は
 * 本 fragment を一切 emit しない (HTML/CSS/JS とも 0 byte = 今と 1 byte も変わらない)。
 *
 * 出すとき:
 *   - 未同意の人が「記録」タブを開いたとき (同じ画面で「今はしない」を選んだ後は、タブを開くたびには出さない)
 *   - 記録の入力・送信をしようとしたとき (rcEnsure)
 *   - サーバが 409 consent_required を返したとき (rcOnConsentRequired — 画面の状態が古かった場合の保険)
 * 「同意して記録する」→ POST /api/liff/privacy/consent → 成功したら、止めていた記録の操作をそのまま続ける。
 * 「今はしない」→ 入力はできないまま、過去の記録の表示は続ける (読む API は同意に関係なく動く)。
 *
 * コーディング規律 (CLAUDE.md — LIFF inline JS):
 *   - client JS は文字列配列で持つ (TS の template literal に JS を書かない)
 *   - emit される JS にバックスラッシュ・バッククォートを書かない
 *   - 依存する本体の名前: API_BASE / idToken / showToast / (portal は isDemo、food も isDemo)
 */

import { PRIVACY_POLICY_URL } from '../../services/privacy-consent.js';

export const RECORDS_CONSENT_TITLE = '記録のご利用について';
export const RECORDS_CONSENT_BODY =
  '体重・体調・お通じ・気分・食事の内容と写真・服用の記録は、あなたがご自身の様子を見返し、' +
  'グラフや月ごとのまとめをお届けするために使います。入力は任意です。' +
  '病気や治療、お薬のことは書かないでください。記録は最後に記録した日から12か月で自動で削除します。';
export const RECORDS_CONSENT_AGREE = '同意して記録する';
export const RECORDS_CONSENT_DECLINE = '今はしない';

/** シートの静的 HTML。body の末尾近くに置く (表示は JS が切り替える)。 */
export function recordsConsentHtml(): string {
  return [
    '<!-- 記録のご利用への同意 (GATE-3, gate PRIVACY_CONSENT_ENABLED) -->',
    '<div id="rc-sheet" class="rc-overlay" style="display:none" role="dialog" aria-modal="true" aria-labelledby="rc-title" aria-describedby="rc-body">',
    '  <div class="rc-panel">',
    '    <p id="rc-title" class="rc-title">' + RECORDS_CONSENT_TITLE + '</p>',
    '    <p id="rc-body" class="rc-body">' + RECORDS_CONSENT_BODY + '</p>',
    '    <p class="rc-link-row"><a id="rc-policy" class="rc-link" href="' + PRIVACY_POLICY_URL + '" target="_blank" rel="noopener" onclick="return rcOpenPolicy()">プライバシーポリシー</a></p>',
    '    <button type="button" id="rc-agree" class="rc-btn rc-btn--primary" onclick="rcAgree()">' + RECORDS_CONSENT_AGREE + '</button>',
    '    <button type="button" id="rc-decline" class="rc-btn rc-btn--ghost" onclick="rcDecline()">' + RECORDS_CONSENT_DECLINE + '</button>',
    '  </div>',
    '</div>',
  ].join('\n  ');
}

/** シートの CSS。60代の読みやすさ (本文 16px / 行間 1.7 / タップ 48px)。 */
export function recordsConsentCss(): string {
  return [
    '/* ─ 記録の同意シート (GATE-3) ─ */',
    '.rc-overlay{position:fixed;inset:0;z-index:65;background:rgba(5,36,34,.45);display:flex;align-items:flex-end;justify-content:center}',
    '.rc-panel{width:100%;max-width:480px;background:#fff;border-radius:24px 24px 0 0;padding:24px 24px 32px;box-shadow:0 -8px 32px rgba(5,36,34,.16);max-height:88vh;overflow-y:auto}',
    '.rc-overlay.rc-open .rc-panel{animation:rc-rise .24s cubic-bezier(.25,1,.5,1) both}',
    '@keyframes rc-rise{from{transform:translateY(16px);opacity:0}to{transform:none;opacity:1}}',
    '@media (prefers-reduced-motion:reduce){.rc-overlay.rc-open .rc-panel{animation:none}}',
    '.rc-title{font-size:18px;font-weight:700;color:#052422;line-height:1.5;margin:0 0 12px}',
    '.rc-body{font-size:16px;color:#3f4b55;line-height:1.7;margin:0 0 12px}',
    '.rc-link-row{margin:0 0 16px}',
    '.rc-link{font-size:16px;color:#0f766e;text-decoration:underline;display:inline-block;padding:8px 0;min-height:48px;line-height:32px}',
    '.rc-btn{display:block;width:100%;min-height:48px;font-size:16px;font-weight:700;border-radius:12px;margin-top:8px;border:none}',
    '.rc-btn:active{transform:scale(.98)}',
    '.rc-btn:disabled{opacity:.55}',
    '.rc-btn--primary{background:#0f766e;color:#fff;box-shadow:0 2px 8px rgba(15,118,110,.28)}',
    '.rc-btn--ghost{background:#fff;color:#3f4b55;border:1.5px solid rgba(31,38,46,.2)}',
  ].join('\n    ');
}

export interface RecordsConsentJsConfig {
  consentType: string;
  policyVersion: string;
}

/** 種類・版の文字列は英数字と - _ だけを許す (JS の文字列リテラルへ安全に埋め込むため)。 */
function safeToken(v: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(v)) throw new Error('records-consent: unsafe token');
  return v;
}

/**
 * client JS 本体。呼び出し側が gate on のとき inlineScriptBody() を通して本体 script 内へ emit する。
 * 公開する関数: rcEnsure(retry) / rcOnRecordTab() / rcOnConsentRequired(retry) / rcAgree() / rcDecline() / rcOpenPolicy()
 */
export function recordsConsentJs(cfg: RecordsConsentJsConfig): string {
  return [
    '// ─── 記録のご利用への同意 (GATE-3, gate PRIVACY_CONSENT_ENABLED) ───',
    "var RC_CONSENT_TYPE = '" + safeToken(cfg.consentType) + "';",
    "var RC_POLICY_VERSION = '" + safeToken(cfg.policyVersion) + "';",
    '// state: null (未取得) / required / consented / not_required',
    '// retryHint: 止めた操作を自動で続けられない (409 を受けた) ので、同意の後にもう一度の記録を頼む',
    'var __rc = { state: null, loading: null, pending: null, retryHint: false, declined: false, busy: false };',
    '',
    'function rcIsDemo() { return (typeof isDemo !== "undefined") && !!isDemo; }',
    '',
    'function rcFetch(method, path, body) {',
    "  var headers = { 'Content-Type': 'application/json' };",
    "  if (idToken) { headers['Authorization'] = 'Bearer ' + idToken; }",
    '  var opts = { method: method, headers: headers };',
    "  if (method !== 'GET') { opts.body = JSON.stringify(Object.assign({ idToken: idToken }, body || {})); }",
    '  return fetch(API_BASE + path, opts).then(function (res) {',
    '    return res.json().then(function (json) { return { status: res.status, body: json }; }, function () { return { status: res.status, body: null }; });',
    '  });',
    '}',
    '',
    '// 同意の状態を 1 回だけ取りに行く (同時に呼ばれても 1 往復)。失敗時は null (= 分からない)。',
    'function rcLoadState() {',
    '  if (__rc.state) return Promise.resolve(__rc.state);',
    '  if (__rc.loading) return __rc.loading;',
    "  __rc.loading = rcFetch('GET', '/api/liff/privacy/consent').then(function (r) {",
    '    var d = r && r.body && r.body.data;',
    '    if (r && r.status === 200 && d) {',
    "      __rc.state = d.required ? (d.consented ? 'consented' : 'required') : (d.consented ? 'consented' : 'not_required');",
    '    }',
    '    __rc.loading = null;',
    '    return __rc.state;',
    '  }).catch(function () { __rc.loading = null; return null; });',
    '  return __rc.loading;',
    '}',
    '',
    'function rcShow(retry) {',
    "  var el = document.getElementById('rc-sheet');",
    '  if (!el) return;',
    "  __rc.pending = (typeof retry === 'function') ? retry : null;",
    '  __rc.retryHint = false;',
    "  el.style.display = 'flex';",
    "  el.classList.add('rc-open');",
    "  var btn = document.getElementById('rc-agree');",
    '  if (btn) { btn.disabled = false; try { btn.focus(); } catch (e) { /* focus 不可の WebView */ } }',
    '}',
    '',
    'function rcHide() {',
    "  var el = document.getElementById('rc-sheet');",
    '  if (!el) return;',
    "  el.classList.remove('rc-open');",
    "  el.style.display = 'none';",
    '}',
    '',
    '// 記録の書き込みの前に呼ぶ。true = そのまま進めてよい / false = シートを出したので止める。',
    '// 状態が分からない (通信失敗) ときは進める — 最終判定はサーバ (未同意なら 409 で書き込まない)。',
    'async function rcEnsure(retry) {',
    '  if (rcIsDemo()) return true;',
    '  var s = await rcLoadState();',
    "  if (s === 'required') { rcShow(retry); return false; }",
    '  return true;',
    '}',
    '',
    '// 「記録」を開いたとき。「今はしない」を選んだ後は、タブを開くたびには出さない (入力しようとした時に出す)。',
    'function rcOnRecordTab() {',
    '  if (rcIsDemo() || __rc.declined) return;',
    '  rcLoadState().then(function (s) {',
    "    if (s === 'required' && !__rc.declined) { rcShow(null); }",
    '  });',
    '}',
    '',
    '// サーバが 409 consent_required を返したとき (画面の状態が古かった場合の保険)。',
    'function rcOnConsentRequired(retry) {',
    "  __rc.state = 'required';",
    '  rcShow(retry);',
    '  // 続ける操作が渡されなかった (書き込みは 409 で止まったまま) ときは、同意の後にもう一度を頼む',
    "  __rc.retryHint = (typeof retry !== 'function');",
    '}',
    '',
    'async function rcAgree() {',
    '  if (__rc.busy) return;',
    '  __rc.busy = true;',
    "  var btn = document.getElementById('rc-agree');",
    '  if (btn) btn.disabled = true;',
    '  try {',
    "    var r = await rcFetch('POST', '/api/liff/privacy/consent', { consentType: RC_CONSENT_TYPE, policyVersion: RC_POLICY_VERSION });",
    '    if (r && r.status === 200 && r.body && r.body.success) {',
    "      __rc.state = 'consented';",
    '      __rc.declined = false;',
    '      rcHide();',
    '      var next = __rc.pending;',
    '      var hint = __rc.retryHint;',
    '      __rc.pending = null;',
    '      __rc.retryHint = false;',
    '      if (next) {',
    "        showToast('ありがとうございます。記録できるようになりました');",
    '        next();',
    '      } else if (hint) {',
    "        showToast('同意しました。もう一度記録してください');",
    '      } else {',
    "        showToast('ありがとうございます。記録できるようになりました');",
    '      }',
    '    } else {',
    "      showToast('通信に失敗しました。もう一度お試しください');",
    '    }',
    '  } catch (e) {',
    "    showToast('通信に失敗しました。もう一度お試しください');",
    '  } finally {',
    '    __rc.busy = false;',
    '    if (btn) btn.disabled = false;',
    '  }',
    '}',
    '',
    'function rcDecline() {',
    '  __rc.declined = true;',
    '  __rc.pending = null;',
    '  __rc.retryHint = false;',
    '  rcHide();',
    "  showToast('記録の入力は、同意いただくと使えます。これまでの記録はご覧いただけます');",
    '}',
    '',
    '// LIFF 内ではアプリ内ブラウザで開く。liff が無ければ a 要素の既定の動き (新しいタブ) に任せる。',
    'function rcOpenPolicy() {',
    '  try {',
    "    var a = document.getElementById('rc-policy');",
    "    if (a && typeof liff !== 'undefined' && liff.openWindow) { liff.openWindow({ url: a.href, external: false }); return false; }",
    '  } catch (e) { /* 既定の動きへ */ }',
    '  return true;',
    '}',
  ].join('\n');
}
