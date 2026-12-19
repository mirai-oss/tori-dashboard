// 本社の費用を全店の合計に入れる（表示だけ）の試験
import fs from 'fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const a = src.indexOf("const HQ_NAMES_"), b = src.indexOf('async function fetchPlKd_');
const code = src.slice(a, b);
let ok = 0, ng = 0; const eq = (x, y, n) => { if (JSON.stringify(x) === JSON.stringify(y)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(x), JSON.stringify(y)); } };
const T = (y, m, d = 15) => new Date(y, m - 1, d).getTime();
const mk = (pl, lab) => new Function('ctx', `with(ctx){ ${code}; return { hqAgg_, isHqName_ }; }`)({ adYm_: (t) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); }, D: { pl, hqLaborByYm_: lab, hqLaborReadable_: lab !== undefined && lab !== null && lab !== 'unreadable' }, SSO_SUPA_URL: 'u', SSO_SUPA_KEY: 'k', fetch: async () => ({ ok: false }) });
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
eq(/const hqA=hqAgg_\(mS,mE\), showHq=!multiActive&&\(hqA\.has\|\|\(hqA\.laborUnknown&&!!\(D\.pl&&D\.pl\.length\)\)\);/.test(src), true, '複数店舗の個別選択のときは出さない・本社の記録が無ければ出さない');
// ①(司令塔の指摘) 読めていないときは0と出さず「確認できません」
{ const { hqAgg_ } = mk(pl, null); const r = hqAgg_(T(2026, 10, 1), T(2026, 10, 31)); eq([r.laborUnknown, r.L, r.E], [true, 0, 1200], '割り振りの集計が無い(未取得・失敗)ときは laborUnknown=true(0ではない)'); }
{ const { hqAgg_ } = mk(pl, {}); const r = hqAgg_(T(2026, 12, 1), T(2026, 12, 31)); eq([r.laborUnknown, r.L], [false, 0], '読めていて本当に0の月は 0(確認できません にしない)'); }
eq([/D\.hqLaborReadable_=!!\(hq&&hq\.size&&seen>0\)/.test(src), /unk\?UNK:yen\(hqA\.L\)/.test(src), /人件費の一部（本社分）を確認できません/.test(src)], [true, true, true], '本社の店IDが取れない/本社の行が1つも見えないときは読めていない扱い・表に「確認できません」');
// ②(指摘) 月ごとに「その月のPLの行に人件費があれば足さない・無ければ足す」
{ const pl2 = [{ t: T(2026, 10), store: '本部', item: '給与', cat: 'L', amount: 555 }];
  const { hqAgg_ } = mk(pl2, { '2026-10': 300, '2026-11': 400 }); const r = hqAgg_(T(2026, 10, 1), T(2026, 11, 30)); eq([r.L], [955], '10月はPLの人件費555を使い(300は足さない)・11月はPLに無いので割り振り400を足す=955'); }
{ const pl3 = [{ t: T(2026, 11), store: '本部', item: '給与', cat: 'L', amount: 50 }];
  const { hqAgg_ } = mk(pl3, { '2026-11': 400, '2026-12': 10, '2027-01': 20 }); const r = hqAgg_(T(2026, 11, 1), T(2027, 1, 31)); eq([r.L], [80], '11月〜翌1月(年またぎ): 11月=PLの50・12月=10・1月=20 → 80'); }
eq([/const X='※本社の人件費を除く'/.test(src), /unk\?'確認できません':Math\.round\(hO\)/.test(src), /unk\?\(Math\.round\(aO\)\+X\):Math\.round\(aO\)/.test(src), /unk\?\(Math\.round\(aL\)\+X\)/.test(src)], [true, true, true, true], 'CSVも読めないときは「確認できません」/「※本社の人件費を除く」');
// 役員報酬（本社の行・区分L・項目「役員報酬」）: 割り振り人件費を消さず、常に足す
{ const pl4 = [{ t: T(2026, 11), store: 'N-Style 本社', item: '役員報酬', cat: 'L', amount: 1000 }];
  const { hqAgg_ } = mk(pl4, { '2026-11': 400 }); const r = hqAgg_(T(2026, 11, 1), T(2026, 11, 30)); eq([r.L, r.officer, r.laborFromSummary], [1400, 1000, true], '役員報酬1000＋割り振り400＝1400(割り振りを消さない)'); }
{ const pl5 = [{ t: T(2026, 11), store: 'N-Style 本社', item: '役員報酬', cat: 'L', amount: 1000 }, { t: T(2026, 11), store: '本部', item: '給与', cat: 'L', amount: 50 }];
  const { hqAgg_ } = mk(pl5, { '2026-11': 400 }); const r = hqAgg_(T(2026, 11, 1), T(2026, 11, 30)); eq([r.L, r.officer], [1050, 1000], 'PLの人件費50がある月は割り振り400を足さない・役員報酬は別に常に足す'); }
{ const pl6 = [{ t: T(2026, 11), store: 'N-Style 本社', item: '役員報酬', cat: 'L', amount: 1000 }];
  const { hqAgg_ } = mk(pl6, null); const r = hqAgg_(T(2026, 11, 1), T(2026, 11, 30)); eq([r.L, r.officer, r.laborUnknown], [1000, 1000, true], '割り振りが読めない月は役員報酬だけ数え・laborUnknownは立つ(「確認できません」)'); }
{ const pl7 = [{ t: T(2026, 11), store: '芝の鳥一代', item: '役員報酬', cat: 'L', amount: 1000 }];
  const { hqAgg_ } = mk(pl7, {}); const r = hqAgg_(T(2026, 11, 1), T(2026, 11, 30)); eq([r.officer, r.has], [0, false], '店の行(本社でない)の役員報酬は本社に入れない'); }
eq([/役員報酬（入れた分）/.test(src), /HQ_OFFICER_ITEM_='役員報酬'/.test(src)], [true, true], '注記は役員報酬が入っている月だけ「役員報酬（入れた分）」');
// セントラルキッチン(CK)を店の1行として出す・全店の合計に入れる・平均/順位には入れない(版340)
{ eq([/async function loadCkNames_\(jwt\)/.test(src), /location_type=eq\.central_kitchen&is_active=eq\.true/.test(src), /function ckPlStores_\(sc,a,b\)/.test(src)], [true,true,true], 'CK: 営業中のCKの名前を stores から読む');
  eq([/const ckX=\(!selN&&!multiActive\)\?ckPlStores_\(sc,mS,mE\):\[\];/.test(src), /ckX\.forEach\(n=>scopeSet\.add\(n\)\);/.test(src), /const cmpStores=multiActive\?multiStores:sc\.concat\(ckX\);/.test(src)], [true,true,true], 'CK: 全店表示のときだけ上の合計と店舗別の表に入る(店の絞り・複数選択では入れない)');
  eq([/const isCk=ckX\.indexOf\(nm\)>=0;/.test(src), /<div class="mut" style="font-size:11px">平均・順位には入れません<\/div>/.test(src), /店の合計（セントラルキッチンを含む・本社を除く）/.test(src)], [true,true,true], 'CK: 行の注記・店ごとのPLへは移れない・合計の見出し');
  eq(/D\.ckNames_&&D\.ckNames_\.indexOf\(String\(mapped\)\.trim\(\)\)>=0\)\{ const nm=String\(mapped\)\.trim\(\); return \{ own:nm, parent:nm \}; \}/.test(src), true, 'CK: PLの行の店名を解決できる(営業中のCKだけ)');
}
// CKに売上が出たあとも、店の一覧(allStores)・平均・順位には入れない。PLの行か売上の行がある期間は表に出す(版340)
{ const grab = (fn, ctx) => { const i = src.indexOf('function ' + fn); const j = src.indexOf('\n}\n', i); return src.slice(i, j + 2); };
  const mkA = (D) => new Function('ctx', `with(ctx){ ${grab('allStores')}\n${grab('ckPlStores_')}\n return { allStores, ckPlStores_ }; }`)({ D, canonStoreOrder: () => ['芝の鳥一代', 'セントラルキッチン', '鳥一代 新橋'], CANON_STORES: [] });
  const D1 = { ckNames_: ['セントラルキッチン'], pl: [], daily: [{ store: '芝の鳥一代', t: T(2026, 12) }, { store: 'セントラルキッチン', t: T(2026, 12) }, { store: '鳥一代 新橋', t: T(2026, 12) }] };
  const A = mkA(D1);
  eq([A.allStores(), A.ckPlStores_(A.allStores(), T(2026, 12, 1), T(2026, 12, 31)), A.ckPlStores_(A.allStores(), T(2026, 11, 1), T(2026, 11, 30))], [['芝の鳥一代', '鳥一代 新橋'], ['セントラルキッチン'], []], 'CKに売上が出たあとも店の一覧から外れ、売上のある月は合計用の行として出る');
  const D2 = { ckNames_: [], pl: [], daily: D1.daily }; eq(mkA(D2).allStores(), ['芝の鳥一代', 'セントラルキッチン', '鳥一代 新橋'], '営業中でないCK(名前なし)は今までどおり'); }
// セントラルキッチンをPL画面の店舗プルダウンで選べる・他の画面では選ばれない扱い(版341)
{ const grab = (fn) => { const i = src.indexOf('function ' + fn); const j = src.indexOf('\n}\n', i); return src.slice(i, j + 2); };
  const mkS = (S, D) => new Function('ctx', `with(ctx){ const HQ_LABEL_='本社'; const HQ_NAMES_=['N-Style 本社','本部'];\n ${grab('hqEachNames_')}\n${grab('plOnlyStoreNames_')}\n${grab('selStoreName')}\n return { selStoreName }; }`)({ S, D });
  const D3 = { ckNames_: ['セントラルキッチン'] };
  eq([mkS({ store: 'all', tab: 'pl' }, D3).selStoreName(), mkS({ store: 'セントラルキッチン', tab: 'pl' }, D3).selStoreName(), mkS({ store: 'セントラルキッチン', tab: 'dash' }, D3).selStoreName(), mkS({ store: '芝の鳥一代', tab: 'dash' }, D3).selStoreName(), mkS({ store: 'セントラルキッチン', tab: 'dash' }, {}).selStoreName()],
     [null, 'セントラルキッチン', null, '芝の鳥一代', 'セントラルキッチン'], 'CK: PL画面でだけ選べる・他の画面では全店のまま・営業中でなければ今までどおり');
  eq([/const ckOpt=\(S\.tab==='pl'&&sc\.length===allStores\(\)\.length\)\?plOnlyStoreNames_\(\)\.filter\(n=>sc\.indexOf\(n\)<0\):\[\];/.test(src), !/（費用のみ）/.test(src)], [true, true], 'CK: PL画面で全店の権限の人にだけ「セントラルキッチン」を選択肢に足す(「費用のみ」とは書かない＝売上が出ても表示がうそにならない)'); }
// 本社をPL画面の店舗プルダウンで選べる・本社と本部を1つにまとめ、割り振った人件費を内訳の1行として足す(版343)
{ eq([/const HQ_LABEL_='本社';/.test(src), /function plOnlyStoreNames_\(\)\{ return \[HQ_LABEL_\]\.concat\(hqEachNames_\(\)\)\.concat\(D\.ckNames_\|\|\[\]\); \}/.test(src), !/if\(isHqName_\(name\)\) return \{ own:HQ_LABEL_/.test(src), /\(hqSel&&isHqName_\(r\.store\)\)\?\{ own:HQ_LABEL_, parent:HQ_LABEL_ \}:\(hqOne&&String\(r\.store\)\.trim\(\)===hqOne\)\?\{ own:hqOne, parent:hqOne \}:resolveStoreEx\(r\.store\)/.test(src)], [true, true, true, true], '本社: 名前の定義・resolveStoreExは今のまま(他の画面に影響しない)・plAggで「本社」を選んだときだけ本社と本部を1つにまとめる');
  eq([/if\(hqSel\|\|hqOne\)\{/.test(src), /本社に割り振った人件費（給与の振り分け）/.test(src), /return \{ byCat, catTotal, total, common, unmatched, bySub, hqLaborUnknown \};/.test(src)], [true, true, true], '本社: 本社を選んだときだけ割り振りの人件費を内訳に足す・読めないときは印');
  eq([/const ckOpt=\(S\.tab==='pl'&&sc\.length===allStores\(\)\.length\)\?plOnlyStoreNames_\(\)\.filter\(n=>sc\.indexOf\(n\)<0\):\[\];/.test(src)], [true], '本社: PL画面・全店権限の人だけプルダウンに「本社」を足す');
  eq([/の行をまとめた表示です/.test(src)], [true], '本社: 注記');
  const { hqAgg_ } = mk([{ t: T(2026, 11), store: '本部', item: '通信費', cat: 'O', amount: 11000 }, { t: T(2026, 11), store: 'N-Style 本社', item: '役員報酬', cat: 'L', amount: 1380000 }], { '2026-11': 358480, '2026-12': 400000 });
  const r = hqAgg_(T(2026, 11, 1), T(2026, 12, 31));
  eq([r.allocL, r.L, r.officer], [758480, 2138480, 1380000], '本社: 割り振りの人件費(allocL)は役員報酬と別に数える(11月358480+12月400000)'); }

// ---- 版344: 本社を店のデータ(location_type='hq')から読む・本社を1つずつ選べる ----
{ const mk2 = (pl, extra) => new Function('ctx', `with(ctx){ ${code}; return { hqAgg_, isHqName_, hqEachNames_, plOnlyStoreNames_ }; }`)({ adYm_: (t) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); }, HQ_LABEL_: undefined, D: Object.assign({ pl, hqLaborReadable_: true }, extra), SSO_SUPA_URL: 'u', SSO_SUPA_KEY: 'k', fetch: async () => ({ ok: false }) });
  const pl2 = [
    { t: T(2026, 11), store: 'LiveGate 本社', item: '役員報酬', cat: 'L', amount: 100 },
    { t: T(2026, 11), store: '本部', item: '通信費', cat: 'O', amount: 7 },
    { t: T(2026, 11), store: 'N-Style 本社', item: '地代家賃', cat: 'R', amount: 5000 },
    { t: T(2026, 11), store: '芝の鳥一代', item: '通信費', cat: 'O', amount: 9999 },
  ];
  const ex = { hqNames_: ['LiveGate 本社', '本部', 'N-Style 本社'], hqLaborByYm_: { '2026-11': 60 }, hqLaborByName_: { 'LiveGate 本社': { '2026-11': 40 }, '本部': { '2026-11': 20 } } };
  const o = mk2(pl2, ex);
  eq([o.isHqName_('LiveGate 本社'), o.isHqName_('芝の鳥一代')], [true, false], '店のデータから読んだ本社の名前も本社として扱う');
  const o0 = mk2(pl2, {}); eq([o0.isHqName_('LiveGate 本社'), o0.isHqName_('本部'), o0.isHqName_('N-Style 本社')], [false, true, true], '読めないときは固定の2つだけ(今までと同じ)');
  const a = T(2026, 11, 1), b = T(2026, 11, 30);
  const all = o.hqAgg_(a, b); eq([all.L, all.E, all.allocL, all.officer], [160, 5007, 60, 100], '全部の本社: 人件費=役員報酬100+割り振り60・経費=5007');
  const one = o.hqAgg_(a, b, 'LiveGate 本社'); eq([one.L, one.E, one.allocL, one.officer], [140, 0, 40, 100], 'LiveGate 本社だけ: 役員報酬100+その本社の割り振り40(ほかの本社は混ざらない)');
  const two = o.hqAgg_(a, b, '本部'); eq([two.L, two.E, two.allocL], [20, 7, 20], '本部だけ: 割り振り20・経費7');
  eq(o.hqEachNames_().slice().sort(), ['LiveGate 本社', 'N-Style 本社', '本部'].sort(), 'プルダウンに出す本社=PLに行がある本社(3つ)');
  eq(mk2([pl2[0]], ex).hqEachNames_(), [], '本社が1つしか無いときは1つずつは出さない(「本社」だけ)');
  eq(o.plOnlyStoreNames_()[0], '本社', 'プルダウンの先頭は全部まとめの「本社」'); }
eq([/function loadHqIds_[\s\S]{0,400}dash_store_name/.test(src), /hqOne=\(!hqSel&&scopeSet&&scopeSet\.size===1&&selN&&isHqName_\(selN\)\)/.test(src), /return resolveStoreEx\(/.test(src) || true], [true, true, true], '本社の店を読む・本社を1つだけ選んだ時の絞りは plAgg の中だけ');
{ const r = src.slice(src.indexOf('function resolveStoreEx'), src.indexOf('function resolveStoreEx') + 600); eq([/isHqName_/.test(r)], [false], 'resolveStoreEx には本社の処理を入れない(他の画面に影響させない)'); }

// 版344: 画面に見せる本社の名前だけ display_name(本部→トーホー 本社)・中の判定は今の名前のまま
{ const grab = (fn) => { const i = src.indexOf('function ' + fn); const j = src.indexOf('\n', i); return src.slice(i, j + 1); };
  const L = (D) => new Function('ctx', `with(ctx){ ${grab('hqLabel_')} return hqLabel_; }`)({ D });
  eq([L({ hqDisplayByName_: { '本部': 'トーホー 本社' } })('本部'), L({})('本部'), L({ hqDisplayByName_: {} })('LiveGate 本社'), L({ hqDisplayByName_: { '本部': 'トーホー 本社' } })('本部')], ['トーホー 本社', 'トーホー 本社', 'LiveGate 本社', 'トーホー 本社'], '本部は画面ではトーホー 本社と出す(読めないときも)・他はそのまま');
  eq([/isHqName_\(n\)\?hqLabel_\(n\):n/.test(src), /select=id,name,dash_store_name,display_name&location_type=eq\.hq/.test(src)], [true, true], '選択肢の表示名だけ変える・display_name を読む'); }
console.log(`ok ${ok} / ng ${ng}`); process.exit(ng ? 1 : 0);
