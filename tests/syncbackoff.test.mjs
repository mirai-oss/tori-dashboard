// 読み直し軽量化 試験: 読み込みが失敗し続ける作り物の応答で、10分間の読み込みの回数（直す前=origin版 と 直した後=今のapp.js）
import fs from 'fs'; import { execSync } from 'child_process';
const root = new URL('../', import.meta.url).pathname;
const afterSrc = fs.readFileSync(root + 'app.js', 'utf8');
const beforeSrc = execSync('git -C ' + root + ' show 60e1a37:app.js', { maxBuffer: 1e8 }).toString();   // TK-192（公開中）の版＝直す前
const cut = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('not found ' + a); return src.slice(i, j); };
let ok = 0, ng = 0; const eq = (a, b, n) => { if (JSON.stringify(a) === JSON.stringify(b)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(a), JSON.stringify(b)); } };
const build = (src) => cut(src, 'let syncBusy_', 'document.addEventListener(\'visibilitychange\'') + '\n';
async function sim({ src, minutes, healthy = () => false, visibleOf = () => true, seed = 0.5 }) {
  let now = new Date(2026, 11, 17, 10, 0, 0).getTime(); const timers = []; let tid = 0;
  const calls = { version: 0, home: 0, heavy: 0, heavyRequests: 0, probe: 0 };
  const virt = { setTimeout: (f, ms) => { const h = { id: ++tid, t: now + (ms || 0), f }; timers.push(h); timers.sort((a, b) => a.t - b.t || a.id - b.id); return h; }, clearTimeout: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); }, setInterval: (f, ms) => { const h = { id: ++tid, t: now + ms, f, every: ms }; timers.push(h); timers.sort((a, b) => a.t - b.t || a.id - b.id); return h; } };
  virt.clearInterval = virt.clearTimeout;
  const sleep = (ms) => new Promise((r) => virt.setTimeout(r, ms));
  const ctx = { fdfBusy_: () => false, S: { auth: { token: 't' }, dataVersion: 'v1', modal: null }, D: { refreshing_: false }, LS: { poll: 'p' }, localStorage: { getItem: () => null }, pollTimer: null,
    document: { get hidden() { return !visibleOf(now); }, querySelector: () => null }, connBadge: () => '', fetchReqPending_() {}, gasCooling_: () => false, BOOT_GASLESS_: true, fetchCtPendingCount_() {},
    gasRun_: (f) => f(), fetchVersion: async () => { calls.version++; await sleep(800); return 'v2'; }, touchSyncBadge() {},
    fetchHomeApi_: async () => { calls.home++; await sleep(healthy(now) ? 500 : 15000); ctx.D.homeErr = healthy(now) ? '' : 'timeout'; },
    fetchDataFast: async () => { calls.heavy++; calls.heavyRequests += 14; await sleep(healthy(now) ? 3000 : 20000); if (!healthy(now)) ctx.D.homeErr = 'timeout'; else { ctx.D.homeErr = ''; ctx.S.dataVersion = 'v2'; } },
    setTimeout: virt.setTimeout, clearTimeout: virt.clearTimeout, setInterval: virt.setInterval, clearInterval: virt.clearInterval, Date: { now: () => now }, Promise,
    Math: Object.assign(Object.create(Math), { random: () => seed }) };
  const code = build(src) + (src.includes('function startPolling') ? cut(src, 'function startPolling', 'function stopPolling') + 'function stopPolling(){ if(pollTimer){ clearTimeout(pollTimer); clearInterval(pollTimer); pollTimer=null; } }' : '');
  const f = new Function('ctx', `with(ctx){ var pollTimer=null; ${code}; ctx.syncIfChanged=syncIfChanged; ctx.startPolling=startPolling; ctx.vis=()=>syncIfChanged(); }`);
  f(ctx);
  ctx.startPolling();
  const end = now + minutes * 60000;
  while (timers.length && timers[0].t <= end) { const h = timers.shift(); now = h.t; h.f(); if (h.every) { h.t = now + h.every; timers.push(h); timers.sort((a, b) => a.t - b.t || a.id - b.id); } for (let i = 0; i < 80; i++) await Promise.resolve(); }
  return Object.assign(calls, { vis: ctx.vis, ctx, total: calls.version + calls.home + calls.heavyRequests });
}
const refBefore = await sim({ src: beforeSrc, minutes: 10 });
const refAfter = await sim({ src: afterSrc, minutes: 10 });
console.log('失敗し続ける10分: 直す前', JSON.stringify({ version: refBefore.version, 軽い試し: refBefore.home, 重い読み直し: refBefore.heavy, 重い通信数: refBefore.heavyRequests, 合計: refBefore.total }), '→ 直した後', JSON.stringify({ version: refAfter.version, 軽い試し: refAfter.home, 重い読み直し: refAfter.heavy, 重い通信数: refAfter.heavyRequests, 合計: refAfter.total }));
eq(refAfter.total < refBefore.total / 2, true, '失敗し続ける10分の通信の合計が半分未満になる');
eq(refAfter.heavy, 1, '最初の1回が失敗したあとは、軽い試しが通るまで重い読み直しをしない（重いのは最初の1回だけ）');
// 間隔: 失敗が続くと 60→120→240→480秒にのびる（試しの時刻の間隔）
{ const r = await sim({ src: afterSrc, minutes: 30 }); eq(r.home >= 3 && r.home <= 7, true, '30分で軽い試しは数回だけ(' + r.home + '回)'); }
// 健康に戻ったら60秒の通常に戻る: 失敗(〜10:05)→回復(10:05〜)
{ const t5 = new Date(2026, 11, 17, 10, 5, 0).getTime(); const r = await sim({ src: afterSrc, minutes: 25, healthy: (n) => n >= t5 }); eq(r.heavy >= 1, true, '回復したら重い読み直しが再開する(' + r.heavy + '回)'); eq(r.ctx.D.homeErr, '', '回復後は失敗が残らない'); }
// 裏に隠れたタブは重い読み直しをしない
{ const r = await sim({ src: afterSrc, minutes: 10, visibleOf: () => false }); eq([r.version, r.home, r.heavy], [0, 0, 0], '隠れたタブは読み直さない'); }
// 人が更新ボタンを押したとき(syncIfChangedを通らない)は間隔に関係なく呼べる: 構造の確認
eq(/fetchDataFast\(\{ force:true \}\)\.then\(\(\)=>syncResult_/.test(afterSrc), true, '手動更新は間隔を待たず、結果だけ間隔の状態に反映');
// 画面ごとにずらす: 最初の1回は 0.5〜1.1倍・毎回±10%
eq(/0\.5\+Math\.random\(\)\*0\.6/.test(afterSrc) && /0\.9\+Math\.random\(\)\*0\.2/.test(afterSrc), true, '読み直しの時刻に画面ごとのずれ');
console.log(`ok ${ok} / ng ${ng}`); process.exit(ng ? 1 : 0);
