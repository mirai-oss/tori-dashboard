/* 試験用の仮の通信（tests/harness）。本番へは1つも通信しない: window.fetch / sendBeacon を全部ここで受け、作り物の数字だけを返す。
   使う場面の切り替えは window.__scn（run.html から操作）。通信の記録は window.__net。 */
(function () {
  var q = new URLSearchParams(location.search);
  window.__net = []; window.__beacons = 0;
  window.__scn = { ver: 1, rev: Number(q.get('rev') || 1), user: q.get('user') || 'A', lat: { home: Number(q.get('lathome') || 700), dash: 500, gas: 600, gasData: 1500 }, fail: { home: 0, dash: 0 }, t0: performance.now() };
  var GAS = 'https://gas.test/exec';
  try {
    if (!localStorage.getItem('toriApiUrl')) localStorage.setItem('toriApiUrl', GAS);
    localStorage.setItem('toriSession', JSON.stringify({ token: 'tk-' + window.__scn.user, account: { id: 'acc-' + window.__scn.user, name: '試験' + window.__scn.user, role: '社長' }, sso: true }));
    var payload = btoa(JSON.stringify({ sub: 'user-' + window.__scn.user })).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    localStorage.setItem('nsportal_session_v1', JSON.stringify({ at: 'h.' + payload + '.s', rt: 'rt' }));
  } catch (e) {}
  var STORES = [{ storeId: 'st-a', storeName: '芝の鳥一代' }, { storeId: 'st-b', storeName: '鳥一代 はなれ' }, { storeId: 'st-c', storeName: '鳥一代 恵比寿' }];
  function visible() { return window.__scn.user === 'B' ? STORES.slice(0, 1) : STORES; }   // 利用者Bは試験店Aだけ見える（見えない店の確認用）
  function days(n) { var out = [], now = new Date(2026, 11, 16); for (var i = 0; i < n; i++) { var d = new Date(now.getTime() - i * 86400000); out.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')); } return out; }
  function dailyRows() { var r = []; visible().forEach(function (s, si) { days(40).forEach(function (d, i) { r.push({ store_id: s.storeId, date: d, net_sales: 100000 + si * 10000 + i * 100 + (window.__scn.rev - 1) * 7, guests_total: 50 + i, cash: 30000 + i, parties_total: 20, parttime_labor_cost: 10000, fulltime_labor_cost: 8000, labor_cost_total: 18000, cogs: 30000 }); }); }); return r; }
  function mediaRows() { var r = []; var medias = ['ぐるなび', 'ホットペッパー', '来店']; visible().forEach(function (s, si) { days(30).forEach(function (d, i) { medias.forEach(function (m, mi) { r.push({ store_id: s.storeId, store_name: s.storeName, biz_date: d, media_raw: m, media_name: m, guests: 10 + mi, parties: 4, net_sales: 5000 + si * 100 + mi * 10 + i + (window.__scn.rev - 1) * 3 }); }); }); }); if (window.__scn.rev > 1) r.push({ store_id: 'st-a', store_name: '芝の鳥一代', biz_date: days(1)[0], media_raw: '新媒体', media_name: '新媒体', guests: 3, parties: 1, net_sales: 777 }); return r; }
  function depRows() { var r = []; visible().forEach(function (s) { days(20).forEach(function (d) { r.push({ store_id: s.storeId, date: d, deposit_amount: 20000 }); }); }); return r; }
  function carryRows() { var r = []; visible().forEach(function (s) { r.push({ store_id: s.storeId, year_month: '2026-12', cash_before: 1000, deposit_before: 0 }); }); return r; }
  function kindRows(k) { return k === 'daily' ? dailyRows() : k === 'media_daily' ? mediaRows() : k === 'deposit_daily' ? depRows() : k === 'deposit_carry' ? carryRows() : []; }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function J(o, status) { return { ok: (status || 200) < 400, status: status || 200, json: async function () { return o; }, text: async function () { return JSON.stringify(o); } }; }
  window.fetch = async function (url, opt) {
    url = String(url); var rec = { t: Math.round(performance.now() - window.__scn.t0), url: url.replace(/\?.*$/, ''), kind: '' }; window.__net.push(rec);
    var body = {}; try { body = opt && opt.body ? JSON.parse(opt.body) : {}; } catch (e) {}
    var sc = window.__scn;
    if (url.indexOf(GAS) === 0) {
      rec.kind = 'gas:' + (body.action || ''); await sleep(body.action === 'data' ? sc.lat.gasData : sc.lat.gas);
      if (body.action === 'version') return J({ ok: true, version: 'v' + sc.ver });
      if (body.action === 'supalogin') return J({ ok: true, token: 'tk-' + sc.user, account: { id: 'acc-' + sc.user, name: '試験' + sc.user, role: '社長' } });
      return J({ ok: true, sheets: {}, rows: [] });
    }
    if (url.indexOf('/auth/v1/user') > 0) { rec.kind = 'auth'; return J({ id: 'user-' + sc.user }); }
    if (url.indexOf('/functions/v1/keiei-api-home') > 0) { rec.kind = 'home'; await sleep(sc.lat.home); if (sc.fail.home) { sc.fail.home--; throw new TypeError('network (試験の失敗)'); } return J({ ok: true, stores: visible(), totals: {}, dataDate: '2026-12-16', asOf: new Date().toISOString() }); }
    if (url.indexOf('/functions/v1/keiei-api-dashboard-summary') > 0) { var k = (body.kinds || [])[0]; rec.kind = 'dash:' + k; await sleep(sc.lat.dash); if (sc.fail.dash) { sc.fail.dash--; return J({ ok: false }, 504); } var rows = kindRows(k), off = body.offset || 0; var o = { ok: true, rows: rows.slice(off, off + 5000), hasMore: off + 5000 < rows.length, nextOffset: off + 5000 }; o.results = {}; o.results[k] = { rows: o.rows, hasMore: o.hasMore, nextOffset: o.nextOffset }; return J(o); }
    if (url.indexOf('/rest/v1/kd_sync_status_v') > 0) { rec.kind = 'kd_sync_status'; return J([{ status: 'success', finished_at: new Date().toISOString() }]); }
    if (url.indexOf('/rest/v1/') > 0 || url.indexOf('/functions/v1/') > 0) { rec.kind = 'other-supabase'; return J([]); }
    rec.kind = 'BLOCKED'; rec.blocked = true; throw new TypeError('試験: 許可していない宛先 ' + url);
  };
  navigator.sendBeacon = function (u) { window.__beacons++; window.__net.push({ t: Math.round(performance.now() - window.__scn.t0), url: String(u).replace(/\?.*$/, ''), kind: 'beacon(not sent)' }); return true; };
  window.NsRealtime = { handlers: {}, on: function (n, f) { this.handlers[n] = f; }, typing: function () { return false; } };
  window.NsForm = window.NsForm || {};
})();
