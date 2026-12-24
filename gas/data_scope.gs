// ================== 担当店だけのアカウントに返すデータの絞り込み（2026-12-23） ==================
// action=data は、担当店舗が「全店」でない人には、下の表に従って絞って返す。全店の人は何も変えない。
//   STORE=担当店の行だけ／ALL=そのまま／表に無いシート=見出しの行だけ
//   表に無いもの: 招待・科目対応・補助科目・タスクキュー など。店の列が無い明細時間帯・明細商品も見出しだけ
var DATA_SCOPE_ = {
  'daily': 'STORE', 'media': 'STORE', 'deposit': 'STORE', '入金備考': 'STORE', '借入返済元金': 'STORE',
  '目標': 'STORE', '目標月次': 'STORE', '単価設定': 'STORE', '予約': 'STORE', 'review': 'STORE', 'dinii': 'STORE',
  'PL': 'STORE', 'pl': 'STORE', 'スポット人件費': 'STORE', '広告': 'STORE', '広告効果': 'STORE', '明細店舗': 'STORE', '明細時間帯': 'STORE', '明細商品': 'STORE',
  '週報': 'STORE', '週報回答': 'STORE', '週報FB': 'STORE', '仕入れ移動申請': 'STORE',
  '営業時間': 'ALL', '席マスタ': 'ALL', '週報テンプレート': 'ALL', '店舗ID対応': 'ALL', '店舗名対応': 'ALL', '店舗親子': 'ALL',
  '祝日': 'ALL', '媒体マスタ': 'ALL', 'プランマスタ': 'ALL', '広告店舗マスタ': 'ALL', '媒体分類': 'ALL', '広告除外設定': 'ALL',
  '仕入れ移動品目マスタ': 'ALL', '会場店舗': 'ALL', 'イベント': 'ALL', '権限定義': 'ALL', '明細カバレッジ': 'ALL', '媒体手数料設定': 'ALL'
};

// 担当店かどうかを判定する関数を返す。全店の人（絞らない人）は null。
function dataScopeMatcher_(session) {
  var label = String(session && session.stores || '').trim();
  var role = String(session && session.role || '');
  if (label === '全店' || (!label && (role === '社長' || role === '本部'))) return null;

  var memo = {};
  // 「〇〇店」と「〇〇」の表記ゆれを同じ店にする
  function key(n) { return storeKey_(n).replace(/店$/, ''); }
  function keysOf(name) {
    var n = String(name == null ? '' : name).trim();
    if (!n) return [];
    if (!Object.prototype.hasOwnProperty.call(memo, n)) {
      var keys = [key(n)];
      try { keys.push(key(resolveAdStore_(n)), key(resolveAdStore_(n.replace(/店$/, '')))); } catch (e) {}
      memo[n] = keys;
    }
    return memo[n];
  }
  var allow = {};
  label.split(/[,、]/).forEach(function (s) { keysOf(s).forEach(function (k) { if (k) allow[k] = true; }); });
  // セルに「A店, B店」と複数あるときは、どれか1つが担当店なら残す
  return function (cell) {
    return String(cell == null ? '' : cell).split(/[,、]/).some(function (s) {
      return keysOf(s).some(function (k) { return !!k && allow[k] === true; });
    });
  };
}

// 入金の繰越（depositCarry）も、担当店の行だけにする。行の形は [店舗名, 現金合計, 入金合計]
function dataScopeCarry_(rows, session) {
  var mine = dataScopeMatcher_(session);
  return mine ? rows.filter(function (r) { return mine(r[0]); }) : rows;
}

function dataScopeFilter_(sheets, session) {
  var mine = dataScopeMatcher_(session);
  if (!mine) return;

  // 見出しの行（広告の表は説明の行が上にある）と、店の列を探す
  function storeColumn(v) {
    for (var i = 0; i < Math.min(10, v.length); i++) {
      for (var c = 0; c < v[i].length; c++) {
        var h = String(v[i][c]).trim();
        if (h === '店舗' || h === '店舗名') return { row: i, col: c };
      }
    }
    return null;
  }
  function colOf(row, name) {
    for (var c = 0; c < row.length; c++) if (String(row[c]).trim() === name) return c;
    return -1;
  }

  // 自分の担当店の週報（と自分が出した週報）のID。回答・FBはこのIDで絞る
  var weekIds = null;
  function allowedWeekIds() {
    if (weekIds) return weekIds;
    weekIds = {};
    var v = sheets['週報'];
    if (!v) {
      var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_週報');
      v = sh ? readSheet(sh, 0, '週報') : [];
    }
    var at = storeColumn(v);
    if (!at) return weekIds;
    var idCol = colOf(v[at.row], 'ID'), byCol = colOf(v[at.row], '投稿者ID');
    if (idCol < 0) return weekIds;
    v.slice(at.row + 1).forEach(function (r) {
      var own = byCol >= 0 && session.id && String(r[byCol]) === String(session.id);
      if (own || mine(r[at.col])) weekIds[String(r[idCol])] = true;
    });
    return weekIds;
  }
  if (sheets['週報回答'] || sheets['週報FB']) { try { allowedWeekIds(); } catch (e) { weekIds = {}; } }  // 週報を絞る前に作る

  function filterOne(key) {
    var rule = Object.prototype.hasOwnProperty.call(DATA_SCOPE_, key) ? DATA_SCOPE_[key] : '';
    if (rule === 'ALL') return;
    var v = sheets[key];
    if (!Array.isArray(v)) { sheets[key] = []; return; }  // 思わぬ形は返さない
    if (!v.length) return;
    var headerOnly = v.slice(0, 1);
    if (rule !== 'STORE') { sheets[key] = headerOnly; return; }

    if (key === '週報回答' || key === '週報FB') {
      var w = v[0] ? colOf(v[0], '週報ID') : -1;
      if (w < 0) { sheets[key] = headerOnly; return; }
      sheets[key] = [v[0]].concat(v.slice(1).filter(function (r) { return allowedWeekIds()[String(r[w])] === true; }));
      return;
    }
    if (key === '仕入れ移動申請') {  // 見出しの行が無い表: 4列目=移動元、5列目=移動先
      sheets[key] = v.filter(function (r) { return mine(r[3]) || mine(r[4]); });
      return;
    }
    var at = storeColumn(v);
    if (!at) { sheets[key] = headerOnly; return; }
    var by = key === '週報' ? colOf(v[at.row], '投稿者ID') : -1;
    var rows = v.slice(at.row + 1).filter(function (r) {
      return mine(r[at.col]) || (by >= 0 && !!session.id && String(r[by]) === String(session.id));
    });
    if (key === 'dinii') {
      var li = colOf(v[at.row], 'LINE ID');
      if (li >= 0) rows = rows.map(function (r) { var o = r.slice(); o[li] = ''; return o; });
    }
    sheets[key] = v.slice(0, at.row + 1).concat(rows);
  }
  // 1つのシートで失敗しても画面全体は止めない。失敗したシートは見出しの行だけにする
  Object.keys(sheets).forEach(function (key) {
    try { filterOne(key); }
    catch (e) {
      console.error('dataScopeFilter_ ' + key + ': ' + e);
      sheets[key] = Array.isArray(sheets[key]) ? sheets[key].slice(0, 1) : [];
    }
  });
}

