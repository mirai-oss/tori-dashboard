// TK-192 試験: 読み直しのまとめ・更新中/失敗の印・ログアウト理由・前の人の数字の消去（app.js の該当部分だけ取り出して、部品をダミーにして動かす）
import fs from 'fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('not found ' + a); return src.slice(i, j); };
const block = cut('let syncBusy_=false', 'function startPolling') .replace(/async function syncIfChangedBody_[\s\S]*$/, '');
const clr = cut('function logoutReasonCode_', 'function doLogout');
const refreshNote = cut('function refreshNote_', 'function connBadge');
let ok = 0, ng = 0; const eq = (a, b, n) => { if (JSON.stringify(a) === JSON.stringify(b)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(a), '!=', JSON.stringify(b)); } };
const mk = (bodyImpl) => {
  const ctx = { S: { auth: { token: 't' } }, D: {}, document: { querySelector: () => null }, localStorage: Object.defineProperty({ toriCache_home_api: '{}', other: '1' }, 'removeItem', { value(k) { delete this[k]; } }), calls: 0, connBadge: () => '', setTimeout: (f) => { ctx.timers.push(f); }, timers: [] };
  const f = new Function('ctx', `with(ctx){ ${block}; ${refreshNote}; ${clr}; syncIfChangedBody_=async()=>{ calls++; await bodyImpl(ctx); }; return { syncIfChanged, refreshNote_, markRefreshFail_, setRefreshing_, logoutReasonCode_, clearUserNumbers_ }; }`.replace('syncIfChangedBody_=async', 'var syncIfChangedBody_=async'));
  return Object.assign(ctx, f(ctx));
};
// 1) 続けて来た合図は1回にまとめる（実行中に来た分は終わった後に1回）
{ let release = () => {}; const c = mk(() => new Promise(r => { release = r; })); const p1 = c.syncIfChanged(); c.syncIfChanged(); c.syncIfChanged(); eq(c.calls, 1, '同時に3回来ても読み直しは1回だけ'); release(); await p1; eq(c.timers.length, 1, '実行中に来た分は終了後に1回だけ予約'); }
// 2) 8秒以内の続けざまの合図は無視（まとめ）
{ const c = mk(async () => {}); await c.syncIfChanged(); await c.syncIfChanged(); eq(c.calls, 1, '8秒以内の連続は1回'); }
// 3) 途中で失敗: 失敗の印が出て、前の数字の時刻を示す（古い数字を新しく見せない）
{ const c = mk(async () => { throw new Error('x'); }); c.D.lastOkAt_ = new Date(2026, 11, 17, 10, 5).getTime(); await c.syncIfChanged(); eq(c.D.refreshFailAt_ > 0, true, '失敗で印が付く'); eq(c.refreshNote_().includes('10時05分の数字'), true, '「10時05分の数字」と出る'); }
// 4) 更新中の印と、成功で消える
{ const c = mk(async () => {}); c.setRefreshing_(true); eq(c.refreshNote_().includes('更新中'), true, '更新中の印'); c.setRefreshing_(false); eq(c.refreshNote_(), '', '終わったら印が消える'); }
// 5) ログアウト理由コード（個人情報・鍵なし）
{ const c = mk(async () => {}); eq(['', 'セッションの有効期限が切れました', '無効化されています', '接続を解除しました。', 'x'].map(c.logoutReasonCode_), ['manual', 'session_expired', 'account_denied', 'disconnect', 'other'], 'ログアウト理由の分類'); }
// 6) ログアウトで前の人の数字・控えを残さない
{ const c = mk(async () => {}); c.D.daily = [1]; c.D.home = { a: 1 }; c.D.kdFullOk_ = true; c.S.dataVersion = 'v'; c.clearUserNumbers_(); eq([c.D.daily.length, c.D.home, c.D.kdFullOk_, c.S.dataVersion], [0, null, false, ''], 'ログアウトで画面の数字が消える'); eq(Object.keys(c.localStorage), ['other'], 'toriCache_ の控えが消える（他は残る）'); }
console.log(`${ok} ok / ${ng} NG`); process.exit(ng ? 1 : 0);
