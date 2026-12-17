// 読み直し軽量化 1回目の試験: 同時の数の上限・401で止める/戻る・全読み込み中は重ねない
import fs from 'fs';
const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('not found ' + a); return src.slice(i, j); };
const code = cut('const DASH_CONC_', '// F1-b/c');
let ok = 0, ng = 0; const eq = (a, b, n) => { if (JSON.stringify(a) === JSON.stringify(b)) { ok++; console.log('ok', n); } else { ng++; console.log('NG', n, JSON.stringify(a), JSON.stringify(b)); } };
const mk = (handler) => {
  const st = { active: 0, maxActive: 0, calls: 0, order: [] };
  const ctx = { nowMs_: () => Date.now(), D: {}, document: { querySelector: () => null }, connBadge: () => '', DASH_SUMMARY_API_URL: 'x', SSO_SUPA_KEY: 'k', portalAccessToken: async () => { st.tokenCalls = (st.tokenCalls || 0) + 1; return 'jwt'; }, AbortController, st,
    fetch: async (u, o) => { st.calls++; st.active++; st.maxActive = Math.max(st.maxActive, st.active); const body = JSON.parse(o.body); st.order.push(body.kinds[0]); try { return await handler(body, st); } finally { st.active--; } } };
  return Object.assign(ctx, new Function('ctx', `with(ctx){ ${code}; return { dashSummaryPaged_, dashSlot_, dashCall_, authStopped_, onAuth401_, clearAuthStop_ }; }`)(ctx));
};
const okRes = (rows, kind = 'a') => ({ ok: true, status: 200, json: async () => ({ ok: true, results: { [kind]: { rows, hasMore: false } } }) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ① 同時の数は4まで・先着順で全部出る
{ const c = mk(async (b) => { await sleep(20); return okRes([{ k: b.kinds[0] }], b.kinds[0]); });
  const ks = Array.from({ length: 14 }, (_, i) => 'k' + i); const rs = await Promise.all(ks.map((k) => c.dashSummaryPaged_(k, 0)));
  eq([c.st.maxActive, c.st.calls, rs.every((r) => Array.isArray(r) && r.length === 1), c.st.order.join()], [5, 14, true, ks.join()], '14本を同時5本まで・先着順・全部返る'); }
// ② 止まった1本が席を取り続けない: (120秒の打ち切りは構造で確認)
eq(/setTimeout\(\(\)=>ctl\.abort\(\),timeoutMs\)/.test(code) && /dashCall_\(\(\)=>Object\.assign\(\{ kinds:\[kind\], limit:5000, offset \}, months\?\{months\}:\{\}, extra\|\|\{\}\), jwt, 120000\)/.test(code), true, '1本ごとに120秒で打ち切り(席を取ってから数える・席が詰まらない)');
// ③ 401: 1本目が401 → 以後の呼び出しは出さない・案内の印が付く
{ let n = 0; const c = mk(async () => { n++; return { ok: false, status: 401, json: async () => ({ ok: false, error: 'unauthorized' }) }; });
  const r1 = await c.dashSummaryPaged_('a', 0); const calls1 = c.st.calls;
  const r2 = await c.dashSummaryPaged_('b', 0); const r3 = await c.dashSummaryPaged_('c', 0);
  eq([r1, r2, r3, calls1, c.st.calls, c.D.authLost_, c.D.dashEmptyWhy_], [null, null, null, 2, 2, true, 'http_401'], '401は1回だけ取り直して2回目も401なら止める(以後は呼ばない)・案内の印'); 
  // ④ 再ログイン(afterLogin相当 clearAuthStop_)・手動更新でページを開き直さず戻る
  c.clearAuthStop_(); eq([c.authStopped_(), c.D.authLost_], [false, false], '再ログイン/更新で停止が解ける');
  eq(/function afterLogin\(\)\{\s*clearAuthStop_\(\)/.test(src) && /refresh\(\)\{ if\(S\.auth&&\(S\.auth\.token\|\|S\.auth\.provisional\)\)\{ clearAuthStop_\(\)/.test(src), true, 'afterLogin と 更新ボタン が停止を解く');
}
// ⑤ 5分たてば、1本だけ試す。通れば印が外れる
{ let status = 401; const c = mk(async () => status === 401 ? { ok: false, status: 401, json: async () => ({ ok: false }) } : okRes([1]));
  await c.dashSummaryPaged_('a', 0); const t = Date.now(); c.D.authStopUntil_ = t - 1; status = 200; const r = await c.dashSummaryPaged_('a', 0);
  eq([Array.isArray(r), c.D.authLost_], [true, false], '5分後の1本が通れば、ログイン切れの印が外れる'); }
// ⑥ 全データ読み込み中は定期の確認が重ならない（構造）
eq(/async function fetchDataFast\(opts\)\{ const run=\{ t:Date\.now\(\) \}; fdfRuns_\.add\(run\)/.test(src) && /if\(fdfBusy_\(\)\) return;/.test(src), true, '全読み込み中は syncIfChanged が重ならない');
// ⑦ 版の記録: 成功の行の errType に版を入れ、失敗の行は種類のまま
eq(/errType:errType\|\|\(ok\?APP_VER_:''\)/.test(src), true, '成功の記録に版(errType=v◯◯◯)');

// ⑧(司令塔の指摘①) 止まった通信が1本あっても、5分を過ぎれば無視して定期の確認が動く
{ const fcode = cut('const fdfRuns_', 'async function fetchDataFastBody_'); const f = new Function('Date', `${fcode}; return { fdfRuns_, fdfBusy_ };`);
  let now = 1000000; const fake = { now: () => now }; const { fdfRuns_, fdfBusy_ } = f(fake);
  const run = { t: now }; fdfRuns_.add(run); const a1 = fdfBusy_(); now += 4 * 60000; const a2 = fdfBusy_(); now += 2 * 60000; const a3 = fdfBusy_();
  eq([a1, a2, a3], [true, true, false], '止まった読み込みは5分で無視(動いている間は重ねない)'); }
// ⑨(指摘②) 席待ちが打ち切り時間を超えても、席を取ってから数えるので失敗にならない
{ const c = mk(async (b) => { await sleep(b.kinds[0].startsWith('hold') ? 400 : 20); return okRes([1], b.kinds[0]); });
  const holds = Array.from({ length: 5 }, (_, i) => c.dashCall_(() => ({ kinds: ['hold' + i] }), 'jwt', 150));   // 5席を400ms塞ぐ(打ち切り150msより長い)
  await sleep(10);
  const t = Date.now(); const waiter = await c.dashCall_(() => ({ kinds: ['fast'] }), 'jwt', 150);   // 席待ち≈390ms>150ms でも成功する
  const hs = await Promise.all(holds);
  eq([waiter.res.ok, waiter.errType, waiter.ms < 150, Date.now() - t > 150, hs.map((h) => h.errType).join('')], [true, '', true, true, 'timeoutNaNNaN'.slice(0, 0)], '席待ちの時間は打ち切りに数えない(待ち>150msでも成功・所要は待ちを除く)'); }
// ⑩(指摘③) 1回目だけ401・2回目は200 → 止めずに通る。2回続けて401のときだけ止める
{ let n = 0; const c = mk(async (b) => { n++; return n === 1 ? { ok: false, status: 401, json: async () => ({ ok: false }) } : okRes([7], b.kinds[0]); });
  const r = await c.dashSummaryPaged_('a', 0); eq([r, c.D.authLost_ || false, c.st.tokenCalls], [[7], false, 2], '1回目だけ401→トークンを取り直して2回目で通る・止めない'); }
// 席を取ったあとにもう一度ログイン切れを見る: 止まった後に席を取った本は出さない
{ let n = 0; const c = mk(async () => { n++; await sleep(30); return { ok: false, status: 401, json: async () => ({ ok: false }) }; });
  const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => c.dashSummaryPaged_('k' + i, 0)));
  eq([c.st.calls < 24, rs.every((r) => r === null), c.D.authLost_], [true, true, true], '401で止まったあと、席待ちの本は出さない(24本→数本)'); console.log('  実際に出した本数:', c.st.calls); }
// ⑪(指摘⑤) 席は待っている本に直接渡されるので、どんな順でも同時は5本を超えない
{ const c = mk(async () => { await sleep(1 + Math.floor(Math.random() * 15)); return okRes([1], 'z'); });
  await Promise.all(Array.from({ length: 80 }, (_, i) => c.dashSummaryPaged_('z', 0))); eq(c.st.maxActive <= 5, true, '80本を投げても同時は5本以内(席の受け渡し)'); }

// ⑫(司令塔の追加) portalAccessToken: 期限を手元で見る・取り直しは1本・消すのは無効がはっきりしたときだけ
{
  const pcode = cut('function jwtExpMs_', 'async function trySilentPortalLogin');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const jwt = (expMs) => 'h.' + b64({ exp: Math.floor(expMs / 1000) }) + '.s';
  const mkp = (stored, fetchImpl) => {
    const ls = { v: stored ? JSON.stringify(stored) : null, removed: 0 };
    const st = { fetches: 0, urls: [] };
    const ctx = { PORTAL_LS_KEY: 'k', SSO_SUPA_URL: 'u', SSO_SUPA_KEY: 'a', atob: (x) => Buffer.from(x, 'base64').toString('binary'), Date,
      portalSession: () => (ls.v ? JSON.parse(ls.v) : null),
      localStorage: { setItem: (k, v) => { ls.v = v; }, removeItem: () => { ls.v = null; ls.removed++; } },
      fetch: async (u, o) => { st.fetches++; st.urls.push(u); return fetchImpl(u, o, st); } };
    const api = new Function('ctx', `with(ctx){ ${pcode}; return { portalAccessToken }; }`)(ctx);
    return { api, ls, st };
  };
  const R = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const hour = 3600000;
  // (a) 余裕があれば通信ゼロ（14本呼んでも0回）
  { const t = jwt(Date.now() + hour); const { api, st } = mkp({ at: t, rt: 'r' }, () => R(200, {}));
    const rs = await Promise.all(Array.from({ length: 14 }, () => api.portalAccessToken()));
    eq([rs.every((x) => x === t), st.fetches], [true, 0], '期限に余裕があれば確認の通信は0回(14本でも)'); }
  // (b) 期限切れ間近→14本同時でも取り直しは1本
  { const old = jwt(Date.now() + 30000), fresh = jwt(Date.now() + hour);
    const { api, st } = mkp({ at: old, rt: 'r' }, async () => { await sleep(30); return R(200, { access_token: fresh, refresh_token: 'r2', user: { id: 'u' } }); });
    const rs = await Promise.all(Array.from({ length: 14 }, () => api.portalAccessToken()));
    eq([rs.every((x) => x === fresh), st.fetches], [true, 1], '14本同時でも取り直しは1本・全員が同じ新しいトークン'); }
  // (c-1) 500番台・429・通信切れでは消さない
  for (const [name, impl] of [['500', () => R(500, {})], ['503', () => R(503, {})], ['429', () => R(429, {})], ['通信切れ', () => { throw new Error('net'); }]]) {
    const old = jwt(Date.now() + 30000); const { api, ls } = mkp({ at: old, rt: 'r' }, impl);
    const r = await api.portalAccessToken(); eq([ls.removed, r], [0, old], `${name}ではログイン情報を消さない(期限内の今のトークンで続ける)`); }
  // (c-2) 期限が過ぎていて取り直せない: 消さずにnull
  { const dead = jwt(Date.now() - 1000); const { api, ls } = mkp({ at: dead, rt: 'r' }, () => R(500, {})); const r = await api.portalAccessToken(); eq([ls.removed, r], [0, null], '期限切れ+500でも消さない(nullを返すだけ)'); }
  // (c-3) invalid_grant / refresh_token_not_found(400/401)では消す
  for (const [st, body] of [[400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token: Already Used' }], [400, { code: 400, error_code: 'refresh_token_not_found', msg: 'x' }], [401, { error: 'invalid_grant' }]]) {
    const { api, ls } = mkp({ at: jwt(Date.now() + 30000), rt: 'r' }, () => R(st, body)); const r = await api.portalAccessToken(); eq([ls.removed, r], [1, null], `${st} ${body.error || body.error_code} では消す`); }
  // 400でも理由が無効でなければ消さない
  { const { api, ls } = mkp({ at: jwt(Date.now() + 30000), rt: 'r' }, () => R(400, { error: 'bad_request', msg: 'malformed' })); await api.portalAccessToken(); eq(ls.removed, 0, '400でも無効と分からない理由なら消さない'); }
  // (d) 失敗したが、ほかのタブが先に新しい鍵を保存していたらそれを使う(消さない)
  { const oldT = jwt(Date.now() + 30000), otherT = jwt(Date.now() + hour);
    const { api, ls } = mkp({ at: oldT, rt: 'r1' }, async () => { ls.v = JSON.stringify({ at: otherT, rt: 'r2' }); return R(400, { error: 'invalid_grant' }); });
    const r = await api.portalAccessToken(); eq([r, ls.removed], [otherT, 0], '別のタブが先に更新済みなら、それを使い消さない'); }
  // force: 失敗したのと違うトークンが保存済みなら通信せずそれを使う／同じなら取り直す
  { const oldT = jwt(Date.now() + hour), newT = jwt(Date.now() + 2 * hour);
    const a = mkp({ at: newT, rt: 'r' }, () => R(200, {})); const r1 = await a.api.portalAccessToken(true, oldT); eq([r1, a.st.fetches], [newT, 0], 'force: 別のタブが更新済みなら通信せずそれを使う');
    const fresh = jwt(Date.now() + 3 * hour); const b = mkp({ at: oldT, rt: 'r' }, () => R(200, { access_token: fresh, refresh_token: 'r3' })); const r2 = await b.api.portalAccessToken(true, oldT); eq([r2, b.st.fetches, b.st.urls[0].includes('refresh_token')], [fresh, 1, true], 'force: 同じトークンなら(期限に余裕があっても)強制で取り直す・/auth/v1/user には行かない'); }
}
console.log(`ok ${ok} / ng ${ng}`); process.exit(ng ? 1 : 0);
