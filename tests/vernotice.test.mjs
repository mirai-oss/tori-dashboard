// 新しい版のお知らせの試験（作り物のページ・本番につながない）
import fs from 'fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const a = src.indexOf('const VER_CHECK_MS_'), b = src.indexOf('function verStart_');
const code = src.slice(a, b);
let ok = 0, ng = 0; const eq = (x, y, n) => { if (JSON.stringify(x) === JSON.stringify(y)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(x), JSON.stringify(y)); } };
const mk = (ver, html, opts = {}) => {
  const els = {}; const st = { fetches: [], reloads: 0 };
  const mkEl = () => ({ style: {}, children: [], set innerHTML(v) { this._h = v; }, querySelector: () => ({ set onclick(f) { st.click = f; } }), appendChild() {} , textContent: '' });
  const doc = { hidden: !!opts.hidden, body: { appendChild(e) { els[e.id] = e; } }, getElementById: (id) => els[id] || null, createElement: () => mkEl(), addEventListener() {} };
  const ctx = { document: doc, APP_VER_: ver, location: { href: 'https://x.example/tori-dashboard/', reload: () => { st.reloads++; } }, URL, Date, Math,
    fetch: async (u, o) => { st.fetches.push([u, o]); if (opts.fail) throw new Error('net'); return { ok: true, text: async () => html }; }, els };
  const api = new Function('ctx', `with(ctx){ ${code}; return { verCheck_, verBadgeEnsure_, verNoticeShow_, appVerNum_ }; }`)(ctx);
  return { api, st, els };
};
const page = (v) => `<script src="app.js?v=${v}"></script>`;
// ① 同じ版なら出さない
{ const c = mk('v336', page(336)); await c.api.verCheck_(); eq([c.els['ns-ver-notice'] || null, c.st.fetches.length], [null, 1], '同じ版ならお知らせを出さない'); }
// ② 新しい版があれば出す・index.html だけ読む(DB・APIは使わない)・キャッシュを使わない
{ const c = mk('v336', page(337)); await c.api.verCheck_(); const f = c.st.fetches[0];
  eq([!!c.els['ns-ver-notice'], /index\.html\?_=\d+$/.test(f[0]), f[1].cache], [true, true, 'no-store'], '新しい版があればお知らせ・読むのは index.html だけ・no-store'); }
// ③ 自動では読み直さない（押したときだけ）
{ const c = mk('v336', page(337)); await c.api.verCheck_(); eq(c.st.reloads, 0, '自動では読み直さない'); c.st.click && c.st.click(); eq(c.st.reloads, 1, '押したときだけ1回読み直す'); }
// ④ 隠れているタブでは見に行かない
{ const c = mk('v336', page(337), { hidden: true }); await c.api.verCheck_(); eq(c.st.fetches.length, 0, '隠れているタブでは見に行かない'); }
// ⑤ 通信失敗・版が読めないときは何も出さず例外にならない
{ const c = mk('v336', page(337), { fail: true }); await c.api.verCheck_(); eq(c.els['ns-ver-notice'] || null, null, '通信失敗でも何も出さない');
  const d = mk('v336', '<html>no ver</html>'); await d.api.verCheck_(); eq(d.els['ns-ver-notice'] || null, null, '版が読めなければ何も出さない'); }
// ⑥ 自分の版が読めない(v?)ときは出さない(誤表示の防止)
{ const c = mk('v?', page(337)); await c.api.verCheck_(); eq(c.els['ns-ver-notice'] || null, null, '自分の版が分からないときは出さない'); }
// ⑦ 画面の再描画で消えない(別の要素・document.body 直下・render()の対象外)
eq(/document\.body\.appendChild\(el\)/.test(src.slice(a, b)) && !/ns-ver-notice/.test(src.slice(0, a)), true, 'お知らせは body 直下の別要素(再描画で消えない)');
// ⑧ 10分に1回・±10%・最初もずらす・可視になったとき10分以上たっていれば見る
eq([/VER_CHECK_MS_=600000/.test(src), /VER_CHECK_MS_\*\(0\.9\+Math\.random\(\)\*0\.2\)/.test(src), /VER_CHECK_MS_\*\(0\.3\+Math\.random\(\)\*0\.4\)/.test(src), /Date\.now\(\)-verLastAt_>VER_CHECK_MS_/.test(src)], [true, true, true, true], '10分±10%・最初もずらす・表に戻ったとき10分以上なら');
console.log(`ok ${ok} / ng ${ng}`); process.exit(ng ? 1 : 0);
