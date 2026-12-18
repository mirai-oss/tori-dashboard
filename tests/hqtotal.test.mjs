// 本社の費用を全店の合計に入れる（表示だけ）の試験
import fs from 'fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const a = src.indexOf("const HQ_NAMES_"), b = src.indexOf('async function fetchPlKd_');
const code = src.slice(a, b);
let ok = 0, ng = 0; const eq = (x, y, n) => { if (JSON.stringify(x) === JSON.stringify(y)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(x), JSON.stringify(y)); } };
const T = (y, m, d = 15) => new Date(y, m - 1, d).getTime();
const mk = (pl, lab) => new Function('ctx', `with(ctx){ ${code}; return { hqAgg_, isHqName_ }; }`)({ D: { pl, hqLaborByYm_: lab }, SSO_SUPA_URL: 'u', SSO_SUPA_KEY: 'k', fetch: async () => ({ ok: false }) });
const pl = [
  { t: T(2026, 10), store: '本部', item: '支払手数料', cat: 'O', amount: 1000 },
  { t: T(2026, 10), store: 'N-Style 本社', item: '通信費', cat: 'O', amount: 200 },
  { t: T(2026, 11), store: '本部', item: '広告宣伝費', cat: 'A', amount: 50 },
  { t: T(2026, 11), store: '芝の鳥一代', item: '支払手数料', cat: 'O', amount: 9999 },   // 店の行は入らない
  { t: T(2026, 9), store: '本部', item: '支払手数料', cat: 'O', amount: 700 },
];
{ const { hqAgg_ } = mk(pl, { '2026-10': 300, '2026-11': 400 });
  const r = hqAgg_(T(2026, 10, 1), T(2026, 10, 31)); eq([r.E, r.L, r.A, r.F, r.has], [1200, 300, 0, 0, true], '10月: 経費=請求書の本社2件・人件費=割り振り300・店の行は入らない');
  const r2 = hqAgg_(T(2026, 10, 1), T(2026, 11, 30)); eq([r2.E, r2.L, r2.A], [1200, 700, 50], '10〜11月: 月をまたいで合算(人件費300+400)');
  const r3 = hqAgg_(T(2026, 9, 1), T(2026, 12, 31)); eq([r3.E, r3.L, r3.A], [1900, 700, 50], '9〜12月(年またぎでない4か月)');
  const r4 = hqAgg_(T(2026, 12, 1), T(2026, 12, 31)); eq([r4.has, r4.E, r4.L], [false, 0, 0], '12月: 何も無ければ has=false(行を出さない)');
  const r5 = hqAgg_(T(2025, 11, 1), T(2026, 2, 28)); eq([r5.has], [false], '年またぎの範囲でも落ちない'); }
// PLの行に人件費(L)があれば、割り振り人件費は足さない(二重にしない)
{ const { hqAgg_ } = mk([...pl, { t: T(2026, 10), store: '本部', item: '給与', cat: 'L', amount: 555 }], { '2026-10': 300 });
  const r = hqAgg_(T(2026, 10, 1), T(2026, 10, 31)); eq([r.L, r.laborFromSummary], [555, false], 'PLにL行があるときは割り振り人件費を足さない'); }
// 年をまたぐ範囲(2026-12〜2027-01)の月の数え方
{ const { hqAgg_ } = mk([], { '2026-12': 10, '2027-01': 20, '2027-02': 40 });
  const r = hqAgg_(T(2026, 12, 1), T(2027, 1, 31)); eq([r.L], [30], '12月〜翌1月(年またぎ)で2か月分だけ'); }
{ const { isHqName_ } = mk([], {}); eq([isHqName_('本部'), isHqName_(' N-Style 本社 '), isHqName_('芝の鳥一代'), isHqName_('')], [true, true, false, false], '本社の名前判定'); }
// 表示の構造: 比較表の合計の下に2行・注記・本社は未突合パネルから外す・店ごとの値は触らない
eq([/店の合計（今までと同じ）/.test(src), /会社全体（本社を引いたあと）/.test(src), /家賃・役員報酬は入っていません/.test(src), /isHqName_\(k\)/.test(src)], [true, true, true, true], '合計の2通り・注記・未突合パネルから本社を外す');
eq(/const hqA=hqAgg_\(mS,mE\), showHq=!multiActive&&hqA\.has;/.test(src), true, '複数店舗の個別選択のときは出さない・本社の記録が無ければ出さない');
console.log(`ok ${ok} / ng ${ng}`); process.exit(ng ? 1 : 0);
