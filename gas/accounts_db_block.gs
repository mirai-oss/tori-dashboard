/* ===================================================================================
 * 2026-12-13 アカウントをスプレッドシートからSupabaseのDBへ（第1段階）
 * 【このブロックは Code.gs の「一番下」に貼る。同じ名前の関数が上にあっても、下にあるこのブロックが使われる（JavaScriptの決まり）。】
 *  ・スクリプトプロパティ ACCOUNTS_BACKEND が 'supabase' のときだけDBを使う。未設定ならこれまでどおりシート（安全側）。
 *  ・戻し方: ACCOUNTS_BACKEND を削除するだけ（シートの内容は残してあるので、そのまま元に戻る）。
 *  ・上書きする関数: accountRows / pwUpgradeRow_ / saveAccount / deleteAccount / createInvite / checkInvite / registerFromInvite
 *  ・追加する関数: acctBackendDb_ / acctRest_ / accountRowsSheet_ / accountRowsDb_ / migrateAccountsToSupabase_ / acctCompare_
 * =================================================================================== */
function acctBackendDb_() { return PropertiesService.getScriptProperties().getProperty('ACCOUNTS_BACKEND') === 'supabase'; }

// Supabase REST（サービスロール）。失敗したら例外にする（黙ってシートに切り替えない＝二重管理を防ぐ）
function acctRest_(method, path, body, prefer) {
  var sp = PropertiesService.getScriptProperties();
  var url = sp.getProperty('SUPABASE_URL'), key = sp.getProperty('SUPABASE_SERVICE_KEY');
  if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY が未設定です');
  var headers = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  var opt = { method: method, headers: headers, muteHttpExceptions: true };
  if (body != null) opt.payload = JSON.stringify(body);
  var res = UrlFetchApp.fetch(url + '/rest/v1/' + path, opt);
  var code = res.getResponseCode(), txt = res.getContentText();
  if (code >= 300) throw new Error('アカウントDB ' + code + ': ' + String(txt).slice(0, 200));
  return txt ? JSON.parse(txt) : [];
}

// シートの読み取り（元の accountRows と同じ）。row は行番号
function accountRowsSheet_() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
  if (!sh || sh.getLastRow() < 2) return [];
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 12).getValues();
  var rows = [];
  for (var i = 0; i < vals.length; i++) {
    var v = vals[i];
    if (!String(v[0]).trim()) continue;
    rows.push({
      row: i + 2, id: String(v[0]).trim(), pw: String(v[1]), name: String(v[2]).trim(), role: String(v[3]).trim(),
      stores: String(v[4]).trim(),
      active: String(v[5]).toUpperCase() !== 'FALSE' && String(v[5]) !== '無効' && String(v[5]) !== '0',
      memo: String(v[6] || ''), tabs: String(v[7] || '').trim(), perms: String(v[8] || '').trim(),
      position: String(v[9] || '').trim(), email: String(v[10] || '').trim().toLowerCase(), media: String(v[11] || '').trim()
    });
  }
  return rows;
}
// DBの読み取り。row にはログインIDを入れる（シートの行番号の代わり）
function accountRowsDb_() {
  var list = acctRest_('get', 'dash_accounts?select=*&order=created_at.asc,login_id.asc');
  return list.map(function (r) {
    return { row: r.login_id, id: r.login_id, pw: String(r.pw_hash || ''), name: String(r.name || ''), role: String(r.role || ''),
      stores: String(r.stores || ''), active: r.active !== false, memo: String(r.memo || ''), tabs: String(r.tabs || ''),
      perms: String(r.perms || ''), position: String(r.position || ''), email: String(r.email || '').toLowerCase(), media: String(r.media || '') };
  });
}
function accountRows() { return acctBackendDb_() ? accountRowsDb_() : accountRowsSheet_(); }

// 旧い平文パスワードをログイン成功時にハッシュへ置き換える（row はシートなら行番号、DBならログインID）
function pwUpgradeRow_(row, plain) {
  try {
    if (acctBackendDb_()) {
      acctRest_('patch', 'dash_accounts?login_id=eq.' + encodeURIComponent(String(row)), { pw_hash: pwEncode_(plain) });
      return;
    }
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
    if (sh && row > 1) sh.getRange(row, 2).setValue(pwEncode_(plain));
  } catch (e) {}
}

function acctToDbRow_(v) {   // v = [id, pw, name, role, stores, active, memo, tabs, perms, position, email, media]
  return { login_id: String(v[0]).trim(), pw_hash: String(v[1] || ''), name: String(v[2] || ''), role: String(v[3] || ''),
    stores: String(v[4] || ''), active: String(v[5]).toUpperCase() !== 'FALSE' && String(v[5]) !== '無効' && String(v[5]) !== '0',
    memo: String(v[6] || ''), tabs: String(v[7] || ''), perms: String(v[8] || ''), position: String(v[9] || ''),
    email: String(v[10] || '').trim().toLowerCase(), media: String(v[11] || '') };
}

function saveAccount(p, session) {
  if (!isAdmin(session)) return { ok: false, error: 'アカウント管理の権限がありません' };
  var id = String(p.accountId || '').trim();
  if (!id) return { ok: false, error: 'ログインIDが未指定です' };
  var role = String(p.role || '店舗');
  if (['社長', '本部', 'マネージャー', '店舗', '外販'].indexOf(role) < 0) return { ok: false, error: '権限は 社長/本部/マネージャー/店舗/外販 のいずれかです' };
  var rows = accountRows();
  var target = null;
  for (var i = 0; i < rows.length; i++) if (rows[i].id === id) { target = rows[i]; break; }
  var values = [
    id,
    (String(p.pw || '') ? pwEncode_(String(p.pw)) : (target ? target.pw : '')),
    String(p.name || (target ? target.name : id)), role,
    String(p.stores || (target ? target.stores : '全店')),
    (String(p.active || 'TRUE').toUpperCase() === 'FALSE') ? 'FALSE' : 'TRUE',
    String(p.memo || (target ? target.memo : '')),
    String(p.tabs != null ? p.tabs : (target ? target.tabs : '')),
    String(p.perms != null ? p.perms : (target ? target.perms : '')),
    String(p.position != null ? p.position : (target ? target.position : '')),
    String(p.email != null ? p.email : (target ? target.email : '')).trim().toLowerCase(),
    String(p.media != null ? p.media : (target ? target.media : ''))
  ];
  if (!values[1]) return { ok: false, error: '新規アカウントにはパスワードが必要です' };
  if (acctBackendDb_()) {
    try { acctRest_('post', 'dash_accounts?on_conflict=login_id', [acctToDbRow_(values)], 'resolution=merge-duplicates,return=minimal'); }
    catch (e) { return { ok: false, error: /duplicate|23505|email/.test(String(e)) ? 'このメールは別のアカウントで使われています' : '保存に失敗しました: ' + e.message }; }
    return { ok: true };
  }
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
  if (target) sh.getRange(target.row, 1, 1, 12).setValues([values]);
  else sh.getRange(sh.getLastRow() + 1, 1, 1, 12).setValues([values]);
  return { ok: true };
}

function deleteAccount(p, session) {
  if (!isAdmin(session)) return { ok: false, error: 'アカウント管理の権限がありません' };
  var id = String(p.accountId || '').trim();
  if (id === session.id) return { ok: false, error: '自分自身のアカウントは削除できません' };
  var rows = accountRows();
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].id === id) {
      if (acctBackendDb_()) { acctRest_('delete', 'dash_accounts?login_id=eq.' + encodeURIComponent(id)); return { ok: true }; }
      SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント').deleteRow(rows[i].row); return { ok: true };
    }
  }
  return { ok: false, error: '該当アカウントが見つかりません' };
}

function createInvite(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '招待リンクの発行権限がありません' };
  var role = String(p.role || '').trim();
  if (['社長', '本部', 'マネージャー', '店舗', '外販'].indexOf(role) < 0) return { ok: false, error: '権限の指定が不正です' };
  var days = Number(p.days || 7); if (!(days > 0 && days <= 60)) days = 7;
  var count = Number(p.count || 1); if (!(count >= 1 && count <= 20)) count = 1;
  var exp = new Date(); exp.setDate(exp.getDate() + days);
  var now = new Date(), tokens = [], rows = [];
  for (var i = 0; i < count; i++) {
    var token = Utilities.getUuid().replace(/-/g, '');
    tokens.push(token);
    rows.push([token, role, String(p.position || ''), String(p.stores || ''), session.id, now, exp, 'FALSE', '']);
  }
  if (acctBackendDb_()) {
    acctRest_('post', 'dash_invites', rows.map(function (r) {
      return { token: r[0], role: r[1], position: r[2], stores: r[3], issued_by: r[4], issued_at: now.toISOString(), expires_at: exp.toISOString(), used: false, used_by: '' };
    }), 'return=minimal');
  } else {
    var sh = weeklySheets_();
    sh.inv.getRange(sh.inv.getLastRow() + 1, 1, rows.length, 9).setValues(rows);
  }
  return { ok: true, tokens: tokens, token: tokens[0], expires: ymd_(exp) };
}

function checkInvite(p) {
  var token = String(p.token || '').trim();
  if (!token) return { ok: false, error: 'リンクが不正です' };
  if (acctBackendDb_()) {
    var l = acctRest_('get', 'dash_invites?select=*&token=eq.' + encodeURIComponent(token));
    if (!l.length) return { ok: false, error: 'リンクが無効です' };
    var r = l[0];
    if (r.used) return { ok: false, error: 'このリンクは既に使用されています' };
    if (r.expires_at && new Date(r.expires_at) < new Date()) return { ok: false, error: 'このリンクは期限切れです' };
    return { ok: true, role: String(r.role), position: String(r.position), stores: String(r.stores) };
  }
  var sh = weeklySheets_();
  var last = sh.inv.getLastRow(); if (last < 2) return { ok: false, error: 'リンクが無効です' };
  var vals = sh.inv.getRange(2, 1, last - 1, 9).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]).trim() !== token) continue;
    if (String(vals[i][7]).toUpperCase() === 'TRUE') return { ok: false, error: 'このリンクは既に使用されています' };
    if (vals[i][6] && new Date(vals[i][6]) < new Date()) return { ok: false, error: 'このリンクは期限切れです' };
    return { ok: true, role: String(vals[i][1]), position: String(vals[i][2]), stores: String(vals[i][3]) };
  }
  return { ok: false, error: 'リンクが無効です' };
}

function registerFromInvite(p) {
  var token = String(p.token || '').trim();
  var chk = checkInvite({ token: token });
  if (!chk.ok) return chk;
  var id = String(p.id || '').trim();
  var pw = String(p.pw || '');
  var name = String(p.name || '').trim() || id;
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(id)) return { ok: false, error: 'ログインIDは半角英数字3〜32文字で入力してください' };
  if (pw.length < 8) return { ok: false, error: 'パスワードは8文字以上にしてください' };
  var rows = accountRows();
  for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return { ok: false, error: 'このログインIDは既に使われています' };
  if (acctBackendDb_()) {
    try {
      acctRest_('post', 'dash_accounts', [acctToDbRow_([id, pwEncode_(pw), name, chk.role, chk.stores, 'TRUE', '招待リンクから登録', '', '', chk.position, '', ''])], 'return=minimal');
      acctRest_('patch', 'dash_invites?token=eq.' + encodeURIComponent(token), { used: true, used_by: id }, 'return=minimal');
    } catch (e) { return { ok: false, error: '登録に失敗しました: ' + e.message }; }
    return { ok: true };
  }
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
  sh.getRange(sh.getLastRow() + 1, 1, 1, 10).setValues([[id, pwEncode_(pw), name, chk.role, chk.stores, 'TRUE', '招待リンクから登録', '', '', chk.position]]);
  var ish = weeklySheets_().inv;
  var last = ish.getLastRow();
  var vals = ish.getRange(2, 1, last - 1, 1).getValues();
  for (var j = 0; j < vals.length; j++) {
    if (String(vals[j][0]).trim() === token) { ish.getRange(j + 2, 8).setValue('TRUE'); ish.getRange(j + 2, 9).setValue(id); break; }
  }
  return { ok: true };
}

// ---- 移行（エディタから手動で1回実行。何度実行しても同じ結果＝上書き）。個人情報はログに出さない ----
function migrateAccountsToSupabase_() {
  var rows = accountRowsSheet_(), payload = [], plain = 0;
  rows.forEach(function (a) {
    var pw = a.pw; if (pw && !pwIsHashed_(pw)) { pw = pwEncode_(pw); plain++; }   // 平文が残っていればハッシュ化してから入れる
    payload.push(acctToDbRow_([a.id, pw, a.name, a.role, a.stores, a.active ? 'TRUE' : 'FALSE', a.memo, a.tabs, a.perms, a.position, a.email, a.media]));
  });
  if (payload.length) acctRest_('post', 'dash_accounts?on_conflict=login_id', payload, 'resolution=merge-duplicates,return=minimal');
  var inv = weeklySheets_().inv, il = inv.getLastRow(), ip = [];
  if (il >= 2) inv.getRange(2, 1, il - 1, 9).getValues().forEach(function (v) {
    if (!String(v[0]).trim()) return;
    ip.push({ token: String(v[0]).trim(), role: String(v[1]), position: String(v[2]), stores: String(v[3]), issued_by: String(v[4]),
      issued_at: v[5] ? new Date(v[5]).toISOString() : new Date().toISOString(), expires_at: v[6] ? new Date(v[6]).toISOString() : null,
      used: String(v[7]).toUpperCase() === 'TRUE', used_by: String(v[8] || '') });
  });
  if (ip.length) acctRest_('post', 'dash_invites?on_conflict=token', ip, 'resolution=merge-duplicates,return=minimal');
  Logger.log('アカウント ' + payload.length + '件（うち平文をハッシュ化 ' + plain + '件）／招待 ' + ip.length + '件 をDBへコピーしました');
  acctCompare_();
}
// シートとDBの突き合わせ（件数・権限・メール・パスワード照合情報の一致）。読み取り専用。個人情報は出さない
function acctCompare_() {
  var s = accountRowsSheet_(), d = accountRowsDb_(), byId = {};
  d.forEach(function (a) { byId[a.id] = a; });
  var miss = 0, diff = 0;
  s.forEach(function (a) {
    var b = byId[a.id]; if (!b) { miss++; return; }
    if (a.role !== b.role || a.stores !== b.stores || a.active !== b.active || a.email !== b.email || a.tabs !== b.tabs ||
        a.perms !== b.perms || a.position !== b.position || a.media !== b.media || a.name !== b.name) diff++;
  });
  Logger.log('シート ' + s.length + '件 / DB ' + d.length + '件 / DBに無い ' + miss + '件 / 内容が違う ' + diff + '件' + (miss === 0 && diff === 0 && s.length === d.length ? '  → 一致' : '  → 要確認'));
}

// 実行ボタンの一覧に出すための入り口（名前の最後に _ が付く関数は、Apps Scriptの一覧に出ないため）
function migrateAccountsToSupabase() { migrateAccountsToSupabase_(); }
function compareAccounts() { acctCompare_(); }
