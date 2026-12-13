/* ===================================================================================
 * 役職・権限ごとの既定（旧シート「DB_権限定義」）をDBへ（2026-12-13 担当A）
 * 使い方: Code.gs の「一番下」に貼り付ける。さらに Code.gs に次の2か所だけ1行ずつ足す（手順書参照）。
 *  ・doGet内の saveAccount の行の下:  if (action === 'saveRoleDefs') return out(roleDefsSave(p, session));
 *  ・getData内の「// ③ BigQuery」の直前:
 *      if (roleDefBackendDb_() && (!only || only.indexOf('権限定義') >= 0) && (!except || except.indexOf('権限定義') < 0)) { try { sheets['権限定義'] = roleDefRowsDb_(); } catch (e) {} }
 * 切替: スクリプトプロパティ ROLEDEF_BACKEND = supabase でDB、無ければ従来のシート。
 * 依存: acctRest_（アカウントのDB化ブロック）
 * =================================================================================== */
function roleDefBackendDb_() { return PropertiesService.getScriptProperties().getProperty('ROLEDEF_BACKEND') === 'supabase'; }

var ROLEDEF_HEADER_ = ['区分', '名称', '表示するタブ', '使える機能'];

// シートの内容（ヘッダー付きの配列）
function roleDefRowsSheet_() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_権限定義');
  var out = [ROLEDEF_HEADER_.slice()];
  if (!sh || sh.getLastRow() < 2) return out;
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues();
  vals.forEach(function (r) {
    if (!String(r[1]).trim()) return;
    out.push([String(r[0] || '権限').trim() || '権限', String(r[1]).trim(), String(r[2] || '').trim(), String(r[3] || '').trim()]);
  });
  return out;
}
// DBの内容（ヘッダー付きの配列。画面が読む形＝シートと同じ）
function roleDefRowsDb_() {
  var list = acctRest_('get', 'dash_role_defaults?select=kind,name,tabs,feats&order=sort_order.asc,kind.asc,name.asc');
  var out = [ROLEDEF_HEADER_.slice()];
  list.forEach(function (r) { out.push([r.kind, r.name, r.tabs || '', r.feats || '']); });
  return out;
}
function roleDefRows_() { return roleDefBackendDb_() ? roleDefRowsDb_() : roleDefRowsSheet_(); }

// 画面からの保存（社長・本部のみ）。rows = [{kind,name,tabs,feats}, ...] の全件。DBを丸ごとこの内容にそろえる
function roleDefsSave(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '権限がありません' };
  if (!roleDefBackendDb_()) return { ok: false, error: '役職・権限の既定はまだシート管理です（DBへの切替前）' };
  var rows = p.rows;
  if (typeof rows === 'string') { try { rows = JSON.parse(rows); } catch (e) { rows = null; } }
  if (!rows || !rows.length) return { ok: false, error: '行がありません（全部消すことはできません）' };
  var seen = {}, send = [];
  for (var i = 0; i < rows.length; i++) {
    var kind = String(rows[i].kind || '').trim(), name = String(rows[i].name || '').trim();
    if (kind !== '権限' && kind !== '役職') return { ok: false, error: (i + 1) + '行目: 区分は「権限」か「役職」です' };
    if (!name) return { ok: false, error: (i + 1) + '行目: 名称が空です' };
    if (kind === '権限' && ['社長', '本部', 'マネージャー', '店舗', '外販'].indexOf(name) < 0) return { ok: false, error: (i + 1) + '行目: 権限の名称は 社長/本部/マネージャー/店舗/外販 のいずれかです' };
    var key = kind + '|' + name;
    if (seen[key]) return { ok: false, error: (i + 1) + '行目: 「' + kind + '・' + name + '」が重複しています' };
    seen[key] = 1;
    send.push({ kind: kind, name: name, tabs: String(rows[i].tabs || '').trim(), feats: String(rows[i].feats || '').trim(), sort_order: i + 1 });
  }
  var oldList = acctRest_('get', 'dash_role_defaults?select=kind,name');
  acctRest_('post', 'dash_role_defaults?on_conflict=kind,name', send, 'resolution=merge-duplicates,return=minimal');
  oldList.forEach(function (o) {
    if (!seen[o.kind + '|' + o.name]) acctRest_('delete', 'dash_role_defaults?kind=eq.' + encodeURIComponent(o.kind) + '&name=eq.' + encodeURIComponent(o.name));
  });
  return { ok: true, rows: roleDefRowsDb_() };
}

// 一度だけ実行: シート → DB へ全件コピー（何度実行しても同じ結果）
function migrateRoleDefsToSupabase() {
  var src = roleDefRowsSheet_();
  if (src.length < 2) { Logger.log('シートが空です。何もしません'); return; }
  var send = [], seen = {};
  for (var i = 1; i < src.length; i++) {
    var kind = src[i][0] === '役職' ? '役職' : '権限', key = kind + '|' + src[i][1];
    if (seen[key]) continue; seen[key] = 1;
    send.push({ kind: kind, name: src[i][1], tabs: src[i][2], feats: src[i][3], sort_order: i });
  }
  acctRest_('post', 'dash_role_defaults?on_conflict=kind,name', send, 'resolution=merge-duplicates,return=minimal');
  compareRoleDefs();
}
// シートとDBが同じか確認（中身は表示しない。件数と一致だけ）
function compareRoleDefs() {
  var a = roleDefRowsSheet_(), b = roleDefRowsDb_();
  var norm = function (rows) { return rows.slice(1).map(function (r) { return [r[0] === '役職' ? '役職' : '権限', r[1], r[2], r[3]].join('\u0001'); }).sort().join('\u0002'); };
  Logger.log('シート ' + (a.length - 1) + '件 / DB ' + (b.length - 1) + '件 → ' + (norm(a) === norm(b) ? '一致' : '不一致あり'));
}
