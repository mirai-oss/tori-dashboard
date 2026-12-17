// TK-193 1回目の試験: 同時の数の上限・401で止める/戻る・全読み込み中は重ねない
import fs from 'fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('not found ' + a); return src.slice(i, j); };
const code = cut('const DASH_CONC_', '// F1-b/c');
let ok = 0, ng = 0; const eq = (a, b, n) => { if (JSON.stringify(a) === JSON.stringify(b)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(a), JSON.stringify(b)); } };
const mk = (handler) => {
  const st = { active: 0, maxActive: 0, calls: 0, order: [] };
  const ctx = { D: {}, document: { querySelector: () => null }, connBadge: () => '', DASH_SUMMARY_API_URL: 'x', SSO_SUPA_KEY: 'k', portalAccessToken: async () => 'jwt', AbortController, st,
    fetch: async (u, o) => { st.calls++; st.active++; st.maxActive = Math.max(st.maxActive, st.active); const body = JSON.parse(o.body); st.order.push(body.kinds[0]); try { return await handler(body, st); } finally { st.active--; } } };
  return Object.assign(ctx, new Function('ctx', `with(ctx){ ${code}; return { dashSummaryPaged_, dashSlot_, authStopped_, onAuth401_, clearAuthStop_ }; }`)(ctx));
};
const okRes = (rows, kind = 'a') => ({ ok: true, status: 200, json: async () => ({ ok: true, results: { [kind]: { rows, hasMore: false } } }) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ① 同時の数は4まで・先着順で全部出る
{ const c = mk(async (b) => { await sleep(20); return okRes([{ k: b.kinds[0] }], b.kinds[0]); });
  const ks = Array.from({ length: 14 }, (_, i) => 'k' + i); const rs = await Promise.all(ks.map((k) => c.dashSummaryPaged_(k, 0)));
  eq([c.st.maxActive, c.st.calls, rs.every((r) => Array.isArray(r) && r.length === 1), c.st.order.join()], [5, 14, true, ks.join()], '14本を同時5本まで・先着順・全部返る'); }
// ② 止まった1本が席を取り続けない: (120秒の打ち切りは構造で確認)
eq(/setTimeout\(\(\)=>ctl\.abort\(\),120000\)/.test(code), true, '1本ごとに120秒で打ち切り(席が詰まらない)');
// ③ 401: 1本目が401 → 以後の呼び出しは出さない・案内の印が付く
{ let n = 0; const c = mk(async () => { n++; return { ok: false, status: 401, json: async () => ({ ok: false, error: 'unauthorized' }) }; });
  const r1 = await c.dashSummaryPaged_('a', 0); const calls1 = c.st.calls;
  const r2 = await c.dashSummaryPaged_('b', 0); const r3 = await c.dashSummaryPaged_('c', 0);
  eq([r1, r2, r3, calls1, c.st.calls, c.D.authLost_, c.D.dashEmptyWhy_], [null, null, null, 1, 1, true, 'http_401'], '401のあとは呼ばない(1本だけ)・案内の印'); 
  // ④ 再ログイン(afterLogin相当 clearAuthStop_)・手動更新でページを開き直さず戻る
  c.clearAuthStop_(); eq([c.authStopped_(), c.D.authLost_], [false, false], '再ログイン/更新で停止が解ける');
  eq(/function afterLogin\(\)\{\s*clearAuthStop_\(\)/.test(src) && /refresh\(\)\{ if\(S\.auth&&\(S\.auth\.token\|\|S\.auth\.provisional\)\)\{ clearAuthStop_\(\)/.test(src), true, 'afterLogin と 更新ボタン が停止を解く');
}
// ⑤ 5分たてば、1本だけ試す。通れば印が外れる
{ let status = 401; const c = mk(async () => status === 401 ? { ok: false, status: 401, json: async () => ({ ok: false }) } : okRes([1]));
  await c.dashSummaryPaged_('a', 0); const t = Date.now(); c.D.authStopUntil_ = t - 1; status = 200; const r = await c.dashSummaryPaged_('a', 0);
  eq([Array.isArray(r), c.D.authLost_], [true, false], '5分後の1本が通れば、ログイン切れの印が外れる'); }
// ⑥ 全データ読み込み中は定期の確認が重ならない（構造）
eq(/async function fetchDataFast\(opts\)\{ fdfN_\+\+; try\{ return await fetchDataFastBody_\(opts\); \} finally\{ fdfN_--; \} \}/.test(src) && /if\(fdfN_>0\) return;/.test(src), true, '全読み込み中は syncIfChanged が重ならない');
// ⑦ 版の記録: 成功の行の errType に版を入れ、失敗の行は種類のまま
eq(/errType:errType\|\|\(ok\?APP_VER_:''\)/.test(src), true, '成功の記録に版(errType=v◯◯◯)');
console.log(`ok ${ok} / ng ${ng}`); process.exit(ng ? 1 : 0);
