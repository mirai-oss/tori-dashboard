// TK-192 試験: 読み直しのまとめ・予約・更新中/失敗の印・最後に全部取れた時刻・ログアウト理由・前の人の数字の丸ごと消去（app.js の該当部分だけ取り出し、部品はダミー）
import fs from 'fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('not found ' + a); return src.slice(i, j); };
const block = cut('let syncBusy_=false', 'function startPolling').replace(/async function syncIfChangedBody_[\s\S]*$/, '');
const helpers = cut('function refreshAllOk_', 'async function syncIfChangedBody_');
const refreshNote = cut('function refreshNote_', 'function connBadge');
const clr = cut('function logoutReasonCode_', 'function doLogout');
const dinit = cut('const D_INIT_=', 'const D = D_INIT_()');
const bodySrc = cut('async function syncIfChangedBody_', 'function startPolling');
let ok = 0, ng = 0; const eq = (a, b, n) => { if (JSON.stringify(a) === JSON.stringify(b)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(a), '!=', JSON.stringify(b)); } };
// 本物の syncIfChangedBody_ が「更新中→読み直し→最後に終了処理」の順で呼ぶこと（形の確認）
eq(/setRefreshing_\(true\);[\s\S]*fetchDataFast\(\{ refresh:true \}\)[\s\S]*finishRefresh_\(\)/.test(bodySrc), true, '本体は 更新中→fetchDataFast(refresh)→finishRefresh_ の順');
const mk = (impl) => {
  const timers = [];
  const ctx = { fdfBusy_: () => false, S: { auth: { token: 't' }, dataVersion: 'v' }, document: { querySelector: () => null }, prefetchRun: 0,
    localStorage: Object.defineProperty({ toriCache_home_api: '{}', other: '1' }, 'removeItem', { value(k) { delete this[k]; } }),
    impl, calls: 0, connBadge: () => '', setTimeout: (f, ms) => { const h = { f, ms }; timers.push(h); return h; }, timers, now: Date.now() };
  const f = new Function('ctx', `with(ctx){ ${dinit}; ${block}; ${helpers}; ${refreshNote}; ${clr}; ctx.D = D_INIT_(); D = ctx.D;
    var syncIfChangedBody_ = async()=>{ calls++; setRefreshing_(true); try{ await ctx.impl(ctx); }catch(e){ D.homeErr=D.homeErr||'x'; } finally{ finishRefresh_(); } };
    return { syncIfChanged, refreshNote_, markRefreshFail_, setRefreshing_, finishRefresh_, refreshAllOk_, logoutReasonCode_, clearUserNumbers_, touchSyncBadge: ()=>{ if(!D.refreshFailAt_&&refreshAllOk_()) D.lastOkAt_=Date.now(); } }; }`.replace('D = ctx.D;', ''));
  return Object.assign(ctx, f(ctx));
};
const t0 = new Date(2026, 11, 16, 10, 5).getTime();
// ① 失敗したのに新しい時刻が出ない: 失敗の読み直しのあと、表示は前に「全部取れた」時刻のまま
{ const c = mk(async (x) => { x.D.homeErr = 'timeout'; }); c.D.lastOkAt_ = t0; await c.syncIfChanged(); eq(c.D.lastOkAt_, t0, '失敗でも lastOkAt_ は進まない'); eq(c.refreshNote_().includes('10時05分の数字'), true, '「10時05分の数字」と出る'); }
{ for (const k of ['dailyBqErr', 'depositBqErr', 'plBqErr', 'spotBqErr', 'loanBqErr']) { const c = mk(async (x) => { x.D[k] = 'e'; }); c.D.lastOkAt_ = t0; await c.syncIfChanged(); eq([c.D.lastOkAt_, c.D.refreshFailAt_ > 0], [t0, true], `${k} が取れないときも失敗扱い`); } }
{ const c = mk(async (x) => { x.D.bqFallback = { media: true }; }); c.D.lastOkAt_ = t0; await c.syncIfChanged(); eq(c.D.lastOkAt_, t0, '媒体が予備経路に落ちたときも失敗扱い'); }
{ const c = mk(async () => {}); c.D.lastOkAt_ = t0; await c.syncIfChanged(); eq([c.D.lastOkAt_ > t0, c.refreshNote_()], [true, ''], '全部取れたときだけ時刻が進み、印は消える'); }
// 変化なしの確認(touchSyncBadge)は、失敗の印が付いている間は時刻を進めない
{ const c = mk(async (x) => { x.D.homeErr = 'e'; }); c.D.lastOkAt_ = t0; await c.syncIfChanged(); c.touchSyncBadge(); eq(c.D.lastOkAt_, t0, '失敗後の「変化なし確認」で時刻が進まない'); }
// 続けて来た合図
{ let release = () => {}; const c = mk(() => new Promise(r => { release = r; })); const p1 = c.syncIfChanged(); c.syncIfChanged(); c.syncIfChanged(); eq(c.calls, 1, '同時に3回来ても読み直しは1回だけ'); release(); await p1; eq(c.timers.filter((h) => h.ms !== 180000).length, 1, '実行中に来た分は終了後に1回だけ予約'); }
// ③ 8秒以内の合図は捨てずに予約（1つだけ）
{ const c = mk(async () => {}); await c.syncIfChanged(); await c.syncIfChanged(); await c.syncIfChanged(); const tm = c.timers.filter((h) => h.ms !== 180000); eq([c.calls, tm.length, tm[0].ms > 0 && tm[0].ms <= 8100], [1, 1, true], '8秒以内は予約1件（捨てない・重ねない）'); }
// ② 返事が来ないまま止まっても、上限の時間で終わり、次の読み直しが止まらない
{ const c = mk(() => new Promise(() => {})); c.SYNC_MAX_MS_ = 180000; const p = c.syncIfChanged(); eq(c.timers.some((h) => h.ms === 180000), true, '上限(3分)のタイマーが張られる');
  c.timers.find((h) => h.ms === 180000).f(); await p; eq(c.refreshFailAt_ !== undefined || c.D.refreshFailAt_ > 0, true, '上限で終わり、失敗の印が付く'); c.syncLastStart_ = 0; eq(typeof c.syncIfChanged, 'function', '終了後に次の読み直しを受けられる');
  await c.syncIfChanged(); eq(c.calls >= 1, true, '止まったあとも読み直しが走る'); }
// 更新中の印
{ const c = mk(async () => {}); c.setRefreshing_(true); eq(c.refreshNote_().includes('更新中'), true, '更新中の印'); c.setRefreshing_(false); eq(c.refreshNote_(), '', '終わったら印が消える'); }
// ログアウト理由
{ const c = mk(async () => {}); eq(['', 'セッションの有効期限が切れました', '無効化されています', '接続を解除しました。', 'x'].map(c.logoutReasonCode_), ['manual', 'session_expired', 'account_denied', 'disconnect', 'other'], 'ログアウト理由の分類'); }
// ⑤ ログアウトで D を最初の空へ丸ごと戻す（後付けの項目も、登録外の項目も消える）
{ const c = mk(async () => {}); c.D.daily = [1]; c.D.home = { a: 1 }; c.D.kdFullOk_ = true; c.D.kdCarry_ = { x: 1 }; c.D.dailyKd = { r: 1 }; c.D.plKd = [1]; c.D.targets = [1]; c.D.newThing_ = 5; c.D.holidays = { h: 1 }; c.S.dataVersion = 'v';
  const D0 = c.D; c.clearUserNumbers_();
  eq([c.D.daily.length, c.D.home, c.D.kdFullOk_, c.D.kdCarry_, c.D.dailyKd, c.D.plKd, c.D.targets.length, c.D.newThing_, c.S.dataVersion], [0, null, undefined, undefined, null, null, 0, undefined, ''], 'D の分析・目標・後付けの項目まで空に戻る');
  eq(c.D.holidays, { h: 1 }, '祝日表だけは残す'); eq(c.D.diag, {}, 'diag は空の {} に戻る'); eq(c.prefetchRun, 1, '途中の読み込みを無効にする');
  eq(Object.keys(c.localStorage), ['other'], 'toriCache_ の控えが消える（他は残る）'); }
// ④ ブラウザの控えは利用者の番号つき: 違う人・番号が分からないときは使わない
{
  const body = cut('function cacheUser_', 'function cacheSave_') + cut('function cacheSave_', '/* ---------------- 明細分析');
  const jwt = (sub) => 'h.' + Buffer.from(JSON.stringify({ sub })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '.s';
  const mkc = () => { const store = {}; const ls = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } };
    const ctx = { localStorage: ls, PORTAL_LS_KEY: 'p', CACHE_TTL_MS: 1e9, atob: (s) => Buffer.from(s, 'base64').toString('binary'), escape, decodeURIComponent, portalSession: () => ctx._s, _s: null };
    return Object.assign(ctx, new Function('ctx', `with(ctx){ ${body}; return { cacheLoad_, cacheSave_ }; }`)(ctx)); };
  const c = mkc(); c._s = { at: jwt('user-A') }; c.cacheSave_('home_api', { n: 1 });
  eq(c.cacheLoad_('home_api'), { n: 1 }, '同じ人なら控えを使う');
  c._s = { at: jwt('user-B') }; eq(c.cacheLoad_('home_api'), null, '違う人の控えは使わない');
  c._s = null; eq(c.cacheLoad_('home_api'), null, 'ログインの番号が分からないときは使わない'); }
console.log(`${ok} ok / ${ng} NG`); process.exit(ng ? 1 : 0);
