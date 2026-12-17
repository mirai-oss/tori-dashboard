// 広告管理の「登録の不足」判定の試験（表示だけ・数字は動かさない）
import fs from 'fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('not found ' + a); return src.slice(i, j); };
const code = cut('const AD_COVER_MIN_', 'function roasBadge');
const roas = cut('function roasBadge', '// 広告効果（アクセス');
let ok = 0, ng = 0; const eq = (a, b, n) => { if (JSON.stringify(a) === JSON.stringify(b)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(a), JSON.stringify(b)); } };
const T = (y, m, d = 10) => new Date(y, m - 1, d).getTime();
const mk = (pl, ad, plOk = true, tabs = ['pl'], now = new Date(2026, 11, 17)) => {
  const RealDate = Date;
  const ctx = { D: { pl, ad, kdPlOk_: plOk }, resolveStoreEx: (n) => ({ own: n, parent: n }), myTabs: () => tabs, esc: (x) => x };
  const f = new Function('ctx', `with(ctx){ ${code}; ${roas}; return { adCoverage_, adCoverageBandHtml_, roasBadge }; }`);
  return Object.assign(ctx, f(ctx));
};
const range = (y, m) => [new Date(y, m - 1, 1).getTime(), new Date(y, m, 0).getTime()];
const S = new Set(['A', 'B']);
const plr = (y, m, st, amt, item = '広告宣伝費') => ({ t: T(y, m), store: st, item, amount: amt });
const adr = (y, m, st, cost) => ({ t: T(y, m), store: st, cost, media: '食べログ' });
// ① 9月: Aは登録が半分以下(0.25)・Bは十分(1.1) → 「一部のみ」・Aだけ印
{ const c = mk([plr(2026, 9, 'A', 1000), plr(2026, 9, 'B', 1000)], [adr(2026, 9, 'A', 250), adr(2026, 9, 'B', 1100)]); const r = c.adCoverage_(S, ...range(2026, 9));
  eq([r.partial.length, r.partial[0].stores, [...r.flagStores]], [1, 1, ['A']], '9月: Aだけ一部のみ'); }
// ② 十分(税込1.10・0.8以上)なら出さない
{ const c = mk([plr(2026, 9, 'A', 1000)], [adr(2026, 9, 'A', 1100)]); eq(c.adCoverage_(S, ...range(2026, 9)).any, false, '1.10は出さない'); }
{ const c = mk([plr(2026, 9, 'A', 1000)], [adr(2026, 9, 'A', 810)]); eq(c.adCoverage_(S, ...range(2026, 9)).any, false, '0.81は出さない(線0.8)'); }
{ const c = mk([plr(2026, 9, 'A', 1000)], [adr(2026, 9, 'A', 790)]); eq(c.adCoverage_(S, ...range(2026, 9)).any, true, '0.79は出す'); }
// ③ 広告管理が0でPLに請求あり → 出す
{ const c = mk([plr(2026, 9, 'A', 1000)], []); eq(c.adCoverage_(S, ...range(2026, 9)).partial.length, 1, '登録0でも出す'); }
// ④ 2026-08より前は判定しない(PLに広告宣伝費が無く比べられない)
{ const c = mk([], [adr(2026, 3, 'A', 5000)]); eq(c.adCoverage_(S, ...range(2026, 3)).any, false, '3月は出さない'); }
{ const c = mk([plr(2026, 5, 'A', 1000)], []); eq(c.adCoverage_(S, ...range(2026, 5)).any, false, '5月(8月より前)は出さない'); }
// ⑤ 今月(12月)でPLに請求がまだ無い → 「まだ登録の途中」・0円や十分に見せない
{ const c = mk([plr(2026, 9, 'A', 1000)], [adr(2026, 12, 'A', 300)]); const r = c.adCoverage_(S, ...range(2026, 12)); eq([r.wait, r.partial.length, r.any], [['2026-12'], 0, true], '今月PL無し=登録の途中'); }
// ⑥ 古い月でPLもadも無い → 何も出さない
{ const c = mk([plr(2026, 9, 'A', 1000)], [adr(2026, 9, 'A', 1000)]); eq(c.adCoverage_(S, ...range(2026, 10)).any, false, '10月(古い・どちらも無し)は出さない'); }
// ⑦ PLを読めなかった(今月・先月)
{ const c = mk([], [adr(2026, 12, 'A', 300)], false); eq(c.adCoverage_(S, ...range(2026, 12)).plUnread, true, 'PL未読=確認できない'); }
// ⑦b PLの行が1件も届かない人(権限なし): 9月・10月でも「確認できません・参考」を必ず出す（帯が出ないことは無い）
{ const c = mk([], [adr(2026, 9, 'A', 300), adr(2026, 10, 'A', 300)], false, ['dash', 'ad']); const r = c.adCoverage_(S, new Date(2026, 8, 1).getTime(), new Date(2026, 9, 31).getTime());
  const h = c.adCoverageBandHtml_(r);
  eq([r.plUnreadMonths, /この画面では広告費が足りているか確認できません/.test(h), /参考/.test(h), /PLを読み込めなかった/.test(h)], [['2026-09', '2026-10'], true, true, false], 'PL行が空の人は9・10月も確認できませんと出す'); }
{ const c = mk([], [], true, ['dash', 'ad']); eq(c.adCoverage_(S, ...range(2026, 3)).any, false, 'PL行が空でも8月より前は出さない'); }
// ⑧ PLを見られない人: 割合・金額を出さず、一般文だけ
{ const pl = [plr(2026, 9, 'A', 1000)], ad = [adr(2026, 9, 'A', 250)];
  const withPl = mk(pl, ad, true, ['pl']); const w = withPl.adCoverageBandHtml_(withPl.adCoverage_(S, ...range(2026, 9)));
  const noPl = mk(pl, ad, true, ['dash', 'ad']); const n = noPl.adCoverageBandHtml_(noPl.adCoverage_(S, ...range(2026, 9)));
  eq([/広告費が一部しか登録されていません/.test(w), /PLの広告宣伝費に対する/.test(w)], [true, true], 'PLを見られる人には割合も出す');
  eq([/広告費が一部しか登録されていません/.test(n), /PLの広告宣伝費に対する/.test(n), /約\d+%/.test(n), /1000|250/.test(n)], [true, false, false, false], 'PLを見られない人には割合・金額を出さない'); }
// ⑨ 参考表示: ROASは色(良好/要改善)をつけない
{ const c = mk([], []); eq(/badge zero/.test(c.roasBadge(100, 500, true)) && /参考/.test(c.roasBadge(100, 500, true)), true, '参考のROASは灰色＋参考');
  eq(/badge ok/.test(c.roasBadge(100, 500, false)), true, '通常は従来どおり'); }
// ⑩ 複数月の期間: 9月だけ不足なら9月だけ
{ const c = mk([plr(2026, 9, 'A', 1000), plr(2026, 10, 'A', 1000)], [adr(2026, 9, 'A', 100), adr(2026, 10, 'A', 1000)]); const r = c.adCoverage_(S, new Date(2026, 8, 1).getTime(), new Date(2026, 9, 31).getTime()); eq(r.partial.map((x) => x.ym), ['2026-09'], '期間内は不足の月だけ'); }
console.log(`ok ${ok} / ng ${ng}`); process.exit(ng ? 1 : 0);
