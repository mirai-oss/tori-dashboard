/* =====================================================================
 * 鳥一代グループ 経営ダッシュボード
 *  - 4権限ログイン（社長 / 本部 / マネージャー / 店舗）
 *  - Googleスプレッドシート(GAS API)からのリアルタイム取得（自動更新）
 *  - CSV / PDF エクスポート
 *  - 全店比較・入金管理（月次日別）・広告管理（シート追加で自動拡張）
 * ===================================================================== */
'use strict';

/* =====================================================================
 * ★本番デプロイ設定★
 * 下の '' の中に、GASウェブアプリのURL（…/exec）を貼り付けると、
 * このダッシュボードを開いた全員（PC・スマホ）が自動でスプレッドシートに
 * 接続されます（各自が接続設定を入力する必要がなくなります）。
 * 例: const DEFAULT_API_URL = 'https://script.google.com/macros/s/XXXX/exec';
 * 空のままなら、従来どおり各ブラウザの接続設定（社長のみ）で設定します。
 * ===================================================================== */
const DEFAULT_API_URL = 'https://script.google.com/macros/s/AKfycbwW0qhyEr0-uQWTaLg7MkQhurHq6wMoaOKL7uCCnI_bgnAsGB5-auqG_dm_Q9uJc3Kc/exec';
// 🚨自動移行（2026-09-02）: `apiUrl()`は「各自の接続設定」（localStorage.toriApiUrl）を
// DEFAULT_API_URLより優先する設計のため、GASプロジェクト移行（2026-09-02・旧プロジェクトが
// バージョン上限200到達）より前に誰かが接続設定で旧URLを保存していたブラウザは、DEFAULT_API_URLを
// 何度更新しても永遠に旧URL（今は動かない）を使い続けてしまう。ユーザー報告「予約管理が読み込み中の
// まま止まる・何をしても変わらない」の真因がこれだった（実機コンソールでCORSエラー＋旧URL末尾
// jEeoi4HDWZ0Bを直接確認）。既知の旧URLだけをピンポイントで検知して自動的に消す（=DEFAULT_API_URLに
// フォールバックさせる）。それ以外のカスタム接続設定（別環境等）には一切影響しない。
(function migrateStaleApiUrl_(){
  try{
    var OLD_KNOWN_BAD = ['https://script.google.com/macros/s/AKfycbz9rd37EZa6X8WRMVEBrXobN8DbYWkHRlhFNYU5rd1UZ0V8j0-6shMQjEeoi4HDWZ0B/exec'];
    var cur = localStorage.getItem('toriApiUrl');
    if(cur && OLD_KNOWN_BAD.indexOf(cur.trim()) >= 0){ localStorage.removeItem('toriApiUrl'); }
  }catch(e){}
})();

// 統合アカウント（N-Styleポータル / 日報Supabase）ログイン用。publishableキーは公開前提の値。
const SSO_SUPA_URL = 'https://uuvsxzhpxtghojoubjcc.supabase.co';
const SSO_SUPA_KEY = 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
// P-2a（2026-09-02・実装指示書§9恒久対応）: 予約タブの読み取りをSupabase直読みへ。
// 統合アカウント（メール連携）のJWTが取れるアカウントだけが呼べる（併用方式。下のfetchReservationBQ参照）。
const RSV_API_URL = 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/keiei-api-reservation';
// 🚨一時停止中（2026-09-02・ユーザー報告「自動取込の予約が表示されない」で発覚）: keiei-api-reservation
// （レーンP管轄）はPostgRESTの既定1000行上限に達するとそこで打ち切られ、来店日の古い順に並べている
// ため2023年分だけが返り、直近（今日など）の自動取込データが一切含まれていなかった（service_role
// での直接検証で確認済み。旧GASのbqRows_にあったのと同種のページネーション欠落バグ）。
// レーンP側の修正（WORKLOG依頼済み）が入るまでは新経路を使わず、必ず旧GAS経路にフォールバックする。
// 修正確認後はこの値をtrueに戻すだけで再度Supabase直読みが有効になる。
const RSV_API_ENABLED_ = false;
// P-0c（2026-09-06・体感速度改善の最優先タスク）: ホーム/ダッシュボード初期表示の速報値を
// keiei-api-home（レーンP管轄・kd_home_kpi_snapshot等のSupabase集計済みテーブルを読む軽量API。
// GAS/Sheets/BigQuery非経由）から取得する。RSV_API同様、統合アカウントのJWTが取れる場合だけ使い、
// 取れなければ黙って何もしない（=D.homeがnullのままなので、従来どおりD.daily到着後の通常描画に
// 自然にフォールバックする。何も壊れない）。問題が起きた場合はこの値をfalseに戻すだけで即無効化できる。
const HOME_API_URL = SSO_SUPA_URL + '/functions/v1/keiei-api-home';
const HOME_API_ENABLED_ = true;
// W3②（2026-09-06・司令塔指示「PL・売上分析・入金画面の差し替え調査」）: kd_pl_monthly_summary/
// kd_media_monthly_summary/kd_deposit_monthly_summaryをまとめて読む軽量API。媒体別・入金は
// データ欠損が確認されていないため速報表示に使う。PLは4店舗(業務委託精算店舗)の原価/人件費が
// 業務委託精算書側に計上されており通常PL集計にまだ現れない既知の状態（異常ではない）のため、
// 精算書反映が入るまでは本番表示に使わず旧GAS/BQ結果との裏突合・検証表示にのみ使う
// （DASH_SUMMARY_PL_LIVE_=falseで固定。trueにする＝本番表示切替の判断は司令塔/ユーザー確認後）。
const DASH_SUMMARY_API_URL = SSO_SUPA_URL + '/functions/v1/keiei-api-dashboard-summary';
const DASH_SUMMARY_ENABLED_ = true;
const DASH_SUMMARY_PL_LIVE_ = false;

/* ---------------- 定数 ---------------- */
const CANON_STORES = ['芝の鳥一代','鳥一代 はなれ','鳥一代 恵比寿','鳥一代 新橋','鳥一代 本店','鶏武者 新横浜','鶏武者 川崎店','黒霧屋 新横浜'];
// 休業登録（2026-11-08追加・ユーザー指示「休業マークを昨日と今日の分に」）。表示期間と重なる休業があれば
// 店舗別の「日別 明細」表で、該当日の行に「🔒 休業」を出す（売上は0として集計済み）。休業が延びたら to を伸ばす。
// keys=店舗名に含まれる文字（表記ゆれ「じんべえ/じんべぇ」対策で全部含むか判定）。from/to=営業日（両端含む）。
const STORE_CLOSURES = [
  { keys:['じんべ','新横浜'], label:'じんべえ 新横浜店', from:'2026-11-07', to:'2026-11-15', note:'休業中のため売上0' },
  // 2026-12-31 社長の依頼（今回限り・毎年の繰り返しではない）
  { keys:['じんべ','川崎'], label:'じんべぇ 川崎', from:'2026-12-27', to:'2026-12-27', note:'休業' },
  { keys:['芝の鳥一代'], label:'芝の鳥一代', from:'2026-12-30', to:'2027-01-03', note:'年末年始の休業（1/4から営業）' },
];
// 日別明細の行用: その店舗・その日が休業登録に当たれば登録を返す（なければ null）
function closureFor_(storeName,t){
  const pd=(x)=>{ const p=String(x).split('-'); return new Date(+p[0],+p[1]-1,+p[2]).getTime(); };
  return STORE_CLOSURES.find(c=>t>=pd(c.from)&&t<=pd(c.to)&&c.keys.every(k=>String(storeName||'').includes(k)))||null;
}
const PALETTE = ['#3d5163','#b5502f','#5f7052','#c9a86a','#7d8b6f','#2a6f8f','#9a6a4a','#6a5f8f','#a99f8c','#4a7a6a'];
const C_NOW='#3d5163', C_PREV='#c9b7a0', C_MID='#7d8b6f';
const LS = { api:'toriApiUrl', sess:'toriSession', acc:'toriDemoAccounts', poll:'toriPollSec', months:'toriMonths', dailyBq:'toriDailySourceBq' };
const ROLE_TABS = {
  '社長':       ['dash','target','analysis','detail','pl','deposit','ad','reservation','review','ai','accounts','requestLog'],
  '本部':       ['dash','target','analysis','detail','pl','deposit','ad','reservation','review','ai','accounts','requestLog'],
  'マネージャー':['dash','target','analysis','detail','pl','deposit','ad','reservation','review','ai'],
  '店舗':       ['dash','target','analysis','detail','deposit','reservation','review','ai'],   // PL・広告管理は既定で非表示（アカウントごとの「表示タブ」で変更可）
  // 外販先（Ring-style・いちご屋など）に売上を確認してもらうためのアカウント。
  // 自分の担当媒体の売上だけを見せ、他の数字は一切見せない。担当媒体はアカウントシートのK列。
  '外販':       ['partner'],
};
// reservation='予約'（2026-08-28追加・A-6。Sync4後。stg_reservationのBQミラーを表示）
const TAB_LABELS = { partner:'媒体売上', dash:'ダッシュボード', target:'目標管理', analysis:'推移分析', detail:'明細分析', pl:'PL（損益）', deposit:'入金管理', ad:'広告管理', reservation:'予約', review:'口コミ', ai:'AI検索', accounts:'アカウント管理', requestLog:'申請履歴' };
// 入力・取込系の機能権限。閲覧は「表示タブ」で、データを書き込む操作はこちらで制御する。
// 既定は権限ごとの ROLE_FEATURES、アカウントごとに上書きしたい場合は「アカウント」シートのI列に保存する。
const FEATURE_LABELS = {
  depositImport:'口座CSVを取込（入金管理）',
  plInput:'経費を入力（PL）',
  adInput:'広告費を入力（広告管理）',
  adSales:'売上を入力（広告管理）',
  rsvImport:'予約CSVを取込（広告管理）',
  tankaEdit:'単価設定を編集（広告管理）',   // 店舗×媒体の想定客単価。予約売上見込の算出にも使う（2026-08-30追加）
  spot:'スポット人件費を入力',   // タイミー等の単発人件費（2026-08-23追加）
};
const ALL_FEATURES = Object.keys(FEATURE_LABELS);
const ROLE_FEATURES = {
  '社長':       ALL_FEATURES.slice(),
  '本部':       ALL_FEATURES.slice(),
  'マネージャー':['spot'],   // 既定は閲覧のみ＋スポット人件費入力（アカウントごとに個別許可できる）
  '店舗':       ['spot'],   // 店長=自店舗のスポット人件費のみ既定で入力可
  '外販':       [],   // 閲覧のみ
};
// 口コミ集約：同じ実店舗にぶら下がる別名店舗（Googleマイビジネスが分かれているケース）
// 親店舗（=分析_日別店舗の店舗名）に、口コミ上の子店舗名をぶら下げる
const REVIEW_CHILDREN = {
  '黒霧屋 新横浜': ['カラオケ 彩-irodori 新横浜アリーナ通り店', 'うお蔵 新横浜'],
  '鶏武者 新横浜': ['匠味 新横浜'],
  '鶏武者 川崎店': ['匠味 川崎'],
};
// コード側の 子→親 逆引き（既定値）。実際の親子は下の関数でスプレッドシート(DB_店舗親子)・Supabase(store_aliases)とも合成する。
const REVIEW_PARENT_CODE = (()=>{ const m={}; Object.keys(REVIEW_CHILDREN).forEach(p=>REVIEW_CHILDREN[p].forEach(c=>m[c]=p)); return m; })();
// Day6②: Supabase店舗マスタ（D.storeDirectory）のstore_aliases(kind='listing')＝口コミ上の別掲載名。
// 正本はこちら。データが無い（GAS未対応・取得失敗）間はコード既定＋DB_店舗親子だけで動く。
function storeDirListingChildren_(parent){
  if(!D.storeDirectory) return [];
  const hit=D.storeDirectory.find(s=>s.name===parent);
  return hit&&hit.aliases ? hit.aliases.filter(a=>a.kind==='listing').map(a=>a.alias) : [];
}
function storeDirParentOf_(name){
  if(!D.storeDirectory) return null;
  const hit=D.storeDirectory.find(s=>(s.aliases||[]).some(a=>a.kind==='listing'&&a.alias===name));
  return hit ? hit.name : null;
}
// 親店舗にぶら下がる子店舗（サブブランド）一覧＝コード既定 ＋ Supabase(store_aliases) ＋ スプレッドシート「DB_店舗親子」(D.storeParent)
function childrenOfStore(parent){
  const kids=(REVIEW_CHILDREN[parent]||[]).slice();
  storeDirListingChildren_(parent).forEach(c=>{ if(!kids.includes(c)) kids.push(c); });
  const sp=D.storeParent||{};
  for(const c in sp){ if(sp[c]===parent && !kids.includes(c)) kids.push(c); }
  return kids;
}
// 子店舗 → 親店舗（Supabase優先、次にスプレッドシート、次にコード既定）
function parentOfStore(name){ return storeDirParentOf_(name) || (D.storeParent&&D.storeParent[name]) || REVIEW_PARENT_CODE[name] || null; }
// 全子店舗の一覧（コード＋Supabase＋シート）
function allChildStores(){
  const set=new Set();
  Object.keys(REVIEW_CHILDREN).forEach(p=>REVIEW_CHILDREN[p].forEach(c=>set.add(c)));
  Object.keys(D.storeParent||{}).forEach(c=>set.add(c));
  if(D.storeDirectory) D.storeDirectory.forEach(s=>(s.aliases||[]).forEach(a=>{ if(a.kind==='listing') set.add(a.alias); }));
  return [...set];
}
// 移行期間中の突合ログ（Day7で廃止判断する材料）：DB_店舗親子とSupabaseで親が食い違う子店舗が無いか確認
function logReviewChildrenDiff_(){
  if(!D.storeDirectory) return;
  const supa={};
  D.storeDirectory.forEach(s=>(s.aliases||[]).forEach(a=>{ if(a.kind==='listing') supa[a.alias]=s.name; }));
  Object.keys(D.storeParent||{}).forEach(child=>{
    if(supa[child] && supa[child]!==D.storeParent[child]){
      console.warn('[口コミ親子] 差分: '+child+' はDB_店舗親子='+D.storeParent[child]+' / Supabase='+supa[child]);
    }
  });
}
// ある親店舗に表示すべき口コミ店舗名（親自身＋子）
function reviewNamesFor(parent){ return [parent].concat(childrenOfStore(parent)); }

// 広告DBの店舗名 → 売上ダッシュボード(分析_日別店舗)の店舗名 のコード内対応表（通常は使わない）。
// 対応表は基本スプレッドシートの「DB_店舗名対応」タブで管理します（D.storeAlias）。
const AD_STORE_ALIAS = {
};
const _norm = (s)=>String(s==null?'':s).replace(/[\s　]/g,'').toLowerCase();
// 広告DB等の店舗名を、売上側の正式な店舗名に解決する（見つからなければ null）
// 優先順: スプレッドシートの対応表(D.storeAlias) → コード内対応表 → 完全一致 → スペース差 → 部分一致
function resolveStore(name){
  if(!name) return null;
  const target = (D.storeAlias&&D.storeAlias[name]) || AD_STORE_ALIAS[name] || name;
  const all=allStores();
  if(all.includes(target)) return target;             // 完全一致（対応表の指定先も含む）
  const nn=_norm(target);
  let hit=all.find(s=>_norm(s)===nn);                  // スペース・全半角の違いを無視
  if(hit) return hit;
  hit=all.find(s=>{ const ns=_norm(s); return ns.length>=2 && (ns.includes(nn)||nn.includes(ns)); }); // 部分一致
  if(hit) return hit;
  // Supabase店舗マスタのstore_aliases(kind='name')＝表記ゆれの別名経由でも試す（2026-08-23追加）。
  // 例: 精算システムの正本「じんべぇ 川崎」で書いたPL行が、売上シート側の表記「じんべえ 川崎店」と
  // 文字種の違い（え/ぇ）で↑の部分一致にもかからず未突合になっていたのを解消。
  // 2026-08-29修正（担当D実機調査で発覚）: s.name===target（targetと"正式名"が完全一致する店舗を探す）
  // は、そもそもtargetが正式名と一致するならこの時点で既にall.includes(target)にヒットしているはずで、
  // 実装ミスにより一度も発火しない条件だった。正しくは76行目のstoreDirParentOf_と同じく、
  // 「aliasesの中にtargetと一致するものを持つ店舗」を探す。
  if(D.storeDirectory){
    const rec=D.storeDirectory.find(s=>(s.aliases||[]).some(a=>a.kind==='name'&&a.alias===target));
    if(rec&&all.includes(rec.name)) return rec.name;
  }
  return hit||null;
}
// 名前がサブブランド(子店舗)に一致すれば、その正式な子店舗名を返す（スペース差も吸収）
function matchChildStore(name){
  if(!name) return null;
  const nn=_norm(name);
  return allChildStores().find(c=>{ const nc=_norm(c); return nc===nn || (nc.length>=2 && (nc.includes(nn)||nn.includes(nc))); })||null;
}
// 広告等の店舗名を { own:表示名, parent:売上側の親店舗 } に解決（子店舗は親の下に別表示）。見つからなければ null
function resolveStoreEx(name){
  if(!name) return null;
  const mapped=(D.storeAlias&&D.storeAlias[name])||AD_STORE_ALIAS[name]||name;   // 対応表で別表記を吸収
  const child=matchChildStore(mapped);                                            // サブブランド判定
  const cp=child?parentOfStore(child):null;
  if(child && cp) return { own:child, parent:cp };
  const parent=resolveStore(mapped);
  if(!parent&&D.ckNames_&&D.ckNames_.indexOf(String(mapped).trim())>=0){ const nm=String(mapped).trim(); return { own:nm, parent:nm }; }   // 営業中のCK(売上の店ではない)。PLの行を店の1行として扱う（版340）
  return parent?{ own:parent, parent }:null;
}
const DEMO_ACCOUNTS = [
  { id:'shacho',   pw:'tori2026',  name:'社長',           role:'社長',        stores:'全店', active:true, memo:'全店舗・全機能' },
  { id:'honbu',    pw:'torihq',    name:'本部 経営管理部', role:'本部',        stores:'全店', active:true, memo:'全店舗・全機能' },
  { id:'yokohama', pw:'toriarea',  name:'横浜エリアMG',    role:'マネージャー', stores:'鶏武者 新横浜, 鶏武者 川崎店, 黒霧屋 新横浜', active:true, memo:'担当店舗のみ' },
  { id:'ringstyle',pw:'toriring',  name:'Ring-style',     role:'外販',        stores:'全店', media:'Ring-style', active:true, memo:'外販先: 担当媒体の売上のみ' },
  { id:'shiba',    pw:'torishiba', name:'芝の鳥一代',      role:'店舗',        stores:'芝の鳥一代', active:true, memo:'自店のみ' },
];

/* ---------------- 状態 ---------------- */
const S = {
  auth:null, connState:'demo', lastSync:'', loading:false,
  tab:'dash', period:'month', store:'all',
  pDay:'', pMonth:'', pYear:'', pWeekIdx:null, cStart:'', cEnd:'',
  depMonth:'', adMonth:'', plMonth:'', ptMonth:'', plPeriod:'month', plYear:'', plStart:'', plEnd:'',
  depCarry:{ key:'', rows:null, loading:false, err:'' },   // 入金の繰越（開始残高）をサーバー全期間計算でキャッシュ

  revPeriod:'month', revMonth:'', revWeekIdx:null, revYear:'', revStart:'', revEnd:'',
  aMetric:'sales', aGran:'day', aBreak:'total', aRange:'30', aYoY:true, mediaMode:'media', detailTax:'excl',
  dPeriod:'month', dStore:'all', dRankMode:'sales', dBasis:'checkout', dDay:'', dMonth:'', dYear:'', dWeekIdx:null, dStart:'', dEnd:'',
  tMonth:'', tStore:'', tSub:'', flYm:'', flDraft:{},   // 目標管理タブ：対象月・対象店舗
  aiQ:'', aiResult:null, dataVersion:'',
  reportMode:null, invite:null, inviteDone:false, wkWeek:'', wkFStore:'', wkFPos:'', wkFState:'', wkFQ:'',   // {kind:'daily'|'weekly'|'monthly', date:'YYYY-MM-DD'} Lark日報用の1枚カード表示
  accounts:null, accErr:'', modal:null, loginErr:'',
  useBqDaily:(localStorage.getItem(LS.dailyBq)==='1'),   // 推移分析のデータソース切替（既定=false=シート。2026-08-22追加）
  embed:false, pendingTab:'', pendingStore:'', pendingYm:'',   // F-3(ns-portal統合ポータルシェル・2026-08-24追加): ?embed=1でヘッダー/ナビ非表示、?tab=でタブ直接指定
  transferForm:null,   // {token,loading,error,stores,items,rows:[{name,qty}],date,fromStore,toStore,note,submitting,done}
                        // ?transferForm=トークン（現場向け仕入れ移動の公開フォーム・ログイン不要。2026-10-02追加）
};
// 2026-12-17 TK-192: 最初の空の状態を作る関数にした（ログアウト・別の人への切替で丸ごと戻すため）
const D_INIT_=()=>({ daily:[], media:[], mediaMonthsLoaded:0, deposit:[], review:[], ad:[], adfx:[], tanka:{}, tankaRows:[], tankaAvg:{}, tankaCv:{}, pl:[], dinii:[], diniiCols:[], targets:[], targetsM:[], events:[], extra:{}, storeAlias:{}, storeParent:{}, mediaClass:{}, adMediaMaster:[], adPlanMaster:{}, adStoreMaster:[], subItemMaster:{}, mfCategoryMap:{}, holidays:null, detailData:null, detailKey:'', detailLoading:'', refDate:null, maxDate:null,
  spot:[], spotBqLoading:false, spotBqErr:'',
  loanPrincipal:[], loanBqLoading:false, loanBqErr:'', taxRate:0.34,   // A-5(2026-08-26追加): 簡易キャッシュフロー用
  wkTpl:{}, wkRep:[], wkAns:{}, wkFb:{}, roleDef:{}, depNote:{}, dailyBqLoading:false, dailyBqErr:'', plBqLoading:false, plBqErr:'', storeDirectory:null,
  freshness:null, freshnessAt:0, bqFallback:{},
  rsvBq:[], rsvBqLoading:false, rsvBqErr:'',    // 予約タブ（2026-08-28追加・A-6。stg_reservationのBQミラー。D.rsv（旧・管理シート💾予約DB手動貼付け）とは別物として並行保持
  rsvSeats:[], rsvSeatsLoaded:false, rsvHours:{},  // 予約タブ：店舗ごとの卓一覧（DB_席マスタ）・営業時間（DB_営業時間、店舗名→[{spec,open,close}]の配列。resolveStoreHours_で日付ごとに1件選ぶ）
  home:null, homeLoading:false, homeErr:'',  // P-0c(2026-09-06): keiei-api-homeの速報値。D.dailyが届くまでの間だけviewDashFast_で使う
  mediaSummaryFast:null, depositSummaryFast:null, depositSummaryFastYm:'', plSummaryFast:null, plSummaryFastYm:'',
  dailyKd:null,   // 2026-09-14: kd_dashboard_daily_summaryをSupabase直読み（GAS非経由・脱GAS移行）。
                    // 推移分析(viewAnalysis)専用の高速経路。D.dailyの他の用途（PL・目標管理等、原価/人件費の
                    // 内訳が必要）には使わない＝D.dailyはこれまでどおりGAS/シート経由のまま並行して残す。
  plKd:null, plKdAt:0,
  ctPendingCount:0,   // 2026-10-03追加: 現場フォーム（仕入れ移動）の承認待ち件数。「📋現場フォーム管理」ボタンのバッジに使う
  });  // 2026-09-18（ラウンド6 A-12）: kd_pl_monthly_summaryをSupabase直読み（全期間・
const D = D_INIT_();
                    // 店舗×年月の1行ずつ）。現時点では検証パネル(plShadowCompareNote_)の一般化にのみ使う
                    // （本番のKPIカード・PL表はまだ従来経路のまま＝全社共通経費がkd_側に無い既知の
                    // ギャップをレーンPに確認中のため、確認が取れるまで主表示は切り替えない）。
let EXPORT = [];      // 現在タブのCSVエクスポート対象 [{title,headers,rows}]
let pollTimer = null;

/* ---------------- 共通ユーティリティ ---------------- */
const $ = (id)=>document.getElementById(id);
const esc = (s)=>String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const yen = (n)=>'¥'+Math.round(n||0).toLocaleString('ja-JP');
const num = (v)=>parseFloat(String(v==null?'':v).replace(/[^0-9.\-]/g,''))||0;
const cnt = (n)=>Math.round(n||0).toLocaleString('ja-JP');
// 長い店舗名を短縮表示（会社名・建物名トークンを落とし、末尾「店」を除く。本店/支店は残す）
// 例: 横濱ホルモン会館 エース 本厚木店 → エース本厚木 ／ 鶏武者 川崎店 → 鶏武者川崎 ／ 鳥一代 本店 → 鳥一代本店
function shortStore(nm){
  let s=String(nm==null?'':nm).trim(); if(!s) return '';
  const parts=s.split(/[\s　]+/).filter(Boolean);
  const drop=/ホルモン会館|会館|株式会社|有限会社|合同会社|^ビル$|グループ$/;
  let toks=parts.filter(t=>!drop.test(t)); if(!toks.length) toks=parts.slice();
  const last=toks[toks.length-1];
  if(last && /店$/.test(last) && !/^(本店|支店)$/.test(last) && last.length>2) toks[toks.length-1]=last.replace(/店$/,'');
  return toks.join('')||s;
}
// 長い商品名を短縮。コース系は「金額＋種別」に圧縮、一般商品は括弧補足を落として詰める（元名はtitle=で保持）
function shortMenu(nm){
  let s=String(nm==null?'':nm).trim(); if(!s) return '';
  if([...s].length<=16) return s;
  const price=(s.match(/([0-9][0-9,]{2,})\s*円/)||[])[1];
  if(/コース|プラン|飲み放題|食べ放題|飲放|食放/.test(s)){
    // コース／プランが主役（「飲み放題付コース」等）。単品の放題系はそのまま放題表記に。
    const kind=/コース/.test(s)?'コース':/プラン/.test(s)?'プラン':/食べ放題|食放/.test(s)?'食べ放題':'飲み放題';
    return (price?price+'円':'')+kind;
  }
  const base=s.replace(/[【（(\[〔].*?[】）)\]〕]/g,'').replace(/[\s　]+/g,'').trim();
  return ([...base].slice(0,16).join(''))||([...s].slice(0,16).join(''));
}
// 短縮名をhover(title)で元名を見られる<span>にする（テーブルセル用）
const shortStoreTd=(nm)=>`<span title="${esc(nm)}">${esc(shortStore(nm))}</span>`;
const shortMenuTd=(nm)=>`<span title="${esc(nm)}">${esc(shortMenu(nm))}</span>`;
const dayMs = (d)=>new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime();
const addD = (d,n)=>new Date(d.getFullYear(),d.getMonth(),d.getDate()+n);
const sub1y = (d)=>new Date(d.getFullYear()-1,d.getMonth(),d.getDate());
const WD = ['日','月','火','水','木','金','土'];
const mdw = (d)=>(d.getMonth()+1)+'/'+d.getDate()+'('+WD[d.getDay()]+')';
// 日本の祝日（計算式・年の制限なし。2026-10-05に固定表(2024〜2027)から置換）
// ポータルDB(jp_is_holiday)・日報(sfV12JpHolidayName)と同じロジック。3箇所は必ず揃えて直すこと。
//   ①固定日 ②ハッピーマンデー ③春分・秋分（近似式）④振替休日（日曜と重なった祝日の後、最初の祝日でない日）
//   ⑤国民の休日（前後を祝日に挟まれた日）。法改正で祝日が変わった年は DB_祝日 シートで追加できる（削除は式の修正が必要）。
function jpNationalHolidayName(y,m,d){
  const F={'1-1':'元日','2-11':'建国記念の日','2-23':'天皇誕生日','4-29':'昭和の日','5-3':'憲法記念日','5-4':'みどりの日','5-5':'こどもの日','8-11':'山の日','11-3':'文化の日','11-23':'勤労感謝の日'};
  if(F[m+'-'+d]) return F[m+'-'+d];
  if(new Date(y,m-1,d).getDay()===1){ const w=Math.ceil(d/7);
    if(m===1&&w===2) return '成人の日'; if(m===7&&w===3) return '海の日';
    if(m===9&&w===3) return '敬老の日'; if(m===10&&w===2) return 'スポーツの日'; }
  const sp=Math.floor(20.8431+0.242194*(y-1980))-Math.floor((y-1980)/4);
  const au=Math.floor(23.2488+0.242194*(y-1980))-Math.floor((y-1980)/4);
  if(m===3&&d===sp) return '春分の日'; if(m===9&&d===au) return '秋分の日';
  return '';
}
function jpHolidayName(dt){
  const nat=(x)=>jpNationalHolidayName(x.getFullYear(),x.getMonth()+1,x.getDate());
  const add=(x,n)=>new Date(x.getFullYear(),x.getMonth(),x.getDate()+n);
  const n0=nat(dt); if(n0) return n0;
  for(let p=add(dt,-1); nat(p); p=add(p,-1)){ if(p.getDay()===0) return '振替休日'; }   // 直前に連続する祝日の中に日曜がある
  if(nat(add(dt,-1))&&nat(add(dt,1))) return '国民の休日';
  return '';
}
// 旧コード互換（'YYYY-M/D' キーで has() を呼ぶ箇所が残っているため、同じ形の入口を残す）
const JP_HOLIDAYS={ has(k){ const m=String(k).match(/^(\d{4})-(\d{1,2})\/(\d{1,2})$/); return !!m&&!!jpHolidayName(new Date(+m[1],+m[2]-1,+m[3])); } };
// 祝日判定：計算式（年の制限なし）＋ スプレッドシート「DB_祝日」で追加した分（D.holidays）
const isJpHoliday=(d)=>{ const k=d.getFullYear()+'-'+(d.getMonth()+1)+'/'+d.getDate(); return !!jpHolidayName(d)||!!(D.holidays&&D.holidays.has(k)); };
const isRedDay=(d)=>d.getDay()===0||d.getDay()===6||isJpHoliday(d);   // 土日祝
// HTML用の日付表示：M/D(曜) — 土日祝は曜日を赤に。祝日は「祝」を付記
const mdwH=(d)=>{ const wd=WD[d.getDay()]+(isJpHoliday(d)?'・祝':'');
  return (d.getMonth()+1)+'/'+d.getDate()+'(<span'+(isRedDay(d)?' class="wd-hol"':'')+'>'+wd+'</span>)'; };
const compact = (v)=>{ v=v||0; if(v>=1e8)return (v/1e8).toFixed(2)+'億'; if(v>=1e4)return Math.round(v/1e4)+'万'; return Math.round(v).toLocaleString('ja-JP'); };
const parseDateStr = (ds)=>{ const m=String(ds==null?'':ds).match(/(\d{4})[\/\-年.](\d{1,2})[\/\-月.](\d{1,2})/); if(!m)return 0; const Y=+m[1],M=+m[2],Dd=+m[3]; if(!Y||!M||!Dd)return 0; return new Date(Y,M-1,Dd).getTime(); };  // "2026/07/01 12:34"や"2026年7月1日"も対応
// 「2025/01」「2025-1」「2025年1月」など年月だけの表記は月初日として解釈（広告費DB連携用）
const parseYm = (ds)=>{ const s=String(ds==null?'':ds).trim(); let m=s.match(/^(\d{4})\s*[年\/\-\.]\s*(\d{1,2})/); if(!m)m=s.match(/^(\d{4})(\d{2})$/); if(!m)return 0; const M=+m[2]; if(M<1||M>12)return 0; return new Date(+m[1],M-1,1).getTime(); };

function toast(msg){ const t=$('toast'); t.textContent=msg; t.classList.add('show'); clearTimeout(t._tm); t._tm=setTimeout(()=>t.classList.remove('show'),2600); }

/* =====================================================================
 * 天気（Open-Meteo：APIキー不要・CORS対応・無料）
 * 売上と天気の関係を見るため、日別の実績天気と16日先までの予報を表示する。
 * 台風級の暴風・雷雨・大雨・大雪は目立つバッジで警告する。
 * ===================================================================== */
// 店舗名のキーワード → 観測地点。該当しなければ東京。
const WX_LOCS=[
  { key:'yokohama', re:/新横浜|横浜|川崎|うお蔵|黒霧屋|鶏武者|匠味|彩/, lat:35.4437, lon:139.6380, name:'横浜' },
  { key:'atsugi',   re:/本厚木|厚木|エース/,                            lat:35.4408, lon:139.3648, name:'本厚木' },
  { key:'tokyo',    re:/.*/,                                            lat:35.6895, lon:139.6917, name:'東京' }
];
// Day6②: 店舗ごとの緯度経度（Supabase store_directory_v.weather_lat/lon）を正とし、
// 未設定またはSupabase未取得の店舗だけWX_LOCSの地域正規表現にフォールバックする（決定3）。
function wxLocOf(store){
  const s=String(store||'');
  if(D.storeDirectory){
    const hit=D.storeDirectory.find(x=>x.name===s);
    if(hit && hit.weather_lat!=null && hit.weather_lon!=null) return { key:'store:'+s, re:null, lat:hit.weather_lat, lon:hit.weather_lon, name:s };
  }
  return WX_LOCS.find(l=>l.re.test(s))||WX_LOCS[WX_LOCS.length-1];
}
// WMO天気コード → 表示。alert: typhoon/thunder/rain/snow は強調表示する
const WX_CODES={
  0:{i:'☀️',t:'快晴'}, 1:{i:'🌤️',t:'晴れ'}, 2:{i:'⛅',t:'晴れ時々くもり'}, 3:{i:'☁️',t:'くもり'},
  45:{i:'🌫️',t:'霧'}, 48:{i:'🌫️',t:'霧（着氷）'},
  51:{i:'🌦️',t:'霧雨'}, 53:{i:'🌦️',t:'霧雨'}, 55:{i:'🌧️',t:'強い霧雨'},
  56:{i:'🌧️',t:'着氷性の霧雨'}, 57:{i:'🌧️',t:'着氷性の霧雨'},
  61:{i:'🌦️',t:'小雨'}, 63:{i:'🌧️',t:'雨'}, 65:{i:'🌧️',t:'大雨',alert:'rain'},
  66:{i:'🌧️',t:'着氷性の雨'}, 67:{i:'🌧️',t:'着氷性の雨',alert:'rain'},
  71:{i:'🌨️',t:'小雪'}, 73:{i:'🌨️',t:'雪'}, 75:{i:'❄️',t:'大雪',alert:'snow'}, 77:{i:'🌨️',t:'霧雪'},
  80:{i:'🌦️',t:'にわか雨'}, 81:{i:'🌧️',t:'強いにわか雨'}, 82:{i:'⛈️',t:'激しいにわか雨',alert:'rain'},
  85:{i:'🌨️',t:'にわか雪'}, 86:{i:'❄️',t:'強いにわか雪',alert:'snow'},
  95:{i:'⛈️',t:'雷雨',alert:'thunder'}, 96:{i:'🌩️',t:'雷雨（ひょう）',alert:'thunder'}, 99:{i:'🌩️',t:'激しい雷雨（ひょう）',alert:'thunder'}
};
const WX_ALERT={
  typhoon:{ i:'🌀', t:'台風級の暴風', bg:'#f7e6e2', bd:'#d9a294', fg:'#b5502f' },
  thunder:{ i:'⛈️', t:'雷雨',        bg:'#efeaf7', bd:'#b9a8d6', fg:'#6b4fa0' },
  rain:   { i:'🌧️', t:'大雨',        bg:'#e6eff7', bd:'#9dbcd6', fg:'#3d6b93' },
  snow:   { i:'❄️', t:'大雪',        bg:'#eaf2f7', bd:'#a8c4d6', fg:'#3d6b93' }
};
const ymdStr=(t)=>{ const d=new Date(t); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
// 1日ぶんの天気からアラート種別を決める（台風＞雷＞大雨＞大雪）
function wxAlertOf(w){
  if(!w) return null;
  if((w.gust>=25)||(w.wind>=17.2)) return 'typhoon';   // 気象庁の台風基準＝最大風速17.2m/s以上
  const c=WX_CODES[w.code];
  if(c&&c.alert) return c.alert;
  if(w.prec>=50) return 'rain';
  return null;
}
D.wx={}; D.wxLoading={}; D.wxErr='';
const wxKey=(loc,ds)=>loc+'|'+ds;
function wxGet(store,t){ return D.wx[wxKey(wxLocOf(store).key, ymdStr(t))]||null; }
// 指定の地点・期間の天気を取得（未取得ぶんだけ）。取得できたら再描画する。
// 直近92日〜16日先は予報API、それ以前は過去実績API（archive）を使う。
function ensureWeather(stores, fromT, toT){
  if(!(fromT>0)||!(toT>0)) return;
  const today=dayMs(new Date());
  // wxLocOf()は「WX_LOCSの地域」だけでなく「店舗ごとのSupabase座標（key:'store:店舗名'）」も返す
  // ため、WX_LOCSへ再検索すると見つからずクラッシュしていた（2026-08-24修正）。
  // 実際に返ってきたlocオブジェクトをそのままkeyでユニーク化して使う。
  const seenLk={}; const locs=[];
  (stores&&stores.length?stores:['']).forEach(s=>{ const l=wxLocOf(s); if(!seenLk[l.key]){ seenLk[l.key]=1; locs.push(l); } });
  locs.forEach(loc=>{
    const lk=loc.key;
    if(!loc) return;
    // 未取得の日付があるか
    let need=false;
    for(let t=fromT;t<=toT;t+=86400000){ if(!(wxKey(lk,ymdStr(t)) in D.wx)){ need=true; break; } }
    if(!need) return;
    const recent=fromT>=today-91*86400000;   // 予報APIの past_days は最大92日
    const tag=lk+(recent?'|f':'|a')+'|'+ymdStr(fromT)+'|'+ymdStr(toT);
    if(D.wxLoading[tag]) return;
    D.wxLoading[tag]=1;
    const daily='weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max,wind_gusts_10m_max';
    const base=`latitude=${loc.lat}&longitude=${loc.lon}&daily=${daily}&timezone=Asia%2FTokyo&wind_speed_unit=ms`;
    const url=recent
      ? `https://api.open-meteo.com/v1/forecast?${base}&past_days=92&forecast_days=16`
      : `https://archive-api.open-meteo.com/v1/archive?${base}&start_date=${ymdStr(fromT)}&end_date=${ymdStr(Math.min(toT,today-5*86400000))}`;
    fetch(url).then(r=>r.json()).then(j=>{
      const d=j&&j.daily;
      if(d&&d.time){
        for(let i=0;i<d.time.length;i++){
          D.wx[wxKey(lk,d.time[i])]={
            code:Number(d.weather_code[i]), tmax:d.temperature_2m_max[i], tmin:d.temperature_2m_min[i],
            prec:Number(d.precipitation_sum[i])||0, wind:Number(d.wind_speed_10m_max[i])||0, gust:Number(d.wind_gusts_10m_max[i])||0,
            future:d.time[i]>ymdStr(today)
          };
        }
      }
      // 取得できなかった日も「無し」として記録し、同じ範囲を何度も叩かない
      for(let t=fromT;t<=toT;t+=86400000){ const k=wxKey(lk,ymdStr(t)); if(!(k in D.wx)) D.wx[k]=null; }
      D.wxErr=''; render();
    }).catch(e=>{
      D.wxErr='天気を取得できませんでした（'+e.message+'）';
      for(let t=fromT;t<=toT;t+=86400000){ const k=wxKey(lk,ymdStr(t)); if(!(k in D.wx)) D.wx[k]=null; }
      render();
    });
  });
}
// 表形式の小さい天気セル（アイコン＋気温、警報時は色付きバッジ）
function wxCell(w){
  if(!w) return '<span class="mut">—</span>';
  const c=WX_CODES[w.code]||{i:'･',t:''};
  const al=wxAlertOf(w);
  const temp=(w.tmax!=null?Math.round(w.tmax)+'°':'')+(w.tmin!=null?'/'+Math.round(w.tmin)+'°':'');
  if(al){ const a=WX_ALERT[al];
    return `<span style="display:inline-block;background:${a.bg};border:1px solid ${a.bd};color:${a.fg};border-radius:6px;padding:1px 6px;font-size:11px;font-weight:700;white-space:nowrap">${a.i} ${esc(a.t)}</span>`
      +`<span class="mut" style="font-size:10.5px;margin-left:4px">${temp}</span>`;
  }
  return `<span style="white-space:nowrap">${c.i} <span style="font-size:11px">${esc(c.t)}</span> <span class="mut" style="font-size:10.5px">${temp}</span></span>`;
}
// CSV書き出し用のテキスト（例: 小雨 24°/21° ／ 大雨）
function wxText(w){
  if(!w) return '';
  const c=WX_CODES[w.code]||{t:''};
  const al=wxAlertOf(w);
  const temp=(w.tmax!=null?Math.round(w.tmax)+'°':'')+(w.tmin!=null?'/'+Math.round(w.tmin)+'°':'');
  return [c.t,temp].filter(Boolean).join(' ')+(al?' ／'+WX_ALERT[al].t:'');
}

// CSVテキスト → 行列
function csvToRows(text){
  const rows=[]; let cur='', row=[], q=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'){ if(q&&text[i+1]==='"'){cur+='"';i++;} else q=!q; }
    else if(c===','&&!q){ row.push(cur); cur=''; }
    else if((c==='\n'||c==='\r')&&!q){ if(c==='\r'&&text[i+1]==='\n')i++; row.push(cur); rows.push(row); row=[]; cur=''; }
    else cur+=c;
  }
  if(cur!==''||row.length){ row.push(cur); rows.push(row); }
  return rows;
}
// ヘッダー行を探す（キーワード全部を含む行）
function findHeader(rows, kws){
  for(let i=0;i<Math.min(rows.length,10);i++){
    const line=rows[i].join(',');
    if(kws.every(k=>line.includes(k))) return i;
  }
  return 0;
}
const colOf = (H,kw)=>H.findIndex(h=>String(h).indexOf(kw)>=0);
// 複数候補のいずれか最初に一致した列を返す（表記揺れ対策）
const colAny = (H,kws)=>{ for(const kw of kws){ const i=colOf(H,kw); if(i>=0) return i; } return -1; };
// 直近取込の結果（診断用）
D.diag = {};

/* ---------------- データ取込 ---------------- */
/* ===== 日次・入金の「正本はkd（Supabase）」ロック＋店舗名の正規化（人件費・店舗名のブレ対策）=====
 * 原因: kdで日次(D.daily)を取れた後でも、GAS(action:data)が返すスプレッドシート「分析_日別店舗」(dailyキー)を
 *  ingestDaily()が無条件で上書きしていた（シートの版が変わるたび＝ポーリングで頻繁に発生）。シート側は人件費の計算・PA(API反映)が
 *  kdと違い、店舗名もシートの表記（例「本厚木エース」「ホルモンエース横浜 本厚木」）のままなので、
 *  「人件費率が0.5%になる／アルバイト人件費が消える／店舗名が変わる」が更新のたびに起きていた。
 * 対策: kdで取れている間はGAS/シート由来の日次・入金で上書きしない。GASしか無い時（kd失敗時のフォールバック）は、
 *  店舗名をマスタ名（stores.name）へ正規化して取り込む。 */
// kdで取れたPL・スポット人件費・借入返済元金も、GAS(action:data)のスプレッドシート由来で上書きしない（kd取込の呼び出し側だけが D._kdIngest で通す）
function kdIngest_(fn){ D._kdIngest=true; try{ return fn(); } finally{ D._kdIngest=false; } }
function kdOwnsDaily_(){ return !!(D.kdFullOk_&&D.dailySrc_==='kd'); }
function kdOwnsDeposit_(){ return !!(D.kdFullOk_&&D.depositSrc_==='kd'); }
const STORE_CANON_BUILTIN_=[ ['本厚木エース','エース 本厚木'],['ホルモンエース横浜本厚木','エース 本厚木'],['横濱ホルモン会館エース本厚木店','エース 本厚木'] ];   // alias表が取れない時の最低限（正本は DB の store_aliases）
function canonMapBuild_(){
  const masters=((D.home&&D.home.stores)||[]).map(x=>x.storeName).filter(Boolean);
  const map={}; masters.forEach(nm=>{ map[normStore(nm)]=nm; });
  STORE_CANON_BUILTIN_.forEach(([a,m])=>{ if(masters.includes(m)) map[normStore(a)]=m; });
  (D.storeAliasRows_||[]).forEach(r=>{ const nm=storeNameById_(r.store_id); if(nm) map[normStore(r.alias)]=nm; });
  D.canonMap_=map; D.canonMasters_=masters; D.canonKey_=masters.length+'|'+(D.storeAliasRows_||[]).length;
}
// シート/BQ由来の店舗名 → マスタ名。完全一致・別名表(store_aliases)・「マスタ名の語がすべて含まれる店が1つだけ」の順。見つからなければ元の表記のまま
function canonStore_(raw){
  const s0=String(raw==null?'':raw).trim(); if(!s0) return s0;
  const masters0=((D.home&&D.home.stores)||[]).length;
  if(!masters0) return s0;
  if(!D.canonMap_||D.canonKey_!==masters0+'|'+(D.storeAliasRows_||[]).length) canonMapBuild_();
  const n=normStore(s0); if(D.canonMap_[n]) return D.canonMap_[n];
  const hits=D.canonMasters_.filter(m=>{ const toks=String(m).split(/[\s　]+/).map(normStore).filter(Boolean); return toks.length>=2&&toks.every(t=>n.includes(t)); });
  return hits.length===1?hits[0]:s0;
}
/* ===== 未連携デリバリー（Uber Eats）の暫定表示（TK-252）=====
 * delivery_store_map に「取込ジョブが無いチャネル（rocketnow・ubereats以外）」が active の店は、デリバリー売上の一部が未取込。
 * 2026-12-21: Uber Eats は取込を開始したので対象外にした（社長指示）。
 * その店のF/L/FLは分母不足で過大になるため、画面に「暫定（〇〇未連携）」を明示し、正式な4段階評価は付けない（日報VMの hold と同じ方針）。 */
function uberUnlinkedFor_(names){ const m=D.unlinkedDelivery_||{}; const hit=(names||[]).filter(n=>m[n]); return hit.length?[...new Set(hit.flatMap(n=>m[n]))]:[]; }
function uberBadge_(names){ const ch=uberUnlinkedFor_(names); return ch.length?`<span title="デリバリー売上の一部（${esc(ch.join('・'))}）が未連携のため、F/L/FLは分母不足で過大です。正式な評価は付けません" style="display:inline-block;margin-left:6px;padding:1px 8px;border-radius:9px;font-size:11px;font-weight:700;color:#fff;background:#a2803f">暫定（${esc(ch.join('・'))}未連携）</span>`:''; }
async function loadUnlinkedDelivery_(){
  if(D.unlinkedDeliveryReq_) return; D.unlinkedDeliveryReq_=true;
  try{
    const jwt=await portalAccessToken().catch(()=>null); if(!jwt) return;
    const r=await fetch(SSO_SUPA_URL+'/rest/v1/delivery_store_map?select=channel,store_id&active=eq.true&channel=not.in.(rocketnow,ubereats)&limit=200',{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt } });
    if(!r.ok) return; const rows=await r.json(); if(!Array.isArray(rows)) return;
    const label={ ubereats:'Uber Eats' }; const m={};
    rows.forEach(x=>{ const nm=storeNameById_(x.store_id); if(nm) (m[nm]||(m[nm]=[])).push(label[x.channel]||x.channel); });
    D.unlinkedDelivery_=m; if(Object.keys(m).length&&!targetModalOpen_()) render();
  }catch(e){ /* 取れなくても表示は従来どおり */ }
}
// DBの別名表（store_aliases・ログイン済みなら読める）を1回だけ取得し、すでに取り込んだGAS由来の行も正規化し直す
async function loadStoreAliases_(){
  if(D.storeAliasRowsReq_) return; D.storeAliasRowsReq_=true;
  try{
    const jwt=await portalAccessToken().catch(()=>null); if(!jwt) return;
    const r=await fetch(SSO_SUPA_URL+'/rest/v1/store_aliases?select=alias,store_id&limit=1000',{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt } });
    if(!r.ok) return; const rows=await r.json(); if(!Array.isArray(rows)) return;
    D.storeAliasRows_=rows; D.canonMap_=null;
    let n=0; if(D.dailySrc_==='gas') D.daily.forEach(x=>{ const c=canonStore_(x.store); if(c!==x.store){ x.store=c; n++; } });
    if(D.depositSrc_==='gas') D.deposit.forEach(x=>{ const c=canonStore_(x.store); if(c!==x.store){ x.store=c; n++; } });
    if(n&&!targetModalOpen_()) render();
  }catch(e){ /* 取れなくても内蔵の対応表とマスタ名で動く */ }
}
// 金額列用の列探し: 「…率」「…比」の列は絶対に拾わない（人件費率0.5%の混入防止）。候補の順に完全一致→部分一致
function colAmt_(H,kws){
  const bad=(h)=>/[率比%％]/.test(String(h));
  for(const kw of kws){ const i=H.findIndex(h=>String(h)===kw); if(i>=0) return i; }
  for(const kw of kws){ const i=H.findIndex(h=>!bad(h)&&String(h).indexOf(kw)>=0); if(i>=0) return i; }
  return -1;
}
function ingestDaily(rows){
  if(kdOwnsDaily_()){ D.diag.daily='OK kd（スプレッドシート由来は使用しません）'; return true; }   // kd優先ロック（上のコメント参照）
  const hi=findHeader(rows,['店舗','純売上']);
  const H=rows[hi].map(h=>String(h).trim());
  const iD=colAny(H,['日付','営業日','勤務日','年月日']), iS=colAny(H,['店舗名','店舗']),
        iSl=colAmt_(H,['純売上','総売上','売上']), iG=colAmt_(H,['総客数','客数','店内客数','人数']),
        iPA=colAmt_(H,['アルバイト人件費','PA人件費','ＰＡ人件費']), iEmp=colAmt_(H,['社員人件費']),
        iL0=colAmt_(H,['人件費合計','人件費']), iC=colAmt_(H,['仕入金額','仕入','原価']), iCash=colAmt_(H,['現金']),
        iEmpBase=colAny(H,['社員給与賞与']), iWelf=colAny(H,['法定福利費']), iComm=colAny(H,['通勤手当']),
        iGrp=colAny(H,['組数','客組数','会計組数','会計数']);
  if(iD<0||iS<0||iSl<0){ D.diag.daily='列が見つかりません（必要: 店舗名・日付/営業日・純売上）'; return false; }
  // 人件費合計の列が「アルバイト人件費」「社員人件費」と同じ列を指してしまう場合は無効にし、PA＋社員の和を使う（部分一致の取り違え防止）
  const iL=(iL0===iPA||iL0===iEmp)?-1:iL0;
  const recs=[]; let max=0;
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i]; const st=canonStore_(String(c[iS]||'').trim()); const t=parseDateStr(c[iD]);
    if(!st||!t) continue;
    recs.push({ store:st, t, sales:num(c[iSl]), guests:num(c[iG]), pa:num(c[iPA]), emp:num(c[iEmp]), labor:iL>=0?num(c[iL]):(num(c[iPA])+num(c[iEmp])), cost:num(c[iC]), cash:num(c[iCash]),
      groups:(iGrp>=0&&String(c[iGrp]).trim()!=='')?num(c[iGrp]):null,
      empBase:iEmpBase>=0?num(c[iEmpBase]):0, welfare:iWelf>=0?num(c[iWelf]):0, commute:iComm>=0?num(c[iComm]):0 });
    if(t>max)max=t;
  }
  if(!recs.length){ D.diag.daily='0件（ヘッダーは一致したがデータ行なし）'; return false; }
  D.daily=recs; D.maxDate=new Date(max); D.diag.daily='OK '+recs.length+'件'; D.dailyReal_=true; D.dailyProvisional=false; D.dailySrc_='gas';
  D.hasLaborSplit=(iEmpBase>=0&&iWelf>=0&&iComm>=0);
  const jstYest=(()=>{ const n=new Date(Date.now()+9*3600000); return new Date(n.getUTCFullYear(),n.getUTCMonth(),n.getUTCDate()-1).getTime(); })();
  D.refDate=new Date(Math.min(max,jstYest));
  return true;
}
function ingestMedia(rows){
  const hi=findHeader(rows,['店舗','媒体']);
  const H=rows[hi].map(h=>String(h).trim());
  const iS=colAny(H,['店舗名','店舗']), iD=colAny(H,['営業日','日付']), iM=colAny(H,['媒体名','媒体']), iG=colAny(H,['人数','客数']);
  const iN=colAny(H,['純売上','総売上','売上']);
  const iGrp=colAny(H,['組数','客組数','会計組数']); // 外販向けに組数も取り込む
  if(iD<0||iM<0||iN<0){ D.diag.media='列が見つかりません（必要: 営業日/日付・媒体・売上）'; return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i]; const st=String(c[iS]||'').trim(); const t=parseDateStr(c[iD]);
    if(!st||!t) continue;
    recs.push({ store:st, t, media:String(c[iM]||'').trim(), guests:num(c[iG]), groups:num(c[iGrp]), net:num(c[iN]) });
  }
  if(!recs.length){ D.diag.media='0件'; return false; }
  D.media=recs; D.diag.media='OK '+recs.length+'件'; return true;
}
// 2026-09-14追加（指示書_デリバリー売上取込_担当別）: bqGetDelivery（GAS新設）の結果をD.mediaへ
// 追加合流させる。ingestMedia()と違い「上書き」ではなく「追記」（デリバリー売上は既存の媒体別DB/
// stg_mediaとは別経路で管理されるBQテーブル由来のため、両方を消さずに合わせて表示する必要がある）。
// 呼ぶたびに前回分のデリバリー行だけを除いてから追加し直す（媒体名'ロケットナウ'で識別・重複防止）。
const DELIVERY_MEDIA_NAMES_=new Set(['ロケットナウ','Uber Eats']);   // デリバリー媒体の表示名（GASのchName／kd_delivery_daily.channelと同じ。媒体が増えたらここへ足す）
function ingestDeliveryMedia(rows){
  if(!Array.isArray(rows)||rows.length<2) return false;
  const hi=findHeader(rows,['店舗','媒体']);
  const H=rows[hi].map(h=>String(h).trim());
  const iS=colAny(H,['店舗名','店舗']), iD=colAny(H,['営業日','日付']), iM=colAny(H,['媒体名','媒体']), iG=colAny(H,['客数','人数']);
  const iN=colAny(H,['純売上','総売上','売上']), iGrp=colAny(H,['客組数','組数']);
  if(iD<0||iM<0||iN<0) return false;
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i]; const st=String(c[iS]||'').trim(); const t=parseDateStr(c[iD]);
    if(!st||!t) continue;
    recs.push({ store:st, t, media:String(c[iM]||'').trim(), guests:num(c[iG]), groups:num(c[iGrp]), net:num(c[iN])/FL_DELIVERY_TAX_DIVISOR_ });   // 取込は税込(8%)のため、ここで税抜に換算（2026-11-11ユーザー指示：デリバリー売上は税抜で表示・集計）
  }
  D.media=D.media.filter(r=>!DELIVERY_MEDIA_NAMES_.has(r.media)).concat(recs);   // 2026-12-19: Uber Eats追加。ロケットナウだけでなくデリバリー媒体を全部洗い替える
  D.diag['delivery']='OK '+recs.length+'件';
  return true;
}
function ingestDeposit(rows){
  if(kdOwnsDeposit_()){ D.diag.deposit='OK kd（スプレッドシート由来は使用しません）'; return true; }   // kd優先ロック
  const hi=findHeader(rows,['店舗','入金']);
  const H=rows[hi].map(h=>String(h).trim());
  const iS=colAny(H,['店舗名','店舗']), iD=colAny(H,['日付','営業日','入金日']), iA=colAny(H,['入金額','入金合計','入金']);
  if(iS<0||iD<0||iA<0){ D.diag.deposit='列が見つかりません（必要: 店舗・日付/営業日・入金額/入金合計）'; return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i]; const st=canonStore_(String(c[iS]||'').trim()); const t=parseDateStr(c[iD]);
    if(!st||!t) continue;
    recs.push({ store:st, t, amount:num(c[iA]) });
  }
  if(!recs.length){ D.diag.deposit='0件'; return false; }
  D.deposit=recs; D.depositSrc_='gas'; D.diag.deposit='OK '+recs.length+'件'; return true;
}
function ingestReview(rows){
  const hi=findHeader(rows,['店舗','平均星']);
  const H=rows[hi].map(h=>String(h).trim());
  const iD=colAny(H,['取得日','日付']), iS=colAny(H,['店舗名','店舗']), iC=colAny(H,['累計','件数']), iSt=colAny(H,['平均星','星','評価']), iDl=colOf(H,'前回比');
  if(iS<0||iSt<0){ D.diag.review='列が見つかりません（必要: 店舗名・平均星）'; return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i]; const st=String(c[iS]||'').trim(); if(!st)continue;
    // 取得日は「前日までの実績」なので1日前に寄せる（例: 8/1取得 → 7/31の週の増加として集計）
    const t0=parseDateStr(c[iD]); const t=t0?dayMs(addD(new Date(t0),-1)):0;
    // ft=実際の取得日（表示用）。t=集計用の基準日（取得日−1）
    recs.push({ store:st, t, ft:(t0?dayMs(new Date(t0)):0), count:num(c[iC]), star:num(c[iSt]), delta:num(c[iDl]) });
  }
  if(!recs.length){ D.diag.review='0件'; return false; }
  D.review=recs; D.diag.review='OK '+recs.length+'件'; return true;
}
function ingestAd(rows){
  // 見出し行を検出：広告費(広告/費用/金額) と 日付/年月/店舗 を含む行。タイトル行が上にあってもズレない
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,12);i++){
    const line=rows[i].map(x=>String(x==null?'':x)).join(',');
    if(/広告費|広告|費用|金額/.test(line) && /年月|日付|店舗/.test(line)){ hi=i; break; }
  }
  if(hi<0) hi=0;
  const H=rows[hi].map(h=>String(h).trim());
  const iD=colAny(H,['日付','年月','年月日']), iS=colOf(H,'店舗'), iM=colOf(H,'媒体');
  let iC=colOf(H,'広告費'); if(iC<0)iC=colOf(H,'広告'); if(iC<0)iC=colOf(H,'費用'); if(iC<0)iC=colOf(H,'金額');
  let iOK=colOf(H,'確認'); if(iOK<0)iOK=colOf(H,'承認');
  if(iD<0||iC<0){ D.diag['広告']='列が見つかりません（必要: 日付または年月・広告費）／見出し行: '+H.filter(Boolean).join('|'); return false; }
  const okVal=(v)=>{const s=String(v==null?'':v).trim().toUpperCase();return s==='TRUE'||s==='✓'||s==='✔'||s==='○'||s==='◯'||s==='済'||s==='OK'||s==='1'||s==='はい';};
  // 「確認」列は"使っている時だけ"フィルタに使う。1つもチェックが無い＝運用していないとみなし、全行を表示（数字を入れたのに未接続、を防ぐ）
  let anyChecked=false;
  if(iOK>=0){ for(let i=hi+1;i<rows.length;i++){ if(okVal(rows[i][iOK])){ anyChecked=true; break; } } }
  const useConfirm = iOK>=0 && anyChecked;
  const recs=[]; let dateSkipped=0;
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i];
    if(useConfirm && !okVal(c[iOK])) continue;
    const t=parseDateStr(c[iD])||parseYm(c[iD]);
    if(!t){ if(String(c[iC]||'').trim()||String(c[iS]||'').trim()) dateSkipped++; continue; }
    recs.push({ store:String(iS>=0?c[iS]||'':'').trim(), t, media:String(iM>=0?c[iM]||'':'').trim(), cost:num(c[iC]) });
  }
  if(!recs.length){ D.diag['広告']='0件'+(dateSkipped>0?'（'+dateSkipped+'行あるが日付/年月列を読めていません）':'（データ行がありません）'); return false; }
  D.ad=recs; D.diag['広告']='OK '+recs.length+'件'+(useConfirm?'（確認済みのみ）':''); return true;
}
// 広告効果シート（DB_広告効果: 年月×店舗×媒体のアクセス数・ネット予約組数/人数・電話数）を取り込む
const isAdFxKey=(k)=>/広告効果|adfx|ad_?kpi|広告kpi/i.test(String(k));
function ingestAdFx(rows){
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,12);i++){
    const line=rows[i].map(x=>String(x==null?'':x)).join(',');
    if(/アクセス/.test(line)&&/予約|組数/.test(line)){ hi=i; break; }
  }
  if(hi<0) hi=0;
  const H=rows[hi].map(h=>String(h).trim());
  const iD=colAny(H,['年月','日付']), iS=colOf(H,'店舗'), iM=colOf(H,'媒体');
  const iA=colOf(H,'アクセス');
  const iG=colAny(H,['ネット予約組数','予約組数','NET件数','NET組数','ネット予約件数','予約件数','組数']);
  let iP=colAny(H,['ネット予約人数','予約人数','NET人数']); if(iP<0){const x=colOf(H,'人数'); if(x>=0&&x!==iG)iP=x;}
  const iT=colAny(H,['電話数','電話']);
  // 以下はダッシュボードの集計には使わないが、売上入力モーダルで既存値を出すために保持する
  const iTel2=colAny(H,['TEL件数']), iTelP=colAny(H,['TEL人数']);
  const iTG=colAny(H,['総組数']), iTP=colAny(H,['総人数']), iTS=colAny(H,['総売上']), iFee=colAny(H,['集客手数料']);
  if(iD<0||(iA<0&&iG<0)){ D.diag['広告効果']='列が見つかりません（必要: 年月・アクセス数または予約組数）／見出し行: '+H.filter(Boolean).join('|'); return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i];
    const t=parseDateStr(c[iD])||parseYm(c[iD]); if(!t)continue;
    const access=iA>=0?num(c[iA]):0, grp=iG>=0?num(c[iG]):0, ppl=iP>=0?num(c[iP]):0, tel=iT>=0?num(c[iT]):0;
    const telCnt=iTel2>=0?num(c[iTel2]):0, telPpl=iTelP>=0?num(c[iTelP]):0;
    const tGrp=iTG>=0?num(c[iTG]):0, tPpl=iTP>=0?num(c[iTP]):0, tSales=iTS>=0?num(c[iTS]):0, fee=iFee>=0?num(c[iFee]):0;
    if(!(access||grp||ppl||tel||telCnt||tGrp||tPpl||tSales||fee))continue;
    recs.push({ store:String(iS>=0?c[iS]||'':'').trim(), t, media:String(iM>=0?c[iM]||'':'').trim(), access, grp, ppl, tel,
      telCnt, telPpl, tGrp, tPpl, tSales, fee });
  }
  if(!recs.length){ D.diag['広告効果']='0件'; return false; }
  D.adfx=recs; D.diag['広告効果']='OK '+recs.length+'件'; return true;
}
// 予約明細（管理シート💾予約DB: 予約一覧CSV貼り付け）。曜日別・当日予約の時刻分析用
const isRsvKey=(k)=>/予約DB|予約明細|予約一覧|reserv/i.test(String(k))||String(k)==='予約';
function ingestRsv(rows){
  if(!rows||!rows.length) return false;
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,5);i++){ const line=rows[i].map(x=>String(x==null?'':x)).join(','); if(/来店日/.test(line)){hi=i;break;} }
  if(hi<0){ D.diag['予約']='見出し行（来店日）が見つかりません'; return false; }
  const H=rows[hi].map(h=>String(h).trim());
  const iD=colOf(H,'来店日'), iT=colOf(H,'来店時間');
  let iP=H.findIndex(h=>h==='人数'); if(iP<0)iP=H.findIndex(h=>/人数/.test(h)&&!/子/.test(h));
  const iS=colOf(H,'ステータス'), iW=colAny(H,['受付窓口','経路','媒体']);
  const iC=colOf(H,'作成日'), iCT=colOf(H,'作成時間');
  const iSt=H.findIndex(h=>/店舗/.test(h));
  const iNo=colAny(H,['予約No','予約番号','予約ID']); // 2026-08-30追加: BQ自動取込側とのつき合わせ（重複防止）に使う
  if(iD<0){ D.diag['予約']='来店日列がありません／見出し行: '+H.filter(Boolean).join('|'); return false; }
  const hhmm=(v)=>{ const m2=String(v==null?'':v).match(/(\d{1,2}):(\d{2})/); return m2?(+m2[1]+(+m2[2])/60):-1; };
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i]; const t=parseDateStr(c[iD]); if(!t)continue;
    recs.push({ t, hh:iT>=0?hhmm(c[iT]):-1, n:iP>=0?num(c[iP])||0:0,
      st:String(iS>=0?c[iS]||'':'').trim(), win:String(iW>=0?c[iW]||'':'').trim(),
      ct:iC>=0?parseDateStr(c[iC]):0, ch:iCT>=0?hhmm(c[iCT]):-1,
      no:iNo>=0?String(c[iNo]||'').trim():'',
      store:String(iSt>=0?c[iSt]||'':'').trim() });
  }
  if(!recs.length){ D.diag['予約']='0件'; return false; }
  D.rsv=recs; D.diag['予約']='OK '+recs.length+'件'; return true;
}
// 設定単価（データベース版・2026-12-13）: ad_unit_prices から読み、従来のシート形式の行に直して ingestTanka に渡す。読めない役職は従来（シート）のまま。
async function fetchTankaDb_(force){
  if(D.tankaLoading_||(D.tankaDbTried_&&!force)) return;
  D.tankaLoading_=true; D.tankaDbTried_=true;
  try{
    const list=await reqFormRpc_('tanka_list');
    const rows=[['店舗','媒体','設定単価','平均1組人数','電話CV','メモ']].concat((Array.isArray(list)?list:[]).map(r=>[r.store_name||'',r.media_name,Number(r.price)||0,r.avg_people==null?'':Number(r.avg_people),r.phone_cv==null?'':Number(r.phone_cv),r.memo||'']));
    if(rows.length<=1){ D.tankaEmptyDb_=true; tankaMigrateOnce_(); }   // データベースがまだ空: 初回だけ、シートの内容を移す（下）
    else{ D.tankaDb_=false; D._tankaIngest=true; ingestTanka(rows); D._tankaIngest=false; D.tankaDb_=true; D.tankaEmptyDb_=false; }
    if(!targetModalOpen_()) render();
  }catch(e){ /* 権限が無い・通信失敗: 従来（シート）のまま */ }
  D.tankaLoading_=false;
}
// 初回の移行（1回きり・社長/本部のみ・自動）: データベースの単価が空で、シート由来の単価(D.tankaRows)が読めているときだけ、tanka_import で全行を入れる（既にある行は上書きしない）。
async function tankaMigrateOnce_(){
  if(!D.tankaEmptyDb_||D.tankaImporting_||!isAdminRole()||!(D.tankaRows||[]).length) return;
  D.tankaImporting_=true;
  try{
    const rows=D.tankaRows.map(r=>({ store:r.store||'', media:r.media, price:r.price, avg:r.avg||null, cv:r.cv?(r.cv*100):null, memo:r.memo||'' }));
    const n=await reqFormRpc_('tanka_import',{ p_rows:rows });
    toast('単価設定をデータベースへ移行しました（'+n+'件）');
    D.tankaEmptyDb_=false; fetchTankaDb_(true);
  }catch(e){ /* 失敗してもシートのまま動く。次の読み込みでもう一度試す */ }
  D.tankaImporting_=false;
}
// 設定単価シート（DB_単価設定: 店舗×媒体の想定客単価）。予想売上＝ネット予約人数×設定単価
const isTankaKey=(k)=>/単価/.test(String(k))||/tanka|unit_?price/i.test(String(k));
function ingestTanka(rows){
  if(D.tankaDb_&&!D._tankaIngest) return true;   // データベース版に切り替え済み（スプレッドシートの単価設定は読まない）
  if(!rows||!rows.length) return false;
  const H=rows[0].map(h=>String(h).trim());
  let iS=colOf(H,'店舗'), iM=colOf(H,'媒体'), iV=colAny(H,['設定単価','客単価','単価']);
  let iAvg=colAny(H,['平均1組人数','平均１組人数','1組人数','１組人数','組人数']), iCv=colAny(H,['電話CV','電話ＣＶ','電話成約']), iMemo=colOf(H,'メモ');
  let start=1;
  if(iV<0){ iS=0;iM=1;iV=2;start=0; iAvg=-1;iCv=-1;iMemo=-1; }   // 見出しなし＝A:店舗 B:媒体 C:単価とみなす
  const map={}, avg={}, cv={}, list=[]; let n=0;
  for(let i=start;i<rows.length;i++){
    const c=rows[i]; const v=num(c[iV]);
    const stRaw=String(iS>=0?c[iS]||'':'').trim(), mdRaw=String(iM>=0?c[iM]||'':'').trim();
    const md=canonMedia(mdRaw);
    const key=stRaw+'|'+md;
    let a=0,z=0;
    if(iAvg>=0){ a=num(c[iAvg]); if(a>0) avg[key]=a; }
    if(iCv>=0){ z=num(c[iCv]); if(z>0){ if(z>=1)z=z/100; cv[key]=z; } }  // 30% でも 0.3 でもOK（1以上＝%表記とみなす）
    if(!(v>0))continue;
    map[key]=v; n++;
    // 単価設定モーダル（App.tankaEdit系）の一覧・編集フォーム用に生の行も保持（店舗/媒体はcanonMedia前の原文）
    list.push({ store:stRaw, media:mdRaw, price:v, avg:a||0, cv:z>=1?z/100:z||0, memo:iMemo>=0?String(c[iMemo]||'').trim():'' });
  }
  if(!n){ D.diag['単価設定']='0件'; return false; }
  D.tanka=map; D.tankaAvg=avg; D.tankaCv=cv; D.tankaRows=list; D.diag['単価設定']='OK '+n+'件'; if(!D._tankaIngest&&D.tankaEmptyDb_) setTimeout(tankaMigrateOnce_,0); return true;
}
// 媒体手数料設定（データベース版・2026-12-13）: media_fee_settings から読み、シート形式の行に直して ingestMediaFee に渡す。読めない役職は従来（シート）のまま。
async function fetchMediaFeeDb_(force){
  if(D.mediaFeeLoading_||(D.mediaFeeDbTried_&&!force)) return;
  D.mediaFeeLoading_=true; D.mediaFeeDbTried_=true;
  try{
    const list=await reqFormRpc_('media_fee_list');
    const rows=[['媒体','計算方式','手数料率／単価','対象店舗','プラン','メモ']].concat((Array.isArray(list)?list:[]).map(r=>[r.media_name,r.method,r.value,r.store_name||'',r.plan||'',r.memo||'']));
    if(rows.length<=1){ D.mediaFeeEmptyDb_=true; mediaFeeMigrateOnce_(); }   // データベースがまだ空: 初回だけ、シートの内容を移す
    else{ D.mediaFeeDb_=false; D._mfIngest=true; ingestMediaFee(rows); D._mfIngest=false; D.mediaFeeDb_=true; D.mediaFeeEmptyDb_=false; }
    if(!targetModalOpen_()) render();
  }catch(e){ /* 権限が無い・通信失敗: 従来（シート）のまま */ }
  D.mediaFeeLoading_=false;
}
async function mediaFeeMigrateOnce_(){
  if(!D.mediaFeeEmptyDb_||D.mediaFeeImporting_||!isAdminRole()||!(D.mediaFeeRows||[]).length) return;
  D.mediaFeeImporting_=true;
  try{
    const n=await reqFormRpc_('media_fee_import',{ p_rows:D.mediaFeeRows.map(r=>({ media:r.media, method:r.method, value:r.value, store:r.store||'', plan:r.plan||'', memo:r.memo||'' })) });
    toast('媒体手数料設定をデータベースへ移行しました（'+n+'件）');
    D.mediaFeeEmptyDb_=false; fetchMediaFeeDb_(true);
  }catch(e){ /* 失敗してもシートのまま動く。次の読み込みでもう一度試す */ }
  D.mediaFeeImporting_=false;
}
// 媒体手数料設定シート（⚙媒体手数料設定: 媒体×店舗の集客手数料計算式。A-6 Phase2・2026-08-31追加）。
// 参照モックの「予約媒体・手数料設定」モーダル・予約分析タブの媒体別テーブルの推定手数料に使う。
function ingestMediaFee(rows){
  if(D.mediaFeeDb_&&!D._mfIngest) return true;   // データベース版に切り替え済み（スプレッドシートの媒体手数料設定は読まない）
  if(!rows||rows.length<2) return false;
  const H=rows[0].map(h=>String(h).trim());
  const iMedia=colOf(H,'媒体'), iMethod=colAny(H,['計算方式','方式']), iVal=colAny(H,['手数料率／単価','手数料率/単価','手数料率','単価','値']);
  const iStore=colOf(H,'対象店舗'), iPlan=colOf(H,'プラン'), iMemo=colOf(H,'メモ');
  if(iMedia<0||iMethod<0||iVal<0){ D.diag['媒体手数料設定']='見出し行（媒体・計算方式・手数料率／単価）が見つかりません'; return false; }
  const list=[];
  for(let i=1;i<rows.length;i++){
    const c=rows[i];
    const media=String(c[iMedia]||'').trim();
    const method=String(c[iMethod]||'').trim();
    if(!media||!method) continue;
    list.push({
      media, method, value:String(c[iVal]||'').trim(),
      store:iStore>=0?String(c[iStore]||'').trim():'',
      plan:iPlan>=0?String(c[iPlan]||'').trim():'',
      memo:iMemo>=0?String(c[iMemo]||'').trim():''
    });
  }
  D.mediaFeeRows=list; D.diag['媒体手数料設定']='OK '+list.length+'件'; if(!D._mfIngest&&D.mediaFeeEmptyDb_) setTimeout(mediaFeeMigrateOnce_,0); return true;
}
// 媒体×店舗の手数料設定を引く：店舗×媒体 → 全店×媒体 の順（店舗名はcanonMediaと同じ緩い一致）
function mediaFeeOf(mediaRaw,store){
  const media=canonMedia(mediaRaw); const rows=D.mediaFeeRows||[];
  return rows.find(r=>canonMedia(r.media)===media&&r.store&&r.store===store)
    ||rows.find(r=>canonMedia(r.media)===media&&!r.store)||null;
}
// 手数料の推定額を計算する（4方式）。予約件数・予約人数・予約売上はrsvAnalysisTopHtml_等で
// 集計済みの値をそのまま渡す（この関数自体は再集計しない）。
function mediaFeeEstimate(cfg,sales,ppl,cnt){
  if(!cfg) return null;
  const v=String(cfg.value||'').replace(/[,¥\s]/g,'');
  const isPct=/%/.test(v);
  const num2=Number(v.replace('%',''))||0;
  if(cfg.method==='予約売上 × 手数料率') return Math.round(sales*(isPct?num2/100:num2));
  if(cfg.method==='予約人数 × 単価') return Math.round(ppl*num2);
  if(cfg.method==='予約件数 × 単価') return Math.round(cnt*num2);
  if(cfg.method==='固定費') return Math.round(num2);
  return null;
}
// 設定単価を引く：店舗×媒体 → 店舗のみ → 全店×媒体 → 全店共通 の順
function tankaOf(store,cm){
  const t=D.tanka||{};
  return t[store+'|'+cm]||t[store+'|']||t['|'+cm]||t['|']||0;
}
// 平均1組人数・電話CV も同じ優先順位で引く
function tkOf(m,store,cm){ m=m||{}; return m[store+'|'+cm]||m[store+'|']||m['|'+cm]||m['|']||0; }
function tankaAvgOf(store,cm){ return tkOf(D.tankaAvg,store,cm); }
function tankaCvOf(store,cm){ return tkOf(D.tankaCv,store,cm); }
/* ---- 入金備考（DB_入金備考: 日付×店舗×備考） ---- */
const isDepNoteKey=(k)=>/^入金備考$/.test(String(k).trim());
const depNoteKey=(store,t)=>normStore(store)+'|'+ymdStr(t);
function ingestDepNote(rows){
  if(D.depNoteDb_) return true;   // データベース版に切り替え済み（スプレッドシートの備考は読まない）
  if(!rows||rows.length<2){ D.depNote={}; D.diag['入金備考']='0件'; return false; }
  const H=rows[0].map(h=>String(h).trim());
  const iD=colAny(H,['日付']), iS=colAny(H,['店舗']), iN=colAny(H,['備考']);
  if(iD<0||iS<0||iN<0){ D.diag['入金備考']='列が見つかりません（必要: 日付・店舗・備考）'; return false; }
  const map={}; let n=0;
  for(let i=1;i<rows.length;i++){
    const c=rows[i]; const t=parseDateStr(c[iD]); const st=String(c[iS]||'').trim(); const note=String(c[iN]||'');
    if(!t||!st||!note) continue;
    map[depNoteKey(st,t)]=note; n++;
  }
  D.depNote=map; D.diag['入金備考']='OK '+n+'件'; return true;
}
function depNoteOf(store,t){ return (D.depNote||{})[depNoteKey(store,t)]||''; }
/* ---- レジ金差異（2026-12-11・社長/本部のみ）: 実際の現金とレジの現金のずれ。+は過剰・−は不足。入金予定＝現金売上＋差異。Supabase deposit_variances（RPC）。 ---- */
async function fetchDepVar_(force){
  if(!isAdminRole()) return;
  if(D.depVarLoading_){ if(force) D.depVarDirty_=true; return; }   // 取得中に新しい合図が来たら、終わったあとにもう一度取り直す
  if(D.depVarLoaded_&&!force) return;
  D.depVarLoading_=true;
  try{
    const rows=await reqFormRpc_('deposit_variance_list');
    D.depVar=(Array.isArray(rows)?rows:[]).map(r=>{ const t=parseDateStr(r.variance_date); return t?{ id:r.id, store:r.store_name, t, amount:Number(r.amount)||0, note:r.note||'', by:r.entered_by_name||'' }:null; }).filter(Boolean);
    D.depVarErr_='';
  }catch(e){ D.depVar=[]; D.depVarErr_=String(e&&e.message||e); }
  D.depVarLoaded_=true; D.depVarLoading_=false;
  if(S.tab==='deposit'&&!targetModalOpen_()) render();
}
const lightBusy_={};
async function lightReload_(keys){
  if(lightBusy_[keys]||!S.auth||!S.auth.token||S.modal) return;
  lightBusy_[keys]=true;
  try{
    const d=await api({ action:'data', token:S.auth.token, months:monthsWindow(), keys }, 60000);
    if(d&&d.ok){ ingestSheets(d.sheets||{}, true); render(); }
  }catch(e){ /* 取れなくても今のまま（60秒ごとの確認が別にある） */ }
  finally{ lightBusy_[keys]=false; }
}
// PL入力・広告・スポット人件費の他タブ反映（ns:pl）。保存した本人の画面と同じ「PLだけ」の取り直しを使う（全体の再読み込みはしない）。
async function plLightReload_(){
  if(lightBusy_.pl||!S.auth||!S.auth.token||S.modal) return;
  lightBusy_.pl=true;
  try{ await fetchData(true,{ only:['pl','PL'], partial:true }); await spotAfterSave_(); }catch(e){ /* 取れなくても今のまま */ }
  finally{ lightBusy_.pl=false; }
  render();
}
// GAS経由の取り直しは重いので、(1)画面を開いて90秒は動かさない（起動の読み込みと取り合わない・接続直後の合図を無視）
// (2)同じ種類は60秒に1回まで（タブを戻すたびの合図で何度も読まない）。間に来た合図は、あけたあとに1回だけ実行する。
const RT_BOOT_AT_=Date.now(); const rtSoonT_={}, rtSoonLast_={};
function rtGasSoon_(slot, fn, gapMs){
  if(rtSoonT_[slot]) return;
  const wait=Math.max(0, gapMs-(Date.now()-(rtSoonLast_[slot]||0)), 90000-(Date.now()-RT_BOOT_AT_));
  rtSoonT_[slot]=setTimeout(()=>{ rtSoonT_[slot]=null; rtSoonLast_[slot]=Date.now(); fn(); }, wait+1000);
}
// 委託先からの入金コメント（2026-12-13 管理ボード21番・担当A）。本部（社長・本部）だけが読み書きできる。本文は信用しない入力＝必ず文字として出す（esc）。
async function fetchDepComments_(force,opt){
  if(!isAdminRole()) return;
  if(D.depCmtLoading_||(D.depCmtLoaded_&&!force)) return;
  D.depCmtLoading_=true;
  try{
    const r=await reqFormRpc_('dep_comment_list',{ p_only_open:false, p_limit:300 });
    D.depComments=Array.isArray(r)?r:[]; D.depCmtLoaded_=true;
    if(opt&&opt.forceRender){ if(!S.modal) render(); }
    else if(!S.modal&&!userEditing_()) render();
  }catch(e){ D.depCmtLoaded_=true; }
  D.depCmtLoading_=false;
}
function depCmtKey_(store,ymd){ return normStore(store)+'|'+ymd; }
// 日別表の印: その店舗・日付の委託先コメントの状態。'' なし／'open'=未返事／'replied'=返事済み(未対応のまま)／'done'=対応済み
function depCmtStateOn_(store,ymd){
  const l=(D.depComments||[]).filter(c=>normStore(c.store)===normStore(store)&&String(c.date).slice(0,10)===ymd);
  if(!l.length) return '';
  if(l.some(c=>!c.resolved_at&&!(c.replies||[]).length)) return 'open';
  if(l.some(c=>!c.resolved_at)) return 'replied';
  return 'done';
}
function depCmtOpenOn_(store,ymd){ return depCmtStateOn_(store,ymd)==='open'; }
const depJst_=(t)=>{ try{ return new Date(t).toLocaleString('ja-JP',{ timeZone:'Asia/Tokyo', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false }); }catch(e){ return ''; } };
function depCommentsPanelHtml_(){
  if(!isAdminRole()) return '';
  const all=D.depComments||[]; const open=all.filter(c=>!c.resolved_at);
  const list=S.depCmtAll?all:open;
  const fmt=depJst_;
  let h=`<div class="panel"><div class="panel-head"><div><h3>💬 委託先からのコメント${open.length?` <span class="badge" style="background:#faf0ec;color:#b5502f">未対応 ${open.length}件</span>`:''}</h3>
    <div class="sub">委託先が入金タブに書いたコメントです。返事は委託先にも見えます。<label style="margin-left:8px"><input type="checkbox" ${S.depCmtAll?'checked':''} onchange="App.depCmtToggleAll(this.checked)"> 対応済みも表示</label></div></div></div>`;
  if(!D.depCmtLoaded_) return h+`<div class="mut" style="padding:8px 2px">読み込み中…</div></div>`;
  if(!list.length) return h+`<div class="mut" style="padding:8px 2px">${S.depCmtAll?'コメントはまだありません':'未対応のコメントはありません（対応済みは右上のチェックで表示できます）'}</div></div>`;
  h+=list.map(c=>{
    const rep=(c.replies||[]).map(y=>`<div style="margin:6px 0 0 18px;padding:6px 9px;background:#f4f1ec;border-radius:6px;font-size:12.5px"><span class="mut" style="font-size:11px">↩ 本部の返事（${esc(y.by||'本部')}）・${esc(fmt(y.at))}（日本時間）・委託先に表示済み</span><div style="white-space:pre-wrap">${esc(y.body)}</div></div>`).join('');
    const done=!!c.resolved_at;
    return `<div style="border-top:1px solid var(--line,#e6e1d8);padding:9px 2px">
      <div style="font-size:12px"><b>${esc(shortStore(c.store))}</b> ・ ${esc(String(c.date).slice(0,10))} ・ <span class="mut">${esc(c.author_name||'委託先')} ${esc(fmt(c.created_at))}（日本時間）</span> ${done?'<span class="badge ok">対応済み</span>':((c.replies||[]).length?'<span class="badge" style="background:#e3eef7;color:#2f6f9f">返事済み</span>':'<span class="badge" style="background:#faf0ec;color:#b5502f">未返事</span>')}</div>
      <div style="white-space:pre-wrap;margin:4px 0;font-size:13px">${esc(c.body)}</div>${rep}
      <div class="no-print" style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap;align-items:center">
        ${done?'':`<input type="text" id="dc-r-${esc(c.id)}" maxlength="1000" placeholder="返事を書く（委託先の入金タブに表示されます）" style="flex:1;min-width:200px;padding:5px 8px">
        <button class="icon-btn primary" onclick="App.depCmtReply('${esc(c.id)}')">返事を送る</button>`}
        <button class="icon-btn" onclick="App.depCmtResolve('${esc(c.id)}',${done?'false':'true'})">${done?'未対応に戻す':'対応済みにする'}</button>
        ${c.store_id?`<button class="icon-btn" data-n="${esc(c.store)}" onclick="App.store(this.dataset.n)">この店舗の入金を見る</button>`:''}
      </div>
      ${done?'':`<div class="mut no-print" style="font-size:11px;margin-top:4px">返事は委託先の入金タブに、本文のまま表示されます。「対応済みにする」と、委託先には「対応済み」と出ます（あとで未対応に戻せます）。</div>`}</div>`;
  }).join('');
  return h+`</div>`;
}
// レジ金差異のリアルタイム更新（2026-12-13 管理ボード19番P4・担当F）: 他の人が差異を入れる/消すと、合図（中身なし）が来て取り直す。
// 部品が読めない・つながらないときは何もしない（今までの動きのまま）。入力中・窓を開いている間は後回し（render側でも入力中は後回し）。
(function(){
  try{
    if(typeof NsRealtime==='undefined'||!NsRealtime.on) return;
    const again=()=>{ if(!isAdminRole()||!D.depVarLoaded_) return; D.depVarDirty_=false; fetchDepVar_(true).then(()=>{ if(D.depVarDirty_){ D.depVarDirty_=false; fetchDepVar_(true); } }); };
    NsRealtime.on('ns:deposit', again, { defer:()=>userEditing_()||!!S.modal });
    NsRealtime.on('ns:deposit', ()=>{ if(isAdminRole()&&D.depCmtLoaded_) fetchDepComments_(true); }, { debounceMs:2000, minGapMs:5000, defer:()=>userEditing_()||!!S.modal });
    // 入金メモ・目標（GAS経由）: 合図を受けたら、その分のシートだけを軽く取り直す（全体の再読み込みは起動をやり直して遅くなるので使わない）。PL入力は別途。
    const lightOpt={ debounceMs:3000, minGapMs:10000, defer:()=>userEditing_()||!!S.modal };
    NsRealtime.on('ns:deposit_note',()=>{ if(D.depNoteDb_) fetchDepNotesDb_(true); },lightOpt);
    NsRealtime.on('ns:mediafee',()=>rtGasSoon_('mediafee',()=>{ if(D.mediaFeeDb_) fetchMediaFeeDb_(true); },20000),lightOpt);
    NsRealtime.on('ns:event',()=>rtGasSoon_('event',()=>{ if(D.eventsDb_) fetchEventsDb_(true); },20000),lightOpt);
    NsRealtime.on('ns:tanka',()=>rtGasSoon_('tanka',()=>{ if(D.tankaDb_) fetchTankaDb_(true); },20000),lightOpt);
    NsRealtime.on('ns:target',()=>rtGasSoon_('target',()=>{ fetchKdEntries_().then(()=>render()).catch(()=>{}); },30000),lightOpt);
    NsRealtime.on('ns:pl',()=>rtGasSoon_('pl',plLightReload_,60000),lightOpt);
  }catch(e){ /* 画面は今までどおり動かす */ }
})();
// 入金メモ（データベース版・2026-12-13）: スプレッドシート(GAS)経由は10〜30秒かかるため deposit_notes から読む。読めない役職は従来の読み方のまま。
async function fetchDepNotesDb_(force){
  if(D.depNoteLoading_||(D.depNoteDbTried_&&!force)) return;
  D.depNoteLoading_=true; D.depNoteDbTried_=true;
  try{
    const rows=await reqFormRpc_('deposit_note_list');
    const map={}; (Array.isArray(rows)?rows:[]).forEach(r=>{ const t=parseDateStr(r.note_date); if(t&&r.note) map[depNoteKey(r.store_name,t)]=r.note; });
    D.depNote=map; D.depNoteDb_=true;
    if(S.tab==='deposit'&&!targetModalOpen_()) render();
  }catch(e){ /* 権限が無い・通信失敗: 従来（スプレッドシート）のまま */ }
  D.depNoteLoading_=false;
}
function depVarOf_(keySet,from,to){ let v=0; (D.depVar||[]).forEach(r=>{ if(keySet.has(normStore(r.store))&&r.t>=from&&r.t<=to) v+=r.amount; }); return v; }

/* ---- 役職・権限ごとの既定（DB_権限定義） ----
 * 優先順位: アカウント個別の設定 → 役職の行 → 権限の行 → コード内の既定
 * シートを編集すればコード変更なしで全員に反映される。 */
const isRoleDefKey=(k)=>/^権限定義$|^役職定義$/.test(String(k).trim());
function ingestRoleDef(rows){
  if(!rows||rows.length<2){ D.roleDef={}; D.diag['権限定義']='0件'; return false; }
  const H=rows[0].map(h=>String(h).trim());
  const iK=colAny(H,['区分']), iN=colAny(H,['名称','名前']), iT=colAny(H,['表示するタブ','表示タブ','タブ']), iF=colAny(H,['使える機能','機能']);
  if(iN<0){ D.diag['権限定義']='列が見つかりません（必要: 名称）'; return false; }
  const out={}; let n=0;
  for(let i=1;i<rows.length;i++){
    const c=rows[i]; const name=String(c[iN]||'').trim(); if(!name) continue;
    const kind=String(iK>=0?c[iK]||'':'').trim()||'権限';
    out[kind+'|'+name]={ tabs:String(iT>=0?c[iT]||'':'').trim(), feats:String(iF>=0?c[iF]||'':'').trim() };
    n++;
  }
  D.roleDef=out; D.diag['権限定義']='OK '+n+'件'; return true;
}
// シートに書かれた既定を引く（役職優先→権限）。未設定・空欄なら null を返して次の候補へ委ねる
function roleDefOf(field){
  const acc=S.auth&&S.auth.account; if(!acc) return null;
  const d=D.roleDef||{};
  const cand=[acc.position?('役職|'+acc.position):null, acc.role?('権限|'+acc.role):null].filter(Boolean);
  for(const k of cand){ const r=d[k]; if(r&&r[field]) return r[field]; }
  return null;
}
/* ---- 週報（DB_週報 / DB_週報回答 / DB_週報FB / DB_週報テンプレート） ----
 * 週の区切りは「火曜〜翌月曜」。分析タブの月内ブロック週（1-7日…）とは別物。
 * 判定は厳密一致にする（「週報回答」が「週報」にも前方一致してしまうため）。 */
const isWkTplKey=(k)=>/^週報テンプレート$|^週報フォーマット$/.test(String(k).trim());
const isWkAnsKey=(k)=>/^週報回答$/.test(String(k).trim());
const isWkFbKey =(k)=>/^週報FB$|^週報フィードバック$/i.test(String(k).trim());
const isWkRepKey=(k)=>/^週報$/.test(String(k).trim());
// テンプレート: 役職 / 表示順 / 項目名 / 入力形式 / 必須
function ingestWkTemplate(rows){
  if(!rows||rows.length<2){ D.diag['週報テンプレート']='0件'; return false; }
  const H=rows[0].map(h=>String(h).trim());
  const iP=colAny(H,['役職']), iO=colAny(H,['表示順','順']), iL=colAny(H,['項目名','項目','質問']),
        iT=colAny(H,['入力形式','形式']), iR=colAny(H,['必須']);
  if(iP<0||iL<0){ D.diag['週報テンプレート']='列が見つかりません（必要: 役職・項目名）'; return false; }
  const out={};
  for(let i=1;i<rows.length;i++){
    const c=rows[i]; const pos=String(c[iP]||'').trim(), label=String(c[iL]||'').trim();
    if(!pos||!label) continue;
    (out[pos]=out[pos]||[]).push({
      order: iO>=0?(num(c[iO])||i):i, label,
      type: (iT>=0?String(c[iT]||'').trim():'')||'長文',
      required: iR<0?true:/^(TRUE|1|はい|必須|○|◯)$/i.test(String(c[iR]||'').trim()),
    });
  }
  Object.keys(out).forEach(k=>out[k].sort((a,b)=>a.order-b.order));
  D.wkTpl=out; D.diag['週報テンプレート']='OK '+Object.keys(out).length+'役職'; return true;
}
// 提出記録: ID / 週開始日 / 投稿者ID / 投稿者名 / 店舗 / 役職 / 提出日時 / 更新日時
function ingestWkReports(rows){
  if(!rows||rows.length<2){ D.wkRep=[]; D.diag['週報']='0件'; return false; }
  const H=rows[0].map(h=>String(h).trim());
  const iId=colAny(H,['ID']), iW=colAny(H,['週開始日','週']), iU=colAny(H,['投稿者ID']), iN=colAny(H,['投稿者名']),
        iS=colAny(H,['店舗']), iP=colAny(H,['役職']), iT=colAny(H,['提出日時']), iUp=colAny(H,['更新日時']);
  if(iId<0||iW<0||iU<0){ D.diag['週報']='列が見つかりません'; return false; }
  const recs=[];
  for(let i=1;i<rows.length;i++){
    const c=rows[i]; const id=String(c[iId]||'').trim(); const t=parseDateStr(c[iW]);
    if(!id||!t) continue;
    recs.push({ id, week:t, userId:String(c[iU]||'').trim(), userName:String(iN>=0?c[iN]||'':'').trim(),
      store:String(iS>=0?c[iS]||'':'').trim(), position:String(iP>=0?c[iP]||'':'').trim(),
      submittedAt:iT>=0?parseDateStr(c[iT]):0, updatedAt:iUp>=0?parseDateStr(c[iUp]):0 });
  }
  D.wkRep=recs; D.diag['週報']='OK '+recs.length+'件'; return true;
}
// 回答（縦持ち）: 週報ID / 表示順 / 項目名 / 回答
function ingestWkAnswers(rows){
  if(!rows||rows.length<2){ D.wkAns={}; D.diag['週報回答']='0件'; return false; }
  const H=rows[0].map(h=>String(h).trim());
  const iId=colAny(H,['週報ID']), iO=colAny(H,['表示順','順']), iL=colAny(H,['項目名','項目']), iV=colAny(H,['回答']);
  if(iId<0||iL<0){ D.diag['週報回答']='列が見つかりません'; return false; }
  const map={}; let n=0;
  for(let i=1;i<rows.length;i++){
    const c=rows[i]; const id=String(c[iId]||'').trim(); if(!id) continue;
    (map[id]=map[id]||[]).push({ order:iO>=0?(num(c[iO])||i):i, label:String(c[iL]||'').trim(), value:String(iV>=0?c[iV]||'':'') });
    n++;
  }
  Object.keys(map).forEach(k=>map[k].sort((a,b)=>a.order-b.order));
  D.wkAns=map; D.diag['週報回答']='OK '+n+'件'; return true;
}
// フィードバック: ID / 週報ID / 投稿者ID / 投稿者名 / 本文 / 日時
function ingestWkFb(rows){
  if(!rows||rows.length<2){ D.wkFb={}; D.diag['週報FB']='0件'; return false; }
  const H=rows[0].map(h=>String(h).trim());
  const iR=colAny(H,['週報ID']), iU=colAny(H,['投稿者ID']), iN=colAny(H,['投稿者名']), iB=colAny(H,['本文']), iT=colAny(H,['日時']);
  if(iR<0||iB<0){ D.diag['週報FB']='列が見つかりません'; return false; }
  const map={}; let n=0;
  for(let i=1;i<rows.length;i++){
    const c=rows[i]; const rid=String(c[iR]||'').trim(); const body=String(c[iB]||'').trim();
    if(!rid||!body) continue;
    (map[rid]=map[rid]||[]).push({ userId:String(iU>=0?c[iU]||'':'').trim(), userName:String(iN>=0?c[iN]||'':'').trim(),
      body, t:iT>=0?parseDateStr(c[iT]):0 });
    n++;
  }
  D.wkFb=map; D.diag['週報FB']='OK '+n+'件'; return true;
}
// PL経費シート（DB_PL: 年月×店舗×費目×金額の縦持ち）を取り込む
const isPLKey=(k)=>/^pl$|^ＰＬ$|損益|pl経費|経費db/i.test(String(k).trim());
// ダイニー来店アンケート（また来たいと思いますか？の点数）を取り込む
const isDiniiKey=(k)=>/ダイニー|dinii/i.test(String(k));
function ingestDinii(rows){
  // 見出し行：店舗 ＋「また来たい/またきたい」を含む行を探す
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,12);i++){
    const line=rows[i].map(x=>String(x==null?'':x)).join(',');
    if(/また来|またき/.test(line)&&/店舗/.test(line)){ hi=i; break; }
  }
  if(hi<0) hi=0;
  const H=rows[hi].map(h=>String(h).trim());
  const iS=colAny(H,['店舗名','店舗']), iD=colAny(H,['来店日','来店','日付','営業日','タイムスタンプ','回答日']);  // 来店日時を最優先（回答日時より前）
  let iQ=H.findIndex(h=>/また来|またき/.test(h));
  if(iQ<0&&H.length>6) iQ=6;   // 見出しで見つからなければG列を採用
  if(iS<0||iQ<0){ D.diag['dinii']='列が見つかりません（必要: 店舗名・また来たい点数）／見出し行: '+H.filter(Boolean).join('|'); return false; }
  // アンケートの設問列（自由記述・カテゴリ）をすべて拾う。店舗/日時/来店回数/再来店点数/LINE IDなどのメタ列は除外。
  const metaRe=/^(店舗|来店回数|回数|回答日|来店日|来店日時|営業日|日付|タイムスタンプ|当店にまた来|また来|またき)|LINE\s?ID|LINEID|ラインID/i;
  const qCols=[];
  for(let c=0;c<H.length;c++){
    if(c===iS||c===iD||c===iQ) continue;
    const nm=String(H[c]||'').trim();
    if(!nm||metaRe.test(nm)) continue;
    qCols.push({ idx:c, name:nm });
  }
  D.diniiCols=qCols;
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i]; const st=String(c[iS]||'').trim(); if(!st)continue;
    // 0点も有効回答としてカウントする。除外するのは「空欄」と「数字を含まないテキスト（未回答等）」のみ
    const raw=String(c[iQ]==null?'':c[iQ]).trim().replace(/[０-９]/g,ch=>String.fromCharCode(ch.charCodeAt(0)-0xFEE0));  // 全角数字→半角
    if(raw===''||!/[0-9]/.test(raw)) continue;
    // 各設問の回答を保持（空欄はスキップ）
    const ans={};
    qCols.forEach(q=>{ const v=String(c[q.idx]==null?'':c[q.idx]).trim(); if(v) ans[q.name]=v; });
    recs.push({ store:st, t:iD>=0?(parseDateStr(c[iD])||0):0, score:num(raw), ans });
  }
  if(!recs.length){ D.diag['dinii']='0件（また来たい点数の列に数値がありません）'; return false; }
  D.dinii=recs; D.diag['dinii']='OK '+recs.length+'件 ／ 設問'+qCols.length+'列'; return true;
}
// 対象店舗×期間のダイニー平均（期間内に回答が無ければ累計も返す）
// ダイニー点数の表示は整数（四捨五入）。2026-11-06 ユーザー指示「ダッシュボードも整数に揃えて」（画像日報と同じ）
const dnFmt=(v)=>String(Math.round(Number(v)));
function diniiStats(storeNames, a, b){
  const set=new Set(storeNames); const rc={};
  let sum=0,n=0,allSum=0,allN=0;
  for(const r of D.dinii){
    const res=(r.store in rc)?rc[r.store]:(rc[r.store]=resolveStoreEx(r.store));
    const p=res?res.parent:r.store;
    if(!set.has(p)) continue;
    allSum+=r.score; allN++;
    if(r.t>=a&&r.t<=b){ sum+=r.score; n++; }
  }
  return { avg:n>0?sum/n:null, count:n, allAvg:allN>0?allSum/allN:null, allCount:allN };
}
// 区分（F=仕入れ / L=人件費 / A=広告 / R=家賃 / O=他）の正規化。全角・日本語表記も吸収
function plCatOf(v){
  const s=String(v==null?'':v).trim().toUpperCase().replace(/[Ａ-Ｚ]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0));
  if(!s) return 'O';
  if(s[0]==='F'||/仕入|原価/.test(s)) return 'F';
  if(s[0]==='L'||/人件/.test(s)) return 'L';
  if(s[0]==='A'||/広告/.test(s)) return 'A';
  if(s[0]==='R'||/家賃|賃料/.test(s)) return 'R';
  return 'O';
}
// DB_PLの行配列 → {store,t,item,cat,amount,memo,sub}の配列へ変換する純粋関数（Dを書き換えない）。
// MF取込は常にこちらを直接使い、シートから取れた生データをその場でパースする
// （D.plを経由すると、BigQueryモード中は日次同期しかされない古いミラーを見てしまうため）。
// 補助科目（G列）の生の値から、内部連携用の冪等キータグ（'外部連携:<sourceKey>'。
// writeAccountCostToPl_がGAS側で同一source_keyの行を上書き更新するための目印として、補助科目の
// 後ろに付けて保存している）を取り除く（2026-09-10追加。PL管理画面の内訳に補助科目の代わりに
// UUIDらしき文字列が表示される不具合の修正・担当Cからの申し送り対応）。タグは常に文字列の末尾に
// 「（本来の補助科目があれば）補助科目　外部連携:xxx」の形で付くため、「外部連携:」以降を
// 切り落として前後の空白を削るだけでよい。タグだけの行（＝旧バグで補助科目が保存されずタグだけが
// 誤って補助科目欄に入っていた既存データ）は空欄表示になる。
function plCleanSub_(raw){
  const s=String(raw||'');
  const i=s.indexOf('外部連携:');
  return (i>=0?s.slice(0,i):s).trim();
}
function parsePLRows(rows){
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,12);i++){
    const line=rows[i].map(x=>String(x==null?'':x)).join(',');
    if(/費目|科目|項目/.test(line) && /年月|日付/.test(line) && /金額|費用|円/.test(line)){ hi=i; break; }
  }
  if(hi<0) hi=0;
  const H=rows[hi].map(h=>String(h).trim());
  const iD=colAny(H,['年月','日付','年月日']), iS=colAny(H,['店舗名','店舗']), iI=colAny(H,['勘定科目','費目','科目','項目']);
  const iA=colAny(H,['金額','費用','経費']);
  const iK=colAny(H,['区分','分類','カテゴリ']);   // F/L/A/R/O（無ければ全てO=その他扱い）
  const iMemo=colAny(H,['メモ','備考']);           // 経費入力モーダルでの編集時に保持する
  const iSub=colAny(H,['補助科目']);               // 勘定科目の内訳（2026-08-23追加・任意列）
  if(iD<0||iI<0||iA<0) return { error:'列が見つかりません（必要: 年月・勘定科目・金額）／見出し行: '+H.filter(Boolean).join('|') };
  const recs=[]; let dateSkipped=0;
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i];
    const item=String(c[iI]||'').trim(); if(!item) continue;
    const t0=parseYm(c[iD])||parseDateStr(c[iD]);
    if(!t0){ dateSkipped++; continue; }
    const d=new Date(t0);
    recs.push({ store:String(iS>=0?c[iS]||'':'').trim(), t:new Date(d.getFullYear(),d.getMonth(),1).getTime(), item, cat:iK>=0?plCatOf(c[iK]):'O', amount:num(c[iA]), memo:iMemo>=0?String(c[iMemo]||'').trim():'', sub:iSub>=0?plCleanSub_(c[iSub]):'' });
  }
  if(!recs.length) return { error:'0件'+(dateSkipped>0?'（'+dateSkipped+'行あるが年月を読めていません）':'（データ行がありません）') };
  return { recs };
}
function ingestPL(rows){
  if(D.kdPlOk_&&!D._kdIngest){ D.diag['PL']='OK kd（スプレッドシート由来は使用しません）'; return true; }
  const r=parsePLRows(rows);
  if(r.error){ D.diag['PL']=r.error; return false; }
  D.pl=r.recs; D.diag['PL']='OK '+r.recs.length+'件'; return true;
}
// DB_広告除外設定（2026-09-07追加。シート名・action名は「広告」のままだが、対象は媒体販促費
// （自動）。命名を変えるには再度GAS手動デプロイが必要になるためそのまま運用）。「年月・店舗名」の
// 行があるだけ＝その店舗×月は、PL画面の「媒体販促費（自動）」（DB_PL・O区分）をゼロ扱いにする
// （plAgg()のexcludeSet引数で参照）。ヘッダー行（1行目）はスキップし、以降は列位置固定
// （A=年月, B=店舗名）で読む（apiSetAdExcludeの書き込み形式と対応）。
function ingestAdExclude(rows){
  const set=new Set();
  for(let i=1;i<rows.length;i++){
    const c=rows[i];
    const store=String(c[1]||'').trim(); if(!store) continue;
    const t0=parseYm(c[0])||parseDateStr(c[0]);
    if(!t0) continue;
    const d=new Date(t0);
    set.add(store+'|'+d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0'));
  }
  D.adPlExclude=set; D.diag['広告除外設定']='OK '+set.size+'件';
}
// DB_スポット人件費（タイミー等の単発人件費）。日付は「日」単位（PLの月単位とは違う）。
// 日別の人件費率にPA/社員と合算するためstat()から参照される（2026-08-23追加）。
function ingestSpot(rows){
  if(D.kdSpotOk_&&!D._kdIngest){ D.diag['スポット人件費']='OK kd（スプレッドシート由来は使用しません）'; return true; }
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,10);i++){
    const line=rows[i].map(x=>String(x==null?'':x)).join(',');
    if(/日付/.test(line) && /店舗/.test(line) && /金額/.test(line)){ hi=i; break; }
  }
  if(hi<0) hi=0;
  const H=rows[hi].map(h=>String(h).trim());
  const iD=colAny(H,['日付']), iS=colAny(H,['店舗名','店舗']), iK=colAny(H,['区分']),
        iA=colAny(H,['金額']), iN=colAny(H,['人数']), iMemo=colAny(H,['メモ','備考']),
        iBy=colAny(H,['入力者']), iAt=colAny(H,['入力日時']), iId=colAny(H,['ID']);
  if(iD<0||iS<0||iA<0){ D.diag['スポット人件費']='列が見つかりません（必要: 日付・店舗名・金額）／見出し行: '+H.filter(Boolean).join('|'); return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i];
    const store=String(c[iS]||'').trim(); if(!store) continue;
    const t0=parseDateStr(c[iD]); if(!t0) continue;
    const amount=num(c[iA]); if(!amount) continue;
    const d=new Date(t0);
    recs.push({ id:iId>=0?String(c[iId]||'').trim():'', store, t:dayMs(d), kind:iK>=0?String(c[iK]||'').trim():'', amount,
      headcount:iN>=0&&String(c[iN]||'').trim()!==''?num(c[iN])||0:'', memo:iMemo>=0?String(c[iMemo]||'').trim():'',
      by:iBy>=0?String(c[iBy]||'').trim():'', at:iAt>=0?String(c[iAt]||'').trim():'' });
  }
  D.spot=recs; D.diag['スポット人件費']='OK '+recs.length+'件'; return true;
}
// DB_借入返済元金（A-5・2026-08-26追加）。年月単位（日付ではなくYYYY-MM文字列）。
// ns-info-system（F-8）から毎日自動同期される専用シートで手入力は無い。PLタブの
// 「簡易キャッシュフロー」セクションでのみ使う（DB_PLの費用行には一切含まれない）。
function ingestLoanPrincipal(rows){
  if(D.kdLoanOk_&&!D._kdIngest){ D.diag['借入返済元金']='OK kd（スプレッドシート由来は使用しません）'; return true; }
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,5);i++){
    const line=rows[i].map(x=>String(x==null?'':x)).join(',');
    if(/年月/.test(line) && /店舗/.test(line)){ hi=i; break; }
  }
  if(hi<0) hi=0;
  const H=rows[hi].map(h=>String(h).trim());
  const iY=colAny(H,['年月']), iS=colAny(H,['店舗']), iC=colAny(H,['法人']), iA=colAny(H,['元金額']), iMemo=colAny(H,['メモ']);
  if(iY<0||iA<0){ D.diag['借入返済元金']='列が見つかりません（必要: 年月・元金額）／見出し行: '+H.filter(Boolean).join('|'); return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i];
    const m=String(c[iY]||'').trim().match(/^(\d{4})-(\d{2})$/); if(!m) continue;
    const amount=num(c[iA]); if(!amount) continue;
    recs.push({ t:dayMs(new Date(+m[1],+m[2]-1,1)), store:iS>=0?String(c[iS]||'').trim():'',
      corp:iC>=0?String(c[iC]||'').trim():'', amount, memo:iMemo>=0?String(c[iMemo]||'').trim():'' });
  }
  D.loanPrincipal=recs; D.diag['借入返済元金']='OK '+recs.length+'件'; return true;
}
// 広告費用対効果_管理シートの ⚙️媒体マスタ / ⚙️プランマスタ。
// 広告費入力モーダルのプルダウン候補（マスタに行を足せばそのまま選択肢が増える）
// 見出し行の検出：指定した列名が「セル単体で」存在する行を探す。
// ※タイトル行（例「■ ⚙️ 媒体マスタ」）にも"媒体"が含まれるため、部分一致で探すと
//   タイトル行を誤検出して隣の媒体ID列を拾ってしまう。完全一致を優先する。
function findHeaderExact(rows, names, maxScan){
  const max=Math.min(rows.length, maxScan||15);
  for(let i=0;i<max;i++){
    const cells=(rows[i]||[]).map(c=>String(c==null?'':c).trim());
    if(names.every(n=>cells.some(c=>c===n))) return i;
  }
  for(let i=0;i<max;i++){   // 完全一致が無ければ部分一致（ただし2セル以上埋まっている行＝タイトル行を除外）
    const cells=(rows[i]||[]).map(c=>String(c==null?'':c).trim());
    if(cells.filter(Boolean).length<2) continue;
    if(names.every(n=>cells.some(c=>c.indexOf(n)>=0))) return i;
  }
  return -1;
}
const colExact=(H,name)=>H.findIndex(h=>String(h).trim()===name);
// 完全一致 → 部分一致 → 既定列(fallbackIdx) の順で列を決める
const colPick=(H,name,fallbackIdx)=>{ let i=colExact(H,name); if(i<0)i=colOf(H,name); return i>=0?i:(fallbackIdx==null?-1:fallbackIdx); };
// ⚙️媒体マスタ：B=媒体ID / C=媒体名 / D=表示順。媒体名（C列）をプルダウン候補にする
function ingestMediaMaster(rows){
  const hi=findHeaderExact(rows,['媒体名']);
  if(hi<0){ D.diag['媒体マスタ']='見出し行（媒体名）が見つかりません'; return false; }
  const H=rows[hi].map(h=>String(h).trim());
  const iN=colPick(H,'媒体名',2);   // 既定はC列（0始まりで2）
  const iO=colPick(H,'表示順',null);
  const out=[];
  for(let i=hi+1;i<rows.length;i++){
    const nm=String((rows[i]||[])[iN]||'').trim(); if(!nm)continue;
    out.push({name:nm, order:iO>=0?num(rows[i][iO])||999:999});
  }
  out.sort((a,b)=>a.order-b.order);
  D.adMediaMaster=[...new Set(out.map(x=>x.name))];
  D.diag['媒体マスタ']='OK '+D.adMediaMaster.length+'件（'+String.fromCharCode(65+iN)+'列＝媒体名）'; return true;
}
// ⚙️プランマスタ：B=媒体名 / C=プラン名 / D=種別 / E=標準料金 / F=表示順。媒体名ごとにプラン名（C列）を持つ
function ingestPlanMaster(rows){
  const hi=findHeaderExact(rows,['媒体名','プラン名']);
  if(hi<0){ D.diag['プランマスタ']='見出し行（媒体名・プラン名）が見つかりません'; return false; }
  const H=rows[hi].map(h=>String(h).trim());
  const iM=colPick(H,'媒体名',1);    // 既定はB列
  const iP=colPick(H,'プラン名',2);  // 既定はC列
  const iF=colPick(H,'標準料金',null), iO=colPick(H,'表示順',null);
  const map={};
  for(let i=hi+1;i<rows.length;i++){
    const r=rows[i]||[];
    const md=String(r[iM]||'').trim(), pl=String(r[iP]||'').trim(); if(!md||!pl)continue;
    (map[md]=map[md]||[]).push({plan:pl, fee:iF>=0?num(r[iF])||0:0, order:iO>=0?num(r[iO])||999:999});
  }
  for(const k in map) map[k].sort((a,b)=>a.order-b.order);
  D.adPlanMaster=map;
  D.diag['プランマスタ']='OK '+Object.keys(map).length+'媒体 / '+Object.values(map).reduce((s,v)=>s+v.length,0)+'プラン（'+String.fromCharCode(65+iP)+'列＝プラン名）'; return true;
}
// DB_補助科目：A=勘定科目 / B=補助科目 / C=表示順 / D=有効。勘定科目名 → 補助科目一覧（表示順ソート済み）。
// 有効列がFALSEの行はプルダウン候補から外す（行は消さない）。PL入力画面のプルダウン用（2026-08-23追加）。
function ingestSubItemMaster(rows){
  const hi=findHeaderExact(rows,['勘定科目','補助科目']);
  if(hi<0){ D.diag['補助科目']='見出し行（勘定科目・補助科目）が見つかりません'; return false; }
  const H=rows[hi].map(h=>String(h).trim());
  const iI=colPick(H,'勘定科目',0), iS=colPick(H,'補助科目',1);
  const iO=colPick(H,'表示順',null), iE=colPick(H,'有効',null);
  const map={};
  for(let i=hi+1;i<rows.length;i++){
    const r=rows[i]||[];
    const item=String(r[iI]||'').trim(), sub=String(r[iS]||'').trim(); if(!item||!sub)continue;
    if(iE>=0){ const v=String(r[iE]||'').trim().toUpperCase(); if(v==='FALSE'||v==='0') continue; }
    (map[item]=map[item]||[]).push({name:sub, order:iO>=0?num(r[iO])||999:999});
  }
  for(const k in map) map[k].sort((a,b)=>a.order-b.order);
  D.subItemMaster=map;
  D.diag['補助科目']='OK '+Object.keys(map).length+'勘定科目 / '+Object.values(map).reduce((s,v)=>s+v.length,0)+'件'; return true;
}
// DB_科目対応：MF勘定科目／MF補助科目 → 内部勘定科目／内部補助科目／区分／取込対象外。
// MF補助科目が空欄＝その勘定科目の既定マッピング（内訳を追わずロールアップ）。MF取込（📥 MF取込）が使う（2026-08-24追加）。
function ingestMfCategoryMap(rows){
  const hi=findHeaderExact(rows,['MF勘定科目','MF補助科目']);
  if(hi<0){ D.diag['科目対応']='見出し行（MF勘定科目・MF補助科目）が見つかりません'; return false; }
  const H=rows[hi].map(h=>String(h).trim());
  const iMI=colPick(H,'MF勘定科目',0), iMS=colPick(H,'MF補助科目',1), iI=colPick(H,'内部勘定科目',2),
        iS=colPick(H,'内部補助科目',3), iC=colPick(H,'区分',4), iX=colPick(H,'取込対象外',5);
  const map={};
  for(let i=hi+1;i<rows.length;i++){
    const r=rows[i]||[];
    const mi=String(r[iMI]||'').trim(); if(!mi)continue;
    const ms=String(r[iMS]||'').trim();
    const excludeV=String(r[iX]||'').trim().toUpperCase();
    map[mi+'\t'+ms]={ item:String(r[iI]||'').trim(), sub:String(r[iS]||'').trim(),
      cat:(String(r[iC]||'O').trim().toUpperCase())||'O', exclude:excludeV==='TRUE'||excludeV==='1' };
  }
  D.mfCategoryMap=map;
  D.diag['科目対応']='OK '+Object.keys(map).length+'件'; return true;
}
// ⚙️店舗マスタ（管理シート）：B=店舗ID / C=店舗名 / D=エリア。広告側の店舗名（匠味（新横浜）等）を
// 広告費・売上入力のプルダウン候補にする。売上側に無い広告専用の店舗もここから選べるようになる。
function ingestAdStoreMaster(rows){
  const hi=findHeaderExact(rows,['店舗名']);
  if(hi<0){ D.diag['広告店舗マスタ']='見出し行（店舗名）が見つかりません'; return false; }
  const H=rows[hi].map(h=>String(h).trim());
  const iN=colPick(H,'店舗名',2);   // 既定はC列
  const iO=colPick(H,'表示順',null);
  const out=[];
  for(let i=hi+1;i<rows.length;i++){
    const nm=String((rows[i]||[])[iN]||'').trim(); if(!nm)continue;
    out.push({name:nm, order:iO>=0?num(rows[i][iO])||999:999});
  }
  out.sort((a,b)=>a.order-b.order);
  D.adStoreMaster=[...new Set(out.map(x=>x.name))];
  D.diag['広告店舗マスタ']='OK '+D.adStoreMaster.length+'件（'+String.fromCharCode(65+iN)+'列＝店舗名）'; return true;
}
// 広告費・売上入力の店舗候補。⚙️店舗マスタ（広告側の店舗名）を、DB_店舗名対応・DB_店舗親子で
// 売上側の店舗に解決したうえで、そのアカウントの担当店舗ぶんだけに絞る。
// マスタ未受信のときは従来どおり売上側の店舗（scopeStores）を返す。
function adStoreOptions(){
  const sales=scopeStores();
  if(!D.adStoreMaster.length) return sales;
  const acc=S.auth&&S.auth.account;
  const sp=String(acc&&acc.stores||'').trim();
  const isAll=!acc||!sp||sp==='全店';
  const allowed=new Set(sales.map(normStore));
  const out=[];
  D.adStoreMaster.forEach(nm=>{
    if(isAll){ out.push(nm); return; }
    const res=resolveStoreEx(nm);                       // 対応表→親子で売上側の店舗へ解決
    if(res&&allowed.has(normStore(res.parent))) out.push(nm);
  });
  // 売上側にあってマスタに無い店舗（じんべえ等）も選べるように残す
  sales.forEach(nm=>{ if(!out.some(x=>normStore(x)===normStore(nm))) out.push(nm); });
  return out.length?out:sales;
}
// 店舗名対応表シート（左＝広告等の店舗名 / 右＝売上側の正式な店舗名）を取り込む
const isStoreMapKey=(k)=>/店舗名対応|店舗マッピング|店舗名変換|店舗対応|storemap|storealias/i.test(String(k));
function ingestStoreMap(rows){
  const map={};
  if(!Array.isArray(rows)||rows.length<1) return map;
  let start=0;
  const h0=(rows[0]||[]).map(x=>String(x==null?'':x).trim());
  // 1行目が見出しっぽければスキップ
  if(h0.some(c=>/店舗|別名|正式|広告|売上|対応|変換|名/.test(c)) && !h0.join('').match(/[0-9]{3,}/)){
    // 列の特定（左＝別名/広告、右＝正式/売上）。見つからなければ 0,1 列
    let fi=h0.findIndex(c=>/広告|別名|旧|表記|入力|元|マイビジ|変換前|左/.test(c));
    let ti=h0.findIndex(c=>/売上|正式|統一|ダッシュ|分析|正|新|変換後|右/.test(c));
    if(fi<0)fi=0; if(ti<0||ti===fi)ti=fi===0?1:0;
    for(let i=1;i<rows.length;i++){ const r=rows[i]||[]; const f=String(r[fi]||'').trim(), t=String(r[ti]||'').trim(); if(f&&t) map[f]=t; }
    return map;
  }
  // 見出し無し＝1列目→2列目
  for(let i=0;i<rows.length;i++){ const r=rows[i]||[]; const f=String(r[0]||'').trim(), t=String(r[1]||'').trim(); if(f&&t) map[f]=t; }
  return map;
}
// 媒体分類シート（DB_媒体分類）: 媒体名 → 入店用途（予約/フリー/外販…）・営業区分（ランチ/ディナー…）の対応表
const isMediaClassKey=(k)=>/媒体分類|入店用途|営業区分|mediaclass/i.test(String(k));
function ingestMediaClass(rows){
  const map={};
  if(!Array.isArray(rows)||rows.length<1) return false;
  const H=(rows[0]||[]).map(x=>String(x==null?'':x).trim());
  let iM=colAny(H,['媒体']), iU=colAny(H,['入店用途','用途']), iG=colAny(H,['営業区分','区分']);
  let start=1;
  if(iM<0){ iM=0;iU=1;iG=2;start=0; }   // 見出し無し＝A:媒体 B:入店用途 C:営業区分
  let n=0;
  for(let i=start;i<rows.length;i++){
    const c=rows[i]; const md=String(c&&c[iM]!=null?c[iM]:'').trim(); if(!md)continue;
    const use=iU>=0?String(c[iU]==null?'':c[iU]).trim():'';
    const seg=iG>=0?String(c[iG]==null?'':c[iG]).trim():'';
    if(!use&&!seg)continue;
    map[md]={use,seg}; n++;
  }
  D.mediaClass=map; D.diag['媒体分類']='OK '+n+'件';
  return n>0;
}
// 媒体名から 入店用途／営業区分 を判定：DB_媒体分類が最優先、無ければ名前のキーワードで自動判定
// 入店用途: 外販(Live GATE/Peevo/Ring-style/いちご屋…) / リピーター(リピーター/鍋倉/キュア鍋) / 他店パス(本店パス) / フリー / それ以外は予約
// 営業区分: 媒体名に「ランチ」→ランチ、それ以外はすべてディナー
function mediaClassOf(media){
  const s=String(media==null?'':media).trim();
  const hit=D.mediaClass[s];
  const out={ use:hit&&hit.use?hit.use:'', seg:hit&&hit.seg?hit.seg:'' };
  if(!out.use){
    if(/Live\s?GATE|Peevo|Ring-?style|いちご屋|外販|テイクアウト|デリバリ|出前|催事|EC/i.test(s)) out.use='外販';
    else if(/リピーター|鍋倉|キュア鍋/i.test(s)) out.use='リピーター';
    else if(/本店パス|他店パス/i.test(s)) out.use='他店パス';
    else if(/フリー|ウォークイン|walk/i.test(s)) out.use='フリー';
    else out.use='予約';   // その他はすべて予約
  }
  if(!out.seg){
    // 2026-09-14追加: デリバリー（ロケットナウ等）は独自の営業区分「デリバリー」として扱う
    // （指示書_デリバリー売上取込_担当別。明細分析のランチ/ディナー判定＝POS時刻ベースの
    // 別ロジックには一切影響しない・こちらは媒体名ベースの判定のみ）。
    out.seg=/デリバリ|ロケットナウ|Uber\s?Eats|ウーバー|出前/i.test(s)?'デリバリー':(/ランチ|昼/i.test(s)?'ランチ':'ディナー');
  }
  return out;
}
// 祝日シート（DB_祝日）：日付が入ったセルを拾って祝日集合に加える。2028年以降はここに足すだけで反映。
// ===== 目標（予実管理）とイベント情報 =====
// DB_目標（日付,店舗名,売上目標）／ DB_目標月次（年月,店舗名,PA人件費,社員人件費,仕入原価,ダイニー点数,口コミ件数）／
// DB_イベント（ID,日付,イベント名,会場,対象店舗=カンマ区切り,メモ）
const isTargetMKey=(k)=>/目標月次|目標_月次/.test(String(k));
const isTargetKey=(k)=>/^目標$|目標日別/.test(String(k).trim());
const isEventKey=(k)=>/イベント|^event/i.test(String(k));
function ingestTargets(rows){
  const hi=findHeader(rows,['店舗','目標']); const H=rows[hi].map(h=>String(h).trim());
  const iD=colAny(H,['日付','営業日']), iS=colAny(H,['店舗名','店舗']), iV=colAny(H,['売上目標','目標']);
  if(iD<0||iS<0||iV<0){ D.diag['目標']='列不足（日付・店舗名・売上目標）'; return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){ const c=rows[i]; const st=String(c[iS]||'').trim(); const t=parseDateStr(c[iD]);
    if(!st||!t) continue; recs.push({store:st,t,goal:num(c[iV])}); }
  D.targets=recs; D.diag['目標']='OK '+recs.length+'件'; return true;
}
function ingestTargetsM(rows){
  const hi=findHeader(rows,['店舗','人件費']); const H=rows[hi].map(h=>String(h).trim());
  const iM=colAny(H,['年月']), iS=colAny(H,['店舗名','店舗']),
        iPA=colAny(H,['PA人件費率','アルバイト人件費率','PA人件費','アルバイト人件費']), iEmp=colAny(H,['社員人件費率','社員人件費']),
        iC=colAny(H,['仕入原価率','仕入原価','仕入率','原価率','仕入','原価']), iDn=colAny(H,['ダイニー点数','ダイニー']), iRv=colAny(H,['口コミ件数','口コミ']);
  if(iM<0||iS<0){ D.diag['目標月次']='列不足（年月・店舗名）'; return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){ const c=rows[i]; const st=String(c[iS]||'').trim(); const t=parseDateStr(c[iM])||parseYm(c[iM]);
    if(!st||!t) continue;
    recs.push({store:st,t, pa:iPA>=0?num(c[iPA]):0, emp:iEmp>=0?num(c[iEmp]):0, cost:iC>=0?num(c[iC]):0,
      dinii:iDn>=0?num(c[iDn]):0, review:iRv>=0?num(c[iRv]):0});
  }
  D.targetsM=recs; D.diag['目標月次']='OK '+recs.length+'件'; return true;
}
function ingestEvents(rows){
  if(D.eventsDb_&&!D._evIngest) return;   // データベース版に切り替え済み（スプレッドシートのイベントは読まない）
  const hi=findHeader(rows,['イベント','日付']); const H=rows[hi].map(h=>String(h).trim());
  const iId=colAny(H,['ID','id']), iD=colAny(H,['日付']), iN=colAny(H,['イベント名','イベント']),
        iVn=colAny(H,['会場']), iSt=colAny(H,['対象店舗','店舗']), iMemo=colAny(H,['メモ']);
  if(iD<0||iN<0){ D.diag['イベント']='列不足（日付・イベント名）'; return false; }
  const recs=[];
  for(let i=hi+1;i<rows.length;i++){ const c=rows[i]; const t=parseDateStr(c[iD]); const nm=String(c[iN]||'').trim();
    if(!t||!nm) continue;
    const stores=String(iSt>=0?c[iSt]||'':'').split(/[,、]/).map(s=>s.trim()).filter(Boolean);
    recs.push({id:String(iId>=0?c[iId]||'':'').trim(), t, name:nm, venue:String(iVn>=0?c[iVn]||'':'').trim(), stores, memo:String(iMemo>=0?c[iMemo]||'':'').trim()});
  }
  D.events=recs; D.diag['イベント']='OK '+recs.length+'件'; return true;
}
// イベント（データベース版・2026-12-13）: event_list から読み、シート形式の行に直して ingestEvents に渡す。取れなければ従来（シート）のまま。
async function fetchEventsDb_(force){
  if(D.eventsLoading_||(D.eventsDbTried_&&!force)) return;
  D.eventsLoading_=true; D.eventsDbTried_=true;
  try{
    const list=await reqFormRpc_('event_list');
    const rows=[['ID','日付','イベント名','会場','対象店舗','メモ']].concat((Array.isArray(list)?list:[]).map(r=>[r.id,String(r.event_date||'').slice(0,10),r.name,r.venue||'',r.stores||'',r.memo||'']));
    if(Array.isArray(list)&&list.length){ D.eventsDb_=false; D._evIngest=true; ingestEvents(rows); D._evIngest=false; D.eventsDb_=true; if(!targetModalOpen_()) render(); }
  }catch(e){ /* 権限が無い・通信失敗: 従来（シート）のまま */ }
  D.eventsLoading_=false;
}
// 対象日・対象店舗のイベントを返す（対象店舗のチェックが入っている店舗のみ表示。空＝全店向け）
function eventsFor(t, storeNames){
  const set=new Set(storeNames||[]);
  return D.events.filter(e=>e.t===t && (e.stores.length===0 || e.stores.some(s=>set.has(s))));
}
// イベントを1行の短い文字列にまとめる（会場：イベント名 を「／」区切り）
function eventLineText(evs){
  return evs.map(e=>(e.venue?e.venue+'：':'')+e.name).join('／');
}
// 媒体別売上(分析_媒体別日次)を営業区分（ランチ/ディナー/デリバリー）で集計。営業区分別売上パネルと同じロジック。
// 2026-09-14: デリバリー(vn/vg)を追加。ランチ・ディナーの2値集計だった頃と同じ計算式のまま、
// デリバリーだけ独立の別バケットへ振り分ける（ディナー側へ混ざらないようにする）。
function segSplit(scopeSet, a, b, selName){
  let ln=0,dn=0,lg=0,dg=0,vn=0,vg=0;
  for(const r of D.media){ const inScope=selName?(r.store===selName):scopeSet.has(r.store); if(!inScope)continue; if(r.t<a||r.t>b)continue;
    const sg=mediaClassOf(r.media).seg;
    if(sg==='デリバリー'){ vn+=r.net; vg+=r.guests; }
    else if(sg==='ランチ'){ ln+=r.net; lg+=r.guests; }
    else { dn+=r.net; dg+=r.guests; } }
  return { ln, dn, lg, dg, vn, vg, hasNet:(ln+dn+vn)>0, hasG:(lg+dg+vg)>0, hasV:(vn+vg)>0 };
}
const isHolidayKey=(k)=>/祝日|祝祭日|holiday/i.test(String(k));
function ingestHoliday(rows){
  const set=new Set(); let n=0;
  if(Array.isArray(rows)){
    for(let i=0;i<rows.length;i++){
      const row=rows[i]; if(!Array.isArray(row)) continue;
      for(const cell of row){
        const t=parseDateStr(cell)||parseYm(cell);   // 「2028/1/1」「2028-01-01」「2028年1月1日」等
        if(t){ const d=new Date(t); set.add(d.getFullYear()+'-'+(d.getMonth()+1)+'/'+d.getDate()); n++; break; } // 1行1日付（最初の日付列を採用）
      }
    }
  }
  D.holidays=set; D.diag['祝日']='OK '+n+'件';
  return true;
}
// 店舗親子シート（左＝子店舗/サブブランド名 / 右＝親店舗＝売上側の店舗）を取り込む → { 子:親 }
const isStoreParentKey=(k)=>/店舗親子|サブブランド|親子|店舗グループ|storeparent|storegroup/i.test(String(k));
function ingestStoreParent(rows){
  const map={};
  if(!Array.isArray(rows)||rows.length<1) return map;
  const h0=(rows[0]||[]).map(x=>String(x==null?'':x).trim());
  let ci=0, pi=1, start=0;
  if(h0.some(c=>/子|親|サブ|ブランド|まとめ|店舗|名/.test(c)) && !h0.join('').match(/[0-9]{3,}/)){
    let a=h0.findIndex(c=>/子|サブ|ブランド|別|表示/.test(c));
    let b=h0.findIndex(c=>/親|まとめ|売上|統合|正/.test(c));
    if(a>=0)ci=a; if(b>=0&&b!==ci)pi=b; if(ci===pi)pi=ci===0?1:0;
    start=1;
  }
  for(let i=start;i<rows.length;i++){ const r=rows[i]||[]; const c=String(r[ci]||'').trim(), p=String(r[pi]||'').trim(); if(c&&p&&c!==p) map[c]=p; }
  return map;
}
function ingestSheets(sheets, partial, scope){
  const known=['daily','media','deposit','review','ad','広告'];
  // 2026-08-31修正（ユーザー報告「予約管理タブの同期がずっと止まっている・分析_日別店舗が
  // シート未受信になる」の調査で発覚）: fetchDataFast()の最初の呼び出しはBQモード中「daily」等を
  // 意図的にexcludeするが、ここでpartial:trueを渡し忘れていたため、意図的に除外したキーまで
  // 「シート未受信（接続設定のシート名を確認）」と誤診断していた（実際にはfetchDailyBQ()側で
  // 正しく取得できていても、その前に誤った赤バナーが一瞬〜ポーリングの度に表示される不具合）。
  // scope（呼び出し元のopts.only/opts.exclude）を見て、このレスポンスに「そもそも含まれる
  // はずが無いキー」は未受信チェックの対象から外す。
  const checkable = (scope && scope.only) ? known.filter(k=>scope.only.indexOf(k)>=0)
    : (scope && scope.exclude) ? known.filter(k=>scope.exclude.indexOf(k)<0)
    : known;
  // 2026-09-07追加（担当D調査・ユーザー報告「入金管理に“実データを取り込んでいません”の警告が
  // ずっと出ている」）: 上の2026-08-31修正は「除外したキーを誤ってエラー扱いする」問題は直したが、
  // このすぐ下のD.diag={}によるフルリセット自体は直っていなかった。BQモードのfetchDataFast()は
  // ①旧GAS action:data（daily/media/deposit等をexclude・重い/失敗率高い）と②fetchDailyBQ/
  // fetchDepositBQ/fetchMediaBQ（BigQueryミラー・軽い）を並行実行しており、②が先に完了して
  // D.diag.daily/media/deposit='OK ...'をセットしても、後から①が完了した時にD.diag={}が
  // それを丸ごと消してしまい（①のsheetsにはexclude対象キーが元々含まれないため復元されない）、
  // 実データは正常に表示されているのに「連携中（データ未取込）」の警告バナーだけが残り続けていた
  // （ポーリング毎に再発するため「ずっとこの状態」に見える）。対策: このレスポンスで
  // 「そもそも含まれるはずが無い」＝checkable対象外のキーについては、直前までのD.diagの値を
  // リセットせず引き継ぐ（他の並行取得の結果を消さない）。
  const preservedDiag={};
  if(!partial){ known.forEach(k=>{ if(checkable.indexOf(k)<0 && D.diag[k]) preservedDiag[k]=D.diag[k]; }); }
  const kdKeep_=(!partial)?kdSnapshotAdTarget_():null;
  if(!partial){ D.extra={}; D.diag=preservedDiag; D.receivedKeys=Object.keys(sheets); D.ad=[]; D.adSrc=''; D.adfx=[]; D.tanka={}; D.tankaRows=[]; D.tankaDb_=false; D.tankaDbTried_=false; D.eventsDb_=false; D.eventsDbTried_=false; D.mediaFeeDb_=false; D.mediaFeeDbTried_=false; D.tankaAvg={}; D.tankaCv={}; D.rsv=[]; D.pl=[]; D.spot=[]; D.loanPrincipal=[]; D.dinii=[]; D.targets=[]; D.targetsM=[]; D.events=[]; D.storeAlias={}; D.storeParent={}; D.adMediaMaster=[]; D.adPlanMaster={}; D.adStoreMaster=[]; D.subItemMaster={}; D.mfCategoryMap={}; D.mediaFeeRows=[]; D.adPlExclude=new Set(); }  // 広告・PL・スポット人件費・借入返済元金・ダイニー・目標・対応表・親子・補助科目/MF科目対応マスタ・広告費PL除外設定はフル受信のたびに入れ替え
  else { D.receivedKeys=(D.receivedKeys||[]).concat(Object.keys(sheets)); }
  if(kdKeep_) kdRestoreAdTarget_(kdKeep_, sheets);
  if(!partial){ checkable.forEach(k=>{ if(!(k in sheets)) D.diag[k]='シート未受信（接続設定のシート名を確認）'; }); }
  for(const key in sheets){
    const rows=sheets[key];
    if(!Array.isArray(rows)||!rows.length){ if(known.includes(key)) D.diag[key]='空（データ0行）'; continue; }
    if(key==='daily') ingestDaily(rows);
    else if(key==='media') ingestMedia(rows);
    else if(key==='deposit') ingestDeposit(rows);
    else if(key==='review') ingestReview(rows);
    else if(key==='ad'||key==='広告'){ if(ingestAd(rows)) D.adSrc='sheet'; }
    else if(isAdFxKey(key)) ingestAdFx(rows);
    else if(isTankaKey(key)) ingestTanka(rows);
    else if(isRsvKey(key)) ingestRsv(rows);
    else if(isPLKey(key)) ingestPL(rows);
    else if(key==='広告除外設定') ingestAdExclude(rows);
    else if(key==='スポット人件費') ingestSpot(rows);
    else if(key==='借入返済元金') ingestLoanPrincipal(rows);
    else if(isDiniiKey(key)) ingestDinii(rows);
    else if(isMediaClassKey(key)) ingestMediaClass(rows);
    else if(isTargetMKey(key)) ingestTargetsM(rows);
    else if(isTargetKey(key)) ingestTargets(rows);
    else if(isEventKey(key)) ingestEvents(rows);
    else if(isHolidayKey(key)) ingestHoliday(rows);
    else if(key==='媒体マスタ') ingestMediaMaster(rows);
    else if(key==='プランマスタ') ingestPlanMaster(rows);
    else if(key==='補助科目') ingestSubItemMaster(rows);
    else if(key==='科目対応') ingestMfCategoryMap(rows);
    else if(key==='広告店舗マスタ') ingestAdStoreMaster(rows);
    else if(key==='媒体手数料設定') ingestMediaFee(rows);
    else if(isStoreParentKey(key)){ D.storeParent=ingestStoreParent(rows); D.diag[key]='OK '+Object.keys(D.storeParent).length+'件の親子'; }
    else if(isStoreMapKey(key)){ D.storeAlias=ingestStoreMap(rows); D.diag[key]='OK '+Object.keys(D.storeAlias).length+'件の対応'; }
    else if(isRoleDefKey(key)) ingestRoleDef(rows);
    else if(isDepNoteKey(key)) ingestDepNote(rows);
    else if(isWkTplKey(key)||isWkAnsKey(key)||isWkFbKey(key)||isWkRepKey(key)){ if(!WEEKLY_OFF_){ if(isWkTplKey(key)) ingestWkTemplate(rows); else if(isWkAnsKey(key)) ingestWkAnswers(rows); else if(isWkFbKey(key)) ingestWkFb(rows); else ingestWkReports(rows); } }   // 週報は停止中（WEEKLY_OFF_）。取り込まない
    else D.extra[key]=rows;
  }
  if(!partial) fetchEventsDb_();   // イベントはデータベースから（取れなければ従来のシートのまま）
}
function loadSampleData(){
  D.sampleLoaded=true;   // 本番ログイン時にafterLogin()が消す（本物が届く前にサンプルを本物のように見せない）
  if(window.__DAILY_CSV)   ingestDaily(csvToRows(window.__DAILY_CSV));
  if(window.__SALES_CSV)   ingestMedia(csvToRows(window.__SALES_CSV));
  if(window.__DEPOSIT_CSV) ingestDeposit(csvToRows(window.__DEPOSIT_CSV));
  if(window.__REVIEW_CSV)  ingestReview(csvToRows(window.__REVIEW_CSV));
  // 広告はサンプルを入れない（実データ＝DB_広告のみ表示）。未接続時は「未接続」表示になる。
  if(!D.refDate) D.refDate=new Date();
}

/* ---------------- 店舗・権限 ---------------- */
// Day6②: Supabase店舗マスタの表示順（sort_order）があればそちらを使い、無ければ現行のCANON_STORES。
function canonStoreOrder(){
  if(D.storeDirectory && D.storeDirectory.length) return D.storeDirectory.slice().sort((a,b)=>(a.sort_order||0)-(b.sort_order||0)).map(s=>s.name);
  return CANON_STORES;
}
function allStores(){
  const inData={}; D.daily.forEach(r=>inData[r.store]=1);
  if(D.ckNames_&&D.ckNames_.length) D.ckNames_.forEach(n=>{ delete inData[n]; });   // 営業中のセントラルキッチンは、売上が出ても店の一覧・平均・順位には入れない(社長決定・版340)。合計にはPL画面などで別に足す
  const order=canonStoreOrder().filter(n=>!(D.ckNames_&&D.ckNames_.indexOf(n)>=0));
  const list=order.filter(n=>inData[n]);
  Object.keys(inData).forEach(n=>{ if(!list.includes(n)) list.push(n); });
  return list.length?list:order.slice();
}
// 2026-12-01: 仕入れ移動で選べるのは直営店とグループ運営の店舗だけ。他社委託の店舗（と別名）を外す。取れないときは今までどおり
async function loadGroupRun_(){
  try{
    const r=await fetch(SSO_SUPA_URL+'/rest/v1/store_directory_v?select=name,group_run,aliases',{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+SSO_SUPA_KEY } });
    if(!r.ok) return;
    const rows=await r.json(); const keep=new Set(), out=new Set();
    rows.forEach(s=>{ const names=[s.name].concat((s.aliases||[]).map(a=>a.alias)); names.forEach(n=>(s.group_run?keep:out).add(n)); });
    keep.forEach(n=>out.delete(n));
    D.ctExcluded=out;
  }catch(e){}
}
function ctStoreList_(list){ return D.ctExcluded?list.filter(n=>!D.ctExcluded.has(n)):list; }
function scopeStores(){
  const acc=S.auth&&S.auth.account; const all=allStores();
  if(!acc) return all;
  const sp=String(acc.stores||'').trim();
  if(!sp||sp==='全店') return all;
  const names=sp.split(/[,、]/).map(s=>s.trim()).filter(Boolean);
  const inScope=all.filter(n=>names.includes(n));
  return inScope.length?inScope:names;
}
// アカウントの「表示タブ」指定をパース。'dash,pl' でも 'ダッシュボード、PL' でもOK。空・不正はnull（＝権限の既定を使う）
function parseTabsSpec(s){
  s=String(s==null?'':s).trim(); if(!s) return null;
  const keys=Object.keys(TAB_LABELS); const out=[];
  s.split(/[,、\/\s]+/).forEach(t=>{
    t=t.trim(); if(!t) return;
    const k=keys.includes(t)?t:keys.find(k2=>TAB_LABELS[k2]===t||TAB_LABELS[k2].indexOf(t)===0);
    if(k&&!out.includes(k)) out.push(k);
  });
  return out.length?out:null;
}
// 2026-12-13: 週報・週報管理は使われていないため停止（シートの週報データは残してある。復活は WEEKLY_OFF_ を外す）
const WEEKLY_OFF_=true;
function myTabs(){ const t=myTabsRaw_(); return WEEKLY_OFF_?t.filter(x=>x!=='weekly'&&x!=='weeklyAdmin'):t; }
function myTabsRaw_(){
  const acc=S.auth&&S.auth.account;
  // 既定はシート（DB_権限定義）→ 無ければコード内の既定。
  // 2026-09-02追加（担当D報告②の救済ロジック）: シート側の指定が「空」ではなく「一部だけ」
  // だった場合（例: DB_権限定義に予約タブの追加を反映し忘れた）、そのままだとコード内既定
  // （ROLE_TABS）に丸ごと救済されず、その役職全員が該当タブを見られなくなる事故が起きた。
  // シート指定はコード内既定に「追加」できるだけにし（積集合ではなく和集合）、コード側の
  // 役職ごとの必須タブ一覧を誤って削れないようにする（シートで意図的にタブを絞りたい場合は
  // アカウント個別の「表示タブ」指定=accのov側を使う。こちらは従来どおり完全上書き）。
  const roleDefault=ROLE_TABS[acc&&acc.role]||ROLE_TABS['店舗'];
  const sheetTabs=parseTabsSpec(roleDefOf('tabs'));
  const base=sheetTabs?[...new Set([...roleDefault,...sheetTabs])]:roleDefault;
  const ov=parseTabsSpec(acc&&acc.tabs);
  if(!ov) return base;
  const admin=acc&&(acc.role==='社長'||acc.role==='本部');
  // 個別指定があればそれを表示（順序は正規順）。アカウント管理は社長・本部のみ常に表示
  const tabs=Object.keys(TAB_LABELS).filter(k=>(k==='accounts'||k==='requestLog')?admin:ov.includes(k));
  return tabs.length?tabs:base;
}
function isAdminRole(){ const a=S.auth&&S.auth.account; return a&&(a.role==='社長'||a.role==='本部'); }
// アカウントの「使える機能」指定をパース。'plInput,adInput' でも '経費を入力、広告費を入力' でもOK。
// 空＝権限の既定に追従（null）／'なし' 等＝1つも許可しない（空配列）を区別する。
function parseFeatureSpec(s){
  s=String(s==null?'':s).trim(); if(!s) return null;
  if(/^(なし|無し|none|-)$/i.test(s)) return [];
  const out=[];
  s.split(/[,、\/\s]+/).forEach(t=>{
    t=t.trim(); if(!t) return;
    const k=ALL_FEATURES.includes(t)?t:ALL_FEATURES.find(k2=>FEATURE_LABELS[k2]===t||FEATURE_LABELS[k2].indexOf(t)===0);
    if(k&&!out.includes(k)) out.push(k);
  });
  return out;
}
// いま操作している人がその機能を使えるか。閲覧タブとは独立に判定する。
function myFeatures(){
  const acc=S.auth&&S.auth.account;
  const ov=parseFeatureSpec(acc&&acc.perms);            // アカウント個別が最優先
  if(ov) return ov;
  const sheet=parseFeatureSpec(roleDefOf('feats'));     // 次にシートの既定
  if(sheet) return sheet;
  return ROLE_FEATURES[acc&&acc.role]||[];
}
function canUse(feature){ return myFeatures().indexOf(feature)>=0; }
// 画面のボタンを隠すだけでなく、操作の入口でも弾く（開発者ツールから直接呼ばれた場合の保険）
function requireFeature(feature){
  if(canUse(feature)) return true;
  toast('この操作の権限がありません（管理者にご確認ください）');
  return false;
}
function selStoreName(){
  if(S.store==='all') return null;
  if(S.tab!=='pl'&&plOnlyStoreNames_().indexOf(S.store)>=0) return null;   // 本社・セントラルキッチンはPL画面でだけ選べる(他の画面では全店のまま・版341/343)
  return S.store;
}

/* ---------------- 集計 ---------------- */
/* ===== F/L/FL 共通定義（TK-252 店舗日報v2・DBの fl_metrics_* / fl_delivery_tax_divisor() と同じ定義） =====
 * FL計算用売上 = 店内売上 + デリバリー売上÷1.08（税込8%→税抜）。F率=原価÷FL計算用売上、L率=人件費÷FL計算用売上、FL比率=F+L。
 * 売上KPI・予算比・前年比は変えない（店内売上のまま）。画面ごとに別式を持たず、F/L/FLの分母は必ずここを通す。 */
const FL_DELIVERY_TAX_DIVISOR_=1.08;
function flDvGross_(set,a,b,nm){ try{ const g=segSplit(set||new Set(),a,b,nm||null); return g&&g.hasV?g.vn:0; }catch(e){ return 0; } }
function flSalesOf_(instore,dvNet){ return (Number(instore)||0)+(Number(dvNet)||0); }   // デリバリーは取込時に税抜換算済み（ingestDeliveryMedia）のでここでは割らない
function flRates_(flSales,cost,labor){ return flSales>0?{ fs:flSales, fr:cost/flSales, lr:labor/flSales, fl:(cost+labor)/flSales }:{ fs:flSales, fr:null, lr:null, fl:null }; }
function stat(setNames, a, b, selName){
  const o={sales:0,guests:0,groups:0,hasGroups:false,cost:0,pa:0,emp:0,labor:0,cash:0,empBase:0,welfare:0,commute:0,spot:0};
  for(const r of D.daily){
    if(r.t<a||r.t>b) continue;
    if(selName){ if(r.store!==selName) continue; }
    else if(setNames && !setNames.has(r.store)) continue;
    o.sales+=r.sales; o.guests+=r.guests; o.cost+=r.cost; o.pa+=r.pa; o.emp+=r.emp; o.labor+=r.labor; o.cash+=r.cash;
    o.empBase+=r.empBase||0; o.welfare+=r.welfare||0; o.commute+=r.commute||0;
    if(r.groups!=null){ o.groups+=r.groups; o.hasGroups=true; }
  }
  // スポット人件費（タイミー等）を人件費合計に合算する（2026-08-23追加）。分析_日別店舗/fact_daily_store
  // 自体は一切触らず、DB_スポット人件費由来のD.spotをここで足し込むだけ（表示用のcur.spotも別途保持）。
  for(const r of D.spot){
    if(r.t<a||r.t>b) continue;
    if(selName){ if(r.store!==selName) continue; }
    else if(setNames && !setNames.has(r.store)) continue;
    o.spot+=r.amount;
  }
  o.labor+=o.spot;   // 人件費合計 = PA＋社員（既存labor列）＋スポット
  return o;
}
function periodRange(){
  const ref=D.refDate||new Date(); const st=S;
  const pI=(s)=>{ const p=String(s).split('-'); return new Date(+p[0],+p[1]-1,(p[2]?+p[2]:1)); };
  const P=S.period;
  let aref=ref;
  if(P==='day'&&st.pDay) aref=pI(st.pDay);
  else if((P==='week'||P==='month')&&st.pMonth){
    const pm=pI(st.pMonth+'-01'); const ld=new Date(pm.getFullYear(),pm.getMonth()+1,0).getDate();
    const cur=(pm.getFullYear()===ref.getFullYear()&&pm.getMonth()===ref.getMonth());
    aref=new Date(pm.getFullYear(),pm.getMonth(),cur?Math.min(ld,ref.getDate()):ld);
  } else if(P==='year'&&st.pYear){ const yy=+st.pYear; aref=(yy===ref.getFullYear())?ref:new Date(yy,11,31); }
  const y=aref.getFullYear(),mo=aref.getMonth(),da=aref.getDate();
  if(P==='day') return { s:new Date(y,mo,da), e:new Date(y,mo,da), label:y+'年'+(mo+1)+'月'+da+'日（'+WD[aref.getDay()]+'）' };
  if(P==='week'){
    const idx=(st.pWeekIdx!=null)?st.pWeekIdx:Math.min(4,Math.floor((da-1)/7));
    const ld=new Date(y,mo+1,0).getDate();
    const sd=idx*7+1, ed=idx<4?Math.min(idx*7+7,ld):ld;
    const cur=(y===ref.getFullYear()&&mo===ref.getMonth()&&ref.getDate()>=sd&&ref.getDate()<=ed);
    return { s:new Date(y,mo,sd), e:new Date(y,mo,cur?Math.min(ed,ref.getDate()):ed), label:y+'年 '+(mo+1)+'月 第'+(idx+1)+'週（'+sd+'日〜'+ed+'日）', weekIdx:idx };
  }
  if(P==='month'){
    const ld=new Date(y,mo+1,0).getDate();
    const cur=(y===ref.getFullYear()&&mo===ref.getMonth());
    return { s:new Date(y,mo,1), e:new Date(y,mo,cur?Math.min(ld,da):ld), label:y+'年 '+(mo+1)+'月度' };
  }
  if(P==='year') return { s:new Date(y,0,1), e:new Date(y,mo,da), label:y+'年（累計）' };
  const cS=st.cStart?pI(st.cStart):addD(aref,-29), cE=st.cEnd?pI(st.cEnd):aref;
  const s2=dayMs(cS)<=dayMs(cE)?cS:cE, e2=dayMs(cS)<=dayMs(cE)?cE:cS;
  return { s:s2, e:e2, label:(s2.getMonth()+1)+'/'+s2.getDate()+'〜'+(e2.getMonth()+1)+'/'+e2.getDate() };
}
function prevRange(r){
  if(S.period==='day') return { s:addD(r.s,-364), e:addD(r.e,-364) };  // 昨年同曜日
  return { s:sub1y(r.s), e:sub1y(r.e) };
}
// 「直前の同種期間」= 前日／前週／前月／前年／前期間（前年ではなく“ひとつ前”）
function prevPeriodRange(r){
  const P=S.period;
  if(P==='day') return { s:addD(r.s,-1), e:addD(r.s,-1) };
  if(P==='month') return { s:new Date(r.s.getFullYear(),r.s.getMonth()-1,1), e:new Date(r.s.getFullYear(),r.s.getMonth(),0) };
  if(P==='year') return { s:new Date(r.s.getFullYear()-1,0,1), e:new Date(r.e.getFullYear()-1,r.e.getMonth(),r.e.getDate()) };
  const len=Math.round((dayMs(r.e)-dayMs(r.s))/86400000);   // 週・期間指定：直前の同じ長さ
  const e=addD(r.s,-1); return { s:addD(e,-len), e };
}
const prevPeriodLabel=()=>({day:'前日',week:'前週',month:'前月',year:'前年',custom:'前期間'})[S.period]||'前期間';
// 前年比の表示（accounting: ▲=マイナス）
function yoyStr(cur,prev,suffix){
  if(!(prev>0)) return { t:'前年 —', cls:'mut' };
  const d=(cur-prev)/prev*100;
  return { t:(suffix||'前年比 ')+(d>=0?'+':'▲')+Math.abs(d).toFixed(1)+'%', cls:d>=0?'up':'dn' };
}
function ptStr(curR,prevR,badWhenUp){
  if(!(prevR>0)) return { t:'前年 —', cls:'mut' };  // 前年データが無い時は比較しない
  const d=(curR-prevR)*100;
  const good=badWhenUp?d<=0:d>=0;
  return { t:'前年 '+(d>=0?'+':'▲')+Math.abs(d).toFixed(1)+'pt', cls:good?'up':'dn' };
}

/* ---------------- SVGチャート ---------------- */
function barChart(cat, series, opts){
  const W=1240,H=260,padT=18,padB=(opts&&opts.twoLine)?46:34,padL=12,padR=12;
  const plotW=W-padL-padR, plotH=H-padT-padB;
  let max=0; series.forEach(s=>s.data.forEach(v=>{if(v>max)max=v;})); max=max*1.14||1;
  const n=cat.length, ns=series.length, groupW=plotW/Math.max(n,1);
  const innerPad=groupW*0.16, gap=Math.max(2,groupW*0.04);
  const barW=Math.max(3,(groupW-innerPad*2-gap*(ns-1))/ns);
  let els='';
  for(let g=0;g<=4;g++){ const y=padT+plotH*g/4; els+=`<line x1="${padL}" y1="${y}" x2="${W-padR}" y2="${y}" stroke="#efe9dd"/>`; }
  cat.forEach((c,i)=>{
    const gx=padL+groupW*i+innerPad;
    series.forEach((s,j)=>{
      const v=s.data[i]||0, bh=plotH*(v/max), x=gx+j*(barW+gap), y=padT+plotH-bh;
      if(bh>0.5) els+=`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2.5" fill="${s.color}"/>`;
      if(v>0&&n<=14) els+=`<text x="${(x+barW/2).toFixed(1)}" y="${(y-4).toFixed(1)}" fill="${j===0?'#3d4a3a':'#9a8f7c'}" font-size="8.5" text-anchor="middle" font-family="Zen Kaku Gothic New">${compact(v)}</text>`;
    });
    const lines=String(c).split('\n');
    els+=`<text x="${(padL+groupW*i+groupW/2).toFixed(1)}" y="${H-(lines[1]?16:9)}" fill="#8c8375" font-size="11" text-anchor="middle" font-family="Zen Kaku Gothic New">${esc(lines[0])}</text>`;
    if(lines[1]) els+=`<text x="${(padL+groupW*i+groupW/2).toFixed(1)}" y="${H-4}" fill="#a99f8c" font-size="9.5" text-anchor="middle" font-family="Zen Kaku Gothic New">${esc(lines[1])}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${els}</svg>`;
}
function fmtAxis(v,M){ if(M==='guests')return cnt(v); if(v>=1e8)return (v/1e8).toFixed(1)+'億'; if(v>=1e4)return Math.round(v/1e4)+'万'; return Math.round(v); }
function lineChart(cat, series, M, opts){
  // 線の右端に系列名（今年/前年など）を直接表示して見分けやすくする
  const nameLabels=series.filter(s=>s.name&&s.data.some(v=>v!=null)).length>0;
  const W=1240,H=(opts&&opts.h)||300,padT=16,padB=34,padL=58,padR=nameLabels?92:16;
  const plotW=W-padL-padR, plotH=H-padT-padB;
  let max=0,min=Infinity;
  series.forEach(s=>s.data.forEach(v=>{ if(v==null)return; if(v>max)max=v; if(v<min)min=v; }));
  if(!isFinite(min))min=0;
  let lo=0;
  if(opts&&opts.zoom&&max>0){ lo=Math.max(0,min-(max-min)*0.3); }
  max=max+(max-lo)*0.12||1;
  const n=cat.length;
  const x=(i)=>n<=1?padL+plotW/2:padL+plotW*i/(n-1);
  const yv=(v)=>padT+plotH-plotH*((v-lo)/(max-lo||1));
  let els='';
  for(let g=0;g<=4;g++){
    const yy=padT+plotH*g/4;
    els+=`<line x1="${padL}" y1="${yy}" x2="${W-padR}" y2="${yy}" stroke="#efe9dd"/>`;
    const gv=lo+(max-lo)*(4-g)/4;
    els+=`<text x="${padL-8}" y="${yy+4}" fill="#a99f8c" font-size="10" text-anchor="end" font-family="Zen Kaku Gothic New">${(opts&&opts.axisFmt)?opts.axisFmt(gv):fmtAxis(gv,M)}</text>`;
  }
  const endLbs=[];
  series.forEach(s=>{
    const pts=[];
    s.data.forEach((v,i)=>{ if(v!=null) pts.push([x(i),yv(v)]); });
    if(!pts.length) return;
    els+=`<polyline points="${pts.map(p=>p[0].toFixed(1)+','+p[1].toFixed(1)).join(' ')}" fill="none" stroke="${s.color}" stroke-width="${s.dash?2:2.6}" ${s.dash?'stroke-dasharray="5 4"':''} stroke-linejoin="round"/>`;
    if(n<=40) pts.forEach(p=>{ els+=`<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2.8" fill="${s.color}"/>`; });
    if(nameLabels&&s.name){ const last=pts[pts.length-1];
      const nm=String(s.name).length>7?String(s.name).slice(0,6)+'…':String(s.name);
      endLbs.push({ x:last[0]+7, y:last[1]+4, nm, color:s.color }); }
  });
  // ラベル同士の重なりを回避（近いものを上下にずらす）
  endLbs.sort((a2,b2)=>a2.y-b2.y);
  for(let i=1;i<endLbs.length;i++){ if(endLbs[i].y-endLbs[i-1].y<13) endLbs[i].y=endLbs[i-1].y+13; }
  endLbs.forEach(l=>{ els+=`<text x="${l.x.toFixed(1)}" y="${l.y.toFixed(1)}" fill="${l.color}" font-size="11.5" font-weight="700" font-family="Zen Kaku Gothic New">${esc(l.nm)}</text>`; });
  const step=Math.max(1,Math.ceil(n/12));
  cat.forEach((c,i)=>{ if(i%step===0||i===n-1) els+=`<text x="${x(i).toFixed(1)}" y="${H-12}" fill="#8c8375" font-size="10.5" text-anchor="middle" font-family="Zen Kaku Gothic New">${esc(c)}</text>`; });
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${els}</svg>`;
}

/* ---------------- API通信 ---------------- */
function apiUrl(){ try{ return localStorage.getItem(LS.api)||DEFAULT_API_URL||''; }catch(e){ return DEFAULT_API_URL||''; } }
// GASは応答が遅いことがあるため既定3分でタイムアウトさせる。無制限だと通信が切れたときに
// 「保存中…」「取込中…」のまま永久に止まって見えるため（実際に発生）。
const API_TIMEOUT_MS=180000;
// A-p0 計測フック（2026-09-02追加・実装指示書_脱GAS移行_Phase0-1）: api()呼び出しのたびに
// action名・所要ms・成否・エラー種別を、レーンPが用意する予定のkeiei-api-perflog（Edge
// Function・kd_perf_logテーブル受け）へnavigator.sendBeaconで送る。sendBeaconは応答を待たず
// 失敗も例外を投げないため、画面には一切影響しない（受け皿が未完成の間も安全に無視される）。
// エンドポイントURL・認証方式（apikeyをクエリ文字列に載せる＝sendBeaconはヘッダーを付けられ
// ないための代替）はレーンPのP-0a実装時に確定・必要なら合わせて直してもらう想定の暫定値。
const PERF_LOG_URL='https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/keiei-api-perflog';
const PERF_LOG_ANON_KEY='sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
// GASが連続で失敗(404/タイムアウト/エラー)している間は、補助的なGAS呼び出し（版チェック・承認待ちバッジ等）を5分間止め、
// 混雑しているGASにさらに負担をかけない（2026-10-03 ⏱計測: GASがpingでも4〜15秒・data失敗中に補助呼び出しが重なっていた）。
const gasHealth_={ fails:[], coolUntil:0 };
function gasNoteResult_(actionName, ok){
  if(!actionName||actionName.indexOf('keiei-')===0||actionName.indexOf('kd_')===0) return;   // Supabase側の通信は対象外（GASだけ）
  const now=Date.now();
  if(ok){ gasHealth_.fails=[]; return; }
  gasHealth_.fails=gasHealth_.fails.filter(t=>now-t<120000); gasHealth_.fails.push(now);
  if(gasHealth_.fails.length>=3) gasHealth_.coolUntil=now+300000;
}
function gasCooling_(){ return BOOT_GASLESS_&&Date.now()<gasHealth_.coolUntil; }
const apiLogBuf_=[];   // ⏱計測用：GAS呼び出しの名前・所要・失敗理由（直近80件）
const APP_VER_=(()=>{ try{ const sc=[...document.scripts].find(x=>/app\.js/.test(x.src||'')); const m=sc&&String(sc.src).match(/[?&]v=(\d+)/); return m?('v'+m[1]):'v?'; }catch(e){ return 'v?'; } })();   // 公開中の版（記録で古い版の画面を見分ける用）
function logApiPerf_(actionName, ms, ok, errType){
  try{ apiLogBuf_.push({ a:actionName||'', ms:Math.round(ms), ok:!!ok, e:errType||'', end:nowMs_() }); if(apiLogBuf_.length>80) apiLogBuf_.shift(); gasNoteResult_(actionName, ok); }catch(e){}
  try{
    if(typeof navigator==='undefined'||!navigator.sendBeacon) return;
    const payload=JSON.stringify({ app:'tori-dashboard', action:actionName||'', ms:Math.round(ms), ok:!!ok, errType:errType||(ok?APP_VER_:''), t:Date.now() });   // 成功の行は errType に版を入れる（失敗の行は種類のまま・DBの列は増やさない）
    navigator.sendBeacon(PERF_LOG_URL+'?apikey='+PERF_LOG_ANON_KEY, new Blob([payload], { type:'text/plain;charset=utf-8' }));
  }catch(e){ /* 計測の失敗は握りつぶす。本来の処理には一切影響させない */ }
}
function nowMs_(){ return (typeof performance!=='undefined'&&performance.now)?performance.now():Date.now(); }
// ===== F0（止血・2026-10-03・設計書_経営D即時表示_GASレス起動）=====
// BOOT_GASLESS_=true（既定）: ①裏のGAS失敗(unauthorized)で統合アカウントの人を勝手にログアウトしない
// ②起動時のGAS同時発射をやめ、初回描画のあとに1本ずつ直列・開いているタブ分だけ呼ぶ
// ③起動→最初の数字表示のmsをkd_perf_log(app=keiei・action=boot_first_paint)へ記録。
// 旧動作へ即戻す方法: ブラウザのコンソールで localStorage.setItem('boot_gasless','0') → 再読み込み
// （戻すのをやめる時は localStorage.removeItem('boot_gasless')）。
const BOOT_GASLESS_=(()=>{ try{ return localStorage.getItem('boot_gasless')!=='0'; }catch(e){ return true; } })();
// GAS呼び出しを1本ずつ直列に流す（前の1本が終わるまで次を呼ばない）。フラグOFFなら即実行（従来どおり）。
// prio=true（ユーザーがタブを開いた時など）は、待っている裏の読み込みより先に流す（実行中の1本は止められない）。
const gasQ_=[]; let gasBusy_=false;
async function gasPump_(){
  if(gasBusy_) return; gasBusy_=true;
  while(gasQ_.length){ const t=gasQ_.shift(); try{ t.res(await t.fn()); }catch(e){ t.rej(e); } }
  gasBusy_=false;
}
function gasRun_(fn,prio){
  if(!BOOT_GASLESS_) return Promise.resolve().then(fn);
  return new Promise((res,rej)=>{ const t={fn,res,rej}; if(prio) gasQ_.unshift(t); else gasQ_.push(t); gasPump_(); });
}
function logPerf_(appName, actionName, ms, ok, errType){
  try{
    if(typeof navigator==='undefined'||!navigator.sendBeacon) return;
    const payload=JSON.stringify({ app:appName, action:actionName||'', ms:Math.round(ms), ok:!!ok, errType:errType||'', t:Date.now() });
    navigator.sendBeacon(PERF_LOG_URL+'?apikey='+PERF_LOG_ANON_KEY, new Blob([payload], { type:'text/plain;charset=utf-8' }));
  }catch(e){}
}
// 「ログイン（または再訪）→最初の数字表示」を1回だけ記録する。起点: 再訪=ページ読み込み開始(0)、
// ログイン操作=ボタンを押した時点(S.bootT0)。「最初の数字」=速報(D.home)・日次(D.daily/D.dailyKd)のいずれかが画面に出た時。
// errTypeは「キャッシュ有無|gasless/legacy」。ok=trueのみ（失敗時の記録は不要）。
function bootMark_(){
  if(S.bootLogged||!S.auth) return;
  const has=!!(D.home||(D.daily&&D.daily.length)||(D.dailyKd&&D.dailyKd.length));
  if(!has) return;
  S.bootLogged=true; S.bootMs=Math.round(nowMs_()-(S.bootT0||0));
  logPerf_('keiei','boot_first_paint', nowMs_()-(S.bootT0||0), true, (D.homeFromCache?'cache':'nocache')+'|'+(BOOT_GASLESS_?'gasless':'legacy'));
}
// 統合アカウント（ポータルと同じログイン）の人か。旧ID/パスワードだけの人は従来動作のまま扱う。
function isSsoUser_(){
  try{
    if(S.auth&&S.auth.sso) return true;
    if(S.auth&&S.auth.account&&String(S.auth.account.id||'').indexOf('portal:')===0) return true;
    const ps=portalSession(); return !!(ps&&ps.at&&ps.rt);   // ポータルに同じブラウザでログイン済み＝統合アカウント利用者
  }catch(e){ return false; }
}
// 裏のGASセッションだけが切れた時（統合アカウントのJWTは有効）に、画面はそのまま・裏で取り直す。
// 取り直しは30秒以上あけて最大6回まで（GASが長く不調でも無限に叩き続けない）。
const gasRelogin_={ busy:false, last:0, tries:0, timer:null };
async function regainGasSession_(){
  if(gasRelogin_.busy||!S.auth||gasRelogin_.tries>=6) return false;
  if(Date.now()-gasRelogin_.last<30000) return false;
  gasRelogin_.busy=true; gasRelogin_.last=Date.now(); gasRelogin_.tries++;
  try{
    const at=await portalAccessToken().catch(()=>null);
    if(!at) return false;
    const d=await api({ action:'supalogin', stoken:at });
    if(d&&d.ok&&d.token){
      S.auth={ token:d.token, account:d.account, sso:true };
      try{ localStorage.setItem(LS.sess, JSON.stringify(S.auth)); }catch(e){}
      S.gasSessionLost=false; gasRelogin_.tries=0;
      return true;
    }
  }catch(e){}
  finally{ gasRelogin_.busy=false; }
  return false;
}
function scheduleGasRelogin_(){
  if(gasRelogin_.timer||gasRelogin_.tries>=6) return;
  gasRelogin_.timer=setTimeout(async()=>{
    gasRelogin_.timer=null;
    if(!S.auth) return;
    if(await regainGasSession_()){ if(S.connState==='gaspending') setConnecting_(); fetchDataFast().then(()=>startPolling()); }
    else scheduleGasRelogin_();
  }, 30000);
}
// ⏱計測（管理者のみ・起動が遅い時の原因調査用）: ブラウザが記録している通信の時間(Resource Timing)を一覧にして、
// コピーできる文章で表示する。何が・いつ始まり・何秒かかったかがそのまま分かる（読み取り専用・画面や数字には影響しない）。
function perfReportText_(){
  const out=[];
  const nav=(performance.getEntriesByType&&performance.getEntriesByType('navigation')[0])||null;
  out.push('【起動計測】'+new Date().toLocaleString('ja-JP')+'  app.js '+((document.querySelector('script[src*="app.js"]')||{}).src||'').replace(/^.*\//,''));
  out.push('フラグ: BOOT_GASLESS_='+BOOT_GASLESS_+' / LOGIN_2STAGE_='+LOGIN_2STAGE_+' / データ元='+(S.useBqDaily?'BigQuery':'シート'));
  out.push('最初の数字が出るまで(boot_first_paint): '+(S.bootMs!=null?(S.bootMs/1000).toFixed(1)+'秒（'+(D.homeFromCache?'前回値キャッシュ':'キャッシュなし')+'）':'まだ出ていない')+' / 仮ログイン='+(S.auth&&S.auth.provisional||'なし')+' / 接続状態='+S.connState);
  if(nav) out.push('ページ読み込み: HTML到着 '+Math.round(nav.responseEnd)+'ms / DOM完成 '+Math.round(nav.domContentLoadedEventEnd)+'ms / 読み込み完了 '+Math.round(nav.loadEventEnd||0)+'ms');
  { // デリバリー(PLの売上高の補助科目)の診断
    const dv=(D.media||[]).filter(r=>mediaClassOf(r.media).seg==='デリバリー'); const by={}; dv.forEach(r=>{ const m=ymdStr(r.t).slice(0,7); const k=r.store+' '+m; by[k]=(by[k]||0)+r.net; });
    out.push('デリバリー: kd読込='+(D.kdDeliveryOk_?'済':'未')+' / 診断='+(D.diag&&D.diag['delivery']||'なし')+' / 件数='+dv.length+' / '+(Object.keys(by).sort().slice(-8).map(k=>k+'='+Math.round(by[k])).join(' ; ')||'データなし'));
  }
  out.push('現在 '+(nowMs_()/1000).toFixed(1)+'秒経過。以下は 開始時刻 / 所要 / 通信先（0.3秒以上かかったもの＋ログイン・データ系を表示）');
  const rs=(performance.getEntriesByType('resource')||[]).filter(r=>{
    const n=r.name; const gas=n.indexOf('script.google.com')>=0||n.indexOf('googleusercontent.com')>=0;
    const sb=n.indexOf('supabase.co')>=0; const own=/app\.js|sample-data\.js|index\.html/.test(n);
    return (gas||sb||own)&&(r.duration>=300||gas||own);
  }).sort((a,b)=>a.startTime-b.startTime);
  rs.forEach(r=>{
    const n=r.name.replace(/^https?:\/\//,'').replace(/\?.*$/,'').replace('script.google.com/macros/s/','GAS ').replace(/\/exec$/,'/exec').replace('uuvsxzhpxtghojoubjcc.supabase.co','supabase');
    out.push('+'+(r.startTime/1000).toFixed(1).padStart(5)+'s  '+(r.duration/1000).toFixed(1).padStart(5)+'秒  '+n.slice(0,70));
  });
  out.push('');
  out.push('【アプリが記録した通信の結果（完了・失敗したもの）】 開始 / 所要 / 名前 / 結果');
  apiLogBuf_.filter(x=>x.a&&x.a.indexOf('keiei-api-perflog')<0).sort((a,b)=>(a.end-a.ms)-(b.end-b.ms)).forEach(x=>{
    out.push('+'+((x.end-x.ms)/1000).toFixed(1).padStart(5)+'s  '+(x.ms/1000).toFixed(1).padStart(5)+'秒  '+x.a.slice(0,38).padEnd(38)+' '+(x.ok?'OK':'失敗'+(x.e?'('+x.e+')':'')));
  });
  out.push('（通信が完了・失敗する前のもの＝まだ待っている最中のものは、この一覧に出ません）');
  return out.join('\n');
}
function showPerfReport_(){
  const old=document.getElementById('perfRep'); if(old) old.remove();
  const d=document.createElement('div'); d.id='perfRep';
  d.style.cssText='position:fixed;inset:5% 5%;z-index:99999;background:#fff;border:2px solid #b5502f;border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:8px;box-shadow:0 8px 40px rgba(0,0,0,.35)';
  d.innerHTML='<div style="font-weight:700">⏱ 起動計測（スクショか、全文コピーして共有してください）</div><textarea readonly style="flex:1;font:12px/1.5 monospace;width:100%"></textarea><div><button class="icon-btn" id="perfRepClose">閉じる</button></div>';
  document.body.appendChild(d);
  d.querySelector('textarea').value=perfReportText_();
  d.querySelector('#perfRepClose').onclick=()=>d.remove();
}
// ===== F1-a ログイン二段化（R2・2026-10-03）=====
// LOGIN_2STAGE_=true（既定）: 統合アカウントはSupabase認証が通った時点で画面に入り（keiei-api-home等のkd_直読みで描画）、
// GASのsupaloginは裏で取得する。それまで書き込み系は「入力系は準備中です」。GAS不調でもログアウトしない（F0の再接続機構）。
// 旧動作へ即戻す: localStorage.setItem('login_2stage','0') → 再読み込み。
const LOGIN_2STAGE_=(()=>{ try{ return localStorage.getItem('login_2stage')!=='0'; }catch(e){ return true; } })();
const ACCT_CACHE_KEY_='toriAcctCache_v1';
function acctCacheLoad_(uid){ try{ const o=JSON.parse(localStorage.getItem(ACCT_CACHE_KEY_)||'null'); return (o&&o.uid===uid&&o.account)?o.account:null; }catch(e){ return null; } }
function acctCacheSave_(uid, account){ try{ if(uid&&account) localStorage.setItem(ACCT_CACHE_KEY_, JSON.stringify({ uid, account, t:Date.now() })); }catch(e){} }
// kd_直読み系（GASトークン不要・Supabaseのログインだけで読める）が使うログイン判定
function authed_(){ return !!(S.auth&&(S.auth.token||S.auth.provisional)); }
// GAS必須の入力・保存系の「準備中」文言（二段化の裏でGASセッション取得中のみ差し替える）
function noGasMsg_(def){ return (S.auth&&S.auth.provisional)?'入力系は準備中です（数秒後にもう一度お試しください）':def; }
const PORTAL_ROLE_JA_={ CEO:'社長', HQ:'本部', TEAM:'マネージャー', TENCHO:'店舗' };
// 画面に入るための「仮のアカウント」を作る。①前回GASで確定した情報(同じユーザー)があればそれ（全タブ・本権限）
// ②無ければSupabaseのusers/user_storesから役職・担当店舗を引いて作る（この場合は安全のためダッシュボードのみ・入力系なし。
// GASの確定後に本来のタブ・権限へ差し替わる）。3秒以内に作れなければnull＝従来どおりGAS待ちでログイン。
async function provisionalAccount_(at, uid){
  if(!at||!uid) return null;
  const cached=acctCacheLoad_(uid);
  if(cached) return { account:cached, fromCache:true };
  const ctl=(typeof AbortController!=='undefined')?new AbortController():null;
  const tm=ctl?setTimeout(()=>ctl.abort(),3000):null;
  const H={ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+at };
  try{
    const ur=await fetch(SSO_SUPA_URL+'/rest/v1/users?id=eq.'+encodeURIComponent(uid)+'&select=name,role,is_active',{ headers:H, signal:ctl?ctl.signal:undefined });
    if(!ur.ok) return null;
    const rows=await ur.json(); const u=rows&&rows[0];
    if(!u||u.is_active===false) return null;
    const role=PORTAL_ROLE_JA_[String(u.role||'').trim()];
    if(!role) return null;
    let stores='全店';
    if(role==='マネージャー'||role==='店舗'){
      const sr=await fetch(SSO_SUPA_URL+'/rest/v1/user_stores?user_id=eq.'+encodeURIComponent(uid)+'&select=stores(name)',{ headers:H, signal:ctl?ctl.signal:undefined });
      if(!sr.ok) return null;
      const names=(await sr.json()).map(r=>r.stores&&r.stores.name).filter(Boolean);
      if(!names.length) return null;
      stores=names.join('、');
    }
    return { account:{ id:'portal:'+uid, name:u.name||'', role, stores, tabs:'dash', perms:'なし', position:'', media:'' }, fromCache:false };
  }catch(e){ return null; }
  finally{ if(tm) clearTimeout(tm); }
}
// GASから確定アカウントを受け取った後、画面の権限（タブ・店舗範囲）を本来のものに揃える（今開いているタブは動かさない）
function applyAuthoritativeAccount_(){
  const tabs=myTabs();
  if(S.pendingTab&&tabs.includes(S.pendingTab)){ S.tab=S.pendingTab; }
  else if(!tabs.includes(S.tab)) S.tab=tabs[0];
  const sc=scopeStores();
  if(sc.length===1) S.store=sc[0]; else if(S.store!=='all'&&!sc.includes(S.store)) S.store='all';
  applyPendingDeepLink_();
  if(!targetModalOpen_()) render();
}
// 裏でGASのsupaloginを取得（二段目）。成功→確定アカウントに差し替えてGAS側の読み込みを開始。
// 「このメールに対応するアカウントが無い／無効化」は確定的な拒否なのでログアウト。それ以外（混雑・通信）はログアウトせず再接続を続ける。
async function finishGasLogin_(at, uid){
  try{
    const d=await api({ action:'supalogin', stoken:at });
    if(d&&d.ok&&d.token){
      S.auth={ token:d.token, account:d.account, sso:true };
      try{ localStorage.setItem(LS.sess, JSON.stringify(S.auth)); }catch(e){}
      acctCacheSave_(uid, d.account);
      S.gasSessionLost=false; gasRelogin_.tries=0;
      applyAuthoritativeAccount_();
      fetchDataFast({ gasOnly:true }).then(()=>startPolling());
      return true;
    }
    const eo=String((d&&d.error)||'');
    if(eo.indexOf('対応するダッシュボードアカウント')>=0||eo.indexOf('無効化')>=0){
      try{ sessionStorage.setItem('toriSsoDeny', String(uid||'')); }catch(e){}   // 同じタブで再訪しても「入って→すぐ追い出される」を繰り返さない
      doLogout(eo); return false;
    }
  }catch(e){ /* 通信混雑：下で再接続 */ }
  S.gasSessionLost=true; S.connState='gaspending'; if(!targetModalOpen_()) render();
  scheduleGasRelogin_();
  return false;
}
// 二段化でログイン画面を飛ばして入る（成功=true）。失敗・仮アカウント不可=false→呼び出し元は従来のGAS待ちログインへ。
async function enterWithSupabaseAuth_(at, uid){
  if(!LOGIN_2STAGE_) return false;
  try{ if(uid&&sessionStorage.getItem('toriSsoDeny')===String(uid)) return false; }catch(e){}
  const prov=await provisionalAccount_(at, uid);
  if(!prov) return false;
  S.auth={ token:null, account:prov.account, sso:true, provisional:prov.fromCache?'cache':'derived' };
  S.ssoAuto='';
  afterLogin();
  setConnecting_();
  render();
  fetchDataFast();            // kd_直読み・初回描画（GASは呼ばない：tokenが無い間は直列キューの各段が何もしない）
  finishGasLogin_(at, uid);   // 裏でGAS supalogin
  return true;
}
async function apiOnce_(params, timeoutMs){
  const url=apiUrl();
  if(!url) throw new Error('APIが未設定です');
  const lim=timeoutMs||API_TIMEOUT_MS;
  const ctl=(typeof AbortController!=='undefined')?new AbortController():null;
  const tm=ctl?setTimeout(()=>ctl.abort(),lim):null;
  const t0=nowMs_(), actionName=params&&params.action;
  try{
    const opt={ method:'POST', headers:{'Content-Type':'text/plain;charset=utf-8'}, body:JSON.stringify(params) };
    if(ctl) opt.signal=ctl.signal;
    const r=await fetch(url,opt);
    if(!r.ok){
      logApiPerf_(actionName, nowMs_()-t0, false, 'http_'+r.status);
      // 2026-09-17追加（ユーザー報告「同期エラーで不安定・頻繁にログアウトされる」の根本原因調査）:
      // GAS Webアプリは、Google側の一時的な不調（ボット判定・リダイレクト処理異常等。tori-dashboard/
      // seisan-dashboard双方で以前から散発）のとき、5xxではなく404や405を返すことが実機・curl検証で
      // 確認できた。従来はstatus>=500だけをリトライ対象にしていたため、この404/405は「恒久的なエラー」
      // と誤判定され即座に諦めていた（PL経費保存の「通信エラー: HTTP 404」はこれが直接原因）。
      // 401/403等（本当の認証拒否）は引き続きリトライしない。
      const retriableStatus = r.status>=500 || r.status===404 || r.status===405;
      const err=new Error('HTTP '+r.status); err._retriable=retriableStatus; throw err;
    }
    const d=await r.json();
    logApiPerf_(actionName, nowMs_()-t0, !(d&&d.ok===false), (d&&d.ok===false)?'api_error':'');
    return d;
  }catch(e){
    if(e&&(e.name==='AbortError'||e.code===20)){
      logApiPerf_(actionName, nowMs_()-t0, false, 'timeout');
      const err=new Error('応答がありません（'+Math.round(lim/1000)+'秒でタイムアウト）。通信環境を確認してもう一度お試しください'); err._retriable=true; throw err;
    }
    if(!('_retriable' in e)){ logApiPerf_(actionName, nowMs_()-t0, false, 'network'); e._retriable=true; } // fetch自体が失敗＝ネットワーク瞬断はリトライ対象
    throw e;
  }finally{ if(tm) clearTimeout(tm); }
}
// A-p1c 自動リトライ（2026-09-02追加・実装指示書_脱GAS移行_Phase0-1 §2）: ネットワーク瞬断・
// タイムアウト・GAS側5xx/404/405など「もう一度呼べば直るかもしれない」失敗だけ、指数バックオフで
// 自動的に再試行する。HTTP 401/403やアプリ側{ok:false}応答（ログイン失敗・権限エラー等＝再試行
// しても結果が変わらない）はリトライしない。
// 2026-09-17拡大（ユーザー報告「同期エラーで不安定・ログイン時もエラーが出る」対応）: 実機・curlで
// 確認したGoogle側の一時的な不調（ボット判定等）は15〜30秒ほどで自然に解消することが多いと判明した
// ため、従来の最大2回・合計2秒の待ちでは不足していた。最大4回・合計約15秒（1→2→4→8秒）まで
// 粘るよう拡大（それでも3分のAPI_TIMEOUT_MSより十分短い）。
const API_RETRY_BACKOFF_MS_=[1000,2000,4000,8000];
// 2026-09-18（ラウンド6 A-11拡張・ユーザー実機フィードバック「そもそもログインして開けないことが
// ある」対応）: 第4引数onRetryは省略可のコールバック。リトライ発生のたびattempt番号
// （1始まり・API_RETRY_BACKOFF_MS_.lengthが最大）で呼ばれる。ログイン系（login/supalogin）だけ
// 「接続が混み合っています。自動で再試行中…」を表示するために使う（無言のまま固まって見える
// 状態を無くす。既存の呼び出し元はonRetryを渡さなければ従来と完全に同じ動作）。
async function api(params, timeoutMs, onRetry){
  let lastErr;
  for(let attempt=0; attempt<=API_RETRY_BACKOFF_MS_.length; attempt++){
    if(attempt>0){
      try{ if(onRetry) onRetry(attempt); }catch(e){}
      await new Promise(res=>setTimeout(res, API_RETRY_BACKOFF_MS_[attempt-1]));
    }
    try{ const res=await apiOnce_(params, timeoutMs); rtPokeAfterSave_(params,res); return res; }
    catch(e){ lastErr=e; if(!e._retriable) throw e; }
  }
  throw lastErr;
}
// 保存が成功したあと、他の画面へ「変わったよ」の合図（中身なし）を1回だけ頼む（管理ボード19番P4第2弾・担当F ns_rt_poke）。
// 合図を頼めるのは社長・本部のポータルログインだけ（それ以外・失敗・部品なしは何もしない＝保存は止めず、今までの60秒確認のまま）。
const RT_POKE_ACTIONS_={
  saveTargets:'ns:target', saveTargetDay:'ns:target',
  savePlEntries:'ns:pl', savePlBulk:'ns:pl', saveAdFee:'ns:pl', saveAdSales:'ns:pl', setAdExclude:'ns:pl', saveSpotEntry:'ns:pl', deleteSpotEntry:'ns:pl'
};
function rtPokeAfterSave_(params,res){
  try{
    const topic=params&&RT_POKE_ACTIONS_[params.action];
    if(!topic||!res||res.ok!==true||!isAdminRole()) return;
    Promise.resolve(reqFormRpc_('ns_rt_poke',{ p_topic:topic })).catch(()=>{});
  }catch(e){}
}
function stampNow(){ const n=new Date(); return (n.getMonth()+1)+'/'+n.getDate()+' '+String(n.getHours()).padStart(2,'0')+':'+String(n.getMinutes()).padStart(2,'0'); }
// タイムスタンプ(ms)を「M/D HH:mm」に整形（週報の提出・編集日時表示用）
// ISO文字列/Date/ミリ秒を日本時間（Asia/Tokyo）の'YYYY-MM-DD HH:mm'で返す（ブラウザの設定に関係なく常にJST）。
// Supabaseのtimestamptzは+00:00（UTC）で返るため、文字列をそのままスライスすると9時間ずれる。
function fmtJst_(v){
  if(!v) return '';
  const d=new Date(v); if(isNaN(d)) return '';
  const p=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(d).reduce((o,x)=>(o[x.type]=x.value,o),{});
  return p.year+'-'+p.month+'-'+p.day+' '+(p.hour==='24'?'00':p.hour)+':'+p.minute;
}
function fmtDT(t){ if(!t) return ''; const d=new Date(t); return (d.getMonth()+1)+'/'+d.getDate()+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0'); }
function monthsWindow(){ const v=localStorage.getItem(LS.months); return v==null?13:Number(v); } // 0=全期間, 既定13ヶ月(前年比の最小)
// 2026-09-19追加（ユーザー報告「推移分析の年初来×月別で前年比較がすべて0になる」対応）:
// monthsWindow()の既定13ヶ月は「直近13ヶ月分の日別データ」しか要求しないため、「年初来」表示
// （1月〜現在）の前年比較（前年の1月〜現在月）は最大で21ヶ月前（例: 9月に見ると前年1月は
// 20ヶ月前）までのデータが必要になり、13ヶ月では全く足りていなかった。年初来を見るのに十分な
// 幅（今年の経過月数＋12ヶ月＝前年の同じ月まで）を計算し、monthsWindow()（ユーザーが24/36/全期間
// を選んでいればそちらが優先）とのどちらか大きい方を使う。0（全期間）はそのまま優先する。
function bqMonthsForDaily_(){
  const mw=monthsWindow();
  if(mw===0) return 0;   // 全期間選択時はそのまま（絞り込み不要）
  const now=D.refDate||new Date();
  const neededForYtdPriorYear=(now.getMonth()+1)+12;   // 今年の経過月数＋前年12ヶ月分
  return Math.max(mw, neededForYtdPriorYear);
}
// 入金の繰越（開始残高）を「サーバー側で全期間から」計算して取り込む。
// 取得期間を13/24ヶ月に絞っても累計残が正しくなるよう、指定月より前の店舗別合計だけ軽く受け取る。
async function fetchDepCarry(beforeStr){
  if(!S.auth||!S.auth.token) return;               // デモ・未ログインは対象外（ローカル計算のまま）
  if(S.depCarry.key===beforeStr && (S.depCarry.rows||S.depCarry.loading)) return; // 取得済み or 取得中
  const kdc=D.kdCarry_&&D.kdCarry_[beforeStr.slice(0,7)];
  if(kdc&&kdc.length){ S.depCarry={ key:beforeStr, rows:kdc, loading:false, err:'' }; render(); return; }   // F1-b/c: kd_deposit_carry（GAS depositCarryと全店一致を確認済み）
  S.depCarry={ key:beforeStr, rows:S.depCarry.key===beforeStr?S.depCarry.rows:null, loading:true, err:'' };
  try{
    const d=await api({ action:'depositCarry', token:S.auth.token, before:beforeStr });
    if(!d.ok) throw new Error(d.error||'計算に失敗しました');
    S.depCarry={ key:beforeStr, rows:d.carry||[], loading:false, err:'' };
  }catch(e){
    S.depCarry={ key:beforeStr, rows:null, loading:false, err:e.message||'エラー' };
  }
  render();
}
// preD（W1・2026-09-02追加）: bootstrap actionで既に取得済みの結果があれば、自前でapi()を
// 呼ばずそれを使う（GAS往復を増やさないため）。渡されなければ従来どおり単独で取得する。
async function fetchData(silent, opts, preD){
  if(!S.auth||!S.auth.token) return;
  opts=opts||{};
  if(!silent){ setConnecting_(); renderHeaderOnly(); }
  try{
    let d;
    if(preD){ d=preD; }
    else{
      const params={ action:'data', token:S.auth.token, months:monthsWindow() };
      if(opts.only) params.keys=opts.only.join(',');
      if(opts.exclude) params.exclude=opts.exclude.join(',');
      d=await api(params);
      // 2026-09-11追加（ユーザー報告「頻繁にログアウトされる・ログインし直しても遅い」対応）:
      // action:'data'はHANDOFF.md記載の実測失敗率38%と元々不安定なGASアクションで、その一時的な
      // 失敗がunauthorized（本当はセッション切れではなくGAS側の一時エラー）として返ることがある。
      // 従来は1回の失敗だけで即doLogout()＋localStorage破棄していたのが「勝手にログアウトされる」
      // の主因と判断。unauthorizedのときはすぐに諦めず、少し待って同じ内容で再試行してから
      // 最終判断する（再試行してもunauthorizedのときだけ、本当にセッション切れとみなす）。
      // 2026-09-17拡大（ユーザー報告「今も定期的に勝手にログアウトされる」）: 1回・0.9秒だけの
      // 再試行では、Google側の一時的な不調（15〜30秒ほど続くことがあると実機確認済み）を
      // 十分にやり過ごせていなかったと判断し、最大2回・合計約4.5秒（1.5秒→3秒）まで拡大。
      let unauthRetries=0;
      while(!d.ok && String(d.error||'').includes('unauthorized') && unauthRetries<2){
        await new Promise(r=>setTimeout(r, unauthRetries===0?1500:3000));
        d=await api(params);
        unauthRetries++;
      }
    }
    if(!d.ok){
      if(String(d.error||'').includes('unauthorized')){
        // F0①（2026-10-03）: 統合アカウントのJWTが有効な間は、裏のGASだけが失敗していても画面ごと
        // ログアウトさせない（kd_＝Supabase側の数字は正常に出せるため）。接続表示を「入力系は準備中」に
        // して、裏でGASセッションを取り直す。旧ID/パスワードのみの人・フラグOFF時は従来どおりログアウト。
        if(BOOT_GASLESS_&&isSsoUser_()&&!opts._regained){
          const at=await portalAccessToken().catch(()=>null);
          if(at){
            S.gasSessionLost=true; S.connState='gaspending';
            if(!targetModalOpen_()) render();
            if(await regainGasSession_()){ S.connState='connecting'; return fetchData(silent, Object.assign({}, opts, { _regained:true }), preD); }
            scheduleGasRelogin_();
            return;
          }
        }
        doLogout('セッションの有効期限が切れました。再度ログインしてください'); return;
      }
      throw new Error(d.error||'取得に失敗しました');
    }
    ingestSheets(d.sheets||{}, !!opts.partial, opts);
    if(d.stores && d.stores.length){ D.storeDirectory=d.stores; logReviewChildrenDiff_(); }
    if(d.taxRate!=null) D.taxRate=Number(d.taxRate)||0.34;   // A-5(2026-08-26): 簡易キャッシュフロー用の法人税率
    if(d.version) S.dataVersion=d.version;
    // daily を含む読込のときだけ接続状態を判定（媒体別だけの追い読みでは変えない）
    // BQモードでdailyを除外した読み込みは判定しない（日次はfetchDailyBQが判定。ここで判定すると、日次が先に届いていても『実データ未取込』の誤警告で上書きされる）
    const skipConn=S.useBqDaily&&Array.isArray(opts.exclude)&&opts.exclude.indexOf('daily')>=0;
    if(!skipConn&&(!opts.only || opts.only.indexOf('daily')>=0)){
      S.connState=(D.diag.daily&&D.diag.daily.indexOf('OK')===0)?'live':'livewarn';
    }
    S.lastSync=stampNow();
    if(S.gasSessionLost){ S.gasSessionLost=false; gasRelogin_.tries=0; }   // F0: GASが応答した＝裏のセッションは有効
    // 2026-09-02追加: bqFallbackToSheet_経由でこの関数が呼ばれた場合、ここのrender()が
    // 目標管理モーダル入力中のDOMを巻き戻してしまう不具合があった（targetModalOpen_参照）。
    if(!targetModalOpen_()) render();
  }catch(e){
    if(!opts.partial){ S.connState='error'; if(!silent) toast('データ取得エラー: '+e.message); if(!targetModalOpen_()) render(); }
  }
}
// P-0c（2026-09-06）: keiei-api-homeを叩いて速報KPI（当月累計・本日実績・店舗別サマリ）を取得する。
// RSV_API（予約タブ）と同じ「統合アカウントのJWTが取れる場合だけSupabase直読み」方式。
// GASフォールバックは持たない＝失敗してもD.homeがnullのままなので、fetchDataFast内で並行して
// 動いているfetchData()（従来のGAS action:data）到着後の通常描画に何も変えずフォールバックする
// （このAPI自体が落ちても既存の表示経路を壊さない設計）。
async function fetchHomeApi_(){
  if(!authed_()||!HOME_API_ENABLED_) return;
  if(!D.home){
    const cached=cacheLoad_('home_api');
    if(cached){
      D.home=cached; D.homeFromCache=true;
      D.homeErr='';
      if(!targetModalOpen_()) render();
    }
  }
  if(authStopped_()){ D.homeErr='ログインの確認が必要です'; return; }
  D.homeLoading=true;
  try{
    const jwt=await portalAccessToken().catch(()=>null);
    if(!jwt){ D.homeLoading=false; return; }   // 統合アカウント未連携。従来経路のみで表示させる
    const t0=nowMs_();
    const tryHome=async(tok)=>{   // 15秒で打ち切り。401は1回だけトークンを取り直して試す（DBが遅いときの一時的な確認失敗でログイン切れにしない）
      const ctl=(typeof AbortController!=='undefined')?new AbortController():null;
      const tm=ctl?setTimeout(()=>ctl.abort(),15000):null;   // 集計済みテーブル読みのみなので15秒で十分な想定
      try{
        const r=await fetch(HOME_API_URL,{ method:'POST', headers:{ 'Content-Type':'application/json', apikey:SSO_SUPA_KEY, Authorization:'Bearer '+tok },
          body:JSON.stringify({}), signal:ctl?ctl.signal:undefined });
        return { res:r, d:await r.json().catch(()=>null), errType:'' };
      }catch(fe){ return { res:null, d:null, errType:(fe&&(fe.name==='AbortError'||fe.code===20))?'timeout':'network' }; }
      finally{ if(tm) clearTimeout(tm); }
    };
    let got=await tryHome(jwt);
    if(got.res&&got.res.status===401){ const j2=await portalAccessToken(true, jwt).catch(()=>null); if(j2) got=await tryHome(j2); }
    let res=got.res, d=got.d, errType=got.errType;
    if(res&&res.status===401) onAuth401_();
    if(res && res.ok && d && d.ok){
      if(D.authLost_) clearAuthStop_();
      D.home=d; D.homeErr=''; D.homeFromCache=false;
      cacheSave_('home_api', d);
      logApiPerf_('keiei-api-home', nowMs_()-t0, true, '');
    } else {
      D.homeErr=(d&&d.error)||(errType==='timeout'?'応答がありません（15秒でタイムアウト）':('取得に失敗しました（HTTP '+(res&&res.status)+'）'));
      logApiPerf_('keiei-api-home', nowMs_()-t0, false, errType||(d&&d.error?'api_error':'http_'+(res&&res.status)));
    }
  }catch(e){ D.homeErr=String(e&&e.message||e); }
  D.homeLoading=false;
}
// D.home.storesのstoreId→storeName対応を使ってUUIDを店舗名に変換する（GAS/app.jsの他コードは
// 全て店舗名文字列ベースのため、kd_*テーブル由来のstore_idはここで一度だけ変換して橋渡しする）。
// D.home（keiei-api-home）が届く前は変換できないため、必ずfetchHomeApi_()の後に使うこと。
function storeNameById_(id){
  if(!D.home||!D.home.stores) return null;
  const hit=D.home.stores.find(s=>s.storeId===id);
  return hit?hit.storeName:null;
}
// W3②（2026-09-06）: keiei-api-dashboard-summary（kind:'pl'|'media'|'deposit'）を叩く汎用ヘルパー。
// fetchHomeApi_と同じ「統合アカウントのJWTが取れる場合だけ」パターン。失敗時はnullを返すだけで
// 呼び出し側は従来経路（GAS/BQ）の到着を待てば良い（何も壊れない設計）。
async function fetchDashboardSummaryApi_(kind, ym){
  if(!authed_()||!DASH_SUMMARY_ENABLED_) return null;
  if(authStopped_()) return null;
  try{
    const jwt=await portalAccessToken().catch(()=>null);
    if(!jwt) return null;
    const got=await dashCall_(()=>({ kind, year_month:ym }), jwt, 15000);   // 15秒は席を取ってから数える
    if(got.skipped) return null;
    const res=got.res, d=got.d, errType=got.errType, tms=got.ms;
    if(res&&res.ok&&d&&d.ok){ logApiPerf_('keiei-api-dashboard-summary:'+kind, tms, true, ''); return d; }
    logApiPerf_('keiei-api-dashboard-summary:'+kind, tms, false, errType||(d&&d.error?'api_error':'http_'+(res&&res.status)));
    return null;
  }catch(e){ return null; }
}
// 2026-09-14追加（脱GAS移行・推移分析専用）: ユーザー報告「推移分析が遅い・BQエラーが出る」の
// 根本原因調査で、GAS経由の経路（action:'data'・bqDailyStore）は実測で1回あたり10〜30秒かかり
// 12〜30%の確率で失敗する（HANDOFF.md参照）と判明。一方、既にSupabase直読みへ移行済みの経路
// （keiei-api-home等）は失敗ほぼ0%・1秒未満で安定している。推移分析はkd_dashboard_daily_summary
// （レーンPが毎時リフレッシュ）を直読みすればGAS完全非経由で速く・安定させられるが、同テーブルは
// 元々「直近数ヶ月分」しか無く、推移分析が必要とする過去3年分を満たしていなかったため、この対応の
// 一環でkd_dashboard_daily_summaryを2023-11-01まで全期間バックフィル済み（既存の
// keiei-kd-refresh/dashboard_dailyジョブをmonths=36で1回実行・7691行・スプレッドシート側の
// 実件数と完全一致を確認済み）。RLSが認証ユーザー本人の店舗権限で行レベル絞り込みを行うため、
// GAS側のsession.stores絞り込みロジックを移植する必要はない（DB側が自動的に正しい店舗だけ返す）。
// PostgRESTの1リクエストあたりの上限に備え、Rangeヘッダーでページングして全件取得する。
// D.daily（GAS/シート経由・PL/目標管理等が使う原価・人件費の内訳を含む）はそのまま残し、
// D.dailyKdは推移分析（viewAnalysis）だけが優先して使う並行データ源という設計（既存の他機能への
// 影響ゼロ）。統合アカウント未連携・取得失敗時はD.dailyKdがnullのままなので、viewAnalysis側は
// 自動的に従来のD.daily（GAS/シート）へフォールバックする。
// 従業員名簿（申請者の選択肢）。Supabase RPC staff_directory（ログイン済みのみ・GASを通さない）。取れない時は申請者欄を出さない。
async function fetchStaffDir_(){
  if(D.staffDir&&Date.now()-(D.staffDirAt||0)<600000) return D.staffDir;
  try{
    const jwt=await portalAccessToken().catch(()=>null); if(!jwt) return null;
    const r=await fetch(SSO_SUPA_URL+'/rest/v1/rpc/staff_directory',{ method:'POST', headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt, 'Content-Type':'application/json' }, body:'{}' });
    if(!r.ok) return null;
    const rows=await r.json(); if(!Array.isArray(rows)) return null;
    D.staffDir=rows; D.staffDirAt=Date.now(); return rows;
  }catch(e){ return null; }
}
// 申請履歴への記録（ベストエフォート・GASを通さない）。Supabase RPC request_log_add。失敗しても本処理は成功のまま。
async function logRequestEvent_(rec){
  try{
    const jwt=await portalAccessToken().catch(()=>null); if(!jwt) return;
    await fetch(SSO_SUPA_URL+'/rest/v1/rpc/request_log_add',{ method:'POST', headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt, 'Content-Type':'application/json' },
      body:JSON.stringify({ p_kind:rec.kind, p_requester_name:rec.requesterName||'', p_requester_id:rec.requesterId||null, p_store:rec.store||'', p_summary:rec.summary||'', p_amount:(rec.amount==null?null:Number(rec.amount)), p_action:rec.action||'create', p_ref_id:rec.refId||'' }) });
  }catch(e){}
}
async function fetchAnalysisKd_(){
  if(!authed_()) return;
  try{
    const jwt=await portalAccessToken().catch(()=>null);
    if(!jwt) return;   // 統合アカウント未連携。従来経路(D.daily)のみで表示させる
    const t0=nowMs_();
    // F1-b/c（2026-10-03）: 売上・客数に加えて組数・原価・人件費(PA/社員)も読み、GASの確定データが届く前でも
    // 通常のダッシュボード画面を出せるようにする（adoptKdDaily_）。ページは並列取得（総件数はContent-Rangeで判明）。
    // 2026-09-19の教訓: PostgRESTは1リクエストの上限(db-max-rows)で切られることがあるため、1000件ずつ・
    // 総件数まで取り切る。列が未適用の環境(400)では従来の4列だけで取り直す。
    const PAGE=1000;
    const urlOf=(sel)=>SSO_SUPA_URL+'/rest/v1/kd_dashboard_daily_summary?select='+sel+'&order=period_date.asc,store_id.asc';
    const page=async(sel,off)=>{
      const res=await fetch(urlOf(sel),{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt, 'Range-Unit':'items', Range:off+'-'+(off+PAGE-1), Prefer:'count=exact' } });
      if(!res.ok) return { ok:false, status:res.status };
      const rows=await res.json().catch(()=>null);
      const m=String(res.headers.get('Content-Range')||'').match(/\/(\d+)$/);
      return { ok:Array.isArray(rows), rows:rows||[], total:m?Number(m[1]):null };
    };
    const load=async(sel)=>{
      const first=await page(sel,0);
      if(!first.ok) return first;
      let rows=first.rows;
      if(first.total!=null && first.total>rows.length){
        const offs=[]; for(let o=PAGE;o<first.total;o+=PAGE) offs.push(o);
        const rest=await Promise.all(offs.map(o=>page(sel,o)));
        for(const r of rest){ if(!r.ok) return { ok:false, status:r.status }; rows=rows.concat(r.rows); }
      } else if(first.total==null && rows.length>=PAGE){
        // 総件数が取れない環境：空配列が返るまで順に取る（従来方式）
        let off=PAGE, guard=0;
        while(guard++<60){ const r=await page(sel,off); if(!r.ok||!r.rows.length) break; rows=rows.concat(r.rows); off+=r.rows.length; }
      }
      return { ok:true, rows };
    };
    let full=true;
    let r=await load('store_id,period_date,net_sales,guests,parties,cost,labor,labor_pa,labor_emp');
    if(!r.ok){ full=false; r=await load('store_id,period_date,net_sales,guests'); }
    if(!r.ok){ logApiPerf_('kd_dashboard_daily_summary:analysis', nowMs_()-t0, false, 'http_'+r.status); return; }
    logApiPerf_('kd_dashboard_daily_summary:analysis', nowMs_()-t0, true, full?'full':'basic');
    const n=(v)=>Number(v||0);
    D.dailyKd=r.rows.map(x=>({ store:storeNameById_(x.store_id)||'', t:parseDateStr(x.period_date), sales:n(x.net_sales), guests:n(x.guests),
      parties:n(x.parties), cost:n(x.cost), labor:n(x.labor), pa:n(x.labor_pa), emp:n(x.labor_emp) })).filter(x=>x.store&&x.t);
    D.dailyKdFull=full;
    adoptKdDaily_();
    if(!targetModalOpen_()) render();
  }catch(e){ /* 失敗してもD.dailyKdはnullのまま＝viewAnalysis側が既存のD.daily経路へ自動フォールバック */ }
}
// GASの確定データ(D.daily)が届く前に、Supabaseの集計済み日次(D.dailyKd)から通常の画面用D.dailyを作る（F1-b/c）。
// 現金・社員給与賞与等の内訳は持たないため、現金を使う入金管理などは確定データが届くまで読み込み中表示にする
// （render()のD.dailyProvisionalゲート）。GASの確定データが届いたら（ingestDaily）完全に置き換わる。
function adoptKdDaily_(){
  if(!BOOT_GASLESS_||D.dailyReal_||!D.dailyKdFull) return;
  const rows=D.dailyKd; if(!rows||!rows.length) return;
  let max=0;
  D.daily=rows.map(x=>{ if(x.t>max) max=x.t; return { store:x.store, t:x.t, sales:x.sales, guests:x.guests, pa:x.pa, emp:x.emp, labor:x.labor, cost:x.cost, cash:0,
    groups:x.parties, empBase:0, welfare:0, commute:0 }; });
  D.maxDate=new Date(max); D.hasLaborSplit=false; D.diag.daily='kd速報 '+rows.length+'件';
  const jstYest=(()=>{ const n=new Date(Date.now()+9*3600000); return new Date(n.getUTCFullYear(),n.getUTCMonth(),n.getUTCDate()-1).getTime(); })();
  D.refDate=new Date(Math.min(max,jstYest));
  D.dailyProvisional=true;
}
// 2026-09-18（ラウンド6 A-12・fetchAnalysisKd_と同じ考え方）: kd_pl_monthly_summaryを
// Supabase直読み（店舗×年月で1行・全期間ぶん。実測190行程度なので通常1ページで終わる）。
// SWR: 直近フェッチから5分未満ならスキップ（force=trueで強制再取得。sync_run_idはP側の
// リフレッシュ単位で変わる値だが、リフレッシュが1日1回のため時間ベースの間引きで十分）。
// 現状は検証パネル（plShadowCompareNote_）の一般化にのみ使い、本番のKPI/PL表はまだ触らない
// （全社共通経費がkd_側に無い既知のギャップをP確認待ちのため。D.plKdはいつでも安全にnullの
// まま扱えるよう、参照側は必ずnullチェック・見つからない行はフォールバックする設計にすること）。
// ---- 本社の費用を全店の合計に入れる（表示だけ・記録のある分だけ先に）----
// 本社に当たる店は2つ（どちらも非稼働・場所の種類=hq）: 「N-Style 本社」「本部」。売上が無いので店の一覧には出ない。
// 入れるもの: 本社あての請求書(PLの行)と、本社に割り振った人件費(kd_pl_monthly_summary の labor_total)。家賃・役員報酬は入っていない。
// 店ごとの利益は今のまま。「店の合計」と「会社全体（本社を引いたあと）」を並べて出す。
const HQ_NAMES_=['N-Style 本社','本部'];
const HQ_OFFICER_ITEM_='役員報酬';   // 本社の行にだけ手入力で入れる（氏名なし・月の合計）。割り振った人件費とは別に、常に足す
function isHqName_(nm){ const n=String(nm||'').trim(); return HQ_NAMES_.indexOf(n)>=0||!!(D.hqNames_&&D.hqNames_.indexOf(n)>=0); }   // 版344: 店のデータ(location_type='hq')から読んだ名前も本社として扱う(会社ごとの本社が増えても直さない)。読めないときは上の固定の2つ
// 版344: PL画面の「本社」プルダウンに、本社を1つずつ(N-Style 本社・本部＝トーホー・LiveGate 本社…)も出す。PLに行がある本社だけ・本社が2つ以上あるとき。
function hqLabel_(n){ const k=String(n||'').trim(); return (D.hqDisplayByName_&&D.hqDisplayByName_[k])||(k==='本部'?'トーホー 本社':k); }   // 画面に見せる名前だけ(本部＝トーホーの本社)。中の判定・集計は今の名前のまま
function hqEachNames_(){
  const nm=[]; const seen={};
  for(const n of HQ_NAMES_.concat(D.hqNames_||[])){ if(n&&!seen[n]){ seen[n]=1; nm.push(n); } }
  const has={}; for(const r of (D.pl||[])){ const k=String(r.store||'').trim(); if(seen[k]) has[k]=1; }
  const out=nm.filter(n=>has[n]); return out.length>=2?out:[];
}
// PL画面の店舗プルダウンで選べる「本社」(版343)。N-Style 本社と本部の行を1つの本社としてまとめ、科目ごとの内訳を出す。平均・順位・店の一覧には入れない。
const HQ_LABEL_='本社';
function plOnlyStoreNames_(){ return [HQ_LABEL_].concat(hqEachNames_()).concat(D.ckNames_||[]); }   // PL画面でだけ選べる名前(他の画面では全店のまま)
// セントラルキッチン(CK・場所の種類=central_kitchen・営業中のものだけ)は、売上の行が無くても、PLの行がある期間は
// 「店舗別 損益比較」に店の1行として出し、全店の合計(上のPLにも)に入れる。平均・ランキングには入れない(2026-12-18・社長決定・版340)。
async function loadCkNames_(jwt){
  if(D.ckNames_) return D.ckNames_;
  try{
    const res=await fetch(SSO_SUPA_URL+'/rest/v1/stores?select=name&location_type=eq.central_kitchen&is_active=eq.true',{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt } });
    if(!res.ok) return null;
    const j=await res.json().catch(()=>null); if(!Array.isArray(j)) return null;
    D.ckNames_=j.map(r=>String(r.name||'').trim()).filter(Boolean); return D.ckNames_;
  }catch(e){ return null; }
}
// 営業中のCKで、a〜b(日付ms)にPLの行か売上の行があるものの名前（売上が出たあとも同じ行に乗る）
function ckPlStores_(sc,a,b){
  const names=(D.ckNames_||[]).filter(n=>sc.indexOf(n)<0); if(!names.length) return [];
  const has={};
  for(const r of (D.pl||[])){ if(r.t>=a&&r.t<=b&&names.indexOf(String(r.store||'').trim())>=0) has[String(r.store).trim()]=1; }
  for(const r of (D.daily||[])){ if(r.t>=a&&r.t<=b&&names.indexOf(String(r.store||'').trim())>=0) has[String(r.store).trim()]=1; }
  return names.filter(n=>has[n]);
}
async function loadHqIds_(jwt){
  if(D.hqIds_) return D.hqIds_;
  try{
    const res=await fetch(SSO_SUPA_URL+'/rest/v1/stores?select=id,name,dash_store_name,display_name&location_type=eq.hq',{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt } });
    if(!res.ok) return null;
    const j=await res.json().catch(()=>null); if(!Array.isArray(j)) return null;
    D.hqIds_=new Set(j.map(r=>r.id)); D.hqNameById_={}; j.forEach(r=>{ D.hqNameById_[r.id]=String(r.dash_store_name||r.name||'').trim(); }); D.hqNames_=Object.values(D.hqNameById_).filter(Boolean); D.hqDisplayByName_={}; j.forEach(r=>{ const k=String(r.dash_store_name||r.name||'').trim(); const dn=String(r.display_name||'').trim(); if(k&&dn&&dn!==k) D.hqDisplayByName_[k]=dn; }); return D.hqIds_;
  }catch(e){ return null; }
}
// 本社の費用の集計: a〜b(日付ms)。戻り値 { F,L,A,E, has, laborUnknown, laborFromSummary }
// 人件費: 月ごとに「その月のPLの行に人件費(L)があればそれを使い、無ければ本社に割り振った人件費(月別の集計)を足す」(二重にしない)。
// 割り振りの集計が読めていない(取得前・失敗・本社の店IDが取れない・権限で見えない)ときは 0 とせず laborUnknown=true にする（画面は「確認できません」）。
function hqAgg_(a,b,only){   // only=本社の名前を1つに絞るとき(版344)。省略=全部の本社
  const o={ F:0, L:0, A:0, E:0, has:false, laborUnknown:false, laborFromSummary:false, officer:0, allocL:0 };
  const lPl={};   // 月→PLの行の人件費
  for(const r of (D.pl||[])){
    if(r.t<a||r.t>b||!isHqName_(r.store)||(only&&String(r.store).trim()!==only)) continue;
    const k=r.cat||'O'; const v=Number(r.amount)||0; const ym=adYm_(r.t);
    if(k==='L'&&r.item===HQ_OFFICER_ITEM_){ o.L+=v; o.officer+=v; o.has=true; continue; }   // 役員報酬は別に数える（「その月のPLの人件費」の判定には使わない＝割り振りを消さない）
    if(k==='F') o.F+=v; else if(k==='A') o.A+=v; else if(k==='L'){ o.L+=v; lPl[ym]=(lPl[ym]||0)+v; } else o.E+=v;   // R・Oは経費
    o.has=true;
  }
  const laborMap=only?(D.hqLaborByName_&&D.hqLaborByName_[only]||{}):D.hqLaborByYm_;
  const readable=!!(laborMap&&D.hqLaborReadable_);
  const d=new Date(a), e=new Date(b);
  for(let y=d.getFullYear(), m=d.getMonth(); y<e.getFullYear()||(y===e.getFullYear()&&m<=e.getMonth()); ){
    const ym=y+'-'+String(m+1).padStart(2,'0');
    if(!(lPl[ym]>0)){
      if(!readable) o.laborUnknown=true;
      else { const v=laborMap[ym]; if(v>0){ o.L+=v; o.allocL+=v; o.laborFromSummary=true; o.has=true; } }
    }
    m++; if(m>11){ m=0; y++; }
  }
  return o;
}
async function fetchPlKd_(force){
  if(!authed_()) return;
  if(!force && D.plKd && (nowMs_()-D.plKdAt)<300000) return;   // 5分以内の再取得はスキップ（SWR）
  try{
    const jwt=await portalAccessToken().catch(()=>null);
    if(!jwt) return;   // 統合アカウント未連携。検証パネルは非表示のまま（isAdminRoleチェックと同様に無害）
    const cols='store_id,year_month,sales,cost_total,labor_total,ad_manual,rent,other,gross_profit,sga,operating_profit,seisan_pending_total,computed_at,sync_run_id';
    const base=SSO_SUPA_URL+'/rest/v1/kd_pl_monthly_summary?select='+cols+'&order=year_month.asc';
    const PAGE=2000;
    let offset=0, rowsAll=[], guard=0;
    const t0=nowMs_();
    // 2026-09-19修正（fetchAnalysisKd_と同じ重大バグ対策）: PostgREST側の1回あたり件数上限
    // （db-max-rows既定1000等）でRange要求より少なく返ってくる場合、「PAGE未満だから最終ページ」
    // という判定は誤り。offsetは実際の受信件数ぶんだけ進め、空配列が返るまで続ける。
    while(guard++<20){   // 20ページ(1ページ最低でも数百件は返る想定なので十分な安全弁)
      const res=await fetch(base,{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt, Range:offset+'-'+(offset+PAGE-1) } });
      if(!res.ok){ logApiPerf_('kd_pl_monthly_summary:shadow', nowMs_()-t0, false, 'http_'+res.status); return; }
      const page=await res.json().catch(()=>null);
      if(!Array.isArray(page) || page.length===0) break;
      rowsAll=rowsAll.concat(page);
      offset+=page.length;
    }
    logApiPerf_('kd_pl_monthly_summary:shadow', nowMs_()-t0, true, '');
    try{ await loadCkNames_(jwt); }catch(e){}
    try{   // 本社に割り振った人件費(月別)。本社の店IDは stores から取る（取れない/見えないときは何も足さない）
      const hq=await loadHqIds_(jwt); const by={}; const byN={};
      let seen=0;
      if(hq&&hq.size) rowsAll.forEach(r=>{ if(hq.has(r.store_id)){ seen++; if(Number(r.labor_total)>0){ by[r.year_month]=(by[r.year_month]||0)+Number(r.labor_total); const hn=D.hqNameById_&&D.hqNameById_[r.store_id]; if(hn){ (byN[hn]=byN[hn]||{})[r.year_month]=(byN[hn][r.year_month]||0)+Number(r.labor_total); } } } });
      D.hqLaborByYm_=by; D.hqLaborByName_=byN;
      D.hqLaborReadable_=!!(hq&&hq.size&&seen>0);   // 本社の行が1つでも見えたときだけ「読めている」(見えない・取れないのに0と出さない)
    }catch(e){ D.hqLaborReadable_=false; }
    D.plKd=rowsAll.map(r=>({
      store:storeNameById_(r.store_id)||'', ym:r.year_month,
      sales:Number(r.sales||0), costTotal:Number(r.cost_total||0), laborTotal:Number(r.labor_total||0),
      adManual:Number(r.ad_manual||0), rent:Number(r.rent||0), other:Number(r.other||0),
      gross:Number(r.gross_profit||0), sga:Number(r.sga||0), op:Number(r.operating_profit||0),
      pending:Number(r.seisan_pending_total||0), computedAt:r.computed_at||'', syncRunId:r.sync_run_id||''
    })).filter(r=>r.store&&r.ym);
    D.plKdAt=nowMs_();
    if(!targetModalOpen_()) render();
  }catch(e){ /* 失敗してもD.plKdはnullのまま＝参照側は必ずフォールバックする設計 */ }
}
// 初回・更新で「本当に重い」データだけ（実測：media=12s/dinii=6.3s/deposit=5.4s/予約=3.3s）。
// 広告・広告効果・単価設定は実測200〜250msと軽いためフェーズ1に含める（除外すると広告管理タブが
// 裏読み完了前に開かれた場合「未接続」と誤診断されてしまうため）。
// フェーズ1では重いものだけ読まず、表示後に裏で優先順に先読みする。
const HEAVY_KEYS=['media','deposit','dinii','予約'];
let prefetchRun=0;
// 初回・更新時：まずダッシュボードに必要な軽いデータだけ出し、重い/他タブ用は裏で先読み
async function fetchDataFastLegacy_(){   // F0以前の動作（BOOT_GASLESS_=falseのときに使う）
  D.mediaPending=true; D.media=[]; D.mediaMonthsLoaded=0; // サンプル媒体データを一旦クリア
  // BigQueryモード中は、シート側のdaily/PL/depositを毎回上書きしないよう除外し、
  // 代わりにfetchDailyBQ()/fetchPlBQ()/fetchDepositBQ()で取得する（2026-08-22追加）
  const excl = S.useBqDaily ? HEAVY_KEYS.concat(['daily','PL','スポット人件費','借入返済元金']) : HEAVY_KEYS;
  // P-0c（2026-09-06・体感速度改善の優先順位変更）: 従来のGAS action:dataは初期表示の必須待ちから
  // 外し、裏更新（完了次第fetchData内部のrender()で反映）に降格した。2026-10-03追加修正:
  // keiei-api-home自体が遅い/取れないユーザーでも初回表示を詰まらせないよう、ここでもawaitせず
  // 完全に並列化する。ダッシュボード本体はD.home/D.daily未着でも軽い起動画面を即表示する。
  fetchData(true, { exclude:excl });
  fetchHomeApi_().then(()=>{
    // W3②（2026-09-06）: 媒体別・入金の当月速報（低リスクのため先読み表示に使う）＋PL（本番表示には
    // 使わず旧結果との裏突合専用）。storeNameById_がD.home.stores依存のためfetchHomeApi_()後に呼ぶ。
    const curYm_=ymdStr(Date.now()).slice(0,7);
    fetchDashboardSummaryApi_('media', curYm_).then(d=>{ if(d){ D.mediaSummaryFast=d.rows; if(!targetModalOpen_()) render(); } });
    fetchDashboardSummaryApi_('deposit', curYm_).then(d=>{ if(d){ D.depositSummaryFast=d.rows; D.depositSummaryFastYm=curYm_; if(!targetModalOpen_()) render(); } });
    fetchDashboardSummaryApi_('pl', curYm_).then(d=>{ if(d){ D.plSummaryFast=d.rows; D.plSummaryFastYm=curYm_; if(!targetModalOpen_()) render(); } });
    fetchAnalysisKd_();   // 2026-09-14: 推移分析専用の高速経路（脱GAS）。失敗時は自動でD.dailyへフォールバック
    fetchPlKd_();   // 2026-09-18（ラウンド6 A-12）: PL新旧突合パネルの一般化用（現状は検証専用・本番表示は未使用）
  });
  if(S.useBqDaily){ fetchDailyBQ(); fetchPlBQ(); fetchDepositBQ(); fetchMediaBQ(); fetchSpotBQ(); fetchLoanBQ(); }
  fetchFreshness();                                       // データ鮮度表示（5分キャッシュ・下のfetchFreshness参照）
  // 2026-09-02追加: 更新(⌘R)ボタンは目標管理モーダルを開いたまま押せてしまうため、ここもガードする
  if(!targetModalOpen_()) render();
  // data は version を返さないので、初回に署名を取得（次の自動更新のムダ取得を防ぐ）
  fetchVersion().then(v=>{ if(v!==null) S.dataVersion=v; });
  // フェーズ2：裏で先読み。優先順＝ダッシュボード関連(口コミ明細・媒体別)→他タブ(入金・予約)
  const myRun=++prefetchRun;
  (async()=>{
    // BigQueryモード中はdeposit/mediaをシートから先読みしない（それぞれfetchDepositBQ()/
    // fetchMediaBQ()に任せる。媒体別日次シートが21,000件超まで育ち、シート経由の先読みが
    // ログイン直後・更新(⌘R)のたびにタイムアウトして「同期エラー」になっていた不具合への
    // 対応。2026-08-22のdeposit対応時に media を一緒に切り替え忘れていた＝2026-08-23追加修正）
    const groups=S.useBqDaily ? [['dinii'],['予約']] : [['dinii','media'],['deposit','予約']];
    for(const g of groups){
      if(myRun!==prefetchRun) return;                    // 新しい読込が始まったら中断（多重先読み防止）
      try{ await fetchData(true, { only:g, partial:true }); }catch(e){}
      if(g.indexOf('media')>=0){ D.mediaPending=false; if(!targetModalOpen_()) render(); fetchDeliveryMedia_(); }
    }
    if(!S.useBqDaily){ D.mediaPending=false; if(!targetModalOpen_()) render(); }  // BQモードはfetchMediaBQ側でクリアする
  })();
}
// F0（2026-10-03）: 起動時のGAS同時発射をやめた新しい読み込み。
// ・まず初回描画。GASは呼ばない（keiei-api-home等のSupabase直読みだけを先に動かす）。
// ・GASは「開いているタブに必要な分だけ」を1本ずつ直列で呼ぶ（gasRun_）。他タブ分はそのタブを開いた時
//   （ensureTabData_）に読む。鮮度表示はSupabase(kd_sync_status_v)直読み、版チェックは直列の最後。
// ・フラグ BOOT_GASLESS_ が false の時は従来のfetchDataFastLegacy_をそのまま使う。
function gasKeysForTab_(tab){
  const bq=S.useBqDaily;
  switch(tab){
    case 'dash': case 'analysis': case 'target': return (bq?['daily','spot']:[]).concat(['media','dinii']);
    case 'detail': return (bq?['daily','spot']:[]).concat(['media','dinii','cov']);
    case 'pl': return bq?['daily','pl','spot','loan']:[];
    case 'deposit': return bq?['daily','deposit']:['deposit'];
    case 'ad': return (bq?['daily']:[]).concat(['media']);
    case 'review': return ['dinii'];
    case 'reservation': return ['rsv'];
    default: return [];
  }
}
function gasLoaderForKey_(key){
  const bq=S.useBqDaily;
  const part=(keys)=>()=>fetchData(true,{ only:keys, partial:true });
  const m={
    daily:()=>fetchDailyBQ(), pl:()=>fetchPlBQ(), spot:()=>fetchSpotBQ(), loan:()=>fetchLoanBQ(),
    deposit: bq?()=>fetchDepositBQ():part(['deposit']),
    media: bq?(()=>D.kdMediaOk_?(D.kdDeliveryOk_?Promise.resolve():fetchDeliveryMedia_()):fetchMediaBQ()):(async()=>{ await fetchData(true,{ only:['media'], partial:true }); D.mediaPending=false; if(!targetModalOpen_()) render(); await fetchDeliveryMedia_(); }),
    dinii: part(['dinii']), rsv: part(['予約']), cov: part(['明細カバレッジ'])
  };
  return m[key]||null;
}
// タブに必要なデータのうち、まだ読んでいないものだけを1本ずつ直列で読む。force=trueなら読み込み済みも読み直す。
async function ensureTabData_(tab, force, myRun, filter, prio){
  const loaded=D.gasLoaded_||(D.gasLoaded_={});
  const keys=gasKeysForTab_(tab).filter(k=>!filter||filter(k));
  for(const k of keys){
    if(!force&&(k==='daily'||k==='deposit')&&D.kdFullP_){ try{ await D.kdFullP_; }catch(e){} }   // F1-b/c: kdで取れたらGASは呼ばない
    if(!force&&loaded[k]) continue;
    const fn=gasLoaderForKey_(k); if(!fn) continue;
    if(k==='media'){ D.mediaPending=true; }
    await gasRun_(async()=>{
      if(loaded[k]&&!force) return;                                          // 先に別の呼び出しで読み込み済みなら省略
      if(S.gasSessionLost||!S.auth||!S.auth.token) return;                   // 裏のGASセッション復旧待ち：呼ばない
      if(myRun!=null&&myRun!==prefetchRun) return;                           // 新しい読み込みが始まったら中断
      try{ await fn(); loaded[k]=true; (D.gasLoadedAt_||(D.gasLoadedAt_={}))[k]=Date.now(); }catch(e){}
    }, prio);
  }
  if(!filter&&!keys.includes('media')) D.mediaPending=false;
}
// Supabase(kd_sync_status_v)を直読みして「データ鮮度」を作る（GAS dataFreshnessと同じ形）。失敗時はnull。
async function freshnessFromSupabase_(){
  try{
    const r=await fetch(SSO_SUPA_URL+'/rest/v1/kd_sync_status_v?select=*',{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+SSO_SUPA_KEY } });
    if(!r.ok) return null;
    const rows=await r.json();
    if(!Array.isArray(rows)) return null;
    const byJob={}; rows.forEach(x=>{ byJob[x.job]=x; });
    const main=byJob['kd_dashboard_daily_summary']||rows[0]||null;
    return { ok:true, source:'kd_sync_status_v', syncedAt:main?main.finished_at:null, syncedOk:main?(main.status==='success'):null,
      jobs:rows.map(x=>({ job:x.job, finishedAt:x.finished_at, status:x.status, rows:x.rows, error:x.error||null })) };
  }catch(e){ return null; }
}

// F1-b/c（2026-10-05・レーンP回答書 回答_レーンP_経営D_F2用kd追加）: 日次(現金・人件費内訳つき)・入金日次・月初繰越を
// keiei-api-dashboard-summary(kind:'daily'|'deposit_daily'|'deposit_carry')から読み、GASを待たずに確定データとして使う。
// 失敗時は何も変えない（＝従来どおりGAS bqDailyStoreが読まれる）。成功すると D.daily=確定(kd)・gasLoaded_.daily=true で
// GASの日次読みを省略する。旧経路へは localStorage.kd_full=0 で即戻せる。
const KD_FULL_ = (()=>{ try{ return localStorage.getItem('kd_full')!=='0'; }catch(e){ return true; } })();
// dashboard-summary の同時の数を絞る（遅いDBに14本を同時に出さない・読み直し軽量化）。待ちは先着順。止まった1本が席を取り続けないよう、1本ごとに120秒で打ち切る。
const DASH_CONC_=5; let dashActive_=0; const dashWaiters_=[];
async function dashSlot_(fn){
  if(dashActive_>=DASH_CONC_) await new Promise(r=>dashWaiters_.push(r));   // 席は空いた瞬間に待っている本へ直接渡される（数は増えない）
  else dashActive_++;
  try{ return await fn(); } finally{ const n=dashWaiters_.shift(); if(n) n(); else dashActive_--; }
}
// 席を取ってから時計を始める(待ち時間で打ち切りにしない)。席を取った後にもう一度ログイン切れを確認し、401は1回だけトークンを取り直して試す。
// 戻り値 { res, d, ms(席待ちを除く所要), errType, skipped }
async function dashCall_(makeBody, jwt0, timeoutMs){
  return dashSlot_(async()=>{
    if(authStopped_()) return { res:{ ok:false, status:401 }, d:null, ms:0, errType:'', skipped:true };
    let jwt=jwt0, retried=false;
    for(;;){
      const ctl=(typeof AbortController!=='undefined')?new AbortController():null; const tm=ctl?setTimeout(()=>ctl.abort(),timeoutMs):null; const t0=nowMs_();
      try{
        const res=await fetch(DASH_SUMMARY_API_URL,{ method:'POST', headers:{ 'Content-Type':'application/json', apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt }, body:JSON.stringify(makeBody()), signal:ctl?ctl.signal:undefined });
        const d=await res.json().catch(()=>null);
        if(res.status===401&&!retried){ retried=true; const j2=await portalAccessToken(true, jwt).catch(()=>null); if(j2){ jwt=j2; continue; } }   // 一時的な確認失敗かもしれないので、1回だけ強制で取り直してやり直す
        if(res.status===401) onAuth401_();
        return { res, d, ms:nowMs_()-t0, errType:'' };
      }catch(fe){ return { res:{ ok:false, status:0 }, d:null, ms:nowMs_()-t0, errType:(fe&&(fe.name==='AbortError'||fe.code===20))?'timeout':'network' }; }
      finally{ if(tm) clearTimeout(tm); }
    }
  });
}
// 401（ログイン切れ）を受けたら、5分間は重い読み込みを止め、画面に案内を出す。再ログイン・「↻更新」・次の確認(5分後)で戻る。
function authStopped_(){ return Date.now()<(D.authStopUntil_||0); }
function onAuth401_(){ D.authStopUntil_=Date.now()+5*60000; D.authLost_=true; const el=document.querySelector('.sync-info'); if(el) el.innerHTML=connBadge(); }
function clearAuthStop_(){ D.authStopUntil_=0; D.authLost_=false; }
async function dashSummaryPaged_(kind, months, extra){
  D.dashEmptyWhy_='';
  if(authStopped_()){ D.dashEmptyWhy_='http_401'; return null; }   // ログイン切れの間は呼ばない
  const jwt=await portalAccessToken().catch(()=>null); if(!jwt){ D.dashEmptyWhy_='no_jwt'; return null; }
  const rows=[]; let offset=0, guard=0;
  while(guard++<8){
    const got=await dashCall_(()=>Object.assign({ kinds:[kind], limit:5000, offset }, months?{months}:{}, extra||{}), jwt, 120000);
    if(got.skipped){ D.dashEmptyWhy_='http_401'; return null; }
    const res=got.res, d=got.d;
    if(!res.ok||!d||!d.ok){ D.dashEmptyWhy_=res.status===401?'http_401':res.status===403?'http_403':res.status>=500?'http_5xx':(!res.ok?'http_'+res.status:'not_ok'); return null; }
    const part=(d.results&&d.results[kind])||d;
    rows.push(...(part.rows||[]));
    if(D.authLost_) clearAuthStop_();   // 通ったので、ログイン切れの印は外す
    if(!part.hasMore) break;
    offset=part.nextOffset!=null?part.nextOffset:rows.length;
  }
  return rows;
}

// F1-b/c（2026-10-05・レーンP回答 kind:'pl_entries'|'spot'|'loan'|'media_daily'）: PL(行レベル)・スポット人件費・借入返済・媒体日次をkd直読みで組み立てる。
// 取得できたものだけ gasLoaded_ を立て、GASの該当読込を省く。失敗時は何もしない（従来どおりGASが読む）。旧経路へ: localStorage.kd_entries=0。
const KD_ENTRIES_=(()=>{ try{ return localStorage.getItem('kd_entries')!=='0'; }catch(e){ return true; } })();


// 広告・目標のkd直読みは「突合OK」まで既定OFF（2026-10-07 突合で 目標月次の率が0・看板別/芝の差を確認）。
// 突合OK後に既定ONにする。個別に試す時: localStorage.kd_ad=1 / kd_target=1
const KD_AD_=(()=>{ try{ return localStorage.getItem('kd_ad')!=='0'; }catch(e){ return true; } })();   // 広告: 2026-10-07 突合で全項目差0 → 既定ON（localStorage.kd_ad=0で旧経路）
const KD_TARGET_=(()=>{ try{ return localStorage.getItem('kd_target')!=='0'; }catch(e){ return true; } })();   // 目標: 2026-10-07 突合で全項目差0 → 既定ON（localStorage.kd_target=0で旧経路）
function kdBuildAd_(rows, nm){
  const adR=[], fxR=[], ex=new Set();
  rows.forEach(r=>{
    const st=String(r.brand_name||'').trim()||nm(r); const ym=String(r.year_month||''); if(!st||!/^\d{4}-\d{2}$/.test(ym)) return;   // 2枚看板は看板名(brand_name)で持つ（親店舗の下に別行で出す既存仕様）
    const t=parseYm(ym); if(!t) return;
    const media=String(r.media_name||'').trim();
    if(r.ad_cost!=null&&Number(r.ad_cost)) adR.push({ store:st, t, media, cost:Number(r.ad_cost) });
    const access=Number(r.access_count||0), grp=Number(r.net_groups||0), ppl=Number(r.net_people||0), tel=Number(r.tel_count||0);
    const tGrp=Number(r.total_groups||0), tPpl=Number(r.total_people||0), tSales=Number(r.total_sales||0), fee=Number(r.acquisition_fee||0);
    if(access||grp||ppl||tel||tGrp||tPpl||tSales||fee) fxR.push({ store:st, t, media, access, grp, ppl, tel, telCnt:0, telPpl:0, tGrp, tPpl, tSales, fee });
    if(r.pl_excluded) ex.add(nm(r)+'|'+ym);
  });
  return { ad:adR, fx:fxR, ex };
}
function kdBuildTarget_(tm, td, nm){
  const m=tm.map(r=>{ const st=nm(r); const t=parseYm(String(r.year_month||'')); return (st&&t)?{ store:st, t, pa:Number(r.pa_rate||0), emp:Number(r.emp_rate||0), cost:Number(r.cost_rate||0), dinii:Number(r.dinii_target||0), review:Number(r.review_target||0) }:null; }).filter(Boolean);
  const d=td.map(r=>{ const st=nm(r); const t=parseDateStr(String(r.biz_date||'').slice(0,10)); return (st&&t&&r.sales_target!=null)?{ store:st, t, goal:Number(r.sales_target||0) }:null; }).filter(Boolean);
  return { m, d };
}
// F1-b/c 広告・目標（2026-10-06）: kdで読んだ広告・目標を、後から届くGASのフル受信（reset）で消さないための退避/復元。
// kdで読めた分だけ(D.kdAdOk_/D.kdTargetOk_)対象。GASがそのシートを実際に返してきた時はGASの値を優先する。
function kdSnapshotAdTarget_(){
  const k={};
  if(D.kdAdOk_){ k.ad={ ad:D.ad, adfx:D.adfx, adSrc:D.adSrc, ex:D.adPlExclude }; }
  if(D.kdTargetOk_){ k.tg={ targets:D.targets, targetsM:D.targetsM }; }
  k.en={}; if(D.kdPlOk_) k.en.pl=D.pl; if(D.kdSpotOk_) k.en.spot=D.spot; if(D.kdLoanOk_) k.en.loan=D.loanPrincipal;   // フル受信のリセット(D.pl=[]等)で消えないように
  return k;
}
function kdRestoreAdTarget_(k, sheets){
  const has=(n)=>Object.prototype.hasOwnProperty.call(sheets||{},n);
  if(k.ad){
    if(!has('広告')&&!has('ad')){ D.ad=k.ad.ad; D.adSrc=k.ad.adSrc; }
    if(!has('広告効果')) D.adfx=k.ad.adfx;
    if(!has('広告除外設定')) D.adPlExclude=k.ad.ex;
  }
  if(k.en){ if('pl' in k.en) D.pl=k.en.pl; if('spot' in k.en) D.spot=k.en.spot; if('loan' in k.en) D.loanPrincipal=k.en.loan; }
  if(k.tg){
    if(!has('目標')) D.targets=k.tg.targets;
    if(!has('目標月次')) D.targetsM=k.tg.targetsM;
  }
}
// 画面で入力した直後は、kd側の反映待ち（広告=約1時間／目標=日次）の間だけGAS経路を使う（再読込で古い値に戻らないように）
function kdEditMark_(kind){ try{ localStorage.setItem('kd_edit_'+kind, String(Date.now())); }catch(e){} }
function kdEditFresh_(kind, ms){ if(kind==='target'||kind==='ad') return false;   // 目標はSupabaseが正本になったので、シート側へ切り替えない（2026-12-13）
  try{ const t=Number(localStorage.getItem('kd_edit_'+kind)||0); return t>0&&Date.now()-t<ms; }catch(e){ return false; } }
async function fetchKdEntries_(){
  if(!KD_ENTRIES_||!authed_()||!BOOT_GASLESS_) return;
  const loaded=(D.gasLoaded_||(D.gasLoaded_={})); const at=(D.gasLoadedAt_||(D.gasLoadedAt_={})); const nm=(r)=>String(r.store_name||storeNameById_(r.store_id)||'').trim();
  const mark=(k)=>{ loaded[k]=true; at[k]=Date.now(); };
  const t0=nowMs_();
  const job=async(kind,months,extra,build)=>{
    try{
      const rows=await dashSummaryPaged_(kind,months,extra); if(!rows) return false;
      await build(rows); logApiPerf_('kd_entries:'+kind, nowMs_()-t0, true, ''); return true;
    }catch(e){ logApiPerf_('kd_entries:'+kind, nowMs_()-t0, false, 'exception'); return false; }
  };
  const ymSlash=(v)=>String(v||'').replace('-','/');
  await Promise.all([
    job('pl_entries',0,{ from:'2023-01', to:'2029-12' },(rows)=>{
      const sh=[['年月','店舗名','勘定科目','区分','金額','メモ','補助科目']].concat(rows.map(r=>[ymSlash(r.year_month), nm(r), r.item, r.category, Number(r.amount||0), r.memo||'', r.sub_item||'']));
      kdIngest_(()=>ingestSheets({ PL:sh }, true)); D.kdPlOk_=true; D.plBqErr=''; D.bqFallback.PL=false; D.plBqLoading=false; mark('pl'); }),
    job('spot',36,null,(rows)=>{
      const sh=[['日付','店舗名','区分','金額','人数','メモ','入力者','入力日時','ID']].concat(rows.map(r=>[String(r.work_date||'').slice(0,10), nm(r), r.kind||'', Number(r.amount||0), r.headcount==null?'':Number(r.headcount), r.memo||'', r.entered_by||'', r.entered_at||'', r.spot_id||'']));
      kdIngest_(()=>ingestSheets({ 'スポット人件費':sh }, true)); D.kdSpotOk_=true; D.spotBqErr=''; D.bqFallback['スポット人件費']=false; D.spotBqLoading=false; mark('spot'); }),
    job('loan',0,{ from:'2023-01', to:'2029-12' },(rows)=>{
      const sh=[['年月','店舗','法人','元金額','メモ']].concat(rows.map(r=>[r.year_month, nm(r), r.corp_name||'', Number(r.principal||0), r.memo||'']));
      kdIngest_(()=>ingestSheets({ '借入返済元金':sh }, true)); D.kdLoanOk_=true; D.loanBqErr=''; D.bqFallback['借入返済元金']=false; D.loanBqLoading=false; mark('loan'); }),
    ...((!KD_AD_||kdEditFresh_('ad',90*60000))?[]:[
      job('ad',36,null,(rows)=>{
        const b=kdBuildAd_(rows,nm);
        D.ad=b.ad; D.adSrc='kd'; D.adfx=b.fx; D.adPlExclude=b.ex; D.diag['広告']='OK kd '+b.ad.length+'件'; D.diag['広告効果']='OK kd '+b.fx.length+'件';
        D.kdAdOk_=true; mark('ad'); })
    ]),
    ...((!KD_TARGET_||kdEditFresh_('target',26*3600000))?[]:[
      (async()=>{
        const jst=(k)=>{ const n=new Date(Date.now()+9*3600000); const d=new Date(Date.UTC(n.getUTCFullYear(),n.getUTCMonth()+k,1)); return d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0'); };
        const rng={ from:jst(-26), to:jst(12) };
        try{
          const [tm,td]=await Promise.all([ dashSummaryPaged_('target',0,rng), dashSummaryPaged_('target_daily',0,rng) ]);
          if(!tm||!td) return false;
          const b=kdBuildTarget_(tm,td,nm); D.targetsM=b.m; D.targets=b.d;
          D.diag['目標']='OK kd '+D.targets.length+'件'; D.diag['目標月次']='OK kd '+D.targetsM.length+'件';
          D.kdTargetOk_=true; mark('target'); logApiPerf_('kd_entries:target', nowMs_()-t0, true, ''); return true;
        }catch(e){ logApiPerf_('kd_entries:target', nowMs_()-t0, false, 'exception'); return false; }
      })()
    ]),
    job('media_daily',24,null,async (rows)=>{
      const sh=[['店舗名','営業日','媒体名','客数','客組数','純売上']].concat(rows.map(r=>[nm(r), String(r.biz_date||'').slice(0,10).replace(/-/g,'/'), r.media_raw||r.media_name||'', Number(r.guests||0), Number(r.parties||0), Number(r.net_sales||0)]));
      ingestSheets({ media:sh }, true); D.bqFallback.media=false; D.mediaMonthsLoaded=24; D.mediaPending=false; D.kdMediaOk_=true;
      // デリバリー(ロケットナウ等)の日次もkdから（GAS bqGetDeliveryを待たない）。媒体本体の取込の後に追記する（ingestMediaが丸ごと上書きするため順序が大事）
      try{
        const dv=await dashSummaryPaged_('delivery_daily',24);
        if(!dv) D.diag['delivery']='kd取得に失敗';
        if(dv){
          const dsh=[['店舗名','営業日','媒体名','客数','客組数','純売上']].concat(dv.map(r=>[storeNameById_(r.store_id)||'', String(r.biz_date||'').slice(0,10).replace(/-/g,'/'), (DELIVERY_MEDIA_NAMES_.has(String(r.channel||'').trim())?String(r.channel).trim():'ロケットナウ'), Number(r.orders||0), Number(r.orders||0), Number(r.net_sales||0)]).filter(x=>x[0]));
          if(dsh.length>1){ ingestDeliveryMedia(dsh); } D.kdDeliveryOk_=true; mark('delivery');
        }
      }catch(e){ D.diag['delivery']='kd例外: '+(e&&e.message||e); } })
  ]);
  if(!targetModalOpen_()) render();
}
async function fetchKdFull_(){
  if(!KD_FULL_||!authed_()||!BOOT_GASLESS_) return false;
  const t0=nowMs_();
  try{
    const mw=monthsWindow();
    const months=mw===0?36:Math.min(36,bqMonthsForDaily_()||36);
    const [daily,depDaily,carry]=await Promise.all([ dashSummaryPaged_('daily',months), dashSummaryPaged_('deposit_daily',months), dashSummaryPaged_('deposit_carry',36) ]);
    if(!daily||!daily.length){ logApiPerf_('kd_full:daily', nowMs_()-t0, false, daily?'zero_rows':(D.dashEmptyWhy_||'empty')); return false; }   // 空の理由を分けて記録（本当に0行／鍵なし／権限／サーバー）
    const recs=[]; let max=0;
    daily.forEach(r=>{
      const st=storeNameById_(r.store_id); const t=parseDateStr(r.date); if(!st||!t) return;
      recs.push({ store:st, t, sales:Number(r.net_sales||0), guests:Number(r.guests_total||0), pa:Number(r.parttime_labor_cost||0), emp:Number(r.fulltime_labor_cost||0),
        labor:Number(r.labor_cost_total||0), cost:Number(r.cogs||0), cash:Number(r.cash||0), groups:(r.parties_total==null?null:Number(r.parties_total)),
        empBase:Number(r.employee_salary_bonus||0), welfare:Number(r.statutory_welfare||0), commute:Number(r.commute_allowance||0) });
      if(t>max) max=t;
    });
    if(!recs.length) return false;
    D.daily=recs; D.maxDate=new Date(max); D.hasLaborSplit=true; D.diag.daily='OK kd '+recs.length+'件';
    D.dailyReal_=true; D.dailyProvisional=false; D.dailyBqLoading=false; D.dailyBqErr=''; D.dailySrc_='kd';
    const jstYest=(()=>{ const n=new Date(Date.now()+9*3600000); return new Date(n.getUTCFullYear(),n.getUTCMonth(),n.getUTCDate()-1).getTime(); })();
    D.refDate=new Date(Math.min(max,jstYest));
    if(depDaily){
      D.deposit=depDaily.map(r=>{ const st=storeNameById_(r.store_id); const t=parseDateStr(r.date); return (st&&t)?{ store:st, t, amount:Number(r.deposit_amount||0) }:null; }).filter(x=>x&&x.amount);
      D.diag.deposit='OK kd '+D.deposit.length+'件'; D.depositSrc_='kd'; D.depositBqErr=''; D.depositBqLoading=false;
      (D.gasLoaded_||(D.gasLoaded_={})).deposit=true;
    }
    if(carry){
      D.kdCarry_={};
      carry.forEach(r=>{ const st=storeNameById_(r.store_id); if(!st) return; (D.kdCarry_[r.year_month]||(D.kdCarry_[r.year_month]=[])).push([st, Number(r.cash_before||0), Number(r.deposit_before||0)]); });
    }
    D.kdFullOk_=true; (D.gasLoaded_||(D.gasLoaded_={})).daily=true;
    logApiPerf_('kd_full:daily', nowMs_()-t0, true, '');
    fetchKdEntries_();   // PL行・スポット・借入・媒体日次もkdから（失敗時はGAS経路のまま）
    if(S.useBqDaily) S.connState='live';
    if(!targetModalOpen_()) render();
    return true;
  }catch(e){ logApiPerf_('kd_full:daily', nowMs_()-t0, false, 'exception'); return false; }
}
// 全データの読み込みが動いている間の印。ログイン直後の最初の読み込みの途中で、タブの切り替え・定期の確認が重ねて全部読み直すのを防ぐ（読み直し軽量化）
const fdfRuns_=new Set(); const FDF_STALE_MS_=300000;
async function fetchDataFast(opts){ const run={ t:Date.now() }; fdfRuns_.add(run); try{ return await fetchDataFastBody_(opts); } finally{ fdfRuns_.delete(run); } }
// 全データ読み込みが動いているか。5分を過ぎても終わらない読み込み(止まった通信)は無視する＝定期の確認が永久に止まらない
function fdfBusy_(){ const now=Date.now(); for(const r of fdfRuns_){ if(now-r.t<FDF_STALE_MS_) return true; } return false; }
async function fetchDataFastBody_(opts){
  if(!BOOT_GASLESS_) return fetchDataFastLegacy_();
  const gasOnly=!!(opts&&opts.gasOnly);   // F1-a: 二段目（GAS確定後）はSupabase直読み・初回描画をやり直さずGAS側だけ読む
  const myRun=++prefetchRun;
  const refresh=!!(opts&&opts.refresh);   // 2026-12-17 TK-192: 2回目以降の読み直し。前の数字を残す
  if(!refresh) D.mediaPending=true;
  if(!gasOnly&&!refresh){ D.media=[]; D.mediaMonthsLoaded=0; }
  {  // 直近2分以内に読み込み済みのGAS分は、連続した再起動(タブ切替・再表示等)で読み直さない（手動更新は全て読み直す）
    const prev=D.gasLoaded_||{}, at=D.gasLoadedAt_||{}, now0=Date.now(); D.gasLoaded_={};
    if(!(opts&&(opts.force||opts.refresh))) Object.keys(prev).forEach(k=>{ if(prev[k]&&now0-(at[k]||0)<120000) D.gasLoaded_[k]=true; });
  }
  if(D.kdFullOk_){ D.gasLoaded_.daily=true; if(D.diag.deposit&&D.diag.deposit.indexOf('kd')>=0) D.gasLoaded_.deposit=true; }
  // 1) 初回描画（GAS 0本）。ここまでの間にGASを呼ばない。
  if(!gasOnly&&!refresh&&!targetModalOpen_()) render();
  // 2) Supabase直読み（GASではない）。完了しだい描画。
  const homeP_=gasOnly?null:fetchHomeApi_();
  if(!gasOnly) D.kdFullP_=homeP_.then(()=>fetchKdFull_());
  if(!gasOnly) homeP_.then(()=>{ loadStoreAliases_(); loadUnlinkedDelivery_(); });   // 店舗名の別名表（GASフォールバック時の表記ゆれ吸収）
  if(!gasOnly) homeP_.then(()=>{
    const curYm_=ymdStr(Date.now()).slice(0,7);
    fetchDashboardSummaryApi_('media', curYm_).then(d=>{ if(d){ D.mediaSummaryFast=d.rows; if(!targetModalOpen_()) render(); } });
    fetchDashboardSummaryApi_('deposit', curYm_).then(d=>{ if(d){ D.depositSummaryFast=d.rows; D.depositSummaryFastYm=curYm_; if(!targetModalOpen_()) render(); } });
    fetchDashboardSummaryApi_('pl', curYm_).then(d=>{ if(d){ D.plSummaryFast=d.rows; D.plSummaryFastYm=curYm_; if(!targetModalOpen_()) render(); } });
    fetchAnalysisKd_();
    fetchPlKd_();
    fetchReqPending_();   // 申請の承認待ち件数（未読バッジ）
  });
  // 鮮度表示はSupabase直読み（失敗した時だけ、あとでGAS版を直列の最後に呼ぶ）
  let freshOk=gasOnly&&!!D.freshness;
  if(!gasOnly) freshnessFromSupabase_().then(f=>{ if(f){ D.freshness=f; D.freshnessAt=Date.now(); freshOk=true; const el=document.querySelector('.sync-info'); if(el) el.innerHTML=connBadge(); } });
  // 3) GASは1本ずつ直列：action:data → 開いているタブに必要な分 → 鮮度(必要時のみ)→版チェック
  // 実測(2026-10-03 ⏱計測): action:dataの中の「明細時間帯/商品/店舗/カバレッジ」（dinii.ordersの全件集計4本）が
  // 約30秒かかり、後ろに並んだ日次データまで待たされていた。画面で使うのは明細カバレッジ(明細分析タブの参考表)だけなので、
  // 起動時は取らない（明細分析タブを開いた時にensureTabData_('detail')が読む）。
  const bqAgg=['明細時間帯','明細商品','明細店舗','明細カバレッジ'];
  const excl=(S.useBqDaily ? HEAVY_KEYS.concat(['daily','PL','スポット人件費','借入返済元金']) : HEAVY_KEYS).concat(bqAgg);
  await new Promise(r=>setTimeout(r,0));   // 初回描画を先に画面へ出す
  // ①開いているタブの「数字に必須」なデータ（日次・スポット・PL・入金・借入）を最優先 ②その他のシート(action:data) ③残り(媒体・口コミ等)
  const must=k=>(k==='daily'||k==='spot'||k==='pl'||k==='deposit'||k==='loan');
  await ensureTabData_(S.tab, false, myRun, must);
  // PLタブは開く人が多く待たされやすいので、重い action:data(約20秒)より先にPL用(pl・loan)を読んでおく
  if(S.tab!=='pl'&&myTabs().includes('pl')) await ensureTabData_('pl', false, myRun, k=>k==='pl'||k==='loan'||k==='spot');
  await gasRun_(async()=>{ if(myRun!==prefetchRun||!S.auth||!S.auth.token) return; if(!(opts&&(opts.force||opts.refresh))&&Date.now()-(D.dataAt_||0)<120000) return; const ex2=excl.slice(); if(kdOwnsDaily_()) ex2.push('daily'); if(kdOwnsDeposit_()) ex2.push('deposit'); if(D.kdPlOk_) ex2.push('PL'); if(D.kdSpotOk_) ex2.push('スポット人件費'); if(D.kdLoanOk_) ex2.push('借入返済元金'); if(D.kdAdOk_) ex2.push('広告','広告効果','広告除外設定'); if(D.kdTargetOk_) ex2.push('目標','目標月次'); await fetchData(true,{ exclude:ex2 }); D.dataAt_=Date.now(); });
  await ensureTabData_(S.tab, false, myRun, k=>!must(k));
  if(myRun!==prefetchRun) return;
  if(!freshOk) await gasRun_(async()=>{ if(!S.gasSessionLost&&myRun===prefetchRun) await fetchFreshness(); });
  await gasRun_(async()=>{ if(S.gasSessionLost||myRun!==prefetchRun||!S.auth||!S.auth.token) return; await fetchCtPendingCount_(); });   // 承認待ちバッジ（管理者のみ・初回描画後の直列の最後）
  await gasRun_(async()=>{ if(S.gasSessionLost||myRun!==prefetchRun||!S.auth||!S.auth.token) return; const v=await fetchVersion(); if(v!==null) S.dataVersion=v; });
  if(myRun===prefetchRun&&!targetModalOpen_()) render();
}
// 2026-09-02追加（担当D調査・ユーザー報告「目標管理で入力途中に画面が更新され入力が消える」）:
// 目標管理タブはBQゲート対象タブのため、タブを開いた直後にfetchXxxBQ系が裏で走っている。
// その完了と「✎目標を入力」モーダルでの入力開始が重なると、無条件のrender()でモーダルのDOMごと
// 作り直され入力中の値が消えていた。広告管理のadInputモーダル（App.saveAdFee等）が使っている
// 「該当モーダル表示中はrenderを抑制」パターンを、目標管理の2種類のモーダル(target/targetDay)にも適用する。
// 2026-09-23追加: 「仕入れ移動」モーダルもフォーム入力中に裏で定期ポーリング(startPolling)の
// render()が走ると入力が消えてしまう（ユーザー報告）ため、目標モーダルと同じガード対象に加えた。
// 2026-10-05: 入力系のモーダルはすべて対象にする（スポット人件費・仕入れ移動の管理・経費入力など、裏の更新(render)で入力途中の値が
// 消えるというユーザー報告が続いたため。モーダルを開いている間は、データ到着による再描画を一律に止め、閉じた時に最新になる）。
function targetModalOpen_(){ return !!S.modal; }
// 推移分析のデータ元をBigQuery(fact_daily_store)に切り替えているときに呼ぶ。
// GAS側のbqDailyStoreは既存action:'data'と同じ形({sheets:{daily:[...]}})で返すので、
// 既存のingestSheets()/ingestDaily()をそのまま使い回せる（2026-08-22追加）。
async function fetchDailyBQ(preD){
  if(!S.auth||!S.auth.token) return;
  D.dailyBqLoading=true; if(!targetModalOpen_()) render();
  try{
    // 2026-09-14: 既定のAPI_TIMEOUT_MS(3分)のままだと、詰まったときに画面が3分間ずっと
    // 「読み込み中」に見えてしまう（ユーザー報告「遅すぎて全然開けない」）。45秒で見切りを付けて
    // シート経路へ自動フォールバックするほうが実用的なため、このBQ経路だけ短いタイムアウトにする。
    const d=preD||await api({ action:'bqDailyStore', token:S.auth.token, months:bqMonthsForDaily_() }, 45000);
    if(d&&d.ok&&d.sheets){ ingestSheets(d.sheets, true); D.dailyBqErr=''; D.bqFallback.daily=false; }
    else{ D.dailyBqErr=(d&&d.error)||'取得に失敗しました'; await bqFallbackToSheet_('daily'); }
  }catch(e){ D.dailyBqErr=String(e&&e.message||e); await bqFallbackToSheet_('daily'); }
  D.dailyBqLoading=false;
  // BQモードではdailyがフェーズ1で除外され(fetchDataFast参照)、その時点のconnState判定は
  // D.diag.dailyがまだ空のため必ず'livewarn'になってしまう。ここで初めてdailyが届くので、
  // 判定をやり直す（2026-08-22の初回実装の抜け漏れ・同日中に発見し修正）。
  if(S.useBqDaily) S.connState=(!D.dailyBqErr && D.diag.daily && D.diag.daily.indexOf('OK')===0)?'live':'livewarn';
  if(!targetModalOpen_()) render();
}
// PLタブ用: DB_PLのBQミラーを読む（2026-08-22追加。fetchDailyBQと同じ考え方）
async function fetchPlBQ(preD){
  if(!S.auth||!S.auth.token) return;
  D.plBqLoading=true; if(!targetModalOpen_()) render();
  try{
    const d=preD||await api({ action:'bqGetPL', token:S.auth.token }, 25000);
    if(d&&d.ok&&d.sheets){ ingestSheets(d.sheets, true); D.plBqErr=''; D.bqFallback.PL=false; }
    else{ D.plBqErr=(d&&d.error)||'取得に失敗しました'; await bqFallbackToSheet_('PL'); }
  }catch(e){ D.plBqErr=String(e&&e.message||e); await bqFallbackToSheet_('PL'); }
  D.plBqLoading=false; if(!targetModalOpen_()) render();
}
// スポット人件費タブ用: DB_スポット人件費のBQミラーを読む（2026-08-23追加。fetchPlBQと同じ考え方）
async function fetchSpotBQ(preD){
  if(!S.auth||!S.auth.token) return;
  D.spotBqLoading=true; if(!targetModalOpen_()) render();
  try{
    const d=preD||await api({ action:'bqGetSpot', token:S.auth.token }, 25000);
    if(d&&d.ok&&d.sheets){ ingestSheets(d.sheets, true); D.spotBqErr=''; D.bqFallback['スポット人件費']=false; }
    else{ D.spotBqErr=(d&&d.error)||'取得に失敗しました'; await bqFallbackToSheet_('スポット人件費'); }
  }catch(e){ D.spotBqErr=String(e&&e.message||e); await bqFallbackToSheet_('スポット人件費'); }
  D.spotBqLoading=false; if(!targetModalOpen_()) render();
}
// 借入返済元金タブ用: DB_借入返済元金のBQミラーを読む（A-5・2026-08-26追加。fetchSpotBQと同じ考え方）
async function fetchLoanBQ(preD){
  if(!S.auth||!S.auth.token) return;
  D.loanBqLoading=true; if(!targetModalOpen_()) render();
  try{
    const d=preD||await api({ action:'bqGetLoanPrincipal', token:S.auth.token }, 25000);
    if(d&&d.ok&&d.sheets){ ingestSheets(d.sheets, true); D.loanBqErr=''; D.bqFallback['借入返済元金']=false; }
    else{ D.loanBqErr=(d&&d.error)||'取得に失敗しました'; await bqFallbackToSheet_('借入返済元金'); }
  }catch(e){ D.loanBqErr=String(e&&e.message||e); await bqFallbackToSheet_('借入返済元金'); }
  D.loanBqLoading=false; if(!targetModalOpen_()) render();
}
// 入金管理タブ用: 入金DBのBQミラーを読む（2026-08-22追加。fetchPlBQと同じ考え方。
// 繰越〔開始残高〕は別途fetchDepCarryがサーバー全期間計算で常に取得するため、ここでは影響しない）
async function fetchDepositBQ(preD){
  if(!S.auth||!S.auth.token) return;
  D.depositBqLoading=true; if(!targetModalOpen_()) render();
  try{
    const d=preD||await api({ action:'bqGetDeposit', token:S.auth.token }, 25000);
    if(d&&d.ok&&d.sheets){ ingestSheets(d.sheets, true); D.depositBqErr=''; D.bqFallback.deposit=false; }
    else{ D.depositBqErr=(d&&d.error)||'取得に失敗しました'; await bqFallbackToSheet_('deposit'); }
  }catch(e){ D.depositBqErr=String(e&&e.message||e); await bqFallbackToSheet_('deposit'); }
  D.depositBqLoading=false; if(!targetModalOpen_()) render();
}
// 媒体別日次用: 媒体別DBのBQミラーを読む（2026-08-23追加。fetchDepositBQと同じ考え方）。
// D.mediaPendingはここでクリアする（ログイン処理のDATA_WAITがこのフラグを見ているため、
// 成功・失敗どちらでも必ずfalseにして固まらないようにする＝他のfetchXxxBQ()と同じ設計）。
// 2026-09-19追加（ユーザー報告「推移分析の年初来×月別ですべての月が0になる」の媒体別版）:
// 既定の3ヶ月固定では、推移分析タブで「年初来」「期間指定」を選んだときに3ヶ月より前の月が
// 一切取得されておらず、画面側は0として表示していた（bqMonthsForDaily_と同じ原因のクラス）。
// 媒体別日次は件数が非常に多い（実測21,000件超／5ヶ月）ため、既定の3ヶ月は維持しつつ、
// 「年初来」「期間指定」を選んでいるときだけ、その表示に必要な分だけ広げる。
// 経営ダッシュボード（ホーム）の年月ピッカーが指す月が、今から何ヶ月遡った月かを返す
// （period===dayはpDay、week/monthはpMonth、yearはpYearの年始を見る。periodRange()の
// 対象日算出ロジックと揃えている）。今月・期間指定なし等で遡っていなければ0を返す。
function homeMonthsBack_(){
  const ref=D.refDate||new Date(); const st=S;
  const pI=(s)=>{ const p=String(s).split('-'); return new Date(+p[0],+p[1]-1,(p[2]?+p[2]:1)); };
  let aref=null;
  if(st.period==='day'&&st.pDay) aref=pI(st.pDay);
  else if((st.period==='week'||st.period==='month')&&st.pMonth) aref=pI(st.pMonth+'-01');
  else if(st.period==='year'&&st.pYear) aref=new Date(+st.pYear,0,1);
  if(!aref) return 0;
  return Math.max(0,(ref.getFullYear()-aref.getFullYear())*12+(ref.getMonth()-aref.getMonth()));
}
// 2026-09-30追加（ユーザー報告「経営ダッシュボードの営業区分別売上が3ヶ月より前を選ぶと
// 出ない」）: 従来は推移分析タブ（S.aRange/S.cStart）だけを見ており、ホームダッシュボードの
// 年月ピッカー（S.period/S.pMonth/S.pYear）を一切考慮していなかった。両方を見て、必要な
// 月数の大きい方を返す（D.mediaは両画面で共有しているため）。
function bqMonthsForMedia_(){
  const now=D.refDate||new Date();
  let need=3;   // 既定（直近30/90日・ホームの当月表示）は軽量な3ヶ月のまま
  if(S.aRange==='year') need=Math.max(need,(now.getMonth()+1)+12);   // 年初来の経過月数＋前年比較の12ヶ月
  else if(S.aRange==='custom'){
    const startMs=S.cStart?parseDateStr(S.cStart):0;   // parseDateStr()はDateではなくepoch msを返す点に注意
    if(startMs){
      const start=new Date(startMs);
      const monthsBack=(now.getFullYear()-start.getFullYear())*12+(now.getMonth()-start.getMonth())+1;
      need=Math.max(need,monthsBack+12);   // 期間指定の幅＋前年比較の12ヶ月
    }
  }
  const homeBack=homeMonthsBack_();
  if(homeBack>0) need=Math.max(need,homeBack+1+12);   // 選択月を含む幅＋前年比較の12ヶ月
  return need;
}
async function fetchMediaBQ(preD){
  if(!S.auth||!S.auth.token) return;
  try{
    // alsoPriorYear=1（2026-08-26追加）: 「媒体別 売上」パネルの前年比（mediaTableRows()）が
    // 直近3ヶ月しか無いD.mediaでは常に「前年 ―」になっていた不具合の修正。ちょうど1年前の
    // 同じ3ヶ月分もあわせて取得する（全期間を取るより遥かに軽い）。widenMonths_で既に前年分まで
    // 含めて取得する場合は、二重取得を避けるためalsoPriorYearは付けない。
    const monthsParam=bqMonthsForMedia_();
    const widened=monthsParam>3;
    // 2026-09-19追加: 年初来・期間指定で広い範囲を取得する場合は件数が大きく増えうるため
    // （既定3ヶ月の実測21,000件超から比例すると年初来で数万件規模）、fetchDailyBQと同じく
    // 短いタイムアウトで見切りを付けてシート経路へフォールバックする（画面が長時間固まるのを防ぐ）。
    const d=preD||await api({ action:'bqGetMedia', token:S.auth.token, months:monthsParam, alsoPriorYear:widened?0:1 }, widened?60000:undefined);
    if(d&&d.ok&&d.sheets){ ingestSheets(d.sheets, true); D.bqFallback.media=false; D.mediaMonthsLoaded=monthsParam; }
    else{ await bqFallbackToSheet_('media'); D.mediaMonthsLoaded=Infinity; }   // シート経路は月数で絞らず全件読むため
  }catch(e){ await bqFallbackToSheet_('media'); D.mediaMonthsLoaded=Infinity; }
  D.mediaPending=false; if(!targetModalOpen_()) render();
  await fetchDeliveryMedia_();   // F0: 直列キュー内で次の呼び出しと重ならないよう待つ
}
// 2026-09-23追加（ユーザー報告バグ修正: 推移分析で「年初来」＋「営業区分絞込」を選ぶと6月より前が
// ¥0になる）。原因はfetchMediaBQ()がページ読み込み時（既定=直近30日＝3ヶ月分）にしか呼ばれず、
// その後ユーザーが「年初来」や期間指定・営業区分絞込に切り替えてもApp.set()は状態を書き換えて
// 再描画するだけでD.mediaを再取得していなかったこと（絞込無し＝「全体」はfetchAnalysisKd_が
// 常に全期間を読む別経路のため無関係・影響を受けていなかった）。表示に必要な月数
// （bqMonthsForMedia_()）が既に読み込み済みの月数（D.mediaMonthsLoaded）を超えたときだけ
// 追加取得する。App.set()からaRange/aSeg/cStart/cEnd変更時に呼ぶ。
function ensureMediaMonths_(){
  if(!S.useBqDaily||!S.auth||!S.auth.token) return;   // シートモードは元々全件読み・BQモードのみの問題
  if(bqMonthsForMedia_()<=(D.mediaMonthsLoaded||0)) return;
  D.mediaPending=true; render();
  gasRun_(()=>fetchMediaBQ());
}
// 2026-09-14追加（指示書_デリバリー売上取込_担当別・担当Aやること①②）: デリバリー売上
// （ロケットナウ等・GAS新設bqGetDelivery→stg_delivery_order）をD.mediaへ合流させる。
// 必ず媒体本体のingestion（シート経由／BQ経由いずれか）が完了した"後"に呼ぶこと（先に呼ぶと
// ingestMedia()側の丸ごと上書きで消えてしまうため。呼び出し箇所はfetchDataFast()のフェーズ2
// ループ最後・fetchMediaBQ()末尾の2箇所）。ingestDeliveryMedia自体は「ロケットナウ」行だけを
// 毎回洗い替えるため、この関数を何度呼んでも安全（冪等）。
async function fetchDeliveryMedia_(){
  if(!S.auth||!S.auth.token) return;
  try{
    // 2026-12-21: スプレッドシート付きGAS(bqGetDelivery)をやめ、kd_delivery_daily（Supabase）から読む（上のkd経路と同じ変換）
    const dv=await dashSummaryPaged_('delivery_daily',24);
    if(dv){
      const dsh=[['店舗名','営業日','媒体名','客数','客組数','純売上']].concat(dv.map(r=>[storeNameById_(r.store_id)||'', String(r.biz_date||'').slice(0,10).replace(/-/g,'/'), (DELIVERY_MEDIA_NAMES_.has(String(r.channel||'').trim())?String(r.channel).trim():'ロケットナウ'), Number(r.orders||0), Number(r.orders||0), Number(r.net_sales||0)]).filter(x=>x[0]));
      if(dsh.length>1){ ingestDeliveryMedia(dsh); D.kdDeliveryOk_=true; if(!targetModalOpen_()) render(); }
    }
  }catch(e){ /* 失敗しても既存の媒体別表示は壊さない（デリバリー分が出ないだけ） */ }
}
// BQ取得が失敗した時、自動でシート経路へ切替えて再取得する（実装指示書_ダッシュボード高速化タスク3・
// フォールバック実装。fetchStoreDirectory_のフォールバックと同じ思想）。呼び出し元(fetchXxxBQ)が
// エラー時に呼ぶ。D.bqFallback[key]を立てて、画面に小さく「予備経路（シート）で表示中」と出す。
async function bqFallbackToSheet_(key){
  D.bqFallback[key]=true;
  try{ await fetchData(true, { only:[key], partial:true }); }catch(e){}
  if(!targetModalOpen_()) render();
}
// 上のフォールバックが効いている間、タブの見出し付近に出す小さな注意書き（管理者以外にも見える）。
function bqFallbackNote_(key){
  if(!S.useBqDaily||!D.bqFallback[key]) return '';
  const why={ daily:D.dailyBqErr, PL:D.plBqErr, deposit:D.depositBqErr, media:'', 'スポット人件費':D.spotBqErr, '借入返済元金':D.loanBqErr }[key]||'';
  return `<div class="mut" style="font-size:11px;margin:2px 0 8px;color:#a2803f">⚠️ BigQueryの取得に失敗したため、予備経路（スプレッドシート）で表示中です（社員人件費など一部の数字が不完全になります）${(isAdminRole()&&why)?'<br>理由: '+esc(String(why)).slice(0,160):''}</div>`;
}
// データ鮮度表示（実装指示書_ダッシュボード高速化タスク1・2026-08-23追加）。
// 「数字が古い/処理中/失敗」を画面で判別できるようにする。5分キャッシュ（毎render時には叩かない）。
async function fetchFreshness(preD){
  if(!S.auth||!S.auth.token) return;
  if(!preD && D.freshness && Date.now()-D.freshnessAt<5*60*1000) return;   // 5分以内なら再取得しない
  try{
    const d=preD||await api({ action:'dataFreshness', token:S.auth.token });
    if(d&&d.ok){ D.freshness=d; D.freshnessAt=Date.now(); }
    else{ D.freshness={ ok:false }; D.freshnessAt=Date.now(); }
  }catch(e){ D.freshness={ ok:false }; D.freshnessAt=Date.now(); }
  const el=document.querySelector('.sync-info'); if(el) el.innerHTML=connBadge();
}
// 軽量版：まず署名(version)だけ取り、変化があるときだけフル取得
async function fetchVersion(){
  try{ const v=await api({ action:'version', token:S.auth.token }); if(v&&v.ok) return v.version||''; }catch(e){}
  return null; // 未対応GAS/失敗時は null
}
function touchSyncBadge(){ if(!D.refreshFailAt_&&refreshAllOk_()) D.lastOkAt_=Date.now(); S.lastSync=stampNow(); const el=document.querySelector('.sync-info'); if(el) el.innerHTML=connBadge(); }
// 2026-10-03追加（ユーザー要望「承認依頼が来たか分かりにくいから未読バッジが欲しい」）:
// 「📋現場フォーム管理」ボタンに承認待ち件数のバッジを出す。D.dataVersion（スプレッドシート
// 本体の変更検知）とは別シート（DB_仕入れ移動申請）のため、syncIfChanged()のバージョン一致
// スキップとは無関係に、ポーリングのたびに軽量確認する（社長・本部のみ）。
async function fetchCtPendingCount_(){
  if(!isAdminRole()||!S.auth||!S.auth.token) return;
  try{
    const d=await ctApi_('costTransferPendingList',{});
    if(d.ok){ D.ctPendingCount=d.rows.length; if(!S.modal) render(); }
  }catch(e){ /* 失敗時は直前の値を維持（バッジが誤って消えないように） */ }
}
// 2026-12-17 TK-192: 定期確認・画面に戻ったとき・保存後の合図が重なっても「読み直し」は同時に1つだけ。実行中に来た分は終わった後に1回にまとめる。
// 読み直し中は前の数字を出したまま（空にしない）。小さく「更新中」を出し、失敗したら「◯時◯分の数字」と出す（古い数字を新しく見せない）。
let syncBusy_=false, syncAgain_=false, syncLastStart_=0, syncTimer_=null;
const SYNC_MAX_MS_=180000;
// 失敗が続く間は読み直しの間隔を 60秒→2分→4分→8分 とのばし、成功したら60秒に戻す（遅いときに全部の読み直しを重ねて負担を増やさない・読み直し軽量化）。
// タブに戻ったとき・保存の合図も同じ間隔を守る。人が「↻ 更新」を押したときだけは、すぐ1回読み直す（App.refresh は syncIfChanged を通らない）。
const SYNC_BACKOFF_S_=[60,120,240,480];
let syncFails_=0, syncNextAt_=0;
function syncResult_(ok){
  if(ok){ syncFails_=0; syncNextAt_=0; return; }
  syncFails_++;
  const sec=SYNC_BACKOFF_S_[Math.min(syncFails_,SYNC_BACKOFF_S_.length-1)];
  syncNextAt_=Date.now()+sec*1000*(0.9+Math.random()*0.2);   // ±10%ずらして、全員が同じ秒に重ならないようにする
}
async function syncIfChanged(){
  if(!S.auth||!S.auth.token) return;
  if(fdfBusy_()) return;                      // 別の全データ読み込みが動いている間は重ねない（終わったあとの次の確認で足りる）
  if(document.hidden) return;                 // 裏に隠れているタブは重い読み直しをしない（見える状態に戻ったとき、visibilitychange で1回だけ確認する）
  if(Date.now()<syncNextAt_) return;           // 失敗が続いている間は、のばした間隔が来るまで読み直さない
  if(syncBusy_){ syncAgain_=true; return; }
  const wait=8000-(Date.now()-syncLastStart_);
  if(wait>0){   // 8秒以内の続けざまの合図は捨てず、8秒たったら1回だけ読み直す（保存の合図を取りこぼさない）
    if(!syncTimer_){ syncTimer_=setTimeout(()=>{ syncTimer_=null; syncIfChanged(); }, wait+50); }
    return;
  }
  syncBusy_=true; syncLastStart_=Date.now();
  let capT=null;
  try{
    // 上限の時間(3分)で必ず終わる: 返事が来ないまま止まっても syncBusy_ が下り、次の読み直しが止まらない
    await Promise.race([ syncIfChangedBody_(), new Promise((_,rej)=>{ capT=setTimeout(()=>rej(new Error('sync_timeout')), SYNC_MAX_MS_); }) ]);
  }
  catch(e){ markRefreshFail_(); syncResult_(false); }
  finally{ if(capT) clearTimeout(capT); syncBusy_=false; if(syncAgain_){ syncAgain_=false; setTimeout(syncIfChanged, 2000); } }
}
// 最後に「全部取れた」時刻(D.lastOkAt_)だけを表に出す。1つでも取れなかったら、その時刻のまま「◯時◯分の数字」と出す（新しい時刻にしない）。
function refreshAllOk_(){
  if(D.homeErr||D.dailyBqErr||D.depositBqErr||D.plBqErr||D.spotBqErr||D.loanBqErr) return false;
  if(D.bqFallback&&Object.keys(D.bqFallback).some(k=>D.bqFallback[k])) return false;
  return true;
}
function markRefreshFail_(){ D.refreshFailAt_=Date.now(); D.refreshing_=false; const el=document.querySelector('.sync-info'); if(el) el.innerHTML=connBadge(); }
function setRefreshing_(on){ D.refreshing_=!!on; if(on) D.refreshFailAt_=0; const el=document.querySelector('.sync-info'); if(el) el.innerHTML=connBadge(); }
function finishRefresh_(){   // 読み直しの終わり: 全部取れたときだけ時刻を進める
  D.refreshing_=false;
  if(refreshAllOk_()){ D.refreshFailAt_=0; D.lastOkAt_=Date.now(); const el=document.querySelector('.sync-info'); if(el) el.innerHTML=connBadge(); }
  else markRefreshFail_();
}
async function syncIfChangedBody_(){
  fetchReqPending_();   // Supabaseだけなので、GAS不調中でも更新する（申請の承認待ちバッジ）
  if(gasCooling_()) return;   // GASが連続失敗中は5分間、補助的な呼び出しを止める
  if(BOOT_GASLESS_) gasRun_(()=>fetchCtPendingCount_()); else fetchCtPendingCount_();   // D.dataVersionとは無関係の別シートなので、下のmodalガード・バージョン一致スキップより前に確認する（直列）
  // 2026-08-30: モーダル（単価設定・PL入力等の手入力フォーム）を開いている間にこのバックグラウンド
  // 同期が動くと、最後にrender()が画面全体を作り直すため、入力欄が保存前の値（＝空欄）に巻き戻り、
  // 「入力途中で消えてやり直しになる」原因になっていた（ユーザー報告・ポーリング間隔＝60秒ごと、
  // またはタブを切り替えて戻ると即発火するvisibilitychange経由で頻発）。モーダルを開いている間は
  // 同期を止め、閉じたら次のポーリング/タブ復帰時に自動で再開する（入力中のデータが失われない
  // ようにするのが目的で、多少データが古いまま見える時間ができるのはこの間だけの許容範囲）。
  if(S.modal) return;
  // 直前の読み直しが失敗している間は、まず軽い1本(keiei-api-home)だけ試し、通ってから重い読み直しをする。
  // 通らなければ前の数字を残したまま(「◯時◯分の数字」の表示)、間隔をのばして終わる＝一部だけ新しい数字が混ざらない。
  if(syncFails_>0){
    setRefreshing_(true);
    D.homeErr='';
    let ok=false; try{ await fetchHomeApi_(); ok=!D.homeErr; }catch(e){ ok=false; }
    if(!ok){ D.homeErr=D.homeErr||'probe_failed'; markRefreshFail_(); syncResult_(false); return; }
  }
  const v=await gasRun_(()=>fetchVersion());
  // 確実に「変化なし」と分かった時だけ重い読込をスキップ。versionが取れない古いGASでは従来通りフル取得。
  // 直前の読み直しが失敗していたときは、版が同じでも取り直す（取れていない分が残っているため）。
  if(!syncFails_ && v!==null && v!=='' && S.dataVersion && v===S.dataVersion){ touchSyncBadge(); return; }
  setRefreshing_(true);
  try{ await fetchDataFast({ refresh:true }); }   // 変化があったら段階読み込みで再取得（前の数字は消さず、届いた順に差し替える）
  catch(e){ D.homeErr=D.homeErr||'refresh_failed'; }
  finally{ finishRefresh_(); syncResult_(refreshAllOk_()); }
}
function startPolling(){
  stopPolling();
  if(!S.auth||!S.auth.token) return;
  const sec=Math.max(20, Number(localStorage.getItem(LS.poll)||60));
  // 画面ごとに少しずらす: 最初の1回は 0.5〜1.1倍の間のランダム・以降も毎回 ±10%（全員が同じ秒に重ならないように）
  const tick=(first)=>{ pollTimer=setTimeout(()=>{ syncIfChanged(); if(S.auth&&S.auth.token) tick(false); }, sec*1000*(first?(0.5+Math.random()*0.6):(0.9+Math.random()*0.2))); };
  tick(true);
}
function stopPolling(){ if(pollTimer){ clearTimeout(pollTimer); clearInterval(pollTimer); pollTimer=null; } }
document.addEventListener('visibilitychange',()=>{ if(!document.hidden&&S.auth&&S.auth.token) syncIfChanged(); });

/* ---------------- 新しい版のお知らせ ----------------
   コード(app.js)の入れ替えは、ページを開き直したときしか起きない。開きっぱなしの画面が古い版のまま気づかれないのを防ぐ。
   ・10分に1回くらい(±10%)・隠れているタブでは見ない・index.html だけを読む(DBは使わない)
   ・自動では読み直さない（入力中の内容が消えないよう、人が押したときだけ）
   ・画面の隅に今の版(例: v336)を小さく出す。お知らせは画面の再描画で消えない別の要素。 */
const VER_CHECK_MS_=600000;
let verLastAt_=0, verTimer_=null, verNewer_=0;
function appVerNum_(){ const m=String(APP_VER_).match(/\d+/); return m?+m[0]:0; }
function verBadgeEnsure_(){
  if(typeof document==='undefined'||!document.body) return null;
  let el=document.getElementById('ns-ver-badge');
  if(!el){
    el=document.createElement('div'); el.id='ns-ver-badge';
    el.style.cssText='position:fixed;right:6px;bottom:4px;z-index:50;font:11px/1.2 sans-serif;color:#8a8a8a;pointer-events:none;user-select:none';
    document.body.appendChild(el);
  }
  return el;
}
function verNoticeShow_(newer){
  if(typeof document==='undefined'||!document.body) return;
  verNewer_=newer;
  let el=document.getElementById('ns-ver-notice');
  if(!el){
    el=document.createElement('div'); el.id='ns-ver-notice';
    el.style.cssText='position:fixed;left:50%;transform:translateX(-50%);bottom:14px;z-index:60;background:#fff8e1;border:1px solid #e6cf8f;color:#5c4a14;border-radius:8px;padding:8px 12px;font:13px/1.4 sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.15);max-width:92vw;display:flex;gap:10px;align-items:center';
    el.innerHTML='<span>新しい版があります。</span><button type="button" style="border:1px solid #c9a24a;background:#fff;color:#5c4a14;border-radius:6px;padding:4px 10px;cursor:pointer;font:inherit">押して読み直す</button><span class="mut" style="color:#8a6100;font-size:11px">（入力中の内容があれば、先に保存してください）</span>';
    el.querySelector('button').onclick=()=>{ try{ location.reload(); }catch(e){} };
    document.body.appendChild(el);
  }
}
async function verCheck_(){
  try{
    if(typeof document!=='undefined'&&document.hidden) return;
    verLastAt_=Date.now();
    const res=await fetch(new URL('index.html', location.href).href+'?_='+Date.now(), { cache:'no-store' });
    if(!res||!res.ok) return;
    const t=await res.text();
    const m=t.match(/app\.js\?v=(\d+)/); if(!m) return;
    const latest=+m[1], cur=appVerNum_();
    if(cur>0&&latest>cur) verNoticeShow_(latest);
  }catch(e){ /* 失敗しても何もしない(本来の処理に影響させない) */ }
}
function verStart_(){
  const b=verBadgeEnsure_(); if(b) b.textContent=APP_VER_;
  const tick=()=>{ verTimer_=setTimeout(()=>{ verCheck_(); tick(); }, VER_CHECK_MS_*(0.9+Math.random()*0.2)); };
  if(verTimer_) clearTimeout(verTimer_);
  verTimer_=setTimeout(()=>{ verCheck_(); tick(); }, VER_CHECK_MS_*(0.3+Math.random()*0.4));   // 最初の1回もずらす
  document.addEventListener('visibilitychange',()=>{ if(!document.hidden&&Date.now()-verLastAt_>VER_CHECK_MS_) verCheck_(); });
}
if(typeof document!=='undefined'){ if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',verStart_); else verStart_(); }

/* ---------------- 認証 ---------------- */
function demoAccounts(){
  try{
    const raw=localStorage.getItem(LS.acc);
    if(raw){ const a=JSON.parse(raw); if(Array.isArray(a)&&a.length) return a; }
  }catch(e){}
  return DEMO_ACCOUNTS.map(a=>({...a}));
}
function saveDemoAccounts(list){ try{ localStorage.setItem(LS.acc, JSON.stringify(list)); }catch(e){} }

async function doLogin(){
  const id=($('li-id').value||'').trim(), pw=$('li-pw').value||'';
  if(!id||!pw){ S.loginErr='IDとパスワードを入力してください'; render(); return; }
  S.loginErr='';
  if(apiUrl()){
    try{
      $('li-btn').textContent='認証中…';
      const d=await api({ action:'login', id, pw }, null, ()=>{ S.loginRetrying=true; render(); });
      S.loginRetrying=false;
      if(!d.ok){ S.loginErr=d.error||'ログインに失敗しました'; render(); return; }
      S.auth={ token:d.token, account:d.account };
      try{ localStorage.setItem(LS.sess, JSON.stringify(S.auth)); }catch(e){}
      S.bootT0=nowMs_(); S.bootLogged=false;
      afterLogin();
      // 認証はここで完了 → 先にダッシュボードを表示し、重いデータ取得は裏で行う
      setConnecting_();
      render();
      fetchDataFast().then(()=>startPolling());
      return;
    }catch(e){
      S.loginRetrying=false;
      // 2026-09-18: 自動リトライ（最大15秒）を使い切ってもなお失敗した場合の案内文。入力値は
      // DOM（$('li-id')/$('li-pw')）にそのまま残っているため消えない＝そのまま再度「ログイン」
      // ボタンを押せば再試行になる（ボタンのラベルもrender()で「ログイン」に戻る）。
      S.loginErr='接続が混み合っていて、しばらく待っても応答がありませんでした（自動で複数回再試行しました）。もう一度「ログイン」を押すか、時間をおいてお試しください';
      render(); return;
    }
  }
  // デモモード（API未設定）
  const acc=demoAccounts().find(a=>a.id===id&&a.pw===pw);
  if(!acc){ S.loginErr='IDまたはパスワードが違います'; render(); return; }
  if(acc.active===false){ S.loginErr='このアカウントは無効化されています'; render(); return; }
  S.auth={ token:null, account:{ id:acc.id, name:acc.name, role:acc.role, stores:acc.stores, tabs:acc.tabs||'', media:acc.media||'' } };
  try{ localStorage.setItem(LS.sess, JSON.stringify(S.auth)); }catch(e){}
  afterLogin();
  render();
}
// 統合アカウント（ポータル/日報）でログイン：ブラウザ→Supabaseで認証し、
// 得たaccess_tokenをGASのsupaloginへ渡して通常セッションに引き換える（パスワードはGASを通らない）
async function doSsoLogin(){
  const email=($('li-se').value||'').trim(), pw=$('li-sp').value||'';
  if(!email||!pw){ S.loginErr='メールアドレスとパスワードを入力してください'; S.ssoOpen=true; render(); return; }
  S.loginErr=''; S.bootT0=nowMs_(); S.bootLogged=false;
  $('li-sbtn').textContent='認証中…';
  try{
    const r=await fetch(SSO_SUPA_URL+'/auth/v1/token?grant_type=password',{
      method:'POST', headers:{ apikey:SSO_SUPA_KEY, 'Content-Type':'application/json' },
      body:JSON.stringify({ email, password:pw })
    });
    let j={}; try{ j=await r.json(); }catch(e){}
    if(!r.ok){
      S.loginErr=(j&&j.error_code==='invalid_credentials')?'メールアドレスまたはパスワードが違います':'統合アカウントの認証に失敗しました（'+(j.msg||r.status)+'）';
      S.ssoOpen=true; render(); return;
    }
    // F1-a: Supabase認証が通ったらGASを待たずに画面へ入る（フラグOFF・仮アカウントを作れない時だけ従来のGAS待ち）。
    try{ localStorage.setItem(PORTAL_LS_KEY, JSON.stringify({ at:j.access_token, rt:j.refresh_token, uid:j.user&&j.user.id })); }catch(e){}
    if(await enterWithSupabaseAuth_(j.access_token, j.user&&j.user.id)) return;
    const d=await api({ action:'supalogin', stoken:j.access_token }, null, ()=>{ S.loginRetrying=true; render(); });
    S.loginRetrying=false;
    if(!d.ok){
      // 旧GAS（supalogin未対応）は 'unknown action' か 'unauthorized' を返す → 再デプロイ待ちと案内
      const eo=String(d.error||'');
      S.loginErr=(eo.includes('unknown action')||eo==='unauthorized')?'サーバー側の更新（GAS再デプロイ）がまだのため、統合ログインはもう少し先になります':(eo||'ログインに失敗しました');
      S.ssoOpen=true; render(); return;
    }
    S.auth={ token:d.token, account:d.account, sso:true };
    try{ localStorage.setItem(LS.sess, JSON.stringify(S.auth)); }catch(e){}
    // P-2a（2026-09-02）: このフォームからの直接ログインでもportalAccessToken()（予約タブの
    // Supabase直読みが使うJWT）がすぐ使えるよう、取得済みのアクセス/リフレッシュトークンを
    // ns-portalと同じ場所に保存しておく。これが無いと「統合アカウントでログインしたのに
    // ns-portal側に一度もログインしていない」ケースでは予約タブが毎回旧GAS経路のままになる。
    try{ localStorage.setItem(PORTAL_LS_KEY, JSON.stringify({ at:j.access_token, rt:j.refresh_token, uid:j.user&&j.user.id })); }catch(e){}
    afterLogin();
    setConnecting_();
    render();
    fetchDataFast().then(()=>startPolling());
  }catch(e){
    S.loginRetrying=false;
    // 2026-09-18: doLoginと同じ理由。メール/パスワードの入力値はDOMに残るため再試行しやすい。
    S.loginErr='接続が混み合っていて、しばらく待っても応答がありませんでした（自動で複数回再試行しました）。もう一度お試しいただくか、時間をおいてお試しください';
    S.ssoOpen=true; render();
  }
}
// ポータル（https://mirai-oss.github.io/ns-portal/）は同一オリジンなのでlocalStorageを共有できる。
// ポータルでログイン済みなら、その統合アカウントのトークンで黙ってログインする（失敗時は通常のログイン画面のまま）。
const PORTAL_LS_KEY='nsportal_session_v1';
function portalSession(){
  try{ const raw=localStorage.getItem(PORTAL_LS_KEY); return raw?JSON.parse(raw):null; }catch(e){ return null; }
}
// ポータルのログイン(JWT)を取り出す（読み直し軽量化で作り直し）。
// (a) 期限(exp)を手元で見て、2分以上の余裕があれば /auth/v1/user へ確認に行かずそのまま使う（14本読んでも確認は0回）。401が返ったときだけ force で取り直す。
// (b) 取り直しは同時に1本だけ（ほかの呼び出しはその結果を待つ）。
// (c) ログイン情報を消すのは、鍵が無効とはっきり分かる返事（400/401 で invalid_grant・refresh_token_not_found・already used 等）のときだけ。429・500番台・通信切れでは消さない（DBが遅いだけでポータルまで一斉ログアウトにしない）。
// (d) ほかのタブが先に新しい鍵を保存していたら、それを使う。
// ※データを渡すかどうかは、画面側のトークンでなくサーバー(Edge)が毎回 users.is_active・役職・担当店で決めている（keiei-api-home / dashboard-summary の resolveScope）。権限を外した人は期限まで画面側で通っても、データは返らない。
function jwtExpMs_(t){
  try{ const p=JSON.parse(atob(String(t).split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))); return p&&p.exp?Number(p.exp)*1000:0; }catch(e){ return 0; }
}
let portalRefreshP_=null;
async function portalAccessToken(force, failedTok){
  const s=portalSession();
  if(!s||!s.at) return null;
  const exp=jwtExpMs_(s.at);
  // (d) force のとき、失敗したのと違うトークンが保存されていれば（ほかのタブが更新済み）それを使う
  if(force&&failedTok&&s.at!==failedTok&&(!exp||exp-Date.now()>30000)) return s.at;
  if(!force&&exp&&exp-Date.now()>120000) return s.at;   // (a) 余裕があればそのまま
  if(portalRefreshP_) return portalRefreshP_;           // (b) 取り直し中なら結果を待つ
  portalRefreshP_=portalRefresh_(s, exp).finally(()=>{ portalRefreshP_=null; });
  return portalRefreshP_;
}
async function portalRefresh_(s, exp){
  const stillOk=()=>exp&&exp-Date.now()>5000;   // 取り直せなくても、まだ期限内なら今のトークンで続ける
  if(!s.rt) return stillOk()?s.at:null;
  let r=null;
  try{
    r=await fetch(SSO_SUPA_URL+'/auth/v1/token?grant_type=refresh_token',{
      method:'POST', headers:{ apikey:SSO_SUPA_KEY, 'Content-Type':'application/json' },
      body:JSON.stringify({ refresh_token:s.rt })
    });
  }catch(e){ return stillOk()?s.at:null; }   // 通信切れ: 消さない
  if(r&&r.ok){
    const j=await r.json().catch(()=>null);
    if(!j||!j.access_token) return stillOk()?s.at:null;
    try{ localStorage.setItem(PORTAL_LS_KEY, JSON.stringify({ at:j.access_token, rt:j.refresh_token, uid:j.user&&j.user.id })); }catch(e){}
    return j.access_token;
  }
  // 失敗: 鍵が無効とはっきり分かるときだけ消す（429・500番台・その他は消さない）
  const st=r?r.status:0;
  if(st===400||st===401){
    const body=await r.json().catch(()=>null);
    const txt=String((body&&(body.error_code||body.error||body.code||''))+' '+(body&&(body.msg||body.message||body.error_description)||'')).toLowerCase();
    const invalid=/invalid_grant|refresh_token_not_found|refresh_token_already_used|invalid refresh token|already used|not found/.test(txt);
    // (d) 消す前に、ほかのタブが新しい鍵を保存していないか見る
    const cur=portalSession();
    if(cur&&cur.rt&&cur.rt!==s.rt) return cur.at||null;
    if(invalid){ try{ localStorage.removeItem(PORTAL_LS_KEY); }catch(e){} return null; }
  }
  return stillOk()?s.at:null;
}
async function trySilentPortalLogin(){
  try{
    const at=await portalAccessToken();
    if(!at) return;
    S.ssoAuto='trying'; render();
    // F1-a: ポータルのログインが生きていればGASを待たずに画面へ入る（仮アカウントを作れない時だけ従来どおりGAS待ち）
    { const ps=portalSession(); if(await enterWithSupabaseAuth_(at, ps&&ps.uid)) return; }
    // 2026-09-18（ラウンド6 A-11拡張・ユーザー実機フィードバック「そもそもログインして開けない
    // ことがある」対応）: 初回ロードの自動ログインでも接続混雑時はonRetryで状態を切り替え、
    // 「認証中…」のまま無言で固まって見えないようにする。
    const d=await api({ action:'supalogin', stoken:at }, null, ()=>{ S.ssoAuto='retrying'; render(); });
    if(!d.ok){ S.ssoAuto=''; render(); return; }   // メール未登録などは黙って通常ログイン画面のまま（app_error応答は従来どおりサイレント）
    S.auth={ token:d.token, account:d.account, sso:true };
    try{ localStorage.setItem(LS.sess, JSON.stringify(S.auth)); }catch(e){}
    S.ssoAuto='';
    afterLogin();
    setConnecting_();
    render();
    fetchDataFast().then(()=>startPolling());
  }catch(e){
    // 自動リトライ（最大15秒）を使い切っても失敗＝接続混雑の可能性が高いケースだけ、
    // 通常ログイン画面に一言添えて着地する（原因不明のまま固まって見えるのを防ぐ。
    // 「メール未登録」等のクリーンな{ok:false}はここを通らず上のif(!d.ok)経路で完全に無言のまま＝
    // 従来どおり仕様を変えない）。
    S.ssoAuto='';
    S.loginErr='ポータルの自動ログインが混雑のため完了しませんでした。下のフォームからログインしてください';
    render();
  }
}
// 実装指示書_ダッシュボード高速化タスク3(A-3・2026-08-24): BQモードの段階展開。
// 一度もトグル操作していない(localStorage未設定)ユーザーに限り、役職ベースで既定値を決める。
// 第1段階(2026-08-24): 社長・本部のみ既定ON。2営業日問題なければ次段階でこの条件を広げるだけで済む設計。
// 既に🧪トグルでON/OFFを選んだユーザーの選択（切り戻し手段）は上書きしない。
// 実装指示書_ダッシュボード高速化タスク3(A-3)・第2段階(2026-08-27ユーザー承認):
// 2026-08-24〜26の2営業日、社長・本部限定で様子見したが問題報告なし。全役職へ展開する
// （第1段階は`role==='社長'||role==='本部'`の条件を課していたが、既定を反転する最終形として
// 撤去。既に🧪トグルでON/OFFを選んだユーザーの選択は引き続き上書きしない）。
// 2026-09-14巻き戻し（ユーザー報告「推移分析が遅い/BQエラーが出る」対応）: bqDailyStoreが
// HTTP 404を返し続けている（原因未調査）ことが判明。この既定ON化以降、一度もトグル操作して
// いない全ユーザーが気付かないままこの壊れた経路を毎回踏んでいた可能性が高く、「推移分析が
// 数ヶ月分しか出ない」「開くのが遅い」の実質的な原因だったとみられる。BQ側が復旧するまで、
// 既定を再びOFF（シート）へ戻す（🧪トグルで既に明示的にON/OFFを選んだユーザーの選択は
// これまでどおり上書きしない＝影響なし）。
function applyBqDailyRoleDefault_(){
  if(localStorage.getItem(LS.dailyBq)!=null) return;
  S.useBqDaily=false;
}
// ログイン直後は、画面表示用のサンプルデータ(sample-data.js)を消して「準備中」表示にする（本物のデータが届くまでの間、
// サンプルの数字を実データのように見せない。2026-10-03 ユーザー報告「7月度の数字のまま変わらない」）。
// デモモード（API未設定）はサンプルが本来の表示なので消さない。
function clearSampleForRealLogin_(){
  if(!D.sampleLoaded||!apiUrl()||!S.auth||!(S.auth.token||S.auth.provisional)) return;
  D.sampleLoaded=false;
  D.daily=[]; D.media=[]; D.deposit=[]; D.review=[]; D.refDate=new Date();
  D.dailyReal_=false; D.dailyProvisional=false;   // サンプルの取り込みで付いた「確定データ済み」の印を外す
}
// 通知リンクで指定された店舗・月を、入金管理タブに1回だけ反映する（権限のある店舗だけ・見つからなければ何もしない）
function applyPendingDeepLink_(){
  if((!S.pendingStore&&!S.pendingYm)||S.pendingTab!=='deposit'||S.tab!=='deposit') return;
  const sc=scopeStores();
  if(S.pendingStore){ const hit=sc.find(n=>normStore(n)===normStore(S.pendingStore)); if(hit) S.store=hit; }
  if(S.pendingYm) S.depMonth=S.pendingYm;
  S.pendingStore=''; S.pendingYm='';
}
function afterLogin(){
  clearAuthStop_(); syncFails_=0; syncNextAt_=0;   // 再ログインしたら、ログイン切れの停止と読み直しの間隔のばしを解く（ページを開き直さなくても戻る）
  clearSampleForRealLogin_();
  const tabs=myTabs();
  S.tab=tabs[0];
  // F-3: ?tab=/#tab=で指定されたタブが権限上開けるなら、既定の先頭タブより優先する
  if(S.pendingTab && tabs.includes(S.pendingTab)) S.tab=S.pendingTab;
  const sc=scopeStores();
  S.store=(sc.length===1)?sc[0]:'all';
  applyPendingDeepLink_();
  S.loginErr='';
  applyBqDailyRoleDefault_();
  // A-p1b（2026-09-02・実装指示書 §2）: 予約管理タブは初回訪問時に全件（9万行超）を取りに行くため、
  // タブをまだ開いていなくても、権限があるアカウントならログイン直後に裏で先読みしておく。
  // タブを開いた時にはすでに読み込み済み＝体感の「予約分析を押しても固まる」を解消する狙い。
  // fetchReservationBQ/fetchSeatMasterはどちらも「一度読めば十分」ガード付きなので、実際に
  // viewReservation()側から呼ばれた時は二重取得にならない。
  // F0（2026-10-03）: BOOT_GASLESS_中は、ログイン直後にGASを同時発射しない（予約の先読みはタブを開いた時に
  // viewReservation()側で呼ばれる。承認待ちバッジはGAS直列キューの最後に回す）。
  if(tabs.includes('reservation')&&!BOOT_GASLESS_){
    setTimeout(()=>{ fetchReservationBQ(); fetchSeatMaster(); }, 300);
  }
  if(!BOOT_GASLESS_) fetchCtPendingCount_();   // BOOT_GASLESS_中はfetchDataFast()の直列の最後で取得する   // 2026-10-03追加: ログイン直後にも承認待ちバッジを取得しておく
}
// 2026-12-17 TK-192: 追い出した「理由の種類」だけを記録（個人情報・鍵なし）。ログイン切れが実際に何件あるかを後で数えられるようにする。
function logoutReasonCode_(msg){
  const m=String(msg||'');
  if(!m) return 'manual';
  if(m.indexOf('有効期限')>=0) return 'session_expired';
  if(m.indexOf('無効化')>=0||m.indexOf('対応するダッシュボードアカウント')>=0) return 'account_denied';
  if(m.indexOf('接続を解除')>=0) return 'disconnect';
  return 'other';
}
// ログアウト・別の人への切り替えで、前の人の数字（画面の中・ブラウザの控え）を残さない
function clearUserNumbers_(){
  try{ Object.keys(localStorage).filter(k=>k.indexOf('toriCache_')===0).forEach(k=>localStorage.removeItem(k)); }catch(e){}
  try{
    // D は最初の空の状態へ丸ごと戻す（消し忘れ防止）。残すのは利用者に依らない祝日表だけ。登録されていない後付けの項目（xxx_）も消す。
    const keep={ holidays:D.holidays, wx:D.wx, wxLoading:D.wxLoading, wxErr:D.wxErr }, init=D_INIT_();
    Object.keys(D).forEach(k=>{ delete D[k]; });
    Object.assign(D, init, keep, { diag:{} });   // diag は起動時に {} を後から足している項目
    S.dataVersion=''; S.lastSync=''; S.connState='demo';
    prefetchRun++;   // 途中で読み込み中の分が、消したあとの画面へ書き込まないようにする
  }catch(e){}
}
function doLogout(msg){
  try{ logApiPerf_('logout', 0, false, logoutReasonCode_(msg)); }catch(e){}
  clearUserNumbers_();
  if(S.auth&&S.auth.token){ api({action:'logout',token:S.auth.token}).catch(()=>{}); }
  try{ localStorage.removeItem(ACCT_CACHE_KEY_); }catch(e){}   // F1-a: 確定アカウントの控えは共有PC対策としてログアウト時に消す
  S.auth=null; stopPolling();
  try{ localStorage.removeItem(LS.sess); }catch(e){}
  if(msg) S.loginErr=msg;
  render();
}

/* ---------------- エクスポート ---------------- */
function downloadCsv(){
  if(!EXPORT.length){ toast('このページにはエクスポート対象がありません'); return; }
  let out='';
  EXPORT.forEach(t=>{
    out+=t.title+'\n';
    out+=t.headers.map(csvCell).join(',')+'\n';
    t.rows.forEach(r=>{ out+=r.map(csvCell).join(',')+'\n'; });
    out+='\n';
  });
  const acc=S.auth&&S.auth.account;
  const meta='鳥一代グループ ダッシュボード,'+TAB_LABELS[S.tab]+',出力: '+new Date().toLocaleString('ja-JP')+(acc?','+acc.name:'')+'\n\n';
  const blob=new Blob([new Uint8Array([0xEF,0xBB,0xBF]), meta+out],{type:'text/csv'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  const d=new Date(), ds=d.getFullYear()+String(d.getMonth()+1).padStart(2,'0')+String(d.getDate()).padStart(2,'0');
  a.download=TAB_LABELS[S.tab]+'_'+ds+'.csv';
  a.click(); URL.revokeObjectURL(a.href);
  toast('CSVをダウンロードしました');
}
// EXPORT の中からタイトルが prefix で始まる表だけをCSV化して単独ダウンロード（各パネルの ⬇CSV ボタン用）
function downloadCsvSection(prefix){
  const tabs=EXPORT.filter(t=>t.title&&t.title.indexOf(prefix)===0);
  if(!tabs.length){ toast('この表のエクスポート対象がありません'); return; }
  let out='';
  tabs.forEach(t=>{ out+=t.title+'\n'+t.headers.map(csvCell).join(',')+'\n'; t.rows.forEach(r=>{ out+=r.map(csvCell).join(',')+'\n'; }); out+='\n'; });
  const blob=new Blob([new Uint8Array([0xEF,0xBB,0xBF]), out],{type:'text/csv'});
  const a=document.createElement('a'); a.href=URL.createObjectURL(blob);
  const d=new Date(), ds=d.getFullYear()+String(d.getMonth()+1).padStart(2,'0')+String(d.getDate()).padStart(2,'0');
  a.download=prefix+'_'+ds+'.csv'; a.click(); URL.revokeObjectURL(a.href);
  toast('CSVをダウンロードしました');
}
function csvCell(v){ const s=String(v==null?'':v); return /[",\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s; }
function downloadPdf(){ window.print(); }

/* =====================================================================
 * 描画
 * ===================================================================== */
/* 再描画してもスクロール位置（横スクロール表・タブ・モーダル・画面全体）を戻さない */
function scrollSnap_(root){
  const snap={y:window.scrollY||0,x:window.scrollX||0,els:[]};
  try{
    const cnt={};
    root.querySelectorAll('*').forEach(el=>{
      const sig=el.tagName+'.'+(typeof el.className==='string'?el.className:'');
      const i=cnt[sig]=(cnt[sig]==null?0:cnt[sig]+1);
      if(el.scrollLeft>0||el.scrollTop>0) snap.els.push({sig,i,l:el.scrollLeft,t:el.scrollTop});
    });
  }catch(e){}
  return snap;
}
function scrollRestore_(root,snap){
  try{
    const cnt={},want={};
    snap.els.forEach(e=>{ want[e.sig+'#'+e.i]=e; });
    if(snap.els.length) root.querySelectorAll('*').forEach(el=>{
      const sig=el.tagName+'.'+(typeof el.className==='string'?el.className:'');
      const i=cnt[sig]=(cnt[sig]==null?0:cnt[sig]+1);
      const w=want[sig+'#'+i]; if(w){ el.scrollLeft=w.l; el.scrollTop=w.t; }
    });
    if(snap.y||snap.x) window.scrollTo(snap.x,snap.y);
  }catch(e){}
}
// 入力中・検索プルダウンを開いている間は、自動更新などの「勝手な再描画」を後回しにする（2026-12-11 社長要望:
// 更新のたびに入力やプルダウンが消えるのをやめてほしい）。ボタンや入力など本人の操作（イベント中）の再描画は今までどおり即時。
// 後回しにした分は、入力が終わる（欄から離れる／プルダウンを閉じる）と1回だけ描き直す。
function userEditing_(){
  const root=$('root'), ae=document.activeElement;
  if(document.querySelector('.nsc-pop')) return true;   // 文字で絞り込めるプルダウンを開いている
  if(!root||!ae||!root.contains(ae)) return false;
  if(!S.modal&&ae.closest&&ae.closest('.modal-bg,.modal')) return false;   // 保存して窓を閉じた直後（画面にはまだ窓が残っている）は入力中ではない
  const t=(ae.tagName||'').toUpperCase();
  if(t==='TEXTAREA') return !ae.readOnly;
  if(t==='INPUT') return !ae.readOnly&&!/^(checkbox|radio|button|submit|range|color|file)$/i.test(ae.type||'text');
  return !!ae.isContentEditable;
}
function render(){
  if(typeof window!=='undefined'&&!window.event&&userEditing_()){   // 本人の操作ではない再描画（自動更新・読込完了）＋入力中
    if(!render.deferT_) render.deferT_=setInterval(()=>{ if(!userEditing_()){ clearInterval(render.deferT_); render.deferT_=null; render(); } },400);
    return;
  }
  if(render.deferT_){ clearInterval(render.deferT_); render.deferT_=null; }
  const root=$('root');
  const snap=root?scrollSnap_(root):null;
  const sameView=snap&&S.auth&&!S.reportMode&&!S.transferForm&&render.lastTab_===S.tab;   // タブ切替時は先頭から
  render.lastTab_=S.tab;
  renderInner_();
  if(sameView) scrollRestore_(root,snap);
}
function renderInner_(){
  const root=$('root');
  if(S.transferForm){ root.innerHTML=viewTransferForm(); return; }
  if(S.invite||S.inviteDone){ root.innerHTML=viewRegister(); return; }
  if(!S.auth){ root.innerHTML=viewLogin(); return; }
  if(S.reportMode){ root.innerHTML=viewReport(S.reportMode.kind, S.reportMode.date, S.reportMode.stores, S.reportMode.group); return; }
  EXPORT=[];
  if(!S.bootLogged&&typeof requestAnimationFrame==='function') requestAnimationFrame(bootMark_);   // F0③: 起動→最初の数字表示を計測
  const tabs=myTabs();
  if(!tabs.includes(S.tab)) S.tab=tabs[0];
  let body='';
  // 実装指示書_BQ表示改善と社員給与按分_2026-08-24 タスク1: BQモード読込中／失敗時に
  // 前回の古い/部分的なdailyデータのまま壊れた暫定数字（例: 人件費率116%）が出ないよう、
  // D.daily依存の3タブはプレースホルダにする。ただし、2026-10-03時点でダッシュボードには
  // kd_直読みの速報値(D.home)があるため、BQ読込中でも速報表示を優先する。これを塞ぐと
  // ログイン直後に「BigQueryから読み込み中…」で長時間止まって見える。
  const bqGateTabs=(S.tab==='analysis'||S.tab==='target');
  const bqGateHasData=(S.tab==='analysis'&&!!(D.dailyKd&&D.dailyKd.length||D.daily.length))||(S.tab==='target'&&!!D.daily.length);
  // F1-b/c: 入金タブはkd_deposit_monthly_summaryの速報(当月)があれば確定データ待ちにしない（viewDepositが速報表で描く）
  const depFastOk=S.tab==='deposit'&&!D.deposit.length&&!!(D.depositSummaryFast&&D.depositSummaryFast.length)&&D.depositSummaryFastYm===ymdStr(depMonthDate()).slice(0,7);
  const provGate=!!D.dailyProvisional&&!depFastOk&&['target','pl','deposit','ad','partner','detail'].includes(S.tab);   // 速報(kd)には現金・社員給与内訳が無いタブは確定データ待ち
  // 2026-09-14追加: 読み込み中/失敗時のプレースホルダは3タブとも「🧪データ元」トグル自体を
  // 覆ってしまい、BQ側がAPI_TIMEOUT_MS(3分)ぶん詰まった場合トグルへ辿り着けず身動きが取れなく
  // なる不具合があった（ユーザー報告「遅すぎて全然開けない」）。管理者だけに見える「シートに戻す」
  // 脱出ボタンをこのプレースホルダ自体にも出す（クリック後は即座にシート経路へ切替・タイムアウトを
  // 待たなくてよい）。
  const bqEscapeBtn=isAdminRole()?`<div style="margin-top:14px"><button class="icon-btn" onclick="App.setDailySource('sheet')">🧪 データ元をシートに戻す</button></div>`:'';
  const plWait=S.tab==='pl'&&!provGate&&D.dailySrc_==='kd'&&S.useBqDaily&&!(D.gasLoaded_&&D.gasLoaded_.pl);   // 日次はkdで揃ったがPL(GAS)はまだ → PL速報を出す
  if((provGate||plWait)&&S.tab==='pl'){
    body=viewPLFast_();
  } else if(provGate){
    body=`<div class="panel" style="text-align:center;padding:60px 20px;color:#8c8375">⏳ このタブの確定データを読み込み中…（ダッシュボードは先に表示されています）<div style="margin-top:10px;font-size:12px">${S.gasSessionLost?'裏の接続を復旧しています。しばらくお待ちください':'画面はそのまま、読み込みが終わり次第自動で表示されます（初回は30秒〜1分かかることがあります）'}</div></div>`;
  } else if(bqGateTabs && S.useBqDaily && D.dailyBqLoading && !bqGateHasData){
    body=`<div class="panel" style="text-align:center;padding:60px 20px;color:#8c8375">⏳ BigQueryから読み込み中…${bqEscapeBtn}</div>`;
  } else if(bqGateTabs && S.useBqDaily && D.dailyBqErr && !D.daily.length){
    body=`<div class="panel" style="text-align:center;padding:60px 20px;color:#b5502f">⚠️ データ取得に失敗しました。再読み込みしてください${bqEscapeBtn}</div>`;
  }
  else if(S.tab==='partner') body=viewPartner();
  else if(S.tab==='dash') body=viewDash();
  else if(S.tab==='target') body=viewTarget();
  else if(S.tab==='detail') body=viewDetail();
  else if(S.tab==='analysis') body=viewAnalysis();
  else if(S.tab==='deposit') body=viewDeposit();
  else if(S.tab==='pl') body=viewPL();
  else if(S.tab==='ad') body=viewAd();
  else if(S.tab==='reservation') body=viewReservation();
  else if(S.tab==='review') body=viewReview();
  else if(S.tab==='weekly') body=viewWeekly();
  else if(S.tab==='weeklyAdmin') body=viewWeeklyAdmin();
  else if(S.tab==='ai') body=viewAI();
  else if(S.tab==='accounts') body=viewAccounts();
  else if(S.tab==='requestLog') body=viewRequestLog();
  // F-3(ns-portal統合ポータルシェルからのembed依頼・2026-08-24): ?embed=1のときは
  // 自画面のヘッダー（ロゴ・接続設定・ログアウト等）とタブ切替ナビを隠す
  // （ポータル側のサイドバーが同じ役割を担うため二重表示を避ける）。
  root.innerHTML=`<div class="app${S.embed?' embed':''}">${S.embed?viewEmbedBar():viewHeader()}${diagBanner()}${S.embed?'':viewNav()}${body}</div>${ctxBarHtml()}${S.modal?viewModal():''}`;
}
function renderHeaderOnly(){ /* 軽量更新は全再描画で十分 */ }

// スマホ用：画面下に「いま見ている店舗と期間」を常時表示（タップで先頭へ戻る）
function ctxBarHtml(){
  if(!S.auth||S.reportMode) return '';
  const selName=selStoreName(); const sc=scopeStores();
  const storeLb=selName||(sc.length===allStores().length?'全店':'担当店舗 合算');
  let periodLb='';
  try{
    if(S.tab==='dash') periodLb=periodRange().label;
    else if(S.tab==='analysis'){
      if(S.aView==='dow'){ const m0=anaDowMonth(); periodLb=m0.getFullYear()+'年 '+(m0.getMonth()+1)+'月（曜日別）'; }
      else periodLb=({'30':'直近30日','90':'直近90日','year':'年初来'})[S.aRange]||(S.cStart&&S.cEnd?S.cStart+'〜'+S.cEnd:'期間指定');
    }
    else if(S.tab==='deposit'){ const m0=depMonthDate(); periodLb=m0.getFullYear()+'年 '+(m0.getMonth()+1)+'月'; }
    else if(S.tab==='pl'){
      const P=S.plPeriod||'month';
      if(P==='year') periodLb=(S.plYear||(D.refDate||new Date()).getFullYear())+'年';
      else if(P==='custom') periodLb=(S.plStart||'')+'〜'+(S.plEnd||'');
      else { const m0=plMonthDate(); periodLb=m0.getFullYear()+'年 '+(m0.getMonth()+1)+'月'; }
    }
    else if(S.tab==='ad'){ const ref=D.refDate||new Date(); const m0=S.adMonth?new Date(+S.adMonth.split('-')[0],+S.adMonth.split('-')[1]-1,1):new Date(ref.getFullYear(),ref.getMonth(),1); periodLb=m0.getFullYear()+'年 '+(m0.getMonth()+1)+'月'; }
    else if(S.tab==='review') periodLb=({week:'週',month:'月',year:'年間',custom:'期間指定'})[S.revPeriod||'month']||'';
  }catch(e){ periodLb=''; }
  if(!periodLb&&!storeLb) return '';
  return `<div class="ctx-bar no-print" onclick="window.scrollTo({top:0,behavior:'smooth'})">
    <span class="cb-store">🏪 ${esc(storeLb)}</span>${periodLb?`<span class="cb-sep">｜</span><span class="cb-period">📅 ${esc(periodLb)}</span>`:''}
    <span class="cb-up">▲ 上へ</span></div>`;
}

// 「データ同期時刻／状態」の1行（実装指示書_ダッシュボード高速化タスク1）。
// 2026-09-11改修: 従来は毎回BigQuery全件スキャン＋スプレッドシート走査で「データ自体の最新日」を
// 求めていたが、kd_sync_runs（レーンPの同期実行記録）を直読みするだけの軽い経路に変更
// （判定_高速化検証と実装GO §2-1-3）。表示の意味も「データ最新日」→「同期がいつ・成功したか」に
// 変わる（GAS側dataFreshness()参照）。
function freshnessLine(){
  const f=D.freshness;
  if(!f) return '';
  if(f.ok===false) return `<div class="mut" style="font-size:11px;margin-top:2px">⚠️ データ鮮度の取得に失敗</div>`;
  const dt=(iso)=>{ if(!iso) return '—'; const d2=new Date(iso); if(isNaN(d2)) return '—';
    return (d2.getMonth()+1)+'/'+d2.getDate()+' '+String(d2.getHours()).padStart(2,'0')+':'+String(d2.getMinutes()).padStart(2,'0'); };
  return `<div class="mut" style="font-size:11px;margin-top:2px">データ同期: ${esc(dt(f.syncedAt))}${f.syncedOk===false?' ⚠️':(f.syncedAt?' ✅':'')}</div>`;
}
function refreshNote_(){
  if(D.authLost_) return ' <span style="color:#b5502f;font-size:11px">ログインの確認が必要です（↻更新を押すか、再ログインしてください）</span>';
  if(D.refreshing_) return ' <span style="color:#a2803f;font-size:11px">更新中…</span>';
  if(D.refreshFailAt_){ const d=new Date(D.lastOkAt_||D.refreshFailAt_); const hm=String(d.getHours())+'時'+String(d.getMinutes()).padStart(2,'0')+'分'; return ` <span style="color:#b5502f;font-size:11px">更新できませんでした（${hm}の数字を表示中）</span>`; }
  return '';
}
function connBadge(){ return connBadgeBase_()+refreshNote_(); }   // 状態にかかわらず「更新中」「更新できませんでした」を出す
function connBadgeBase_(){
  if(S.connState==='live') return  `<span class="st-live">● データ連携中</span>（自動更新）<br>最終同期 ${esc(S.lastSync)}`+freshnessLine();
  if(S.connState==='livewarn') return `<span style="color:#b5502f">● 連携中（データ未取込）</span><br>最終同期 ${esc(S.lastSync)}`+freshnessLine();
  if(S.connState==='connecting'&&D.dailyProvisional) return `<span style="color:#a2803f">● 集計済みデータで表示中</span>（詳細を更新しています）`;
  if(S.connState==='connecting'){
    // 2026-09-19追加（ユーザー報告「ログイン時に同期中でずっと止まっている」対応）: GAS側が
    // 混雑時に実測100〜260秒かかることがあり（HANDOFF.md記載）、従来は「● 同期中…」のまま
    // 無言で長時間変化が無く、フリーズしたように見えていた。10秒経過で「時間がかかっています」、
    // 30秒経過で手動更新を促す文言に段階的に切り替える（connectingTicker_が定期的にrender()を
    // 呼ぶので、待っている間もこの文言は自動で更新される）。
    const elapsed=S.connectingSince?(Date.now()-S.connectingSince):0;
    if(elapsed>30000) return `<span style="color:#a2803f">● 同期中…（時間がかかっています。しばらくして直らない場合は「更新」を押してください）</span>`;
    if(elapsed>10000) return `<span style="color:#a2803f">● 同期中…（応答に時間がかかっています）</span>`;
    return `<span style="color:#a2803f">● 同期中…</span>`;
  }
  if(S.connState==='gaspending') return `<span style="color:#a2803f">● 入力系は準備中です</span>（数字は表示できます。自動で再接続しています）`;
  if(S.connState==='error') return `<span style="color:#b5502f">● 同期エラー</span><br>最終同期 ${esc(S.lastSync||'—')}`;
  return `<span class="st-demo">● サンプルデータ表示中</span><br>接続設定からAPIを登録してください`;
}
// connState='connecting'の間だけ、上のconnBadge()の経過時間表示を更新するために定期render()する
// （実際のデータ取得・リトライ自体は従来どおりapi()側の責務。このタイマーは表示の鮮度だけを保つ）。
let connectingTicker_=null;
function setConnecting_(){
  S.connState='connecting';
  S.connectingSince=Date.now();
  if(connectingTicker_) clearInterval(connectingTicker_);
  connectingTicker_=setInterval(()=>{
    if(S.connState!=='connecting'){ clearInterval(connectingTicker_); connectingTicker_=null; return; }
    if(!targetModalOpen_()) render();
  }, 5000);
}
// 取込診断バナー（実データが入らなかった時に何が原因か表示）
function diagBanner(){
  if(S.connState!=='livewarn') return '';
  const labels={daily:'分析_日別店舗',media:'分析_媒体別日次',deposit:'入金DB',review:'口コミ推移ログ'};
  let rows='';
  Object.keys(labels).forEach(k=>{
    const st=D.diag[k]||'—';
    const ok=st.indexOf('OK')===0;
    rows+=`<tr><td style="padding:3px 12px 3px 0;white-space:nowrap">${labels[k]}（キー:${k}）</td><td style="padding:3px 0;color:${ok?'#4c7d5c':'#b5502f'}">${esc(st)}</td></tr>`;
  });
  return `<div style="background:#faf0ec;border:1px solid #e8cfc2;border-radius:12px;padding:14px 18px;margin:14px 0;font-size:12.5px;color:#5c5348;line-height:1.7">
    <b style="color:#b5502f">⚠ スプレッドシートには接続できていますが、実データを取り込めていません（サンプル表示のままです）。</b><br>
    下の表で「列が見つかりません」「シート未受信」が出ている箇所を、スプレッドシートの「接続設定」タブのシート名／各シートの1行目の列名で調整してください。<br>
    <table style="margin:8px 0 2px;font-variant-numeric:tabular-nums">${rows}</table>
    <span style="color:#a99f8c">受信したシート: ${esc((D.receivedKeys||[]).join(' , ')||'なし')}</span>
  </div>`;
}

// 連携ステータス＋CSV/PDF（＋更新）。フルヘッダーと、埋め込み時の簡易バー（viewEmbedBar）の両方から使う
// （2026-08-29追加・F-3の副作用修正: ns-portal埋め込み時にヘッダーごと消えてこの2つも道連れで消えていた）。
function headerActionsHtml_(){
  return `<div class="sync-info">${connBadge()}</div>
    <button class="icon-btn" onclick="App.refresh()" title="手動更新">↻ 更新</button>
    <button class="icon-btn" onclick="App.csv()">⬇ CSV</button>
    <button class="icon-btn" onclick="App.pdf()">🖨 PDF</button>${isAdminRole()?`<button class="icon-btn" onclick="App.perfReport()" title="起動が遅い時の原因調査用（管理者のみ）">⏱ 計測</button><button class="icon-btn" onclick="App.adTargetCompare()" title="広告・目標の旧(GAS)と新(kd)を並べて比べます（管理者のみ）">🧪広告・目標突合</button>`:''}`;
}
function viewHeader(){
  const acc=S.auth.account;
  const sc=scopeStores();
  const scopeLabel=(String(acc.stores||'')==='全店'||sc.length===allStores().length)?'全店（'+sc.length+'店舗）':sc.length+'店舗担当';
  const r=periodRange();
  return `
  <div class="print-head"><h1>鳥一代グループ 経営ダッシュボード — ${TAB_LABELS[S.tab]}</h1>
    <p>${esc(r.label)} ／ ${esc(acc.name)}（${esc(acc.role)}） ／ 出力: ${new Date().toLocaleString('ja-JP')}</p></div>
  <header class="top">
    <div class="logo-sq">鳥</div>
    <div class="brand"><h1>鳥一代グループ 経営ダッシュボード</h1><p>TORI-ICHIDAI GROUP SALES MONITOR</p></div>
    <div class="top-right">
      ${headerActionsHtml_()}
      ${acc.role==='社長'?`<button class="icon-btn" onclick="App.openConnect()">⚙ 接続設定</button>`:''}
      <div class="role-chip">
        <div class="avatar">${esc(acc.role.substring(0,2))}</div>
        <div><div class="nm">${esc(acc.name)}</div><div class="sc">${esc(acc.role)} ／ ${esc(acc.role==='店舗'?sc[0]||'':scopeLabel)}</div></div>
      </div>
      <button class="icon-btn" onclick="App.logout()">ログアウト</button>
    </div>
  </header>`;
}
// 埋め込み時（ns-portalの?embed=1）の簡易バー。ロゴ・タイトル・ロールチップ・ログアウトは隠したままでよいが、
// 連携ステータスとCSV/PDFはポータル側からも使えるよう右上に小さく残す（ユーザー要望・担当D調査）。
function viewEmbedBar(){
  return `<div class="embed-bar no-print"><div class="top-right">${headerActionsHtml_()}</div></div>`;
}
function viewNav(){
  const tabs=myTabs();
  return `<nav class="tabs">`+tabs.map(t=>{
    const label=(t==='ad'&&!D.ad.length)?TAB_LABELS[t]+'（未接続）':TAB_LABELS[t];
    const bd=(t==='requestLog'&&D.reqPending&&D.reqPending.total)?` <span class="badge ng">${D.reqPending.total}</span>`:'';
    return `<button class="${S.tab===t?'on':''}" onclick="App.tab('${t}')">${label}${bd}</button>`;
  }).join('')+`</nav>`;
}

/* ---------------- ログイン画面 ---------------- */
function viewLogin(){
  const live=!!apiUrl();
  return `
  <div class="login-wrap"><div class="login-card">
    <div class="login-head">
      <div class="login-logo">鳥</div>
      <h1>鳥一代グループ</h1><p>SALES DASHBOARD</p>
    </div>
    <div class="login-body">
      ${S.ssoAuto==='trying'?`<div class="login-note" style="margin-bottom:12px">🐔 ポータルのアカウントでログイン中…</div>`:''}
      ${S.ssoAuto==='retrying'||S.loginRetrying?`<div class="login-note" style="margin-bottom:12px">⏳ 接続が混み合っています。自動で再試行中…</div>`:''}
      ${S.loginErr?`<div class="login-err">${esc(S.loginErr)}</div>`:''}
      <label>ログインID</label>
      <input id="li-id" type="text" autocomplete="username" placeholder="ID を入力" onkeydown="if(event.key==='Enter')$('li-pw').focus()">
      <label>パスワード</label>
      <input id="li-pw" type="password" autocomplete="current-password" placeholder="パスワードを入力" onkeydown="if(event.key==='Enter')App.login()">
      <button id="li-btn" class="btn-login" onclick="App.login()">ログイン</button>
      ${live?`
      <div style="text-align:center;color:var(--mut2);font-size:11px;margin:14px 0 10px">―――　または　―――</div>
      ${S.ssoOpen?`
      <label>統合アカウントのメールアドレス</label>
      <input id="li-se" type="email" autocomplete="username" placeholder="ポータル/日報と同じメール" onkeydown="if(event.key==='Enter')$('li-sp').focus()">
      <label>パスワード</label>
      <input id="li-sp" type="password" autocomplete="current-password" placeholder="パスワード" onkeydown="if(event.key==='Enter')App.ssoLogin()">
      <button id="li-sbtn" class="btn-login" onclick="App.ssoLogin()">🐔 統合アカウントでログイン</button>
      `:`
      <button class="btn-login" style="background:transparent;color:var(--mut2);border:1px dashed var(--mut2)" onclick="App.ssoToggle()">🐔 統合アカウント（ポータル/日報）でログイン</button>
      `}
      <div style="text-align:center;font-size:12px;margin-top:12px;line-height:1.7">
        <a href="https://mirai-oss.github.io/ns-portal/portal.html" target="_blank" rel="noopener" style="color:var(--mut2)">Googleでログイン／パスワードを忘れた方は、ポータルのログインへ</a><br>
        <span style="color:var(--mut2);font-size:11px">※ポータルでログインしたあと、この画面を開き直すと自動で入れます</span>
      </div>`:''}
      ${live?'':`<div class="login-note">
        <b>デモアカウント（API未接続時）</b><br>
        社長: <b>shacho / tori2026</b>　本部: <b>honbu / torihq</b><br>
        マネージャー: <b>yokohama / toriarea</b>　店舗: <b>shiba / torishiba</b>
      </div>`}
    </div>
    <div class="login-foot">
      <span class="conn-pill ${live?'on':''}"><span class="dot"></span>${live?'スプレッドシートAPI 接続済み':'サンプルデータモード'}</span>
      ${(!live || /接続|ネットワーク|fetch|failed/i.test(S.loginErr||''))?`<button onclick="App.openConnect()">接続設定</button>`:`<span style="color:var(--mut2);font-size:11px">接続設定は社長のみ</span>`}
    </div>
  </div></div>${S.modal==='connect'?viewModal():''}`;
}

/* ---------------- ダッシュボード ---------------- */
function storeSegHtml(){
  const sc=scopeStores();
  if(sc.length<=1) return '';
  const allLabel=sc.length===allStores().length?'全店':'担当店舗 合算';
  const ckOpt=(S.tab==='pl'&&sc.length===allStores().length)?plOnlyStoreNames_().filter(n=>sc.indexOf(n)<0):[];   // PL画面だけ、営業中のセントラルキッチンも選べる(平均・順位・他の画面の一覧には入れない・版341)
  const opts=[`<option value="all" ${S.store==='all'?'selected':''}>${esc(allLabel)}</option>`]
    .concat(sc.map(n=>`<option value="${esc(n)}" ${S.store===n?'selected':''}>${esc(n)}</option>`))
    .concat(ckOpt.map(n=>`<option value="${esc(n)}" ${S.store===n?'selected':''}>${esc(isHqName_(n)?hqLabel_(n):n)}</option>`)).join('');
  return `<div class="store-pick no-print">
    <span class="sp-lb">🏪 店舗</span>
    <select onchange="App.store(this.value)">${opts}</select>
  </div>`;
}
// 年/月プルダウン＋「今月」ボタン（各画面の月選択を統一）。key=状態キー(depMonth等)、y=年,m=月(0始まり)
// todayCall: 今月ボタンのonclick（省略時は App.ymToday(key)）。todayLabel: ボタン表記
function ymSelect(key, y, m, todayCall, todayLabel){
  const ref=D.refDate||new Date();
  const ys=[].concat(
    D.daily.map(x=>new Date(x.t).getFullYear()),
    (D.ad||[]).map(x=>new Date(x.t).getFullYear())
  ).filter(v=>v>2000);
  ys.push(ref.getFullYear(), y);
  const minY=Math.min(...ys), maxY=Math.max(...ys);
  const years=[]; for(let v=minY;v<=maxY;v++) years.push(v);   // 連続範囲で選びやすく
  const yOpts=years.map(v=>`<option value="${v}" ${v===y?'selected':''}>${v}年</option>`).join('');
  const mOpts=Array.from({length:12},(_,i)=>`<option value="${i+1}" ${i===m?'selected':''}>${i+1}月</option>`).join('');
  return `<span class="ym-pick">
    <select onchange="App.setYm('${key}','y',this.value)">${yOpts}</select>
    <select onchange="App.setYm('${key}','m',this.value)">${mOpts}</select>
    <button class="icon-btn" onclick="${todayCall||("App.ymToday('"+key+"')")}">${todayLabel||'今月'}</button>
  </span>`;
}
// 年/月/日プルダウン（期間指定用）。key=状態キー(cStart等・値は'YYYY-MM-DD')、fallback=未設定時の既定日
function ymdSelect(key, val, fallback){
  const ref=D.refDate||new Date();
  const base=(val||fallback||'').split('-');
  const y=+base[0]||ref.getFullYear(), m=+base[1]||(ref.getMonth()+1), d=+base[2]||ref.getDate();
  const iso=y+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0');
  const ys=D.daily.map(x=>new Date(x.t).getFullYear()).filter(v=>v>2000); ys.push(ref.getFullYear(), y);
  const minY=Math.min(...ys), maxY=Math.max(...ys); const years=[]; for(let v=minY;v<=maxY;v++) years.push(v);
  const dim=new Date(y,m,0).getDate();
  const yO=years.map(v=>`<option value="${v}" ${v===y?'selected':''}>${v}年</option>`).join('');
  const mO=Array.from({length:12},(_,i)=>`<option value="${i+1}" ${i+1===m?'selected':''}>${i+1}月</option>`).join('');
  const dO=Array.from({length:dim},(_,i)=>`<option value="${i+1}" ${i+1===d?'selected':''}>${i+1}日</option>`).join('');
  return `<span class="ymd-pick">
    <select onchange="App.setYmd('${key}','y',this.value,'${iso}')">${yO}</select>
    <select onchange="App.setYmd('${key}','m',this.value,'${iso}')">${mO}</select>
    <select onchange="App.setYmd('${key}','d',this.value,'${iso}')">${dO}</select>
  </span>`;
}
function periodCtrlHtml(){
  const r=periodRange();
  const P=S.period;
  const ref=D.refDate||new Date();
  const defMonth=ref.getFullYear()+'-'+String(ref.getMonth()+1).padStart(2,'0');
  const defDay=defMonth+'-'+String(ref.getDate()).padStart(2,'0');
  const pm=(S.pMonth||defMonth).split('-'); const py=+pm[0], pmo=+pm[1]-1;
  let picker='';
  if(P==='day') picker=`<input type="date" value="${S.pDay||defDay}" onchange="App.set('pDay',this.value)"><button class="icon-btn" onclick="App.thisMonth()">今日</button>`;
  else if(P==='week'){
    const wk=r.weekIdx;
    picker=`${ymSelect('pMonth', py, pmo, 'App.thisMonth()')}
      <span class="seg">${[0,1,2,3,4].map(i=>`<button class="${wk===i?'on':''}" onclick="App.setWeek(${i})">第${i+1}週</button>`).join('')}</span>`;
  }
  else if(P==='month') picker=ymSelect('pMonth', py, pmo, 'App.thisMonth()');
  else if(P==='year'){
    const ys=D.daily.map(x=>new Date(x.t).getFullYear()).filter(v=>v>2000); ys.push(ref.getFullYear());
    const minY=Math.min(...ys), maxY=Math.max(...ys); const years=[]; for(let v=minY;v<=maxY;v++) years.push(v);
    picker=`<select class="ym-pick" onchange="App.set('pYear',this.value)">${years.map(y=>`<option value="${y}" ${String(S.pYear||ref.getFullYear())===String(y)?'selected':''}>${y}年</option>`).join('')}</select>
      <button class="icon-btn" onclick="App.thisMonth()">今年</button>`;
  }
  else picker=`${ymdSelect('cStart',S.cStart,defDay)} 〜 ${ymdSelect('cEnd',S.cEnd,defDay)}`;
  return `
  <div class="ctrl-bar no-print">
    <div class="seg">
      ${[['day','日次'],['week','週次'],['month','月次'],['year','年間'],['custom','期間指定']].map(([k,l])=>`<button class="${P===k?'on':''}" onclick="App.period('${k}')">${l}</button>`).join('')}
    </div>
    ${picker}
    <span class="period-label">${esc(r.label)}</span>
  </div>`;
}

function mediaTableRows(a,b,pa,pb,scopeSet,selName,mode){
  // mode: 'media'=媒体名そのまま ／ 'use'=入店用途（予約/フリー/外販…）／ 'seg'=営業区分（ランチ/ディナー…）
  const keyOf=(r)=>mode==='use'?mediaClassOf(r.media).use:(mode==='seg'?mediaClassOf(r.media).seg:r.media);
  const agg={},prevAgg={};
  for(const r of D.media){
    const inScope=selName?(r.store===selName):scopeSet.has(r.store);
    if(!inScope) continue;
    if(r.t<a&&r.t<pa) continue;
    const k=keyOf(r);
    if(r.t>=a&&r.t<=b){ const o=agg[k]||(agg[k]={net:0,g:0}); o.net+=r.net; o.g+=r.guests; }
    if(r.t>=pa&&r.t<=pb){ prevAgg[k]=(prevAgg[k]||0)+r.net; }
  }
  const total=Object.values(agg).reduce((s,o)=>s+o.net,0);
  return { total, rows:Object.keys(agg).map(m=>({media:m,...agg[m],prev:prevAgg[m]||0})).sort((x,y)=>y.net-x.net) };
}

// P-0c（2026-09-06）で新設。keiei-api-homeの速報値で描く、D.daily到着までの「つなぎ」表示。
// TK-60②（2026-09-11）で一時「今月・全店」時の常時表示に格上げしたが、見づらいとの指摘で撤回し
// つなぎ専用に戻した（viewDash()参照）。D.homeにmtdCost等があれば原価率(F)/人件費率(L)/FLも
// 出す（hasFlで分岐）。無ければ従来どおりF/L/FL無しの簡易表示。既存のkpi-grid/panel/tblを流用。
function viewDashFast_(){
  // レーンP(2026-10-03): keiei-api-homeのdataDate＝売上のある最新営業日（通常は前日）。todaySales等は「dataDateまでの実績」。
  const dd=D.home&&D.home.dataDate; const ddl=(()=>{ if(!dd) return ''; const d=new Date(String(dd).slice(0,10)+'T00:00:00+09:00'); if(isNaN(d)) return ''; return (d.getMonth()+1)+'/'+d.getDate()+'('+'日月火水木金土'[d.getDay()]+')'; })();
  const dl=ddl?ddl+'の':'直近営業日の';
  const t=D.home.totals||{}, stores=D.home.stores||[];
  const targetRateTxt=t.targetRate!=null?(t.targetRate*100).toFixed(1)+'%':'—';
  const yoyTxt=t.priorYearSameWeekdayRatio!=null?(t.priorYearSameWeekdayRatio*100).toFixed(1)+'%':'—';
  const yoyCls=t.priorYearSameWeekdayRatio==null?'mut':t.priorYearSameWeekdayRatio>=1?'pos':'neg';
  const hasFl=t.mtdCost!=null;
  const tFlS=t.mtdFlSales!=null?t.mtdFlSales:t.mtdSales;   // F/L/FLの分母（店内＋デリバリー税抜・keiei-api-home v TK-252。古い応答なら店内のまま）
  const pct1=(n2,d2)=>(d2>0?(n2/d2*100).toFixed(1)+'%':'—');
  // 2026-09-11修正: 一時的に常時表示だった期間、期間・店舗切替のコントロールバー
  // （periodCtrlHtml/storeSegHtml）が無く選べないとの指摘があったため追加。つなぎ専用に
  // 戻した後もD.daily到着までの一瞬だけ表示されるので、そのまま残す（実害なし）。
  let h=periodCtrlHtml()+storeSegHtml();
  h+=`<div class="mut" style="font-size:11px;margin:2px 0 8px">⚡ 速報値を表示中${hasFl?'（kd_直読み・SWR）':'（詳細データを読み込んでいます…）'}</div>`;
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">当月累計売上</div><div class="vl">${yen(t.mtdSales)}</div><div class="yy mut">目標 ${yen(t.target)}（達成率 ${targetRateTxt}）</div></div>
    ${hasFl?`<div class="kpi"><div class="lb">原価率 (F)</div><div class="vl">${pct1(t.mtdCost,tFlS)}</div><div class="yy mut">${yen(t.mtdCost)}</div></div>
    <div class="kpi"><div class="lb">人件費率 (L)</div><div class="vl">${pct1(t.mtdLabor,tFlS)}</div><div class="yy mut">${yen(t.mtdLabor)}</div></div>
    <div class="kpi"><div class="lb">FL合計</div><div class="vl">${t.mtdFlRate!=null?(t.mtdFlRate*100).toFixed(1)+'%':'—'}</div><div class="yy mut">粗利率 ${t.mtdGrossRate!=null?(t.mtdGrossRate*100).toFixed(1)+'%':'—'}</div></div>`:''}
    <div class="kpi"><div class="lb">${dl}売上</div><div class="vl">${yen(t.todaySales)}</div><div class="yy ${yoyCls}">前年同曜日比 ${yoyTxt}</div></div>
    <div class="kpi"><div class="lb">${dl}客数</div><div class="vl">${cnt(t.todayGuests)}人</div><div class="yy mut">客単価 ${yen(t.todayAvgCheck||0)}</div></div>
    <div class="kpi"><div class="lb">${dl}組数</div><div class="vl">${cnt(t.todayParties)}組</div><div class="yy mut">${ddl?esc(ddl)+'までの実績':esc(D.home.asOf||'')+' 時点'}</div></div>
  </div>`;
  if(stores.length){
    h+=`<div class="panel"><div class="panel-head"><div><h3>店舗別サマリ（速報）</h3>${hasFl?'':'<div class="sub">原価率・人件費率等の詳細指標は読み込み完了後に表示されます</div>'}</div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>当月累計</th>${hasFl?'<th>F率</th><th>L率</th><th>FL</th>':''}<th>達成率</th><th>${esc(ddl||'直近営業日')}売上</th><th>${esc(ddl||'直近営業日')}客数</th></tr></thead><tbody>`;
    stores.forEach(s=>{
      const rt=s.targetRate!=null?(s.targetRate*100).toFixed(1)+'%':'—';
      h+=`<tr><td>${shortStoreTd(s.storeName)}</td><td>${yen(s.mtdSales)}</td>${hasFl?`<td>${pct1(s.mtdCost,s.mtdFlSales!=null?s.mtdFlSales:s.mtdSales)}</td><td>${pct1(s.mtdLabor,s.mtdFlSales!=null?s.mtdFlSales:s.mtdSales)}</td><td>${s.mtdFlRate!=null?(s.mtdFlRate*100).toFixed(1)+'%':'—'}</td>`:''}<td>${rt}</td><td>${yen(s.todaySales)}</td><td>${cnt(s.todayGuests)}人</td></tr>`;
    });
    h+=`</tbody></table></div></div>`;
  }
  return h;
}
function viewDashStarting_(){
  let h=periodCtrlHtml()+storeSegHtml();
  h+=`<div class="mut" style="font-size:11px;margin:2px 0 8px">⚡ ダッシュボードを準備中（集計済みデータを先に確認しています…）</div>`;
  h+=`<div class="kpi-grid">
    ${['当月累計売上','原価率 (F)','人件費率 (L)','本日売上'].map(t=>`<div class="kpi"><div class="lb">${t}</div><div class="vl">—</div><div class="yy mut">読み込み中…</div></div>`).join('')}
  </div>`;
  h+=`<div class="panel"><div class="empty">先に画面を表示しています。数字は取得できた順に自動で入れ替わります。</div></div>`;
  return h;
}
function viewDash(){
  // P-0c（2026-09-06）: D.dailyが届くまでのつなぎとして、D.home（kd_直読み）があれば
  // 簡易表示（F/L/FLが揃っていればそれも含む）を一瞬だけ表示する。9/11に「常時表示」化を
  // 試したが見づらいとの指摘で撤回し、元のつなぎ限定の挙動に戻した（TK-60②は保留）。
  if(!D.daily.length && D.home) return viewDashFast_();
  if(!D.daily.length) return viewDashStarting_();
  const sc=scopeStores(); const scopeSet=new Set(sc); const selName=selStoreName();
  const r=periodRange(), p=prevRange(r);
  const a=dayMs(r.s), b=dayMs(r.e), pa2=dayMs(p.s), pb2=dayMs(p.e);
  const cur=stat(scopeSet,a,b,selName), prev=stat(scopeSet,pa2,pb2,selName);
  // 2026-09-17（ユーザー指示）: 経営ダッシュボードの「月次売上」等KPIは、デリバリー
  // （ロケットナウ等・レジに打っていないため二重計上の心配は無いと確認済み）を売上へ合算する。
  // segSplit()はこのすぐ下でも使うため、先に呼んで（当期・前期間の両方）Sslの算出に使う。
  // 原価率(F)・人件費率(L)・客単価もSsl由来のため、合算後の正しい売上を分母にした比率になる
  // （仕入原価は元々レジ経由でないため、デリバリー分の売上を含めた方が実態に近い比率になる）。
  const segCur_=segSplit(scopeSet,a,b,selName), segPrev_=segSplit(scopeSet,pa2,pb2,selName);
  const Ssl=cur.sales+(segCur_.hasV?segCur_.vn:0);   // 売上表示（従来どおりデリバリー込み）
  const SslFL=flSalesOf_(cur.sales,segCur_.hasV?segCur_.vn:0);   // F/L/FLの分母（デリバリーは税抜換算・TK-252）
  // 2026-09-23追加（ユーザー報告: PL管理タブでは反映されている「仕入れ移動」等の手入力DB_PL経費(F区分)が
  // 経営ダッシュボードの原価率には反映されていない）: 従来はcur.cost（レジ・自動連携分のみ）だけで
  // 原価率を出しており、PL管理タブ(viewPL)が使っているplAgg()のDB_PL手入力F区分を一切含んでいなかった。
  // viewPLと同じ考え方（plAggFlag=単一店舗選択時のみtrue=全社共通経費を含めない）でcostTに合算する。
  const plScopeSet=selName?new Set([selName]):scopeSet, plAggFlagDash=selName?true:null;
  const exCurAgg_=plAgg(plScopeSet,plAggFlagDash,a,b,D.adPlExclude);
  const exCurF=exCurAgg_.catTotal.F, exCurTr=(exCurAgg_.byCat.F||{})['店舗間移動']||0;   // 店舗間移動（原価率カードの小さな注記用・2026-11-12）
  const exPrevF=plAgg(plScopeSet,plAggFlagDash,pa2,pb2,D.adPlExclude).catTotal.F;
  const costT=cur.cost+exCurF, costPrevT=prev.cost+exPrevF;
  const foodR=SslFL>0?costT/SslFL:0, laborR=SslFL>0?cur.labor/SslFL:0, flR=foodR+laborR;
  const pS=prev.sales+(segPrev_.hasV?segPrev_.vn:0), pSFL=flSalesOf_(prev.sales,segPrev_.hasV?segPrev_.vn:0), pFood=pSFL>0?costPrevT/pSFL:0, pLabor=pSFL>0?prev.labor/pSFL:0;
  const spend=cur.guests>0?Ssl/cur.guests:0, pSpend=prev.guests>0?pS/prev.guests:0;

  // 口コミ（対象店舗のスナップショット加重平均）— 期間末時点と前期間末時点を比較
  const revOf=(nm,limit)=>{ let latest=null; for(const rr of D.review){ if(rr.store!==nm)continue; if(limit&&rr.t>limit)continue; if(!latest||rr.t>latest.t)latest=rr; } return latest; };
  const targetStores=selName?[selName]:sc;
  // 同じ実店舗にぶら下がる別名店舗（うお蔵・匠味など）も合算
  const revAt=(limit)=>{ let ws=0,cs=0; targetStores.forEach(nm=>{ reviewNamesFor(nm).forEach(rn=>{ const l=revOf(rn,limit); if(l&&l.count>0){ws+=l.star*l.count;cs+=l.count;} }); }); return cs>0?{star:ws/cs,count:cs}:null; };
  const revCur=revAt(b)||revAt(0);                            // 期間末時点（無ければ最新）
  const prevEnd=dayMs(addD(r.s,-1));                          // 前期間の末日（前月末・前週末・前日…）
  const revPrev=revAt(prevEnd);
  const prevLb=S.period==='month'?'前月':S.period==='week'?'前週':S.period==='day'?'前日':S.period==='year'?'前年':'前期間';
  const revScore=revCur?revCur.star.toFixed(2):'—', revCount=revCur?cnt(revCur.count)+'件':'—';
  let revScoreYY={t:'Google加重平均',cls:'mut'}, revCountYY={t:'累計',cls:'mut'};
  if(revCur&&revPrev){
    const dS=revCur.star-revPrev.star, dC=revCur.count-revPrev.count;
    revScoreYY={ t:prevLb+' '+(dS>=0?'+':'▲')+Math.abs(dS).toFixed(2)+'点', cls:dS>0?'up':dS<0?'dn':'mut' };
    revCountYY={ t:prevLb+' '+(dC>=0?'+':'▲')+Math.abs(dC)+'件', cls:dC>0?'up':dC<0?'dn':'mut' };
  }

  const y1=yoyStr(Ssl,pS), yG=yoyStr(cur.guests,prev.guests,'前年 '), ySp=yoyStr(spend,pSpend,'前年 ');
  const yF=ptStr(foodR,pFood,true), yL=ptStr(laborR,pLabor,true), yFL=ptStr(flR,pFood+pLabor,true);
  // 営業区分（ランチ/ディナー）の内訳。営業区分別売上パネルと同じ＝媒体別売上の営業区分でそのまま集計
  // （按分しない）。店舗別内訳は出さない＝全体のみ。組数は媒体に無いので客数比で按分。
  const seg=segCur_;   // 上でSsl算出のために計算済みのものを再利用（同じ期間・重複計算を避ける）
  const grpR=seg.hasG?seg.lg/(seg.lg+seg.dg):null;
  // 2026-09-14: デリバリー（ロケットナウ等）が有れば末尾に追加表示（無ければ従来どおりランチ/ディナーのみ）
  const segDv=seg.hasV?' ／ 🛵デリバリー ':'';
  const segSales=seg.hasNet?('🌤ランチ '+yen(seg.ln)+' ／ 🌙ディナー '+yen(seg.dn)+(seg.hasV?segDv+yen(seg.vn):'')):'';
  const segGuests=seg.hasG?('🌤ランチ '+cnt(seg.lg)+'人 ／ 🌙ディナー '+cnt(seg.dg)+'人'+(seg.hasV?segDv+cnt(seg.vg)+'件':'')):'';
  const segSpend=seg.hasG?('🌤ランチ '+yen(seg.lg>0?seg.ln/seg.lg:0)+' ／ 🌙ディナー '+yen(seg.dg>0?seg.dn/seg.dg:0)+(seg.hasV?segDv+yen(seg.vg>0?seg.vn/seg.vg:0):'')):'';
  // 組数（会計組数）はレジ(POS)実績のみでデリバリー分を含まないため、従来どおりランチ/ディナーの
  // 2区分按分のまま（デリバリーの注文数は上のsegGuestsに別枠で出す）
  const segGroups=(gr)=> grpR==null?'':('🌤ランチ '+cnt(gr*grpR)+'組 ／ 🌙ディナー '+cnt(gr*(1-grpR))+'組');
  // 組数（会計組数）＝日別売上シート「分析_日別店舗」の組数列（レジ準拠・キャンセル除外済み）。
  let checksKpi=null;
  if(cur.hasGroups){
    const perGrp=(cur.groups>0)?Ssl/cur.groups:0;
    const grpYY=yoyStr(cur.groups,prev.groups,'前年 ');
    checksKpi={ lb:'組数', vl: cnt(cur.groups)+'組', segsub:segGroups(cur.groups), yy: (cur.groups>0)?{t:'1組平均 '+yen(perGrp)+(prev.hasGroups?' ／ '+grpYY.t:''),cls:prev.hasGroups?grpYY.cls:'mut'}:{t:'日別売上シートより',cls:'mut'} };
  }
  const kpis=[
    { lb:(S.period==='day'?'日次':S.period==='week'?'週次':S.period==='month'?'月次':S.period==='year'?'累計':'期間')+'売上', vl:yen(Ssl), segsub:segSales, yy:y1 },
    { ...flCard_(Ssl>0?flDashGrade_(selName,'food',foodR,costT,cur.labor):''), lb:'原価率 (F)', vl:Ssl>0?(foodR*100).toFixed(1)+'%':'—', sub:Ssl>0?(yen(costT)+(exCurTr?' ／ 店舗間移動 '+(exCurTr<0?'▲':'+')+yen(Math.abs(exCurTr)):'')):'', yy:yF },   // 店舗間移動＝仕入の店舗間の付け替え分（移動元はマイナス・受け入れ側はプラス）。原価に含めた金額
    { ...flCard_(Ssl>0?flDashGrade_(selName,'labor',laborR,costT,cur.labor):''), lb:'人件費率 (L)', vl:Ssl>0?(laborR*100).toFixed(1)+'%':'—', sub:Ssl>0?('PA '+yen(cur.pa)+' ／ 社員 '+yen(cur.emp)+(cur.spot?' ／ スポット '+yen(cur.spot):'')):'', yy:yL },
    { ...flCard_(Ssl>0?flDashGrade_(selName,'fl',flR,costT,cur.labor):''), lb:'FL合計', vl:Ssl>0?(flR*100).toFixed(1)+'%':'—', sub:uberUnlinkedFor_(selName?[selName]:sc).length?('暫定（'+uberUnlinkedFor_(selName?[selName]:sc).join('・')+'未連携）'):'', yy:yFL },
    { lb:'客数', vl:cnt(cur.guests)+'人', segsub:segGuests, yy:yG },
    ...(checksKpi?[checksKpi]:[]),
    { lb:'客単価', vl:yen(spend), segsub:segSpend, yy:ySp },
    { lb:'口コミ点数', vl:revScore, yy:revScoreYY },
    { lb:'口コミ件数', vl:revCount, yy:revCountYY },
  ];
  // ダイニー来店アンケート「また来たいと思いますか？」の平均（接続時のみ表示）
  if(D.dinii.length){
    const ds=diniiStats(targetStores,a,b);
    const pp=prevPeriodRange(r); const dsPrev=diniiStats(targetStores,dayMs(pp.s),dayMs(pp.e));
    const plb=prevPeriodLabel();
    let dyy;
    if(ds.avg==null) dyy={t:'この期間の回答なし',cls:'mut'};   // 累計にはフォールバックしない
    else if(dsPrev.avg!=null){ const dd=ds.avg-dsPrev.avg;
      dyy={ t:plb+' '+(dd>=0?'+':'▲')+Math.abs(Math.round(dd))+'点 ／ '+cnt(ds.count)+'件', cls:dd>0?'up':dd<0?'dn':'mut' }; }
    else dyy={t:'期間内 '+cnt(ds.count)+'件の平均（'+plb+'は回答なし）',cls:'mut'};
    kpis.push({ lb:'ダイニー再来店意向', vl: ds.avg!=null?dnFmt(ds.avg):'—', yy:dyy });
  }
  let h=periodCtrlHtml()+storeSegHtml();
  // 2026-08-22追加: このタブもD.daily経由でBigQueryトグル(推移分析タブ)の影響を受けるため、
  // BQモード中は管理者にだけ分かるよう小さく表示（トグル自体は推移分析タブに一本化）
  if(isAdminRole()&&S.useBqDaily) h+=`<div class="mut" style="font-size:11px;margin:2px 0 8px">🧪 データ元: BigQuery（推移分析タブのトグルで切替）</div>`;
  h+=bqFallbackNote_('daily');
  h+=`<div class="kpi-grid">`+kpis.map(k=>`<div class="kpi"${k.tone?` style="${k.tone}"`:''}><div class="lb">${k.lb}</div><div class="vl">${k.vl}${k.badge?`<span style="vertical-align:middle;margin-left:4px">${k.badge}</span>`:''}</div>${k.sub?`<div class="yy" style="color:#5c5348;font-weight:600;margin-bottom:2px">${k.sub}</div>`:''}${k.segsub?`<div class="yy" style="color:#7a6f5c;font-size:10.5px;margin-bottom:2px">${k.segsub}</div>`:''}<div class="yy ${k.yy.cls}">${k.yy.t}</div></div>`).join('')+`</div>`;
  EXPORT.push({ title:'KPI（'+r.label+(selName?'・'+selName:'・'+(sc.length===allStores().length?'全店':'担当店舗'))+'）',
    headers:['指標','値','前年比較'], rows:kpis.map(k=>[k.lb,k.vl+(k.sub?'（'+k.sub+'）':''),k.yy.t]) });

  if(S.period==='month') h+=landingPanel(r,scopeSet,selName,sc);
  h+=dashChartPanel(r,scopeSet,selName);
  h+=`<div class="grid2">${flPanel(cur,prev,SslFL,pSFL,exCurF,exPrevF)}${mediaPanel(a,b,pa2,pb2,scopeSet,selName)}</div>`;
  // 店舗を選んでいるときは「日別明細」、全店/合算のときは「店舗比較」
  h+= selName ? dailyStorePanel(r,selName) : comparePanel(r,p,sc,selName);
  return h;
}

/* ---------------- 着地予測の補正係数（曜日・祝日／天気／イベント） ----------------
 * 過去約400日の実績から「曜日タイプ別の水準」「天気カテゴリ係数」「イベント係数」を推定し、
 * 月末着地の残り日数予測を日別に補正する。係数は中央値ベース＋サンプル数で1へ縮約するので、
 * データが少ないカテゴリは自動的に無補正へ近づく。天気・イベント未取得時も安全に1になる。 */
// 店舗×日の売上インデックス（係数推定用。D.dailyが差し替わったら作り直す）
let _dsIdx=null,_dsIdxSrc=null;
function daySalesIdx(){
  if(_dsIdxSrc!==D.daily){ const mp={}; for(const r of D.daily){ const k=r.store+'|'+r.t; mp[k]=(mp[k]||0)+r.sales; } _dsIdx=mp; _dsIdxSrc=D.daily; }
  return _dsIdx;
}
function scopeDaySales(stores,t){ const idx=daySalesIdx(); let s=0; for(const nm of stores) s+=idx[nm+'|'+t]||0; return s; }
// 天気 → 予測用カテゴリ: fine(晴れ・くもり) / lrain(小雨・にわか) / rain(本降り・雪) / bad(大雨・雷・大雪・台風級)
function wxCatOf(w){
  if(!w) return null;
  if(wxAlertOf(w)) return 'bad';
  const c=w.code;
  if(c===63||c===65||c===66||c===67||c===81||c===82||(c>=71&&c<=86)) return 'rain';
  if(c===51||c===53||c===55||c===56||c===57||c===61||c===80) return 'lrain';
  return 'fine';
}
// 曜日タイプ: '0'〜'6' ＋ 平日祝日は 'hol'（土日の祝日は元の曜日扱い）
function dayTypeOf(dt){ const wd=dt.getDay(); return (isJpHoliday(dt)&&wd>=1&&wd<=5)?'hol':String(wd); }
// スコープ（店舗の組）ごとの補正係数。天気の取得が進むたびに作り直す（wxN で検知）
const _lfCache={src:null,wxN:-1,evSrc:null,map:{}};
function landingFactors(stores){
  const key=stores.slice().sort().join('|');
  const wxN=Object.keys(D.wx).length;
  if(_lfCache.src!==D.daily||_lfCache.wxN!==wxN||_lfCache.evSrc!==D.events){ _lfCache.map={}; _lfCache.src=D.daily; _lfCache.wxN=wxN; _lfCache.evSrc=D.events; }
  if(_lfCache.map[key]) return _lfCache.map[key];
  const end=dayMs(D.refDate||new Date()), start=end-400*86400000;
  // 1) 曜日タイプ別の平均水準
  const sum={},cnt={},days=[];
  for(let t=start;t<=end;t+=86400000){
    const s=scopeDaySales(stores,t); if(!(s>0)) continue;
    const ty=dayTypeOf(new Date(t));
    sum[ty]=(sum[ty]||0)+s; cnt[ty]=(cnt[ty]||0)+1;
    days.push({t,s,ty});
  }
  const dow={}; for(const ty in sum) dow[ty]=sum[ty]/cnt[ty];
  // 2) 曜日水準で割った残差比から天気・イベントの係数を推定（地点はスコープ先頭店舗で代表）
  const res={fine:[],lrain:[],rain:[],bad:[]}, evRes=[], nevRes=[];
  for(const d of days){
    const base=dow[d.ty]; if(!(base>0)) continue;
    const r=d.s/base;
    const cat=wxCatOf(wxGet(stores[0],d.t)); if(cat) res[cat].push(r);
    if(eventsFor(d.t,stores).length) evRes.push(r); else nevRes.push(r);
  }
  const med=(a)=>{ if(!a.length) return null; const b=a.slice().sort((x,y)=>x-y), n=b.length; return n%2?b[(n-1)/2]:(b[n/2-1]+b[n/2])/2; };
  // 晴れ基準の係数。サンプルが少ないほど1へ寄せ、極端値はクランプ
  const mkF=(arr,base,lo,hi)=>{ const mv=med(arr); if(mv==null||base==null||!(base>0)) return 1;
    const sh=1+(mv/base-1)*(arr.length/(arr.length+8));
    return Math.max(lo,Math.min(hi,sh)); };
  const fineM=med(res.fine);
  const out={ dow,
    wx:{ fine:1, lrain:mkF(res.lrain,fineM,.7,1.15), rain:mkF(res.rain,fineM,.6,1.15), bad:mkF(res.bad,fineM,.5,1.1) },
    ev:mkF(evRes,med(nevRes),.9,1.8),
    n:{ fine:res.fine.length, lrain:res.lrain.length, rain:res.rain.length, bad:res.bad.length, ev:evRes.length } };
  _lfCache.map[key]=out; return out;
}

// 月末着地見込み：残りは「前年同月の実績(週ごとの形)」に「今年の勢い(前年同期比)」を掛けて予測。
// さらに日別に「今年その日の条件 ÷ 前年同日の条件」（曜日・祝日／天気予報16日先／イベント）の
// 係数比で補正する。勢い(R)側も同じ補正で割り戻すので、MTDの天気ノイズが勢いに混ざらない。
function monthLanding(scopeSet, selName, y, m){
  const ld=new Date(y,m+1,0).getDate();
  // 経過の境界は「実際にデータのある最終日(refDate=昨日)」。未来日の空行は実績扱いしない。
  const maxT=D.refDate?dayMs(D.refDate):dayMs(new Date());
  const setArg=selName?null:scopeSet;
  const stores=selName?[selName]:(scopeSet?Array.from(scopeSet):allStores());
  const F=landingFactors(stores);
  // 指定年の m月 d日（前年の月末が短い場合は末日にクランプ）の1日分
  const dv=(yr,d)=>{ const lm=new Date(yr,m+1,0).getDate(), dd=Math.min(d,lm); return stat(setArg,dayMs(new Date(yr,m,dd)),dayMs(new Date(yr,m,dd)),selName); };
  // 休業登録の日は、その店を0円で数え、前年との比較からも外す（過ぎた日に売上があれば営業扱い）
  const closedOn=(d,elapsed)=>{ const t=dayMs(new Date(y,m,d)); return stores.filter(s=>closureFor_(s,t)&&(!elapsed||stat(null,t,t,s).sales===0)); };
  const openSet=(cl)=>new Set(stores.filter(s=>!cl.includes(s)));
  const dvOpen=(yr,d,cl)=>{ if(!cl.length) return dv(yr,d); if(cl.length>=stores.length) return {sales:0,guests:0}; const lm=new Date(yr,m+1,0).getDate(), t=dayMs(new Date(yr,m,Math.min(d,lm))); return stat(openSet(cl),t,t,null); };
  // 今年m月d日 と 前年同日 の条件差 → 補正係数。f=前年比の補正、fT=今年側の条件のみ（フォールバック用）
  const dayAdj=(d)=>{
    const dt=new Date(y,m,d), lm=new Date(y-1,m+1,0).getDate(), dtL=new Date(y-1,m,Math.min(d,lm));
    const t=dayMs(dt), tL=dayMs(dtL);
    let f=1;
    const a=F.dow[dayTypeOf(dt)], b=F.dow[dayTypeOf(dtL)];
    if(a>0&&b>0) f*=Math.max(.5,Math.min(2,a/b));   // 曜日・祝日のズレ（前年同日は曜日が1つずれる）
    const cT=wxCatOf(wxGet(stores[0],t)), cL=wxCatOf(wxGet(stores[0],tL));
    if(cT) f*=F.wx[cT];                              // 今年側：予報（16日先まで。それ以降はnull→無補正）
    if(cL) f/=F.wx[cL];                              // 前年側：実績天気を打ち消す
    const eT=eventsFor(t,stores).length>0, eL=eventsFor(tL,stores).length>0;
    if(eT!==eL) f*=eT?F.ev:1/F.ev;
    const fT=Math.max(.5,Math.min(2,(cT?F.wx[cT]:1)*(eT?F.ev:1)));
    return { f:Math.max(.4,Math.min(2.5,f)), fT, cT, eT };
  };
  // 経過日数（この月で実データのある最終日）
  let cutoffDay=0; for(let d=1; d<=ld; d++){ if(dayMs(new Date(y,m,d))>maxT) break; cutoffDay=d; }
  // 今年 MTD（＋フォールバック用の同曜日集計）
  let mtdSales=0,mtdGuests=0,mtdCost=0,mtdLabor=0;
  const wdSum=[0,0,0,0,0,0,0],wdCnt=[0,0,0,0,0,0,0],wdSumG=[0,0,0,0,0,0,0]; let weSum=0,weCnt=0;
  let openDays=0;
  for(let d=1; d<=cutoffDay; d++){
    const dt=new Date(y,m,d), c=dv(y,d), wd=dt.getDay();
    mtdSales+=c.sales; mtdGuests+=c.guests; mtdCost+=c.cost; mtdLabor+=c.labor;
    if(closedOn(d,true).length>=stores.length) continue;   // 全部休業の日は平均に入れない
    openDays++;
    wdSum[wd]+=c.sales; wdCnt[wd]++; wdSumG[wd]+=c.guests;
    if(wd===0||wd===6||isJpHoliday(dt)){ weSum+=c.sales; weCnt++; }
  }
  // 前年 同月：経過分は補正込みの分母(lyMtdAdj)も作り、残り分は日別の補正材料を保持
  // lyMtd/lyRem=前年の実績そのもの（前年満月の表示用）。lyCmp/lyRemOpen=今年営業する分だけ（予測用）
  let lyMtd=0,lyRem=0,lyCmp=0,lyCmpG=0,lyRemOpen=0,lyMtdAdj=0,lyMtdAdjG=0,closedRem=0,openRem=0;
  const remInfo=[];
  for(let d=1; d<=ld; d++){
    const full=dv(y-1,d), elapsed=d<=cutoffDay, cl=closedOn(d,elapsed), c=dvOpen(y-1,d,cl);
    if(elapsed){ const A=dayAdj(d); lyMtd+=full.sales; lyCmp+=c.sales; lyCmpG+=c.guests; lyMtdAdj+=c.sales*A.f; lyMtdAdjG+=c.guests*A.f; }
    else {
      lyRem+=full.sales; lyRemOpen+=c.sales;
      if(cl.length) closedRem++;
      if(cl.length<stores.length){ openRem++; remInfo.push({c,A:dayAdj(d)}); }
    }
  }
  const remDays=ld-cutoffDay;
  let remSales=0, remGuests=0, method='done', adj=null;
  if(remDays>0){
    const noOpenYet=cutoffDay>0&&openDays===0;   // 経過した日が全部休業 → 勢いは測れないので前年どおり
    if(!openRem){
      method='closed';
    } else if(lyRemOpen>0 && (lyCmp>0||noOpenYet)){
      // ★前年実績ベース × 今年の勢い（補正済み前年同期比）。残りは前年の週別の形＋日別補正で予測。
      const R=noOpenYet?1:(lyMtdAdj>0?mtdSales/lyMtdAdj:mtdSales/lyCmp);
      const Rg=noOpenYet?1:(lyMtdAdjG>0?mtdGuests/lyMtdAdjG:(lyCmpG>0?mtdGuests/lyCmpG:R));
      let plain=0,nRain=0,nBad=0,nEv=0;
      for(const x of remInfo){
        remSales+=x.c.sales*x.A.f*R; remGuests+=x.c.guests*x.A.f*Rg;
        plain+=x.c.sales*(noOpenYet?1:mtdSales/lyCmp); // 従来方式（無補正）との比較用
        if(x.A.cT==='bad') nBad++; else if(x.A.cT==='rain'||x.A.cT==='lrain') nRain++;
        if(x.A.eT) nEv++;
      }
      method='yoy';
      adj={ pct:plain>0?(remSales/plain-1)*100:0, nRain,nBad,nEv, wx:F.wx, ev:F.ev, n:F.n };
    } else {
      // フォールバック：前年データが不足 → 同曜日平均で積み上げ（今年側の天気予報・イベントのみ補正）
      const overall=openDays>0?mtdSales/openDays:0, overallG=openDays>0?mtdGuests/openDays:0;
      const wdAvg=(wd)=>wdCnt[wd]>0?wdSum[wd]/wdCnt[wd]:overall, wdAvgG=(wd)=>wdCnt[wd]>0?wdSumG[wd]/wdCnt[wd]:overallG;
      const weAvg=weCnt>0?weSum/weCnt:overall;
      let nRain=0,nBad=0,nEv=0;
      for(let d=cutoffDay+1; d<=ld; d++){
        const cl=closedOn(d,false); if(cl.length>=stores.length) continue;
        const dt=new Date(y,m,d), wd=dt.getDay(), A=dayAdj(d);
        // 一部の店だけ休業の日は、営業する店の今月の売上の割合だけ数える
        const share=!cl.length?1:(mtdSales>0?stat(openSet(cl),dayMs(new Date(y,m,1)),dayMs(new Date(y,m,cutoffDay)),null).sales/mtdSales:0);
        remSales+=((isJpHoliday(dt)&&wd>=1&&wd<=5)?weAvg:wdAvg(wd))*A.fT*share; remGuests+=wdAvgG(wd)*A.fT*share;
        if(A.cT==='bad') nBad++; else if(A.cT==='rain'||A.cT==='lrain') nRain++;
        if(A.eT) nEv++;
      }
      method='wd';
      adj={ pct:0, nRain,nBad,nEv, wx:F.wx, ev:F.ev, n:F.n };
    }
  }
  const fSales=mtdSales+remSales, fGuests=mtdGuests+remGuests;
  const flRate=(()=>{ const fsL=flSalesOf_(mtdSales,flDvGross_(setArg,dayMs(new Date(y,m,1)),dayMs(new Date(y,m,cutoffDay||1)),selName)); const exM=plAgg(selName?new Set([selName]):setArg,selName?true:null,dayMs(new Date(y,m,1)),dayMs(new Date(y,m,cutoffDay||1)),D.adPlExclude).catTotal.F; return fsL>0?(mtdCost+exM+mtdLabor)/fsL:0; })();   // TK-252: FL計算用売上基準
  const lyFull=lyMtd+lyRem;                       // 前年満月
  const pmFull=stat(setArg,dayMs(new Date(y,m-1,1)),dayMs(new Date(y,m,0)),selName).sales;
  return { ld,lastDay:cutoffDay,remDays, mtdSales,mtdGuests, remSales, fSales,fGuests, flRate, lyFull,pmFull, method, adj, closedRem, yoyR: lyCmp>0?mtdSales/lyCmp:null };
}
function landingPanel(r,scopeSet,selName,sc){
  const y=r.s.getFullYear(), m=r.s.getMonth();
  // 補正に使う天気を先に要求（未取得ぶんだけ非同期取得→到着したら再描画で係数が効く）
  const wxStores=selName?[selName]:sc;
  const refT=dayMs(D.refDate||new Date());
  ensureWeather(wxStores, dayMs(new Date(y,m,1)), dayMs(new Date(y,m+1,0)));      // 今月（実績＋16日先予報）
  ensureWeather(wxStores, dayMs(new Date(y-1,m,1)), dayMs(new Date(y-1,m+1,0)));  // 前年同月（実績）
  ensureWeather(wxStores, refT-400*86400000, refT-92*86400000);                   // 係数推定用の履歴
  const L=monthLanding(scopeSet,selName,y,m);
  if(L.mtdSales<=0) return '';                     // 今月まだデータ無し
  const done=L.remDays<=0;
  const yoyF=(c,p)=>{ if(!(p>0)) return {t:'—',cls:'mut'}; const v=(c-p)/p*100; return {t:(v>=0?'+':'▲')+Math.abs(v).toFixed(1)+'%',cls:v>=0?'up':'dn'}; };
  const fy=yoyF(L.fSales,L.lyFull), fp=yoyF(L.fSales,L.pmFull);
  const fSpend=L.fGuests>0?L.fSales/L.fGuests:0;
  const prog=L.fSales>0?(L.mtdSales/L.fSales*100):0;
  const remNote = done ? '確定（月末まで実績）'
    : L.method==='closed' ? '残'+L.remDays+'日は休業（0円）'
    : (L.method==='yoy' ? '残'+L.remDays+'日を前年実績×勢い＋天気・イベント補正で予測'
                        : '残'+L.remDays+'日を同曜日平均＋天気・イベント補正で予測（前年データ不足）');
  const methodLine = done ? '月末まで実績'
    : L.method==='closed' ? '残りの日は休業のため0円で計算'
    : (L.method==='yoy' ? `残りは前年同月の実績（週別の形）×今年の勢い（前年同期比 ${(L.yoyR*100).toFixed(0)}%）を、曜日・天気予報・イベントで日別補正して予測`
                        : '前年データが不足のため同曜日平均＋天気予報・イベント補正で予測');
  // 補正の内訳行（係数は過去約400日の実績から推定）
  let adjLine='';
  if(!done&&L.adj){
    const A=L.adj;
    const parts=[];
    if(A.nRain) parts.push('雨予報'+A.nRain+'日');
    if(A.nBad) parts.push('荒天予報'+A.nBad+'日');
    if(A.nEv) parts.push('イベント'+A.nEv+'日');
    if(L.closedRem) parts.push('休業'+L.closedRem+'日（休業の店は0円）');
    const net=(A.pct>=0?'+':'▲')+Math.abs(A.pct).toFixed(1)+'%';
    adjLine=`<div class="sub" style="margin-top:2px">補正係数（過去実績から推定）: 小雨×${A.wx.lrain.toFixed(2)}・雨×${A.wx.rain.toFixed(2)}・荒天×${A.wx.bad.toFixed(2)}`
      +(A.n.ev>0?`・イベント×${A.ev.toFixed(2)}`:'')
      +` ／ 残り期間: ${parts.length?parts.join('・'):'平常見込み'}`
      +(L.method==='yoy'?` → 従来方式比 ${net}`:'')+`</div>`;
  }
  const cards=[
    ['着地見込み 売上', yen(L.fSales), remNote, ''],
    ['現在（実績）', yen(L.mtdSales), '経過 '+L.lastDay+'/'+L.ld+'日 ・ 進捗 '+prog.toFixed(0)+'%', ''],
    ['前年満月比（見込み）', fy.t, '前年 '+yen(L.lyFull), fy.cls],
    ['前月比（見込み）', fp.t, '前月 '+yen(L.pmFull), fp.cls],
  ];
  let h=`<div class="panel" style="border-color:#d8cdb5;background:linear-gradient(180deg,#fffdf8,#fff)">
    <div class="panel-head"><div><h3>📈 月末着地見込み（${y}年${m+1}月${done?'・確定':''}）</h3>
    <div class="sub">${methodLine} ／ 見込み客単価 ${yen(fSpend)} ・ 見込みFL率 ${(L.flRate*100).toFixed(1)}%（MTD実績で横置き）</div>${adjLine}</div></div>
  <div class="kpi-grid" style="margin:2px 0 0">`+cards.map(k=>`<div class="kpi"><div class="lb">${esc(k[0])}</div><div class="vl">${k[1]}</div><div class="yy ${k[3]}" style="${k[3]?'':'color:#8c8375'}">${esc(k[2])}</div></div>`).join('')+`</div>`;
  // 店舗別の着地見込み（全店/合算時）
  if(!selName && sc.length>1){
    h+=`<div class="scroll-x" style="margin-top:14px"><table class="tbl"><thead><tr><th>店舗</th><th>現在(MTD)</th><th>残り見込み</th><th>着地見込み</th><th>前年満月</th><th>前年比</th></tr></thead><tbody>`;
    const exp=[]; let tM=0,tR=0,tF=0,tLy=0;
    sc.forEach(nm=>{
      const s2=monthLanding(null,nm,y,m);
      const yy=yoyF(s2.fSales,s2.lyFull);
      tM+=s2.mtdSales; tR+=s2.remSales; tF+=s2.fSales; tLy+=s2.lyFull;
      h+=`<tr class="click" onclick="App.store(this.dataset.n)" data-n="${esc(nm)}"><td>${shortStoreTd(nm)}</td><td>${yen(s2.mtdSales)}</td><td>${yen(s2.remSales)}</td><td style="font-weight:700">${yen(s2.fSales)}</td><td class="mut">${yen(s2.lyFull)}</td><td class="${yy.cls==='up'?'pos':yy.cls==='dn'?'neg':'mut'}">${yy.t}</td></tr>`;
      exp.push([nm,Math.round(s2.mtdSales),Math.round(s2.remSales),Math.round(s2.fSales),Math.round(s2.lyFull),yy.t]);
    });
    const tyy=yoyF(tF,tLy);
    h+=`<tr class="total"><td>合計</td><td>${yen(tM)}</td><td>${yen(tR)}</td><td>${yen(tF)}</td><td>${yen(tLy)}</td><td class="${tyy.cls==='up'?'pos':'neg'}">${tyy.t}</td></tr>`;
    h+=`</tbody></table></div>`;
    exp.push(['合計',Math.round(tM),Math.round(tR),Math.round(tF),Math.round(tLy),tyy.t]);
    EXPORT.push({ title:'月末着地見込み（'+y+'年'+(m+1)+'月）', headers:['店舗','現在(MTD)','残り見込み','着地見込み','前年満月','前年比'], rows:exp });
  }
  h+=`</div>`;
  return h;
}

// 店舗選択時：1日ごとの売上・客数・客単価・PA(比率)・社員(比率)・原価(比率)・前年比・累計差異
function dailyStorePanel(r,selName){
  const days=[]; for(let d=new Date(r.s); dayMs(d)<=dayMs(r.e); d=addD(d,1)) days.push(new Date(d));
  const maxT=D.maxDate?dayMs(D.maxDate):Infinity;
  let cumCur=0, cumPrev=0, tS=0,tG=0,tCost=0,tPa=0,tEmp=0;
  // 金額＋比率（比率は売上に対する％）を1セルで表示
  const ap=(amt,sales)=>sales>0?`${yen(amt)} <span class="mut" style="font-size:11px">(${(amt/sales*100).toFixed(1)}%)</span>`:'<span class="mut">—</span>';
  let h=`<div class="panel"><div class="panel-head"><div><h3>日別 明細（${esc(selName)} ／ ${esc(r.label)}）</h3>
    <div class="sub">1日ごとの売上・客数・客単価・PA/社員/原価（金額と比率）・前年比・累計差異（${(r.s.getMonth()+1)}/${r.s.getDate()}〜${(r.e.getMonth()+1)}/${r.e.getDate()}）</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>日付</th><th>天気</th><th>売上</th><th>客数</th><th>客単価</th><th>PA（比率）</th><th>社員（比率）</th><th>原価（比率）</th><th>前年比</th><th>累計差異(対前年)</th></tr></thead><tbody>`;
  const exp=[];
  if(days.length) ensureWeather([selName], dayMs(days[0]), dayMs(days[days.length-1]));
  days.forEach(d=>{
    const t=dayMs(d);
    const c=stat(null,t,t,selName);
    const pv=stat(null,dayMs(addD(d,-364)),dayMs(addD(d,-364)),selName);
    const future=t>maxT;
    if(future){
      const cf=closureFor_(selName,t)?' <span style="display:inline-block;background:#b5502f;color:#fff;border-radius:4px;padding:1px 7px;font-size:11px;font-weight:700;margin-left:4px">🔒 休業</span>':'';
      h+=`<tr><td class="mut" style="white-space:nowrap">${mdwH(d)}${cf}</td><td style="white-space:nowrap">${wxCell(wxGet(selName,t))}</td>${'<td class="mut">—</td>'.repeat(8)}</tr>`;
      return;
    }
    cumCur+=c.sales; cumPrev+=pv.sales; tS+=c.sales; tG+=c.guests; tCost+=c.cost; tPa+=c.pa; tEmp+=c.emp;
    const sp=c.guests>0?c.sales/c.guests:0;
    const yy=yoyStr(c.sales,pv.sales,'');
    const cumDiff=cumCur-cumPrev;
    const clo=(c.sales===0)?closureFor_(selName,t):null; // 休業期間内でも売上が入っていれば営業扱い（売上0の日だけ休業表示）
    const cloBadge=clo?` <span style="display:inline-block;background:#b5502f;color:#fff;border-radius:4px;padding:1px 7px;font-size:11px;font-weight:700;margin-left:4px">🔒 休業</span>`:'';
    h+=`<tr${clo?' style="background:#fff4ef"':''}><td style="white-space:nowrap">${mdwH(d)}${cloBadge}</td><td style="white-space:nowrap">${wxCell(wxGet(selName,t))}</td><td>${yen(c.sales)}</td><td>${cnt(c.guests)}人</td><td>${yen(sp)}</td>
      <td>${ap(c.pa,c.sales)}</td><td>${ap(c.emp,c.sales)}</td><td>${ap(c.cost,c.sales)}</td>
      <td class="${yy.cls==='up'?'pos':yy.cls==='dn'?'neg':'mut'}">${yy.t||'—'}</td>
      <td class="${cumDiff>=0?'pos':'neg'}">${(cumDiff>=0?'+':'▲')+yen(Math.abs(cumDiff)).slice(1)}</td></tr>`;
    const pct=(a2)=>c.sales>0?(a2/c.sales*100).toFixed(1)+'%':'';
    exp.push([mdw(d)+(clo?'（休業）':''),wxText(wxGet(selName,t)),Math.round(c.sales),Math.round(c.guests),Math.round(sp),Math.round(c.pa),pct(c.pa),Math.round(c.emp),pct(c.emp),Math.round(c.cost),pct(c.cost),yy.t||'',Math.round(cumDiff)]);
  });
  const tSp=tG>0?tS/tG:0, tDiff=cumCur-cumPrev;
  h+=`<tr class="total"><td>合計</td><td></td><td>${yen(tS)}</td><td>${cnt(tG)}人</td><td>${yen(tSp)}</td>
    <td>${ap(tPa,tS)}</td><td>${ap(tEmp,tS)}</td><td>${ap(tCost,tS)}</td><td></td>
    <td class="${tDiff>=0?'pos':'neg'}">${(tDiff>=0?'+':'▲')+yen(Math.abs(tDiff)).slice(1)}</td></tr>`;
  h+=`</tbody></table></div></div>`;
  const tp=(a2)=>tS>0?(a2/tS*100).toFixed(1)+'%':'';
  exp.push(['合計','',Math.round(tS),Math.round(tG),Math.round(tSp),Math.round(tPa),tp(tPa),Math.round(tEmp),tp(tEmp),Math.round(tCost),tp(tCost),'',Math.round(tDiff)]);
  EXPORT.push({ title:'日別明細（'+selName+'／'+r.label+'）', headers:['日付','天気','売上','客数','客単価','PA額','PA率','社員額','社員率','原価額','原価率','前年比','累計差異(対前年)'], rows:exp });
  return h;
}

function dashChartPanel(r,scopeSet,selName){
  const P=S.period;
  const sumRange=(s,e)=>stat(scopeSet,dayMs(s),dayMs(e),selName).sales;
  let cat=[],series=[],title='',sub='';
  if(P==='day'){
    if(!selName&&scopeSet.size>1){
      const stores=[...scopeSet];
      cat=stores.map(n=>n.replace(' ','\n'));
      series=[{name:'当日',color:C_NOW,data:stores.map(n=>stat(null,dayMs(r.s),dayMs(r.e),n).sales)},
              {name:'昨年同曜日',color:C_PREV,data:stores.map(n=>stat(null,dayMs(addD(r.s,-364)),dayMs(addD(r.e,-364)),n).sales)}];
      title='店舗別 売上（'+r.label+'）'; sub='当日 / 昨年同曜日';
    }else{
      for(let i=13;i>=0;i--){ const d=addD(r.e,-i); cat.push(mdw(d)); }
      series=[{name:'今年',color:C_NOW,data:cat.map((_,i)=>sumRange(addD(r.e,i-13),addD(r.e,i-13)))},
              {name:'昨年同曜日',color:C_PREV,data:cat.map((_,i)=>sumRange(addD(r.e,i-13-364),addD(r.e,i-13-364)))}];
      title='日別 売上推移（直近14日）'; sub='今年 / 昨年同曜日';
    }
  }else if(P==='week'){
    for(let d=new Date(r.s); dayMs(d)<=dayMs(r.e); d=addD(d,1)) cat.push(mdw(d));
    const prevWeekS=addD(r.s,-7);
    series=[{name:'今週',color:C_NOW,data:cat.map((_,i)=>sumRange(addD(r.s,i),addD(r.s,i)))},
            {name:'先週',color:C_MID,data:cat.map((_,i)=>sumRange(addD(prevWeekS,i),addD(prevWeekS,i)))},
            {name:'昨年同週',color:C_PREV,data:cat.map((_,i)=>sumRange(addD(r.s,i-364),addD(r.s,i-364)))}];
    title='日別 売上（'+r.label+'）'; sub='今週 / 先週 / 昨年同週';
  }else if(P==='month'){
    const y=r.s.getFullYear(),m=r.s.getMonth(),ld=new Date(y,m+1,0).getDate();
    const rows=[];
    for(let i=0;i<5;i++){ const sd=i*7+1; if(sd>ld)break; const ed=i<4?Math.min(sd+6,ld):ld; rows.push({i,sd,ed}); }
    cat=rows.map(w=>'第'+(w.i+1)+'週\n'+(m+1)+'/'+w.sd+'〜'+w.ed);
    series=[{name:'今年',color:C_NOW,data:rows.map(w=>sumRange(new Date(y,m,w.sd),new Date(y,m,w.ed)))},
            {name:'昨年',color:C_PREV,data:rows.map(w=>sumRange(new Date(y-1,m,w.sd),new Date(y-1,m,w.ed)))}];
    title='週別 売上比較（'+r.label+'）'; sub='今年 / 昨年同週';
    EXPORT.push({ title:'週別売上（'+r.label+'）', headers:['週','今年','昨年'],
      rows:rows.map((w,i)=>['第'+(w.i+1)+'週('+(m+1)+'/'+w.sd+'〜'+w.ed+')',series[0].data[i],series[1].data[i]]) });
  }else if(P==='year'){
    const y=r.s.getFullYear();
    cat=Array.from({length:12},(_,i)=>(i+1)+'月');
    series=[{name:String(y)+'年',color:C_NOW,data:cat.map((_,i)=>sumRange(new Date(y,i,1),new Date(y,i+1,0)))},
            {name:String(y-1)+'年',color:C_PREV,data:cat.map((_,i)=>sumRange(new Date(y-1,i,1),new Date(y-1,i+1,0)))}];
    title='月次 売上推移（'+y+'年）'; sub='今年 / 昨年';
  }else{
    const span=Math.round((dayMs(r.e)-dayMs(r.s))/86400000)+1;
    if(span<=31){
      for(let d=new Date(r.s); dayMs(d)<=dayMs(r.e); d=addD(d,1)) cat.push((d.getMonth()+1)+'/'+d.getDate());
      series=[{name:'今年',color:C_NOW,data:cat.map((_,i)=>sumRange(addD(r.s,i),addD(r.s,i)))},
              {name:'昨年同期',color:C_PREV,data:cat.map((_,i)=>sumRange(sub1y(addD(r.s,i)),sub1y(addD(r.s,i))))}];
    }else{
      let m=new Date(r.s.getFullYear(),r.s.getMonth(),1); const ms=[];
      while(dayMs(m)<=dayMs(r.e)){ ms.push(new Date(m)); m=new Date(m.getFullYear(),m.getMonth()+1,1); }
      cat=ms.map(d=>(d.getMonth()+1)+'月');
      series=[{name:'今年',color:C_NOW,data:ms.map(d=>sumRange(new Date(Math.max(dayMs(d),dayMs(r.s))),new Date(Math.min(dayMs(new Date(d.getFullYear(),d.getMonth()+1,0)),dayMs(r.e)))))},
              {name:'昨年同期',color:C_PREV,data:ms.map(d=>sumRange(sub1y(new Date(Math.max(dayMs(d),dayMs(r.s)))),sub1y(new Date(Math.min(dayMs(new Date(d.getFullYear(),d.getMonth()+1,0)),dayMs(r.e))))))}];
    }
    title='期間内 売上推移（'+r.label+'）'; sub='今年 / 昨年同期';
  }
  const legend=series.map(s=>`<span><span class="sw" style="background:${s.color}"></span>${esc(s.name)}</span>`).join('');
  return `<div class="panel"><div class="panel-head"><div><h3>${esc(title)}</h3><div class="sub">${esc(sub)}</div></div><div class="legend">${legend}</div></div>
    ${barChart(cat,series,{twoLine:cat.some(c=>String(c).includes('\n'))})}</div>`;
}

// SslIn/pSIn（2026-09-17追加・省略可）: 呼び出し側で既にデリバリー込みの売上（viewDash()の
// Ssl/pS）を計算済みならそれを渡す。省略時はcur.sales/prev.sales（デリバリー抜き）のまま
// （このpanelを他の場所から呼ぶ既存の使い方を壊さないためのフォールバック）。
// exF/pExF（2026-11-12追加）: 手入力PLのF区分（店舗間移動など）。経営ダッシュボードの原価率と同じく、原価に加算して表示する
function flPanel(cur,prev,SslIn,pSIn,exF,pExF){
  const Ssl=SslIn!=null?SslIn:cur.sales, pS=pSIn!=null?pSIn:prev.sales;
  const cCost=cur.cost+(exF||0), pCost=prev.cost+(pExF||0);
  if(!(Ssl>0)) return `<div class="panel"><h3>FL（原価・人件費）内訳</h3><div class="empty">対象期間のデータがありません</div></div>`;
  const rows=[
    { nm:'仕入（原価 F）', c:'#b5502f', amt:cCost, r:cCost/Ssl, pr:pS>0?pCost/pS:0 },
    { nm:'PA 人件費', c:'#5f7052', amt:cur.pa, r:cur.pa/Ssl, pr:pS>0?prev.pa/pS:0 },
    { nm:'社員 人件費', c:'#7d8b6f', amt:cur.emp, r:cur.emp/Ssl, pr:pS>0?prev.emp/pS:0 },
  ];
  if(cur.spot||prev.spot){   // スポット人件費（タイミー等）はデータがある期間だけ内訳に出す（2026-08-23追加）
    rows.push({ nm:'スポット人件費（タイミー等）', c:'#a98b5f', amt:cur.spot, r:cur.spot/Ssl, pr:pS>0?prev.spot/pS:0 });
  }
  const fl=cCost+cur.labor, flR=fl/Ssl, pFlR=pS>0?(pCost+prev.labor)/pS:0;
  const profit=Ssl-fl;
  let h=`<div class="panel"><div class="panel-head"><div><h3>FL（原価・人件費）内訳${uberBadge_(selStoreName()?[selStoreName()]:scopeStores())}</h3><div class="sub">集約シート実績（人件費＝PA＋社員＋スポット）／比率の分母＝店内売上＋デリバリー（税抜換算）</div></div>${canUse('spot')?`<button class="icon-btn no-print" onclick="App.openSpotInput()">＋ スポット人件費</button>`:''}</div><div class="scroll-x"><table class="tbl"><thead><tr><th>項目</th><th>金額</th><th>比率</th><th>前年</th></tr></thead><tbody>`;
  rows.forEach(x=>{ const pt=ptStr(x.r,x.pr,true);
    h+=`<tr><td><span class="sw" style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${x.c};margin-right:8px"></span>${esc(x.nm)}</td><td>${yen(x.amt)}</td><td>${(x.r*100).toFixed(1)}%</td><td class="${pt.cls==='up'?'pos':pt.cls==='dn'?'neg':'mut'}">${pt.t}</td></tr>`; });
  const ptFL=ptStr(flR,pFlR,true);
  h+=`<tr class="total"><td>FL合計</td><td>${yen(fl)}</td><td>${(flR*100).toFixed(1)}%${flDashBadge_(selStoreName(),flR,cCost,cur.labor)}</td><td class="${ptFL.cls==='up'?'pos':'neg'}">${ptFL.t}</td></tr>`;
  h+=`<tr><td>利益（FL後）</td><td class="${profit>=0?'pos':'neg'}">${yen(profit)}</td><td>${(profit/Ssl*100).toFixed(1)}%</td><td class="mut">—</td></tr>`;
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:'FL内訳', headers:['項目','金額','比率','前年'],
    rows:rows.map(x=>[x.nm,Math.round(x.amt),(x.r*100).toFixed(1)+'%',ptStr(x.r,x.pr,true).t]).concat([['FL合計',Math.round(fl),(flR*100).toFixed(1)+'%',ptFL.t],['利益(FL後)',Math.round(profit),(profit/Ssl*100).toFixed(1)+'%','']]) });
  return h;
}

// W3②（2026-09-06）: kd_media_monthly_summaryの速報値だけで描く簡易版mediaPanel。
// 既存のtbl/panelクラスをそのまま使い、D.mediaが届き次第この関数は呼ばれなくなる（使い捨て）。
function mediaPanelFast_(M,picker,scopeSet,selName){
  const agg={};
  D.mediaSummaryFast.forEach(r=>{
    const nm=storeNameById_(r.store_id);
    if(!nm) return;
    const inScope=selName?(nm===selName):scopeSet.has(nm);
    if(!inScope) return;
    const k=r.media_name||'（不明）';
    const o=agg[k]||(agg[k]={net:0,g:0});
    o.net+=Number(r.net_sales||0); o.g+=Number(r.guests||0);
  });
  const rows=Object.keys(agg).map(m=>({media:m,...agg[m]})).sort((x,y)=>y.net-x.net);
  const total=rows.reduce((s,x)=>s+x.net,0);
  if(!rows.length) return `<div class="panel"><div class="panel-head"><div><h3>${M.t}</h3><div class="sub">読み込み中…</div></div>${picker}</div><div class="empty">媒体別データを読み込んでいます…</div></div>`;
  let h=`<div class="mut" style="font-size:11px;margin:2px 0 8px">⚡ 速報値を表示中（詳細データを読み込んでいます…）</div>
  <div class="panel"><div class="panel-head"><div><h3>${M.t}</h3><div class="sub">${M.sub}（速報・前年比は詳細読み込み後に表示）</div></div>${picker}</div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>${M.col}</th><th>売上</th><th>構成比</th><th>客数</th><th>客単価</th></tr></thead><tbody>`;
  rows.slice(0,12).forEach(x=>{
    h+=`<tr><td>${esc(x.media)}</td><td>${yen(x.net)}</td><td>${total>0?(x.net/total*100).toFixed(1):'—'}%</td><td>${cnt(x.g)}人</td><td>${yen(x.g>0?x.net/x.g:0)}</td></tr>`;
  });
  const tG=rows.reduce((s,x)=>s+x.g,0);
  h+=`<tr class="total"><td>合計</td><td>${yen(total)}</td><td>100%</td><td>${cnt(tG)}人</td><td>${yen(tG>0?total/tG:0)}</td></tr>`;
  h+=`</tbody></table></div></div>`;
  return h;
}
function mediaPanel(a,b,pa2,pb2,scopeSet,selName){
  const mode=S.mediaMode||'media';
  const MODES={ media:{t:'媒体別 売上',col:'媒体',sub:'予約媒体・チャネル別の実績'},
                use:{t:'入店用途別 売上',col:'入店用途',sub:'予約／フリー／外販など（DB_媒体分類で設定・未設定は自動判定）'},
                seg:{t:'営業区分別 売上',col:'営業区分',sub:'ランチ／ディナーなど（DB_媒体分類で設定・未設定は自動判定）'} };
  const M=MODES[mode]||MODES.media;
  const picker=`<select onchange="App.set('mediaMode',this.value)" style="font-weight:700">
    <option value="media" ${mode==='media'?'selected':''}>媒体別</option>
    <option value="use" ${mode==='use'?'selected':''}>入店用途</option>
    <option value="seg" ${mode==='seg'?'selected':''}>営業区分別</option>
  </select>`;
  const { total, rows }=mediaTableRows(a,b,pa2,pb2,scopeSet,selName,mode);
  // W3②（2026-09-06）で新設した速報表示は2026-09-11、ユーザーの「速報値は不要」との指摘を受け撤回。
  // 今月表示中・媒体別モードでD.mediaがまだ届いていない間も、下の「読み込み中…」プレースホルダーに
  // 統一する（mediaPanelFast_は未使用のまま残置。今後また必要になれば呼び出しを戻すだけで復活可）。
  if(!rows.length && D.mediaPending) return `<div class="panel"><div class="panel-head"><div><h3>${M.t}</h3><div class="sub">読み込み中…</div></div>${picker}</div><div class="empty">媒体別データを読み込んでいます…</div></div>`;
  if(!rows.length) return `<div class="panel"><div class="panel-head"><div><h3>${M.t}</h3></div>${picker}</div><div class="empty">媒体別データがありません</div></div>`;
  let h=bqFallbackNote_('media')+`<div class="panel"><div class="panel-head"><div><h3>${M.t}</h3><div class="sub">${M.sub}</div></div>${picker}</div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>${M.col}</th><th>売上</th><th>構成比</th><th>客数</th><th>客単価</th><th>前年比</th></tr></thead><tbody>`;
  const shown=mode==='media'?rows.slice(0,12):rows;   // 用途・区分はグループ数が少ないので全件
  let tG=0,tPrev=0;
  shown.forEach(x=>{
    const yy=yoyStr(x.net,x.prev,'');
    h+=`<tr><td>${esc(x.media)}</td><td>${yen(x.net)}</td><td>${total>0?(x.net/total*100).toFixed(1):'—'}%</td><td>${cnt(x.g)}人</td><td>${yen(x.g>0?x.net/x.g:0)}</td><td class="${yy.cls==='up'?'pos':yy.cls==='dn'?'neg':'mut'}">${yy.t.replace('前年比 ','')}</td></tr>`;
  });
  rows.forEach(x=>{ tG+=x.g; tPrev+=x.prev; });
  const tyy=yoyStr(total,tPrev,'');
  h+=`<tr class="total"><td>合計</td><td>${yen(total)}</td><td>100%</td><td>${cnt(tG)}人</td><td>${yen(tG>0?total/tG:0)}</td><td class="${tyy.cls==='up'?'pos':tyy.cls==='dn'?'neg':'mut'}">${tyy.t.replace('前年比 ','')}</td></tr>`;
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:M.t, headers:[M.col,'売上','構成比','客数','客単価','前年比'],
    rows:rows.map(x=>[x.media,Math.round(x.net),total>0?(x.net/total*100).toFixed(1)+'%':'',Math.round(x.g),Math.round(x.g>0?x.net/x.g:0),yoyStr(x.net,x.prev,'').t]) });
  return h;
}

function comparePanel(r,p,sc,selName){
  const acc=S.auth.account;
  if(sc.length<=1){
    return `<div class="panel"><h3>店舗間比較</h3><div class="empty">このアカウントは自店（${esc(sc[0]||'')}）のみの表示です。<br>他店舗との比較は本部・マネージャー権限でご確認いただけます。</div></div>`;
  }
  const a=dayMs(r.s), b=dayMs(r.e), pa2=dayMs(p.s), pb2=dayMs(p.e);
  const revOf=(nm)=>{ let latest=null; for(const rr of D.review){ if(rr.store!==nm)continue; if(!latest||rr.t>latest.t)latest=rr; } return latest; };
  // 親店舗＋別名店舗（うお蔵・匠味など）の口コミを加重合算
  const revAgg=(parent)=>{ let ws=0,cs=0; reviewNamesFor(parent).forEach(rn=>{ const l=revOf(rn); if(l&&l.count>0){ws+=l.star*l.count;cs+=l.count;} }); return cs>0?{star:ws/cs,count:cs}:null; };
  const isAll=sc.length===allStores().length;
  const title=(isAll?'全店比較':'担当店舗比較')+'（'+r.label+'・前年対比）';
  let h=`<div class="panel"><div class="panel-head"><div><h3>${esc(title)}</h3><div class="sub">全${sc.length}店舗を表示 ／ 行クリックで店舗に切替</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>売上</th><th>前年比</th><th>原価率</th><th>人件費率</th><th>FL</th><th>客数</th><th>客単価</th><th>口コミ</th><th>件数</th></tr></thead><tbody>`;
  const expRows=[];
  const agg={sales:0,cost:0,labor:0,guests:0,psales:0};
  let tws=0,tcs=0;
  sc.forEach(nm=>{
    const c=stat(null,a,b,nm), pv=stat(null,pa2,pb2,nm);
    const yy=yoyStr(c.sales,pv.sales,'');
    const exF=plAgg(new Set([nm]),true,a,b,D.adPlExclude).catTotal.F;   // 手入力PLのF区分（店舗間移動など）を原価に加算（経営ダッシュボードと同じ・2026-11-12）
    const dvG=flDvGross_(null,a,b,nm), fsx=flSalesOf_(c.sales,dvG);   // F/L/FLの分母（TK-252）
    const fr=fsx>0?(c.cost+exF)/fsx:0, lr=fsx>0?c.labor/fsx:0, fl=fr+lr;
    const sp=c.guests>0?c.sales/c.guests:0;
    const rv=revAgg(nm);
    agg.sales+=c.sales;agg.fs=(agg.fs||0)+fsx;agg.cost+=c.cost+exF;agg.labor+=c.labor;agg.guests+=c.guests;agg.psales+=pv.sales;
    if(rv&&rv.count>0){tws+=rv.star*rv.count;tcs+=rv.count;}
    h+=`<tr class="click ${selName===nm?'sel':''}" onclick="App.store(this.dataset.n)" data-n="${esc(nm)}">
      <td>${shortStoreTd(nm)}</td><td>${yen(c.sales)}</td>
      <td class="${yy.cls==='up'?'pos':yy.cls==='dn'?'neg':'mut'}">${yy.t}</td>
      <td>${fsx>0?(fr*100).toFixed(1)+'%':'—'}</td><td>${fsx>0?(lr*100).toFixed(1)+'%':'—'}</td>
      <td class="${fl>0.6?'warn':''}">${fsx>0?(fl*100).toFixed(1)+'%':'—'}${uberUnlinkedFor_([nm]).length?'<span title="Uber Eats未連携のため暫定（分母不足で過大）" style="color:#a2803f;font-weight:700"> ※暫定</span>':''}${fsx>0?flDashBadge_(nm,fl,c.cost+exF,c.labor):''}</td>
      <td>${cnt(c.guests)}人</td><td>${yen(sp)}</td>
      <td>${rv?rv.star.toFixed(2):'—'}</td><td>${rv?cnt(rv.count):'—'}</td></tr>`;
    expRows.push([nm,Math.round(c.sales),yy.t,(fr*100).toFixed(1)+'%',(lr*100).toFixed(1)+'%',(fl*100).toFixed(1)+'%',Math.round(c.guests),Math.round(sp),rv?rv.star.toFixed(2):'',rv?rv.count:'']);
  });
  const tf=agg.fs>0?agg.cost/agg.fs:0, tl=agg.fs>0?agg.labor/agg.fs:0;
  const tyy=yoyStr(agg.sales,agg.psales,'');
  h+=`<tr class="total"><td>${isAll?'全店合計':'担当店舗合計'}</td><td>${yen(agg.sales)}</td>
    <td class="${tyy.cls==='up'?'pos':'neg'}">${tyy.t}</td>
    <td>${(tf*100).toFixed(1)}%</td><td>${(tl*100).toFixed(1)}%</td><td>${((tf+tl)*100).toFixed(1)}%</td>
    <td>${cnt(agg.guests)}人</td><td>${yen(agg.guests>0?agg.sales/agg.guests:0)}</td>
    <td>${tcs>0?(tws/tcs).toFixed(2):'—'}</td><td>${cnt(tcs)}</td></tr>`;
  h+=`</tbody></table></div></div>`;
  expRows.push([isAll?'全店合計':'担当合計',Math.round(agg.sales),tyy.t,(tf*100).toFixed(1)+'%',(tl*100).toFixed(1)+'%',((tf+tl)*100).toFixed(1)+'%',Math.round(agg.guests),Math.round(agg.guests>0?agg.sales/agg.guests:0),tcs>0?(tws/tcs).toFixed(2):'',tcs]);
  EXPORT.push({ title:title, headers:['店舗','売上','前年比','原価率','人件費率','FL','客数','客単価','口コミ点数','口コミ件数'], rows:expRows });
  return h;
}

/* ---------------- 推移分析 ---------------- */
function viewAnalysis(){
  if(S.aView==='dow') return viewDowCompare();
  const sc=scopeStores(); const selName=selStoreName();
  const names=selName?[selName]:sc;
  const M=S.aMetric,G=S.aGran,B=S.aBreak,RG=S.aRange;
  const ref=D.refDate||new Date();
  const pI=(s)=>{const p=String(s).split('-');return new Date(+p[0],+p[1]-1,+p[2]);};
  let s,e=new Date(ref.getFullYear(),ref.getMonth(),ref.getDate());
  if(RG==='90')s=addD(e,-89);
  else if(RG==='year')s=new Date(ref.getFullYear(),0,1);
  else if(RG==='custom'){ s=S.cStart?pI(S.cStart):addD(e,-29); e=S.cEnd?pI(S.cEnd):e; }
  else s=addD(e,-29);
  if(dayMs(s)>dayMs(e)){const t=s;s=e;e=t;}
  // バケット生成
  const buckets=[];
  if(G==='month'){ let m=new Date(s.getFullYear(),s.getMonth(),1);
    while(dayMs(m)<=dayMs(e)){ const a2=Math.max(dayMs(m),dayMs(s)),b2=Math.min(dayMs(new Date(m.getFullYear(),m.getMonth()+1,0)),dayMs(e)); buckets.push({label:(m.getMonth()+1)+'月',a:a2,b:b2}); m=new Date(m.getFullYear(),m.getMonth()+1,1);} }
  else if(G==='week'){ let m=new Date(s.getFullYear(),s.getMonth(),1);
    while(dayMs(m)<=dayMs(e)){ const ld=new Date(m.getFullYear(),m.getMonth()+1,0).getDate();
      for(let bi=0;bi<5;bi++){ const sd=bi*7+1; if(sd>ld)break; const ed=bi<4?Math.min(sd+6,ld):ld;
        const a2=Math.max(dayMs(new Date(m.getFullYear(),m.getMonth(),sd)),dayMs(s)); const b2=Math.min(dayMs(new Date(m.getFullYear(),m.getMonth(),ed)),dayMs(e));
        if(a2>b2)continue; buckets.push({label:(m.getMonth()+1)+'/'+sd,a:a2,b:b2}); }
      m=new Date(m.getFullYear(),m.getMonth()+1,1); } }
  else { for(let d=new Date(s); dayMs(d)<=dayMs(e); d=addD(d,1)) buckets.push({label:mdw(d),dt:new Date(d),a:dayMs(d),b:dayMs(d)}); }

  const nameSet=new Set(names);
  // 2026-09-14: kd_dashboard_daily_summary直読み（脱GAS・高速経路）が取得できていればそちらを
  // 優先する（GAS経由のD.dailyより速く・安定。fetchAnalysisKd_参照）。未取得・失敗時はこれまで
  // どおりD.daily（GAS/シート経由）にフォールバックする＝表示が壊れることはない。
  const dailySrc=(D.dailyKd&&D.dailyKd.length)?D.dailyKd:D.daily;
  // 2026-09-23追加（ユーザー要望「推移分析で営業区分（店内売上/ランチ/ディナー/デリバリー）の
  // 絞り込みをしたい」）: レジ実績(D.daily)には営業区分の内訳が無いため、絞り込み中だけ媒体別
  // 実データ(D.media・mediaClassOf()による媒体名ベースの実区分。PL管理のデリバリー合算や
  // 媒体別売上パネルの営業区分別モードで既に使われている実績のある仕組みで、明細分析タブの
  // POS時刻からの推定按分とは別物）に切り替える。全体（絞り込み無し）のときは従来どおり
  // レジ実績のまま＝挙動もパフォーマンスも変わらない。
  const aSeg=S.aSeg||'';
  const aSegMatch=(seg)=>!aSeg||(aSeg==='instore'?seg!=='デリバリー':(aSeg==='lunch'?seg==='ランチ':(aSeg==='dinner'?seg==='ディナー':seg==='デリバリー')));
  let mediaIn=D.media.filter(x=>nameSet.has(x.store));
  if(aSeg) mediaIn=mediaIn.filter(x=>aSegMatch(mediaClassOf(x.media).seg));
  const dailyIn=aSeg?mediaIn:dailySrc.filter(x=>nameSet.has(x.store));
  const val=(recs,a2,b2)=>{ let sl=0,g=0; for(const x of recs){ if(x.t>=a2&&x.t<=b2){ sl+=(x.sales!=null?x.sales:x.net); g+=x.guests; } } return M==='sales'?sl:(M==='guests'?g:(g>0?sl/g:0)); };
  let groups;
  if(B==='store') groups=names.map((nm,i)=>({name:nm,color:PALETTE[i%PALETTE.length],recs:dailyIn.filter(x=>x.store===nm)}));
  else if(B==='media'){
    const magg={}; for(const x of mediaIn){ if(x.t>=dayMs(s)&&x.t<=dayMs(e)) magg[x.media]=(magg[x.media]||0)+x.net; }
    const top=Object.keys(magg).map(k=>({k,v:magg[k]})).sort((x,y)=>y.v-x.v).slice(0,6);
    groups=top.map((x,i)=>({name:x.k,color:PALETTE[i%PALETTE.length],recs:mediaIn.filter(rr=>rr.media===x.k)}));
    const tn=top.map(x=>x.k);
    groups.push({name:'その他',color:'#c7bfae',recs:mediaIn.filter(rr=>!tn.includes(rr.media))});
  }
  else groups=[{name:'合計',color:PALETTE[0],recs:dailyIn}];
  const series=groups.map(gp=>({name:gp.name,color:gp.color,data:buckets.map(bk=>val(gp.recs,bk.a,bk.b))}));
  if(B==='total'&&S.aYoY) series.push({name:'前年',color:'#c9b7a0',dash:true,data:buckets.map(bk=>val(dailyIn,dayMs(sub1y(new Date(bk.a))),dayMs(sub1y(new Date(bk.b)))))});
  const ml=M==='sales'?'売上':(M==='guests'?'客数':'客単価');
  const fmtV=(v)=>M==='guests'?cnt(v)+'人':yen(v);
  const legend=series.map(x=>`<span><span class="${x.dash?'ln':'sw'}" style="${x.dash?'border-top:2px dashed '+x.color:'background:'+x.color}"></span>${esc(x.name)}</span>`).join('');
  let h=`
  <div class="ctrl-bar no-print">
    <div class="seg">${[['trend','推移'],['dow','曜日別比較']].map(([k,l])=>`<button class="${(S.aView||'trend')===k?'on':''}" onclick="App.set('aView','${k}')">${l}</button>`).join('')}</div>
    <div class="seg">${[['sales','売上'],['guests','客数'],['spend','客単価']].map(([k,l])=>`<button class="${M===k?'on':''}" onclick="App.set('aMetric','${k}')">${l}</button>`).join('')}</div>
    <div class="seg">${[['day','日別'],['week','週別'],['month','月別']].map(([k,l])=>`<button class="${G===k?'on':''}" onclick="App.set('aGran','${k}')">${l}</button>`).join('')}</div>
    <div class="seg">${[['total','合計'],['store','店舗別'],['media','媒体別']].map(([k,l])=>`<button class="${B===k?'on':''}" onclick="App.set('aBreak','${k}')">${l}</button>`).join('')}</div>
    <div class="seg">${[['30','直近30日'],['90','直近90日'],['year','年初来'],['custom','期間指定']].map(([k,l])=>`<button class="${RG===k?'on':''}" onclick="App.set('aRange','${k}')">${l}</button>`).join('')}</div>
    ${RG==='custom'?`${ymdSelect('cStart',S.cStart,(D.refDate||new Date()).getFullYear()+'-'+String((D.refDate||new Date()).getMonth()+1).padStart(2,'0')+'-'+String((D.refDate||new Date()).getDate()).padStart(2,'0'))} 〜 ${ymdSelect('cEnd',S.cEnd,'')}`:''}
    <select onchange="App.set('aSeg',this.value)">
      <option value="" ${!aSeg?'selected':''}>営業区分：全体</option>
      <option value="instore" ${aSeg==='instore'?'selected':''}>営業区分：店内売上</option>
      <option value="lunch" ${aSeg==='lunch'?'selected':''}>営業区分：ランチ</option>
      <option value="dinner" ${aSeg==='dinner'?'selected':''}>営業区分：ディナー</option>
      <option value="delivery" ${aSeg==='delivery'?'selected':''}>営業区分：デリバリー</option>
    </select>
    ${B==='total'?`<button class="icon-btn" onclick="App.set('aYoY',${S.aYoY?'false':'true'})">${S.aYoY?'☑':'☐'} 前年重ね</button>`:''}
    ${isAdminRole()?`<button class="icon-btn" title="データ元をシート/BigQueryで切替（テスト中）" onclick="App.setDailySource('${S.useBqDaily?'sheet':'bq'}')">🧪 データ元: ${S.useBqDaily?'BigQuery':'シート'}</button>${D.dailyBqLoading?'<span class="mut" style="margin-left:6px">読込中…</span>':''}${D.dailyBqErr?`<span style="color:#b5502f;margin-left:6px">BQ取得エラー: ${esc(D.dailyBqErr)}</span>`:''}`:''}
    ${isAdminRole()?`<button class="icon-btn" title="推移分析の元データが実際どこまで遡れるか確認（一時診断）" onclick="App.diagDailyRange()">🔍 データ範囲を確認</button>`:''}
    ${isAdminRole()?(D.dailyKd&&D.dailyKd.length?`<span class="mut" style="font-size:11px" title="kd_dashboard_daily_summaryをSupabase直読み中（GAS非経由・高速）">⚡ kd直読み中（${D.dailyKd.length}件）</span>`:`<span class="mut" style="font-size:11px">従来経路（シート/BQ）を使用中</span>`):''}
  </div>`+storeSegHtml();
  const aSegLabel={instore:'店内売上',lunch:'ランチ',dinner:'ディナー',delivery:'デリバリー'}[aSeg]||'';
  if(aSeg) h+=`<div class="note-box no-print" style="margin:4px 0 2px;padding:9px 13px;font-size:11.5px">ℹ️ 営業区分（${aSegLabel}）で絞り込み中は、レジ実績ではなく媒体別実データ（予約・POS媒体の名称から判定した区分）を集計しています。媒体が記録されていない売上は含まれないため、「全体」表示の合計とは一致しない場合があります。</div>`;
  h+=`<div class="panel"><div class="panel-head"><div><h3>${ml} の推移（${G==='day'?'日別':G==='week'?'週別':'月別'}・${B==='total'?'合計':B==='store'?'店舗別':'媒体別'}${aSegLabel?'・'+aSegLabel:''}）</h3>
    <div class="sub">${(s.getMonth()+1)}/${s.getDate()}〜${(e.getMonth()+1)}/${e.getDate()} ／ ${buckets.length}区間</div></div><div class="legend">${legend}</div></div>
    ${lineChart(buckets.map(b2=>b2.label),series,M)}</div>`;
  // 明細：前年重ね時は差異列＋最下段に合計差異
  const hasYoY=B==='total'&&S.aYoY&&series.length>=2;
  const diffTxt=(d2)=>`<span class="${d2>0?'pos':d2<0?'neg':'mut'}">${d2===0?'—':(d2>0?'+':'▲')+(M==='guests'?cnt(Math.abs(d2))+'人':yen(Math.abs(d2)))}</span>`;
  // 日別表示のときは、表示範囲ぶんの天気をまとめて取得（取得後に自動で再描画される）＋独立した天気列を出す
  const wxDays=buckets.filter(b2=>b2.dt).map(b2=>dayMs(b2.dt));
  const hasWx=wxDays.length>0;
  if(hasWx) ensureWeather(names, Math.min(...wxDays), Math.max(...wxDays));
  const yoyPct=(cur2,prev2)=>{ const yy=yoyStr(cur2,prev2); return `<td class="${yy.cls==='up'?'pos':yy.cls==='dn'?'neg':'mut'}">${yy.t.replace('前年比 ','')}</td>`; };
  h+=`<div class="panel"><div class="panel-head"><h3>明細</h3></div><div class="scroll-x"><table class="tbl"><thead><tr><th>期間</th>${hasWx?'<th>天気</th>':''}${series.map(x=>`<th>${esc(x.name)}</th>`).join('')}${hasYoY?'<th>差異（対前年）</th><th>前年比（％）</th>':''}</tr></thead><tbody>`;
  buckets.forEach((bk,i)=>{
    // 日別表示のときは、その日にイベントがあれば日付セルの下に小さく表示（🎪 会場：イベント名）
    let evTxt='';
    if(bk.dt){ const evs=eventsFor(dayMs(bk.dt),names); if(evs.length) evTxt=`<div style="font-size:10px;color:#7a6f9a;margin-top:2px;white-space:normal">🎪 ${esc(eventLineText(evs))}</div>`; }
    const dateCell=(bk.dt?mdwH(bk.dt):esc(bk.label))+evTxt;
    const wxTd=hasWx?`<td style="white-space:nowrap">${bk.dt?wxCell(wxGet(names[0],dayMs(bk.dt))):''}</td>`:'';
    h+=`<tr><td>${dateCell}</td>${wxTd}${series.map(x=>`<td>${fmtV(x.data[i])}</td>`).join('')}${hasYoY?`<td>${diffTxt(series[0].data[i]-series[1].data[i])}</td>${yoyPct(series[0].data[i],series[1].data[i])}`:''}</tr>`;
  });
  // 合計行（客単価は加重平均で算出）
  const totOf=(gp)=>val(gp.recs,dayMs(s),dayMs(e));
  const totals=groups.map(gp=>totOf(gp));
  const wxTotTd=hasWx?'<td></td>':'';
  if(hasYoY){
    const prevTot=val(dailyIn,dayMs(sub1y(s)),dayMs(sub1y(e)));
    h+=`<tr class="total"><td>合計</td>${wxTotTd}<td>${fmtV(totals[0])}</td><td>${fmtV(prevTot)}</td><td>${diffTxt(totals[0]-prevTot)}</td>${yoyPct(totals[0],prevTot)}</tr>`;
  } else {
    h+=`<tr class="total"><td>合計</td>${wxTotTd}${totals.map(v=>`<td>${fmtV(v)}</td>`).join('')}</tr>`;
  }
  h+=`</tbody></table></div></div>`;
  const yoyPctExp=(cur2,prev2)=>prev2>0?((cur2-prev2)/prev2*100).toFixed(1):'';
  EXPORT.push({ title:ml+'の推移', headers:['期間'].concat(hasWx?['天気']:[]).concat(series.map(x=>x.name)).concat(hasYoY?['差異(対前年)','前年比(%)']:[]),
    rows:buckets.map((bk,i)=>[bk.label].concat(hasWx?[bk.dt?wxText(wxGet(names[0],dayMs(bk.dt))):'']:[]).concat(series.map(x=>Math.round(x.data[i]))).concat(hasYoY?[Math.round(series[0].data[i]-series[1].data[i]),yoyPctExp(series[0].data[i],series[1].data[i])]:[])) });
  return h;
}

/* ---------------- 曜日別比較（第N週×曜日・前年対比・祝日は別枠） ---------------- */
function anaDowMonth(){
  if(S.aDowMonth){ const p=S.aDowMonth.split('-'); return new Date(+p[0],+p[1]-1,1); }
  const ref=D.refDate||new Date(); return new Date(ref.getFullYear(),ref.getMonth(),1);
}
function viewDowCompare(){
  const sc=scopeStores(); const selName=selStoreName();
  const names=selName?[selName]:sc; const nameSet=new Set(names);
  const M=S.aMetric||'sales';
  const ml=M==='sales'?'売上':(M==='guests'?'客数':'客単価');
  const fmtV=(v)=>v==null?'—':(M==='guests'?cnt(v)+'人':yen(v));
  const m0=anaDowMonth(); const y=m0.getFullYear(), m=m0.getMonth();
  const ref=D.refDate||new Date();
  const maxT=D.maxDate?dayMs(D.maxDate):dayMs(ref);
  const mLabel=y+'年 '+(m+1)+'月';
  const defMonth=ref.getFullYear()+'-'+String(ref.getMonth()+1).padStart(2,'0');

  // 集計：日ごとに {sales,guests} を当年・前年同月で作る
  const dayAgg=(yy,mm)=>{
    const ld=new Date(yy,mm+1,0).getDate(); const out=[];
    for(let d2=1;d2<=ld;d2++){
      const t=dayMs(new Date(yy,mm,d2));
      let sl=0,g=0;
      for(const r2 of D.daily){ if(r2.t===t&&nameSet.has(r2.store)){ sl+=r2.sales; g+=r2.guests; } }
      out.push({ d:d2, dt:new Date(yy,mm,d2), t, sl, g });
    }
    return out;
  };
  const curDays=dayAgg(y,m), prvDays=dayAgg(y-1,m);
  const vOf=(o)=>o?(M==='sales'?o.sl:(M==='guests'?o.g:(o.g>0?o.sl/o.g:null))):null;

  // 曜日キー：祝日は「祝」に分離（土日でも祝日優先）
  const dowKey=(dt)=>isJpHoliday(dt)?7:dt.getDay();   // 0-6=日〜土, 7=祝
  const DOW_LB=['日','月','火','水','木','金','土','祝'];
  const ORDER=[1,2,3,4,5,6,0,7];                       // 月→日→祝 の表示順

  // ① 曜日別サマリー（当月 vs 前年同月）
  const sum9=()=>({sl:0,g:0,n:0});
  const curBy={},prvBy={};
  // 実績のある日だけ集計（定休日・未来日・データ未取込日は日数に含めない）
  curDays.forEach(o=>{ if(o.t>maxT||(o.sl===0&&o.g===0))return; const k=dowKey(o.dt); (curBy[k]=curBy[k]||sum9()); curBy[k].sl+=o.sl; curBy[k].g+=o.g; curBy[k].n++; });
  prvDays.forEach(o=>{ if(o.sl===0&&o.g===0)return; const k=dowKey(o.dt); (prvBy[k]=prvBy[k]||sum9()); prvBy[k].sl+=o.sl; prvBy[k].g+=o.g; prvBy[k].n++; });
  const aggV=(o)=>o?(M==='sales'?o.sl:(M==='guests'?o.g:(o.g>0?o.sl/o.g:null))):null;
  const avgV=(o)=>o&&o.n>0?(M==='spend'?aggV(o):(aggV(o)||0)/o.n):null;

  let h=`
  <div class="ctrl-bar no-print">
    <div class="seg">${[['trend','推移'],['dow','曜日別比較']].map(([k,l])=>`<button class="${(S.aView||'trend')===k?'on':''}" onclick="App.set('aView','${k}')">${l}</button>`).join('')}</div>
    <div class="seg">${[['sales','売上'],['guests','客数'],['spend','客単価']].map(([k,l])=>`<button class="${M===k?'on':''}" onclick="App.set('aMetric','${k}')">${l}</button>`).join('')}</div>
    ${ymSelect('aDowMonth', y, m)}
    <span class="period-label">${mLabel} vs 前年同月（${y-1}年${m+1}月）</span>
  </div>`+storeSegHtml();

  h+=`<div class="panel"><div class="panel-head"><div><h3>曜日別 ${ml}比較（${mLabel}）</h3>
    <div class="sub">祝日は曜日に含めず「祝」として別集計 ／ 1日平均で前年同月と比較</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>曜日</th><th>今年 合計</th><th>日数</th><th>今年 1日平均</th><th>前年 1日平均</th><th>前年比</th></tr></thead><tbody>`;
  const expDow=[];
  ORDER.forEach(k=>{
    const c=curBy[k], p=prvBy[k];
    if(!c&&!p) return;
    const ca=avgV(c), pa=avgV(p);
    const yy=(ca!=null&&pa>0)?yoyStr(ca,pa,''):{t:'—',cls:'mut'};
    const red=k===0||k===6||k===7;
    h+=`<tr><td><span class="${red?'wd-hol':''}" style="font-weight:700">${DOW_LB[k]}</span></td>
      <td>${c?fmtV(aggV(c)):'—'}</td><td>${c?c.n+'日':'—'}</td>
      <td style="font-weight:700">${ca!=null?fmtV(ca):'—'}</td><td class="mut">${pa!=null?fmtV(pa):'—'}</td>
      <td class="${yy.cls==='up'?'pos':yy.cls==='dn'?'neg':'mut'}">${yy.t}</td></tr>`;
    expDow.push([DOW_LB[k],c?Math.round(aggV(c)||0):'',c?c.n:'',ca!=null?Math.round(ca):'',pa!=null?Math.round(pa):'',yy.t]);
  });
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:'曜日別'+ml+'比較（'+mLabel+'）', headers:['曜日','今年合計','日数','今年1日平均','前年1日平均','前年比'], rows:expDow });

  // ② 第N週 × 曜日 マトリクス（前年は同月同週・同曜日ブロックと比較）
  const wkIdx=(d2)=>Math.min(4,Math.floor((d2-1)/7));
  const cellPut=(map,o)=>{ if(o.sl===0&&o.g===0)return; const k=wkIdx(o.d)+'|'+dowKey(o.dt); (map[k]=map[k]||{sl:0,g:0,n:0}); map[k].sl+=o.sl; map[k].g+=o.g; map[k].n++; };
  const curCell={},prvCell={};
  curDays.forEach(o=>{ if(o.t<=maxT) cellPut(curCell,o); });
  prvDays.forEach(o=>cellPut(prvCell,o));
  h+=`<div class="panel"><div class="panel-head"><div><h3>週×曜日 ${ml}マトリクス（${mLabel}）</h3>
    <div class="sub">上段=今年 ／ 下段=前年比（前年同月の同じ週・同じ曜日と比較）。祝日は「祝」列。第N週=1-7 / 8-14 / 15-21 / 22-28 / 29-末</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>週</th>${ORDER.map(k=>`<th><span class="${k===0||k===6||k===7?'wd-hol':''}">${DOW_LB[k]}</span></th>`).join('')}</tr></thead><tbody>`;
  const expMx=[];
  for(let w=0;w<5;w++){
    const sd=w*7+1, ld=new Date(y,m+1,0).getDate();
    if(sd>ld) break;
    const ed=w<4?Math.min(sd+6,ld):ld;
    let row=`<tr><td style="font-weight:700;white-space:nowrap">第${w+1}週<br><span class="mut" style="font-size:10px">${m+1}/${sd}〜${ed}</span></td>`;
    const expRow=['第'+(w+1)+'週('+(m+1)+'/'+sd+'〜'+ed+')'];
    ORDER.forEach(k=>{
      const c=curCell[w+'|'+k], p=prvCell[w+'|'+k];
      const cv=aggV(c), pv2=aggV(p);
      if(cv==null&&pv2==null){ row+='<td class="mut">—</td>'; expRow.push(''); return; }
      const yy=(cv!=null&&pv2>0)?yoyStr(cv,pv2,''):null;
      row+=`<td>${cv!=null?fmtV(cv):'<span class="mut">—</span>'}${yy?`<br><span class="${yy.cls==='up'?'pos':yy.cls==='dn'?'neg':'mut'}" style="font-size:10.5px">${yy.t}</span>`:(pv2!=null?`<br><span class="mut" style="font-size:10.5px">前年 ${fmtV(pv2)}</span>`:'')}</td>`;
      expRow.push((cv!=null?Math.round(cv):'')+(yy?' ('+yy.t+')':''));
    });
    h+=row+'</tr>'; expMx.push(expRow);
  }
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:'週×曜日'+ml+'マトリクス（'+mLabel+'）', headers:['週'].concat(ORDER.map(k=>DOW_LB[k])), rows:expMx });
  return h;
}

// A-p1a キャッシュ優先＋裏で更新（2026-09-02追加・実装指示書_脱GAS移行_Phase0-1 §2）: 汎用ヘルパー。
// パラメータが変わるたび（店舗・期間切替等）に画面が一度真っ白の「読み込み中…」に戻っていたのが
// 「タブ移動が遅い」体感の主因だった。localStorageにキー単位で前回の結果を残しておき、
// 新しいキーへ切り替わった瞬間はまず「前回（別条件）の結果」をそのまま出し続け、裏で新しい
// データを取りに行って届き次第すり替える（真っ白にしない・体感を0秒にする）。
const CACHE_TTL_MS=30*60*1000; // 30分より古いキャッシュは初期表示に使わない（さすがに古すぎる）
// 2026-12-17 TK-192: 控えには利用者の番号(ポータルのuid・メール等は入れない)を付け、違う人・分からないときは使わない（ログアウトせずに切れた/閉じた後に別の人が開いても前の人の数字が出ない）
function cacheUser_(){ try{ const s=portalSession(); if(!s||!s.at) return ''; const b=String(s.at).split('.')[1].replace(/-/g,'+').replace(/_/g,'/'); const j=JSON.parse(decodeURIComponent(escape(atob(b+'==='.slice((b.length+3)%4))))); return j&&j.sub?String(j.sub):''; }catch(e){ return ''; } }   // いまのログインのユーザー番号(JWTのsub)だけを使う
function cacheLoad_(key){
  try{
    const raw=localStorage.getItem('toriCache_'+key);
    if(!raw) return null;
    const o=JSON.parse(raw);
    if(!o||typeof o.t!=='number'||Date.now()-o.t>CACHE_TTL_MS) return null;
    const u=cacheUser_(); if(!u||o.u!==u) return null;
    return o.data;
  }catch(e){ return null; }
}
function cacheSave_(key, data){
  try{ localStorage.setItem('toriCache_'+key, JSON.stringify({ data, t:Date.now(), u:cacheUser_() })); }catch(e){ /* 容量超過等は無視（キャッシュ無しで従来どおり動く） */ }
}

/* ---------------- 明細分析（BigQuery連携：時間帯別・商品別） ---------------- */
// D.extra の中から、キー名に候補語を含むシート（生の2次元配列）を取り出す
function extraSheet(...cands){
  for(const key in (D.extra||{})){
    if(cands.some(c=>String(key).indexOf(c)>=0)) return D.extra[key];
  }
  return null;
}
// 見出し行があれば飛ばして {header, rows} を返す（col1が数値なら見出し無しとみなす）
function parseGrid(rows){
  if(!Array.isArray(rows)||!rows.length) return {header:[], data:[]};
  const first=rows[0].map(x=>String(x==null?'':x).trim());
  const looksHeader = first.length>1 && isNaN(Number(String(first[1]).replace(/[,¥]/g,'')));
  return { header:looksHeader?first:[], data:looksHeader?rows.slice(1):rows };
}
// 見出し配列から候補名の列インデックスを返す（見つからなければ-1）
function hcol(header, ...names){ if(!header)return -1; for(const nm of names){ const i=header.findIndex(x=>String(x).trim().toLowerCase()===String(nm).toLowerCase()); if(i>=0)return i; } return -1; }
// 明細分析の対象期間（S.dPeriod等）→ {from,to,label}
function detailRange(){
  const ref=D.refDate||new Date();
  const pI=(s)=>{const p=String(s).split('-');return new Date(+p[0],+p[1]-1,(p[2]?+p[2]:1));};
  const fmt=(d)=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const P=S.dPeriod||'month';
  let s,e,label;
  if(P==='day'){ const d=S.dDay?pI(S.dDay):new Date(ref.getFullYear(),ref.getMonth(),ref.getDate()); s=d;e=d; label=mdw(d); }
  else if(P==='week'){
    const m0=S.dMonth?pI(S.dMonth+'-01'):new Date(ref.getFullYear(),ref.getMonth(),1);
    const y=m0.getFullYear(),m=m0.getMonth(),ld=new Date(y,m+1,0).getDate();
    const idx=(S.dWeekIdx!=null)?S.dWeekIdx:0; const sd=idx*7+1, ed=idx<4?Math.min(sd+6,ld):ld;
    s=new Date(y,m,sd); e=new Date(y,m,ed); label=y+'年'+(m+1)+'月 第'+(idx+1)+'週';
  }
  else if(P==='month'){ const m0=S.dMonth?pI(S.dMonth+'-01'):new Date(ref.getFullYear(),ref.getMonth(),1);
    s=new Date(m0.getFullYear(),m0.getMonth(),1); e=new Date(m0.getFullYear(),m0.getMonth()+1,0); label=m0.getFullYear()+'年'+(m0.getMonth()+1)+'月'; }
  else if(P==='year'){ const y=+(S.dYear||ref.getFullYear()); s=new Date(y,0,1); e=(y===ref.getFullYear())?new Date(ref.getFullYear(),ref.getMonth(),ref.getDate()):new Date(y,11,31); label=y+'年'; }
  else { s=S.dStart?pI(S.dStart):addD(ref,-29); e=S.dEnd?pI(S.dEnd):new Date(ref.getFullYear(),ref.getMonth(),ref.getDate()); if(dayMs(s)>dayMs(e)){const t=s;s=e;e=t;} label=(s.getMonth()+1)+'/'+s.getDate()+'〜'+(e.getMonth()+1)+'/'+e.getDate(); }
  return { from:fmt(s), to:fmt(e), label };
}
// BQに明細（期間・店舗絞り）を問い合わせ。キーで重複取得を防ぎ、取得後にrender。
// A-p1a対応（2026-09-02）: キーが変わった瞬間に画面を空にせず、まずlocalStorageの前回結果
// （無ければ直前に表示していたデータをそのまま）を出し続けながら裏で取りに行く。
function fetchDetailKey_(){
  const r=detailRange(); const seg=(S.dSegment==='lunch'||S.dSegment==='dinner')?S.dSegment:'';
  return 'detail|'+[r.from,r.to,S.dStore,S.dBasis||'checkout',seg].join('|');
}
// ===== 明細タブのkd直読み（F2・2026-10-05・レーンP回答書 §3 kind:'detail'）=====
// 日次分解(kd_detail_item_daily/hour_daily)をサーバー側RPCで期間集計して返す。GAS(BigQuery)を通さない。
// 既定ON（2026-10-05 全体/ランチ/ディナー×9月・10月で旧bqDetailと完全一致を確認）。
// 対象外（従来経路のみ）: 集計基準 order/arrival、時間帯×商品(hourItem)。
const DETAIL_KD_=(()=>{ try{ return localStorage.getItem('detail_kd')!=='0'; }catch(e){ return true; } })();   // 既定ON（突合一致を確認済み 2026-10-05）。旧(GAS)へ戻す: localStorage.setItem('detail_kd','0')
function storeIdByName_(name){
  if(!D.home||!D.home.stores) return null;
  const hit=D.home.stores.find(s=>s.storeName===name); return hit?hit.storeId:null;
}
async function detailKdCall_(r, daypart, storeName){
  const jwt=await portalAccessToken().catch(()=>null); if(!jwt) throw new Error('統合アカウント未連携');
  const body={ kind:'detail', from:r.from, to:r.to, daypart, basis:'excl', limit:3000 };
  if(storeName&&storeName!=='all'){ const id=storeIdByName_(storeName); if(!id) throw new Error('店舗IDが不明: '+storeName); body.store_ids=[id]; }
  const res=await fetch(DASH_SUMMARY_API_URL,{ method:'POST', headers:{ 'Content-Type':'application/json', apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt }, body:JSON.stringify(body) });
  const d=await res.json().catch(()=>null);
  if(!res.ok||!d||d.ok===false) throw new Error((d&&d.error)||('http_'+res.status));
  const o=d.detail||d; (window.__detailKdDbg=window.__detailKdDbg||[]).push({ body, scope:d.scope||null, nStores:(o.stores||[]).length, nItems:(o.items||[]).length, nHours:(o.hours||[]).length, meta:o.meta||null, keys:Object.keys(d) });
  return o;
}
// 旧bqDetailと同じ形（[見出し,行...]）へ。店舗別の客数・組数・売上はレジ実績(D.daily)へ差し替え、区分指定時は会計数比で按分（旧経路のフォールバックと同じ考え方）。
function detailKdAdapt_(o, oAll, r, seg){
  const fromT=parseDateStr(r.from), toT=parseDateStr(r.to);
  const real={};
  (D.daily||[]).forEach(x=>{ if(x.t<fromT||x.t>toT) return; const a=real[x.store]||(real[x.store]={sales:0,guests:0,groups:0}); a.sales+=x.sales||0; a.guests+=x.guests||0; a.groups+=(x.groups!=null?x.groups:0); });
  // 区分指定時、旧bqDetailは stg_media(DB_媒体分類)の実データを優先して使う → 画面側の媒体データ(D.media)で同じ基準にする（無ければ会計数比で按分）
  const segMedia={};
  if(seg&&D.media&&D.media.length){
    const want=seg==='lunch'?'ランチ':null;
    D.media.forEach(m=>{ if(m.t<fromT||m.t>toT) return; const sg=mediaClassOf(m.media).seg; if(sg==='デリバリー') return;
      const isL=(sg==='ランチ'); if(want?!isL:isL) return;
      const a=segMedia[m.store]||(segMedia[m.store]={sales:0,guests:0,groups:0}); a.sales+=m.net||0; a.guests+=m.guests||0; a.groups+=m.groups||0; });
  }
  const allBy={}; ((oAll&&oAll.stores)||[]).forEach(x=>{ allBy[x.store_id]=x; });
  const stores=[['店舗','sales','sales_excl','checks','guests','drink','karaoke','food']];
  (o.stores||[]).forEach(x=>{
    const nm=storeNameById_(x.store_id)||''; if(!nm) return;
    let excl=Number(x.sales_excl||0), checks=Number(x.checks||0), guests=Number(x.guests_otoshi||0);
    const rawExcl=excl; const rl=real[nm];
    const sm=segMedia[nm];
    if(seg&&sm&&(sm.guests>0||sm.sales>0)){ excl=sm.sales; checks=sm.groups; guests=sm.guests; }
    else if(rl&&rl.sales>0){
      if(seg&&allBy[x.store_id]){
        const al=allBy[x.store_id]; const rc=Number(al.checks||0), re=Number(al.sales_excl||0);
        if(rc>0&&re>0){ checks=rl.groups*(Number(x.checks||0)/rc); guests=rl.guests*(Number(x.checks||0)/rc); excl=rl.sales*(rawExcl/re); }
      } else { excl=rl.sales; checks=rl.groups||checks; guests=rl.guests; }
    }
    const sc=rawExcl>0?excl/rawExcl:1;
    stores.push([nm, Math.round(excl*1.1), Math.round(excl), Math.round(checks), Math.round(guests), Math.round(Number(x.drink_excl||0)*sc), Math.round(Number(x.karaoke_excl||0)*sc), Math.round(Number(x.food_excl||0)*sc)]);
  });
  const hour=[['hour','sales','sales_excl','checks','guests','qty']].concat((o.hours||[]).map(x=>[x.hour,Number(x.sales_incl||0),Number(x.sales_excl||0),Number(x.checks||0),Number(x.guests_otoshi||0),Number(x.qty||0)]));
  const item=[['menu','sales','sales_excl','qty']].concat((o.items||[]).map(x=>[x.item_name,Number(x.sales_incl||0),Number(x.sales_excl||0),Number(x.qty||0)]));
  return { hour, item, store:stores, hourItem:[], segment:seg||'' };
}
async function fetchDetailKd_(r, seg){
  const dp=seg||'all';
  const [o,oAll]=await Promise.all([ detailKdCall_(r,dp,S.dStore), seg?detailKdCall_(r,'all',S.dStore):Promise.resolve(null) ]);
  const out=detailKdAdapt_(o, oAll, r, seg); out.kdRaw={ o, oAll, r, seg }; return out;
}
function showTextReport_(title, text){
  const old=document.getElementById('perfRep'); if(old) old.remove();
  const d=document.createElement('div'); d.id='perfRep';
  d.style.cssText='position:fixed;inset:5% 5%;z-index:99999;background:#fff;border:2px solid #3d5163;border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:8px;box-shadow:0 8px 40px rgba(0,0,0,.35)';
  d.innerHTML='<div style="font-weight:700"></div><textarea readonly style="flex:1;font:12px/1.5 monospace;width:100%"></textarea><div><button class="icon-btn" id="perfRepClose">閉じる</button></div>';
  d.firstChild.textContent=title; d.querySelector('textarea').value=text;
  document.body.appendChild(d); d.querySelector('#perfRepClose').onclick=()=>d.remove();
}

// 🧪広告・目標突合（管理者のみ）: 旧(GAS シート)と新(kd)の 月×店舗 合計を並べ、差のある行だけ出す。全文を共有してください。
async function adTargetCompare_(){
  if(!S.auth||!S.auth.token){ toast('GAS未接続のため突合できません'); return; }
  toast('突合中…（GASを呼びます。しばらくお待ちください）');
  if(!Object.keys(D.storeAlias||{}).length){   // 店舗対応表(DB_店舗対応)がまだ読めていない＝画面と同じ店名解決ができないので、先に通常の読み込みを済ませる
    try{ await fetchData(true,{ exclude:HEAVY_KEYS.concat(['daily','PL','スポット人件費','借入返済元金','明細時間帯','明細商品','明細店舗','明細カバレッジ']) }); }catch(e){}
    if(!Object.keys(D.storeAlias||{}).length){ showTextReport_('🧪広告・目標突合（店舗対応表が読めません）', '店舗対応表(DB_店舗対応)を読み込めませんでした。画面を再読み込みして、数字が出そろってから（1〜2分後）もう一度押してください。'); return; }
  }
  const L=[]; L.push('【広告・目標 新旧突合】'+new Date().toLocaleString('ja-JP')+' app.js '+((document.querySelector('script[src*="app.js"]')||{}).src||'').replace(/^.*\//,''));
  const snap={ ad:D.ad, adfx:D.adfx, adSrc:D.adSrc, ex:D.adPlExclude, targets:D.targets, targetsM:D.targetsM, diag:Object.assign({},D.diag), rk:D.receivedKeys };
  let old=null;
  try{
    const callData=()=>api({ action:'data', token:S.auth.token, months:monthsWindow(), keys:'広告,広告効果,広告除外設定,目標,目標月次' }, 90000);
    let d=await callData();
    if(d&&!d.ok&&String(d.error||'').includes('unauthorized')){   // 裏のGASセッション切れ: 統合ログインから取り直して1回だけ再試行
      try{
        const at=await portalAccessToken().catch(()=>null);
        const r=at?await api({ action:'supalogin', stoken:at }):null;
        if(r&&r.ok&&r.token){ S.auth={ token:r.token, account:r.account, sso:true }; try{ localStorage.setItem(LS.sess, JSON.stringify(S.auth)); }catch(e){} S.gasSessionLost=false; d=await callData(); }
      }catch(e){}
    }
    if(!d||!d.ok){ L.push('GAS取得失敗: '+((d&&d.error)||'')); showTextReport_('🧪広告・目標突合（取得できず）', L.join('\n')); return; }
    ingestSheets(d.sheets||{}, true);
    old={ ad:D.ad, ex:D.adPlExclude, targets:D.targets, targetsM:D.targetsM, fx:D.adfx };
  }catch(e){ L.push('例外: '+e.message); }
  finally{ D.ad=snap.ad; D.adfx=snap.adfx; D.adSrc=snap.adSrc; D.adPlExclude=snap.ex; D.targets=snap.targets; D.targetsM=snap.targetsM; D.diag=snap.diag; D.receivedKeys=snap.rk; }
  if(!old){ showTextReport_('🧪広告・目標突合', L.join('\n')); return; }
  const nmK=(r)=>String(r.store_name||storeNameById_(r.store_id)||'').trim();
  const rng={ from:ymdStr(Date.now()-800*86400000).slice(0,7), to:ymdStr(Date.now()+370*86400000).slice(0,7) };
  const [kAd,kTm,kTd]=await Promise.all([ dashSummaryPaged_('ad',0,rng), dashSummaryPaged_('target',0,rng), dashSummaryPaged_('target_daily',0,rng) ]);
  if(!kAd||!kTm||!kTd){ L.push('kd取得失敗'); showTextReport_('🧪広告・目標突合（kd取得失敗）', L.join('\n')); return; }
  const ba=kdBuildAd_(kAd,nmK), bt=kdBuildTarget_(kTm,kTd,nmK);
  const kd={ ad:ba.ad, fx:ba.fx, ex:ba.ex, targets:bt.d, targetsM:bt.m };
  // 店舗名は画面と同じ解決(resolveStoreEx)で「表示名」にそろえてから比べる（（本店）/ 本店 などの表記ゆれを吸収）
  const own=(n)=>{ const r=resolveStoreEx(n); return r?r.own:'?'+n; };
  [old,kd].forEach(x=>{ x.ad=x.ad.map(r=>Object.assign({},r,{store:own(r.store)})); x.fx=x.fx.map(r=>Object.assign({},r,{store:own(r.store)})); x.targets=x.targets.map(r=>Object.assign({},r,{store:own(r.store)})); x.targetsM=x.targetsM.map(r=>Object.assign({},r,{store:own(r.store)})); });
  { const sa=D.storeAlias||{}, sp=D.storeParent||{}; const hit=(o)=>Object.keys(o).filter(k=>/匠味|彩|鶏武者|黒霧屋|新横浜/.test(k+o[k])).map(k=>'  '+k+' → '+o[k]);
    L.push('【画面が使う店舗対応表(DB_店舗対応)】'); hit(sa).forEach(x=>L.push(x)); L.push('【店舗親子(DB_店舗親子)】'); hit(sp).forEach(x=>L.push(x));
    const samp=['鶏武者（新横浜）','匠味（新横浜）','黒霧屋（新横浜）','彩（新横浜）']; L.push('【旧GASの店名→画面の表示名】'); samp.forEach(n=>{ const r=resolveStoreEx(n); L.push('  '+n+' → '+(r?r.own+'（親:'+r.parent+'）':'解決できず')); }); }
  L.push('kd行数: 広告='+kAd.length+' 目標月次='+kTm.length+' 日別目標='+kTd.length);

  const ym=(t)=>ymdStr(t).slice(0,7);
  const agg=(rows,keyf,valf)=>{ const m={}; (rows||[]).forEach(r=>{ const k=keyf(r); m[k]=(m[k]||0)+valf(r); }); return m; };
  const cmp=(title,a,b)=>{
    const keys=[...new Set(Object.keys(a).concat(Object.keys(b)))].sort(); let diff=0; const out=[];
    keys.forEach(k=>{ const x=Math.round(a[k]||0), y=Math.round(b[k]||0); if(Math.abs(x-y)>0){ diff++; out.push('  '+k+'  旧(GAS)='+x+'  新(kd)='+y+'  差='+(y-x)); } });
    L.push(''); L.push('■'+title+'  行数 旧='+Object.keys(a).length+' 新='+Object.keys(b).length+'  差のある行='+diff); out.slice(0,60).forEach(x=>L.push(x)); if(out.length>60) L.push('  …ほか'+(out.length-60)+'行');
  };
  cmp('広告費 月×店舗', agg(old.ad,r=>ym(r.t)+' '+r.store,r=>r.cost), agg(kd.ad,r=>ym(r.t)+' '+r.store,r=>r.cost));
  cmp('広告費 月×店舗×媒体', agg(old.ad,r=>ym(r.t)+' '+r.store+' '+r.media,r=>r.cost), agg(kd.ad,r=>ym(r.t)+' '+r.store+' '+r.media,r=>r.cost));
  cmp('広告効果 ネット予約組数 月×店舗', agg(old.fx,r=>ym(r.t)+' '+r.store,r=>r.grp), agg(kd.fx,r=>ym(r.t)+' '+r.store,r=>r.grp));
  const exSet=(x)=>{ const o={}; (x?[...x]:[]).forEach(k=>{ o[k]=1; }); return o; };
  cmp('広告除外設定(店舗×月の数)', exSet(old.ex), exSet(kd.ex));
  cmp('売上目標 月×店舗(日別目標の合計)', agg(old.targets,r=>ym(r.t)+' '+r.store,r=>r.goal), agg(kd.targets,r=>ym(r.t)+' '+r.store,r=>r.goal));
  cmp('目標月次 PA率', agg(old.targetsM,r=>ym(r.t)+' '+r.store,r=>r.pa*1000), agg(kd.targetsM,r=>ym(r.t)+' '+r.store,r=>r.pa*1000));
  cmp('目標月次 社員率', agg(old.targetsM,r=>ym(r.t)+' '+r.store,r=>r.emp*1000), agg(kd.targetsM,r=>ym(r.t)+' '+r.store,r=>r.emp*1000));
  cmp('目標月次 原価率', agg(old.targetsM,r=>ym(r.t)+' '+r.store,r=>r.cost*1000), agg(kd.targetsM,r=>ym(r.t)+' '+r.store,r=>r.cost*1000));
  cmp('目標月次 ダイニー点数', agg(old.targetsM,r=>ym(r.t)+' '+r.store,r=>r.dinii), agg(kd.targetsM,r=>ym(r.t)+' '+r.store,r=>r.dinii));
  cmp('目標月次 口コミ件数', agg(old.targetsM,r=>ym(r.t)+' '+r.store,r=>r.review), agg(kd.targetsM,r=>ym(r.t)+' '+r.store,r=>r.review));
  L.push(''); L.push('差が0の項目は一致です。kd直読みの既定: 広告='+(KD_AD_?'ON':'OFF')+' 目標='+(KD_TARGET_?'ON':'OFF'));
  showTextReport_('🧪広告・目標 新旧突合（全文コピーして共有してください）', L.join('\n'));
}
// 🧪新旧突合: 今の条件（期間・店舗・区分）で 旧bqDetail(GAS) と 新kd を並べて差を出す。全文をそのまま共有してください。
async function detailCompare_(){
  const r=detailRange(); const seg=(S.dSegment==='lunch'||S.dSegment==='dinner')?S.dSegment:'';
  const L=['期間 '+r.from+'〜'+r.to+' / 店舗 '+S.dStore+' / 区分 '+(seg||'全体'), '（旧=GAS bqDetail、新=kd。差は 新−旧）',''];
  let oldD=null,newD=null; window.__detailKdDbg=[];
  try{ oldD=await api({ action:'bqDetail', token:S.auth.token, from:r.from, to:r.to, store:S.dStore, basis:'checkout', segment:seg }, 120000); }catch(e){ L.push('旧の取得失敗: '+(e.message||e)); }
  try{ newD=await fetchDetailKd_(r,seg); }catch(e){ L.push('新の取得失敗: '+(e.message||e)); }
  if(!oldD||!oldD.ok||!newD){ showTextReport_('🧪新旧突合（取得できず）', L.join('\n')+'\n旧ok='+(oldD&&oldD.ok)); return; }
  const rows=(a)=>{ const H=a[0]||[]; return a.slice(1).map(x=>{ const o={}; H.forEach((h,i)=>{ o[String(h)]=x[i]; }); return o; }); };
  const n=v=>Math.round(Number(v)||0);
  const cmp=(label,a,b)=>{ const d=n(b)-n(a); return label+': 旧 '+n(a).toLocaleString()+' / 新 '+n(b).toLocaleString()+' / 差 '+d.toLocaleString()+(n(a)?' ('+(d/n(a)*100).toFixed(2)+'%)':''); };
  const so=rows(oldD.store||[]), sn=rows(newD.store||[]);
  L.push('■ 店舗別');
  const names=[...new Set(so.map(x=>x['店舗']).concat(sn.map(x=>x['店舗'])))];
  names.forEach(nm=>{ const a=so.find(x=>x['店舗']===nm)||{}, b=sn.find(x=>x['店舗']===nm)||{};
    L.push(' '+nm); ['sales_excl','checks','guests','drink','food','karaoke'].forEach(k=>L.push('   '+cmp(k,a[k],b[k]))); });
  const ho=rows(oldD.hour||[]), hn=rows(newD.hour||[]);
  const sum=(arr,k)=>arr.reduce((s,x)=>s+(Number(x[k])||0),0);
  L.push('','■ 時間帯別（合計）'); ['sales_excl','checks','guests','qty'].forEach(k=>L.push(' '+cmp(k,sum(ho,k),sum(hn,k))));
  L.push(' 時間帯の行数: 旧 '+ho.length+' / 新 '+hn.length);
  const io=rows(oldD.item||[]), inn=rows(newD.item||[]);
  L.push('','■ 商品別'); L.push(' 商品数: 旧 '+io.length+' / 新 '+inn.length); L.push(' '+cmp('売上税抜合計',sum(io,'sales_excl'),sum(inn,'sales_excl'))); L.push(' '+cmp('出数合計',sum(io,'qty'),sum(inn,'qty')));
  L.push(' 上位10（旧）: '+io.slice(0,10).map(x=>x.menu+'='+n(x.sales_excl)).join(' / '));
  L.push(' 上位10（新）: '+inn.slice(0,10).map(x=>x.menu+'='+n(x.sales_excl)).join(' / '));
  L.push('','■ 通信内容（デバッグ）'); (window.__detailKdDbg||[]).forEach(x=>L.push(' '+JSON.stringify(x)));
  showTextReport_('🧪明細 新旧突合（全文コピーして共有してください）', L.join('\n'));
}
async function fetchDetail(){
  if(!S.auth||!S.auth.token) return;
  const r=detailRange(); const seg=(S.dSegment==='lunch'||S.dSegment==='dinner')?S.dSegment:'';
  const key=fetchDetailKey_();
  if(D.detailKey===key && D.detailData && !D.detailLoading) return;
  if(D.detailLoading===key) return;
  if(D.detailKey!==key){
    // 新しい条件＝まだ何も持っていない。localStorageに前回結果があれば即座に「参考表示」として出す
    // （無ければ、直前に表示していた別条件のデータをそのまま残す＝App側でtrueにするkeyチェックで
    // 「更新中」ラベルを出す。どちらも真っ白の「読み込み中…」より体感が良い）。
    const cached=cacheLoad_(key);
    if(cached){ D.detailData=cached; D.detailKey=key; D.detailStaleKey=key; render(); }
    else { D.detailStaleKey=D.detailKey||null; }
  }
  D.detailLoading=key;
  render(); // 「更新中」バッジを即座に出す
  try{
    if(DETAIL_KD_&&(S.dBasis||'checkout')==='checkout'){   // F2: kd直読み（失敗時は従来のGAS経路へ）
      try{
        const kd=await fetchDetailKd_(r,seg);
        if(D.detailLoading!==key) return;
        D.detailData=kd; D.detailKey=key; D.detailStaleKey=null; D.detailLoading=''; render(); return;
      }catch(ek){ logApiPerf_('detail_kd', 0, false, String(ek&&ek.message||ek).slice(0,40)); }
    }
    const d=await api({ action:'bqDetail', token:S.auth.token, from:r.from, to:r.to, store:S.dStore, basis:S.dBasis||'checkout', segment:seg });
    if(D.detailLoading!==key) return; // 途中でさらに別条件へ切り替わっていたら、この結果は捨てる（古い結果で上書きしない）
    if(d&&d.ok){
      D.detailData={ hour:d.hour||[], item:d.item||[], store:d.store||[], hourItem:d.hourItem||[], segment:d.segment||'' };
      D.detailKey=key; D.detailStaleKey=null; cacheSave_(key, D.detailData);
    } else { D.detailData={ hour:[], item:[], store:[], hourItem:[], err:(d&&d.error)||'取得失敗' }; D.detailKey=key; D.detailStaleKey=null; }
  }catch(e){
    if(D.detailLoading!==key) return;
    D.detailData={ hour:[], item:[], store:[], hourItem:[], err:String(e.message||e) }; D.detailKey=key; D.detailStaleKey=null;
  }
  D.detailLoading=''; render();
}
function viewDetail(){
  // 権限：全店アクセスでないアカウントは担当店舗のみ。担当が複数あるマネージャー等は
  // 'all'（担当店舗合算）も選べる。担当が1店だけのアカウントはその1店に固定する。
  const allowed=scopeStores();
  const fullAccess=allowed.length>=allStores().length;
  const canAgg=fullAccess||allowed.length>1;   // 合算（全店／担当店舗合算）を選べるか
  if(S.dStore==='all'){ if(!canAgg) S.dStore=allowed[0]||'all'; }
  else if(!fullAccess && !allowed.includes(S.dStore)) S.dStore=canAgg?'all':(allowed[0]||'all');
  const stores=fullAccess?allStores():allowed;
  const taxExcl=(S.detailTax||'excl')==='excl'; const taxLb=taxExcl?'税別':'税込';
  const seg=(S.dSegment==='lunch'||S.dSegment==='dinner')?S.dSegment:'';
  const r=detailRange(); const key=fetchDetailKey_();
  if(S.dSegment!=='delivery') fetchDetail(); // 必要なら取得（キー一致なら何もしない。デリバリー表示中はPOS明細は不要）
  const ref=D.refDate||new Date();
  const defMonth=ref.getFullYear()+'-'+String(ref.getMonth()+1).padStart(2,'0');
  const P=S.dPeriod||'month';
  const pm=(S.dMonth||defMonth).split('-'); const py=+pm[0], pmo=+pm[1]-1;
  let picker='';
  if(P==='day') picker=`<input type="date" value="${S.dDay||defMonth+'-'+String(ref.getDate()).padStart(2,'0')}" onchange="App.set('dDay',this.value)">`;
  else if(P==='week') picker=`${ymSelect('dMonth',py,pmo)}<span class="seg">${[0,1,2,3,4].map(i=>`<button class="${(S.dWeekIdx||0)===i?'on':''}" onclick="App.set('dWeekIdx',${i})">第${i+1}週</button>`).join('')}</span>`;
  else if(P==='month') picker=ymSelect('dMonth',py,pmo);
  else if(P==='year'){ const ys=D.daily.map(x=>new Date(x.t).getFullYear()).filter(v=>v>2000); ys.push(ref.getFullYear()); const mn=Math.min(...ys),mx=Math.max(...ys); const yy=[]; for(let v=mn;v<=mx;v++)yy.push(v); picker=`<select class="ym-pick" onchange="App.set('dYear',this.value)">${yy.map(v=>`<option value="${v}" ${String(S.dYear||ref.getFullYear())===String(v)?'selected':''}>${v}年</option>`).join('')}</select>`; }
  else picker=`<input type="date" value="${S.dStart}" onchange="App.set('dStart',this.value)"> 〜 <input type="date" value="${S.dEnd}" onchange="App.set('dEnd',this.value)">`;
  const aggOpt=fullAccess?`<option value="all" ${S.dStore==='all'?'selected':''}>全店</option>`
    :(allowed.length>1?`<option value="all" ${S.dStore==='all'?'selected':''}>担当店舗（一覧）</option>`:'');
  const storeOpts=aggOpt+stores.map(s=>`<option ${S.dStore===s?'selected':''}>${esc(s)}</option>`).join('');
  let h=`<div class="ctrl-bar no-print">
    <select onchange="App.set('dStore',this.value)" style="font-weight:700">${storeOpts}</select>
    <div class="seg">${[['day','日'],['week','週'],['month','月'],['year','年'],['custom','期間指定']].map(([k,l])=>`<button class="${P===k?'on':''}" onclick="App.set('dPeriod','${k}')">${l}</button>`).join('')}</div>
    ${picker}
    <div class="seg">${[['excl','税別'],['incl','税込']].map(([k,l])=>`<button class="${(S.detailTax||'excl')===k?'on':''}" onclick="App.set('detailTax','${k}')">${l}</button>`).join('')}</div>
    <select onchange="App.set('dSegment',this.value)" title="時間帯で判定（設定は⚙DB_営業時間の「昼の部」閉店時刻を流用。未設定店舗は既定16時）">
      <option value="" ${!seg?'selected':''}>営業区分：全体</option>
      <option value="lunch" ${seg==='lunch'?'selected':''}>営業区分：ランチ</option>
      <option value="dinner" ${seg==='dinner'?'selected':''}>営業区分：ディナー</option>
      <option value="delivery" ${S.dSegment==='delivery'?'selected':''}>営業区分：デリバリー</option>
    </select>
    <span class="period-label">${esc(r.label)} ／ ${S.dStore==='all'?(fullAccess?'全店':'担当店舗（一覧）'):esc(S.dStore)}（${taxLb}${seg?'・'+(seg==='lunch'?'ランチ':'ディナー'):''}）</span>
    ${isAdminRole()?`<button class="icon-btn" onclick="App.detailCompare()" title="旧(GAS)と新(kd)の数字を並べて比べます">🧪新旧突合</button>`:''}
  </div>
  <div class="note-box no-print" style="margin:4px 0 2px;padding:9px 13px;font-size:11.5px">ℹ️ ${seg?'営業区分（ランチ/ディナー）で絞り込み中の上部サマリー・店舗別テーブルは、レジ実績（同期済みの期間）を、POS明細（dinii）から算出した「その区分の構成比」で按分した数字です（fact_daily_storeが日別合計のみでランチ/ディナー別を持たないため。全体の実績合計とは一致しますが、明細側の推定精度の影響は受けます）。ランチ/ディナーの境目は、店舗×曜日ごとに予約タブの「営業時間」設定を見て判定します（例：土日は夜の部のみの店舗なら、その曜日は終日ディナー扱い。曜日設定が無い店舗は昼の部の閉店時刻、丸ごと未設定の店舗は16:00を既定値として使用。祝日の特別営業は今回は未対応で通常の曜日と同じ扱いです）。時間帯別・商品別の内訳は引き続きPOS明細からの推定です。':'上部サマリー・店舗別テーブルの売上/客数/組数は、レジ実績（同期済みの期間のみ）。時間帯別・商品別の内訳はPOS明細からの推定です（傾向・構成比を見る用）。'}</div>`;
  // 営業区分＝デリバリー: POS明細ではなくロケットナウ等のデリバリー注文明細（delivery-analysis.js）を、同じ店舗・期間で表示する（2026-10-06追加）
  if(S.dSegment==='delivery'){ return h+(window.DlvAn?DlvAn.view({ store:S.dStore||'all', from:r.from, to:r.to, label:r.label }):''); }
  // その日のイベント（「日」表示かつ特定店舗を選んでいるときだけ・その店舗対象のイベントのみ）。
  // 月/年/全店では出さない（多すぎ・対象外店舗のイベントが混じるため）。
  if(S.dPeriod==='day' && S.dStore && S.dStore!=='all'){
    const wt=dayMs(new Date(r.from));
    ensureWeather([S.dStore],wt,wt);
    const wx=wxGet(S.dStore,wt);
    if(wx){ const al=wxAlertOf(wx), a=al?WX_ALERT[al]:null, c=WX_CODES[wx.code]||{i:'',t:''};
      h+=`<div class="panel" style="border-left:3px solid ${a?a.bd:'#9dbcd6'};padding:12px 16px;margin:4px 0">
        <div style="font-size:12px;font-weight:700;color:#5c5348;margin-bottom:4px">${a?a.i:c.i} この日の天気${wx.future?'（予報）':''}</div>
        <div style="font-size:12.5px;color:#5c5348">${a?`<b style="color:${a.fg}">${esc(a.t)}</b> ／ `:''}${c.i} ${esc(c.t)}
          ${wx.tmax!=null?` ／ 最高 ${Math.round(wx.tmax)}℃`:''}${wx.tmin!=null?` ・最低 ${Math.round(wx.tmin)}℃`:''}
          ${wx.prec>0?` ／ 降水 ${wx.prec.toFixed(1)}mm`:''}${wx.wind>0?` ／ 最大風速 ${wx.wind.toFixed(1)}m/s`:''}${wx.gust>0?`（瞬間 ${wx.gust.toFixed(1)}m/s）`:''}</div></div>`; }
    const evs=eventsFor(dayMs(new Date(r.from)),[S.dStore]);
    if(evs.length){ h+=`<div class="panel" style="border-left:3px solid #7a6f9a;padding:12px 16px;margin:4px 0"><div style="font-size:12px;font-weight:700;color:#5c5348;margin-bottom:4px">🎪 この日のイベント</div>`+
      evs.map(e=>`<div style="font-size:12.5px;color:#5c5348;padding:2px 0">${e.venue?esc(e.venue)+'：':''}${esc(e.name)}${e.memo?' <span class="mut" style="font-size:11px">'+esc(e.memo)+'</span>':''}</div>`).join('')+`</div>`; } }
  if(!S.auth){ return h+`<div class="panel"><div class="empty">ログイン後、BigQueryの明細が表示されます</div></div>`; }
  // A-p1a: 今の条件(key)のデータがまだ無い場合でも、直前に見ていた別条件のデータ(D.detailStaleKey経由)が
  // あれば真っ白にせず「更新中」バッジ付きでそのまま出す。本当に何も無い時だけ従来の読み込み中表示。
  const isStale = D.detailKey!==key;
  if(isStale && !D.detailData){ return h+`<div class="panel"><div class="empty">読み込み中…（BigQuery集計）</div></div>`; }
  const updating = isStale || !!D.detailLoading;
  if(updating){ h+=`<div class="note-box no-print" style="margin:2px 0 6px;padding:6px 13px;font-size:11.5px;color:#8c8375">⏳ 更新中…（前回の結果を表示中）</div>`; }
  let dd=D.detailData;
  if(dd&&dd.kdRaw){ const k=dd.kdRaw; const re=detailKdAdapt_(k.o,k.oAll,k.r,k.seg); re.kdRaw=k; dd=re; }   // 媒体・日次データが後から届いても最新の基準で再計算
  if(dd.err){ return h+`<div class="panel"><div class="empty">取得エラー: ${esc(dd.err)}</div></div>`; }
  const salesAt=(H,row)=>{ const ie=hcol(H,'sales_excl'),is=hcol(H,'sales'); return num(row[taxExcl?(ie>=0?ie:is):(is>=0?is:ie)]); };

  // 店舗別（全店選択時）
  if(dd.store&&dd.store.length>1){ const H=dd.store[0]; const iChk=hcol(H,'checks'),iG=hcol(H,'guests'),iDr=hcol(H,'drink'),iKa=hcol(H,'karaoke'),iFo=hcol(H,'food');
    const hasBk=(iDr>=0&&iFo>=0);
    const recs=dd.store.slice(1).map(row=>({store:String(row[0]||'').trim(),sales:salesAt(H,row),checks:num(row[iChk]),guests:num(row[iG]),drink:num(row[iDr]),karaoke:num(row[iKa]),food:num(row[iFo])})).filter(x=>x.store).sort((a,b)=>b.sales-a.sales);
    if(recs.length){ const tot=recs.reduce((s,x)=>s+x.sales,0);
      const shr=(v,b)=>b>0?`<span style="color:#8c8375;font-size:10px">(${(v/b*100).toFixed(0)}%)</span>`:'';   // その店の売上に対する構成比
      const bkHead=hasBk?`<th>ドリンク</th><th>フード</th><th>カラオケ</th>`:'';
      h+=`<div class="panel"><div class="panel-head"><div><h3>店舗別 売上（${taxLb}）</h3>${hasBk?`<div class="sub">ドリンク/フード/カラオケは明細から推定（税別・コース1800円=ドリンク／サービス料50%案分）。( )内は各店売上に対する比率</div>`:''}</div></div><div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>売上</th>${bkHead}<th>会計数</th><th>客数</th><th>客単価</th><th>構成比</th></tr></thead><tbody>`;
      recs.forEach(x=>{ const bk=hasBk?`<td>${yen(x.drink)} ${shr(x.drink,x.sales)}</td><td>${yen(x.food)} ${shr(x.food,x.sales)}</td><td>${yen(x.karaoke)} ${shr(x.karaoke,x.sales)}</td>`:''; h+=`<tr><td>${shortStoreTd(x.store)}</td><td>${yen(x.sales)}</td>${bk}<td>${cnt(x.checks)}組</td><td>${cnt(x.guests)}人</td><td>${yen(x.guests>0?x.sales/x.guests:0)}</td><td>${tot>0?(x.sales/tot*100).toFixed(1):'—'}%</td></tr>`; });
      const sumD=recs.reduce((s,x)=>s+x.drink,0),sumF=recs.reduce((s,x)=>s+x.food,0),sumK=recs.reduce((s,x)=>s+x.karaoke,0);
      const bkTot=hasBk?`<td>${yen(sumD)} ${shr(sumD,tot)}</td><td>${yen(sumF)} ${shr(sumF,tot)}</td><td>${yen(sumK)} ${shr(sumK,tot)}</td>`:'';
      h+=`<tr class="total"><td>${fullAccess?'全店合計':'担当店舗 合計'}</td><td>${yen(tot)}</td>${bkTot}<td>${cnt(recs.reduce((s,x)=>s+x.checks,0))}組</td><td>${cnt(recs.reduce((s,x)=>s+x.guests,0))}人</td><td></td><td>100%</td></tr></tbody></table></div></div>`;
      const bkH=hasBk?['ドリンク','ドリンク比','フード','フード比','カラオケ','カラオケ比']:[];
      EXPORT.push({ title:'店舗別('+taxLb+')', headers:['店舗','売上',...bkH,'会計数','客数','客単価','構成比'], rows:recs.map(x=>[x.store,Math.round(x.sales),...(hasBk?[Math.round(x.drink),(x.sales>0?(x.drink/x.sales*100).toFixed(0)+'%':''),Math.round(x.food),(x.sales>0?(x.food/x.sales*100).toFixed(0)+'%':''),Math.round(x.karaoke),(x.sales>0?(x.karaoke/x.sales*100).toFixed(0)+'%':'')]:[]),Math.round(x.checks),Math.round(x.guests),Math.round(x.guests>0?x.sales/x.guests:0),tot>0?(x.sales/tot*100).toFixed(1)+'%':'']) });
    }
  }
  // 時間帯別（客数入り）
  if(dd.hour&&dd.hour.length>1){ const H=dd.hour[0]; const iH=hcol(H,'hour'),iChk=hcol(H,'checks'),iG=hcol(H,'guests'),iQ=hcol(H,'qty');
    const recs=dd.hour.slice(1).map(row=>({hour:parseInt(String(row[iH]).replace(/[^0-9]/g,''),10),sales:salesAt(H,row),checks:num(row[iChk]),guests:num(row[iG]),qty:num(row[iQ])})).filter(x=>!isNaN(x.hour));
    const ord=(x)=>(x.hour+18)%24; recs.sort((a,b)=>ord(a)-ord(b));
    const cat=recs.map(x=>x.hour+'時');
    // 時間帯別テーブル自身の内訳・構成比・合計行は、明細(dinii)からの推定である時間帯別データどうしで揃える
    // （実績に一部だけ差し替えると、行を合計しても表の合計行と合わなくなるため）。
    const tS=recs.reduce((s,x)=>s+x.sales,0),tC=recs.reduce((s,x)=>s+x.checks,0),tG=recs.reduce((s,x)=>s+x.guests,0),tQ=recs.reduce((s,x)=>s+x.qty,0);
    // ページ上部のKPIサマリーだけは、店舗別テーブルと同じ実績値（dd.store・レジ実績）を使う
    // （2026-08-23追加。時間帯別は日次粒度の実績と紐づけられないため推定のままだが、ページ上部の
    // サマリーは「店舗別 売上」テーブルと数字が食い違って見えると混乱するため、実績があれば優先する）。
    let kpiS=tS, kpiC=tC, kpiG=tG, kpiReal=false;
    if(dd.store&&dd.store.length>1){
      const HS=dd.store[0]; const iChkS=hcol(HS,'checks'),iGS=hcol(HS,'guests');
      const storeRecs=dd.store.slice(1).filter(row=>String(row[0]||'').trim());
      if(storeRecs.length){
        kpiS=storeRecs.reduce((s,row)=>s+salesAt(HS,row),0);
        kpiC=storeRecs.reduce((s,row)=>s+num(row[iChkS]),0);
        kpiG=storeRecs.reduce((s,row)=>s+num(row[iGS]),0);
        kpiReal=true; // 営業区分（ランチ/ディナー）絞り込み中もbqDetail側でレジ実績を構成比按分するため、引き続き実績ベース
      }
    }
    const peak=recs.reduce((m,x)=>x.sales>m.sales?x:m,{sales:-1});
    h+=`<div class="kpi-grid">
      <div class="kpi"><div class="lb">売上（${taxLb}）</div><div class="vl">${yen(kpiS)}</div><div class="yy">${esc(r.label)}${kpiReal?(seg?'・レジ実績を按分':'・レジ実績'):''}</div></div>
      <div class="kpi"><div class="lb">会計数 / 客数</div><div class="vl" style="font-size:19px">${cnt(kpiC)}組 / ${cnt(kpiG)}人</div><div class="yy">${kpiReal?(seg?'客数=レジ実績を按分':'客数=レジ実績'):'客数=お通し推定'}</div></div>
      <div class="kpi"><div class="lb">客単価</div><div class="vl">${yen(kpiG>0?kpiS/kpiG:0)}</div><div class="yy">${taxLb}・売上÷客数</div></div>
      <div class="kpi"><div class="lb">ピーク時間帯</div><div class="vl">${peak.sales>=0?peak.hour+'時台':'—'}</div><div class="yy">${peak.sales>=0?yen(peak.sales):''}</div></div>
    </div>`;
    const series=[{name:'売上',color:C_NOW,data:recs.map(x=>x.sales)}];
    const basisNow=(S.dBasis==='order'||S.dBasis==='arrival')?S.dBasis:'checkout';
    const basisSeg=`<div class="seg no-print">${[['checkout','会計時'],['arrival','来店時'],['order','オーダー時']].map(([k,l])=>`<button class="${basisNow===k?'on':''}" onclick="App.set('dBasis','${k}')">${l}</button>`).join('')}</div>`;
    const basisLb={checkout:'会計時（会計日時）',arrival:'来店時（伝票の最初のオーダー）',order:'オーダー時（各明細のオーダー日時）'}[basisNow];
    h+=`<div class="panel"><div class="panel-head"><div><h3>時間帯別 売上（${taxLb}）</h3><div class="sub">営業日順（夕方→深夜）／ 棒＝売上／ 集計基準＝${basisLb}${kpiReal?'／ここから下は明細からの推定のため、上のサマリー（レジ実績）とは合計が一致しません':''}</div></div>${basisSeg}</div>${barChart(cat,series,{})}
      <div class="scroll-x"><table class="tbl"><thead><tr><th>時間帯</th><th>売上</th><th>出数</th><th>会計数</th><th>客数</th><th>客単価</th><th>構成比</th></tr></thead><tbody>`;
    recs.forEach(x=>{ h+=`<tr><td>${x.hour}時台</td><td>${yen(x.sales)}</td><td>${cnt(x.qty)}点</td><td>${cnt(x.checks)}組</td><td>${cnt(x.guests)}人</td><td>${yen(x.guests>0?x.sales/x.guests:0)}</td><td>${tS>0?(x.sales/tS*100).toFixed(1):'—'}%</td></tr>`; });
    h+=`<tr class="total"><td>合計（推定）</td><td>${yen(tS)}</td><td>${cnt(tQ)}点</td><td>${cnt(tC)}組</td><td>${cnt(tG)}人</td><td>${yen(tG>0?tS/tG:0)}</td><td>100%</td></tr></tbody></table></div></div>`;
    EXPORT.push({ title:'時間帯別('+taxLb+')', headers:['時間帯','売上','出数','会計数','客数','客単価','構成比'], rows:recs.map(x=>[x.hour+'時台',Math.round(x.sales),Math.round(x.qty),Math.round(x.checks),Math.round(x.guests),Math.round(x.guests>0?x.sales/x.guests:0),tS>0?(x.sales/tS*100).toFixed(1)+'%':'']) });
  }
  // 時間帯×商品 出数（0円商品も含む・出数上位40商品）
  if(dd.hourItem&&dd.hourItem.length>1){ const H=dd.hourItem[0]; const iH=hcol(H,'hour'),iM=hcol(H,'menu'),iQ=hcol(H,'qty');
    const cells=dd.hourItem.slice(1).map(row=>({hour:parseInt(String(row[iH]).replace(/[^0-9]/g,''),10),menu:String(row[iM]||'').trim(),qty:num(row[iQ])})).filter(x=>!isNaN(x.hour)&&x.menu);
    if(cells.length){
      const ord=(hh)=>(hh+18)%24;
      const hours=[...new Set(cells.map(c=>c.hour))].sort((a,b)=>ord(a)-ord(b));
      const byMenu={}; cells.forEach(c=>{ (byMenu[c.menu]=byMenu[c.menu]||{tot:0,h:{}}); byMenu[c.menu].tot+=c.qty; byMenu[c.menu].h[c.hour]=(byMenu[c.menu].h[c.hour]||0)+c.qty; });
      const menus=Object.keys(byMenu).sort((a,b)=>byMenu[b].tot-byMenu[a].tot);
      const colTot={}; hours.forEach(hh=>colTot[hh]=cells.filter(c=>c.hour===hh).reduce((s,c)=>s+c.qty,0));
      const grand=cells.reduce((s,c)=>s+c.qty,0);
      const mx=Math.max(...cells.map(c=>c.qty),1);
      const cellBg=(v)=>v>0?`background:rgba(76,125,92,${(0.10+0.55*v/mx).toFixed(2)})`:'';
      h+=`<div class="panel"><div class="panel-head"><div><h3>時間帯×商品 出数</h3><div class="sub">何時にどの商品が何点出たか（0円商品も含む・出数上位40商品／濃いほど多い）</div></div></div>
        <div class="scroll-x"><table class="tbl"><thead><tr><th class="stick-l">商品</th>${hours.map(hh=>`<th>${hh}時</th>`).join('')}<th>合計</th></tr></thead><tbody>`;
      menus.forEach(m=>{ const row=byMenu[m]; h+=`<tr><td class="stick-l">${shortMenuTd(m)}</td>${hours.map(hh=>{ const v=row.h[hh]||0; return `<td style="text-align:center;${cellBg(v)}">${v>0?cnt(v):''}</td>`; }).join('')}<td style="text-align:right;font-weight:700">${cnt(row.tot)}</td></tr>`; });
      h+=`<tr class="total"><td class="stick-l">合計</td>${hours.map(hh=>`<td style="text-align:center">${cnt(colTot[hh])}</td>`).join('')}<td style="text-align:right">${cnt(grand)}</td></tr></tbody></table></div></div>`;
      EXPORT.push({ title:'時間帯×商品出数', headers:['商品',...hours.map(hh=>hh+'時'),'合計'], rows:menus.map(m=>[m,...hours.map(hh=>byMenu[m].h[hh]||0),byMenu[m].tot]) });
    }
  }
  // 商品別（3モード：売上/出数/ABC）
  if(dd.item&&dd.item.length>1){ const H=dd.item[0]; const iQ=hcol(H,'qty');
    let recs=dd.item.slice(1).map(row=>({menu:String(row[0]||'').trim(),sales:salesAt(H,row),qty:num(row[iQ])})).filter(x=>x.menu);
    const mode=S.dRankMode||'sales';
    const modeSel=`<select onchange="App.set('dRankMode',this.value)" style="font-weight:700">
      <option value="sales" ${mode==='sales'?'selected':''}>売上ランキング</option>
      <option value="qty" ${mode==='qty'?'selected':''}>出数ランキング</option>
      <option value="abc" ${mode==='abc'?'selected':''}>ABC分析</option></select>`;
    if(mode==='qty') recs.sort((a,b)=>b.qty-a.qty); else recs.sort((a,b)=>b.sales-a.sales);
    if(mode==='abc'){
      const totS=recs.reduce((s,x)=>s+x.sales,0); let cum=0;
      recs=recs.map(x=>{ cum+=x.sales; const cp=totS>0?cum/totS*100:0; return {...x,cumPct:cp,cls:cp<=70?'A':cp<=90?'B':'C'}; });
      const cnts={A:0,B:0,C:0}; recs.forEach(x=>cnts[x.cls]++);
      h+=`<div class="panel"><div class="panel-head"><div><h3>商品別 ABC分析（${taxLb}）</h3><div class="sub">売上構成比の累計で A(〜70%)/B(〜90%)/C(残り)。A=${cnts.A}品 B=${cnts.B}品 C=${cnts.C}品</div></div>${modeSel}</div>
        <div class="scroll-x"><table class="tbl"><thead><tr><th>順位</th><th>商品</th><th>売上</th><th>出数</th><th>累計構成比</th><th>区分</th></tr></thead><tbody>`;
      recs.slice(0,200).forEach((x,i)=>{ const bc=x.cls==='A'?'ok':x.cls==='B'?'mid':'zero'; h+=`<tr><td>${i+1}</td><td>${shortMenuTd(x.menu)}</td><td>${yen(x.sales)}</td><td>${cnt(x.qty)}点</td><td>${x.cumPct.toFixed(1)}%</td><td><span class="badge ${bc}">${x.cls}</span></td></tr>`; });
      h+=`</tbody></table></div></div>`;
      EXPORT.push({ title:'商品ABC('+taxLb+')', headers:['順位','商品','売上','出数','累計構成比','区分'], rows:recs.map((x,i)=>[i+1,x.menu,Math.round(x.sales),Math.round(x.qty),x.cumPct.toFixed(1)+'%',x.cls]) });
    } else {
      const val=(x)=>mode==='qty'?x.qty:x.sales; const maxV=recs.length?val(recs[0]):1;
      h+=`<div class="panel"><div class="panel-head"><div><h3>商品別 ${mode==='qty'?'出数':'売上'}ランキング（${taxLb}）</h3></div>${modeSel}</div>
        <div class="scroll-x"><table class="tbl"><thead><tr><th>順位</th><th>商品</th><th>売上</th><th>出数</th><th></th></tr></thead><tbody>`;
      recs.slice(0,50).forEach((x,i)=>{ const pct=Math.round(val(x)/(maxV||1)*100); h+=`<tr><td>${i+1}</td><td>${shortMenuTd(x.menu)}</td><td>${yen(x.sales)}</td><td>${cnt(x.qty)}点</td><td style="min-width:120px"><div style="height:7px;background:#efe9dd;border-radius:4px;overflow:hidden"><div style="height:100%;width:${pct}%;background:${mode==='qty'?'#3d5163':'#5f7052'}"></div></div></td></tr>`; });
      h+=`</tbody></table></div></div>`;
      EXPORT.push({ title:'商品'+(mode==='qty'?'出数':'売上')+'('+taxLb+')', headers:['順位','商品','売上','出数'], rows:recs.map((x,i)=>[i+1,x.menu,Math.round(x.sales),Math.round(x.qty)]) });
    }
  }
  // 取込カバレッジ（全期間・参考）
  const covRaw=extraSheet('明細カバレッジ');
  if(covRaw){ const g=parseGrid(covRaw); const H=g.header;
    const iMo=hcol(H,'month'),iSt=hcol(H,'stores'),iDy=hcol(H,'days'),iRw=hcol(H,'rows');
    const recs=g.data.map(row=>({month:String(row[iMo>=0?iMo:0]||'').trim(),stores:num(row[iSt>=0?iSt:1]),days:num(row[iDy>=0?iDy:2]),rows:num(row[iRw>=0?iRw:3])})).filter(x=>x.month);
    if(recs.length){ const maxSt=Math.max(...recs.map(x=>x.stores));
      h+=`<div class="panel"><div class="panel-head"><div><h3>取込カバレッジ（月別・参考）</h3><div class="sub">店舗数が少ない月は取りこぼし/導入前。気になる月は再取得を依頼できます（最大${maxSt}店）</div></div></div>
      <div class="scroll-x"><table class="tbl"><thead><tr><th>月</th><th>店舗数</th><th>日数</th><th>明細行数</th><th>状態</th></tr></thead><tbody>`;
      recs.forEach(x=>{ const full=x.stores>=maxSt; h+=`<tr><td>${esc(x.month)}</td><td class="${full?'':'neg'}">${x.stores}店</td><td>${x.days}日</td><td>${cnt(x.rows)}</td><td>${full?'<span class="badge ok">充足</span>':'<span class="badge ng">'+(maxSt-x.stores)+'店 不足?</span>'}</td></tr>`; });
      h+=`</tbody></table></div></div>`;
    }
  }
  return h;
}

/* ---------------- 入金管理 ---------------- */
// 店舗名のゆらぎを吸収して照合するための正規化。
// 意味のある文字（英数・ひらがな・カタカナ・漢字）だけ残し、
// 空白・記号・ゼロ幅スペースなどの「見えない文字」は全て除去する（自動取込の混入対策）。
function normStore(s){ return String(s==null?'':s).normalize('NFKC').replace(/[^0-9A-Za-z぀-ヿ㐀-鿿豈-﫿]/g,'').toLowerCase(); }
function depMonthDate(){
  if(S.depMonth){ const p=S.depMonth.split('-'); return new Date(+p[0],+p[1]-1,1); }
  const ref=D.refDate||new Date(); return new Date(ref.getFullYear(),ref.getMonth(),1);
}
/* ========== 外販先向け（権限「外販」）: 担当媒体の売上だけを見せる ==========
   ・アカウントシートのK列「担当媒体」に書いた媒体だけが対象（カンマ区切りで複数可）
   ・構成比は出さない（全体の売上が推測できてしまうため）
   ・前年比は出す。売上は「純売上」（ダッシュボード本体と同じ基準）
*/
function ptMonthDate(){
  if(S.ptMonth){ const p=S.ptMonth.split('-'); return new Date(+p[0],+p[1]-1,1); }
  const ref=D.refDate||new Date(); return new Date(ref.getFullYear(),ref.getMonth(),1);
}
function ptMediaList(){
  const a=S.auth&&S.auth.account;
  return String((a&&a.media)||'').split(/[,、]/).map(x=>x.trim()).filter(Boolean);
}
const ptNorm=v=>String(v||'').trim().toLowerCase();
function ptRows(mS,mE){
  const set=new Set(ptMediaList().map(ptNorm));
  if(!set.size) return [];
  return (D.media||[]).filter(r=>set.has(ptNorm(r.media))&&r.t>=mS&&r.t<=mE);
}
function ptSum(rows){
  return rows.reduce((o,r)=>{o.net+=r.net||0;o.guests+=r.guests||0;o.groups+=r.groups||0;return o},{net:0,guests:0,groups:0});
}
function viewPartner(){
  const media=ptMediaList();
  const m0=ptMonthDate(), y=m0.getFullYear(), m=m0.getMonth();
  const lastDay=new Date(y,m+1,0).getDate();
  const mS=dayMs(new Date(y,m,1)), mE=dayMs(new Date(y,m,lastDay));
  const pS=dayMs(new Date(y-1,m,1)), pE=dayMs(new Date(y-1,m,new Date(y-1,m+1,0).getDate()));
  const head=`<div class="panel-head"><div><h3>${esc(media.join('・')||'媒体未設定')} の売上</h3>
    <div class="sub">${y}年 ${m+1}月・純売上ベース</div></div>${ymSelect('ptMonth',y,m)}</div>`;
  if(!media.length) return `<div class="panel">${head}<div class="empty">担当媒体が設定されていません。本部までお問い合わせください。</div></div>`;
  if(!(D.media||[]).length) return `<div class="panel">${head}<div class="empty">売上データがまだ読み込まれていません。しばらくしてから開き直してください。</div></div>`;

  const cur=ptSum(ptRows(mS,mE)), prv=ptSum(ptRows(pS,pE));
  const unit=cur.guests?Math.round(cur.net/cur.guests):0;
  const yoy=prv.net>0?((cur.net/prv.net-1)*100):null;
  const yoyTxt=yoy===null?'前年 —':(yoy>=0?'+':'▲')+Math.abs(yoy).toFixed(1)+'%';
  const yoyCls=yoy===null?'':(yoy>=0?'up':'dn'); // CSSは .yy.up / .yy.dn
  let h=`<div class="panel">${head}
    <div class="kpi-grid">
      <div class="kpi"><div class="lb">売上（純売上）</div><div class="vl">${yen(cur.net)}</div><div class="yy ${yoyCls}" style="${yoyCls?'':'color:#8c8375'}">${esc(yoyTxt)}</div></div>
      <div class="kpi"><div class="lb">組数</div><div class="vl">${cur.groups.toLocaleString('ja-JP')}組</div></div>
      <div class="kpi"><div class="lb">人数</div><div class="vl">${cur.guests.toLocaleString('ja-JP')}人</div></div>
      <div class="kpi"><div class="lb">客単価</div><div class="vl">${yen(unit)}</div></div>
    </div></div>`;

  // 店舗別の内訳（照合しやすいように）
  const byStore={};
  ptRows(mS,mE).forEach(r=>{ const k=r.store||'（店舗不明）'; (byStore[k]=byStore[k]||{net:0,guests:0,groups:0});
    byStore[k].net+=r.net||0; byStore[k].guests+=r.guests||0; byStore[k].groups+=r.groups||0; });
  const stKeys=Object.keys(byStore).sort((a,b)=>byStore[b].net-byStore[a].net);
  if(stKeys.length>1){
    h+=`<div class="panel"><div class="panel-head"><div><h3>店舗別</h3></div></div>
      <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>組数</th><th>人数</th><th>売上</th><th>客単価</th></tr></thead><tbody>
      ${stKeys.map(k=>{const v=byStore[k];return `<tr><td>${esc(k)}</td><td>${v.groups.toLocaleString('ja-JP')}</td><td>${v.guests.toLocaleString('ja-JP')}人</td><td>${yen(v.net)}</td><td>${yen(v.guests?Math.round(v.net/v.guests):0)}</td></tr>`}).join('')}
      </tbody></table></div></div>`;
  }

  // 日別明細（確認作業のため）
  const byDay={};
  ptRows(mS,mE).forEach(r=>{ const d=new Date(r.t);
    const key=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
    (byDay[key]=byDay[key]||{net:0,guests:0,groups:0});
    byDay[key].net+=r.net||0; byDay[key].guests+=r.guests||0; byDay[key].groups+=r.groups||0; });
  const days=Object.keys(byDay).sort();
  h+=`<div class="panel"><div class="panel-head"><div><h3>日別 明細</h3>
    <div class="sub">この内容に相違がないかご確認ください</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>日付</th><th>組数</th><th>人数</th><th>売上</th><th>客単価</th></tr></thead><tbody>
    ${days.length?days.map(k=>{const v=byDay[k];const d=new Date(k);
      return `<tr><td>${d.getMonth()+1}/${d.getDate()}（${'日月火水木金土'[d.getDay()]}）</td><td>${v.groups.toLocaleString('ja-JP')}</td><td>${v.guests.toLocaleString('ja-JP')}人</td><td>${yen(v.net)}</td><td>${yen(v.guests?Math.round(v.net/v.guests):0)}</td></tr>`}).join('')
      :`<tr><td colspan="5">この月のデータはありません</td></tr>`}
    <tr class="total"><td>合計</td><td>${cur.groups.toLocaleString('ja-JP')}</td><td>${cur.guests.toLocaleString('ja-JP')}人</td><td>${yen(cur.net)}</td><td>${yen(unit)}</td></tr>
    </tbody></table></div></div>`;
  return h;
}

// W3②（2026-09-06）: kd_deposit_monthly_summaryの速報値だけで描く簡易版。累計未入金（繰越）は
// 複数月の履歴が必要なため出さない＝当月の入金予定(現金売上)・入金済み・差額のみの速報。
// viewDeposit()は元々「読み込み中」の空状態ガードが無く無言でゼロ表示していたため、これは純粋な改善。
function viewDepositFast_(scopeSet,selName){
  const rows=D.depositSummaryFast.filter(r=>{
    const nm=storeNameById_(r.store_id);
    if(!nm) return false;
    return selName?(nm===selName):scopeSet.has(nm);
  }).map(r=>({ store:storeNameById_(r.store_id), dep:Number(r.deposit_total||0), sales:Number(r.sales_total||0), diff:Number(r.diff||0) }));
  if(!rows.length) return null;
  let h=`<div class="mut" style="font-size:11px;margin:2px 0 8px">⚡ 速報値を表示中（詳細データ・日別明細・累計未入金は読み込み後に表示）</div>`;
  h+=`<div class="panel"><div class="panel-head"><div><h3>入金確認（速報）</h3><div class="sub">当月の現金売上・ATM入金・差額のみ（累計未入金・日別明細は準備中）</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>現金売上</th><th>入金額</th><th>差額</th></tr></thead><tbody>`;
  let tS=0,tD=0;
  rows.forEach(r=>{ tS+=r.sales; tD+=r.dep; h+=`<tr><td>${shortStoreTd(r.store)}</td><td>${yen(r.sales)}</td><td>${yen(r.dep)}</td><td class="${r.diff<0?'neg':'mut'}">${yen(r.diff)}</td></tr>`; });
  h+=`<tr class="total"><td>合計</td><td>${yen(tS)}</td><td>${yen(tD)}</td><td class="${(tS-tD)<0?'neg':'mut'}">${yen(tD-tS)}</td></tr>`;
  h+=`</tbody></table></div></div>`;
  return h;
}
function viewDeposit(){
  const sc=scopeStores(); const selName=selStoreName();
  const m0=depMonthDate();
  // W3②: D.depositがまだ届いていない・当月表示中のときだけ速報値で先に見せる
  if(!D.deposit.length && D.depositSummaryFast && D.depositSummaryFast.length && D.depositSummaryFastYm===ymdStr(m0).slice(0,7)){
    const fast=viewDepositFast_(new Set(sc),selName);
    if(fast) return fast;
  }
  const y=m0.getFullYear(), m=m0.getMonth(), lastDay=new Date(y,m+1,0).getDate();
  const mS=dayMs(new Date(y,m,1)), mE=dayMs(new Date(y,m,lastDay));
  const targets=selName?[selName]:sc; const tSet=new Set(targets); const tKey=new Set(targets.map(normStore));
  const maxT=D.maxDate?dayMs(D.maxDate):Infinity;

  // 繰越（開始残高）＝月初より前の「現金売上−入金」の累計。
  // 日別表は全期間の現金を未入金として扱うため、繰越も同じ基準（月初より前を全て累計）にして
  // 前月末の累計残がそのまま翌月へ繰り越されるようにする（月境界での0リセットを防ぐ）。
  // 取得期間を13/24ヶ月に絞ると過去が欠けるので、ログイン時はサーバー全期間計算で上書きする。
  const beforeStr=y+'-'+String(m+1).padStart(2,'0')+'-01';
  let carry=0;
  for(const r of D.daily){ if(tKey.has(normStore(r.store))&&r.t<mS) carry+=r.cash||0; }
  for(const r of D.deposit){ if(tKey.has(normStore(r.store))&&r.t<mS) carry-=r.amount||0; }
  const mw=monthsWindow();
  const liveConn=!!(S.auth&&S.auth.token);
  let carrySrc='local';                        // local=全期間 / server=サーバー計算 / loading=計算中 / error=失敗
  // サーバー(kd)の繰越がある月は、取得期間が「全期間」(mw=0)でもそれを使う。画面側の足し直しは
  // 開始残高の合わせ直し(deposit_opening_balances・2026-12-02)を反映できないため(2026-12-04)。
  const hasKdCarry=!!(D.kdCarry_&&(D.kdCarry_[beforeStr.slice(0,7)]||[]).length);
  if(liveConn && (mw>0 || hasKdCarry)){
    fetchDepCarry(beforeStr);                  // 未取得なら裏で取得→完了時に再描画（取得済みなら何もしない）
    if(S.depCarry.key===beforeStr && S.depCarry.rows){
      let cSrv=0; for(const row of S.depCarry.rows){ if(tKey.has(normStore(row[0]))) cSrv+=(row[1]||0)-(row[2]||0); }
      carry=cSrv; carrySrc='server';
    } else if(S.depCarry.key===beforeStr && S.depCarry.err){ carrySrc='error'; }
    else { carrySrc='loading'; }
  }
  // 店舗別の「累計未入金」も同じ繰越で正しくするため、店舗ごとの開始残高マップを作る
  const srvCarryByStore = carrySrc==='server' ? (()=>{ const m2={}; for(const row of S.depCarry.rows){ const k=normStore(row[0]); m2[k]=(m2[k]||0)+((row[1]||0)-(row[2]||0)); } return m2; })() : null;

  // レジ金差異（社長・本部のみ）: 月初より前の差異は繰越に足す
  const showVar=isAdminRole()&&!D.depVarErr_;
  if(isAdminRole()) fetchDepVar_();
  fetchDepNotesDb_();
  const vBefore=depVarOf_(tKey,-Infinity,mS-1);
  carry+=vBefore;
  // 日別集計
  const days=[]; let cum=carry, tC=0,tD=0,tV=0,vNeg=0,vPos=0;
  for(let d=1;d<=lastDay;d++){
    const t=dayMs(new Date(y,m,d));
    let cash=0,dep=0;
    for(const r of D.daily){ if(tKey.has(normStore(r.store))&&r.t===t) cash+=r.cash||0; }
    for(const r of D.deposit){ if(tKey.has(normStore(r.store))&&r.t===t) dep+=r.amount||0; }
    const vr=depVarOf_(tKey,t,t);
    const diff=cash+vr-dep;
    const future=t>maxT;
    if(!future){ cum+=diff; tC+=cash; tD+=dep; }
    if(vr){ tV+=vr; if(vr<0) vNeg+=vr; else vPos+=vr; }   // 差異は未来日でも入れた分は数える（その日の表示は通常どおり）
    days.push({ d, dt:new Date(y,m,d), cash, dep, vr, diff, cum, future });
  }
  if(selName) D.depBalMap_={ store:selName, map:Object.fromEntries(days.filter(x=>!x.future).map(x=>[ymdStr(dayMs(x.dt)),x.cum])) };   // 日ごとの「画面の小銭残高（累計）」（レジ金差異の入力で使う）
  const isAll=!selName&&sc.length===allStores().length;
  const scopeLabel=selName||(isAll?'全店合算':'担当店舗合算');
  const mLabel=y+'年 '+(m+1)+'月';

  let h=`
  <div class="ctrl-bar no-print">
    ${ymSelect('depMonth', y, m)}
    ${canUse('depositImport')?(DEP_MANUAL_IMPORT_STOPPED?`<span class="mut" style="font-size:11.5px" title="${esc(DEP_MANUAL_IMPORT_STOPPED_MSG)}">口座CSVの手動取込は停止しました（自動取込に一本化）</span>`:`<button class="icon-btn primary" onclick="App.openDepositImport()">⬆ 口座CSVを取込</button>`):''}
    ${isAdminRole()?`<a class="icon-btn" href="https://mirai-oss.github.io/ns-portal/store-accounts.html" target="_blank" rel="noopener" style="text-decoration:none;display:inline-block">🏦 店舗の口座を確認</a>`:''}
    ${isAdminRole()?`<a class="icon-btn" href="https://mirai-oss.github.io/ns-portal/bank-fetch-history.html" target="_blank" rel="noopener" style="text-decoration:none;display:inline-block">📥 銀行の取得履歴・CSV確認</a>`:''}
    <span class="period-label">現金売上（入金予定）と ATM入金の照合 ／ ${esc(scopeLabel)}</span>
  </div>`+storeSegHtml();
  if(isAdminRole()&&S.useBqDaily) h+=`<div class="mut" style="font-size:11px;margin:2px 0 8px">🧪 データ元: BigQuery（推移分析タブのトグルで切替）${D.depositBqLoading?' ・入金読込中…':''}${D.depositBqErr?` ・入金取得エラー: ${esc(D.depositBqErr)}`:''}</div>`;
  h+=bqFallbackNote_('deposit');

  // 繰越（開始残高）の計算元の状態を表示。サーバー全期間計算なら期間設定に関係なく正確。
  if(carrySrc==='loading'){
    h+=`<div class="panel no-print" style="border-color:#cfd8e3;background:#f2f6fb"><div style="padding:10px 14px">
      <span class="mut">⏳ 繰越（開始残高）を全期間から計算中… 累計残は数秒後に確定します。</span></div></div>`;
  } else if(carrySrc==='error'){
    h+=`<div class="panel no-print" style="border-color:#e0b34c;background:#fff8e8"><div style="padding:12px 14px">
      <strong style="color:#b5502f">⚠ 繰越の全期間計算に失敗しました（直近${mw}ヶ月ぶんだけで暫定表示中）</strong>
      <div class="sub" style="margin-top:4px">累計残が実際とズレることがあります。もう一度開き直すか、全期間で取り込んでください。</div>
      <button class="icon-btn primary" style="margin-top:8px" onclick="App.depositAllPeriod()">全期間で再取得して正確に表示</button>
    </div></div>`;
  } else if(carrySrc==='server'){
    h+=`<div class="sub no-print" style="margin:2px 2px 8px;color:#4c7d5c">✔ 繰越（開始残高）は全期間から計算済み。取得期間の設定に関わらず累計残は正確です。</div>`;
  }

  // 🔧 診断モード（URLに ?debug=1 を付けた時だけ表示）
  if(typeof location!=='undefined' && new URLSearchParams(location.search).has('debug')){
    const dm=D.deposit.filter(r=>r.t>=mS&&r.t<=mE).sort((a,b)=>a.t-b.t);
    h+=`<div class="panel"><div class="panel-head"><div><h3>🔧 診断：今月の入金データ（生）</h3><div class="sub">入金総件数 ${D.deposit.length} 件 ／ 診断 ${esc(D.diag.deposit||'(なし)')}</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>日付</th><th>店舗（生）</th><th>正規化</th><th>スコープ内</th><th>金額</th></tr></thead><tbody>`;
    dm.forEach(r=>{ const dt=new Date(r.t); h+=`<tr><td>${dt.getMonth()+1}/${dt.getDate()}</td><td>${esc(JSON.stringify(r.store))}</td><td>${esc(normStore(r.store))}</td><td>${tKey.has(normStore(r.store))?'○':'×'}</td><td>${yen(r.amount)}</td></tr>`; });
    h+=`</tbody></table></div><div class="sub">スコープ内の店舗: ${esc([...tKey].join(' / '))}</div></div>`;
  }

  // サマリーカード
  const unpaid=tC+tV-tD;
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">繰越未入金（前月まで）</div><div class="vl" style="color:${carry>0?'#b5502f':'#3d3a33'}">${yen(carry)}</div><div class="yy">前月末までの累計残</div></div>
    <div class="kpi"><div class="lb">当月 入金予定（現金売上）</div><div class="vl">${yen(tC)}</div><div class="yy">${mLabel}実績分</div></div>
    <div class="kpi"><div class="lb">当月 入金済（ATM）</div><div class="vl">${yen(tD)}</div><div class="yy">${mLabel}実績分</div></div>
    <div class="kpi"><div class="lb">当月 未入金</div><div class="vl ${unpaid>0?'':''}" style="color:${unpaid>0?'#b5502f':'#4c7d5c'}">${yen(unpaid)}</div><div class="yy" style="font-weight:700;font-size:13px;color:${(days.length?(days[days.length-1].future?cum:days[days.length-1].cum):carry)>0?'#b5502f':'#4c7d5c'}">累計残 ${yen(days.length?days[days.length-1].future?cum:days[days.length-1].cum:carry)}</div></div>
    ${showVar?`<div class="kpi"><div class="lb">当月 レジ金差異</div><div class="vl" style="color:${tV<0?'#b5502f':tV>0?'#2f6f9f':'#3d3a33'}">${yen(tV)}</div><div class="yy">不足 ${yen(-vNeg)} ／ 過剰 ${yen(vPos)}</div></div>`:''}
  </div>`;
  { const endCum=days.length?(days[days.length-1].future?cum:days[days.length-1].cum):carry;
    if(endCum<0) h+=`<div class="sub" style="margin:2px 2px 8px;color:#2f6f9f;font-weight:700">💴 過剰入金 ${yen(-endCum)}（入金が、入金予定（現金売上＋レジ金差異）より多い状態です）</div>`; }

  if(isAdminRole()){ fetchDepComments_(); h+=depCommentsPanelHtml_(); }

  // 店舗別サマリー（合算表示時のみ）
  if(!selName&&sc.length>1){
    h+=`<div class="panel"><div class="panel-head"><div><h3>店舗別 入金状況（${mLabel}）</h3><div class="sub">行クリックで店舗の日別明細へ</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>入金予定(現金売上)</th><th>入金(ATM)</th>${showVar?'<th>レジ金差異(当月)</th>':''}<th>未入金(当月)</th><th>累計未入金</th><th>状態</th></tr></thead><tbody>`;
    const expS=[];
    sc.forEach(nm=>{
      let c=0,dp=0,cAll=0,dAll=0; const cashByDay={};
      for(const r of D.daily){ if(normStore(r.store)!==normStore(nm))continue; if(r.t>=mS&&r.t<=mE&&r.t<=maxT){ c+=r.cash||0; cashByDay[r.t]=(cashByDay[r.t]||0)+(r.cash||0); } if(r.t<=Math.min(mE,maxT))cAll+=r.cash||0; }
      for(const r of D.deposit){ if(normStore(r.store)!==normStore(nm))continue; if(r.t>=mS&&r.t<=mE)dp+=r.amount||0; if(r.t<=mE)dAll+=r.amount||0; }
      const nmSet=new Set([normStore(nm)]); const vm=depVarOf_(nmSet,mS,mE), vb=depVarOf_(nmSet,-Infinity,mS-1), vAll=depVarOf_(nmSet,-Infinity,mE);
      const u=c+vm-dp, cu=srvCarryByStore?((srvCarryByStore[normStore(nm)]||0)+vb+(c+vm-dp)):(cAll+vAll-dAll);
      // 完了判定：各日の入金予定を千円未満切捨てした合計以上が入っていれば「完了」（端数は許容）
      const cFloor=Object.values(cashByDay).reduce((s2,v)=>s2+Math.floor(v/1000)*1000,0);
      const okDone=dp>=cFloor+Math.floor(vm/1000)*1000;
      const badge=cu<0?'<span class="badge" style="background:#e3eef7;color:#2f6f9f">過剰入金</span>':okDone?(c>0||dp>0?'<span class="badge ok">完了</span>':'<span class="badge zero">—</span>'):'<span class="badge ng">未入金あり</span>';
      h+=`<tr class="click" onclick="App.store(this.dataset.n)" data-n="${esc(nm)}"><td>${shortStoreTd(nm)}</td><td>${yen(c)}</td><td>${yen(dp)}</td>${showVar?`<td class="${vm<0?'neg':vm>0?'pos':'mut'}">${yen(vm)}</td>`:''}
        <td class="${u>0?'neg':u<0?'pos':'mut'}">${yen(u)}</td><td class="${cu>0?'neg':'mut'}">${yen(cu)}</td><td>${badge}</td></tr>`;
      expS.push([nm,Math.round(c),Math.round(dp),Math.round(vm),Math.round(u),Math.round(cu),cu<0?'過剰入金':okDone?'完了':'未入金あり']);
    });
    h+=`</tbody></table></div></div>`;
    EXPORT.push({ title:'店舗別入金状況（'+mLabel+'）', headers:['店舗','入金予定(現金売上)','入金(ATM)','レジ金差異(当月)','未入金(当月)','累計未入金','状態'], rows:expS });
  }

  // 日別明細
  const canEditNote=isAdminRole()&&!!selName;   // 備考は社長・本部が、店舗を1つ選んでいるときに編集できる
  // 備考セルを作る（特定店舗＝その店舗の備考／合算＝スコープ内店舗の備考をまとめて表示）
  const noteCell=(x)=>{
    if(selName){
      const note=depNoteOf(selName,dayMs(x.dt));
      const cmS=isAdminRole()?depCmtStateOn_(selName,ymdStr(dayMs(x.dt))):'';
      const cm=cmS==='open'?'<span title="委託先からのコメントに、まだ返事していません" style="color:#b5502f;font-weight:700">💬未返事 </span>':cmS==='replied'?'<span title="返事済み（対応済みにはしていません）" style="color:#2f6f9f">💬返事済み </span>':cmS==='done'?'<span title="対応済み" style="color:#8c8375">💬対応済み </span>':'';
      const txt=cm+(note?`<span style="white-space:pre-wrap">${esc(note)}</span>`:(canEditNote?'<span class="mut" style="font-size:11px">＋メモ</span>':''));
      const btn=canEditNote?` <button class="icon-btn no-print" style="padding:1px 7px;font-size:10px" data-s="${esc(selName)}" data-d="${ymdStr(dayMs(x.dt))}" onclick="App.openDepNote(this.dataset.s,this.dataset.d)">✎</button>`:'';
      return `<td style="text-align:left;white-space:normal;min-width:150px;max-width:280px">${txt}${btn}</td>`;
    }
    // 合算表示：その日に備考がある店舗を「店舗名: メモ」でまとめる（編集は店舗選択時のみ）
    const list=sc.map(nm=>{ const n=depNoteOf(nm,dayMs(x.dt)); return n?`<div style="font-size:11.5px"><b>${esc(shortStore(nm))}</b>：${esc(n)}</div>`:''; }).filter(Boolean).join('');
    return `<td style="text-align:left;white-space:normal;min-width:150px;max-width:300px">${list}</td>`;
  };
  h+=`<div class="panel"><div class="panel-head"><div><h3>日別 入金明細（${mLabel} ／ ${esc(scopeLabel)}）</h3>
    <div class="sub">1日〜${lastDay}日の入金予定・入金・未入金${isAdminRole()&&!selName?'　※備考は店舗を1つ選ぶと編集できます':''}</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>日付</th><th>入金予定(現金売上)</th><th>入金(ATM)</th>${showVar?'<th>レジ金差異</th>':''}<th>未入金(日)</th><th>累計未入金</th><th>状態</th><th>備考</th></tr></thead><tbody>`;
  const expD=[];
  const varCell=(x)=>{ if(!showVar) return ''; const btn=canEditNote?` <button class="icon-btn no-print" style="padding:1px 7px;font-size:10px" data-s="${esc(selName)}" data-d="${ymdStr(dayMs(x.dt))}" onclick="App.openDepVar(this.dataset.s,this.dataset.d)">残高合わせ</button>`:''; return `<td class="${x.vr<0?'neg':x.vr>0?'pos':'mut'}">${x.vr?yen(x.vr):''}${btn}</td>`; };
  days.forEach(x=>{
    if(x.future){
      h+=`<tr><td class="mut">${mdwH(x.dt)}</td><td class="mut">—</td><td class="mut">—</td>${showVar?varCell(x):''}<td class="mut">—</td><td class="mut">—</td><td><span class="badge zero">データ待ち</span></td>${noteCell(x)}</tr>`;
      return;
    }
    // 完了判定：入金予定の千円未満切捨て額（例 81,500→81,000）以上が入っていれば「完了」
    const dayOk=x.dep>=Math.floor((x.cash+x.vr)/1000)*1000;
    const badge=(x.cash===0&&x.dep===0&&!x.vr)?'<span class="badge zero">—</span>':(dayOk?'<span class="badge ok">完了</span>':'<span class="badge ng">未入金</span>');
    h+=`<tr><td>${mdwH(x.dt)}</td><td>${yen(x.cash)}</td><td>${yen(x.dep)}</td>${varCell(x)}
      <td class="${x.diff>0?'neg':x.diff<0?'pos':'mut'}">${yen(x.diff)}</td>
      <td class="${x.cum>0?'neg':'mut'}">${yen(x.cum)}</td><td>${badge}</td>${noteCell(x)}</tr>`;
    const noteTxt=selName?depNoteOf(selName,dayMs(x.dt)):sc.map(nm=>{const n=depNoteOf(nm,dayMs(x.dt));return n?shortStore(nm)+':'+n:'';}).filter(Boolean).join(' / ');
    expD.push([(m+1)+'/'+x.d,Math.round(x.cash),Math.round(x.dep),Math.round(x.vr),Math.round(x.diff),Math.round(x.cum),(x.cash===0&&x.dep===0)?'':(x.diff<=0?'完了':'未入金'),noteTxt]);
  });
  h+=`<tr class="total"><td>合計</td><td>${yen(tC)}</td><td>${yen(tD)}</td>${showVar?`<td>${yen(tV)}</td>`:''}<td class="${unpaid>0?'neg':'pos'}">${yen(unpaid)}</td><td class="${cum>0?'neg':''}">${yen(days.filter(x=>!x.future).length?days.filter(x=>!x.future).slice(-1)[0].cum:carry)}</td><td></td><td></td></tr>`;
  h+=`</tbody></table></div></div>`;
  expD.push(['合計',Math.round(tC),Math.round(tD),Math.round(tV),Math.round(unpaid),'','','']);
  EXPORT.push({ title:'日別入金明細（'+mLabel+'／'+scopeLabel+'）※繰越 '+Math.round(carry)+'円', headers:['日付','入金予定(現金売上)','入金(ATM)','レジ金差異','未入金(日)','累計未入金','状態','備考'], rows:expD });
  return h;
}

/* ---------------- 広告管理 ---------------- */
// 媒体名の正規化：DB_広告とDB_媒体別売上で表記が違っても自動で突合できるようにする
// 例: 鶏HP・黒HP・ホットペッパー → ホットペッパー ／ 匠味GN → ぐるなび ／ うおTL → 食べログ
function canonMedia(m){
  const s=String(m||'').trim(); if(!s) return '';
  const u=s.toUpperCase();
  if(u.indexOf('RETTY')>=0||/RT$/.test(u)) return 'Retty';
  if(u.indexOf('ホットペッパー')>=0||u.indexOf('HP')>=0) return 'ホットペッパー';
  if(u.indexOf('ぐるなび')>=0||u.indexOf('GN')>=0) return 'ぐるなび';
  if(u.indexOf('食べログ')>=0||u.indexOf('TL')>=0) return '食べログ';
  if(u.indexOf('LP')>=0) return '自社LP';
  if(u.indexOf('インスタ')>=0||u.indexOf('INSTAGRAM')>=0) return 'Instagram';
  if(u.indexOf('GOOGLE')>=0||u.indexOf('グーグル')>=0||u.indexOf('マップ')>=0) return 'Google';
  return s;
}
// excludeSet（省略可・2026-09-14追加）: 「媒体販促費（自動）」除外と同じDB_広告除外設定
// （store+'|'+ym のSet。D.adPlExclude）を渡すと、この店舗×月ぶんのDB_広告データをそっくり
// 集計から除外する。PL画面の「広告宣伝費計（A）」計算（=DB_広告合計＋DB_PLのA区分）だけが渡す約束
// （ユーザー要望: 広告宣伝費として実額の請求書がPL反映されたら、DB_広告側の見込み額は二重計上に
// なるため除外できるようにしたい・媒体販促費（自動）除外と同じ仕組みを流用）。広告管理タブ自体の
// 表示（媒体別・推移グラフ等）はexcludeSetを渡さない呼び出しのままなので、今まで通りDB_広告の全件を使う。
function adAgg(scopeSet, a, b, excludeSet){
  const byStore={}, byMedia={}, byStoreMedia={}, unmatched={}, ownParent={};
  let ad=0;
  const pairSet=new Set();   // 表示店舗(own)|媒体（正規化後）
  const globalSet=new Set(); // 店舗未指定の広告の媒体
  const rcache={};
  for(const r of D.ad){
    if(r.t<a||r.t>b) continue;
    const md=canonMedia(r.media)||'（媒体未指定）';
    if(!r.store){                       // 店舗未指定 → 全体（媒体のみ）
      ad+=r.cost;
      (byMedia[md]=byMedia[md]||{cost:0,net:0,guests:0}).cost+=r.cost;
      globalSet.add(md);
      continue;
    }
    // 広告DBの店舗名を { own:表示名, parent:売上側の親店舗 } に解決（子店舗は親の下に別行で表示）
    const res = (r.store in rcache)?rcache[r.store]:(rcache[r.store]=resolveStoreEx(r.store));
    if(!res || !scopeSet.has(res.parent)){
      if(!res) unmatched[r.store]=(unmatched[r.store]||0)+r.cost;  // どの店舗にも一致せず＝要確認
      continue;
    }
    const own=res.own; ownParent[own]=res.parent;
    if(excludeSet && excludeSet.size){
      const d0=new Date(r.t);
      if(excludeSet.has(String(own).trim()+'|'+d0.getFullYear()+'-'+String(d0.getMonth()+1).padStart(2,'0'))) continue;
    }
    ad+=r.cost;
    (byStore[own]=byStore[own]||{cost:0,net:0,guests:0}).cost+=r.cost;
    (byMedia[md]=byMedia[md]||{cost:0,net:0,guests:0}).cost+=r.cost;
    (byStoreMedia[own]=byStoreMedia[own]||{})[md]=(byStoreMedia[own][md]||0)+r.cost;
    pairSet.add(own+'|'+md);
  }
  // 媒体経由売上：媒体別売上（分析_媒体別日次）と店舗×媒体（正規化後）で自動突合
  let medNet=0;
  for(const r of D.media){
    if(!scopeSet.has(r.store)) continue;
    if(r.t<a||r.t>b) continue;
    const cm=canonMedia(r.media);
    const pair=pairSet.has(r.store+'|'+cm), glob=globalSet.has(cm);
    if(!pair&&!glob) continue;
    medNet+=r.net;
    if(pair&&byStore[r.store]){ byStore[r.store].net+=r.net; byStore[r.store].guests+=r.guests; }
    if(byMedia[cm]){ byMedia[cm].net+=r.net; byMedia[cm].guests+=r.guests; }
  }
  return { ad, medNet, byStore, byMedia, byStoreMedia, unmatched, ownParent };
}
// ===== 広告管理の「登録の不足」判定（TK-ad-partial・表示だけ。数字・計算は変えない）=====
// 2026-09以降、広告管理（ad_costs）の登録が請求書のPL反映に追いついていない月がある。そのまま見ると費用・CPA・ROASが
// 実際より安く(良く)見えるため、「登録済みの広告費 ÷ PLの広告宣伝費」が線より低い月・店を検出して帯と「参考」を出す。
// PLに広告宣伝費の行がある月は2026-08以降のみ（それ以前はPL側が別の入れ方で比べられない＝判定しない）。
const AD_COVER_MIN_=0.8;          // 線。税込・税抜の差(1.10)や一部媒体(JAPAN SELECT等)の抜けを見込み、0.8未満だけを「一部のみ」とする
const AD_PL_FROM_='2026-08';      // PLの広告宣伝費で比べられる最初の月
const AD_PL_ITEM_='広告宣伝費';
function adYm_(t){ const d=new Date(t); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0'); }
// 範囲(mS〜mE・日付ms)の月ごとに判定。戻り値 { partial:[{ym,stores,ratio}], wait:[ym], plUnread:bool, flagStores:Set(親店舗名), any:bool }
function adCoverage_(scopeSet, mS, mE){
  const out={ partial:[], wait:[], plUnread:false, plUnreadMonths:[], flagStores:new Set(), any:false };
  const now=new Date(), curYm=now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0');
  const prevD=new Date(now.getFullYear(),now.getMonth()-1,1), prevYm=prevD.getFullYear()+'-'+String(prevD.getMonth()+1).padStart(2,'0');
  const yms=[]; { let d=new Date(mS); d=new Date(d.getFullYear(),d.getMonth(),1); const end=new Date(mE);
    while(d<=end){ yms.push(d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')); d=new Date(d.getFullYear(),d.getMonth()+1,1); } }
  const targets=yms.filter(y2=>y2>=AD_PL_FROM_);
  if(!targets.length) return out;
  const tset=new Set(targets);
  const plOk=!!(D.pl&&D.pl.length);   // PLの行が1件も届かない人（PLの権限が無い・読めない）は判定できない
  const rc={};
  const par=(nm)=>{ if(!nm) return ''; const r=(nm in rc)?rc[nm]:(rc[nm]=resolveStoreEx(nm)); return r&&scopeSet.has(r.parent)?r.parent:null; };
  const pl={}, ad={};   // 'ym|親店舗' → 金額
  if(plOk){
    for(const r of (D.pl||[])){
      if(r.item!==AD_PL_ITEM_) continue;
      const ym=adYm_(r.t); if(!tset.has(ym)) continue;
      const pn=par(r.store); if(!pn) continue;
      const k=ym+'|'+pn; pl[k]=(pl[k]||0)+r.amount;
    }
  }
  for(const r of (D.ad||[])){
    const ym=adYm_(r.t); if(!tset.has(ym)) continue;
    const pn=par(r.store); if(!pn) continue;
    const k=ym+'|'+pn; ad[k]=(ad[k]||0)+r.cost;
  }
  targets.forEach(ym=>{
    const recent=(ym===curYm||ym===prevYm);
    if(!plOk){ out.plUnread=true; out.plUnreadMonths.push(ym); out.any=true; return; }   // 権限が無い人も含め、比べられる月は全て「確認できません」
    let plSum=0, adSum=0, n=0;
    scopeSet.forEach(pn=>{
      const pv=pl[ym+'|'+pn]||0, av=ad[ym+'|'+pn]||0;
      if(pv>0){ plSum+=pv; adSum+=av; if(av/pv<AD_COVER_MIN_){ n++; out.flagStores.add(pn); } }
    });
    if(plSum<=0){ if(recent){ out.wait.push(ym); out.any=true; } return; }   // PLに請求がまだ入っていない月＝割合が出せない
    if(n>0){ out.partial.push({ym,stores:n,ratio:adSum/plSum}); out.any=true; }
  });
  return out;
}
function adCoverageBandHtml_(cov){
  if(!cov||!cov.any) return '';
  const showPl=myTabs().indexOf('pl')>=0;      // PLを見られない人には、PLとの割合・金額は見せない
  const ml=(ym)=>(+ym.slice(5))+'月';
  const rows=[];
  if(cov.partial.length){
    const ms=cov.partial.map(x=>ml(x.ym)).join('・');
    rows.push(`<b>${ms}分は、広告費が一部しか登録されていません。</b>費用・件数あたりの費用（CPA）・ROAS・差引利益は実際より良く（安く）出ています。下の数字は<b>参考</b>です。`
      +(showPl?`<br><span class="mut">（PLの広告宣伝費に対する登録済みの割合: ${cov.partial.map(x=>ml(x.ym)+' 約'+Math.round(x.ratio*100)+'%・該当'+x.stores+'店').join(' ／ ')}）</span>`:''));
  }
  if(cov.wait.length){
    rows.push(`<b>${cov.wait.map(ml).join('・')}分は、まだ登録の途中です。</b>請求書がPLにまだ入っていないため、広告費が足りているか確認できません。この月の費用・CPA・ROASは<b>参考</b>です。`);
  }
  if(cov.plUnread){
    rows.push(`<b>${cov.plUnreadMonths.map(ml).join('・')}分は、この画面では広告費が足りているか確認できません。</b>費用・CPA・ROASは実際より良く（安く）出ている場合があります。<b>参考</b>です。`);
  }
  return `<div class="note-box" style="border-color:#e6cf8f;background:#fff8e1;color:#5c4a14;margin-bottom:12px" data-ad-cover="1">`
    +`<b style="color:#8a6100">⚠ 広告費が未登録・一部のみの月があります</b><br>`+rows.join('<br>')+`</div>`;
}
function roasBadge(cost, net, ref){
  if(!(cost>0)) return '<span class="badge zero">—</span>';
  if(!(net>0)) return '<span class="badge zero">売上未突合</span>';
  const v=net/cost;
  if(ref) return `<span class="badge zero" title="広告費が未登録・一部のみの月を含むため参考値です（良し悪しの判定はしません）">${v.toFixed(1)}倍（参考）</span>`;
  const cls=v<1?'ng':(v<3?'mid':'ok');
  return `<span class="badge ${cls}">${v.toFixed(1)}倍</span>`;
}
// 広告効果（アクセス・ネット予約）を店舗解決つきで集計。単価設定から予想売上も算出
function adFxAgg(scopeSet,a,b){
  const mk=()=>({access:0,grp:0,ppl:0,tel:0,exp:0,telGrp:0,telPpl:0});
  const byMedia={}, byStore={}, rc={}, tot=mk(), noTanka=new Set(); let rows=0;
  for(const r of D.adfx){
    if(r.t<a||r.t>b) continue;
    const cm=canonMedia(r.media)||'（媒体未指定）';
    let own='';
    if(r.store){
      const res=(r.store in rc)?rc[r.store]:(rc[r.store]=resolveStoreEx(r.store));
      if(!res||!scopeSet.has(res.parent)) continue;
      own=res.own;
    }
    const tk=tankaOf(own,r.media?cm:'');
    const cv2=tankaCvOf(own,r.media?cm:''), avg2=tankaAvgOf(own,r.media?cm:'');
    const telGrp=r.tel*cv2, telPpl=telGrp*avg2;             // 電話数×電話CV＝組数、×平均1組人数＝人数
    const exp=(r.ppl+telPpl)*tk;                            // 予想売上＝(ネット予約人数＋電話由来人数)×設定単価
    if((r.ppl>0||telPpl>0)&&!(tk>0)) noTanka.add((own||'全店')+'×'+cm);
    rows++;
    const add=(o)=>{ o.access+=r.access;o.grp+=r.grp;o.ppl+=r.ppl;o.tel+=r.tel;o.exp+=exp;o.telGrp+=telGrp;o.telPpl+=telPpl; };
    add(tot);
    add(byMedia[cm]=byMedia[cm]||mk());
    if(own) add(byStore[own]=byStore[own]||mk());
  }
  return {byMedia,byStore,tot,noTanka,rows};
}
function viewAd(){
  fetchTankaDb_();
  const sc=scopeStores(); const selN=selStoreName();          // 店舗タブで選択中の店舗（全店なら null）
  const scopeSet=new Set(selN?[selN]:sc);
  if(!D.ad.length){
    const live=!!(S.auth&&S.auth.token);
    const received=(D.receivedKeys||[]).includes('広告')||(D.receivedKeys||[]).includes('ad');
    const diag=D.diag&&D.diag['広告'];
    let diagBox='';
    if(live){
      if(received && diag && diag.indexOf('OK')!==0){
        // シートは受信できたが取り込めていない＝原因を明示
        diagBox=`<div class="note-box" style="border-color:#e8cfc2;background:#faf0ec;color:#5c5348">
          <b style="color:#b5502f">⚠ 「DB_広告」シートは受信していますが、表示できる行がありません。</b><br>
          取込結果：<b>${esc(diag)}</b><br>
          よくある原因：①「日付」または「年月」列が空／形式が違う（例 2026/07/01 や 2026/07）　②広告費が数値でない　③「確認」列を使う運用で1行もチェックが無い（※チェックが1つも無ければ全行表示に変更済みです）<br>
          「日付」と「広告費」列を確認してください。</div>`;
      } else if(!received){
        diagBox=`<div class="note-box" style="border-color:#e8cfc2;background:#faf0ec;color:#5c5348">
          <b style="color:#b5502f">⚠ 「DB_広告」シートを受信できていません。</b><br>
          チェック：①シート名が正確に <code>DB_広告</code>（アンダーバー付き）か　②別名なら「接続設定」タブに <code>ad</code> キーで実シート名を登録し「有効」を <code>TRUE</code> に　③GASを最新にして再デプロイ済みか　④更新後1分ほど待つ／「↻更新」<br>
          受信済みキー：${esc((D.receivedKeys||[]).join(' , ')||'なし')}</div>`;
      }
    }
    return storeSegHtml()+`<div class="ctrl-bar no-print">
      ${canUse('adInput')?`<button class="icon-btn primary" onclick="App.openAdInput()">✎ 広告費を入力</button>`:''}
      ${canUse('rsvImport')?`<button class="icon-btn" onclick="App.openRsvImport()">⬆ 予約CSVを取込</button>`:''}
      ${canUse('tankaEdit')?`<button class="icon-btn" onclick="App.openTankaSettings()">⚙ 単価設定</button>`:''}
    </div><div class="panel"><div class="panel-head"><div><h3>広告管理</h3><div class="sub">実データ（DB_広告シート）のみ表示・サンプルは入っていません</div></div></div>
    ${diagBox||`<div class="note-box">
      広告データはまだ接続されていません。スプレッドシートに <code>DB_広告</code> という名前のシートを作り、
      <code>日付</code>（例 2026/07/01）／ <code>店舗名</code> ／ <code>媒体</code> ／ <code>広告費</code> を入力すると、このタブに自動表示されます。<br>
      店舗別・媒体別のROAS（売上÷広告費）・広告費率・12ヶ月推移を表示します。
    </div>`}</div>`+extraSheetsHtml();
  }
  const ref=D.refDate||new Date();
  const P=S.adPeriod||'month';
  // 期間：月次（前月比較）／年間（前年比較）／期間指定（前期間比較）。mS〜mE=対象、pS〜pE=比較用。
  let mS,mE,pS,pE,mLabel,prevName='前月',ctrlHtml='';
  let y,m,yy,cS,cE;   // y/m=月次用、yy=年間用、cS/cE=期間指定の開始・終了日
  if(P==='year'){
    yy=+(S.adYear||ref.getFullYear());
    const endD=(yy===ref.getFullYear())?new Date(ref.getFullYear(),ref.getMonth()+1,0):new Date(yy,11,31);
    mS=dayMs(new Date(yy,0,1)); mE=dayMs(endD);
    pS=dayMs(new Date(yy-1,0,1)); pE=dayMs(sub1y(endD));
    prevName='前年';
    mLabel=yy+'年';
    const years=[...new Set(D.ad.map(r=>new Date(r.t).getFullYear()).concat(D.daily.map(x=>new Date(x.t).getFullYear())))].filter(v=>v>2000).sort();
    if(!years.length) years.push(ref.getFullYear());
    ctrlHtml=`<select onchange="App.set('adYear',this.value)">${years.map(v=>`<option ${String(yy)===String(v)?'selected':''}>${v}</option>`).join('')}</select>`;
  } else if(P==='custom'){
    const pI=(s2)=>{const p2=String(s2).split('-');return new Date(+p2[0],+p2[1]-1,+p2[2]);};
    cS=S.adStart?pI(S.adStart):new Date(ref.getFullYear(),ref.getMonth()-2,1);
    cE=S.adEnd?pI(S.adEnd):new Date(ref.getFullYear(),ref.getMonth()+1,0);
    if(dayMs(cS)>dayMs(cE)){ const t=cS;cS=cE;cE=t; }
    mS=dayMs(cS); mE=dayMs(cE);
    const span=Math.round((mE-mS)/86400000)+1;
    pS=dayMs(addD(cS,-span)); pE=dayMs(addD(cS,-1));
    prevName='前期間';
    mLabel=(cS.getFullYear())+'/'+(cS.getMonth()+1)+'/'+cS.getDate()+'〜'+(cE.getMonth()+1)+'/'+cE.getDate();
    ctrlHtml=`${ymdSelect('adStart',S.adStart,'')} 〜 ${ymdSelect('adEnd',S.adEnd,'')}`;
  } else {
    const m0=S.adMonth?new Date(+S.adMonth.split('-')[0],+S.adMonth.split('-')[1]-1,1):new Date(ref.getFullYear(),ref.getMonth(),1);
    y=m0.getFullYear(); m=m0.getMonth();
    mS=dayMs(new Date(y,m,1)); mE=dayMs(new Date(y,m+1,0));
    pS=dayMs(new Date(y,m-1,1)); pE=dayMs(new Date(y,m,0));
    mLabel=y+'年 '+(m+1)+'月';
    ctrlHtml=ymSelect('adMonth', y, m);
  }
  const cur=adAgg(scopeSet,mS,mE), prv=adAgg(scopeSet,pS,pE);
  const cov=adCoverage_(scopeSet,mS,mE), refAll=cov.any;   // 広告費の登録不足の判定（表示だけ）
  const refFor=(parentName)=>cov.plUnread||cov.wait.length>0||cov.flagStores.has(parentName);
  const totalSales=stat(scopeSet,mS,mE,null).sales;
  const roas=cur.ad>0?cur.medNet/cur.ad:0;
  const pRoas=prv.ad>0?prv.medNet/prv.ad:0;
  const adRate=totalSales>0?cur.ad/totalSales*100:0;
  const profit=cur.medNet-cur.ad;
  const mom=(c,p,invert)=>{ if(!(p>0)) return {t:prevName+' —',cls:'mut'}; const d=(c-p)/p*100; const up=d>=0; return { t:prevName+'比 '+(up?'+':'▲')+Math.abs(d).toFixed(1)+'%', cls:(invert?!up:up)?'up':'dn' }; };
  let h=storeSegHtml();
  h+=`<div class="ctrl-bar no-print">
    <div class="seg">${[['month','月'],['year','年'],['custom','期間指定']].map(([k,l])=>`<button class="${P===k?'on':''}" onclick="App.set('adPeriod','${k}')">${l}</button>`).join('')}</div>
    ${ctrlHtml}
    ${canUse('adInput')?`<button class="icon-btn primary" onclick="App.openAdInput()">✎ 広告費を入力</button>`:''}
    ${canUse('adSales')?`<button class="icon-btn primary" onclick="App.openAdSales()">✎ 売上を入力</button>`:''}
    ${canUse('rsvImport')?`<button class="icon-btn" onclick="App.openRsvImport()">⬆ 予約CSVを取込</button>`:''}
    ${canUse('tankaEdit')?`<button class="icon-btn" onclick="App.openTankaSettings()">⚙ 単価設定</button>`:''}
    <span class="period-label">広告費用対効果（${mLabel}${selN?' ／ '+esc(selN):''}）</span></div>`;
  // データの出どころを見える化：この画面の数字がどこから来ているかを表示
  let a0=0,a1=0; for(const r of D.ad){ if(!a0||r.t<a0)a0=r.t; if(r.t>a1)a1=r.t; }
  const fmtD=(t)=>{ const d=new Date(t); return d.getFullYear()+'/'+(d.getMonth()+1)+'/'+d.getDate(); };
  const srcLine=D.adSrc==='kd'
    ?`<span style="color:#4c7d5c;font-weight:700">● データベース（Supabase）の実データを表示中</span>（広告費 ${cnt(D.ad.length)}件 ／ データ期間 ${fmtD(a0)}〜${fmtD(a1)}）`
    :D.adSrc==='sheet'
    ?`<span style="color:#4c7d5c;font-weight:700">● スプレッドシート（管理シート💾広告費DB／DB_広告）の実データを表示中</span>（全${cnt(D.ad.length)}件 ／ データ期間 ${fmtD(a0)}〜${fmtD(a1)} ／ 最終同期 ${esc(S.lastSync||'—')}）`
    :`<span style="color:#a2803f;font-weight:700">⚠ サンプル（架空）データを表示中</span> — 管理シートの「💾広告費DB」に実データが入ると自動で置き換わります`;
  h+=adCoverageBandHtml_(cov);
  h+=`<div class="panel no-print"><div class="panel-head"><div><h3>この画面の数字の出どころ</h3>
    <div class="sub">${srcLine}</div></div></div>
    <div class="note-box">
      <b>広告費</b> ← 「広告費を入力」と請求書からの自動反映（データベース）。<br>
      <b>媒体経由売上・来店人数</b> ← 媒体別売上シート（分析_媒体別日次）と媒体名で自動突合（例: 鶏HP→ホットペッパー、匠味GN→ぐるなび）<br>
      <b>総売上（広告費率の分母）</b> ← 日別売上シート（分析_日別店舗）<br>
      <b>アクセス数・ネット予約（CVR／CPA／予想売上）</b> ← 「売上を入力」（データベース）　<b>設定単価</b> ← 「単価設定」（データベース）<br>
      <b>予約分析（曜日別・当日予約の時刻）</b> ← 管理シートの「💾予約DB」タブ（予約一覧CSVをそのまま貼り付け。タブはGAS更新で自動作成）
    </div></div>`;
  // KPIカード
  let kA=mom(cur.ad,prv.ad,true); const kN=mom(cur.medNet,prv.medNet,false);
  const refPrev=adCoverage_(scopeSet,pS,pE).any;   // 前の月が不足なら、広告費の前月比も当てにならない
  let kR=pRoas>0?{t:'前月 '+pRoas.toFixed(1)+'倍',cls:roas>=pRoas?'up':'dn'}:{t:'前月 —',cls:'mut'};
  let kP={t:'差引利益 '+(profit>=0?'':'▲')+yen(Math.abs(profit)).slice(1)+'円',cls:profit>=0?'up':'dn'};
  if(refAll||refPrev){ kA={t:'参考：'+kA.t,cls:'mut'}; }   // 広告費が減って良く見える誤りを防ぐ。媒体経由売上の前月比はそのまま
  if(refAll){ kR={t:'参考（広告費が未登録・一部のみ）',cls:'mut'}; kP={t:'参考：差引利益 '+(profit>=0?'':'▲')+yen(Math.abs(profit)).slice(1)+'円',cls:'mut'}; }   // 良し悪しの色・前月比の判定を出さない
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">広告費（${esc(mLabel)}）</div><div class="vl">${yen(cur.ad)}</div><div class="yy ${kA.cls}">${kA.t}</div></div>
    <div class="kpi"><div class="lb">媒体経由売上</div><div class="vl">${yen(cur.medNet)}</div><div class="yy ${kN.cls}">${kN.t}</div></div>
    <div class="kpi"><div class="lb">ROAS（売上÷広告費）</div><div class="vl">${cur.ad>0?roas.toFixed(1)+'倍':'—'}</div><div class="yy ${kR.cls}">${kR.t}</div></div>
    <div class="kpi"><div class="lb">広告費率（対総売上）</div><div class="vl">${totalSales>0?adRate.toFixed(1)+'%':'—'}</div><div class="yy ${kP.cls}">${kP.t}</div></div>
  </div>`;
  // 店舗別（子店舗＝サブブランドは親の下に別行で表示）
  const parentOf=(nm)=>cur.ownParent[nm]||nm;
  const isChild=(nm)=>cur.ownParent[nm]&&cur.ownParent[nm]!==nm;
  h+=`<div class="panel"><div class="panel-head"><div><h3>${selN?esc(selN)+'の':'店舗別 '}広告費用対効果（${mLabel}）</h3>
    <div class="sub">ROAS: 3倍以上=良好 ／ 1〜3倍=要改善 ／ 1倍未満=広告費割れ　※同一店舗のサブブランドは親店舗の下に別行で表示${refAll?'<br><b style="color:#8a6100">広告費が未登録・一部のみの店・月は「参考」表示です（良し悪しは判定しません）</b>':''}</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>広告費</th><th>媒体経由売上</th><th>ROAS</th><th>総売上（当月）</th><th>広告費率</th></tr></thead><tbody>`;
  const expA=[];
  // 親でグループ化 → 親を先頭、その下に子。グループは広告費合計の多い順
  const grpCost={}; Object.keys(cur.byStore).forEach(nm=>{ const p=parentOf(nm); grpCost[p]=(grpCost[p]||0)+cur.byStore[nm].cost; });
  const ordered=Object.keys(cur.byStore).sort((x,y)=>{
    const px=parentOf(x), py=parentOf(y);
    if(px!==py) return (grpCost[py]-grpCost[px])||(px<py?-1:1);
    const cx=isChild(x)?1:0, cy=isChild(y)?1:0; if(cx!==cy) return cx-cy;   // 親→子
    return cur.byStore[y].cost-cur.byStore[x].cost;
  });
  ordered.forEach(nm=>{
    const o=cur.byStore[nm];
    const sl=stat(null,mS,mE,nm).sales;
    const rate=sl>0?o.cost/sl*100:0;
    const tag=isChild(nm)?` <span class="mut" style="font-size:11px">（${esc(parentOf(nm))}）</span>`:'';
    h+=`<tr><td style="${isChild(nm)?'padding-left:22px':''}">${shortStoreTd(nm)}${tag}</td><td>${yen(o.cost)}</td><td>${yen(o.net)}</td><td>${roasBadge(o.cost,o.net,refFor(parentOf(nm)))}</td><td>${sl>0?yen(sl):'—'}</td><td class="${rate>10&&!refFor(parentOf(nm))?'warn':''}">${sl>0?rate.toFixed(1)+'%'+(refFor(parentOf(nm))?'（参考）':''):'—'}</td></tr>`;
    expA.push([nm+(isChild(nm)?'（'+parentOf(nm)+'）':''),Math.round(o.cost),Math.round(o.net),o.cost>0&&o.net>0?(o.net/o.cost).toFixed(2):'',Math.round(sl),sl>0?rate.toFixed(1)+'%':'']);
  });
  h+=`<tr class="total"><td>合計</td><td>${yen(cur.ad)}</td><td>${yen(cur.medNet)}</td><td>${roasBadge(cur.ad,cur.medNet,refAll)}</td><td>${yen(totalSales)}</td><td>${totalSales>0?adRate.toFixed(1)+'%'+(refAll?'（参考）':''):'—'}</td></tr></tbody></table></div></div>`;
  EXPORT.push({ title:'店舗別広告費用対効果（'+mLabel+'）', headers:['店舗','広告費','媒体経由売上','ROAS','総売上','広告費率'], rows:expA });
  // 店舗名が売上側と一致しなかった広告（＝広告費率・ROASが出せない）を警告（全店表示時のみ）
  const umKeys=selN?[]:Object.keys(cur.unmatched||{});
  if(umKeys.length){
    h+=`<div class="panel"><div class="panel-head"><div><h3 style="color:#b5502f">⚠ 売上店舗と一致しなかった広告店舗名（${mLabel}）</h3>
      <div class="sub">下の店舗名は「分析_日別店舗」の店舗名と一致せず、売上と突き合わせできていません（この広告費は上の集計に含まれていません）</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>広告DBの店舗名</th><th>広告費（当月）</th></tr></thead><tbody>`;
    umKeys.sort((a2,b2)=>cur.unmatched[b2]-cur.unmatched[a2]).forEach(nm=>{ h+=`<tr><td>${esc(nm||'（空欄）')}</td><td>${yen(cur.unmatched[nm])}</td></tr>`; });
    h+=`</tbody></table></div>
    <div class="note-box" style="margin-top:12px"><b>スプレッドシートで紐づけできます（コード不要）。用途で2つのタブを使い分け:</b><br>
      ①同じ店舗の表記ゆれ（例 トリイチ本店＝鳥一代 本店）→ <code>DB_店舗名対応</code>（A列=広告の店舗名／B列=売上の店舗名）。売上店舗に<b>統合</b>されます。<br>
      ②別ブランドで同じ場所（例 匠味 新横浜は鶏武者 新横浜の下）→ <code>DB_店舗親子</code>（A列=子店舗／B列=親店舗）。親の下に<b>別行</b>で表示されます。<br>
      どちらも1行目は見出しでOK。保存して同期（最大1分／「↻更新」）で反映。<span style="color:var(--mut2)">※スペース・全角/半角差は自動吸収済み。</span></div></div>`;
    EXPORT.push({ title:'未突合の広告店舗名（要対応表）', headers:['広告DBの店舗名','広告費'], rows:umKeys.map(nm=>[nm,Math.round(cur.unmatched[nm])]) });
  }
  // 媒体別
  const medKeys=Object.keys(cur.byMedia);
  if(medKeys.length){
    h+=`<div class="panel"><div class="panel-head"><div><h3>媒体別 広告費用対効果（${mLabel}）</h3>
      <div class="sub">媒体別売上（DB_媒体別売上）と媒体名で自動突合${refAll?'<br><b style="color:#8a6100">広告費が未登録・一部のみの月を含むため、広告費・ROASは参考です</b>':''}</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>媒体</th><th>広告費</th><th>構成比</th><th>媒体経由売上</th><th>来店人数</th><th>ROAS</th></tr></thead><tbody>`;
    const expM=[];
    medKeys.sort((a2,b2)=>cur.byMedia[b2].cost-cur.byMedia[a2].cost).forEach(k=>{
      const o=cur.byMedia[k];
      h+=`<tr><td>${esc(k)}</td><td>${yen(o.cost)}</td><td>${cur.ad>0?(o.cost/cur.ad*100).toFixed(1)+'%':'—'}</td><td>${yen(o.net)}</td><td>${o.guests>0?cnt(o.guests)+'人':'—'}</td><td>${roasBadge(o.cost,o.net,refAll)}</td></tr>`;
      expM.push([k,Math.round(o.cost),cur.ad>0?(o.cost/cur.ad*100).toFixed(1)+'%':'',Math.round(o.net),Math.round(o.guests),o.cost>0&&o.net>0?(o.net/o.cost).toFixed(2):'']);
    });
    h+=`</tbody></table></div></div>`;
    EXPORT.push({ title:'媒体別広告費用対効果（'+mLabel+'）', headers:['媒体','広告費','構成比','媒体経由売上','来店人数','ROAS'], rows:expM });
  }
  // ネット予約ベースの費用対効果（DB_広告効果 × DB_単価設定）— 成果＝その月の広告に対するネット予約
  const fx=adFxAgg(scopeSet,mS,mE);
  if(D.adfx.length){
    const fmt0=(v)=>v>0?cnt(Math.round(v)):'—';
    const pct=(x2,z2)=>z2>0?(x2/z2*100).toFixed(1)+'%':'—';
    const cpa=(cost,n)=>(cost>0&&n>0)?yen(Math.round(cost/n)):'—';
    const mset=new Set(Object.keys(fx.byMedia)); Object.keys(cur.byMedia).forEach(k=>mset.add(k));
    const mks=Array.from(mset).sort((x2,z2)=>((fx.byMedia[z2]||{}).exp||0)-((fx.byMedia[x2]||{}).exp||0)||(((cur.byMedia[z2]||{}).cost||0)-((cur.byMedia[x2]||{}).cost||0)));
    h+=`<div class="panel"><div class="panel-head"><div><h3>ネット予約ベースの費用対効果（${mLabel}${selN?' ／ '+esc(selN):''}）</h3>
      <div class="sub">成果＝その月の広告へのネット予約。CVR＝予約組数÷アクセス ／ CPA＝広告費÷予約 ／ 予想売上＝ネット予約人数×設定単価 ＋ 電話数×電話CV×平均1組人数×設定単価（⚙単価設定）／ レジ実績は参考値${refAll?'<br><b style="color:#8a6100">広告費が未登録・一部のみの月を含むため、CPA・想定ROASは実際より良く出ています（参考）</b>':''}</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>媒体</th><th>広告費</th><th>アクセス</th><th>予約組数</th><th>予約人数</th><th>電話</th><th>CVR</th><th>CPA(組)</th><th>CPA(人)</th><th>予想売上</th><th>想定ROAS</th><th>参考:レジ実績</th></tr></thead><tbody>`;
    const expF=[];
    mks.forEach(k=>{
      const o=fx.byMedia[k]||{access:0,grp:0,ppl:0,tel:0,exp:0};
      const cost=(cur.byMedia[k]||{}).cost||0, reg=(cur.byMedia[k]||{}).net||0;
      h+=`<tr><td>${esc(k)}</td><td>${cost>0?yen(cost):'—'}</td><td>${fmt0(o.access)}</td><td>${fmt0(o.grp)}</td><td>${fmt0(o.ppl)}</td><td>${fmt0(o.tel)}</td><td>${pct(o.grp,o.access)}</td><td>${cpa(cost,o.grp)}</td><td>${cpa(cost,o.ppl)}</td><td>${o.exp>0?yen(o.exp):'—'}</td><td>${roasBadge(cost,o.exp)}</td><td class="mut">${reg>0?yen(reg):'—'}</td></tr>`;
      expF.push([k,Math.round(cost),Math.round(o.access),Math.round(o.grp),Math.round(o.ppl),Math.round(o.tel),o.access>0?(o.grp/o.access*100).toFixed(1)+'%':'',cost>0&&o.grp>0?Math.round(cost/o.grp):'',cost>0&&o.ppl>0?Math.round(cost/o.ppl):'',Math.round(o.exp),cost>0&&o.exp>0?(o.exp/cost).toFixed(2):'',Math.round(reg)]);
    });
    const T=fx.tot;
    h+=`<tr class="total"><td>合計</td><td>${yen(cur.ad)}</td><td>${fmt0(T.access)}</td><td>${fmt0(T.grp)}</td><td>${fmt0(T.ppl)}</td><td>${fmt0(T.tel)}</td><td>${pct(T.grp,T.access)}</td><td>${cpa(cur.ad,T.grp)}</td><td>${cpa(cur.ad,T.ppl)}</td><td>${T.exp>0?yen(T.exp):'—'}</td><td>${roasBadge(cur.ad,T.exp)}</td><td class="mut">${cur.medNet>0?yen(cur.medNet):'—'}</td></tr></tbody></table></div>`;
    if(fx.noTanka.size){
      h+=`<div class="note-box" style="margin-top:12px"><b style="color:#b5502f">⚠ 設定単価が未登録のため予想売上に入っていない組合せ：</b>${Array.from(fx.noTanka).slice(0,8).map(esc).join('、')}${fx.noTanka.size>8?' ほか':''}<br>
      ${canUse('tankaEdit')?'上の「⚙ 単価設定」ボタンから追加してください（店舗空欄＝全店共通）。':'<code>⚙単価設定</code> タブ（店舗名／媒体／設定単価／平均1組人数／電話CV）に行を追加してください（店舗名空欄＝全店共通）。'}</div>`;
    }
    h+=`</div>`;
    EXPORT.push({ title:'ネット予約ベース費用対効果（'+mLabel+'）', headers:['媒体','広告費','アクセス','予約組数','予約人数','電話','CVR','CPA組','CPA人','予想売上','想定ROAS','参考レジ実績'], rows:expF });
  } else {
    h+=`<div class="panel no-print"><div class="panel-head"><div><h3>ネット予約ベースの費用対効果（未設定）</h3>
      <div class="sub">アクセス数・ネット予約を入れると CVR／CPA（一人当たり獲得費用）／予想売上／想定ROAS を自動計算します</div></div></div>
    <div class="note-box">広告費用対効果_管理シートに入力すると、この場所に自動表示されます（転記・IMPORTRANGE不要）：<br>
      ① <code>💾売上DB</code> ＝ 年月／店舗／媒体／アクセス数／予約件数／来店人数／電話数<br>
      ② <code>⚙単価設定</code> ＝ 店舗名／媒体／設定単価／平均1組人数／電話CV（予想売上＝ネット予約人数×設定単価 ＋ 電話数×電話CV×平均1組人数×設定単価。タブはGAS更新で自動作成）<br>
      ※GAS（Code.gs）を最新版に更新してください。ダッシュボード側の <code>DB_広告効果</code>／<code>DB_単価設定</code> は予備の入力先として残ります。</div></div>`;
  }
  // 予約分析（曜日別×当日予約の申込時刻）— 管理シート「💾予約DB」（予約一覧CSV貼り付け）
  // 2026-08-28追加（A-6）: 新設「予約」タブでBigQuery自動取込データ（stg_reservation）による同じ分析・
  // 予約帳（タイムライン/カレンダー/リスト）が見られる。数字を突き合わせて確認できるまでは、
  // このブロック（旧・手動CSV取込データ）はそのまま残す（設計書§8.9・並行稼働の方針）。
  h+=`<div class="note-box no-print" style="margin-bottom:12px">🆕 新しい「予約」タブでも、自動取込データ（BigQuery）を使った予約帳・予約分析が見られます（比較確認中）。</div>`;
  if((D.rsv||[]).length){
    const rsv=D.rsv.filter(r=>{
      if(r.t<mS||r.t>mE) return false;
      if(r.store){ const res=resolveStoreEx(r.store); if(res&&!scopeSet.has(res.parent)) return false; }
      return true;
    });
    if(rsv.length){
      const isCxl=(st)=>/キャンセル/.test(st);
      const wnames=['日','月','火','水','木','金','土'];
      const wd=Array.from({length:7},()=>({grp:0,ppl:0,net:0,same:0,cxl:0}));
      let tGrp=0,tPpl=0,tNet=0,tSame=0,tCxl=0,tWalk=0;
      const hist=new Array(24).fill(0); const sameWin={};
      for(const r of rsv){
        const w=new Date(r.t).getDay(); const o=wd[w]; const cx=isCxl(r.st); const walk=rsvWalkinCh_(r.win);
        o.grp++; tGrp++;
        if(!cx){ o.ppl+=r.n; tPpl+=r.n; }
        if(cx){ o.cxl++; tCxl++; }
        if(/ネット/.test(r.win)){ o.net++; tNet++; }
        if(walk) tWalk++;
        if(!cx&&!walk&&r.ct&&r.ct===r.t){
          o.same++; tSame++;
          if(r.ch>=0&&r.ch<24) hist[Math.floor(r.ch)]++;
          const wk=r.win||'（不明）'; sameWin[wk]=(sameWin[wk]||0)+1;
        }
      }
      const pc=(x2,z2)=>z2>0?(x2/z2*100).toFixed(0)+'%':'—';
      const maxGrp=Math.max.apply(null,wd.map(o=>o.grp).concat([1]));
      h+=`<div class="panel"><div class="panel-head"><div><h3>予約分析：曜日別（${mLabel}${selN?' ／ '+esc(selN):''}）</h3>
        <div class="sub">出典：管理シート「💾予約DB」全${cnt(rsv.length)}件 ／ 当日予約率 ${pc(tSame,Math.max(tGrp-tCxl-tWalk,0))}（ウォークイン・キャンセル除く）／ キャンセル率 ${pc(tCxl,tGrp)}</div></div></div>
      <div class="scroll-x"><table class="tbl"><thead><tr><th>曜日</th><th>予約組数</th><th></th><th>人数</th><th>ネット予約</th><th>当日予約</th><th>キャンセル</th><th>キャンセル率</th></tr></thead><tbody>`;
      const expW=[];
      [1,2,3,4,5,6,0].forEach(w=>{
        const o=wd[w];
        h+=`<tr><td>${wnames[w]}</td><td>${cnt(o.grp)}</td><td style="min-width:120px"><div style="background:#4c7d5c;height:10px;border-radius:3px;width:${Math.round(o.grp/maxGrp*100)}%"></div></td><td>${cnt(o.ppl)}</td><td>${cnt(o.net)}</td><td>${cnt(o.same)}</td><td>${cnt(o.cxl)}</td><td>${pc(o.cxl,o.grp)}</td></tr>`;
        expW.push([wnames[w],o.grp,o.ppl,o.net,o.same,o.cxl,o.grp>0?(o.cxl/o.grp*100).toFixed(1)+'%':'']);
      });
      h+=`<tr class="total"><td>合計</td><td>${cnt(tGrp)}</td><td></td><td>${cnt(tPpl)}</td><td>${cnt(tNet)}</td><td>${cnt(tSame)}</td><td>${cnt(tCxl)}</td><td>${pc(tCxl,tGrp)}</td></tr></tbody></table></div></div>`;
      EXPORT.push({ title:'予約分析 曜日別（'+mLabel+'）', headers:['曜日','予約組数','人数','ネット予約','当日予約','キャンセル','キャンセル率'], rows:expW });
      const hmax=Math.max.apply(null,hist.concat([1])), hTot=hist.reduce((a2,b3)=>a2+b3,0);
      if(hTot>0){
        let lo=hist.findIndex(v=>v>0), hi2=23; while(hi2>0&&!hist[hi2])hi2--;
        lo=Math.min(lo,10); hi2=Math.max(hi2,21);
        const winTxt=Object.keys(sameWin).sort((a2,b3)=>sameWin[b3]-sameWin[a2]).map(k=>esc(k)+' '+sameWin[k]+'件').join('、');
        h+=`<div class="panel"><div class="panel-head"><div><h3>当日予約：申込時刻の分布（${mLabel}）</h3>
          <div class="sub">作成日＝来店日の予約 ${cnt(hTot)}件（ウォークイン・キャンセル除く）が何時に入ったか ／ 窓口内訳：${winTxt}</div></div></div>
        <div style="display:flex;align-items:flex-end;gap:4px;height:130px;padding:8px 4px 0">`;
        for(let hh2=lo;hh2<=hi2;hh2++){
          h+=`<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:2px;height:100%"><div style="font-size:10px;color:#8a7f6f">${hist[hh2]||''}</div><div style="width:70%;background:${hist[hh2]===hmax?'#b23b2e':'#4c7d5c'};border-radius:3px 3px 0 0;height:${Math.max(hist[hh2]/hmax*80,2)}px"></div><div style="font-size:10px;color:#8a7f6f">${hh2}時</div></div>`;
        }
        h+=`</div><div class="note-box" style="margin-top:8px">当日予約のピークは <b>${hist.indexOf(hmax)}時台</b>。その少し前の時間帯に空席情報の更新・SNS投稿・掲載枠の見直しを行うと当日集客に効きやすくなります。</div></div>`;
        EXPORT.push({ title:'当日予約 申込時刻分布（'+mLabel+'）', headers:['時台','件数'], rows:hist.map((v,i2)=>[i2+'時',v]).filter(r2=>r2[1]>0) });
      }
    } else {
      let r0=0,r1=0; for(const r of D.rsv){ if(!r0||r.t<r0)r0=r.t; if(r.t>r1)r1=r.t; }
      h+=`<div class="panel no-print"><div class="panel-head"><div><h3>予約分析（${mLabel}：データなし）</h3>
        <div class="sub">予約データの期間：${fmtD(r0)}〜${fmtD(r1)}（‹ › で月を切り替えると表示されます）</div></div></div></div>`;
    }
  } else {
    h+=`<div class="panel no-print"><div class="panel-head"><div><h3>予約分析（曜日別・当日予約の時刻）— 未接続</h3>
      <div class="sub">予約一覧CSVを貼り付けると曜日別の予約傾向と当日予約の申込時刻分布を自動表示します</div></div></div>
    <div class="note-box">管理シートの <code>💾予約DB</code> タブ（GAS更新で自動作成）に、食べログ等の管理画面からエクスポートした<b>予約一覧CSVをそのまま貼り付け</b>るだけでOK（ヘッダー行ごと・列の並びは自由・列名で自動判定）。<br>
      使う列：<code>来店日</code>／<code>来店時間</code>／<code>人数</code>／<code>ステータス</code>／<code>受付窓口</code>／<code>作成日</code>／<code>作成時間</code>（複数店舗ぶんを貼る場合は<code>店舗名</code>列を追加）<br>
      ※GAS（Code.gs）を最新版に更新してください。</div></div>`;
  }
  // 広告費・媒体経由売上の月次推移。期間に合わせて対象月を決める：
  //  月＝直近12ヶ月／年＝その年の1〜12月／期間指定＝開始月〜終了月
  const chartMonths=[];
  if(P==='year'){ for(let mm=0;mm<12;mm++) chartMonths.push(new Date(yy,mm,1)); }
  else if(P==='custom'){ let d=new Date(cS.getFullYear(),cS.getMonth(),1); const end=new Date(cE.getFullYear(),cE.getMonth(),1); while(dayMs(d)<=dayMs(end)){ chartMonths.push(new Date(d)); d=new Date(d.getFullYear(),d.getMonth()+1,1); } }
  else { for(let i=11;i>=0;i--) chartMonths.push(new Date(y,m-i,1)); }
  const chartTitle=P==='year'?('（'+yy+'年'+(selN?'・'+esc(selN):'')+'）'):P==='custom'?('（'+esc(mLabel)+(selN?'・'+esc(selN):'')+'）'):('（直近12ヶ月'+(selN?'・'+esc(selN):'')+'）');
  const cat=[],adArr=[],netArr=[],roasArr=[],refArr=[];
  chartMonths.forEach(d=>{
    const a2=dayMs(d), b2=dayMs(new Date(d.getFullYear(),d.getMonth()+1,0));
    const g=adAgg(scopeSet,a2,b2);
    refArr.push(adCoverage_(scopeSet,a2,b2).any);
    cat.push(String(d.getFullYear()).slice(2)+'/'+(d.getMonth()+1));
    adArr.push(g.ad||null); netArr.push(g.medNet||null); roasArr.push(g.ad>0?g.medNet/g.ad:null);
  });
  const series=[{name:'媒体経由売上',color:'#4c7d5c',data:netArr},{name:'広告費',color:'#b23b2e',data:adArr}];
  const legend=series.map(s=>`<span><span class="sw" style="background:${s.color}"></span>${esc(s.name)}</span>`).join('');
  h+=`<div class="panel"><div class="panel-head"><div><h3>広告費と媒体経由売上の推移${chartTitle}</h3>
    <div class="sub">月次推移${P==='month'?'／〜'+mLabel:''}</div></div><div class="legend">${legend}</div></div>
    ${lineChart(cat,series,'sales')}
  <div class="scroll-x"><table class="tbl"><thead><tr><th>月</th><th>広告費</th><th>媒体経由売上</th><th>ROAS</th></tr></thead><tbody>`;
  const expT=[];
  cat.forEach((c,i)=>{
    h+=`<tr><td>${c}</td><td>${adArr[i]!=null?yen(adArr[i]):'—'}</td><td>${netArr[i]!=null?yen(netArr[i]):'—'}</td><td>${roasArr[i]!=null?roasArr[i].toFixed(1)+'倍'+(refArr[i]?'（参考）':''):'—'}</td></tr>`;
    expT.push([c,adArr[i]!=null?Math.round(adArr[i]):'',netArr[i]!=null?Math.round(netArr[i]):'',roasArr[i]!=null?roasArr[i].toFixed(2):'']);
  });
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:'広告費・媒体経由売上 12ヶ月推移', headers:['月','広告費','媒体経由売上','ROAS'], rows:expT });
  // PL連携（店舗×媒体マトリクス）
  const plMedia=medKeys.slice().sort((a2,b2)=>cur.byMedia[b2].cost-cur.byMedia[a2].cost);
  if(plMedia.length){
    h+=`<div class="panel"><div class="panel-head"><div><h3>PL連携用 広告費内訳（${mLabel}）</h3>
      <div class="sub">店舗×媒体の広告費マトリクス。右上の ⬇CSV でPL取込用にダウンロードできます</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th>${plMedia.map(k=>`<th>${esc(k)}</th>`).join('')}<th>合計</th></tr></thead><tbody>`;
    const expP=[];
    Object.keys(cur.byStoreMedia).sort((a2,b2)=>cur.byStore[b2].cost-cur.byStore[a2].cost).forEach(nm=>{
      const row=cur.byStoreMedia[nm];
      h+=`<tr><td>${esc(nm)}</td>${plMedia.map(k=>`<td>${row[k]?yen(row[k]):'—'}</td>`).join('')}<td>${yen(cur.byStore[nm].cost)}</td></tr>`;
      expP.push([nm].concat(plMedia.map(k=>Math.round(row[k]||0))).concat([Math.round(cur.byStore[nm].cost)]));
    });
    h+=`<tr class="total"><td>合計</td>${plMedia.map(k=>`<td>${yen(cur.byMedia[k].cost)}</td>`).join('')}<td>${yen(cur.ad)}</td></tr></tbody></table></div></div>`;
    EXPORT.push({ title:'PL連携_店舗×媒体 広告費（'+mLabel+'）', headers:['店舗'].concat(plMedia).concat(['合計']), rows:expP });
  }
  h+=extraSheetsHtml();
  return h;
}
function extraSheetsHtml(){
  // 内部処理用シートは表示しない（BQ明細＝明細分析タブ専用、店舗ID対応＝BQ店舗名変換用の裏方）
  const hide=(k)=>/^明細/.test(String(k))||/店舗ID対応|店舗名対応|店舗マッピング|店舗対応|storemap|storealias/i.test(String(k));
  const keys=Object.keys(D.extra).filter(k=>!hide(k));
  if(!keys.length) return '';
  let h='';
  keys.forEach(k=>{
    const rows=D.extra[k]; if(!rows||!rows.length)return;
    const H=rows[0], body=rows.slice(1,51);
    h+=`<div class="panel"><div class="panel-head"><div><h3>接続シート: ${esc(k)}</h3><div class="sub">スプレッドシートから自動取得（先頭50行）</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr>${H.map(c=>`<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>`;
    body.forEach(r2=>{ h+=`<tr>${H.map((_,i)=>`<td>${esc(r2[i])}</td>`).join('')}</tr>`; });
    h+=`</tbody></table></div></div>`;
    EXPORT.push({ title:'接続シート:'+k, headers:H, rows:rows.slice(1) });
  });
  return h;
}

/* ---------------- 目標管理（予実） ---------------- */
// 昨年同週同曜日 = 364日前（52週前の同じ曜日）
const LY_MS=364*86400000;
function dailySalesOf(storeSet, t){ let s=0; for(const r of D.daily){ if(r.t===t&&storeSet.has(r.store)) s+=r.sales; } return s; }
/* ===== FL評価設定（TK-252・マスターのみ）=====
 * 店舗×年月×指標（人件費率L・原価率F・FL比率）の3境界値（優秀≦／普通≦／要改善≦。超えると危険水準）を設定。単位は%。
 * 保存はSupabase RPC（fl_thresholds_*・内部でis_master必須）。ボタン非表示だけでなく、RPC/RLSでマスター以外は拒否される。
 * 目標値（GAS/シート）とは別データ。保存して初めて基準になる（初期提案は自動確定しない）。 */
/* ===== 売上ダッシュボードの FL評価の札（2026-12-16 社長指示「全員の画面で公開」）=====
 * 評価は月間の基準なので「月」表示のときだけ出す。基準は fl_thresholds_view（自分が見られる店の分だけ）から読む。
 * 基準が未設定・読めない・原価か人件費が0（未取込）のときは何も出さない。 */
async function flViewLoad_(ym){
  let map=null;
  try{
    const rows=await plRpc_('fl_thresholds_view',{ p_ym:ym });
    map={};
    (rows||[]).forEach(r=>{
      const th={ fl:r.excellent_max==null?null:[Number(r.excellent_max),Number(r.normal_max),Number(r.warn_max)], labor:r.labor?r.labor.map(Number):null, food:r.food?r.food.map(Number):null };
      [r.store_name].concat(r.aliases||[]).forEach(nm=>{ map[normStore(nm)]=th; });
    });
  }catch(e){ console.warn('FL評価の基準を読めませんでした',e); }
  D.flView_[ym]={ loading:false, map };
  if(map&&Object.keys(map).length&&S.tab==='dash'&&!targetModalOpen_()) render();
}
// 指標（labor=人件費率 / food=原価率 / fl=FL比率）の評価。出せないときは ''
function flDashGrade_(storeName,metric,ratio,cost,labor){
  if(S.period!=='month'||!storeName) return '';
  if(metric!=='labor'&&!(cost>0)) return '';
  if(metric!=='food'&&!(labor>0)) return '';
  const s=periodRange().s, ym=s.getFullYear()+'-'+String(s.getMonth()+1).padStart(2,'0');
  if(!D.flView_) D.flView_={};
  const c=D.flView_[ym];
  if(!c){ D.flView_[ym]={ loading:true, map:null }; setTimeout(()=>{ flViewLoad_(ym); },0); return ''; }
  const th=c.map&&c.map[normStore(storeName)], t=th&&th[metric];
  if(!t) return '';
  const g=flGradeOf_(ratio,t);
  return g==='unset'?'':g;
}
function flDashBadge_(storeName,ratio,cost,labor){ const g=flDashGrade_(storeName,'fl',ratio,cost,labor); return g?' '+flBadge_(g):''; }
// KPIカードの色。濃く塗ると見づらいので、ごく薄い背景＋左端の線にする
const FL_CARD_BG_={ excellent:'#f0f7f1', normal:'#eef4fc', warn:'#fdf4e7', danger:'#fceeed' };
function flCard_(g){ return g?{ badge:flBadge_(g), tone:`background:${FL_CARD_BG_[g]};box-shadow:inset 5px 0 0 ${FL_GRADE_LBL_[g][1]}` }:{}; }

const FL_METRICS_=[['labor','人件費率 L'],['food','原価率 F'],['fl','FL比率']];
async function loadFlMaster_(){
  try{ D.flMaster_=!!(await plRpc_('me_is_master',{})); }catch(e){ D.flMaster_=false; }
  D.flMasterReq_=false; if(S.tab==='target'&&D.flMaster_&&!targetModalOpen_()) render();
}
function flYm_(){ return S.flYm||((D.refDate||new Date()).getFullYear()+'-'+String((D.refDate||new Date()).getMonth()+1).padStart(2,'0')); }
function flPrevYm_(ym){ const p=ym.split('-'); const d=new Date(+p[0],+p[1]-2,1); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0'); }
async function flLoad_(){
  D.flView_={};
  const ym=flYm_(); D.flState={ ym, loading:true, rows:{}, missing:[], err:'' }; if(S.tSub==='fl'&&S.tab==='target') render();
  try{
    const [rows,missing]=await Promise.all([plRpc_('fl_thresholds_list',{ p_ym:ym }), plRpc_('fl_thresholds_missing',{ p_ym:ym })]);
    const map={}; (rows||[]).forEach(r=>{ map[r.store_id+'|'+r.metric]=r; });
    D.flState={ ym, loading:false, rows:map, missing:missing||[], err:'' };
  }catch(e){ D.flState={ ym, loading:false, rows:{}, missing:[], err:String(e&&e.message||e) }; }
  S.flDraft={}; if(S.tSub==='fl'&&S.tab==='target'&&!targetModalOpen_()) render();
}
// 保存前プレビュー用: 対象月の月間累計の実績（FL計算用売上基準＝日報と同じ定義）
function flActual_(storeName,ym){
  const p=ym.split('-'), y=+p[0], m=+p[1]-1, mS=dayMs(new Date(y,m,1)), today=dayMs(D.refDate||new Date()), e=Math.min(dayMs(new Date(y,m+1,0)),today);
  if(e<mS) return null;
  const c=stat(null,mS,e,storeName); const exF=plAgg(new Set([storeName]),true,mS,e,D.adPlExclude).catTotal.F; const fs=flSalesOf_(c.sales,flDvGross_(null,mS,e,storeName)); const r=flRates_(fs,c.cost+exF,c.labor);
  return r.fs>0?{ labor:r.lr, food:r.fr, fl:r.fl }:null;
}
function flGradeOf_(ratio,t){ if(ratio==null||!t||t.some(x=>x==null||isNaN(x))) return 'unset'; const v=Math.round(ratio*1e11)/1e9; return v<=t[0]?'excellent':v<=t[1]?'normal':v<=t[2]?'warn':'danger'; }
const FL_GRADE_LBL_={ excellent:['優秀','#127a31'], normal:['普通','#1f6fd1'], warn:['要改善','#e07b00'], danger:['危険水準','#d9342b'], unset:['基準未設定','#9aa3ad'] };
function flBadge_(g){ const l=FL_GRADE_LBL_[g]||FL_GRADE_LBL_.unset; return `<span style="display:inline-block;padding:1px 8px;border-radius:9px;font-size:11px;font-weight:700;color:#fff;background:${l[1]}">${l[0]}</span>`; }
function flCur_(storeId,metric){   // 画面の入力値（下書き）→なければ保存済み
  const d=S.flDraft&&S.flDraft[storeId+'|'+metric]; if(d) return d;
  const r=D.flState&&D.flState.rows[storeId+'|'+metric]; return r?[String(r.excellent_max),String(r.normal_max),String(r.warn_max)]:['','',''];
}
function flSuggest_(storeName,ym){   // 初期提案: 目標入力のL率(PA+社員)・F率を「普通」、優秀=−2pt、要改善=+3pt。FLは L+F の合計
  const p=ym.split('-'); let pa=0,emp=0,cost=0,n=0;
  for(const r of D.targetsM){ const d2=new Date(r.t); if(d2.getFullYear()!==+p[0]||d2.getMonth()!==+p[1]-1||r.store!==storeName) continue; pa+=r.pa; emp+=r.emp; cost+=r.cost; n++; }
  if(!n) return null;
  const mk=(c)=>[(c-2).toFixed(1),c.toFixed(1),(c+3).toFixed(1)];
  return { labor:mk(pa+emp), food:mk(cost), fl:mk(pa+emp+cost) };
}
function flPreviewRefresh_(storeId){
  const row=document.querySelector(`tr[data-fl-store="${storeId}"]`); if(!row) return;
  const act=flActual_(row.dataset.name,flYm_());
  FL_METRICS_.forEach(([k])=>{ const t=flCur_(storeId,k).map(x=>x===''?null:Number(x)); const el=row.querySelector(`[data-pv="${k}"]`); if(el) el.innerHTML=(act?(act[k]*100).toFixed(1)+'% ':'— ')+flBadge_(flGradeOf_(act?act[k]:null,t)); });
}
function viewFlRating_(){
  const ym=flYm_(); const st=D.flState;
  if(!st||st.ym!==ym){ if(!D.flReq_){ D.flReq_=true; setTimeout(()=>{ flLoad_().finally(()=>{ D.flReq_=false; }); },0); } }
  const stores=(D.home&&D.home.stores)||[];
  let h=`<div class="ctrl-bar no-print"><button class="icon-btn" onclick="App.flClose()">← 目標管理へ戻る</button>
    <input type="month" value="${esc(ym)}" onchange="App.flYm(this.value)">
    <button class="icon-btn" onclick="App.flCopy(true)">前月（${esc(flPrevYm_(ym))}）からコピー…</button>
    <button class="icon-btn primary" onclick="App.flSave()">保存</button>
    <span class="period-label">FL評価設定（${esc(ym)}・マスターのみ）</span></div>`;
  h+=`<div class="panel"><div class="panel-head"><div><h3>F/L/FL 評価基準（4段階）</h3><div class="sub">各指標に3つの境界値（%）を入力: <b>優秀 ≦ ○％</b>／<b>普通 ≦ ○％</b>／<b>要改善 ≦ ○％</b>（これを超えると危険水準）。判定は月間累計のみ・丸める前の値で行います。<b>保存して初めて基準になります</b>（提案値は入れただけでは確定しません）。右の「今月の実績」で保存前に評価を確認できます。チェックした店舗だけを前月コピーできます（無選択=全店）。</div></div></div>`;
  if(!st||st.loading) return h+`<div class="empty" style="padding:30px;text-align:center">⏳ 読み込み中…</div></div>`;
  if(st.err) return h+`<div class="empty" style="color:#b5502f;padding:20px">${esc(/forbidden|42501/.test(st.err)?'この操作はマスターのみ可能です':st.err)}</div></div>`;
  h+=`<div class="scroll-x"><table class="tbl" style="font-size:12.5px"><thead><tr><th></th><th>店舗</th>${FL_METRICS_.map(([k,l])=>`<th colspan="2" style="text-align:center">${l}<br><span class="mut" style="font-size:10px">優秀≦ ／ 普通≦ ／ 要改善≦（%）</span></th>`).join('')}<th></th></tr></thead><tbody>`;
  stores.forEach(s=>{
    const sug=flSuggest_(s.storeName,ym);
    h+=`<tr data-fl-store="${esc(s.storeId)}" data-name="${esc(s.storeName)}"><td><input type="checkbox" class="fl-sel" value="${esc(s.storeId)}"></td><td style="white-space:nowrap">${esc(shortStore(s.storeName))}</td>`;
    FL_METRICS_.forEach(([k])=>{ const c=flCur_(s.storeId,k);
      h+=`<td style="white-space:nowrap">${[0,1,2].map(i=>`<input type="number" step="0.1" min="0" value="${esc(c[i])}" style="width:56px" data-sid="${esc(s.storeId)}" data-k="${k}" data-i="${i}" oninput="App.flInput(this)">`).join(' ')}</td><td data-pv="${k}" style="white-space:nowrap"></td>`; });
    h+=`<td style="white-space:nowrap">${sug?`<button class="icon-btn" style="font-size:11px" data-sid="${esc(s.storeId)}" onclick="App.flSuggest(this.dataset.sid)" title="目標入力のL率・F率を普通上限に、優秀=−2pt・要改善=+3ptで入力します（保存はしません）">提案を入れる</button>`:'<span class="mut" style="font-size:11px">目標未入力</span>'} <button class="icon-btn" style="font-size:11px" data-sid="${esc(s.storeId)}" onclick="App.flHist(this.dataset.sid)">履歴</button></td></tr>`;
  });
  h+=`</tbody></table></div>`;
  const miss=st.missing||[];
  h+=`<div style="margin-top:14px"><b>未設定の店舗（${esc(ym)}）</b>: ${miss.length?miss.map(m=>`<span style="display:inline-block;margin:2px 6px 2px 0;padding:2px 8px;border:1px solid #e0b9a9;border-radius:10px;font-size:12px">${esc(shortStore(m.store_name))}（${(m.missing||[]).map(x=>({labor:'L',food:'F',fl:'FL'}[x])).join('・')}）</span>`).join(''):'<span class="mut">なし（全店設定済み）</span>'}</div>`;
  h+=`<div id="fl-hist" style="margin-top:14px">${flHistHtml_()}</div></div>`;
  setTimeout(()=>stores.forEach(s=>flPreviewRefresh_(s.storeId)),0);
  return h;
}
function flHistHtml_(){
  const H=D.flHist; if(!H) return '';
  if(H.loading) return '⏳ 履歴を読み込み中…';
  if(H.err) return `<span style="color:#b5502f">${esc(H.err)}</span>`;
  const nm=({labor:'人件費率L',food:'原価率F',fl:'FL比率'});
  const t=(j)=>j?`${j.excellent_max}／${j.normal_max}／${j.warn_max}`:'—';
  return `<b>変更履歴（${esc(H.name)}・${esc(H.ym)}）</b>${H.rows.length?`<table class="tbl" style="font-size:12px;margin-top:6px"><thead><tr><th>日時</th><th>指標</th><th>変更前</th><th>変更後</th><th>変更者</th></tr></thead><tbody>${H.rows.map(r=>`<tr><td>${esc(fmtJst_(r.changed_at))}</td><td>${esc(nm[r.metric]||r.metric)}</td><td>${t(r.before)}</td><td>${t(r.after)}</td><td>${esc(r.changed_by||'')}</td></tr>`).join('')}</tbody></table>`:'<div class="mut">履歴はありません</div>'}`;
}
function tgtMonthDate(){ if(S.tMonth){ const p=S.tMonth.split('-'); return new Date(+p[0],+p[1]-1,1); } const ref=D.refDate||new Date(); return new Date(ref.getFullYear(),ref.getMonth(),1); }
// 口コミ件数の増加数（期間末スナップショット − 期間開始前スナップショット）
function reviewIncrease(storeNames, a, b){
  let end=0, start=0, has=false;
  storeNames.forEach(nm=>{ reviewNamesFor(nm).forEach(rn=>{
    let le=null, ls=null;
    for(const r of D.review){ if(r.store!==rn) continue;
      if(r.t<=b && (!le||r.t>le.t)) le=r;
      if(r.t<a && (!ls||r.t>ls.t)) ls=r; }
    if(le){ end+=le.count; has=true; }
    if(ls) start+=ls.count;
  }); });
  return has?Math.max(0,end-start):null;
}
function viewTarget(){
  if(D.flMaster_===undefined&&!D.flMasterReq_){ D.flMasterReq_=true; setTimeout(()=>{ loadFlMaster_(); },0); }   // マスター判定（ポータル統合アカウント）
  if(S.tSub==='fl'&&D.flMaster_) return viewFlRating_();
  const sc=scopeStores();
  const stores=sc;
  if(S.tStore && !stores.includes(S.tStore)) S.tStore='';
  const selN=S.tStore||null;
  const scopeSet=new Set(selN?[selN]:stores);
  const scopeNames=selN?[selN]:stores;
  const m0=tgtMonthDate(); const y=m0.getFullYear(), m=m0.getMonth();
  const mS=dayMs(new Date(y,m,1)), mE=dayMs(new Date(y,m+1,0));
  const lastDay=new Date(y,m+1,0).getDate();
  const mLabel=y+'年 '+(m+1)+'月';
  const ref=D.refDate||new Date(); const today=dayMs(ref);
  const canEdit=true; // 全ロール入力可（担当店舗の範囲内のみ）
  let h=`<div class="ctrl-bar no-print">
    <select onchange="App.set('tStore',this.value)" style="font-weight:700">
      <option value="" ${!selN?'selected':''}>${stores.length>1?'担当店舗 合算':'全店'}</option>
      ${stores.map(s=>`<option ${selN===s?'selected':''}>${esc(s)}</option>`).join('')}
    </select>
    ${ymSelect('tMonth', y, m)}
    ${canEdit?`<button class="icon-btn primary" onclick="App.openTargetInput()">✎ 目標を入力</button>
    <button class="icon-btn" onclick="App.openEventInput('')">＋ イベント追加</button>${D.flMaster_?`<button class="icon-btn" onclick="App.flOpen()" title="F/L/FLの4段階評価の基準（マスターのみ）">FL評価設定</button>`:''}`:''}
    <span class="period-label">目標と実績（${mLabel} ／ ${selN?esc(selN):'合算'}）</span>
  </div>`;
  // 2026-08-22追加: このタブもD.daily経由でBigQueryトグル(推移分析タブ)の影響を受ける
  if(isAdminRole()&&S.useBqDaily) h+=`<div class="mut" style="font-size:11px;margin:2px 0 8px">🧪 データ元: BigQuery（推移分析タブのトグルで切替）</div>`;
  h+=bqFallbackNote_('daily');
  // 目標データ
  const goalByDay={}; let goalM=0;
  for(const r of D.targets){ if(r.t<mS||r.t>mE) continue; if(!scopeSet.has(r.store)) continue; goalByDay[r.t]=(goalByDay[r.t]||0)+r.goal; goalM+=r.goal; }
  const tm={pa:0,emp:0,cost:0,dinii:null,review:0,diniiN:0};
  for(const r of D.targetsM){ const d2=new Date(r.t); if(d2.getFullYear()!==y||d2.getMonth()!==m) continue; if(!scopeSet.has(r.store)) continue;
    tm.pa+=r.pa; tm.emp+=r.emp; tm.cost+=r.cost; tm.review+=r.review; if(r.dinii>0){ tm.dinii=(tm.dinii||0)+r.dinii; tm.diniiN++; } }
  if(tm.dinii!=null&&tm.diniiN>0) tm.dinii=tm.dinii/tm.diniiN;   // 複数店舗は平均
  // 実績
  const cur=stat(scopeSet,mS,Math.min(mE,today),null);
  const elapsedGoal=Object.keys(goalByDay).filter(t=>+t<=today).reduce((s,t)=>s+goalByDay[t],0);
  const ds=diniiStats(scopeNames,mS,Math.min(mE,today));
  const revInc=reviewIncrease(scopeNames,mS,Math.min(mE,today));
  const rate=(a2,b2)=>b2>0?(a2/b2*100):null;
  const pctTxt=(v)=>v==null?'—':v.toFixed(1)+'%';
  const bar=(v,invert)=>{ if(v==null) return ''; const w=Math.min(120,v); const ok=invert?v<=100:v>=100;
    return `<div style="height:7px;background:#efe9dd;border-radius:4px;overflow:hidden;margin-top:6px"><div style="height:100%;width:${Math.min(100,w)}%;background:${ok?'#4c7d5c':(v>=(invert?100:80)?'#b23b2e':'#c9a86a')}"></div></div>`; };
  if(!D.targets.length&&!D.targetsM.length){
    h+=`<div class="note-box no-print">目標がまだ入力されていません。「✎ 目標を入力」から、店舗・月を選んで日別売上目標と月次目標（人件費率・仕入原価率＝売上に対する％／ダイニー点数・口コミ件数）を設定してください。入力時には<b>昨年の同じ週の同じ曜日の売上</b>が指標として表示されます。</div>`;
  }
  // KPIカード（売上・達成率）
  const achM=rate(cur.sales,goalM), achPace=rate(cur.sales,elapsedGoal);
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">売上目標（${m+1}月）</div><div class="vl">${goalM>0?yen(goalM):'—'}</div><div class="yy">${goalM>0?'日別目標の合計':'未設定'}</div></div>
    <div class="kpi"><div class="lb">売上実績（累計）</div><div class="vl">${yen(cur.sales)}</div><div class="yy">対月間目標 ${pctTxt(achM)}</div>${bar(achM)}</div>
    <div class="kpi"><div class="lb">進捗達成率（対経過日目標）</div><div class="vl" style="color:${achPace==null?'inherit':(achPace>=100?'#4c7d5c':'#b5502f')}">${pctTxt(achPace)}</div><div class="yy">経過日目標 ${elapsedGoal>0?yen(elapsedGoal):'—'}</div>${bar(achPace)}</div>
    <div class="kpi"><div class="lb">残り必要売上</div><div class="vl">${goalM>0?yen(Math.max(0,goalM-cur.sales)):'—'}</div><div class="yy">${goalM>0&&mE>today?('残り'+Math.round((mE-today)/86400000)+'日 ／ 日あたり '+yen(Math.max(0,goalM-cur.sales)/Math.max(1,Math.round((mE-today)/86400000)))):''}</div></div>
  </div>`;
  // その他目標。人件費・仕入は「売上に対する％」で設定（金額でなく率）。点数・口コミは実数。
  const salesAct=flSalesOf_(cur.sales,flDvGross_(scopeSet,mS,Math.min(mE,today),null));   // 人件費率・仕入原価率の分母＝FL計算用売上（店内＋デリバリー税抜・TK-252）。売上実績の表示は店内のまま
  const items=[
    {lb:'アルバイト人件費率', pct:true, goalPct:tm.pa, actAmt:cur.pa, invert:true},
    {lb:'社員人件費率', pct:true, goalPct:tm.emp, actAmt:cur.emp, invert:true},
    {lb:'仕入原価率', pct:true, goalPct:tm.cost, actAmt:cur.cost, invert:true},
    {lb:'ダイニー点数', goal:tm.dinii, act:ds.avg, fmt:(v)=>v==null?'—':dnFmt(v), invert:false, isScore:true},
    {lb:'Google口コミ件数（月間増加）', goal:tm.review, act:revInc, fmt:(v)=>v==null?'—':cnt(v)+'件', invert:false},
  ];
  h+=`<div class="panel"><div class="panel-head"><div><h3>目標項目別 予実（${mLabel}）</h3><div class="sub">人件費・仕入は売上に対する％で設定（費用系は目標以下が◯）／ダイニー点数・口コミは目標以上が◯</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>項目</th><th>目標</th><th>実績（累計）</th><th>達成率</th><th></th></tr></thead><tbody>`;
  const expI=[];
  items.forEach(it=>{
    let goalTxt,actTxt,r2,ok;
    if(it.pct){
      const hasGoal=it.goalPct!=null&&it.goalPct>0;
      const actualPct=salesAct>0?it.actAmt/salesAct*100:null;
      goalTxt=hasGoal?(it.goalPct.toFixed(1)+'%'+(goalM>0?' <span class="mut" style="font-size:10px">('+yen(goalM*it.goalPct/100)+')</span>':'')):'—';
      actTxt=actualPct!=null?(actualPct.toFixed(1)+'% <span class="mut" style="font-size:10px">('+yen(it.actAmt)+')</span>'):'—';
      // 費用系（invert）は「低いほど良い」ので 達成率＝目標÷実績×100（100%以上で達成）。売上系は実績÷目標。
      r2=(hasGoal&&actualPct!=null)?(it.invert?(actualPct>0?it.goalPct/actualPct*100:null):actualPct/it.goalPct*100):null;
      ok=r2==null?null:r2>=100;
      expI.push([it.lb, hasGoal?it.goalPct+'%':'', actualPct!=null?actualPct.toFixed(1)+'%':'', pctTxt(r2)]);
    } else {
      const hasGoal=it.goal!=null&&it.goal>0;
      r2=it.isScore?(hasGoal&&it.act!=null?it.act/it.goal*100:null):(hasGoal&&it.act!=null?rate(it.act,it.goal):null);
      ok=r2==null?null:(it.invert?r2<=100:r2>=100);
      goalTxt=hasGoal?it.fmt(it.goal):'—'; actTxt=it.act!=null?it.fmt(it.act):'—';
      expI.push([it.lb, hasGoal?String(it.fmt(it.goal)).replace(/[¥,]/g,''):'', it.act!=null?String(it.fmt(it.act)).replace(/[¥,]/g,''):'', pctTxt(r2)]);
    }
    h+=`<tr><td>${esc(it.lb)}</td><td>${goalTxt}</td><td>${actTxt}</td>
      <td class="${ok==null?'mut':ok?'pos':'neg'}">${pctTxt(r2)}</td><td style="min-width:130px">${bar(r2)}</td></tr>`;
  });
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:'目標項目別予実（'+mLabel+'）', headers:['項目','目標','実績','達成率'], rows:expI });
  // イベント一覧（当月・対象店舗のみ）
  const monthEvents=D.events.filter(e=>e.t>=mS&&e.t<=mE&&(e.stores.length===0||e.stores.some(s=>scopeSet.has(s)))).sort((a2,b2)=>a2.t-b2.t);
  if(monthEvents.length||canEdit){
    h+=`<div class="panel"><div class="panel-head"><div><h3>📅 イベント情報（${mLabel}）</h3><div class="sub">対象店舗にチェックが入っているイベントだけが、その店舗の画面に表示されます（会場例：横浜アリーナ・日産スタジアム）</div></div></div>`;
    if(monthEvents.length){
      h+=`<div class="scroll-x"><table class="tbl"><thead><tr><th>日付</th><th>イベント名</th><th>会場</th><th>対象店舗</th><th>メモ</th>${canEdit?'<th></th>':''}</tr></thead><tbody>`;
      monthEvents.forEach(e=>{ const d2=new Date(e.t);
        h+=`<tr><td>${mdw(d2)}</td><td style="text-align:left">${esc(e.name)}</td><td>${esc(e.venue||'—')}</td>
          <td style="max-width:260px;white-space:normal;font-size:11px">${e.stores.length?esc(e.stores.map(shortStore).join('・')):'全店'}</td>
          <td class="mut" style="white-space:normal">${esc(e.memo||'')}</td>
          ${canEdit?`<td><button class="icon-btn" onclick="App.openEventInput(this.dataset.i)" data-i="${esc(e.id)}">編集</button></td>`:''}</tr>`; });
      h+=`</tbody></table></div>`;
    } else h+=`<div class="empty" style="padding:18px">この月のイベントはまだ登録されていません</div>`;
    h+=`</div>`;
  }
  // 日別 予実テーブル
  const dayEdit=canEdit&&!!selN;   // 単一店舗を選んでいるときだけ、日別の目標を直接編集できる
  h+=`<div class="panel"><div class="panel-head"><div><h3>日別 予実（${mLabel} ／ ${selN?esc(selN):'合算'}）</h3><div class="sub">昨年同週同曜日＝364日前（52週前の同じ曜日）の売上実績${dayEdit?'／「編集」で各日の目標を修正できます':'（店舗を1つ選ぶと各日の目標を編集できます）'}</div></div>
      <button class="icon-btn no-print" onclick="App.csvSection('日別予実')">⬇ CSV</button></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>日付</th><th>天気</th><th>イベント</th><th>目標</th><th>実績</th><th>差異</th><th>達成率</th><th>昨年同週同曜日</th><th>昨年比</th></tr></thead><tbody>`;
  ensureWeather(scopeNames, dayMs(new Date(y,m,1)), dayMs(new Date(y,m,lastDay)));
  const expD=[]; let tG=0,tA=0,tL=0;
  for(let d2=1;d2<=lastDay;d2++){
    const t=dayMs(new Date(y,m,d2)); const dt=new Date(y,m,d2);
    const g=goalByDay[t]||0; const future=t>today;
    const act=future?null:dailySalesOf(scopeSet,t);
    const ly=dailySalesOf(scopeSet,t-LY_MS);
    const evs=eventsFor(t,scopeNames);
    const evTxt=evs.map(e=>(e.venue?e.venue+':':'')+e.name).join('／');
    tG+=g; if(act!=null)tA+=act; tL+=ly;
    const diff=act!=null&&g>0?act-g:null; const r2=act!=null&&g>0?act/g*100:null;
    const yoy=act!=null&&ly>0?((act/ly-1)*100):null;
    const wx=wxGet(scopeNames[0]||selN,t);
    h+=`<tr${isHolidayOrSunday(dt)?' style="background:#fbf6f3"':''}><td style="white-space:nowrap">${mdw(dt)}</td>
      <td style="white-space:nowrap">${wxCell(wx)}</td>
      <td style="max-width:200px;white-space:normal;font-size:11px;color:#7a6f9a">${evTxt?('🎪 '+esc(evTxt)):''}</td>
      <td style="white-space:nowrap">${g>0?yen(g):'<span class="mut">—</span>'}${dayEdit?` <button class="icon-btn no-print" style="padding:1px 7px;font-size:10px;margin-left:3px" data-st="${esc(selN)}" data-dt="${y}-${String(m+1).padStart(2,'0')}-${String(d2).padStart(2,'0')}" onclick="App.openTargetDay(this.dataset.st,this.dataset.dt)">編集</button>`:''}</td><td>${act!=null?yen(act):'<span class="mut">—</span>'}</td>
      <td class="${diff==null?'mut':diff>=0?'pos':'neg'}">${diff==null?'—':(diff>=0?'+':'▲')+yen(Math.abs(diff)).slice(1)}</td>
      <td class="${r2==null?'mut':r2>=100?'pos':'neg'}">${r2==null?'—':r2.toFixed(0)+'%'}</td>
      <td class="mut">${ly>0?yen(ly):'—'}</td>
      <td class="${yoy==null?'mut':yoy>=0?'pos':'neg'}">${yoy==null?'—':(yoy>=0?'+':'▲')+Math.abs(yoy).toFixed(1)+'%'}</td></tr>`;
    const wxTxt=wxText(wx);
    expD.push([(m+1)+'/'+d2+'('+WD[dt.getDay()]+')',wxTxt,evTxt,Math.round(g),act!=null?Math.round(act):'',r2!=null?r2.toFixed(0)+'%':'',Math.round(ly)]);
  }
  h+=`<tr class="total"><td>合計</td><td></td><td></td><td>${yen(tG)}</td><td>${yen(tA)}</td>
    <td class="${tA-tG>=0?'pos':'neg'}">${tG>0?((tA-tG>=0?'+':'▲')+yen(Math.abs(tA-tG)).slice(1)):'—'}</td>
    <td>${tG>0?(tA/tG*100).toFixed(1)+'%':'—'}</td><td>${yen(tL)}</td><td></td></tr>`;
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:'日別予実（'+mLabel+'）', headers:['日付','天気','イベント','目標','実績','達成率','昨年同週同曜日'], rows:expD });
  return h;
}
function isHolidayOrSunday(dt){ try{ const key=dt.getFullYear()+'-'+(dt.getMonth()+1)+'/'+dt.getDate(); return dt.getDay()===0||dt.getDay()===6||(D.holidays&&D.holidays.has(key))||JP_HOLIDAYS.has(key); }catch(e){ return dt.getDay()===0; } }

/* ---------------- PL（損益） ---------------- */
// 対象期間・対象店舗のPL経費（DB_PL）を費目別に集計。店舗名は売上側へ自動照合、子ブランドは親に合算。
// 店舗名が空欄の行＝全社共通経費（全店/合算表示のときのみ算入）
// 区分別に集計: byCat[区分][勘定科目]=金額, catTotal[区分]=合計（F=仕入れ/L=人件費/A=広告/R=家賃/O=他）
// excludeSet（2026-09-07追加）: 「店舗名|yyyy-mm」文字列のSetを渡すと、その店舗×月の
// 「媒体販促費（自動）」行（PL管理システムの毎日トリガーが「⚙設定の対象媒体・純売上×率」で
// 自動計算しDB_PLへ転記している見込み額。実体は無い推定値）をPL集計から除外する。実際の
// 販売促進費を✎経費入力で確定させたあと、二重計上を避けるためのオプション引数（PL画面の
// 計算箇所だけがD.adPlExcludeを渡す約束で運用する。ホームの経営ダッシュボードはD.pl/plAgg()を
// 一切使わないため、この設定に関係なく今まで通り）。
function plAgg(scopeSet, selN, a, b, excludeSet){
  const byCat={F:{},L:{},A:{},R:{},O:{}}, catTotal={F:0,L:0,A:0,R:0,O:0}, unmatched={};
  // bySub[区分][勘定科目][補助科目]=金額。補助科目なしは''キーに集計される（2026-08-23追加）。
  // 集計そのもの（byCat/catTotal）は従来どおり勘定科目合計ベースのままなので、既存の数値計算には一切影響しない。
  const bySub={F:{},L:{},A:{},R:{},O:{}};
  let total=0, common=0;
  const rc={};
  const add=(r0)=>{
    // 2026-10-13（ユーザー指示）: 店舗間の仕入れ移動は、品名・移動先ごとに分けず「店舗間移動」1行に合算して表示する
    // （補助科目も出さない。データ側の補助科目欄に別の連携の名前が混ざって内訳が崩れていた）。金額の合計は変わらない。
    const isTr=/店舗間移動/.test(String(r0.memo||''))||/店舗間移動/.test(String(r0.item||''));
    const r=isTr?Object.assign({},r0,{ item:'店舗間移動', sub:'' }):r0;
    const k=r.cat||'O';
    byCat[k][r.item]=(byCat[k][r.item]||0)+r.amount; catTotal[k]+=r.amount; total+=r.amount;
    const sub=r.sub||'';
    if(!bySub[k][r.item]) bySub[k][r.item]={};
    bySub[k][r.item][sub]=(bySub[k][r.item][sub]||0)+r.amount;
  };
  const hqSel=!!(scopeSet&&scopeSet.has&&scopeSet.has(HQ_LABEL_));
  const hqOne=(!hqSel&&scopeSet&&scopeSet.size===1&&selN&&isHqName_(selN))?String(selN).trim():'';   // 版344: 本社を1つだけ選んだとき
  for(const r of D.pl){
    if(r.t<a||r.t>b) continue;
    if(!r.store){
      if(selN) continue;                       // 店舗選択時は共通経費を含めない
      add(r); common+=r.amount;
      continue;
    }
    const res=(r.store in rc)?rc[r.store]:(rc[r.store]=(hqSel&&isHqName_(r.store))?{ own:HQ_LABEL_, parent:HQ_LABEL_ }:(hqOne&&String(r.store).trim()===hqOne)?{ own:hqOne, parent:hqOne }:resolveStoreEx(r.store));   // 「本社」を選んだときだけ、本社と本部を1つの本社にまとめる(版343・他の画面には影響しない)
    if(!res){ unmatched[r.store]=(unmatched[r.store]||0)+r.amount; continue; }
    if(!scopeSet.has(res.parent)) continue;
    if(excludeSet && excludeSet.size && r.item==='媒体販促費（自動）'){
      const d0=new Date(r.t);
      if(excludeSet.has(String(r.store).trim()+'|'+d0.getFullYear()+'-'+String(d0.getMonth()+1).padStart(2,'0'))) continue;
    }
    add(r);
  }
  let hqLaborUnknown=false;
  if(hqSel||hqOne){   // 本社を選んだとき(全部まとめ/1つ): 割り振った人件費(給与の振り分け)を人件費の1行として足す。読めないときは0と出さず印を返す
    const hq=hqAgg_(a,b,hqOne||undefined); hqLaborUnknown=!!hq.laborUnknown;
    if(hq.allocL>0){ const it='本社に割り振った人件費（給与の振り分け）'; byCat.L[it]=(byCat.L[it]||0)+hq.allocL; catTotal.L+=hq.allocL; total+=hq.allocL; bySub.L[it]={ '':hq.allocL }; }
  }
  return { byCat, catTotal, total, common, unmatched, bySub, hqLaborUnknown };
}
// 借入返済元金の集計（A-5・2026-08-26追加）。plAggと同じスコープ絞り込み方式だが、
// PL費用ではない（勘定科目・区分を持たない）ので合計金額だけを返す簡易版。
function loanPrincipalAgg(scopeSet, selN, a, b){
  let total=0, common=0;
  const rc={};
  for(const r of D.loanPrincipal){
    if(r.t<a||r.t>b) continue;
    if(!r.store){
      if(selN) continue;                       // 店舗選択時は全社共通元金を含めない（減価償却費と同じ扱い）
      total+=r.amount; common+=r.amount;
      continue;
    }
    const res=(r.store in rc)?rc[r.store]:(rc[r.store]=resolveStoreEx(r.store));
    if(!res) continue;                          // 店舗名が解決できない行は無視（数値上は目立たないが集計対象外）
    if(!scopeSet.has(res.parent)) continue;
    total+=r.amount;
  }
  return { total, common };
}
function plMonthDate(){
  if(S.plMonth){ const p=S.plMonth.split('-'); return new Date(+p[0],+p[1]-1,1); }
  const ref=D.refDate||new Date(); return new Date(ref.getFullYear(),ref.getMonth(),1);
}

// ================== 予約タブ（2026-08-28追加・A-6。Sync4後） ==================
// データ源: BigQuery stg_reservation（GAS action bqGetReservation。店舗権限は既にサーバー側で絞り込み済み）。
// 既存の「予約分析」（viewAd内・D.rsv・管理シート💾予約DB手動貼付け）とは別データとして並行保持する
// （設計書§8.9: 数字を突き合わせて確認できてから、旧ブロックの扱いをユーザーに確認して整理する。
// 手動CSV取込モーダル・GASメニュー④は今回いっさい変更しない）。
// P-2a（2026-09-02・設計書_予約データ基盤_食べログノート_2026-08-27.md§9の恒久対応・併用方式）:
// 統合アカウント（ns-portal/nippoと同じSupabase Authでログイン済み＝portalAccessToken()でJWTが
// 取れる）なら、GAS/BQを経由せずkeiei-api-reservation（Supabase直読み）を使う。まだ統合アカウント化
// していないアカウント（アカウント管理シートの「メール」欄が空欄）はJWTが取れないため、従来どおり
// GAS bqGetReservationを使う（現状維持・何も壊れない）。ユーザー確認済みの段階移行方針：7/14アカウント
// （店舗ロール全4件含む）が2026-09-02時点で未対応のため、全アカウント一律の切替はまだ行わない。
async function fetchReservationBQ(){
  if(!S.auth||!S.auth.token) return;
  if(D.rsvBqLoading||D.rsvBqLoaded) return;   // 一度読めば十分（全件ミラー・軽量。データ更新はbqSyncReservation側のキャッシュ世代で検知）
  D.rsvBqLoading=true;
  try{
    const jwt=RSV_API_ENABLED_?await portalAccessToken().catch(()=>null):null;
    if(jwt){
      const from=rsvApiRangeFrom_(), to=rsvApiRangeTo_();
      const ctl=(typeof AbortController!=='undefined')?new AbortController():null;
      const tm=ctl?setTimeout(()=>ctl.abort(),60000):null; // GAS/BQを経由しない単純な範囲検索のため60秒で十分な想定
      const t0=nowMs_();
      let res=null, d=null, errType='';
      try{
        res=await fetch(RSV_API_URL,{ method:'POST', headers:{ 'Content-Type':'application/json', apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt },
          body:JSON.stringify({ from, to, includeCancelled:true, includeSubBrand:false, mode:'list' }), signal:ctl?ctl.signal:undefined });
        d=await res.json().catch(()=>null);
      }catch(fe){ errType=(fe&&(fe.name==='AbortError'||fe.code===20))?'timeout':'network'; }
      finally{ if(tm) clearTimeout(tm); }
      if(res && res.ok && d && d.ok){
        ingestReservationApi_(d.rows||[]);
        D.rsvBqErr=''; D.rsvBqLoaded=true; D.rsvBqSrc='api';
        logApiPerf_('keiei-api-reservation', nowMs_()-t0, true, '');
        rsvShadowCompareOnce_(from,to,(d.rows||[]).length); // 新旧突合（コンソールログのみ・失敗しても画面に影響しない）
      } else {
        logApiPerf_('keiei-api-reservation', nowMs_()-t0, false, errType||(d&&d.error?'api_error':'http_'+(res&&res.status)));
        D.rsvBqErr=(d&&d.error)||(errType==='timeout'?'応答がありません（60秒でタイムアウト）':('取得に失敗しました（HTTP '+(res&&res.status)+'）'));
      }
    } else {
      // 🚨応急の期間絞り込み（2026-09-02）: 無期間・全店・キャンセル込みのbqGetReservationは
      // 91,801件フルスキャンで実測128〜145秒・時々GAS自体がタイムアウトして失敗すると判明
      // （ユーザー報告「読み込み中のまま止まる」を実測で確認）。恒久対応はkd_reservation_daily_summary
      // （レーンP・W2）だが、それまでの間だけ範囲を絞ってタイムアウトを回避する（14ヶ月前〜3ヶ月先＝
      // 前年同月比較は引き続きカバーしつつ、対象行数を大きく減らす）。
      const rf=rsvGasRangeFrom_(), rt=rsvGasRangeTo_();
      const d=await api({ action:'bqGetReservation', token:S.auth.token, includeCancelled:'true', from:rf, to:rt });
      if(d&&d.ok&&d.sheets&&d.sheets.reservationBq){ ingestReservationBq_(d.sheets.reservationBq); D.rsvBqErr=''; D.rsvBqLoaded=true; D.rsvBqSrc='gas'; }
      else{ D.rsvBqErr=(d&&d.error)||'取得に失敗しました'; }
    }
  }catch(e){ D.rsvBqErr=String(e&&e.message||e); }
  D.rsvBqLoading=false; render();
}
// keiei-api-reservationに渡す取得範囲。予約帳・予約分析（前年同月比較含む）で使う実際の範囲を
// 十分にカバーする固定の広めの窓（stg_reservationの実データ範囲=2023-02〜2026-10より広い）。
// 本番のPostgREST直読みはGASのBQページネーションと違い単純な範囲インデックス検索のため、
// この程度の窓なら一括取得しても軽い（旧経路が抱えていた「毎回フルスキャン」問題そのものが無い）。
function rsvApiRangeFrom_(){ const d=new Date(); d.setFullYear(d.getFullYear()-3); return ymdStr(d); }
function rsvApiRangeTo_(){ const d=new Date(); d.setFullYear(d.getFullYear()+1); return ymdStr(d); }
// 🚨応急（2026-09-02）: 旧GAS bqGetReservationのタイムアウト回避用の絞り込み窓。
// 実測で切り分け済み: ±30日(4,742件)=16.2秒で成功、14ヶ月前〜3ヶ月先(約35,000件)は
// 従来の無期間(91,801件)と同じ約114秒でGAS側がタイムアウト（=ボトルネックは行数/ページ数に
// 比例するpagination回数と判明。BigQueryのクエリ自体は速いが、GAS BigQuery Advanced Serviceの
// ページ取得1回ごとのラウンドトリップが積み重なる）。安全マージンを見て90日前〜90日先に設定
// （約60日窓の3倍・見積り約45〜60秒で完走する想定）。この結果、予約分析の「前年同月比較」は
// データが無い期間として扱われる（既存の「前年同月の予約データがまだありません」表示に自然に
// フォールバックする・エラーにはならない）。恒久対応(kd_reservation_daily_summary・W2)が
// 入ったらこの絞り込み自体が不要になる想定。
function rsvGasRangeFrom_(){ const d=new Date(); d.setDate(d.getDate()-90); return ymdStr(d); }
function rsvGasRangeTo_(){ const d=new Date(); d.setDate(d.getDate()+90); return ymdStr(d); }
// keiei-api-reservationのtimestamptz列（created_at_source/cancel_at）はUTC付きISO文字列で返る。
// 旧GAS経路はFORMAT_TIMESTAMPで'YYYY-MM-DDTHH:MM:SS'のJST壁時計文字列にして返していたため、
// そのまま使うと日付・時刻がずれる（例: JST2:00=UTC前日17:00）。同じ形式に変換して既存の
// 表示・日数計算コード（rsvKeywords_・キャンセル分析等）を一切変更せずに使えるようにする。
// BigQuery(GAS)経由の作成日時・キャンセル日時は「UTCでタイムゾーン表記なし」で届く（9時間ずれて見える原因・2026-12-13修正）。末尾にZを付けてJSTへ直す。
function bqUtcToJst_(v){
  const x=String(v==null?'':v).trim(); if(!x) return '';
  if(/[zZ]|[+-]\d{2}:?\d{2}$/.test(x)) return toJstStr_(x);
  return toJstStr_(x.replace(' ','T')+'Z')||x;
}
function toJstStr_(iso){
  if(!iso) return '';
  const t=Date.parse(iso); if(!Number.isFinite(t)) return '';
  const d=new Date(t+9*3600*1000); // UTC→JSTへ9時間シフトしてからUTC基準のgetterで読む
  const p=(n)=>String(n).padStart(2,'0');
  return d.getUTCFullYear()+'-'+p(d.getUTCMonth()+1)+'-'+p(d.getUTCDate())+'T'+p(d.getUTCHours())+':'+p(d.getUTCMinutes())+':'+p(d.getUTCSeconds());
}
// keiei-api-reservationの行（JSONオブジェクト）をD.rsvBqへ変換。ingestReservationBq_と同じ
// レコード形状を作るため、予約帳・予約分析・キャンセル分析などの表示コードは一切変更不要。
function ingestReservationApi_(rows){
  const hhmm=(v)=>{ const m=String(v==null?'':v).match(/(\d{1,2}):(\d{2})/); return m?(+m[1]+(+m[2])/60):-1; };
  const recs=[];
  (rows||[]).forEach(r=>{
    const t=parseDateStr(r.visit_date); if(!t) return;
    const statusNorm=String(r.status_normalized||'');
    recs.push({ key:r.reservation_key, storeId:r.store_id, store:String(r.store_name||''), source:r.source,
      t, dateStr:String(r.visit_date||'').slice(0,10), timeStr:String(r.visit_time||''), hh:hhmm(r.visit_time),
      stayMin:(r.stay_duration_min===''||r.stay_duration_min==null)?null:Number(r.stay_duration_min),
      partySize:(r.party_size===''||r.party_size==null)?0:Number(r.party_size), childCount:(r.child_count===''||r.child_count==null)?0:Number(r.child_count),
      statusRaw:String(r.status_raw||''), statusNorm, isCancelled:/^cancelled/.test(statusNorm),
      channelRaw:String(r.channel_raw||''), channelNorm:String(r.channel_normalized||r.channel_raw||''),
      tableNo:String(r.table_no||''), course:String(r.course||''), menu:String(r.menu||''),
      attribute:String(r.attribute||''), tag:String(r.tag||''), customerNo:String(r.customer_no||''),
      createdAt:toJstStr_(r.created_at_source), cancelAt:toJstStr_(r.cancel_at) });
  });
  D.rsvBq=recs;
}
// 新旧突合（2026-09-02・設計書§9の手順どおり。新APIが使われた時だけ、裏でGASの旧経路も1回だけ
// 呼んで件数を突き合わせ、コンソールログに残す。UIには一切出さない・失敗しても無視する・
// セッション中1回だけ＝旧経路への負荷を最小限にする）。段階的に旧経路を縮小する判断材料用。
let RSV_SHADOW_DONE_=false;
async function rsvShadowCompareOnce_(from,to,newCount){
  if(RSV_SHADOW_DONE_) return; RSV_SHADOW_DONE_=true;
  try{
    const d=await api({ action:'bqGetReservation', token:S.auth.token, includeCancelled:'true', from, to });
    if(!(d&&d.ok&&d.sheets&&d.sheets.reservationBq)) { console.log('[P-2a新旧突合] 旧経路(GAS)の取得に失敗のため比較できず:', d&&d.error); return; }
    const rows=d.sheets.reservationBq;
    let oldCount=0;
    for(let i=1;i<rows.length;i++){ const ds=String(rows[i][4]||'').slice(0,10); if(ds>=from&&ds<=to) oldCount++; }
    const diff=newCount-oldCount;
    console.log('[P-2a新旧突合] 新API(Supabase直読み)='+newCount+'件 / 旧経路(GAS・同期間で絞込)='+oldCount+'件 / 差='+diff+(diff===0?'（完全一致）':''));
  }catch(e){ console.log('[P-2a新旧突合] 比較中にエラー（無視）:', e&&e.message); }
}
// bqGetReservationの[[見出し],[行...]]をD.rsvBq（オブジェクト配列）へ変換。列順はGAS側のHEADERSと対応。
function ingestReservationBq_(rows){
  if(!rows||rows.length<2){ D.rsvBq=[]; return; }
  const hhmm=(v)=>{ const m=String(v==null?'':v).match(/(\d{1,2}):(\d{2})/); return m?(+m[1]+(+m[2])/60):-1; };
  const recs=[];
  for(let i=1;i<rows.length;i++){
    const c=rows[i]; const t=parseDateStr(c[4]); if(!t) continue;
    const statusNorm=String(c[10]||'');
    recs.push({ key:c[0], storeId:c[1], store:String(c[2]||''), source:c[3],
      t, dateStr:String(c[4]||'').slice(0,10), timeStr:String(c[5]||''), hh:hhmm(c[5]),
      stayMin:(c[6]===''||c[6]==null)?null:Number(c[6]),
      partySize:(c[7]===''||c[7]==null)?0:Number(c[7]), childCount:(c[8]===''||c[8]==null)?0:Number(c[8]),
      statusRaw:String(c[9]||''), statusNorm, isCancelled:/^cancelled/.test(statusNorm),
      channelRaw:String(c[11]||''), channelNorm:String(c[12]||c[11]||''),
      tableNo:String(c[13]||''), course:String(c[14]||''), menu:String(c[15]||''),
      attribute:String(c[16]||''), tag:String(c[17]||''), customerNo:String(c[18]||''),
      createdAt:bqUtcToJst_(c[19]), cancelAt:bqUtcToJst_(c[20]) });
  }
  D.rsvBq=recs;
}
// 予約帳・予約分析で使う「表示用の全予約行」（2026-08-30追加）。BigQuery自動取込(D.rsvBq)を基本とし、
// 手動アップロード分（D.rsv・💾予約DB。広告管理の「予約CSVの取込」）のうち、BQにまだ無い予約だけを
// 追加する。ユーザー運用: 基本はI-1の自動取込（食べログノート/ダイニーを毎日1回）任せだが、当日の
// 予約をすぐ反映させたい時などに手動でCSVをアップロードすることがある→翌日以降、同じ予約がBQ側にも
// 入ってきたら重複させず自動取込側を優先する。突合は「予約No」があればそれを最優先（食べログノート
// 由来ならBQ側のreservation_keyと同じ値になる）、無ければ 店舗+来店日+来店時間+人数+受付窓口 の
// 組合せで代用する。
function rsvHhToStr_(hh){
  if(!(hh>=0)) return '';
  return String(Math.floor(hh)).padStart(2,'0')+':'+String(Math.round((hh%1)*60)).padStart(2,'0');
}
function rsvManualKey_(store,dateStr,timeStr,partySize,channel){
  return [store,dateStr,timeStr,partySize,String(channel||'').trim()].join('|');
}
let RSV_ALL_CACHE_={sig:'',rows:null};
function rsvAllRows_(){
  const bq=D.rsvBq||[], legacy=D.rsv||[];
  const sig=bq.length+'/'+legacy.length;
  if(RSV_ALL_CACHE_.sig===sig && RSV_ALL_CACHE_.rows) return RSV_ALL_CACHE_.rows;
  if(!legacy.length){ RSV_ALL_CACHE_={sig,rows:bq}; return bq; }
  const noSet=new Set(), compositeSet=new Set();
  bq.forEach(r=>{
    if(r.key) noSet.add(String(r.key));
    compositeSet.add(rsvManualKey_(r.store,r.dateStr,r.timeStr,r.partySize,r.channelNorm||r.channelRaw));
  });
  const extra=[];
  legacy.forEach(r=>{
    if(!r.store||!r.t) return;
    const res=resolveStoreEx(r.store); const store=res?res.parent:r.store;
    const dateStr=ymdStr(r.t);
    const timeStr=rsvHhToStr_(r.hh);
    if(r.no && noSet.has(String(r.no))) return;        // BQ側に同じ予約Noが既にある→重複させない
    const ck=rsvManualKey_(store,dateStr,timeStr,r.n,r.win);
    if(!r.no && compositeSet.has(ck)) return;           // 予約Noが無い行は複合キーで突合
    const isCxl=/キャンセル/.test(r.st||'');
    extra.push({
      key:'manual-'+(r.no||ck), storeId:'', store, source:'manual',
      t:r.t, dateStr, timeStr, hh:r.hh,
      stayMin:null, partySize:r.n||0, childCount:0,
      statusRaw:r.st||'', statusNorm:isCxl?'cancelled':'', isCancelled:isCxl,
      channelRaw:r.win||'', channelNorm:r.win||'',
      tableNo:'', course:'', menu:'', attribute:'', tag:'', customerNo:'',
      createdAt:r.ct?(ymdStr(r.ct)+'T'+(r.ch>=0?rsvHhToStr_(r.ch):'00:00')+':00'):'',
      cancelAt:''
    });
  });
  const merged=extra.length?bq.concat(extra):bq;
  RSV_ALL_CACHE_={sig,rows:merged};
  return merged;
}
// 店舗ごとの卓一覧（DB_席マスタ）を一度だけ取得。予約が無い卓（空席）もタイムラインに表示するため
async function fetchSeatMaster(){
  if(!S.auth||!S.auth.token) return;
  if(D.rsvSeatsLoaded) return;
  D.rsvSeatsLoaded=true; // 失敗時も再取得ループしないよう先に立てる（シート未整備の店舗があるのは正常なケースのため）
  try{
    const d=await api({ action:'bqGetSeatMaster', token:S.auth.token });
    if(d&&d.ok&&d.sheets){
      if(d.sheets.rsvSeatMaster){
        const rows=d.sheets.rsvSeatMaster;
        D.rsvSeats=rows.slice(1).map(r=>({ store:String(r[0]||''), tableNo:String(r[1]||''), capacity:r[2]===''?null:Number(r[2]), area:String(r[3]||''), order:r[4]===''?null:Number(r[4]), tags:String(r[5]||'').split(/[,、]/).map(s=>s.trim()).filter(Boolean), posX:r[6]===''||r[6]==null?null:Number(r[6]), posY:r[7]===''||r[7]==null?null:Number(r[7]) }));
      }
      if(d.sheets.rsvStoreHours){
        const hhmm=(v)=>{ const m=String(v==null?'':v).match(/(\d{1,3}):(\d{2})/); return m?(+m[1]+(+m[2])/60):null; };
        const hours={};
        d.sheets.rsvStoreHours.slice(1).forEach(r=>{
          const store=String(r[0]||''), spec=String(r[1]||'').trim(), period=String(r[2]||'').trim();
          const open=hhmm(r[3]); let close=hhmm(r[4]);
          // 閉店が「0:00」「1:00」のように開店より小さい数字で入力されていたら翌日とみなし+24する
          // （日をまたぐ場合は本来26:00等で入力する案内だったが、0:00と書いてしまうのが自然なため
          // 2026-08-28修正: 自動判定に変更。ユーザー報告「営業区分プルダウンが出ない」の原因）。
          if(open!=null&&close!=null&&close<=open) close+=24;
          if(store && open!=null && close!=null && close>open) (hours[store]=hours[store]||[]).push({ spec, period, open, close });
        });
        D.rsvHours=hours;
      }
    }
  }catch(e){ /* 席マスタ・営業時間は無くても既定値で動くため黙って諦める */ }
  render();
}
// 店舗×日付で当てはまる営業時間の行を全部返す（曜日区分が具体的な行ほど優先。祝/個別曜日 ＞
// 平日・土日・土日祝 ＞ 空欄=既定）。同じ優先度の行が複数（昼の部・夜の部など）あれば全部そのまま返す
// （合算はせず、呼び出し側=resolveStoreHours_が選択中の営業区分に応じて絞る）。
// 祝日判定は既存のisJpHoliday()（内蔵カレンダー＋DB_祝日）を流用。
function resolveStoreHoursPeriods_(store,dateStr){
  const rows=D.rsvHours[store]; if(!rows||!rows.length) return [];
  const p=dateStr.split('-').map(Number); const dt=new Date(p[0],p[1]-1,p[2]);
  const dow=dt.getDay(), isHol=isJpHoliday(dt);
  const dayNames=['日','月','火','水','木','金','土'];
  const scored=rows.map(r=>{
    const spec=r.spec;
    let score=-1;
    if(!spec) score=0; // 空欄＝既定（最低優先度で常に候補になる）
    else{
      const tokens=spec.split(/[,、\/\s]+/).map(t=>t.trim()).filter(Boolean);
      tokens.forEach(t=>{
        if(t==='祝'){ if(isHol) score=Math.max(score,3); }
        else if(t==='平日'){ if(dow>=1&&dow<=5&&!isHol) score=Math.max(score,2); }
        else if(t==='土日'||t==='週末'){ if(dow===0||dow===6) score=Math.max(score,2); }
        else if(t==='土日祝'){ if(dow===0||dow===6||isHol) score=Math.max(score,2); }
        else if(dayNames.includes(t)){ if(dayNames[dow]===t) score=Math.max(score,3); }
      });
    }
    return {r,score};
  }).filter(x=>x.score>=0);
  if(!scored.length) return [];
  const topScore=Math.max.apply(null,scored.map(x=>x.score));
  return scored.filter(x=>x.score===topScore).map(x=>x.r).sort((a,b)=>a.open-b.open);
}
// 表示に使う営業時間を1つ選ぶ。periodSel（S.rsvPeriod）が指定されて一致する行があればそれを、
// 無ければ（未選択・複数営業区分の「全体」表示・該当行なし）全行をopen=最早／close=最遅で合算する
// （2026-08-28修正: 昼だけ選ばれて夜の予約が表示範囲外になっていた不具合の合算対応を踏襲）。
function resolveStoreHours_(store,dateStr,periodSel){
  const top=resolveStoreHoursPeriods_(store,dateStr);
  if(!top.length) return null;
  if(periodSel){ const hit=top.find(r=>(r.period||'（未設定）')===periodSel); if(hit) return {open:hit.open,close:hit.close}; }
  return { open:Math.min.apply(null,top.map(r=>r.open)), close:Math.max.apply(null,top.map(r=>r.close)) };
}
// 予約タブ専用の「今日」（実際のカレンダー上の今日）。D.refDateは売上データが確定している最新日
// （＝前日）を指すため、予約（未来日程を含む）の「今日」ボタンにはそのまま使えない
// （2026-08-29修正: ユーザー報告「今日を押すと前日になる」対応）。
function todayStr_(){ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
function rsvDate_(){ return S.rsvDate||todayStr_(); }
function shiftDateStr_(dateStr,days){
  const p=dateStr.split('-').map(Number); const d=new Date(p[0],p[1]-1,p[2]+days);
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}
function rsvShiftDate_(days){ return shiftDateStr_(rsvDate_(),days); }
function hashStr_(s){ let h=0; s=String(s||''); for(let i=0;i<s.length;i++) h=(h*31+s.charCodeAt(i))|0; return h; }
// 卓の属性（DB_席マスタの「属性」列）から禁煙/喫煙マークを判定（2026-08-29追加）
function rsvSmokeIcon_(tags){
  const s=(tags||[]).join(',');
  if(/禁煙/.test(s)) return '🚭';
  if(/喫煙/.test(s)) return '🚬';
  return '';
}
// 予約UI刷新（2026-08-29・モックアップv1準拠）で追加した共通ヘルパー群。
// 当日予約・ウォークインは既存のインライン判定を切り出し、予約帳・予約分析の両方から使う。
// 受付窓口の名前がウォークイン扱いか（2026-12-13・社長指示: いちご屋／Ring-style／ウォークインは「予約」に数えない）。
// 表記ゆれ（Ring-style／Ringstyle／Ring style／RING-STYLE／リングスタイル、全角ハイフン等）も同じ扱い。サーバー側(keiei-kd-refresh)と同じ判定にそろえる。
function rsvWalkinCh_(raw){
  const ch=String(raw||'').trim().normalize('NFKC');
  if(/ウォークイン|walk-?in/i.test(ch)) return true;
  if(/^ring[\s\-_–—ー]*style$/i.test(ch)||ch==='リングスタイル'||/いちご屋|イチゴヤ|苺屋/.test(ch)) return true;
  return false;
}
function rsvIsWalkin_(r){
  const ch=String(r.channelNorm||r.channelRaw||'').trim();
  if(rsvWalkinCh_(ch)||rsvWalkinCh_(r.channelRaw)) return true;
  // 「Ring-style」「いちご屋」は受付窓口(channel_raw)の値。実態はウォークインとのこと
  // （ユーザー指示・2026-09-03。黒霧屋 新横浜と同じ物理店舗のうお蔵 新横浜アカウント経由で
  // 記録されているデータで実データ確認済み）。判定は計算式（保存データは書き換えない）のため、
  // 過去分も含め該当する予約は自動的にウォークイン扱いになる。
  return false;
}
function rsvIsSameDay_(r){
  if(r.isCancelled||rsvIsWalkin_(r)) return false;
  const ct=r.createdAt?parseDateStr(r.createdAt):0;
  return !!(ct&&ct===r.t);
}
// キーワード（tag/attribute）から絵文字を判定。予約分析のキーワード集計・タイムラインのチップ両方で使う
const RSV_KEYWORD_ICONS=[['誕生日','🎂'],['記念日','💍'],['個室','🏮'],['VIP','⭐'],['アレルギー','⚠']];
function rsvKeywords_(r){
  const s=[r.tag,r.attribute].filter(Boolean).join(' ');
  return RSV_KEYWORD_ICONS.filter(([kw])=>s.includes(kw)).map(([kw,icon])=>({kw,icon}));
}
// コース/メニュー名に金額が書かれていれば抽出（例:「飲み放題コース 3,980円」）。1人あたりの単価とみなす。
// 明らかに合計金額のような大きすぎる数字（10万円以上）は誤検出防止のため除外する。
function rsvCoursePrice_(text){
  const s=String(text||'');
  const m=s.match(/([0-9][0-9,]{2,})\s*円/)||s.match(/¥\s*([0-9][0-9,]{2,})/);
  if(!m) return 0;
  const n=Number(m[1].replace(/,/g,''));
  return isFinite(n)&&n>0&&n<100000 ? n : 0;
}
// 店舗×媒体の実績（D.media・直近90日）から「客単価＝純売上÷人数」を算出。⚙単価設定が無い場合のフォールバック
// （ユーザー要望「過去の売上データから媒体の単価を算出してほしい」対応）。chは呼び出し側でcanonMedia済みの値。
function rsvMediaHistAvgPrice_(store,ch){
  const now=(D.refDate||new Date()).getTime(), from=now-90*86400000;
  let net=0,guests=0;
  (D.media||[]).forEach(m=>{
    if(m.t<from||m.t>now||m.store!==store) return;
    if(ch && canonMedia(m.media)!==ch) return;
    net+=m.net; guests+=m.guests;
  });
  return guests>0 ? Math.round(net/guests) : 0;
}
// 1件の予約の見込売上（単価×人数）。①コース/メニュー名の金額 ②直近実績からの自動算出
// （rsvMediaHistAvgPrice_・店舗×媒体の実売上÷人数） ③（実績が無い組合せだけ）⚙単価設定の手動設定値
// の順で単価を決める。どれも無ければ0（無理に推測しない）。
// 2026-08-30: 当初は②③が逆（手動設定を実績より優先）だったが、ユーザーから「実績データを優先して
// ほしい」と明確な希望があり順序を入れ替えた。単価設定（⚙単価設定・App.openTankaSettings）は
// 電話予約など実績データが取れない組合せの補完用として引き続き使う。
function rsvEstRevenue_(r){
  if(r.isCancelled) return 0;
  const ch=canonMedia(r.channelNorm||r.channelRaw||'');
  let unit=rsvCoursePrice_(r.course)||rsvCoursePrice_(r.menu);
  if(!unit) unit=rsvMediaHistAvgPrice_(r.store,ch);
  if(!unit) unit=tankaOf(r.store,ch);
  return unit>0 ? unit*r.partySize : 0;
}
// 前年同曜日（364日前＝ちょうど52週前で曜日が揃う）・前年同週の売上/人数をD.dailyから集計。
// 新しいデータ源は増やさず、既存のstat()（app.js:1263）をそのまま再利用する。store=null（全店表示）
// の時はscopeStores()（権限内の店舗集合）で合算する。
function rsvYoyStat_(store,dateStr){
  const p=dateStr.split('-').map(Number); const dt=new Date(p[0],p[1]-1,p[2]);
  const DAY=86400000, dow=dt.getDay();
  const weekStart=new Date(dt.getFullYear(),dt.getMonth(),dt.getDate()-dow).getTime();
  const lyDay=dt.getTime()-364*DAY;
  const lyWeekStart=weekStart-364*DAY;
  const setArg=store?null:new Set(scopeStores());
  return {
    lyDay: stat(setArg,lyDay,lyDay+DAY-1,store),
    lyWeek: stat(setArg,lyWeekStart,lyWeekStart+7*DAY-1,store),
    curDay: stat(setArg,dt.getTime(),dt.getTime()+DAY-1,store),
    curWeek: stat(setArg,weekStart,weekStart+7*DAY-1,store)
  };
}
// 予約分析（月次）の前年同月比較（2026-08-30追加）。上のrsvYoyStat_はD.daily（売上・来店人数実績）を
// 使うが、予約分析で見たいのは「予約そのものの件数・人数」の前年比なので、予約データ（D.rsvBq／D.rsv）
// から集計する。I-1（BQ自動取込）は運用開始が2026-08と新しいため、前年分はほぼ確実に存在しない。
// そこで「広告管理」の予約CSV手動取込（D.rsv・💾予約DB）にフォールバックする（例: 黒霧屋は前年、食べログ
// ノートの予約帳をユーザーが手動アップロードする運用）。BQに1件でもあればBQを優先しD.rsvは見ない
// （両方を合算すると二重計上になり得るため）。全店表示（selN未指定）でD.rsvにフォールバックする場合、
// アップロードされている店舗しか前年データが無い＝一部店舗のみの合算になるため、対象店舗名を
// src2ndStoresとして返し、呼び出し側で注記できるようにする。
function rsvPeriodAgg_(selN,mS,mE,scopeSet){
  const bqRows=(D.rsvBq||[]).filter(r=>r.t>=mS&&r.t<=mE&&!r.isCancelled&&(selN?r.store===selN:scopeSet.has(r.store)));
  if(bqRows.length){
    const walk=bqRows.filter(rsvIsWalkin_), same=bqRows.filter(rsvIsSameDay_);
    return { src:'bq', totalGrp:bqRows.length-walk.length, totalPpl:bqRows.reduce((a,r)=>a+r.partySize,0)-walk.reduce((a,r)=>a+r.partySize,0),   // 予約件数・人数はウォークインを除く
      walkGrp:walk.length, walkPpl:walk.reduce((a,r)=>a+r.partySize,0),
      sameGrp:same.length, samePpl:same.reduce((a,r)=>a+r.partySize,0), stores:null };
  }
  const legacyStores=new Set();
  const legacy=(D.rsv||[]).filter(r=>{
    if(r.t<mS||r.t>mE||/キャンセル/.test(r.st)) return false;
    if(!r.store) return false; // 店舗名が無い行は突合できないため対象外
    const res=resolveStoreEx(r.store); const canon=res?res.parent:r.store;
    const ok=selN?canon===selN:scopeSet.has(canon);
    if(ok) legacyStores.add(canon);
    return ok;
  });
  if(!legacy.length) return { src:'none', totalGrp:0,totalPpl:0,walkGrp:0,walkPpl:0,sameGrp:0,samePpl:0, stores:null };
  const isWalk=(r)=>rsvWalkinCh_(r.win);
  const walk=legacy.filter(isWalk), same=legacy.filter(r=>!isWalk(r)&&r.ct&&r.ct===r.t);
  return { src:'legacy', totalGrp:legacy.length-walk.length, totalPpl:legacy.reduce((a,r)=>a+r.n,0)-walk.reduce((a,r)=>a+r.n,0),
    walkGrp:walk.length, walkPpl:walk.reduce((a,r)=>a+r.n,0),
    sameGrp:same.length, samePpl:same.reduce((a,r)=>a+r.n,0), stores:[...legacyStores] };
}
// 予約帳のフィルタ行（時間帯/媒体/コース/キーワード/人数）をdayRowsに適用
function rsvApplyFilters_(rows){
  let out=rows;
  if(S.rsvFilterHour) out=out.filter(r=>String(Math.floor(r.hh))===S.rsvFilterHour);
  if(S.rsvFilterMedia) out=out.filter(r=>(r.channelNorm||r.channelRaw||'（不明）')===S.rsvFilterMedia);
  if(S.rsvFilterCourse) out=out.filter(r=>(r.course||'（未設定）')===S.rsvFilterCourse);
  if(S.rsvFilterKeyword) out=out.filter(r=>rsvKeywords_(r).some(k=>k.kw===S.rsvFilterKeyword));
  if(S.rsvFilterPpl) out=out.filter(r=>{
    if(S.rsvFilterPpl==='1-2') return r.partySize<=2;
    if(S.rsvFilterPpl==='3-4') return r.partySize>=3&&r.partySize<=4;
    return r.partySize>=5;
  });
  return out;
}

function viewReservation(){
  fetchTankaDb_();
  fetchMediaFeeDb_();
  fetchReservationBQ();
  fetchSeatMaster();
  const sub=S.rsvSubTab||'book';
  const selN=selStoreName();
  let h=`<div class="no-print" style="margin-bottom:2px"><div style="font-family:var(--serif);font-size:18px;font-weight:600">予約管理</div><div class="mut" style="font-size:11px;margin-top:2px">予約帳・広告費・媒体手数料を一元管理</div></div>`;
  h+=storeSegHtml()+`<div class="ctrl-bar no-print">
    <div class="seg">${[['book','予約帳'],['analysis','予約分析']].map(([k,l])=>`<button class="${sub===k?'on':''}" onclick="App.set('rsvSubTab','${k}')">${l}</button>`).join('')}
    <button onclick="App.openMediaFee()" title="媒体ごとの集客手数料の計算式を設定（予約分析タブの媒体別テーブルに反映）">⚙ 媒体・手数料設定</button>
    <button onclick="App.tab('ad')" title="広告費実績・入力は経営ダッシュボードに集約">広告費用対効果 → 経営ダッシュボード</button></div>
    <span class="period-label">${selN?esc(selN):''}${D.rsvBqLoading?'（読込中…）':''}</span></div>`;
  // A-p1c（2026-09-02・実装指示書§9応急対応）: エラー表示のまま何もできず固まって見えるのを解消。
  // 再試行ボタンを押すとD.rsvBqLoaded/ErrをリセットしてfetchReservationBQ()を再実行できるようにする。
  if(D.rsvBqErr) h+=`<div class="panel no-print"><div class="panel-head"><div><h3 style="color:#b5502f">⚠️ 読み込みに失敗しました</h3><div class="sub">${esc(D.rsvBqErr)}</div></div><button onclick="App.retryReservationBq()">🔄 再試行</button></div></div>`;
  if(!D.rsvBqLoaded && !D.rsvBqErr){
    h+=`<div class="panel no-print"><div class="panel-head"><div><h3>予約データを読み込み中…</h3></div></div></div>`;
    return h;
  }
  if(D.rsvBqLoaded && !rsvAllRows_().length){
    h+=`<div class="note-box">予約データがまだありません（権限のある店舗の予約が0件、またはI-1の日次取込がまだ反映されていない可能性があります）。</div>`;
    return h;
  }
  h += sub==='analysis' ? rsvAnalysisHtml_() : rsvBookHtml_();
  return h;
}
function rsvBookHtml_(){
  const view=S.rsvView||'list';
  const date=rsvDate_();
  const p=date.split('-').map(Number);
  const dLabel=p[0]+'年'+p[1]+'月'+p[2]+'日（'+['日','月','火','水','木','金','土'][new Date(p[0],p[1]-1,p[2]).getDay()]+'）';
  const selN=selStoreName();
  // 営業区分（昼の部/夜の部等）が複数当てはまる日は絞り込みプルダウンを出す（2026-08-28追加）
  const periods=selN?resolveStoreHoursPeriods_(selN,date):[];
  const periodOpts=periods.length>1?['全体'].concat(periods.map(r=>r.period||'（未設定）')):[];
  let h=`<div class="ctrl-bar no-print">
    <button class="icon-btn" onclick="App.set('rsvDate','${rsvShiftDate_(-1)}')">‹ 前日</button>
    <input type="date" value="${date}" onchange="App.set('rsvDate',this.value)">
    <button class="icon-btn" onclick="App.set('rsvDate','${rsvShiftDate_(1)}')">翌日 ›</button>
    <button class="icon-btn" onclick="App.set('rsvDate','${todayStr_()}')">今日</button>
    <div class="seg">${[['timeline','タイムライン'],['floorplan','配置図'],['calendar','カレンダー'],['list','リスト']].map(([k,l])=>`<button class="${view===k?'on':''}" onclick="App.set('rsvView','${k}')">${l}</button>`).join('')}</div>
    ${periodOpts.length?`<select onchange="App.set('rsvPeriod',this.value)">${periodOpts.map(o=>`<option ${((S.rsvPeriod||'全体')===o)?'selected':''}>${esc(o)}</option>`).join('')}</select>`:''}
    <span class="period-label">${dLabel}</span></div>`;
  const periodSel=periodOpts.length&&(S.rsvPeriod||'全体')!=='全体'?S.rsvPeriod:'';
  const allRows=rsvAllRows_();
  const scoped=selN?allRows.filter(r=>r.store===selN):allRows;
  const rawDayRows=selN?rsvDayRowsForStore_(selN,date,periodSel):scoped.filter(r=>r.dateStr===date && !r.isCancelled);
  const dayRows=rsvApplyFilters_(rawDayRows);

  // KPI4枚（モックアップv1準拠。2026-08-29差し替え）: 今日の予約／当日予約（強調）／ウォークイン／予約売上見込
  const ppl=dayRows.reduce((a,r)=>a+r.partySize,0);
  const walkRows=dayRows.filter(rsvIsWalkin_);
  const sameRows=dayRows.filter(rsvIsSameDay_);
  const samePpl=sameRows.reduce((a,r)=>a+r.partySize,0);
  const walkPpl=walkRows.reduce((a,r)=>a+r.partySize,0);
  // 当日予約率の分母はウォークインを除いた「本当の予約」件数にする（2026-08-29修正:
  // ウォークインも分母に含めていたため率が実態より低く出ていた。ユーザー報告で発覚）
  const trueRsvCount=dayRows.length-walkRows.length;
  const samePct=trueRsvCount?Math.round(sameRows.length/trueRsvCount*100):0;
  const estRevenue=dayRows.reduce((a,r)=>a+(rsvIsWalkin_(r)?0:rsvEstRevenue_(r)),0);   // 予約のみの見込み（ウォークインは入れない）
  // ウォークイン＝予約外の「当日来店」なので、当日予約と対になる割合として来店全体（予約＋ウォークイン）
  // に占める比率も出す（2026-08-29 ユーザー報告「ウォークインにも割合を出してほしい」対応）
  const walkPct=dayRows.length?Math.round(walkRows.length/dayRows.length*100):0;
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">今日の予約</div><div class="vl">${cnt(trueRsvCount)}件 / ${cnt(ppl-walkPpl)}名</div><div class="yy mut">事前予約＋当日予約（ウォークイン除く）</div></div>
    <div class="kpi" style="background:var(--warn-bg,#faf0ec)"><div class="lb">当日予約</div><div class="vl" style="color:var(--accent,#b5502f)">${cnt(sameRows.length)}件 / ${cnt(samePpl)}名</div><div class="yy" style="color:var(--accent,#b5502f)">予約全体の ${samePct}%</div></div>
    <div class="kpi"><div class="lb">ウォークイン</div><div class="vl">${cnt(walkRows.length)}組 / ${cnt(walkPpl)}名</div><div class="yy mut">来店全体の ${walkPct}%（予約ではなく「フリー」扱い）</div></div>
    <div class="kpi"><div class="lb">予約売上見込</div><div class="vl">${yen(estRevenue)}</div><div class="yy mut">予約分のみ（コース金額／実績単価／設定単価の順で算出）</div></div>
  </div>`;

  // 前年同週・同曜日比較（2026-08-29追加。予約画面自体を邪魔しないよう上部のサマリーに分離）
  if(selN||scopeStores().length){
    const yoy=rsvYoyStat_(selN,date);
    const delta=(cur,ly)=>{ if(!(ly>0)) return {t:'前年 —',cls:'mut'}; const d=(cur-ly)/ly*100; const up=d>=0; return { t:'今回 '+(up?'+':'▲')+Math.abs(d).toFixed(1)+'%', cls:up?'up':'dn' }; };
    const dS=delta(yoy.curDay.sales,yoy.lyDay.sales), dG=delta(yoy.curDay.guests,yoy.lyDay.guests);
    const wS=delta(yoy.curWeek.sales,yoy.lyWeek.sales), wG=delta(yoy.curWeek.guests,yoy.lyWeek.guests);
    h+=`<div class="panel"><div class="panel-head"><div><h3>前年同週・同曜日 比較</h3><div class="sub">予約画面を邪魔しないよう、判断用サマリーを上部に分離（出典: 分析_日別店舗のBQミラー）</div></div></div>
      <div class="kpi-grid">
        <div class="kpi"><div class="lb">前年同曜日 売上</div><div class="vl" style="font-size:16px">${yen(yoy.lyDay.sales)}</div><div class="yy ${dS.cls}">${dS.t}</div></div>
        <div class="kpi"><div class="lb">前年同曜日 予約人数</div><div class="vl" style="font-size:16px">${cnt(yoy.lyDay.guests)}名</div><div class="yy ${dG.cls}">${dG.t}</div></div>
        <div class="kpi"><div class="lb">前年同週 売上</div><div class="vl" style="font-size:16px">${yen(yoy.lyWeek.sales)}</div><div class="yy ${wS.cls}">${wS.t}</div></div>
        <div class="kpi"><div class="lb">前年同週 予約人数</div><div class="vl" style="font-size:16px">${cnt(yoy.lyWeek.guests)}名</div><div class="yy ${wG.cls}">${wG.t}</div></div>
      </div></div>`;
  }

  // フィルタ行（2026-08-29追加）: 選択肢はその日の実データから動的に作る
  const hourOpts=[...new Set(rawDayRows.filter(r=>r.hh>=0).map(r=>String(Math.floor(r.hh))))].sort((a,b)=>a-b);
  const mediaOpts=[...new Set(rawDayRows.map(r=>r.channelNorm||r.channelRaw||'（不明）'))].sort();
  const courseOpts=[...new Set(rawDayRows.map(r=>r.course||'（未設定）'))].sort();
  const kwOpts=[...new Set(rawDayRows.flatMap(r=>rsvKeywords_(r).map(k=>k.kw)))];
  // opts=[{value,label}] または文字列配列（その場合value===label扱い）
  const selectRow=(label,val,opts,key)=>{
    const norm=opts.map(o=>typeof o==='object'?o:{value:o,label:o});
    return `<div><label class="mut" style="font-size:10.5px;display:block;margin-bottom:3px">${esc(label)}</label>
    <select style="width:100%" onchange="App.set('${key}',this.value)"><option value=""${val?'':' selected'}>すべて</option>${norm.map(o=>`<option value="${esc(o.value)}" ${val===o.value?'selected':''}>${esc(o.label)}</option>`).join('')}</select></div>`;
  };
  h+=`<div class="ctrl-bar no-print" style="display:grid;grid-template-columns:repeat(5,1fr);gap:8px;align-items:end">
    ${selectRow('時間帯',S.rsvFilterHour,hourOpts.map(h2=>({value:h2,label:h2+'時'})),'rsvFilterHour')}
    ${selectRow('媒体',S.rsvFilterMedia,mediaOpts,'rsvFilterMedia')}
    ${selectRow('コース',S.rsvFilterCourse,courseOpts,'rsvFilterCourse')}
    ${selectRow('キーワード',S.rsvFilterKeyword,kwOpts,'rsvFilterKeyword')}
    ${selectRow('人数',S.rsvFilterPpl,['1-2','3-4','5+'],'rsvFilterPpl')}
  </div>`;

  // 日付ヘッダーバー（モックアップv1準拠）: 日付＋店舗／内訳／ステータスバッジ。「＋予約作成」はユーザー確認により今回は追加しない
  const isOpenNow=(()=>{ if(date!==todayStr_()) return false; const hrs=selN?resolveStoreHours_(selN,date,periodSel):null; if(!hrs) return true; const now=new Date(); const nowHH=now.getHours()+now.getMinutes()/60; return nowHH>=(hrs.open%24)||nowHH<(hrs.close%24); })();
  h+=`<div class="panel" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
    <div><b style="font-size:15px">${dLabel}${selN?'｜'+esc(selN):''}</b>
      <div class="mut" style="font-size:12px;margin-top:3px">予約 ${cnt(dayRows.length-walkRows.length)}組${cnt(ppl-walkPpl)}名 / フリー ${cnt(walkRows.length)}組${cnt(walkPpl)}名 / 当日予約 ${cnt(sameRows.length)}組${cnt(samePpl)}名</div></div>
    <span class="badge" style="background:${isOpenNow?'#e8f5ee':'#f2efeb'};color:${isOpenNow?'#2f8f63':'#736b63'};padding:4px 10px;border-radius:999px;font-size:11px;font-weight:700">● ${isOpenNow?'予約受付中':'営業時間外'}</span>
  </div>`;

  if(view==='calendar') h+=rsvCalendarHtml_(date,scoped);
  else if(view==='timeline') h+=rsvTimelineHtml_(dayRows,date,selN,periodSel);
  else if(view==='floorplan') h+=rsvFloorplanHtml_(dayRows,date,selN,periodSel);
  else h+=rsvListHtml_(dayRows);
  // CSVボタンはEXPORTの中身を出すだけなので、タイムライン/カレンダー表示中でもこの日の予約一覧を
  // 出せるようにしておく（listビューはrsvListHtml_が自前でEXPORTするため、ここでは重複させない。
  // 2026-08-29追加: ユーザー要望「このページにもCSV/PDFをダウンロードできるようにしてほしい」対応）。
  if(view!=='list' && dayRows.length){
    const sorted=dayRows.slice().sort((a,b)=>rsvSortHh_(a.hh)-rsvSortHh_(b.hh));
    EXPORT.push({ title:'予約一覧（'+dLabel+'）',
      headers:['時刻','店舗','人数','受付窓口','コース','メニュー','卓','ステータス'],
      rows:sorted.map(r=>[r.timeStr,r.store,r.partySize,r.channelNorm||r.channelRaw,r.course||'',r.menu||'',r.tableNo||'',r.statusRaw]) });
  }
  return h;
}
// 1店舗の「営業日」ぶんの予約を集める。営業時間が24時を超える（例: うお蔵は翌5:00=close29）
// 深夜営業の場合、日付が変わった直後の予約（0:00〜close-24時）は前日の営業の続きとみなし、
// 表示上の日付・並び順ともこの日（date）の分として扱う（hhを+24して当日の続きとして位置づける）。
// 2026-08-28追加: ユーザー要望「深夜の予約が次の日になっては困る。営業時間内はその日の営業として」。
function rsvDayRowsForStore_(store,date,periodSel){
  const allRows=rsvAllRows_();
  const base=allRows.filter(r=>r.store===store && !r.isCancelled && r.dateStr===date);
  const hours=resolveStoreHours_(store,date,periodSel);
  if(!hours||hours.close<=24) return base;
  // 2026-12-13 修正（社長指摘: 12/10の画面に、12/11の深夜の予約・ウォークインが混ざる）:
  // 予約台帳（食べログノート・ダイニー）は「予約日＝営業日」で記録しており、深夜0時以降の来店も営業日の側（例: 12/11の0:06来店は予約日12/11）に入っている。
  // 以前はここで「翌日の0時台」を当日の続きとして足していたが、それは翌営業日の分なので二重に混ざっていた。足さない。
  // 並び・タイムラインの位置だけ、営業日の続き（24時以降）として扱う（hh+24）。
  const spillLimit=hours.close-24; // 例: close=29なら翌5:00まで
  return base.map(r=>(r.hh>=0&&r.hh<spillLimit)?{ ...r, hh:r.hh+24 }:r);
}
// selN（特定の1店舗を選択中）があれば卓（テーブル）ごとの行に、無ければ（全店表示）店舗ごとの行にする。
// 1店舗選択時は、DB_席マスタにその店舗の卓一覧があれば「予約が無い卓（空席）」も行として表示する
// （2026-08-28追加・A-6: ユーザー要望「空いている席が分からない」対応）。
// 「T2,T3」のように複数の卓をつなげて使う予約は、カンマ等区切りで分解して両方の卓の行に
// 出す（連結した組合せ専用の行を新たに作らない。2026-08-28追加: ユーザー報告「2重で見づらい」対応）
const rsvSplitTables_=(tableNo)=>{
  const s=String(tableNo||'').trim();
  if(!s) return ['卓未指定'];
  const parts=s.split(/[,、\/\s]+|[+＋]/).map(t=>t.trim()).filter(Boolean);
  return parts.length?parts:[s];
};
function rsvTimelineHtml_(dayRows,date,selN,periodSel){
  const byRow={};
  const byTable=!!selN;
  dayRows.forEach(r=>{
    if(byTable) rsvSplitTables_(r.tableNo).forEach(k=>{ (byRow[k]=byRow[k]||[]).push(r); });
    else (byRow[r.store]=byRow[r.store]||[]).push(r);
  });

  const storeSeats=byTable?D.rsvSeats.filter(s=>s.store===selN):[];
  let rowKeys;
  if(byTable && storeSeats.length){
    // 席マスタの並び（表示順→卓番号）を正として使い、予約はあるが席マスタに無い卓は末尾に追加
    const known=storeSeats.slice().sort((a,b)=>(a.order??999)-(b.order??999)||a.tableNo.localeCompare(b.tableNo,'ja')).map(s=>s.tableNo);
    const extra=Object.keys(byRow).filter(k=>!known.includes(k)).sort((a,b)=>a.localeCompare(b,'ja'));
    rowKeys=known.concat(extra);
    known.forEach(k=>{ if(!byRow[k]) byRow[k]=[]; }); // 空席も行として残す
  } else {
    rowKeys=Object.keys(byRow).sort((a,b)=>a.localeCompare(b,'ja'));
  }
  if(!rowKeys.length) return `<div class="panel no-print"><div class="panel-head"><div><h3>この日の予約はありません</h3></div></div></div>`;

  const seatCap={}, seatTags={}; storeSeats.forEach(s=>{ seatCap[s.tableNo]=s.capacity; seatTags[s.tableNo]=s.tags||[]; });
  // 営業時間: 1店舗選択時はDB_営業時間の設定があればそれを使う。無ければ既定10:00〜24:00
  const custHours=byTable?resolveStoreHours_(selN,date,periodSel):null;
  const lo=custHours?custHours.open:10, hiH=custHours?custHours.close:24;
  const hourMarks=[]; for(let hh=Math.ceil(lo/2)*2; hh<=hiH; hh+=2) hourMarks.push(hh);
  const seatNote=byTable && !storeSeats.length
    ? '　⚠この店舗の卓一覧（DB_席マスタ）が未登録のため、予約がある卓だけ表示しています'
    : '';
  const hoursNote=byTable && !custHours ? '　（営業時間未設定のため既定10:00〜24:00で表示）' : '';
  const fmtH=(v)=>{ const h2=Math.floor(v), m2=Math.round((v-h2)*60); return h2+(m2?':'+String(m2).padStart(2,'0'):':00'); };
  // 現在時刻の縦線（今日の日付を見ている時だけ。深夜営業の日またぎはfloorplanと同じ+24補正）
  let nowPct=null;
  if(date===todayStr_()){
    const now=new Date(); let nowHH=now.getHours()+now.getMinutes()/60;
    if(custHours&&custHours.close>24&&nowHH<(custHours.open%24)) nowHH+=24;
    if(nowHH>=lo&&nowHH<=hiH) nowPct=(nowHH-lo)/(hiH-lo)*100;
  }
  // 予約ブロックの色・チップ（モックアップv1準拠。優先度: ウォークイン＞要注意(アレルギー)＞VIP＞当日＞通常）
  const rsvBarStyle_=(r)=>{
    if(rsvIsWalkin_(r)) return {bg:'#9a9186', chip:'予約外'};
    const kws=rsvKeywords_(r).map(k=>k.kw);
    const sameDay=rsvIsSameDay_(r);
    if(kws.includes('アレルギー')) return {bg:'#c0522f', chip:sameDay?'当日':''};
    if(kws.includes('VIP')) return {bg:'#6849a8', chip:sameDay?'当日':''};
    if(sameDay) return {bg:'#c94728', chip:'当日'};
    return {bg:'#b7973f', chip:''};
  };
  let h=`<div class="panel"><div class="panel-head"><div><h3>日別タイムライン（${esc(date)}）</h3>
    <div class="sub">表示範囲 ${fmtH(lo)}〜${fmtH(hiH)} ／ 滞在時間が不明な予約は90分として表示 ／ ${byTable?'卓（テーブル）ごと':'店舗ごと（1店舗に絞ると卓ごとの表示になります）'}${esc(seatNote)}${esc(hoursNote)}</div></div></div>
    <div style="position:relative;padding:8px 4px">
      <div style="display:flex;font-size:11px;color:var(--mut2,#8a7f6f);margin-left:140px">${hourMarks.map(hh=>`<div style="flex:1">${fmtH(hh)}</div>`).join('')}</div>`;
  rowKeys.forEach(st=>{
    const rows=(byRow[st]||[]).slice().sort((a,b)=>rsvSortHh_(a.hh)-rsvSortHh_(b.hh));
    const cap=seatCap[st];
    const tags=seatTags[st]||[];
    const empty=byTable && !rows.length;
    const tagsHtml=tags.length?`<div style="display:flex;flex-wrap:wrap;gap:2px;margin-top:2px">${tags.map(t=>`<span style="font-size:9px;background:var(--bg2,#f4efe6);border:1px solid var(--bd,#e5ddd0);border-radius:3px;padding:0 4px;color:var(--mut2,#8a7f6f)">${esc(t)}</span>`).join('')}</div>`:'';
    const smoke=rsvSmokeIcon_(tags);
    h+=`<div style="display:flex;align-items:center;border-top:1px solid var(--bd,#e5ddd0);padding:6px 0">
      <div style="width:140px;flex:none;font-weight:700;font-size:12px">${smoke?smoke+' ':''}${esc(st)}${cap?`<span class="mut" style="font-weight:400;font-size:10px">　${cap}席</span>`:''}${tagsHtml}</div>
      <div style="position:relative;flex:1;height:28px;background:${empty?'var(--success-bg,#eef2e6)':'var(--bg2,#f4efe6)'};border-radius:4px">`;
    if(empty) h+=`<div style="position:absolute;inset:0;display:flex;align-items:center;padding:0 8px;font-size:10px;color:#4c7d5c">空席</div>`;
    rows.forEach(r=>{
      if(r.hh<0) return;
      const left=Math.max(0,Math.min(100,(r.hh-lo)/(hiH-lo)*100));
      const stay=r.stayMin||90;
      const width=Math.max(2,Math.min(100-left,stay/60/(hiH-lo)*100));
      const {bg,chip}=rsvBarStyle_(r);
      const joined=byTable && rsvSplitTables_(r.tableNo).length>1; // 複数卓を連結した予約か
      const kwIcons=rsvKeywords_(r).map(k=>k.icon).join('');
      const courseMenu=[r.course,r.menu].filter(Boolean).join(' / ');
      const label=esc(r.timeStr)+' '+esc(r.partySize)+'名 '+esc(r.channelNorm||r.channelRaw)+(courseMenu?' '+esc(courseMenu):'')+(chip?'（'+chip+'）':'')+(joined?'（'+esc(r.tableNo)+'を連結利用）':'');
      const chipHtml=chip?`<span style="display:inline-block;background:rgba(255,255,255,.3);border-radius:999px;padding:0 5px;font-size:9px;margin-left:3px;vertical-align:middle">${esc(chip)}</span>`:'';
      h+=`<div title="${label}" onclick="App.rsvOpenDetail('${esc(r.key)}')" style="cursor:pointer;position:absolute;left:${left}%;width:${width}%;top:2px;bottom:2px;background:${bg};border-radius:3px;overflow:hidden;font-size:10px;color:#fff;padding:0 4px;white-space:nowrap">${esc(r.timeStr)} ${cnt(r.partySize)}名${kwIcons}${chipHtml}${joined?' 🔗':''}</div>`;
    });
    h+=`</div></div>`;
  });
  if(nowPct!=null) h+=`<div title="現在時刻" style="position:absolute;top:22px;bottom:4px;left:calc(140px + (100% - 140px) * ${(nowPct/100).toFixed(4)});width:2px;background:#c93f2b;z-index:5"></div>`;
  h+=`</div></div>`;
  return h;
}
// 配置図（2026-08-29追加）: 店舗ごとの卓を実際の配置（DB_席マスタの配置X/配置Y）に沿って並べ、
// 指定した時刻に空いている卓・埋まっている卓を一目で分かるようにする。1店舗を選んでいないと使えない。
function rsvFloorplanHtml_(dayRows,date,selN,periodSel){
  if(!selN) return `<div class="note-box">配置図は1店舗を選ぶと使えます（左上の「🏪 店舗」で選んでください）。</div>`;
  const seats=D.rsvSeats.filter(s=>s.store===selN);
  if(!seats.length) return `<div class="note-box">この店舗の卓一覧（DB_席マスタ）が未登録のため、配置図は表示できません。DB_席マスタに卓番号・配置X/配置Yを登録してください。</div>`;

  const fmtHM=(v)=>{ const h2=Math.floor(v%24), m2=Math.round((v%1)*60); return String(h2).padStart(2,'0')+':'+String(m2).padStart(2,'0'); };
  const hours=resolveStoreHours_(selN,date,periodSel);
  const isToday=date===todayStr_();
  const now=new Date();
  const defTime=S.rsvFloorTime || (isToday ? String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0') : (hours?fmtHM(hours.open):'18:00'));
  const tp=defTime.split(':').map(Number);
  let targetHH=tp[0]+(tp[1]||0)/60;
  // 深夜営業で日をまたぐ場合、開店時刻より早い時刻は「日をまたいだ後」＝当日の続きとみなす（rsvDayRowsForStore_と同じ考え方）
  if(hours && hours.close>24 && targetHH < (hours.open%24)) targetHH+=24;

  const byTable={};
  dayRows.forEach(r=>{ rsvSplitTables_(r.tableNo).forEach(k=>{ (byTable[k]=byTable[k]||[]).push(r); }); });

  // 配置：配置X/配置Yが設定済みの卓はその位置を使う。未設定の卓は空いているマスへ自動で詰める
  // （元のD.rsvSeatsは書き換えず、ローカルの作業用コピーに座標を補って使う）
  const known=seats.filter(s=>s.posX!=null&&s.posY!=null).map(s=>({...s}));
  const unknown=seats.filter(s=>s.posX==null||s.posY==null);
  const occupiedCells=new Set(known.map(s=>s.posX+','+s.posY));
  const cols=Math.max(known.length?Math.max(...known.map(s=>s.posX)):0, Math.ceil(Math.sqrt(seats.length)), 1);
  let autoX=1, autoY=known.length?Math.max(...known.map(s=>s.posY))+1:1;
  const laidOut=known.concat(unknown.map(s=>{
    while(occupiedCells.has(autoX+','+autoY)){ autoX++; if(autoX>cols){ autoX=1; autoY++; } }
    occupiedCells.add(autoX+','+autoY);
    const copy={...s, posX:autoX, posY:autoY};
    autoX++; if(autoX>cols){ autoX=1; autoY++; }
    return copy;
  }));
  const gridCols=Math.max(...laidOut.map(s=>s.posX)), gridRows=Math.max(...laidOut.map(s=>s.posY));
  const CELL=104;

  let h=`<div class="panel"><div class="panel-head"><div><h3>配置図（${esc(selN)}）</h3>
    <div class="sub">指定した時刻に埋まっている卓・空いている卓を表示 ／ 埋まっている卓をクリックで予約詳細</div></div>
    <div class="no-print"><input type="time" value="${esc(defTime)}" onchange="App.rsvSetFloorTime(this.value)"></div></div>
    <div class="scroll-x"><div style="position:relative;display:grid;grid-template-columns:repeat(${gridCols},${CELL}px);grid-template-rows:repeat(${gridRows},${CELL}px);gap:10px;padding:6px 2px">`;
  laidOut.forEach(s=>{
    const rows=(byTable[s.tableNo]||[]).filter(r=>r.hh>=0 && targetHH>=r.hh && targetHH<r.hh+(r.stayMin||90)/60);
    const occ=rows[0];
    const smoke=rsvSmokeIcon_(s.tags);
    const bg=occ?'var(--surface-2,#fdf7ea)':'var(--success-bg,#eef2e6)';
    const bd=occ?'var(--accent,#b5502f)':'var(--success,#4f6b45)';
    h+=`<div onclick="${occ?`App.rsvOpenDetail('${esc(occ.key)}')`:''}" style="grid-column:${s.posX};grid-row:${s.posY};${occ?'cursor:pointer;':''}border:2px solid ${bd};background:${bg};border-radius:10px;padding:8px;display:flex;flex-direction:column;justify-content:space-between;overflow:hidden">
      <div style="font-size:12px;font-weight:700">${smoke?smoke+' ':''}${esc(s.tableNo)}${s.capacity?`<span class="mut" style="font-weight:400;font-size:10px">　${s.capacity}席</span>`:''}</div>
      ${occ?`<div style="font-size:11px;color:var(--accent,#b5502f);font-weight:700">${esc(occ.timeStr)}〜 ${cnt(occ.partySize)}名</div>`:`<div style="font-size:11px;color:var(--success,#4f6b45)">空席</div>`}
    </div>`;
  });
  h+=`</div></div></div>`;
  return h;
}
function rsvCalendarHtml_(date,rows){
  const p=date.split('-').map(Number); const y=p[0], m=p[1];
  const first=new Date(y,m-1,1), startWd=first.getDay();
  const daysInMonth=new Date(y,m,0).getDate();
  const ymPrefix=y+'-'+String(m).padStart(2,'0');
  const byDate={};
  (rows||rsvAllRows_()).forEach(r=>{
    if(r.isCancelled||!r.dateStr||r.dateStr.slice(0,7)!==ymPrefix) return;
    const o=byDate[r.dateStr]=byDate[r.dateStr]||{grp:0,ppl:0}; o.grp++; o.ppl+=r.partySize;
  });
  let h=`<div class="panel"><div class="panel-head"><div><h3>${y}年${m}月</h3><div class="sub">日付をクリックするとその日のタイムライン・リストに切り替わります</div></div></div>
    <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;font-size:11px;text-align:center;color:var(--mut2,#8a7f6f)">${['日','月','火','水','木','金','土'].map(w=>`<div>${w}</div>`).join('')}</div>
    <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin-top:4px">`;
  for(let i=0;i<startWd;i++) h+=`<div></div>`;
  for(let d=1;d<=daysInMonth;d++){
    const ds=ymPrefix+'-'+String(d).padStart(2,'0');
    const o=byDate[ds];
    const isToday=ds===todayStr_(), isSel=ds===date;
    h+=`<div onclick="App.set('rsvDate','${ds}');App.set('rsvView','list')" style="cursor:pointer;border:1px solid ${isToday?'#4c7d5c':'var(--bd,#e5ddd0)'};border-radius:4px;padding:4px;min-height:52px;${isSel?'background:var(--bg2,#f4efe6)':''}">
      <div style="font-weight:700;font-size:12px">${d}</div>
      ${o?`<div style="font-size:10px;color:#4c7d5c">${o.grp}組</div><div style="font-size:10px;color:var(--mut2,#8a7f6f)">${o.ppl}名</div>`:''}
    </div>`;
  }
  h+=`</div></div>`;
  return h;
}
// createdAt（BQのcreated_at_source。食べログノート等のCSV「作成日／作成時間」由来）を「8/27 14:23」の
// ような表示用文字列にする。2026-08-30追加: ユーザーから「食べログノートと当日予約の数字が合わない、
// 本当に作成日=来店日で判定しているのか確認したい」と指摘があり、予約リストに作成日そのものを出して
// 突き合わせできるようにした（rsvIsSameDay_の判定ロジック自体は変更していない）。
function rsvCreatedAtDisp_(r){
  if(!r.createdAt) return '—';
  const m=String(r.createdAt).match(/(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/);
  if(!m) return esc(r.createdAt);
  return (+m[2])+'/'+(+m[3])+(m[4]?' '+m[4]+':'+m[5]:'');
}
// 営業時間の並び順ソート（2026-09-03追加・ユーザー報告「深夜0時以降の予約がリストの先頭に来てしまう」）。
// dayRowsは「その営業日の分」として正しくまとめられている（食べログノート側が深夜の予約も
// 当日の来店日として記録しているため、rsvDayRowsForStore_の日またぎ合算を待たずとも0:xx等の
// hhがそのまま入っている）が、単純な数値ソートだとhh=0.1（0:07）がhh=17.05（17:03）より
// 先に来てしまう。開店前の早朝（6時未満）は「前の営業の続き」とみなし、ソート用のキーだけ
// +24して末尾に来るようにする（表示するhh・時刻文字列自体は変更しない）。
const RSV_SORT_EARLY_CUTOFF_=6;
function rsvSortHh_(hh){ return hh<RSV_SORT_EARLY_CUTOFF_?hh+24:hh; }
function rsvListHtml_(dayRows){
  const rows=dayRows.slice().sort((a,b)=>rsvSortHh_(a.hh)-rsvSortHh_(b.hh));
  if(!rows.length) return `<div class="panel no-print"><div class="panel-head"><div><h3>この日の予約はありません</h3></div></div></div>`;
  let h=`<div class="panel"><div class="panel-head"><div><h3>予約リスト</h3>
    <div class="sub">「作成日」＝取込元（食べログノート等）の作成日時。来店日と同じ日の予約に <span style="color:var(--accent,#b5502f);font-weight:700">オレンジ文字</span> を付けています（＝当日予約と判定した行）／ <span style="color:#7a6f9a;font-weight:700">✎手動</span> ＝広告管理から手動アップロードした予約（自動取込にまだ無いもののみ表示）</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>時刻</th><th>店舗</th><th>人数</th><th>受付窓口</th><th>コース</th><th>メニュー</th><th>卓</th><th>ステータス</th><th>作成日</th></tr></thead><tbody>`;
  const exp=[];
  rows.forEach(r=>{
    const createdDisp=rsvCreatedAtDisp_(r);
    const isSame=rsvIsSameDay_(r);
    const manualTag=r.source==='manual'?' <span style="color:#7a6f9a;font-weight:700;font-size:11px">✎手動</span>':'';
    h+=`<tr style="cursor:pointer" onclick="App.rsvOpenDetail('${esc(r.key)}')"><td>${esc(r.timeStr)}${manualTag}</td><td>${esc(r.store)}</td><td>${cnt(r.partySize)}${r.childCount?'（子'+r.childCount+'）':''}</td><td>${esc(r.channelNorm||r.channelRaw)}</td><td>${esc(r.course||'')}</td><td>${esc(r.menu||'')}</td><td>${esc(r.tableNo||'')}</td><td>${esc(r.statusRaw)}</td><td${isSame?' style="color:var(--accent,#b5502f);font-weight:700"':''}>${createdDisp}</td></tr>`;
    exp.push([r.timeStr,r.store,r.partySize,r.channelNorm||r.channelRaw,r.course||'',r.menu||'',r.tableNo||'',r.statusRaw,r.createdAt||'']);
  });
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:'予約リスト', headers:['時刻','店舗','人数','受付窓口','コース','メニュー','卓','ステータス','作成日'], rows:exp });
  return h;
}
// お客様名（A-6 Phase2・2026-08-31追加）。設計書§8.7・§8.8 R3のとおりダイニー分のみSupabase限定
// 保存・BigQueryミラーには含めていない個人情報のため、一覧・分析画面には一切出さず、この詳細モーダルで
// 「押した人だけ・その予約だけ」を都度サーバーへ取りに行く（勝手に表示しない＝プライバシー配慮の既定）。
// サーバー側(bqGetReservationNames)がログイン中ユーザーの店舗権限で絞り込むため、閲覧できる範囲は
// 予約データ本体と同じになる。取得結果はタブを閉じるまでのメモリ内キャッシュのみ（保存しない）。
function rsvNameCache_(){ return D.rsvNames=D.rsvNames||{}; }
// 予約詳細モーダル（読み取り専用。2026-08-29追加）: タイムライン/リストの予約をクリックすると開く。
function rsvDetailModal(){
  const key=S.modal.key;
  const r=rsvAllRows_().find(x=>x.key===key);
  if(!r) return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:420px">
    <h3>予約詳細</h3><div class="sub">この予約データが見つかりませんでした（読み込み直後は少し待ってからもう一度お試しください）。</div>
    <div class="modal-btns"><button class="icon-btn" onclick="App.closeModal()">閉じる</button></div>
  </div></div>`;
  const dateLabel=(()=>{ const p=r.dateStr.split('-').map(Number); return p[0]+'年'+p[1]+'月'+p[2]+'日（'+['日','月','火','水','木','金','土'][new Date(p[0],p[1]-1,p[2]).getDay()]+'）'; })();
  const seat=D.rsvSeats.find(s=>s.store===r.store&&s.tableNo===r.tableNo);
  const smoke=seat?rsvSmokeIcon_(seat.tags):'';
  const row=(label,val)=>val?`<tr><td style="color:var(--mut2,#8a7f6f);padding:4px 12px 4px 0;white-space:nowrap;vertical-align:top">${esc(label)}</td><td style="padding:4px 0">${val}</td></tr>`:'';
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:460px">
    <h3>予約詳細</h3>
    <div class="sub">${esc(r.store)} ／ ${esc(dateLabel)} ${esc(r.timeStr)}〜</div>
    <table style="width:100%;font-size:13.5px;margin-top:10px">
      ${row('人数', cnt(r.partySize)+'名'+(r.childCount?'（うちお子様 '+r.childCount+'名）':''))}
      ${row('卓', esc(r.tableNo||'—')+(smoke?' '+smoke:'')+(seat&&seat.tags&&seat.tags.length?' '+seat.tags.map(esc).join('・'):''))}
      ${row('滞在時間', r.stayMin?r.stayMin+'分':'')}
      ${row('コース', esc(r.course||''))}
      ${row('メニュー', esc(r.menu||''))}
      ${row('受付窓口', esc(r.channelNorm||r.channelRaw||''))}
      ${row('予約属性', esc(r.attribute||''))}
      ${row('タグ', esc(r.tag||''))}
      ${row('ステータス', esc(r.statusRaw||''))}
      ${row('顧客No', esc(r.customerNo||''))}
      ${row('取込元', r.source==='dinii'?'ダイニー予約台帳':r.source==='tabelog_note'?'食べログノート':r.source==='manual'?'手動アップロード（💾予約DB）':esc(r.source||''))}
      ${row('作成日', rsvCreatedAtDisp_(r)+(rsvIsSameDay_(r)?'<span style="color:var(--accent,#b5502f);font-weight:700;margin-left:6px">（当日予約）</span>':''))}
    </table>
    ${rsvNameSectionHtml_(r)}
    <div class="modal-btns"><button class="icon-btn" onclick="App.closeModal()">閉じる</button></div>
  </div></div>`;
}
function rsvNameSectionHtml_(r){
  if(r.source!=='dinii') return `<div class="note-box" style="margin-top:10px;font-size:11.5px">お客様名は取込元がダイニー予約台帳の予約のみ保存しています（この予約は${r.source==='tabelog_note'?'食べログノート':r.source==='manual'?'手動アップロード':'この取込元'}のため名前データがありません）。</div>`;
  const cache=rsvNameCache_();
  if(Object.prototype.hasOwnProperty.call(cache,r.key)){
    const n=cache[r.key];
    if(!n) return `<div class="note-box" style="margin-top:10px;font-size:11.5px">この予約のお客様名は登録されていません（またはこの予約を閲覧する権限がありません）。</div>`;
    return `<div class="note-box" style="margin-top:10px;font-size:12.5px"><b>お客様名</b>　${esc(n.name||'（未登録）')}${n.kana?'　<span class="mut">（'+esc(n.kana)+'）</span>':''}</div>`;
  }
  return `<div class="note-box" style="margin-top:10px;font-size:11.5px;display:flex;align-items:center;justify-content:space-between;gap:10px">
    <span>お客様名はダイニー予約台帳のみ保存している個人情報のため、既定では表示していません。</span>
    <button class="icon-btn sm" onclick="App.rsvShowCustomerName('${esc(r.key)}')">🔍 表示する</button>
  </div>`;
}
// 予約分析（曜日別・当日予約の時刻）— viewAd内の既存ブロック（D.rsv・管理シート💾予約DB）と同じロジックを
// D.rsvBq（BQ・自動取込）向けに移植したもの。数字を突き合わせて確認できたら、viewAd側は削除しリンクに置き換える予定。
// 予約分析の上段（モックアップv1準拠。2026-08-29追加）: 案内バナー・KPI4枚・2×2パネル
// （時間帯別当日予約／当日予約×媒体／コース別／キーワード）。既存の曜日別集計・申込時刻分布は
// この下にそのまま残す（指示書の指定どおり、無くさない）。
function rsvAnalysisTopHtml_(rsv,mS,mm,yy,selN){
  const activeRows=rsv.filter(r=>!r.isCancelled);
  const walkRows=activeRows.filter(rsvIsWalkin_);
  const sameRows=activeRows.filter(rsvIsSameDay_);
  const ppl=activeRows.reduce((a,r)=>a+r.partySize,0);
  const walkPpl=walkRows.reduce((a,r)=>a+r.partySize,0);
  const samePpl=sameRows.reduce((a,r)=>a+r.partySize,0);
  // 当日予約率の分母はウォークインを除いた「本当の予約」件数にする（予約帳KPIと同じ修正。
  // 2026-08-29: ウォークインも分母に含めていたため率が実態より低く出ていたバグをユーザー報告で発見）
  const trueRsvCount=activeRows.length-walkRows.length;
  const samePct=trueRsvCount?Math.round(sameRows.length/trueRsvCount*100):0;
  // ウォークインの割合も対で出す（来店全体＝予約＋ウォークインに占める比率。2026-08-29追加）
  const walkPct=activeRows.length?Math.round(walkRows.length/activeRows.length*100):0;
  let h=`<div class="note-box no-print">広告費・媒体手数料を含む費用対効果は「経営ダッシュボード」に集約。予約分析では、予約構成・当日予約・媒体・コース・時間帯を確認します。</div>`;
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">予約件数</div><div class="vl">${cnt(trueRsvCount)}件</div><div class="yy mut">ウォークイン除く</div></div>
    <div class="kpi"><div class="lb">予約人数</div><div class="vl">${cnt(ppl-walkPpl)}名</div><div class="yy mut">ウォークイン除く</div></div>
    <div class="kpi" style="background:var(--warn-bg,#faf0ec)"><div class="lb">当日予約</div><div class="vl" style="color:var(--accent,#b5502f)">${cnt(sameRows.length)}件 / ${cnt(samePpl)}名</div><div class="yy" style="color:var(--accent,#b5502f)">予約全体の ${samePct}%（ウォークイン除く）</div></div>
    <div class="kpi"><div class="lb">ウォークイン</div><div class="vl">${cnt(walkRows.length)}組 / ${cnt(walkPpl)}名</div><div class="yy mut">来店全体の ${walkPct}%（予約外）</div></div>
  </div>`;

  // 前年同月比較（2026-08-30追加）。予約データ自体（D.rsvBq／D.rsv）が前年分あるときだけ表示。
  // I-1(BQ自動取込)は運用開始が新しく前年分は無いのが通常。店舗ごとに「広告管理」から予約CSVを
  // 手動アップロードしていれば（D.rsv・💾予約DB）そちらで補う。
  {
    const scopeSet=selN?null:new Set(scopeStores());
    const pMS=new Date(yy-1,mm,1).getTime(), pME=new Date(yy-1,mm+1,0).getTime();
    const prev=rsvPeriodAgg_(selN,pMS,pME,scopeSet);
    if(prev.src==='none'){
      h+=`<div class="note-box no-print">前年同月（${yy-1}年${mm+1}月）の予約データがまだありません。BigQuery自動取込は運用開始が新しいため前年分が無いのが通常です。前年比較を見たい店舗は、「広告費用対効果」画面の「予約CSVの取込」から前年の予約一覧CSV（食べログ等）を手動でアップロードすると、ここに反映されます。</div>`;
    } else {
      const d=(cur,py)=>{ if(!(py>0)) return {t:'前年 —',cls:'mut'}; const r=(cur-py)/py*100; const up=r>=0; return { t:'今回 '+(up?'+':'▲')+Math.abs(r).toFixed(1)+'%', cls:up?'up':'dn' }; };
      const dGrp=d(trueRsvCount,prev.totalGrp), dPpl=d(ppl-walkPpl,prev.totalPpl);
      const dSame=d(sameRows.length,prev.sameGrp), dWalk=d(walkRows.length,prev.walkGrp);
      const srcTxt=prev.src==='bq'?'BigQuery自動取込':'手動アップロード（💾予約DB）'+(prev.stores?'・対象店舗: '+esc(prev.stores.join('、')):'');
      h+=`<div class="panel"><div class="panel-head"><div><h3>前年同月 比較（${yy-1}年${mm+1}月）</h3>
        <div class="sub">出典: ${srcTxt}${!selN&&prev.src==='legacy'?'（アップロード済みの店舗ぶんのみ合算。今回側は全店なので単純比較にならない点に注意）':''}</div></div></div>
        <div class="kpi-grid">
          <div class="kpi"><div class="lb">前年同月 予約件数</div><div class="vl" style="font-size:16px">${cnt(prev.totalGrp)}件</div><div class="yy ${dGrp.cls}">${dGrp.t}</div></div>
          <div class="kpi"><div class="lb">前年同月 予約人数</div><div class="vl" style="font-size:16px">${cnt(prev.totalPpl)}名</div><div class="yy ${dPpl.cls}">${dPpl.t}</div></div>
          <div class="kpi"><div class="lb">前年同月 当日予約</div><div class="vl" style="font-size:16px">${cnt(prev.sameGrp)}件</div><div class="yy ${dSame.cls}">${dSame.t}</div></div>
          <div class="kpi"><div class="lb">前年同月 ウォークイン</div><div class="vl" style="font-size:16px">${cnt(prev.walkGrp)}組</div><div class="yy ${dWalk.cls}">${dWalk.t}</div></div>
        </div></div>`;
    }
  }

  // 件数/人数の切替（2026-08-29追加。時間帯別・媒体別の2パネルはどちらも見たい場面があるため）
  const metric=S.rsvAnalysisMetric==='人数'?'人数':'件数';
  h+=`<div class="ctrl-bar no-print" style="justify-content:flex-end"><label class="mut" style="font-size:11px">表示切替</label>
    <select onchange="App.set('rsvAnalysisMetric',this.value)"><option ${metric==='件数'?'selected':''}>件数</option><option ${metric==='人数'?'selected':''}>人数</option></select></div>`;
  const pick=(cntVal,pplVal)=>metric==='人数'?pplVal:cntVal;

  // ①時間帯別 当日予約分析（件数・人数の両方を集計し、表示は切替に従う）
  const buckets=[[11,14,'11:00〜14:00'],[17,19,'17:00〜19:00'],[19,21,'19:00〜21:00'],[21,26,'21:00以降']];
  const bRows=buckets.map(([a,b,lb])=>{
    const inRange=activeRows.filter(r=>r.hh>=a&&r.hh<b);
    const sameIn=inRange.filter(rsvIsSameDay_);
    const same=pick(sameIn.length,sameIn.reduce((s,r)=>s+r.partySize,0));
    const total=pick(inRange.length,inRange.reduce((s,r)=>s+r.partySize,0));
    return [lb,same,total,total?Math.round(same/total*100)+'%':'—'];
  });
  // ②当日予約×媒体（件数・人数の両方を集計）
  const byMedia={};
  activeRows.forEach(r=>{ const k=canonMedia(r.channelNorm||r.channelRaw)||'（不明）'; const o=byMedia[k]=byMedia[k]||{same:0,total:0,samePpl:0,totalPpl:0}; o.total++; o.totalPpl+=r.partySize; if(rsvIsSameDay_(r)){ o.same++; o.samePpl+=r.partySize; } });
  const mRows=Object.keys(byMedia).sort((a,b)=>byMedia[b].total-byMedia[a].total).map(k=>{
    const o=byMedia[k]; const same=pick(o.same,o.samePpl), total=pick(o.total,o.totalPpl);
    return [k,same,total,total?Math.round(same/total*100)+'%':'—'];
  });
  // ③コース別
  const byCourse={};
  activeRows.forEach(r=>{ const k=r.course||'（未設定）'; const o=byCourse[k]=byCourse[k]||{grp:0,ppl:0}; o.grp++; o.ppl+=r.partySize; });
  const cRows=Object.keys(byCourse).sort((a,b)=>byCourse[b].grp-byCourse[a].grp).map(k=>{ const o=byCourse[k]; return [k,o.grp,o.ppl,activeRows.length?(o.grp/activeRows.length*100).toFixed(1)+'%':'—']; });
  // ④予約目的・キーワード（前月比較付き）
  const prevMS=new Date(yy,mm-1,1).getTime(), prevME=new Date(yy,mm,0).getTime();
  const prevRows=rsvAllRows_().filter(r=>r.t>=prevMS&&r.t<=prevME&&(!selN||r.store===selN)&&!r.isCancelled);
  const kwCount=(rows)=>{ const m={}; rows.forEach(r=>rsvKeywords_(r).forEach(({kw,icon})=>{ const key=icon+' '+kw; m[key]=(m[key]||0)+1; })); return m; };
  const curKw=kwCount(activeRows), prevKw=kwCount(prevRows);
  const kRows=Object.keys(curKw).sort((a,b)=>curKw[b]-curKw[a]).map(k=>{
    const c=curKw[k], p=prevKw[k]||0;
    const mom=p>0?(c-p)/p*100:null;
    return [k,c,mom==null?'—':(mom>=0?'+':'▲')+Math.abs(mom).toFixed(0)+'%'];
  });

  const panel=(title,desc,headers,rows,hiIdx)=>`<div class="panel"><div class="panel-head"><div><h3>${esc(title)}</h3><div class="sub">${esc(desc)}</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr>${headers.map(hd=>`<th>${esc(hd)}</th>`).join('')}</tr></thead><tbody>
    ${rows.length?rows.map(r=>`<tr${hiIdx!=null&&Number(String(r[hiIdx]).replace('%',''))>=25?' class="hi"':''}>${r.map(c=>`<td>${esc(c)}</td>`).join('')}</tr>`).join(''):`<tr><td colspan="${headers.length}" class="mut">データなし</td></tr>`}
    </tbody></table></div></div>`;
  h+=`<div class="grid2" style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
    ${panel('当日予約分析','当日予約がいつ入っているか（'+metric+'）',['時間帯','当日予約('+metric+')','全予約('+metric+')','当日比率'],bRows,3)}
    ${panel('当日予約×媒体','媒体ごとの当日予約比率（'+metric+'）',['媒体','当日予約('+metric+')','全予約('+metric+')','比率'],mRows,3)}
  </div>`;
  h+=rsvMediaFeeHtml_(activeRows,mS,mE,selN);
  h+=`<div class="grid2" style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
    ${panel('コース別','予約件数・人数・構成比',['コース','件数','人数','構成比'],cRows)}
    ${panel('予約目的・キーワード','特別対応が必要な予約（前月比）',['キーワード','件数','前月比'],kRows)}
  </div>`;
  EXPORT.push({ title:'予約分析：時間帯別当日予約（'+metric+'）', headers:['時間帯','当日予約','全予約','当日比率'], rows:bRows });
  EXPORT.push({ title:'予約分析：当日予約×媒体（'+metric+'）', headers:['媒体','当日予約','全予約','比率'], rows:mRows });
  EXPORT.push({ title:'予約分析：コース別', headers:['コース','件数','人数','構成比'], rows:cRows });
  h+=rsvCancelAnalysisHtml_(rsv);
  return h;
}
// A-6 Phase2: 媒体別 集客手数料（推定 vs 実績。2026-08-31追加）。⚙媒体・手数料設定で登録した計算式から
// 推定手数料を出し、💾広告費DB（A-8で自動反映される実際の広告費）の実績と並べて表示する
// （参照モックの「実際の広告費・集客手数料と自動連携」注記どおり。乖離があれば料率設定の見直し材料になる）。
function rsvMediaFeeHtml_(activeRows,mS,mE,selN){
  const byMedia={};
  activeRows.forEach(r=>{
    const k=canonMedia(r.channelNorm||r.channelRaw)||'（不明）';
    const o=byMedia[k]=byMedia[k]||{cnt:0,ppl:0,sales:0,stores:new Set()};
    o.cnt++; o.ppl+=r.partySize; o.sales+=rsvEstRevenue_(r); o.stores.add(r.store);
  });
  const adInRange=(D.ad||[]).filter(a=>a.t>=mS&&a.t<=mE&&(!selN||normStore(a.store)===normStore(selN)));
  const keys=Object.keys(byMedia);
  if(!keys.length) return '';
  const rows=keys.sort((a,b)=>byMedia[b].cnt-byMedia[a].cnt).map(media=>{
    const o=byMedia[media];
    // 対象店舗が複数ある場合（全店表示）は店舗ごとに設定が違う可能性があるため、店舗別に計算して合算する
    let est=null;
    o.stores.forEach(st=>{
      const cfg=mediaFeeOf(media,st);
      if(!cfg) return;
      const storeRows=activeRows.filter(r=>r.store===st&&(canonMedia(r.channelNorm||r.channelRaw)||'（不明）')===media);
      const sSales=storeRows.reduce((s,r)=>s+rsvEstRevenue_(r),0), sPpl=storeRows.reduce((s,r)=>s+r.partySize,0), sCnt=storeRows.length;
      const e=mediaFeeEstimate(cfg,sSales,sPpl,sCnt);
      if(e!=null) est=(est||0)+e;
    });
    const actual=adInRange.filter(a=>canonMedia(a.media)===media).reduce((s,a)=>s+a.cost,0);
    return [media, cnt(o.cnt), cnt(o.ppl), yen(o.sales), est!=null?yen(est):'（未設定）', actual>0?yen(actual):'—'];
  });
  const hasAnyEst=rows.some(r=>r[4]!=='（未設定）');
  const covF=adCoverage_(new Set(selN?[selN]:scopeStores()),mS,mE);   // 広告費の登録不足（実績が少なく見える月）
  return `<div class="panel"><div class="panel-head"><div><h3>媒体別 集客手数料（推定 vs 実績）</h3>
    <div class="sub">${covF.any?'<b style="color:#8a6100">⚠ 広告費が未登録・一部のみの月を含むため、「実績広告費」は実際より少なく出ています（参考）</b><br>':''}推定＝⚙媒体・手数料設定の計算式／実績＝💾広告費DB（請求書から自動反映）${hasAnyEst?'':'／まだ手数料設定が登録されていません（「⚙ 媒体・手数料設定」から追加できます）'}</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>媒体</th><th>予約件数</th><th>予約人数</th><th>予約売上（推定）</th><th>推定手数料</th><th>実績広告費</th></tr></thead><tbody>
    ${rows.map(r=>`<tr>${r.map(c=>`<td>${esc(c)}</td>`).join('')}</tr>`).join('')}
    </tbody></table></div></div>`;
}
// A-6 Phase2: キャンセル分析パネル（2026-08-31追加）。ユーザー要望「キャンセルも取込んで分析したい・
// 予約帳/日報の表示では除く」（設計書§8.6）を受け、予約分析の末尾に専用パネルとして追加する
// （参照モック`docs/mockups/NStyle_統合ポータル_予約管理_UI_v3`v3.1のキャンセル分析セクション準拠）。
// rsvはその月・その店舗スコープの全予約（キャンセル含む。rsvAnalysisTopHtml_の引数と同じ）。
function rsvCancelAnalysisHtml_(rsv){
  const total=rsv.length;
  const cxlRows=rsv.filter(r=>r.isCancelled);
  const cxlPpl=cxlRows.reduce((s,r)=>s+r.partySize,0);
  const noShow=cxlRows.filter(r=>r.statusNorm==='cancelled_noshow');
  const pct=(x,z)=>z>0?(x/z*100).toFixed(1)+'%':'—';
  // 予約日（来店予定日）から何日前にキャンセルされたか。cancelAtが無い行（旧・手動取込分など）は
  // 分布に含めない（母数はleadRowsとして別カウントし、表側にも明記する）。
  const leadRows=cxlRows.map(r=>{
    if(!r.cancelAt) return null;
    const cAt=parseDateStr(r.cancelAt); if(!cAt) return null;
    return Math.max(0,Math.round((r.t-cAt)/86400000));
  }).filter(v=>v!=null);
  const avgLead=leadRows.length?(leadRows.reduce((s,v)=>s+v,0)/leadRows.length).toFixed(1):'—';
  const sameDayCxl=leadRows.filter(v=>v===0).length;
  const dayBeforeCxl=leadRows.filter(v=>v===1).length;
  const dayBeforePct=leadRows.length?Math.round(dayBeforeCxl/leadRows.length*100):0;
  let h=`<div class="note-box no-print">🚫 <b>キャンセル分析</b> — キャンセルは予約帳・日報の表示からは除外していますが、データは全部残してここで分析できます</div>`;
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">キャンセル</div><div class="vl">${cnt(cxlRows.length)}組 / ${cnt(cxlPpl)}名</div><div class="yy mut">今期累計</div></div>
    <div class="kpi" style="background:var(--warn-bg,#faf0ec)"><div class="lb">キャンセル率</div><div class="vl" style="color:var(--accent,#b5502f)">${pct(cxlRows.length,total)}</div><div class="yy mut">全予約に対する組数比</div></div>
    <div class="kpi"><div class="lb">無断キャンセル</div><div class="vl">${cnt(noShow.length)}組</div><div class="yy mut">率 ${pct(noShow.length,total)}・別掲</div></div>
    <div class="kpi"><div class="lb">来店予定日までの日数</div><div class="vl">平均 ${avgLead}日</div><div class="yy mut">前日キャンセル ${dayBeforePct}%（当日${cnt(sameDayCxl)}組含む）</div></div>
  </div>`;
  // 媒体別キャンセル率（店舗都合キャンセル=cancelled_storeは母数・分子とも除外して比較。「店都合キャンセルは
  // 除外して比較」というモックの注記どおり＝媒体側の予約の質を見る指標のため店都合分は混ぜない）
  const byMedia={};
  rsv.filter(r=>r.statusNorm!=='cancelled_store').forEach(r=>{
    const k=canonMedia(r.channelNorm||r.channelRaw)||'（不明）';
    const o=byMedia[k]=byMedia[k]||{cxl:0,total:0,noShow:0};
    o.total++;
    if(r.isCancelled){ o.cxl++; if(r.statusNorm==='cancelled_noshow') o.noShow++; }
  });
  const mediaRows=Object.keys(byMedia).sort((a,b)=>byMedia[b].total-byMedia[a].total).map(k=>{
    const o=byMedia[k]; return [k,cnt(o.cxl)+'組',cnt(o.total),pct(o.cxl,o.total),cnt(o.noShow)];
  });
  // キャンセルまでの日数分布
  const buckets=[['当日キャンセル',v=>v===0],['前日',v=>v===1],['2〜3日前',v=>v>=2&&v<=3],['4〜7日前',v=>v>=4&&v<=7],['8日以上前',v=>v>=8]];
  const distRows=buckets.map(([lb,f])=>{ const n=leadRows.filter(f).length; return [lb,cnt(n)+'組',pct(n,leadRows.length)]; });
  const panel2=(title,desc,headers,rows,hiIdx)=>`<div class="panel"><div class="panel-head"><div><h3>${esc(title)}</h3><div class="sub">${esc(desc)}</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr>${headers.map(hd=>`<th>${esc(hd)}</th>`).join('')}</tr></thead><tbody>
    ${rows.length?rows.map(r=>`<tr${hiIdx!=null&&Number(String(r[hiIdx]).replace('%',''))>=15?' class="hi"':''}>${r.map(c=>`<td>${esc(c)}</td>`).join('')}</tr>`).join(''):`<tr><td colspan="${headers.length}" class="mut">データなし</td></tr>`}
    </tbody></table></div></div>`;
  h+=`<div class="grid2" style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
    ${panel2('媒体別キャンセル率','どの媒体のキャンセルが多いか（店都合キャンセルは除外して比較）',['媒体','キャンセル','全予約','率','うち無断'],mediaRows,3)}
    ${panel2('キャンセルまでの日数分布','来店予定日から何日前にキャンセルされたか（cancel_at記録が無い'+cnt(cxlRows.length-leadRows.length)+'組は含まず）',['タイミング','組数','構成比'],distRows,2)}
  </div>`;
  EXPORT.push({ title:'予約分析：媒体別キャンセル率', headers:['媒体','キャンセル','全予約','率','うち無断'], rows:mediaRows });
  EXPORT.push({ title:'予約分析：キャンセルまでの日数分布', headers:['タイミング','組数','構成比'], rows:distRows });
  return h;
}
function rsvAnalysisHtml_(){
  const ref=D.refDate||new Date();
  const defMonth=ref.getFullYear()+'-'+String(ref.getMonth()+1).padStart(2,'0');
  const ym=(S.rsvMonth||defMonth).split('-'); const yy=+ym[0], mm=+ym[1]-1;
  const mS=new Date(yy,mm,1).getTime(), mE=new Date(yy,mm+1,0).getTime();
  const mLabel=yy+'年'+(mm+1)+'月';
  const selN=selStoreName();
  let h=`<div class="ctrl-bar no-print">${ymSelect('rsvMonth',yy,mm)}<span class="period-label">予約分析（${mLabel}${selN?' ／ '+esc(selN):''}）</span></div>`;
  const rsv=rsvAllRows_().filter(r=>r.t>=mS&&r.t<=mE&&(!selN||r.store===selN));
  if(!rsv.length){ h+=`<div class="panel no-print"><div class="panel-head"><div><h3>予約分析（${mLabel}：データなし）</h3></div></div></div>`; return h; }
  h+=rsvAnalysisTopHtml_(rsv,mS,mm,yy,selN);
  const wnames=['日','月','火','水','木','金','土'];
  const wd=Array.from({length:7},()=>({grp:0,ppl:0,net:0,same:0,samePpl:0,cxl:0}));
  // dateStr -> {grp,ppl,walkGrp,walkPpl,same,samePpl}（2026-08-28追加、2026-08-29に当日来店(ウォークイン)分を追加）
  // grp/ppl は「本当の予約」（ウォークイン・キャンセルを除く）。当日予約カードの分母と揃えるため。
  const daily={};
  let tGrp=0,tPpl=0,tNet=0,tSame=0,tSamePpl=0,tCxl=0,tWalk=0;
  const hist=new Array(24).fill(0); const sameWin={};
  rsv.forEach(r=>{
    const w=new Date(r.t).getDay(); const o=wd[w]; const cx=r.isCancelled;
    const walk=rsvIsWalkin_(r);
    o.grp++; tGrp++;
    if(cx){ o.cxl++; tCxl++; }
    if(/ネット|net/i.test(r.channelNorm||r.channelRaw)){ o.net++; tNet++; }
    if(walk) tWalk++;
    if(cx) return; // キャンセルは人数・日別集計（予約／ウォークインどちらにも）含めない
    o.ppl+=r.partySize; tPpl+=r.partySize;
    const d=daily[r.dateStr]=daily[r.dateStr]||{grp:0,ppl:0,walkGrp:0,walkPpl:0,same:0,samePpl:0};
    if(walk){ d.walkGrp++; d.walkPpl+=r.partySize; return; }
    d.grp++; d.ppl+=r.partySize;
    // 当日予約＝媒体（ネット・電話等）を問わず「作成日＝来店日」の予約（ウォークインを除く）。
    // 電話予約かどうかで絞り込む条件は入れていない（2026-08-29 ユーザー確認: 電話も当日予約として数える）
    const ct=r.createdAt?parseDateStr(r.createdAt):0;
    if(ct&&ct===r.t){
      o.same++; tSame++; o.samePpl+=r.partySize; tSamePpl+=r.partySize;
      d.same++; d.samePpl+=r.partySize;
      const mch=String(r.createdAt||'').match(/T(\d{1,2}):(\d{2})/);
      const chHH=mch?(+mch[1]+(+mch[2])/60):-1;
      if(chHH>=0&&chHH<24) hist[Math.floor(chHH)]++;
      const wk=r.channelNorm||r.channelRaw||'（不明）'; sameWin[wk]=(sameWin[wk]||0)+1;
    }
  });
  const pc=(x,z)=>z>0?(x/z*100).toFixed(0)+'%':'—';
  const maxGrp=Math.max.apply(null,wd.map(o=>o.grp).concat([1]));
  h+=`<div class="panel"><div class="panel-head"><div><h3>予約分析：曜日別（${mLabel}${selN?' ／ '+esc(selN):''}）</h3>
    <div class="sub">出典：BigQuery stg_reservation（I-1自動取込）全${cnt(rsv.length)}件 ／ 当日予約率 ${pc(tSame,Math.max(tGrp-tCxl-tWalk,0))}（ウォークイン・キャンセル除く）／ キャンセル率 ${pc(tCxl,tGrp)}</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>曜日</th><th>予約組数</th><th></th><th>人数</th><th>ネット予約</th><th>当日予約(組)</th><th>当日予約(人)</th><th>キャンセル</th><th>キャンセル率</th></tr></thead><tbody>`;
  const expW=[];
  [1,2,3,4,5,6,0].forEach(w=>{
    const o=wd[w];
    h+=`<tr><td>${wnames[w]}</td><td>${cnt(o.grp)}</td><td style="min-width:120px"><div style="background:#4c7d5c;height:10px;border-radius:3px;width:${Math.round(o.grp/maxGrp*100)}%"></div></td><td>${cnt(o.ppl)}</td><td>${cnt(o.net)}</td><td>${cnt(o.same)}</td><td>${cnt(o.samePpl)}</td><td>${cnt(o.cxl)}</td><td>${pc(o.cxl,o.grp)}</td></tr>`;
    expW.push([wnames[w],o.grp,o.ppl,o.net,o.same,o.samePpl,o.cxl,o.grp>0?(o.cxl/o.grp*100).toFixed(1)+'%':'']);
  });
  h+=`<tr class="total"><td>合計</td><td>${cnt(tGrp)}</td><td></td><td>${cnt(tPpl)}</td><td>${cnt(tNet)}</td><td>${cnt(tSame)}</td><td>${cnt(tSamePpl)}</td><td>${cnt(tCxl)}</td><td>${pc(tCxl,tGrp)}</td></tr></tbody></table></div></div>`;
  EXPORT.push({ title:'予約分析 曜日別（'+mLabel+'）', headers:['曜日','予約組数','人数','ネット予約','当日予約(組)','当日予約(人)','キャンセル','キャンセル率'], rows:expW });

  // 当日予約：日別（2026-08-28追加。曜日集計だけでは「特に多かった日」が分からないため。
  // 2026-08-29: 予約人数・当日来店（ウォークイン＝予約以外）の組数/人数/割合を追加。件数/人数は
  // 上の予約分析パネルと共通の切替（S.rsvAnalysisMetric）を使う（ユーザー要望「プルダウンで切替でもOK」）
  const dailyKeys=Object.keys(daily).sort();
  if(dailyKeys.length){
    const dMetric=S.rsvAnalysisMetric==='人数'?'人数':'件数';
    const dPick=(c,p)=>dMetric==='人数'?p:c;
    h+=`<div class="panel"><div class="panel-head"><div><h3>当日予約：日別（${mLabel}${selN?' ／ '+esc(selN):''}）</h3>
      <div class="sub">日ごとの予約・当日予約・当日来店（予約外＝ウォークイン）の${dMetric}。表示切替は上の「表示切替」プルダウンと共通／キャンセルは除く</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>日付</th><th>曜日</th><th>予約(${dMetric})</th><th>当日予約(${dMetric})</th><th>当日予約率</th><th>当日来店・予約外(${dMetric})</th><th>当日来店率</th></tr></thead><tbody>`;
    const expD=[];
    dailyKeys.forEach(ds=>{
      const d=daily[ds]; const dt=new Date(ds+'T00:00:00'); const wname=wnames[dt.getDay()];
      const mdLabel=(dt.getMonth()+1)+'/'+dt.getDate();
      const rsvV=dPick(d.grp,d.ppl), sameV=dPick(d.same,d.samePpl), walkV=dPick(d.walkGrp,d.walkPpl);
      const samePctTxt=pc(sameV,rsvV), walkPctTxt=pc(walkV,rsvV+walkV);
      h+=`<tr><td>${mdLabel}</td><td>${wname}</td><td>${cnt(rsvV)}</td><td>${cnt(sameV)}</td><td>${samePctTxt}</td><td>${cnt(walkV)}</td><td>${walkPctTxt}</td></tr>`;
      expD.push([ds,wname,rsvV,sameV,samePctTxt,walkV,walkPctTxt]);
    });
    h+=`</tbody></table></div></div>`;
    EXPORT.push({ title:'当日予約 日別（'+mLabel+'・'+dMetric+'）', headers:['日付','曜日','予約','当日予約','当日予約率','当日来店・予約外','当日来店率'], rows:expD });
  }
  const hmax=Math.max.apply(null,hist.concat([1])), hTot=hist.reduce((a,b)=>a+b,0);
  if(hTot>0){
    let lo=hist.findIndex(v=>v>0), hi2=23; while(hi2>0&&!hist[hi2])hi2--;
    lo=Math.min(lo,10); hi2=Math.max(hi2,21);
    const winTxt=Object.keys(sameWin).sort((a,b)=>sameWin[b]-sameWin[a]).map(k=>esc(k)+' '+sameWin[k]+'件').join('、');
    h+=`<div class="panel"><div class="panel-head"><div><h3>当日予約：申込時刻の分布（${mLabel}）</h3>
      <div class="sub">作成日＝来店日の予約 ${cnt(hTot)}件（ウォークイン・キャンセル除く）が何時に入ったか ／ 窓口内訳：${winTxt}</div></div></div>
    <div style="display:flex;align-items:flex-end;gap:4px;height:130px;padding:8px 4px 0">`;
    for(let hh=lo;hh<=hi2;hh++){
      h+=`<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:2px;height:100%"><div style="font-size:10px;color:#8a7f6f">${hist[hh]||''}</div><div style="width:70%;background:${hist[hh]===hmax?'#b23b2e':'#4c7d5c'};border-radius:3px 3px 0 0;height:${Math.max(hist[hh]/hmax*80,2)}px"></div><div style="font-size:10px;color:#8a7f6f">${hh}時</div></div>`;
    }
    h+=`</div><div class="note-box" style="margin-top:8px">当日予約のピークは <b>${hist.indexOf(hmax)}時台</b>。その少し前の時間帯に空席情報の更新・SNS投稿・掲載枠の見直しを行うと当日集客に効きやすくなります。</div></div>`;
    EXPORT.push({ title:'当日予約 申込時刻分布（'+mLabel+'）', headers:['時台','件数'], rows:hist.map((v,i)=>[i+'時',v]).filter(r=>r[1]>0) });
  }
  return h;
}

// W3②（2026-09-06・司令塔指示「PL・売上分析・入金画面の差し替え調査」）: kd_pl_monthly_summary（新）
// と旧GAS/BQ集計（旧）の突合パネル。本番表示（KPI・PLテーブル等）には一切使わず、マスター/本部にだけ
// 見せる検証専用（DASH_SUMMARY_PL_LIVE_=false固定）。
// 2026-09-18（ラウンド6 A-12）修正: 業務委託精算店舗の「原価・人件費が精算書側で計算されており
// 通常PL集計にまだ現れない」既知の差異を、店舗名の固定リスト（SEISAN_STORES_）ではなく
// kd_pl_monthly_summary.seisan_pending_total（D.plKd経由）で動的に判定するよう変更。対象店舗が
// 増減してもコード修正不要になる（旧SEISAN_STORES_の考え方は維持・置き換えただけ＝ロジック自体は
// 従来どおり「精算書反映待ちの差異は異常として扱わない」）。D.plKdが未取得の間はseisan判定なし
// （＝安全側で「⚠️要確認」寄りにフォールバック。表示自体は従来どおりD.plSummaryFast＝当月のみ）。
function plShadowCompareNote_(sc, mS, mE, ym){
  if(!isAdminRole() || !ym || !D.plSummaryFast || D.plSummaryFastYm!==ym) return '';
  const rows=sc.map(nm=>{
    const s1=new Set([nm]);
    const c1=stat(s1,mS,mE,null);
    const p1=plAgg(s1,nm,mS,mE,D.adPlExclude);
    const costOld=c1.cost+p1.catTotal.F, laborOld=c1.labor+p1.catTotal.L, salesOld=c1.sales;
    const hit=D.plSummaryFast.find(r=>storeNameById_(r.store_id)===nm);
    if(!hit) return null;
    const kdHit=D.plKd&&D.plKd.find(r=>r.store===nm&&r.ym===ym);
    return { nm, salesOld, salesNew:Number(hit.sales||0), costOld, costNew:Number(hit.cost_total||0), laborOld, laborNew:Number(hit.labor_total||0), seisan:!!(kdHit&&kdHit.pending>0), pendingAmt:kdHit?kdHit.pending:0, computedAt:hit.computed_at||'' };
  }).filter(Boolean);
  if(!rows.length) return '';
  // 2026-09-07修正（ユーザー報告「差異あり」の原因調査で判明）: kd_pl_monthly_summaryはkeiei-kd-refresh
  // （op:pl_monthly）が1日1回だけ更新するのに対し、旧側（stat()の元になるD.daily・GAS/BigQuery）は
  // 毎時更新されている（kd_sync_runsの実行履歴で確認済み：pl_monthlyは今日00:10 UTCの1回のみ、
  // dashboard_dailyは毎時0分に実行）。そのため新は「最終バッチ更新時点までの月累計」・旧は「今この瞬間
  // までの月累計」になり、当日の営業が進むほど新<旧の差が開くのが正常（バグではない）。この差を
  // 「⚠️差異あり」と表示していたのはミスリーディングだったため、最終更新時刻を明示し、
  // 新が旧を下回るだけの差は「更新待ち」、新が旧を上回る（バッチ更新の性質上ありえないはずの向き）
  // ときだけ「⚠️要確認」に変更した。
  const latestComputed=rows.reduce((m,r)=>r.computedAt&&(!m||r.computedAt>m)?r.computedAt:m,'');
  const freshTxt=latestComputed?new Date(latestComputed).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'不明';
  let h=`<div class="panel" style="border:1px dashed #999"><div class="panel-head"><div><h3>🔍 PL新旧突合（検証用・マスター/本部限定・本番表示には未使用）</h3><div class="sub">kd_pl_monthly_summary(新)は1日1回更新（最終更新: ${esc(freshTxt)}）。旧（毎時更新）より当日分が少なく出るのは正常な時間差です。業務委託精算店舗4店は精算書反映前のため原価/人件費0円が既知の状態</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>売上(旧/新)</th><th>原価(旧/新)</th><th>人件費(旧/新)</th><th>判定</th></tr></thead><tbody>`;
  rows.forEach(r=>{
    const diffSales=r.salesNew-r.salesOld, diffCost=r.costNew-r.costOld, diffLabor=r.laborNew-r.laborOld;
    let note,cls;
    if(r.seisan){ note='⚠️確定処理中（精算書反映待ち・'+yen(r.pendingAmt)+'）'; cls='mut'; }
    else if(diffSales<=0 && diffCost<=0 && diffLabor<=0){
      note=(diffSales===0&&diffCost===0&&diffLabor===0)?'一致':'更新待ち（バッチ未反映分・正常）';
      cls=note==='一致'?'pos':'mut';
    } else { note='⚠️要確認（新が旧を上回る項目あり）'; cls='neg'; }
    h+=`<tr><td>${shortStoreTd(r.nm)}</td><td>${yen(r.salesOld)} / ${yen(r.salesNew)}</td><td>${yen(r.costOld)} / ${yen(r.costNew)}</td><td>${yen(r.laborOld)} / ${yen(r.laborNew)}</td><td class="${cls}">${note}</td></tr>`;
  });
  h+=`</tbody></table></div></div>`;
  return h;
}
// 2026-09-07（ユーザー要望）: 「年間PL」表示のとき、Money Forward会計の月次推移表と同じ見た目
// （項目×12ヶ月＋合計のマトリクス、勘定科目ごとに補助科目を開閉）に合わせる。上部KPIカードは変更
// しない（ユーザー指示どおり現状維持）。既存の単月/期間指定PL表は無改修（P==='year'のときだけ
// こちらを使う）。既存のplExpAll/S.plExpandedItems（開閉状態）・togglePlSub等の仕組みはそのまま
// 流用し、新しいUIパーツ（開閉ボタン等）は増やさない。
// 【正直な簡略化】MF側にある「営業外収益（受取利息・雑収入）」「営業外費用（支払利息・雑損失）」
// 「経常利益」「特別損益」は、tori-dashboard側に対応するデータ源（受取利息・雑収入・雑損失等）が
// 無いため今回は含めていない。営業利益より下は、もともとの「簡易キャッシュフロー」パネルと同じ
// 計算式（営業利益－法人税等＝当期純利益、＋減価償却費＝税引後CF、－銀行返済元金＝営業CF）を月次で
// 展開する（2026-09-07追加・ユーザー指示）。なお独立した「簡易キャッシュフロー」パネル自体は、この
// PLの年間・単月/期間指定どちらの表にも同じ内容が統合されたため、同日中にユーザー指示で廃止した
// （下記の入力漏れアラート追加コメント群のさらに下、viewPL()内の対応箇所を参照）。

// 2026-09-07追加（ユーザー要望「明らかに毎月入っている費用が漏れていたらアラートを出してほしい」）:
// F/L/A/R/O全カテゴリ横断で、直近2ヶ月連続で計上されていた費目が対象月に¥0（未計上）ならアラート対象に
// する。判定は単純な「2ヶ月連続実績→3ヶ月目0円」のルールのみ（AIによる推測はしない・誤検知を減らすため
// 「毎月」ではなく直近2回の実績を根拠にする＝季節性の費目・稀な単発費目を誤検知しにくい設計）。
// prevPrevEx/prevEx/curExはいずれもplAgg()の戻り値（byCatを持つオブジェクト）。
function plDetectMissingItems_(prevPrevEx, prevEx, curEx){
  const alerts=[];
  ['F','L','A','R','O'].forEach(cat=>{
    const keys=new Set([...Object.keys(prevPrevEx.byCat[cat]||{}),...Object.keys(prevEx.byCat[cat]||{})]);
    keys.forEach(item=>{
      if(item==='媒体販促費（自動）') return;   // 2026-09-07: PL側で意図的に除外できる項目なので誤検知させない
      const v2=(prevPrevEx.byCat[cat]||{})[item]||0, v1=(prevEx.byCat[cat]||{})[item]||0, v0=(curEx.byCat[cat]||{})[item]||0;
      if(v2>0 && v1>0 && v0===0) alerts.push({ cat, item });
    });
  });
  return alerts;
}
const PL_CAT_LABEL_={F:'原価',L:'人件費',A:'広告宣伝費',R:'家賃',O:'その他経費'};
function plMissingAlertHtml_(alerts, note){
  if(!alerts.length) return '';
  return `<div class="panel" style="border:1px solid #b5502f;background:#faf0ec">
    <div class="panel-head"><div><h3>⚠️ PL入力漏れの可能性</h3><div class="sub">${esc(note)}（一時的に支払いが無かった等の可能性もあるため、実際に漏れていないかご確認ください）</div></div></div>
    <ul style="margin:0;padding-left:20px;font-size:12.5px;line-height:2">
    ${alerts.map(a=>`<li>${a.monthLabel?esc(a.monthLabel)+'：':''}<b>${esc(a.item)}</b>（${PL_CAT_LABEL_[a.cat]}）が直近2ヶ月は計上されていましたが¥0です</li>`).join('')}
    </ul></div>`;
}
// 媒体販促費（自動）をPL表示だけから除外する設定のUI（2026-09-07追加）。店舗を1つ選んで
// 月次表示しているときだけ出す（複数店舗合算・全店合算では「どの店舗の設定か」が曖昧になるため）。
// promoExists: この店舗×月にそもそも「媒体販促費（自動）」の行があるか（除外中でもDB_PL上の行自体は
// 残るためD.plを直接見て判定する＝除外していても表示され続ける）。この項目を使っていない店舗・月では
// 出す意味が無いので、行が無ければ何も表示しない。
// 2026-09-14追加（ユーザー要望）: 従来は「媒体販促費（自動）」（PL側トリガーの見込み額）だけが対象
// だったが、「広告宣伝費計（A）＝DB_広告(広告管理タブ)の自動連携＋DB_PLのA区分」も、広告費の請求書を
// 会計入力→PL反映すると二重計上になる（DB_広告の見込み額 と 請求書の実額 が両方合算されてしまう）との
// 指摘を受け、同じ除外フラグ（DB_広告除外設定・D.adPlExclude）でDB_広告側（adAgg()）も除外できるように
// 拡張した（adAgg()側の対応はapp.js内のadAgg呼び出し4箇所参照）。adExists=この店舗×月にDB_広告データが
// あるか（無条件ではなく除外前の生の値で判定。呼び出し側で算出）。
function adExcludeToggleHtml_(store, ym, promoExists, adExists){
  if(!store||!ym||!canUse('plInput')||(!promoExists&&!adExists)) return '';
  const excluded=D.adPlExclude&&D.adPlExclude.has(store+'|'+ym);
  const targets=[promoExists?'媒体販促費（自動）':null, adExists?'広告費（DB_広告・自動連携／広告宣伝費計Aの内訳）':null].filter(Boolean).join('・');
  if(excluded){
    return `<div class="note-box no-print" style="border-color:#4c7d5c;background:#eef6ef">
      ✅ ${esc(ym)}分「${esc(store)}」は${esc(targets)}をPLから除外しています（実際の金額を請求書のPL反映または手入力で計上中。ホームの経営ダッシュボード側の表示には影響しません）。
      <button class="icon-btn" style="margin-left:8px" onclick="App.toggleAdExclude('${esc(store)}','${esc(ym)}',false)">↩ 除外を解除</button></div>`;
  }
  return `<div class="mut no-print" style="font-size:11.5px;margin:2px 0 8px">
    <b>${esc(targets)}</b>（自動計算・自動連携の見込み額）を、広告費の請求書をPL反映した金額や
    実際の販売促進費（✎経費入力で入力）に差し替えたいときは
    <button class="icon-btn" style="font-size:11px" onclick="App.toggleAdExclude('${esc(store)}','${esc(ym)}',true)">🔒 ${esc(targets)}をPLから除外</button>
    してください（ホームの経営ダッシュボード側の表示は今まで通りです）。</div>`;
}
function plMonthlyMatrixHtml_(scopeSet, plAggFlag, sc, selN, multiActive, multiStores, scopeLabel){
  const yy=+(S.plYear||new Date().getFullYear());
  const monthly=[];
  for(let i=0;i<12;i++){
    const mS_=dayMs(new Date(yy,i,1)), mE_=dayMs(new Date(yy,i+1,0));
    const cur=stat(scopeSet,mS_,mE_,null);
    const adCur=adAgg(scopeSet,mS_,mE_,D.adPlExclude).ad;
    const exCur=plAgg(scopeSet,plAggFlag,mS_,mE_,D.adPlExclude);
    const costT=cur.cost+exCur.catTotal.F, laborT=cur.labor+exCur.catTotal.L, adT=adCur+exCur.catTotal.A;
    const gross=cur.sales-costT;
    const sga=laborT+adT+exCur.catTotal.R+exCur.catTotal.O;
    const op=cur.sales-costT-sga;
    // 簡易キャッシュフロー欄（既存・現状維持）と同じ式: 営業利益－法人税等(D.taxRate。黒字の月のみ課税)
    // ＝当期純利益、＋減価償却費（DB_PLのO区分「減価償却費」）＝税引後CF、－銀行返済元金＝営業CF
    const dep=exCur.byCat.O['減価償却費']||0;
    const principal=loanPrincipalAgg(scopeSet,plAggFlag,mS_,mE_).total;
    const tax=op>0?op*D.taxRate:0;
    const netIncome=op-tax;
    const afterTaxCf=netIncome+dep;
    const opCf=afterTaxCf-principal;
    monthly.push({ cur, adCur, exCur, costT, laborT, adT, gross, sga, op, dep, principal, tax, netIncome, afterTaxCf, opCf });
  }
  // 入力漏れアラート（2026-09-07追加）: 直近2ヶ月連続で計上されていた費目が対象月に¥0なら検出。
  // まだ到来していない未来月（表示年が今年の場合、今月より先の月）は判定対象から除外する。
  const nowD_=new Date();
  const lastElapsedIdx_=(yy===nowD_.getFullYear())?nowD_.getMonth():11;
  const missingAlerts_=[];
  for(let i=2;i<=lastElapsedIdx_;i++){
    plDetectMissingItems_(monthly[i-2].exCur, monthly[i-1].exCur, monthly[i].exCur)
      .forEach(a=>missingAlerts_.push({ ...a, monthLabel:(i+1)+'月' }));
  }
  const plExpAll=!!S.plExpandAll;
  const plExpSet=new Set(S.plExpandedItems||[]);
  let plAnyHasSub=false;
  const rows=[];   // {name, indent(0/1/2), bold, line, profit, hasSub, subKey, isOpen, vals:number[12]}
  const catHasManual=(cat)=>monthly.some(mo=>Object.keys(mo.exCur.byCat[cat]).length>0);
  const pushCatItems=(cat)=>{
    const keys=new Set();
    monthly.forEach(mo=>Object.keys(mo.exCur.byCat[cat]).forEach(k=>keys.add(k)));
    [...keys].sort((a2,b2)=>{
      const sa=monthly.reduce((s2,mo)=>s2+(mo.exCur.byCat[cat][a2]||0),0);
      const sb=monthly.reduce((s2,mo)=>s2+(mo.exCur.byCat[cat][b2]||0),0);
      return sb-sa;
    }).forEach(it=>{
      const subKeysAll=new Set();
      monthly.forEach(mo=>Object.keys(mo.exCur.bySub[cat][it]||{}).forEach(k=>{ if(k) subKeysAll.add(k); }));
      const hasSub=subKeysAll.size>0;
      if(hasSub) plAnyHasSub=true;
      const subKey=cat+'|'+it;
      const isOpen=hasSub&&(plExpAll||plExpSet.has(subKey));
      rows.push({ name:it, indent:1, hasSub, subKey, isOpen, vals:monthly.map(mo=>mo.exCur.byCat[cat][it]||0) });
      if(isOpen){
        [...subKeysAll].sort((a2,b2)=>{
          const sa=monthly.reduce((s2,mo)=>s2+((mo.exCur.bySub[cat][it]||{})[a2]||0),0);
          const sb=monthly.reduce((s2,mo)=>s2+((mo.exCur.bySub[cat][it]||{})[b2]||0),0);
          return sb-sa;
        }).forEach(sn=>{
          rows.push({ name:sn, indent:2, vals:monthly.map(mo=>((mo.exCur.bySub[cat][it]||{})[sn])||0) });
        });
      }
    });
  };
  rows.push({ name:'売上高', bold:true, vals:monthly.map(mo=>mo.cur.sales) });
  { const key='CAT:F', open=plExpAll||plExpSet.has(key); plAnyHasSub=true;
    rows.push({ name:'売上原価計（F）', bold:true, hasSub:true, subKey:key, isOpen:open, vals:monthly.map(mo=>mo.costT) });
    if(open){ rows.push({ name:'仕入（自動連携）', indent:1, vals:monthly.map(mo=>mo.cur.cost) }); pushCatItems('F'); } }
  rows.push({ name:'売上総利益（粗利）', bold:true, line:true, vals:monthly.map(mo=>mo.gross) });
  { const key='CAT:L', open=plExpAll||plExpSet.has(key); plAnyHasSub=true;
    rows.push({ name:'人件費計（L）', bold:true, hasSub:true, subKey:key, isOpen:open, vals:monthly.map(mo=>mo.laborT) });
    if(open){
      if(D.hasLaborSplit){
        rows.push({ name:'人件費（社員給与・賞与）', indent:1, vals:monthly.map(mo=>mo.cur.empBase) });
        rows.push({ name:'法定福利費（自動連携）', indent:1, vals:monthly.map(mo=>mo.cur.welfare) });
        rows.push({ name:'通勤手当（自動連携）', indent:1, vals:monthly.map(mo=>mo.cur.commute) });
      } else {
        rows.push({ name:'人件費（社員・自動連携）', indent:1, vals:monthly.map(mo=>mo.cur.emp) });
      }
      rows.push({ name:'人件費（アルバイト・自動連携）', indent:1, vals:monthly.map(mo=>mo.cur.pa) });
      pushCatItems('L');
    } }
  { const key='CAT:A', open=plExpAll||plExpSet.has(key); plAnyHasSub=true;
    rows.push({ name:'広告宣伝費計（A）', bold:true, hasSub:true, subKey:key, isOpen:open, vals:monthly.map(mo=>mo.adT) });
    if(open){ rows.push({ name:'広告費（自動連携）', indent:1, vals:monthly.map(mo=>mo.adCur) }); pushCatItems('A'); } }
  { const key='CAT:R', hasDetail=catHasManual('R'), open=hasDetail&&(plExpAll||plExpSet.has(key));
    if(hasDetail) plAnyHasSub=true;
    rows.push({ name:'家賃計（R）', bold:true, hasSub:hasDetail, subKey:key, isOpen:open, vals:monthly.map(mo=>mo.exCur.catTotal.R) });
    if(open) pushCatItems('R'); }
  { const key='CAT:O', hasDetail=catHasManual('O'), open=hasDetail&&(plExpAll||plExpSet.has(key));
    if(hasDetail) plAnyHasSub=true;
    rows.push({ name:'その他経費計（O）', bold:true, hasSub:hasDetail, subKey:key, isOpen:open, vals:monthly.map(mo=>mo.exCur.catTotal.O) });
    if(open) pushCatItems('O'); }
  rows.push({ name:'販管費計（L＋A＋R＋O）', bold:true, line:true, vals:monthly.map(mo=>mo.sga) });
  rows.push({ name:'営業利益', bold:true, line:true, profit:true, vals:monthly.map(mo=>mo.op) });
  // ラベル側に＋／－の意味を持たせ、値自体は簡易キャッシュフロー欄と同じく常に正の実額で表示する
  // （マトリクス内の他の経費行と表記を揃えるため。符号はrows.push側のvalsではなくラベルで表現）。
  rows.push({ name:'－ 法人税等（'+(D.taxRate*100).toFixed(1)+'%）', vals:monthly.map(mo=>mo.tax) });
  rows.push({ name:'当期純利益', bold:true, line:true, profit:true, vals:monthly.map(mo=>mo.netIncome) });
  rows.push({ name:'＋ 減価償却費', vals:monthly.map(mo=>mo.dep) });
  rows.push({ name:'税引後CF', bold:true, line:true, profit:true, vals:monthly.map(mo=>mo.afterTaxCf) });
  rows.push({ name:'－ 銀行返済元金', vals:monthly.map(mo=>mo.principal) });
  rows.push({ name:'営業CF', bold:true, line:true, profit:true, vals:monthly.map(mo=>mo.opCf) });

  let h=plMissingAlertHtml_(missingAlerts_, '直近2ヶ月連続で計上のあった費目が、その月は¥0になっています');
  h+=`<div class="panel"><div class="panel-head"><div><h3>年間PL（${yy}年・月次推移／${esc(scopeLabel)}）</h3>
    <div class="sub">売上・原価・人件費＝分析_日別店舗 ／ 広告費＝DB_広告 ／ その他経費＝DB_PL（自動連携）／ Money Forward会計の月次推移表と同じ形式（営業外収益・費用・経常利益は未対応。営業利益より下は法人税等(${(D.taxRate*100).toFixed(1)}%)を引いた当期純利益・営業CFまで表示）${isAdminRole()?` ・<a href="javascript:void(0)" onclick="App.editPlTaxRate()">税率を変更</a>`:''}${plAggFlag?'（減価償却費・銀行返済元金は全社共通ぶんを含まず、この店舗の分のみ）':''}</div></div>
    ${plAnyHasSub?`<div class="no-print"><button class="icon-btn" style="font-size:11px" onclick="App.plExpandAllSub()">▼ すべて展開</button> <button class="icon-btn" style="font-size:11px" onclick="App.plCollapseAllSub()">▶ すべて折りたたむ</button></div>`:''}</div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th style="position:sticky;left:0;background:var(--bg,#fff)">項目</th>${monthly.map((_,i)=>`<th>${i+1}月</th>`).join('')}<th>合計</th></tr></thead><tbody>`;
  const expP=[];
  rows.forEach(r2=>{
    const v=(n)=>n===0?'—':(n<0?'▲'+yen(-n).slice(1):yen(n));
    const total=r2.vals.reduce((s2,x)=>s2+x,0);
    const color=r2.profit?(total>=0?'color:#4c7d5c;font-weight:700':'color:#b5502f;font-weight:700'):'';
    const pad=r2.indent===2?'padding-left:40px;':(r2.indent===1?'padding-left:24px;':'');
    const toggle=r2.hasSub?`<span class="no-print" style="cursor:pointer;display:inline-block;width:14px" onclick="App.togglePlSub('${esc(r2.subKey)}')">${r2.isOpen?'▼':'▶'}</span>`:'';
    h+=`<tr class="${r2.line?'total':''}"><td style="position:sticky;left:0;background:var(--bg,#fff);${pad}${r2.bold?'font-weight:700':''}">${toggle}${esc(r2.name)}</td>`
      +r2.vals.map(x=>`<td${x<0?' class="neg"':''}>${v(x)}</td>`).join('')
      +`<td style="${color}${r2.bold?';font-weight:700':''}">${v(total)}</td></tr>`;
    expP.push([r2.name,...r2.vals.map(x=>Math.round(x)),Math.round(total)]);
  });
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:'年間PL（'+yy+'年・月次推移／'+scopeLabel+'）', headers:['項目',...monthly.map((_,i)=>(i+1)+'月'),'合計'], rows:expP });
  return h;
}
/* ---------------- 選択店舗ごとのPL（複数店舗の個別選択時。2026-09-23追加） ----------------
 * 既存の「店舗別損益比較」（1店舗1行の比較表）とは別物。合算PLの下に、選んだ店舗それぞれの
 * PL（売上高〜営業CFの主要行を当期／前期／前年同期で）を1店舗ずつ縦に並べて表示する
 * （ユーザー要望「合算PLの下に、選んだ店舗のPLが1店舗ずつ出てくる感じにしたい」への対応）。
 * 勘定科目・補助科目の内訳（▶展開）までは持たない（内訳が必要な店舗は上部の単一店舗選択に
 * 切り替えて確認する）。既定は全店展開表示・パネル見出しクリックで個別に折りたためる。 */
function plStorePanelsHtml_(stores, mS,mE,pS,pE,yS,yE, prevName, showYoY, mLabel){
  const collapsed=new Set(S.plStorePanelsCollapsed||[]);
  const yoyBase=(r2)=>showYoY?r2.l:r2.p;
  const cmp=(c,base)=>{ if(!(Math.abs(base)>0)) return {t:'—',cls:'mut'}; const d2=(c-base)/Math.abs(base)*100; return {t:(d2>=0?'+':'▲')+Math.abs(d2).toFixed(1)+'%', cls:d2>=0?'up':'dn'}; };
  const v=(n)=>n===0?'—':(n<0?'▲'+yen(-n).slice(1):yen(n));
  let h=`<div class="panel-head no-print" style="margin:14px 0 4px">
    <h3 style="font-size:13px;color:var(--mut)">🏪 店舗ごとのPL（選択中の${stores.length}店舗）</h3>
    <button class="icon-btn" style="font-size:11px" onclick="App.plStorePanelsAll(true)">▼ すべて開く</button>
    <button class="icon-btn" style="font-size:11px" onclick="App.plStorePanelsAll(false)">▶ すべて折りたたむ</button></div>`;
  stores.forEach(nm=>{
    const s1=new Set([nm]);
    const cur=stat(s1,mS,mE,null), prv=stat(s1,pS,pE,null), lyr=stat(s1,yS,yE,null);
    const adCur=adAgg(s1,mS,mE,D.adPlExclude).ad, adPrv=adAgg(s1,pS,pE,D.adPlExclude).ad, adLyr=adAgg(s1,yS,yE,D.adPlExclude).ad;
    const exCur=plAgg(s1,true,mS,mE,D.adPlExclude), exPrv=plAgg(s1,true,pS,pE,D.adPlExclude), exLyr=plAgg(s1,true,yS,yE,D.adPlExclude);
    const dv=(a,b)=>{ const s2=segSplit(s1,a,b,null); return s2.hasV?s2.vn:0; };
    const dvC=dv(mS,mE), dvP=dv(pS,pE), dvL=dv(yS,yE);
    const salesC=cur.sales+dvC, salesP=prv.sales+dvP, salesL=lyr.sales+dvL;
    const costT=cur.cost+exCur.catTotal.F, costP=prv.cost+exPrv.catTotal.F, costL=lyr.cost+exLyr.catTotal.F;
    const laborT=cur.labor+exCur.catTotal.L, laborP=prv.labor+exPrv.catTotal.L, laborL=lyr.labor+exLyr.catTotal.L;
    const adT=adCur+exCur.catTotal.A, adP=adPrv+exPrv.catTotal.A, adL=adLyr+exLyr.catTotal.A;
    const rentC=exCur.catTotal.R, rentP=exPrv.catTotal.R, rentL=exLyr.catTotal.R;
    const othC=exCur.catTotal.O, othP=exPrv.catTotal.O, othL=exLyr.catTotal.O;
    const gross=salesC-costT, grossP=salesP-costP, grossL=salesL-costL;
    const sga=laborT+adT+rentC+othC, sgaP=laborP+adP+rentP+othP, sgaL=laborL+adL+rentL+othL;
    const op=salesC-costT-sga, opPrv=salesP-costP-sgaP, opLyr=salesL-costL-sgaL;
    const pct=(n)=>salesC>0?(n/salesC*100).toFixed(1)+'%':'—';
    const depCur=exCur.byCat.O['減価償却費']||0, depPrv=exPrv.byCat.O['減価償却費']||0, depLyr=exLyr.byCat.O['減価償却費']||0;
    const principalCur=loanPrincipalAgg(s1,true,mS,mE).total, principalPrv=loanPrincipalAgg(s1,true,pS,pE).total, principalLyr=loanPrincipalAgg(s1,true,yS,yE).total;
    const taxCur=op>0?op*D.taxRate:0, taxPrv=opPrv>0?opPrv*D.taxRate:0, taxLyr=opLyr>0?opLyr*D.taxRate:0;
    const netCur=op-taxCur, netPrv=opPrv-taxPrv, netLyr=opLyr-taxLyr;
    const afterTaxCur=netCur+depCur, afterTaxPrv=netPrv+depPrv, afterTaxLyr=netLyr+depLyr;
    const opCfCur=afterTaxCur-principalCur, opCfPrv=afterTaxPrv-principalPrv, opCfLyr=afterTaxLyr-principalLyr;

    const rows=[
      { name:'売上高', bold:true, c:salesC, p:salesP, l:salesL },
      { name:'売上原価計（F）', bold:true, c:costT, p:costP, l:costL },
      { name:'売上総利益（粗利）', bold:true, line:true, c:gross, p:grossP, l:grossL },
      { name:'人件費計（L）', bold:true, c:laborT, p:laborP, l:laborL },
      { name:'広告宣伝費計（A）', bold:true, c:adT, p:adP, l:adL }
    ];
    if(rentC||rentP||rentL) rows.push({ name:'家賃計（R）', bold:true, c:rentC, p:rentP, l:rentL });
    if(othC||othP||othL) rows.push({ name:'その他経費計（O）', bold:true, c:othC, p:othP, l:othL });
    rows.push({ name:'販管費計（L＋A＋R＋O）', bold:true, line:true, c:sga, p:sgaP, l:sgaL });
    rows.push({ name:'営業利益', bold:true, line:true, profit:true, c:op, p:opPrv, l:opLyr });
    rows.push({ name:'－ 法人税等（'+(D.taxRate*100).toFixed(1)+'%）', c:taxCur, p:taxPrv, l:taxLyr });
    rows.push({ name:'当期純利益', bold:true, line:true, profit:true, c:netCur, p:netPrv, l:netLyr });
    rows.push({ name:'＋ 減価償却費', c:depCur, p:depPrv, l:depLyr });
    rows.push({ name:'税引後CF', bold:true, line:true, profit:true, c:afterTaxCur, p:afterTaxPrv, l:afterTaxLyr });
    rows.push({ name:'－ 銀行返済元金', c:principalCur, p:principalPrv, l:principalLyr });
    rows.push({ name:'営業CF', bold:true, line:true, profit:true, c:opCfCur, p:opCfPrv, l:opCfLyr });

    const isOpen=!collapsed.has(nm);
    const expRows=[];
    let body=`<div class="scroll-x"><table class="tbl"><thead><tr><th>項目</th><th>当期</th><th>売上比</th><th>${esc(prevName)}</th>${showYoY?'<th>前年同期</th>':''}<th>前年比</th></tr></thead><tbody>`;
    rows.forEach(r2=>{
      const yc=cmp(r2.c,yoyBase(r2));
      const color=r2.profit?(r2.c>=0?'color:#4c7d5c;font-weight:700':'color:#b5502f;font-weight:700'):'';
      body+=`<tr class="${r2.line?'total':''}"><td style="${r2.bold?'font-weight:700':''}">${esc(r2.name)}</td>
        <td style="${color}">${v(r2.c)}</td><td class="mut">${pct(Math.abs(r2.c))}</td>
        <td class="mut">${v(r2.p)}</td>${showYoY?`<td class="mut">${v(r2.l)}</td>`:''}
        <td class="${yc.cls==='up'?'pos':yc.cls==='dn'?'neg':'mut'}">${yc.t}</td></tr>`;
      expRows.push(showYoY?[r2.name,Math.round(r2.c),pct(Math.abs(r2.c)),Math.round(r2.p),Math.round(r2.l)]
                          :[r2.name,Math.round(r2.c),pct(Math.abs(r2.c)),Math.round(r2.p)]);
    });
    body+=`</tbody></table></div>`;
    const orate=salesC>0?(op/salesC*100).toFixed(1)+'%':'—';
    h+=`<div class="panel"><div class="panel-head" onclick="App.togglePlStorePanel('${esc(nm)}')" style="cursor:pointer">
      <div><h3>${shortStoreTd(nm)}のPL（${esc(mLabel)}）</h3><div class="sub">営業利益 ${v(op)}（${orate}）</div></div>
      <span class="no-print" style="font-size:14px">${isOpen?'▼':'▶'}</span></div>
      ${isOpen?body:''}
    </div>`;
    EXPORT.push({ title:'PL_'+nm+'（'+mLabel+'）', headers:showYoY?['項目','当期','売上比',prevName,'前年同期']:['項目','当期','売上比',prevName], rows:expRows });
  });
  return h;
}
/* ---- 申請の編集・削除（申請履歴から・2026-10-05）----
 * スポット人件費の申請(承認待ち/承認済み)・仕入れ移動の現場申請(承認待ち)を編集、削除できる。
 * 承認済みのスポット人件費は、記録済みのスプレッドシートの行(entry_id)もGASで一緒に直す・消す。 */
function reqEditModal(){
  const m=S.modal, f=m.f||{}, isSpot=m.kind==='spot';
  const staffOpts=Array.isArray(D.staffDir)&&D.staffDir.length?`<div style="grid-column:1/-1"><label>申請者（名前を入力して候補から選択）</label><input list="re-staff-list" id="re-requester" value="${esc(f.requesterName||'')}" oninput="App.reqEditField('requesterName',this.value)" autocomplete="off"><datalist id="re-staff-list">${D.staffDir.map(u=>`<option value="${esc(u.name)}"></option>`).join('')}</datalist></div>`:'';
  const stores=allStores();
  let body='';
  if(isSpot){
    body=`<div class="form-grid">
      <div><label>店舗</label><select oninput="App.reqEditField('store',this.value)">${[...new Set([f.store].concat(stores))].filter(Boolean).map(x=>`<option ${f.store===x?'selected':''}>${esc(x)}</option>`).join('')}</select></div>
      <div><label>勤務日</label><input type="date" value="${esc(f.date||'')}" oninput="App.reqEditField('date',this.value)"></div>
      <div><label>区分</label><select oninput="App.reqEditField('kind',this.value)"><option ${f.kind==='タイミー'?'selected':''}>タイミー</option><option ${f.kind==='その他'?'selected':''}>その他</option></select></div>
      <div><label>金額（円）</label><input type="number" style="text-align:right" value="${esc(f.amount||'')}" oninput="App.reqEditField('amount',this.value)"></div>
      <div><label>人数（任意）</label><input type="number" value="${esc(f.headcount||'')}" oninput="App.reqEditField('headcount',this.value)"></div>
      ${staffOpts}<div style="grid-column:1/-1"><label>メモ（任意）</label><input value="${esc(f.note||'')}" oninput="App.reqEditField('note',this.value)"></div></div>`;
  } else {
    const items=m.itemMaster||[];
    const rows=(f.rows&&f.rows.length?f.rows:[{name:'',qty:''}]);
    body=`<div class="form-grid">
      <div><label>移動日</label><input type="date" value="${esc(f.date||'')}" oninput="App.reqEditField('date',this.value)"></div>
      <div><label>移動元店舗</label><select oninput="App.reqEditField('from',this.value)">${[...new Set([f.from].concat(ctStoreList_(stores)))].filter(Boolean).map(x=>`<option ${f.from===x?'selected':''}>${esc(x)}</option>`).join('')}</select></div>
      <div><label>移動先店舗</label><select oninput="App.reqEditField('to',this.value)">${[...new Set([f.to].concat(ctStoreList_(stores)))].filter(Boolean).map(x=>`<option ${f.to===x?'selected':''}>${esc(x)}</option>`).join('')}</select></div>
      ${staffOpts}</div>
      <div style="margin-top:10px"><label style="font-size:12px;color:#8c8375">商品（金額は品目マスタの単価×数量で自動計算されます）</label>
        ${rows.map((r,i)=>`<div style="display:flex;gap:6px;align-items:center;margin-top:6px"><select style="flex:1" oninput="App.reqEditRow(${i},'name',this.value)"><option value="">商品を選ぶ</option>${items.map(it=>`<option ${r.name===it.name?'selected':''}>${esc(it.name)}</option>`).join('')}</select>
          <input type="number" min="1" style="width:80px;text-align:right" placeholder="数量" value="${esc(r.qty||'')}" oninput="App.reqEditRow(${i},'qty',this.value)"><button class="icon-btn" style="padding:2px 8px" onclick="App.reqEditRowDel(${i})">🗑</button></div>`).join('')}
        <button class="icon-btn" style="margin-top:6px" onclick="App.reqEditRowAdd()">＋ 商品を追加</button></div>
      <div style="margin-top:10px"><label style="font-size:12px;color:#8c8375">メモ（任意）</label><input style="width:100%" value="${esc(f.note||'')}" oninput="App.reqEditField('note',this.value)"></div>`;
  }
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:600px">
    <h3>✎ ${isSpot?'スポット人件費':'仕入れ移動'}の申請を編集</h3>
    <div class="sub">状態: ${esc(REQLOG_STATUS_[m.status]||m.status)}${isSpot&&m.status==='approved'?'（承認済み：スポット人件費に記録済みの行も一緒に修正します）':''}</div>
    ${m.loading?`<div class="empty">読み込み中…</div>`:body}
    <div id="re-msg" style="font-size:12px;color:#b5502f;margin:8px 0">${esc(m.msg||'')}</div>
    <div class="modal-btns"><button class="icon-btn primary" onclick="App.reqEditSave()" ${m.loading?'disabled':''}>保存</button><button class="icon-btn" onclick="App.closeModal()">キャンセル</button></div>
  </div></div>`;
}
/* ---- 申請フォームURL（2026-10-05・社長/本部のみ）----
 * 申請フォームのURLを1か所にまとめる（仕入れ移動と経費はログインが必要・2026-12-01）（何のURLか・誰が使うか・送信後どうなるか付き）。
 * URLの合言葉はSupabase RPCで取得/再発行（再発行すると古いURLは即無効）。 */
const KINTAI_FORM_URL_='https://mirai-oss.github.io/ns-portal/kintai.html';   // 勤怠の追加・修正申請フォーム（ポータルのログインが必要・合言葉なし）
const REQFORMS_=[
  { key:'retire', ico:'🚪', name:'退職申請', who:'店長・チーム長（現場の責任者）', what:'退職する従業員と退職日を申請します。', after:'本部が承認すると退職日が登録され、退職日の翌日にログインと打刻が止まります（承認・却下は「アカウント管理」の退職申請一覧）。',
    get:'hr_get_retire_form_token', rotate:'hr_rotate_retire_form_token', url:t=>'https://mirai-oss.github.io/nippo/retire-form.html?k='+t },
  { key:'transfer', ico:'🔀', name:'仕入れ移動', who:'管理システムに登録している人（店舗間で商品を融通した人）', what:'移動元・移動先の店舗と、移動した商品（複数可）を申請します。ポータルのログインが必要で、申請者にはログインした人の名前が入ります。', after:'承認チャンネル（Slack）に届きます。第一承認 → 最終承認の担当者が、Slack か「仕入れ移動の承認」の画面で承認すると、PLの原価（F）に反映されます。',
    kind:'transfer', url:t=>'https://mirai-oss.github.io/tori-dashboard/transfer-form.html?k='+t },
  { key:'spot', ico:'⏱', name:'スポット人件費', who:'店長・現場のスタッフ（タイミー等を使った人）', what:'店舗・勤務日・金額・人数を申請します。', after:'社長・本部が「申請履歴」タブで承認すると、日別の人件費率と月次PLに反映されます。',
    kind:'spot', url:t=>'https://mirai-oss.github.io/tori-dashboard/spot-form.html?k='+t },
  { key:'expense', ico:'🧾', name:'経費申請', who:'立て替えた社員（アルバイトは申請できません）', what:'金額・用途・利用日・店舗・レシート写真を申請します（スマホで1分）。ポータルのログインが必要で、申請者にはログインした人の名前が入ります。', after:'承認者（経費の承認ルールで自動決定）に通知が届き、社長・本部は「申請履歴」の経費申請タブで承認・差戻しできます。承認済みは月末に「N月分従業員経費」タスクへ集計されます。',
    kind:'expense', url:t=>'https://mirai-oss.github.io/tori-dashboard/expense-form.html?k='+t },
  { key:'quote', ico:'📋', name:'見積もり', who:'見積もりを取った人（店長・スタッフ・本部など）', what:'日付・店舗・申請者・何の見積もりか、見積書の写真を最大3社分まとめて送ります。', after:'「申請履歴」の見積もりタブで、業者ごとの金額と写真を並べて比較できます（承認の手続きはありません）。',
    kind:'quote', url:t=>'https://mirai-oss.github.io/tori-dashboard/quote-form.html?k='+t },
  { key:'kintai', ico:'⏰', name:'勤怠の追加・修正', who:'店長・チーム長（打刻の漏れや間違いに気づいた人）', what:'「勤怠追加」か「勤怠修正」を選び、店舗→従業員（名前で検索）→勤務日・出勤・退勤・休憩・理由を送ります。', after:'マスターの Slack に承認依頼が届き、承認すると管理システムの勤怠実績とスマレジ・タイムカードの勤務実績に反映されます（「申請履歴」の勤怠タブからも承認・却下できます）。',
    fixed:KINTAI_FORM_URL_, note:'このフォームはポータルのログインが必要です（合言葉のURLではありません）。' },
  // 2026-11-17: 散らばっていたフォーム・申請の入口もここにまとめた（ポータルにログインして使う画面／Slackのフォーム）
  { key:'task', ico:'📌', name:'本部タスクを作る', who:'本部・社長・チーム長・店長', what:'やること・法人・担当者・期限（日付と時刻）・詳細を入れてタスクを付けます。工程ごとの担当者・期限・写真の要否も決められます。', after:'担当者の個人DM（Slack）に通知が届き、期限前・期限当日・超過のアラートも届きます。完了すると作った人に通知が届きます。',
    fixed:'https://mirai-oss.github.io/ns-portal/tasks.html?new=1', note:'開くと、ログイン後に「単発タスクの作成フォーム」が直接開きます（ポータルのログインが必要。作成の権限が無い人は、通常のタスク画面が開きます）。Slackからは、役員チャットと本部チャンネルの「＋ タスクを作る」ボタンからも作れます。' },
  { key:'taskslack', ico:'💬', name:'本部タスクを作る（Slack）', who:'本部・社長・チーム長・店長', what:'Slackの役員チャットと本部チャンネルに置いた「＋ タスクを作る」ボタンから、入力フォームを開いてタスクを付けます。作ったあとは、スレッドのカードから編集・工程ごとの設定ができます。', after:'親投稿＋スレッドの詳細カードがチャンネルに残り、担当者のDMに通知が届きます。',
    fixed:'https://ns-xbl1793.slack.com/archives/C0C7ZH7G1ME/p1794883008160279', note:'Slackのリンクです（Slackにログインしている人だけ開けます）。開くと、役員チャットのボタンの位置に飛びます。' },
  { key:'change', ico:'🔁', name:'従業員情報の変更', who:'従業員本人・店長・本部', what:'住所・口座・所属などの変更を申請します。', after:'本部（権限のある人）が承認すると、管理システムとスマレジに反映されます。',
    fixed:'https://mirai-oss.github.io/ns-portal/requests.html', note:'ポータルのログインが必要です（合言葉のURLではありません）。' },
  // 2026-11-30: 店舗追加（今後作ったフォームは基本的にこの一覧に入れる・社長指示）
  { key:'storeadd', ico:'🏪', name:'店舗追加', who:'マスター・社長・本部', what:'新しい店舗の情報・契約書・レジのログイン情報などを入力して登録します。登録完了までの進み具合も同じ画面で確認します。', after:'営業前の状態で登録され、担当ごとの作業と指示書がSlackに届きます。',
    fixed:'https://mirai-oss.github.io/ns-portal/store-add.html', note:'ポータルのログインが必要です（合言葉のURLではありません）。' },
  // 2026-12-11: 人事変更の申請（給料・雇用形態。所属・交通費は準備中）
  { key:'hrchange', ico:'🧑‍💼', name:'人事変更の申請（給料・雇用形態）', who:'店長・チーム長・社員・本部（自分の店舗の人について。アルバイト本人は不可）', what:'給料の変更、アルバイト⇄社員の変更を、適用開始日と理由つきで申請します（社員にするときは店舗ごとの基本給の振り分けも入れます）。', after:'本部が確認し、社長が最終承認すると、役職・賃金・人件費の配分とスマレジに自動で反映されます。Slackの #本部-人事 にも承認ボタン付きで届きます。',
    fixed:'https://mirai-oss.github.io/ns-portal/portal.html?open=hr-change-form', note:'ポータルのログインが必要です（合言葉のURLではありません）。' },
  { key:'expenseLogin', ico:'💴', name:'経費申請（ポータル画面）', who:'立て替えた社員（アルバイトは申請できません）', what:'金額・用途・利用日・店舗・レシート写真を申請します。', after:'承認者に通知が届き、承認済みは月末に経費のタスクへ集計されます。',
    fixed:'https://mirai-oss.github.io/ns-portal/expenses.html', note:'ポータルのログインが必要です。上の「経費申請」のURLも、ログインした社員だけが申請できます。' },
  // 2026-11-17: 入社・採用・従業員用（アルバイト／社員）の入口もここにまとめた（日報サイト nippo）
  { key:'join', ico:'🧑‍💼', name:'入社登録（入社者の登録）', who:'入社が決まった人（本人）／発行するのは本部', what:'入社者が自分で、氏名・連絡先・口座などを登録します。入社者ごとに専用の招待リンクを発行して渡します（1人1本・期限あり・使えるのは1回だけ）。', after:'登録が終わると、入社手続きのSlackのスレッドに進み具合が出て、本部が賃金・スマレジ・交通費などを確認して反映します。',
    fixed:'https://mirai-oss.github.io/nippo/?page=admin', note:'招待リンクの発行場所です。日報サイトの「アカウント管理（スタッフ）」で「🔗 招待リンクを発行」を押すと、その人専用のリンクができます（ログイン・権限が必要）。' },
  { key:'recruit', ico:'🙋', name:'応募者の管理・採用の招待リンク', who:'本部（採用担当）', what:'応募者の一覧、LINEの返信、面接の設定、「採用・招待リンクを発行する」（採用が決まった人への入社登録リンク）ができます。', after:'採用が決まった人に招待リンクが届き、上の「入社登録」に進みます。',
    fixed:'https://mirai-oss.github.io/nippo/?page=recruit', note:'日報サイトの採用画面です（ログイン・権限が必要）。応募者ごとのリンクは、この画面の応募者の詳細から作ります。' },
  { key:'staff', ico:'📝', name:'日報サイト（アルバイト・社員の入口）', who:'アルバイト・社員・店長（全従業員）', what:'日報の入力、シフト・勤怠の確認、マニュアル、自分の書類など、従業員が普段使う入口です。', after:'日報・勤怠は管理システムに保存され、経営ダッシュボードにも反映されます。',
    fixed:'https://mirai-oss.github.io/nippo/', note:'ログイン（LINEまたはメール）が必要です。店舗のスタッフへ渡す入口はこのURLです。' },
  { key:'staffwrite', ico:'🗒', name:'日報を書く', who:'アルバイト・社員・店長', what:'今日の日報を入力します。', after:'日報サイトに保存されます。',
    fixed:'https://mirai-oss.github.io/nippo/?page=write', note:'ログインが必要です。' },
  { key:'staffshift', ico:'🕒', name:'シフト・勤怠', who:'アルバイト・社員・店長', what:'自分のシフトと勤怠の実績を確認します。', after:'',
    fixed:'https://mirai-oss.github.io/nippo/?page=shift', note:'ログインが必要です。' },
  { key:'cashhand', ico:'💴', name:'現金手渡し（給与の現金受け渡し）', who:'店長・本部', what:'現金で給与を渡した記録をつけます（取消は理由が必要）。', after:'記録は給与の支払方法の管理に反映されます。',
    fixed:'https://mirai-oss.github.io/nippo/?page=cashhandoff', note:'ログインが必要です。' },
  { key:'manuals', ico:'📚', name:'マニュアル', who:'アルバイト・社員・店長', what:'業務のマニュアルを見ます。', after:'',
    fixed:'https://mirai-oss.github.io/nippo/?page=manuals', note:'ログインが必要です。' },
  { key:'mydocs', ico:'📄', name:'自分の書類（給与明細など）', who:'アルバイト・社員', what:'自分宛の書類を確認します。', after:'',
    fixed:'https://mirai-oss.github.io/nippo/?page=mydocs', note:'ログインが必要です。' },
];
// 2026-11-17: 検索・カテゴリーで絞り込めるようにした（カテゴリー・言い換えの語を足す）
const REQFORM_CAT_={ hrchange:'申請（ログインして使う）', storeadd:'申請（ログインして使う）', retire:'申請フォーム（ログイン不要）', transfer:'申請（ログインして使う）', spot:'申請フォーム（ログイン不要）', expense:'申請（ログインして使う）', quote:'申請フォーム（ログイン不要）',
  kintai:'勤怠', staffshift:'勤怠', task:'本部タスク', taskslack:'本部タスク', change:'申請（ログインして使う）', expenseLogin:'申請（ログインして使う）',
  join:'入社・採用', recruit:'入社・採用', staff:'従業員の入口（日報サイト）', staffwrite:'従業員の入口（日報サイト）', cashhand:'従業員の入口（日報サイト）', manuals:'従業員の入口（日報サイト）', mydocs:'従業員の入口（日報サイト）' };
const REQFORM_KW_={ hrchange:'人事 給料 時給 月給 賃金 昇給 社員化 雇用形態 アルバイト 変更', storeadd:'店舗 追加 新店 出店 開店 登録 業務委託', retire:'辞める 退社 やめる 離職', transfer:'移動 在庫 融通 原価', spot:'タイミー 人件費 日雇い 助っ人', expense:'立替 領収書 レシート 精算', quote:'見積 見積書 業者 相見積', kintai:'打刻 出勤 退勤 修正 追加 タイムカード', task:'タスク 仕事 依頼 やること 担当 期限', taskslack:'slack スラック タスク 依頼 担当 期限 通知',
  change:'住所 口座 所属 変更 情報', expenseLogin:'立替 領収書 経費', join:'入社 新入社員 登録 招待 アルバイト 社員 バイト 採用決定', recruit:'応募 採用 面接 求人 インディード indeed line 招待', staff:'アルバイト バイト 社員 従業員 日報 ログイン スタッフ',
  staffwrite:'日報 書く 入力 アルバイト 社員', staffshift:'シフト 勤怠 出勤 アルバイト 社員', cashhand:'現金 手渡し 給料 給与 支払', manuals:'マニュアル 手順 資料 研修', mydocs:'書類 給与明細 明細 契約書' };
REQFORMS_.forEach(f=>{ f.cat=REQFORM_CAT_[f.key]||'その他'; f.kw=REQFORM_KW_[f.key]||''; });
const REQFORM_CATS_=['申請フォーム（ログイン不要）','申請（ログインして使う）','勤怠','本部タスク','入社・採用','従業員の入口（日報サイト）'];
const reqFormNorm_=s=>String(s||'').normalize('NFKC').toLowerCase();
function reqFormMatch_(f){
  if(D.reqFormsCat&&f.cat!==D.reqFormsCat) return false;
  const terms=reqFormNorm_(D.reqFormsQ).split(/[\s、,]+/).filter(Boolean);
  if(!terms.length) return true;
  const hay=reqFormNorm_([f.name,f.who,f.what,f.after,f.note,f.cat,f.kw,f.fixed].join(' '));
  return terms.every(w=>hay.includes(w));
}
function reqFormsSearchBar_(){
  const chip=(c,label)=>`<button class="icon-btn${(D.reqFormsCat||'')===c?' primary':''}" style="margin:2px" onclick="App.reqFormsCat(${JSON.stringify(c).replace(/"/g,'&quot;')})">${esc(label)}</button>`;
  return `<div style="margin:10px 0 6px"><input id="rf-q" type="search" value="${esc(D.reqFormsQ||'')}" placeholder="🔍 文章で探す（例：入社 登録 / 立替 レシート / バイトの日報 / 辞める）" style="width:100%;padding:8px 10px;font-size:13px" oninput="if(!event.isComposing)App.reqFormsQuery(this.value)" onchange="App.reqFormsQuery(this.value)" oncompositionend="App.reqFormsQuery(this.value)">
    <div style="margin-top:6px">${chip('','すべて')}${REQFORM_CATS_.map(c=>chip(c,c)).join('')}</div></div>`;
}
async function reqFormRpc_(name, args){
  const jwt=await portalAccessToken().catch(()=>null);
  if(!jwt) throw new Error('統合アカウントでログインしてください（ポータルのログインが必要です）');
  const r=await fetch(SSO_SUPA_URL+'/rest/v1/rpc/'+name,{ method:'POST', headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt, 'Content-Type':'application/json' }, body:JSON.stringify(args||{}) });
  const d=await r.json().catch(()=>null);
  if(!r.ok) throw new Error((d&&(d.message||d.hint))?String(d.message||d.hint):('HTTP '+r.status));
  return d;
}
async function loadRequestForms_(){
  D.reqForms={ loading:true, tokens:{}, errs:{} }; if(S.tab==='requestLog'&&!targetModalOpen_()) render();
  const out={ loading:false, tokens:{}, errs:{} };
  await Promise.all(REQFORMS_.map(async f=>{
    if(f.fixed){ out.tokens[f.key]='fixed'; return; }
    try{ out.tokens[f.key]=String(f.get?await reqFormRpc_(f.get):await reqFormRpc_('request_form_link',{ p_kind:f.kind })||''); }
    catch(e){ const m=String(e&&e.message||e); out.errs[f.key]=/Could not find|schema cache|404/.test(m)?'データベース設定がまだ適用されていません':m; }
  }));
  D.reqForms=out; if(S.tab==='requestLog'&&!targetModalOpen_()) render();
}
function viewRequestForms(){
  if(!isAdminRole()) return `<div class="panel"><div class="empty">この画面は社長・本部のみ見られます</div></div>`;
  if(!D.reqForms&&!D.reqFormsReq_){ D.reqFormsReq_=true; setTimeout(()=>{ loadRequestForms_().finally(()=>{ D.reqFormsReq_=false; }); },0); }
  const L=D.reqForms||{ loading:true, tokens:{}, errs:{} };
  let h=`<div class="panel"><div class="panel-head"><div><h3>申請フォームURL</h3><div class="sub">申請フォームの入口を、ここに集めています（ログイン不要のURL・ログインして使う画面とURL・Slackのフォーム）。現場に渡すURLを、ここから確認・コピーできます。送っただけでは何も変わらず、本部が確認（承認）してから反映されます。</div></div>
    <div><button class="icon-btn" onclick="App.reqFormsReload()">↻ 更新</button></div></div>`;
  const shown=REQFORMS_.filter(reqFormMatch_);
  h+=reqFormsSearchBar_()+`<div class="mut" style="font-size:12px;margin:2px 0">${shown.length} 件${(D.reqFormsQ||D.reqFormsCat)?`（全 ${REQFORMS_.length} 件のうち）`:''}</div>`;
  if(!shown.length) h+=`<div class="empty">該当する入口がありません。言葉を変えるか、カテゴリーを「すべて」にしてください。</div>`;
  shown.forEach(f=>{
    const t=L.tokens[f.key], err=L.errs[f.key];
    const url=f.fixed?f.fixed:(t?f.url(t):'');
    if(f.fixed){
      h+=`<div style="border:1px solid var(--line2);border-radius:12px;padding:12px 14px;margin:10px 0">
      <div style="font-weight:700;font-size:14px">${f.ico} ${esc(f.name)}の申請フォーム</div>
      <div class="mut" style="font-size:12px;margin:4px 0 8px;line-height:1.7"><b>誰が使う:</b> ${esc(f.who)}<br><b>内容:</b> ${esc(f.what)}<br><b>送信後:</b> ${esc(f.after)}<br><b>注意:</b> ${esc(f.note||'')}</div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap"><input readonly id="rf-${f.key}" value="${esc(url)}" style="flex:1;min-width:240px;font-size:12px" onclick="this.select()">
        <button class="icon-btn primary" onclick="App.reqFormCopy('${f.key}')">コピー</button>
        <a class="icon-btn" href="${esc(url)}" target="_blank" rel="noopener" style="text-decoration:none">開く ↗</a></div>
    </div>`;
      return;
    }
    h+=`<div style="border:1px solid var(--line2);border-radius:12px;padding:12px 14px;margin:10px 0">
      <div style="font-weight:700;font-size:14px">${f.ico} ${esc(f.name)}の申請フォーム</div>
      <div class="mut" style="font-size:12px;margin:4px 0 8px;line-height:1.7"><b>誰が使う:</b> ${esc(f.who)}<br><b>内容:</b> ${esc(f.what)}<br><b>送信後:</b> ${esc(f.after)}</div>
      ${L.loading?`<div class="mut">⏳ 読み込み中…</div>`:(err?`<div style="color:#b5502f;font-size:12px">${esc(err)}</div>`:(url?`
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap"><input readonly id="rf-${f.key}" value="${esc(url)}" style="flex:1;min-width:240px;font-size:12px" onclick="this.select()">
        <button class="icon-btn primary" onclick="App.reqFormCopy('${f.key}')">コピー</button>
        <a class="icon-btn" href="${esc(url)}" target="_blank" rel="noopener" style="text-decoration:none">開く ↗</a>
        <button class="icon-btn" onclick="App.reqFormRotate('${f.key}')" title="漏れた・配り直したい時。古いURLは即座に使えなくなります">URLを作り直す</button></div>`:`<div class="mut">URLがまだありません</div>`))}
    </div>`;
  });
  h+=`<div class="mut" style="font-size:11px;margin-top:6px">※「ログイン不要」のURLは、知っている人は誰でも申請できます（仕入れ移動と経費のURLは、ログインした人だけが申請できます）。どの申請も「承認待ち」などで入るだけです。URLが外部に漏れた場合は「URLを作り直す」で古いURLを無効にできます。</div></div>`;
  return h;
}
/* ---- 申請履歴（2026-10-05・社長/本部のみ）----
 * 退職申請・スポット人件費・仕入れ移動（現場申請/管理者登録）の「いつ・誰が申請し、いつ・誰が承認したか」を月ごとに見る。
 * データはSupabaseのRPC request_history(月)から直接取得（GASを通さない・社長/本部/マスターのみ許可）。 */
const REQLOG_KIND_={ expense:'経費申請', cost_transfer:'仕入れ移動（現場申請）', cost_transfer_direct:'仕入れ移動（管理者登録）', spot_labor:'スポット人件費（入力）', spot_labor_request:'スポット人件費（申請）', spot_labor_edit:'スポット人件費（申請の編集・削除）', cost_transfer_edit:'仕入れ移動（申請の編集・削除）', retirement:'退職申請', attendance:'勤怠の追加・修正' };   // attendance=2026-11-08（Slack/kintai.htmlからの勤怠申請・ハブ sf_attendance_requests）
const NIPPO_RETIRE_URL_='https://mirai-oss.github.io/nippo/?page=admin&m=retire';   // 退職申請の承認・却下はnippoの画面（アカウント管理内）
const REQLOG_STATUS_={ pending:'承認待ち', approved:'承認済み', rejected:'却下', cancelled:'取消', direct:'直接登録（承認なし）', unacked:'確認待ち（Slack）' };   // unacked=スマレジ直接修正の未確認（2026-11-08）
function reqLogMonth_(){ return S.reqLogYm||(()=>{ const d=new Date(Date.now()+9*3600000); return d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0'); })(); }
// 承認待ち件数（未読バッジ）。Supabase RPC request_pending_counts（社長・本部のみ・GASを通さない）。取れない時はバッジなし。
async function fetchReqPending_(){
  if(!isAdminRole()) return;
  try{
    const r=await reqFormRpc_('request_pending_counts');
    if(!Array.isArray(r)) return;
    const o={ cost_transfer:0, spot_labor_request:0, retirement:0, expense:0, quote:0, attendance:0, attendance_change:0 };
    r.forEach(x=>{ o[x.kind]=Number(x.n)||0; });
    o.total=o.cost_transfer+o.spot_labor_request+o.retirement+o.expense+o.quote+o.attendance;   // attendance_change（スマレジ直接修正の未確認）は Slack で確認する物なのでバッジに数えない
    const changed=!D.reqPending||D.reqPending.total!==o.total;
    D.reqPending=o;
    if(changed){ try{ if(window.parent&&window.parent!==window) window.parent.postMessage({ type:'nsReqPendingChanged' }, 'https://mirai-oss.github.io'); }catch(e){} }   // ポータルの左メニューのバッジも更新させる
    if(changed&&!targetModalOpen_()){ const nav=document.querySelector('nav.tabs'); if(nav) nav.outerHTML=viewNav(); }
  }catch(e){ /* SQL未適用・通信失敗はバッジなしのまま */ }
}
async function loadRequestLog_(force){
  const ym=reqLogMonth_();
  if(!force&&D.reqLog&&D.reqLog.ym===ym&&!D.reqLog.err&&Date.now()-D.reqLog.at<60000) return;
  D.reqLog={ ym, loading:true, rows:[], err:'', at:Date.now() }; if(S.tab==='requestLog') render();
  try{
    const jwt=await portalAccessToken().catch(()=>null);
    if(!jwt) throw new Error('統合アカウントでログインしてください（ポータルのログインが必要です）');
    const r=await fetch(SSO_SUPA_URL+'/rest/v1/rpc/request_history',{ method:'POST', headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt, 'Content-Type':'application/json' }, body:JSON.stringify({ p_month:ym }) });
    const d=await r.json().catch(()=>null);
    if(!r.ok) throw new Error((d&&(d.message||d.hint))?String(d.message||d.hint):('HTTP '+r.status));
    const rows=Array.isArray(d)?d:[];
    await fetchCtStates_(rows.filter(x=>x.kind==='cost_transfer'&&x.status==='pending').map(x=>x.ref_id));
    D.reqLog={ ym, loading:false, rows, err:'', at:Date.now() }; fetchReqPending_();
  }catch(e){
    const m=String(e&&e.message||e);
    D.reqLog={ ym, loading:false, rows:[], err:/function .*request_history|schema cache|404/.test(m)?'申請履歴のデータベース設定がまだ適用されていません（管理者がSQLを適用すると表示されます）':m, at:Date.now() };
  }
  if(S.tab==='requestLog'&&!targetModalOpen_()) render();
}
// 仕入れ移動の2段階承認（2026-12-01）: いまの段階と、自分が押せるかを取る。取れない時は今までどおりボタンを出す（担当の判定はDB側で必ず行う）。
async function fetchCtStates_(ids){
  const out=Object.assign({},D.ctState);
  await Promise.all((ids||[]).map(async id=>{
    delete out[id];
    try{ const s=await reqFormRpc_('cost_transfer_approval_state',{ p_id:id }); if(s&&s.stage) out[id]=s; }catch(e){}
  }));
  D.ctState=out;
}
// 段階に合わせた表示。stage: single（1回の承認）／first（第一承認待ち）／final（最終承認待ち）
function ctUi_(id, listStage){
  const s=(D.ctState||{})[id]; const stage=(s&&s.stage)||listStage||'single';
  const badge=stage==='first'?'第一承認待ち':stage==='final'?'最終承認待ち':'';
  const canAct=s?!!s.can_act:true;
  const notes=[];
  if(stage!=='single'&&s&&s.first_by) notes.push('第一承認: '+s.first_by+(s.first_at?'（'+fmtJst_(s.first_at)+'）':''));
  if(!canAct&&s&&s.waiting&&stage!=='single') notes.push((stage==='first'?'第一承認':'最終承認')+'は'+s.waiting+'さんが行います');
  return { stage, badge, canAct, note:notes.join('／'),
    button:stage==='first'?'第一承認':stage==='final'?'最終承認してPLへ反映':'承認してPLへ反映',
    ask:stage==='first'?'この申請を第一承認しますか？（PLへの反映は最終承認のあとです）':stage==='final'?'この申請を最終承認してPLへ反映しますか？':'この申請を承認してPLへ反映しますか？' };
}
const CT_FIRST_DONE_='第一承認しました（PLへの反映は最終承認のあとです）';
function viewRequestLog(){
  const sub=S.reqSub||'log';
  const subBar=`<div style="display:flex;gap:8px;margin-bottom:10px"><button class="icon-btn ${sub==='log'?'primary':''}" onclick="App.reqSub('log')">📜 申請履歴${(D.reqPending&&D.reqPending.total)?` <span class="badge ng">${D.reqPending.total}</span>`:''}</button><button class="icon-btn ${sub==='forms'?'primary':''}" onclick="App.reqSub('forms')">📎 申請フォームURL</button></div>`;
  if(sub==='forms') return subBar+viewRequestForms();
  return subBar+viewRequestLogList_();
}
function reqLogParseTransfer_(r){   // 仕入れ移動の内容『移動元→移動先／品名（日付）』から店舗を取り出す
  if(!/^cost_transfer/.test(r.kind)) return { from:'', to:'' };
  const m=String(r.summary||'').match(/^(.+?)→(.+?)／/); return m?{ from:m[1].trim(), to:m[2].trim() }:{ from:'', to:'' };
}
function reqLogRows_(){   // 種類・申請者・店舗・移動元・移動先・検索語で絞り込んだ行（画面とCSVで共通）
  const L=D.reqLog||{ rows:[] }; const kf=S.reqLogKind||'';
  const q=String(S.reqLogQ||'').trim().toLowerCase();
  return (L.rows||[]).filter(r=>{
    if(kf&&!(r.kind===kf||(kf==='cost_transfer'&&(r.kind==='cost_transfer_direct'||r.kind==='cost_transfer_edit'))||(kf==='spot_labor'&&(r.kind==='spot_labor_request'||r.kind==='spot_labor_edit')))) return false;
    if(S.reqLogWho&&String(r.requester||'')!==S.reqLogWho) return false;
    if(S.reqLogStore&&String(r.store||'')!==S.reqLogStore) return false;
    const t=reqLogParseTransfer_(r);
    if(S.reqLogFrom&&t.from!==S.reqLogFrom) return false;
    if(S.reqLogTo&&t.to!==S.reqLogTo) return false;
    if(q){ const hay=[REQLOG_KIND_[r.kind]||r.kind, r.requester, r.summary, r.store, REQLOG_STATUS_[r.status]||r.status, r.decided_by, r.amount!=null?String(Math.round(r.amount)):''].join(' ').toLowerCase(); if(hay.indexOf(q)<0) return false; }
    return true;
  });
}
function ctLogButtons_(id){
  const u=ctUi_(id);
  const note=u.note?`<div class="mut" style="margin-top:4px;font-size:10.5px">${esc(u.note)}</div>`:'';
  if(!u.canAct) return note;
  return note+`<div style="margin-top:4px;white-space:nowrap"><button class="icon-btn primary" style="padding:2px 8px;font-size:11px" data-id="${esc(id)}" onclick="App.reqCtDecide(this.dataset.id,'approve')">${u.button}</button> <button class="icon-btn" style="padding:2px 8px;font-size:11px" data-id="${esc(id)}" onclick="App.reqCtDecide(this.dataset.id,'reject')">却下</button></div>`;
}
function reqLogRowHtml_(r){
  const stCls=(st)=>st==='approved'?'color:#4c7d5c':st==='rejected'?'color:#b5502f':st==='pending'?'color:#a2803f':'color:#8c8375';
  return `<tr><td style="white-space:nowrap">${esc(fmtJst_(r.occurred_at))}</td><td>${esc(REQLOG_KIND_[r.kind]||r.kind)}</td><td>${esc(r.requester||'')}</td><td>${esc(r.summary||'')}</td><td style="text-align:right">${r.amount!=null?yen(r.amount):''}</td>
        <td style="${stCls(r.status)};white-space:nowrap">${esc((r.kind==='cost_transfer'&&r.status==='pending'&&ctUi_(r.ref_id).badge)||REQLOG_STATUS_[r.status]||r.status)}</td><td style="white-space:nowrap">${esc(r.decided_at?fmtJst_(r.decided_at):'')}</td><td>${esc(r.decided_by||'')}${(r.kind==='spot_labor_request'&&r.status==='pending')?`<div style="margin-top:4px;white-space:nowrap"><button class="icon-btn primary" style="padding:2px 8px;font-size:11px" data-id="${esc(r.ref_id)}" onclick="App.spotReqDecide(this.dataset.id,'approved')">承認</button> <button class="icon-btn" style="padding:2px 8px;font-size:11px" data-id="${esc(r.ref_id)}" onclick="App.spotReqDecide(this.dataset.id,'rejected')">却下</button></div>`:''}${(r.kind==='spot_labor_request'||(r.kind==='cost_transfer'&&r.status!=='approved'))?`<div style="margin-top:4px;white-space:nowrap">${(r.kind==='spot_labor_request'||r.status==='pending')?`<button class="icon-btn" style="padding:2px 8px;font-size:11px" data-id="${esc(r.ref_id)}" data-k="${r.kind==='spot_labor_request'?'spot':'transfer'}" onclick="App.reqEditOpen(this.dataset.k,this.dataset.id)">編集</button> `:''}<button class="icon-btn" style="padding:2px 8px;font-size:11px;color:#b5502f" data-id="${esc(r.ref_id)}" data-k="${r.kind==='spot_labor_request'?'spot':'transfer'}" onclick="App.reqDelete(this.dataset.k,this.dataset.id)">削除</button></div>`:''}${(r.kind==='cost_transfer'&&r.status==='approved')?`<div class="mut" style="margin-top:4px;font-size:10.5px">取り消しは「🔀仕入れ移動」の履歴から</div>`:''}${(r.kind==='cost_transfer'&&r.status==='pending')?ctLogButtons_(r.ref_id):''}${(r.kind==='retirement'&&r.status==='pending')?`<div style="margin-top:4px"><a href="${NIPPO_RETIRE_URL_}" target="_blank" rel="noopener" style="font-size:11px">承認・却下はこちら ↗</a></div>`:''}${(r.kind==='expense'&&r.status==='pending')?`<div style="margin-top:4px;white-space:nowrap"><button class="icon-btn primary" style="padding:2px 8px;font-size:11px" data-id="${esc(r.ref_id)}" onclick="App.reqExpDecide(this.dataset.id,'approve')">承認</button> <button class="icon-btn" style="padding:2px 8px;font-size:11px" data-id="${esc(r.ref_id)}" onclick="App.reqExpDecide(this.dataset.id,'reject')">差戻し</button></div>`:''}${(r.kind==='attendance'&&r.status==='pending'&&!/^change:/.test(String(r.ref_id)))?`<div style="margin-top:4px;white-space:nowrap"><button class="icon-btn primary" style="padding:2px 8px;font-size:11px" data-id="${esc(r.ref_id)}" onclick="App.kintaiReqDecide(this.dataset.id,'approve')">${/打刻削除/.test(String(r.summary))?'承認して削除':'承認'}</button> <button class="icon-btn" style="padding:2px 8px;font-size:11px" data-id="${esc(r.ref_id)}" onclick="App.kintaiReqDecide(this.dataset.id,'reject')">却下</button><div class="mut" style="font-size:10.5px;margin-top:2px">マスターのみ。承認で管理システムとスマレジに反映</div></div>`:''}${(r.kind==='attendance'&&r.status==='unacked')?`<div class="mut" style="margin-top:4px;font-size:10.5px">確認は Slack（勤怠確認）の「○ 確認した」から</div>`:''}</td></tr>`;
}
function reqLogBodyHtml_(){   // 件数＋表（絞り込み入力のたびにここだけ描き直す＝入力欄を作り直さない）
  if(S.reqLogKind==='quote') return quoteBodyHtml_();
  const L=D.reqLog||{ loading:true, rows:[] };
  if(L.loading) return `<div class="empty" style="padding:40px;text-align:center;color:#8c8375">⏳ 読み込み中…</div>`;
  if(L.err) return `<div class="empty" style="color:#b5502f;padding:30px">${esc(L.err)}</div>`;
  const rows=reqLogRows_();
  if(!rows.length) return `<div class="empty" style="padding:30px">${(L.rows||[]).length?'条件に合う申請はありません':'この月の申請はありません'}</div>`;
  // 承認済みの合計金額（2026-12-03・社長依頼）: いま絞り込まれている行のうち「承認済み」だけを足す（承認待ち・却下・取消は含めない）
  const okRows=rows.filter(r=>r.status==='approved'&&r.amount!=null), okSum=okRows.reduce((a,r)=>a+(Number(r.amount)||0),0);
  const sumHtml=okRows.length?`<div style="margin:2px 0 8px;font-size:13px;font-weight:700;color:#4c7d5c">承認済みの合計 ${yen(okSum)} <span class="mut" style="font-weight:400;font-size:12px">（${okRows.length}件・承認待ち・却下・取消は含みません）</span></div>`:'';
  let h=sumHtml+`<div class="mut" style="font-size:12px;margin-bottom:6px">${rows.length}件${rows.length!==(L.rows||[]).length?'（全'+(L.rows||[]).length+'件中）':''}</div><div class="scroll-x"><table class="tbl"><thead><tr><th>申請日時</th><th>種類</th><th>申請者</th><th>内容</th><th style="text-align:right">金額</th><th>状態</th><th>承認・却下日時</th><th>承認者</th></tr></thead><tbody>`;
  rows.forEach(r=>{ h+=reqLogRowHtml_(r); });
  return h+`</tbody></table></div>`;
}
/* ---- 見積もり（比較表示）: RPC quote_list(月)。写真は非公開バケット quote-photos の署名URL ---- */
async function loadQuotes_(force){
  const ym=reqLogMonth_(); const Q=D.quotes;
  if(!force&&Q&&Q.ym===ym&&!Q.err&&Date.now()-Q.at<60000) return;
  D.quotes={ ym, loading:true, rows:[], err:'', at:Date.now(), urls:{} }; reqLogRefreshBody_();
  try{
    const rows=await plRpc_('quote_list',{ p_month:ym });
    const paths=[]; (rows||[]).forEach(q=>(q.options||[]).forEach(o=>(o.photos||[]).forEach(x=>paths.push(x))));
    const urls={};
    if(paths.length){
      const jwt=await portalAccessToken().catch(()=>null);
      const r=await fetch(SSO_SUPA_URL+'/storage/v1/object/sign/quote-photos',{ method:'POST', headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt, 'Content-Type':'application/json' }, body:JSON.stringify({ expiresIn:3600, paths }) });
      const d=await r.json().catch(()=>[]); (Array.isArray(d)?d:[]).forEach(x=>{ if(x.path&&x.signedURL) urls[x.path]=SSO_SUPA_URL+'/storage/v1'+x.signedURL; });
    }
    D.quotes={ ym, loading:false, rows:rows||[], err:'', at:Date.now(), urls };
  }catch(e){
    const m=String(e&&e.message||e);
    D.quotes={ ym, loading:false, rows:[], err:/quote_list|schema cache|404/.test(m)?'見積もりのデータベース設定がまだ適用されていません':m, at:Date.now(), urls:{} };
  }
  reqLogRefreshBody_();
}
function quoteBodyHtml_(){
  const Q=D.quotes;
  if(!Q||Q.ym!==reqLogMonth_()){ setTimeout(()=>loadQuotes_(false),0); return `<div class="empty" style="padding:40px;text-align:center;color:#8c8375">⏳ 読み込み中…</div>`; }
  if(Q.loading) return `<div class="empty" style="padding:40px;text-align:center;color:#8c8375">⏳ 読み込み中…</div>`;
  if(Q.err) return `<div class="empty" style="color:#b5502f;padding:30px">${esc(Q.err)}</div>`;
  const qq=String(S.reqLogQ||'').trim().toLowerCase();
  const rows=Q.rows.filter(q=>(!S.reqLogWho||q.requester===S.reqLogWho)&&(!S.reqLogStore||q.store===S.reqLogStore)&&(!qq||[q.subject,q.requester,q.store,q.note].concat((q.options||[]).map(o=>(o.vendor||'')+' '+(o.amount||''))).join(' ').toLowerCase().indexOf(qq)>=0));
  if(!rows.length) return `<div class="empty" style="padding:30px">${Q.rows.length?'条件に合う見積もりはありません':'この月の見積もりはありません'}</div>`;
  const amts=(q)=>(q.options||[]).map(o=>Number(o.amount)).filter(x=>x>0), minOf=(q)=>{ const a=amts(q); return a.length>1?Math.min.apply(null,a):null; };
  const stBadge=(q)=>{ const m={ pending:['承認待ち','#a2803f'], on_hold:['保留中','#b5502f'], selected:['決定済み','#4c7d5c'], rejected:['却下','#8c8375'] }[q.status]||['','#888']; return `<span style="font-size:11px;font-weight:700;color:${m[1]};border:1px solid ${m[1]};border-radius:10px;padding:1px 8px;margin-left:8px">${m[0]}</span>`; };
  const open=(q)=>q.status==='pending'||q.status==='on_hold';
  return `<div class="mut" style="font-size:12px;margin-bottom:6px">${rows.length}件</div>`+rows.map(q=>{ const mn=minOf(q);
    const steps=(q.steps||[]); const firstOpen=steps.findIndex(x=>!x.done);
    return `<div style="border:1px solid var(--line2);border-radius:12px;padding:12px 14px;margin:10px 0">
      <div style="font-weight:700;font-size:14px">${esc(q.subject)}${stBadge(q)}</div>
      <div class="mut" style="font-size:12px;margin:2px 0 8px">${esc(fmtJst_(q.submitted_at))}／${esc(q.store)}／申請者: ${esc(q.requester||'')}／見積日: ${esc(String(q.quote_date||'').replace(/-/g,'/'))}${q.note?'／'+esc(q.note):''}</div>
      ${q.status==='on_hold'?`<div style="font-size:12px;color:#b5502f;margin-bottom:6px">⏸ 保留中${q.hold_reason?'：'+esc(q.hold_reason):''}（${esc(q.decided_by||'')}）— 決めるまで未読バッジが残ります</div>`:''}
      ${q.status==='selected'?`<div style="font-size:12px;color:#4c7d5c;margin-bottom:6px">✅ 決定: ${esc(((q.options||[]).find(o=>o.id===q.selected_option_id)||{}).vendor||'')}（${esc(q.decided_by||'')}・${esc(q.decided_at?fmtJst_(q.decided_at):'')}）</div>`:''}
      ${q.status==='rejected'?`<div style="font-size:12px;color:#8c8375;margin-bottom:6px">却下${q.hold_reason?'：'+esc(q.hold_reason):''}（${esc(q.decided_by||'')}）</div>`:''}
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-start">${(q.options||[]).map((o,i)=>{ const sel=q.selected_option_id===o.id, best=(mn!=null&&Number(o.amount)===mn); return `<div style="flex:1;min-width:200px;border:${sel?'2px':'1px'} solid ${sel?'#4c7d5c':best?'#8fb89d':'var(--line2)'};border-radius:10px;padding:8px 10px;${q.status==='selected'&&!sel?'opacity:.55':''}">
        <div style="font-size:12px" class="mut">${i+1}社目${best?' <b style="color:#4c7d5c">最安</b>':''}${sel?' <b style="color:#4c7d5c">✅ 決定</b>':''}</div>
        <div style="font-weight:700">${esc(o.vendor||'（業者名なし）')}</div>
        <div style="font-size:16px;font-weight:700">${o.amount!=null?yen(o.amount):'—'}</div>
        ${o.note?`<div class="mut" style="font-size:12px">${esc(o.note)}</div>`:''}
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">${(o.photos||[]).map(p=>{ const u=Q.urls[p]; if(!u) return ''; if(!/\.(jpe?g|png|webp|gif)$/i.test(p)) return `<a href="${esc(u)}" target="_blank" rel="noopener" style="width:72px;height:72px;border-radius:8px;border:1px solid var(--line2);display:flex;align-items:center;justify-content:center;text-align:center;font-size:11px;text-decoration:none">📄<br>${/\.pdf$/i.test(p)?'PDF':'書類'}</a>`; return `<a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" style="width:72px;height:72px;object-fit:cover;border-radius:8px;border:1px solid var(--line2)"></a>`; }).join('')}</div>
        ${open(q)?`<button class="icon-btn primary" style="margin-top:8px;width:100%" data-q="${esc(q.id)}" data-o="${esc(o.id)}" onclick="App.quoteDecide(this.dataset.q,'select',this.dataset.o)">この会社に決める</button>`:''}</div>`; }).join('')}</div>
      ${open(q)?`<div style="margin-top:8px"><button class="icon-btn" data-q="${esc(q.id)}" onclick="App.quoteDecide(this.dataset.q,'hold')">⏸ 保留にする</button> <button class="icon-btn" data-q="${esc(q.id)}" onclick="App.quoteDecide(this.dataset.q,'reject')">却下する</button></div>`:''}
      ${steps.length?`<div style="margin-top:10px;font-size:12px"><div class="mut" style="margin-bottom:3px">📌 進み具合（本部タスクと連動）</div>${steps.map((x,k)=>`<div style="${x.done?'color:#4c7d5c':k===firstOpen?'font-weight:700':'color:#8c8375'}">${x.done?'✅':k===firstOpen?'👉':'⬜'} ${esc(x.title)}${k===firstOpen?'　← いまここ':''}</div>`).join('')}</div>`:''}
    </div>`; }).join('');
}
function reqLogRefreshBody_(){ const el=document.getElementById('reqlog-body'); if(el) el.innerHTML=reqLogBodyHtml_(); }
function reqLogCsv_(){
  const rows=reqLogRows_(); if(!rows.length){ toast('出力する行がありません'); return; }
  const cell=(v)=>{ const t=String(v==null?'':v); return /[",\n\r]/.test(t)?'"'+t.replace(/"/g,'""')+'"':t; };
  const head=['申請日時','種類','申請者','内容','移動元','移動先','店舗','金額','状態','承認・却下日時','承認者','参照ID'];
  const lines=[head.map(cell).join(',')].concat(rows.map(r=>{ const t=reqLogParseTransfer_(r);
    return [fmtJst_(r.occurred_at),REQLOG_KIND_[r.kind]||r.kind,r.requester||'',r.summary||'',t.from,t.to,r.store||'',r.amount!=null?Math.round(r.amount):'',REQLOG_STATUS_[r.status]||r.status,r.decided_at?fmtJst_(r.decided_at):'',r.decided_by||'',r.ref_id||''].map(cell).join(','); }));
  // 従業員ごとの承認済み合計（2026-12-03・社長依頼）: 絞り込み中の「承認済み」だけを申請者ごとに足し、一覧の下に付ける
  const sumBy={}; let sumAll=0, cntAll=0;
  rows.forEach(r=>{ if(r.status!=='approved'||r.amount==null) return; const k=r.requester||'（申請者なし）'; const o=sumBy[k]||(sumBy[k]={ n:0, sum:0 }); o.n++; o.sum+=Math.round(Number(r.amount)||0); sumAll+=Math.round(Number(r.amount)||0); cntAll++; });
  const keys=Object.keys(sumBy).sort((x,y)=>sumBy[y].sum-sumBy[x].sum);
  if(keys.length){
    lines.push('', ['従業員ごとの承認済み合計'].map(cell).join(','), ['申請者','承認済み件数','承認済み合計'].map(cell).join(','));
    keys.forEach(k=>lines.push([k,sumBy[k].n,sumBy[k].sum].map(cell).join(',')));
    lines.push(['全員の合計',cntAll,sumAll].map(cell).join(','));
  }
  const blob=new Blob(['\ufeff'+lines.join('\r\n')],{ type:'text/csv;charset=utf-8' });
  const a=document.createElement('a'); a.href=URL.createObjectURL(blob);
  const kl={ '':'すべて', retirement:'退職申請', spot_labor:'スポット人件費', cost_transfer:'仕入れ移動', expense:'経費申請', attendance:'勤怠' }[S.reqLogKind||'']||'';
  a.download='申請履歴_'+reqLogMonth_()+'_'+kl+'.csv'; document.body.appendChild(a); a.click(); setTimeout(()=>{ URL.revokeObjectURL(a.href); a.remove(); },500);
}
async function expSendNotifications_(items){   // expenses.htmlのsendNotificationsと同じ（承認・差戻しの通知をChatwork/Larkへ）
  for(const it of (Array.isArray(items)?items:[])){
    if(!it||!it.channel_kind||!it.target) continue;
    const text=(it.keyword?`[${it.keyword}] `:'')+it.title+(it.body?`\n${it.body}`:'');
    try{
      if(it.channel_kind==='chatwork'){ const jwt=await portalAccessToken().catch(()=>null); await fetch(SSO_SUPA_URL+'/functions/v1/notify-chatwork',{ method:'POST', headers:{ 'Content-Type':'application/json', Authorization:'Bearer '+(jwt||'') }, body:JSON.stringify({ room_id:it.target, body:text }) }); }
      else if(it.channel_kind==='lark_webhook'){ await fetch(it.target,{ method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ msg_type:'text', content:{ text } }) }); }
    }catch(e){ /* 通知の失敗は握りつぶす（アプリ内通知は記録済み） */ }
  }
}
function viewRequestLogList_(){
  if(!isAdminRole()) return `<div class="panel"><div class="empty">この画面は社長・本部のみ見られます</div></div>`;
  // ポータル経由(?tab=・nsPortalSetTab)や初期表示ではApp.tab()を通らないため、データ未取得ならここで取りに行く（読み込み中のまま止まる不具合の修正）
  if(!D.reqLog&&!D.reqLogReq_){ D.reqLogReq_=true; setTimeout(()=>{ loadRequestLog_(false).finally(()=>{ D.reqLogReq_=false; }); },0); }
  const L=D.reqLog||{ loading:true, rows:[] };
  const ym=reqLogMonth_();
  const kf=S.reqLogKind||'';
  const kinds=[['','すべて'],['expense','経費申請'],['quote','見積もり'],['cost_transfer','仕入れ移動'],['spot_labor','スポット人件費'],['retirement','退職申請'],['attendance','勤怠']];
  const chip=([k,l])=>`<button class="icon-btn ${kf===k?'primary':''}" style="margin-right:6px" onclick="App.reqLogKind('${k}')">${l}</button>`;
  const all=(L.rows||[]);
  const uniq=(arr)=>[...new Set(arr.filter(x=>x))].sort((a,b)=>String(a).localeCompare(String(b),'ja'));
  const who=uniq(all.filter(r=>!kf||r.kind===kf||(kf==='cost_transfer'&&/^cost_transfer/.test(r.kind))||(kf==='spot_labor'&&/^spot_labor/.test(r.kind))).map(r=>r.requester));
  const stores=uniq(all.map(r=>r.store));
  const tr=all.map(reqLogParseTransfer_); const froms=uniq(tr.map(t=>t.from)), tos=uniq(tr.map(t=>t.to));
  const sel=(id,label,opts,cur,fn)=>`<label class="mut" style="font-size:12px;margin-right:10px">${label} <select id="${id}" onchange="App.${fn}(this.value)" style="max-width:180px"><option value="">すべて</option>${opts.map(o=>`<option value="${esc(o)}" ${cur===o?'selected':''}>${esc(o)}</option>`).join('')}</select></label>`;
  let h=`<div class="panel"><div class="panel-head"><div><h3>申請履歴</h3><div class="sub">経費申請・仕入れ移動・スポット人件費・退職申請・勤怠の追加/修正の「いつ・誰が申請し、いつ・誰が承認したか」を月ごとに表示します（社長・本部のみ）。経費申請と勤怠はここで承認・却下もできます</div></div>
    <div><input type="month" value="${esc(ym)}" onchange="App.reqLogSetMonth(this.value)"> <button class="icon-btn" onclick="App.reqLogReload()">↻ 更新</button> <button class="icon-btn" onclick="App.reqLogCsv()" title="いま絞り込んでいる内容をCSVで保存">⬇ CSV出力</button></div></div>
    <div style="margin:8px 0">${kinds.map(chip).join('')}</div>
    <div style="margin:6px 0 10px;display:flex;flex-wrap:wrap;gap:6px 0;align-items:center">
      <label class="mut" style="font-size:12px;margin-right:10px">🔎 検索 <input type="search" id="reqlog-q" value="${esc(S.reqLogQ||'')}" placeholder="名前・内容・金額など" oninput="App.reqLogQ(this.value)" style="width:200px"></label>
      ${sel('reqlog-who', kf==='expense'?'従業員':'申請者', who, S.reqLogWho||'', 'reqLogWho')}
      ${sel('reqlog-store','店舗', stores, S.reqLogStore||'', 'reqLogStore')}
      ${kf==='cost_transfer'?sel('reqlog-from','移動元（出した店舗）', froms, S.reqLogFrom||'', 'reqLogFrom')+sel('reqlog-to','移動先（受け入れた店舗）', tos, S.reqLogTo||'', 'reqLogTo'):''}
      <button class="icon-btn" onclick="App.reqLogClear()" style="font-size:11px">絞り込みを解除</button>
    </div>
    <div id="reqlog-body">${reqLogBodyHtml_()}</div>`;
  { const rows=reqLogRows_(); if(!L.loading&&!L.err&&rows.length) EXPORT.push({ title:'申請履歴('+ym+')', headers:['申請日時','種類','申請者','内容','金額','状態','承認・却下日時','承認者'],
      rows:rows.map(r=>[fmtJst_(r.occurred_at),REQLOG_KIND_[r.kind]||r.kind,r.requester||'',r.summary||'',r.amount!=null?Math.round(r.amount):'',REQLOG_STATUS_[r.status]||r.status,r.decided_at?fmtJst_(r.decided_at):'',r.decided_by||'']) }); }
  return h+`</div>`;
}
// 速報PL（F1-b・2026-10-03）: GASの確定データ(DB_PL等)が届く前に、Supabaseの集計済み月次PL(kd_pl_monthly_summary)で
// 月次の店舗別PLを出す。勘定科目の内訳・手入力経費の細目は確定データ後に通常のPL画面へ切り替わる。
function viewPLFast_(){
  const m0=plMonthDate(); const y=m0.getFullYear(), m=m0.getMonth();
  const ym=y+'-'+String(m+1).padStart(2,'0');
  let h=`<div class="panel"><div class="panel-head"><div><h3>損益（速報・集計済み）</h3><div class="sub">月次の店舗別。勘定科目の内訳は確定データの読み込み後に通常のPL画面へ切り替わります</div></div><div>${ymSelect('plMonth', y, m)}</div></div>`;
  if(!D.plKd){ return h+`<div class="empty" style="padding:40px;text-align:center;color:#8c8375">⏳ 集計済みの損益を読み込み中…</div></div>`; }
  const sc=scopeStores();
  const rows=D.plKd.filter(r=>r.ym===ym&&sc.includes(r.store)).sort((a,b)=>b.sales-a.sales);
  if(!rows.length) return h+`<div class="empty" style="padding:40px;text-align:center;color:#8c8375">${esc(ym)} の集計済みデータがありません</div></div>`;
  const tot=rows.reduce((o,r)=>{ ['sales','costTotal','laborTotal','adManual','rent','other','gross','sga','op','pending'].forEach(k=>{ o[k]=(o[k]||0)+(r[k]||0); }); return o; },{});
  const pct=(n,d)=>d>0?(n/d*100).toFixed(1)+'%':'—';
  const line=(label,r,strong)=>`<tr${strong?' style="font-weight:700;background:#faf6ee"':''}><td>${esc(label)}</td><td>${yen(r.sales)}</td><td>${yen(r.costTotal)}<div class="mut" style="font-size:11px">${pct(r.costTotal,r.sales)}</div></td><td>${yen(r.laborTotal)}<div class="mut" style="font-size:11px">${pct(r.laborTotal,r.sales)}</div></td><td>${yen(r.adManual)}</td><td>${yen(r.rent)}</td><td>${yen(r.other)}</td><td>${yen(r.gross)}</td><td>${yen(r.sga)}</td><td style="color:${r.op<0?'#b5502f':'inherit'}">${yen(r.op)}<div class="mut" style="font-size:11px">${pct(r.op,r.sales)}</div></td></tr>`;
  h+=`<div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>売上</th><th>原価(F)</th><th>人件費(L)</th><th>広告</th><th>家賃</th><th>その他</th><th>粗利</th><th>販管費</th><th>営業利益</th></tr></thead><tbody>`;
  h+=line('合計',tot,true);
  rows.forEach(r=>{ h+=line(r.store,r,false); });
  h+=`</tbody></table></div>`;
  const last=rows.map(r=>r.computedAt).filter(Boolean).sort().pop();
  h+=`<div class="mut" style="font-size:11px;margin-top:8px">⚡ 集計済みデータ（最終集計 ${esc(last?fmtJst_(last):'—')}）。全社共通経費など一部は確定データの反映後に変わることがあります${tot.pending?'／精算書反映待ち '+yen(tot.pending):''}</div></div>`;
  return h;
}
function viewPL(){
  const sc=scopeStores(); const selN=selStoreName();
  // 複数店舗の自由選択（2026-08-23追加）。業態・ブランドでの自動グルーピングではなく、
  // S.plStoresにチェックした店舗名の配列をそのまま持たせているだけ。権限外の店舗が紛れないよう
  // scopeStores()との積を取る（アカウントの担当店舗変更などで選択が古くなった場合の保険）。
  const multiStores=(S.plStores&&S.plStores.length)?S.plStores.filter(n=>sc.includes(n)):null;
  const multiActive=!!(multiStores&&multiStores.length);
  const multiIsFullScope=multiActive&&multiStores.length===sc.length;
  const scopeSet=multiActive?new Set(multiStores):new Set(selN?[selN]:sc);
  // plAgg()の第2引数は「一部の店舗だけを見ているか（真＝全社共通経費を除外）」の真偽値として使う。
  // 複数選択でも、選んだ店舗が担当範囲の全店と一致しない限りは同じ扱い（一部の店舗に全社共通経費を
  // 丸ごと乗せると過大になるため）にする。
  const plAggFlag=multiActive?(multiIsFullScope?null:true):selN;
  const P=S.plPeriod||'month';
  const ref=D.refDate||new Date();
  // 期間の計算：月次（前月・前年同月比較）／年間（前年比較）／期間指定（直前の同じ長さ・前年同期比較）
  let mS,mE,pS,pE,yS,yE,ppS,ppE,mLabel,prevName='前月',showYoY=true,ctrlHtml='';
  if(P==='year'){
    const yy=+(S.plYear||ref.getFullYear());
    const endD=(yy===ref.getFullYear())?ref:new Date(yy,11,31);
    mS=dayMs(new Date(yy,0,1)); mE=dayMs(endD);
    pS=dayMs(new Date(yy-1,0,1)); pE=dayMs(sub1y(endD));
    yS=pS; yE=pE; showYoY=false; prevName='前年';
    mLabel=yy+'年（1/1〜'+(endD.getMonth()+1)+'/'+endD.getDate()+'）';
    const years=[...new Set(D.daily.map(x=>new Date(x.t).getFullYear()))].sort();
    if(!years.length) years.push(ref.getFullYear());
    ctrlHtml=`<select onchange="App.set('plYear',this.value)">${years.map(v=>`<option ${String(yy)===String(v)?'selected':''}>${v}</option>`).join('')}</select>`;
  } else if(P==='custom'){
    const pI=(s2)=>{const p2=String(s2).split('-');return new Date(+p2[0],+p2[1]-1,+p2[2]);};
    let s0=S.plStart?pI(S.plStart):addD(ref,-29), e0=S.plEnd?pI(S.plEnd):new Date(ref.getFullYear(),ref.getMonth(),ref.getDate());
    if(dayMs(s0)>dayMs(e0)){ const t=s0;s0=e0;e0=t; }
    mS=dayMs(s0); mE=dayMs(e0);
    const span=Math.round((mE-mS)/86400000)+1;
    pS=dayMs(addD(s0,-span)); pE=dayMs(addD(s0,-1));
    yS=dayMs(sub1y(s0)); yE=dayMs(sub1y(e0));
    prevName='前期間';
    mLabel=(s0.getMonth()+1)+'/'+s0.getDate()+'〜'+(e0.getMonth()+1)+'/'+e0.getDate();
    ctrlHtml=`${ymdSelect('plStart',S.plStart,'')} 〜 ${ymdSelect('plEnd',S.plEnd,'')}`;
  } else {
    const m0=plMonthDate(); const y=m0.getFullYear(), m=m0.getMonth();
    mS=dayMs(new Date(y,m,1)); mE=dayMs(new Date(y,m+1,0));
    pS=dayMs(new Date(y,m-1,1)); pE=dayMs(new Date(y,m,0));
    yS=dayMs(new Date(y-1,m,1)); yE=dayMs(new Date(y-1,m+1,0));
    ppS=dayMs(new Date(y,m-2,1)); ppE=dayMs(new Date(y,m-1,0));   // 入力漏れアラート用（前々月）
    mLabel=y+'年 '+(m+1)+'月';
    ctrlHtml=ymSelect('plMonth', y, m);
  }
  // W3②（2026-09-06）: PL新旧突合パネル用。月次表示のときだけ、表示中の年月とD.plSummaryFastの
  // 対象年月が一致するかを見る（過去月表示中に誤って別月と比較しないよう厳密一致にする）。
  const ckX=(!selN&&!multiActive)?ckPlStores_(sc,mS,mE):[];   // 営業中のCKでPLの行があるもの→全店の合計と店舗別の表に入れる
  ckX.forEach(n=>scopeSet.add(n));
  const curMonthYm_=(P==='month')?(()=>{ const m0=plMonthDate(); return m0.getFullYear()+'-'+String(m0.getMonth()+1).padStart(2,'0'); })():null;
  const isAll=!selN&&!multiActive&&sc.length===allStores().length;
  const scopeLabel=multiActive
    ? (multiIsFullScope?'全店合算（個別選択）':(multiStores.length<=3?multiStores.map(shortStore).join('・'):multiStores.length+'店舗を選択'))
    : (selN||(isAll?'全店合算':'担当店舗合算'));

  // 自動項目（売上・原価・人件費・広告）
  const cur=stat(scopeSet,mS,mE,null), prv=stat(scopeSet,pS,pE,null), lyr=stat(scopeSet,yS,yE,null);
  const adCur=adAgg(scopeSet,mS,mE,D.adPlExclude).ad, adPrv=adAgg(scopeSet,pS,pE,D.adPlExclude).ad, adLyr=adAgg(scopeSet,yS,yE,D.adPlExclude).ad;
  // 手入力経費（DB_PL・月次）※期間指定のときは「月初日が期間内の月」の分を計上
  const exCur=plAgg(scopeSet,plAggFlag,mS,mE,D.adPlExclude), exPrv=plAgg(scopeSet,plAggFlag,pS,pE,D.adPlExclude), exLyr=plAgg(scopeSet,plAggFlag,yS,yE,D.adPlExclude);
  // 2026-09-17（ユーザー指示）: PLの「売上高」にもデリバリー（ロケットナウ等）を合算する
  // （経営ダッシュボードのSslと同じ理由・レジに打っていないため二重計上の心配は無い）。
  // ただし「売上の中でデリバリーを別で分けて反映してほしい」との指示どおり、合算した値を
  // 使いつつ、売上高行の内訳としてデリバリー分を別行で見えるようにする（dvCur等）。
  const dvCur=(scopeSet,a,b)=>{ const s=segSplit(scopeSet,a,b,null); return s.hasV?s.vn:0; };
  const dvC=dvCur(scopeSet,mS,mE), dvP=dvCur(scopeSet,pS,pE), dvL=dvCur(scopeSet,yS,yE);
  const salesC=cur.sales+dvC, salesP=prv.sales+dvP, salesL=lyr.sales+dvL;

  // 区分の合成：F=自動仕入＋DB_PLのF行 ／ L=自動人件費＋L行 ／ A=DB_広告＋A行 ／ R=家賃 ／ O=他
  const costT=cur.cost+exCur.catTotal.F,  costP=prv.cost+exPrv.catTotal.F,  costL=lyr.cost+exLyr.catTotal.F;
  const laborT=cur.labor+exCur.catTotal.L, laborP=prv.labor+exPrv.catTotal.L, laborL=lyr.labor+exLyr.catTotal.L;
  const adT=adCur+exCur.catTotal.A,        adP=adPrv+exPrv.catTotal.A,        adL=adLyr+exLyr.catTotal.A;
  const gross=salesC-costT;
  const sga=laborT+adT+exCur.catTotal.R+exCur.catTotal.O;                   // 販管費計（人件費＋広告＋家賃＋他）
  const op=salesC-costT-sga;                                                // 営業利益
  const opPrv=salesP-costP-(laborP+adP+exPrv.catTotal.R+exPrv.catTotal.O);
  const opLyr=salesL-costL-(laborL+adL+exLyr.catTotal.R+exLyr.catTotal.O);
  const pct=(n)=>salesC>0?(n/salesC*100).toFixed(1)+'%':'—';
  const mom=(c,p)=>{ if(!(Math.abs(p)>0)) return {t:prevName+' —',cls:'mut'}; const d2=(c-p)/Math.abs(p)*100; return { t:prevName+'比 '+(d2>=0?'+':'▲')+Math.abs(d2).toFixed(1)+'%', cls:d2>=0?'up':'dn' }; };
  // 入力漏れアラート（2026-09-07追加）: 月次表示のときだけ、前々月・前月とも計上があった費目が
  // 今月¥0なら検出する（前月＝exPrvをそのまま流用し、前々月分だけ追加で取得）。
  const monthMissingAlerts_=(P==='month')?plDetectMissingItems_(plAgg(scopeSet,plAggFlag,ppS,ppE,D.adPlExclude), exPrv, exCur):[];

  let h=`<div class="ctrl-bar no-print">
    <div class="seg">${[['month','月次'],['year','年間'],['custom','期間指定']].map(([k,l])=>`<button class="${P===k?'on':''}" onclick="App.set('plPeriod','${k}')">${l}</button>`).join('')}</div>
    ${ctrlHtml}
    ${canUse('plInput')&&!PL_ENTRIES_INPUT_?`<button class="icon-btn primary" onclick="App.openPlInput()">✎ 経費を入力</button>`:''}
    ${isAdminRole()?`<button class="icon-btn primary" onclick="App.openPlGrid()" title="Supabaseに直接保存する表形式の入力画面（年月が空の行は保存できません）">📝 PL入力（表）</button>`:''}
    ${canUse('plInput')&&(!PL_ENTRIES_INPUT_||isAdminRole())?`<button class="icon-btn" onclick="App.openMfImport()">📥 MF取込</button>`:''}
    ${canUse('spot')?`<button class="icon-btn" onclick="App.openSpotInput()">＋ スポット人件費</button>`:''}
    ${canUse('spot')?`<button class="icon-btn" onclick="App.syncSpotPl()" title="スポット人件費の入力・削除をPLへ今すぐ反映します（普段は毎日AM5:00に自動実行）">🔄 スポット人件費をPLへ反映</button>`:''}
    ${isAdminRole()?`<button class="icon-btn" onclick="App.openCostTransfer()" title="店舗間で仕入れ（原価）を移動し、両店の原価率に反映します">🔀 仕入れ移動</button>`:''}
    ${isAdminRole()?`<button class="icon-btn" onclick="App.openCostTransferAdmin()" title="現場向け公開フォームからの申請を承認／却下、フォームの商品・単価、公開リンクを管理します">📋 現場フォーム管理${D.ctPendingCount?` <span class="badge ng">${D.ctPendingCount}</span>`:''}</button>`:''}
    ${isAdminRole()?`<button class="icon-btn" onclick="App.plCleanupLegacyCombined()" title="勘定科目/補助科目の分離バグ修正前に結合形式のまま計上されていた古い行が残っていないか確認します（表示のみ・削除はしません。担当Cからの申し送り・一時的な機能）">🔎 古いPL行の残存チェック（一時）</button>`:''}
    <span class="period-label">損益（${mLabel} ／ ${esc(scopeLabel)}）</span></div>`
    +(multiActive
      ? `<div class="store-pick no-print"><span class="sp-lb">🏪 店舗（個別選択）</span><button class="icon-btn" onclick="App.openPlStorePick()">${multiStores.length}店舗を選択中・変更</button><button class="icon-btn" onclick="App.clearPlStorePick()">選択解除</button></div>`
      : storeSegHtml()+`<div class="store-pick no-print"><button class="icon-btn" onclick="App.openPlStorePick()">🏪 複数店舗を選んで合算</button></div>`);
  h+=plMissingAlertHtml_(monthMissingAlerts_, '前々月・前月とも計上のあった費目が、今月は¥0になっています');
  if(selN===HQ_LABEL_&&!multiActive) h+=`<div class="note-box">本社＝${esc(hqEachNames_().length?hqEachNames_().map(hqLabel_).join('」「'):'N-Style 本社」「トーホー 本社')}の行をまとめた表示です（家賃・役員報酬・請求書・本社に割り振った人件費など）。平均・順位には入れません。${exCur.hqLaborUnknown?'<br><b>本社に割り振った人件費は、いま読み込めていないため入っていません（0円ではありません）。</b>':''}</div>`;
  if(selN&&selN!==HQ_LABEL_&&isHqName_(selN)&&!multiActive) h+=`<div class="note-box">${esc(hqLabel_(selN))}＝この本社だけの表示です（家賃・役員報酬・請求書・この本社に割り振った人件費など）。平均・順位には入れません。${exCur.hqLaborUnknown?'<br><b>この本社に割り振った人件費は、いま読み込めていないため入っていません（0円ではありません）。</b>':''}</div>`;
  if(P==='month'&&selN&&!multiActive) h+=adExcludeToggleHtml_(selN, curMonthYm_, D.pl.some(r=>String(r.store).trim()===selN && r.item==='媒体販促費（自動）' && r.t>=mS && r.t<=mE), adAgg(scopeSet,mS,mE).ad>0);
  // 2026-08-22追加: 売上/原価/人件費(stat())とDB_PL手入力経費(plAgg())の両方がBQトグルの対象
  if(isAdminRole()&&S.useBqDaily) h+=`<div class="mut" style="font-size:11px;margin:2px 0 8px">🧪 データ元: BigQuery（推移分析タブのトグルで切替）${D.plBqLoading?' ・PL読込中…':''}${D.plBqErr?` ・PL取得エラー: ${esc(D.plBqErr)}`:''}${D.loanBqLoading?' ・返済元金読込中…':''}${D.loanBqErr?` ・返済元金取得エラー: ${esc(D.loanBqErr)}`:''}</div>`;
  h+=bqFallbackNote_('PL');

  // KPIカード
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">売上高</div><div class="vl">${yen(salesC)}</div><div class="yy ${mom(salesC,salesP).cls}">${mom(salesC,salesP).t}${dvC?'／うちデリバリー '+yen(dvC):''}</div></div>
    <div class="kpi"><div class="lb">売上総利益（粗利）</div><div class="vl">${yen(gross)}</div><div class="yy">${pct(gross)}</div></div>
    <div class="kpi"><div class="lb">販管費計（人件費＋広告＋家賃＋他）</div><div class="vl">${yen(sga)}</div><div class="yy">${pct(sga)}</div></div>
    <div class="kpi"><div class="lb">営業利益</div><div class="vl" style="color:${op>=0?'#4c7d5c':'#b5502f'}">${yen(op)}</div><div class="yy ${mom(op,opPrv).cls}">${pct(op)} ／ ${mom(op,opPrv).t}</div></div>
  </div>`;

  // 簡易キャッシュフロー相当の計算（A-5・2026-08-26追加の式をそのまま踏襲）:
  // 営業利益－法人税等(既定34%・設定変更可)＝当期純利益、＋減価償却費＝税引後CF、－返済元金＝営業CF。
  // 返済元金はPL費用（DB_PL）には一切含めていない（勘定科目区分がF/L/A/R以外だと
  // plAgg()で一律O区分に丸められ販管費計・営業利益を汚してしまうため、専用シートに分離）。
  // 2026-09-07: 独立した「簡易キャッシュフロー」パネルはユーザー指示により廃止し、下のPL表（年間は
  // plMonthlyMatrixHtml_・単月/期間指定はこの下のrows）に当期純利益～営業CFの行として統合した
  // （年間PL側に同じ内容が既にあり、単月側にも同じ行を追加したことで重複表示が不要になったため）。
  const depCur=exCur.byCat.O['減価償却費']||0, depPrv=exPrv.byCat.O['減価償却費']||0, depLyr=exLyr.byCat.O['減価償却費']||0;
  const principalCur=loanPrincipalAgg(scopeSet,plAggFlag,mS,mE).total, principalPrv=loanPrincipalAgg(scopeSet,plAggFlag,pS,pE).total, principalLyr=loanPrincipalAgg(scopeSet,plAggFlag,yS,yE).total;
  const taxCur=op>0?op*D.taxRate:0, taxPrv=opPrv>0?opPrv*D.taxRate:0, taxLyr=opLyr>0?opLyr*D.taxRate:0;
  const netIncomeCur=op-taxCur, netIncomePrv=opPrv-taxPrv, netIncomeLyr=opLyr-taxLyr;
  const afterTaxCfCur=netIncomeCur+depCur, afterTaxCfPrv=netIncomePrv+depPrv, afterTaxCfLyr=netIncomeLyr+depLyr;
  const opCfCur=afterTaxCfCur-principalCur, opCfPrv=afterTaxCfPrv-principalPrv, opCfLyr=afterTaxCfLyr-principalLyr;

  // DB_PL未接続/当月データなしの案内（未受信か・受信したが取り込めないかを明示）
  const plReceived=(D.receivedKeys||[]).some(k=>isPLKey(k));
  const plLive=!!(S.auth&&S.auth.token);
  if(!D.pl.length){
    const diag=D.diag&&D.diag['PL'];
    let cause='';
    if(plLive&&plReceived&&diag&&diag.indexOf('OK')!==0){
      cause=`<b style="color:#b5502f">⚠ 「DB_PL」シートは受信しましたが取り込めていません。</b> 取込結果：${esc(diag)}<br>
        1行目の見出しに <code>年月</code>・<code>勘定科目</code>・<code>金額</code> が含まれているか、2行目以降の年月が <code>2026/07</code> 形式かを確認してください。<br>`;
    } else if(plLive&&!plReceived){
      cause=`<b style="color:#b5502f">⚠ 「DB_PL」シートを受信できていません。</b><br>
        チェック：①タブ名が正確に <code>DB_PL</code>（DBのあとに半角アンダーバー「_」、PLは半角大文字）か　②別名のタブなら「接続設定」に <code>pl</code> キーで実シート名を登録し「有効」を<code>TRUE</code>に　③保存後1分待つ／「↻更新」<br>
        受信済みキー：${esc((D.receivedKeys||[]).join(' , ')||'なし')}<br>`;
    } else {
      cause=`<b>経費（家賃・水光熱費など）はまだ未接続です。</b>下のPLは自動取得できる項目（売上・原価・人件費・広告費）のみで計算しています。<br>`;
    }
    h+=`<div class="note-box no-print" style="${plLive&&(!plReceived||(diag&&diag.indexOf('OK')!==0))?'border-color:#e8cfc2;background:#faf0ec':''}">
      ${cause}
      スプレッドシートの <code>DB_PL</code> タブに、1行目 <code>年月 / 店舗名 / 勘定科目 / 区分 / 金額 / メモ</code>、2行目以降に
      <code>2026/07 ｜ 鳥一代 本店 ｜ 家賃 ｜ R ｜ 450000</code> のように月次経費を入力すると自動で反映されます。<br>
      区分: <b>F</b>=仕入れ ／ <b>L</b>=人件費 ／ <b>A</b>=広告 ／ <b>R</b>=家賃 ／ <b>O</b>=他（店舗名空欄＝全社共通経費）</div>`;
  } else if(!exCur.total){
    h+=`<div class="note-box no-print">${mLabel}分の経費（DB_PL）はまだ入力されていません。売上・原価・人件費・広告費のみで計算しています。</div>`;
  }

  // ---- 月別損益（45日超の期間指定のとき：合計ではなく月別で見せる） ----
  // 2026-09-07: P==='year'のときは下のplMonthlyMatrixHtml_（MF会計の月次推移表と同じ形式・
  // 勘定科目ごとの内訳つき）に一本化したため、この単純な月別×区分合計表はcustom（期間指定）専用にした。
  const spanDays=Math.round((mE-mS)/86400000)+1;
  if(P==='custom'&&spanDays>45){
    const mrows=[]; let mCur=new Date(new Date(mS).getFullYear(),new Date(mS).getMonth(),1);
    const multiYear=new Date(mS).getFullYear()!==new Date(mE).getFullYear();
    while(dayMs(mCur)<=mE){
      const a2=Math.max(dayMs(mCur),mS), b2=Math.min(dayMs(new Date(mCur.getFullYear(),mCur.getMonth()+1,0)),mE);
      const c2=stat(scopeSet,a2,b2,null);
      const p2=plAgg(scopeSet,plAggFlag,a2,b2,D.adPlExclude);
      const ad2=adAgg(scopeSet,a2,b2,D.adPlExclude).ad+p2.catTotal.A;
      const s2seg=segSplit(scopeSet,a2,b2,null), sales2=c2.sales+(s2seg.hasV?s2seg.vn:0);  // 2026-09-17: デリバリー合算
      const cost2=c2.cost+p2.catTotal.F, labor2=c2.labor+p2.catTotal.L;
      const g2=sales2-cost2, rent2=p2.catTotal.R, oth2=p2.catTotal.O;
      mrows.push({ label:(multiYear?String(mCur.getFullYear()).slice(2)+'/':'')+(mCur.getMonth()+1)+'月',
        sales:sales2, cost:cost2, gross:g2, labor:labor2, ad:ad2, rent:rent2, oth:oth2, op:g2-labor2-ad2-rent2-oth2 });
      mCur=new Date(mCur.getFullYear(),mCur.getMonth()+1,1);
    }
    h+=`<div class="panel"><div class="panel-head"><div><h3>月別損益（${mLabel} ／ ${esc(scopeLabel)}）</h3>
      <div class="sub">売上高〜営業利益を月ごとに表示（区分F/L/Aの手入力分も各月に合算）</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>月</th><th>売上高</th><th>原価(F)</th><th>粗利</th><th>人件費(L)</th><th>広告費(A)</th><th>家賃(R)</th><th>他(O)</th><th>営業利益</th><th>利益率</th></tr></thead><tbody>`;
    const expM=[];
    const vfmt=(n)=>n===0?'—':(n<0?'▲'+yen(-n).slice(1):yen(n));
    mrows.forEach(r2=>{
      const orate=r2.sales>0?(r2.op/r2.sales*100).toFixed(1)+'%':'—';
      h+=`<tr><td>${esc(r2.label)}</td><td>${vfmt(r2.sales)}</td><td>${vfmt(r2.cost)}</td><td>${vfmt(r2.gross)}</td><td>${vfmt(r2.labor)}</td><td>${vfmt(r2.ad)}</td><td>${vfmt(r2.rent)}</td><td>${vfmt(r2.oth)}</td>
        <td class="${r2.op>=0?'pos':'neg'}" style="font-weight:700">${r2.op<0?'▲'+yen(-r2.op).slice(1):yen(r2.op)}</td><td class="${r2.op>=0?'pos':'neg'}">${orate}</td></tr>`;
      expM.push([r2.label,Math.round(r2.sales),Math.round(r2.cost),Math.round(r2.gross),Math.round(r2.labor),Math.round(r2.ad),Math.round(r2.rent),Math.round(r2.oth),Math.round(r2.op),orate]);
    });
    const tt=mrows.reduce((o,r2)=>{ o.sales+=r2.sales;o.cost+=r2.cost;o.gross+=r2.gross;o.labor+=r2.labor;o.ad+=r2.ad;o.rent+=r2.rent;o.oth+=r2.oth;o.op+=r2.op; return o; },{sales:0,cost:0,gross:0,labor:0,ad:0,rent:0,oth:0,op:0});
    h+=`<tr class="total"><td>合計</td><td>${yen(tt.sales)}</td><td>${yen(tt.cost)}</td><td>${yen(tt.gross)}</td><td>${yen(tt.labor)}</td><td>${yen(tt.ad)}</td><td>${yen(tt.rent)}</td><td>${yen(tt.oth)}</td>
      <td class="${tt.op>=0?'pos':'neg'}">${tt.op<0?'▲'+yen(-tt.op).slice(1):yen(tt.op)}</td><td>${tt.sales>0?(tt.op/tt.sales*100).toFixed(1)+'%':'—'}</td></tr>`;
    h+=`</tbody></table></div></div>`;
    EXPORT.push({ title:'月別損益（'+mLabel+'／'+scopeLabel+'）', headers:['月','売上高','原価(F)','粗利','人件費(L)','広告費(A)','家賃(R)','他(O)','営業利益','利益率'], rows:expM });
  }

  // 2026-09-07（ユーザー要望）: 年間PL表示のときは、Money Forward会計の月次推移表と同じ見た目の
  // マトリクス（plMonthlyMatrixHtml_）に置き換える。月次/期間指定PL表は無改修のまま。
  if(P==='year'){
    h+=plMonthlyMatrixHtml_(scopeSet, plAggFlag, sc, selN, multiActive, multiStores, scopeLabel);
  } else {
  // ---- PL表（区分ごとにセクション表示: F=原価 / L=人件費 / A=広告 / R=家賃 / O=他） ----
  const rows=[];   // {name, c, p, l, indent, bold, line, profit}
  // 補助科目の開閉状態（2026-08-23追加）。既定は閉じた状態。S.plExpandAllで一括展開。
  const plExpAll=!!S.plExpandAll;
  const plExpSet=new Set(S.plExpandedItems||[]);
  let plAnyHasSub=false;
  // 区分内の勘定科目を行として追加（当期・前期・前年同期を突き合わせ）。補助科目があれば行頭に▶/▼を出し、
  // 開いているときだけ内訳行を続けて追加する（集計値＝勘定科目行の当期/前期/前年同期は不変）。
  const pushCatItems=(cat)=>{
    const keys=[...new Set([].concat(Object.keys(exCur.byCat[cat]),Object.keys(exPrv.byCat[cat]),Object.keys(exLyr.byCat[cat])))]
      .sort((a2,b2)=>(exCur.byCat[cat][b2]||0)-(exCur.byCat[cat][a2]||0));
    keys.forEach(it=>{
      const subKeysAll=new Set([...Object.keys(exCur.bySub[cat][it]||{}),...Object.keys(exPrv.bySub[cat][it]||{}),...Object.keys(exLyr.bySub[cat][it]||{})]);
      subKeysAll.delete('');
      const hasSub=subKeysAll.size>0;
      if(hasSub) plAnyHasSub=true;
      const subKey=cat+'|'+it;
      const isOpen=hasSub&&(plExpAll||plExpSet.has(subKey));
      rows.push({name:it, c:-(exCur.byCat[cat][it]||0), p:-(exPrv.byCat[cat][it]||0), l:-(exLyr.byCat[cat][it]||0), indent:true, editItem:it, hasSub, subKey, isOpen});
      if(isOpen){
        const curSub=exCur.bySub[cat][it]||{}, prvSub=exPrv.bySub[cat][it]||{}, lyrSub=exLyr.bySub[cat][it]||{};
        [...subKeysAll].sort((a2,b2)=>(curSub[b2]||0)-(curSub[a2]||0)).forEach(sn=>{
          rows.push({name:sn, c:-(curSub[sn]||0), p:-(prvSub[sn]||0), l:-(lyrSub[sn]||0), indent2:true});
        });
        if((curSub['']||prvSub['']||lyrSub[''])){
          rows.push({name:'（補助科目なし）', c:-(curSub['']||0), p:-(prvSub['']||0), l:-(lyrSub['']||0), indent2:true});
        }
      }
    });
    return keys.length;
  };
  // 区分ごとの「計」行を見出し兼トグルにして、内訳（自動連携＋手入力）はクリックしたときだけ展開する
  // （2026-08-23追加。それまでは常に内訳が全部開いた状態だった）。F/L/Aは自動連携の内訳が必ずあるので
  // 常にトグル可能、R/Oは手入力（DB_PL）がある場合だけトグルを出す。
  const catHasManual=(cat)=>Object.keys(exCur.byCat[cat]).length>0||Object.keys(exPrv.byCat[cat]).length>0||Object.keys(exLyr.byCat[cat]).length>0;

  { // ---- 売上高（2026-09-17追加: デリバリー=ロケットナウ等を合算しつつ内訳を別行で表示） ----
    const key='CAT:SALES', hasDv=!!(dvC||dvP||dvL), open=hasDv;   // 2026-10-13: デリバリーがある店舗は売上高の内訳（補助科目：デリバリー売上）を常に表示
    if(hasDv) plAnyHasSub=true;
    rows.push({name:'売上高', c:salesC, p:salesP, l:salesL, bold:true, hasSub:hasDv, subKey:key, isOpen:open});
    if(open){
      rows.push({name:'店舗売上（レジ実績）', c:cur.sales, p:prv.sales, l:lyr.sales, indent:true});
      rows.push({name:'デリバリー売上（補助科目・ロケットナウ等）', c:dvC, p:dvP, l:dvL, indent:true});
    }
  }

  { // ---- F: 売上原価 ----
    const key='CAT:F', open=plExpAll||plExpSet.has(key); plAnyHasSub=true;
    rows.push({name:'売上原価計（F）', c:-costT, p:-costP, l:-costL, bold:true, hasSub:true, subKey:key, isOpen:open});
    if(open){ rows.push({name:'仕入（自動連携）', c:-cur.cost, p:-prv.cost, l:-lyr.cost, indent:true}); pushCatItems('F'); }
  }
  rows.push({name:'売上総利益（粗利）', c:gross, p:salesP-costP, l:salesL-costL, bold:true, line:true});

  { // ---- L: 人件費 ----
    const key='CAT:L', open=plExpAll||plExpSet.has(key); plAnyHasSub=true;
    rows.push({name:'人件費計（L）', c:-laborT, p:-laborP, l:-laborL, bold:true, hasSub:true, subKey:key, isOpen:open});
    if(open){
      if(D.hasLaborSplit){
        rows.push({name:'人件費（社員給与・賞与）', c:-cur.empBase, p:-prv.empBase, l:-lyr.empBase, indent:true});
        rows.push({name:'法定福利費（自動連携）', c:-cur.welfare, p:-prv.welfare, l:-lyr.welfare, indent:true});
        rows.push({name:'通勤手当（自動連携）', c:-cur.commute, p:-prv.commute, l:-lyr.commute, indent:true});
      } else {
        rows.push({name:'人件費（社員・自動連携）', c:-cur.emp, p:-prv.emp, l:-lyr.emp, indent:true});
      }
      rows.push({name:'人件費（アルバイト・自動連携）', c:-cur.pa, p:-prv.pa, l:-lyr.pa, indent:true});
      pushCatItems('L');
    }
  }

  { // ---- A: 広告宣伝費 ----
    const key='CAT:A', open=plExpAll||plExpSet.has(key); plAnyHasSub=true;
    rows.push({name:'広告宣伝費計（A）', c:-adT, p:-adP, l:-adL, bold:true, hasSub:true, subKey:key, isOpen:open});
    if(open){ rows.push({name:'広告費（DB_広告・自動連携）', c:-adCur, p:-adPrv, l:-adLyr, indent:true}); pushCatItems('A'); }
  }

  { // ---- R: 家賃（自動連携なし・手入力のみ） ----
    const key='CAT:R', hasDetail=catHasManual('R'), open=hasDetail&&(plExpAll||plExpSet.has(key));
    if(hasDetail) plAnyHasSub=true;
    rows.push({name:'家賃計（R）', c:-exCur.catTotal.R, p:-exPrv.catTotal.R, l:-exLyr.catTotal.R, bold:true, hasSub:hasDetail, subKey:key, isOpen:open});
    if(open) pushCatItems('R');
  }

  { // ---- O: その他経費（自動連携なし・手入力のみ） ----
    const key='CAT:O', hasDetail=catHasManual('O'), open=hasDetail&&(plExpAll||plExpSet.has(key));
    if(hasDetail) plAnyHasSub=true;
    rows.push({name:'その他経費計（O）', c:-exCur.catTotal.O, p:-exPrv.catTotal.O, l:-exLyr.catTotal.O, bold:true, hasSub:hasDetail, subKey:key, isOpen:open});
    if(open) pushCatItems('O');
  }

  rows.push({name:'販管費計（L＋A＋R＋O）', c:-sga, p:-(laborP+adP+exPrv.catTotal.R+exPrv.catTotal.O), l:-(laborL+adL+exLyr.catTotal.R+exLyr.catTotal.O), bold:true, line:true});
  rows.push({name:'営業利益', c:op, p:opPrv, l:opLyr, bold:true, line:true, profit:true});
  // 2026-09-07追加（ユーザー指示・簡易キャッシュフローパネル廃止に伴う統合）: ラベル側に＋／－の
  // 意味を持たせ、値は常に正の実額で表示する（年間PL・plMonthlyMatrixHtml_と表記を揃える）。
  rows.push({name:'－ 法人税等（'+(D.taxRate*100).toFixed(1)+'%）', c:-taxCur, p:-taxPrv, l:-taxLyr});
  rows.push({name:'当期純利益', c:netIncomeCur, p:netIncomePrv, l:netIncomeLyr, bold:true, line:true, profit:true});
  rows.push({name:'＋ 減価償却費', c:depCur, p:depPrv, l:depLyr});
  rows.push({name:'税引後CF', c:afterTaxCfCur, p:afterTaxCfPrv, l:afterTaxCfLyr, bold:true, line:true, profit:true});
  rows.push({name:'－ 銀行返済元金', c:-principalCur, p:-principalPrv, l:-principalLyr});
  rows.push({name:'営業CF', c:opCfCur, p:opCfPrv, l:opCfLyr, bold:true, line:true, profit:true});

  const plTitle=(P==='year'?'年間PL':P==='custom'?'期間PL':'月次PL');
  // 最右列は常に「前年比」。月次/期間指定は前年同期(r2.l)、年間は前年(r2.p)を基準にする
  const yoyBase=(r2)=>showYoY?r2.l:r2.p;
  const cmp=(c,base)=>{ if(!(Math.abs(base)>0)) return {t:'—',cls:'mut'}; const d2=(c-base)/Math.abs(base)*100; return {t:(d2>=0?'+':'▲')+Math.abs(d2).toFixed(1)+'%', cls:d2>=0?'up':'dn'}; };
  h+=`<div class="panel"><div class="panel-head"><div><h3>${plTitle}（${mLabel} ／ ${esc(scopeLabel)}）</h3>
    <div class="sub">売上・原価・人件費＝分析_日別店舗 ／ 広告費＝DB_広告 ／ その他経費＝DB_PL（自動連携）${P==='custom'?' ／ ※経費は月単位のため、月初日が期間内の月分を計上':''} ／ 営業利益より下は法人税等(${(D.taxRate*100).toFixed(1)}%)を引いた当期純利益～営業CFまで表示${isAdminRole()?` ・<a href="javascript:void(0)" onclick="App.editPlTaxRate()">税率を変更</a>`:''}${plAggFlag?'（減価償却費・銀行返済元金は全社共通ぶんを含まず、この店舗の分のみ）':''}</div></div>
    ${plAnyHasSub?`<div class="no-print"><button class="icon-btn" style="font-size:11px" onclick="App.plExpandAllSub()">▼ すべて展開</button> <button class="icon-btn" style="font-size:11px" onclick="App.plCollapseAllSub()">▶ すべて折りたたむ</button></div>`:''}</div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>項目</th><th>当期</th><th>売上比</th><th>${prevName}</th>${showYoY?'<th>前年同期</th>':''}<th>前年比</th></tr></thead><tbody>`;
  const expP=[];
  rows.forEach(r2=>{
    const v=(n)=>n===0?'—':(n<0?'▲'+yen(-n).slice(1):yen(n));
    const yc=cmp(r2.c,yoyBase(r2));
    const color=r2.profit?(r2.c>=0?'color:#4c7d5c;font-weight:700':'color:#b5502f;font-weight:700'):'';
    const pad=r2.indent2?'padding-left:40px;':(r2.indent?'padding-left:24px;':'');
    const toggle=r2.hasSub?`<span class="no-print" style="cursor:pointer;display:inline-block;width:14px" onclick="App.togglePlSub('${esc(r2.subKey)}')">${r2.isOpen?'▼':'▶'}</span>`:'';
    h+=`<tr class="${r2.line?'total':''}"><td style="${pad}${r2.bold?'font-weight:700':''}${r2.indent2?'color:var(--mut)':''}">${toggle}${esc(r2.name)}${r2.editItem&&P==='month'?` <button class="icon-btn no-print" style="padding:1px 7px;font-size:10px;margin-left:6px" data-i="${esc(r2.editItem)}" onclick="App.openPlItemEdit(this.dataset.i)">編集</button>`:''}</td>
      <td style="${color}">${v(r2.c)}</td><td class="mut">${pct(Math.abs(r2.c))}</td>
      <td class="mut">${v(r2.p)}</td>${showYoY?`<td class="mut">${v(r2.l)}</td>`:''}
      <td class="${yc.cls==='up'?'pos':yc.cls==='dn'?'neg':'mut'}">${yc.t}</td></tr>`;
    expP.push(showYoY?[r2.name,Math.round(r2.c),pct(Math.abs(r2.c)),Math.round(r2.p),Math.round(r2.l)]
                     :[r2.name,Math.round(r2.c),pct(Math.abs(r2.c)),Math.round(r2.p)]);
  });
  h+=`</tbody></table></div></div>`;
  EXPORT.push({ title:plTitle+'（'+mLabel+'／'+scopeLabel+'）', headers:showYoY?['項目','当期','売上比',prevName,'前年同期']:['項目','当期','売上比',prevName], rows:expP });
  }

  // ---- 店舗別PL比較（全店/合算表示・複数店舗の個別選択のときのみ） ----
  if(!selN&&sc.length>1){
    const cmpStores=multiActive?multiStores:sc.concat(ckX);
    h+=`<div class="panel"><div class="panel-head"><div><h3>店舗別 損益比較（${mLabel}）</h3><div class="sub">行クリックで店舗のPLへ ／ 共通経費（店舗名空欄）は含みません${multiActive?'／選択中の'+cmpStores.length+'店舗のみ表示':''}</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>売上高</th><th>粗利</th><th>人件費</th><th>広告費</th><th>家賃・他経費</th><th>営業利益</th><th>利益率</th></tr></thead><tbody>`;
    const expC=[]; let tS=0,tG=0,tL=0,tA=0,tE=0,tO=0;
    cmpStores.forEach(nm=>{
      const s1=new Set([nm]);
      const c1=stat(s1,mS,mE,null);
      const p1=plAgg(s1,nm,mS,mE,D.adPlExclude);
      const dv1seg=segSplit(s1,mS,mE,null), sales1=c1.sales+(dv1seg.hasV?dv1seg.vn:0);  // 2026-09-17: デリバリー合算
      const a1=adAgg(s1,mS,mE,D.adPlExclude).ad + p1.catTotal.A;           // 広告費 = DB_広告 + DB_PLのA区分
      const l1=c1.labor + p1.catTotal.L;                     // 人件費 = 自動 + L区分
      const g1=sales1 - (c1.cost + p1.catTotal.F);           // 粗利 = 売上 - (自動仕入 + F区分)
      const e1=p1.catTotal.R + p1.catTotal.O;                // 経費 = 家賃 + 他
      const o1=g1-l1-a1-e1;
      tS+=sales1;tG+=g1;tL+=l1;tA+=a1;tE+=e1;tO+=o1;
      const orate=sales1>0?(o1/sales1*100).toFixed(1)+'%':'—';
      const isCk=ckX.indexOf(nm)>=0;   // CKは店ごとのPLへ移れない(売上の店ではない)・平均や順位には入れない
      h+=`<tr class="${isCk?'':'click'}"${isCk?'':` onclick="App.plDrillStore(this.dataset.n)"`} data-n="${esc(nm)}"><td>${isCk?esc(nm)+'<div class="mut" style="font-size:11px">平均・順位には入れません</div>':shortStoreTd(nm)}</td><td>${yen(sales1)}</td><td>${yen(g1)}</td><td>${yen(l1)}</td><td>${yen(a1)}</td><td>${yen(e1)}</td>
        <td class="${o1>=0?'pos':'neg'}" style="font-weight:700">${o1<0?'▲'+yen(-o1).slice(1):yen(o1)}</td><td class="${o1>=0?'pos':'neg'}">${orate}</td></tr>`;
      expC.push([nm,Math.round(sales1),Math.round(g1),Math.round(l1),Math.round(a1),Math.round(e1),Math.round(o1),orate]);
    });
    const hqA=hqAgg_(mS,mE), showHq=!multiActive&&(hqA.has||(hqA.laborUnknown&&!!(D.pl&&D.pl.length)));
    h+=`<tr class="total"><td>${showHq?(ckX.length?'店の合計（セントラルキッチンを含む・本社を除く）':'店の合計（今までと同じ）'):'合計'}</td><td>${yen(tS)}</td><td>${yen(tG)}</td><td>${yen(tL)}</td><td>${yen(tA)}</td><td>${yen(tE)}</td>
      <td class="${tO>=0?'pos':'neg'}">${tO<0?'▲'+yen(-tO).slice(1):yen(tO)}</td><td>${tS>0?(tO/tS*100).toFixed(1)+'%':'—'}</td></tr>`;
    if(showHq){
      const hG=-hqA.F, hO=hG-hqA.L-hqA.A-hqA.E;
      const aS=tS, aG=tG+hG, aL=tL+hqA.L, aA=tA+hqA.A, aE=tE+hqA.E, aO=tO+hO;
      const ny=(x)=>x<0?'▲'+yen(-x).slice(1):yen(x);
      const unk=hqA.laborUnknown, UNK='<span class="mut" title="本社に割り振った人件費を読み込めていません（0円ではありません）">確認できません</span>';
      h+=`<tr><td>本社（記録のある分）</td><td>—</td><td>${ny(hG)}</td><td>${unk?UNK:yen(hqA.L)}</td><td>${yen(hqA.A)}</td><td>${yen(hqA.E)}</td><td class="neg">${unk?UNK:ny(hO)}</td><td class="mut">—</td></tr>
        <tr class="total"><td>会社全体（本社を引いたあと）${unk?'<div class="mut" style="font-weight:400;font-size:11px">人件費の一部（本社分）を確認できません</div>':''}</td><td>${yen(aS)}</td><td>${yen(aG)}</td><td>${yen(aL)}${unk?'<span class="mut">＋</span>':''}</td><td>${yen(aA)}</td><td>${yen(aE)}</td><td class="${aO>=0?'pos':'neg'}">${ny(aO)}${unk?'<span class="mut" title="本社の人件費を除いた値です">※</span>':''}</td><td>${aS>0?(aO/aS*100).toFixed(1)+'%':'—'}${unk?'<span class="mut">※</span>':''}</td></tr>`;
      const X='※本社の人件費を除く';   // 読めないときのCSVは、数字の横に注記を付ける（画面と同じ）
      expC.push(['本社（記録のある分）',0,Math.round(hG),unk?'確認できません':Math.round(hqA.L),Math.round(hqA.A),Math.round(hqA.E),unk?'確認できません':Math.round(hO),'—']);
      expC.push(['会社全体（本社を引いたあと）'+(unk?'（人件費の一部＝本社分を確認できません）':''),Math.round(aS),Math.round(aG),unk?(Math.round(aL)+X):Math.round(aL),Math.round(aA),Math.round(aE),unk?(Math.round(aO)+X):Math.round(aO),aS>0?(aO/aS*100).toFixed(1)+'%'+(unk?X:''):'—']);
    }
    h+=`</tbody></table></div>${showHq?`<div class="sub" style="padding:6px 12px 10px">本社の費用は、<b>本社あての請求書と、本社に割り振った人件費${hqA.officer>0?'、役員報酬（入れた分）':''}だけ</b>です。<b>${hqA.officer>0?'家賃は入っていません（役員報酬は、入っている月だけです）':'家賃・役員報酬は入っていません'}</b>（あとから足します）。店ごとの利益は今までどおりで、「店の合計」も変わりません。${hqA.laborUnknown?'<br><b>本社に割り振った人件費は、いま読み込めていないため入っていません（0円ではありません）。※は本社の人件費を除いた値です。</b>':''}</div>`:''}</div>`;
    EXPORT.push({ title:'店舗別損益比較（'+mLabel+'）', headers:['店舗','売上高','粗利','人件費','広告費','経費','営業利益','利益率'], rows:expC });
  }

  // ---- 選択店舗ごとのPL（複数店舗を個別選択している・2店舗以上のときのみ。2026-09-23追加） ----
  if(multiActive&&multiStores.length>1) h+=plStorePanelsHtml_(multiStores, mS,mE,pS,pE,yS,yE, prevName, showYoY, mLabel);

  h+=plShadowCompareNote_(sc, mS, mE, curMonthYm_);

  // ---- 未突合のPL店舗名 ----
  const umKeys=Object.keys(exCur.unmatched).filter(k=>!(!selN&&sc.length>1&&!multiActive&&isHqName_(k)));   // 本社は上の比較表に出すので、ここには出さない
  if(umKeys.length){
    h+=`<div class="panel"><div class="panel-head"><div><h3 style="color:#b5502f">⚠ 売上店舗と一致しなかったPL店舗名（${mLabel}）</h3>
      <div class="sub">下の店舗名は売上側と一致せず、上のPLに含まれていません。DB_店舗名対応（統合）または DB_店舗親子（サブブランド）で紐づけできます</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>DB_PLの店舗名</th><th>金額（当月）</th></tr></thead><tbody>`;
    umKeys.sort((a2,b2)=>exCur.unmatched[b2]-exCur.unmatched[a2]).forEach(nm=>{ h+=`<tr><td>${esc(nm)}</td><td>${yen(exCur.unmatched[nm])}</td></tr>`; });
    h+=`</tbody></table></div></div>`;
  }
  return h;
}

/* ---------------- 口コミ ---------------- */
/* =====================================================================
 * 週報（火曜〜翌月曜。提出＝翌火16時 / FB＝翌水16時）
 * 数値（売上・ダイニー）は自動反映。フォーマットは DB_週報テンプレート で変えられる。
 * ===================================================================== */
const WK_DUE_HOUR=16;
// 日付を含む「火曜始まりの週」の火曜日
function wkStart(d){ const x=new Date(d.getFullYear(),d.getMonth(),d.getDate()); x.setDate(x.getDate()-((x.getDay()-2+7)%7)); return x; }
function wkEnd(s){ return addD(s,6); }                       // 月曜
function wkSubmitDue(s){ const d=addD(s,7); d.setHours(WK_DUE_HOUR,0,0,0); return d; }   // 翌火16:00
function wkFbDue(s){ const d=addD(s,8); d.setHours(WK_DUE_HOUR,0,0,0); return d; }       // 翌水16:00
function wkLabel(s){ const e=wkEnd(s); return `${s.getMonth()+1}/${s.getDate()}(火)〜${e.getMonth()+1}/${e.getDate()}(月)`; }
// いま対象にすべき週（既定は「今日を含む週」＝火曜〜翌月曜。今日7/20なら7/14〜7/20）
function wkCurrent(){
  if(S.wkWeek){ const p=S.wkWeek.split('-'); return new Date(+p[0],+p[1]-1,+p[2]); }
  const ref=D.refDate||new Date();
  return wkStart(ref);
}
// 週選択プルダウンの選択肢（先2週〜過去16週。範囲外の選択中の週も必ず含める）
function wkWeekOptions(sel){
  const base=wkStart(D.refDate||new Date()), selT=dayMs(sel), weeks=[];
  for(let i=2;i>=-16;i--) weeks.push(addD(base,i*7));
  if(!weeks.some(w=>dayMs(w)===selT)) weeks.push(sel);
  weeks.sort((a,b)=>dayMs(b)-dayMs(a));
  return weeks.map(w=>{ const v=w.getFullYear()+'-'+String(w.getMonth()+1).padStart(2,'0')+'-'+String(w.getDate()).padStart(2,'0');
    return `<option value="${v}" ${dayMs(w)===selT?'selected':''}>${wkLabel(w)}</option>`; }).join('');
}
function wkMyPosition(){ const a=S.auth&&S.auth.account; return (a&&a.position)||''; }
// 役職に対応するテンプレート（未設定なら「社員」→最初に見つかったもの、の順で探す）
// 役職が一致したときだけフォーマットを返す。役職が未設定の人（社長など）は提出対象にしない。
// ここで「社員」等に自動フォールバックすると、提出しない立場の人にも入力欄が出てしまう。
function wkTemplateFor(pos){
  const t=D.wkTpl||{};
  return (pos&&t[pos])?t[pos]:[];
}
// 週報に自動で載せる数値（その人の店舗・その週）
function wkAutoStats(store,s){
  const a=dayMs(s), b=dayMs(wkEnd(s));
  const names=store?[store]:scopeStores();
  const set=new Set(names);
  const cur=stat(store?null:set,a,b,store||null);
  const pv=stat(store?null:set,dayMs(sub1y(s)),dayMs(sub1y(wkEnd(s))),store||null);
  const dn=D.dinii.length?diniiStats(names,a,b):{avg:null,count:0};
  return { sales:cur.sales, prevSales:pv.sales, guests:cur.guests,
    spend:cur.guests>0?cur.sales/cur.guests:0,
    fl:(()=>{ const f=flSalesOf_(cur.sales,flDvGross_(store?null:set,a,b,store||null)); return f>0?(cur.cost+cur.labor)/f:null; })(), dinii:dn.avg, diniiCount:dn.count };
}
// 自分が見られる週報（同じ店舗なら全員／マネージャーは担当店舗／社長・本部は全店）
function wkVisibleReports(weekT){
  const acc=S.auth&&S.auth.account; if(!acc) return [];
  const admin=isAdminRole();
  const mine=new Set(scopeStores());
  return (D.wkRep||[]).filter(r=>{
    if(weekT&&r.week!==weekT) return false;
    if(admin) return true;
    if(r.userId===acc.id) return true;
    return r.store?mine.has(normStore(r.store))||mine.has(r.store):false;
  });
}
function viewWeekly(){
  const s=wkCurrent(), weekT=dayMs(s);
  const acc=S.auth.account;
  const tpl=wkTemplateFor(wkMyPosition());
  const mine=(D.wkRep||[]).find(r=>r.userId===acc.id&&r.week===weekT);
  const nav=`<div class="ctrl-bar no-print">
    <div class="mini-nav"><button onclick="App.wkNav(-1)">‹</button><span class="lbl">${wkLabel(s)}</span><button onclick="App.wkNav(1)">›</button></div>
    <select class="wk-pick" onchange="App.wkPick(this.value)">${wkWeekOptions(s)}</select>
    <button class="icon-btn" onclick="App.wkNav(0)">今週へ</button>
    <span class="period-label">週報（火曜〜月曜）／ 提出期限 ${wkSubmitDue(s).getMonth()+1}/${wkSubmitDue(s).getDate()} 16:00 ・ FB期限 ${wkFbDue(s).getMonth()+1}/${wkFbDue(s).getDate()} 16:00</span>
  </div>`;
  let h=nav;
  if(isAdminRole()) h+=wkAdminPanel(s,weekT);
  // 自分の役職にフォーマットがある人（＝提出対象者）だけ入力欄を出す。
  // 社長など提出しない立場の人は一覧とフィードバックだけ見えるようにして画面を軽くする。
  if(tpl.length) h+=wkMyForm(s,weekT,tpl,mine);
  else h+=`<div class="note-box no-print" style="margin:10px 0">あなたの役職（${esc(wkMyPosition()||'未設定')}）は週報の提出対象ではありません。下の一覧を確認してフィードバックできます。${isAdminRole()?'提出状況の全体像は「週報管理」タブで見られます。':''}</div>`;
  h+=wkListPanel(s,weekT);
  return h;
}
// 週報に自動で載せる数値のKPI表示（入力パネル・モーダル共通）
function wkAutoHtml(store,s){
  const st=wkAutoStats(store,s);
  const yy=(c,p)=>p>0?((c-p)/p*100>=0?'+':'▲')+Math.abs((c-p)/p*100).toFixed(1)+'%':'—';
  return `<div class="kpi-grid" style="margin:2px 0 12px">
    <div class="kpi"><div class="lb">週売上</div><div class="vl">${yen(st.sales)}</div><div class="yy">前年比 ${yy(st.sales,st.prevSales)}</div></div>
    <div class="kpi"><div class="lb">客数</div><div class="vl">${cnt(st.guests)}人</div><div class="yy">客単価 ${yen(st.spend)}</div></div>
    <div class="kpi"><div class="lb">FL率</div><div class="vl">${st.fl!=null?(st.fl*100).toFixed(1)+'%':'—'}</div><div class="yy">原価＋人件費</div></div>
    <div class="kpi"><div class="lb">ダイニー再来店</div><div class="vl">${st.dinii!=null?dnFmt(st.dinii):'—'}</div><div class="yy">${cnt(st.diniiCount)}件</div></div>
  </div>`;
}
// 自分の週報（KPI＋入力ボタン。入力は目標入力と同じくモーダルで行う）
function wkMyForm(s,weekT,tpl,mine){
  const acc=S.auth.account;
  const store=selStoreName()||scopeStores()[0]||'';
  const auto=wkAutoHtml(store,s);
  if(!tpl.length){
    return `<div class="panel"><div class="panel-head"><div><h3>今週の自分の週報</h3></div></div>${auto}
      <div class="note-box">あなたの役職（${esc(wkMyPosition()||'未設定')}）のフォーマットが見つかりません。スプレッドシートの <code>DB_週報テンプレート</code> に行を追加するか、アカウント管理で役職を設定してください。</div></div>`;
  }
  const overdue=!mine&&Date.now()>wkSubmitDue(s).getTime();
  const badge=mine?'<span class="badge ok">提出済み</span>':(overdue?'<span class="badge ng">期限切れ・未提出</span>':'<span class="badge mid">未提出</span>');
  return `<div class="panel"><div class="panel-head"><div><h3>今週の自分の週報 ${badge}</h3>
    <div class="sub">${esc(acc.name||acc.id)}${wkMyPosition()?' ／ '+esc(wkMyPosition()):''}${store?' ／ '+esc(store):''}${mine?' ／ 提出済み（内容は下の一覧で確認、ボタンから編集できます）':''}</div></div>
    <button class="icon-btn primary no-print" onclick="App.openWeekly()">${mine?'✎ 週報を編集':'✎ 週報を入力'}</button></div>${auto}</div>`;
}
// 週報入力モーダル（目標入力と同じ操作感）
function weeklyModal(){
  const s=wkCurrent(), weekT=dayMs(s);
  const acc=S.auth.account;
  const tpl=wkTemplateFor(wkMyPosition());
  const mine=(D.wkRep||[]).find(r=>r.userId===acc.id&&r.week===weekT);
  const store=selStoreName()||scopeStores()[0]||'';
  const ansMap={}; (D.wkAns[mine&&mine.id]||[]).forEach(a=>{ ansMap[a.label]=a.value; });
  let f='';
  tpl.forEach((it,i)=>{
    const v=esc(ansMap[it.label]||'');
    f+=`<label style="display:block;font-size:12px;color:#5c5348;font-weight:700;margin:12px 0 5px">${esc(it.label)}${it.required?' <span style="color:#b5502f">*</span>':''}</label>`;
    f+= it.type==='短文'||it.type==='数値'
      ? `<input type="text" id="wk-${i}" style="width:100%" value="${v}">`
      : `<textarea id="wk-${i}" rows="4" style="width:100%;font-family:var(--sans);font-size:13px;color:var(--ink);background:#fff;border:1px solid var(--line2);border-radius:8px;padding:9px 11px;outline:none">${v}</textarea>`;
  });
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:560px">
    <h3>週報入力（${wkLabel(s)}）${mine?' ・編集':''}</h3>
    <div class="sub">${esc(acc.name||acc.id)}${wkMyPosition()?' ／ '+esc(wkMyPosition()):''}${store?' ／ '+esc(store):''}</div>
    ${wkAutoHtml(store,s)}
    ${f}
    <div id="wk-msg" style="font-size:12px;color:#b5502f;margin:10px 0 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" onclick="App.saveWeekly()">${mine?'週報を更新':'週報を提出'}</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
// 本部・社長向け：提出状況のまとめ
function wkAdminPanel(s,weekT){
  const reps=(D.wkRep||[]).filter(r=>r.week===weekT);
  const submitted=reps.length;
  const withFb=reps.filter(r=>(D.wkFb[r.id]||[]).length>0).length;
  const now=Date.now();
  const subOver=now>wkSubmitDue(s).getTime(), fbOver=now>wkFbDue(s).getTime();
  // 店舗別の提出数
  const byStore={};
  reps.forEach(r=>{ const k=r.store||'（店舗未設定）'; byStore[k]=byStore[k]||{n:0,fb:0}; byStore[k].n++; if((D.wkFb[r.id]||[]).length) byStore[k].fb++; });
  let h=`<div class="kpi-grid" style="margin:8px 0">
    <div class="kpi"><div class="lb">提出数</div><div class="vl">${cnt(submitted)}件</div><div class="yy">${subOver?'提出期限すぎ':'期限まで受付中'}</div></div>
    <div class="kpi"><div class="lb">FB済み</div><div class="vl">${cnt(withFb)}件</div><div class="yy ${submitted&&withFb<submitted?'dn':''}">未FB ${cnt(submitted-withFb)}件${fbOver?'（期限すぎ）':''}</div></div>
    <div class="kpi"><div class="lb">FB率</div><div class="vl">${submitted?Math.round(withFb/submitted*100)+'%':'—'}</div><div class="yy">提出に対するFBの割合</div></div>
    <div class="kpi"><div class="lb">対象週</div><div class="vl" style="font-size:16px">${wkLabel(s)}</div><div class="yy">提出 ${wkSubmitDue(s).getMonth()+1}/${wkSubmitDue(s).getDate()}16時まで</div></div>
  </div>`;
  const keys=Object.keys(byStore).sort();
  if(keys.length){
    h+=`<div class="panel"><div class="panel-head"><div><h3>店舗別 提出状況（${wkLabel(s)}）</h3><div class="sub">提出された週報のうち、フィードバックが付いた件数</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>提出</th><th>FB済み</th><th>未FB</th></tr></thead><tbody>`;
    keys.forEach(k=>{ const v=byStore[k];
      h+=`<tr><td>${esc(k)}</td><td>${cnt(v.n)}件</td><td>${cnt(v.fb)}件</td><td class="${v.n-v.fb>0?'neg':'mut'}">${cnt(v.n-v.fb)}件</td></tr>`; });
    h+=`</tbody></table></div></div>`;
  }
  return h;
}
// 週報の一覧（同じ店舗なら全員見える）
function wkListPanel(s,weekT,filtered){
  let list=wkVisibleReports(weekT).slice().sort((a,b)=>(a.store||'').localeCompare(b.store||'')||(a.userName||'').localeCompare(b.userName||''));
  const total=list.length;
  if(filtered){
    const q=String(S.wkFQ||'').trim().toLowerCase();
    list=list.filter(r=>{
      if(S.wkFStore&&!(String(r.store||'').split(/[,、]/).map(x=>x.trim()).includes(S.wkFStore))) return false;
      if(S.wkFPos&&r.position!==S.wkFPos) return false;
      if(S.wkFState==='nofb'&&(D.wkFb[r.id]||[]).length) return false;
      if(S.wkFState==='late'&&!(r.submittedAt&&r.submittedAt>wkSubmitDue(s).getTime())) return false;
      if(q){
        const hay=[r.userName,r.userId,r.store,r.position].concat((D.wkAns[r.id]||[]).map(a=>a.label+' '+a.value))
          .concat((D.wkFb[r.id]||[]).map(f=>f.userName+' '+f.body)).join(' ').toLowerCase();
        if(hay.indexOf(q)<0) return false;
      }
      return true;
    });
  }
  const title=filtered?'週報一覧':'みんなの週報';
  if(!list.length) return `<div class="panel"><div class="panel-head"><div><h3>${title}（${wkLabel(s)}）</h3></div></div><div class="empty">${total?'条件に合う週報がありません':'まだ提出がありません'}</div></div>`;
  let h=`<div class="panel"><div class="panel-head"><div><h3>${title}（${wkLabel(s)}）</h3><div class="sub">${filtered?(list.length===total?`${total}件`:`${list.length}件を表示（全${total}件）`):'同じ店舗のメンバーとフィードバックが見られます ／ '+list.length+'件'}</div></div></div>`;
  list.forEach(r=>{
    const ans=D.wkAns[r.id]||[]; const fbs=D.wkFb[r.id]||[];
    const late=r.submittedAt&&r.submittedAt>wkSubmitDue(s).getTime();
    h+=`<div style="border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:10px 0;background:#fff">
      <div style="display:flex;align-items:baseline;gap:10px;flex-wrap:wrap">
        <b style="font-size:14px">${esc(r.userName||r.userId)}</b>
        <span class="mut" style="font-size:11.5px">${esc(r.position||'')}${r.store?' ／ '+esc(r.store):''}</span>
        ${late?'<span class="badge ng">期限後の提出</span>':'<span class="badge ok">期限内</span>'}
        <span class="mut" style="font-size:11px;margin-left:auto">${fbs.length?'FB '+fbs.length+'件':'<span style="color:#b5502f">FB未実施</span>'}</span>
      </div>
      <div class="mut" style="font-size:11px;margin-top:3px">提出 ${r.submittedAt?fmtDT(r.submittedAt):'—'}${(r.updatedAt&&r.submittedAt&&r.updatedAt-r.submittedAt>60000)?' ／ <span style="color:#b5502f">最終編集 '+fmtDT(r.updatedAt)+'</span>':''}</div>`;
    ans.forEach(a=>{ h+=`<div style="margin-top:9px"><div style="font-size:11.5px;color:#8c8375;font-weight:700">${esc(a.label)}</div>
      <div style="font-size:13px;white-space:pre-wrap;line-height:1.7">${esc(a.value)||'<span class="mut">—</span>'}</div></div>`; });
    if(fbs.length){
      h+=`<div style="margin-top:12px;border-top:1px solid var(--line);padding-top:9px">`;
      fbs.forEach(f=>{ h+=`<div style="background:#f7f4ec;border-radius:8px;padding:8px 11px;margin-top:6px">
        <div style="font-size:11px;color:#8c8375">💬 ${esc(f.userName||f.userId)}</div>
        <div style="font-size:12.5px;white-space:pre-wrap;line-height:1.7">${esc(f.body)}</div></div>`; });
      h+=`</div>`;
    }
    h+=`<div style="margin-top:10px;display:flex;gap:8px">
      <input type="text" id="fb-${esc(r.id)}" placeholder="フィードバックを入力…" style="flex:1">
      <button class="icon-btn" onclick="App.saveFeedback(this.dataset.i)" data-i="${esc(r.id)}">送信</button></div></div>`;
  });
  return h+`</div>`;
}
/* ---- 週報管理（社長・本部・マネージャー向け。提出状況の把握とフィードバック） ---- */
// 週報の提出対象者。アカウント一覧のうち、有効かつ役職テンプレートがある人。
function wkExpectedMembers(){
  const list=(S.accounts||[]).filter(a=>a.active!==false);
  const admin=isAdminRole();
  const mine=new Set(scopeStores());
  return list.filter(a=>{
    if(!wkTemplateFor(a.position||'').length) return false;   // 提出フォーマットが無い人は対象外
    if(String(a.stores||'')==='全店') return false;            // 全店担当（社長・本部）は提出対象にしない
    if(admin) return true;
    return String(a.stores||'').split(/[,、]/).some(x=>mine.has(x.trim()));
  });
}
function viewWeeklyAdmin(){
  const live=!!(S.auth&&S.auth.token);
  if(live&&S.accounts===null){ loadAccounts(); }
  const s=wkCurrent(), weekT=dayMs(s);
  const reps=wkVisibleReports(weekT);
  const members=wkExpectedMembers();
  const repByUser={}; reps.forEach(r=>{ repByUser[r.userId]=r; });
  const notYet=members.filter(m=>!repByUser[m.id]);
  const now=Date.now(), subOver=now>wkSubmitDue(s).getTime(), fbOver=now>wkFbDue(s).getTime();
  const withFb=reps.filter(r=>(D.wkFb[r.id]||[]).length>0);
  const noFb=reps.filter(r=>!(D.wkFb[r.id]||[]).length);
  const rate=members.length?Math.round(reps.length/members.length*100):null;

  let h=`<div class="ctrl-bar no-print">
    <div class="mini-nav"><button onclick="App.wkNav(-1)">‹</button><span class="lbl">${wkLabel(s)}</span><button onclick="App.wkNav(1)">›</button></div>
    <select class="wk-pick" onchange="App.wkPick(this.value)">${wkWeekOptions(s)}</select>
    <button class="icon-btn" onclick="App.wkNav(0)">今週へ</button>
    <span class="period-label">提出期限 ${wkSubmitDue(s).getMonth()+1}/${wkSubmitDue(s).getDate()} 16:00 ・ FB期限 ${wkFbDue(s).getMonth()+1}/${wkFbDue(s).getDate()} 16:00</span>
  </div>`;
  h+=`<div class="kpi-grid">
    <div class="kpi"><div class="lb">提出率</div><div class="vl">${rate!=null?rate+'%':'—'}</div><div class="yy">${cnt(reps.length)} / ${cnt(members.length)}人</div></div>
    <div class="kpi"><div class="lb">未提出</div><div class="vl" style="color:${notYet.length?'#b5502f':'#3d3a33'}">${cnt(notYet.length)}人</div><div class="yy">${subOver?'提出期限すぎ':'期限まで受付中'}</div></div>
    <div class="kpi"><div class="lb">未フィードバック</div><div class="vl" style="color:${noFb.length?'#b5502f':'#3d3a33'}">${cnt(noFb.length)}件</div><div class="yy">${fbOver?'FB期限すぎ':'期限まで受付中'}</div></div>
    <div class="kpi"><div class="lb">FB率</div><div class="vl">${reps.length?Math.round(withFb.length/reps.length*100)+'%':'—'}</div><div class="yy">提出に対するFBの割合</div></div>
  </div>`;
  if(!live){ h+=`<div class="note-box">API未接続のため、提出対象者（アカウント一覧）を読み込めません。未提出者の判定は本番環境でのみ動作します。</div>`; }

  // 未提出者
  if(notYet.length){
    h+=`<div class="panel" style="border-color:#e8cfc2"><div class="panel-head"><div><h3 style="color:#b5502f">未提出 ${notYet.length}人（${wkLabel(s)}）</h3>
      <div class="sub">提出期限 ${wkSubmitDue(s).getMonth()+1}/${wkSubmitDue(s).getDate()} 16:00${subOver?' ／ <b style="color:#b5502f">期限を過ぎています</b>':''}</div></div></div>
      <div class="chk-stores">${notYet.map(m=>`<span style="background:#faf0ec;border:1px solid #e8cfc2;border-radius:8px;padding:6px 10px;font-size:12px">${esc(m.name||m.id)}<span class="mut" style="font-size:10.5px"> ／ ${esc(m.position||'')}${m.stores?' ／ '+esc(m.stores):''}</span></span>`).join('')}</div></div>`;
  } else if(members.length){
    h+=`<div class="panel" style="border-color:#cfe0d2"><div class="panel-head"><div><h3 style="color:#4c7d5c">全員提出済み（${cnt(members.length)}人）</h3></div></div></div>`;
  }

  // 検索・フィルター
  const stores=[...new Set(members.concat(reps.map(r=>({stores:r.store}))).map(x=>String(x.stores||'')).flatMap(x=>x.split(/[,、]/)).map(x=>x.trim()).filter(Boolean))].sort();
  const positions=[...new Set(reps.map(r=>r.position).concat(members.map(m=>m.position)).filter(Boolean))].sort();
  h+=`<div class="panel"><div class="panel-head"><div><h3>週報を探す</h3><div class="sub">店舗・役職・キーワードで絞り込めます（本文も検索対象）</div></div></div>
    <div class="form-grid">
      <div><label>店舗</label><select id="wa-store" onchange="App.set('wkFStore',this.value)"><option value="">すべて</option>${stores.map(n=>`<option ${S.wkFStore===n?'selected':''}>${esc(n)}</option>`).join('')}</select></div>
      <div><label>役職</label><select id="wa-pos" onchange="App.set('wkFPos',this.value)"><option value="">すべて</option>${positions.map(n=>`<option ${S.wkFPos===n?'selected':''}>${esc(n)}</option>`).join('')}</select></div>
      <div><label>状態</label><select id="wa-state" onchange="App.set('wkFState',this.value)">
        <option value="">すべて</option>
        <option value="nofb" ${S.wkFState==='nofb'?'selected':''}>FB未実施のみ</option>
        <option value="late" ${S.wkFState==='late'?'selected':''}>期限後の提出のみ</option>
      </select></div>
      <div><label>キーワード（名前・本文）</label><input type="text" id="wa-q" value="${esc(S.wkFQ||'')}" oninput="App.wkSearch(this.value)" placeholder="例: 田中 / 客単価"></div>
    </div></div>`;

  h+=wkListPanel(s,weekT,true);
  return h;
}
function viewReview(){
  const sc=scopeStores(); const selName=selStoreName();
  const baseStores=selName?[selName]:sc;
  if(!D.review.length&&!D.dinii.length) return storeSegHtml()+`<div class="panel"><h3>口コミ推移</h3><div class="empty">口コミデータがありません</div></div>`;

  // ---- 期間選択（週 / 月 / 年間 / 期間指定） ----
  const P=S.revPeriod||'month';
  const ref=D.refDate||new Date();
  const defMonth=ref.getFullYear()+'-'+String(ref.getMonth()+1).padStart(2,'0');
  let s,e,label,ctrlHtml='';
  if(P==='week'){
    const pm=S.revMonth||defMonth;
    const py=+pm.split('-')[0], pmn=+pm.split('-')[1];
    const ld=new Date(py,pmn,0).getDate();
    const isCur=(py===ref.getFullYear()&&pmn-1===ref.getMonth());
    let idx=S.revWeekIdx; if(idx==null) idx=isCur?Math.min(4,Math.floor((ref.getDate()-1)/7)):0;
    const sd=idx*7+1, ed=idx<4?Math.min(sd+6,ld):ld;
    s=new Date(py,pmn-1,Math.min(sd,ld)); e=new Date(py,pmn-1,ed);
    if(isCur&&dayMs(e)>dayMs(ref)) e=new Date(ref.getFullYear(),ref.getMonth(),ref.getDate());
    label=py+'年'+pmn+'月 第'+(idx+1)+'週（'+sd+'日〜'+ed+'日）';
    ctrlHtml=`<input type="month" value="${pm}" onchange="App.set('revMonth',this.value)">
      <span class="seg">${[0,1,2,3,4].map(i2=>`<button class="${idx===i2?'on':''}" onclick="App.setRevWeek(${i2})">第${i2+1}週</button>`).join('')}</span>`;
  } else if(P==='year'){
    const yy=+(S.revYear||ref.getFullYear());
    s=new Date(yy,0,1); e=(yy===ref.getFullYear())?new Date(ref.getFullYear(),ref.getMonth(),ref.getDate()):new Date(yy,11,31);
    label=yy+'年（1/1〜'+(e.getMonth()+1)+'/'+e.getDate()+'）';
    // 年の選択肢は売上・口コミ・ダイニー全データの年から生成
    const years=[...new Set([].concat(
      D.daily.map(x=>new Date(x.t).getFullYear()),
      D.review.map(x=>new Date(x.t).getFullYear()),
      D.dinii.filter(x=>x.t>0).map(x=>new Date(x.t).getFullYear())
    ).filter(v=>v>2000))].sort();
    if(!years.length) years.push(ref.getFullYear());
    ctrlHtml=`<select onchange="App.set('revYear',this.value)">${years.map(v=>`<option ${String(yy)===String(v)?'selected':''}>${v}</option>`).join('')}</select>`;
  } else if(P==='custom'){
    const pI=(s2)=>{const p2=String(s2).split('-');return new Date(+p2[0],+p2[1]-1,+p2[2]);};
    let s0=S.revStart?pI(S.revStart):addD(ref,-29), e0=S.revEnd?pI(S.revEnd):new Date(ref.getFullYear(),ref.getMonth(),ref.getDate());
    if(dayMs(s0)>dayMs(e0)){ const t=s0;s0=e0;e0=t; }
    s=s0; e=e0;
    label=(s.getMonth()+1)+'/'+s.getDate()+'〜'+(e.getMonth()+1)+'/'+e.getDate();
    ctrlHtml=`${ymdSelect('revStart',S.revStart,'')} 〜 ${ymdSelect('revEnd',S.revEnd,'')}`;
  } else {
    const pm=S.revMonth||defMonth;
    const py=+pm.split('-')[0], pmn=+pm.split('-')[1];
    s=new Date(py,pmn-1,1);
    const isCur=(py===ref.getFullYear()&&pmn-1===ref.getMonth());
    e=isCur?new Date(ref.getFullYear(),ref.getMonth(),ref.getDate()):new Date(py,pmn,0);
    label=py+'年 '+pmn+'月';
    ctrlHtml=ymSelect('revMonth', py, pmn-1);
  }
  const a=dayMs(s), b=dayMs(e);

  let h=`<div class="ctrl-bar no-print">
    <div class="seg">${[['week','週'],['month','月'],['year','年間'],['custom','期間指定']].map(([k,l])=>`<button class="${P===k?'on':''}" onclick="App.set('revPeriod','${k}')">${l}</button>`).join('')}</div>
    ${ctrlHtml}
    <span class="period-label">口コミ（${label}）</span></div>`+storeSegHtml();

  // 親店舗＋ぶら下がる別名店舗（口コミデータに存在するもののみ）を対象にする
  const revStores=new Set(D.review.map(r=>r.store));
  const targets=[];
  baseStores.forEach(nm=>{ reviewNamesFor(nm).forEach(rn=>{ if((rn===nm||revStores.has(rn))&&!targets.includes(rn)) targets.push(rn); }); });
  const parentTag=(nm)=>parentOfStore(nm)?` <span class="mut" style="font-size:11px">（${esc(parentOfStore(nm))}）</span>`:'';
  const snapAt=(nm,limit)=>{ let latest=null; for(const r of D.review){ if(r.store!==nm)continue; if(r.t>limit)continue; if(!latest||r.t>latest.t)latest=r; } return latest; };

  // 期間に応じたバケット（45日以内=日別 / それ以上・年間=月別）
  const span=Math.round((b-a)/86400000)+1;
  const buckets=[];
  if(P==='year'||span>45){
    let m=new Date(s.getFullYear(),s.getMonth(),1);
    while(dayMs(m)<=b){ buckets.push({label:(m.getMonth()+1)+'月', end:Math.min(dayMs(new Date(m.getFullYear(),m.getMonth()+1,0)),b), start:Math.max(dayMs(m),a)}); m=new Date(m.getFullYear(),m.getMonth()+1,1); }
  } else {
    for(let d=new Date(s); dayMs(d)<=b; d=addD(d,1)) buckets.push({label:(d.getMonth()+1)+'/'+d.getDate(), end:dayMs(d), start:dayMs(d)});
  }

  if(D.review.length){
    const series=targets.map((nm,i)=>({ name:nm, color:PALETTE[i%PALETTE.length], data:buckets.map(bk=>{ const sn=snapAt(nm,bk.end); return sn?sn.star:null; }) }));
    const legend=series.map(s2=>`<span><span class="sw" style="background:${s2.color}"></span>${esc(s2.name)}</span>`).join('');
    const _kids=selName?childrenOfStore(selName):[];
    const subNote=(_kids.length)?`各時点の最新スナップショット ／ ${esc(selName)}に紐づく店舗（${_kids.map(esc).join('・')}）も表示`:'各時点の最新スナップショット';
    h+=`<div class="panel"><div class="panel-head"><div><h3>Google口コミ 平均星 推移（${esc(label)}）</h3><div class="sub">${subNote}</div></div><div class="legend">${legend}</div></div>
    ${lineChart(buckets.map(bk=>bk.label),series,'star',{zoom:true,axisFmt:(v)=>v.toFixed(2)})}</div>`;

    // 期間サマリー表
    h+=`<div class="panel"><div class="panel-head"><div><h3>口コミサマリー（${esc(label)}）</h3><div class="sub">平均星と件数は期間末時点、増加は期間内の増減</div></div></div>
    <div class="scroll-x"><table class="tbl"><thead><tr><th>店舗</th><th>平均星（期間末）</th><th>星の変化（期間）</th><th>累計件数</th><th>期間内 増加</th><th>最終取得日</th></tr></thead><tbody>`;
    const expR=[];
    targets.forEach(nm=>{
      const endSnap=snapAt(nm,b)||snapAt(nm,Infinity);
      const preSnap=snapAt(nm,a-1);
      if(!endSnap){ h+=`<tr><td>${esc(nm)}${parentTag(nm)}</td><td class="mut">—</td><td class="mut">—</td><td class="mut">—</td><td class="mut">—</td><td class="mut">—</td></tr>`; return; }
      let inc=null;
      if(preSnap) inc=endSnap.count-preSnap.count;
      else { inc=0; for(const r of D.review){ if(r.store===nm&&r.t>=a&&r.t<=b) inc+=r.delta||0; } }
      const starDiff=preSnap?(endSnap.star-preSnap.star):null;
      const dt=new Date(endSnap.ft||endSnap.t); // 表示は実際の取得日（集計は基準日=取得日−1のまま）
      h+=`<tr><td>${esc(nm)}${parentTag(nm)}</td><td>${endSnap.star.toFixed(2)}</td>
        <td class="${starDiff>0?'pos':starDiff<0?'neg':'mut'}">${starDiff==null?'—':(starDiff>=0?'+':'')+starDiff.toFixed(2)}</td>
        <td>${cnt(endSnap.count)}件</td><td class="${inc>0?'pos':'mut'}">${inc>0?'+'+inc:(inc===0?'—':inc)}</td>
        <td class="mut">${dt.getFullYear()}/${mdwH(dt)}</td></tr>`;
      expR.push([nm,endSnap.star.toFixed(2),starDiff==null?'':starDiff.toFixed(2),endSnap.count,inc==null?'':inc,dt.getFullYear()+'/'+(dt.getMonth()+1)+'/'+dt.getDate()]);
    });
    h+=`</tbody></table></div></div>`;
    EXPORT.push({ title:'口コミサマリー（'+label+'）', headers:['店舗','平均星(期間末)','星の変化','累計件数','期間内増加','最終取得日'], rows:expR });
  }

  // ---- ダイニー来店アンケート（また来たいと思いますか？） ----
  if(D.dinii.length){
    // 期間内平均の高い順にランキング（回答なしは最後）
    const ranked=(selName?[selName]:sc).map(nm=>({nm, tot:diniiStats([nm],a,b)}))
      .sort((x,y)=>{ const ax=x.tot.count>0?x.tot.avg:-1, ay=y.tot.count>0?y.tot.avg:-1; return ay-ax || y.tot.count-x.tot.count; });
    const baseTargets=ranked.map(r2=>r2.nm);
    const multi=baseTargets.length>1;
    const rankTag=(i)=>multi?`<span class="mut" style="font-size:10.5px;margin-right:6px">${i+1}位</span>`:'';
    const monthly=(P==='year'||span>45);   // 年間・長い期間指定 → 月ごとの点数推移マトリクス
    if(monthly){
      h+=`<div class="panel"><div class="panel-head"><div><h3>ダイニー「また来たいと思いますか？」月別推移（${esc(label)}）</h3>
        <div class="sub">各月の回答平均（下段は回答数）／ 来店日時ベース${multi?' ／ 期間平均の高い順':''}</div></div></div>
      <div class="scroll-x"><table class="tbl"><thead><tr>${multi?'<th>順位</th>':''}<th>店舗</th>${buckets.map(bk=>`<th>${esc(bk.label)}</th>`).join('')}<th>期間計</th></tr></thead><tbody>`;
      const expDn=[];
      ranked.forEach((r2,i)=>{
        const nm=r2.nm, tot=r2.tot;
        const cells=buckets.map(bk=>diniiStats([nm],bk.start,bk.end));
        h+=`<tr>${multi?`<td style="font-weight:700">${i+1}</td>`:''}<td>${esc(nm)}</td>${cells.map(c2=>`<td>${c2.count>0?dnFmt(c2.avg)+'<br><span class="mut" style="font-size:10px">'+cnt(c2.count)+'件</span>':'<span class="mut">—</span>'}</td>`).join('')}
          <td style="font-weight:700">${tot.count>0?dnFmt(tot.avg)+'<br><span class="mut" style="font-size:10px;font-weight:400">'+cnt(tot.count)+'件</span>':'—'}</td></tr>`;
        expDn.push([multi?i+1:'',nm].concat(cells.map(c2=>c2.count>0?dnFmt(c2.avg)+'('+c2.count+'件)':'')).concat([tot.count>0?dnFmt(tot.avg)+'('+tot.count+'件)':'']));
      });
      if(multi){
        const tCells=buckets.map(bk=>diniiStats(baseTargets,bk.start,bk.end));
        const tTot=diniiStats(baseTargets,a,b);
        h+=`<tr class="total"><td></td><td>${sc.length===allStores().length?'全店平均':'担当店舗平均'}</td>
          ${tCells.map(c2=>`<td>${c2.count>0?dnFmt(c2.avg)+'<br><span class="mut" style="font-size:10px;font-weight:400">'+cnt(c2.count)+'件</span>':'—'}</td>`).join('')}
          <td>${tTot.count>0?dnFmt(tTot.avg)+'<br><span class="mut" style="font-size:10px;font-weight:400">'+cnt(tTot.count)+'件</span>':'—'}</td></tr>`;
        expDn.push(['','全体'].concat(tCells.map(c2=>c2.count>0?dnFmt(c2.avg)+'('+c2.count+'件)':'')).concat([tTot.count>0?dnFmt(tTot.avg)+'('+tTot.count+'件)':'']));
      }
      h+=`</tbody></table></div></div>`;
      EXPORT.push({ title:'ダイニー月別推移（'+label+'）', headers:['順位','店舗'].concat(buckets.map(bk=>bk.label)).concat(['期間計']), rows:expDn });
    } else {
      h+=`<div class="panel"><div class="panel-head"><div><h3>ダイニー来店アンケート「また来たいと思いますか？」（${esc(label)}）</h3>
        <div class="sub">期間内の回答点数を店舗ごとに平均（来店日時ベース・全${cnt(D.dinii.length)}件）${multi?' ／ 期間平均の高い順':''}</div></div></div>
      <div class="scroll-x"><table class="tbl"><thead><tr>${multi?'<th>順位</th>':''}<th>店舗</th><th>期間内 平均</th><th>期間内 回答数</th><th>累計 平均</th><th>累計 回答数</th></tr></thead><tbody>`;
      const expDn=[]; let tSP=0,tNP=0,tSA=0,tNA=0;
      ranked.forEach((r2,i)=>{
        const nm=r2.nm, sp=r2.tot;
        const sAll=diniiStats([nm],0,Infinity);
        tSP+=(sp.avg||0)*sp.count; tNP+=sp.count; tSA+=(sAll.avg||0)*sAll.count; tNA+=sAll.count;
        h+=`<tr>${multi?`<td style="font-weight:700">${i+1}</td>`:''}<td>${esc(nm)}</td><td>${sp.avg!=null?dnFmt(sp.avg):'—'}</td><td>${cnt(sp.count)}件</td>
          <td>${sAll.avg!=null?dnFmt(sAll.avg):'—'}</td><td>${cnt(sAll.count)}件</td></tr>`;
        expDn.push([multi?i+1:'',nm,sp.avg!=null?dnFmt(sp.avg):'',sp.count,sAll.avg!=null?dnFmt(sAll.avg):'',sAll.count]);
      });
      if(multi){
        h+=`<tr class="total"><td></td><td>${sc.length===allStores().length?'全店平均':'担当店舗平均'}</td>
          <td>${tNP>0?(tSP/tNP).toFixed(2):'—'}</td><td>${cnt(tNP)}件</td>
          <td>${tNA>0?(tSA/tNA).toFixed(2):'—'}</td><td>${cnt(tNA)}件</td></tr>`;
      }
      h+=`</tbody></table></div></div>`;
      EXPORT.push({ title:'ダイニー来店アンケート（'+label+'）', headers:['順位','店舗','期間内平均','期間内回答数','累計平均','累計回答数'], rows:expDn });
    }
    // 期間内の推移（回答に日付がある場合のみ・口コミと同じバケット）
    if(D.dinii.some(r2=>r2.t>0)){
      const dseries=baseTargets.map((nm,i)=>({ name:nm, color:PALETTE[i%PALETTE.length],
        data:buckets.map(bk=>{ const st=diniiStats([nm],bk.start,bk.end); return st.avg; }) }));
      const dlegend=dseries.map(s2=>`<span><span class="sw" style="background:${s2.color}"></span>${esc(s2.name)}</span>`).join('');
      h+=`<div class="panel"><div class="panel-head"><div><h3>ダイニー「また来たい」推移（${esc(label)}）</h3><div class="sub">${P==='year'||span>45?'各月':'各日'}の回答平均</div></div><div class="legend">${dlegend}</div></div>
      ${lineChart(buckets.map(bk=>bk.label),dseries,'star',{zoom:true,axisFmt:(v)=>v.toFixed(2)})}</div>`;
    }
    // ダイニーアンケートの回答一覧（期間内・新しい順）。設問（自由記述・カテゴリ）を横に全部展開。
    const rc2={};
    const cmts=D.dinii.filter(r2=>{
      if(!r2.ans||!Object.keys(r2.ans).length) return false;   // 何か回答のある行だけ
      if(r2.t>0&&(r2.t<a||r2.t>b)) return false;
      const res=(r2.store in rc2)?rc2[r2.store]:(rc2[r2.store]=resolveStoreEx(r2.store));
      const p2=res?res.parent:r2.store;
      return baseTargets.includes(p2);
    }).sort((x2,y2)=>y2.t-x2.t);
    if(cmts.length){
      const LIMIT=80;
      const shown=cmts.slice(0,LIMIT);
      // 期間内で1件でも回答のある設問列だけを表示（空の設問列は出さない）
      const cols=(D.diniiCols||[]).filter(q=>shown.some(r2=>r2.ans&&r2.ans[q.name]));
      h+=`<div class="panel"><div class="panel-head"><div><h3>ダイニーアンケート 回答一覧（${esc(label)}）</h3>
        <div class="sub">回答のあった ${cnt(cmts.length)}件${cmts.length>LIMIT?'（新しい順に'+LIMIT+'件表示）':''} ／ 設問${cols.length}項目を横に展開（右にスクロール）</div></div></div>
      <div class="scroll-x"><table class="tbl dinii-ans freeze2"><thead><tr>
        <th>来店日</th><th>店舗</th><th>再来店</th>${cols.map(q=>`<th>${esc(q.name)}</th>`).join('')}
      </tr></thead><tbody>`;
      const expCm=[];
      shown.forEach(r2=>{
        const dt2=r2.t>0?new Date(r2.t):null;
        const scoreCls=r2.score>=80?'pos':r2.score<50?'neg':'';
        h+=`<tr><td style="white-space:nowrap">${dt2?mdwH(dt2):'<span class="mut">—</span>'}</td><td style="white-space:nowrap">${esc(r2.store)}</td>
          <td class="${scoreCls}" style="font-weight:700">${r2.score}</td>
          ${cols.map(q=>{ const v=r2.ans[q.name]||''; return `<td class="ans-cell">${v?esc(v):'<span class="mut">—</span>'}</td>`; }).join('')}</tr>`;
        expCm.push([dt2?mdw(dt2):'',r2.store,r2.score].concat(cols.map(q=>r2.ans[q.name]||'')));
      });
      h+=`</tbody></table></div></div>`;
      EXPORT.push({ title:'ダイニー回答一覧（'+label+'）', headers:['来店日','店舗','再来店点数'].concat(cols.map(q=>q.name)), rows:expCm });
    }
  }
  return h;
}

/* ---------------- 日報/週報/月報カード（Lark配信用・1枚画像レイアウト） ---------------- */
// 対象期間のレポートデータを生成（店舗別・売上降順）
// 単店舗レポート用：期間の推移（10日以内は日次、それ以上は7日バケットで前年同曜日区間と比較）
function reportTrend(store, s, e){
  const days=Math.round((dayMs(e)-dayMs(s))/86400000)+1;
  const chunkLen=days<=10?1:7;
  const pts=[]; let cur=new Date(s);
  while(dayMs(cur)<=dayMs(e)){
    const chunkEnd=new Date(Math.min(dayMs(addD(cur,chunkLen-1)),dayMs(e)));
    const c=stat(null,dayMs(cur),dayMs(chunkEnd),store);
    const p=stat(null,dayMs(addD(cur,-364)),dayMs(addD(chunkEnd,-364)),store);
    const oneDay=dayMs(cur)===dayMs(chunkEnd);
    const label=oneDay?(cur.getMonth()+1)+'/'+cur.getDate():(cur.getMonth()+1)+'/'+cur.getDate()+'〜'+(chunkEnd.getMonth()+1)+'/'+chunkEnd.getDate();
    pts.push({ label, sales:c.sales, prevSales:p.sales });
    cur=addD(chunkEnd,1);
  }
  return pts;
}
// 単店舗レポート用：口コミの星・累計件数のスナップショット（別名店舗があれば加重平均で合算）
function reviewStatsAt(store, limit){
  let ws=0, cs=0, latestT=0;
  reviewNamesFor(store).forEach(rn=>{
    let latest=null;
    for(const r of D.review){ if(r.store!==rn) continue; if(limit!=null&&r.t>limit) continue; if(!latest||r.t>latest.t) latest=r; }
    if(latest&&latest.count>0){ ws+=latest.star*latest.count; cs+=latest.count; if(latest.t>latestT) latestT=latest.t; }
  });
  return cs>0?{ star:ws/cs, count:cs, t:latestT }:null;
}
function reportData(kind, dateStr, storeFilter, group){
  const ref0=D.refDate||new Date();
  const pI=(s2)=>{const p2=String(s2).split('-');return new Date(+p2[0],+p2[1]-1,+p2[2]);};
  const ref=dateStr?pI(dateStr):new Date(ref0.getFullYear(),ref0.getMonth(),ref0.getDate());
  // 店舗フィルタ（配信先グループごとに対象店舗を絞れる）。表記ゆれはresolveStoreで吸収
  let stores=allStores();
  if(storeFilter&&storeFilter.length){
    const wanted=new Set(storeFilter.map(n=>resolveStore(String(n).trim())||String(n).trim()));
    const filtered=stores.filter(n=>wanted.has(n));
    if(filtered.length) stores=filtered;
  }
  const isFiltered=stores.length!==allStores().length;
  let s,e,ps,pe,title,sub;
  if(kind==='weekly'){
    // 月内ブロック週（1-7 / 8-14 / 15-21 / 22-28 / 29-末）のうち
    // ref時点で「直近に完了した週」を対象にする（8日→1-7, 15日→8-14 … 1日→前月末週）
    let wy=ref.getFullYear(), wm=ref.getMonth();
    const d=ref.getDate();
    const ends=[7,14,21,28,new Date(wy,wm+1,0).getDate()];   // 月内各ブロックの末日
    const done=ends.filter(x=>x<=d);                          // 完了済みブロックの末日
    let bs,be;
    if(done.length){
      be=done[done.length-1];
      bs=(be>=29)?29:{7:1,14:8,21:15,28:22}[be];
    } else {
      // 今月はまだ1週も完了していない（d<7）→ 前月の最終ブロック
      const pm=new Date(wy,wm,0); wy=pm.getFullYear(); wm=pm.getMonth();
      const pld=pm.getDate(); bs=(pld>=29)?29:22; be=pld;
    }
    s=new Date(wy,wm,bs); e=new Date(wy,wm,be);
    ps=sub1y(s); pe=sub1y(e);
    const wk={1:1,8:2,15:3,22:4,29:5}[bs]||5;
    title='週報'; sub=wy+'年'+(wm+1)+'月 第'+wk+'週（'+(wm+1)+'/'+bs+'〜'+(wm+1)+'/'+be+'）';
  } else if(kind==='monthly'){
    // ref時点で「直近に完了した月」を対象（当月がまだ途中なら前月＝月初に走らせても前月分になる）
    let ty=ref.getFullYear(), tm=ref.getMonth();
    const lastDay=new Date(ty,tm+1,0).getDate();
    if(ref.getDate()<lastDay){ const pm=new Date(ty,tm,0); ty=pm.getFullYear(); tm=pm.getMonth(); }
    s=new Date(ty,tm,1); e=new Date(ty,tm+1,0);
    ps=sub1y(s); pe=sub1y(e);
    title='月報'; sub=ty+'年'+(tm+1)+'月度（'+(tm+1)+'/1〜'+(tm+1)+'/'+e.getDate()+'）';
  } else {
    s=ref; e=ref;
    ps=addD(ref,-364); pe=ps;                       // 前年同曜日
    title='日報'; sub=ref.getFullYear()+'年'+(ref.getMonth()+1)+'月'+ref.getDate()+'日（'+WD[ref.getDay()]+'）';
  }
  const a=dayMs(s), b=dayMs(e), pa=dayMs(ps), pb=dayMs(pe);
  // 月間累計（期間末日まで）
  const mcS=new Date(e.getFullYear(),e.getMonth(),1);
  // ダイニー点数の集計範囲：日報＝その月の頭〜当日 ／ 週報・月報＝その期間内
  const dnS=(kind==='daily')?dayMs(mcS):a, dnE=b;
  const hasDinii=D.dinii.length>0;
  const rows=stores.map(nm=>{
    const c=stat(null,a,b,nm), pv=stat(null,pa,pb,nm);
    const cum=stat(null,dayMs(mcS),b,nm), cumPv=stat(null,dayMs(sub1y(mcS)),dayMs(sub1y(e)),nm);
    const dn=hasDinii?diniiStats([nm],dnS,dnE):{avg:null,count:0};
    const fsx=flSalesOf_(c.sales,flDvGross_(null,a,b,nm));   // F/L/FLの分母＝FL計算用売上（店内＋デリバリー税抜・TK-252）。売上はsalesのまま
    return { store:nm, sales:c.sales, fsales:fsx, prevSales:pv.sales, guests:c.guests,
      spend:c.guests>0?c.sales/c.guests:0, cost:c.cost, labor:c.labor,
      fr:fsx>0?c.cost/fsx:null, lr:fsx>0?c.labor/fsx:null,
      fl:fsx>0?(c.cost+c.labor)/fsx:null, dinii:dn.avg, diniiCount:dn.count,
      cum:cum.sales, cumPrev:cumPv.sales };
  }).sort((x,y)=>y.sales-x.sales);
  const tot=rows.reduce((o,r)=>{o.sales+=r.sales;o.fsales+=r.fsales;o.prevSales+=r.prevSales;o.guests+=r.guests;o.cost+=r.cost;o.labor+=r.labor;o.cum+=r.cum;o.cumPrev+=r.cumPrev;return o;},
    {sales:0,fsales:0,prevSales:0,guests:0,cost:0,labor:0,cum:0,cumPrev:0});
  tot.fl=tot.fsales>0?(tot.cost+tot.labor)/tot.fsales:null;
  tot.fr=tot.fsales>0?tot.cost/tot.fsales:null;
  tot.lr=tot.fsales>0?tot.labor/tot.fsales:null;
  const dnTot=hasDinii?diniiStats(stores,dnS,dnE):{avg:null,count:0};
  tot.dinii=dnTot.avg; tot.diniiCount=dnTot.count;
  const diniiRangeLabel=(kind==='daily')?(e.getMonth()+1)+'月（1日〜'+e.getDate()+'日）':'期間内';
  const salesLabel=kind==='monthly'?'月売上':kind==='weekly'?'週売上':'売上';
  const pad=(n)=>String(n).padStart(2,'0');
  const grp=String(group||'').replace(/[^a-zA-Z0-9_-]/g,'');
  const fileKey=kind+'-'+e.getFullYear()+pad(e.getMonth()+1)+pad(e.getDate())+(grp?'-'+grp:'');   // 例 daily-20260707-tori
  const singleStore=stores.length===1?stores[0]:null;
  if(isFiltered&&!singleStore) sub+='（'+stores.length+'店舗）';
  // 単店舗のときは店舗比較の代わりにランチ/ディナー内訳・媒体別売上・直近推移・累計F/L率・口コミ増加を付ける
  let seg=null, trend=null, cumRate=null, review=null, media=null;
  if(singleStore){
    const s1=segSplit(null,a,b,singleStore), s0=segSplit(null,pa,pb,singleStore);
    seg={ ln:s1.ln, dn:s1.dn, lg:s1.lg, dg:s1.dg, vn:s1.vn, vg:s1.vg, hasNet:s1.hasNet, hasG:s1.hasG, hasV:s1.hasV,
      prevLn:s0.ln, prevDn:s0.dn, prevLg:s0.lg, prevDg:s0.dg, prevVn:s0.vn, prevVg:s0.vg };
    trend=reportTrend(singleStore, kind==='daily'?addD(e,-6):s, e);
    // 累計F率・L率（月間累計＝月初〜期間末日、月報のときは期間そのものと同じなので出さない）
    const cumStat=stat(null,dayMs(mcS),b,singleStore);
    const cumFS=flSalesOf_(cumStat.sales,flDvGross_(null,dayMs(mcS),b,singleStore));   // 累計の分母もFL計算用売上（TK-252）
    cumRate={ fr:cumFS>0?cumStat.cost/cumFS:null, lr:cumFS>0?cumStat.labor/cumFS:null,
      fl:cumFS>0?(cumStat.cost+cumStat.labor)/cumFS:null };
    // Google口コミ：現在の星・累計件数と、レポート期間内の増加件数
    const revEnd=reviewStatsAt(singleStore,b), revStart=reviewStatsAt(singleStore,dayMs(addD(s,-1)));
    if(revEnd) review={ star:revEnd.star, count:revEnd.count, inc:revStart?(revEnd.count-revStart.count):null };
    // 媒体別売上（正規化した媒体名で集計・売上降順）
    const mediaAgg={};
    for(const r of D.media){
      if(r.store!==singleStore||r.t<a||r.t>b) continue;
      const key=canonMedia(r.media)||'(不明)';
      if(!mediaAgg[key]) mediaAgg[key]={ media:key, sales:0, guests:0 };
      mediaAgg[key].sales+=r.net; mediaAgg[key].guests+=r.guests;
    }
    media=Object.values(mediaAgg).filter(x=>x.sales>0||x.guests>0).sort((x,y)=>y.sales-x.sales);
  }
  const data={ kind, title, sub, salesLabel, fileKey, rows, tot, hasDinii, diniiRangeLabel, isFiltered, singleStore, seg, trend, cumRate, review, media,
    gen:new Date().toLocaleString('ja-JP',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) };
  try{ window.__REPORT_JSON=data; }catch(err){}
  return data;
}
function viewReport(kind, dateStr, storeFilter, group){
  if(!D.daily.length) return `<div style="padding:60px;text-align:center;color:#8c8375;font-size:15px" id="report-loading">データ読込中…</div>`;
  const d=reportData(kind||'daily', dateStr, storeFilter, group);
  const yoy=(c,p)=>{ if(!(p>0)) return {t:'—',cls:''}; const v=(c-p)/p*100; return {t:(v>=0?'+':'▲')+Math.abs(v).toFixed(1)+'%', cls:v>=0?'#4c7d5c':'#b5502f'}; };
  const totYoy=yoy(d.tot.sales,d.tot.prevSales), cumYoy=yoy(d.tot.cum,d.tot.cumPrev);
  const spend=d.tot.guests>0?d.tot.sales/d.tot.guests:0;
  const fl=d.tot.fsales>0?((d.tot.cost+d.tot.labor)/d.tot.fsales*100).toFixed(1)+'%':'—';
  const showFl=(kind!=='daily'||d.tot.cost>0||d.tot.labor>0);
  const salesLabel=kind==='monthly'?'月売上':kind==='weekly'?'週売上':'売上';
  // 単店舗：店舗比較チャートの代わりに直近推移チャート／全店・複数店舗：店舗別バーチャート（売上降順）
  let chart='', chartLabel='';
  if(d.singleStore&&d.trend&&d.trend.length){
    chart=barChart(d.trend.map(p=>p.label),
      [{name:'当期',color:'#3d5163',data:d.trend.map(p=>p.sales)},{name:'前年',color:'#c9b7a0',data:d.trend.map(p=>p.prevSales)}]);
    chartLabel=(kind==='monthly'?'週別 推移':'直近の推移')+'（■当期 ■前年）';
  } else {
    const chartRows=d.rows.filter(r=>r.sales>0||r.prevSales>0);
    chart=chartRows.length?barChart(chartRows.map(r=>r.store.replace(/[\s　]/,'\n')),
      [{name:'当期',color:'#3d5163',data:chartRows.map(r=>r.sales)},{name:'前年',color:'#c9b7a0',data:chartRows.map(r=>r.prevSales)}],{twoLine:true}):'';
    chartLabel='店舗別 '+salesLabel+'（■当期 ■前年）';
  }
  const brandLine=d.singleStore?esc(d.singleStore):'鳥一代グループ';
  let h=`<div id="report-card" style="width:1080px;margin:0 auto;background:#faf9f5;border:1px solid #e5ddcc;font-family:'Zen Kaku Gothic New',sans-serif;color:#3d3a33">
    <div style="background:#2a2420;padding:22px 32px;display:flex;align-items:center;gap:16px">
      <div style="width:44px;height:44px;border-radius:10px;background:#3a332c;display:flex;align-items:center;justify-content:center;font-family:'Shippori Mincho',serif;font-size:24px;color:#c9a86a">鳥</div>
      <div><div style="font-family:'Shippori Mincho',serif;font-size:21px;color:#f3ede1;letter-spacing:.1em">${brandLine} ${esc(d.title)}</div>
      <div style="font-size:13px;color:#9a8f7c;margin-top:3px">${esc(d.sub)}</div></div>
      <div style="margin-left:auto;font-size:11px;color:#9a8f7c">自動生成 ${esc(d.gen)}</div>
    </div>
    ${(()=>{
      const pctTxt=(v)=>v!=null?(v*100).toFixed(1)+'%':'—';
      const dnTxt=d.tot.dinii!=null?dnFmt(d.tot.dinii):'—';
      const cards=[
        [(d.singleStore?'':'全店')+salesLabel,yen(d.tot.sales),'前年比 '+totYoy.t,totYoy.cls],
        ['客数',cnt(d.tot.guests)+'人','客単価 '+yen(spend),''],
        ['F率（原価）',pctTxt(d.tot.fr),'FL計 '+pctTxt(d.tot.fl),''],
        ['L率（人件費）',pctTxt(d.tot.lr),'FL計 '+pctTxt(d.tot.fl),''],
      ];
      if(d.hasDinii) cards.push(['ダイニー再来店',dnTxt,d.diniiRangeLabel+'・'+cnt(d.tot.diniiCount)+'件','']);
      cards.push([(kind==='monthly'?'年間累計':'累計売上（月間）'),yen(kind==='monthly'?d.tot.sales:d.tot.cum),'前年比 '+(kind==='monthly'?totYoy.t:cumYoy.t),(kind==='monthly'?totYoy.cls:cumYoy.cls)]);
      if(d.singleStore&&d.cumRate&&kind!=='monthly'){
        cards.push(['累計F率（月間）',pctTxt(d.cumRate.fr),'FL計 '+pctTxt(d.cumRate.fl),'']);
        cards.push(['累計L率（月間）',pctTxt(d.cumRate.lr),'FL計 '+pctTxt(d.cumRate.fl),'']);
      }
      if(d.singleStore&&d.review){
        const incTxt=d.review.inc==null?'—':(d.review.inc>=0?'+':'')+d.review.inc+'件';
        const periodLb=kind==='monthly'?'今月':kind==='weekly'?'今週':'本日';
        cards.push(['Google口コミ','★'+d.review.star.toFixed(2)+'（'+cnt(d.review.count)+'件）',periodLb+' '+incTxt,d.review.inc>0?'#4c7d5c':'']);
      }
      const cardCols=d.singleStore?Math.min(cards.length,4):cards.length;
      return `<div style="display:grid;grid-template-columns:repeat(${cardCols},1fr);gap:10px;padding:20px 32px 4px">`+
        cards.map(k=>`<div style="background:#fff;border:1px solid #efe9dd;border-radius:12px;padding:13px 14px">
          <div style="font-size:11.5px;color:#8c8375">${esc(k[0])}</div>
          <div style="font-size:21px;font-weight:700;margin:4px 0 2px">${k[1]}</div>
          <div style="font-size:11px;color:${k[3]||'#a99f8c'}">${k[2]}</div></div>`).join('')+`</div>`;
    })()}
    <div style="padding:14px 32px 0">${chart?`<div style="background:#fff;border:1px solid #efe9dd;border-radius:12px;padding:14px 16px 6px">
      <div style="font-size:12.5px;color:#8c8375;margin-bottom:6px">${esc(chartLabel)}</div>${chart}</div>`:''}</div>`;
  if(d.singleStore){
    const sg=d.seg||{ln:0,dn:0,lg:0,dg:0,vn:0,vg:0,hasNet:false,hasG:false,hasV:false,prevLn:0,prevDn:0,prevLg:0,prevDg:0,prevVn:0,prevVg:0};
    const segRows=(sg.hasNet||sg.hasG)?[['🌤 ランチ',sg.ln,sg.prevLn,sg.lg],['🌙 ディナー',sg.dn,sg.prevDn,sg.dg]].concat(sg.hasV?[['🛵 デリバリー',sg.vn,sg.prevVn,sg.vg]]:[]):[];
    h+=`<div style="padding:14px 32px 20px">`;
    if(segRows.length){
      h+=`<div style="font-size:12.5px;color:#8c8375;margin-bottom:6px">ランチ/ディナー${sg.hasV?'/デリバリー':''}内訳</div>
      <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #efe9dd;border-radius:12px;overflow:hidden">
        <thead><tr style="background:#efe9dd">
          <th style="text-align:left;padding:9px 12px;font-size:11.5px;color:#5c5348">区分</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">売上</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">前年比</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">客数</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">客単価</th>
        </tr></thead><tbody>`;
      let tS=0,tP=0,tG=0;
      segRows.forEach(([label,sales,prev,guests],i)=>{
        const ry=yoy(sales,prev), sp=guests>0?sales/guests:0;
        tS+=sales; tP+=prev; tG+=guests;
        h+=`<tr style="border-top:1px solid #efe9dd${i%2?';background:#fbf9f4':''}">
          <td style="padding:8px 12px;font-size:13px;font-weight:500">${label}</td>
          <td style="padding:8px 12px;font-size:13px;text-align:right;font-variant-numeric:tabular-nums">${yen(sales)}</td>
          <td style="padding:8px 12px;font-size:12.5px;text-align:right;color:${ry.cls||'#a99f8c'}">${ry.t}</td>
          <td style="padding:8px 12px;font-size:13px;text-align:right">${cnt(guests)}人</td>
          <td style="padding:8px 12px;font-size:13px;text-align:right">${yen(sp)}</td>
        </tr>`;
      });
      const tYoy=yoy(tS,tP), tSp=tG>0?tS/tG:0;
      h+=`<tr style="border-top:2px solid #d8cfbd;background:#efe9dd;font-weight:700">
          <td style="padding:9px 12px;font-size:13px">合計</td>
          <td style="padding:9px 12px;font-size:13px;text-align:right">${yen(tS)}</td>
          <td style="padding:9px 12px;font-size:12.5px;text-align:right;color:${tYoy.cls||'#5c5348'}">${tYoy.t}</td>
          <td style="padding:9px 12px;font-size:13px;text-align:right">${cnt(tG)}人</td>
          <td style="padding:9px 12px;font-size:13px;text-align:right">${yen(tSp)}</td>
        </tr></tbody></table>`;
    } else {
      h+=`<div style="padding:24px;text-align:center;color:#a99f8c;font-size:12.5px;background:#fff;border:1px solid #efe9dd;border-radius:12px">媒体別売上データが未登録のため、ランチ/ディナー内訳は表示できません</div>`;
    }
    // 媒体別 売上（正規化した媒体名・売上降順・上位8＋その他）
    const mrows=d.media||[];
    if(mrows.length){
      const MAXM=8;
      const shown=mrows.slice(0,MAXM), rest=mrows.slice(MAXM);
      const mTot=mrows.reduce((s2,r)=>s2+r.sales,0);
      h+=`<div style="font-size:12.5px;color:#8c8375;margin:14px 0 6px">媒体別 売上${rest.length?'（上位'+MAXM+'・他'+rest.length+'媒体は「その他」に集約）':''}</div>
      <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #efe9dd;border-radius:12px;overflow:hidden">
        <thead><tr style="background:#efe9dd">
          <th style="text-align:left;padding:9px 12px;font-size:11.5px;color:#5c5348">媒体</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">売上</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">構成比</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">客数</th>
        </tr></thead><tbody>`;
      shown.forEach((r,i)=>{
        const pct=mTot>0?(r.sales/mTot*100).toFixed(1)+'%':'—';
        h+=`<tr style="border-top:1px solid #efe9dd${i%2?';background:#fbf9f4':''}">
          <td style="padding:8px 12px;font-size:13px;font-weight:500">${esc(r.media)}</td>
          <td style="padding:8px 12px;font-size:13px;text-align:right;font-variant-numeric:tabular-nums">${yen(r.sales)}</td>
          <td style="padding:8px 12px;font-size:12.5px;text-align:right;color:#8c8375">${pct}</td>
          <td style="padding:8px 12px;font-size:13px;text-align:right">${cnt(r.guests)}人</td>
        </tr>`;
      });
      if(rest.length){
        const restSales=rest.reduce((s2,r)=>s2+r.sales,0), restG=rest.reduce((s2,r)=>s2+r.guests,0);
        const pct=mTot>0?(restSales/mTot*100).toFixed(1)+'%':'—';
        h+=`<tr style="border-top:1px solid #efe9dd">
          <td style="padding:8px 12px;font-size:13px;color:#8c8375">その他（${rest.length}媒体）</td>
          <td style="padding:8px 12px;font-size:13px;text-align:right;color:#8c8375">${yen(restSales)}</td>
          <td style="padding:8px 12px;font-size:12.5px;text-align:right;color:#8c8375">${pct}</td>
          <td style="padding:8px 12px;font-size:13px;text-align:right;color:#8c8375">${cnt(restG)}人</td>
        </tr>`;
      }
      h+=`</tbody></table>`;
    } else {
      h+=`<div style="font-size:12.5px;color:#8c8375;margin:14px 0 6px">媒体別 売上</div>
      <div style="padding:24px;text-align:center;color:#a99f8c;font-size:12.5px;background:#fff;border:1px solid #efe9dd;border-radius:12px">媒体別売上データがありません</div>`;
    }
    h+=`<div style="font-size:11px;color:#a99f8c;margin-top:10px;text-align:right">${brandLine} ／ ${esc(d.gen)} 自動生成</div>
    </div></div>
    <div class="no-print" style="text-align:center;padding:14px"><button class="icon-btn" onclick="App.reportExit()">← ダッシュボードに戻る</button></div>`;
    return h;
  }
  h+=`<div style="padding:14px 32px 20px">
      <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #efe9dd;border-radius:12px;overflow:hidden">
        <thead><tr style="background:#efe9dd">
          <th style="text-align:left;padding:9px 12px;font-size:11.5px;color:#5c5348">店舗</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">${salesLabel}</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">前年比</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">F率</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">L率</th>
          ${d.hasDinii?`<th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">ダイニー</th>`:''}
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">客数</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">客単価</th>
          ${kind!=='monthly'?`<th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">月間累計</th>
          <th style="text-align:right;padding:9px 12px;font-size:11.5px;color:#5c5348">累計前年比</th>`:''}
        </tr></thead><tbody>`;
  const rateCell=(v)=>v==null?'<span style="color:#a99f8c">—</span>':(v*100).toFixed(1)+'%';
  const dnCell=(r)=>r.dinii==null?'<span style="color:#a99f8c">—</span>':`${dnFmt(r.dinii)}<span style="color:#a99f8c;font-size:10px"> /${cnt(r.diniiCount)}</span>`;
  d.rows.forEach((r,i)=>{
    const ry=yoy(r.sales,r.prevSales);
    h+=`<tr style="border-top:1px solid #efe9dd${i%2?';background:#fbf9f4':''}">
      <td style="padding:8px 12px;font-size:13px;font-weight:500">${esc(r.store)}</td>
      <td style="padding:8px 12px;font-size:13px;text-align:right;font-variant-numeric:tabular-nums">${yen(r.sales)}</td>
      <td style="padding:8px 12px;font-size:12.5px;text-align:right;color:${ry.cls||'#a99f8c'}">${ry.t}</td>
      <td style="padding:8px 12px;font-size:13px;text-align:right">${rateCell(r.fr)}</td>
      <td style="padding:8px 12px;font-size:13px;text-align:right">${rateCell(r.lr)}</td>
      ${d.hasDinii?`<td style="padding:8px 12px;font-size:13px;text-align:right">${dnCell(r)}</td>`:''}
      <td style="padding:8px 12px;font-size:13px;text-align:right">${cnt(r.guests)}人</td>
      <td style="padding:8px 12px;font-size:13px;text-align:right">${yen(r.spend)}</td>
      ${kind!=='monthly'?`<td style="padding:8px 12px;font-size:13px;text-align:right">${yen(r.cum)}</td>
      <td style="padding:8px 12px;font-size:12.5px;text-align:right;color:${yoy(r.cum,r.cumPrev).cls||'#a99f8c'}">${yoy(r.cum,r.cumPrev).t}</td>`:''}
    </tr>`;
  });
  h+=`<tr style="border-top:2px solid #d8cfbd;background:#efe9dd;font-weight:700">
      <td style="padding:9px 12px;font-size:13px">全店合計</td>
      <td style="padding:9px 12px;font-size:13px;text-align:right">${yen(d.tot.sales)}</td>
      <td style="padding:9px 12px;font-size:12.5px;text-align:right;color:${totYoy.cls||'#5c5348'}">${totYoy.t}</td>
      <td style="padding:9px 12px;font-size:13px;text-align:right">${d.tot.fr!=null?(d.tot.fr*100).toFixed(1)+'%':'—'}</td>
      <td style="padding:9px 12px;font-size:13px;text-align:right">${d.tot.lr!=null?(d.tot.lr*100).toFixed(1)+'%':'—'}</td>
      ${d.hasDinii?`<td style="padding:9px 12px;font-size:13px;text-align:right">${d.tot.dinii!=null?dnFmt(d.tot.dinii):'—'}<span style="font-weight:400;color:#8c8375;font-size:10px"> /${cnt(d.tot.diniiCount)}</span></td>`:''}
      <td style="padding:9px 12px;font-size:13px;text-align:right">${cnt(d.tot.guests)}人</td>
      <td style="padding:9px 12px;font-size:13px;text-align:right">${yen(spend)}</td>
      ${kind!=='monthly'?`<td style="padding:9px 12px;font-size:13px;text-align:right">${yen(d.tot.cum)}</td>
      <td style="padding:9px 12px;font-size:12.5px;text-align:right;color:${cumYoy.cls||'#5c5348'}">${cumYoy.t}</td>`:''}
    </tr></tbody></table>
    <div style="font-size:11px;color:#a99f8c;margin-top:10px;text-align:right">鳥一代グループ 経営ダッシュボード ／ ${esc(d.gen)} 自動生成</div>
    </div></div>
    <div class="no-print" style="text-align:center;padding:14px"><button class="icon-btn" onclick="App.reportExit()">← ダッシュボードに戻る</button></div>`;
  return h;
}

/* ---------------- AI検索 ---------------- */
// 質問文から店舗を推定（scope内のみ）
function detectStore(q, allowed){
  const norm=s=>String(s).replace(/[\s　]/g,'');
  const nq=norm(q);
  for(const nm of allowed){ if(nq.includes(norm(nm))) return nm; }       // 店名フル一致
  const tokenMap={};                                                     // 一意に定まるトークン
  allowed.forEach(nm=>{ nm.split(/[\s　]/).forEach(tok=>{ if(tok.length>=2){ (tokenMap[tok]=tokenMap[tok]||[]).push(nm); } }); });
  for(const tok in tokenMap){ if(tokenMap[tok].length===1 && nq.includes(tok)) return tokenMap[tok][0]; }
  return null;
}
// 質問文から期間を推定
function parsePeriod(q, ref){
  const y=ref.getFullYear(),mo=ref.getMonth(),da=ref.getDate();
  const mk=(s,e,label)=>({s,e,label});
  if(/去年|昨年|前年/.test(q)) return mk(new Date(y-1,0,1),new Date(y-1,11,31),(y-1)+'年');
  if(/今年|本年|年間|今期/.test(q)) return mk(new Date(y,0,1),new Date(y,mo,da),y+'年(累計)');
  if(/先月/.test(q)){ let m=mo-1,yy=y; if(m<0){m=11;yy=y-1;} return mk(new Date(yy,m,1),new Date(yy,m+1,0),(m+1)+'月'); }
  if(/今月/.test(q)) return mk(new Date(y,mo,1),new Date(y,mo,da),(mo+1)+'月');
  const mm=q.match(/(\d{1,2})\s*月/);
  if(mm){ const m=+mm[1]-1; const yy=(m>mo)?y-1:y; return mk(new Date(yy,m,1),new Date(yy,m+1,0),(m+1)+'月'); }
  if(/今週/.test(q)){ const idx=Math.min(4,Math.floor((da-1)/7)); const sd=idx*7+1, ld=new Date(y,mo+1,0).getDate(), ed=idx<4?Math.min(sd+6,ld):ld; return mk(new Date(y,mo,sd),new Date(y,mo,Math.min(ed,da)),(mo+1)+'月第'+(idx+1)+'週'); }
  if(/先週/.test(q)){ const idx=Math.min(4,Math.floor((da-1)/7)); let pi=idx-1,pm=mo,py=y; if(pi<0){pm=mo-1; if(pm<0){pm=11;py=y-1;} pi=Math.min(4,Math.floor((new Date(py,pm+1,0).getDate()-1)/7)); } const ld=new Date(py,pm+1,0).getDate(); const sd=pi*7+1, ed=pi<4?Math.min(sd+6,ld):ld; return mk(new Date(py,pm,sd),new Date(py,pm,ed),(pm+1)+'月第'+(pi+1)+'週'); }
  return mk(new Date(y,mo,1),new Date(y,mo,da),(mo+1)+'月');
}
function aiTrendChart(per, nameSet, media, metric){
  const span=Math.round((dayMs(per.e)-dayMs(per.s))/86400000)+1;
  const buckets=[];
  if(span<=45){ for(let d=new Date(per.s); dayMs(d)<=dayMs(per.e); d=addD(d,1)) buckets.push({label:(d.getMonth()+1)+'/'+d.getDate(),a:dayMs(d),b:dayMs(d)}); }
  else { let m=new Date(per.s.getFullYear(),per.s.getMonth(),1); while(dayMs(m)<=dayMs(per.e)){ const a2=Math.max(dayMs(m),dayMs(per.s)),b2=Math.min(dayMs(new Date(m.getFullYear(),m.getMonth()+1,0)),dayMs(per.e)); buckets.push({label:(m.getMonth()+1)+'月',a:a2,b:b2}); m=new Date(m.getFullYear(),m.getMonth()+1,1);} }
  const val=(a,b)=>{
    if(media){ let net=0,g=0; for(const r of D.media){ if(!nameSet.has(r.store)||r.media!==media)continue; if(r.t>=a&&r.t<=b){net+=r.net;g+=r.guests;} } return metric==='guests'?g:(metric==='spend'?(g>0?net/g:0):net); }
    let s=0,g=0; for(const r of D.daily){ if(!nameSet.has(r.store))continue; if(r.t>=a&&r.t<=b){s+=r.sales;g+=r.guests;} } return metric==='guests'?g:(metric==='spend'?(g>0?s/g:0):s);
  };
  const nm=metric==='guests'?'客数':metric==='spend'?'客単価':'売上';
  const series=[{name:nm,color:C_NOW,data:buckets.map(bk=>val(bk.a,bk.b))}];
  return lineChart(buckets.map(b=>b.label),series,metric==='guests'?'guests':'sales',{zoom:metric==='spend'});
}
function answerQuery(q){
  if(!q||!q.trim()) return { text:'質問を入力してください（例：鳥一代 本店 今年のランチの単価は？ 推移も）' };
  const allowed=scopeStores();
  const tabs=myTabs();
  const canPL=tabs.includes('pl'), canDep=tabs.includes('deposit'), canRev=tabs.includes('review');
  const ref=D.refDate||new Date();
  // 担当外の店名を指定されたら、自店にフォールバックせず明示的に断る
  const detected=detectStore(q,allStores());
  if(detected&&!allowed.includes(detected)) return { text:'「'+detected+'」は担当外のため表示できません。あなたが見られるのは「'+allowed.join('、')+'」です。' };
  const store=detected;
  const scopeNames=store?[store]:allowed;
  const nameSet=new Set(scopeNames);
  const per=parsePeriod(q,ref);
  const a=dayMs(per.s), b=dayMs(per.e), pa2=dayMs(sub1y(per.s)), pb2=dayMs(sub1y(per.e));
  const mediaNames=[...new Set(D.media.map(r=>r.media))];
  let media=null;
  for(const mn of mediaNames){ if(mn && q.includes(mn)){ media=mn; break; } }
  if(!media && /ランチ/.test(q)){ const f=mediaNames.find(m=>/ランチ/.test(m)); if(f) media=f; }
  if(!media && /ディナー|夜/.test(q)){ const f=mediaNames.find(m=>/ディナー/.test(m)); if(f) media=f; }
  const scopeLabel=store?store:(allowed.length===allStores().length?'全店':'担当店舗');
  const want=re=>re.test(q);
  const yy=(c,p)=>p>0?((c-p>=0?'前年比 +':'前年比 ▲')+Math.abs((c-p)/p*100).toFixed(1)+'%'):'前年比 —';
  const lines=[scopeLabel+' ／ '+per.label+(media?' 【'+media+'】':'')];

  // 口コミ
  if(want(/口コミ|評価|星/)){
    if(!canRev) return { text:'口コミを見る権限がありません（管理者にご確認ください）。' };
    let ws=0,cs=0;
    scopeNames.forEach(nm=>{ reviewNamesFor(nm).forEach(rn=>{ let latest=null; for(const r of D.review){ if(r.store!==rn)continue; if(r.t>b)continue; if(!latest||r.t>latest.t)latest=r; } if(latest&&latest.count>0){ws+=latest.star*latest.count;cs+=latest.count;} }); });
    lines.push('　口コミ点数：'+(cs>0?(ws/cs).toFixed(2):'—')+'（Google加重平均）');
    lines.push('　口コミ件数：'+cnt(cs)+'件（累計）');
    return { text:lines.join('\n') };
  }

  // 媒体指定（ランチ単価など）
  if(media){
    let net=0,g=0,pnet=0,pg=0;
    for(const r of D.media){ if(!nameSet.has(r.store)||r.media!==media)continue; if(r.t>=a&&r.t<=b){net+=r.net;g+=r.guests;} if(r.t>=pa2&&r.t<=pb2){pnet+=r.net;pg+=r.guests;} }
    const sp=g>0?net/g:0, psp=pg>0?pnet/pg:0;
    if(want(/客数/)) lines.push('　客数：'+cnt(g)+'人（'+yy(g,pg)+'）');
    if(want(/単価/)) lines.push('　客単価：'+yen(sp)+'（'+yy(sp,psp)+'）');
    if(want(/売上/)||!want(/単価|客数/)) lines.push('　売上：'+yen(net)+'（'+yy(net,pnet)+'）');
    const metric=want(/単価/)?'spend':(want(/客数/)?'guests':'sales');
    return { text:lines.join('\n'), chart: want(/推移|グラフ/)?aiTrendChart(per,nameSet,media,metric):null };
  }

  // 財務（日別集計ベース）
  let o={sales:0,guests:0,cost:0,labor:0,cash:0}, po={sales:0,guests:0};
  for(const r of D.daily){ if(!nameSet.has(r.store))continue; if(r.t>=a&&r.t<=b){o.sales+=r.sales;o.guests+=r.guests;o.cost+=r.cost;o.labor+=r.labor;o.cash+=r.cash;} if(r.t>=pa2&&r.t<=pb2){po.sales+=r.sales;po.guests+=r.guests;} }
  const S2=o.sales, sp=o.guests>0?S2/o.guests:0, psp=po.guests>0?po.sales/po.guests:0;
  const FS2=flSalesOf_(S2,flDvGross_(nameSet,a,b,null));   // F/L/FLの分母（店内＋デリバリー税抜・TK-252）。売上はS2（店内）のまま
  const pct=n=>S2>0?(n/S2*100).toFixed(1)+'%':'—';
  const pctFL=n=>FS2>0?(n/FS2*100).toFixed(1)+'%':'—';
  let hit=false, metric='sales'; const denied=[];
  if(want(/売上/)){ lines.push('　売上：'+yen(S2)+'（'+yy(S2,po.sales)+'）'); hit=true; metric='sales'; }
  if(want(/客数/)){ lines.push('　客数：'+cnt(o.guests)+'人（'+yy(o.guests,po.guests)+'）'); hit=true; metric='guests'; }
  if(want(/単価/)){ lines.push('　客単価：'+yen(sp)+'（'+yy(sp,psp)+'）'); hit=true; metric='spend'; }
  if(want(/原価|仕入/)){ if(canPL){ lines.push('　原価率：'+pctFL(o.cost)+'（仕入 '+yen(o.cost)+'）'); hit=true; } else denied.push('原価'); }
  if(want(/人件費/)){ if(canPL){ lines.push('　人件費率：'+pctFL(o.labor)); hit=true; } else denied.push('人件費'); }
  if(want(/FL/i)){ if(canPL){ lines.push('　FL率：'+pctFL(o.cost+o.labor)); hit=true; } else denied.push('FL'); }
  if(want(/利益/)){ if(canPL){ lines.push('　利益(FL後)：'+yen(S2-o.cost-o.labor)+'（'+pct(S2-o.cost-o.labor)+'）'); hit=true; } else denied.push('利益'); }
  if(want(/未入金|入金/)){ if(canDep){ let dep=0; for(const r of D.deposit){ if(nameSet.has(r.store)&&r.t>=a&&r.t<=b)dep+=r.amount; } lines.push('　現金売上：'+yen(o.cash)+' ／ 入金：'+yen(dep)+' ／ 未入金：'+yen(o.cash-dep)); hit=true; } else denied.push('入金'); }
  if(!hit&&!denied.length){
    lines.push('　売上：'+yen(S2)+'（'+yy(S2,po.sales)+'）');
    lines.push('　客数：'+cnt(o.guests)+'人 ／ 客単価：'+yen(sp));
    if(canPL){
      lines.push('　原価率：'+pctFL(o.cost)+' ／ 人件費率：'+pctFL(o.labor)+' ／ FL：'+pctFL(o.cost+o.labor));
      lines.push('　利益(FL後)：'+yen(S2-o.cost-o.labor));
    }
  }
  if(denied.length) lines.push('　※ '+denied.join('・')+'は閲覧権限がないため表示できません');
  return { text:lines.join('\n'), chart: want(/推移|グラフ/)?aiTrendChart(per,nameSet,null,metric):null };
}
function viewAI(){
  const examples=[
    '鳥一代 本店 今年のランチの単価は？ 推移も',
    '全店 今月の売上と前年比',
    '黒霧屋 新横浜 先月のFLと利益',
    '鶏武者 川崎店 今年の客数の推移',
    '芝の鳥一代 6月の原価率と人件費率',
  ];
  const r=S.aiResult;
  let h=`<div class="panel"><div class="panel-head"><div><h3>AI検索</h3><div class="sub">ダッシュボード内のデータから、店舗・期間・媒体・指標を読み取って回答します（社内データのみで計算・外部送信なし）</div></div></div>
  <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
    <input id="ai-q" type="text" value="${esc(S.aiQ||'')}" placeholder="例：鳥一代 本店 今年のランチの単価は？ 推移も" style="flex:1;min-width:260px;padding:11px 13px" onkeydown="if(event.key==='Enter')App.aiRun()">
    <button class="icon-btn primary" onclick="App.aiRun()">検索</button>
  </div>
  <div style="display:flex;gap:7px;flex-wrap:wrap;margin-bottom:4px">
    ${examples.map(e=>`<button onclick="App.aiFill(this.dataset.q)" data-q="${esc(e)}" style="padding:6px 12px;border-radius:999px;background:#fbf8f1;border:1px solid var(--line2);font-size:11.5px;color:var(--ink2);cursor:pointer">${esc(e)}</button>`).join('')}
  </div>`;
  if(r){
    h+=`<div style="background:#fbf8f1;border:1px solid var(--line2);border-radius:12px;padding:16px 18px;margin-top:12px">
      <div style="white-space:pre-wrap;font-size:14px;line-height:1.95;color:var(--ink)">${esc(r.text)}</div>
      ${r.chart?'<div style="margin-top:12px">'+r.chart+'</div>':''}</div>`;
  }
  h+=`<div class="sub" style="margin-top:12px">対応語の例：期間＝今日/今週/先週/今月/先月/◯月/今年/去年　指標＝売上・客数・単価・原価率・人件費率・FL・利益・口コミ・未入金　「推移」を付けるとグラフ表示</div></div>`;
  return h;
}

/* ---------------- アカウント管理 ---------------- */
function viewAccounts(){
  if(!isAdminRole()) return `<div class="panel"><div class="empty">アカウント管理の権限がありません</div></div>`;
  const live=!!(S.auth&&S.auth.token);
  if(live&&S.accounts===null){ loadAccounts(); }
  const list=live?(S.accounts||[]):demoAccounts();
  let h=`<div class="ctrl-bar no-print">
    <button class="icon-btn primary" onclick="App.editAccount('')">＋ 新規アカウント発行</button>
    <button class="icon-btn primary" onclick="App.openInvite()">🔗 招待リンクを発行</button>
    <span class="period-label">${live?'スプレッドシート「アカウント」シートと連動しています':'デモモード：このブラウザ内にのみ保存されます（API接続後はシート管理）'}</span>
  </div>`;
  if(S.accErr) h+=`<div class="login-err" style="margin:10px 0">${esc(S.accErr)}</div>`;
  h+=`<div class="panel"><div class="panel-head"><div><h3>発行済みアカウント</h3><div class="sub">権限: 社長・本部＝全店＋アカウント管理 ／ マネージャー＝担当店舗 ／ 店舗＝自店のみ</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>ログインID</th><th>表示名</th><th>権限</th><th>役職</th><th>担当店舗</th><th>表示タブ</th><th>使える機能</th><th>状態</th><th>メモ</th><th></th></tr></thead><tbody>`;
  list.forEach(a=>{
    const ovTabs=parseTabsSpec(a.tabs);
    const ovPerms=parseFeatureSpec(a.perms);
    const permCell=ovPerms
      ? (ovPerms.length?esc(ovPerms.map(k=>FEATURE_LABELS[k].replace(/（.*$/,'')).join('・')):'<span class="mut">なし</span>')
      : ((ROLE_FEATURES[a.role]||[]).length?'<span class="mut">既定（全部）</span>':'<span class="mut">既定（なし）</span>');
    h+=`<tr><td>${esc(a.id)}</td><td style="text-align:right">${esc(a.name)}</td><td>${esc(a.role)}</td>
    <td>${a.position?esc(a.position):'<span class="mut">—</span>'}</td>
    <td style="max-width:280px;white-space:normal">${esc(a.stores)}</td>
    <td style="max-width:220px;white-space:normal;font-size:11px">${ovTabs?esc(ovTabs.map(k=>TAB_LABELS[k]).join('・')):'<span class="mut">既定</span>'}</td>
    <td style="max-width:200px;white-space:normal;font-size:11px">${permCell}</td>
    <td>${a.active!==false?'<span class="badge ok">有効</span>':'<span class="badge ng">無効</span>'}</td>
    <td class="mut" style="white-space:normal">${esc(a.memo||'')}</td>
    <td><button class="icon-btn" onclick="App.editAccount(this.dataset.i)" data-i="${esc(a.id)}">編集</button></td></tr>`;
  });
  h+=`</tbody></table></div></div>`;
  h+=`<div class="note-box no-print">パスワードはセキュリティのため一覧に表示されません。変更する場合は「編集」からパスワード欄に新しい値を入力してください（空欄のままなら変更されません）。${live?'アカウントの実体はスプレッドシートの「アカウント」シートにあり、シート上で直接編集することもできます。':''}</div>`;
  if(live) h+=roleDefPanel_();
  return h;
}
/* ---- 役職・権限ごとの既定の編集欄（2026-12-13: シート DB_権限定義 → DB dash_role_defaults） ---- */
function roleDefRowsFromD_(){
  const out=[]; Object.keys(D.roleDef||{}).forEach(k=>{ const i=k.indexOf('|'); const r=D.roleDef[k]; out.push({ kind:k.slice(0,i), name:k.slice(i+1), tabs:r.tabs||'', feats:r.feats||'' }); });
  return out;
}
function roleDefPanel_(){
  if(!S.roleDefEdit) S.roleDefEdit=roleDefRowsFromD_();
  const rows=S.roleDefEdit;
  const inp=(i,f,w)=>`<input style="width:${w}px;font-family:var(--sans);font-size:12px;color:var(--ink);background:#fff;border:1px solid var(--line2);border-radius:6px;padding:5px 8px" value="${esc(rows[i][f])}" oninput="App.roleDefSet(${i},'${f}',this.value)">`;
  let h=`<div class="panel"><div class="panel-head"><div><h3>役職・権限ごとの既定（表示タブ・使える機能）</h3><div class="sub">アカウント個別の設定が最優先 → 次に「役職」の行 → 次に「権限」の行 → 最後にコード内の既定。空欄は上位の既定に従います。使える機能に「なし」と書くと1つも使えません。</div></div></div>
  <div class="scroll-x"><table class="tbl"><thead><tr><th>区分</th><th>名称</th><th>表示するタブ（、区切り）</th><th>使える機能（、区切り）</th><th></th></tr></thead><tbody>`;
  rows.forEach((r,i)=>{
    h+=`<tr><td><select style="font-family:var(--sans);font-size:12px;color:var(--ink);background:#fff;border:1px solid var(--line2);border-radius:6px;padding:5px 8px" onchange="App.roleDefSet(${i},'kind',this.value)"><option${r.kind==='権限'?' selected':''}>権限</option><option${r.kind==='役職'?' selected':''}>役職</option></select></td>
    <td>${inp(i,'name',110)}</td><td>${inp(i,'tabs',360)}</td><td>${inp(i,'feats',280)}</td>
    <td><button class="icon-btn" onclick="App.roleDefDel(${i})">削除</button></td></tr>`;
  });
  h+=`</tbody></table></div>
  <div class="ctrl-bar no-print"><button class="icon-btn" onclick="App.roleDefAdd()">＋ 行を追加</button><button class="icon-btn primary" onclick="App.roleDefSave()">この内容で保存</button>${S.roleDefMsg?`<span class="period-label">${esc(S.roleDefMsg)}</span>`:''}</div></div>`;
  return h;
}
async function loadAccounts(){
  try{
    const d=await api({ action:'accounts', token:S.auth.token });
    if(d.ok){ S.accounts=d.accounts; S.accErr=''; }
    else { S.accounts=[]; S.accErr=d.error||'取得に失敗しました'; }
  }catch(e){ S.accounts=[]; S.accErr='通信エラー: '+e.message; }
  if(S.tab==='accounts') render();
}

/* ---------------- モーダル ---------------- */

/* ---- PL入力（表形式・F3・2026-10-05）----
 * 正本はSupabase pl_entries（年月必須・変更履歴つき）。表で見渡して編集／スプレッドシートから貼り付け／現状の出力(コピー)ができる。
 * 保存はRPC pl_entries_bulk_upsert（1行でも不正なら何も書かない・理由を行ごとに表示）。削除はソフト削除（履歴に残る）。 */
async function plRpc_(name, body){
  const jwt=await portalAccessToken().catch(()=>null); if(!jwt) throw new Error('統合アカウントでログインしてください');
  const res=await fetch(SSO_SUPA_URL+'/rest/v1/rpc/'+name,{ method:'POST', headers:{ 'Content-Type':'application/json', apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt }, body:JSON.stringify(body||{}) });
  const d=await res.json().catch(()=>null);
  if(!res.ok) throw new Error((d&&(d.message||d.error))||('HTTP '+res.status));
  return d;
}

// ===== PL入力のSupabase正本化 切替スイッチ（2026-10-05）=====
// true: 旧入力(MF取込・期間一括)の保存先を pl_entries(Supabase)へ付け替え、旧「経費を入力」ボタンは出さない（表形式の「PL入力（表）」を使う）。
// 切替当日に true にして公開する（それまではGAS/シート経路のまま。pl_entries への試し入力は切替時に再取込で上書きされる）。
const PL_ENTRIES_INPUT_=true;
// 手入力を保存した直後: kd_pl_monthly_summary を更新（Edge keiei-api-pl-refresh・約5秒・GAS非経由）→数秒後にkdを再取得して画面を最新化。
// 広告の保存（Supabase RPC）の直後: 集計表(kd_ad_monthly)とPLを作り直す起動口を呼び、数秒後と少し後にkdを取り直して画面へ反映する（2026-12-13）
async function adAfterSave_(){
  try{
    const jwt=await portalAccessToken().catch(()=>null);
    if(jwt) fetch(SSO_SUPA_URL+'/functions/v1/keiei-api-pl-refresh',{ method:'POST', headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt, 'Content-Type':'application/json' }, body:JSON.stringify({ ad:true }) }).catch(()=>{});
  }catch(e){}
  const again=()=>{ if(S.auth){ fetchKdEntries_().then(()=>{ if(!userEditing_()) render(); }).catch(()=>{}); } };
  setTimeout(again,6000); setTimeout(again,20000);
}
async function plAfterSave_(tries){
  try{
    const jwt=await portalAccessToken().catch(()=>null);
    if(jwt){
      const r=await fetch(SSO_SUPA_URL+'/functions/v1/keiei-api-pl-refresh',{ method:'POST', headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt } });
      const d=await r.json().catch(()=>null);
      if(d&&d.started===false&&(tries||0)<3){ setTimeout(()=>plAfterSave_((tries||0)+1),4000); return; }   // 「更新中」なら数秒後にもう一度
    }
  }catch(e){}
  setTimeout(()=>{ if(S.auth){ fetchKdEntries_(); fetchPlKd_(true); } },7000);
}
// ===== スポット人件費のSupabase正本化 切替スイッチ（2026-10-13・GASなし）=====
// true: スポット人件費の保存/修正/削除を Supabase RPC(spot_entry_save/spot_entry_delete)で直接行う（GAS・スプレッドシートは使わない）。
// DB側の切替(app_secrets.spot_source='entries')とセットで公開する。false=従来のGAS経路。
const SPOT_SUPA_=true;
async function spotSave_(a){   // a={id,store,date,kind,amount,headcount,memo,requesterName,requesterId} → {ok,id,error}
  if(SPOT_SUPA_){
    const hc=String(a.headcount==null?'':a.headcount).trim();
    try{
      const d=await plRpc_('spot_entry_save',{ p_id:a.id||null, p_store_name:a.store, p_date:a.date, p_kind:a.kind, p_amount:Number(a.amount),
        p_headcount:hc===''?null:Number(hc), p_memo:a.memo||'', p_requester:a.requesterName||'', p_actor:null });
      return d||{ ok:false, error:'応答がありません' };
    }catch(e){ return { ok:false, error:String(e&&e.message||e) }; }
  }
  if(!S.auth||!S.auth.token) return { ok:false, error:noGasMsg_('スプレッドシート接続時のみ保存できます') };
  return await api({ action:'saveSpotEntry', token:S.auth.token, id:a.id||'', store:a.store, date:a.date, kind:a.kind, amount:a.amount, headcount:a.headcount==null?'':a.headcount, memo:a.memo||'', requesterName:a.requesterName, requesterId:a.requesterId });
}
async function spotDelete_(id){
  if(SPOT_SUPA_){ try{ return (await plRpc_('spot_entry_delete',{ p_id:id, p_actor:null }))||{ ok:false, error:'応答がありません' }; }catch(e){ return { ok:false, error:String(e&&e.message||e) }; } }
  if(!S.auth||!S.auth.token) return { ok:false, error:noGasMsg_('スプレッドシート接続時のみ削除できます') };
  return await api({ action:'deleteSpotEntry', token:S.auth.token, id });
}
// 保存/削除の後始末: 一覧(kd_spot_entriesはDBトリガで即時更新済み)を読み直し、月次PLの自動行(正本から再計算済み)をkdへ反映
async function spotAfterSave_(){
  if(SPOT_SUPA_){ await fetchKdEntries_(); plAfterSave_(); return; }
  await fetchData(true,{ only:['スポット人件費'], partial:true }); if(S.useBqDaily) fetchSpotBQ();
}
// ===== 店舗間の仕入れ移動のSupabase化 切替スイッチ（2026-10-13・GASなし）=====
// true: 登録/取消/一覧/承認待ち/承認/却下をSupabase RPC(cost_transfer_*)で直接行う。移動の行は正本pl_entriesに書く（DB_PL/GASは使わない）。
const CT_SUPA_=true;
async function ctApi_(action, p){
  p=p||{};
  if(!CT_SUPA_){ return await api(Object.assign({ action, token:S.auth&&S.auth.token }, p)); }
  try{
    switch(action){
      case 'costTransferList': return await plRpc_('cost_transfer_list',{});
      case 'costTransferPendingList': return await plRpc_('cost_transfer_pending_list',{});
      case 'costTransferAdd': return await plRpc_('cost_transfer_add',{ p_date:p.date, p_from:p.fromStore, p_to:p.toStore, p_items:JSON.parse(p.items||'[]'), p_actor:null });
      case 'costTransferCancel': return await plRpc_('cost_transfer_cancel',{ p_id:p.id, p_actor:null });
      case 'costTransferApprove': return await plRpc_('cost_transfer_approve',{ p_request:p.id, p_actor:null });
      case 'costTransferReject': return await plRpc_('cost_transfer_reject',{ p_request:p.id, p_reason:p.reason||'', p_actor:null });
    }
  }catch(e){ return { ok:false, error:String(e&&e.message||e) }; }
  return { ok:false, error:'未対応の操作です: '+action };
}
// 変更後の後始末: PLの集計(kd)を作り直して読み直す（GASは使わない）
async function ctAfterChange_(){
  if(CT_SUPA_){ plAfterSave_(); return; }
  await fetchData(true,{ only:['pl','PL'], partial:true }); if(S.useBqDaily) await fetchPlBQ();
}
async function plEntriesReplaceKeys_(storeName, entries, memoTag){
  // entries=[[ym,item,cat,amount,sub]...]。同じ（年月×科目×補助科目）の手入力行を消してから入れ直す（旧GASの差し替えと同じ挙動）。
  const yms=[...new Set(entries.map(e=>e[0]))].sort(); if(!yms.length) return { inserted:0, deleted:0 };
  const body={ p_from:yms[0], p_to:yms[yms.length-1], p_store:null, p_include_deleted:false };
  if(storeName){ const id=storeIdByName_(storeName); if(!id) throw new Error('店舗IDが不明: '+storeName); body.p_store=id; }
  const ex=await plRpc_('pl_entries_export', body);
  const keys=new Set(entries.map(e=>e[0]+'\t'+String(e[1]).trim()+'\t'+String(e[4]||'').trim()));
  const del=(ex.rows||[]).filter(r=>(r.source||'手入力')==='手入力'&&String(r.store_name||'')===String(storeName||'')&&keys.has(r.year_month+'\t'+String(r.item).trim()+'\t'+String(r.sub_item||'').trim())).map(r=>r.id);
  const rows=entries.filter(e=>Number(e[3])>0).map(e=>({ year_month:e[0], store_name:storeName||'', item:String(e[1]).trim(), category:String(e[2]||'O').toUpperCase(), amount:String(e[3]), memo:memoTag||'', sub_item:String(e[4]||''), source:'手入力' }));
  // 先に検証だけ（不正なら何も消さない）
  if(rows.length){ const v=await plRpc_('pl_entries_bulk_upsert',{ p_rows:rows, p_mode:'upsert', p_dry_run:true, p_actor:null, p_scope:[] }); if(!v||v.ok===false) throw new Error('入力に不正な行があります: '+JSON.stringify((v&&v.errors||[]).slice(0,3))); }
  if(del.length) await plRpc_('pl_entries_delete',{ p_ids:del, p_actor:null });
  let ins=0; if(rows.length){ const r=await plRpc_('pl_entries_bulk_upsert',{ p_rows:rows, p_mode:'upsert', p_dry_run:false, p_actor:null, p_scope:[] }); if(!r||r.ok===false) throw new Error('保存に失敗しました'); ins=r.inserted||0; }
  return { inserted:ins, deleted:del.length };
}
function plgRowHtml_(r,i){
  const err=(S.modal.errs||{})[i]; const st='width:100%;box-sizing:border-box;padding:3px 4px;font-size:12px';
  const cell=(f,w,extra)=>`<td style="padding:1px 2px"><input style="${st};${extra||''}" value="${esc(r[f]==null?'':r[f])}" oninput="App.plgSet(${i},'${f}',this.value)"></td>`;
  return `<tr style="${r._del?'opacity:.4;text-decoration:line-through;':''}${err?'background:#fbe9e4;':''}" title="${esc(err||'')}">
    ${cell('ym')}${cell('store')}${cell('item')}<td style="padding:1px 2px"><select style="${st}" oninput="App.plgSet(${i},'cat',this.value)">${PLG_CATS_.map(c=>`<option ${String(r.cat||'').toUpperCase()===c?'selected':''}>${c}</option>`).join('')}</select></td>
    ${cell('amount',0,'text-align:right')}${cell('sub')}${cell('memo')}
    <td style="font-size:11px;color:#8c8375;white-space:nowrap">${esc(r.source||(r.id?'':'新規'))}</td>
    <td><button class="icon-btn" style="padding:1px 6px" onclick="App.plgDel(${i})">${r._del?'↩':'🗑'}</button></td></tr>${err?`<tr><td colspan="9" style="color:#b5502f;font-size:11px;padding:0 4px 4px">⚠ ${esc(err)}</td></tr>`:''}`;
}
const PLG_CATS_=['F','L','A','R','O','S','X'];
function plgBodyHtml_(){ const rows=S.modal.rows||[]; return rows.length?rows.map((r,i)=>plgRowHtml_(r,i)).join(''):`<tr><td colspan="9" class="empty" style="padding:24px;text-align:center;color:#8c8375">${S.modal.loading?'読み込み中…':'この条件の行がありません（＋行を追加／貼り付け取込ができます）'}</td></tr>`; }
function plGridModal(){
  const m=S.modal; const stores=allStores();
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:1180px;width:96vw">
    <h3>📝 PL入力（表形式）</h3>
    <div class="sub">年月は必須です。保存すると Supabase に直接書き込まれ（変更履歴つき）、PL画面に反映されます。スプレッドシートからの貼り付け（列の順: 年月・店舗名・勘定科目・区分・金額・メモ・補助科目）もできます。</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0">
      <input type="month" value="${esc(m.from)}" oninput="S.modal.from=this.value"> 〜 <input type="month" value="${esc(m.to)}" oninput="S.modal.to=this.value">
      <select oninput="S.modal.store=this.value"><option value="all" ${m.store==='all'?'selected':''}>全店</option><option value="__common__" ${m.store==='__common__'?'selected':''}>全社共通のみ</option>${stores.map(x=>`<option ${m.store===x?'selected':''}>${esc(x)}</option>`).join('')}</select>
      <button class="icon-btn" onclick="App.plgLoad()">読み込み</button>
      <button class="icon-btn" onclick="App.plgAdd()">＋ 行を追加</button>
      <button class="icon-btn" onclick="App.plgPasteToggle()">📋 貼り付け取込</button>
      <button class="icon-btn" onclick="App.plgCopy()">⧉ 表をコピー</button>
    </div>
    <div id="plg-paste" style="display:${m.paste?'block':'none'};margin:6px 0"><textarea id="plg-paste-ta" style="width:100%;height:90px;font:12px monospace" placeholder="スプレッドシートの行をコピーして、ここに貼り付けます"></textarea><button class="icon-btn" onclick="App.plgPasteApply()">この内容を表に追加</button></div>
    <div class="scroll-x" style="max-height:52vh"><table class="tbl" style="min-width:980px"><thead><tr><th>年月</th><th>店舗名（空=全社共通）</th><th>勘定科目</th><th>区分</th><th>金額</th><th>補助科目</th><th>メモ</th><th>由来</th><th></th></tr></thead><tbody id="plg-body">${plgBodyHtml_()}</tbody></table></div>
    <label style="font-size:12px;display:block;margin-top:8px"><input type="checkbox" ${m.replace?'checked':''} onchange="S.modal.replace=this.checked"> 表にある（年月×店舗）の手入力行を、いまの表の内容で置き換える（表にない手入力行は削除されます）</label>
    <div id="plg-msg" style="font-size:12px;color:${m.err?'#b5502f':'#4a7a6a'};margin:8px 0;white-space:pre-wrap">${esc(m.msg||'')}</div>
    <div class="modal-btns"><button class="icon-btn" onclick="App.plgSave(true)">検証だけ</button><button class="icon-btn primary" onclick="App.plgSave(false)">保存</button><button class="icon-btn" onclick="App.closeModal()">閉じる</button></div>
  </div></div>`;
}
function plgPayload_(){
  const m=S.modal, rows=[], idx=[], dels=[];
  (m.rows||[]).forEach((r,i)=>{
    if(r._del){ if(r.id) dels.push(r.id); return; }
    if(r.id&&!r._dirty&&!m.replace) return;
    if(!r.id&&!String(r.item||'').trim()&&!String(r.amount||'').trim()) return;   // 空の新規行は無視
    const o={ year_month:String(r.ym||'').trim(), store_name:String(r.store||'').trim(), item:String(r.item||'').trim(), category:String(r.cat||'').trim().toUpperCase(), amount:String(r.amount==null?'':r.amount).trim(), memo:String(r.memo||''), sub_item:String(r.sub||'') };
    if(r.id) o.id=r.id; if(r.source) o.source=r.source; if(r.source_key) o.source_key=r.source_key;
    rows.push(o); idx.push(i);
  });
  return { rows, idx, dels };
}
// PL保存の直後に、画面の明細(D.pl)へ保存内容を先に反映する（再集計は数十秒かかるため）。本番の再集計後の取り直しで正しい値に置き換わる。
function plApplyLocal_(){
  try{
    const m=S.modal; if(!m||m.type!=='plGrid'||m.replace||!Array.isArray(D.pl)) return;
    const key=(ym,st,item,cat,amt,sub)=>{ const t=parseYm(String(ym).replace('-','/'))||parseYm(ym); return [t,normStore(st||''),String(item||'').trim(),plCatOf(cat),Number(amt)||0,String(sub||'').trim()].join('|'); };
    const takeOut=(o)=>{ const k=key(o.ym,o.store,o.item,o.cat,o.amount,o.sub); const i=D.pl.findIndex(r=>[r.t,normStore(r.store||''),r.item,r.cat,Number(r.amount)||0,String(r.sub||'').trim()].join('|')===k); if(i>=0) D.pl.splice(i,1); };
    const adds=[];
    (m.rows||[]).forEach(r=>{
      if(r._del){ if(r.id&&r._o) takeOut(r._o); return; }
      if(r.id&&!r._dirty) return;
      if(!r.id&&!String(r.item||'').trim()&&!String(r.amount||'').trim()) return;
      if(r.id&&r._o) takeOut(r._o);
      const t=parseYm(String(r.ym||'').replace('-','/'))||parseYm(r.ym); if(!t) return;
      adds.push({ store:String(r.store||'').trim(), t:new Date(new Date(t).getFullYear(),new Date(t).getMonth(),1).getTime(), item:String(r.item||'').trim(), cat:plCatOf(r.cat), amount:num(r.amount), memo:String(r.memo||'').trim(), sub:String(r.sub||'').trim() });
    });
    adds.forEach(x=>D.pl.push(x));
  }catch(e){ /* 反映できなくても、あとの取り直しで正しくなる */ }
}
function viewModal(){
  if(S.modal==='connect') return connectModal();
  if(S.modal&&S.modal.type==='account') return accountModal();
  if(S.modal&&S.modal.type==='invite') return inviteModal();
  if(S.modal&&S.modal.type==='weekly') return weeklyModal();
  if(S.modal&&S.modal.type==='target') return targetModal();
  if(S.modal&&S.modal.type==='targetDay') return targetDayModal();
  if(S.modal&&S.modal.type==='depImport') return depImportModal();
  if(S.modal&&S.modal.type==='mfImport') return mfImportModal();
  if(S.modal&&S.modal.type==='depNote') return depNoteModal();
  if(S.modal&&S.modal.type==='depVar') return depVarModal();
  if(S.modal&&S.modal.type==='plInput') return plInputModal();
  if(S.modal&&S.modal.type==='plGrid') return plGridModal();
  if(S.modal&&S.modal.type==='adInput') return adInputModal();
  if(S.modal&&S.modal.type==='adSales') return adSalesModal();
  if(S.modal&&S.modal.type==='rsvImport') return rsvImportModal();
  if(S.modal&&S.modal.type==='event') return eventModal();
  if(S.modal&&S.modal.type==='rsvDetail') return rsvDetailModal();
  if(S.modal&&S.modal.type==='plStorePick') return plStorePickModal();
  if(S.modal&&S.modal.type==='spotInput') return spotInputModal();
  if(S.modal&&S.modal.type==='reqEdit') return reqEditModal();
  if(S.modal&&S.modal.type==='costTransfer') return costTransferModal();
  if(S.modal&&S.modal.type==='costTransferAdmin') return costTransferAdminModal();
  if(S.modal&&S.modal.type==='tanka') return tankaModal();
  if(S.modal&&S.modal.type==='mediaFee') return mediaFeeModal();
  return '';
}
/* ---- 目標入力モーダル：日別売上（昨年同週同曜日を指標表示）＋月次目標 ---- */
function targetModal(){
  const m=S.modal;
  const stores=scopeStores();
  const st=m.store&&stores.includes(m.store)?m.store:stores[0];
  const [y,mo]=(m.month||'').split('-').map(Number);
  const lastDay=new Date(y,mo,0).getDate();
  const stSet=new Set([st]);
  const goals={}; for(const r of D.targets){ if(r.store!==st) continue; const d2=new Date(r.t); if(d2.getFullYear()===y&&d2.getMonth()===mo-1) goals[d2.getDate()]=r.goal; }
  const tmEx=D.targetsM.find(r=>{ const d2=new Date(r.t); return r.store===st&&d2.getFullYear()===y&&d2.getMonth()===mo-1; })||{};
  let grid='', initTotal=0, lyTotal=0;
  for(let d2=1;d2<=lastDay;d2++){
    const dt=new Date(y,mo-1,d2); const t=dayMs(dt);
    const ly=dailySalesOf(stSet,t-LY_MS);
    if(goals[d2]!=null&&goals[d2]>0) initTotal+=Math.round(goals[d2]);
    if(ly>0) lyTotal+=ly;
    grid+=`<tr${isHolidayOrSunday(dt)?' style="background:#fbf6f3"':''}><td style="white-space:nowrap">${mdw(dt)}</td>
      <td class="mut" style="white-space:nowrap">${ly>0?yen(ly):'—'}</td>
      <td><input type="number" id="tg-d-${d2}" data-ly="${ly}" oninput="App.tgtRecalc()" value="${goals[d2]!=null&&goals[d2]>0?Math.round(goals[d2]):''}" placeholder="${ly>0?Math.round(ly):''}" style="width:110px;text-align:right;padding:5px 8px"></td></tr>`;
  }
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:560px">
    <h3>目標入力（${y}年${mo}月）</h3>
    <div class="sub">「昨年同週同曜日」＝364日前（52週前の同じ曜日）の売上実績。空欄の日は目標なし扱いです。</div>
    <div style="margin-top:10px;padding:10px 14px;background:#f3f5f0;border:1px solid #d7ddcf;border-radius:10px;display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:6px">
      <span style="font-size:12.5px;color:#5c5348;font-weight:700">月間売上目標 合計</span>
      <span><b id="tg-total" data-ly="${lyTotal}" style="font-size:19px;color:#3d5163">${yen(initTotal)}</b>
        <span class="mut" style="font-size:11px" id="tg-total-cmp">${lyTotal>0?'／ 昨年同曜日合計 '+yen(lyTotal)+'（'+(initTotal>0?(initTotal/lyTotal*100).toFixed(0)+'%）':'—）'):''}</span></span>
    </div>
    <div class="form-grid" style="margin-top:10px">
      <div><label>店舗</label><select id="tg-store" onchange="App.tgtSwitch()">${stores.map(s=>`<option ${st===s?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
      <div><label>対象月</label><input type="month" id="tg-month" value="${m.month}" onchange="App.tgtSwitch()"></div>
    </div>
    <div style="display:flex;gap:8px;align-items:center;margin:8px 0">
      <span style="font-size:12px;color:#8c8375">一括入力：昨年同曜日 ×</span>
      <input type="number" id="tg-pct" value="105" style="width:64px;text-align:right;padding:5px 8px">%
      <button class="icon-btn" onclick="App.tgtFill()">全日に反映</button>
      <button class="icon-btn" onclick="App.tgtClear()">クリア</button>
    </div>
    <div class="scroll-x" style="max-height:300px;overflow-y:auto;border:1px solid var(--line2);border-radius:10px">
      <table class="tbl"><thead><tr><th>日付</th><th>昨年同週同曜日</th><th>売上目標</th></tr></thead><tbody>${grid}</tbody></table>
    </div>
    <div style="margin-top:14px;font-weight:700;font-size:13px">月次目標（この月・この店舗）</div>
    <div class="sub" style="margin:2px 0 6px">人件費・仕入は「売上に対する％」で入力（例 20 → 売上の20%）。点数・件数は実数。</div>
    <div class="form-grid" style="margin-top:4px">
      <div><label>アルバイト人件費率（%）</label><input type="number" step="0.1" id="tg-pa" value="${tmEx.pa>0?tmEx.pa:''}" placeholder="例 15"></div>
      <div><label>社員人件費率（%）</label><input type="number" step="0.1" id="tg-emp" value="${tmEx.emp>0?tmEx.emp:''}" placeholder="例 12"></div>
      <div><label>仕入原価率（%）</label><input type="number" step="0.1" id="tg-cost" value="${tmEx.cost>0?tmEx.cost:''}" placeholder="例 30"></div>
      <div><label>ダイニー点数（例 4.5）</label><input type="number" step="0.1" id="tg-dinii" value="${tmEx.dinii>0?tmEx.dinii:''}"></div>
      <div><label>Google口コミ件数（月間増加数）</label><input type="number" id="tg-review" value="${tmEx.review>0?Math.round(tmEx.review):''}"></div>
    </div>
    <div id="tg-msg" style="font-size:12px;color:#b5502f;margin:6px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" onclick="App.saveTargetInput()">保存</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
/* ---- 日別 目標の1日修正モーダル（日別予実の「編集」から）---- */
function targetDayModal(){
  const m=S.modal; const store=m.store, date=m.date;
  const [y,mo,da]=date.split('-').map(Number);
  const dt=new Date(y,mo-1,da); const t=dayMs(dt); const stSet=new Set([store]);
  const cur=D.targets.find(r=>r.store===store && dayMs(new Date(r.t))===t);
  const goal=cur?Math.round(cur.goal):'';
  const ly=dailySalesOf(stSet,t-LY_MS);
  const act=t<=dayMs(D.refDate||new Date())?dailySalesOf(stSet,t):null;
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:380px">
    <h3>目標の修正</h3>
    <div class="sub">${esc(store)} ／ ${mdw(dt)}</div>
    <div style="margin:10px 0;font-size:12.5px;color:#5c5348;line-height:1.7">
      昨年同週同曜日：<b>${ly>0?yen(ly):'—'}</b><br>
      売上実績：<b>${act!=null?yen(act):'—（未確定）'}</b>
    </div>
    <div><label style="font-size:12px;color:#8c8375">売上目標（円）</label>
      <input type="number" id="td-goal" value="${goal}" placeholder="${ly>0?Math.round(ly):'例 300000'}" style="width:100%;text-align:right;padding:7px 10px;margin-top:3px"></div>
    <div class="sub" style="margin-top:5px">空欄にして保存すると、この日の目標を削除します。</div>
    <div id="td-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" onclick="App.saveTargetDay()">保存</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
// 入金の備考モーダル（社長・本部のみ・日付×店舗で1件）
function depNoteModal(){
  const m=S.modal;
  const d=m.date.split('-');
  const dtLabel=`${+d[1]}/${+d[2]}`;
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal">
    <h3>入金の備考</h3>
    <div class="sub">${esc(m.store)} ／ ${dtLabel} の入金についてのメモ（社長・本部のみ編集できます）</div>
    <textarea id="dn-note" rows="4" style="width:100%;font-family:var(--sans);font-size:13px;color:var(--ink);background:#fff;border:1px solid var(--line2);border-radius:8px;padding:9px 11px;outline:none" placeholder="例: 現金分は翌週まとめて入金予定 / 釣銭準備金から補填">${esc(m.note||'')}</textarea>
    <div id="dn-msg" style="font-size:12px;color:#b5502f;margin:8px 0 0"></div>
    <div class="modal-btns">
      ${m.note?'<button class="icon-btn" style="margin-right:auto;color:#b5502f" onclick="App.saveDepNote(true)">削除</button>':''}
      <button class="icon-btn primary" onclick="App.saveDepNote(false)">保存</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div></div></div>`;
}
function depVarBal_(m){ const B=D.depBalMap_; return (B&&B.store===m.store&&m.date in B.map)?Math.round(B.map[m.date]):null; }
function depVarModal(){
  const m=S.modal; const d=m.date.split('-'); const t=dayMs(new Date(+d[0],+d[1]-1,+d[2]));
  const ex=(D.depVar||[]).filter(r=>normStore(r.store)===normStore(m.store)&&r.t===t);
  const bal=depVarBal_(m);
  const inp='width:100%;font-family:var(--sans);font-size:13px;color:var(--ink);background:#fff;border:1px solid var(--line2);border-radius:8px;padding:8px 10px;outline:none';
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal">
    <h3>実際の小銭残高に合わせる</h3>
    <div class="sub">${esc(m.store)} ／ ${+d[1]}/${+d[2]}　数えた小銭残高（レジに残っている現金）を入れると、画面の残高との差が「レジ金差異」として自動で記録されます（社長・本部のみ）。</div>
    ${bal==null?`<div style="margin:10px 0;color:#b5502f;font-size:13px">この日の残高がまだ分かりません（データ待ちの日です）。データが入ってから入れてください。</div>`:`
    <div style="margin:10px 0;font-size:13.5px">この日の終わりの、画面の小銭残高：<b style="color:${bal<0?'#2f6f9f':'#3d3a33'}">${yen(bal)}</b>${bal<0?'（マイナス＝過剰入金）':''}</div>
    ${ex.length?`<div style="margin:8px 0;font-size:12.5px"><b>この日に入れた差異</b>${ex.map(r=>`<div style="display:flex;gap:8px;align-items:center;margin-top:4px"><span style="flex:1">${r.amount<0?'不足':'過剰'} ${yen(Math.abs(r.amount))}${r.note?'（'+esc(r.note)+'）':''}<span class="mut" style="font-size:11px"> ${esc(r.by)}</span></span><button class="icon-btn" style="color:#b5502f" data-id="${esc(r.id)}" onclick="App.delDepVar(this.dataset.id)">削除</button></div>`).join('')}</div>`:''}
    <input id="dv-actual" type="number" inputmode="numeric" min="0" step="1" placeholder="実際の小銭残高（円）" oninput="App.depVarPreview()" style="${inp};margin-bottom:6px">
    <div id="dv-prev" class="mut" style="font-size:12.5px;margin:0 0 8px;min-height:18px"></div>
    <input id="dv-note" type="text" placeholder="メモ（任意。例: 釣銭の数え間違い）" style="${inp}">
    <div class="mut" style="font-size:11.5px;margin-top:8px;line-height:1.6">※マイナスの残高（過剰入金）を、次回の入金を少なくして解消するときは、差異を入れないでください（入金額で自然に合います）。</div>`}
    <div id="dv-msg" style="font-size:12px;color:#b5502f;margin:8px 0 0"></div>
    <div class="modal-btns">${bal==null?'':'<button class="icon-btn primary" onclick="App.saveDepVar()">この残高に合わせる</button>'}<button class="icon-btn" onclick="App.closeModal()">閉じる</button></div>
  </div></div>`;
}
/* ---- 口座CSVインポートモーダル（入金管理）----
 * 銀行の入出金明細CSVを選ぶ→入金行(入金額>0)を抽出してプレビュー→取込実行で
 * GAS経由で 売上DBスプレッドシートの入金DB と ダッシュボードの入金DB の両方に追記する。
 * 店舗はプルダウンで選んだ1店舗に紐付け（口座＝店舗単位のため）。重複行はサーバー側でスキップ。 */
// 2026-12-01 社長決定: 口座CSVの手動取込は停止（店舗を選び間違えると別の店舗の入金が二重に入る事故が起きたため）。
// 入金は自動取込（GMO=毎日15:00取得→15:10送信／PayPay=毎日の取込）に一本化。戻すときは false にして公開（緊急用・通常は戻さない）。
const DEP_MANUAL_IMPORT_STOPPED=true;
const DEP_MANUAL_IMPORT_STOPPED_MSG='口座CSVの手動取込は停止しました。入金は自動で取り込まれます（取り込めていない入金があるときは本部へ）';
let DEP_IMPORT={rows:[],file:''};
function depImportModal(){
  const stores=scopeStores();
  const cur=selStoreName()&&stores.includes(selStoreName())?selStoreName():stores[0];
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:560px">
    <h3>口座CSVの取込（入金）</h3>
    <div class="sub">銀行からダウンロードした入出金明細CSVを選ぶと、入金行だけを抽出して取り込みます（文字コードはShift_JIS/UTF-8どちらでも可）。取り込んだ内容はスプレッドシート（売上DBの入金DB）にも自動反映されます。</div>
    <div class="form-grid" style="margin-top:12px">
      <div><label>この口座（CSV）の店舗</label>
        <select id="dp-store">${stores.map(s=>`<option ${s===cur?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
      <div><label>CSVファイル</label>
        <input type="file" id="dp-file" accept=".csv,text/csv" onchange="App.depFileChosen(this)" style="width:100%;font-size:12px;padding:6px 0"></div>
    </div>
    <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;margin:10px 0 4px;cursor:pointer">
      <input type="checkbox" id="dp-atm" checked onchange="App.depPreview()"> ATM入金のみ取り込む（摘要に「ATM」を含む行だけ）
    </label>
    <div id="dp-preview" style="margin-top:6px"><div class="empty" style="padding:14px;font-size:12.5px">CSVファイルを選択してください</div></div>
    <div id="dp-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" id="dp-run" onclick="App.runDepositImport()" disabled>取込実行</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
// 銀行CSVのテキストから入金行を抽出。売上DB側の既存スクリプトと同じ2形式＋汎用で判別する：
//  形式A（ローソン/ゆうちょ等）: 「お預り金額」「摘要」＋ 年/月/日・時/分/秒 の分割列 → 取引時刻で識別
//  形式B（GMOあおぞら等）: 「日付」「摘要」「入金金額」「出金金額」「残高」 → 残高で識別（同日同額を区別）
//  それ以外の銀行: 汎用フォールバック（見出しキーワードで自動判定）
// 返り値の各行 {t,amt,desc,tm,bal}。識別トークン（＝入金DBのE列）は depTokenize で決定する。
function depParseCsv(text){
  const rows=csvToRows(text);
  const toInt=(v)=>parseInt(String(v==null?'':v).replace(/[,"¥\s]/g,'').trim(),10)||0;
  let hi=-1, fmt='';
  for(let i=0;i<Math.min(rows.length,15);i++){
    const s=rows[i].join(',');
    if(s.indexOf('お預り')>=0 && s.indexOf('摘要')>=0){ hi=i; fmt='A'; break; }
    if(s.indexOf('入金金額')>=0 && s.indexOf('摘要')>=0 && s.indexOf('日付')>=0){ hi=i; fmt='B'; break; }
    if(/入金|預入/.test(s)&&/日|取引/.test(s)){ hi=i; fmt='G'; break; }
  }
  if(hi<0) return { error:'CSVの見出し行が見つかりません（「入金」「お預り」等を含む列が必要です）' };
  const H=rows[hi].map(h2=>String(h2).trim());
  const col=(kw)=>H.findIndex(h2=>h2.indexOf(kw)>=0);
  const out=[];
  if(fmt==='A'){
    const cY=col('操作日(年)')>=0?col('操作日(年)'):col('年');
    const cM=col('操作日(月)')>=0?col('操作日(月)'):col('月');
    const cD=col('操作日(日)')>=0?col('操作日(日)'):col('日');
    const cTekiyo=col('摘要'), cDep=col('お預り'), cPay=col('お支払');
    const cH=col('時'), cMi=col('分'), cS=col('秒'), cSeq=col('取引順');
    if(cY<0||cM<0||cD<0||cTekiyo<0||cDep<0) return { error:'必要な列(年/月/日/摘要/お預り金額)が見つかりません。見出し: '+H.join(' / ') };
    for(let i=hi+1;i<rows.length;i++){
      const r=rows[i]; if(!r) continue;
      const y=parseInt(r[cY],10), mo=parseInt(r[cM],10), d=parseInt(r[cD],10);
      if(!y||!mo||!d) continue;
      if(cPay>=0&&toInt(r[cPay])>0) continue;            // 支払い(出金)は除外
      const dep=toInt(r[cDep]); if(dep<=0) continue;
      const desc=String(r[cTekiyo]||'').trim();
      const hh=cH>=0?String(r[cH]||'').trim().padStart(2,'0'):'';
      const mm=cMi>=0?String(r[cMi]||'').trim().padStart(2,'0'):'';
      const sscc=cS>=0?String(r[cS]||'').trim().padStart(2,'0'):'';
      const tm=(hh||mm||sscc)?`${hh}:${mm}:${sscc}`:(cSeq>=0?String(r[cSeq]||'').trim():'');
      out.push({ t:new Date(y,mo-1,d).getTime(), amt:dep, desc, tm, bal:null });
    }
  } else if(fmt==='B'){
    const cDate=col('日付'), cTekiyo=col('摘要'), cDep=col('入金金額'), cPay=col('出金金額'), cBal=col('残高');
    if(cDate<0||cTekiyo<0||cDep<0) return { error:'必要な列(日付/摘要/入金金額)が見つかりません。見出し: '+H.join(' / ') };
    for(let i=hi+1;i<rows.length;i++){
      const r=rows[i]; if(!r) continue;
      const t=depParseYmd(r[cDate]); if(!t) continue;
      if(cPay>=0&&toInt(r[cPay])>0) continue;            // 出金(手数料/振込)は除外
      const dep=toInt(r[cDep]); if(dep<=0) continue;
      const desc=String(r[cTekiyo]||'').trim();
      const bal=(cBal>=0&&String(r[cBal]||'').trim()!=='')?toInt(r[cBal]):null;
      out.push({ t, amt:dep, desc, tm:'', bal });
    }
  } else {   // 汎用（その他の銀行）
    const iD=colAny(H,['取引日','取扱日','操作日','日付','年月日','日時']);
    const iA=H.findIndex(h2=>/入金|預入/.test(h2)&&!/出金|引出/.test(h2));
    const iDesc=colAny(H,['摘要','取引内容','内容','明細','備考']);
    const iTime=H.findIndex(h2=>/時刻|時間/.test(h2));
    const iBal=colAny(H,['残高']);
    const iPay=H.findIndex(h2=>/出金|引出|お支払/.test(h2));
    if(iD<0||iA<0) return { error:'必要な列が見つかりません（日付列と入金列）。見出し: '+H.join(' / ') };
    for(let i=hi+1;i<rows.length;i++){
      const c=rows[i]; if(!c) continue;
      const rawD=String(c[iD]==null?'':c[iD]).trim();
      const t=depParseYmd(rawD); if(!t) continue;
      if(iPay>=0&&toInt(c[iPay])>0) continue;
      const amt=toInt(c[iA]); if(amt<=0) continue;
      const desc=iDesc>=0?String(c[iDesc]||'').trim():'';
      let tm=iTime>=0?String(c[iTime]||'').trim():'';
      if(!tm){ const mt=rawD.match(/(\d{1,2}:\d{2}(?::\d{2})?)/); if(mt) tm=mt[1]; }  // 日時列に時刻が含まれる形式
      const bal=(iBal>=0&&String(c[iBal]||'').trim()!=='')?toInt(c[iBal]):null;
      out.push({ t, amt, desc, tm, bal });
    }
  }
  if(!out.length) return { error:'入金行（入金額>0）が見つかりませんでした' };
  out.sort((a,b)=>a.t-b.t);
  return { rows:out, fmt };
}
// 日付パース: YYYYMMDD / 2026/6/17 / 2026-06-17 など
function depParseYmd(v){
  const s=String(v==null?'':v).trim(); if(!s) return 0;
  let t=parseDateStr(s);
  if(!t){ const digits=s.replace(/[^0-9]/g,''); if(/^\d{8}$/.test(digits)) t=new Date(+digits.slice(0,4),+digits.slice(4,6)-1,+digits.slice(6,8)).getTime(); }
  return t||0;
}
// 各行に識別トークン（入金DBのE列＝取引時刻）を付与。売上DB側スクリプトと同一ルール：
//   取引時刻があればそれ／無ければ 残高{n}／それも無ければ 同日同額の #出現順。
// occ は「実際に取り込む行集合」内で数える（＝ATMフィルタ後の集合。既存スクリプトと同じ）。
function depTokenize(rows){
  const occ={};
  return rows.map(r=>{
    let token;
    if(r.tm) token=String(r.tm);
    else if(r.bal!=null) token='残高'+r.bal;
    else { const dt=new Date(r.t); const k=dt.getFullYear()+'/'+(dt.getMonth()+1)+'/'+dt.getDate()+'_'+r.amt; occ[k]=(occ[k]||0)+1; token='#'+occ[k]; }
    return Object.assign({}, r, { token });
  });
}

/* ---- MF取込（マネーフォワード試算表CSV取込・2026-08-24追加） ----
 * 設計: ns-portal/docs/設計書_PL補助科目・スポット人件費・MF取込_2026-08-23.md §3
 * マネーフォワードの「損益計算書 月次推移」CSV（法人×店舗ごとに1枚出力・部門列は無い実物確認済み）を
 * 解析する。文字コードはCP932（Shift_JIS系）。1行目見出し: 勘定科目／補助科目／4月〜3月／決算整理／合計。
 * 行の階層は3段: ①勘定科目行（列2=科目名・その月の科目合計） ②補助科目行（列3=値。真の補助科目／
 * 取引先名／部門コード「01/本店」等が混在） ③「○○合計」等の集計行（列1に文字列・スキップ）。
 * 補助科目行の金額は必ず親の勘定科目行に含まれる内訳なので、両方取り込むと二重計上になる。
 * → 「DB_補助科目マスタに既に登録されている値だけを補助科目として取り込み、それ以外は勘定科目へ
 *   ロールアップする」という設計書§3の安全側の方式を採用（取引先名・部門コードを個別に判定する
 *   正規表現ヒューリスティックより単純で確実）。
 */
function mfParseCsv(text){
  const rows=csvToRows(text);
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,10);i++){
    const cells=(rows[i]||[]).map(c=>String(c==null?'':c).trim());
    if(cells.includes('勘定科目')&&cells.includes('補助科目')){ hi=i; break; }
  }
  if(hi<0) return { error:'見出し行（勘定科目・補助科目）が見つかりません。マネーフォワードの「損益計算書 月次推移」CSVか確認してください。' };
  const H=rows[hi].map(h=>String(h==null?'':h).trim());
  const iAcc=H.indexOf('勘定科目'), iSub=H.indexOf('補助科目');
  const monthCols=[];
  for(let c=Math.max(iAcc,iSub)+1;c<H.length;c++){ if(/^\d{1,2}月$/.test(H[c])) monthCols.push({col:c, mo:parseInt(H[c],10)}); }
  if(monthCols.length!==12) return { error:'月の列（4月〜3月）が12ヶ月ぶん見つかりませんでした（'+monthCols.length+'列検出）。見出し: '+H.join(' / ') };
  const iSettle=H.indexOf('決算整理');
  const toInt=(v)=>{ const n=parseInt(String(v==null?'':v).replace(/[,"\s]/g,''),10); return isNaN(n)?0:n; };
  const accounts=[]; let cur=null; const settleWarn=[];
  for(let i=hi+1;i<rows.length;i++){
    const r=rows[i]||[]; if(!r.length) continue;
    const c0=String(r[0]==null?'':r[0]).trim();
    const cAcc=String(r[iAcc]==null?'':r[iAcc]).trim();
    const cSub=String(r[iSub]==null?'':r[iSub]).trim();
    const hasAmt=monthCols.some(mc=>String(r[mc.col]==null?'':r[mc.col]).trim()!=='');
    if(!c0&&!cAcc&&!cSub&&!hasAmt) continue;
    if(c0){ cur=null; continue; }   // 「○○合計」／大区分見出し行はスキップ（金額があっても集計済みなので不要）
    if(cAcc&&!cSub){
      const amounts=monthCols.map(mc=>({mo:mc.mo, amt:toInt(r[mc.col])}));
      const settleAmt=iSettle>=0?toInt(r[iSettle]):0;
      if(settleAmt!==0) settleWarn.push(cAcc);
      cur={ name:cAcc, amounts, subRows:[] };
      accounts.push(cur);
      continue;
    }
    if(!cAcc&&cSub&&cur){
      cur.subRows.push({ name:cSub, amounts:monthCols.map(mc=>({mo:mc.mo, amt:toInt(r[mc.col])})) });
    }
  }
  if(!accounts.length) return { error:'勘定科目の行が見つかりませんでした' };
  return { accounts, settleWarn:[...new Set(settleWarn)] };
}
// 「4月」始まりの会計年度と月番号(4〜3)から実際の年月(YYYY-MM)へ変換
function mfMoToYm(mo, fyStart){ const y=mo>=4?fyStart:fyStart+1; return y+'-'+String(mo).padStart(2,'0'); }
// プレビューの分類（登録／除外＝取込済み／要選択／未対応）を、現在のS.modal状態から組み立てる。
// D.pl（既存DB_PL）・D.mfCategoryMap（DB_科目対応）・D.subItemMaster（DB_補助科目）を突き合わせる。
function mfBuildPreview(m){
  // unmapped=まだ何も分かっていない科目（ドラフトすら無い・確定不可）。
  // reviewAccounts=今回初めて見る科目だが、下書き（m.unmapped[科目名]）で内部科目・区分・除外を
  // 仮決定済み＝確定ボタンは押せる状態（プレビューにも編集フォーム付きで表示され、そのまま確定すると
  // DB_科目対応に学習される）。既にDB_科目対応にある科目は無条件でreviewAccountsに入れない。
  const out={ register:[], excludeAlready:[], choose:[], unmapped:[], reviewAccounts:[], excludedByMap:[], ignoredSubsByAccount:{}, settleWarn:(m.parsed&&m.parsed.settleWarn)||[] };
  if(!m.parsed) return out;
  const store=m.store;
  const existing={};
  (m.livePl||[]).forEach(r=>{
    const match = store==='__common__' ? !String(r.store).trim() : normStore(r.store)===normStore(store);
    if(!match) return;
    const d=new Date(r.t);
    const ym=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0');
    existing[ym+'\t'+r.item+'\t'+(r.sub||'')]=r.amount;
  });
  (m.parsed.accounts||[]).forEach(acc=>{
    const known=D.mfCategoryMap[acc.name+'\t'];
    const draft=m.unmapped&&m.unmapped[acc.name];
    const mapping=known || (draft?{ item:draft.item, sub:'', cat:draft.cat, exclude:draft.exclude }:null);
    if(!mapping){
      out.unmapped.push({ account:acc.name, subNames:[...new Set(acc.subRows.map(s=>s.name))] });
      return;
    }
    if(!known) out.reviewAccounts.push(acc.name);   // 確定時にDB_科目対応へ新規保存する対象
    if(mapping.exclude){ out.excludedByMap.push(acc.name); return; }
    const item=mapping.item||acc.name, cat=mapping.cat||'O';
    const knownSubs=new Set((D.subItemMaster[item]||[]).map(s=>s.name));
    Object.keys(m.subApprove||{}).forEach(k=>{
      if(m.subApprove[k] && k.indexOf(acc.name+'\t')===0) knownSubs.add(k.slice(acc.name.length+1));
    });
    const realSubs=acc.subRows.filter(s=>knownSubs.has(s.name));
    const ignoredSubs=acc.subRows.filter(s=>!knownSubs.has(s.name));
    acc.amounts.forEach((a,idx)=>{
      const ym=mfMoToYm(a.mo, m.fyStart);
      // ロールアップ額は「勘定科目の合計行(a.amt)から認識済み補助科目を引く」のではなく、
      // 「未認識の補助科目行そのものの合計」で直接求める。合計行から逆算すると、CSVを手編集して
      // 補助科目1件だけ金額を変えた（合計行は据え置き）場合に、その差額が謎のロールアップ行として
      // 出現してしまう不具合があった（2026-08-24実機で発覚）。補助科目行が1つも無い科目だけ、
      // 合計行(a.amt)をそのまま使う（他に金額の出どころが無いため）。
      const rollup = acc.subRows.length ? ignoredSubs.reduce((sum,s)=>sum+s.amounts[idx].amt,0) : a.amt;
      const candidates=[];
      if(rollup!==0) candidates.push({ item, sub:'', amount:rollup });
      realSubs.forEach(s=>{ if(s.amounts[idx].amt!==0) candidates.push({ item, sub:s.name, amount:s.amounts[idx].amt }); });
      candidates.forEach(row=>{
        const key=ym+'\t'+row.item+'\t'+row.sub;
        const prevAmt=existing[key];
        const entry={ ym, item:row.item, cat, sub:row.sub, amount:row.amount, account:acc.name, key };
        if(prevAmt==null) out.register.push(entry);
        else if(prevAmt===row.amount) out.excludeAlready.push(entry);
        else out.choose.push(Object.assign(entry,{ prevAmount:prevAmt, choice:(m.rowChoice&&m.rowChoice[key])||'overwrite' }));
      });
    });
    if(ignoredSubs.length){
      // 年間合計だけでなく月別の内訳（{mo, ym, amt}）も持たせる。プレビュー画面の「表示する月」プルダウンで使う。
      const list=ignoredSubs.map(s=>({
        name:s.name,
        total:s.amounts.reduce((sum,a)=>sum+a.amt,0),
        monthly:s.amounts.map(a=>({ mo:a.mo, ym:mfMoToYm(a.mo,m.fyStart), amt:a.amt }))
      })).filter(x=>x.total!==0);
      if(list.length) out.ignoredSubsByAccount[acc.name]=list;
    }
  });
  return out;
}
// MF取込は必ずスプレッドシート（DB_PL）の「今この瞬間」の値を基準にする。
// D.plをそのまま使うと、ダッシュボードがBigQueryモード中（🧪データ元切替。推移分析タブ）は
// 1日1回しか同期されないミラー(stg_pl)を見てしまい、「ダウンロードしてそのままアップロードしても
// 差額が出る」という不具合になる（2026-08-24実機で発覚）。action='data'（BigQueryを一切経由しない
// 素のシート読み取り）を毎回明示的に呼び、その結果だけをMF取込画面専用に保持する。
async function mfFetchLivePl(){
  if(!S.auth||!S.auth.token) return { error:'ログインが必要です' };
  try{
    const d=await api({ action:'data', token:S.auth.token, keys:'PL' });
    if(!d||!d.ok) return { error:(d&&d.error)||'PLの取得に失敗しました' };
    const rows=d.sheets&&d.sheets.PL;
    if(!rows||!rows.length) return { error:'PLデータが見つかりません（DB_PLが空か、まだ何も入力されていません）' };
    const r=parsePLRows(rows);
    return r.error?{ error:r.error }:{ recs:r.recs };
  }catch(e){ return { error:'通信エラー: '+(e&&e.message||e) }; }
}
// 現在のDB_PLを「📥 MF取込」と同じCSV形式（勘定科目／補助科目／4月〜3月／決算整理／合計）で書き出す。
// Excel/スプレッドシートで編集して同じ画面から再アップロードすれば、プレビュー→確定でPLに反映できる
// （2026-08-24追加。マネーフォワードのCSVに慣れているためあえて同じ形式にした、というユーザー要望）。
const MF_MONTH_ORDER=[4,5,6,7,8,9,10,11,12,1,2,3];
function mfExportCsv(){
  const m=S.modal; if(!m||m.type!=='mfImport') return;
  if(!m.livePl){ toast('PLデータを読み込み中です。少し待ってからもう一度お試しください'); return; }
  const store=m.store, fyStart=m.fyStart;
  const inRange=(t)=>{ const d=new Date(t), y=d.getFullYear(), mo=d.getMonth()+1; return (mo>=4&&y===fyStart)||(mo<=3&&y===fyStart+1); };
  const rows=m.livePl.filter(r=>{
    const match = store==='__common__' ? !String(r.store).trim() : normStore(r.store)===normStore(store);
    return match && inRange(r.t) && r.memo!=='媒体販促費（自動計上）' && r.item!=='媒体販促費（自動）';
  });
  if(!rows.length){ toast('この店舗・会計年度のPLデータがありません'); return; }
  const items={};   // item -> { monthly:{mo:amt}, subs:{subname:{mo:amt}} }
  rows.forEach(r=>{
    const mo=new Date(r.t).getMonth()+1;
    if(!items[r.item]) items[r.item]={ monthly:{}, subs:{} };
    items[r.item].monthly[mo]=(items[r.item].monthly[mo]||0)+r.amount;
    if(r.sub){ if(!items[r.item].subs[r.sub]) items[r.item].subs[r.sub]={}; items[r.item].subs[r.sub][mo]=(items[r.item].subs[r.sub][mo]||0)+r.amount; }
  });
  const header=['','勘定科目','補助科目',...MF_MONTH_ORDER.map(mo=>mo+'月'),'決算整理','合計'];
  const lines=[header.map(csvCell).join(',')];
  Object.keys(items).sort().forEach(item=>{
    const it=items[item];
    const mv=MF_MONTH_ORDER.map(mo=>it.monthly[mo]||0);
    lines.push(['',item,'',...mv,0,mv.reduce((a,b)=>a+b,0)].map(csvCell).join(','));
    Object.keys(it.subs).sort().forEach(sub=>{
      const sv=MF_MONTH_ORDER.map(mo=>it.subs[sub][mo]||0);
      lines.push(['','',sub,...sv,0,sv.reduce((a,b)=>a+b,0)].map(csvCell).join(','));
    });
  });
  const blob=new Blob([new Uint8Array([0xEF,0xBB,0xBF]), lines.join('\n')+'\n'],{type:'text/csv'});
  const a=document.createElement('a'); a.href=URL.createObjectURL(blob);
  const d=new Date(), ds=d.getFullYear()+String(d.getMonth()+1).padStart(2,'0')+String(d.getDate()).padStart(2,'0');
  a.download='PL_'+(store==='__common__'?'全社共通':store)+'_'+fyStart+'年度_'+ds+'.csv';
  a.click(); URL.revokeObjectURL(a.href);
  toast('現在のPLをCSVでダウンロードしました。編集後、同じ画面からアップロードしてください');
}
function mfImportModal(){
  const m=S.modal;
  const stores=scopeStores();
  const canCommon=S.auth&&(S.auth.account.role==='社長'||S.auth.account.role==='本部');
  const p=mfBuildPreview(m);
  const catOpt=(v)=>[['F','F 仕入'],['L','L 人件費'],['A','A 広告'],['R','R 家賃'],['O','O 他'],['S','S 売上'],['X','X PL外']]
    .map(c=>`<option value="${c[0]}" ${v===c[0]?'selected':''}>${c[1]}</option>`).join('');
  let prev=`<div class="empty" style="padding:14px;font-size:12.5px">CSVファイルを選択してください（マネーフォワードの「損益計算書 月次推移」形式）</div>`;
  if(m.parsed){
    prev='';
    if(p.settleWarn.length) prev+=`<div class="card" style="border-color:#b58a00;padding:10px;margin-bottom:8px;font-size:12.5px">⚠️ 「決算整理」列に金額がある科目は取込対象外です（このダッシュボードの年月には対応しないため）: ${p.settleWarn.map(esc).join('、')}</div>`;
    prev+=`<div style="font-size:12.5px;font-weight:700;color:#3d5163;margin-bottom:8px">登録 ${p.register.length}件／除外(取込済み) ${p.excludeAlready.length}件／要選択 ${p.choose.length}件／未対応 ${p.unmapped.length}件（対象外科目 ${p.excludedByMap.length}件）</div>`;
    if(p.unmapped.length){
      prev+=`<div class="card" style="border-color:#b5502f;padding:10px;margin-bottom:8px;font-size:12.5px">解決できなかった科目があります。もう一度ファイルを選び直してください: ${p.unmapped.map(u=>esc(u.account)).join('、')}</div>`;
    }
    if(p.reviewAccounts.length){
      prev+=`<div class="panel" style="padding:12px;margin-bottom:10px"><h4 style="font-size:13px;margin-bottom:6px">🆕 初めて見る科目（内容を確認・修正してください。確定すると次回から自動になります）</h4>`;
      prev+=p.reviewAccounts.map(acc=>{ const d=m.unmapped[acc]||{item:acc,cat:'O',exclude:false};
        return `<div class="mf-review-row" data-acc="${esc(acc)}" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0;padding-bottom:6px;border-bottom:1px solid var(--line)">
          <span style="font-size:12.5px;min-width:140px">${esc(acc)}</span>
          <input class="mf-review-item" value="${esc(d.item)}" style="width:150px;font-size:12.5px;padding:5px 7px" onchange="App.mfSetUnmappedField(this.closest('.mf-review-row').dataset.acc,'item',this.value)">
          <select class="mf-review-cat" style="font-size:12.5px;padding:5px 4px" onchange="App.mfSetUnmappedField(this.closest('.mf-review-row').dataset.acc,'cat',this.value)">${catOpt(d.cat)}</select>
          <label style="font-size:12px;display:flex;align-items:center;gap:4px"><input type="checkbox" ${d.exclude?'checked':''} onchange="App.mfSetUnmappedField(this.closest('.mf-review-row').dataset.acc,'exclude',this.checked)">取り込まない（既に自動連携済み等）</label>
        </div>`; }).join('');
      prev+=`</div>`;
    }
    const ignoredAccs=Object.keys(p.ignoredSubsByAccount);
    if(ignoredAccs.length){
      const MONTH_ORDER=[4,5,6,7,8,9,10,11,12,1,2,3];
      const selMo=m.ignoredMonth||'';
      prev+=`<div class="panel" style="padding:12px;margin-bottom:10px">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:6px">
          <h4 style="font-size:13px;margin:0">🔍 取り込んでいない内訳（必要なものだけ選んで取り込めます）</h4>
          <label style="font-size:12px;display:flex;align-items:center;gap:4px">表示する月:
            <select onchange="App.mfSetField('ignoredMonth',this.value?+this.value:null)">
              <option value="" ${selMo===''?'selected':''}>年間合計</option>
              ${MONTH_ORDER.map(mo=>`<option value="${mo}" ${String(selMo)===String(mo)?'selected':''}>${mo}月</option>`).join('')}
            </select>
          </label>
        </div>`;
      prev+=ignoredAccs.map(acc=>{
        const items=p.ignoredSubsByAccount[acc].map(s=>{
          const amt=m.ignoredMonth ? (s.monthly.find(x=>x.mo===m.ignoredMonth)||{amt:0}).amt : s.total;
          return { name:s.name, amt, on:!!(m.subApprove&&m.subApprove[acc+'\t'+s.name]) };
        }).filter(x=>x.amt!==0);
        if(!items.length) return '';
        const allOn=items.every(s=>s.on);
        return `<div class="mf-ignored-row" data-acc="${esc(acc)}" style="font-size:12.5px;margin:8px 0;padding-bottom:8px;border-bottom:1px solid var(--line)">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px">
            <b>${esc(acc)}</b>
            <button class="icon-btn sm" onclick="App.mfPromoteAllSubs(this.closest('.mf-ignored-row').dataset.acc,${allOn?'false':'true'})">${allOn?'↺ すべて取り消す':'↳ この内訳をすべて補助科目として取り込む'}</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px">`+
          items.map(s=>`<button type="button" class="mf-ignored-item ${s.on?'primary':''} icon-btn sm" data-sub="${esc(s.name)}" onclick="App.mfToggleSub(this.closest('.mf-ignored-row').dataset.acc,this.dataset.sub,!this.classList.contains('primary'))">${s.on?'✓ ':''}${esc(s.name)}（${yen(s.amt)}）</button>`).join('')
          +`</div></div>`;
      }).join('');
      prev+=`</div>`;
    }
    if(p.choose.length){
      const chooseMonths=[...new Set(p.choose.map(r=>r.ym))].sort();
      const selYm=m.chooseMonth||'';
      const chooseShown=selYm?p.choose.filter(r=>r.ym===selYm):p.choose;
      prev+=`<div class="panel" style="padding:12px">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:6px">
          <h4 style="font-size:13px;margin:0">⚠️ 金額が既存と違う行（${p.choose.length}件。残す＝既存のまま／上書き＝CSVの金額に更新）</h4>
          <label style="font-size:12px;display:flex;align-items:center;gap:4px">表示する月:
            <select onchange="App.mfSetField('chooseMonth',this.value||null)">
              <option value="" ${selYm===''?'selected':''}>すべて（${p.choose.length}件）</option>
              ${chooseMonths.map(ym=>`<option value="${ym}" ${selYm===ym?'selected':''}>${ym}（${p.choose.filter(r=>r.ym===ym).length}件）</option>`).join('')}
            </select>
          </label>
        </div>
        <div style="margin-bottom:6px"><button class="icon-btn sm" onclick="App.mfBulkChoice('overwrite')">表示中をすべて上書き</button> <button class="icon-btn sm" onclick="App.mfBulkChoice('keep')">表示中をすべて残す</button></div>
        <div class="scroll-x" style="max-height:280px;overflow-y:auto;border:1px solid var(--line2);border-radius:8px">
        <table class="tbl"><thead><tr><th>年月</th><th>科目</th><th>補助科目</th><th>既存</th><th>CSV</th><th>差額</th><th>選択</th></tr></thead><tbody>`;
      prev+=chooseShown.map(r=>{ const diff=r.amount-r.prevAmount;
        return `<tr class="mf-choose-row" data-key="${esc(r.key)}"><td>${esc(r.ym)}</td><td>${esc(r.item)}</td><td>${r.sub?esc(r.sub):'<span class="mut">（内訳なし・未分類分の合計）</span>'}</td><td style="text-align:right">${yen(r.prevAmount)}</td><td style="text-align:right">${yen(r.amount)}</td>
        <td style="text-align:right;color:${diff>0?'#5f7052':'#b5502f'}">${diff>0?'+':''}${yen(diff)}</td>
        <td><label style="margin-right:6px"><input type="radio" name="mfch-${esc(r.key)}" ${r.choice==='overwrite'?'checked':''} onchange="App.mfSetRowChoice(this.closest('.mf-choose-row').dataset.key,'overwrite')">上書き</label>
        <label><input type="radio" name="mfch-${esc(r.key)}" ${r.choice==='keep'?'checked':''} onchange="App.mfSetRowChoice(this.closest('.mf-choose-row').dataset.key,'keep')">残す</label></td></tr>`; }).join('');
      prev+=`</tbody></table></div></div>`;
    }
  }
  const canConfirm=!!(m.livePl && m.parsed && p.unmapped.length===0 && (p.register.length+p.choose.length)>0);
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:820px">
    <h3>📥 マネーフォワード試算表CSV取込</h3>
    <div class="sub">MF会計の「損益計算書 月次推移」CSVをアップロードすると、既存のPLと突き合わせてプレビューします。内容を確認してから確定してください（確定するまでDB_PLは一切変更されません）。<br>
    現在のPLを同じ形式のCSVでダウンロードして、Excel/スプレッドシートで編集してからそのままアップロードすることもできます（下の「現在のPLをダウンロード」）。</div>
    <div class="form-grid" style="margin-top:12px">
      <div><label>この試算表の店舗</label>
        <select onchange="App.mfSetField('store',this.value)">
          ${canCommon?`<option value="__common__" ${m.store==='__common__'?'selected':''}>全社共通</option>`:''}
          ${stores.map(s=>`<option value="${esc(s)}" ${s===m.store?'selected':''}>${esc(s)}</option>`).join('')}
        </select></div>
      <div><label>会計年度（4月始まり・開始年）</label>
        <input type="number" value="${m.fyStart}" style="width:100px" onchange="App.mfSetField('fyStart',+this.value)"></div>
      <div><label>&nbsp;</label>
        <button class="icon-btn" onclick="App.mfExportCsv()" ${m.livePl?'':'disabled'}>📤 現在のPLをダウンロード</button></div>
      <div><label>CSVファイル</label>
        <input type="file" accept=".csv,text/csv" onchange="App.mfFileChosen(this)" style="width:100%;font-size:12px;padding:6px 0"></div>
    </div>
    <div style="font-size:11.5px;color:var(--mut2);margin-top:4px">
      ${m.livePl?`✅ スプレッドシートの最新PLを読込済み（${m.livePl.length}件）`:'⏳ 最新PLを読込中…'}
      <button class="icon-btn sm" style="margin-left:8px" onclick="App.mfRefreshLivePl()">🔄 最新のPLを再取得</button>
    </div>
    <div id="mf-msg" style="font-size:12px;color:#b5502f;margin:8px 0">${esc(m.msg||'')}</div>
    <div id="mf-preview" style="margin-top:6px">${prev}</div>
    <div class="modal-btns">
      <button class="icon-btn primary" onclick="App.mfConfirm()" ${canConfirm?'':'disabled'}>確定して取り込む</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
/* ---- PL経費入力モーダル ----
 * 年月×店舗の手入力経費を丸ごと編集（差し替え保存）。保存先は
 * ①PL管理システムの「✍ 販管費入力」（手入力の本体） ②ダッシュボードのDB_PL（即時反映用）の両方。
 * 媒体販促費（自動計上）はPL側トリガーが管理するためここでは触らない。 */
// ダッシュボードのデータ元スプレッドシート（DB_PL・DB_スポット人件費など）。BigQuery/Supabaseへ
// 完全移行するまではスプレッドシートを直接開いて確認・一括編集したい場面があるため、PL入力系の
// モーダルにリンクを出す（2026-08-23追加）。
const DASH_SHEET_URL='https://docs.google.com/spreadsheets/d/1OuaAQBeXHxJZtDXEbQx-V7w56fCWW5jpDmZvBpkfIbQ/edit';
const PL_ITEM_CAT={
  '役員報酬':'L','法定福利費':'L','通勤手当':'L','旅費交通費':'O','賞与積立':'L','退職金等':'L',   // 2026-11-03: 旅費交通費=O（MFの考え方・通勤手当=L）
  '地代家賃':'R','リース料':'R','家賃更新按分':'R','広告宣伝費':'A','販売促進費':'A',
  '水道光熱費':'O','通信費':'O','備品・消耗品費':'O','修繕費':'O','衛生管理費':'O','カード手数料':'O','支払手数料':'O','支払報酬料':'O','採用教育費':'O','接待交際費':'O','会議費':'O','慶弔見舞費':'O','保険料':'O','租税公課':'O','減価償却費':'O','福利厚生費':'O','諸会費':'O','雑費':'O','本部経費（按分）':'O',
  'その他売上':'S','銀行返済':'X','仕入高':'F'
};
// MF取込：初めて見る科目の区分(F/L/A/R/O/S)を推測する（PL_ITEM_CATに無ければ科目名のキーワードで判定）
function mfGuessCat(name){
  if(PL_ITEM_CAT[name]) return PL_ITEM_CAT[name];
  if(/給料|雑給|人件費|法定福利|通勤/.test(name)) return 'L';
  if(/広告|販促/.test(name)) return 'A';
  if(/家賃|賃料/.test(name)) return 'R';
  if(/仕入/.test(name)) return 'F';
  if(/売上/.test(name)) return 'S';
  return 'O';
}
// 勘定科目→補助科目の候補（DB_補助科目マスタ＋実データに既にある値の合成）。plRowHtmlの行ごとdatalistで使う。
function plSubOptions(item){
  const fromMaster=(D.subItemMaster[String(item||'').trim()]||[]).map(s=>s.name);
  const fromData=D.pl.filter(r=>r.item===item&&r.sub).map(r=>r.sub);
  return [...new Set(fromMaster.concat(fromData))];
}
function plRowHtml(item,cat,amt,memo,sub,idx){
  const cats=[['F','F 仕入'],['L','L 人件費'],['A','A 広告'],['R','R 家賃'],['O','O 他'],['S','S 売上'],['X','X PL外']];
  const dlId='pl-sub-'+(idx==null?Math.random().toString(36).slice(2):idx);
  return `<tr>
    <td><input class="pli-item" list="pl-items" value="${esc(item||'')}" placeholder="勘定科目" style="width:150px;padding:5px 7px" onchange="App.plGuessCat(this)"></td>
    <td><select class="pli-cat" style="padding:5px 4px">${cats.map(c=>`<option value="${c[0]}" ${cat===c[0]?'selected':''}>${c[1]}</option>`).join('')}</select></td>
    <td><input class="pli-sub" list="${dlId}" value="${esc(sub||'')}" placeholder="補助科目(任意)" style="width:110px;padding:5px 7px">
      <datalist id="${dlId}">${plSubOptions(item).map(s=>`<option value="${esc(s)}">`).join('')}</datalist></td>
    <td><input type="number" class="pli-amt" value="${amt>0?Math.round(amt):''}" placeholder="金額" style="width:100px;text-align:right;padding:5px 7px"></td>
    <td><input class="pli-memo" value="${esc(memo||'')}" placeholder="メモ" style="width:120px;padding:5px 7px"></td>
    <td><button type="button" class="icon-btn" title="この行を削除（保存を押すまで確定しません）" onclick="App.plDeleteRow(this)">🗑</button></td>
  </tr>`;
}
// PLタブ用: 複数店舗を自由に選んで合算するためのモーダル（業態・ブランドでの自動グルーピングではなく手動選択）。
// 2026-08-23追加。選択結果はS.plStoresに配列で保持し、有効な間は通常の単一店舗プルダウン(S.store)より優先される。
function plStorePickModal(){
  const all=scopeStores();
  const cur=(S.plStores&&S.plStores.length)?S.plStores:(selStoreName()?[selStoreName()]:all.slice());
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal">
    <h3>🏪 店舗を選ぶ（複数選択）</h3>
    <div class="sub">チェックした店舗の合算でPLを表示します。業態やブランドでの自動グルーピングではなく、店舗ごとに自由に組み合わせられます。</div>
    <div class="chk-stores" id="pl-store-pick">
      ${all.map(n=>`<label class="${cur.includes(n)?'on':''}"><input type="checkbox" ${cur.includes(n)?'checked':''} value="${esc(n)}" onchange="this.parentElement.classList.toggle('on',this.checked)">${esc(n)}</label>`).join('')}
    </div>
    <div class="modal-btns">
      <button class="icon-btn" style="margin-right:auto" onclick="App.plStorePickAll()">全店にチェック</button>
      <button class="icon-btn primary" onclick="App.applyPlStorePick()">この組み合わせで表示</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
function plInputModal(){
  const m=S.modal;
  const stores=scopeStores();
  const canCommon=S.auth&&(S.auth.account.role==='社長'||S.auth.account.role==='本部');
  const isCommon=m.store==='__common__';
  const st=isCommon?'__common__':(m.store&&stores.includes(m.store)?m.store:stores[0]);
  const [y,mo]=(m.ym||'').split('-').map(Number);
  const t0=new Date(y,mo-1,1).getTime();
  // この月×店舗の既存手入力行（媒体販促費（自動）はPL側トリガー管理のため除外）
  const rows=D.pl.filter(r=>r.t===t0 && (isCommon? !String(r.store).trim() : normStore(r.store)===normStore(st)) && r.memo!=='媒体販促費（自動計上）' && r.item!=='媒体販促費（自動）' && String(r.memo||'').indexOf('店舗間移動:')!==0);   // 店舗間の仕入れ移動の行はここでは編集しない（移動元の行はマイナス金額で、保存時に消える不具合の原因だった）
  const items=[...new Set(Object.keys(PL_ITEM_CAT).concat(D.pl.map(r=>r.item)))];
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:640px">
    <h3>経費の入力・修正（${y}年${mo}月）</h3>
    <div class="sub">保存すると<b>この月×この店舗の手入力経費を丸ごと差し替え</b>ます（🗑ボタンで行ごと削除、または金額を空欄のままでも削除扱い）。PL管理システム（✍販管費入力）とダッシュボードのDB_PLの両方に反映されます。媒体販促費（自動）はここでは編集できません。<br>
      まとめて入力・修正したいときは <a href="${DASH_SHEET_URL}" target="_blank" rel="noopener">📄 スプレッドシート（DB_PL）を直接開く</a> こともできます（保存すると数分以内にこの画面にも反映されます）。</div>
    <div class="form-grid" style="margin-top:10px">
      <div><label>対象月</label><input type="month" id="pli-ym" value="${m.ym}" onchange="App.plSwitch()"></div>
      <div><label>店舗</label><select id="pli-store" onchange="App.plSwitch()">
        ${stores.map(s=>`<option value="${esc(s)}" ${st===s?'selected':''}>${esc(s)}</option>`).join('')}
        ${canCommon?`<option value="__common__" ${isCommon?'selected':''}>全社共通（店舗に紐付けない経費）</option>`:''}
      </select></div>
    </div>
    <div class="scroll-x" style="max-height:300px;overflow-y:auto;border:1px solid var(--line2);border-radius:10px;margin-top:8px">
      <table class="tbl"><thead><tr><th>勘定科目</th><th>区分</th><th>補助科目</th><th>金額(円)</th><th>メモ</th><th></th></tr></thead>
      <tbody id="pli-rows">${rows.map((r,idx)=>plRowHtml(r.item,r.cat,r.amount,r.memo,r.sub,idx)).join('')||plRowHtml('','O','','','',0)}</tbody></table>
    </div>
    <button class="icon-btn" style="margin-top:6px" onclick="App.plAddRow()">＋ 行を追加</button>
    <datalist id="pl-items">${items.map(i2=>`<option value="${esc(i2)}">`).join('')}</datalist>
    <div id="pli-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" onclick="App.savePlInput()">保存（この月×店舗を差し替え）</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
    <div style="margin-top:14px;border-top:1px dashed var(--line2);padding-top:12px">
      <div style="font-weight:700;font-size:13px">📅 期間一括計上（毎月同じ経費をまとめて入力）</div>
      <div class="sub" style="margin:3px 0 8px">例：地代家賃 500,000円を 2026/01〜2026/12 に一括計上。期間内の各月に同じ科目×補助科目の行を作成します（既にある同じ科目×補助科目の行は上書き／<b>金額を空欄にして実行すると期間内のその科目を削除</b>）。店舗は上で選択中の「${isCommon?'全社共通':esc(st)}」に計上します。</div>
      <div class="form-grid">
        <div><label>開始月</label><input type="month" id="plb-ym1" value="${m.ym}"></div>
        <div><label>終了月</label><input type="month" id="plb-ym2" value="${m.ym}"></div>
        <div><label>勘定科目</label><input id="plb-item" list="pl-items" placeholder="例 地代家賃" onchange="const c=PL_ITEM_CAT[this.value.trim()];if(c)$('plb-cat').value=c;"></div>
        <div><label>区分</label><select id="plb-cat">${[['F','F 仕入'],['L','L 人件費'],['A','A 広告'],['R','R 家賃'],['O','O 他'],['S','S 売上'],['X','X PL外']].map(c=>`<option value="${c[0]}" ${c[0]==='R'?'selected':''}>${c[1]}</option>`).join('')}</select></div>
        <div><label>補助科目（任意）</label><input id="plb-sub" list="pl-items-sub-all" placeholder="例 電気料金"></div>
        <div><label>金額（円／月）</label><input type="number" id="plb-amt" placeholder="例 500000" style="text-align:right"></div>
        <div><label>メモ（任意）</label><input id="plb-memo"></div>
      </div>
      <datalist id="pl-items-sub-all">${[...new Set(Object.values(D.subItemMaster).flat().map(s=>s.name))].map(s=>`<option value="${esc(s)}">`).join('')}</datalist>
      <div id="plb-msg" style="font-size:12px;color:#b5502f;margin:6px 0"></div>
      <button class="icon-btn primary" style="margin-top:4px" onclick="App.savePlBulk()">📅 期間一括で計上</button>
    </div>
  </div></div>`;
}
/* ---- 店舗間の仕入れ移動：現場向け公開フォーム（2026-10-02追加・ログイン不要） ----
 * ?transferForm=トークンでアクセス。送信は承認待ち（Supabase cost_transfer_requests）に入るだけで、
 * DB_PLには一切触れない（社長・本部がPL管理タブの「📋現場フォーム管理」から承認して初めて反映）。
 * 2026-10-05からは読み込み（店舗一覧・品目マスタ）も送信もGASを経由せず、ブラウザから直接
 * Supabase/Edge Function（cost-transfer-submit）を叩く（ctfFetchInfo_・App.ctfSubmit参照）。
 * 金額はサーバー側（cost-transfer-submit）で品目マスタの単価×数量から再計算されるため、
 * ここで表示する金額はあくまで目安（送信前の確認用）。 */
// 店舗一覧（store_directory_v）・品目マスタ（cost_transfer_items_v）を並行で直接取得する。
// どちらもanonロールに select を許可した公開ビュー（ベーステーブル自体は非公開）。
// 申請者の選択肢（従業員名簿）。フォームのトークンで認証するEdge Function(action=staff)から取る。
// 取れなかった（Edge Function未更新・通信失敗）場合はnull＝申請者欄を出さず従来どおり送信できる（段階的な導入のため）。
function ctfFetchStaff_(token){
  return fetch(SSO_SUPA_URL+'/functions/v1/cost-transfer-submit',{ method:'POST', headers:{'Content-Type':'application/json', apikey:SSO_SUPA_KEY, Authorization:'Bearer '+SSO_SUPA_KEY}, body:JSON.stringify({token, action:'staff'}) })
    .then(r=>r.json()).then(d=>(d&&d.ok&&Array.isArray(d.staff))?d.staff:null).catch(()=>null);
}
function ctfFetchInfo_(){
  const h={apikey:SSO_SUPA_KEY, Authorization:'Bearer '+SSO_SUPA_KEY};
  return Promise.all([
    fetch(SSO_SUPA_URL+'/rest/v1/store_directory_v?select=name,is_active', {headers:h}).then(r=>r.ok?r.json():Promise.reject(new Error('店舗一覧の取得に失敗しました（HTTP '+r.status+'）'))),
    fetch(SSO_SUPA_URL+'/rest/v1/cost_transfer_items_v?select=name,unit_price', {headers:h}).then(r=>r.ok?r.json():Promise.reject(new Error('品目マスタの取得に失敗しました（HTTP '+r.status+'）')))
  ]).then(([storeRows,itemRows])=>({
    stores:(storeRows||[]).filter(s=>s.is_active).map(s=>s.name),
    items:(itemRows||[]).map(it=>({name:it.name, unitPrice:Number(it.unit_price)||0}))
  }));
}
// 送信（cost-transfer-submit Edge Function）用の最小限のリトライ付きPOST。api()/apiOnce_と同じ
// 指数バックオフ（API_RETRY_BACKOFF_MS_）を踏襲するが、宛先がGAS固定のapiUrl()ではないため
// 専用に用意する。Edge Functionは成功・失敗ともJSONボディ（{ok,...}）を返す設計のため、
// HTTPステータスに関わらずJSONが読めればそのまま返す（{ok:false,error}を呼び出し元で判定させる）。
async function ctfPostOnce_(url, payload, timeoutMs){
  const ctl=(typeof AbortController!=='undefined')?new AbortController():null;
  const tm=ctl?setTimeout(()=>ctl.abort(), timeoutMs):null;
  try{
    const opt={ method:'POST', headers:{'Content-Type':'application/json', apikey:SSO_SUPA_KEY, Authorization:'Bearer '+SSO_SUPA_KEY}, body:JSON.stringify(payload) };
    if(ctl) opt.signal=ctl.signal;
    const r=await fetch(url, opt);
    const d=await r.json().catch(()=>null);
    if(d&&typeof d==='object') return d;
    const err=new Error('HTTP '+r.status); err._retriable=r.status>=500; throw err;
  }catch(e){
    if(e&&(e.name==='AbortError'||e.code===20)){
      const err=new Error('応答がありません（'+Math.round(timeoutMs/1000)+'秒でタイムアウト）。通信環境を確認してもう一度お試しください'); err._retriable=true; throw err;
    }
    if(!('_retriable' in e)) e._retriable=true; // fetch自体が失敗＝ネットワーク瞬断はリトライ対象
    throw e;
  }finally{ if(tm) clearTimeout(tm); }
}
async function ctfPost_(url, payload, timeoutMs, onRetry){
  let lastErr;
  for(let attempt=0; attempt<=API_RETRY_BACKOFF_MS_.length; attempt++){
    if(attempt>0){
      try{ if(onRetry) onRetry(attempt); }catch(e){}
      await new Promise(res=>setTimeout(res, API_RETRY_BACKOFF_MS_[attempt-1]));
    }
    try{ return await ctfPostOnce_(url, payload, timeoutMs); }
    catch(e){ lastErr=e; if(!e._retriable) throw e; }
  }
  throw lastErr;
}
// 公開フォームの「実効」日付・移動元・移動先（未選択はstores先頭から補う）。viewTransferFormとctfSubmitで共有。
function ctfEff_(m){
  const stores=m.stores||[];
  const todayStr=(()=>{ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); })();
  const from=m.fromStore&&stores.includes(m.fromStore)?m.fromStore:stores[0];
  const to=m.toStore&&stores.includes(m.toStore)&&m.toStore!==from?m.toStore:(stores.find(x=>x!==from)||stores[0]);
  return {date:m.date||todayStr, from, to};
}
// 入力が始まっているか（始まっていれば裏の再取得で画面を作り直さない）
function ctfDirty_(m){ return !!(m.fromStore||m.toStore||m.date||m.note||m.requesterName||(m.rows||[]).some(r=>r.name||r.qty)); }
function ctfPriceOf_(name){ const it=(S.transferForm.items||[]).find(x=>x.name===name); return it?it.unitPrice:0; }
function ctfRowAmount_(r){ return ctfPriceOf_(r.name)*(Number(r.qty)||0); }
function ctfTotal_(){ return (S.transferForm.rows||[]).reduce((s,r)=>s+ctfRowAmount_(r),0); }
function viewTransferForm(){
  const m=S.transferForm;
  const wrap=(inner)=>`<div class="app" style="max-width:520px;margin:0 auto;padding:18px 14px">
    <div class="panel" style="padding:20px">
      <h3 style="margin-bottom:4px">🔀 店舗間の仕入れ移動</h3>
      ${inner}
    </div>
  </div>`;
  if(m.loading) return wrap(`<div class="empty">読み込んでいます…${m.loadingSlow?'<br><span style="font-size:11px">時間がかかっています。電波の良い場所でお待ちください</span>':''}</div>`);
  if(m.error) return wrap(`<div class="empty" style="color:#b5502f">${esc(m.error)}</div>`);
  if(m.done) return wrap(`<div style="text-align:center;padding:16px 0">
    <div style="font-size:15px;font-weight:700">✅ 送信しました</div>
    <div class="sub" style="margin-top:6px">社長・本部の承認後にPLへ反映されます${m.doneTotal!=null?'（合計目安 '+yen(m.doneTotal)+'）':''}。</div>
    <button class="icon-btn primary" style="margin-top:14px" onclick="App.ctfReset()">続けてもう1件入力する</button>
  </div>`);
  const stores=m.stores||[], items=m.items||[];
  const eff=ctfEff_(m), dateV=eff.date, fromSt=eff.from, toSt=eff.to;
  const rows=m.rows&&m.rows.length?m.rows:[{name:'',qty:''}];
  const rowHtml=(r,i)=>`<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px">
    <select style="flex:1" onchange="App.ctfRowChanged(${i},'name',this.value)">
      <option value="">（商品を選択）</option>
      ${items.map(it=>`<option value="${esc(it.name)}" ${r.name===it.name?'selected':''}>${esc(it.name)}（${yen(it.unitPrice)}）</option>`).join('')}
    </select>
    <input type="number" min="1" style="width:66px;text-align:right" placeholder="数量" value="${r.qty||''}" oninput="App.ctfRowChanged(${i},'qty',this.value)">
    <span id="ctf-sub-${i}" style="width:84px;text-align:right;font-size:12px;color:#5c5348">${r.name?yen(ctfRowAmount_(r)):''}</span>
    <button class="icon-btn" style="padding:2px 8px" onclick="App.ctfRemoveRow(${i})" ${rows.length<=1?'disabled':''}>✕</button>
  </div>`;
  return wrap(`
    <div class="sub">移動した商品を入力して送信してください。送信後は社長・本部が確認してからPLに反映されます。</div>
    ${!items.length?`<div class="empty" style="color:#b5502f;margin-top:10px">選べる商品がまだ登録されていません。管理者に連絡してください。</div>`:
      !stores.length?`<div class="empty" style="color:#b5502f;margin-top:10px">店舗一覧を取得できませんでした。時間をおいて開き直してください。</div>`:`
    <div class="form-grid" style="margin-top:10px">
      <div><label>移動日</label><input type="date" value="${esc(dateV)}" onchange="App.ctfFieldChanged('date',this.value)"></div>
      <div><label>移動元店舗</label><select id="ctf-from" onchange="App.ctfFieldChanged('fromStore',this.value)">${stores.map(s=>`<option value="${esc(s)}" ${fromSt===s?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
      <div><label>移動先店舗</label><select id="ctf-to" onchange="App.ctfFieldChanged('toStore',this.value)">${stores.map(s=>`<option value="${esc(s)}" ${toSt===s?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
    </div>
    ${Array.isArray(m.staff)&&m.staff.length?`<div style="margin-top:12px"><label style="font-size:12px;color:#8c8375">申請者（あなたの名前を入力して、候補から選んでください）</label>
      <input list="ctf-staff-list" id="ctf-requester" style="width:100%" placeholder="名前を入力して検索" value="${esc(m.requesterName||'')}" oninput="App.ctfFieldChanged('requesterName',this.value)" autocomplete="off">
      <datalist id="ctf-staff-list">${m.staff.map(u=>`<option value="${esc(u.name)}"></option>`).join('')}</datalist></div>`:''}
    <div style="margin-top:14px">
      <label style="font-size:12px;color:#8c8375">商品</label>
      <div style="margin-top:6px">${rows.map((r,i)=>rowHtml(r,i)).join('')}</div>
      <button class="icon-btn" onclick="App.ctfAddRow()">＋ 商品を追加</button>
    </div>
    <div style="text-align:right;margin-top:10px;font-weight:700">合計（目安）　<span id="ctf-total">${yen(ctfTotal_())}</span></div>
    <div style="margin-top:10px"><label style="font-size:12px;color:#8c8375">メモ（任意）</label><input style="width:100%" value="${esc(m.note||'')}" oninput="App.ctfFieldChanged('note',this.value)"></div>
    <div id="ctf-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <button class="icon-btn primary" id="ctf-submit" style="width:100%;margin-top:6px" onclick="App.ctfSubmit()">送信</button>
    `}
  `);
}
/* ---- 店舗間の仕入れ移動モーダル（2026-09-23追加） ----
 * ある店舗で仕入れた商品を実際に別の店舗へ融通したときに使う。DB_PLへ移動元(マイナス)・
 * 移動先(プラス)の2行が追加され、両店の原価(F)・原価率へ即座に反映される（costTransferAdd参照）。
 * 履歴一覧はD.xxxのグローバルキャッシュではなくモーダルを開くたびにcostTransferListで取得する
 * （S.modal.rowsに保持）。 */
function costTransferModal(){
  const m=S.modal;
  const stores=ctStoreList_(scopeStores());
  const todayStr=(()=>{ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); })();
  const dateV=m.date||todayStr;
  const fromSt=m.fromStore&&stores.includes(m.fromStore)?m.fromStore:stores[0];
  const toSt=m.toStore&&stores.includes(m.toStore)&&m.toStore!==fromSt?m.toStore:(stores.find(s=>s!==fromSt)||stores[0]);
  const rows=m.rows||[];
  // 2026-09-23追加: 裏で定期ポーリングのrender()が走っても入力中の内容が消えないよう、
  // 各欄の値をS.modalに逐一持たせ、value="${...}"の初期値として使う（他の入力系モーダルと同じ方式）。
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:660px">
    <h3>🔀 店舗間の仕入れ移動</h3>
    <div class="sub">ある店舗で仕入れた商品を実際に別の店舗へ融通したときに使います。移動元は原価（F）からマイナス、移動先はプラスとして計上され、両店の原価率にそのまま反映されます（月次PLへの計上のため、日付は対象月の判定にのみ使います）。</div>
    <div class="form-grid" style="margin-top:10px">
      <div><label>移動日</label><input type="date" id="ct-date" value="${esc(dateV)}" onchange="App.ctFieldChanged('date',this.value)"></div>
      <div><label>移動元店舗</label><select id="ct-from" onchange="App.ctFieldChanged('fromStore',this.value)">${stores.map(s=>`<option value="${esc(s)}" ${fromSt===s?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
      <div><label>移動先店舗</label><select id="ct-to" onchange="App.ctFieldChanged('toStore',this.value)">${stores.map(s=>`<option value="${esc(s)}" ${toSt===s?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
    </div>
    ${Array.isArray(D.staffDir)&&D.staffDir.length?`<div style="margin-top:10px"><label style="font-size:12px;color:#8c8375">申請者（任意・名前を入力して候補から選択）</label>
      <input list="ct-staff-list" id="ct-requester" style="width:100%" placeholder="申請した人の名前" value="${esc(m.requesterName||'')}" oninput="App.ctFieldChanged('requesterName',this.value)" autocomplete="off">
      <datalist id="ct-staff-list">${D.staffDir.map(u=>`<option value="${esc(u.name)}"></option>`).join('')}</datalist></div>`:''}
    <div style="margin-top:12px">
      <label style="font-size:12px;color:#8c8375">商品（同じ店舗間の移動なら、まとめて複数入力できます）</label>
      <div style="margin-top:6px">${(m.lines&&m.lines.length?m.lines:[{item:'',amount:''}]).map((l,i)=>`<div style="display:flex;gap:6px;align-items:center;margin-bottom:6px">
        <input style="flex:1" placeholder="品名 例: 参鶏湯" value="${esc(l.item||'')}" oninput="App.ctLineChanged(${i},'item',this.value)">
        <input type="number" style="width:120px;text-align:right" placeholder="金額(円・税別)" value="${l.amount||''}" oninput="App.ctLineChanged(${i},'amount',this.value)">
        <button class="icon-btn" style="padding:2px 8px" title="この行を削除" onclick="App.ctLineRemove(${i})">🗑</button></div>`).join('')}</div>
      <button class="icon-btn" onclick="App.ctLineAdd()">＋ 商品を追加</button>
    </div>
    <div id="ct-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns"><button class="icon-btn primary" onclick="App.saveCostTransfer()">登録</button></div>
    <div style="margin-top:14px;border-top:1px dashed var(--line2);padding-top:10px">
      <div style="font-weight:700;font-size:13px">直近の移動履歴</div>
      <div class="scroll-x" style="max-height:260px;overflow-y:auto;border:1px solid var(--line2);border-radius:10px;margin-top:6px">
        <table class="tbl"><thead><tr><th>日付</th><th>移動元</th><th></th><th>移動先</th><th>品名</th><th style="text-align:right">金額</th><th></th></tr></thead>
        <tbody>${m.loading?`<tr><td colspan="7" class="empty">読み込み中…</td></tr>`
          :(m.err?`<tr><td colspan="7" class="empty" style="color:#b5502f">${esc(m.err)}</td></tr>`
          :(rows.length?rows.map(r=>`<tr><td>${esc(r.date)}</td><td>${shortStoreTd(r.fromStore)}</td><td>→</td><td>${shortStoreTd(r.toStore)}</td><td>${esc(r.item)}</td><td style="text-align:right">${yen(r.amount)}</td>
              <td class="no-print"><button class="icon-btn" style="padding:1px 7px;font-size:10px" data-id="${esc(r.id)}" onclick="App.cancelCostTransfer(this.dataset.id)">取り消し</button></td></tr>`).join('')
            :`<tr><td colspan="7" class="empty">まだ移動履歴はありません</td></tr>`))}</tbody></table>
      </div>
    </div>
    <div class="modal-btns"><button class="icon-btn" onclick="App.closeModal()">閉じる</button></div>
  </div></div>`;
}
/* ---- 店舗間の仕入れ移動：現場フォーム管理モーダル（2026-10-02追加） ----
 * 現場向け公開フォーム（viewTransferForm）からの申請の承認待ち一覧・承認/却下、
 * フォームで選べる品目（品名×単価）の管理、公開リンクの発行・再発行をまとめた管理者専用モーダル。
 * S.modal={type:'costTransferAdmin', section:'pending'|'items'|'link', pending:{...}, items:{...}, link:{...}, itemEdit:{...}} */
function costTransferAdminModal(){
  const m=S.modal;
  const section=m.section||'pending';
  const tabBtn=(k,l)=>`<button class="${section===k?'on':''}" onclick="App.ctAdminSection('${k}')">${l}</button>`;
  const body=section==='pending'?ctAdminPendingHtml_(m):(section==='items'?ctAdminItemsHtml_(m):ctAdminLinkHtml_(m));
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:720px">
    <h3>📋 現場フォーム管理（店舗間の仕入れ移動）</h3>
    <div class="sub">現場向け公開フォームからの申請の承認・フォームで選べる商品と単価・公開リンクを管理します。</div>
    <div class="seg" style="margin-top:10px">${tabBtn('pending','承認待ち')}${tabBtn('items','品目マスタ')}${tabBtn('link','公開リンク')}</div>
    <div style="margin-top:12px">${body}</div>
    <div class="modal-btns"><button class="icon-btn" onclick="App.closeModal()">閉じる</button></div>
  </div></div>`;
}
function ctAdminPendingHtml_(m){
  const p=m.pending||{};
  if(p.loading) return `<div class="empty">読み込み中…</div>`;
  if(p.err) return `<div class="empty" style="color:#b5502f">${esc(p.err)}</div>`;
  const rows=p.rows||[];
  if(!rows.length) return `<div class="empty">承認待ちの申請はありません</div>`;
  return `<div style="max-height:440px;overflow-y:auto">${rows.map(r=>{ const u=ctUi_(r.id,r.stage); return `
    <div class="panel" style="padding:10px;margin-bottom:8px">
      ${u.badge?`<div style="font-size:12px;font-weight:700;color:#a2803f;margin-bottom:2px">${u.badge}</div>`:''}
      <div style="display:flex;justify-content:space-between;font-size:11px;color:#8c8375">
        <span>移動日: ${esc(r.date)}</span><span>${esc(fmtJst_(r.submittedAt))} 申請</span>
      </div>
      <div style="font-weight:700;margin-top:2px">${shortStoreTd(r.fromStore)} → ${shortStoreTd(r.toStore)}</div>
      <table class="tbl" style="margin-top:6px"><tbody>
        ${(r.items||[]).map(it=>`<tr><td>${esc(it.name)}</td><td style="text-align:right">×${esc(String(it.qty))}</td><td style="text-align:right">${yen(it.amount)}</td></tr>`).join('')}
      </tbody></table>
      <div style="text-align:right;font-weight:700;margin-top:4px">合計　${yen(r.total)}</div>
      ${r.note?`<div style="font-size:12px;color:#5c5348;margin-top:4px">メモ: ${esc(r.note)}</div>`:''}
      ${u.note?`<div class="mut" style="font-size:11px;margin-top:6px">${esc(u.note)}</div>`:''}
      ${u.canAct?`<div class="modal-btns" style="margin-top:8px">
        <button class="icon-btn primary" onclick="App.ctApprove('${esc(r.id)}')">${u.button}</button>
        <button class="icon-btn" onclick="App.ctReject('${esc(r.id)}')">却下</button>
      </div>`:''}
    </div>`; }).join('')}</div>`;
}
function ctAdminItemsHtml_(m){
  const it=m.items||{};
  if(it.loading) return `<div class="empty">読み込み中…</div>`;
  if(it.err) return `<div class="empty" style="color:#b5502f">${esc(it.err)}</div>`;
  const rows=it.rows||[];
  // 2026-10-05: 品目の識別子がスプレッドシート行番号からSupabaseのUUID（文字列）に変わったため、
  // onclickへの埋め込みは数値のベタ書きではなくesc()したクォート付き文字列にする。
  const e=m.itemEdit||{id:'',name:'',unitPrice:'',active:true};
  return `
    <div class="form-grid">
      <div><label>品名</label><input id="cti-name" value="${esc(e.name||'')}" oninput="App.ctItemFieldChanged('name',this.value)"></div>
      <div><label>単価（円）</label><input type="number" id="cti-price" value="${e.unitPrice||''}" style="text-align:right" oninput="App.ctItemFieldChanged('unitPrice',this.value)"></div>
    </div>
    <div id="cti-msg" style="font-size:12px;color:#b5502f;margin:6px 0"></div>
    <div class="modal-btns"><button class="icon-btn primary" onclick="App.ctItemSave()">${e.id?'上書き保存':'＋ 追加'}</button>${e.id?`<button class="icon-btn" onclick="App.ctItemEditCancel()">新規入力に戻す</button>`:''}</div>
    <table class="tbl" style="margin-top:10px"><thead><tr><th>品名</th><th style="text-align:right">単価</th><th>有効</th><th></th></tr></thead>
      <tbody>${rows.length?rows.map(r=>`<tr>
        <td>${esc(r.name)}</td><td style="text-align:right">${yen(r.unitPrice)}</td>
        <td>${r.active?'✅':'—'}</td>
        <td class="no-print"><button class="icon-btn" style="padding:1px 7px;font-size:10px" onclick="App.ctItemEditRow('${esc(r.id)}')">編集</button>
        <button class="icon-btn" style="padding:1px 7px;font-size:10px" onclick="App.ctItemToggleActive('${esc(r.id)}',${!r.active})">${r.active?'無効化':'有効化'}</button>
        <button class="icon-btn" style="padding:1px 7px;font-size:10px" onclick="App.ctItemDeleteRow('${esc(r.id)}')">削除</button></td>
      </tr>`).join(''):`<tr><td colspan="4" class="empty">品目が未登録です</td></tr>`}</tbody>
    </table>`;
}
function ctAdminLinkHtml_(m){
  const l=m.link||{};
  if(l.loading) return `<div class="empty">読み込み中…</div>`;
  if(l.err) return `<div class="empty" style="color:#b5502f">${esc(l.err)}</div>`;
  const url=l.token?(location.origin+location.pathname+'?transferForm='+l.token):'';
  return `
    ${url?`<div><label style="font-size:12px;color:#8c8375">現在の申請リンク（現場のスマホ等に共有してください。申請にはログインが必要です）</label>
      <div style="display:flex;gap:6px;margin-top:4px"><input id="ct-link-url" readonly value="${esc(url)}" style="flex:1" onclick="this.select()"><button class="icon-btn" onclick="App.ctLinkCopy()">📋 コピー</button></div>
      ${l.createdAt?`<div style="font-size:11px;color:#8c8375;margin-top:4px">発行日時: ${esc(fmtJst_(l.createdAt))}</div>`:''}
    </div>`:`<div class="empty">まだ公開リンクが発行されていません</div>`}
    <div class="modal-btns" style="margin-top:12px"><button class="icon-btn primary" onclick="App.ctLinkRegenerate()">🔄 リンクを再発行する</button></div>
    <div style="font-size:11px;color:#b5502f;margin-top:4px">⚠️ 再発行すると、今までのリンクは即座に使えなくなります。現場には新しいリンクを配布し直してください。</div>`;
}
/* ---- スポット人件費入力モーダル（2026-08-23追加） ----
 * タイミー等の単発人件費を1行ずつ記録。保存は saveSpotEntry（ID一致なら更新・無ければ追加）。
 * 同月内の一覧を表示し、行の「編集」でこのフォームに読み込んでから保存すると上書き、「削除」で即削除。 */
function spotInputModal(){
  const m=S.modal;
  const stores=scopeStores();
  const st=m.store&&stores.includes(m.store)?m.store:stores[0];
  const ym=m.ym||(()=>{ const d=D.refDate||new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0'); })();
  const [y,mo]=ym.split('-').map(Number);
  const t0=dayMs(new Date(y,mo-1,1)), t1=dayMs(new Date(y,mo,0));
  const rows=D.spot.filter(r=>r.t>=t0&&r.t<=t1&&normStore(r.store)===normStore(st)).sort((a,b)=>b.t-a.t);
  const e=m.edit||null;   // 編集中のエントリ（{id,...}）。App.spotEditRowでセットされる
  const dr=(!e&&m.draft)||{};   // 新規入力の下書き（店舗・月の切り替えで再描画しても入力途中の値を残す）
  if(!D.staffDir&&!D.staffDirReq_){ D.staffDirReq_=true; fetchStaffDir_().then(()=>{ D.staffDirReq_=false; if(S.modal&&S.modal.type==='spotInput'&&!document.activeElement.matches('input,select,textarea')) render(); }); }   // 申請者の名簿を裏で取得
  const todayStr=(()=>{ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); })();
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:600px">
    <h3>スポット人件費（タイミー等）</h3>
    <div class="sub">日別の人件費率（PA＋社員＋スポット）と、月次PLの「スポット人件費」に反映されます。<br>
      <a href="${DASH_SHEET_URL}" target="_blank" rel="noopener">📄 スプレッドシート（DB_スポット人件費）を直接開く</a> こともできます。</div>
    <div class="form-grid" style="margin-top:10px">
      <div><label>対象月（一覧の表示範囲）</label><input type="month" id="sp-ym" value="${ym}" onchange="App.spotSwitch()"></div>
      <div><label>店舗</label><select id="sp-store" onchange="App.spotSwitch()">${stores.map(s=>`<option value="${esc(s)}" ${st===s?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
    </div>
    <div style="margin-top:12px;border-top:1px dashed var(--line2);padding-top:10px">
      <div style="font-weight:700;font-size:13px">${e?'編集中：保存すると上書きします':'＋ 新規追加'}</div>
      <div class="form-grid" style="margin-top:6px">
        <div><label>日付</label><input type="date" id="sp-date" value="${e?esc(new Date(e.t).getFullYear()+'-'+String(new Date(e.t).getMonth()+1).padStart(2,'0')+'-'+String(new Date(e.t).getDate()).padStart(2,'0')):(dr.date||todayStr)}"></div>
        <div><label>区分</label><select id="sp-kind"><option value="タイミー" ${((!e&&dr.kind!=='その他')||(e&&e.kind==='タイミー'))?'selected':''}>タイミー</option><option value="その他" ${((e&&e.kind==='その他')||(!e&&dr.kind==='その他'))?'selected':''}>その他</option></select></div>
        <div><label>金額（円）</label><input type="number" id="sp-amt" value="${e?Math.round(e.amount):esc(dr.amount||'')}" placeholder="例 12000" style="text-align:right"></div>
        <div><label>人数（任意）</label><input type="number" id="sp-headcount" value="${e&&e.headcount!==''?e.headcount:esc(dr.headcount||'')}" placeholder="例 2"></div>
        ${Array.isArray(D.staffDir)&&D.staffDir.length?`<div style="grid-column:1/-1"><label>申請者（任意・名前を入力して候補から選択）</label><input list="sp-staff-list" id="sp-requester" placeholder="申請した人の名前" value="${esc(dr.requester||'')}" autocomplete="off"><datalist id="sp-staff-list">${D.staffDir.map(u=>`<option value="${esc(u.name)}"></option>`).join('')}</datalist></div>`:''}
        <div style="grid-column:1/-1"><label>メモ（任意）</label><input id="sp-memo" value="${e?esc(e.memo||''):esc(dr.memo||'')}"></div>
      </div>
      <input type="hidden" id="sp-edit-id" value="${e?esc(e.id):''}">
      <div id="sp-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
      <div class="modal-btns">
        <button class="icon-btn primary" onclick="App.saveSpotInput()">${e?'上書き保存':'追加'}</button>
        ${e?`<button class="icon-btn" onclick="App.spotEditCancel()">新規入力に戻す</button>`:''}
      </div>
    </div>
    <div class="scroll-x" style="max-height:260px;overflow-y:auto;border:1px solid var(--line2);border-radius:10px;margin-top:12px">
      <table class="tbl"><thead><tr><th>日付</th><th>区分</th><th>金額</th><th>人数</th><th>メモ</th><th>入力者/日時</th><th></th></tr></thead>
      <tbody>${rows.length?rows.map(r=>{
        const dd=new Date(r.t);
        return `<tr><td>${dd.getMonth()+1}/${dd.getDate()}</td><td>${esc(r.kind||'')}</td><td>${yen(r.amount)}</td><td>${r.headcount===''?'—':r.headcount}</td><td>${esc(r.memo||'')}</td>
          <td class="mut" style="font-size:11px">${esc(r.by||'')}<br>${esc(r.at||'')}</td>
          <td class="no-print"><button class="icon-btn" style="padding:1px 7px;font-size:10px" data-id="${esc(r.id)}" onclick="App.spotEditRow(this.dataset.id)">編集</button>
          <button class="icon-btn" style="padding:1px 7px;font-size:10px" data-id="${esc(r.id)}" onclick="App.deleteSpotRow(this.dataset.id)">削除</button></td></tr>`;
      }).join(''):`<tr><td colspan="7" class="empty">この月×店舗の入力はまだありません</td></tr>`}</tbody></table>
    </div>
    <div class="modal-btns"><button class="icon-btn" onclick="App.closeModal()">閉じる</button></div>
  </div></div>`;
}
/* ---- 広告費入力モーダル ----
 * 管理シートの💾広告費DB（キー=年月_店舗_媒体_プラン・同一キー上書き）へ1件ずつupsert。
 * ダッシュボードの広告データは💾広告費DB由来なので、保存後の再取得で自動反映される。 */
function adInputModal(){
  const m=S.modal; const stores=adStoreOptions();   // 広告側の店舗（⚙️店舗マスタ）＋売上側の店舗
  const st=m.store&&stores.includes(m.store)?m.store:stores[0];
  const [y,mo]=(m.ym||'').split('-').map(Number);
  const t0=new Date(y,mo-1,1).getTime(), t1=new Date(y,mo,1).getTime();
  const ex=D.ad.filter(r=>r.t>=t0&&r.t<t1&&normStore(r.store)===normStore(st));
  const byMedia={}; ex.forEach(r=>{ const k=r.media||'（媒体未設定）'; byMedia[k]=(byMedia[k]||0)+r.cost; });
  // 媒体の選択肢＝⚙️媒体マスタ（無ければ既定＋実データから）。マスタに行を足せば自動で増える
  const medias=D.adMediaMaster.length?D.adMediaMaster.slice()
    :[...new Set(['ホットペッパー','ぐるなび','食べログ','Google広告','Instagram','LINE','チラシ'].concat(D.ad.map(r=>r.media).filter(Boolean)))];
  const selMedia=m.media&&medias.includes(m.media)?m.media:medias[0];
  // プランの選択肢＝⚙️プランマスタ（C列＝プラン名）の該当媒体分だけ（標準料金付き）。
  // マスタに無い媒体は「一式」と直接入力のみ（マスタ由来でない候補は出さない）
  const planRows=(D.adPlanMaster[selMedia]||[]).slice();
  const planNames=planRows.map(p=>p.plan);
  const masterOk=D.adMediaMaster.length>0;
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:540px">
    <h3>広告費の入力・修正（${y}年${mo}月）</h3>
    <div class="sub">広告費用対効果_管理シートの<b>💾広告費DB</b>に保存します（同じ 年月×店舗×媒体×プラン は上書き／金額を空欄にして保存すると削除）。<br>
      ${masterOk?`媒体・プランの選択肢は管理シートの<b>⚙️媒体マスタ（C列＝媒体名）／⚙️プランマスタ（C列＝プラン名）</b>から取得しています（${esc(D.diag['媒体マスタ']||'')} ／ ${esc(D.diag['プランマスタ']||'')}）。マスタに行を足せば選択肢が自動で増えます。`
        :`<b style="color:#b5502f">⚠ ⚙️媒体マスタを受信できていません</b>（GASを最新に再デプロイし「↻更新」してください）。いまは実データと既定値から候補を作っています。`}</div>
    <div class="form-grid" style="margin-top:10px">
      <div><label>対象月（開始）</label><input type="month" id="adi-ym" value="${m.ym}" onchange="App.adSwitch()"></div>
      <div><label>終了月（任意・期間一括）</label><input type="month" id="adi-ym2" value="${m.ym2||''}" placeholder="空欄＝1ヶ月のみ"></div>
      <div><label>店舗</label><select id="adi-store" onchange="App.adSwitch()">${stores.map(s=>`<option ${st===s?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
      <div><label>媒体</label><select id="adi-media" onchange="App.adMediaChanged()">
        ${medias.map(x=>`<option ${x===selMedia?'selected':''}>${esc(x)}</option>`).join('')}
        <option value="__free__">その他（直接入力）</option></select>
        <input id="adi-media-free" placeholder="媒体名を入力" style="display:none;margin-top:4px;width:100%"></div>
      <div><label>プラン${planRows.length?'':'（この媒体はプランマスタ未登録）'}</label><select id="adi-plan" onchange="App.adPlanChanged()">
        ${planNames.map(p2=>{ const pr=planRows.find(x=>x.plan===p2); return `<option value="${esc(p2)}" data-fee="${pr?pr.fee:0}">${esc(p2)}${pr&&pr.fee>0?'（標準 '+yen(pr.fee)+'）':''}</option>`; }).join('')}
        <option value="一式">一式（プラン区分なし）</option>
        <option value="__free__">その他（直接入力）</option></select>
        <input id="adi-plan-free" placeholder="プラン名を入力" style="display:none;margin-top:4px;width:100%"></div>
      <div><label>広告費（円／月あたり）</label><input type="number" id="adi-cost" placeholder="例 90000" style="text-align:right"></div>
      <div><label>備考（任意）</label><input id="adi-memo" placeholder="例 半額"></div>
    </div>
    ${Object.keys(byMedia).length?`<div style="margin-top:10px;font-size:12px;color:#5c5348"><b>この月の登録済み広告費（媒体別合計）</b><br>${Object.entries(byMedia).map(([k,v])=>esc(k)+'：'+yen(v)).join('　／　')}<br><span class="mut" style="font-size:11px">※プラン単位の内訳は管理シートの💾広告費DBで確認できます</span></div>`:''}
    <div id="adi-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" id="adi-run" onclick="App.saveAdInput()">保存</button>
      <button class="icon-btn" onclick="App.closeModal()">閉じる</button>
    </div>
  </div></div>`;
}
/* ---- 売上入力モーダル（広告管理）----
 * 管理シートの💾売上DB（年月×店舗×媒体）へupsert。既存の「📝売上入力→③売上DBへ反映」と同じ置き場所。
 * ダッシュボードで使う項目（アクセス数・NET件数・NET人数・電話数）は変更せず、
 * 予想売上の計算ロジック（(ネット予約人数＋電話数×電話CV×平均1組人数)×設定単価）もそのまま。 */
const AD_SALES_FIELDS=[
  {k:'access', lb:'アクセス数'},
  {k:'netGrp', lb:'NET件数'},
  {k:'netPpl', lb:'NET人数'},
  {k:'telCnt', lb:'TEL件数'},
  {k:'telPpl', lb:'TEL人数'},
  {k:'totGrp', lb:'総組数'},
  {k:'totPpl', lb:'総人数'},
  {k:'totSales', lb:'総売上（円）'}
];
function adSalesModal(){
  const m=S.modal; const stores=adStoreOptions();   // 広告側の店舗（⚙️店舗マスタ）＋売上側の店舗
  const st=m.store&&stores.includes(m.store)?m.store:stores[0];
  const [y,mo]=(m.ym||'').split('-').map(Number);
  const t0=new Date(y,mo-1,1).getTime(), t1=new Date(y,mo,1).getTime();
  const medias=D.adMediaMaster.length?D.adMediaMaster.slice()
    :[...new Set(D.adfx.map(r=>r.media).filter(Boolean).concat(D.ad.map(r=>r.media).filter(Boolean)))];
  const selMedia=m.media&&medias.includes(m.media)?m.media:(medias[0]||'');
  // 既存値（この年月×店舗×媒体）があればプリセット
  const ex=D.adfx.find(r=>r.t>=t0&&r.t<t1&&normStore(r.store)===normStore(st)&&String(r.media).trim()===selMedia);
  const v=(k)=>{ if(!ex) return '';
    const map={access:ex.access, netGrp:ex.grp, netPpl:ex.ppl, telCnt:ex.telCnt||ex.tel, telPpl:ex.telPpl, totGrp:ex.tGrp, totPpl:ex.tPpl, totSales:ex.tSales};
    return map[k]>0?Math.round(map[k]):''; };
  // この月×店舗の登録済み媒体（参考表示）
  const done=D.adfx.filter(r=>r.t>=t0&&r.t<t1&&normStore(r.store)===normStore(st)).map(r=>r.media).filter(Boolean);
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:560px">
    <h3>売上・反響の入力（${y}年${mo}月）</h3>
    <div class="sub">広告費用対効果_管理シートの<b>💾売上DB</b>に保存します（同じ 年月×店舗×媒体 は上書き）。既存の「📝売上入力 →③売上DBへ反映」と同じ場所に入ります。<br>
      ダッシュボードの表示項目・予想売上の計算式（ネット予約人数と電話数から算出）は<b>変更していません</b>。</div>
    <div class="form-grid" style="margin-top:10px">
      <div><label>対象月</label><input type="month" id="as-ym" value="${m.ym}" onchange="App.adSalesSwitch()"></div>
      <div><label>店舗</label><select id="as-store" onchange="App.adSalesSwitch()">${stores.map(s=>`<option ${st===s?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
      <div><label>媒体</label><select id="as-media" onchange="App.adSalesSwitch()">
        ${medias.map(x=>`<option ${x===selMedia?'selected':''}>${esc(x)}</option>`).join('')}
        ${medias.length?'':'<option value="">（媒体マスタ未受信）</option>'}</select></div>
      <div><label>集客手数料（円・任意）</label><input type="number" id="as-fee" value="${ex&&ex.fee>0?Math.round(ex.fee):''}" style="text-align:right"></div>
    </div>
    <div class="scroll-x" style="margin-top:10px;border:1px solid var(--line2);border-radius:10px">
      <table class="tbl"><thead><tr><th>項目</th><th style="width:150px">数値</th></tr></thead><tbody>
      ${AD_SALES_FIELDS.map(f=>`<tr><td>${f.lb}</td><td><input type="number" id="as-${f.k}" value="${v(f.k)}" placeholder="0" style="width:130px;text-align:right;padding:5px 8px"></td></tr>`).join('')}
      </tbody></table>
    </div>
    ${ex?`<div class="mut" style="font-size:11px;margin-top:4px">※この 年月×店舗×媒体 は登録済みのため、保存すると上書きされます</div>`:''}
    ${done.length?`<div style="margin-top:8px;font-size:11.5px;color:#5c5348"><b>この月の登録済み媒体：</b>${esc([...new Set(done)].join('・'))}</div>`:''}
    <div id="as-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" id="as-run" onclick="App.saveAdSales()">保存</button>
      <button class="icon-btn" onclick="App.closeModal()">閉じる</button>
    </div>
  </div></div>`;
}
/* ---- 予約CSV取込モーダル ----
 * 食べログ等の予約一覧CSVを選び、管理シートの💾予約DBへ追記（全項目一致の行はスキップ）。
 * 店舗はプルダウンで選択（CSVに店舗名列が無いため）。経路（受付窓口）ごとに取込対象を選べる。 */
let RSV_IMPORT={rows:[],file:''};
function rsvParseCsv(text){
  const rows=csvToRows(text);
  let hi=-1;
  for(let i=0;i<Math.min(rows.length,10);i++){ if(/来店日/.test(rows[i].join(','))){hi=i;break;} }
  if(hi<0) return { error:'見出し行（来店日）が見つかりません。予約一覧CSV（食べログ等）を選んでください' };
  const H=rows[hi].map(h2=>String(h2).trim());
  const iNo=colAny(H,['予約No','予約番号','予約ID']);
  const iD=colOf(H,'来店日'), iT=colOf(H,'来店時間');
  let iP=H.findIndex(h2=>h2==='人数'); if(iP<0)iP=H.findIndex(h2=>/人数/.test(h2)&&!/子/.test(h2));
  const iSt=colOf(H,'ステータス'), iW=colAny(H,['受付窓口','経路','媒体']);
  const iC=colOf(H,'作成日'), iCT=colAny(H,['作成時間','作成時刻']);
  if(iD<0) return { error:'来店日列がありません。見出し: '+H.filter(Boolean).join(' / ') };
  const ymd=(v)=>{ const t=parseDateStr(v); if(!t)return ''; const d=new Date(t); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
  const out=[];
  for(let i=hi+1;i<rows.length;i++){
    const c=rows[i]; if(!c) continue;
    const d=ymd(c[iD]); if(!d) continue;
    out.push({ no:iNo>=0?String(c[iNo]||'').trim():'', d, tm:iT>=0?String(c[iT]||'').trim():'', n:iP>=0?num(c[iP])||0:0,
      st:iSt>=0?String(c[iSt]||'').trim():'', win:iW>=0?String(c[iW]||'').trim():'', cd:iC>=0?ymd(c[iC]):'', ct:iCT>=0?String(c[iCT]||'').trim():'' });
  }
  if(!out.length) return { error:'予約行が見つかりませんでした' };
  return { rows:out };
}
function rsvImportModal(){
  const stores=scopeStores();
  const cur=selStoreName()&&stores.includes(selStoreName())?selStoreName():stores[0];
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:560px">
    <h3>予約CSVの取込</h3>
    <div class="sub">食べログ等の管理画面からエクスポートした<b>予約一覧CSV</b>を選ぶと、広告費用対効果_管理シートの<b>💾予約DB</b>に追記します（同じ予約はスキップ）。曜日別・当日予約の分析に自動反映されます。</div>
    <div class="form-grid" style="margin-top:12px">
      <div><label>このCSVの店舗</label>
        <select id="rv-store">${stores.map(s=>`<option ${s===cur?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
      <div><label>CSVファイル</label>
        <input type="file" id="rv-file" accept=".csv,text/csv" onchange="App.rsvFileChosen(this)" style="width:100%;font-size:12px;padding:6px 0"></div>
    </div>
    <div id="rv-wins" style="margin:8px 0 2px"></div>
    <div id="rv-preview" style="margin-top:6px"><div class="empty" style="padding:14px;font-size:12.5px">CSVファイルを選択してください</div></div>
    <div id="rv-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" id="rv-run" onclick="App.runRsvImport()" disabled>取込実行</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
/* ---- 単価設定モーダル：店舗×媒体の想定客単価（2026-08-30追加） ----
 * ユーザー要望「スプレッドシートではなくダッシュボード上で単価設定できるようにしてほしい」に対応。
 * 保存先は従来どおり管理シートの⚙単価設定タブ（新しいデータ源は増やさない）。
 * 予約帳の「予約売上見込」・広告管理の「ネット予約ベース費用対効果」の両方がここの設定を使う。 */
function tankaModal(){
  const m=S.modal;
  const editKey=m.key||'';
  const rows=D.tankaRows||[];
  const editing=editKey?rows.find(r=>(r.store+'|'+r.media)===editKey):null;
  const stores=scopeStores().slice();
  if(editing&&editing.store&&!stores.includes(editing.store)) stores.unshift(editing.store);
  // 2026-08-30: 媒体・店舗を<input list>（datalist）にしていたところ、「一度選ぶと矢印から再選択
  // できず、一度文字を消さないとプルダウンが開かない」というブラウザの既知の癖をユーザーに指摘され、
  // 通常の<select>に変更（矢印クリックでいつでも選び直せる）。媒体だけは既存の固定候補に無い名前も
  // 入れたいケースがあるため、「＋その他（自由入力）」を選ぶとテキスト欄が出る形にした。
  const mediaOpts=[...new Set(['ホットペッパー','食べログ','ぐるなび','Retty','Google','Instagram','自社LP','電話'].concat((D.tankaRows||[]).map(r=>r.media)))].filter(Boolean);
  const curMedia=editing?editing.media:'';
  const isKnownMedia=!curMedia||mediaOpts.includes(curMedia);
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:640px">
    <h3>単価設定</h3>
    <div class="sub">店舗×媒体ごとの想定客単価（円）。予約の「予約売上見込」は、①コース名に金額が書かれていればその金額 → ②無ければ媒体別売上の直近90日実績（実売上÷人数）から自動算出 → ③実績も無い組合せ（電話予約など）だけ、ここで設定した単価、の順で計算します。店舗・媒体を空欄にすると、それぞれ「全店共通」「全媒体共通」の既定値になります。</div>
    <div class="form-grid" style="margin-top:12px">
      <div><label>店舗（空欄=全店共通）</label>
        <select id="tk-store">
          <option value="" ${!editing||!editing.store?'selected':''}>（全店共通）</option>
          ${stores.map(s=>`<option value="${esc(s)}" ${editing&&editing.store===s?'selected':''}>${esc(s)}</option>`).join('')}
        </select></div>
      <div><label>媒体（空欄=全媒体共通）</label>
        <select id="tk-media" onchange="App.tankaMediaChange(this.value)">
          <option value="" ${!editing||!editing.media?'selected':''}>（全媒体共通）</option>
          ${mediaOpts.map(m2=>`<option value="${esc(m2)}" ${editing&&editing.media===m2?'selected':''}>${esc(m2)}</option>`).join('')}
          <option value="__custom__" ${!isKnownMedia?'selected':''}>＋その他（自由入力）</option>
        </select>
        <input id="tk-media-custom" placeholder="媒体名を入力" value="${esc(isKnownMedia?'':curMedia)}" style="margin-top:6px;${isKnownMedia?'display:none':''}"></div>
      <div><label>設定単価（円・1人あたり）</label><input type="number" id="tk-price" min="1" value="${editing&&editing.price?editing.price:''}"></div>
      <div><label>平均1組人数（任意・電話の予想売上算出用）</label><input type="number" id="tk-avg" min="0" value="${editing&&editing.avg?editing.avg:''}"></div>
      <div><label>電話CV（任意・% または 0〜1）</label><input type="number" id="tk-cv" min="0" value="${editing&&editing.cv?Math.round(editing.cv*100):''}"></div>
      <div><label>メモ（任意）</label><input id="tk-memo" value="${esc(editing?editing.memo||'':'')}"></div>
    </div>
    <div id="tk-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" onclick="App.saveTankaRow('${esc(editing?editing.store:'')}','${esc(editing?editing.media:'')}')">${editing?'更新して保存':'追加'}</button>
      ${editing?`<button class="icon-btn" onclick="App.deleteTankaRow('${esc(editing.store)}','${esc(editing.media)}')">削除</button>`:''}
      ${editing?`<button class="icon-btn" onclick="App.editTankaRow('')">新規追加に戻す</button>`:''}
      <button class="icon-btn" onclick="App.closeModal()">閉じる</button>
    </div>
    <div class="scroll-x" style="max-height:280px;overflow-y:auto;margin-top:14px;border-top:1px solid var(--line2);padding-top:10px">
    <table class="tbl"><thead><tr><th>店舗</th><th>媒体</th><th>単価</th><th>平均人数</th><th>電話CV</th><th>メモ</th><th></th></tr></thead><tbody>
    ${rows.length?rows.map(r=>`<tr style="cursor:pointer" onclick="App.editTankaRow('${esc(r.store+'|'+r.media)}')">
      <td>${esc(r.store||'（全店）')}</td><td>${esc(r.media||'（全媒体）')}</td><td>${yen(r.price)}</td>
      <td>${r.avg?cnt(r.avg)+'名':'—'}</td><td>${r.cv?Math.round(r.cv*100)+'%':'—'}</td><td class="mut">${esc(r.memo||'')}</td>
      <td><span class="mut" style="font-size:11px">編集</span></td></tr>`).join(''):`<tr><td colspan="7" class="mut">まだ設定がありません</td></tr>`}
    </tbody></table></div>
  </div></div>`;
}
// 媒体・手数料設定モーダル（A-6 Phase2・2026-08-31追加）。参照モックv3.1「予約媒体・手数料設定」準拠。
// tankaModalと同じ「一覧クリックで編集フォームに切替」パターン。
const MEDIA_FEE_METHODS_=['予約売上 × 手数料率','予約人数 × 単価','予約件数 × 単価','固定費'];
function mediaFeeModal(){
  const m=S.modal;
  const editKey=m.key||'';
  const rows=D.mediaFeeRows||[];
  const editing=editKey?rows.find(r=>(r.media+'|'+r.store)===editKey):null;
  const stores=scopeStores().slice();
  if(editing&&editing.store&&!stores.includes(editing.store)) stores.unshift(editing.store);
  const mediaOpts=[...new Set(['ホットペッパー','食べログ','ぐるなび','Retty','Google','Instagram','自社LP','電話'].concat(rows.map(r=>r.media)))].filter(Boolean);
  const curMedia=editing?editing.media:'';
  const isKnownMedia=!curMedia||mediaOpts.includes(curMedia);
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal" style="max-width:640px">
    <h3>予約媒体・手数料設定</h3>
    <div class="sub">媒体ごとの集客手数料の計算式。予約分析タブの媒体別テーブルに推定手数料として表示され、実際の広告費請求額（💾広告費DB・請求書から自動反映）と並べて確認できます。対象店舗を空欄にすると全店舗に適用されます（同じ媒体で店舗別の行を追加すればその店舗だけ上書き）。</div>
    <div class="form-grid" style="margin-top:12px">
      <div><label>媒体</label>
        <select id="mf-media" onchange="App.mediaFeeMediaChange(this.value)">
          <option value="" ${!curMedia?'selected':''}>（選択してください）</option>
          ${mediaOpts.map(m2=>`<option value="${esc(m2)}" ${curMedia===m2?'selected':''}>${esc(m2)}</option>`).join('')}
          <option value="__custom__" ${!isKnownMedia?'selected':''}>＋その他（自由入力）</option>
        </select>
        <input id="mf-media-custom" placeholder="媒体名を入力" value="${esc(isKnownMedia?'':curMedia)}" style="margin-top:6px;${isKnownMedia?'display:none':''}"></div>
      <div><label>計算方式</label>
        <select id="mf-method">${MEDIA_FEE_METHODS_.map(mm=>`<option ${editing&&editing.method===mm?'selected':''}>${esc(mm)}</option>`).join('')}</select></div>
      <div><label>手数料率／単価（率は「4.0%」、単価・固定費は円額のみ）</label><input id="mf-value" value="${esc(editing?editing.value||'':'')}" placeholder="例: 4.0%"></div>
      <div><label>対象店舗（空欄=全店）</label>
        <select id="mf-store">
          <option value="" ${!editing||!editing.store?'selected':''}>（全店舗）</option>
          ${stores.map(s=>`<option value="${esc(s)}" ${editing&&editing.store===s?'selected':''}>${esc(s)}</option>`).join('')}
        </select></div>
      <div><label>媒体プラン（任意）</label><input id="mf-plan" value="${esc(editing?editing.plan||'':'')}"></div>
      <div><label>メモ（任意・例外条件など）</label><input id="mf-memo" value="${esc(editing?editing.memo||'':'')}"></div>
    </div>
    <div id="mf-msg" style="font-size:12px;color:#b5502f;margin:8px 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" onclick="App.saveMediaFeeRow('${esc(editing?editing.media:'')}','${esc(editing?editing.store:'')}')">${editing?'更新して保存':'追加'}</button>
      ${editing?`<button class="icon-btn" onclick="App.deleteMediaFeeRow('${esc(editing.media)}','${esc(editing.store)}')">削除</button>`:''}
      ${editing?`<button class="icon-btn" onclick="App.editMediaFeeRow('')">新規追加に戻す</button>`:''}
      <button class="icon-btn" onclick="App.closeModal()">閉じる</button>
    </div>
    <div class="scroll-x" style="max-height:280px;overflow-y:auto;margin-top:14px;border-top:1px solid var(--line2);padding-top:10px">
    <table class="tbl"><thead><tr><th>媒体</th><th>計算方式</th><th>手数料率／単価</th><th>対象店舗</th><th>プラン</th><th>メモ</th><th></th></tr></thead><tbody>
    ${rows.length?rows.map(r=>`<tr style="cursor:pointer" onclick="App.editMediaFeeRow('${esc(r.media+'|'+r.store)}')">
      <td>${esc(r.media)}</td><td>${esc(r.method)}</td><td>${esc(r.value)}</td><td>${esc(r.store||'（全店）')}</td><td>${esc(r.plan||'')}</td><td class="mut">${esc(r.memo||'')}</td>
      <td><span class="mut" style="font-size:11px">編集</span></td></tr>`).join(''):`<tr><td colspan="7" class="mut">まだ設定がありません</td></tr>`}
    </tbody></table></div>
  </div></div>`;
}
/* ---- イベント入力モーダル：会場・イベント名・対象店舗チェックリスト ---- */
function eventModal(){
  const m=S.modal;
  const ev=m.id?D.events.find(e=>e.id===m.id):null;
  const stores=scopeStores();
  const checked=ev?ev.stores:(S.tStore?[S.tStore]:[]);
  const ref=D.refDate||new Date();
  const defDate=ev?(()=>{const d2=new Date(ev.t);return d2.getFullYear()+'-'+String(d2.getMonth()+1).padStart(2,'0')+'-'+String(d2.getDate()).padStart(2,'0');})():(S.tMonth?S.tMonth+'-01':ref.getFullYear()+'-'+String(ref.getMonth()+1).padStart(2,'0')+'-'+String(ref.getDate()).padStart(2,'0'));
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal">
    <h3>${ev?'イベント編集':'イベント追加'}</h3>
    <div class="sub">対象店舗にチェックを入れた店舗の画面にだけ表示されます（全店向けなら全部チェック、または未チェック＝全店扱い）。</div>
    <div class="form-grid" style="margin-top:10px">
      <div><label>日付</label><input type="date" id="ev-date" value="${defDate}"></div>
      <div><label>会場（例 横浜アリーナ・日産スタジアム）</label><input type="text" id="ev-venue" value="${esc(ev?ev.venue:'')}" list="ev-venues"></div>
      <datalist id="ev-venues"><option value="横浜アリーナ"><option value="日産スタジアム"><option value="Kアリーナ横浜"><option value="ぴあアリーナMM"><option value="東京ドーム"><option value="国立競技場"></datalist>
    </div>
    <label style="font-size:11px;color:#8c8375">イベント名</label>
    <input type="text" id="ev-name" value="${esc(ev?ev.name:'')}" placeholder="例：◯◯ライブ／サッカー日本代表戦" style="width:100%;margin-bottom:10px">
    <label style="font-size:11px;color:#8c8375">対象店舗（チェックした店舗の画面に表示）</label>
    <div class="chk-stores" id="ev-stores">
      ${stores.map(n=>`<label class="${checked.includes(n)?'on':''}"><input type="checkbox" ${checked.includes(n)?'checked':''} value="${esc(n)}" onchange="this.parentElement.classList.toggle('on',this.checked)">${esc(shortStore(n))}</label>`).join('')}
    </div>
    <label style="font-size:11px;color:#8c8375;display:block;margin-top:10px">メモ（任意）</label>
    <input type="text" id="ev-memo" value="${esc(ev?ev.memo:'')}" style="width:100%">
    <div id="ev-msg" style="font-size:12px;color:#b5502f;margin:6px 0"></div>
    <div class="modal-btns">
      ${ev?`<button class="icon-btn" style="margin-right:auto;color:#b5502f" onclick="App.deleteEventBtn('${esc(ev.id)}')">削除</button>`:''}
      <button class="icon-btn primary" onclick="App.saveEventInput()">保存</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
function connectModal(){
  const url=apiUrl();
  const poll=Number(localStorage.getItem(LS.poll)||60);
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal">
    <h3>スプレッドシート接続設定</h3>
    <div class="sub">Google Apps Script（GAS）で公開したウェブアプリのURLを登録すると、スプレッドシートの更新が自動でダッシュボードに反映されます。ログインもシートの「アカウント」タブで管理されます。</div>
    <label style="font-size:11px;color:#8c8375">GAS ウェブアプリURL（…/exec）</label>
    <input type="url" id="cn-url" value="${esc(url)}" placeholder="https://script.google.com/macros/s/…/exec">
    <label style="font-size:11px;color:#8c8375">自動更新間隔</label><br>
    <select id="cn-poll" style="margin:6px 0 12px">
      ${[30,60,120,300].map(s=>`<option value="${s}" ${poll===s?'selected':''}>${s<60?s+'秒':(s/60)+'分'}ごと</option>`).join('')}
    </select>
    <br><label style="font-size:11px;color:#8c8375">読み込む期間（短いほど軽い・前年比には13ヶ月以上必要）</label><br>
    <select id="cn-months" style="margin:6px 0 12px">
      ${[[13,'直近13ヶ月（推奨・速い）'],[24,'直近24ヶ月'],[36,'直近36ヶ月'],[0,'全期間（重い）']].map(([m,l])=>`<option value="${m}" ${monthsWindow()===m?'selected':''}>${l}</option>`).join('')}
    </select>
    <div id="cn-msg" style="font-size:12px;margin:4px 0"></div>
    <div class="modal-btns">
      ${url?`<button class="icon-btn" onclick="App.disconnect()" style="margin-right:auto;color:#b5502f">接続解除</button>`:''}
      <button class="icon-btn" onclick="App.testConnect()">接続テスト</button>
      <button class="icon-btn primary" onclick="App.saveConnect()">保存</button>
      <button class="icon-btn" onclick="App.closeModal()">閉じる</button>
    </div>
  </div></div>`;
}
function inviteModal(){
  const d=S.modal.data;
  if(d){
    const urls=d.urls||[];
    const many=urls.length>1;
    const rows=urls.map((u,i)=>`<div style="display:flex;gap:6px;align-items:center;margin-top:6px">
      ${many?`<span class="mut" style="font-size:11px;min-width:30px;text-align:right">#${i+1}</span>`:''}
      <input type="text" id="iv-url-${i}" readonly onclick="this.select()" value="${esc(u)}"
        style="flex:1;font-family:var(--sans);font-size:12px;color:var(--ink);background:#fff;border:1px solid var(--line2);border-radius:8px;padding:8px 10px;outline:none">
      <button class="icon-btn" onclick="App.copyInviteOne(${i})">コピー</button>
    </div>`).join('');
    return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal">
      <h3>招待リンクを${urls.length}件発行しました</h3>
      <div class="sub"><b>1リンクにつき1人だけ</b>登録できます（使うと無効）。${many?'各リンクの「コピー」で1枚ずつコピーして、それぞれ別の方に送ってください。':''}期限は ${esc(d.expires)} です。</div>
      <div class="note-box" style="margin-bottom:4px;font-size:12px">
        権限：<b>${esc(d.role)}</b>${d.position?' ／ 役職：<b>'+esc(d.position)+'</b>':''}<br>担当店舗：${esc(d.stores)}
      </div>
      ${rows}
      <textarea id="iv-url" readonly style="position:absolute;left:-9999px;top:-9999px" aria-hidden="true">${esc(urls.join('\n'))}</textarea>
      <div class="sub" style="margin-top:8px">本人がリンクを開くと、ログインIDとパスワードを自分で設定して登録します。登録後はアカウント管理に表示され、退職時はそこで無効化できます。</div>
      <div class="modal-btns">
        ${many?`<button class="icon-btn" onclick="App.copyInvite()">すべてまとめてコピー</button>`:''}
        <button class="icon-btn primary" onclick="App.closeModal()">閉じる</button>
      </div></div></div>`;
  }
  const all=allStores();
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal">
    <h3>招待リンクを発行</h3>
    <div class="sub">権限・役職・担当店舗を決めてリンクを発行します。本人がリンクから自分でID・パスワードを登録します。</div>
    <div class="form-grid">
      <div><label>権限</label><select id="iv-role">${['店舗','マネージャー','本部','社長'].map(r=>`<option>${r}</option>`).join('')}</select></div>
      <div><label>役職（週報フォーマットの出し分けに使用）</label><input type="text" id="iv-pos" placeholder="例: 店長 / 社員" value="社員"></div>
      <div><label>リンクの有効期限</label><select id="iv-days"><option value="3">3日</option><option value="7" selected>7日</option><option value="14">14日</option><option value="30">30日</option></select></div>
      <div><label>発行枚数（1リンク＝1人）</label><select id="iv-count">${[1,2,3,4,5,6,8,10,15,20].map(n=>`<option value="${n}">${n}枚</option>`).join('')}</select></div>
    </div>
    <label style="font-size:11px;color:#8c8375;display:block;margin-top:10px">担当店舗（社長・本部は自動的に全店）</label>
    <div class="chk-stores" id="iv-stores">
      <label><input type="checkbox" value="全店" onchange="App.toggleZen(this)">全店</label>
      ${all.map(n=>`<label><input type="checkbox" value="${esc(n)}" onchange="this.parentElement.classList.toggle('on',this.checked)">${esc(n)}</label>`).join('')}
    </div>
    <div id="iv-msg" style="font-size:12px;color:#b5502f;margin:10px 0 0"></div>
    <div class="modal-btns">
      <button class="icon-btn primary" onclick="App.createInvite()">リンクを発行</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div></div></div>`;
}
// 招待リンクを開いた従業員向けの登録画面（未ログインで表示される）
function viewRegister(){
  if(S.inviteDone){
    return `<div class="login-wrap"><div class="login-card">
      <div class="login-head"><div class="login-logo">鳥</div><h1>登録が完了しました</h1></div>
      <div class="login-body"><div class="note-box" style="margin-bottom:14px">アカウントを作成しました。設定したIDとパスワードでログインしてください。</div>
      <button class="btn-login" onclick="location.href=location.pathname">ログイン画面へ</button></div></div></div>`;
  }
  const iv=S.invite;
  if(!iv) return '';
  if(iv.error){
    return `<div class="login-wrap"><div class="login-card">
      <div class="login-head"><div class="login-logo">鳥</div><h1>リンクが使えません</h1></div>
      <div class="login-body"><div class="login-err">${esc(iv.error)}</div>
      <div class="login-note">お手数ですが、担当者に新しい招待リンクの発行を依頼してください。</div></div></div></div>`;
  }
  return `<div class="login-wrap"><div class="login-card">
    <div class="login-head"><div class="login-logo">鳥</div><h1>アカウント登録</h1><p>鳥一代グループ ダッシュボード</p></div>
    <div class="login-body">
      <div class="note-box" style="margin-bottom:14px;font-size:12px">
        権限：<b>${esc(iv.role)}</b>${iv.position?' ／ 役職：<b>'+esc(iv.position)+'</b>':''}<br>担当店舗：${esc(iv.stores||'—')}
      </div>
      <label>お名前（表示名）</label><input type="text" id="rg-name" placeholder="例: 山田 太郎">
      <label>ログインID（半角英数字）</label><input type="text" id="rg-id" placeholder="例: yamada">
      <label>パスワード（8文字以上）</label><input type="password" id="rg-pw">
      <label>パスワード（確認）</label><input type="password" id="rg-pw2">
      <div id="rg-msg" style="font-size:12px;color:#b5502f;margin:2px 0 10px"></div>
      <button class="btn-login" onclick="App.doRegister()">登録する</button>
    </div></div></div>`;
}
function accountModal(){
  const m=S.modal;
  const a=m.data||{ id:'', name:'', role:'店舗', stores:'', active:true, memo:'', tabs:'', perms:'', position:'' };
  const isNew=!m.id;
  const all=allStores();
  const tabKeys=Object.keys(TAB_LABELS).filter(k=>k!=='accounts');
  const curTabs=(parseTabsSpec(a.tabs)||ROLE_TABS[a.role]||ROLE_TABS['店舗']).filter(k=>k!=='accounts');
  const curPerms=parseFeatureSpec(a.perms)||ROLE_FEATURES[a.role]||[];
  const selected=String(a.stores||'')==='全店'?all.slice():String(a.stores||'').split(/[,、]/).map(s=>s.trim()).filter(Boolean);
  const isZen=String(a.stores||'')==='全店';
  return `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal">
    <h3>${isNew?'新規アカウント発行':'アカウント編集'}</h3>
    <div class="sub">権限に応じて閲覧範囲と機能が自動で切り替わります。</div>
    <div class="form-grid">
      <div><label>ログインID ${isNew?'':'（変更不可）'}</label><input type="text" id="ac-id" value="${esc(a.id)}" ${isNew?'':'disabled'}></div>
      <div><label>表示名</label><input type="text" id="ac-name" value="${esc(a.name)}"></div>
      <div><label>パスワード${isNew?'':'（空欄＝変更なし）'}</label><input type="text" id="ac-pw" value="" placeholder="${isNew?'必須':'変更する場合のみ入力'}"></div>
      <div><label>役職（週報フォーマットの出し分け）</label><input type="text" id="ac-position" value="${esc(a.position||'')}" placeholder="例: 店長 / 社員"></div>
      <div><label>担当媒体（権限「外販」のとき）</label><input type="text" id="ac-media" value="${esc(a.media||'')}" placeholder="例: Ring-style（複数はカンマ区切り）"></div>
      <div><label>権限</label><select id="ac-role" onchange="App.roleHint(this.value)">
        ${['社長','本部','マネージャー','店舗','外販'].map(r2=>`<option ${a.role===r2?'selected':''}>${r2}</option>`).join('')}
      </select></div>
    </div>
    <div id="ac-role-hint" class="sub" style="margin:-4px 0 10px">${roleHintText(a.role)}</div>
    <label style="font-size:11px;color:#8c8375">担当店舗（社長・本部は自動的に全店）</label>
    <div class="chk-stores" id="ac-stores">
      <label class="${isZen?'on':''}"><input type="checkbox" ${isZen?'checked':''} value="全店" onchange="App.toggleZen(this)">全店</label>
      ${all.map(n=>`<label class="${!isZen&&selected.includes(n)?'on':''}"><input type="checkbox" ${!isZen&&selected.includes(n)?'checked':''} value="${esc(n)}" onchange="this.parentElement.classList.toggle('on',this.checked)">${esc(n)}</label>`).join('')}
    </div>
    <label style="font-size:11px;color:#8c8375;display:block;margin-top:14px">表示するタブ（チェックした項目だけメニューに表示。権限を変えると既定に戻ります／アカウント管理は社長・本部のみ自動表示）</label>
    <div class="chk-stores" id="ac-tabs">
      ${tabKeys.map(k=>`<label class="${curTabs.includes(k)?'on':''}"><input type="checkbox" ${curTabs.includes(k)?'checked':''} value="${k}" onchange="this.parentElement.classList.toggle('on',this.checked)">${esc(TAB_LABELS[k])}</label>`).join('')}
    </div>
    <label style="font-size:11px;color:#8c8375;display:block;margin-top:14px">使える機能（データを入力・取り込む操作。チェックを外すとボタン自体が表示されません／既定は 社長・本部＝全部、マネージャー・店舗＝なし）</label>
    <div class="chk-stores" id="ac-perms">
      ${ALL_FEATURES.map(k=>`<label class="${curPerms.includes(k)?'on':''}"><input type="checkbox" ${curPerms.includes(k)?'checked':''} value="${k}" onchange="this.parentElement.classList.toggle('on',this.checked)">${esc(FEATURE_LABELS[k])}</label>`).join('')}
    </div>
    <div class="form-grid" style="margin-top:14px">
      <div><label>状態</label><select id="ac-active"><option value="TRUE" ${a.active!==false?'selected':''}>有効</option><option value="FALSE" ${a.active===false?'selected':''}>無効</option></select></div>
      <div><label>メモ</label><input type="text" id="ac-memo" value="${esc(a.memo||'')}"></div>
      <div><label>統合アカウントのメール（ポータル/日報と共通ログイン）</label><input type="email" id="ac-email" value="${esc(a.email||'')}" placeholder="例: taro@ns0314.com（空欄＝統合ログイン不可）"></div>
    </div>
    <div id="ac-msg" style="font-size:12px;color:#b5502f;margin:4px 0"></div>
    <div class="modal-btns">
      ${isNew?'':`<button class="icon-btn" style="margin-right:auto;color:#b5502f" onclick="App.deleteAccount('${esc(a.id)}')">削除</button>`}
      <button class="icon-btn primary" onclick="App.saveAccount()">${isNew?'発行する':'保存'}</button>
      <button class="icon-btn" onclick="App.closeModal()">キャンセル</button>
    </div>
  </div></div>`;
}
function roleHintText(r){
  return {
    '社長':'全店舗の全データ・全機能＋アカウント発行が可能です。',
    '本部':'全店舗の全データ・全機能＋アカウント発行が可能です。',
    'マネージャー':'担当店舗のみ閲覧できます。PL・広告管理あり（担当店舗間の比較つき）。',
    '外販':'外販先向け。「媒体売上」タブだけが表示され、下の「担当媒体」に入れた媒体の売上のみ見られます。他の数字は一切見えません。',
    '店舗':'自店のみ閲覧できます。PL・広告管理・他店比較・アカウント管理は既定で非表示（下の「表示するタブ」で変更できます）。',
  }[r]||'';
}

/* ---------------- アプリ操作（グローバル） ---------------- */
window.App = {
  login: doLogin,
  ssoLogin: doSsoLogin,
  ssoToggle(){ S.ssoOpen=!S.ssoOpen; S.loginErr=''; render(); },
  logout(){ if(confirm('ログアウトしますか？')) doLogout(); },
  perfReport(){ showPerfReport_(); },
  adTargetCompare(){ adTargetCompare_(); },
  detailCompare(){ detailCompare_(); },
  tab(t){ S.tab=t; render(); if(t==='requestLog') loadRequestLog_(false); if(BOOT_GASLESS_&&S.auth&&S.auth.token) ensureTabData_(t,false,null,null,true); },
  reqLogSetMonth(v){ if(/^\d{4}-\d{2}$/.test(v||'')){ S.reqLogYm=v; loadRequestLog_(true); } },
  reqLogKind(k){ S.reqLogKind=k; if(k!=='cost_transfer'){ S.reqLogFrom=''; S.reqLogTo=''; } render(); },
  reqLogQ(v){ S.reqLogQ=v; clearTimeout(App._rlq); App._rlq=setTimeout(reqLogRefreshBody_,200); },
  reqLogWho(v){ S.reqLogWho=v; reqLogRefreshBody_(); },
  reqLogStore(v){ S.reqLogStore=v; reqLogRefreshBody_(); },
  reqLogFrom(v){ S.reqLogFrom=v; reqLogRefreshBody_(); },
  reqLogTo(v){ S.reqLogTo=v; reqLogRefreshBody_(); },
  reqLogClear(){ S.reqLogQ=''; S.reqLogWho=''; S.reqLogStore=''; S.reqLogFrom=''; S.reqLogTo=''; render(); },
  reqLogCsv(){ reqLogCsv_(); },
  // ---- FL評価設定（マスターのみ・TK-252）----
  flOpen(){ S.tSub='fl'; S.flDraft={}; D.flState=null; render(); },
  flClose(){ S.tSub=''; render(); },
  flYm(v){ if(/^\d{4}-\d{2}$/.test(v||'')){ S.flYm=v; S.flDraft={}; D.flState=null; D.flHist=null; render(); } },
  flInput(el){ const k=el.dataset.sid+'|'+el.dataset.k; S.flDraft=S.flDraft||{}; const cur=flCur_(el.dataset.sid,el.dataset.k).slice(); cur[+el.dataset.i]=el.value; S.flDraft[k]=cur; flPreviewRefresh_(el.dataset.sid); },
  flSuggest(sid){ const nm=((D.home.stores||[]).find(s=>s.storeId===sid)||{}).storeName; const sg=flSuggest_(nm,flYm_()); if(!sg){ toast('この月の目標が入力されていません'); return; }
    S.flDraft=S.flDraft||{}; FL_METRICS_.forEach(([k])=>{ S.flDraft[sid+'|'+k]=sg[k]; }); render(); toast('提案値を入れました（保存するまで確定しません）'); },
  async flSave(){
    const ym=flYm_(); const rows=[]; const bad=[];
    const ids=new Set(); document.querySelectorAll('tr[data-fl-store]').forEach(tr=>ids.add(tr.dataset.flStore));
    ids.forEach(sid=>{ FL_METRICS_.forEach(([k,l])=>{ const c=flCur_(sid,k); const draft=S.flDraft&&S.flDraft[sid+'|'+k]; if(!draft) return;   // 触っていない行は送らない
      if(c.every(x=>x==='')) return;   // 全て空=未設定のまま
      const n=c.map(Number); const nm=((D.home.stores||[]).find(s=>s.storeId===sid)||{}).storeName||'';
      if(c.some(x=>x==='')||n.some(x=>isNaN(x)||x<0)||!(n[0]<=n[1]&&n[1]<=n[2])){ bad.push(shortStore(nm)+' '+l); return; }
      rows.push({ store_id:sid, year_month:ym, metric:k, excellent_max:n[0], normal_max:n[1], warn_max:n[2] }); }); });
    if(bad.length){ toast('入力を確認してください（3つとも入力・優秀≦普通≦要改善）: '+bad.slice(0,4).join('、')); return; }
    if(!rows.length){ toast('変更はありません'); return; }
    if(!confirm(ym+' の評価基準を '+rows.length+' 件保存します。保存すると、この月の日報の評価がこの基準になります。よろしいですか？')) return;
    try{ await plRpc_('fl_thresholds_upsert',{ p_rows:rows }); toast('保存しました（'+rows.length+'件）'); D.flState=null; S.flDraft={}; render(); }
    catch(e){ toast('保存できませんでした: '+(/forbidden|42501/.test(String(e&&e.message))?'マスターのみ可能です':(e&&e.message||e))); }
  },
  async flCopy(dry){
    const ym=flYm_(), from=flPrevYm_(ym); const sel=[...document.querySelectorAll('.fl-sel:checked')].map(x=>x.value);
    try{
      const r=await plRpc_('fl_thresholds_copy',{ p_from:from, p_to:ym, p_store_ids:sel.length?sel:null, p_dry_run:true, p_overwrite:false });
      if(!r.new&&!r.skip){ toast(from+' に設定がありません'); return; }
      const over=r.skip>0?confirm(`${from} → ${ym}（${sel.length?sel.length+'店舗':'全店'}）\n新規 ${r.new}件 ／ すでにある ${r.skip}件\n\nすでにある行も上書きしますか？\nOK=上書きする ／ キャンセル=すでにある行はそのまま`):false;
      if(!confirm(`コピーを実行します。\n新規 ${r.new}件${over?' ／ 上書き '+r.skip+'件':''}`)) return;
      await plRpc_('fl_thresholds_copy',{ p_from:from, p_to:ym, p_store_ids:sel.length?sel:null, p_dry_run:false, p_overwrite:over });
      toast('コピーしました'); D.flState=null; S.flDraft={}; render();
    }catch(e){ toast('コピーできませんでした: '+(e&&e.message||e)); }
  },
  async flHist(sid){
    const nm=((D.home.stores||[]).find(s=>s.storeId===sid)||{}).storeName||''; D.flHist={ loading:true, name:shortStore(nm), ym:flYm_(), rows:[] }; const el=document.getElementById('fl-hist'); if(el) el.innerHTML=flHistHtml_();
    try{ D.flHist.rows=await plRpc_('fl_threshold_history',{ p_store:sid, p_ym:flYm_() }); D.flHist.loading=false; }catch(e){ D.flHist.loading=false; D.flHist.err=String(e&&e.message||e); }
    const el2=document.getElementById('fl-hist'); if(el2) el2.innerHTML=flHistHtml_();
  },
  async quoteDecide(id, action, optId){
    try{
      let reason='';
      if(action==='select'){ if(!confirm('この会社に決めますか？（本部タスクの工程も、この会社で進める形に更新されます）')) return; }
      else { const r=prompt(action==='hold'?'保留の理由（任意）':'却下の理由（任意）',''); if(r===null) return; reason=String(r).trim(); }
      await plRpc_('quote_decide',{ p_id:id, p_action:action, p_option:optId||null, p_reason:reason||null });
      toast(action==='select'?'決定しました（本部タスクも更新）':action==='hold'?'保留にしました':'却下しました');
      await loadQuotes_(true); fetchReqPending_();
    }catch(e){ toast('処理できませんでした: '+(e&&e.message||e)); }
  },
  // 経費申請の承認/差戻し（expenses.htmlと同じRPC expense_approve / expense_reject。承認・差戻しの通知も同じ経路）
  async reqExpDecide(id, decision){
    if(!id) return;
    try{
      if(decision==='reject'){
        const reason=prompt('差戻しの理由（必須・申請した人に通知されます）',''); if(reason===null) return;
        if(!String(reason).trim()){ toast('理由を入力してください'); return; }
        const r=await plRpc_('expense_reject',{ p_request_id:id, p_reason:String(reason).trim() }); await expSendNotifications_(r); toast('差し戻しました');
      } else {
        if(!confirm('この経費申請を承認しますか？')) return;
        const r=await plRpc_('expense_approve',{ p_request_id:id }); await expSendNotifications_(r); toast('承認しました');
      }
      await loadRequestLog_(true);
    }catch(e){ toast('処理できませんでした: '+(e&&e.message||e)); }
  },
  reqLogReload(){ loadRequestLog_(true); if(S.reqLogKind==='quote') loadQuotes_(true); },
  reqSub(k){ S.reqSub=k; render(); if(k==='forms') loadRequestForms_(); },
  async reqEditOpen(kind,id){
    S.modal={ type:'reqEdit', kind, id, loading:true, f:{}, status:'' }; render();
    fetchStaffDir_().then(()=>{ if(S.modal&&S.modal.type==='reqEdit'&&!S.modal.loading) render(); });
    try{
      if(kind==='spot'){
        const g=await reqFormRpc_('spot_request_get',{ p_id:id }); const q=Array.isArray(g)?g[0]:g;
        if(!q) throw new Error('申請が見つかりません');
        S.modal=Object.assign({},S.modal,{ loading:false, status:q.status, entryId:q.entry_id||'', f:{ store:q.store_name, date:q.work_date, kind:q.kind, amount:q.amount, headcount:q.headcount==null?'':q.headcount, note:q.note||'', requesterName:q.requester_name||'' } });
      } else {
        const [g,im]=await Promise.all([reqFormRpc_('cost_transfer_request_get',{ p_id:id }),
          fetch(SSO_SUPA_URL+'/rest/v1/cost_transfer_items_v?select=name,unit_price',{ headers:{ apikey:SSO_SUPA_KEY, Authorization:'Bearer '+SSO_SUPA_KEY } }).then(r=>r.json()), loadGroupRun_()]);
        const q=Array.isArray(g)?g[0]:g;
        if(!q) throw new Error('申請が見つかりません');
        if(q.status!=='pending') throw new Error('承認待ちの申請だけ修正できます');
        S.modal=Object.assign({},S.modal,{ loading:false, status:q.status, itemMaster:(im||[]).map(i=>({name:i.name,unitPrice:Number(i.unit_price)||0})),
          f:{ date:q.transfer_date, from:q.from_store, to:q.to_store, note:q.note||'', requesterName:q.requester_name||'', rows:(q.items||[]).map(i=>({name:i.name,qty:i.qty})) } });
      }
    }catch(e){ toast('開けませんでした: '+(e&&e.message||e)); S.modal=null; }
    render();
  },
  reqEditField(k,v){ S.modal=Object.assign({},S.modal,{ f:Object.assign({},S.modal.f,{[k]:v}) }); },
  reqEditRow(i,k,v){ const rows=((S.modal.f.rows&&S.modal.f.rows.length)?S.modal.f.rows:[{name:'',qty:''}]).map((r,idx)=>idx===i?Object.assign({},r,{[k]:v}):r); S.modal=Object.assign({},S.modal,{ f:Object.assign({},S.modal.f,{rows}) }); },
  reqEditRowAdd(){ const rows=((S.modal.f.rows&&S.modal.f.rows.length)?S.modal.f.rows:[{name:'',qty:''}]).concat([{name:'',qty:''}]); S.modal=Object.assign({},S.modal,{ f:Object.assign({},S.modal.f,{rows}) }); render(); },
  reqEditRowDel(i){ let rows=((S.modal.f.rows&&S.modal.f.rows.length)?S.modal.f.rows:[{name:'',qty:''}]).filter((_,idx)=>idx!==i); if(!rows.length) rows=[{name:'',qty:''}]; S.modal=Object.assign({},S.modal,{ f:Object.assign({},S.modal.f,{rows}) }); render(); },
  async reqEditSave(){
    const m=S.modal, f=m.f, msg=$('re-msg'); const fail=(t)=>{ if(msg) msg.textContent=t; };
    let reqId=null; const nm=String(f.requesterName||'').trim();
    if(nm){ const hit=(D.staffDir||[]).filter(u=>u.name===nm); if(hit.length===1) reqId=hit[0].id; else if(hit.length>1) return fail('同じ名前の人が複数います'); else if(Array.isArray(D.staffDir)&&D.staffDir.length) return fail('申請者が名簿にありません。候補から選ぶか、空欄にしてください'); }
    try{
      if(m.kind==='spot'){
        const amount=Number(f.amount); if(!f.store||!f.date) return fail('店舗と勤務日を入力してください'); if(!(amount>0)) return fail('金額を正しく入力してください');
        const hc=String(f.headcount==null?'':f.headcount).trim();
        if(msg){ msg.style.color='#8c8375'; msg.textContent='保存中…'; }
        if(m.status==='approved'&&m.entryId){
          if(!SPOT_SUPA_&&(!S.auth||!S.auth.token)) return fail('入力系は準備中です（数秒後にもう一度お試しください）');
          const d=await spotSave_({ id:m.entryId, store:f.store, date:f.date, kind:f.kind, amount, headcount:hc, memo:f.note||'' });
          if(!d.ok) return fail(d.error||'スポット人件費の記録の修正に失敗しました（申請は変更していません）');
        }
        await reqFormRpc_('spot_request_update',{ p_id:m.id, p_store:f.store, p_date:f.date, p_kind:f.kind, p_amount:amount, p_headcount:hc===''?null:Math.round(Number(hc)), p_note:f.note||'', p_requester_id:reqId });
        if(m.status==='approved') spotAfterSave_();
      } else {
        const list=(f.rows||[]).filter(r=>r.name&&Number(r.qty)>0).map(r=>({ name:r.name, qty:Number(r.qty) }));
        if(!f.date||!f.from||!f.to) return fail('移動日と店舗を入力してください'); if(f.from===f.to) return fail('移動元と移動先は別の店舗にしてください'); if(!list.length) return fail('商品と数量を1つ以上入力してください');
        if(msg){ msg.style.color='#8c8375'; msg.textContent='保存中…'; }
        await reqFormRpc_('cost_transfer_request_update',{ p_id:m.id, p_date:f.date, p_from:f.from, p_to:f.to, p_items:list, p_note:f.note||'', p_requester_id:reqId });
      }
      toast('修正しました'); S.modal=null; render(); await loadRequestLog_(true);
    }catch(e){ fail('保存できませんでした: '+(e&&e.message||e)); }
  },
  async reqDelete(kind,id){
    try{
      let status='', entryId='', label='';
      if(kind==='spot'){ const g=await reqFormRpc_('spot_request_get',{ p_id:id }); const q=Array.isArray(g)?g[0]:g; if(!q){ toast('申請が見つかりません'); return; } status=q.status; entryId=q.entry_id||''; label=q.store_name+'／'+q.work_date+'／'+q.kind+'／'+yen(q.amount); }
      else { const g=await reqFormRpc_('cost_transfer_request_get',{ p_id:id }); const q=Array.isArray(g)?g[0]:g; if(!q){ toast('申請が見つかりません'); return; } status=q.status; label=q.from_store+'→'+q.to_store+'（'+q.transfer_date+'）'+yen(q.total); }
      let note='';
      if(kind==='spot'&&status==='approved') note=entryId?'\n\n承認済みのため、スポット人件費に記録した行も一緒に削除します（日別の人件費率・月次PLから外れます）。':'\n\n承認済みですが、記録した行との紐づけが残っていないため、スポット人件費の行は自動では消えません。必要なら「スポット人件費」画面から別に削除してください。';
      if(!confirm('次の申請を削除します。\n'+label+'（状態: '+(REQLOG_STATUS_[status]||status)+'）'+note+'\n\nよろしいですか？（削除の記録は履歴に残ります）')) return;
      if(kind==='spot'&&status==='approved'&&entryId){
        if(!SPOT_SUPA_&&(!S.auth||!S.auth.token)){ toast('入力系は準備中です（数秒後にもう一度お試しください）'); return; }
        const d=await spotDelete_(entryId);
        if(!d.ok&&!/見つかりません/.test(d.error||'')){ toast(d.error||'スポット人件費の行を削除できませんでした（申請は削除していません）'); return; }
        spotAfterSave_();
      }
      await reqFormRpc_(kind==='spot'?'spot_request_delete':'cost_transfer_request_delete',{ p_id:id });
      toast('削除しました'); await loadRequestLog_(true);
    }catch(e){ toast('削除できませんでした: '+(e&&e.message||e)); }
  },
  // 申請履歴から仕入れ移動の申請を承認/却下（承認＝PLへ反映。「🔀仕入れ移動」の承認と同じ処理）
  async reqCtDecide(id, decision){
    if(!id) return;
    if(!S.auth||!S.auth.token){ toast('入力系は準備中です（数秒後にもう一度お試しください）'); return; }
    try{
      if(decision==='reject'){
        const reason=prompt('却下理由（任意・現場への共有メモとして記録されます）'); if(reason===null) return;
        toast('処理中…'); const d=await ctApi_('costTransferReject',{id, reason:reason||''});
        if(!d.ok){ toast(d.error||'却下に失敗しました'); return; }
        toast('却下しました'); await loadRequestLog_(true); return;
      }
      if(!confirm(ctUi_(id).ask)) return;
      toast('承認中…'); const d=await ctApi_('costTransferApprove',{id});
      if(!d.ok){ toast(d.error||'承認に失敗しました'); return; }
      if(d.stage==='first'){ toast(CT_FIRST_DONE_); await loadRequestLog_(true); return; }
      toast('承認しました（PLへ反映）'); await loadRequestLog_(true);
      ctAfterChange_();
    }catch(e){ toast('処理できませんでした: '+(e&&e.message||e)); }
  },
  reqFormsReload(){ loadRequestForms_(); },
  reqFormsQuery(v){ if(D.reqFormsQ===v) return; const el=document.getElementById('rf-q'); const pos=el?el.selectionStart:null; D.reqFormsQ=v; render(); const e2=document.getElementById('rf-q'); if(e2){ e2.focus(); try{ e2.setSelectionRange(pos==null?v.length:pos,pos==null?v.length:pos); }catch(e){} } },
  reqFormsCat(c){ D.reqFormsCat=c||''; render(); },
  reqFormCopy(key){
    const el=$('rf-'+key); if(!el) return; el.select();
    try{ navigator.clipboard.writeText(el.value).then(()=>toast('URLをコピーしました')).catch(()=>{ document.execCommand('copy'); toast('URLをコピーしました'); }); }catch(e){ try{ document.execCommand('copy'); toast('URLをコピーしました'); }catch(e2){ toast('コピーできませんでした。URLを選択して⌘Cで貼り付けてください'); } }
  },
  async reqFormRotate(key){
    const f=REQFORMS_.find(x=>x.key===key); if(!f) return;
    if(!confirm('「'+f.name+'」のURLを作り直します。\n古いURLは今すぐ使えなくなります（現場に配り直しが必要です）。\nよろしいですか？')) return;
    try{
      await (f.rotate?reqFormRpc_(f.rotate):reqFormRpc_('request_form_link_rotate',{ p_kind:f.kind }));
      toast('URLを作り直しました'); await loadRequestForms_();
    }catch(e){ toast('作り直せませんでした: '+(e&&e.message||e)); }
  },
  // スポット人件費の申請を承認/却下（承認＝GASでスプレッドシートへ記録→Supabaseで承認済みに）
  // 勤怠の追加・修正申請の承認/却下（2026-11-08）。EF attendance-request op=decide（ログインユーザー＝マスターのみ。RPC が判定）。
  // 承認するとハブの勤怠実績に反映＋Slack のメッセージ更新＋スマレジへの書き戻し（Slack のボタンと同じ流れ）
  async kintaiReqDecide(id, decision){
    if(!id) return;
    try{
      const jwt=await portalAccessToken().catch(()=>null);
      if(!jwt){ toast('統合アカウントでログインしてください（ポータルのログインが必要です）'); return; }
      const row=((D.reqLog&&D.reqLog.rows)||[]).find(r=>r.kind==='attendance'&&String(r.ref_id)===String(id))||{};
      const isAlert=/^alert:/.test(String(id)); const rawId=String(id).replace(/^alert:/,'');   // 2026-11-08(2) アラート由来（× 修正 / 🗑 打刻削除）
      const isDel=/打刻削除/.test(String(row.summary||''));
      let note='';
      if(decision==='reject'){ const r=prompt('却下の理由（任意・Slack の承認依頼メッセージに残ります）\n'+(row.summary||''),''); if(r===null) return; note=String(r||'').trim(); }
      else if(!confirm((row.summary||'この勤怠申請')+'\n\n'+(isDel?'承認して、管理システムの勤怠実績を削除し、スマレジ・タイムカードの勤務実績も削除します。よろしいですか？':'承認して、管理システムの勤怠実績とスマレジ・タイムカードに反映します。よろしいですか？'))) return;
      toast(decision==='reject'?'却下中…':'承認中…');
      const res=await fetch(SSO_SUPA_URL+'/functions/v1/attendance-request',{ method:'POST', headers:{ 'Content-Type':'application/json', apikey:SSO_SUPA_KEY, Authorization:'Bearer '+jwt }, body:JSON.stringify({ op:'decide', ...(isAlert?{ alert_id:rawId }:{ request_id:rawId }), approve:decision!=='reject', note }) });
      const d=await res.json().catch(()=>null);
      if(!res.ok||!d||!d.ok) throw new Error((d&&d.error)||('HTTP '+res.status));
      toast(decision==='reject'?'却下しました':'承認しました（スマレジへの反映結果は Slack の承認依頼メッセージに出ます）');
      await loadRequestLog_(true);
    }catch(e){ toast('処理できませんでした: '+(e&&e.message||e)); }
  },
  async spotReqDecide(id, decision){
    if(!id) return;
    try{
      if(decision==='rejected'){
        const reason=prompt('却下の理由（任意・申請した人には表示されません）','');
        if(reason===null) return;
        await reqFormRpc_('spot_request_decide',{ p_id:id, p_decision:'rejected', p_reason:reason||'' });
        toast('却下しました'); await loadRequestLog_(true); return;
      }
      if(!SPOT_SUPA_&&(!S.auth||!S.auth.token)){ toast('入力系は準備中です（数秒後にもう一度お試しください）'); return; }
      const g=await reqFormRpc_('spot_request_get',{ p_id:id }); const q=Array.isArray(g)?g[0]:g;
      if(!q){ toast('申請が見つかりません'); return; }
      if(q.status!=='pending'){ toast('既に処理済みです'); await loadRequestLog_(true); return; }
      if(!confirm(q.store_name+'／'+q.work_date+'／'+q.kind+'／'+yen(q.amount)+(q.headcount!=null?'／'+q.headcount+'人':'')+'\n申請者: '+(q.requester_name||'')+'\n\nこの内容で承認し、スポット人件費に記録します。よろしいですか？')) return;
      toast('承認中…');
      const d=await spotSave_({ id:'', store:q.store_name, date:q.work_date, kind:q.kind, amount:q.amount, headcount:q.headcount==null?'':q.headcount, memo:q.note||'' });
      if(!d.ok){ toast(d.error||'記録に失敗しました（承認はしていません）'); return; }
      try{ await reqFormRpc_('spot_request_decide',{ p_id:id, p_decision:'approved', p_reason:'', p_entry_id:String(d.id||'') }); }
      catch(e){ toast('記録は済みましたが、承認済みへの更新に失敗しました。履歴を更新して確認してください（二重承認に注意）: '+(e&&e.message||e)); return; }
      toast('承認しました（スポット人件費に記録）');
      spotAfterSave_();
      await loadRequestLog_(true);
    }catch(e){ toast('処理できませんでした: '+(e&&e.message||e)); }
  },
  period(p){ S.period=p; S.pWeekIdx=null; render(); ensureMediaMonths_(); },
  store(n){ S.store=n; render(); },
  set(k,v){ S[k]=v; render(); if(k==='aRange'||k==='aSeg'||k==='cStart'||k==='cEnd'||k==='pYear'||k==='pDay') ensureMediaMonths_(); },
  // データソース切替（2026-08-22追加。既定はシート＝false。daily/PL/depositの3つに効く）
  setDailySource(src){
    const bq=(src==='bq');
    S.useBqDaily=bq;
    try{ localStorage.setItem(LS.dailyBq, bq?'1':'0'); }catch(e){}
    if(bq){ fetchDailyBQ(); fetchPlBQ(); fetchDepositBQ(); } else fetchData(true, { only:['daily','PL','deposit'] });
    render();
  },
  // 2026-09-11一時診断: 推移分析「年初来でも3ヶ月分ぐらいしか出ない」の原因切り分け用。
  // dailyシートに実際どこまで過去の日付が入っているかを件数・最古/最新日付だけで確認する（管理者限定）。
  async diagDailyRange(){
    if(!S.auth||!S.auth.token) return;
    toast('確認中…');
    try{
      const d=await api({ action:'diagDailyRange', token:S.auth.token });
      if(!d.ok){ alert('確認エラー: '+(d.error||'不明なエラー')); return; }
      alert(`シート「${d.sheetName}」\n全${d.totalRows}行中${d.validDateRows}行に日付あり\n最古の日付: ${d.minDate||'—'}\n最新の日付: ${d.maxDate||'—'}`);
    }catch(e){ toast('確認エラー: '+(e&&e.message||e)); }
  },
  setWeek(i){ S.pWeekIdx=i; render(); },
  aiRun(){ const el=$('ai-q'); S.aiQ=el?el.value:S.aiQ; S.aiResult=answerQuery(S.aiQ); render(); },
  aiFill(q){ S.aiQ=q; S.aiResult=answerQuery(q); render(); },
  depNav(d){
    if(d===0){ S.depMonth=''; render(); return; }
    const m0=depMonthDate(); const n=new Date(m0.getFullYear(),m0.getMonth()+d,1);
    S.depMonth=n.getFullYear()+'-'+String(n.getMonth()+1).padStart(2,'0'); render();
  },
  dowNav(d){
    if(d===0){ S.aDowMonth=''; render(); return; }
    const m0=anaDowMonth(); const n=new Date(m0.getFullYear(),m0.getMonth()+d,1);
    S.aDowMonth=n.getFullYear()+'-'+String(n.getMonth()+1).padStart(2,'0'); render();
  },
  setYm(key,which,val){  // 年/月プルダウンの変更を状態キーに反映
    const ref=D.refDate||new Date();
    const cur=S[key]?String(S[key]).split('-'):null;
    let y=cur?+cur[0]:ref.getFullYear(), m=cur?+cur[1]:ref.getMonth()+1;
    if(which==='y') y=+val; else m=+val;
    S[key]=y+'-'+String(m).padStart(2,'0');
    if(key==='revMonth') S.revWeekIdx=null;
    render();
    if(key==='pMonth') ensureMediaMonths_();
  },
  ymToday(key){ S[key]=''; if(key==='revMonth') S.revWeekIdx=null; render(); },
  setYmd(key,which,val,baseISO){  // 年/月/日プルダウン（期間指定）の変更を反映
    const b=String(S[key]||baseISO||'').split('-');
    const ref=D.refDate||new Date();
    let y=+b[0]||ref.getFullYear(), m=+b[1]||(ref.getMonth()+1), d=+b[2]||ref.getDate();
    if(which==='y')y=+val; else if(which==='m')m=+val; else d=+val;
    const dim=new Date(y,m,0).getDate(); if(d>dim)d=dim;   // 月末を超える日はクランプ
    S[key]=y+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0'); render();
  },
  thisMonth(){  // ダッシュボードの期間を「今月（今週/今日）」に一発で戻す
    const ref=D.refDate||new Date();
    S.pMonth=ref.getFullYear()+'-'+String(ref.getMonth()+1).padStart(2,'0');
    S.pDay=S.pMonth+'-'+String(ref.getDate()).padStart(2,'0');
    S.pYear=String(ref.getFullYear());
    S.pWeekIdx=null; render();
  },
  adNav(d){
    const ref=D.refDate||new Date();
    const m0=S.adMonth?new Date(+S.adMonth.split('-')[0],+S.adMonth.split('-')[1]-1,1):new Date(ref.getFullYear(),ref.getMonth(),1);
    const n=new Date(m0.getFullYear(),m0.getMonth()+d,1);
    S.adMonth=n.getFullYear()+'-'+String(n.getMonth()+1).padStart(2,'0'); render();
  },
  plNav(d){
    if(d===0){ S.plMonth=''; render(); return; }
    const ref=D.refDate||new Date();
    const m0=S.plMonth?new Date(+S.plMonth.split('-')[0],+S.plMonth.split('-')[1]-1,1):new Date(ref.getFullYear(),ref.getMonth(),1);
    const n=new Date(m0.getFullYear(),m0.getMonth()+d,1);
    S.plMonth=n.getFullYear()+'-'+String(n.getMonth()+1).padStart(2,'0'); render();
  },
  revNav(d){
    if(d===0){ S.revMonth=''; S.revWeekIdx=null; render(); return; }
    const ref=D.refDate||new Date();
    const m0=S.revMonth?new Date(+S.revMonth.split('-')[0],+S.revMonth.split('-')[1]-1,1):new Date(ref.getFullYear(),ref.getMonth(),1);
    const n=new Date(m0.getFullYear(),m0.getMonth()+d,1);
    S.revMonth=n.getFullYear()+'-'+String(n.getMonth()+1).padStart(2,'0'); render();
  },
  setRevWeek(i){ S.revWeekIdx=i; render(); },
  report(kind,date,stores,group){
    // stores: カンマ区切り文字列 or 配列（配信グループごとの店舗絞り込み）
    const list=Array.isArray(stores)?stores:(stores?String(stores).split(',').map(s2=>s2.trim()).filter(Boolean):null);
    S.reportMode={kind:kind||'daily',date:date||'',stores:list,group:group||''}; render();
  },
  reportExit(){ S.reportMode=null; render(); },
  /* ---- 目標・イベント入力 ---- */
  openTargetInput(){
    const m0=tgtMonthDate();
    const month=m0.getFullYear()+'-'+String(m0.getMonth()+1).padStart(2,'0');
    S.modal={type:'target', store:S.tStore||scopeStores()[0], month}; render();
  },
  tgtSwitch(){ const st=$('tg-store')?$('tg-store').value:''; const mo=$('tg-month')?$('tg-month').value:''; S.modal={type:'target', store:st, month:mo||S.modal.month}; render(); },
  tgtFill(){ const pct=Number($('tg-pct')&&$('tg-pct').value)||100;
    document.querySelectorAll('[id^="tg-d-"]').forEach(i=>{ const ly=Number(i.dataset.ly)||0; if(ly>0) i.value=Math.round(ly*pct/100/1000)*1000; }); this.tgtRecalc(); },
  tgtClear(){ document.querySelectorAll('[id^="tg-d-"]').forEach(i=>{ i.value=''; }); this.tgtRecalc(); },
  tgtRecalc(){ let t=0; document.querySelectorAll('[id^="tg-d-"]').forEach(i=>{ const v=Number(String(i.value).trim()); if(v>0) t+=v; });
    const el=$('tg-total'); if(!el) return; el.textContent=yen(t);
    const ly=Number(el.dataset.ly)||0, cmp=$('tg-total-cmp');
    if(cmp) cmp.textContent=ly>0?('／ 昨年同曜日合計 '+yen(ly)+'（'+(t>0?(t/ly*100).toFixed(0)+'%）':'—）')):''; },
  async saveTargetInput(){
    const msg=$('tg-msg');
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます（デモモードでは保存不可）'); return; }
    const store=$('tg-store').value, month=$('tg-month').value;
    if(!store||!/^\d{4}-\d{2}$/.test(month)){ msg.textContent='店舗と対象月を確認してください'; return; }
    const daily=[];
    document.querySelectorAll('[id^="tg-d-"]').forEach(i=>{ const d2=Number(i.id.replace('tg-d-','')); const v=String(i.value).trim(); daily.push([d2, v===''?'':Number(v)||0]); });
    const g=(id)=>{ const v=String($(id)&&$(id).value||'').trim(); return v===''?'':Number(v)||0; };
    msg.style.color='#8c8375'; msg.textContent='保存中…';
    try{
      const nz=(v)=>v===''?null:v;
      const d=await reqFormRpc_('target_save',{ p_store_name:store, p_month:month, p_daily:daily.map(a=>[a[0],a[1]===''?null:a[1]]),
        p_pa:nz(g('tg-pa')), p_emp:nz(g('tg-emp')), p_cost:nz(g('tg-cost')), p_dinii:nz(g('tg-dinii')), p_review:nz(g('tg-review')) });
      if(!d||d.ok===false){ msg.style.color='#b5502f'; msg.textContent=(d&&d.error)||'保存に失敗しました'; return; }
      S.modal=null; S.tMonth=month; render(); toast('目標を保存しました');
      fetchKdEntries_().then(()=>render()).catch(()=>{});   // 目標はSupabaseが正本（kdはRPCの直後から最新）
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  openTargetDay(store,date){ S.modal={type:'targetDay', store, date}; render(); },
  async saveTargetDay(){
    const msg=$('td-msg'); const m=S.modal;
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    const v=String($('td-goal')&&$('td-goal').value||'').trim();
    msg.style.color='#8c8375'; msg.textContent='保存中…';
    try{
      const d=await reqFormRpc_('target_day_set',{ p_store_name:m.store, p_date:m.date, p_goal:v===''?null:Number(v) });
      if(!d||d.ok===false){ msg.style.color='#b5502f'; msg.textContent=(d&&d.error)||'保存に失敗しました'; return; }
      S.modal=null; render(); toast(v===''?'この日の目標を削除しました':'目標を更新しました');
      fetchKdEntries_().then(()=>render()).catch(()=>{});
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  csvSection(prefix){ downloadCsvSection(prefix); },
  /* ---- 口座CSVインポート（入金管理） ---- */
  /* ---- 週報 ---- */
  wkSearch(v){
    S.wkFQ=v; render();
    const el=$('wa-q'); if(el){ el.focus(); el.setSelectionRange(el.value.length,el.value.length); }
  },
  wkNav(d){
    if(d===0){ S.wkWeek=''; render(); return; }
    const cur=wkCurrent(); const n=addD(cur,d*7);
    S.wkWeek=n.getFullYear()+'-'+String(n.getMonth()+1).padStart(2,'0')+'-'+String(n.getDate()).padStart(2,'0');
    render();
  },
  wkPick(v){ S.wkWeek=v; render(); },
  openWeekly(){
    const tpl=wkTemplateFor(wkMyPosition());
    if(!tpl.length){ toast('あなたの役職には週報フォーマットがありません'); return; }
    S.modal={type:'weekly'}; render();
  },
  async saveWeekly(){
    const msg=$('wk-msg');
    const s=wkCurrent();
    const tpl=wkTemplateFor(wkMyPosition());
    const answers=[]; 
    for(let i=0;i<tpl.length;i++){
      const el=$('wk-'+i); const v=el?el.value.trim():'';
      if(tpl[i].required&&!v){ msg.style.color='#b5502f'; msg.textContent='「'+tpl[i].label+'」は必須です'; return; }
      answers.push({ order:i+1, label:tpl[i].label, value:v });
    }
    const week=s.getFullYear()+'-'+String(s.getMonth()+1).padStart(2,'0')+'-'+String(s.getDate()).padStart(2,'0');
    const store=selStoreName()||scopeStores()[0]||'';
    if(!(S.auth&&S.auth.token)){ msg.style.color='#b5502f'; msg.textContent='API未接続のため保存できません（デモモード）'; return; }
    msg.style.color='#8c8375'; msg.textContent='保存中…';
    try{
      const d=await api({ action:'saveWeekly', token:S.auth.token, week, store, position:wkMyPosition(), answers:JSON.stringify(answers) });
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'保存に失敗しました'; return; }
      S.modal=null; toast('週報を保存しました'); fetchDataFast(); render();
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  async saveFeedback(reportId){
    const el=$('fb-'+reportId); const body=el?el.value.trim():'';
    if(!body){ toast('フィードバックを入力してください'); return; }
    if(!(S.auth&&S.auth.token)){ toast('API未接続のため保存できません（デモモード）'); return; }
    try{
      const d=await api({ action:'saveFeedback', token:S.auth.token, reportId, body });
      if(!d.ok){ toast(d.error||'保存に失敗しました'); return; }
      el.value=''; toast('フィードバックを送信しました'); fetchDataFast();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  /* ---- 招待リンク ---- */
  openInvite(){ if(!isAdminRole())return; S.modal={type:'invite',data:null}; render(); },
  async createInvite(){
    const msg=$('iv-msg');
    const role=$('iv-role').value, position=$('iv-pos').value.trim(), days=$('iv-days').value;
    const count=$('iv-count')?$('iv-count').value:1;
    const checked=[...$('iv-stores').querySelectorAll('input:checked')].map(i=>i.value);
    const stores=(role==='社長'||role==='本部')?'全店':(checked.includes('全店')?'全店':checked.join(', '));
    if(!stores){ msg.style.color='#b5502f'; msg.textContent='担当店舗を選択してください'; return; }
    if(!(S.auth&&S.auth.token)){ msg.style.color='#b5502f'; msg.textContent='API未接続のため発行できません（デモモード）'; return; }
    msg.style.color='#8c8375'; msg.textContent='発行中…';
    try{
      const d=await api({ action:'createInvite', token:S.auth.token, role, position, stores, days, count });
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'発行に失敗しました'; return; }
      const base=location.origin+location.pathname+'?invite=';
      const urls=(d.tokens&&d.tokens.length?d.tokens:[d.token]).map(t=>base+t);
      S.modal={type:'invite',data:{ urls, expires:d.expires, role, position, stores }};
      render();
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  copyInvite(){ const el=$('iv-url'); if(el){ el.select(); document.execCommand('copy'); toast('招待リンクをすべてコピーしました'); } },
  copyInviteOne(i){ const el=$('iv-url-'+i); if(el){ el.select(); el.setSelectionRange(0,99999); document.execCommand('copy'); toast('リンク #'+(i+1)+' をコピーしました'); } },
  async doRegister(){
    const msg=$('rg-msg');
    const id=$('rg-id').value.trim(), pw=$('rg-pw').value, pw2=$('rg-pw2').value, name=$('rg-name').value.trim();
    if(!id||!pw||!name){ msg.textContent='すべて入力してください'; return; }
    if(pw.length<8){ msg.textContent='パスワードは8文字以上にしてください'; return; }
    if(pw!==pw2){ msg.textContent='パスワードが一致しません'; return; }
    msg.style.color='#8c8375'; msg.textContent='登録中…';
    try{
      const d=await api({ action:'registerFromInvite', token:S.invite.token, id, pw, name });
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'登録に失敗しました'; return; }
      S.invite=null; S.inviteDone=true; render();
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  /* ---- 入金の備考（社長・本部のみ） ---- */
  openDepNote(store,date){
    if(!isAdminRole()){ toast('入金の備考は社長・本部のみ編集できます'); return; }
    S.modal={ type:'depNote', store, date, note:depNoteOf(store, (function(){ const p=date.split('-'); return dayMs(new Date(+p[0],+p[1]-1,+p[2])); })()) };
    render();
  },
  async saveDepNote(del){
    const msg=$('dn-msg'); const m=S.modal;
    const note=del?'':($('dn-note')?$('dn-note').value:'');
    if(!(S.auth&&S.auth.token)){
      // デモモード（API未接続）：ローカルだけ更新
      const p=m.date.split('-'); const t=dayMs(new Date(+p[0],+p[1]-1,+p[2]));
      if(note) D.depNote[depNoteKey(m.store,t)]=note; else delete D.depNote[depNoteKey(m.store,t)];
      S.modal=null; toast(note?'備考を保存しました（デモ）':'備考を削除しました（デモ）'); render(); return;
    }
    // 画面を先に更新して窓を閉じ、保存は裏で行う（GASの保存は数秒かかるため待たせない）。失敗したら元に戻して知らせる。
    const pp=m.date.split('-'); const tt=dayMs(new Date(+pp[0],+pp[1]-1,+pp[2])); const key=depNoteKey(m.store,tt);
    D.depNote=D.depNote||{}; const prevNote=D.depNote[key];
    if(note) D.depNote[key]=note; else delete D.depNote[key];
    S.modal=null; toast(note?'備考を保存しています…':'備考を削除しています…'); render();
    try{
      await reqFormRpc_('deposit_note_set',{ p_store_name:m.store, p_date:m.date, p_note:note });
      toast(note?'備考を保存しました':'備考を削除しました');
    }catch(e){
      if(prevNote===undefined) delete D.depNote[key]; else D.depNote[key]=prevNote;
      render(); toast('備考を保存できませんでした（元に戻しました）: '+(e&&e.message||e));
    }
  },
  /* ---- レジ金差異（社長・本部のみ） ---- */
  openDepVar(store,date){
    if(!isAdminRole()){ toast('レジ金差異は社長・本部のみ入れられます'); return; }
    S.modal={ type:'depVar', store, date }; render();
  },
  depVarPreview(){
    const m=S.modal; const bal=m&&depVarBal_(m); const el=$('dv-prev'); if(!el||bal==null) return;
    const v=$('dv-actual')&&$('dv-actual').value; if(v===''||v==null){ el.textContent=''; return; }
    const diff=Math.round(Number(v))-bal;
    el.textContent=diff===0?'画面の残高と同じです（差異は記録しません）':`差異 ${diff>0?'＋':'−'}${yen(Math.abs(diff))}（${diff>0?'過剰':'不足'}）として記録します`;
  },
  async saveDepVar(){
    const msg=$('dv-msg'); const m=S.modal; if(!m) return;
    const bal=depVarBal_(m); const raw=$('dv-actual')&&$('dv-actual').value;
    if(bal==null||raw===''||!(Number(raw)>=0)){ msg.textContent='実際の小銭残高を、0以上の数字で入れてください'; return; }
    const actual=Math.round(Number(raw)); const diff=actual-bal;
    if(diff===0){ msg.textContent='画面の残高と同じなので、差異は要りません'; return; }
    const note=(($('dv-note')&&$('dv-note').value)||'').trim()||('実際の小銭残高 '+yen(actual)+' に合わせた');
    msg.style.color='#8c8375'; msg.textContent='保存中…';
    try{
      await reqFormRpc_('deposit_variance_add',{ p_store_name:m.store, p_date:m.date, p_amount:diff, p_note:note });
      S.modal=null; toast('小銭残高 '+yen(actual)+' に合わせました'); D.depVarLoaded_=false; await fetchDepVar_(true); render();
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='保存できませんでした: '+String(e&&e.message||e); }
  },
  async delDepVar(id){
    try{ await reqFormRpc_('deposit_variance_delete',{ p_id:id }); toast('削除しました'); D.depVarLoaded_=false; await fetchDepVar_(true); if(S.modal&&S.modal.type==='depVar') render(); }
    catch(e){ toast('削除できませんでした: '+String(e&&e.message||e)); }
  },
  openDepositImport(){ if(!requireFeature('depositImport'))return; if(DEP_MANUAL_IMPORT_STOPPED){ toast(DEP_MANUAL_IMPORT_STOPPED_MSG); return; } DEP_IMPORT={rows:[],file:''}; S.modal={type:'depImport'}; render(); },
  async depFileChosen(inp){
    const msg=$('dp-msg'); msg.textContent='';
    const f=inp.files&&inp.files[0]; if(!f) return;
    try{
      const buf=await f.arrayBuffer();
      let text=new TextDecoder('utf-8',{fatal:false}).decode(buf);
      if(text.indexOf('�')>=0) text=new TextDecoder('shift-jis').decode(buf);  // 銀行CSVはShift_JISが多い
      const r=depParseCsv(text);
      if(r.error){ DEP_IMPORT={rows:[],file:''}; msg.textContent=r.error; this.depPreview(); return; }
      DEP_IMPORT={rows:r.rows, file:f.name};
      this.depPreview();
    }catch(e){ msg.textContent='ファイルを読み込めませんでした: '+e.message; }
  },
  // プレビュー描画（ATMフィルタを反映）。取込対象の件数・合計もここで表示
  depPreview(){
    const box=$('dp-preview'), runBtn=$('dp-run'); if(!box) return;
    const atmOnly=$('dp-atm')&&$('dp-atm').checked;
    const isAtm=(d2)=>String(d2||'').normalize('NFKC').toUpperCase().indexOf('ATM')>=0;
    const rows=DEP_IMPORT.rows.filter(r=>!atmOnly||isAtm(r.desc));
    if(!DEP_IMPORT.rows.length){ box.innerHTML='<div class="empty" style="padding:14px;font-size:12.5px">CSVファイルを選択してください</div>'; if(runBtn)runBtn.disabled=true; return; }
    if(!rows.length){ box.innerHTML='<div class="empty" style="padding:14px;font-size:12.5px">ATM入金の行がありません（チェックを外すと全入金行が対象になります）</div>'; if(runBtn)runBtn.disabled=true; return; }
    const toks=depTokenize(rows);
    const total=toks.reduce((s,r)=>s+r.amt,0);
    let h2=`<div style="font-size:12.5px;font-weight:700;color:#3d5163;margin-bottom:4px">取込対象 ${toks.length}件 ／ 合計 ${yen(total)} <span class="mut" style="font-weight:400">（${esc(DEP_IMPORT.file)}）</span></div>
      <div class="scroll-x" style="max-height:220px;overflow-y:auto;border:1px solid var(--line2);border-radius:8px">
      <table class="tbl"><thead><tr><th>日付</th><th>入金額</th><th>摘要</th><th>識別（取引時刻/残高）</th></tr></thead><tbody>`;
    toks.slice(0,300).forEach(r=>{ const dt=new Date(r.t);
      h2+=`<tr><td style="white-space:nowrap">${dt.getFullYear()}/${dt.getMonth()+1}/${dt.getDate()}</td><td style="text-align:right">${yen(r.amt)}</td><td style="font-size:11px">${esc(r.desc)}</td><td class="mut" style="font-size:11px">${esc(r.token)}</td></tr>`; });
    h2+=`</tbody></table></div>
      <div class="mut" style="font-size:11px;margin-top:3px">※「識別」は入金DBの取引時刻列に入る値。時刻が無いCSVは残高で同日同額を区別します（既存のCSV取込と同じ方式）。</div>`;
    if(rows.length>300) h2+=`<div class="mut" style="font-size:11px;margin-top:3px">※プレビューは300件まで表示（取込は全${rows.length}件）</div>`;
    box.innerHTML=h2; if(runBtn)runBtn.disabled=false;
  },
  async runDepositImport(){
    const msg=$('dp-msg');
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ取込できます（デモモードでは不可）'); return; }
    const store=$('dp-store')&&$('dp-store').value;
    if(!store){ msg.textContent='店舗を選択してください'; return; }
    const atmOnly=$('dp-atm')&&$('dp-atm').checked;
    const isAtm=(d2)=>String(d2||'').normalize('NFKC').toUpperCase().indexOf('ATM')>=0;
    const rows=depTokenize(DEP_IMPORT.rows.filter(r=>!atmOnly||isAtm(r.desc)));
    if(!rows.length){ msg.textContent='取込対象の行がありません'; return; }
    const payload=rows.map(r=>{ const dt=new Date(r.t);
      return [dt.getFullYear()+'-'+String(dt.getMonth()+1).padStart(2,'0')+'-'+String(dt.getDate()).padStart(2,'0'), r.amt, r.desc, r.token]; });
    const runBtn=$('dp-run'); if(runBtn)runBtn.disabled=true;
    msg.style.color='#8c8375'; msg.textContent='取込中…（'+rows.length+'件）';
    try{
      const d=await api({ action:'importDeposits', token:S.auth.token, store, rows:JSON.stringify(payload) });
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'取込に失敗しました'; if(runBtn)runBtn.disabled=false; return; }
      // ★取込は完了しているので、重い再取得を待たずに先に画面へ反映する。
      //   ここでrenderしないと、入金DBの再取得（実測10秒超）が終わるまでモーダルが
      //   「取込中…」のまま残り、固まったように見える（実際に問い合わせが発生）。
      S.modal=null; render();
      toast(`入金 ${d.added}件を取り込みました`+(d.dup>0?`（重複スキップ ${d.dup}件）`:''));
      fetchData(true,{ only:['deposit'], partial:true });   // 反映は裏で（完了時にfetchData内でrender）
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; if(runBtn)runBtn.disabled=false; }
  },
  /* ---- PL: 複数店舗選択 ---- */
  openPlStorePick(){ S.modal={type:'plStorePick'}; render(); },
  plStorePickAll(){
    const box=$('pl-store-pick');
    if(box) box.querySelectorAll('input').forEach(i=>{ i.checked=true; i.parentElement.classList.add('on'); });
  },
  applyPlStorePick(){
    const box=$('pl-store-pick');
    const checked=box?[...box.querySelectorAll('input:checked')].map(i=>i.value):[];
    if(!checked.length){ toast('1店舗以上選んでください'); return; }
    S.plStores=checked; S.modal=null; render();
  },
  clearPlStorePick(){ S.plStores=null; render(); },
  // 店舗別比較テーブルの行クリック→その1店舗のPLへ。複数選択中だった場合は解除する
  // （選んだ組み合わせを無視して1店舗だけ表示してしまうのを防ぐ）。
  plDrillStore(n){ S.plStores=null; S.store=n; render(); },
  /* ---- MF取込（2026-08-24追加） ---- */
  openMfImport(){
    if(!requireFeature('plInput'))return;
    const stores=scopeStores();
    const now=new Date();
    const fyStart=now.getMonth()>=3?now.getFullYear():now.getFullYear()-1;   // 4月始まり会計年度の既定推定
    S.modal={ type:'mfImport', store:selStoreName()||stores[0], fyStart, fileName:'', parsed:null, unmapped:{}, subApprove:{}, rowChoice:{}, ignoredMonth:null, chooseMonth:null, livePl:null, msg:'' };
    render();
    this.mfRefreshLivePl();
  },
  // MF取込の「今の店舗・年度が正しいか」の判断材料になるDB_PLを、BigQueryモードの影響を受けずに
  // 必ずスプレッドシートから直接取り直す。ダウンロード直前・アップロード比較の前提データなので、
  // 画面を開いた直後と、ユーザーが明示的に「最新のPLを再取得」した時だけ呼ぶ（毎回叩くと重いため）。
  async mfRefreshLivePl(){
    const m=S.modal; if(!m||m.type!=='mfImport') return;
    m.livePl=null; m.msg='PLデータを読み込み中…'; render();
    const r=await mfFetchLivePl();
    if(S.modal!==m) return;   // 読み込み中にモーダルを閉じた/切り替えた場合は反映しない
    if(r.error){ m.msg=r.error; render(); return; }
    m.livePl=r.recs; m.msg=''; render();
  },
  mfSetField(field,val){ S.modal[field]=val; render(); },
  async mfFileChosen(inp){
    const m=S.modal; m.msg='';
    const f=inp.files&&inp.files[0]; if(!f) return;
    if(!m.livePl){ m.msg='PLデータの読み込み中です。少し待ってからもう一度ファイルを選び直してください'; render(); inp.value=''; return; }
    try{
      const buf=await f.arrayBuffer();
      let text=new TextDecoder('utf-8',{fatal:false}).decode(buf);
      if(text.indexOf('�')>=0) text=new TextDecoder('shift-jis').decode(buf);   // MF会計のCSVはShift_JIS(CP932)系
      const r=mfParseCsv(text);
      if(r.error){ m.parsed=null; m.msg=r.error; render(); return; }
      m.fileName=f.name; m.parsed=r; m.unmapped={}; m.subApprove={}; m.rowChoice={};
      // 初めて見る科目は賢い既定値で下書きしておく（そのまま確定も、編集も可能）。
      // 人件費・売上・仕入等は既に自動連携済みのため既定で「取り込まない」にする（設計書§3の二重計上ガード）。
      const dupDefault=['給料手当','雑給','法定福利費','通勤手当','飲食売上','仕入高','売上高'];
      r.accounts.forEach(acc=>{
        if(D.mfCategoryMap[acc.name+'\t']) return;
        m.unmapped[acc.name]={ item:acc.name, cat:mfGuessCat(acc.name), exclude:dupDefault.includes(acc.name) };
      });
      render();
    }catch(e){ m.msg='ファイルを読み込めませんでした: '+e.message; render(); }
  },
  mfSetUnmappedField(acc,field,val){ const m=S.modal; if(!m.unmapped[acc])return; m.unmapped[acc][field]=val; render(); },
  mfToggleSub(acc,sub,checked){ const m=S.modal; m.subApprove=m.subApprove||{}; m.subApprove[acc+'\t'+sub]=checked; render(); },
  // 1件ずつのチェックが分かりにくい/効かないという指摘（2026-08-24）を受けて追加した一括版。
  // 個別トグル(mfToggleSub)と同じ状態(m.subApprove)を、その勘定科目の未認識補助科目ぶんまとめて更新する。
  mfPromoteAllSubs(acc,on){
    const m=S.modal; const p=mfBuildPreview(m); m.subApprove=m.subApprove||{};
    (p.ignoredSubsByAccount[acc]||[]).forEach(s=>{ m.subApprove[acc+'\t'+s.name]=on; });
    render();
  },
  mfSetRowChoice(key,val){ const m=S.modal; m.rowChoice=m.rowChoice||{}; m.rowChoice[key]=val; render(); },
  mfBulkChoice(val){ const m=S.modal; const p=mfBuildPreview(m); m.rowChoice=m.rowChoice||{};
    const target=m.chooseMonth?p.choose.filter(r=>r.ym===m.chooseMonth):p.choose;
    target.forEach(r=>{ m.rowChoice[r.key]=val; }); render(); },
  mfExportCsv(){ mfExportCsv(); },
  async mfConfirm(){
    const m=S.modal;
    if(!S.auth||!S.auth.token){ m.msg=noGasMsg_('スプレッドシート接続時のみ取込できます（デモモードでは不可）'); render(); return; }
    const p=mfBuildPreview(m);
    if(p.unmapped.length){ m.msg='未解決の科目があります'; render(); return; }
    const entries=[];
    p.register.forEach(r=>entries.push([r.ym,r.item,r.cat,r.amount,r.sub]));
    p.choose.forEach(r=>{ if(((m.rowChoice&&m.rowChoice[r.key])||'overwrite')!=='keep') entries.push([r.ym,r.item,r.cat,r.amount,r.sub]); });
    if(!entries.length){ m.msg='確定する行がありません（すべて除外・取込済み・残すが選択されています）'; render(); return; }
    const newMappings=p.reviewAccounts.map(acc=>{ const d=m.unmapped[acc]; return [acc,'',d.item,'',d.cat,d.exclude]; });
    const newSubItems=[];
    Object.keys(m.subApprove||{}).forEach(k=>{
      if(!m.subApprove[k]) return;
      const idx=k.indexOf('\t'); const acc=k.slice(0,idx), sub=k.slice(idx+1);
      const known=D.mfCategoryMap[acc+'\t']; const draft=m.unmapped[acc];
      const item=(known&&known.item)||(draft&&draft.item)||acc;
      newSubItems.push([item,sub]);
    });
    m.msg='取込中…'; render();
    if(PL_ENTRIES_INPUT_){
      try{
        const tag='[MF取込 '+new Date(Date.now()+9*3600000).toISOString().slice(0,10)+']';
        const r=await plEntriesReplaceKeys_(m.store==='__common__'?'':m.store, entries, tag);
        S.modal=null; render(); toast(`MF取込が完了しました（${r.inserted}件）。PLへは数十秒で反映されます`);
        plAfterSave_();
      }catch(e){ m.msg='取込できませんでした: '+(e.message||e); render(); }
      return;
    }
    try{
      const d=await api({ action:'mfConfirmImport', token:S.auth.token, store:m.store,
        entries:JSON.stringify(entries), newMappings:JSON.stringify(newMappings), newSubItems:JSON.stringify(newSubItems) });
      if(!d.ok){ m.msg=d.error||'取込に失敗しました'; render(); return; }
      S.modal=null; render();
      toast(`MF取込が完了しました（${d.saved}件・${d.months}ヶ月ぶん）`+(d.plsys&&d.plsys.indexOf('失敗')>=0?'／'+d.plsys:''));
      fetchData(true,{ only:['pl','PL','科目対応','補助科目'], partial:true });
    }catch(e){ m.msg='通信エラー: '+e.message; render(); }
  },
  /* ---- PL経費入力 ---- */
  openPlGrid(){
    const n=new Date(Date.now()+9*3600000); const ym=n.getUTCFullYear()+'-'+String(n.getUTCMonth()+1).padStart(2,'0');
    S.modal={ type:'plGrid', from:ym, to:ym, store:'all', rows:[], loading:false, msg:'', err:false, errs:{}, replace:false, paste:false };
    render(); App.plgLoad();
  },
  async plgLoad(){
    const m=S.modal; if(!m||m.type!=='plGrid') return; m.loading=true; m.msg='読み込み中…'; m.err=false; m.errs={}; render();
    try{
      const body={ p_from:m.from, p_to:m.to, p_store:null, p_include_deleted:false };
      if(m.store!=='all'&&m.store!=='__common__'){ const id=storeIdByName_(m.store); if(id) body.p_store=id; }
      const d=await plRpc_('pl_entries_export', body);
      if(!d||d.ok===false) throw new Error((d&&d.error)||'取得に失敗しました');
      let rows=(d.rows||[]).map(x=>({ id:x.id, ym:x.year_month, store:x.store_name||'', item:x.item, cat:x.category, amount:x.amount, sub:x.sub_item||'', memo:x.memo||'', source:x.source||'', source_key:x.source_key||'' }));
      if(m.store==='__common__') rows=rows.filter(r=>!r.store);
      rows.forEach(r=>{ r._o={ ym:r.ym, store:r.store, item:r.item, cat:r.cat, amount:r.amount, sub:r.sub, memo:r.memo }; });
      m.rows=rows; m.msg=rows.length+' 行を読み込みました'; m.err=false;
    }catch(e){ m.rows=[]; m.msg='読み込めませんでした: '+(e.message||e)+'\n（移行前は空です／統合アカウントでのログインが必要です）'; m.err=true; }
    m.loading=false; render();
  },
  plgSet(i,f,v){ const r=S.modal.rows[i]; if(!r) return; r[f]=v; r._dirty=true; },
  plgAdd(){ const m=S.modal; m.rows.unshift({ ym:m.from, store:(m.store==='all'||m.store==='__common__')?'':m.store, item:'', cat:'O', amount:'', sub:'', memo:'', source:'', _dirty:true }); m.errs={}; const b=$('plg-body'); if(b) b.innerHTML=plgBodyHtml_(); },
  plgDel(i){ const r=S.modal.rows[i]; if(!r) return; if(!r.id&&!r._del){ S.modal.rows.splice(i,1); } else r._del=!r._del; S.modal.errs={}; const b=$('plg-body'); if(b) b.innerHTML=plgBodyHtml_(); },
  plgPasteToggle(){ S.modal.paste=!S.modal.paste; const d=$('plg-paste'); if(d) d.style.display=S.modal.paste?'block':'none'; },
  plgPasteApply(){
    const ta=$('plg-paste-ta'); const t=ta?ta.value:''; const m=S.modal; let n=0;
    t.split(/\r?\n/).forEach(line=>{
      if(!line.trim()) return; const c=line.split('\t'); if(/^年月/.test(String(c[0]).trim())) return;
      m.rows.unshift({ ym:String(c[0]||'').trim(), store:String(c[1]||'').trim(), item:String(c[2]||'').trim(), cat:String(c[3]||'O').trim().toUpperCase()||'O', amount:String(c[4]||'').trim(), memo:String(c[5]||'').trim(), sub:String(c[6]||'').trim(), source:'', _dirty:true }); n++; });
    if(ta) ta.value=''; m.errs={}; m.msg=n+' 行を表の先頭に追加しました。内容を確認して「検証だけ」→「保存」を押してください'; m.err=false;
    const b=$('plg-body'); if(b) b.innerHTML=plgBodyHtml_(); const g=$('plg-msg'); if(g){ g.textContent=m.msg; g.style.color='#4a7a6a'; }
  },
  async plgCopy(){
    const rows=(S.modal.rows||[]).filter(r=>!r._del);
    const txt=['年月','店舗名','勘定科目','区分','金額','メモ','補助科目'].join('\t')+'\n'+rows.map(r=>[r.ym,r.store,r.item,r.cat,r.amount,r.memo,r.sub].join('\t')).join('\n');
    try{ await navigator.clipboard.writeText(txt); toast('表をコピーしました（スプレッドシートに貼り付けできます）'); }catch(e){ const ta=$('plg-paste-ta'); S.modal.paste=true; const d=$('plg-paste'); if(d) d.style.display='block'; if(ta){ ta.value=txt; ta.select(); } toast('コピーできなかったので、下の欄に出しました（全選択してコピーしてください）'); }
  },
  async plgSave(dry){
    const m=S.modal; const pl=plgPayload_(); m.errs={};
    const msg=(t,err)=>{ m.msg=t; m.err=!!err; const g=$('plg-msg'); if(g){ g.textContent=t; g.style.color=err?'#b5502f':'#4a7a6a'; } };
    if(!pl.rows.length&&!pl.dels.length){ msg('保存する変更がありません',false); return; }
    msg(dry?'検証中…':'保存中…',false);
    try{
      let res={ ok:true, inserted:0, updated:0, deleted:0 };
      if(pl.rows.length){
        res=await plRpc_('pl_entries_bulk_upsert',{ p_rows:pl.rows, p_mode:m.replace?'replace_month_store':'upsert', p_dry_run:!!dry, p_actor:null, p_scope:[] });
        if(!res||res.ok===false){ (res.errors||[]).forEach(e=>{ const ri=pl.idx[e.index]; if(ri!=null) m.errs[ri]=e.reason; }); const b=$('plg-body'); if(b) b.innerHTML=plgBodyHtml_(); msg('修正が必要な行が '+((res&&res.error_count)||0)+' 件あります（赤い行）。何も保存していません。',true); return; }
      }
      if(dry){ msg('検証OK（'+pl.rows.length+' 行）。保存すると書き込まれます'+(pl.dels.length?'／削除 '+pl.dels.length+' 行':''),false); return; }
      if(pl.dels.length) await plRpc_('pl_entries_delete',{ p_ids:pl.dels, p_actor:null });
      msg('保存しました（追加 '+(res.inserted||0)+'／更新 '+(res.updated||0)+'／削除 '+((res.deleted||0)+pl.dels.length)+'）。PLへは数十秒で反映されます',false);
      toast('PLを保存しました');
      // 画面の明細は再集計（数十秒）を待たず、保存した内容を先に反映する。再集計後の取り直しで正しい値に置き換わる
      plApplyLocal_(); plAfterSave_();
      await App.plgLoad();
    }catch(e){ msg('保存できませんでした: '+(e.message||e),true); }
  },
  openPlInput(){
    if(!requireFeature('plInput'))return;
    const m0=plMonthDate();
    const ym=m0.getFullYear()+'-'+String(m0.getMonth()+1).padStart(2,'0');
    S.modal={type:'plInput', ym, store:(selStoreName()===HQ_LABEL_?'N-Style 本社':selStoreName())||(S.plStores&&S.plStores[0])||scopeStores()[0]}; render();
  },
  plSwitch(){ const ym=$('pli-ym')&&$('pli-ym').value, st=$('pli-store')&&$('pli-store').value;
    S.modal={type:'plInput', ym:ym||S.modal.ym, store:st||S.modal.store}; render(); },
  // PL表の補助科目の開閉（2026-08-23追加）。subKeyは「区分|勘定科目」。集計値には一切影響しない表示上の操作。
  togglePlSub(subKey){
    S.plExpandAll=false;
    const s=new Set(S.plExpandedItems||[]);
    if(s.has(subKey)) s.delete(subKey); else s.add(subKey);
    S.plExpandedItems=[...s]; render();
  },
  plExpandAllSub(){ S.plExpandAll=true; S.plExpandedItems=[]; render(); },
  plCollapseAllSub(){ S.plExpandAll=false; S.plExpandedItems=[]; render(); },
  // 店舗ごとのPLパネルの開閉（2026-09-23追加）。集計には一切影響しない表示上の操作。
  togglePlStorePanel(nm){
    const s=new Set(S.plStorePanelsCollapsed||[]);
    if(s.has(nm)) s.delete(nm); else s.add(nm);
    S.plStorePanelsCollapsed=[...s]; render();
  },
  plStorePanelsAll(open){ S.plStorePanelsCollapsed=open?[]:(S.plStores||[]).slice(); render(); },
  // PL表の科目行の「編集」→ その科目が入っている店舗（or 全社共通）の月次編集モーダルを開く
  openPlItemEdit(item){
    const m0=plMonthDate();
    const ym=m0.getFullYear()+'-'+String(m0.getMonth()+1).padStart(2,'0');
    const t0=dayMs(new Date(m0.getFullYear(),m0.getMonth(),1));
    const selN=selStoreName(); const scope=new Set((selN?[selN]:scopeStores()).map(normStore));
    // この月×スコープ内でこの科目を持つ行を探し、その店舗のモーダルを開く（共通経費は__common__）
    const hit=D.pl.find(r=>r.t===t0&&r.item===item&&(!String(r.store).trim()||scope.has(normStore(r.store))));
    let store=selN||scopeStores()[0];
    if(hit) store=String(hit.store).trim()?hit.store:'__common__';
    if(store==='__common__'&&!(S.auth&&(S.auth.account.role==='社長'||S.auth.account.role==='本部'))) store=selN||scopeStores()[0];
    // 2026-12-13: 経費の正本はSupabase。旧「経費を入力」(plInput)の保存先はスプレッドシート＋PL管理システムで、画面のPL(kd)には反映されないため、
    //   管理者は「表」入力（Supabaseへ直接保存）を、その月×店舗で開く。
    if(PL_ENTRIES_INPUT_&&isAdminRole()){
      S.modal={ type:'plGrid', from:ym, to:ym, store, rows:[], loading:false, msg:'', err:false, errs:{}, replace:false, paste:false };
      render(); App.plgLoad(); return;
    }
    // 管理者以外: 旧入力画面(スプレッドシートへ保存)は開かない（2026-12-13 スプレッドシート脱却）
    if(PL_ENTRIES_INPUT_){ toast('経費の編集は、社長・本部の「PL入力（表）」から行います'); return; }
    S.modal={type:'plInput', ym, store}; render();
  },
  // 期間一括計上：開始月〜終了月の各月に同じ科目の経費を計上（金額空欄＝期間内のその科目を削除）
  async savePlBulk(){
    const msg=$('plb-msg');
    if(PL_ENTRIES_INPUT_){ msg.style.color='#b5502f'; msg.textContent='期間一括の保存は停止しました（スプレッドシートへは保存しません）。「PL入力（表）」を使ってください'; return; }
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    const ym1=$('plb-ym1').value, ym2=$('plb-ym2').value, store=$('pli-store').value;
    const item=$('plb-item').value.trim(), cat=$('plb-cat').value, memo=$('plb-memo').value.trim();
    const sub=($('plb-sub')&&$('plb-sub').value||'').trim();
    const amtRaw=String($('plb-amt').value).trim();
    if(!ym1||!ym2){ msg.textContent='開始月と終了月を指定してください'; return; }
    if(!item){ msg.textContent='勘定科目を入力してください'; return; }
    msg.style.color='#8c8375'; msg.textContent='一括計上中…（PL管理システムにも反映しています）';
    if(PL_ENTRIES_INPUT_){
      try{
        const a=ym1.split('-').map(Number), b=ym2.split('-').map(Number); const n=(b[0]-a[0])*12+(b[1]-a[1])+1;
        if(n<1||n>36){ msg.style.color='#b5502f'; msg.textContent='期間は1〜36か月で指定してください'; return; }
        const list=[]; for(let i=0;i<n;i++){ const y=a[0]+Math.floor((a[1]-1+i)/12), mo=(a[1]-1+i)%12+1; list.push(y+'-'+String(mo).padStart(2,'0')); }
        const amt=Number(String(amtRaw).replace(/[,¥\s]/g,''))||0;
        const sName=(store==='__common__')?'':store;
        await plEntriesReplaceKeys_(sName, list.map(ym=>[ym,item,cat,amt,sub]), memo);
        S.modal=null; render(); toast(amtRaw===''?`「${item}」を${n}ヶ月分削除しました`:`「${item}」を${n}ヶ月分一括計上しました`);
        plAfterSave_();
      }catch(e){ msg.style.color='#b5502f'; msg.textContent='保存できませんでした: '+(e.message||e); }
      return;
    }
    try{
      const d=await api({ action:'savePlBulk', token:S.auth.token, ym1, ym2, store, item, cat, sub, amount:amtRaw, memo });
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'一括計上に失敗しました'; return; }
      S.modal=null; render();
      toast(amtRaw===''?`「${item}」を${d.months}ヶ月分削除しました`:`「${item}」を${d.months}ヶ月分一括計上しました`+(d.plsys?'／'+d.plsys:''));
      fetchData(true,{ only:['pl','PL'], partial:true });
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  plGuessCat(inp){
    const item=String(inp.value).trim();
    const tr=inp.closest('tr');
    const c=PL_ITEM_CAT[item]; if(c){ const sel=tr.querySelector('.pli-cat'); if(sel)sel.value=c; }
    // 勘定科目を変えたら、その行の補助科目プルダウンの候補もこの科目のものに差し替える（2026-08-23追加）
    const subInp=tr.querySelector('.pli-sub');
    if(subInp){ const dl=document.getElementById(subInp.getAttribute('list'));
      if(dl) dl.innerHTML=plSubOptions(item).map(s=>`<option value="${esc(s)}">`).join(''); }
  },
  plAddRow(){ const tb=$('pli-rows'); if(tb) tb.insertAdjacentHTML('beforeend', plRowHtml('','O','','','',tb.children.length)); },
  // 2026-09-10追加（ユーザー要望「経費の入力・修正で、金額を空欄にして保存する代わりに削除ボタンが
  // 欲しい」）: 画面上の行をその場で消すだけ。savePlInput()は保存を押した時点でDOM上に残っている
  // 行だけをentriesとして送るため、これだけで「保存を押すまでは確定しない削除」になる
  // （既存の「金額を空欄にして保存＝削除」と全く同じ仕組みの上に、行ごと消す操作を足しただけ）。
  // 最後の1行を消すと入力欄が無くなって分かりづらいので、その場合は新しい空行を1つ足しておく。
  plDeleteRow(btn){
    const tr=btn.closest('tr'); const tb=$('pli-rows');
    if(tr) tr.remove();
    if(tb && !tb.children.length) tb.insertAdjacentHTML('beforeend', plRowHtml('','O','','','',0));
  },
  async savePlInput(){
    const msg=$('pli-msg'); const m=S.modal;
    if(PL_ENTRIES_INPUT_){ msg.style.color='#b5502f'; msg.textContent='この画面の保存は停止しました（スプレッドシートへは保存しません）。「PL入力（表）」を使ってください'; return; }
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    const entries=[];
    document.querySelectorAll('#pli-rows tr').forEach(tr=>{
      const item=tr.querySelector('.pli-item').value.trim();
      const cat=tr.querySelector('.pli-cat').value;
      const amt=Number(tr.querySelector('.pli-amt').value)||0;
      const memo=tr.querySelector('.pli-memo').value.trim();
      const subEl=tr.querySelector('.pli-sub'); const sub=subEl?subEl.value.trim():'';
      if(item&&amt>0) entries.push([item,cat,amt,memo,sub]);
    });
    msg.style.color='#8c8375'; msg.textContent='保存中…（PL管理システムにも反映しています）';
    try{
      const d=await api({ action:'savePlEntries', token:S.auth.token, ym:$('pli-ym').value||m.ym, store:$('pli-store').value||m.store, entries:JSON.stringify(entries) });
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'保存に失敗しました'; return; }
      S.modal=null; render(); toast('経費を保存しました（'+d.saved+'件）'+(d.plsys?'／'+d.plsys:''));
      fetchData(true,{ only:['pl','PL'], partial:true });
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  /* ---- 店舗間の仕入れ移動（2026-09-23追加） ---- */
  async openCostTransfer(){
    if(!isAdminRole()) return;
    // 既に開いている（＝登録直後の再読み込み等）ときは入力中の値を保ったまま履歴だけ更新する
    const keep=(S.modal&&S.modal.type==='costTransfer')?S.modal:{};
    S.modal=Object.assign({}, keep, {type:'costTransfer', loading:true}); render();
    fetchStaffDir_().then(r=>{ if(r&&S.modal&&S.modal.type==='costTransfer'&&!S.modal.loading) render(); });   // 名簿は裏で取得（取れたら申請者欄が出る）
    try{
      await loadGroupRun_();
      const d=await ctApi_('costTransferList',{});
      if(!S.modal||S.modal.type!=='costTransfer') return; // 取得中にモーダルが閉じられていたら何もしない
      S.modal=Object.assign({}, S.modal, {rows:d.ok?d.rows:[], loading:false, err:d.ok?'':(d.error||'取得に失敗しました')});
    }catch(e){
      if(!S.modal||S.modal.type!=='costTransfer') return;
      S.modal=Object.assign({}, S.modal, {rows:[], loading:false, err:'通信エラー: '+(e&&e.message||e)});
    }
    render();
  },
  // フォーム欄の入力をS.modalへ逐一保存（裏の定期ポーリングでrender()が走っても消えないように）
  ctFieldChanged(field, value){
    let m=Object.assign({}, S.modal, {[field]:value});
    // 移動元＝移動先になる場合は、もう一方を別の店舗に明示的に切り替えて画面にも反映する
    // （再描画時に黙って別の店舗へ戻って見えるのを防ぐ）
    if(field==='fromStore'||field==='toStore'){
      const stores=ctStoreList_(scopeStores());
      const from=m.fromStore&&stores.includes(m.fromStore)?m.fromStore:stores[0];
      const to=m.toStore&&stores.includes(m.toStore)&&m.toStore!==from?m.toStore:(stores.find(x=>x!==from)||stores[0]);
      m.fromStore=from; m.toStore=to;
      const f=$('ct-from'), t=$('ct-to');
      if(f&&f.value!==from) f.value=from;
      if(t&&t.value!==to) t.value=to;
    }
    S.modal=m;
  },
  ctLineChanged(i,field,value){
    const lines=((S.modal.lines&&S.modal.lines.length)?S.modal.lines:[{item:'',amount:''}]).map((l,idx)=>idx===i?Object.assign({},l,{[field]:value}):l);
    S.modal=Object.assign({},S.modal,{lines});
  },
  ctLineAdd(){
    const lines=((S.modal.lines&&S.modal.lines.length)?S.modal.lines:[{item:'',amount:''}]).concat([{item:'',amount:''}]);
    S.modal=Object.assign({},S.modal,{lines}); render();
  },
  ctLineRemove(i){
    let lines=((S.modal.lines&&S.modal.lines.length)?S.modal.lines:[{item:'',amount:''}]).filter((_,idx)=>idx!==i);
    if(!lines.length) lines=[{item:'',amount:''}];
    S.modal=Object.assign({},S.modal,{lines}); render();
  },
  async saveCostTransfer(){
    const msg=$('ct-msg'); msg.style.color='#b5502f'; msg.textContent='';
    const date=$('ct-date').value, fromStore=$('ct-from').value, toStore=$('ct-to').value;
    const lines=((S.modal.lines&&S.modal.lines.length)?S.modal.lines:[{item:'',amount:''}])
      .map(l=>({item:String(l.item||'').trim(), amount:Number(l.amount)})).filter(l=>l.item||l.amount);
    if(!date){ msg.textContent='移動日を入力してください'; return; }
    if(fromStore===toStore){ msg.textContent='移動元と移動先は別の店舗にしてください'; return; }
    if(!lines.length){ msg.textContent='品名と金額を入力してください'; return; }
    for(const l of lines){
      if(!l.item){ msg.textContent='品名が空の行があります'; return; }
      if(!(l.amount>0)){ msg.textContent='「'+l.item+'」の金額を正しく入力してください'; return; }
    }
    // 申請者（任意）：名簿に1件だけ一致した名前なら記録する
    let requesterId='', requesterName=String(S.modal.requesterName||'').trim();
    if(requesterName&&Array.isArray(D.staffDir)){
      const hit=D.staffDir.filter(u=>u.name===requesterName);
      if(hit.length===1) requesterId=hit[0].id; else { msg.textContent=hit.length?'同じ名前の人が複数います':'申請者が名簿にありません。候補から選ぶか、空欄にしてください'; return; }
    }
    msg.style.color='#8c8375'; msg.textContent='登録中…';
    try{
      const total=lines.reduce((t,l)=>t+l.amount,0);
      const d=await ctApi_('costTransferAdd',{date, fromStore, toStore, items:JSON.stringify(lines), requesterName, requesterId});
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'登録に失敗しました'; return; }
      toast('登録しました（'+fromStore+'→'+toStore+'／'+lines.length+'品目 '+yen(total)+'）');
      logRequestEvent_({ kind:'cost_transfer_direct', requesterName, requesterId, store:fromStore, amount:total, action:'create', refId:(d.ids||[d.id]).join(','),
        summary:fromStore+'→'+toStore+'／'+lines.map(l=>l.item).join('・')+'（'+date+'）' });
      // 品名・金額だけクリアし、日付・店舗・申請者は残す（続けて同じ組み合わせで登録しやすいように）
      S.modal=Object.assign({}, S.modal, {date, fromStore, toStore, lines:[{item:'',amount:''}]});
      await ctAfterChange_();
      await App.openCostTransfer();
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  async cancelCostTransfer(id){
    if(!confirm('この移動を取り消しますか？（PLの該当2行を取り消します）')) return;
    toast('取り消し中…');
    try{
      const d=await ctApi_('costTransferCancel',{id});
      if(!d.ok){ toast(d.error||'取り消しに失敗しました'); return; }
      toast('取り消しました');
      { const r0=(S.modal&&S.modal.rows||[]).find(r=>r.id===id); logRequestEvent_({ kind:'cost_transfer_direct', store:r0?r0.fromStore:'', amount:r0?r0.amount:null, action:'delete', refId:id,
          summary:r0?(r0.fromStore+'→'+r0.toStore+'／'+r0.item+'（'+r0.date+'）の取り消し'):'仕入れ移動の取り消し' }); }
      await ctAfterChange_();
      await App.openCostTransfer();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  /* ---- 店舗間の仕入れ移動：現場向け公開フォーム（2026-10-02追加） ----
   * 日付・店舗の変更はselectのonchangeなので毎回render()して問題ない（ネイティブselectは
   * render()を挟んでもフォーカス落ちしない）。数量・メモのoninputは毎回render()すると入力中に
   * フォーカスが外れるため、costTransferModalのctFieldChangedと同じく状態だけ更新してrender()
   * は呼ばない。ただし合計金額は入力のたびに見えてほしいので、数量変更時だけDOMを直接書き換える
   * （ctfPatchTotals_）。 */
  // 2026-10-05: 選択のたびにrender()で画面全体を作り直すと、開いていた選択リストが閉じたり他の欄が
  // 巻き戻って見えてストレス、というユーザー報告に対応。状態だけ更新し、画面は必要な箇所だけ書き換える
  // （選んだ値は既に画面に出ているため再描画は不要）。移動元＝移動先になる場合だけ、もう一方を別の店舗に
  // 明示的に切り替えて画面にも反映する。
  ctfFieldChanged(field,value){
    let m=Object.assign({},S.transferForm,{[field]:value});
    if(field==='fromStore'||field==='toStore'){
      const eff=ctfEff_(m);
      m.fromStore=eff.from; m.toStore=eff.to;
      const f=$('ctf-from'), t=$('ctf-to');
      if(f&&f.value!==eff.from) f.value=eff.from;
      if(t&&t.value!==eff.to) t.value=eff.to;
    }
    S.transferForm=m;
  },
  ctfRowChanged(i,field,value){
    const rows=(S.transferForm.rows||[]).map((r,idx)=>idx===i?Object.assign({},r,{[field]:value}):r);
    S.transferForm=Object.assign({},S.transferForm,{rows});
    App.ctfPatchTotals_();
  },
  ctfPatchTotals_(){
    (S.transferForm.rows||[]).forEach((r,i)=>{ const el=$('ctf-sub-'+i); if(el) el.textContent=r.name?yen(ctfRowAmount_(r)):''; });
    const totalEl=$('ctf-total'); if(totalEl) totalEl.textContent=yen(ctfTotal_());
  },
  ctfAddRow(){ S.transferForm=Object.assign({},S.transferForm,{rows:(S.transferForm.rows||[]).concat([{name:'',qty:''}])}); render(); },
  ctfRemoveRow(i){
    let rows=(S.transferForm.rows||[]).filter((r,idx)=>idx!==i);
    if(!rows.length) rows=[{name:'',qty:''}];
    S.transferForm=Object.assign({},S.transferForm,{rows}); render();
  },
  async ctfSubmit(){
    const m=S.transferForm;
    const msg=$('ctf-msg'); if(msg){ msg.style.color='#b5502f'; msg.textContent=''; }
    const eff=ctfEff_(m), date=eff.date, fromStore=eff.from, toStore=eff.to;
    if(!fromStore||!toStore||fromStore===toStore){ if(msg) msg.textContent='移動元と移動先は別の店舗を選んでください'; return; }
    const itemsRaw=(m.rows||[]).filter(r=>r.name&&Number(r.qty)>0).map(r=>({name:r.name,qty:Number(r.qty)}));
    if(!itemsRaw.length){ if(msg) msg.textContent='商品と数量を1つ以上入力してください'; return; }
    // 申請者（名簿が取れている場合は必須。入力した名前が名簿に1件だけ一致する場合に確定する）
    let requesterId='';
    if(Array.isArray(m.staff)&&m.staff.length){
      const nm=String(m.requesterName||'').trim();
      if(!nm){ if(msg) msg.textContent='申請者（あなたの名前）を選んでください'; return; }
      const hit=m.staff.filter(u=>u.name===nm);
      if(hit.length!==1){ if(msg) msg.textContent=hit.length?'同じ名前の人が複数います。管理者に連絡してください':'申請者が名簿にありません。候補から名前を選んでください'; return; }
      requesterId=hit[0].id;
    }
    const btn=$('ctf-submit');
    if(btn){ btn.disabled=true; btn.textContent='送信中…'; }
    try{
      // 2026-10-05修正（スプレッドシート/GAS経由をやめるSupabase直結化）: GASのcostTransferPublicSubmit
      // ではなく、Edge Function（cost-transfer-submit）へ直接POSTする。2026-10-03に付けた
      // 「1回20秒・再試行中はボタン文言で表示」というUXはそのまま踏襲（ctfPost_参照）。
      const d=await ctfPost_(SSO_SUPA_URL+'/functions/v1/cost-transfer-submit', {token:m.token, date, fromStore, toStore, items:itemsRaw, note:m.note||'', requesterId}, 20000, (attempt)=>{
        if(btn) btn.textContent='送信できませんでした。再試行中…（'+attempt+'回目）';
      });
      if(!d.ok){
        if(msg) msg.textContent=d.error==='unauthorized'?'このリンクは無効です（再発行されている可能性があります）。管理者に確認してください':(d.error||'送信に失敗しました');
        if(btn){ btn.disabled=false; btn.textContent='送信'; }
        return;
      }
      S.transferForm=Object.assign({},S.transferForm,{done:true, doneTotal:d.total});
      render();
    }catch(e){
      if(msg) msg.textContent='通信エラー: '+(e&&e.message||e)+'（電波の良い場所でもう一度お試しください）';
      if(btn){ btn.disabled=false; btn.textContent='送信'; }
    }
  },
  ctfReset(){
    const {token,stores,items,staff}=S.transferForm;
    S.transferForm={ token, loading:false, stores, items, staff, rows:[{name:'',qty:''}], note:'' };
    render();
  },
  /* ---- 店舗間の仕入れ移動：現場フォーム管理（承認・品目マスタ・公開リンク。2026-10-02追加） ---- */
  async openCostTransferAdmin(){
    if(!isAdminRole()) return;
    S.modal={type:'costTransferAdmin', section:'pending', pending:{loading:true}, items:{loading:true}, link:{loading:true}};
    render();
    await Promise.all([App.ctAdminLoadPending(), App.ctAdminLoadItems(), App.ctAdminLoadLink()]);
  },
  ctAdminSection(k){ if(S.modal) S.modal=Object.assign({},S.modal,{section:k}); render(); },
  async ctAdminLoadPending(){
    if(!S.modal||S.modal.type!=='costTransferAdmin') return;
    S.modal=Object.assign({},S.modal,{pending:{loading:true}}); render();
    try{
      const d=await ctApi_('costTransferPendingList',{});
      if(d.ok) await fetchCtStates_(d.rows.map(x=>x.id));
      if(d.ok) D.ctPendingCount=d.rows.length;   // 2026-10-03追加: モーダル内の一覧と「📋」ボタンのバッジを常に一致させる
      if(!S.modal||S.modal.type!=='costTransferAdmin') return;
      S.modal=Object.assign({},S.modal,{pending:{loading:false, rows:d.ok?d.rows:[], err:d.ok?'':(d.error||'取得に失敗しました')}});
    }catch(e){
      if(!S.modal||S.modal.type!=='costTransferAdmin') return;
      S.modal=Object.assign({},S.modal,{pending:{loading:false, rows:[], err:'通信エラー: '+(e&&e.message||e)}});
    }
    render();
  },
  async ctAdminLoadItems(){
    if(!S.modal||S.modal.type!=='costTransferAdmin') return;
    S.modal=Object.assign({},S.modal,{items:{loading:true}}); render();
    try{
      const d=await api({action:'costTransferItemList', token:S.auth.token});
      if(!S.modal||S.modal.type!=='costTransferAdmin') return;
      S.modal=Object.assign({},S.modal,{items:{loading:false, rows:d.ok?d.items:[], err:d.ok?'':(d.error||'取得に失敗しました')}});
    }catch(e){
      if(!S.modal||S.modal.type!=='costTransferAdmin') return;
      S.modal=Object.assign({},S.modal,{items:{loading:false, rows:[], err:'通信エラー: '+(e&&e.message||e)}});
    }
    render();
  },
  async ctAdminLoadLink(){
    if(!S.modal||S.modal.type!=='costTransferAdmin') return;
    S.modal=Object.assign({},S.modal,{link:{loading:true}}); render();
    try{
      const d=await api({action:'costTransferLinkInfo', token:S.auth.token});
      if(!S.modal||S.modal.type!=='costTransferAdmin') return;
      S.modal=Object.assign({},S.modal,{link:{loading:false, token:d.ok?d.token:'', createdAt:d.ok?d.createdAt:'', err:d.ok?'':(d.error||'取得に失敗しました')}});
    }catch(e){
      if(!S.modal||S.modal.type!=='costTransferAdmin') return;
      S.modal=Object.assign({},S.modal,{link:{loading:false, token:'', err:'通信エラー: '+(e&&e.message||e)}});
    }
    render();
  },
  async ctApprove(id){
    const row=((S.modal&&S.modal.pending&&S.modal.pending.rows)||[]).find(x=>x.id===id);
    if(!confirm(ctUi_(id,row&&row.stage).ask)) return;
    toast('承認中…');
    try{
      const d=await ctApi_('costTransferApprove',{id});
      if(!d.ok){ toast(d.error||'承認に失敗しました'); return; }
      if(d.stage==='first'){ toast(CT_FIRST_DONE_); await App.ctAdminLoadPending(); return; }
      toast('承認しました（PLへ反映）');
      await ctAfterChange_();
      await App.ctAdminLoadPending();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  async ctReject(id){
    const reason=prompt('却下理由（任意・現場への共有メモとして記録されます）');
    if(reason===null) return; // キャンセル
    toast('処理中…');
    try{
      const d=await ctApi_('costTransferReject',{id, reason:reason||''});
      if(!d.ok){ toast(d.error||'却下に失敗しました'); return; }
      toast('却下しました');
      await App.ctAdminLoadPending();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  ctItemFieldChanged(field,value){ S.modal=Object.assign({},S.modal,{itemEdit:Object.assign({},S.modal.itemEdit||{},{[field]:value})}); },
  // 2026-10-05: 品目の識別子がスプレッドシート行番号(row)からSupabaseのUUID(id)に変わった。
  ctItemEditRow(id){
    const r=((S.modal.items&&S.modal.items.rows)||[]).find(x=>x.id===id);
    if(!r) return;
    S.modal=Object.assign({},S.modal,{itemEdit:{id:r.id,name:r.name,unitPrice:r.unitPrice,active:r.active}});
    render();
  },
  ctItemEditCancel(){ S.modal=Object.assign({},S.modal,{itemEdit:null}); render(); },
  async ctItemSave(){
    const msg=$('cti-msg'); if(msg){ msg.style.color='#b5502f'; msg.textContent=''; }
    const e=S.modal.itemEdit||{};
    const name=(e.name||'').trim(), unitPrice=Number(e.unitPrice);
    if(!name){ if(msg) msg.textContent='品名を入力してください'; return; }
    if(!(unitPrice>0)){ if(msg) msg.textContent='単価を正しく入力してください'; return; }
    try{
      const d=await api({action:'costTransferItemSave', token:S.auth.token, id:e.id||'', name, unitPrice, active:e.active!==false});
      if(!d.ok){ if(msg) msg.textContent=d.error||'保存に失敗しました'; return; }
      toast('保存しました');
      S.modal=Object.assign({},S.modal,{itemEdit:null});
      await App.ctAdminLoadItems();
    }catch(ex){ if(msg) msg.textContent='通信エラー: '+ex.message; }
  },
  async ctItemToggleActive(id,active){
    const r=((S.modal.items&&S.modal.items.rows)||[]).find(x=>x.id===id);
    if(!r) return;
    try{
      const d=await api({action:'costTransferItemSave', token:S.auth.token, id, name:r.name, unitPrice:r.unitPrice, active});
      if(!d.ok){ toast(d.error||'更新に失敗しました'); return; }
      await App.ctAdminLoadItems();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  async ctItemDeleteRow(id){
    if(!confirm('この品目を削除しますか？（フォームの選択肢から消えます）')) return;
    try{
      const d=await api({action:'costTransferItemDelete', token:S.auth.token, id});
      if(!d.ok){ toast(d.error||'削除に失敗しました'); return; }
      toast('削除しました');
      await App.ctAdminLoadItems();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  ctLinkCopy(){
    const url=S.modal&&S.modal.link&&S.modal.link.token?(location.origin+location.pathname+'?transferForm='+S.modal.link.token):'';
    if(!url) return;
    if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(()=>toast('コピーしました')).catch(()=>toast('コピーできませんでした'));
  },
  async ctLinkRegenerate(){
    if(!confirm('リンクを再発行しますか？今までのリンクは即座に使えなくなります。')) return;
    toast('再発行中…');
    try{
      const d=await api({action:'costTransferLinkRegenerate', token:S.auth.token});
      if(!d.ok){ toast(d.error||'再発行に失敗しました'); return; }
      toast('再発行しました');
      await App.ctAdminLoadLink();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  /* ---- スポット人件費入力（2026-08-23追加） ---- */
  openSpotInput(){
    if(!requireFeature('spot'))return;
    const ref=D.refDate||new Date();
    const ym=ref.getFullYear()+'-'+String(ref.getMonth()+1).padStart(2,'0');
    S.modal={type:'spotInput', ym, store:selStoreName()||scopeStores()[0], edit:null}; render();
  },
  spotSwitch(){ const ym=$('sp-ym')&&$('sp-ym').value, st=$('sp-store')&&$('sp-store').value;
    const g=(id)=>($(id)&&$(id).value)||'';
    const draft={ date:g('sp-date'), kind:g('sp-kind'), amount:g('sp-amt'), headcount:g('sp-headcount'), requester:g('sp-requester'), memo:g('sp-memo') };   // 入力途中の値を残す
    S.modal={type:'spotInput', ym:ym||S.modal.ym, store:st||S.modal.store, edit:null, draft}; render(); },
  spotEditRow(id){
    const e=D.spot.find(r=>r.id===id); if(!e) return;
    S.modal=Object.assign({}, S.modal, { edit:e }); render();
  },
  spotEditCancel(){ S.modal=Object.assign({}, S.modal, { edit:null }); render(); },
  // スポット人件費→月次PLへ今すぐ反映（2026-08-24追加）。普段は毎日AM5:00に自動実行されるが、
  // 「今すぐ見たい」ときに画面から手動で叩けるようにしたもの。
  async syncSpotPl(){
    if(SPOT_SUPA_){ toast('PLへ反映しています（数秒）'); plAfterSave_(); return; }   // 正本から常に最新を計算済み。表示用の集計だけ更新
    if(!S.auth||!S.auth.token) return;
    toast('スポット人件費をPLへ反映中…');
    try{
      const d=await api({ action:'refreshSpotPl', token:S.auth.token });
      if(!d.ok){ toast(d.error||'反映に失敗しました'); return; }
      toast('反映しました（'+d.months+'ヶ月分・'+d.stores+'店舗ぶん）');
      await fetchData(true,{ only:['pl','PL'], partial:true });
      if(S.useBqDaily) fetchPlBQ();
      render();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  // 「媒体販促費（自動）」（PL管理システムが純売上×率で毎日自動計算しDB_PLへ転記している見込み額）を
  // PL表示だけから除外する設定の切り替え（2026-09-07追加）。実際の販売促進費を✎経費入力で確定させた
  // あと、二重計上を避けるために使う。ホームの経営ダッシュボードには一切影響しない（D.pl/plAgg()を
  // 使わないため）。
  async toggleAdExclude(store, ym, exclude){
    if(!S.auth||!S.auth.token) return;
    if(!store){ toast('店舗を1つ選んでから操作してください'); return; }
    if(exclude && !confirm(ym+'分の「'+store+'」の媒体販促費（自動）をPLから除外します。\n（実際の販売促進費を✎経費入力で入力済みであることを確認してください。ホームの経営ダッシュボード側の表示は変わりません）\nよろしいですか？')) return;
    toast(exclude?'除外を設定中…':'除外を解除中…');
    try{
      const d=await reqFormRpc_('ad_exclude_set',{ p_store_name:store, p_ym:ym, p_exclude:!!exclude });
      if(!d||d.ok===false){ toast((d&&d.error)||'設定に失敗しました'); return; }
      toast(exclude?'PLから除外しました':'除外を解除しました');
      adAfterSave_();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  // 2026-09-10追加（担当Cからの申し送り・続き83）: 勘定科目/補助科目の分離バグ修正前に結合形式の
  // まま計上されていた古い行が残っていないかを確認するだけの読み取り専用チェック。実際の削除は
  // 別途ご相談のうえ対応する（financial dataの自動削除は慎重に扱うため、この画面からは実行しない）。
  async plCleanupLegacyCombined(){
    if(!S.auth||!S.auth.token) return;
    toast('古い行が残っていないか確認中…');
    const d=await api({ action:'cleanupPlLegacyCombined', token:S.auth.token, dryRun:'true' }).catch(e=>({ok:false,error:String(e&&e.message||e)}));
    if(!d.ok){ toast(d.error||'確認に失敗しました'); return; }
    const n=(d.dbPl.matched||0)+(d.plsys.matched||0);
    if(!n){ toast('対象の古い行は見つかりませんでした（すでに削除済みかもしれません）'); return; }
    toast(n+'件見つかりました。スプレッドシートの「PL古い行チェック結果」タブに一覧（行番号つき）を書き出しました。まだ削除はしていません。');
  },
  // 簡易キャッシュフローの法人税率変更（A-5・2026-08-26追加。社長・本部のみ表示のリンクから呼ばれる）
  async editPlTaxRate(){
    if(!S.auth||!S.auth.token) return;
    const cur=(D.taxRate*100).toFixed(1);
    const input=prompt('法人税等の税率を%で入力してください（例: 34）', cur);
    if(input==null) return;
    const rate=Number(input)/100;
    if(!(rate>=0&&rate<1)){ toast('0〜99.9の範囲で入力してください'); return; }
    try{
      const d=await api({ action:'setPlTaxRate', token:S.auth.token, rate });
      if(!d.ok){ toast(d.error||'変更に失敗しました'); return; }
      D.taxRate=d.rate; toast('税率を'+(d.rate*100).toFixed(1)+'%に変更しました'); render();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  async saveSpotInput(){
    const msg=$('sp-msg');
    if(!SPOT_SUPA_&&(!S.auth||!S.auth.token)){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    const store=$('sp-store').value, date=$('sp-date').value, kind=$('sp-kind').value;
    const amount=Number($('sp-amt').value)||0, headcount=$('sp-headcount').value, memo=$('sp-memo').value.trim();
    const id=$('sp-edit-id').value;
    if(!date){ msg.textContent='日付を入力してください'; return; }
    if(amount<=0){ msg.textContent='金額を入力してください'; return; }
    // 申請者（任意）: 名簿に1件だけ一致した名前なら履歴に記録する
    let requesterName=($('sp-requester')&&$('sp-requester').value||'').trim(), requesterId='';
    if(requesterName&&Array.isArray(D.staffDir)){
      const hit=D.staffDir.filter(u=>u.name===requesterName);
      if(hit.length===1) requesterId=hit[0].id; else { msg.textContent=hit.length?'同じ名前の人が複数います':'申請者が名簿にありません。候補から選ぶか、空欄にしてください'; return; }
    }
    msg.style.color='#8c8375'; msg.textContent='保存中…';
    try{
      const d=await spotSave_({ id, store, date, kind, amount, headcount, memo, requesterName, requesterId });
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'保存に失敗しました'; return; }
      // 2026-08-26修正（担当F実機報告・担当Aへの依頼）: 保存・削除直後のBigQuery即時ミラー
      // （bqSyncSpotNow_）が失敗しても従来は画面に一切伝わらず「保存しました」のまま古いBQデータが
      // 残り続けた。GAS側でbqWarnを返すようにしたので、失敗時は成功トーストとは別に警告も出す。
      toast(d.bqWarn?'保存しました。ただし '+d.bqWarn:'スポット人件費を保存しました');
      logRequestEvent_({ kind:'spot_labor', requesterName, requesterId, store, amount, action:id?'update':'create', refId:d.id||id||'',
        summary:store+'／'+date+'／'+kind+(headcount!==''?'／'+headcount+'人':'') });
      S.modal=Object.assign({}, S.modal, { edit:null, draft:null });
      await spotAfterSave_();
      render();
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  async deleteSpotRow(id){
    if(!confirm('この行を削除しますか？')) return;
    if(!SPOT_SUPA_&&(!S.auth||!S.auth.token)) return;
    try{
      const d=await spotDelete_(id);
      if(!d.ok){ toast(d.error||'削除に失敗しました'); return; }
      toast(d.bqWarn?'削除しました。ただし '+d.bqWarn:'削除しました');
      { const e0=(D.spot||[]).find(r=>r.id===id); logRequestEvent_({ kind:'spot_labor', store:e0?e0.store:'', amount:e0?e0.amount:null, action:'delete', refId:id,
          summary:e0?(e0.store+'／'+ymdStr(e0.t)+'／'+(e0.kind||'')):'スポット人件費の削除' }); }
      await spotAfterSave_();
      render();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  /* ---- 広告費入力 ---- */
  openAdInput(){
    if(!requireFeature('adInput'))return;
    const ref=D.refDate||new Date();
    const m0=S.adMonth?new Date(+S.adMonth.split('-')[0],+S.adMonth.split('-')[1]-1,1):new Date(ref.getFullYear(),ref.getMonth(),1);
    const ym=m0.getFullYear()+'-'+String(m0.getMonth()+1).padStart(2,'0');
    const opts=adStoreOptions(); const sel=selStoreName();
    S.modal={type:'adInput', ym, store:(sel&&opts.includes(sel))?sel:opts[0]}; render();
  },
  adSwitch(){ const ym=$('adi-ym')&&$('adi-ym').value, st=$('adi-store')&&$('adi-store').value;
    const md=$('adi-media')&&$('adi-media').value;
    S.modal={type:'adInput', ym:ym||S.modal.ym, store:st||S.modal.store, media:(md&&md!=='__free__')?md:S.modal.media, ym2:$('adi-ym2')&&$('adi-ym2').value||''}; render(); },
  // 媒体を変えたらプランの選択肢を⚙️プランマスタから連動更新（「その他」は自由入力欄を表示）
  adMediaChanged(){
    const sel=$('adi-media'); const free=$('adi-media-free');
    if(sel.value==='__free__'){ if(free)free.style.display='block'; return; }
    if(free)free.style.display='none';
    this.adSwitch();   // 再描画でプラン選択肢を選択媒体に合わせて作り直す
  },
  adPlanChanged(){
    const sel=$('adi-plan'); const free=$('adi-plan-free');
    if(sel.value==='__free__'){ if(free)free.style.display='block'; return; }
    if(free)free.style.display='none';
    const opt=sel.options[sel.selectedIndex]; const fee=Number(opt&&opt.dataset.fee)||0;
    const cost=$('adi-cost'); if(fee>0&&cost&&String(cost.value).trim()==='') cost.value=fee;   // 標準料金をプリセット（空欄時のみ）
  },
  async saveAdInput(){
    const msg=$('adi-msg');
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    const ym=$('adi-ym').value, ymTo=$('adi-ym2')&&$('adi-ym2').value||'', store=$('adi-store').value;
    let media=$('adi-media').value; if(media==='__free__') media=$('adi-media-free').value.trim();
    let plan=$('adi-plan').value; if(plan==='__free__') plan=$('adi-plan-free').value.trim();
    const memo=$('adi-memo').value.trim();
    const costRaw=String($('adi-cost').value).trim();
    if(!media){ msg.textContent='媒体を入力してください'; return; }
    const btn=$('adi-run'); if(btn)btn.disabled=true;
    msg.style.color='#8c8375'; msg.textContent='保存中…（管理シートの💾広告費DBに反映しています）';
    try{
      const d=await reqFormRpc_('ad_fee_save',{ p_store_name:store, p_ym:ym, p_ym_to:ymTo||null, p_media:media, p_plan:plan, p_cost:(costRaw===''?0:Number(String(costRaw).replace(/[,¥\s]/g,''))||0), p_memo:memo });
      if(btn)btn.disabled=false;
      if(!d||d.ok===false){ msg.style.color='#b5502f'; msg.textContent=(d&&d.error)||'保存に失敗しました'; return; }
      const period=d.months>1?(`${ym.replace('-','/')}〜${ymTo.replace('-','/')}・${d.months}ヶ月分`):'';
      msg.style.color='#4c7d5c';
      msg.textContent=d.deleted?('✓ 削除しました（'+media+(plan?'・'+plan:'')+(period?'・'+period:'')+'）')
        :('✓ 保存しました（'+media+(plan?'・'+plan:'')+' '+yen(Number(costRaw)||0)+(period?' × '+period:'')+'）。続けて入力できます');
      $('adi-cost').value=''; $('adi-memo').value='';
      adAfterSave_();
    }catch(e){ if(btn)btn.disabled=false; msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  /* ---- 売上入力（広告管理・💾売上DB） ---- */
  openAdSales(){
    if(!requireFeature('adSales'))return;
    const ref=D.refDate||new Date();
    const m0=S.adMonth?new Date(+S.adMonth.split('-')[0],+S.adMonth.split('-')[1]-1,1):new Date(ref.getFullYear(),ref.getMonth(),1);
    const ym=m0.getFullYear()+'-'+String(m0.getMonth()+1).padStart(2,'0');
    const opts=adStoreOptions(); const sel=selStoreName();
    S.modal={type:'adSales', ym, store:(sel&&opts.includes(sel))?sel:opts[0]}; render();
  },
  adSalesSwitch(){
    S.modal={type:'adSales', ym:$('as-ym')&&$('as-ym').value||S.modal.ym,
      store:$('as-store')&&$('as-store').value||S.modal.store, media:$('as-media')&&$('as-media').value||S.modal.media}; render();
  },
  async saveAdSales(){
    const msg=$('as-msg');
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    const ym=$('as-ym').value, store=$('as-store').value, media=$('as-media').value;
    if(!media){ msg.textContent='媒体を選択してください（⚙️媒体マスタが未受信の可能性があります）'; return; }
    const vals={}; AD_SALES_FIELDS.forEach(f=>{ vals[f.k]=String($('as-'+f.k).value).trim(); });
    vals.fee=String($('as-fee').value).trim();
    const btn=$('as-run'); if(btn)btn.disabled=true;
    msg.style.color='#8c8375'; msg.textContent='保存中…（管理シートの💾売上DBに反映しています）';
    try{
      const d=await reqFormRpc_('ad_sales_save',{ p_store_name:store, p_ym:ym, p_media:media, p_values:vals });
      if(btn)btn.disabled=false;
      if(!d||d.ok===false){ msg.style.color='#b5502f'; msg.textContent=(d&&d.error)||'保存に失敗しました'; return; }
      msg.style.color='#4c7d5c'; msg.textContent='✓ '+(d.deleted?'削除':'保存')+'しました（'+esc(media)+'）。続けて別の媒体も入力できます';
      adAfterSave_();
    }catch(e){ if(btn)btn.disabled=false; msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  /* ---- 予約CSV取込 ---- */
  openRsvImport(){ if(!requireFeature('rsvImport'))return; RSV_IMPORT={rows:[],file:''}; S.modal={type:'rsvImport'}; render(); },
  async rsvFileChosen(inp){
    const msg=$('rv-msg'); msg.textContent='';
    const f=inp.files&&inp.files[0]; if(!f) return;
    try{
      const buf=await f.arrayBuffer();
      let text=new TextDecoder('utf-8',{fatal:false}).decode(buf);
      if(text.indexOf('�')>=0) text=new TextDecoder('shift-jis').decode(buf);
      const r=rsvParseCsv(text);
      if(r.error){ RSV_IMPORT={rows:[],file:''}; msg.textContent=r.error; this.rsvPreview(); return; }
      RSV_IMPORT={rows:r.rows, file:f.name};
      // 経路（受付窓口）ごとのチェックボックスを生成（既定は全て取込）
      const wins={}; r.rows.forEach(x=>{ const k=x.win||'（経路なし）'; wins[k]=(wins[k]||0)+1; });
      $('rv-wins').innerHTML='<div style="font-size:11.5px;color:#8c8375;margin-bottom:3px">取り込む経路（受付窓口）：</div>'+
        Object.entries(wins).map(([k,n])=>`<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;margin:0 10px 4px 0;cursor:pointer"><input type="checkbox" class="rv-win" value="${esc(k)}" checked onchange="App.rsvPreview()">${esc(k)}（${n}件）</label>`).join('');
      this.rsvPreview();
    }catch(e){ msg.textContent='ファイルを読み込めませんでした: '+e.message; }
  },
  rsvSelectedRows(){
    const on=new Set([...document.querySelectorAll('.rv-win')].filter(c=>c.checked).map(c=>c.value));
    return RSV_IMPORT.rows.filter(r=>on.size===0||on.has(r.win||'（経路なし）'));
  },
  rsvPreview(){
    const box=$('rv-preview'), btn=$('rv-run'); if(!box) return;
    if(!RSV_IMPORT.rows.length){ box.innerHTML='<div class="empty" style="padding:14px;font-size:12.5px">CSVファイルを選択してください</div>'; if(btn)btn.disabled=true; return; }
    const rows=this.rsvSelectedRows();
    if(!rows.length){ box.innerHTML='<div class="empty" style="padding:14px;font-size:12.5px">取込対象の経路が選ばれていません</div>'; if(btn)btn.disabled=true; return; }
    const ppl=rows.reduce((s,r)=>s+r.n,0);
    let h2=`<div style="font-size:12.5px;font-weight:700;color:#3d5163;margin-bottom:4px">取込対象 ${rows.length}件 ／ ${cnt(ppl)}人 <span class="mut" style="font-weight:400">（${esc(RSV_IMPORT.file)}）</span></div>
      <div class="scroll-x" style="max-height:200px;overflow-y:auto;border:1px solid var(--line2);border-radius:8px">
      <table class="tbl"><thead><tr><th>来店日</th><th>時間</th><th>人数</th><th>経路</th><th>ステータス</th><th>作成日</th></tr></thead><tbody>`;
    rows.slice(0,300).forEach(r=>{ h2+=`<tr><td style="white-space:nowrap">${esc(r.d)}</td><td>${esc(r.tm)}</td><td style="text-align:right">${r.n||''}</td><td style="font-size:11px">${esc(r.win)}</td><td style="font-size:11px">${esc(r.st)}</td><td class="mut" style="font-size:11px">${esc(r.cd)}</td></tr>`; });
    h2+=`</tbody></table></div>`;
    if(rows.length>300) h2+=`<div class="mut" style="font-size:11px;margin-top:3px">※プレビューは300件まで表示（取込は全${rows.length}件）</div>`;
    box.innerHTML=h2; if(btn)btn.disabled=false;
  },
  async runRsvImport(){
    const msg=$('rv-msg');
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ取込できます'); return; }
    const store=$('rv-store')&&$('rv-store').value;
    if(!store){ msg.textContent='店舗を選択してください'; return; }
    const rows=this.rsvSelectedRows();
    if(!rows.length){ msg.textContent='取込対象の行がありません'; return; }
    const payload=rows.map(r=>[r.no,r.d,r.tm,r.n,r.st,r.win,r.cd,r.ct]);
    const btn=$('rv-run'); if(btn)btn.disabled=true;
    msg.style.color='#8c8375'; msg.textContent='取込中…（'+rows.length+'件）';
    try{
      const d=await api({ action:'importReservations', token:S.auth.token, store, rows:JSON.stringify(payload) });
      if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'取込に失敗しました'; if(btn)btn.disabled=false; return; }
      S.modal=null; render();
      toast(`予約 ${d.added}件を取り込みました`+(d.dup>0?`（重複スキップ ${d.dup}件）`:''));
      fetchData(true,{ only:['予約'], partial:true });
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; if(btn)btn.disabled=false; }
  },
  /* ---- 単価設定（2026-08-30追加） ---- */
  openTankaSettings(){ if(!requireFeature('tankaEdit'))return; S.modal={type:'tanka'}; render(); },
  editTankaRow(key){ S.modal={type:'tanka', key}; render(); },
  tankaMediaChange(v){ const c=$('tk-media-custom'); if(!c)return; if(v==='__custom__'){ c.style.display=''; c.focus(); } else { c.style.display='none'; } },
  async saveTankaRow(oldStore,oldMedia){
    const msg=$('tk-msg');
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    const store=($('tk-store').value||'').trim();
    let media=($('tk-media').value||'').trim();
    if(media==='__custom__') media=($('tk-media-custom').value||'').trim();
    const price=Number($('tk-price').value);
    if(!(price>0)){ msg.textContent='設定単価を入力してください'; return; }
    const avg=Number($('tk-avg').value)||0, cv=Number($('tk-cv').value)||0, memo=($('tk-memo').value||'').trim();
    msg.style.color='#8c8375'; msg.textContent='保存中…';
    try{
      const d=await reqFormRpc_('tanka_save',{ p_store:store, p_media:media, p_price:price, p_avg:avg, p_cv:cv, p_memo:memo, p_old_store:oldStore||'', p_old_media:oldMedia||'' });
      if(!d||d.ok===false){ msg.style.color='#b5502f'; msg.textContent=(d&&d.error)||'保存に失敗しました'; return; }
      S.modal=null; render(); toast('単価設定を保存しました');
      fetchTankaDb_(true);
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  async deleteTankaRow(store,media){
    if(!confirm('この単価設定を削除しますか？')) return;
    try{
      const d=await reqFormRpc_('tanka_delete',{ p_store:store||'', p_media:media||'' });
      if(!d||d.ok===false){ toast((d&&d.error)||'削除に失敗しました'); return; }
      S.modal=null; render(); toast('単価設定を削除しました');
      fetchTankaDb_(true);
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  // A-hf④応急対応（2026-09-02・実装指示書§9）: 予約データ取得エラー時の「🔄再試行」ボタン用。
  // D.rsvBqLoaded/rsvBqErrをリセットしてfetchReservationBQ()のガード（一度読めば十分）を外し、再取得させる。
  retryReservationBq(){ D.rsvBqErr=''; D.rsvBqLoaded=false; render(); fetchReservationBQ(); },
  openMediaFee(){ S.modal={type:'mediaFee', key:''}; render(); },
  editMediaFeeRow(key){ S.modal={type:'mediaFee', key}; render(); },
  mediaFeeMediaChange(v){ const c=$('mf-media-custom'); if(!c)return; if(v==='__custom__'){ c.style.display=''; c.focus(); } else { c.style.display='none'; } },
  async saveMediaFeeRow(oldMedia,oldStore){
    const msg=$('mf-msg');
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    let media=($('mf-media').value||'').trim();
    if(media==='__custom__') media=($('mf-media-custom').value||'').trim();
    if(!media){ msg.textContent='媒体を選択してください'; return; }
    const method=($('mf-method').value||'').trim();
    const value=($('mf-value').value||'').trim();
    if(!value){ msg.textContent='手数料率／単価を入力してください'; return; }
    const store=($('mf-store').value||'').trim(), plan=($('mf-plan').value||'').trim(), memo=($('mf-memo').value||'').trim();
    msg.style.color='#8c8375'; msg.textContent='保存中…';
    try{
      const d=await reqFormRpc_('media_fee_save',{ p_media:media, p_method:method, p_value:value, p_store:store, p_plan:plan, p_memo:memo, p_old_media:oldMedia||'', p_old_store:oldStore||'' });
      if(!d||d.ok===false){ msg.style.color='#b5502f'; msg.textContent=(d&&d.error)||'保存に失敗しました'; return; }
      S.modal=null; render(); toast('媒体・手数料設定を保存しました');
      fetchMediaFeeDb_(true);
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  async deleteMediaFeeRow(media,store){
    if(!confirm('この手数料設定を削除しますか？')) return;
    try{
      const d=await reqFormRpc_('media_fee_delete',{ p_media:media||'', p_store:store||'' });
      if(!d||d.ok===false){ toast((d&&d.error)||'削除に失敗しました'); return; }
      S.modal=null; render(); toast('手数料設定を削除しました');
      fetchMediaFeeDb_(true);
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  openEventInput(id){ S.modal={type:'event', id:id||''}; render(); },
  rsvOpenDetail(key){ S.modal={type:'rsvDetail', key}; render(); },
  async rsvShowCustomerName(key){
    if(!S.auth||!S.auth.token) return;
    const cache=rsvNameCache_();
    try{
      const d=await api({ action:'bqGetReservationNames', token:S.auth.token, keys:key });
      if(!d||!d.ok){ toast((d&&d.error)||'お客様名の取得に失敗しました'); return; }
      cache[key]=(d.names&&d.names[key])||null;
      render();
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  rsvSetFloorTime(v){ S.rsvFloorTime=v; render(); },
  async saveEventInput(){
    const msg=$('ev-msg');
    if(!S.auth||!S.auth.token){ msg.textContent=noGasMsg_('スプレッドシート接続時のみ保存できます'); return; }
    const date=$('ev-date').value, name=$('ev-name').value.trim(), venue=$('ev-venue').value.trim(), memo=$('ev-memo').value.trim();
    const stores=[...$('ev-stores').querySelectorAll('input:checked')].map(i=>i.value).join(', ');
    if(!date||!name){ msg.textContent='日付とイベント名を入力してください'; return; }
    msg.style.color='#8c8375'; msg.textContent='保存中…';
    try{
      const d=await reqFormRpc_('event_save',{ p_id:S.modal.id||'', p_date:date, p_name:name, p_venue:venue, p_stores:stores, p_memo:memo });
      if(!d||d.ok===false){ msg.style.color='#b5502f'; msg.textContent=(d&&d.error)||'保存に失敗しました'; return; }
      S.modal=null; render(); toast('イベントを保存しました');
      D.eventsDb_=true; fetchEventsDb_(true);
    }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
  },
  depCmtToggleAll(on){ S.depCmtAll=!!on; render(); },
  async depCmtReply(id){
    const el=$('dc-r-'+id); const body=(el&&el.value||'').trim();
    if(!body){ toast('返事を入力してください'); return; }
    try{ await reqFormRpc_('dep_comment_reply',{ p_parent:id, p_body:body }); if(el){ el.value=''; el.blur(); } toast('返事を送りました（委託先の入金タブに表示されます）'); fetchDepComments_(true,{forceRender:true}); }
    catch(e){ toast('送れませんでした: '+(e&&e.message||e)); }
  },
  async depCmtResolve(id,on){
    try{ await reqFormRpc_('dep_comment_resolve',{ p_id:id, p_resolved:!!on }); toast(on?'対応済みにしました（委託先には「対応済み」と出ます）':'未対応に戻しました'); fetchDepComments_(true,{forceRender:true}); }
    catch(e){ toast('更新できませんでした: '+(e&&e.message||e)); }
  },
  async deleteEventBtn(id){
    if(!confirm('このイベントを削除しますか？')) return;
    try{
      const d=await reqFormRpc_('event_delete',{ p_id:id });
      if(!d||d.ok===false){ toast((d&&d.error)||'削除に失敗しました'); return; }
      S.modal=null; render(); toast('イベントを削除しました');
      fetchEventsDb_(true);
    }catch(e){ toast('通信エラー: '+e.message); }
  },
  refresh(){ if(S.auth&&(S.auth.token||S.auth.provisional)){ clearAuthStop_(); fetchDataFast({ force:true }).then(()=>syncResult_(refreshAllOk_()),()=>syncResult_(false)); toast('最新データを取得中…'); } else { loadSampleData(); render(); toast('サンプルデータを再読込しました（API未接続）'); } },
  csv: downloadCsv,
  pdf: downloadPdf,
  openConnect(){ if(S.auth && S.auth.account.role!=='社長'){ toast('接続設定は社長のみ変更できます'); return; } S.modal='connect'; render(); },
  closeModal(){ S.modal=null; render(); },
  roleHint(r){ const el=$('ac-role-hint'); if(el)el.textContent=roleHintText(r);
    const box=$('ac-tabs');   // 権限を変えたらタブ選択をその権限の既定に戻す（そこから個別調整できる）
    if(box){ const def=(ROLE_TABS[r]||ROLE_TABS['店舗']).filter(k=>k!=='accounts');
      box.querySelectorAll('input').forEach(i=>{ i.checked=def.includes(i.value); i.parentElement.classList.toggle('on',i.checked); }); } },
  toggleZen(cb){
    const box=$('ac-stores');
    box.querySelectorAll('input').forEach(i=>{ if(i.value!=='全店'){ i.checked=false; i.parentElement.classList.remove('on'); i.disabled=cb.checked; } });
    cb.parentElement.classList.toggle('on',cb.checked);
  },
  async testConnect(){
    const url=$('cn-url').value.trim(); const msg=$('cn-msg');
    if(!url){ msg.textContent='URLを入力してください'; msg.style.color='#b5502f'; return; }
    msg.textContent='接続テスト中…'; msg.style.color='#8c8375';
    try{
      const r=await fetch(url,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},body:JSON.stringify({action:'ping'})});
      const d=await r.json();
      if(d&&d.ok){ msg.textContent='✓ 接続に成功しました（'+(d.time||'')+'）'; msg.style.color='#4c7d5c'; }
      else { msg.textContent='応答はありますがAPI形式が不正です。Code.gsのデプロイを確認してください'; msg.style.color='#b5502f'; }
    }catch(e){ msg.textContent='接続できません: '+e.message; msg.style.color='#b5502f'; }
  },
  saveConnect(){
    const url=$('cn-url').value.trim();
    const poll=$('cn-poll').value;
    const months=$('cn-months')?$('cn-months').value:'24';
    try{
      if(url) localStorage.setItem(LS.api,url); else localStorage.removeItem(LS.api);
      localStorage.setItem(LS.poll,poll);
      localStorage.setItem(LS.months,months);
    }catch(e){}
    S.modal=null;
    toast(url?'接続設定を保存しました。ログインし直すとシートのアカウントで認証されます':'接続を解除しました');
    if(S.auth&&S.auth.token){ S.dataVersion=''; fetchDataFast(); startPolling(); }
    render();
  },
  depositAllPeriod(){
    try{ localStorage.setItem(LS.months,'0'); }catch(e){}
    S.dataVersion='';
    toast('全期間で取り込み中…（少し時間がかかります）');
    if(S.auth&&S.auth.token){ fetchDataFast(); }
    render();
  },
  disconnect(){
    try{ localStorage.removeItem(LS.api); }catch(e){}
    S.connState='demo'; S.modal=null;
    if(S.auth&&S.auth.token){ doLogout('接続を解除しました。デモアカウントでログインできます'); }
    else render();
    toast('接続を解除しました');
  },
  editAccount(id){
    const live=!!(S.auth&&S.auth.token);
    const list=live?(S.accounts||[]):demoAccounts();
    const data=id?list.find(a=>a.id===id):null;
    S.modal={ type:'account', id:id||'', data };
    render();
  },
  roleDefSet(i,f,v){ if(S.roleDefEdit&&S.roleDefEdit[i]) S.roleDefEdit[i][f]=v; S.roleDefMsg=''; },
  roleDefAdd(){ S.roleDefEdit=(S.roleDefEdit||[]).concat([{ kind:'役職', name:'', tabs:'', feats:'' }]); S.roleDefMsg=''; render(); },
  roleDefDel(i){ S.roleDefEdit.splice(i,1); S.roleDefMsg=''; render(); },
  async roleDefSave(){
    const rows=(S.roleDefEdit||[]).map(r=>({ kind:r.kind, name:String(r.name||'').trim(), tabs:String(r.tabs||'').trim(), feats:String(r.feats||'').trim() })).filter(r=>r.name);
    S.roleDefMsg='保存中…'; render();
    try{
      const d=await api({ action:'saveRoleDefs', token:S.auth.token, rows:JSON.stringify(rows) });
      if(d.ok){ ingestRoleDef(d.rows); S.roleDefEdit=null; S.roleDefMsg='保存しました（全員に反映されます）'; toast('保存しました'); }
      else S.roleDefMsg='保存できませんでした: '+(d.error||'');
    }catch(e){ S.roleDefMsg='通信エラー: '+e.message; }
    render();
  },
  async saveAccount(){
    const msg=$('ac-msg');
    const isNew=!S.modal.id;
    const id=(isNew?$('ac-id').value:S.modal.id).trim();
    const name=$('ac-name').value.trim()||id;
    const pw=$('ac-pw').value;
    const role=$('ac-role').value;
    const active=$('ac-active').value;
    const memo=$('ac-memo').value;
    const position=($('ac-position')?$('ac-position').value:'').trim();
    const email=($('ac-email')?$('ac-email').value:'').trim().toLowerCase();
    const media=($('ac-media')?$('ac-media').value:'').trim(); // 外販の担当媒体
    let stores;
    if(role==='社長'||role==='本部') stores='全店';
    else{
      const checked=[...$('ac-stores').querySelectorAll('input:checked')].map(i=>i.value);
      if(checked.includes('全店')) stores='全店';
      else stores=checked.join(', ');
    }
    // 表示タブ：権限の既定と同じなら空（＝既定に追従）、変えていればカンマ区切りで保存
    const tabsChecked=[...$('ac-tabs').querySelectorAll('input:checked')].map(i=>i.value);
    const defTabs=(ROLE_TABS[role]||ROLE_TABS['店舗']).filter(k=>k!=='accounts');
    const tabs=(tabsChecked.length===defTabs.length&&tabsChecked.every(k=>defTabs.includes(k)))?'':tabsChecked.join(',');
    // 使える機能：権限の既定と同じなら空（＝既定に追従）、1つも無いなら'なし'（既定に戻らないよう明示）
    const permsChecked=[...$('ac-perms').querySelectorAll('input:checked')].map(i=>i.value);
    const defPerms=ROLE_FEATURES[role]||[];
    const sameAsDefault=permsChecked.length===defPerms.length&&permsChecked.every(k=>defPerms.includes(k));
    const perms=sameAsDefault?'':(permsChecked.length?permsChecked.join(','):'なし');
    if(!id){ msg.textContent='ログインIDを入力してください'; return; }
    if(!stores){ msg.textContent='担当店舗を1つ以上選択してください'; return; }
    if(!tabsChecked.length){ msg.textContent='表示するタブを1つ以上選択してください'; return; }
    const live=!!(S.auth&&S.auth.token);
    if(live){
      msg.style.color='#8c8375'; msg.textContent='保存中…';
      try{
        const d=await api({ action:'saveAccount', token:S.auth.token, accountId:id, pw, name, role, stores, active, memo, tabs, perms, position, email, media });
        if(!d.ok){ msg.style.color='#b5502f'; msg.textContent=d.error||'保存に失敗しました'; return; }
        S.accounts=null; S.modal=null; toast('アカウントを保存しました'); render();
      }catch(e){ msg.style.color='#b5502f'; msg.textContent='通信エラー: '+e.message; }
      return;
    }
    // デモモード
    const list=demoAccounts();
    const ex=list.find(a=>a.id===id);
    if(isNew&&ex){ msg.textContent='このIDは既に存在します'; return; }
    if(isNew&&!pw){ msg.textContent='新規アカウントにはパスワードが必要です'; return; }
    if(ex){ ex.name=name; if(pw)ex.pw=pw; ex.role=role; ex.stores=stores; ex.active=active!=='FALSE'; ex.memo=memo; ex.tabs=tabs; ex.perms=perms; ex.position=position; }
    else list.push({ id, pw, name, role, stores, active:active!=='FALSE', memo, tabs, perms, position });
    saveDemoAccounts(list);
    S.modal=null; toast('アカウントを保存しました（デモ：このブラウザのみ）'); render();
  },
  async deleteAccount(id){
    if(!confirm('アカウント「'+id+'」を削除しますか？')) return;
    const live=!!(S.auth&&S.auth.token);
    if(live){
      try{
        const d=await api({ action:'deleteAccount', token:S.auth.token, accountId:id });
        if(!d.ok){ toast(d.error||'削除に失敗しました'); return; }
        S.accounts=null; S.modal=null; toast('削除しました'); render();
      }catch(e){ toast('通信エラー: '+e.message); }
      return;
    }
    const list=demoAccounts().filter(a=>a.id!==id);
    saveDemoAccounts(list);
    S.modal=null; toast('削除しました'); render();
  },
};

/* ---------------- 起動 ---------------- */
(function init(){
  loadSampleData();
  // URLパラメータ ?report=daily|weekly|monthly(&date=YYYY-MM-DD) でレポートカード表示（Lark日報の撮影用）
  // 招待リンク（?invite=トークン）→ 登録画面。ログインより先に判定する
  // ?transferForm=トークン → 現場向け「店舗間の仕入れ移動」公開フォーム。ログインより先に判定する
  // 2026-10-05修正（ユーザー要望「今後スプレッドシートを使わないように」）: 店舗一覧・品目マスタの
  // 読み込みは、GAS（costTransferPublicInfo・スプレッドシート全体を開くコストがかかり数秒〜十数秒）
  // を経由せず、ブラウザから直接Supabaseへ（store_directory_v・cost_transfer_items_v。どちらも
  // anonで読める公開ビュー）。送信（ctfSubmit参照）だけはEdge Function経由で、金額の再計算・改ざん
  // 対策・LINE通知はそちら側に移した。2026-10-04に追加したlocalStorageキャッシュ（ctf_cache_v1_*）は
  // そのまま維持し、取得元だけSupabaseへ差し替える（初回アクセスも数百ms程度まで短縮される見込み）。
  try{
    const tq=new URLSearchParams(location.search).get('transferForm');
    // 2026-12-01: 申請はログイン必須（申請者は本人）になったため、古い形のURLは新しいフォームへ移す
    if(tq){ location.replace('transfer-form.html?k='+encodeURIComponent(tq)); return; }
    if(tq){
      const cacheKey='ctf_cache_v1_'+tq;
      let cached=null;
      try{ const raw=localStorage.getItem(cacheKey); if(raw){ const d=JSON.parse(raw); if(d&&Array.isArray(d.stores)&&Array.isArray(d.items)) cached=d; } }catch(e){}
      S.transferForm = cached
        ? { token:tq, loading:false, stores:cached.stores, items:cached.items, staff:cached.staff||null, rows:[{name:'',qty:''}], note:'' }
        : { token:tq, loading:true, rows:[{name:'',qty:''}], note:'' };
      const slowTimer=cached?null:setTimeout(()=>{ if(S.transferForm){ S.transferForm=Object.assign({},S.transferForm,{loadingSlow:true}); render(); } }, 4000);
      Promise.all([ctfFetchInfo_(), ctfFetchStaff_(tq)]).then(([d,staff])=>{
        clearTimeout(slowTimer);
        if(!S.transferForm) return; // 読み込み中に離脱していたら何もしない
        const stores=d.stores||[], items=d.items||[];
        try{ localStorage.setItem(cacheKey, JSON.stringify({stores,items,staff})); }catch(e){}
        const changed=!cached || JSON.stringify(stores)!==JSON.stringify(cached.stores) || JSON.stringify(items)!==JSON.stringify(cached.items) || JSON.stringify(staff)!==JSON.stringify(cached.staff||null);
        S.transferForm=Object.assign({}, S.transferForm, { loading:false, loadingSlow:false, stores, items, staff });
        if(changed&&!ctfDirty_(S.transferForm)) render(); // キャッシュと同一内容・入力が始まっている場合は再描画しない（入力途中を勝手にリセットさせない）
      }).catch(e=>{
        clearTimeout(slowTimer);
        if(!S.transferForm) return;
        if(cached){ S.transferForm=Object.assign({}, S.transferForm, { loadingSlow:false }); return; } // キャッシュ表示中の取得失敗はエラー画面に切り替えず現状維持
        S.transferForm=Object.assign({}, S.transferForm, { loading:false, loadingSlow:false, error:'通信エラー: '+(e&&e.message||e) });
        render();
      });
    }
  }catch(e){}
  try{
    const iq=new URLSearchParams(location.search).get('invite');
    if(iq){
      S.invite={ token:iq, loading:true };
      api({ action:'checkInvite', token:iq }).then(d=>{
        S.invite = d.ok ? { token:iq, role:d.role, position:d.position, stores:d.stores }
                        : { token:iq, error:d.error||'このリンクは使用できません' };
        render();
      }).catch(e=>{ S.invite={ token:iq, error:'通信エラー: '+e.message }; render(); });
    }
  }catch(e){}
  try{
    const q=new URLSearchParams(location.search);
    if(q.get('report')) S.reportMode={ kind:q.get('report'), date:q.get('date')||'',
      stores:q.get('stores')?q.get('stores').split(',').map(s2=>s2.trim()).filter(Boolean):null, group:q.get('group')||'' };
  }catch(e){}
  // F-3(ns-portal統合ポータルシェル・2026-08-24追加): ?embed=1で自画面のヘッダー/ナビを非表示、
  // ?tab=（無ければ#tab=）でログイン後に開くタブを直接指定（例: ?embed=1&tab=pl）。
  // ログイン成功時にS.tab=tabs[0]で上書きされるため、実際の適用はafterLogin()側で行う。
  try{
    const q=new URLSearchParams(location.search);
    if(q.get('embed')==='1') S.embed=true;
    S.pendingTab=q.get('tab')||new URLSearchParams(location.hash.replace(/^#/,'')).get('tab')||'';
    // 2026-12-13: 通知のリンクから、入金管理で店舗・月を開く（?tab=deposit&store=店舗名&ym=YYYY-MM）。ログイン後に1回だけ適用する
    S.pendingStore=(q.get('store')||'').slice(0,60); S.pendingYm=/^\d{4}-(0[1-9]|1[0-2])$/.test(q.get('ym')||'')?q.get('ym'):'';
  }catch(e){}
  // F-3拡張（2026-08-26・ユーザー要望「ポータルからページを切り替えるたびに毎回読み込みが
  // 入って遅い」対応）: portal.html側がiframeを毎回作り直さず1つ保持したまま、postMessageで
  // タブ切替だけ指示できるようにする受け口。埋め込み元（?embed=1でロードされている前提）が
  // {type:'nsPortalSetTab', tab:'pl'}を送ってくると、ページ全体を再読み込みせずS.tabだけ
  // 切り替える（ログイン未完了・SSO自動ログイン中ならpendingTabに保持し、afterLogin()で
  // 適用される既存の仕組みにそのまま乗る）。送信元は既知のポータルドメインのみ許可。
  window.addEventListener('message', (ev)=>{
    if(ev.origin!=='https://mirai-oss.github.io') return;
    const data=ev.data;
    if(!data||data.type!=='nsPortalSetTab'||typeof data.tab!=='string') return;
    if(S.auth){ if(myTabs().includes(data.tab)){ S.tab=data.tab; render(); } }
    else S.pendingTab=data.tab;
  });
  let restored=false;
  try{
    const raw=localStorage.getItem(LS.sess);
    if(raw){
      const sess=JSON.parse(raw);
      if(sess&&sess.account){
        // 担当F報告（2026-08-24）: この復元経路はafterLogin()を呼んでいなかったため、
        // ?tab=（S.pendingTab）が2回目以降のアクセス（=ログイン情報復元）で適用されず無視されていた
        // （新規ログイン時のみ効いていた）。afterLogin()を呼んで解消（tab反映・store初期化・
        // applyBqDailyRoleDefault_()も内包）。
        if(sess.token&&apiUrl()){ S.auth=sess; afterLogin(); setConnecting_(); fetchDataFast(); startPolling(); restored=true; }
        else if(!sess.token&&!apiUrl()){ S.auth=sess; afterLogin(); restored=true; }
      }
    }
  }catch(e){}
  render();
  // ポータル（同一ドメインのns-portal）でログイン済みなら、そのセッションで自動ログインする
  if(!restored&&apiUrl()) trySilentPortalLogin();
})();
