/**
 * 飲食店ダッシュボード バックエンド API (Google Apps Script)
 * =============================================================
 * このスクリプトをデータの入っているスプレッドシートに紐付けて
 * 「ウェブアプリ」としてデプロイしてください。
 *
 *  - デプロイ設定: 「次のユーザーとして実行: 自分」「アクセスできるユーザー: 全員」
 *    （URLを知っている社内の人だけが使う前提。認証はこのAPI内のID/パスワードで行う）
 *
 * 使用するシート:
 *  - アカウント       … ログインID/パスワード/権限の管理（無ければ初回に自動作成）
 *  - 接続設定         … ダッシュボードに配信するシートの登録（無ければ自動作成）
 *  - データ各シート    … 日別集計 / 媒体別 / 入金 / 口コミ / 広告 など
 *
 * 「DB_」で始まる名前のシートは接続設定に書かなくても自動で配信されます。
 * 例: 「DB_広告」というシートを作れば、ダッシュボード側でキー「広告」として
 *     リアルタイム取得できます。
 *
 * ★管理シート連携（入力の一元化）:
 *   広告費用対効果_管理シート（MGMT_SHEET_ID）の 💾広告費DB／💾売上DB／💾予約DB／⚙単価設定 を
 *   GASが直接読み込んでダッシュボードに配信します。IMPORTRANGEや転記は不要。
 *   管理シートにデータがあればそちらを優先し、無ければローカルのDB_シートを使います。
 */

// ログイントークンの有効時間。使うたびにこの時間ぶん延長される（sessionGet参照）ので、
// 実質「最後にアクセスしてからこの時間操作が無いとログアウトされる」の意味。
// 2026-08-26: ユーザー報告「定期的にログアウトされる」を受けて12→336時間（14日）に延長
// （内部の業務用ツールでID/PW認証もあるため、利便性を優先。セキュリティ上の懸念があれば
// 短縮を検討）。
var TOKEN_HOURS = 336;

// 統合アカウント（N-Styleポータル / 日報Supabase）でのログイン用。
// キーは公開用publishableキー（秘密情報ではない）。トークン検証はSupabase側で行う。
var SSO_SUPA_URL = 'https://uuvsxzhpxtghojoubjcc.supabase.co';
var SSO_SUPA_KEY = 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';

// ================== エントリポイント ==================

/* 2026-10-19: DB_PL / PL管理システム（✍販管費入力）へ書き込む処理を、同時に1つしか動かさないための鍵。
 * これらは「シート全体を読む→書き換える→全部消して書き戻す」方式で、特にPL管理システム側は列(A-C / E-F / G)を3回に分けて書き戻すため、
 * 一括承認などで書き込みが重なると、金額は正しいのに補助科目(G列)だけが別の行のものになる不具合の原因になっていた。
 * 取れなかった場合は、呼び出し側が再試行できるようエラーを返す（invoices側 pl-fee-reflect は sheet_sync_error に残し、retry_sheet_sync でやり直せる）。 */
function withPlLock_(fn) {
  var lock = LockService.getDocumentLock();
  try { lock.waitLock(240000); } catch (e) { return { ok: false, error: '他のPL書き込みが実行中です。少し待って再実行してください' }; }
  try { return fn(); } finally { try { lock.releaseLock(); } catch (e2) { /* 解放済み */ } }
}

function doGet(e) {
  return handle(e && e.parameter ? e.parameter : {});
}

function doPost(e) {
  var p = {};
  try {
    if (e && e.postData && e.postData.contents) p = JSON.parse(e.postData.contents);
  } catch (err) {}
  // URLパラメータも合成（POST+クエリ両対応）
  if (e && e.parameter) for (var k in e.parameter) if (!(k in p)) p[k] = e.parameter[k];
  return handle(p);
}

function handle(p) {
  var action = p.action || 'data';
  try {
    if (action === 'ping')   return out({ ok: true, ping: 'pong', ver: 'token-336h-v1-c19-pllock-a7ph-lde1-dxg1', time: new Date().toISOString() }); // a7ph=bqGetDelivery/bqGetDeliveryOrdersを媒体(channel)別に（Uber Eats追加。『確定行がある店舗×月は速報を使わない』規則もチャネルごとに。これまでロケットナウだけの前提で、Uber Eatsを入れると合算・消失する状態だった・2026-12-19）／a7pg=PL書き込み入口7か所にwithPlLock_を追加（MF取込確定・仕入れ移動登録/取消/承認・スポット/借入連携・結合形式掃除。2026-11-20 PL整理①）／a7pf=a7pdの変数名の打ち間違い（LABOR_SPLIT_FROM→LABOR_SPLIT_FROM_）を修正（2026-11-19）。 a7pe=bqSyncSalesの応答(fact_daily_store)にlaborSplit（人件費splitを使えたか）を追加（2026-11-19）。 a7pd=fact_daily_storeの人件費（2026-10-01以降）をSupabase labor_split_dailyで上書き（bqFetchLaborSplit_。ポータル「経営」と同じ「その日に月給か」判定。10月本店のアルバイト→月給の人が社員側に入っていたずれを解消・取得失敗時は従来計算にフォールバック・2026-11-19）。 a7pc=getDataのkey='review'（口コミタブ）をスプレッドシート「口コミ推移ログ」からSupabase View google_review_log_v（Google Places API直結の正本・毎朝8時取得）の直読みに変更（fetchReviewLog_。列は旧シートと同じ8列なのでapp.js無変更。取得失敗時は従来どおりシートへフォールバック・2026-11-06）。 a7pb=reportDataBQ: 日報の前年比を「前年同月の第N週・同曜日」に統一（getPreviousYearComparableDate 共通関数・画像日報と同じ定義。比較対象が無い月は prevSales=null）・戻り値に prevCmp を追加（2026-11-06）。 a6p34=bqGetDeliveryOrdersに媒体(channel)列を追加（デリバリーの媒体別比較用・Uber Eats追加に備える・2026-10-06）。 a6p33=bqGetDeliveryOrdersのSQLで予約語ATをエイリアスに使っていたためBigQuery構文エラーになっていたのを修正（2026-10-06）。 a6p32=バージョン重複の解消（別セッションのbqDetailItemDailyForSync修正とデリバリー注文取得bqGetDeliveryOrdersが両方ともa6p31を名乗っていたため、本番がどちらを含むか判別できなくなっていた。両方を含む版・2026-10-06）。 a6p31=bqDetailItemDailyForSync追加（明細の日次分解・トークン認証・レーンP用・2026-10-05）。a6p30=costTransferList（🔀仕入れ移動モーダルの直近の移動履歴）にPLキャッシュ世代(bqCacheGen_('pl'))を使った10分キャッシュを追加（ユーザー報告「毎回読み込みが遅い」。DB_PLを変更する処理は全てbqSyncPL経由で既にこの世代を進めているため安全に流用できる・2026-10-05）。a6p29=仕入れ移動公開フォームのSupabase直結化（担当: Supabase化・2026-10-05）: costTransferPublicInfo/Submit/TokenOk_/notifyOrderLine_を削除（公開フォームはブラウザから直接Supabase/Edge Function cost-transfer-submitを叩くようになったためGAS側のこの経路は不要に）。costTransferItemsRaw_/ItemSave/ItemDelete/LinkInfo/LinkRegenerate/RequestsRaw_/PendingList/Approve/Rejectは中身をスプレッドシート読み書きからSUPABASE_URL/SUPABASE_SERVICE_KEY直読み書き（cost_transfer_items/cost_transfer_requests/app_secrets）に差し替え（ds_sessions向けsessionSupaPut_等と同じ既存パターン）。管理画面側のaction名・戻り値の形・ログイン/isAdmin認証は変更なし。品目の識別子がスプレッドシート行番号(row)からSupabaseのUUID(id)に変わったためapp.js側の対応箇所も合わせて変更（HANDOFF.md参照）。a6p28=smbcRemoveDupLines追加（smbcCardSeisanSyncの精算書二重計上を解消した際、2026-09以前に自動取込経路で既に入ってしまったsmbc-card:…sourceKeyの明細を削除するための一時運用関数。専用トークン認証・精算GAS sd_apiRemoveExternalLineへ中継・2026-10-01）。a6p4=bqGetReservationNamesにUser-Agent追加(2026-09-04)+bqFetchReservationRows_のORDER BY削除(92000行超でstatement timeout・2026-09-05)。a6p5=syncSeisanCategoriesToPlが店舗×月の同期結果を精算書側(sd_apiMarkPlSynced)へ書き戻すように追加（2026-09-05・業務委託精算書自動連携）。a6p6=dbPlDiag追加（実機E2E不一致の一時調査用）。a6p7=syncSeisanCategoriesToPlの対象店舗判定をseisan_target→seisan_pl_categories_targetに変更（運営委託費と経費PL反映を別々にON/OFFできるように・黒霧屋 新横浜対応）。a6p8=diagDepositsPerf追加（PayPay銀行取込46分化の原因切り分け用一時診断・2026-09-07）。a6p9=apiSetAdExclude追加（媒体販促費を手入力で確定させたあとPL画面だけ自動連携分を除外できるように・DB_広告除外設定シート新設・2026-09-07）。a6p10=importDepositsにLockServiceを追加（並行実行による入金二重計上バグを修正・2026-09-08）。a6p11=diagDepositDupScan追加（入金DBの重複行を行番号付きで列挙する読み取り専用診断・2026-09-08）。a6p12=cleanupDepositDuplicates追加（特定済み重複11件をユーザー承認のうえ削除・2026-09-08）。a6p13=cleanupDepositDuplicatesの認証をトークン→セッションに変更（トークン認証で原因不明のunauthorized・実行して重複11件×2シートの削除完了確認済み・2026-09-08）。a6p14=bqFetchReservationRows_をOFFSET(Rangeヘッダー)ページングからid（主キー・索引あり）によるkeysetページングに変更（rsv_reservationsが93000行超に増えOFFSET方式でも再度statement timeoutが発生したため・2026-09-05のORDER BY削除とは別問題＝あの時は無索引3列複合ソートが原因、今回はidという主キー＝索引ありの列でORDER BYするので同じ罠には当たらない。実測でOFFSET方式の同条件比1039ms→keyset方式299msを確認済み・2026-09-09）。a6p15=writeAccountCostToPl_の補助科目消失バグを修正（担当CからPL内訳UUID表示バグの申し送り。G列に冪等キー(noteTag)だけを書いていてsubAccountを一切保存していなかったため、補助科目の代わりにsourceKeyがそのまま表示されていた。列を増やすと他のPL自動連携が壊れるため増やさず、G列の値を「<subAccount>　<noteTag>」の複合形式にしてapp.js側で表示時に分離する方式に変更・2026-09-10）。a6p16=担当Cからの申し送り（続き83）対応の一時action追加・詳細は関数コメント参照・2026-09-10。a6p17=cleanupPlLegacyCombined_の結果をalert()ではなくスプレッドシートの新タブへ書き出すよう変更（コピーしづらいとのユーザー指摘対応・行番号つき）・2026-09-10。a6p18=fetchStoreDirectory_を実行内メモ化（PayPay銀行取込が2026-09-10に全店舗連鎖失敗した件の真因修正。importDeposits_locked_が入金DB既存行ごとにnormStoreName_→fetchStoreDirectory_→CacheService往復を繰り返し、入金DBが4800行超に増えた結果1回の取込で実測345秒かかりNode側5分タイムアウトで連鎖失敗していた。実行スコープ変数で1回だけ取得するよう変更・2026-09-11）。a6p19=判定_高速化検証と実装GO §2-1対応（担当A）: dataFreshness()をBigQuery全件スキャン＋スプレッドシート走査からkd_sync_status_v（新設ビュー）直読みへ置換（軽量化・D提案）。bqGetAdCost追加（stg_ad_cost読み取り・BQ_LOAD_TOKEN認証・レーンPのkd_pl広告費充填用）・2026-09-11。a6p20=bqLoadDeliveryOrders追加（デリバリー売上=ロケットナウ等の明細をBQ sales.stg_delivery_orderへMERGE投入。担当D・設計書_デリバリー売上取込_ロケットナウ_2026-09-11.md §3-1・実データ2本で検証済みのns-daily-import/tasks/delivery-sales.jsから呼ばれる想定）・2026-09-11。a6p21=a6p20で追加したbqLoadDeliveryOrders一式が、その後の別セッション経由のユーザー手動貼替（診断ボタン追加のための全文貼替）で編集画面から消失していたのをMac miniセッションが検知・再挿入（本番デプロイのアクティブバージョンには残っていたため実害は限定的だったが、次に貼替が起きると再度失われる状態だった）・2026-09-11。詳細はHANDOFF.md参照。a6p23=supaLoginを拡張（担当D・ユーザー要望「ポータルでアカウント発行したら役職ごとにダッシュボードにも自動で入れるようにしたい」）: アカウント管理シートに個別登録が無い統合アカウントは、ポータル側Supabase（users.role・user_stores→stores.name。SUPABASE_SERVICE_KEY使用）を正本にrole/storesを自動組み立てするportalAutoAccount_を追加。役職対応=CEO→社長・HQ→本部（全店固定）・TEAM→マネージャー・TENCHO/SHAIN→店舗（いずれもuser_stores基準の担当店舗のみ。0件なら非対応）・AL→非対応（従来どおり個別登録が必要）。シート個別登録がある場合はそちらを最優先（無変更）。PL等の機密タブは既存のROLE_TABS/ROLE_FEATURESが役職別に絞るため、この変換だけで店舗ロールはPL非表示のまま・2026-09-17 a6p24=cashReconRead/paymentDailyReplace/seisanCashSync追加（現金売上の月次照合＝レジ再取得との突合用の読み取りと、レジの正しい値へ店舗×日の売上（支払いDB1行）を書き換える修正用。専用トークン認証・書き換えは修正ログ付き・LockService・2026-09-26）。a6p25=smbcCardSeisanSync追加（SMBC GMO PAYMENT・N-Style分のカード売上/手数料を精算対象店舗の精算書へ明細追加。専用トークン認証・精算GAS sd_apiAddExternalLineへ中継・DB_PLへは書かない。振込明細書が月2回（前半1-15日・後半16日-末）発行されるためlines[].halfLabelで区別しsourceKey衝突を回避・2026-09-30）。a6p26=smbcCardSeisanSyncの対象店舗判定をseisan_target→seisan_pl_categories_targetに変更（ユーザー指摘「黒霧屋 新横浜もこれは対象」・a6p7と同じ理由で黒霧屋 新横浜を含める・2026-09-30）。a6p27=smbcCardSeisanSyncが精算GASへ渡すsd_apiAddExternalLineの引数にkubunを追加（ユーザー指摘「カード売上が変動費で入っている」。精算GAS側(v5.23)がkubun未指定時に常に'変動費'固定だったバグとセットで修正。カード売上='売上'・カード手数料='変動費'・2026-09-30）。
    if (action === 'plSeisanDiag') return out(plSeisanDiag(p)); // 運営委託費の二重計上診断（専用トークン認証・読み取り専用・一時的）
    if (action === 'dbPlDiag') return out(dbPlDiag(p)); // 2026-09-05一時追加: DB_PLシートの生データを店舗×月で確認（読み取り専用・原因特定でき次第削除）
    if (action === 'storeMapDiag') return out(storeMapDiag(p)); // DB_店舗ID対応とfact_daily_storeの店舗名突合診断（専用トークン認証・読み取り専用・一時的）
    if (action === 'roleDefDiag') return out(roleDefDiag(p)); // DB_権限定義シートの内容を返す（専用トークン認証・読み取り専用。2026-09-02追加）
    if (action === 'storeNameAudit') return out(storeNameAudit(p)); // BQミラー全8テーブルの店舗名をstore_aliasesと突合し未登録表記を洗い出す（専用トークン認証・読み取り専用。2026-08-28追加）
    if (action === 'detailVsDailyDiag') return out(detailVsDailyDiag(p)); // 明細分析とダッシュボードの売上・客数・組数の差を実測で突合（専用トークン認証・読み取り専用・一時的）
    if (action === 'bqPerfDiag') return out(bqPerfDiag(p)); // BQモード各アクションの所要時間計測（専用トークン認証・読み取り専用・一時的）
    if (action === 'dataKeysDiag') return out(dataKeysDiag(p)); // getData()が実際にどのキーを返すか確認（専用トークン認証・読み取り専用・一時的）
    if (action === 'mediaDateRangeDiag') return out(mediaDateRangeDiag(p)); // stg_media（媒体別日次）の最古/最新日付を確認（担当D依頼の前年比調査用・専用トークン認証・読み取り専用・一時的）
    if (action === 'rsvDateRangeDiag') return out(rsvDateRangeDiag_(p)); // stg_reservation（予約）の店舗別最新日付・件数を確認（専用トークン認証・読み取り専用。2026-08-31追加）
    if (action === 'syncSeisanFeeToPl') return out(withPlLock_(function () { return syncSeisanFeeToPl(p); })); // 運営委託費のPL自動連携（専用トークン認証・ログイン不要。2026-08-23追加）
    if (action === 'syncSeisanCategoriesToPl') return out(withPlLock_(function () { return syncSeisanCategoriesToPl(p); })); // 精算書の勘定科目→PL自動連携（専用トークン認証・ログイン不要。2026-08-31追加・A-9）
    if (action === 'syncSpotLaborToPl') return out(withPlLock_(function () { return syncSpotLaborToPl(p); })); // スポット人件費の月次PL自動連携（専用トークン認証・ログイン不要。2026-08-23追加）
    if (action === 'syncBankLoanToPl') return out(withPlLock_(function () { return syncBankLoanToPl(p); })); // 銀行借入 利息・元金のPL自動連携（専用トークン認証・ログイン不要。2026-08-26追加・A-5）
    if (action === 'bqLoadOrders') return out(bqLoadOrders(p)); // 明細のBQ投入（専用トークン認証・ログイン不要）
    if (action === 'bqLoadDeliveryOrders') return out(bqLoadDeliveryOrders(p)); // デリバリー売上(ロケットナウ等)のBQ投入（専用トークン認証・ログイン不要。2026-09-11・担当D）
    if (action === 'bqSetupSalesDataset') return out(bqSetupSalesDataset(p)); // salesデータセット作成（初回のみ・専用トークン認証）
    if (action === 'bqSyncSales') return out(bqSyncAllSales(p)); // 分析_日別店舗ほかのBQミラー（専用トークン認証・ログイン不要）
    if (action === 'bqDailyStoreForSync') return out(bqDailyStoreForSync(p)); // dash-sync用の軽量BQ問い合わせ（専用トークン認証・ログイン不要・スプレッドシート不使用）
    if (action === 'reportDataBQ') return out(reportDataBQ(p)); // Lark/Chatwork自動配信用の軽量レポート数値（専用トークン認証・ログイン不要・スプレッドシート不使用。2026-08-23追加）
    if (action === 'bqReconcileSales') return out(bqReconcileSales(p)); // BQとシートの突合（専用トークン認証・ログイン不要）
    if (action === 'cashReconRead') return out(cashReconRead(p)); // 現金売上照合用: 支払いDBの指定月の店舗×日の行を返す（専用トークン認証・読み取り専用）
    if (action === 'paymentDailyReplace') return out(paymentDailyReplace(p)); // レジの正しい値で支払いDBの店舗×日の1行を書き換え/追加（専用トークン認証・修正ログ付き・dryRun対応）
    if (action === 'seisanCashSync') return out(seisanCashSync(p)); // レジ照合で現金売上が修正された店舗の精算書「N月現金売上」行を更新（専用トークン認証。精算GAS sd_apiCashSyncへ中継）
    if (action === 'smbcCardSeisanSync') return out(smbcCardSeisanSync(p)); // SMBC GMO PAYMENTのカード売上・手数料を精算対象店舗の精算書へ追加（専用トークン認証・精算GAS sd_apiAddExternalLineへ中継。2026-09-30）
    if (action === 'smbcRemoveDupLines') return out(smbcRemoveDupLines(p)); // smbc-card:…sourceKeyの精算書二重計上明細を削除する一時運用関数（専用トークン認証・精算GAS sd_apiRemoveExternalLineへ中継。2026-10-01）
    if (action === 'bqSyncPL') return out(bqSyncPL(p)); // PL経費(DB_PL)のBQミラー同期（専用トークン認証・ログイン不要）
    if (action === 'writeAdCost') return out(withPlLock_(function () { return writeAdCost(p); })); // A-8: 広告費書き込み（invoices側ad-cost-reflectから・AD_COST_WRITE_TOKEN認証・ログイン不要。2026-08-31追加）
    if (action === 'writePlFee') return out(withPlLock_(function () { return writePlFee(p); }));
    if (action === 'repairPlAutoRows') return out(withPlLock_(function () { return repairPlAutoRows(p); })); // 2026-10-19: 請求書由来の自動行の作り直し（G列ずれの修復。AD_COST_WRITE_TOKEN認証） // A-8拡張: 勘定科目汎用のPL自動計上（invoices側pl-fee-reflectから・AD_COST_WRITE_TOKEN認証・ログイン不要。2026-09-01追加・設計書§5）
    if (action === 'bqSyncAdCost') return out(bqSyncAdCost(p)); // 💾広告費DBのBQミラー同期（専用トークン認証・ログイン不要。writeAdCostから毎回自動で呼ばれるほか単独でも可。2026-08-31追加・A-8）
    if (action === 'bqGetAdCost') return out(bqGetAdCost(p)); // stg_ad_costの読み取り（専用トークン認証・ログイン不要・サーバー間呼び出し専用）。レーンPのkd_pl広告費充填用。2026-09-11追加
    if (action === 'bqDetailItemDailyForSync') return out(bqDetailItemDailyForSync(p)); // 明細(商品・時間帯)の日次分解を返す読み取り専用（BQ_LOAD_TOKEN認証・レーンPのkd_detail_*用）。2026-10-05追加
    if (action === 'bqSyncReservation') return out(bqSyncReservation(p)); // 予約(stg_reservation)のBQミラー同期（専用トークン認証・ログイン不要。2026-08-28追加・A-6）
    if (action === 'perf') return out(perfDiag(p)); // パフォーマンス計測（専用トークン認証・ログイン不要・数字は返さず時間だけ）
    setupIfNeeded();
    if (action === 'login')  return out(login(p));
    if (action === 'supalogin') return out(supaLogin(p)); // 統合アカウント（Supabaseトークン）でログイン
    if (action === 'checkInvite')      return out(checkInvite(p));      // 招待リンクの確認（未ログイン）
    if (action === 'registerFromInvite') return out(registerFromInvite(p)); // 招待から自己登録（未ログイン）
    if (action === 'logout') return out(logout(p));
    if (action === 'saveArenaEvents') return out(saveArenaEvents(p)); // イベント自動取得（専用トークン認証・ログイン不要）
    // スマホ等から取込タスクを依頼するキュー（3アクションとも専用トークン認証・ログイン不要）
    if (action === 'queueTask')    return out(queueTask(p));    // スマホ側：タスクを依頼（TASK_QUEUE_TOKEN）
    if (action === 'queueStatus')  return out(queueStatus(p));  // スマホ側：直近の依頼状況（TASK_QUEUE_TOKEN）
    if (action === 'pendingTasks') return out(pendingTasks(p)); // Mac側：未処理を取得して受領済みに（BQ_LOAD_TOKEN）
    if (action === 'ackTask')      return out(ackTask(p));      // Mac側：完了/失敗を報告（BQ_LOAD_TOKEN）

    // ここから先はログイン必須
    var session = requireSession(p);
    // 2026-12-24: 社長・本部以外で担当店舗が空欄の人には、店のデータを返さない（実在しない店名を入れて絞る。知らない役職も絞る）
    if (['社長', '本部'].indexOf(String(session.role || '').trim()) < 0 && !String(session.stores || '').split(/[,、]/).join('').trim()) session.stores = '（担当店舗なし）';
    if (['社長', '本部', 'マネージャー', '店舗'].indexOf(String(session.role || '').trim()) < 0) return out(gaihanHandle_(action, p, session));
    // 2026-12-23: 削除・診断・PL再反映は社長・本部だけ
    if (['cleanupDepositDuplicates', 'diagDepositDupScan', 'diagDailyRange', 'diagDepositsPerf', 'refreshSpotPl'].indexOf(action) >= 0 && !isAdmin(session)) return out({ ok: false, error: 'この操作は社長・本部のみです' });
    if (action === 'version')  return out({ ok: true, version: dataVersion() }); // 軽量：変更検知用の署名だけ返す
    if (action === 'data')     return out(getData(p, session));
    if (action === 'depositCarry') return out(depositCarry(p, session)); // 入金の繰越（開始残高）だけ全期間で計算
    if (action === 'legacyDepositExport') return out(legacyDepositExport(p, session)); // 旧入金DB6列＋DB_入金備考の【読み取り専用】取り出し（社長・本部のみ。LegacyDepositExport.gs・銀行入金の正本化 段階3）
    if (action === 'bqDetail') return out(bqDetail(p, session)); // 明細分析：期間・店舗で絞ってBQ集計
    if (action === 'bqDailyStore') return out(bqDailyStore(p, session)); // 推移分析：分析_日別店舗のBQミラーを読む（データソース切替フラグ用）
    if (action === 'bqGetPL') return out(bqGetPL(p, session)); // PLタブ：DB_PLのBQミラーを読む（データソース切替フラグ用）
    if (action === 'bqGetSpot') return out(bqGetSpot(p, session)); // スポット人件費：DB_スポット人件費のBQミラーを読む（2026-08-23追加）
    if (action === 'bqGetLoanPrincipal') return out(bqGetLoanPrincipal(p, session)); // 簡易キャッシュフロー：DB_借入返済元金のBQミラーを読む（2026-08-26追加・A-5）
    if (action === 'saveSpotEntry') return out(saveSpotEntry(p, session)); // スポット人件費の保存（ID一致なら更新・無ければ追加）
    if (action === 'deleteSpotEntry') return out(deleteSpotEntry(p, session)); // スポット人件費の削除
    if (action === 'refreshSpotPl') return out(refreshSpotPl(p, session)); // スポット人件費→月次PLへ今すぐ反映（画面の更新ボタン用）
    if (action === 'bqGetDeposit') return out(bqGetDeposit(p, session)); // 入金管理タブ：入金DBのBQミラーを読む（データソース切替フラグ用）
    if (action === 'bqGetMedia') return out(bqGetMedia(p, session)); // 媒体別日次：媒体別DBのBQミラーを読む（ログイン直後の同期エラー対策・2026-08-23追加）
    if (action === 'bqGetDelivery') return out(bqGetDelivery(p, session)); // デリバリー売上(ロケットナウ等)をstg_delivery_orderから店舗×日で集計・媒体名'ロケットナウ'として返す（2026-09-14追加・指示書_デリバリー売上取込_担当別）
    if (action === 'bqGetDeliveryOrders') return out(bqGetDeliveryOrders(p, session)); // デリバリー分析タブ用: stg_delivery_orderの注文明細（時刻・注文内容つき）を返す。bqGetDeliveryと同じ店舗スコープ制限（2026-10-06追加）
    if (action === 'diagDeliverySettlementBreakdown') return out(diagDeliverySettlementBreakdown(p, session)); // 一時診断: 精算内訳(クーポン/消費税/手数料割引込み)の差異調査（2026-09-15・読み取り専用）
    if (action === 'bqGetReservation') return out(bqGetReservation(p, session)); // 予約タブ：stg_reservationのBQミラーを読む（2026-08-28追加・A-6）
    if (action === 'bqGetReservationNames') return out(bqGetReservationNames(p, session)); // 予約詳細：お客様名を都度Supabaseから取得（ログイン必須・店舗スコープ制限。2026-08-31追加・A-6 Phase2）
    if (action === 'bqGetSeatMaster') return out(bqGetSeatMaster(p, session)); // 予約タブ：店舗ごとの卓一覧（DB_席マスタ）を読む（2026-08-28追加・A-6）
    if (action === 'dataFreshness') return out(dataFreshness(p, session)); // データ最新日・BQ同期時刻の表示用（実装指示書_ダッシュボード高速化タスク1・2026-08-23追加）
    if (action === 'bootstrap') return out(bootstrapDashboard_(p, session)); // W1: 初回表示のGAS往復10回→1回に集約（実装指示書_表示集計層kdと高速化実行計画§10.1 W1・2026-09-02追加）
    if (action === 'accounts') return out(listAccounts(session));
    if (action === 'saveAccount')   return out(saveAccount(p, session));
    if (action === 'deleteAccount') return out(deleteAccount(p, session));
    if (action === 'saveTargets') return out(saveTargets(p, session)); // 目標（日別売上＋月次）保存
    if (action === 'saveTargetDay') return out(saveTargetDay(p, session)); // 日別売上目標を1日だけ修正
    if (action === 'saveEvent')   return out(saveEvent(p, session));   // イベント保存
    if (action === 'deleteEvent') return out(deleteEvent(p, session)); // イベント削除
    if (action === 'importDeposits') return out(importDeposits(p, session)); // 口座CSVの入金取込（入金管理タブ）
    if (action === 'diagDepositsPerf') return out(diagDepositsPerf_(p, session)); // 一時診断: importDepositsの遅延切り分け（2026-09-07・書き込みなし）
    if (action === 'diagDepositDupScan') return out(diagDepositDupScan_(p, session)); // 一時診断: 入金DBの重複行を行番号付きで列挙（2026-09-08・読み取り専用）
    if (action === 'diagDailyRange') return out(diagDailyRange_(p, session)); // 一時診断: 推移分析「年初来でも3ヶ月分しか出ない」の原因切り分け。dailyシートの最古/最新日付・件数のみ返す（2026-09-11・読み取り専用）
    if (action === 'cleanupDepositDuplicates') return out(cleanupDepositDuplicates_(p, session)); // 2026-09-08一時対応: 特定済みの重複11件をユーザー承認のうえ削除（セッション認証・1回きりの想定。当初トークン認証で原因不明のunauthorizedが出たためセッション認証に変更）
    if (action === 'cleanupPlLegacyCombined') return out(withPlLock_(function () { return cleanupPlLegacyCombined_(p, session); })); // 2026-09-10一時対応: 勘定科目/補助科目が分離される前の結合形式のまま計上されていた9件をユーザー承認のうえ削除（担当Cからの申し送り・続き83。dryRun既定true・読み取りのみ）
    if (action === 'savePlEntries') return out(withPlLock_(function () { return savePlEntries(p, session); })); // PL経費の手入力（PL管理システム＋DB_PL両反映）
    if (action === 'setAdExclude') return out(apiSetAdExclude(p, session)); // 広告費（自動連携）をPL表示だけから除外する設定（2026-09-07追加）
    if (action === 'savePlBulk') return out(withPlLock_(function () { return savePlBulk(p, session); })); // PL経費の期間一括計上（例: 家賃を12ヶ月分）
    if (action === 'costTransferList') return out(costTransferList(p, session)); // 店舗間仕入れ移動：一覧取得（2026-09-23追加）
    if (action === 'costTransferAdd') return out(withPlLock_(function () { return costTransferAdd(p, session); })); // 店舗間仕入れ移動：登録
    if (action === 'costTransferCancel') return out(withPlLock_(function () { return costTransferCancel(p, session); })); // 店舗間仕入れ移動：取り消し
    if (action === 'costTransferItemList') return out(costTransferItemList(p, session)); // 仕入れ移動：品目マスタ一覧（2026-10-02追加）
    if (action === 'costTransferItemSave') return out(costTransferItemSave(p, session)); // 仕入れ移動：品目マスタ登録/更新
    if (action === 'costTransferItemDelete') return out(costTransferItemDelete(p, session)); // 仕入れ移動：品目マスタ削除
    if (action === 'costTransferLinkInfo') return out(costTransferLinkInfo(p, session)); // 仕入れ移動：公開リンクの現在のトークン確認
    if (action === 'costTransferLinkRegenerate') return out(costTransferLinkRegenerate(p, session)); // 仕入れ移動：公開リンクの再発行（旧リンクは即失効）
    if (action === 'costTransferPendingList') return out(costTransferPendingList(p, session)); // 仕入れ移動：承認待ち申請一覧
    if (action === 'costTransferApprove') return out(withPlLock_(function () { return costTransferApprove(p, session); })); // 仕入れ移動：申請を承認（DB_PLへ反映）
    if (action === 'costTransferReject') return out(costTransferReject(p, session)); // 仕入れ移動：申請を却下
    if (action === 'mfConfirmImport') return out(withPlLock_(function () { return mfConfirmImport(p, session); })); // MF取込：プレビューで確定した行をDB_PLへ反映
    if (action === 'saveAdFee') return out(saveAdFee(p, session)); // 広告費の手入力（管理シート💾広告費DBへupsert）
    if (action === 'saveAdSales') return out(saveAdSales(p, session)); // 売上・反響の手入力（管理シート💾売上DBへupsert）
    if (action === 'importReservations') return out(importReservations(p, session)); // 予約CSV取込（管理シート💾予約DBへ追記）
    if (action === 'saveTanka')   return out(saveTanka(p, session));   // 単価設定の保存（管理シート⚙単価設定へupsert。2026-08-30追加）
    if (action === 'deleteTanka') return out(deleteTanka(p, session)); // 単価設定の削除（2026-08-30追加）
    if (action === 'saveMediaFee')   return out(saveMediaFee(p, session));   // 媒体手数料設定の保存（管理シート⚙媒体手数料設定へupsert。A-6 Phase2・2026-08-31追加）
    if (action === 'deleteMediaFee') return out(deleteMediaFee(p, session)); // 媒体手数料設定の削除（A-6 Phase2・2026-08-31追加）
    if (action === 'saveDepNote') return out(saveDepNote(p, session)); // 入金備考の保存（社長・本部のみ）
    if (action === 'setPlTaxRate') return out(setPlTaxRate(p, session)); // 簡易キャッシュフローの法人税率設定（社長・本部のみ。2026-08-26追加・A-5）
    if (action === 'saveWeekly')   return out(saveWeekly(p, session));   // 週報の提出・更新
    if (action === 'saveFeedback') return out(saveFeedback(p, session)); // 週報へのフィードバック
    if (action === 'createInvite') return out(createInvite(p, session)); // 招待リンク発行（社長・本部）
    return out({ ok: false, error: 'unknown action: ' + action });
  } catch (err) {
    return out({ ok: false, error: String(err && err.message || err) });
  }
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ================== 初期セットアップ ==================

function setupIfNeeded() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  weeklySheets_();          // 週報・回答・FB・招待
  weeklyTemplateSheet_();   // 週報フォーマット（社長が編集する場所）
  roleDefSheet_();          // 役職・権限ごとの既定（表示タブ・使える機能）
  depNoteSheet_();          // 入金備考
  seatMasterSheet_();       // 予約タブ：店舗ごとの卓（テーブル）一覧（2026-08-28追加・A-6）
  storeHoursSheet_();       // 予約タブ：店舗ごとの営業時間（2026-08-28追加・A-6）

  // アカウントシート
  var acc = ss.getSheetByName('アカウント');
  if (!acc) {
    acc = ss.insertSheet('アカウント');
    acc.getRange(1, 1, 1, 8).setValues([[
      'ログインID', 'パスワード', '表示名', '権限', '担当店舗', '有効', 'メモ', '表示タブ'
    ]]).setFontWeight('bold').setBackground('#efe9dd');
    acc.getRange(2, 1, 4, 7).setValues([
      ['shacho',  'tori2026',  '社長',            '社長',       '全店', 'TRUE', '全店舗・全機能・アカウント発行'],
      ['honbu',   'torihq',    '本部 経営管理部',  '本部',       '全店', 'TRUE', '全店舗・全機能・アカウント発行'],
      ['yokohama','toriarea',  '横浜エリアMG',     'マネージャー', '鶏武者 新横浜, 鶏武者 川崎店, 黒霧屋 新横浜', 'TRUE', '担当店舗のみ・店舗間比較あり'],
      ['shiba',   'torishiba', '芝の鳥一代',       '店舗',       '芝の鳥一代', 'TRUE', '自店のみ']
    ]);
    acc.setColumnWidths(1, 8, 150);
  } else if (String(acc.getRange(1, 8).getValue()) === '') {
    // 既存シートに「表示タブ」列が無ければ見出しを追加（アカウント管理画面から編集できる）
    acc.getRange(1, 8).setValue('表示タブ').setFontWeight('bold').setBackground('#efe9dd');
    acc.getRange(1, 8).setNote('空欄＝権限の既定（店舗はPL・広告管理が非表示）。\n表示したいタブだけをカンマ区切りで指定（例: ダッシュボード,推移分析,口コミ）。\n通常はダッシュボードの「アカウント管理」画面のチェックボックスから設定してください。');
  }
  // K列「メール」（統合アカウントのメールアドレス。SSOログインの突き合わせに使う）
  if (acc && String(acc.getRange(1, 11).getValue()) === '') {
    acc.getRange(1, 11).setValue('メール').setFontWeight('bold').setBackground('#efe9dd');
    acc.getRange(1, 11).setNote('統合アカウント（ポータル/日報）のメールアドレス。\nここに入れると「統合アカウントでログイン」でこの行の権限が使えます。\n空欄＝統合ログイン不可（従来のID/PWのみ）。');
  }
  // L列「担当媒体」（権限「外販」のアカウントに、見せてよい媒体名を入れる）
  if (acc && String(acc.getRange(1, 12).getValue()) === '') {
    acc.getRange(1, 12).setValue('担当媒体').setFontWeight('bold').setBackground('#efe9dd');
    acc.getRange(1, 12).setNote('権限が「外販」のアカウントで使います。\n分析_媒体別日次シートの媒体名をそのまま入れてください（例: Ring-style）。\n複数ある場合はカンマ区切り（例: Ring-style, いちご屋）。');
  }

  // 接続設定シート（既定は実シート名に合わせてある）
  var conf = ss.getSheetByName('接続設定');
  if (!conf) conf = ss.insertSheet('接続設定');

  // 空（データ行なし）なら初期値を書き込む。既存の空タブが放置されていた場合もここで埋まる。
  if (conf.getLastRow() < 2) {
    conf.getRange(1, 1, 1, 4).setValues([[
      'キー', 'シート名', '有効', '説明'
    ]]).setFontWeight('bold').setBackground('#efe9dd');
    conf.getRange(2, 1, 5, 4).setValues([
      ['daily',   '分析_日別店舗',   'TRUE', '日別×店舗の売上・原価・人件費・現金（必須）'],
      ['media',   '分析_媒体別日次', 'TRUE', '媒体別の売上・客数'],
      ['deposit', '入金DB',         'TRUE', '入金の記録'],
      ['review',  '口コミ推移ログ',   'TRUE', 'Google口コミのスナップショット'],
      ['ad',      '広告DB',         'FALSE', '広告費（シートを作ったらTRUEに）']
    ]);
    conf.setColumnWidths(1, 4, 170);
  } else {
    // 旧バージョンで作られた古いシート名を自動修正（該当キーのみ）
    var fix = { media: '分析_媒体別日次', review: '口コミ推移ログ' };
    var oldName = { media: '媒体別DB', review: '口コミログ' };
    var cv = conf.getRange(2, 1, conf.getLastRow() - 1, 2).getValues();
    var hasDinii = false;
    for (var i = 0; i < cv.length; i++) {
      var key = String(cv[i][0]).trim();
      if (key === 'dinii') hasDinii = true;
      if (fix[key] && String(cv[i][1]).trim() === oldName[key]) {
        conf.getRange(i + 2, 2).setValue(fix[key]);
      }
    }
    // ダイニー来店アンケートの配信行が無ければ自動追加（シートが存在する場合のみ有効化）
    if (!hasDinii) {
      var diniiOn = ss.getSheetByName('ダイニーDB') ? 'TRUE' : 'FALSE';
      conf.getRange(conf.getLastRow() + 1, 1, 1, 4).setValues([
        ['dinii', 'ダイニーDB', diniiOn, 'ダイニー来店アンケート（また来たい点数）']
      ]);
    }
  }

  // 広告費入力シート（DB_広告）。無ければテンプレートを自動作成。
  // 入力後「確認」列にチェックを入れた行だけがダッシュボードに反映される。
  var adSh = ss.getSheetByName('DB_広告');
  if (!adSh) {
    adSh = ss.insertSheet('DB_広告');
    adSh.getRange(1, 1, 1, 6).setValues([['日付', '店舗名', '媒体', '広告費', '確認', 'メモ']])
      .setFontWeight('bold').setBackground('#efe9dd');
    adSh.getRange(2, 5, 999, 1).insertCheckboxes();
    adSh.setFrozenRows(1);
    adSh.setColumnWidths(1, 6, 120);
  }

  // 広告効果入力シート（DB_広告効果）。無ければテンプレートを自動作成。
  // アクセス数・ネット予約を入れると、ダッシュボード側で CVR・CPA・予想売上・想定ROAS を自動計算。
  var fxSh = ss.getSheetByName('DB_広告効果');
  if (!fxSh) {
    fxSh = ss.insertSheet('DB_広告効果');
    fxSh.getRange(1, 1, 1, 8).setValues([['年月', '店舗名', '媒体', 'アクセス数', 'ネット予約組数', 'ネット予約人数', '電話数', 'メモ']])
      .setFontWeight('bold').setBackground('#efe9dd');
    fxSh.getRange('A1').setNote(
      '1行＝年月×店舗×媒体。\n' +
      '・年月: 2026/07 の形式（2026/07/01でも可）\n' +
      '・通常は管理シート（💾売上DB）に入力すればOK。GASが直接読むためこのシートは予備\n' +
      '・CVR・CPA・予想売上はダッシュボード側で自動計算（入力不要）'
    );
    fxSh.setFrozenRows(1);
    fxSh.setColumnWidths(1, 8, 120);
  }

  // 設定単価シート（DB_単価設定）。無ければテンプレートを自動作成。
  // 予想売上＝ネット予約人数×設定単価。
  var tkSh = ss.getSheetByName('DB_単価設定');
  if (!tkSh) {
    tkSh = ss.insertSheet('DB_単価設定');
    tkSh.getRange(1, 1, 1, 4).setValues([['店舗名', '媒体', '設定単価', 'メモ']])
      .setFontWeight('bold').setBackground('#efe9dd');
    tkSh.getRange('A1').setNote(
      '店舗×媒体ごとの想定客単価（円）。\n' +
      '・店舗名を空欄＝全店共通、媒体を空欄＝その店舗の全媒体に適用\n' +
      '・予想売上＝ネット予約人数×設定単価'
    );
    tkSh.setFrozenRows(1);
    tkSh.setColumnWidths(1, 4, 130);
  }

  // PL経費入力シート（DB_PL）。無ければテンプレートを自動作成。
  // 1行＝年月×店舗×勘定科目×補助科目。区分: F=仕入れ/L=人件費/A=広告/R=家賃/O=他
  // 補助科目（G列）は2026-08-23追加。既存行は空欄=補助科目なし（一意キーは年月×店舗×勘定科目×補助科目）。
  var plSh = ss.getSheetByName('DB_PL');
  if (!plSh) {
    plSh = ss.insertSheet('DB_PL');
    plSh.getRange(1, 1, 1, 7).setValues([['年月', '店舗名', '勘定科目', '区分', '金額', 'メモ', '補助科目']])
      .setFontWeight('bold').setBackground('#efe9dd');
    plSh.getRange('A1').setNote(
      '月次経費を1行ずつ入力してください。\n' +
      '・年月: 2026/07 の形式（2026/07/01でも可）\n' +
      '・店舗名: 分析_日別店舗と同じ表記（空欄＝全社共通経費）\n' +
      '・勘定科目: 家賃／水道光熱費／消耗品費／支払手数料 など自由\n' +
      '・区分: F=仕入れ / L=人件費 / A=広告 / R=家賃 / O=他\n' +
      '・金額: 数値（円）\n' +
      '・補助科目（任意）: 勘定科目の内訳。空欄なら補助科目なし扱い\n' +
      '※売上・仕入・人件費・広告費（DB_広告）は自動連携。ここに入れたF/L/Aは自動分に加算されます。'
    );
    // 区分列にプルダウン（F/L/A/R/O）
    var rule = SpreadsheetApp.newDataValidation().requireValueInList(['F', 'L', 'A', 'R', 'O'], true).setAllowInvalid(true).build();
    plSh.getRange(2, 4, 999, 1).setDataValidation(rule);
    plSh.setFrozenRows(1);
    plSh.setColumnWidths(1, 7, 130);
  } else if (plSh.getRange('G1').getValue() === '') {
    // 既存の本番シート向けの一回きりの移行: G列（補助科目）ヘッダーだけ追加する。
    // データ行は一切触らない（既存行はG列が空欄のまま＝補助科目なし、という約束を壊さない）。
    plSh.getRange('G1').setValue('補助科目').setFontWeight('bold').setBackground('#efe9dd');
    plSh.setColumnWidth(7, 130);
  }

  // スポット人件費（DB_スポット人件費）。無ければ雛形を自動作成（2026-08-23追加）。
  // 列: 日付／店舗名／区分／金額／人数／メモ／入力者／入力日時／ID。
  // I列（ID）はBigQueryミラー対象外（saveSpotEntry/deleteSpotEntryの検索キーとしてのみ使う）。
  var spotSh = ss.getSheetByName('DB_スポット人件費');
  if (!spotSh) {
    spotSh = ss.insertSheet('DB_スポット人件費');
    spotSh.getRange(1, 1, 1, 9).setValues([['日付', '店舗名', '区分', '金額', '人数', 'メモ', '入力者', '入力日時', 'ID']])
      .setFontWeight('bold').setBackground('#efe9dd');
    spotSh.getRange('A1').setNote(
      'タイミー等の単発人件費を1行ずつ記録します（ダッシュボードのPLタブ「＋スポット人件費」から自動で追記されます）。\n' +
      '・日付: 勤務日\n・店舗名: 分析_日別店舗と同じ表記\n・区分: タイミー／その他\n・金額: 数値（円）\n' +
      '・人数: 任意\n・入力者/入力日時/ID: 画面から保存すると自動で入る（手で消さないこと）'
    );
    spotSh.setFrozenRows(1);
    spotSh.setColumnWidths(1, 9, 120);
  }

  // 仕入れ移動品目マスタ（DB_仕入れ移動品目マスタ）。無ければ雛形を自動作成（2026-10-02追加・
  // 現場向け公開フォーム対応）。列: 品名／単価／有効。公開フォームの品目プルダウン・単価自動計算の元データ。
  var ctItemSh = ss.getSheetByName('DB_仕入れ移動品目マスタ');
  if (!ctItemSh) {
    ctItemSh = ss.insertSheet('DB_仕入れ移動品目マスタ');
    ctItemSh.getRange(1, 1, 1, 3).setValues([['品名', '単価', '有効']])
      .setFontWeight('bold').setBackground('#efe9dd');
    ctItemSh.getRange('A1').setNote(
      '店舗間の仕入れ移動フォーム（現場向け公開リンク）で選べる品目と単価です。\n' +
      '・品名: フォームのプルダウンに表示される名前\n・単価: 数値（円）。数量と掛けて金額を自動計算\n' +
      '・有効: FALSEにすると公開フォームの選択肢から消えます（行の削除はしなくてよい）'
    );
    ctItemSh.setFrozenRows(1);
    ctItemSh.setColumnWidths(1, 3, 150);
  }

  // 仕入れ移動申請（DB_仕入れ移動申請）。無ければ雛形を自動作成（2026-10-02追加）。
  // 現場の公開フォームからの送信は、ここへpending状態で1行追加されるだけでDB_PLには一切触れない。
  // 社長・本部が承認（costTransferApprove）して初めてDB_PLへ反映される（costTransferWriteRow_経由）。
  var ctReqSh = ss.getSheetByName('DB_仕入れ移動申請');
  if (!ctReqSh) {
    ctReqSh = ss.insertSheet('DB_仕入れ移動申請');
    ctReqSh.getRange(1, 1, 1, 11).setValues([['申請ID', '申請日時', '移動日', '移動元店舗', '移動先店舗', '明細JSON', '合計金額', 'メモ', 'ステータス', '承認者', '承認日時']])
      .setFontWeight('bold').setBackground('#efe9dd');
    ctReqSh.getRange('A1').setNote(
      '現場向け公開フォーム（?transferForm=トークン）からの送信を記録します。\n' +
      '・ステータス: pending（承認待ち）／approved（承認済み・DB_PLへ反映済み）／rejected（却下）\n' +
      '・明細JSON: [{name,qty,unitPrice,amount}] の配列。承認時にこの明細の数だけDB_PLへ行を追加します\n' +
      '・手で編集しないでください（ステータスの不整合の原因になります。却下・取り消しは管理画面から行ってください）'
    );
    ctReqSh.setFrozenRows(1);
    ctReqSh.setColumnWidths(1, 11, 130);
  }

  // 借入返済元金（DB_借入返済元金）。無ければ雛形を自動作成（2026-08-26追加・A-5）。
  // ns-info-system（F-8）の返済データビューから毎日自動同期される（syncBankLoanToPl_）。
  // 手入力欄ではない（画面から編集する機能は無い・DB_PLへは書かず、簡易キャッシュフロー
  // セクションの表示計算だけに使う。元金をPL費用に含めない設計のため専用シートに分離）。
  var loanSh = ss.getSheetByName('DB_借入返済元金');
  if (!loanSh) {
    loanSh = ss.insertSheet('DB_借入返済元金');
    loanSh.getRange(1, 1, 1, 5).setValues([['年月', '店舗', '法人', '元金額', 'メモ']])
      .setFontWeight('bold').setBackground('#efe9dd');
    loanSh.getRange('A1').setNote(
      '銀行借入の返済元金を年月×店舗で記録します（ns-info-systemの返済データから毎日自動同期・手入力不可）。\n' +
      '・年月: YYYY-MM形式\n・店舗: 空欄=全社共通\n・法人: 借入している法人名\n・元金額: 数値（円）'
    );
    loanSh.setFrozenRows(1);
    loanSh.setColumnWidths(1, 5, 130);
  }

  // 補助科目マスタ（DB_補助科目）。無ければ雛形を自動作成（2026-08-23追加）。
  // 列: 勘定科目／補助科目／表示順／有効。入力画面の「＋新しい補助科目を追加」でも自動的に行が増える
  // （ensureSubItemMaster_参照）。ここでは空の雛形だけ作る（初期の種は運用しながら育てる）。
  var subSh = ss.getSheetByName('DB_補助科目');
  if (!subSh) {
    subSh = ss.insertSheet('DB_補助科目');
    subSh.getRange(1, 1, 1, 4).setValues([['勘定科目', '補助科目', '表示順', '有効']])
      .setFontWeight('bold').setBackground('#efe9dd');
    subSh.getRange('A1').setNote(
      '勘定科目ごとの補助科目（内訳）のマスタです。\n' +
      '・勘定科目: DB_PLで使っている勘定科目名と同じ表記\n' +
      '・補助科目: 例）水道光熱費 → 電気料金／ガス料金／水道料金\n' +
      '・表示順: 数値（空欄可・小さい順に表示）\n' +
      '・有効: FALSE にするとプルダウンの候補から外れる（行は消さない）\n' +
      '※PL入力画面で新しい補助科目をその場入力すると、この一覧に自動で追加されます。'
    );
    subSh.setFrozenRows(1);
    subSh.setColumnWidths(1, 4, 150);
  }

  // MF科目対応マスタ（DB_科目対応）。無ければ雛形を自動作成（2026-08-24追加・MF取込用）。
  // 列: MF勘定科目／MF補助科目／内部勘定科目／内部補助科目／区分／取込対象外。
  // MF補助科目が空欄の行＝その勘定科目の「その他一括（内訳を追わない）」の既定マッピング。
  // MF取込プレビューで未対応科目を解決すると、この一覧に自動で追加される（mfConfirmImport参照）。
  var mfCatSh = ss.getSheetByName('DB_科目対応');
  if (!mfCatSh) {
    mfCatSh = ss.insertSheet('DB_科目対応');
    mfCatSh.getRange(1, 1, 1, 6).setValues([['MF勘定科目', 'MF補助科目', '内部勘定科目', '内部補助科目', '区分', '取込対象外']])
      .setFontWeight('bold').setBackground('#efe9dd');
    mfCatSh.getRange('A1').setNote(
      'マネーフォワード試算表CSV取込（📥 MF取込）が科目名を解決するためのマスタです。\n' +
      '・MF勘定科目／MF補助科目: CSVそのままの表記（MF補助科目が空欄＝取引先名や部門コード等を無視して勘定科目に一括計上する既定行）\n' +
      '・内部勘定科目／内部補助科目: ダッシュボードのDB_PLに書き込む科目名\n' +
      '・区分: F=仕入れ / L=人件費 / A=広告 / R=家賃 / O=他\n' +
      '・取込対象外: TRUEにすると、この科目は取込時に無視されます（人件費・売上等、既に自動連携済みの科目に使用）\n' +
      '※取込プレビュー画面で未対応科目を解決すると、この一覧に自動で追加されます。'
    );
    mfCatSh.setFrozenRows(1);
    mfCatSh.setColumnWidths(1, 6, 150);
  }

  // 祝日シート（DB_祝日）。無ければ雛形を作成。
  // ダッシュボードは2027年まで祝日を内蔵済み。2028年以降はこのシートに日付を足すだけで
  // カレンダー表示（曜日の赤字・曜日別比較の「祝」分離）に反映される。
  var holSh = ss.getSheetByName('DB_祝日');
  if (!holSh) {
    holSh = ss.insertSheet('DB_祝日');
    holSh.getRange(1, 1, 1, 2).setValues([['日付', '名称（任意）']])
      .setFontWeight('bold').setBackground('#efe9dd');
    holSh.getRange('A1').setNote(
      '土日以外の祝日をここに1行ずつ入力してください。\n' +
      '・日付: 2028/1/1 の形式（2028-01-01 や 2028年1月1日 でも可）\n' +
      '・名称: 任意（元日・成人の日 など。空欄でも動きます）\n' +
      '※ダッシュボードは2027年まで内蔵済み。2028年以降の分をここに足せば自動で反映されます。\n' +
      '※振替休日・国民の休日も1行として入れてください。'
    );
    holSh.setFrozenRows(1);
    holSh.setColumnWidths(1, 2, 160);
  }

  // 媒体分類シート（DB_媒体分類）。無ければ雛形を作成。
  // ダッシュボードの「媒体別売上」パネルを 入店用途別／営業区分別 に切り替えたときの分類ルール。
  // 未設定の媒体は名前から自動判定（フリー→フリー、外販/テイクアウト→外販、他→予約 ／ ランチ→ランチ、ディナー→ディナー、他→未分類）
  var mcSh = ss.getSheetByName('DB_媒体分類');
  if (!mcSh) {
    mcSh = ss.insertSheet('DB_媒体分類');
    mcSh.getRange(1, 1, 1, 4).setValues([['媒体', '入店用途', '営業区分', 'メモ']])
      .setFontWeight('bold').setBackground('#efe9dd');
    mcSh.getRange(2, 1, 9, 4).setValues([
      ['Live GATE',   '外販',       '', ''],
      ['Peevo',       '外販',       '', ''],
      ['Ring-style',  '外販',       '', ''],
      ['いちご屋',     '外販',       '', ''],
      ['フリー',       'フリー',     '', ''],
      ['リピーター',   'リピーター',  '', ''],
      ['鍋倉',         'リピーター',  '', ''],
      ['キュア鍋',     'リピーター',  '', ''],
      ['本店パス',     '他店パス',    '', '']
    ]);
    mcSh.getRange('A1').setNote(
      '媒体別売上シート（分析_媒体別日次）の媒体名ごとに、入店用途と営業区分を設定します。\n' +
      '・媒体: 分析_媒体別日次の媒体列と同じ表記\n' +
      '・入店用途: 予約／フリー／外販／リピーター／他店パス など自由（載っていない媒体は「予約」）\n' +
      '・営業区分: 空欄なら自動判定（媒体名に「ランチ」→ランチ、他→ディナー）。固定したい時だけ入力\n' +
      '※行を足す・直すだけで分類を変えられます。'
    );
    mcSh.setFrozenRows(1);
    mcSh.setColumnWidths(1, 4, 150);
  }

  // 店舗ID対応シート（DB_店舗ID対応）。無ければ雛形を作成。
  // BigQueryの明細（Dinii）は店舗が「店舗ID(長い文字列)」で入っているため、店舗名に変換する対応表。
  var sidSh = ss.getSheetByName('DB_店舗ID対応');
  if (!sidSh) {
    sidSh = ss.insertSheet('DB_店舗ID対応');
    sidSh.getRange(1, 1, 1, 2).setValues([['店舗ID', '店舗名']])
      .setFontWeight('bold').setBackground('#efe9dd');
    // いま入っている1店舗ぶんのIDを先頭に入れておく（店舗名は入力してください）
    sidSh.getRange(2, 1, 1, 2).setValues([['f50fda5d-ac82-4ae4-ac35-fbb67fd7ca43', '']]);
    sidSh.getRange('A1').setNote(
      'BigQueryの明細（Dinii出数）の店舗IDと、表示用の店舗名の対応表です。\n' +
      '・店舗ID: Diniiの生データに入っている長い文字列（例 f50fda5d-...）\n' +
      '・店舗名: 分析_日別店舗と同じ表記（例 芝の鳥一代）\n' +
      '※店舗を追加するたびに1行足せば、明細分析タブに店舗名で表示されます。'
    );
    sidSh.setFrozenRows(1);
    sidSh.setColumnWidths(1, 1, 320); sidSh.setColumnWidths(2, 1, 160);
  }

  // 目標シート（DB_目標＝日別売上目標／DB_目標月次＝月次目標）。ダッシュボードの目標管理タブから入力される。
  var tgSh = ss.getSheetByName('DB_目標');
  if (!tgSh) {
    tgSh = ss.insertSheet('DB_目標');
    tgSh.getRange(1, 1, 1, 3).setValues([['日付', '店舗名', '売上目標']])
      .setFontWeight('bold').setBackground('#efe9dd');
    tgSh.getRange('A1').setNote('日別の売上目標。通常はダッシュボードの「目標管理」タブ →「✎ 目標を入力」から設定してください（昨年同週同曜日の売上を見ながら入力できます）。');
    tgSh.setFrozenRows(1); tgSh.setColumnWidths(1, 3, 130);
  }
  var tgmSh = ss.getSheetByName('DB_目標月次');
  if (!tgmSh) {
    tgmSh = ss.insertSheet('DB_目標月次');
    tgmSh.getRange(1, 1, 1, 7).setValues([['年月', '店舗名', 'PA人件費率', '社員人件費率', '仕入原価率', 'ダイニー点数', '口コミ件数']])
      .setFontWeight('bold').setBackground('#efe9dd');
    tgmSh.getRange('A1').setNote('月次目標（1行＝年月×店舗）。人件費率・仕入原価率は「売上に対する％」（例 20 = 20%）。口コミ件数は「その月に増やす件数」。ダッシュボードの「目標管理」タブから入力できます。');
    tgmSh.setFrozenRows(1); tgmSh.setColumnWidths(1, 7, 110);
  }
  // イベントシート（DB_イベント）。対象店舗にチェック（カンマ区切りで保存）した店舗の画面にだけ表示される。
  var evSh = ss.getSheetByName('DB_イベント');
  if (!evSh) {
    evSh = ss.insertSheet('DB_イベント');
    evSh.getRange(1, 1, 1, 6).setValues([['ID', '日付', 'イベント名', '会場', '対象店舗', 'メモ']])
      .setFontWeight('bold').setBackground('#efe9dd');
    evSh.getRange('A1').setNote('横浜アリーナ・日産スタジアム等のイベント情報。対象店舗（カンマ区切り）に入っている店舗のダッシュボード・目標管理にだけ表示されます（空欄＝全店向け）。通常はダッシュボードの「目標管理」タブ→「＋イベント追加」から入力してください。');
    evSh.setFrozenRows(1); evSh.setColumnWidths(1, 6, 130); evSh.setColumnWidths(5, 1, 260);
  }
  // 会場→対象店舗の対応表（DB_会場店舗）。自動取得したイベント（横浜アリーナ等）の対象店舗をここから自動付与。
  // 店舗が増えたら、その会場の行の「対象店舗」にカンマ区切りで店舗名を足すだけ（翌朝の自動取得で全イベントに反映）。
  var vsSh = ss.getSheetByName('DB_会場店舗');
  if (!vsSh) {
    vsSh = ss.insertSheet('DB_会場店舗');
    vsSh.getRange(1, 1, 1, 2).setValues([['会場', '対象店舗']]).setFontWeight('bold').setBackground('#efe9dd');
    vsSh.getRange(2, 1, 1, 2).setValues([['横浜アリーナ', '黒霧屋 新横浜, 鶏武者 新横浜, じんべえ 新横浜店']]);
    vsSh.getRange('A1').setNote('自動取得イベント（横浜アリーナ等）の「対象店舗」をこの表から自動で埋めます。\n・会場: 取得元の会場名（例 横浜アリーナ）\n・対象店舗: その会場の近くで影響を受ける店舗名をカンマ区切り（分析_日別店舗と同じ表記）\n※店舗が増えたら、この行に店舗名を足すだけで翌朝の自動取得から全イベントに反映されます。');
    vsSh.setFrozenRows(1); vsSh.setColumnWidths(1, 1, 140); vsSh.setColumnWidths(2, 1, 340);
  }
  // タスクキュー（DB_タスクキュー）。スマホのボタンページ（tasks.html）から依頼されたタスクを、
  // ns-daily-import側のdispatch.jsが定期ポーリングして実行する。
  var tqSh = ss.getSheetByName('DB_タスクキュー');
  if (!tqSh) {
    tqSh = ss.insertSheet('DB_タスクキュー');
    tqSh.getRange(1, 1, 1, 6).setValues([['ID', 'タスク', '依頼日時', '状態', '完了日時', '結果']])
      .setFontWeight('bold').setBackground('#efe9dd');
    tqSh.getRange('A1').setNote('スマホのタスク実行ページ（tasks.html）からの依頼をここに記録します。直接編集は不要。\n状態: pending(未処理)→processing(Mac側が受領)→done/failed(完了)');
    tqSh.setFrozenRows(1); tqSh.setColumnWidths(1, 1, 110); tqSh.setColumnWidths(2, 1, 160); tqSh.setColumnWidths(6, 1, 260);
  }
}

// ================== 認証 ==================

function accountRows() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
  if (!sh || sh.getLastRow() < 2) return [];
  var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 12).getValues();  // L列（担当媒体）まで読む
  var rows = [];
  for (var i = 0; i < vals.length; i++) {
    var v = vals[i];
    if (!String(v[0]).trim()) continue;
    rows.push({
      row: i + 2,
      id: String(v[0]).trim(),
      pw: String(v[1]),
      name: String(v[2]).trim(),
      role: String(v[3]).trim(),
      stores: String(v[4]).trim(),
      active: String(v[5]).toUpperCase() !== 'FALSE' && String(v[5]) !== '無効' && String(v[5]) !== '0',
      memo: String(v[6] || ''),
      tabs: String(v[7] || '').trim(),  // 表示タブ（空欄＝権限の既定）
      perms: String(v[8] || '').trim(), // 使える機能（空欄＝権限の既定 / 'なし'＝全部不可）
      position: String(v[9] || '').trim(), // 役職（店長/社員 等。週報テンプレートの出し分けに使う）
      email: String(v[10] || '').trim().toLowerCase(), // 統合アカウントのメール（SSO突き合わせ用）
      media: String(v[11] || '').trim()                // 担当媒体（権限「外販」のときに使う。カンマ区切りで複数可）
    });
  }
  return rows;
}

// === セッション保存（A-11・2026-09-18: ds_sessions（Supabase・レーンPが用意）を正本へ移行中。
// 新旧併用フラグ SESSION_BACKEND（スクリプトプロパティ）で段階切替する:
//   'supabase' = 読み取りはds_sessions優先（無ければPropertiesへフォールバック）
//   未設定/それ以外 = 従来どおりPropertiesServiceのみで読み取り（既定・安全側）
// 書き込みは常に両方へ行う（ベストエフォート。Supabase書き込み失敗でもログイン自体は失敗させない）。
// これにより、フラグを'supabase'へ切り替えた時点で既にPropertiesにしかない古いセッションは、
// 一度でもsessionGet()を通れば自動的にSupabaseへも複製されるため、既存ログイン中ユーザーを
// 切断せずに移行できる（切替直後だけ稀にフォールバック経由になるが、ログアウトはしない）。
// 背景: PropertiesService（GASプロジェクトごとに独立した単一共有ストア）は利用者増で競合・
// 容量が不安定要因になっていた（2026-09-17担当D特定・WORKLOG参照）。===
function sessionBackend_(){ return PropertiesService.getScriptProperties().getProperty('SESSION_BACKEND') || 'properties'; }
function sessionStore(){ return PropertiesService.getScriptProperties(); }
// ds_sessions用のURL/ヘッダー。SUPABASE_URL/SUPABASE_SERVICE_KEY未設定なら null
// （他の箇所=bqFetchReservationRows_等と同じ既存のスクリプトプロパティを流用・新規登録不要）。
function sessionSupaHeaders_(){
  var url = PropertiesService.getScriptProperties().getProperty('SUPABASE_URL');
  var key = PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY');
  if (!url || !key) return null;
  return { url: url, headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' } };
}
// upsert（Prefer: resolution=merge-duplicatesでtoken主キーの重複時は上書き）。失敗しても例外を
// 投げない＝Supabase側の一時不調でログイン・APIアクセス自体を失敗させないための設計。
function sessionSupaPut_(token, sess, exp){
  var h = sessionSupaHeaders_(); if (!h) return false;
  try {
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/ds_sessions', {
      method: 'post', headers: h.headers, muteHttpExceptions: true,
      payload: JSON.stringify({ token: token, sess: sess, expires_at: new Date(exp).toISOString(), last_seen_at: new Date().toISOString() })
    });
    return res.getResponseCode() < 300;   // 2026-10-03: HTTPエラーでも「成功」と返していた（書けていないのに旧保存を省略してしまう事故を防ぐ）
  } catch (e) { return false; }
}
function sessionSupaGet_(token){
  var h = sessionSupaHeaders_(); if (!h) return null;
  try {
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/ds_sessions?token=eq.' + encodeURIComponent(token) + '&select=sess,expires_at', { headers: h.headers, muteHttpExceptions: true });
    // 2026-10-03: Supabaseの一時失敗(非200・例外)を「セッション無し(null)」と同じに扱うと、有効なセッションでも
    // unauthorizedになり「勝手にログアウト」の原因になる（レーンP実測）。一時失敗は {err:true} で区別して返す。
    if (res.getResponseCode() !== 200) return { err: true };
    var rows = JSON.parse(res.getContentText() || '[]');
    if (!rows.length) return null;
    var exp = new Date(rows[0].expires_at).getTime();
    if (!exp || new Date().getTime() > exp) { sessionSupaDel_(token); return null; }
    return { sess: rows[0].sess, exp: exp };
  } catch (e) { return { err: true }; }
}
function sessionSupaDel_(token){
  var h = sessionSupaHeaders_(); if (!h) return;
  try { UrlFetchApp.fetch(h.url + '/rest/v1/ds_sessions?token=eq.' + encodeURIComponent(token), { method: 'delete', headers: h.headers, muteHttpExceptions: true }); } catch (e) {}
}
// F1-e（2026-10-03）: SESSION_BACKEND=supabase でSupabaseに書けた時は、スクリプトプロパティへの二重書きをしない
// （tok_が溜まって容量上限に達しセッションが切れた事故の根治）。Supabaseに書けなかった時だけプロパティにも書く（安全網）。
// 二重書きを戻したい時は、スクリプトプロパティ SESSION_PROPS_MIRROR に 1 を入れる。
function sessionMirror_(){ return PropertiesService.getScriptProperties().getProperty('SESSION_PROPS_MIRROR') === '1'; }
function sessionPut(token, sess){
  var exp = new Date().getTime() + TOKEN_HOURS * 3600 * 1000;
  var okSupa = sessionSupaPut_(token, sess, exp);
  if (sessionBackend_() === 'supabase' && okSupa && !sessionMirror_()) return;
  sessionStore().setProperty('tok_' + token, JSON.stringify({ sess: sess, exp: exp }));
}
function sessionGet(token){
  if (sessionBackend_() === 'supabase') {
    var hit = sessionSupaGet_(token);
    if (hit && hit.err) { Utilities.sleep(300); hit = sessionSupaGet_(token); }   // 一時失敗は1回だけやり直す
    if (hit && !hit.err) {
      // sliding更新は「期限が1時間以上縮んだ時」だけ（読むたびに書くと毎回Supabase書き込み＋重い）
      var nowMs = new Date().getTime(), full = nowMs + TOKEN_HOURS * 3600 * 1000;
      if (full - hit.exp > 3600 * 1000) {
        sessionSupaPut_(token, hit.sess, full);
        if (sessionMirror_()) sessionStore().setProperty('tok_' + token, JSON.stringify({ sess: hit.sess, exp: full }));
      }
      return hit.sess;
    }
    if (hit && hit.err) {
      // Supabaseが2回続けて不調。プロパティ側に控えがあればそれで通し、無ければ「セッション無し」と断定せず
      // 専用エラーにする（クライアントはunauthorizedの時だけログアウトするため、一時不調でログアウトさせない）。
      var raw0 = sessionStore().getProperty('tok_' + token);
      if (!raw0) throw new Error('session_check_failed');
    }
    // hitがnull＝ds_sessionsに本当に無い（移行前の古いセッション等）。プロパティへフォールバック（下続行）
  }
  var store = sessionStore();
  var raw = store.getProperty('tok_' + token);
  if (!raw) return null;
  var obj; try { obj = JSON.parse(raw); } catch (e) { return null; }
  if (!obj.exp || new Date().getTime() > obj.exp) { store.deleteProperty('tok_' + token); return null; }
  obj.exp = new Date().getTime() + TOKEN_HOURS * 3600 * 1000; // 使うたびに期限を延長
  store.setProperty('tok_' + token, JSON.stringify(obj));
  sessionSupaPut_(token, obj.sess, obj.exp);   // Propertiesにしかなかった旧セッションもここでSupabaseへ複製
  return obj.sess;
}
function sessionDel(token){ sessionStore().deleteProperty('tok_' + token); sessionSupaDel_(token); }
// 期限切れの古いトークンを掃除。store.getProperties()はスクリプトプロパティ全件を毎回まるごと
// 読み込む重い呼び出しで、従来はlogin()/supaLogin()のたびに毎回実行していたため「ログインが遅い」
// 原因の一つになっていた（2026-09-11・ユーザー報告対応）。個別の期限切れは既にsessionGet()が
// アクセス時に都度削除しているため、この全件掃除は「二度とアクセスされない放置トークン」を
// 拾うだけの保険的な処理＝毎回やる必要はない。ログイン10回に1回程度の頻度で十分なため間引いた。
function sessionCleanup(){
  if (Math.random() >= 0.1) return;
  var store = sessionStore(), all = store.getProperties(), now = new Date().getTime();
  for (var k in all) {
    if (k.indexOf('tok_') === 0) {
      try { var o = JSON.parse(all[k]); if (!o.exp || now > o.exp) store.deleteProperty(k); }
      catch (e) { store.deleteProperty(k); }
    }
  }
}

// ===== セッション用スクリプトプロパティの診断・掃除（2026-10-03追加・エディタから手動実行する運用関数） =====
// ユーザー報告「セッションの有効期限が切れました（何度も）」「スクリプトプロパティを追加できない」。
// ログイン情報（tok_<uuid>）がスクリプトプロパティ（容量500KB・1件9KB）に溜まり続けて満杯に近づくと、
// 新しいログインの書き込みが失敗/不安定になり、セッションが消えたように見える（TOKEN_HOURS=336時間と
// 長く、掃除（sessionCleanup）はログイン10回に1回だけで取りこぼしもあるため溜まりやすい）。
// ①sessionPropsReport: 件数・おおよその容量をログに出すだけ（何も変更しない）
// ②sessionPropsPurge: 期限切れ・壊れたtok_だけ削除（他のプロパティは一切触らない）
// ③sessionPropsPurgeAll: tok_を全部削除（全員いったんログアウト。②で足りない場合のみ）
function sessionPropsReport(){
  var all = PropertiesService.getScriptProperties().getProperties(), now = new Date().getTime();
  var total = 0, tokN = 0, tokBytes = 0, expired = 0, otherN = 0;
  for (var k in all) {
    var b = (k.length + String(all[k]).length) * 3;   // 日本語混在を見込んだ概算バイト数
    total += b;
    if (k.indexOf('tok_') === 0) {
      tokN++; tokBytes += b;
      try { var o = JSON.parse(all[k]); if (!o.exp || now > o.exp) expired++; } catch (e) { expired++; }
    } else otherN++;
  }
  var msg = '全プロパティ: ' + (tokN + otherN) + '件 / 概算 ' + Math.round(total / 1024) + 'KB（上限500KB）\n' +
            'セッション(tok_): ' + tokN + '件 / 概算 ' + Math.round(tokBytes / 1024) + 'KB（うち期限切れ・壊れ ' + expired + '件）\n' +
            'それ以外の設定: ' + otherN + '件';
  Logger.log(msg);
  return msg;
}
function sessionPropsPurge(){
  var store = PropertiesService.getScriptProperties(), all = store.getProperties(), now = new Date().getTime();
  var keep = {}, removed = 0;
  for (var k in all) {
    if (k.indexOf('tok_') === 0) {
      var dead = false;
      try { var o = JSON.parse(all[k]); dead = !o.exp || now > o.exp; } catch (e) { dead = true; }
      if (dead) { removed++; continue; }
    }
    keep[k] = all[k];
  }
  if (removed) store.setProperties(keep, true);   // 1回の書き込みで置き換え（1件ずつ消すより速い）
  Logger.log('期限切れ・壊れたセッションを ' + removed + '件 削除しました');
  return removed;
}
function sessionPropsPurgeAll(){
  var store = PropertiesService.getScriptProperties(), all = store.getProperties();
  var keep = {}, removed = 0;
  for (var k in all) { if (k.indexOf('tok_') === 0) { removed++; continue; } keep[k] = all[k]; }
  if (removed) store.setProperties(keep, true);
  Logger.log('セッションを全て ' + removed + '件 削除しました（全員再ログインが必要）');
  return removed;
}

// 速度の診断（エディタから手動実行・読み取り専用）。ダッシュボードが「BigQueryから読み込み中」で
// 止まる原因が、BigQuery本体・GASの下準備・スプレッドシートの読み出しのどれかを切り分ける。
function bqSpeedCheck() {
  var now = function () { return new Date().getTime(); }, out = [], t;
  t = now(); var all = PropertiesService.getScriptProperties().getProperties();
  out.push('①スクリプトプロパティ読み出し: ' + (now() - t) + 'ms（' + Object.keys(all).length + '件）');
  t = now(); var ss = SpreadsheetApp.getActiveSpreadsheet(); ss.getSheetByName('DB_店舗ID対応');
  out.push('②スプレッドシートを開く: ' + (now() - t) + 'ms');
  t = now(); var r1 = bqRows_('SELECT 1 AS x');
  out.push('③BigQuery往復(SELECT 1): ' + (now() - t) + 'ms ' + (r1 ? 'OK' : '失敗'));
  var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - 25);
  var cs = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd');
  t = now(); var r2 = bqRows_('SELECT date, store_name, net_sales, guests_total, parttime_labor_cost, fulltime_labor_cost, labor_cost_total, cogs, cash, employee_salary_bonus, statutory_welfare, commute_allowance, parties_total FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + ".fact_daily_store` WHERE date >= DATE('" + cs + "') ORDER BY date");
  out.push('④日次データ取得(25ヶ月): ' + (now() - t) + 'ms / ' + (r2 ? (r2.length - 1) + '行' : '失敗'));
  t = now(); var d = bqDailyStore({ months: 25 }, { stores: '全店' });
  out.push('⑤bqDailyStore関数ごと: ' + (now() - t) + 'ms / キャッシュ' + (d && d.cached ? 'あり' : 'なし') + ' / ' + (d && d.ok ? 'OK' : '失敗'));
  Logger.log(out.join('\n'));
}
// 速度の診断その2（エディタから手動実行・読み取り専用）。日次データ取得の11秒の内訳を調べる。
function bqSpeedCheck2() {
  var now = function () { return new Date().getTime(); }, out = [], t;
  var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - 25);
  var cs = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd');
  var sql = 'SELECT date, store_name, net_sales, guests_total, parttime_labor_cost, fulltime_labor_cost, labor_cost_total, cogs, cash, employee_salary_bonus, statutory_welfare, commute_allowance, parties_total FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + ".fact_daily_store` WHERE date >= DATE('" + cs + "') ORDER BY date";
  try {
    var tbl = BigQuery.Tables.get(BQ_PROJECT, BQ_SALES_DATASET, 'fact_daily_store');
    out.push('A. テーブル種別=' + tbl.type + ' / 行数=' + tbl.numRows + ' / 容量=' + tbl.numBytes + 'バイト');
  } catch (e) { out.push('A. テーブル情報の取得失敗: ' + e); }
  try {
    t = now();
    var res = BigQuery.Jobs.query({ query: sql, useLegacySql: false, timeoutMs: 60000, useQueryCache: false }, BQ_PROJECT);
    out.push('B. 1回目の応答: ' + (now() - t) + 'ms / 完了=' + res.jobComplete + ' / 受取行=' + (res.rows ? res.rows.length : 0) + ' / 総行=' + res.totalRows + ' / 続きページ=' + (res.pageToken ? 'あり' : 'なし'));
    var jobId = res.jobReference.jobId, loc = res.jobReference.location, pt = res.pageToken, pages = 0;
    t = now();
    while (pt && pages < 200) { var pg = BigQuery.Jobs.getQueryResults(BQ_PROJECT, jobId, { pageToken: pt, location: loc }); pages++; pt = pg.pageToken; }
    out.push('C. 続きのページ取得: ' + pages + '回 / ' + (now() - t) + 'ms');
    var st = BigQuery.Jobs.get(BQ_PROJECT, jobId, { location: loc }).statistics;
    out.push('D. ジョブ統計: 処理量=' + st.totalBytesProcessed + 'バイト / 待ち=' + (st.startTime - st.creationTime) + 'ms / 実行=' + (st.endTime - st.startTime) + 'ms / スロット=' + st.totalSlotMs + 'ms');
  } catch (e2) { out.push('B〜D の実行失敗: ' + e2); }
  Logger.log(out.join('\n'));
}
// 速度の診断その3（エディタから手動実行・読み取り専用）。GAS標準のBigQuery機能ではなく
// UrlFetchApp（自動で圧縮して受け取る）でREST APIを直接呼んだ場合の速さを測る。
function bqSpeedCheck3() {
  var now = function () { return new Date().getTime(); }, out = [], t;
  var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - 25);
  var cs = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd');
  var sql = 'SELECT date, store_name, net_sales, guests_total, parttime_labor_cost, fulltime_labor_cost, labor_cost_total, cogs, cash, employee_salary_bonus, statutory_welfare, commute_allowance, parties_total FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + ".fact_daily_store` WHERE date >= DATE('" + cs + "') ORDER BY date";
  try {
    t = now();
    var r = UrlFetchApp.fetch('https://bigquery.googleapis.com/bigquery/v2/projects/' + BQ_PROJECT + '/queries', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      payload: JSON.stringify({ query: sql, useLegacySql: false, timeoutMs: 60000, useQueryCache: false, location: 'asia-northeast1' })
    });
    var tFetch = now() - t;
    t = now();
    var body = r.getContentText(), obj = JSON.parse(body);
    out.push('E. REST直接: 通信=' + tFetch + 'ms / 解析=' + (now() - t) + 'ms / HTTP ' + r.getResponseCode() + ' / 応答=' + body.length + '文字 / 完了=' + obj.jobComplete + ' / 行=' + (obj.rows ? obj.rows.length : 0) + (obj.error ? ' / エラー=' + obj.error.message : ''));
  } catch (e) { out.push('E. 失敗: ' + e); }
  Logger.log(out.join('\n'));
}
// 速度の診断その4（エディタから手動実行・読み取り専用）。ログイン直後にダッシュボードが
// 呼ぶ処理と、毎回の共通下準備を1つずつ測る。「キャッシュあり」は2回目以降の速さ。
function bqSpeedCheck4() {
  var now = function () { return new Date().getTime(); }, out = [], sess = { stores: '全店' };
  function step(label, fn) {
    var t = now();
    try { var r = fn(); out.push(label + ': ' + (now() - t) + 'ms' + (r && r.cached ? '（キャッシュあり）' : '') + (r && r.ok === false ? ' ★失敗: ' + r.error : '')); }
    catch (e) { out.push(label + ': ' + (now() - t) + 'ms ★例外: ' + e); }
  }
  step('A. 毎回の共通下準備 setupIfNeeded', function () { setupIfNeeded(); });
  step('B. セッション確認 sessionGet', function () { sessionGet('dummy-token'); });
  step('C. data（シート読み込み・BQ除外）', function () { return getData({ months: 25, exclude: 'media,deposit,dinii,予約,daily,PL' }, sess); });
  step('D. bqDailyStore（日次）', function () { return bqDailyStore({ months: 25 }, sess); });
  step('E. bqGetPL（PL）', function () { return bqGetPL({}, sess); });
  step('F. bqGetDeposit（入金）', function () { return bqGetDeposit({}, sess); });
  step('G. bqGetMedia（媒体別）', function () { return bqGetMedia({ months: 3, alsoPriorYear: 1 }, sess); });
  step('H. bqGetSpot（スポット）', function () { return bqGetSpot({}, sess); });
  step('I. bqGetLoanPrincipal（借入）', function () { return bqGetLoanPrincipal({}, sess); });
  step('J. dataFreshness（最新日）', function () { return dataFreshness({}, sess); });
  step('K. dataVersion（更新検知）', function () { dataVersion(); });
  Logger.log(out.join('\n'));
}
// 日別店舗(fact_daily_store)だけをBigQueryへ同期する軽い版（約30秒）。社員人件費など「ポータルで入力した内容」を
// 反映するため。全9テーブルを同期する bqSyncSalesNow（数分）とは別に、毎時の自動実行(installLaborSyncTrigger)にも使う。
function syncFactDailyStoreOnly() {
  var t = null, ts = bqSalesTargets_();
  for (var i = 0; i < ts.length; i++) if (ts[i].table === 'fact_daily_store') t = ts[i];
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(t.sheet);
  if (!sh) { Logger.log('シートが見つかりません: ' + t.sheet); return; }
  var storeIdx = bqStoreNameIndex_();
  var laborData = bqBuildApiLaborCostMap_();
  var csv = bqSheetToCsv_(sh, t.schema, t.startRow, storeIdx, function (row) { return bqApplyApiLaborCostRow_(row, laborData, storeIdx); });
  var res = bqLoadSheetToTable_(csv, t.table, t.schema);
  Logger.log('fact_daily_store 同期: ' + (res.ok ? '成功 ' + res.rows + '行' : '失敗 ' + res.error));
}
// 毎時の自動実行を登録する（エディタから1回だけ実行。何度実行しても重複登録しない）。
function installLaborSyncTrigger() {
  var ts = ScriptApp.getProjectTriggers(), n = 0;
  ts.forEach(function (t) { if (t.getHandlerFunction() === 'syncFactDailyStoreOnly') { ScriptApp.deleteTrigger(t); n++; } });
  ScriptApp.newTrigger('syncFactDailyStoreOnly').timeBased().everyHours(1).nearMinute(10).create();
  Logger.log('毎時10分ごろにsyncFactDailyStoreOnlyを自動実行するよう登録しました（既存の同名の登録 ' + n + '件は作り直し）');
}
// BigQueryへの売上ミラー（fact_daily_store等）を今すぐ実行する（エディタから手動実行・数分かかる）。
// 通常は毎日の自動処理が行う。社員人件費の反映をすぐ確認したい時に使う（その後、集計(kd_)は毎時の更新で追いつく）。
function bqSyncSalesNow() {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  var r = bqSyncAllSales({ token: tk });
  var lines = ['同期結果: ' + (r.ok ? '成功' : '一部失敗') + ' / ' + r.time];
  (r.results || []).forEach(function (x) { lines.push('  ' + x.table + ': ' + (x.ok ? x.rows + '行' : '失敗 ' + x.error)); });
  Logger.log(lines.join('\n'));
}
// 社員人件費が画面に出ない時の切り分け（エディタから手動実行・読み取り専用・月ごとの合計金額だけ出す）。
// ①スプレッドシート「分析_日別店舗」→②BigQuery fact_daily_store のどこで社員人件費が0になっているかを見る。
function laborDiag() {
  var out = [];
  out.push('API人件費切替の開始月: アルバイト=' + API_LABOR_COST_FROM_YM_ + '（2099-01＝一時停止中）/ 社員=' + API_EMP_COST_FROM_YM_ + '（給与配分のある店舗×月だけ置き換え）');
  try {
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('分析_日別店舗');
    var hdr = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function (h) { return String(h).trim(); });
    var cD = hdr.indexOf('日付'), cE = hdr.indexOf('社員人件費'), cP = hdr.indexOf('アルバイト人件費'), cS = hdr.indexOf('純売上');
    var vals = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
    var byM = {}, maxD = '';
    for (var i = 0; i < vals.length; i++) {
      var d = vals[i][cD]; if (!(d instanceof Date)) continue;
      var m = Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM'), dd = Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM-dd');
      var o = byM[m] || (byM[m] = { emp: 0, pa: 0, s: 0, n: 0 });
      o.emp += Number(vals[i][cE]) || 0; o.pa += Number(vals[i][cP]) || 0; o.s += Number(vals[i][cS]) || 0; o.n++;
      if (Number(vals[i][cS]) > 0 && dd > maxD) maxD = dd;
    }
    var ms = Object.keys(byM).sort().slice(-5);
    out.push('① スプレッドシート(分析_日別店舗)  ※売上のある最新日: ' + maxD);
    ms.forEach(function (m) { out.push('   ' + m + ': 社員人件費 ' + Math.round(byM[m].emp).toLocaleString() + '円 / アルバイト ' + Math.round(byM[m].pa).toLocaleString() + '円 / 売上 ' + Math.round(byM[m].s).toLocaleString() + '円'); });
  } catch (e) { out.push('① 失敗: ' + e); }
  try {
    var rows = bqRows_("SELECT FORMAT_DATE('%Y-%m', date) AS m, SUM(fulltime_labor_cost) AS emp, SUM(parttime_labor_cost) AS pa, SUM(net_sales) AS s, MAX(IF(net_sales>0, date, NULL)) AS d FROM `" + BQ_PROJECT + '.' + BQ_SALES_DATASET + ".fact_daily_store` WHERE date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 150 DAY) GROUP BY m ORDER BY m");
    out.push('② BigQuery(fact_daily_store)');
    for (var r = 1; r < rows.length; r++) out.push('   ' + rows[r][0] + ': 社員人件費 ' + Math.round(Number(rows[r][1]) || 0).toLocaleString() + '円 / アルバイト ' + Math.round(Number(rows[r][2]) || 0).toLocaleString() + '円 / 売上 ' + Math.round(Number(rows[r][3]) || 0).toLocaleString() + '円  ※売上のある最新日: ' + rows[r][4]);
  } catch (e2) { out.push('② 失敗: ' + e2); }
  Logger.log(out.join('\n'));
}
// F1-d（Q1・旧ID/パスワードログイン廃止の準備）: アカウント管理シートの「有効なアカウント」のうち、
// メール未登録（＝統合アカウントでログインできず、旧ID/パスワードでしか入れない人）を役職別の人数だけで報告する。
// 個人情報（名前・ID・メール）は一切出さない。読み取り専用・エディタから手動実行。
function legacyLoginAudit() {
  var rows = accountRows(), active = 0, withMail = 0, noMail = {}, noMailTotal = 0;
  for (var i = 0; i < rows.length; i++) {
    var a = rows[i];
    if (!a.active) continue;
    active++;
    if (a.email) { withMail++; continue; }
    var key = (a.role || '(権限なし)') + (a.position ? '／' + a.position : '');
    noMail[key] = (noMail[key] || 0) + 1; noMailTotal++;
  }
  var lines = ['有効アカウント: ' + active + '人 / メール登録済み（統合ログイン可）: ' + withMail + '人 / メール未登録（旧ID・パスワードのみ）: ' + noMailTotal + '人'];
  Object.keys(noMail).sort().forEach(function (k) { lines.push('  ・' + k + ': ' + noMail[k] + '人'); });
  lines.push('※アカウント管理シートの行のみが対象。ポータル側で発行された統合アカウント（シートに行が無い人）は旧ログインを持たないため対象外。');
  Logger.log(lines.join('\n'));
}

// ================== パスワードの保護 ==================
// スプレッドシートに平文で置かないため、SHA-256＋アカウントごとのランダムsaltで保存する。
// 保存形式: 'sha256$<salt>$<hex>'。旧データ（平文）はログイン成功時に自動でこの形式へ移行する。
function pwHash_(salt, plain) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(salt) + '|' + String(plain), Utilities.Charset.UTF_8);
  var hex = '';
  for (var i = 0; i < raw.length; i++) {
    var b = (raw[i] < 0 ? raw[i] + 256 : raw[i]).toString(16);
    hex += (b.length === 1 ? '0' : '') + b;
  }
  return hex;
}
function pwEncode_(plain) {
  var salt = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  return 'sha256$' + salt + '$' + pwHash_(salt, plain);
}
function pwIsHashed_(stored) { return /^sha256\$/.test(String(stored || '')); }
// 照合。平文で保存されている旧アカウントも受け付ける（呼び出し側で移行する）
function pwVerify_(stored, plain) {
  stored = String(stored == null ? '' : stored);
  if (!pwIsHashed_(stored)) return stored !== '' && stored === String(plain);
  var parts = stored.split('$');
  if (parts.length !== 3) return false;
  return parts[2] === pwHash_(parts[1], plain);
}
// 平文のまま残っている行を、ログイン成功時にその場でハッシュへ差し替える
function pwUpgradeRow_(row, plain) {
  try {
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
    if (sh && row > 1) sh.getRange(row, 2).setValue(pwEncode_(plain));
  } catch (e) {}
}

function login(p) {
  var id = String(p.id || '').trim();
  var pw = String(p.pw || '');
  if (!id || !pw) return { ok: false, error: 'IDとパスワードを入力してください' };

  // 総当たり対策: 同一IDの失敗が10回続いたら10分ロック
  var cache = CacheService.getScriptCache();
  var failKey = 'fail_' + id;
  var fails = Number(cache.get(failKey) || 0);
  if (fails >= 10) return { ok: false, error: '試行回数が上限を超えました。しばらく待ってから再度お試しください' };

  var rows = accountRows();
  for (var i = 0; i < rows.length; i++) {
    var a = rows[i];
    if (a.id === id && pwVerify_(a.pw, pw)) {
      if (!a.active) return { ok: false, error: 'このアカウントは無効化されています' };
      if (!pwIsHashed_(a.pw)) pwUpgradeRow_(a.row, pw);   // 旧平文 → ハッシュへ自動移行
      sessionCleanup();
      var token = Utilities.getUuid();
      var sess = { id: a.id, name: a.name, role: a.role, stores: a.stores, tabs: a.tabs, perms: a.perms, position: a.position, media: a.media };
      sessionPut(token, sess);
      cache.remove(failKey);
      return { ok: true, token: token, account: sess };
    }
  }
  cache.put(failKey, String(fails + 1), 600);
  return { ok: false, error: 'IDまたはパスワードが違います' };
}

// 統合アカウント（ポータル/日報のSupabase）でログイン。
// ブラウザ側がSupabaseにメール+PWでログインして得た access_token を受け取り、
// Supabaseの /auth/v1/user で検証（＝パスワードはGASを通らない）。
// 検証OKならメールをアカウントシートK列「メール」と突き合わせ、通常と同じセッションを発行する。
function supaLogin(p) {
  var stoken = String(p.stoken || '');
  if (!stoken) return { ok: false, error: '統合アカウントのトークンがありません' };
  var res;
  try {
    res = UrlFetchApp.fetch(SSO_SUPA_URL + '/auth/v1/user', {
      headers: { apikey: SSO_SUPA_KEY, Authorization: 'Bearer ' + stoken },
      muteHttpExceptions: true
    });
  } catch (e) {
    return { ok: false, error: '統合アカウントの確認に失敗しました: ' + e.message };
  }
  if (res.getResponseCode() !== 200) return { ok: false, error: '統合アカウントの認証が無効です。もう一度ログインしてください' };
  var email = '', uid = '';
  try { var u = JSON.parse(res.getContentText()); email = String(u.email || '').trim().toLowerCase(); uid = String(u.id || ''); } catch (e) {}
  if (!email) return { ok: false, error: '統合アカウントのメールアドレスを取得できませんでした' };

  var rows = accountRows();
  for (var i = 0; i < rows.length; i++) {
    var a = rows[i];
    if (a.email && a.email === email) {
      if (!a.active) return { ok: false, error: 'このアカウントは無効化されています' };
      sessionCleanup();
      var token = Utilities.getUuid();
      var sess = { id: a.id, name: a.name, role: a.role, stores: a.stores, tabs: a.tabs, perms: a.perms, position: a.position, media: a.media };  // v2.6: 外販の担当媒体も持ち回る
      sessionPut(token, sess);
      return { ok: true, token: token, account: sess };
    }
  }
  // 2026-09-17追加（ユーザー要望「ポータルでアカウント発行したら役職ごとにダッシュボードにも
  // 自動で入れるようにしたい」）: アカウント管理シートに個別登録が無い場合、ポータル側の
  // Supabase（users.role・user_stores→stores.name）を正本として自動的に権限を組み立てる。
  // シート行が見つかった場合は上のループで既に返しているので、こちらは「シートに個別登録が無い」
  // ケースのフォールバックとして動く（＝手動で個別設定したアカウントは今まで通り最優先）。
  var portal = portalAutoAccount_(uid);
  if (portal) {
    sessionCleanup();
    var token2 = Utilities.getUuid();
    sessionPut(token2, portal);
    return { ok: true, token: token2, account: portal };
  }
  return { ok: false, error: 'このメール（' + email + '）に対応するダッシュボードアカウントがありません。アカウント管理の「メール」欄に登録するか、ポータル側で役職・担当店舗を設定してください' };
}

// ポータルの役職（users.role）→ダッシュボードの役職への対応表。PL・広告管理等の機密タブは
// ダッシュボード側のROLE_TABS/ROLE_FEATURESが既に役職別に制御しているため、ここでは
// 正しい役職にさえ変換すれば表示範囲は自動的に絞られる（店舗=PL非表示・広告管理非表示、等）。
// 2026-09-17: ユーザー指示によりSHAIN（社員）も店舗ロールとして自動連携（アルバイトは対象外のまま）。
var PORTAL_ROLE_MAP_ = { CEO: '社長', HQ: '本部', TEAM: 'マネージャー', TENCHO: '店舗', SHAIN: '店舗' };
// TENCHO・マネージャー・SHAINは「担当店舗（user_stores）」の範囲だけに絞る（本人の店舗以外は見せない）。
// CEO・HQは全社の役職のため、担当店舗の設定に関わらず「全店」固定（本部側の既存アカウントと同じ慣習）。
var PORTAL_ROLE_ALL_STORES_ = { CEO: true, HQ: true };

// uid（Supabase Auth・public.usersのid）から、ポータル役職→ダッシュボード権限のセッションを
// 組み立てる。該当なし・無効化・役職未対応（アルバイト等）・店舗未設定（TENCHO/TEAM/SHAINで
// 担当店舗0件）のいずれかならnullを返し、呼び出し側は通常の「アカウントが無い」エラーにする。
function portalAutoAccount_(uid) {
  if (!uid) return null;
  var supaUrl = PropertiesService.getScriptProperties().getProperty('SUPABASE_URL');
  var supaKey = PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY');
  if (!supaUrl || !supaKey) return null;
  var headers = { apikey: supaKey, Authorization: 'Bearer ' + supaKey };
  var u;
  try {
    var ures = UrlFetchApp.fetch(supaUrl + '/rest/v1/users?select=id,name,role,is_active&id=eq.' + encodeURIComponent(uid), { headers: headers, muteHttpExceptions: true });
    if (ures.getResponseCode() !== 200) return null;
    var urows = JSON.parse(ures.getContentText() || '[]');
    if (!urows.length) return null;
    u = urows[0];
  } catch (e) { return null; }
  if (u.is_active === false) return null;
  var role = PORTAL_ROLE_MAP_[String(u.role || '').trim()];
  if (!role) return null;   // アルバイト等はダッシュボード対象外（従来どおり非対応）

  var storesLabel = '';
  if (PORTAL_ROLE_ALL_STORES_[String(u.role || '').trim()]) {
    storesLabel = '全店';
  } else {
    try {
      var sres = UrlFetchApp.fetch(supaUrl + '/rest/v1/user_stores?select=stores(name)&user_id=eq.' + encodeURIComponent(uid), { headers: headers, muteHttpExceptions: true });
      if (sres.getResponseCode() !== 200) return null;
      var srows = JSON.parse(sres.getContentText() || '[]');
      var names = srows.map(function (r) { return r.stores && r.stores.name; }).filter(Boolean);
      if (!names.length) return null;   // 担当店舗が1件も無い＝ポータル側の設定待ち（誤って全店を見せない）
      storesLabel = names.join('、');
    } catch (e) { return null; }
  }
  return { id: 'portal:' + uid, name: u.name || '', role: role, stores: storesLabel, tabs: '', perms: '', position: '', media: '' };
}

function logout(p) {
  if (p.token) sessionDel(p.token);
  return { ok: true };
}

function requireSession(p) {
  var token = String(p.token || '');
  if (!token) throw new Error('unauthorized');
  var sess = sessionGet(token);
  if (!sess) throw new Error('unauthorized');
  return sess;
}

function isAdmin(session) {
  return session.role === '社長' || session.role === '本部';
}

// ================== 管理シート連携 ==================
// 広告費用対効果_管理シート。ここに入力すれば転記・IMPORTRANGE不要でダッシュボードに自動反映。
var MGMT_SHEET_ID = '1y-Lb5ynzJ-5tRDKgQAapoxmpqkfO1o5gNWcPR2WLxCI';
// 管理シートのタブ → 配信キー（タブ名は部分一致。絵文字付きでもOK）
var MGMT_TABS = [
  { key: '広告',     re: /広告費DB/ },        // 💾広告費DB → 広告費
  { key: '広告効果', re: /売上DB|広告効果/ },  // 💾売上DB → アクセス数・ネット予約・電話数
  { key: '単価設定', re: /単価設定/ },         // ⚙単価設定 → 想定客単価
  { key: '予約',     re: /予約DB|予約明細|予約一覧/ },  // 💾予約DB → 曜日別・当日予約の時刻分析
  { key: '媒体マスタ',   re: /媒体マスタ/ },    // ⚙️媒体マスタ → 広告費入力モーダルの媒体プルダウン
  { key: 'プランマスタ', re: /プランマスタ/ },  // ⚙️プランマスタ → プランプルダウン（標準料金付き）
  { key: '広告店舗マスタ', re: /店舗マスタ/ },  // ⚙️店舗マスタ → 広告費・売上入力の店舗プルダウン（広告側の店舗名）
  { key: '媒体手数料設定', re: /媒体手数料設定/ }  // ⚙媒体手数料設定 → 予約分析タブの媒体別推定手数料（A-6 Phase2・2026-08-31追加）
];

function mgmtOpen() {
  if (!MGMT_SHEET_ID) return null;
  try { return SpreadsheetApp.openById(MGMT_SHEET_ID); } catch (e) { return null; }
}
function mgmtFindTab(mss, re) {
  var shs = mss.getSheets();
  for (var i = 0; i < shs.length; i++) if (re.test(shs[i].getName())) return shs[i];
  return null;
}
// 管理シート側の不足を自動で整える（何度呼んでも安全）
function mgmtEnsure(mss) {
  try {
    // ⚙単価設定タブが無ければ作成
    if (!mgmtFindTab(mss, /単価設定/)) {
      var tk = mss.insertSheet('⚙単価設定');
      tk.getRange(1, 1, 1, 6).setValues([['店舗名', '媒体', '設定単価', '平均1組人数', '電話CV', 'メモ']])
        .setFontWeight('bold').setBackground('#efe9dd');
      tk.getRange('A1').setNote(
        '店舗×媒体ごとの想定客単価（円）。入力するとダッシュボードに自動反映。\n' +
        '・店舗名を空欄＝全店共通、媒体を空欄＝その店舗の全媒体に適用\n' +
        '・予想売上＝ネット予約人数×設定単価 ＋ 電話数×電話CV×平均1組人数×設定単価\n' +
        '・電話CVは 30% でも 0.3 でもOK（例：電話100件×CV30%×平均5名×単価4,000円＝60万円）'
      );
      tk.setFrozenRows(1);
      tk.setColumnWidths(1, 6, 130);
    }
    // 既存の⚙単価設定に「平均1組人数」「電話CV」列が無ければ末尾に追加
    var tkEx = mgmtFindTab(mss, /単価設定/);
    if (tkEx && tkEx.getLastColumn() >= 1) {
      var th = tkEx.getRange(1, 1, 1, tkEx.getLastColumn()).getValues()[0];
      var hasAvg = false, hasCv = false;
      for (var k = 0; k < th.length; k++) {
        var hv = String(th[k]);
        if (hv.indexOf('組人数') >= 0) hasAvg = true;
        if (hv.indexOf('電話CV') >= 0 || hv.indexOf('電話ＣＶ') >= 0) hasCv = true;
      }
      if (!hasAvg) tkEx.getRange(1, tkEx.getLastColumn() + 1).setValue('平均1組人数').setFontWeight('bold').setBackground('#efe9dd');
      if (!hasCv) tkEx.getRange(1, tkEx.getLastColumn() + 1).setValue('電話CV').setFontWeight('bold').setBackground('#efe9dd');
    }
    // 💾予約DB タブ（予約一覧CSVの貼り付け先）が無ければ自動作成
    if (!mgmtFindTab(mss, /予約DB|予約明細|予約一覧/)) {
      var tr = mss.insertSheet('💾予約DB');
      tr.getRange(1, 1, 1, 9).setValues([['店舗名', '予約No', '来店日', '来店時間', '人数', 'ステータス', '受付窓口', '作成日', '作成時間']]).setFontWeight('bold').setBackground('#efe9dd');
      tr.getRange('A1').setNote('予約一覧CSV（食べログ等の管理画面からエクスポート）をそのまま貼り付けてOK（ヘッダー行ごと・列の並びは自由。列名で自動判定します）。\n・複数店舗ぶんを貼る場合は「店舗名」列を追加してください（1店舗なら不要）\n・曜日別の予約傾向と当日予約の申込時刻分布がダッシュボードに自動反映されます');
      tr.setFrozenRows(1);
      tr.setColumnWidths(1, 9, 110);
    }
    // 💾売上DB のヘッダー行（「アクセス」を含む行）に「電話数」列が無ければ末尾に追加
    var up = mgmtFindTab(mss, /売上DB/);
    if (up && up.getLastRow() >= 1 && up.getLastColumn() >= 1) {
      var scanR = Math.min(up.getLastRow(), 12), scanC = up.getLastColumn();
      var grid = up.getRange(1, 1, scanR, scanC).getValues();
      var hr = -1;
      for (var r = 0; r < grid.length; r++) {
        if (grid[r].join(',').indexOf('アクセス') >= 0) { hr = r; break; }
      }
      if (hr >= 0) {
        var has = false, lastFilled = 0;
        for (var i = 0; i < grid[hr].length; i++) {
          if (String(grid[hr][i]).indexOf('電話') >= 0) has = true;
          if (String(grid[hr][i]) !== '') lastFilled = i + 1;
        }
        if (!has) up.getRange(hr + 1, lastFilled + 1).setValue('電話数').setFontWeight('bold').setBackground('#efe9dd');
        // 旧仕様で1行目に付いた迷子の「電話数」を掃除
        if (hr !== 0) {
          for (var j = 0; j < grid[0].length; j++) {
            if (String(grid[0][j]).replace(/\s/g, '') === '電話数') up.getRange(1, j + 1).clearContent().setBackground(null);
          }
        }
      }
    }
    // ⚙媒体手数料設定タブが無ければ作成（A-6 Phase2・2026-08-31追加）
    if (!mgmtFindTab(mss, /媒体手数料設定/)) {
      var fee = mss.insertSheet('⚙媒体手数料設定');
      fee.getRange(1, 1, 1, 6).setValues([['媒体', '計算方式', '手数料率／単価', '対象店舗', 'プラン', 'メモ']])
        .setFontWeight('bold').setBackground('#efe9dd');
      fee.getRange('A1').setNote(
        '媒体ごとの集客手数料の計算式。予約分析タブの媒体別テーブルに推定手数料として表示される。\n' +
        '・計算方式は「予約売上×手数料率」「予約人数×単価」「予約件数×単価」「固定費」のいずれか\n' +
        '・手数料率は 4.0% のように%表記、単価/固定費は円額をそのまま数字で入力\n' +
        '・対象店舗を空欄にすると全店舗に適用（同じ媒体で店舗別の行を追加すればその店舗だけ上書きできる）\n' +
        '・実際の広告費請求額（💾広告費DB・A-8で自動反映）と並べて表示するので、乖離があれば料率を見直す目安になる'
      );
      fee.setFrozenRows(1);
      fee.setColumnWidths(1, 6, 130);
    }
  } catch (e) {}
}

// ================== データ配信 ==================

// 配信対象のシート（キー→シート名）を接続設定＋DB_接頭辞から解決
function configuredSheets(ss) {
  var list = [];
  var conf = ss.getSheetByName('接続設定');
  if (conf && conf.getLastRow() > 1) {
    var rows = conf.getRange(2, 1, conf.getLastRow() - 1, 3).getValues();
    for (var i = 0; i < rows.length; i++) {
      var key = String(rows[i][0]).trim();
      var name = String(rows[i][1]).trim();
      var on = String(rows[i][2]).toUpperCase() !== 'FALSE' && String(rows[i][2]) !== '0' && String(rows[i][2]) !== '';
      if (key && name && on) list.push({ key: key, name: name });
    }
  }
  var all = ss.getSheets();
  for (var j = 0; j < all.length; j++) {
    var nm = all[j].getName();
    if (nm.indexOf('DB_') === 0) {
      var k = nm.substring(3);
      if (!list.some(function (x) { return x.key === k; })) list.push({ key: k, name: nm });
    }
  }
  return list;
}

// ダッシュボードが使う列だけを送る（部分一致・不要列は間引いて軽くする）
var KEEP_COLUMNS = {
  daily:   ['日付', '営業日', '店舗名', '店舗', '純売上', '総売上', '売上', '総客数', '客数', '組数', '客組数', '会計組数', '会計数', 'アルバイト人件費', '社員人件費', '人件費合計', '仕入', '原価', '現金'],
  media:   ['店舗名', '店舗', '営業日', '日付', '媒体', '人数', '客数', '純売上', '総売上', '売上'],
  deposit: ['店舗名', '店舗', '日付', '営業日', '入金日', '入金額', '入金合計', '入金'],
  review:  ['取得日', '日付', '店舗名', '店舗', '累計', '件数', '平均星', '星', '評価', '前回比']
  // dinii は列フィルタしない（コメント等の自由記述列もそのまま配信するため、KEEP_COLUMNSに載せない）
};
// 残す列のインデックスを求める（見つからなければ全列）
function keepColumnIdx(header, key) {
  var keep = KEEP_COLUMNS[key];
  if (!keep) { var all = []; for (var c = 0; c < header.length; c++) all.push(c); return all; }
  var idx = [];
  for (var c2 = 0; c2 < header.length; c2++) {
    var h = String(header[c2]);
    for (var j = 0; j < keep.length; j++) { if (h.indexOf(keep[j]) >= 0) { idx.push(c2); break; } }
  }
  if (idx.length === 0) { var all2 = []; for (var c3 = 0; c3 < header.length; c3++) all2.push(c3); return all2; }
  return idx;
}

// 【高速版】1回の読み込みで「必要列だけ・期間内だけ・日付を文字列化」までまとめて行う。
// 以前は sheetValues→filterRecent→pruneColumns と全データを3回なめていたのを1回に集約。
// 1回のgetValuesで「必要列だけ・期間内だけ・日付を文字列化」までまとめて行う（Sheets API往復は1回）。
// ※範囲を分割して読む最適化は、往復回数が増えてこのデータでは逆に遅くなったため採用しない。
function readSheet(sh, months, key) {
  var lr = sh.getLastRow(), lc = sh.getLastColumn();
  if (lr < 1 || lc < 1) return [];
  var vals = sh.getRange(1, 1, lr, lc).getValues();
  // 先頭に空行が挿入されてもヘッダーを見失わないように、最初の非空行をヘッダーにする（最大5行スキャン）。
  // 実際に2026-08で入金DBの1行目に空行が入り、配信ヘッダーが空になって繰越計算が壊れた事故対策。
  var h0 = 0;
  while (h0 < Math.min(5, vals.length) && String(vals[h0].join('')).trim() === '') h0++;
  if (h0 >= vals.length) return [];
  if (h0 > 0) vals = vals.slice(h0);
  var header = vals[0];
  var keepIdx = keepColumnIdx(header, key);
  // 日付列（絞り込み用）
  var di = -1, dkeys = ['日付', '営業日', '取得日', '勤務日', '入金日', '年月日', '来店日', 'タイムスタンプ'];
  for (var c = 0; c < lc && di < 0; c++) {
    for (var k = 0; k < dkeys.length; k++) { if (String(header[c]).indexOf(dkeys[k]) >= 0) { di = c; break; } }
  }
  var ct = null;
  if (months && months > 0 && di >= 0) { var co = new Date(); co.setMonth(co.getMonth() - months); ct = co.getTime(); }
  var tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  var out = [];
  var hrow = []; for (var m0 = 0; m0 < keepIdx.length; m0++) hrow.push(header[keepIdx[m0]]);
  out.push(hrow);
  for (var r = 1; r < vals.length; r++) {
    var row = vals[r];
    if (ct !== null) {                    // 期間外は捨てる
      var dv = row[di], t;
      if (dv instanceof Date) t = new Date(dv.getFullYear(), dv.getMonth(), dv.getDate()).getTime();
      else { var mm2 = String(dv).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/); t = mm2 ? new Date(+mm2[1], +mm2[2] - 1, +mm2[3]).getTime() : NaN; }
      if (!isNaN(t) && t < ct) continue;
    }
    var o = [];
    for (var m = 0; m < keepIdx.length; m++) {
      var v = row[keepIdx[m]];
      if (v instanceof Date) v = (v.getFullYear() > 1970) ? Utilities.formatDate(v, tz, 'yyyy/MM/dd') : Utilities.formatDate(v, tz, 'HH:mm');
      o.push(v);
    }
    out.push(o);
  }
  return out;
}

function getData(p, session) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = {};
  var months = Number(p.months) || 0;                       // 0 = 全期間
  var only = p.keys ? String(p.keys).split(',') : null;     // このキーだけ返す
  var except = p.exclude ? String(p.exclude).split(',') : null; // このキーは除外
  var list = configuredSheets(ss);
  // ① 管理シート（入力の一元化）を最優先で読む。タブにデータがあればローカルDB_シートより優先。
  var mss = null;
  for (var t = 0; t < MGMT_TABS.length; t++) {
    var mt = MGMT_TABS[t];
    if (only && only.indexOf(mt.key) < 0) continue;
    if (except && except.indexOf(mt.key) >= 0) continue;
    if (mss === null) { mss = mgmtOpen() || false; if (mss) mgmtEnsure(mss); }
    if (!mss) break;
    var msh = mgmtFindTab(mss, mt.re);
    if (msh && msh.getLastRow() > 1) sheets[mt.key] = readSheet(msh, months, mt.key);
  }
  // ② ローカル（このスプレッドシート）のシート。管理シートから取得済みのキーはスキップ。
  for (var i = 0; i < list.length; i++) {
    var key = list[i].key;
    if (sheets[key]) continue;
    if (only && only.indexOf(key) < 0) continue;
    if (except && except.indexOf(key) >= 0) continue;
    var sh = ss.getSheetByName(list[i].name);
    if (sh) sheets[key] = readSheet(sh, months, key);
  }
  // ②' Google口コミ（2026-11-06・Supabase直結化 Step13）: 正本はSupabase google_review_snapshots（Places API直結・毎朝8時）。
  //     旧シート「口コミ推移ログ」は比較用に残るだけなので、取れた時はハブの値で上書きする（取れない時はシートのまま）。
  if ((!only || only.indexOf('review') >= 0) && (!except || except.indexOf('review') < 0)) {
    var hubReview = fetchReviewLog_(months);
    if (hubReview) sheets.review = hubReview;
  }
  // ③ BigQuery（明細分析：時間帯別・商品別）。スプレッドシートを経由せず、集計済みの小さい結果だけ受け取る。
  //    BQ未設定・権限エラーでもダッシュボードは通常どおり動く（try/catch内）。
  var bq = bqDetailSheets_(only, except);
  for (var bk in bq) sheets[bk] = bq[bk];

  // 2026-12-23: 担当店舗が「全店」でないアカウントには、担当店の分だけ返す
  dataScopeFilter_(sheets, session);

  // version は重い Drive 呼び出しを含むので data では返さない（クライアントは version アクションで別途取得）
  return {
    ok: true,
    updated: new Date().toISOString(),
    account: session,
    sheets: sheets,
    stores: fetchStoreDirectory_(), // Day6②: Supabase店舗マスタ（表示順・看板・別名・天気地点等）。取得失敗時はnull＝フロントが現行定数にフォールバック
    taxRate: plTaxRate_() // 簡易キャッシュフロー用の法人税率（既定0.34・PLタブから変更可。2026-08-26追加・A-5）
  };
}

// ================== 店舗マスタ（Day6②: Supabase直読み） ==================
// 正本はSupabase（nippo店舗管理画面で編集）。anonキーで読める匿名読み取り専用VIEW
// store_directory_v を10分キャッシュで読む。取得できない間はnullを返し、
// 呼び出し側（getData・resolveAdStore_）はこれまでどおりのハードコード値／シートに
// フォールバックして処理を止めない（決定1: docs/実装指示書_Day6_店舗マスタ1箇所化②③.md）。
var STORE_DIRECTORY_URL_ = 'https://uuvsxzhpxtghojoubjcc.supabase.co/rest/v1/store_directory_v?select=*';
var STORE_DIRECTORY_ANON_KEY_ = 'sb_publishable_MrwPJAx_Ws_fdRutprKCiQ_dg3wCiTr';
// 2026-09-11修正（PayPay銀行取込の全店舗連鎖失敗・原因調査）: 実行ごとの実行内メモ化が無く、
// normStoreName_を呼ぶたびに（＝importDeposits_locked_が入金DBの既存行1件ごとに）
// CacheService.getScriptCache().get()を毎回叩いていた。入金DBが約4,800行超に増えた現在、
// 1回のimportDeposits呼び出しで（対象2シート分）合計1万回近いCacheService往復が発生し、
// 実測345秒/回（本来の本店1店舗ぶんの取込で発生・実行数ログで確認）というGAS実行時間に達し、
// Node側fetch()の約5分タイムアウトで「fetch failed」→リトライの繰り返しに陥り、結果として
// PayPay銀行側のセッションタイムアウトを招いて後続の6店舗が全滅する連鎖障害の真因だった
// （bqFetchReservationRows_のOFFSETページング劣化＝2026-09-09修正と同型の
// 「成長し続けるデータに対するO(n)コストが積み重なって突然閾値を超える」パターン）。
// 同一実行内では店舗マスタは変化しないため、実行スコープの変数（_storeDirMemo_）に1回だけ
// キャッシュし、以後の同一実行内の呼び出しはCacheServiceにすら触らず即座に返す。
var _storeDirMemo_ = null;
function fetchStoreDirectory_() {
  if (_storeDirMemo_) return _storeDirMemo_;
  var cache = CacheService.getScriptCache();
  var ck = 'store_directory_v1';
  var cached = cache.get(ck);
  if (cached) { try { _storeDirMemo_ = JSON.parse(cached); return _storeDirMemo_; } catch (e) {} }
  try {
    var res = UrlFetchApp.fetch(STORE_DIRECTORY_URL_, {
      headers: { apikey: STORE_DIRECTORY_ANON_KEY_, Authorization: 'Bearer ' + STORE_DIRECTORY_ANON_KEY_ },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) throw new Error('store_directory_v http ' + res.getResponseCode());
    var rows = JSON.parse(res.getContentText());
    if (!rows || !rows.length) throw new Error('store_directory_v empty');
    var missingWx = [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].is_active && (rows[i].weather_lat == null || rows[i].weather_lon == null)) missingWx.push(rows[i].name);
    }
    if (missingWx.length) Logger.log('天気地点 未設定店舗（地域デフォルトにフォールバック）: ' + missingWx.join(', '));
    cache.put(ck, JSON.stringify(rows), 600);
    _storeDirMemo_ = rows;
    return rows;
  } catch (e) {
    Logger.log('fetchStoreDirectory_ フォールバック: ' + e);
    return null;
  }
}

// ================== Google口コミ（2026-11-06: Supabase直読み） ==================
// 正本は Supabase google_review_snapshots（Edge Function google-reviews-fetch が Places API から毎朝8時に取得）。
// View google_review_log_v が旧シート「口コミ推移ログ」と同じ8列（取得日・店舗名(=掲載名)・累計口コミ数・平均星・前回比(増加)・
// Google名称・住所・取得元）で返すので、app.js の ingestReview は無変更。公開データ（Googleの件数・星）なので anon キーで読む。
// 10分キャッシュ。取得失敗時は null を返し、呼び出し側(getData)はこれまでどおりシートの値を使う（止めない）。
var REVIEW_LOG_URL_ = 'https://uuvsxzhpxtghojoubjcc.supabase.co/rest/v1/google_review_log_v';
function fetchReviewLog_(months) {
  var cache = CacheService.getScriptCache();
  var ck = 'review_log_v1_' + (Number(months) || 0);
  var cached = cache.get(ck);
  if (cached) { try { return JSON.parse(cached); } catch (e) {} }
  try {
    var q = '?select=' + encodeURIComponent('取得日,店舗名,累計口コミ数,平均星,前回比,Google名称,住所,取得元') + '&order=' + encodeURIComponent('fetched_on.asc,店舗名.asc') + '&limit=20000';
    if (months && months > 0) { var co = new Date(); co.setMonth(co.getMonth() - months); q += '&fetched_on=gte.' + Utilities.formatDate(co, 'Asia/Tokyo', 'yyyy-MM-dd'); }
    var res = UrlFetchApp.fetch(REVIEW_LOG_URL_ + q, {
      headers: { apikey: STORE_DIRECTORY_ANON_KEY_, Authorization: 'Bearer ' + STORE_DIRECTORY_ANON_KEY_ },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) throw new Error('google_review_log_v http ' + res.getResponseCode());
    var rows = JSON.parse(res.getContentText());
    if (!rows || !rows.length) throw new Error('google_review_log_v empty');
    var header = ['取得日', '店舗名', '累計口コミ数', '平均星', '前回比(増加)', 'Google名称', '住所', '取得元'];
    var out = [header];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      out.push([r['取得日'], r['店舗名'], r['累計口コミ数'], r['平均星'] == null ? '' : Number(r['平均星']),
                r['前回比'] == null ? '' : r['前回比'], r['Google名称'] || '', r['住所'] || '', r['取得元'] || '']);
    }
    var js = JSON.stringify(out);
    if (js.length < 90000) cache.put(ck, js, 600); // CacheServiceの上限(100KB)未満のときだけ
    return out;
  } catch (e) {
    Logger.log('fetchReviewLog_ フォールバック（シートを使用）: ' + e);
    return null;
  }
}

// ================== 入金の繰越（開始残高）だけを全期間で計算して返す ==================
// クライアントは取得期間を13/24ヶ月に絞ると、それより前の現金売上・入金が読み込まれず
// 「累計残（繰越）」が0リセットされてズレる。ここでは全期間をサーバー側で読み、
// 店舗ごとの「指定日より前の 現金売上−入金」だけ（=数十個の数字）を軽く返す。
function depCarryNum_(v) {
  if (typeof v === 'number') return v;
  var n = parseFloat(String(v == null ? '' : v).replace(/[,\s¥￥円]/g, ''));
  return isNaN(n) ? 0 : n;
}
function depCarryDay_(v) {
  if (v instanceof Date) return new Date(v.getFullYear(), v.getMonth(), v.getDate()).getTime();
  var m = String(v).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : NaN;
}
function depCarryCol_(H, kws) {
  for (var k = 0; k < kws.length; k++) for (var c = 0; c < H.length; c++) {
    if (String(H[c]).indexOf(kws[k]) >= 0) return c;
  }
  return -1;
}
function depositCarry(p, session) {
  var before = depCarryDay_(p.before);
  if (isNaN(before)) return { ok: false, error: 'before日付が不正です（YYYY-MM-DD）' };
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var list = configuredSheets(ss);
  var dailyName = null, depName = null;
  for (var i = 0; i < list.length; i++) {
    if (list[i].key === 'daily') dailyName = list[i].name;
    if (list[i].key === 'deposit') depName = list[i].name;
  }

  // ① 入金（全期間）→ 店舗ごとの「before より前の入金合計」
  var depByStore = {};
  var depSh = depName ? ss.getSheetByName(depName) : null;
  if (depSh) {
    var dr = readSheet(depSh, 0, 'deposit'), dH = dr[0] || [];
    var dS = depCarryCol_(dH, ['店舗名', '店舗']), dD = depCarryCol_(dH, ['日付', '営業日', '入金日']), dA = depCarryCol_(dH, ['入金額', '入金合計', '入金']);
    for (var r = 1; r < dr.length; r++) {
      var t = depCarryDay_(dr[r][dD]); if (isNaN(t)) continue;
      if (t < before) { var st = String(dr[r][dS] || ''); depByStore[st] = (depByStore[st] || 0) + depCarryNum_(dr[r][dA]); }
    }
  }

  // ② 現金売上（全期間）→ 店舗ごとの「before より前」の現金合計（日別表と同じく全期間を未入金として累計）
  var cashByStore = {};
  var daySh = dailyName ? ss.getSheetByName(dailyName) : null;
  if (daySh) {
    var yr = readSheet(daySh, 0, 'daily'), yH = yr[0] || [];
    var yS = depCarryCol_(yH, ['店舗名', '店舗']), yD = depCarryCol_(yH, ['日付', '営業日', '勤務日', '年月日']), yC = depCarryCol_(yH, ['現金']);
    for (var r2 = 1; r2 < yr.length; r2++) {
      var t2 = depCarryDay_(yr[r2][yD]); if (isNaN(t2)) continue;
      if (t2 < before) { var st2 = String(yr[r2][yS] || ''); cashByStore[st2] = (cashByStore[st2] || 0) + depCarryNum_(yr[r2][yC]); }
    }
  }

  // ③ 店舗ごとに [店舗名, 現金合計, 入金合計] で返す（正規化・スコープ絞りはクライアント側）
  var seen = {}, rows = [];
  for (var k in cashByStore) seen[k] = 1;
  for (var k2 in depByStore) seen[k2] = 1;
  for (var s in seen) rows.push([s, cashByStore[s] || 0, depByStore[s] || 0]);
  rows = dataScopeCarry_(rows, session);  // 2026-12-23: 担当店だけのアカウントには担当店の行だけ
  return { ok: true, before: p.before, carry: rows };
}

// ================== BigQuery（明細分析：Dinii出数） ==================
var BQ_PROJECT = 'tori-analytics';                    // 課金・実行に使うプロジェクトID
var BQ_TABLE   = '`tori-analytics.dinii.orders`';     // 明細テーブル
// ダッシュボードに返す集計SQL（小さい結果＝スキャン最小・無料枠内）
function bqSqls_() {
  // sales=税込(販売金額税込) / sales_excl=税別(売価税抜×数量)。ダッシュボードで税込/税別を切替表示。
  return {
    '明細時間帯': 'SELECT EXTRACT(HOUR FROM checkout_at) AS hour, SUM(sales_incl) AS sales, SUM(price_excl*qty) AS sales_excl, COUNT(DISTINCT check_id) AS checks FROM ' + BQ_TABLE + ' GROUP BY hour ORDER BY hour',
    '明細商品':   'SELECT menu, SUM(sales_incl) AS sales, SUM(price_excl*qty) AS sales_excl, SUM(qty) AS qty FROM ' + BQ_TABLE + ' GROUP BY menu ORDER BY sales DESC LIMIT 100',
    '明細店舗':   'SELECT store_id, SUM(sales_incl) AS sales, SUM(price_excl*qty) AS sales_excl, COUNT(DISTINCT check_id) AS checks FROM ' + BQ_TABLE + ' GROUP BY store_id ORDER BY sales DESC',
    // 取込カバレッジ（月ごとの店舗数・日数・行数）。薄い月＝取りこぼし/導入前を発見して再取得依頼に使う。
    '明細カバレッジ': "SELECT FORMAT_DATE('%Y-%m', business_date) AS month, COUNT(DISTINCT store_id) AS stores, COUNT(DISTINCT business_date) AS days, COUNT(*) AS rows FROM " + BQ_TABLE + ' GROUP BY month ORDER BY month'
  };
}
// 店舗ID→店舗名の対応（DB_店舗ID対応シート）。無ければ空。
function bqStoreMap_() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_店舗ID対応');
  var map = {};
  if (sh && sh.getLastRow() > 1) {
    var v = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
    for (var i = 0; i < v.length; i++) { var id = String(v[i][0]).trim(), nm = String(v[i][1]).trim(); if (id && nm) map[id] = nm; }
  }
  return map;
}
// BQクエリを実行して [[見出し...],[行...]] を返す。失敗時は null。
// 2026-09-02修正（重大バグ）: BigQuery.Jobs.query()は1回の呼び出しでは結果の「1ページ目」しか
// 返さない（応答サイズの上限に達すると、まだ行が残っていてもpageTokenを付けて打ち切る）。
// 今まではres.rowsをそのまま使っており、行数が多いテーブル（予約等、データが積み上がって
// 大きくなったテーブル）ではORDER BYの先頭側（古い日付）だけが返り、直近・未来分がごっそり
// 欠落するという実害が出ていた（ユーザー報告「予約帳・予約分析が急に空になった」の根本原因。
// stg_reservationの行数が増えたタイミングで顕在化したとみられる）。pageTokenが無くなるまで
// Jobs.getQueryResults()でページを取り切るよう修正。
// 2026-10-03高速化: GAS標準のBigQuery機能(BigQuery.Jobs.query)は結果を圧縮せずに受け取るため、
// 約6,300行×13列の日次データで9.6秒かかっていた（BigQuery側の処理自体は0.25秒。bqSpeedCheck2/3で実測）。
// UrlFetchApp（自動で圧縮して受け取る）でREST APIを直接呼ぶと同じデータが1.7秒で取れる。
// REST側が何らかの理由で使えない（HTTPエラー・例外）ときだけ従来方式(bqRowsLegacy_)に自動で戻す。
function bqRowsRest_(sql) {
  try {
    var headers = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };
    var base = 'https://bigquery.googleapis.com/bigquery/v2/projects/' + BQ_PROJECT + '/queries';
    var r = UrlFetchApp.fetch(base, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: headers,
      payload: JSON.stringify({ query: sql, useLegacySql: false, timeoutMs: 30000, location: 'asia-northeast1' })
    });
    if (r.getResponseCode() !== 200) return undefined;
    var res = JSON.parse(r.getContentText());
    if (!res.jobComplete) return null;
    var fields = (res.schema && res.schema.fields) || [];
    var out = [fields.map(function (f) { return f.name; })];
    var rows = res.rows || [];
    for (var i = 0; i < rows.length; i++) out.push(rows[i].f.map(function (c) { return c.v; }));
    var jobId = res.jobReference && res.jobReference.jobId;
    var loc = (res.jobReference && res.jobReference.location) || 'asia-northeast1';
    var pageToken = res.pageToken, guard = 0;
    while (pageToken && jobId && guard < 500) {
      guard++;
      var pr = UrlFetchApp.fetch(base + '/' + encodeURIComponent(jobId) + '?location=' + encodeURIComponent(loc) + '&pageToken=' + encodeURIComponent(pageToken),
        { method: 'get', muteHttpExceptions: true, headers: headers });
      if (pr.getResponseCode() !== 200) return undefined;   // 途中で失敗したら従来方式でやり直す（中途半端な結果は返さない）
      var page = JSON.parse(pr.getContentText());
      var prows = page.rows || [];
      for (var j = 0; j < prows.length; j++) out.push(prows[j].f.map(function (c) { return c.v; }));
      pageToken = page.pageToken;
    }
    return out;
  } catch (e) { return undefined; }
}
function bqRows_(sql) {
  var viaRest = bqRowsRest_(sql);
  if (viaRest !== undefined) return viaRest;
  return bqRowsLegacy_(sql);
}
function bqRowsLegacy_(sql) {
  var res = BigQuery.Jobs.query({ query: sql, useLegacySql: false, timeoutMs: 30000 }, BQ_PROJECT);
  if (!res || !res.jobComplete) return null;
  var fields = (res.schema && res.schema.fields) || [];
  var out = [fields.map(function (f) { return f.name; })];
  var rows = res.rows || [];
  for (var i = 0; i < rows.length; i++) out.push(rows[i].f.map(function (c) { return c.v; }));
  var jobId = res.jobReference && res.jobReference.jobId;
  // 2026-09-02追加修正: ジョブが東京リージョン(asia-northeast1)で実行されている場合、
  // Jobs.getQueryResults()にlocationを渡さないと「Not found: Job」で失敗する（既存の
  // Jobs.get()呼び出し箇所と同じ注意点）。res.jobReference.locationを優先し、無ければ
  // このデータセットの既定リージョンにフォールバックする。
  var loc = (res.jobReference && res.jobReference.location) || 'asia-northeast1';
  var pageToken = res.pageToken;
  var guard = 0; // 無限ループ対策（1ページ最低数千行は返る想定のため、これで十分な上限）
  while (pageToken && jobId && guard < 500) {
    guard++;
    var page = BigQuery.Jobs.getQueryResults(BQ_PROJECT, jobId, { pageToken: pageToken, location: loc });
    var prows = page.rows || [];
    for (var j = 0; j < prows.length; j++) out.push(prows[j].f.map(function (c) { return c.v; }));
    pageToken = page.pageToken;
  }
  return out;
}
// キャッシュ付きでBQ明細集計を取得（10分キャッシュ＝再表示で再クエリしない）
function bqDetailSheets_(only, except) {
  var sqls = bqSqls_(), cache = CacheService.getScriptCache(), out = {};
  for (var key in sqls) {
    if (only && only.indexOf(key) < 0) continue;
    if (except && except.indexOf(key) >= 0) continue;
    try {
      var ck = 'bq_' + key, cached = cache.get(ck);
      if (cached) { out[key] = JSON.parse(cached); continue; }
      var rows = bqRows_(sqls[key]);
      if (rows && key === '明細店舗') {   // 店舗IDを店舗名に置換
        var m = bqStoreMap_();
        for (var r = 1; r < rows.length; r++) rows[r][0] = m[rows[r][0]] || rows[r][0];
        if (rows[0]) rows[0][0] = '店舗';
      }
      if (rows) { out[key] = rows; cache.put(ck, JSON.stringify(rows), 600); }
    } catch (e) { /* BQ未有効・権限エラー等でもダッシュボードは動かす */ }
  }
  return out;
}
// 手動テスト用：エディタから実行して結果をログ確認
function testBQ() { Logger.log(JSON.stringify(bqRows_(bqSqls_()['明細時間帯']))); }

// 店舗名→店舗ID（DB_店舗ID対応の逆引き）
function reverseStoreId_(name) { var m = bqStoreMap_(); for (var id in m) { if (m[id] === name) return id; } return null; }
// 文字列をMD5(16進32字)に短縮。CacheServiceのキー上限(250字)超えを防ぐ用。
function md5Hex_(s) {
  var b = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(s), Utilities.Charset.UTF_8);
  var h = ''; for (var i = 0; i < b.length; i++) { h += ('0' + (b[i] & 0xFF).toString(16)).slice(-2); }
  return h;
}
// BQモード各アクション(bqDailyStore/bqGetPL/bqGetDeposit/bqGetMedia)共通のキャッシュ（10分・
// 実装指示書_ダッシュボード高速化タスク3）。bqDetailの既存キャッシュと同じ考え方をヘルパー化した。
// キーは呼び出し元ごとに条件（months・店舗権限スコープ等）を含めた文字列をそのままMD5短縮する
// （CacheServiceのキー上限250字対策。担当店舗が多いアカウントだと素の文字列で超えうる）。
function bqCacheKey_(prefix, parts) {
  var raw = prefix + '_' + parts.join('_');
  return raw.length > 200 ? prefix + '_' + md5Hex_(raw) : raw;
}
// PL（stg_pl）は他と違い、書き込み直後に画面に反映されないと「入力したのに消えた」ように見える
// （bqSyncPLで直接同期する設計のため）。世代番号をキャッシュキーに混ぜ、bqSyncPL成功のたびに
// 世代を進めることで、店舗権限スコープごとに何通りもあるキャッシュキーを個別に消さなくても
// 一括で無効化できるようにする（2026-08-23追加）。
function bqCacheGen_(kind) {
  try { return PropertiesService.getScriptProperties().getProperty('BQ_CACHE_GEN_' + kind) || '0'; } catch (e) { return '0'; }
}
function bqCacheGenBump_(kind) {
  try {
    var props = PropertiesService.getScriptProperties();
    props.setProperty('BQ_CACHE_GEN_' + kind, String((Number(props.getProperty('BQ_CACHE_GEN_' + kind)) || 0) + 1));
  } catch (e) {}
}
// CacheServiceは1キーあたり100KBまでのため、bqDailyStore/bqGetMedia等の全期間・全店舗結果は
// 素の1キーだと簡単に超えてしまい、キャッシュがずっと無効なまま気づかない（実測で発覚・2026-08-23）。
// 長い文字列を複数キーに分割して保存し、読むときに結合する（チャンク数はkey+'_n'に記録）。
function bqCacheGet_(key) {
  try {
    var cache = CacheService.getScriptCache();
    var n = Number(cache.get(key + '_n'));
    if (!n) return null;
    var parts = [];
    for (var i = 0; i < n; i++) {
      var part = cache.get(key + '_' + i);
      if (part == null) return null; // どれか1チャンクでも欠けていたら（TTL境界等）諦めて再取得させる
      parts.push(part);
    }
    var o = JSON.parse(parts.join('')); o.cached = true; return o;
  } catch (e) { return null; }
}
function bqCachePut_(key, obj) {
  try {
    var s = JSON.stringify(obj);
    var CHUNK = 90000; // 日本語（UTF-8で1文字最大3バイト）混在でも100KB/キーに収まる保守的な文字数
    var n = Math.max(1, Math.ceil(s.length / CHUNK));
    if (n > 20) return; // 20チャンク(=文字数ベースで最大180万字)を超える巨大結果はキャッシュ自体を諦める
    var puts = {}; for (var i = 0; i < n; i++) puts[key + '_' + i] = s.slice(i * CHUNK, (i + 1) * CHUNK);
    puts[key + '_n'] = String(n);
    CacheService.getScriptCache().putAll(puts, 600);
  } catch (e) { /* キャッシュに失敗してもBQモード自体は動き続ける */ }
}
// 明細分析のランチ/ディナー絞り込み（2026-08-30追加）用。dinii明細CSVには「営業区分」に相当する列が
// 無い（分類名称・メニュー名等はメニューの種類であって時間帯区分ではない）ため、時刻で判定する。
// 新しくデータ源を増やさず、予約タブの営業時間設定（DB_営業時間・店舗×曜日区分×営業区分×開店/閉店
// 時刻。§storeHoursSheet_）を流用する： 店舗ごとに「営業区分」に"昼"を含む行の閉店時刻の最大値を
// 「その店のランチ→ディナーの境目」とみなす（曜日ごとの違いは無視する簡略化。明細分析は月単位等
// まとまった期間の集計であり、曜日別に厳密に分けると複雑になりすぎるため）。設定が無い店舗は
// 呼び出し側が既定値（16時）にフォールバックする。
// 2026-08-30改良（ユーザー指摘）: 当初は店舗ごとに「昼の部」閉店時刻を1つだけ採用する簡略版だったが、
// 「土日は13時開店でも夜の部（＝ランチにはならない）」という指摘を受け、app.jsのresolveStoreHoursPeriods_
// と同じ優先順位（個別曜日名 > 平日/土日/土日祝 > 空欄既定）で店舗×曜日(0=日〜6=土)ごとに判定するよう
// 変更。その曜日に当てはまる営業時間の中に「昼の部」が無ければ（例:土日が夜の部のみの店）、その曜日は
// 一日中ランチ扱いにしない。祝日の特別営業は今回は対象外（祝トークンは常に非該当として扱う。通常の
// 曜日ルールにフォールバックする＝土日祝は土日と同じ扱いになる）。
function lunchCutoffMatrix_() {
  var sh = storeHoursSheet_();
  var last = sh.getLastRow();
  var byStore = {};
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 6).getValues(); // 店舗,曜日区分,営業区分,開店時刻,閉店時刻,メモ
    for (var i = 0; i < vals.length; i++) {
      var store = String(vals[i][0] || '').trim();
      if (!store) continue;
      var spec = String(vals[i][1] || '').trim();
      var seg = String(vals[i][2] || '').trim();
      var cm = String(rsvTimeCell_(vals[i][4]) || '').match(/(\d{1,2}):(\d{2})/);
      if (!cm) continue; // 閉店時刻が読めない行はスキップ
      (byStore[store] = byStore[store] || []).push({ spec: spec, isLunch: seg.indexOf('昼') >= 0, close: (+cm[1]) + (+cm[2]) / 60 });
    }
  }
  var dayNames = ['日', '月', '火', '水', '木', '金', '土'];
  var out = {};
  for (var store2 in byStore) {
    var rows = byStore[store2];
    var days = [];
    for (var dow = 0; dow <= 6; dow++) {
      var best = -1, group = [];
      for (var ri = 0; ri < rows.length; ri++) {
        var r = rows[ri], score = -1;
        if (!r.spec) score = 0;
        else {
          var tokens = r.spec.split(/[,、\/\s]+/).map(function (t) { return t.trim(); }).filter(Boolean);
          for (var ti = 0; ti < tokens.length; ti++) {
            var t = tokens[ti];
            if (t === '平日') { if (dow >= 1 && dow <= 5) score = Math.max(score, 2); }
            else if (t === '土日' || t === '週末') { if (dow === 0 || dow === 6) score = Math.max(score, 2); }
            else if (t === '土日祝') { if (dow === 0 || dow === 6) score = Math.max(score, 2); } // 祝判定は今回対象外
            else if (t === '祝') { /* 祝日判定は今回対象外のため常に非該当 */ }
            else if (dayNames.indexOf(t) >= 0) { if (dayNames[dow] === t) score = Math.max(score, 3); }
          }
        }
        if (score > best) { best = score; group = [r]; }
        else if (score === best && score >= 0) group.push(r);
      }
      if (best < 0) { days.push(null); continue; } // この曜日に当てはまる営業時間設定が無い
      var lunchRows = group.filter(function (rr) { return rr.isLunch; });
      days.push(lunchRows.length ? { lunchOk: true, cutoff: Math.max.apply(null, lunchRows.map(function (rr) { return rr.close; })) } : { lunchOk: false });
    }
    out[store2] = days;
  }
  return out; // {店舗名: [dow0(日)〜dow6(土)の {lunchOk,cutoff}|{lunchOk:false}|null]}（未設定店舗はキー無し）
}
// 2026-09-02追加（担当D調査・調査レポート_ユーザー報告3件_2026-09-02.md③追記）: 経営ダッシュボードの
// 「営業区分別売上」パネル(app.js segSplit())が使っている分類ロジックのサーバー側移植。DB_媒体分類
// シート（媒体名→入店用途・営業区分の対応表）を読み、app.jsのmediaClassOf()と同じ規則（シート優先・
// 無ければ「ランチ|昼」を含む媒体名だけランチ、それ以外はディナー）で分類する。
// この一覧を変更した場合はapp.jsのmediaClassOf()も合わせて直すこと（DB_媒体分類という同じシートを
// 読んでいるのでロジックの意味は共通・正規表現の実体だけ2箇所に複製している）。
function bqMediaClassMap_() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_媒体分類');
  var map = {};
  if (!sh) return map;
  var last = sh.getLastRow();
  if (last < 2) return map;
  var vals = sh.getRange(2, 1, last - 1, 3).getValues();
  for (var i = 0; i < vals.length; i++) {
    var media = String(vals[i][0] || '').trim();
    if (!media) continue;
    map[media] = { use: String(vals[i][1] || '').trim(), seg: String(vals[i][2] || '').trim() };
  }
  return map;
}
function bqMediaSegOf_(map, media) {
  var s = String(media == null ? '' : media).trim();
  var hit = map[s];
  if (hit && hit.seg) return hit.seg;
  return /ランチ|昼/.test(s) ? 'ランチ' : 'ディナー';
}
// bqDetail()の集計ロジックのバージョン。キャッシュキーに含める（2026-09-02追加・担当D提案）。
// 計算式・分類ロジック等、返す数字が変わりうる変更をしたら1つ増やすこと（デプロイ直後に古い
// キャッシュ結果が最大15分残ってしまう混乱を防ぐ）。v2=TK-38（stg_mediaベースの営業区分集計へ変更）。
var BQ_DETAIL_LOGIC_VER = 2;
// 明細分析（対話的）：期間 from〜to・店舗で絞り、時間帯別/商品別/店舗別を集計して返す。
// guests=客数・checks=組数は、店舗別(st)の集計だけレジ実績(fact_daily_store)の実数に差し替える
// （2026-08-23〜。2026-08-30に部分差し替えへ変更）。実績が期間の一部までしか揃っていない場合は、
// 揃っている範囲だけ実績値・残りはdinii明細からの推定を足し合わせる（「今月」表示は既定でtoが
// 月末固定のため、月の途中は必ず一部未来分が推定になる。以前は全期間揃うまで丸ごと推定のままだった）。
// 時間帯別(hour)は日次粒度の実績と紐づけられないため、引き続きお通し数ベースの推定
// （お通し=1人1品の慣習）・明細ベースの会計数のまま。
function bqDetail(p, session) {
  var from = String(p.from || '').slice(0, 10), to = String(p.to || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return { ok: false, error: 'bad date range' };
  var where = "WHERE business_date BETWEEN DATE('" + from + "') AND DATE('" + to + "')";
  // 権限：全店でないアカウント（店舗・担当店舗のみ）は、必ず担当店舗に限定する（明細の全店閲覧を防ぐ）
  var sessStores = String(session && session.stores || '').trim();
  var restricted = sessStores && sessStores !== '全店';
  var scopeKey = 'all';
  if (restricted) {
    var allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
    var mm = bqStoreMap_(), allowIds = [];
    for (var idk in mm) if (allowNames.indexOf(mm[idk]) >= 0) allowIds.push(idk);
    if (!allowIds.length) return { ok: true, hour: [], item: [], store: [], hourItem: [], note: '権限内の店舗なし' };
    scopeKey = allowIds.slice().sort().join('.');
    if (p.store && p.store !== 'all' && allowNames.indexOf(p.store) >= 0) {
      var one = reverseStoreId_(p.store);
      where += " AND store_id = '" + String(one).replace(/'/g, '') + "'";
    } else {
      where += " AND store_id IN ('" + allowIds.join("','") + "')"; // 担当店舗すべて（全店要求は拒否してここに落とす）
    }
  } else if (p.store && p.store !== 'all') {
    var id = reverseStoreId_(p.store);
    if (id) where += " AND store_id = '" + String(id).replace(/'/g, '') + "'";
    else return { ok: true, hour: [], item: [], store: [], note: 'store_id未対応' };
  }
  // 営業区分（ランチ/ディナー）絞り込み（2026-08-30追加・曜日ごとの判定に改良）。dinii明細にはこの
  // 区分の列が無いため、予約タブの営業時間設定（DB_営業時間・§lunchCutoffMatrix_）を店舗×曜日
  // （0=日〜6=土）で流用する。会計時刻(checkout_at)の曜日ごとに「昼の部」があるかどうかを見るため、
  // 「土日は夜の部のみ（13時開店でもランチにならない）」というケースにも対応する。
  var segment = (p.segment === 'lunch' || p.segment === 'dinner') ? p.segment : '';
  if (segment) {
    var defaultCutoff = 16; // 店舗が丸ごと未設定の時だけ使う既定値（曜日を問わず適用）
    var matrix = lunchCutoffMatrix_();
    var sidMap = bqStoreMap_();
    var hourDecExpr = "(EXTRACT(HOUR FROM checkout_at) + EXTRACT(MINUTE FROM checkout_at)/60.0)";
    var dowExpr = "EXTRACT(DAYOFWEEK FROM business_date)"; // BigQuery: 1=日〜7=土
    var storeParts = [];
    for (var sid in sidMap) {
      var snm = sidMap[sid];
      var days = matrix[snm]; // [dow0(日)〜dow6(土)] or undefined（店舗丸ごと未設定）
      var dowExprForStore;
      if (!days) {
        dowExprForStore = hourDecExpr + " < " + defaultCutoff; // 店舗が丸ごと未設定＝曜日を問わず既定値
      } else {
        var dowParts = [];
        for (var dow = 0; dow <= 6; dow++) {
          var info = days[dow];
          var lunchCond = (info && info.lunchOk) ? (hourDecExpr + " < " + info.cutoff) : 'FALSE';
          dowParts.push("WHEN " + (dow + 1) + " THEN " + lunchCond); // BQのDAYOFWEEKは1=日始まり
        }
        dowExprForStore = "(CASE " + dowExpr + " " + dowParts.join(' ') + " ELSE FALSE END)";
      }
      storeParts.push("WHEN store_id='" + String(sid).replace(/'/g, "''") + "' THEN " + dowExprForStore);
    }
    var isLunchExpr = storeParts.length ? "(CASE " + storeParts.join(' ') + " ELSE " + hourDecExpr + " < " + defaultCutoff + " END)" : (hourDecExpr + " < " + defaultCutoff);
    var whereBase = where; // segment条件を付ける前のwhere（客数・組数の按分比の分母クエリで再利用する）
    where += " AND " + (segment === 'lunch' ? isLunchExpr : ("NOT " + isLunchExpr));
  }
  // 集計基準: checkout=会計時(既定) / order=オーダー時(各明細) / arrival=来店時(伝票の最初のオーダー)
  var basis = (p.basis === 'order' || p.basis === 'arrival') ? p.basis : 'checkout';
  // キャッシュ（同じ条件は再クエリしない・15分）。scopeKeyを含め、権限の違うユーザー間でキャッシュが混ざらないようにする。
  var cache = CacheService.getScriptCache();
  // 担当店舗が多いとscopeKey(店舗IDの連結)が長くなりキー上限250字を超える→MD5で短縮する
  // BQ_DETAIL_LOGIC_VERをキーに含める（2026-09-02追加・担当D提案）: TK-38のように計算式自体を
  // 変えるデプロイをした直後、既存の「全店・ディナー」等のキャッシュが最大15分古い計算結果の
  // まま残り、店舗を個別選択したときだけ直って見える、という混乱が実際に起きた。今後、bqDetail()
  // の集計ロジックを変える変更をする時はこの定数を手で1つ増やすこと（デプロイのたびにキャッシュが
  // 自動的に無効化される）。
  var ckRaw = 'det_v' + BQ_DETAIL_LOGIC_VER + '_' + from + '_' + to + '_' + (p.store || 'all') + '_' + basis + '_' + (segment || 'all') + '_' + scopeKey;
  var ck = ckRaw.length > 200 ? 'det_' + md5Hex_(ckRaw) : ckRaw;
  var hit = cache.get(ck);
  if (hit) { try { var o = JSON.parse(hit); o.cached = true; return o; } catch (e2) {} }
  var T = BQ_TABLE, G = "SUM(IF(menu LIKE '%お通し%', qty, 0)) AS guests";
  // 売上区分（税別）: コース=1800/人をドリンク・残りフード / サービス料=50%ずつ / カラオケ=全額 / 単品はキーワードでドリンク・他フード
  var L = 'price_excl*qty';
  var CAT = "CONCAT(IFNULL(category,''),'|',IFNULL(menu,''))";
  var IS_KARA = "menu LIKE '%カラオケ%'";
  var IS_SVC = "menu LIKE '%サービス料%'";
  var IS_COURSE = "(category LIKE '%コース%' OR category LIKE '%プラン%' OR menu LIKE '%コース%')";
  var DRINK_RE = "r'ビール|サワー|ハイボール|酎ハイ|チューハイ|ソフトドリンク|ドリンク|ワイン|日本酒|焼酎|カクテル|ウイスキー|ウィスキー|梅酒|レモン|ホッピー|果実酒|スパークリング|シャンパン|ノンアル|茶割|ハイ|飲み放題|飲放|生ビール|瓶ビール|グラス|ボトル|日本酒|酒'";
  var IS_DRINK = "REGEXP_CONTAINS(" + CAT + ", " + DRINK_RE + ")";
  var KARA = "SUM(CASE WHEN " + IS_KARA + " THEN " + L + " ELSE 0 END) AS karaoke";
  var DRINK = "SUM(CASE WHEN " + IS_KARA + " THEN 0 WHEN " + IS_SVC + " THEN (" + L + ")*0.5 WHEN " + IS_COURSE + " THEN LEAST(1800,price_excl)*qty WHEN " + IS_DRINK + " THEN " + L + " ELSE 0 END) AS drink";
  var FOOD = "SUM(CASE WHEN " + IS_KARA + " THEN 0 WHEN " + IS_SVC + " THEN (" + L + ")*0.5 WHEN " + IS_COURSE + " THEN GREATEST(price_excl-1800,0)*qty WHEN " + IS_DRINK + " THEN 0 ELSE " + L + " END) AS food";
  // 会計数（明細ベース・傾向把握用）。※ダッシュボードの「組数」はレジ準拠の日別売上シートを使用。
  var VCHK = "COUNT(DISTINCT check_id) AS checks";
  // 時間帯の集計元: 会計時=checkout_at / オーダー時=order_at / 来店時=伝票ごとのMIN(order_at)
  var hourFrom, hourCol;
  if (basis === 'arrival') {
    hourCol = 'arr';
    hourFrom = "(SELECT *, MIN(order_at) OVER (PARTITION BY store_id, business_date, check_id) AS arr FROM " + T + " " + where + ")";
  } else {
    hourCol = (basis === 'order') ? 'order_at' : 'checkout_at';
    hourFrom = T + " " + where;
  }
  // 時間帯×商品の出数（0円商品も含む）。出数上位40商品に絞って、時間帯ごとの出数・売上を返す。
  var topMenuSql = "SELECT menu FROM " + T + " " + where + " GROUP BY menu ORDER BY SUM(qty) DESC LIMIT 40";
  var hiFrom, hiWhere;
  if (basis === 'arrival') {
    hiFrom = hourFrom; // arr入りサブクエリ（where適用済み）
    hiWhere = "WHERE menu IN (" + topMenuSql + ")";
  } else {
    hiFrom = T;
    hiWhere = where + " AND menu IN (" + topMenuSql + ")";
  }
  try {
    var hour = bqRows_("SELECT EXTRACT(HOUR FROM " + hourCol + ") AS hour, SUM(sales_incl) AS sales, SUM(price_excl*qty) AS sales_excl, " + VCHK + ", " + G + ", SUM(qty) AS qty FROM " + hourFrom + " GROUP BY hour ORDER BY hour");
    var item = bqRows_("SELECT menu, SUM(sales_incl) AS sales, SUM(price_excl*qty) AS sales_excl, SUM(qty) AS qty FROM " + T + " " + where + " GROUP BY menu ORDER BY sales DESC LIMIT 2000"); // 500だと全店・月間で商品数が超過し0円商品などが丸ごと欠落する
    var st = bqRows_("SELECT store_id, SUM(sales_incl) AS sales, SUM(price_excl*qty) AS sales_excl, " + VCHK + ", " + G + ", " + DRINK + ", " + KARA + ", " + FOOD + " FROM " + T + " " + where + " GROUP BY store_id ORDER BY sales DESC");
    if (st) {
      var m = bqStoreMap_();
      // 2026-08-30追加（担当D指摘）: dinii側店舗名(DB_店舗ID対応経由)とfact_daily_store側店舗名
      // (store_aliases正規化済み)の突合が完全一致頼みだった。表記ゆれがあると下のrealMap/tailMapの
      // 突合が静かに外れ（PL画面のresolveStore()と同種のバグ）、その店舗だけ実績への差し替えが
      // 発火しなくなる。既存のbqStoreNameIndex_()/bqResolveStoreName_()（他のBQミラーで実績あり・
      // 取得失敗時は無害にスキップされる設計）で正準化してから使う。
      var snIdx = bqStoreNameIndex_();
      for (var r = 1; r < st.length; r++) { st[r][0] = m[st[r][0]] || st[r][0]; st[r][0] = bqResolveStoreName_(snIdx, st[r][0]); }
      if (st[0]) st[0][0] = '店舗';
      // 客数・組数は、dinii明細の「お通し」注文数からの推定ではなく、レジ実績(fact_daily_store)の
      // 実数に差し替える（2026-08-23変更・ユーザー指摘。Day4のBigQueryミラーで実績が取得できる
      // ようになったため）。店舗名で突合。時間帯別(hour)は日次粒度の実績と紐づけられないため、
      // 引き続きお通し数からの推定のまま。
      try {
        // fact_daily_storeは日次バッチ同期（Mac mini・毎日11時頃）のミラーのため、直近1日以上遅れることがある
        // （同期ホストの再起動等で更に遅れる場合も）。
        // ※単純にMAX(date)を取ると、月末まで日付欄だけ先に埋まっているテンプレート行（実績はまだ0件）を
        //   拾ってしまい、常に「揃っている」と誤判定してガードが機能しなくなる（2026-08-23発覚・reportDataBQと
        //   同じ「実績が入っている行に限定」の対策を流用）。
        var maxRow = bqRows_("SELECT MAX(date) AS d FROM `" + BQ_PROJECT + "." + BQ_SALES_DATASET + ".fact_daily_store` WHERE net_sales > 0 OR guests_total > 0");
        var maxDate = (maxRow && maxRow[1] && maxRow[1][0]) ? String(maxRow[1][0]) : '';
        // 2026-08-30修正（担当D報告・原因: app.js detailRange()の既定「今月」表示はtoを月末固定で
        // 送ってくる＝月の途中は必ずmaxDate<toになる）。従来は「toまで完全に揃っている場合のみ全置換」の
        // all-or-nothingガードだったため、「今月」表示中は実績が1件もあってもほぼ常に発火せず、月全体・
        // 全店が丸ごと推定値のまま表示され続けていた（実害：ダッシュボードと数字が食い違う）。
        // 揃っている範囲[from, min(to,maxDate)]だけ実績値に差し替え、揃っていない残り(maxDate, to]は
        // 従来どおりdinii明細からの推定を足し合わせる部分差し替えに変更（realTo>=fromの時だけ実施。
        // maxDateがfromより前＝その期間はまだ実績が1件も無いなら、従来どおり全体を推定値のままにする）。
        var realTo = (maxDate && maxDate < to) ? maxDate : to;
        // 2026-08-30追加・改良: 当初は営業区分（segment）で絞り込んでいる時はレジ実績への差し替え
        // 自体を行わず明細(dinii)推定のみを返していたが、ユーザーから「全体だと合っているのにディナー
        // だけにすると数字がまたズレる」と指摘され、実績を活かせるよう変更。fact_daily_storeは日次合計
        // のみでランチ/ディナー別を持たないため、①まずこのブロックでフルデイ（営業区分を問わない）の
        // 実績＋推定の合計（day*）を出し、②segmentがある時だけ、明細(dinii)から算出した「その区分の
        // 構成比」（絞り込み後の推定÷フルデイの推定）をday*に掛けて按分する（下のfor文内）。
        if (maxDate && realTo >= from) {
          var realWhere = "WHERE date BETWEEN DATE('" + from + "') AND DATE('" + realTo + "')";
          if (restricted) {
            realWhere += " AND store_name IN ('" + allowNames.map(function (n) { return String(n).replace(/'/g, "''"); }).join("','") + "')";
          } else if (p.store && p.store !== 'all') {
            realWhere += " AND store_name = '" + String(p.store).replace(/'/g, "''") + "'";
          }
          // 純売上(net_sales)は税抜(PLのFL比計算等で使われているのと同じ前提)。税込は概算(×1.1)で埋める。
          var real = bqRows_("SELECT store_name, SUM(guests_total) guests, SUM(parties_total) checks, SUM(net_sales) sales_excl FROM `" + BQ_PROJECT + "." + BQ_SALES_DATASET + ".fact_daily_store` " + realWhere + " GROUP BY store_name");
          // realTo<to（＝実績が期間の終端まで揃っていない）の場合、揃っていない残り(realTo, to]分だけ
          // dinii明細から同じ推定ロジックで計算し、実績に足し合わせる（store_idの明細をstore_name突合するため
          // bqStoreMap_()で変換）。realTo>=to（全期間揃っている）ならtailは空のままでよい。
          var tailMap = {};
          if (realTo < to) {
            var tailWhere = "WHERE business_date > DATE('" + realTo + "') AND business_date <= DATE('" + to + "')";
            if (restricted) {
              tailWhere += " AND store_id IN ('" + allowIds.join("','") + "')";
            } else if (p.store && p.store !== 'all') {
              var tid = reverseStoreId_(p.store);
              if (tid) tailWhere += " AND store_id = '" + String(tid).replace(/'/g, '') + "'";
            }
            var tail = bqRows_("SELECT store_id, SUM(price_excl*qty) AS sales_excl, " + VCHK + ", " + G + " FROM " + T + " " + tailWhere + " GROUP BY store_id");
            if (tail) {
              var sm = bqStoreMap_();
              for (var ti = 1; ti < tail.length; ti++) {
                var tname = sm[tail[ti][0]] || tail[ti][0];
                tailMap[tname] = { sales_excl: Number(tail[ti][1] || 0), checks: Number(tail[ti][2] || 0), guests: Number(tail[ti][3] || 0) };
              }
            }
          }
          // segmentがある時だけ、按分の分母（その店舗・期間の営業区分を問わないdinii推定合計）を
          // 追加で取得する（whereBase＝segment条件を付ける前のwhere）。stg_media側で実データが
          // 取れる店舗ではこの按分自体を使わなくなる（下のmediaSegMap参照）が、stg_mediaに data が
          // 無い店舗・期間向けのフォールバックとして残す。
          var stFullMap = {};
          if (segment) {
            var stFull = bqRows_("SELECT store_id, SUM(price_excl*qty) AS sales_excl, " + VCHK + ", " + G + " FROM " + T + " " + whereBase + " GROUP BY store_id");
            if (stFull) {
              var m2 = bqStoreMap_(), snIdx2 = bqStoreNameIndex_();
              for (var fi = 1; fi < stFull.length; fi++) {
                var fname = bqResolveStoreName_(snIdx2, m2[stFull[fi][0]] || stFull[fi][0]);
                stFullMap[fname] = { sales_excl: Number(stFull[fi][1] || 0), checks: Number(stFull[fi][2] || 0), guests: Number(stFull[fi][3] || 0) };
              }
            }
          }
          // 2026-09-02追加（担当D調査③追記・経営ダッシュボードと数字が一致しない件への根本対応）:
          // 経営ダッシュボードの「営業区分別売上」パネルはstg_media（媒体ごとの実客数・実売上）を
          // DB_媒体分類で分類して集計しており、上のdinii明細按分（お通し/VCHKベースの推定）とは全く
          // 別のデータ源。segmentがある時は、可能な限りこちらの実データを直接使い、ダッシュボードと
          // 原理的に一致する数字を返す（stg_mediaに対象店舗・期間のデータが無い場合だけ、上の按分に
          // フォールバックする）。
          var mediaSegMap = {};
          if (segment) {
            var mWhere = "WHERE date BETWEEN DATE('" + from + "') AND DATE('" + to + "')";
            if (restricted) {
              mWhere += " AND store_name IN ('" + allowNames.map(function (n) { return String(n).replace(/'/g, "''"); }).join("','") + "')";
            } else if (p.store && p.store !== 'all') {
              mWhere += " AND store_name = '" + String(p.store).replace(/'/g, "''") + "'";
            }
            var mRows = bqRows_("SELECT store_name, media_name, SUM(guests) g, SUM(parties) p, SUM(net_sales) s FROM `" +
              BQ_PROJECT + "." + BQ_SALES_DATASET + ".stg_media` " + mWhere + " GROUP BY store_name, media_name");
            if (mRows) {
              var mcMap = bqMediaClassMap_();
              var wantSeg = segment === 'lunch' ? 'ランチ' : 'ディナー';
              for (var mi = 1; mi < mRows.length; mi++) {
                var mr = mRows[mi];
                if (bqMediaSegOf_(mcMap, mr[1]) !== wantSeg) continue;
                var mStore = String(mr[0] || '').trim();
                var acc = mediaSegMap[mStore] || { guests: 0, checks: 0, sales_excl: 0 };
                acc.guests += Number(mr[2] || 0); acc.checks += Number(mr[3] || 0); acc.sales_excl += Number(mr[4] || 0);
                mediaSegMap[mStore] = acc;
              }
            }
          }
          if (real) {
            var realMap = {};
            for (var ri = 1; ri < real.length; ri++) realMap[real[ri][0]] = { guests: Number(real[ri][1] || 0), checks: Number(real[ri][2] || 0), sales_excl: Number(real[ri][3] || 0) };
            for (var si = 1; si < st.length; si++) {
              var rm = realMap[st[si][0]];
              if (!rm) continue; // その店舗の実績行が1件も無い（新規店舗等）ならこれまでどおり全期間推定のまま
              var tm = tailMap[st[si][0]] || { guests: 0, checks: 0, sales_excl: 0 };
              // フルデイ（営業区分を問わない）の「揃っている範囲は実績値・揃っていない残りはdinii明細
              // からの推定」を合算
              var dayChecks = rm.checks + tm.checks;
              var dayGuests = rm.guests + tm.guests;
              var daySalesExcl = rm.sales_excl + tm.sales_excl;
              // segChecks0/oldExclは「絞り込み後（segment適用済み）」のdinii明細推定・按分前の値
              // （2026-09-02修正でsegGuests0=お通しベースの絞り込み後客数推定は未使用になったため削除）
              var segChecks0 = Number(st[si][3]) || 0;
              var oldExcl = Number(st[si][2]) || 0;
              var finalChecks, finalGuests, finalSalesExcl;
              if (segment) {
                var msm = mediaSegMap[st[si][0]];
                if (msm && (msm.guests > 0 || msm.sales_excl > 0)) {
                  // 2026-09-02修正（担当D調査③追記・経営ダッシュボードと数字が一致しない件）: dinii明細
                  // からの按分ではなく、stg_media（経営ダッシュボードのsegSplit()と同じ実データ源）を
                  // 直接使う。按分ではなく実測値そのものなので、原理的にダッシュボードと一致する。
                  finalChecks = msm.checks; finalGuests = msm.guests; finalSalesExcl = msm.sales_excl;
                } else {
                  // stg_mediaにこの店舗・期間のデータが無い場合だけ、従来のdinii明細按分にフォールバック。
                  var full = stFullMap[st[si][0]];
                  if (!full || !(full.checks > 0) || !(full.sales_excl > 0)) continue; // 按分の材料も無ければこの店舗はdinii推定のまま触らない
                  // 客数・組数・売上のいずれも「絞り込み後の推定 ÷ フルデイの推定」＝その区分の構成比を
                  // フルデイの実績（dayChecks等）に掛けて按分する。客数按分は会計数（VCHK）ベースの
                  // 構成比を使う（お通し数ベースだとランチが常に0になっていたため。2026-09-02修正）。
                  finalChecks = dayChecks * (segChecks0 / full.checks);
                  finalGuests = dayGuests * (segChecks0 / full.checks);
                  finalSalesExcl = daySalesExcl * (oldExcl / full.sales_excl);
                }
              } else {
                finalChecks = dayChecks; finalGuests = dayGuests; finalSalesExcl = daySalesExcl;
              }
              st[si][3] = Math.round(finalChecks); st[si][4] = Math.round(finalGuests);
              // 売上も同様に按分・合算。明細(dinii)は一部の売上しか拾えておらず店舗によっては実績の
              // 6〜7割程度しか積み上がらないと判明済み（2026-08-23）のため、ドリンク/フード/カラオケの
              // 内訳は明細からしか出せない前提で、内訳どうしの構成比は維持したまま合計が上の
              // finalSalesExclに一致するよう比例配分し直す（oldExclは絞り込み後のdinii推定の元の合計）。
              var scale = oldExcl > 0 ? (finalSalesExcl / oldExcl) : 1;
              st[si][5] = Math.round((Number(st[si][5]) || 0) * scale); // ドリンク
              st[si][6] = Math.round((Number(st[si][6]) || 0) * scale); // カラオケ
              st[si][7] = Math.round((Number(st[si][7]) || 0) * scale); // フード
              st[si][2] = Math.round(finalSalesExcl);                   // 売上（税別）
              st[si][1] = Math.round(finalSalesExcl * 1.1);             // 売上（税込・概算＝税別×1.1）
            }
          }
        }
      } catch (eReal) { /* 実績が取れなければ従来の推定値のまま（BQエラー等で明細分析自体を止めない） */ }
    }
    var hourItem = bqRows_("SELECT EXTRACT(HOUR FROM " + hourCol + ") AS hour, menu, SUM(qty) AS qty, SUM(sales_incl) AS sales FROM " + hiFrom + " " + hiWhere + " GROUP BY hour, menu");
    var res = { ok: true, hour: hour || [], item: item || [], store: st || [], hourItem: hourItem || [], basis: basis, segment: segment || '' };
    try { cache.put(ck, JSON.stringify(res), 900); } catch (e3) { /* 100KB超はキャッシュしない */ }
    return res;
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}

// ===== 推移分析タブ用: 分析_日別店舗のBigQueryミラー(fact_daily_store)から読む =====
// 2026-08-22 データ基盤ロードマップ Phase4「切替」。タブ単位のデータソース切替の第一弾。
// bqDetailと同じ方針（ログイン必須・session.storesで店舗スコープ制限）。
// 既存の`action:'data'`が返す sheets.daily と同じ形（ヘッダー行＋データ行の2次元配列、
// ヘッダーはingestDaily()がキーワードで検出する日本語ラベル）で返すことで、
// クライアント側のingestSheets()/ingestDaily()/viewAnalysis()を一切変更せずに済む設計。
var BQ_DAILY_STORE_HEADER = ['日付', '店舗名', '純売上', '総客数', 'アルバイト人件費', '社員人件費', '人件費合計', '仕入', '現金', '社員給与賞与', '法定福利費', '通勤手当', '組数'];
function bqDailyStore(p, session) {
  try {
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    var where = '';
    if (restricted) {
      var allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (!allowNames.length) return { ok: true, sheets: { daily: [BQ_DAILY_STORE_HEADER] } };
      where = "WHERE store_name IN ('" + allowNames.map(function (n) { return String(n).replace(/'/g, "''"); }).join("','") + "')";
    }
    var months = Number(p.months) || 0;
    if (months > 0) {
      var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - months);
      var cutoffStr = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd');
      where += (where ? ' AND ' : 'WHERE ') + "date >= DATE('" + cutoffStr + "')";
    }
    var ck = bqCacheKey_('dailystore', [months, restricted ? allowNames.slice().sort().join('.') : 'all']);
    var cached = bqCacheGet_(ck);
    if (cached) return cached;
    var sql = 'SELECT date, store_name, net_sales, guests_total, parttime_labor_cost, fulltime_labor_cost, ' +
      'labor_cost_total, cogs, cash, employee_salary_bonus, statutory_welfare, commute_allowance, parties_total ' +
      'FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.fact_daily_store` ' + where + ' ORDER BY date';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var out = [BQ_DAILY_STORE_HEADER];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      out.push([
        String(r[0]).replace(/-/g, '/'), // DATE型は'YYYY-MM-DD'文字列で返るため、シート版と同じ'YYYY/MM/DD'に変換
        r[1],
        Number(r[2] || 0), Number(r[3] || 0), Number(r[4] || 0), Number(r[5] || 0),
        Number(r[6] || 0), Number(r[7] || 0), Number(r[8] || 0),
        Number(r[9] || 0), Number(r[10] || 0), Number(r[11] || 0), Number(r[12] || 0)
      ]);
    }
    var res = { ok: true, sheets: { daily: out } };
    bqCachePut_(ck, res);
    return res;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// 明細テーブルを日付パーティション＋店舗クラスタで作り直す（初回1回・スキャン量を激減させる）。
// ※BigQueryコンソールで下記SQLを1回実行するのと同じ。GASのタイムアウトを避けるなら手動SQL推奨。
function bqPartitionOrders() {
  return bqRows_("CREATE OR REPLACE TABLE `" + BQ_PROJECT + ".dinii.orders` PARTITION BY business_date CLUSTER BY store_id AS SELECT * FROM `" + BQ_PROJECT + ".dinii.orders`");
}

// ===== 明細(Dinii注文)のBigQuery投入 =====
// dinii.orders の列定義（整形済みCSVと一致）
var BQ_ORDERS_SCHEMA = [
  { name: 'store_id', type: 'STRING' }, { name: 'business_date', type: 'DATE' },
  { name: 'checkout_at', type: 'DATETIME' }, { name: 'order_at', type: 'DATETIME' },
  { name: 'check_id', type: 'STRING' }, { name: 'category_id', type: 'STRING' },
  { name: 'category', type: 'STRING' }, { name: 'menu_id', type: 'STRING' },
  { name: 'menu', type: 'STRING' }, { name: 'main_sub', type: 'STRING' },
  { name: 'price_incl', type: 'NUMERIC' }, { name: 'price_excl', type: 'NUMERIC' },
  { name: 'cost_incl', type: 'NUMERIC' }, { name: 'cost_excl', type: 'NUMERIC' },
  { name: 'qty', type: 'NUMERIC' }, { name: 'sales_incl', type: 'NUMERIC' },
  { name: 'discount', type: 'NUMERIC' }, { name: 'parent_menu_id', type: 'STRING' },
  { name: 'parent_menu', type: 'STRING' }, { name: 'tax_rate', type: 'STRING' }
];
// 明細CSVをBQに投入。p.date（YYYY-MM-DD）を渡すと「その日を削除→追加」で冪等。
// p.truncate=true なら全テーブル置換（初回バックフィルの1回目用）。
function bqLoadOrders(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String(p.token) !== tk) return { ok: false, error: 'unauthorized' };
  var csv = p.csv || ''; if (!csv) return { ok: false, error: 'csv empty' };
  try {
    // 冪等化：同じ営業日の既存行を削除してから追加（再実行しても重複しない）
    if (p.date && !p.truncate) {
      bqRows_("DELETE FROM `" + BQ_PROJECT + ".dinii.orders` WHERE business_date = DATE('" + String(p.date).slice(0, 10) + "')");
    }
    var job = { configuration: { load: {
      destinationTable: { projectId: BQ_PROJECT, datasetId: 'dinii', tableId: 'orders' },
      sourceFormat: 'CSV', skipLeadingRows: 1, allowQuotedNewlines: true,
      writeDisposition: p.truncate ? 'WRITE_TRUNCATE' : 'WRITE_APPEND',
      maxBadRecords: 0, schema: { fields: BQ_ORDERS_SCHEMA } // 0=不正行があれば失敗させる（黙って捨てると出数が欠落する。数値は取込側で正規化済み）
    }}};
    var blob = Utilities.newBlob(csv, 'application/octet-stream', 'orders.csv');
    var ins = BigQuery.Jobs.insert(job, BQ_PROJECT, blob);
    var jobId = ins.jobReference.jobId;
    var loc = (ins.jobReference && ins.jobReference.location) || 'asia-northeast1'; // 東京リージョンのジョブは要location
    var st = null;
    for (var i = 0; i < 90; i++) { st = BigQuery.Jobs.get(BQ_PROJECT, jobId, { location: loc }); if (st.status && st.status.state === 'DONE') break; Utilities.sleep(2000); }
    if (st && st.status && st.status.errorResult) return { ok: false, error: st.status.errorResult.message };
    var loaded = (st && st.statistics && st.statistics.load) ? st.statistics.load.outputRows : null;
    try { CacheService.getScriptCache().removeAll(['bq_明細時間帯', 'bq_明細商品', 'bq_明細店舗']); } catch (e) {}
    return { ok: true, rows: Number(loaded || 0), date: p.date || null };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ===== デリバリー売上（ロケットナウ・将来Uber Eats）のBQ投入 =====
// 2026-09-11 設計書_デリバリー売上取込_ロケットナウ_2026-09-11.md §3-1（担当D・入り口）。
// bqLoadOrders（明細=営業日ごとにDELETE→APPENDで冪等）と違い、こちらは日次(速報)と月次精算(確定)の
// 2種類のファイルが同じ注文を跨って重複してやってくるため、営業日単位のDELETEでは正しく扱えない。
// (channel, order_no, txn_type, txn_at) をキーに MERGE する（ステージングテーブルへ一旦WRITE_TRUNCATE
// ロード→本体テーブルへMERGE）。is_settled は一度trueになったら下げない（月次精算確定後に日次の
// 速報値の再取込で誤って巻き戻さないため）。呼び出し側(ns-daily-import/tasks/delivery-sales.js)で
// xlsx解析・店舗ID→当社store_id解決（delivery_store_map）まで済ませたCSVを渡す想定。
var BQ_DELIVERY_ORDER_SCHEMA = [
  { name: 'channel', type: 'STRING' }, { name: 'store_id', type: 'STRING' },
  { name: 'channel_store_id', type: 'STRING' }, { name: 'txn_date', type: 'DATE' },
  { name: 'txn_at', type: 'DATETIME' }, { name: 'txn_type', type: 'STRING' },
  { name: 'order_no', type: 'STRING' }, { name: 'items_text', type: 'STRING' },
  { name: 'sales', type: 'NUMERIC' }, { name: 'coupon_store', type: 'NUMERIC' },
  { name: 'fee_total', type: 'NUMERIC' }, { name: 'tax', type: 'NUMERIC' },
  { name: 'fee_discount', type: 'NUMERIC' }, { name: 'payout_expected', type: 'NUMERIC' },
  { name: 'is_settled', type: 'BOOL' }, { name: 'source_file', type: 'STRING' },
  { name: 'imported_at', type: 'DATETIME' },
];
function bqLoadDeliveryOrders(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String(p.token) !== tk) return { ok: false, error: 'unauthorized' };
  var csv = p.csv || ''; if (!csv) return { ok: false, error: 'csv empty' };
  try {
    var mainTable = 'stg_delivery_order', stageTable = 'stg_delivery_order_stage';
    // 本体テーブルが無ければ作る（初回のみ実質的に効く。以降は無害な空振り）
    bqRows_(
      'CREATE TABLE IF NOT EXISTS `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.' + mainTable + '` (' +
      'channel STRING, store_id STRING, channel_store_id STRING, txn_date DATE, txn_at DATETIME, ' +
      'txn_type STRING, order_no STRING, items_text STRING, sales NUMERIC, coupon_store NUMERIC, ' +
      'fee_total NUMERIC, tax NUMERIC, fee_discount NUMERIC, payout_expected NUMERIC, ' +
      'is_settled BOOL, source_file STRING, imported_at DATETIME)'
    );
    // ステージング側は毎回WRITE_TRUNCATEで全置換（今回分のCSVだけを一時的に置く場所）
    var job = { configuration: { load: {
      destinationTable: { projectId: BQ_PROJECT, datasetId: BQ_SALES_DATASET, tableId: stageTable },
      sourceFormat: 'CSV', skipLeadingRows: 1, allowQuotedNewlines: true,
      writeDisposition: 'WRITE_TRUNCATE',
      maxBadRecords: 0, schema: { fields: BQ_DELIVERY_ORDER_SCHEMA }
    }}};
    var blob = Utilities.newBlob(csv, 'application/octet-stream', 'delivery.csv');
    var ins = BigQuery.Jobs.insert(job, BQ_PROJECT, blob);
    var jobId = ins.jobReference.jobId;
    var loc = (ins.jobReference && ins.jobReference.location) || 'asia-northeast1';
    var st = null;
    for (var i = 0; i < 90; i++) { st = BigQuery.Jobs.get(BQ_PROJECT, jobId, { location: loc }); if (st.status && st.status.state === 'DONE') break; Utilities.sleep(2000); }
    if (st && st.status && st.status.errorResult) return { ok: false, error: st.status.errorResult.message };
    var staged = (st && st.statistics && st.statistics.load) ? st.statistics.load.outputRows : null;
    if (Number(staged || 0) === 0) return { ok: true, rows: 0, note: '対象行なし' };

    var merge =
      'MERGE `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.' + mainTable + '` T ' +
      'USING `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.' + stageTable + '` S ' +
      'ON T.channel = S.channel AND T.order_no = S.order_no AND T.txn_type = S.txn_type AND T.txn_at = S.txn_at ' +
      'WHEN MATCHED THEN UPDATE SET ' +
      'store_id = S.store_id, channel_store_id = S.channel_store_id, txn_date = S.txn_date, ' +
      'items_text = S.items_text, sales = S.sales, coupon_store = S.coupon_store, fee_total = S.fee_total, ' +
      'tax = S.tax, fee_discount = S.fee_discount, payout_expected = S.payout_expected, ' +
      'is_settled = (T.is_settled OR S.is_settled), source_file = S.source_file, imported_at = S.imported_at ' +
      'WHEN NOT MATCHED THEN INSERT (channel, store_id, channel_store_id, txn_date, txn_at, txn_type, order_no, ' +
      'items_text, sales, coupon_store, fee_total, tax, fee_discount, payout_expected, is_settled, source_file, imported_at) ' +
      'VALUES (S.channel, S.store_id, S.channel_store_id, S.txn_date, S.txn_at, S.txn_type, S.order_no, ' +
      'S.items_text, S.sales, S.coupon_store, S.fee_total, S.tax, S.fee_discount, S.payout_expected, S.is_settled, S.source_file, S.imported_at)';
    var mergeRes = bqRows_(merge);
    if (mergeRes === null) return { ok: false, error: 'MERGE未完了（タイムアウトの可能性）。BigQuery側を直接ご確認ください（staged=' + staged + '件はステージングに投入済み）' };
    return { ok: true, rows: Number(staged || 0) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ===== 売上サマリ(分析_日別店舗ほか)のBigQueryミラー =====
// 2026-08-22 追加（データ基盤ロードマップ Phase 3「売上」）。
// 「売上DB」プロジェクト(コード.gs/取込WebApp.gs/分析集計.gs)は一切変更しない。
// 既にSALES_DB_ID(下記)でクロス参照している「売上DB」スプレッドシートの4DBシートと、
// このプロジェクトがローカルに持つ「分析_日別店舗」(=最終集計値・実質的な正本)を、
// そのままBigQueryへミラーする（12個の取込ジョブ自体・GAS集計ロジックには一切手を入れない）。
// 「社員人件費DB」はレイアウトが非標準(データがrow25から始まる等)のためミラー対象外
// （その集計結果は分析_日別店舗の「社員給与賞与/法定福利費/通勤手当」列に反映済みのため）。
var BQ_SALES_DATASET = 'sales';

var BQ_FACT_DAILY_STORE_SCHEMA = [
  { name: 'date', type: 'DATE' }, { name: 'year_month', type: 'STRING' },
  { name: 'year', type: 'INTEGER' }, { name: 'month', type: 'INTEGER' },
  { name: 'week_start', type: 'DATE' }, { name: 'week_key', type: 'STRING' },
  { name: 'weekday', type: 'STRING' },
  { name: 'prev_year_same_day', type: 'DATE' }, { name: 'prev_year_same_week_day', type: 'DATE' },
  { name: 'store_name', type: 'STRING' }, { name: 'sort_order', type: 'INTEGER' },
  { name: 'guests_in', type: 'INTEGER' }, { name: 'parties_in', type: 'INTEGER' },
  { name: 'guests_out', type: 'INTEGER' }, { name: 'parties_out', type: 'INTEGER' },
  { name: 'guests_total', type: 'INTEGER' }, { name: 'parties_total', type: 'INTEGER' },
  { name: 'net_sales', type: 'NUMERIC' }, { name: 'payment_total', type: 'NUMERIC' },
  { name: 'cash', type: 'NUMERIC' }, { name: 'points', type: 'NUMERIC' },
  { name: 'credit', type: 'NUMERIC' }, { name: 'other_payment', type: 'NUMERIC' },
  { name: 'parttime_labor_cost', type: 'NUMERIC' }, { name: 'fulltime_labor_cost', type: 'NUMERIC' },
  { name: 'labor_cost_total', type: 'NUMERIC' }, { name: 'cogs', type: 'NUMERIC' },
  { name: 'labor_cost_ratio', type: 'FLOAT64' }, { name: 'cogs_ratio', type: 'FLOAT64' },
  { name: 'fl_ratio', type: 'FLOAT64' },
  { name: 'sales_per_guest', type: 'NUMERIC' }, { name: 'sales_per_party', type: 'NUMERIC' },
  { name: 'employee_salary_bonus', type: 'NUMERIC' }, { name: 'statutory_welfare', type: 'NUMERIC' },
  { name: 'commute_allowance', type: 'NUMERIC' }
];
var BQ_STG_PAYMENT_SCHEMA = [
  { name: 'store_name', type: 'STRING' }, { name: 'business_date', type: 'DATE' },
  { name: 'guests_in', type: 'INTEGER' }, { name: 'parties_in', type: 'INTEGER' },
  { name: 'guests_out', type: 'INTEGER' }, { name: 'parties_out', type: 'INTEGER' },
  { name: 'net_sales', type: 'NUMERIC' }, { name: 'payment_total', type: 'NUMERIC' },
  { name: 'cash', type: 'NUMERIC' }, { name: 'points', type: 'NUMERIC' },
  { name: 'credit', type: 'NUMERIC' }, { name: 'emoney', type: 'NUMERIC' },
  { name: 'credit_sale', type: 'NUMERIC' }, { name: 'gift_cert', type: 'NUMERIC' },
  { name: 'qr_payment', type: 'NUMERIC' }, { name: 'mobile_payment', type: 'NUMERIC' },
  { name: 'campaign', type: 'NUMERIC' }, { name: 'other', type: 'NUMERIC' }
];
var BQ_STG_MEDIA_SCHEMA = [
  { name: 'store_name', type: 'STRING' }, { name: 'date', type: 'DATE' },
  { name: 'media_name', type: 'STRING' }, { name: 'guests', type: 'INTEGER' },
  { name: 'parties', type: 'INTEGER' }, { name: 'net_sales', type: 'NUMERIC' },
  { name: 'gross_sales', type: 'NUMERIC' }, { name: 'unit_price', type: 'NUMERIC' }
];
var BQ_STG_SIIRE_SCHEMA = [
  { name: 'store_name', type: 'STRING' }, { name: 'date', type: 'DATE' },
  { name: 'amount', type: 'NUMERIC' }, { name: 'year_month', type: 'STRING' }
];
var BQ_STG_JINKEN_SCHEMA = [
  { name: 'store_name', type: 'STRING' }, { name: 'work_date', type: 'DATE' },
  { name: 'employee_name', type: 'STRING' }, { name: 'worked_hours', type: 'FLOAT64' },
  { name: 'wage_total', type: 'NUMERIC' }, { name: 'transport_allowance', type: 'NUMERIC' },
  { name: 'total_amount', type: 'NUMERIC' }
];
// 2026-08-22 追加（Day5「入金管理タブの切替」）。入金DBはこのプロジェクトのローカルシートだが、
// readSheet()のコメントにある「1行目に空行が入った」事故の影響が残っており、
// 2行目が本当のヘッダー・3行目からがデータ（実際にstartRow:2でCSVロードしエラーになり判明）。
// A店舗 B日付 C入金額 D摘要 E取引時刻 F取込日時のうち表示に使うA〜Dだけをミラー
// （E/F取込管理用の列はCSV取込機能側がシートを直接読むため対象外）。
var BQ_STG_DEPOSIT_SCHEMA = [
  { name: 'store_name', type: 'STRING' }, { name: 'date', type: 'DATE' },
  { name: 'amount', type: 'NUMERIC' }, { name: 'memo', type: 'STRING' }
];
// スポット人件費（2026-08-23追加）。DB_スポット人件費のA〜H列と1対1対応（I列のIDはミラー対象外＝
// schema.length=8列だけを先頭から読むbqSheetToCsv_の仕様上、ID列はスキーマに含めないことで自動的に除外される）。
var BQ_STG_SPOT_SCHEMA = [
  { name: 'work_date', type: 'DATE' }, { name: 'store_name', type: 'STRING' },
  { name: 'kind', type: 'STRING' }, { name: 'amount', type: 'NUMERIC' },
  { name: 'headcount', type: 'NUMERIC' }, { name: 'memo', type: 'STRING' },
  { name: 'entered_by', type: 'STRING' }, { name: 'entered_at', type: 'STRING' },
  { name: 'id', type: 'STRING' }   // I列。2026-08-24追加: BQモードで編集・削除するのに必須（元は含めておらずIDが取れない不具合があった）
];
// 銀行借入 返済元金（簡易キャッシュフロー用。2026-08-26追加・A-5）。DB_借入返済元金のA〜E列と1対1対応。
var BQ_STG_LOAN_SCHEMA = [
  { name: 'year_month', type: 'STRING' }, { name: 'store_name', type: 'STRING' },
  { name: 'corp_name', type: 'STRING' }, { name: 'principal_amount', type: 'NUMERIC' },
  { name: 'memo', type: 'STRING' }
];

// ================== 予約（stg_reservation。2026-08-28追加・A-6） ==================
// I-1（レーンI・担当D兼任・ns-daily-import）が食べログノート/ダイニー予約台帳から日次で
// Supabase「rsv_reservations」へ書き込み済み（Sync4宣言済み・WORKLOG 2026-08-28参照）。
// ここではそれをBigQueryへミラーする。他のsales系ミラーと同じ「毎回WRITE_TRUNCATE全置換」方針だが、
// データ源がこのプロジェクトのスプレッドシートではなくSupabase（外部REST API）のため、
// bqSheetToCsv_の代わりにUrlFetchAppで取得してからCSV化する点が異なる。
// 個人情報（予約メモ・お客様名・お客様名フリガナ）はBQに入れない（設計書§8.4の方針。Supabase側限定）。
var BQ_RESERVATION_SCHEMA = [
  { name: 'reservation_key', type: 'STRING' }, { name: 'store_id', type: 'STRING' },
  { name: 'source', type: 'STRING' }, { name: 'store_account', type: 'STRING' },
  { name: 'source_month', type: 'DATE' }, { name: 'visit_date', type: 'DATE' },
  { name: 'visit_time', type: 'STRING' }, { name: 'stay_duration_min', type: 'INTEGER' },
  { name: 'party_size', type: 'INTEGER' }, { name: 'child_count', type: 'INTEGER' },
  { name: 'status_raw', type: 'STRING' }, { name: 'status_normalized', type: 'STRING' },
  { name: 'channel_raw', type: 'STRING' }, { name: 'channel_normalized', type: 'STRING' },
  { name: 'table_no', type: 'STRING' }, { name: 'course', type: 'STRING' },
  { name: 'menu', type: 'STRING' }, { name: 'attribute', type: 'STRING' },
  { name: 'tag', type: 'STRING' }, { name: 'customer_no', type: 'STRING' },
  { name: 'vpoint', type: 'STRING' }, { name: 'created_at_source', type: 'TIMESTAMP' },
  { name: 'cancel_at', type: 'TIMESTAMP' }, { name: 'first_imported_at', type: 'TIMESTAMP' },
  { name: 'cancel_detected_at', type: 'TIMESTAMP' }, { name: 'imported_at', type: 'TIMESTAMP' }
];
// bqCsvCell_はSTRING/DATE/INTEGER/NUMERIC/FLOAT64のみ対応でTIMESTAMPを扱えないため専用に用意。
function bqReservationCsvCell_(v, type) {
  if (v === '' || v === null || v === undefined) return '';
  if (type === 'STRING') return '"' + String(v).replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
  if (type === 'DATE') return String(v).slice(0, 10);
  if (type === 'TIMESTAMP') {
    // 2026-08-30 ユーザー報告で発覚したバグの修正（再調査で原因を訂正）: ns-daily-import側
    // （食べログノート/ダイニー両方のtoIsoDate系ヘルパー）は「作成日+作成時間」等をタイムゾーン
    // 情報の無いISO文字列（例:"2026-08-28T16:08:00"。これは日本時間の壁時計表記そのもの）として
    // Supabaseへ書き込んでいる。Supabaseのtimestamptz列は、オフセット無しの文字列を保存時に
    // UTCとして解釈するため、実際は日本時間16:08の値が「UTCの16:08」として保存されてしまい、
    // REST APIで読み出すと"...T16:08:00+00:00"のように**桁は元のまま・タグだけ（誤って）UTC**という
    // 形で返ってくる（診断用の一時アクションでSupabaseの生値を直接確認して特定。当初は「タイムゾーン
    // タグが無ければ+09:00を付与」という修正を入れたが、この+00:00タグが既に付いているケースを
    // 見逃しており効果が無かった）。そのままBigQueryへ渡すと、BigQueryは"+00:00"を素直に信用して
    // 正しくUTCの16:08として保存し、表示時にFORMAT_TIMESTAMP(...,'Asia/Tokyo')で更に+9時間され、
    // 実質+9時間ズレる（21時以降作成の予約は「作成日」が翌日になる）。
    // 対策: 既存のタイムゾーン表記が何であれ取り除き、日付・時刻の桁（＝日本時間の壁時計表記）は
    // そのまま、タグだけ常に日本時間（+09:00）に付け直してからBigQueryへ渡す。
    var ts = String(v).trim();
    if (!ts) return '';
    var m = ts.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
    if (!m) return ts; // 想定外の形式はそのまま渡す（パースできない値をここで握りつぶさない）
    return m[1] + 'T' + m[2] + '+09:00';
  }
  var n = Number(v);
  if (!isFinite(n)) return '';
  return type === 'INTEGER' ? String(Math.round(n)) : n.toFixed(6);
}
// Supabase rsv_reservationsを全件取得（1000件ずつidカーソルでページング）。
// 認証情報はGASのScript Properties（SUPABASE_URL/SUPABASE_SERVICE_KEY）に別途登録が必要
// （コードには書かない。値はns-daily-importの.envと同じものを使えばよい）。
// 2026-09-09修正: 従来はRangeヘッダーによるOFFSETページング（ORDER BY指定なし）だったが、
// rsv_reservationsが9万行超に増えたことで終盤ページのOFFSETが大きくなりすぎ、Supabase側で
// `57014 canceling statement due to statement timeout`が発生するようになった（bq-reservation-sync
// が2回連続失敗・実測で同件数のOFFSET指定はidカーソル指定の3倍以上遅いことを確認）。
// また元々ORDER BY無しのOFFSETページングは、実行中に新規予約が挿入されると行の重複/欠落が
// 起こり得る（Postgres/PostgRESTの既知の注意点）という副作用もあった。idは主キー（bigint連番・
// インデックス有り）なので、`id=gt.<最後に取得したid>&order=id.asc`によるkeysetページングに
// 切り替え、OFFSETのコストとORDER BY省略時の不安定さを両方解消する。
function bqFetchReservationRows_() {
  var supaUrl = PropertiesService.getScriptProperties().getProperty('SUPABASE_URL');
  var supaKey = PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY');
  if (!supaUrl || !supaKey) throw new Error('Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です');
  var cols = BQ_RESERVATION_SCHEMA.map(function (f) { return f.name; }).join(',');
  var selectCols = 'id,' + cols; // idはページング用カーソル（BQスキーマには含めない＝bqReservationCsvCell_側で無視される）
  var pageSize = 1000, lastId = 0, all = [];
  while (true) {
    var res = UrlFetchApp.fetch(
      supaUrl + '/rest/v1/rsv_reservations?select=' + encodeURIComponent(selectCols) +
        '&order=id.asc&id=gt.' + lastId + '&limit=' + pageSize,
      { headers: { apikey: supaKey, Authorization: 'Bearer ' + supaKey }, muteHttpExceptions: true }
    );
    var code = res.getResponseCode();
    if (code !== 200 && code !== 206) throw new Error('Supabase取得失敗[' + code + ']: ' + res.getContentText().slice(0, 300));
    var rows = JSON.parse(res.getContentText() || '[]');
    all = all.concat(rows);
    if (rows.length < pageSize) break;
    lastId = rows[rows.length - 1].id;
  }
  return all;
}
// 予約のstore_idはSupabase `stores`テーブル（id/name列）の物理店舗UUID（設計書§8.4・I-1実装済み）。
// dinii.orders用の`bqStoreMap_()`（GASのDB_店舗ID対応シート）とは別のID体系のため流用できない
// （2026-08-28 ユーザー報告「店舗を選ぶとカレンダーに何も出ない」で発覚・混同していたバグを修正）。
// サブブランド（うお蔵→黒霧屋新横浜等）はstoresテーブル側で既に物理店舗に解決済みのため、
// ここでの店舗名対応表への追加対応は不要。
function rsvStoreMap_() {
  var map = {};
  var supaUrl = PropertiesService.getScriptProperties().getProperty('SUPABASE_URL');
  var supaKey = PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY');
  if (!supaUrl || !supaKey) return map;
  try {
    var res = UrlFetchApp.fetch(supaUrl + '/rest/v1/stores?select=id,name', {
      headers: { apikey: supaKey, Authorization: 'Bearer ' + supaKey }, muteHttpExceptions: true
    });
    if (res.getResponseCode() === 200) {
      var rows = JSON.parse(res.getContentText() || '[]');
      rows.forEach(function (r) { map[r.id] = r.name; });
    }
  } catch (e) { /* 取得失敗時はstore_idをそのまま表示（bqGetReservation側のフォールバック） */ }
  return map;
}
// 書き込み: token認証・ログイン不要（bqSyncSales等と同じ）。ns-daily-import側の日次スケジュールから
// 予約取込の後に呼んでもらう想定（担当Dへの依頼。WORKLOG該当エントリ参照）。
function bqSyncReservation(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  try {
    var rows = bqFetchReservationRows_();
    var lines = rows.map(function (r) {
      return BQ_RESERVATION_SCHEMA.map(function (f) { return bqReservationCsvCell_(r[f.name], f.type); }).join(',');
    });
    var res = bqLoadSheetToTable_(lines.join('\n'), 'stg_reservation', BQ_RESERVATION_SCHEMA);
    if (res && res.ok) bqCacheGenBump_('reservation');
    return res;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}
// 読み取り: ログイン必須・店舗スコープ制限。stg_reservationのstore_idはSupabase `stores`テーブルのUUID
// のため、rsvStoreMap_()（Supabase直参照）で店舗名に変換する（bqStoreMap_ではない。上部コメント参照）。
// 既定はキャンセル系ステータス(status_normalizedがcancelled_*)を除外（p.includeCancelled='true'で分析用に全件）。
function bqGetReservation(p, session) {
  try {
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    var storeMap = rsvStoreMap_();
    var allowIds = [];
    if (restricted) {
      var allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
      for (var id in storeMap) { if (allowNames.indexOf(storeMap[id]) >= 0) allowIds.push(id); }
    }
    var includeCancelled = String(p.includeCancelled) === 'true';
    var HEADERS = ['予約No', '店舗ID', '店舗', '取込元', '来店日', '来店時間', '滞在時間', '人数', 'お子様人数',
      'ステータス', 'ステータス正規化', '受付窓口', '受付窓口正規化', '卓', 'コース', 'メニュー', '予約属性', 'タグ',
      '顧客No', '作成日時', 'キャンセル日時'];
    // キーは'予約'にしない: 既存isRsvKey()が完全一致'予約'をヒットさせ、旧シート取込ingestRsv()が
    // 誤ってこのBQデータを解釈してD.rsv（手動CSV取込側）を上書きしてしまう（設計書§8.9の並行稼働・
    // 比較確認の方針に反する）。新タブ専用の別データとして明確に分離する。
    if (restricted && !allowIds.length) return { ok: true, sheets: { reservationBq: [HEADERS] } };

    // 🚨応急の期間絞り込み（2026-09-02・実装指示書_表示集計層kdと高速化実行計画§6「一覧系APIは
    // limitと期間指定を必須」の方向性を先取り）: 全店・キャンセル込みの無期間クエリは91,801件
    // フルスキャン＋BigQueryページネーション約92回で、実測128〜145秒かつ時々GAS自体がタイムアウト
    // して失敗する（ユーザー報告「予約管理タブが読み込み中のまま止まる」で確認）。恒久対応は
    // kd_reservation_daily_summary（レーンP・W2）だが、それまでの間、from/toが指定されたら
    // visit_dateで絞り込み、対象行数を大きく減らしてタイムアウトを回避する。指定が無い呼び出し
    // （後方互換）は従来どおり無期間のまま＝挙動を変えない。
    var rsvFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(p.from || '')) ? String(p.from) : '';
    var rsvTo = /^\d{4}-\d{2}-\d{2}$/.test(String(p.to || '')) ? String(p.to) : '';

    var ck = bqCacheKey_('reservation', [bqCacheGen_('reservation'), includeCancelled ? 'all' : 'active',
      restricted ? allowIds.slice().sort().join('.') : 'all', rsvFrom, rsvTo]);
    var cached = bqCacheGet_(ck);
    if (cached) return cached;

    var cols = ['reservation_key', 'store_id', 'source', 'visit_date', 'visit_time', 'stay_duration_min',
      'party_size', 'child_count', 'status_raw', 'status_normalized', 'channel_raw', 'channel_normalized',
      'table_no', 'course', 'menu', 'attribute', 'tag', 'customer_no', 'created_at_source', 'cancel_at'];
    var where = [];
    if (restricted) where.push("store_id IN ('" + allowIds.map(function (id) { return String(id).replace(/'/g, "''"); }).join("','") + "')");
    if (!includeCancelled) where.push("status_normalized NOT LIKE 'cancelled%'");
    if (rsvFrom) where.push("visit_date >= '" + rsvFrom + "'");
    if (rsvTo) where.push("visit_date <= '" + rsvTo + "'");
    // 一時的な措置（2026-08-28・ユーザー確認済み）: 別々に取得したデータが同じ物理店舗（store_id）へ
    // 合算される構造のため、同一予約が両方に記録されている可能性がある（設計書§8.8 R1「初回突合必須」
    // がまだ未実施）。突合が済むまでは予約帳の運用上メインの表記（匠味川崎/匠味新横浜/うお蔵新横浜）
    // 側を残し、鶏武者川崎店/鶏武者新横浜/黒霧屋新横浜側を除外する（2026-08-28ユーザー訂正: 当初逆に
    // 実装していた）。突合完了後はこの制限を外し、必要ならp.includeSubBrand='true'で一時的に含める
    // 切替を追加する想定。
    var EXCLUDE_ACCOUNTS = ['鶏武者 川崎店', '鶏武者 新横浜', '黒霧屋 新横浜'];
    if (String(p.includeSubBrand) !== 'true') {
      where.push("store_account NOT IN ('" + EXCLUDE_ACCOUNTS.map(function (n) { return n.replace(/'/g, "''"); }).join("','") + "')");
    }
    var whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    // created_at_source/cancel_atはTIMESTAMP型のため、素のままSELECTするとBigQuery REST APIが
    // エポック秒の数値文字列（例:"1774607400"）を返してしまい、クライアント側の日付解析が全く
    // 効かない（2026-08-28 ユーザー報告「当日予約が常に0」の原因＝当日判定が一度も成立しなかった）。
    // FORMAT_TIMESTAMPで明示的に読める日時文字列に変換してから返す。
    var selectCols = cols.map(function (c) {
      if (c === 'created_at_source' || c === 'cancel_at') {
        return "FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%S', " + c + ", 'Asia/Tokyo') AS " + c;
      }
      return c;
    });
    var sql = 'SELECT ' + selectCols.join(', ') + ' FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_reservation` ' +
      whereSql + ' ORDER BY visit_date, visit_time';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };

    var out = [HEADERS];
    for (var i = 1; i < rows.length; i++) {
      var rec = {};
      cols.forEach(function (c, idx) { rec[c] = rows[i][idx]; });
      out.push([
        rec.reservation_key, rec.store_id, storeMap[rec.store_id] || rec.store_id, rec.source,
        rec.visit_date, rec.visit_time,
        rec.stay_duration_min == null ? '' : Number(rec.stay_duration_min),
        rec.party_size == null ? '' : Number(rec.party_size),
        rec.child_count == null ? '' : Number(rec.child_count),
        rec.status_raw, rec.status_normalized, rec.channel_raw, rec.channel_normalized,
        rec.table_no, rec.course, rec.menu, rec.attribute, rec.tag, rec.customer_no,
        rec.created_at_source, rec.cancel_at
      ]);
    }
    var res = { ok: true, sheets: { reservationBq: out } };
    bqCachePut_(ck, res);
    return res;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// A-6 Phase2: お客様名の取得（2026-08-31追加）。ログイン必須・店舗スコープ制限
// （bqGetReservationと全く同じ絞り込み方式を使う＝閲覧できる範囲は予約データ本体と同じ）。
// 個人情報（customer_name/customer_name_kana）はBigQueryミラーに一切入れていない
// （設計書§8.4・§8.7）ため、都度Supabase rsv_reservationsへ直接・必要な予約IDぶんだけ問い合わせる。
// ダイニー予約台帳（source='dinii'）以外は元データに名前列が無いため常に空を返す。
// p.keys: カンマ区切りのreservation_key（最大200件・詳細モーダルで1件ずつ呼ぶ想定だが複数もOK）。
function bqGetReservationNames(p, session) {
  var keys = String((p || {}).keys || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 200);
  if (!keys.length) return { ok: true, names: {} };
  var sessStores = String(session && session.stores || '').trim();
  var restricted = sessStores && sessStores !== '全店';
  var allowIds = [];
  if (restricted) {
    var storeMap = rsvStoreMap_();
    var allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
    for (var id in storeMap) { if (allowNames.indexOf(storeMap[id]) >= 0) allowIds.push(id); }
    if (!allowIds.length) return { ok: true, names: {} };
  }
  var supaUrl = PropertiesService.getScriptProperties().getProperty('SUPABASE_URL');
  var supaKey = PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY');
  if (!supaUrl || !supaKey) return { ok: false, error: 'Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です' };
  try {
    var keyList = keys.map(function (k) { return '"' + String(k).replace(/"/g, '').replace(/,/g, '') + '"'; }).join(',');
    var qs = 'select=reservation_key,customer_name,customer_name_kana,store_id&source=eq.dinii&reservation_key=in.(' + keyList + ')';
    if (restricted) qs += '&store_id=in.(' + allowIds.join(',') + ')';
    var res = UrlFetchApp.fetch(supaUrl + '/rest/v1/rsv_reservations?' + qs, {
      headers: { apikey: supaKey, Authorization: 'Bearer ' + supaKey, 'User-Agent': 'ns0314-dashboard-server-gas/1.0' }, muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return { ok: false, error: 'Supabase取得失敗[' + res.getResponseCode() + ']: ' + res.getContentText().slice(0, 200) };
    var rows = JSON.parse(res.getContentText() || '[]');
    var names = {};
    rows.forEach(function (r) { names[r.reservation_key] = { name: r.customer_name || '', kana: r.customer_name_kana || '' }; });
    return { ok: true, names: names };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// 予約タブの日別タイムライン用: 店舗ごとの卓（テーブル）一覧（2026-08-28追加・A-6）。
// rsv_reservations/stg_reservationには「その日実際に使われた卓番号」しか無く、空席（その日
// 予約が無い卓）を含めた店舗の卓構成そのものはどこにも無いため、ユーザーが直接入力するシートを新設。
function seatMasterSheet_() {
  var sh = sheetOrCreate_('DB_席マスタ', ['店舗', '卓番号', '席数', 'エリア', '表示順', '属性', '配置X', '配置Y'],
    '予約タブの日別タイムラインに、その日予約が無い卓（空席）も含めて表示するための一覧です。1行=1卓。\n' +
    '「店舗」はダッシュボードの店舗名と完全に一致させてください（例: 鶏武者 新横浜）。\n' +
    '「エリア」「表示順」「属性」「配置X」「配置Y」は空欄でも構いません（表示順が空の行は卓番号順で並びます）。\n' +
    '「属性」は個室・禁煙・喫煙・座敷・テラス等をカンマ区切りで（例: 個室,禁煙）。バッジとして表示されます。\n' +
    '「配置X」「配置Y」は店舗の「配置図」タブに卓を並べる位置（左から何列目・上から何行目。1,2,3...の\n' +
    '整数）。両方とも空欄の卓は、配置図の中で自動的に余ったマスに並びます。');
  // 2026-08-28/29追記: 既に運用中のシートに列が無ければ末尾に追加（新規作成時は上のsheetOrCreate_で入っている）
  var lastCol = sh.getLastColumn();
  if (lastCol >= 1) {
    var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (v) { return String(v); });
    ['属性', '配置X', '配置Y'].forEach(function (col) {
      var lc = sh.getLastColumn();
      var hs = sh.getRange(1, 1, 1, lc).getValues()[0].map(function (v) { return String(v); });
      if (hs.indexOf(col) < 0) {
        sh.getRange(1, lc + 1).setValue(col).setFontWeight('bold').setBackground('#efe9dd');
        sh.setColumnWidth(lc + 1, col === '属性' ? 160 : 70);
      }
    });
  }
  return sh;
}
// 店舗ごとの営業時間（2026-08-28追加・A-6）。予約タブのタイムライン表示範囲を店舗ごとに変える。
function storeHoursSheet_() {
  var sh = sheetOrCreate_('DB_営業時間', ['店舗', '曜日区分', '営業区分', '開店時刻', '閉店時刻', 'メモ'],
    '予約タブの日別タイムラインで、店舗ごとに表示する時間帯を設定します。同じ店舗で曜日によって\n' +
    '時間が違う場合は、行を分けて入力してください（1行=1パターン）。\n' +
    '「曜日区分」は 平日／土日／土日祝／祝／月・火・水・木・金・土・日 のいずれか（空欄=他のどの行にも\n' +
    '当てはまらない日の既定値）。カンマ区切りで複数指定も可（例: 土,日）。祝日は内蔵の祝日カレンダーで\n' +
    '自動判定するので個別入力は不要です。複数の行が同じ日に当てはまる場合は、より具体的な指定\n' +
    '（個別の曜日や祝＞平日/土日祝＞空欄の順）が優先されます。\n' +
    '「営業区分」は昼夜2部制などランチ・ディナーを分けたいときに「昼の部」「夜の部」のように入力\n' +
    '（空欄可）。同じ曜日区分で営業区分が違う行が複数あると、タイムラインに絞り込みプルダウンが\n' +
    '出て、営業区分ごとに表示を切り替えられます。\n' +
    '「開店時刻」「閉店時刻」は「17:00」のように24時間表記で入力してください。\n' +
    '閉店が日をまたぐ場合は24を超える数字で（例: 翌2:00なら「26:00」）。\n' +
    'この店舗の行が無ければ既定の「10:00〜24:00」で表示されます。');
  // 2026-08-28追記: 旧レイアウトで運用中のシートに列が無ければ挿入して移行する
  // （新規作成時は上のsheetOrCreate_で最初から入っている）。
  var lastCol = sh.getLastColumn();
  if (lastCol >= 1) {
    var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (v) { return String(v); });
    if (headers.indexOf('曜日区分') < 0) {
      sh.insertColumnAfter(1);
      sh.getRange(1, 2).setValue('曜日区分').setFontWeight('bold').setBackground('#efe9dd');
      sh.setColumnWidth(2, 110);
      headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function (v) { return String(v); });
    }
    if (headers.indexOf('営業区分') < 0) {
      sh.insertColumnAfter(2);
      sh.getRange(1, 3).setValue('営業区分').setFontWeight('bold').setBackground('#efe9dd');
      sh.setColumnWidth(3, 110);
    }
  }
  return sh;
}
// 開店/閉店時刻セルの読み取り用。「11:30」のように入力すると、Googleスプレッドシートが自動で
// 「時刻」型（内部的には1899-12-30基準の日付オブジェクト）に変換してしまい、素の String(v) では
// "Sat Dec 30 1899 11:30:00 GMT+0900"のような形になって呼び出し側の正規表現でも不安定だった
// （2026-08-28 ユーザー報告「営業区分プルダウンが出ない」の原因）。GAS実行環境のタイムゾーン
// （スプレッドシートに合わせてAsia/Tokyo）でgetDate/getHours/getMinutesを読み、日付が基準の30日
// より進んでいたら（=日をまたぐ時刻）その日数分だけ24時間を加算した「HH:mm」文字列にする。
function rsvTimeCell_(v) {
  if (v === '' || v === null || v === undefined) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    var extraDays = Math.max(0, v.getDate() - 30);
    var hh = v.getHours() + extraDays * 24;
    var mm = v.getMinutes();
    return hh + ':' + (mm < 10 ? '0' + mm : String(mm));
  }
  return String(v);
}
// ログイン必須・店舗スコープ制限（bqGetReservationと同じ方針）。BQを使わずシートを直接読むだけなので軽量。
// 席マスタと営業時間の両方をまとめて返す（同じタイミングで使うため1リクエストにまとめている）。
function bqGetSeatMaster(p, session) {
  try {
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    var allowNames = restricted ? sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean) : null;

    var sh = seatMasterSheet_();
    var lastRow = sh.getLastRow();
    var seats = [['店舗', '卓番号', '席数', 'エリア', '表示順', '属性', '配置X', '配置Y']];
    if (lastRow >= 2) {
      var values = sh.getRange(2, 1, lastRow - 1, 8).getValues();
      for (var i = 0; i < values.length; i++) {
        var store = String(values[i][0] || '').trim();
        var tableNo = String(values[i][1] || '').trim();
        if (!store || !tableNo) continue;
        if (allowNames && allowNames.indexOf(store) < 0) continue;
        seats.push([store, tableNo, values[i][2] === '' ? '' : Number(values[i][2]), String(values[i][3] || ''), values[i][4] === '' ? '' : Number(values[i][4]), String(values[i][5] || ''),
          values[i][6] === '' ? '' : Number(values[i][6]), values[i][7] === '' ? '' : Number(values[i][7])]);
      }
    }

    var hSh = storeHoursSheet_();
    var hLastRow = hSh.getLastRow();
    var hours = [['店舗', '曜日区分', '営業区分', '開店時刻', '閉店時刻']];
    if (hLastRow >= 2) {
      var hValues = hSh.getRange(2, 1, hLastRow - 1, 5).getValues();
      for (var j = 0; j < hValues.length; j++) {
        var hStore = String(hValues[j][0] || '').trim();
        if (!hStore) continue;
        if (allowNames && allowNames.indexOf(hStore) < 0) continue;
        hours.push([hStore, String(hValues[j][1] || ''), String(hValues[j][2] || ''), rsvTimeCell_(hValues[j][3]), rsvTimeCell_(hValues[j][4])]);
      }
    }

    return { ok: true, sheets: { rsvSeatMaster: seats, rsvStoreHours: hours } };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ===== PL人件費のAPI切替（2026-08-31・ラウンド5①。担当B依頼・ユーザー承認済み） =====
// fact_daily_storeの社員人件費(fulltime_labor_cost)・アルバイト人件費(parttime_labor_cost)は、
// 従来スプレッドシート「社員人件費DB」の店舗×月合計を暦日割りしたもの（分析_日別店舗経由でミラー
// されるだけ・計算自体はこのプロジェクトの外）だった。担当Bが構築したAPI連携（sf_payroll_sync・
// sf_payroll_allocations・labor_cost_daily）の方が正確なため、**2026年9月分から**そちらに切り替える
// （2026-08-31 ユーザー指示で当初の8月から9月に変更。それより前の月はスマレジタイムカード未導入の
// 場合があり、無理に混ぜない）。
// 法定福利費(statutory_welfare)はAPI側に直接のデータが無いため、（基本給+インセンティブ+賞与）×15%
// で自動計算する（2026-09-02追加・担当Bからの依頼。PL管理システム側の既存ロジックと同じ係数）。
// 2026-09-02緊急一時停止（担当D→担当A依頼・ユーザー指示）: labor_cost_daily（アルバイト人件費API
// 連携の元データ）が実は「ポータルログインアカウントを持つ人だけ」しか同期しておらず、会社全体で
// 19人分しかカバーしていない重大なギャップが判明（9月1日は会社全体でわずか2人分のみ記録）。
// スマレジタイムカード登録者全員の連携が完了するまで、社員・アルバイト人件費とも従来どおり
// スプレッドシート値のまま運用する（この定数を遠い未来日付にして、年月比較(ym < ...)が常に
// 成立せずAPI切替が発火しないようにする＝コード自体は消さず、後日日付を戻すだけで再開できる）。
var API_LABOR_COST_FROM_YM_ = '2026-10'; // アルバイト人件費のAPI切替: 2026-10分から有効（2026-11-03・ユーザー報告「10月からPA人件費が入っていない」＝従来のシート経路が10/1から0円になったため。API(labor_cost_daily)は10月も108人・約931万円で全店分が取れている）。止める時は '2099-01'
// 2026-10-03追加（ユーザー報告「ポータルの給与・インセンティブ配分に入れたのに社員人件費が出ない」）:
// 社員人件費のAPI切替だけを分離して有効にする。給与配分(sf_payroll_allocations)はマスターが手で入れる完全なデータで、
// 上のアルバイト人件費のAPIデータ不完全問題とは無関係。給与配分/給与明細が「ある店舗×月」だけ置き換わり、
// 無い月は従来どおりスプレッドシート(社員人件費DB)の値のまま。止めたい場合は '2099-01' に戻す。
var API_EMP_COST_FROM_YM_ = '2026-09';
// 汎用: Supabaseの任意テーブル/ビューをページング付きで全件取得（bqFetchReservationRows_を一般化）。
// filterQSはPostgRESTのクエリ文字列（例:'work_date=gte.2026-08-01'）。空文字なら絞り込み無し。
function bqFetchSupabaseRows_(table, selectCols, filterQS) {
  var supaUrl = PropertiesService.getScriptProperties().getProperty('SUPABASE_URL');
  var supaKey = PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY');
  if (!supaUrl || !supaKey) throw new Error('Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です');
  var qs = 'select=' + encodeURIComponent(selectCols) + (filterQS ? '&' + filterQS : '');
  var pageSize = 1000, offset = 0, all = [];
  while (true) {
    var res = UrlFetchApp.fetch(
      supaUrl + '/rest/v1/' + table + '?' + qs,
      { headers: { apikey: supaKey, Authorization: 'Bearer ' + supaKey, Range: offset + '-' + (offset + pageSize - 1) },
        muteHttpExceptions: true }
    );
    var code = res.getResponseCode();
    if (code !== 200 && code !== 206) throw new Error('Supabase取得失敗[' + table + ' ' + code + ']: ' + res.getContentText().slice(0, 300));
    var rows = JSON.parse(res.getContentText() || '[]');
    all = all.concat(rows);
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return all;
}
// 店舗×日のアルバイト人件費実績＋店舗×月の社員人件費（給与賞与・通勤手当）を、
// Supabase(sf_payroll_sync/sf_payroll_allocations/labor_cost_daily)から集計する。
// 取得・計算に失敗した場合は空マップを返す（＝呼び出し側はどの行も従来のシート値のまま扱う。
// 安全側に倒し、他の同期対象・fact_daily_store自体の同期を止めない）。
function bqBuildApiLaborCostMap_() {
  var empty = { ptDaily: {}, ptCoveredMonth: {}, empMonthly: {} };
  try {
    var storeMap = rsvStoreMap_(); // { store_id(uuid): store_name }（Supabase stores。予約タブと共用）
    if (!Object.keys(storeMap).length) return empty; // 店舗マスタが取れなければ従来値のまま
    var users = bqFetchSupabaseRows_('users', 'id,role', 'is_active=eq.true');
    var roleMap = {}; users.forEach(function (u) { roleMap[u.id] = u.role; });
    var isShain = function (uid) { var r = roleMap[uid]; return r === 'SHAIN' || r === 'TENCHO'; };

    // ---- アルバイト人件費: SHAIN/TENCHOを除く全員の実績をそのまま店舗×日で使う（暦日割り不要） ----
    var lcd = bqFetchSupabaseRows_('labor_cost_daily', 'user_id,store_id,work_date,computed_cost,smaregi_estimate_cost',
      'work_date=gte.' + API_EMP_COST_FROM_YM_ + '-01');
    var ptDaily = {}, ptCoveredMonth = {};
    // SHAIN/TENCHOの「その月どの店舗で何日働いたか」（sf_payroll_syncの店舗按分に使う。最多店舗を採用）
    var shainDayCount = {}; // userId|ym -> { storeId: dayCount }
    lcd.forEach(function (r) {
      var ym = String(r.work_date || '').slice(0, 7);
      if (!ym || ym < API_EMP_COST_FROM_YM_) return;
      if (isShain(r.user_id)) {
        var key = r.user_id + '|' + ym;
        var d = shainDayCount[key] = shainDayCount[key] || {};
        d[r.store_id] = (d[r.store_id] || 0) + 1;
        return; // SHAIN/TENCHOの打刻はアルバイト人件費の合算には含めない
      }
      if (ym < API_LABOR_COST_FROM_YM_) return;   // アルバイト人件費のAPI切替が止まっている間は集計しない
      var sName = storeMap[r.store_id]; if (!sName) return;
      var dateStr = String(r.work_date).slice(0, 10);
      var cost = (r.computed_cost != null) ? Number(r.computed_cost) : Number(r.smaregi_estimate_cost || 0);
      ptDaily[sName] = ptDaily[sName] || {};
      ptDaily[sName][dateStr] = (ptDaily[sName][dateStr] || 0) + cost;
      ptCoveredMonth[sName] = ptCoveredMonth[sName] || {};
      ptCoveredMonth[sName][ym] = true; // この店舗×月はAPIで実績を追えている＝日ごとの0件も0円として信用してよい
    });

    // ---- 社員人件費①: sf_payroll_allocations（店舗×半月×人・マスター手動）を最優先 ----
    var alloc = bqFetchSupabaseRows_('sf_payroll_allocations', 'user_id,store_id,period_key,kind,amount',
      'period_key=gte.' + API_EMP_COST_FROM_YM_);
    var salBonus = {}, commute = {}; // storeId|ym -> sum
    var allocatedUserYm = {}; // userId|ym -> true（sf_payroll_syncフォールバック対象から除外）
    alloc.forEach(function (r) {
      var ym = String(r.period_key || '').slice(0, 7);
      if (!ym) return;
      allocatedUserYm[r.user_id + '|' + ym] = true;
      var k = r.store_id + '|' + ym, amt = Number(r.amount || 0);
      if (r.kind === 'commute') commute[k] = (commute[k] || 0) + amt;
      else salBonus[k] = (salBonus[k] || 0) + amt; // base/incentive/bonusはまとめて「社員給与賞与」
    });

    // ---- 社員人件費②: sf_payroll_sync（人×月・店舗の概念なし）を、①未入力の人だけ、
    //      labor_cost_dailyで判定した「その月最も多く働いた店舗」に計上 ----
    var sync = bqFetchSupabaseRows_('sf_payroll_sync', 'user_id,year_month,fixed_salary_amount,commute_allowance',
      'year_month=gte.' + API_EMP_COST_FROM_YM_);
    sync.forEach(function (r) {
      var ym = String(r.year_month || '');
      if (!ym || allocatedUserYm[r.user_id + '|' + ym]) return; // ①が優先
      var days = shainDayCount[r.user_id + '|' + ym];
      if (!days) return; // その月の勤務実績が無く店舗が特定できない→計上しない（既知の制約。掛け持ち者は最多店舗のみに計上）
      var bestStore = null, bestCount = -1;
      for (var sid in days) { if (days[sid] > bestCount) { bestCount = days[sid]; bestStore = sid; } }
      if (!bestStore) return;
      var k = bestStore + '|' + ym;
      salBonus[k] = (salBonus[k] || 0) + Number(r.fixed_salary_amount || 0);
      commute[k] = (commute[k] || 0) + Number(r.commute_allowance || 0);
    });
    var empMonthly = {}, mergedKeys = {};
    for (var kk in salBonus) mergedKeys[kk] = 1;
    for (var kk2 in commute) mergedKeys[kk2] = 1;
    for (var k3 in mergedKeys) {
      var p3 = k3.split('|'), sName3 = storeMap[p3[0]]; if (!sName3) continue;
      empMonthly[sName3] = empMonthly[sName3] || {};
      empMonthly[sName3][p3[1]] = { fulltimeBase: salBonus[k3] || 0, commute: commute[k3] || 0 };
    }
    return { ptDaily: ptDaily, ptCoveredMonth: ptCoveredMonth, empMonthly: empMonthly, split: bqFetchLaborSplit_(storeMap) };
  } catch (e) {
    LABOR_SPLIT_DIAG_ = 'マップ構築で例外 ' + String(e && e.message || e).slice(0, 200);
    return empty;
  }
}
// 2026-11-19追加（ユーザー指示「tori-dashboardも経営（ポータル）と同じ判定に」）: 2026-10-01以降の人件費は、ポータル「経営」(keiei-kd-refresh)と同じ
// Supabase RPC labor_split_daily（2026-11-15_labor_split_by_pay_type.sql）の結果で上書きする。
//   アルバイト＝その日に月給でない人の打刻（給与明細で補正済み）／社員＝社員給料・インセンティブ配分のみ（法定福利費=給与等×15%・通勤手当は日割り）。
//   これまでは role(SHAIN/TENCHO)で判定しており、アルバイトから月給に変わった人（例: 本店 10月 AYE THIRI ZAW）の10月分が社員側に入っていた。
// 戻り値: { 'storeName|yyyy-MM-dd': {pa, sal, sta, com} }。取得に失敗したら null（＝従来の計算にフォールバックして同期は止めない）。
var LABOR_SPLIT_FROM_ = '2026-10-01';
var LABOR_SPLIT_DIAG_ = ''; // 直近の bqFetchLaborSplit_ の結果メモ（bqSyncAllSales の応答に載せて、本番で使えているかを外から見えるようにする）
function bqFetchLaborSplit_(storeMap) {
  LABOR_SPLIT_DIAG_ = '未実行';
  try {
    var props = PropertiesService.getScriptProperties();
    var supaUrl = props.getProperty('SUPABASE_URL'), supaKey = props.getProperty('SUPABASE_SERVICE_KEY');
    if (!supaUrl || !supaKey) { LABOR_SPLIT_DIAG_ = 'SUPABASE_URL/KEY未設定'; return null; }
    var to = new Date(); to.setDate(to.getDate() + 62); // 当月末〜翌月まで（配分は月合計の日割りで未来日にも入るため）
    var body = JSON.stringify({ p_from: LABOR_SPLIT_FROM_, p_to: Utilities.formatDate(to, 'Asia/Tokyo', 'yyyy-MM-dd') });
    var out = {}, offset = 0, pageSize = 1000, total = 0;
    while (true) {
      var res = UrlFetchApp.fetch(supaUrl + '/rest/v1/rpc/labor_split_daily?order=work_date.asc,store_id.asc', {
        method: 'post', contentType: 'application/json', payload: body, muteHttpExceptions: true,
        headers: { apikey: supaKey, Authorization: 'Bearer ' + supaKey, Range: offset + '-' + (offset + pageSize - 1) }
      });
      var code = res.getResponseCode();
      if (code !== 200 && code !== 206) { LABOR_SPLIT_DIAG_ = 'HTTP ' + code + ' ' + res.getContentText().slice(0, 200); return null; }
      var rows = JSON.parse(res.getContentText() || '[]');
      rows.forEach(function (r) {
        var sName = storeMap[r.store_id]; if (!sName) return;
        out[sName + '|' + String(r.work_date).slice(0, 10)] = {
          pa: Number(r.pa) || 0, sal: Number(r.emp_salary) || 0, sta: Number(r.emp_statutory) || 0, com: Number(r.emp_commute) || 0 };
      });
      total += rows.length;
      if (rows.length < pageSize) break;
      offset += pageSize;
    }
    LABOR_SPLIT_DIAG_ = 'OK 取得' + total + '行 / キー' + Object.keys(out).length;
    return total > 0 ? out : null; // 0件は異常扱い（従来計算へ）
  } catch (e) {
    LABOR_SPLIT_DIAG_ = '例外 ' + String(e && e.message || e).slice(0, 200);
    return null;
  }
}
// fact_daily_store 1行（BQ_FACT_DAILY_STORE_SCHEMA順の配列）を、上のマップにデータがあれば差し替える。
// 列インデックスはBQ_FACT_DAILY_STORE_SCHEMAの並び順に対応（date=0,year_month=1,year=2,month=3,…
// store_name=9,…parttime_labor_cost=23,fulltime_labor_cost=24,labor_cost_total=25,…
// employee_salary_bonus=32,statutory_welfare=33,commute_allowance=34）。
function bqApplyApiLaborCostRow_(row, laborData, storeIdx) {
  // 2026-08-31修正: シートの「年月」列は見た目こそ"2026-08"だが、スプレッドシート側でDATE型セルに
  // 自動変換されており、GASでStringify すると"Sat Aug 01 2026 00:00:00 GMT+0900..."のような文字列に
  // なってしまう（診断用アクションで実データを直接確認して判明。年月比較が常に不成立になり、
  // このAPI切替が一切発火しない状態だった）。年(row[2])・月(row[3])はINTEGER型で素直な数値のため、
  // そちらから"YYYY-MM"を組み立てる。
  var year0 = Number(row[2]), month0 = Number(row[3]);
  var ym = (year0 && month0) ? (year0 + '-' + String(month0).padStart(2, '0')) : '';
  if (!ym || (ym < API_LABOR_COST_FROM_YM_ && ym < API_EMP_COST_FROM_YM_)) return row;
  var storeName = bqResolveStoreName_(storeIdx, row[9]);
  var dateStr = (row[0] instanceof Date) ? Utilities.formatDate(row[0], 'Asia/Tokyo', 'yyyy-MM-dd') : String(row[0]).slice(0, 10);
  // 2026-11-19: 2026-10-01以降は Supabase labor_split_daily（ポータル「経営」と同じ判定）をそのまま使う。無い日は0（経営側と同じ）。
  if (laborData.split && dateStr >= LABOR_SPLIT_FROM_) {
    var sp = laborData.split[storeName + '|' + dateStr] || { pa: 0, sal: 0, sta: 0, com: 0 };
    var o2 = row.slice();
    o2[23] = sp.pa; o2[32] = sp.sal; o2[33] = sp.sta; o2[34] = sp.com;
    o2[24] = sp.sal + sp.sta + sp.com;          // fulltime_labor_cost
    o2[25] = sp.pa + o2[24];                    // labor_cost_total
    return o2;
  }
  var changed = false;
  var pt = Number(row[23]) || 0;
  if (ym >= API_LABOR_COST_FROM_YM_ && laborData.ptCoveredMonth[storeName] && laborData.ptCoveredMonth[storeName][ym]) {
    var d = laborData.ptDaily[storeName]; pt = (d && d[dateStr] != null) ? d[dateStr] : 0; // 実績0円の日も信用する
    changed = true;
  }
  var salBonus = Number(row[32]) || 0, commute = Number(row[34]) || 0, statutory = Number(row[33]) || 0;
  var em = laborData.empMonthly[storeName] && laborData.empMonthly[storeName][ym];
  if (em && ym >= API_EMP_COST_FROM_YM_) {
    var daysInMonth = new Date(year0, month0, 0).getDate();
    salBonus = em.fulltimeBase / daysInMonth; // 月合計を暦日割り（社員人件費DBと同じ考え方）
    commute = em.commute / daysInMonth;
    // 2026-09-02追加（担当Bからの依頼・ユーザー報告「社員人件費に法定福利費が入っていない」）:
    // 法定福利費はsf_payroll_sync/sf_payroll_allocations側に直接のデータが無いため、
    // （基本給+インセンティブ+賞与）×15%（＝salBonus。交通費は対象外）で自動計算する。
    // 15%はPL管理システム側の既存ロジック（L04法定福利費の自動化）と同じ、社内で確立済みの係数
    // （ユーザー提示の計算式・担当Bの調査で裏付け済み）。
    statutory = salBonus * 0.15;
    changed = true;
  }
  if (!changed) return row;
  var out = row.slice();
  out[23] = pt; out[32] = salBonus; out[33] = statutory; out[34] = commute;
  out[24] = salBonus + statutory + commute; // fulltime_labor_cost
  out[25] = pt + out[24];                   // labor_cost_total
  return out;
}

// ミラー対象一覧（src='local'はこのプロジェクトの自分のスプレッドシート。それ以外はopenByIdで開く）
function bqSalesTargets_() {
  return [
    // startRow: データが実際に始まる行。分析_日別店舗は1行目がヘッダーなので2行目から。
    // 支払いDB等の4シートは1行目がシート説明の見出し・2行目が本当のヘッダーのため3行目から
    // （2026-08-22 bqDebugPeekで実データを確認して判明。分析_日別店舗との構造差異に注意）。
    { src: 'local',     sheet: '分析_日別店舗', table: 'fact_daily_store', schema: BQ_FACT_DAILY_STORE_SCHEMA, startRow: 2 },
    { src: SALES_DB_ID, sheet: '支払いDB',      table: 'stg_payment',      schema: BQ_STG_PAYMENT_SCHEMA,      startRow: 3 },
    { src: SALES_DB_ID, sheet: '媒体別DB',      table: 'stg_media',        schema: BQ_STG_MEDIA_SCHEMA,        startRow: 3 },
    { src: SALES_DB_ID, sheet: '仕入れDB',      table: 'stg_siire',        schema: BQ_STG_SIIRE_SCHEMA,        startRow: 3 },
    { src: SALES_DB_ID, sheet: '人件費DB',      table: 'stg_jinken',       schema: BQ_STG_JINKEN_SCHEMA,       startRow: 3 },
    // 入金DBはstartRow:3（2026-08-22 実データで確認。readSheet()内のコメントにある「1行目に
    // 空行が入った」事故の影響が残っており、2行目が本当のヘッダー・3行目からがデータのため）
    { src: 'local',     sheet: '入金DB',        table: 'stg_deposit',      schema: BQ_STG_DEPOSIT_SCHEMA,      startRow: 3 },
    // スポット人件費はこのプロジェクトのローカルシート・1行目がヘッダーなので2行目から（分析_日別店舗と同じ構造）
    { src: 'local',     sheet: 'DB_スポット人件費', table: 'stg_spot',    schema: BQ_STG_SPOT_SCHEMA,        startRow: 2 },
    // 借入返済元金も同じくローカルシート・1行目ヘッダーなので2行目から（2026-08-26追加・A-5）
    { src: 'local',     sheet: 'DB_借入返済元金', table: 'stg_loan_principal', schema: BQ_STG_LOAN_SCHEMA, startRow: 2 }
  ];
}
// 店舗名の表記ゆれをBQミラーへ書く直前に正規化する（2026-08-28追加）。
// 「じんべえ 新横浜店」「横濱ホルモン会館　エース　本厚木店」等の売上シート生表記のまま
// fact_daily_store（BQ）へ入り、正式名（じんべぇ 新横浜／エース 本厚木等）で検索する
// Chatwork/Lark配信・store_aliasesベースの各種照合から見つからなくなっていた不具合の対応
// （担当D実機調査で判明。3店舗とも既にSupabase store_aliasesにkind='name'source='売上シート'で
// 登録済みだった＝resolveAdStore_と同じ仕組みでそのまま解決できる）。
// fetchStoreDirectory_()は10分キャッシュ済みなので、索引は同期1回につき1回だけ作れば十分速い。
function bqStoreNameIndex_() {
  var dir = fetchStoreDirectory_();
  if (!dir) return null; // 取得失敗時は正規化をスキップ（今までどおり生表記のまま。既存動作より悪化はしない）
  var idx = {};
  for (var i = 0; i < dir.length; i++) {
    var aliases = dir[i].aliases || [];
    for (var j = 0; j < aliases.length; j++) {
      var k = storeKey_(aliases[j].alias);
      if (k) idx[k] = dir[i].name; // 正準名も自分自身のエイリアス(source:'正準')として登録済みなので、
    }                              // 既に正しい表記の行はキー一致→同じ名前が返り無害（冪等）
  }
  return idx;
}
function bqResolveStoreName_(idx, name) {
  var cur = String(name == null ? '' : name).trim();
  if (!idx || !cur) return cur;
  var hit = idx[storeKey_(cur)];
  return hit || cur; // 未登録の表記はこれまでどおりトリムのみ（無理に推測して誤爆させない）
}
// シートのstartRow行目以降(schemaの列数分)をCSV文字列に変換。
// storeIndex（bqStoreNameIndex_の戻り値）を渡すと、schema中の'store_name'列だけ正規化してから書き出す。
// rowOverride（省略可）は1行ごとに呼ばれ、書き出す前に行の値を差し替えられる（2026-08-31追加・
// PL人件費のAPI切替用。fact_daily_store以外のターゲットには渡さないため既存動作に影響なし）。
function bqSheetToCsv_(sheet, schema, startRow, storeIndex, rowOverride) {
  var lastRow = sheet.getLastRow();
  if (lastRow < startRow) return '';
  var values = sheet.getRange(startRow, 1, lastRow - startRow + 1, schema.length).getValues();
  var storeCol = -1;
  if (storeIndex) { for (var k = 0; k < schema.length; k++) if (schema[k].name === 'store_name') { storeCol = k; break; } }
  var lines = [];
  for (var r = 0; r < values.length; r++) {
    var row = rowOverride ? (rowOverride(values[r]) || values[r]) : values[r];
    var cells = [];
    for (var c = 0; c < schema.length; c++) {
      var v = (c === storeCol) ? bqResolveStoreName_(storeIndex, row[c]) : row[c];
      cells.push(bqCsvCell_(v, schema[c].type));
    }
    lines.push(cells.join(','));
  }
  return lines.join('\n');
}
function bqCsvCell_(v, type) {
  if (v === '' || v === null || v === undefined) return '';
  if (type === 'DATE') {
    if (Object.prototype.toString.call(v) === '[object Date]') return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd');
    return String(v);
  }
  if (type === 'STRING') return '"' + String(v).replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
  // NUMERIC/INTEGER/FLOAT64: 0除算等でNaN/InfinityになっているセルはNULL扱いにする。
  // NUMERICは小数点以下9桁までの制約があり、GAS側の割り算の丸め誤差でそれを超えることがあるため6桁に丸める
  // （dinii-orders.jsのnormNumと同じ対策。過去にこれが原因で行が静かに拒否される事故があった）。
  var n = Number(v);
  if (!isFinite(n)) return '';
  if (type === 'INTEGER') return String(Math.round(n));
  return n.toFixed(6);
}
// 1シート分をLoad Job投入（毎回WRITE_TRUNCATE=全置換。シート自体が毎回全件洗い替えのため、
// これが最も単純で安全＝初回実行がそのまま全履歴バックフィルを兼ねる）
function bqLoadSheetToTable_(csv, table, schema) {
  // 2026-08-26修正（担当F実機報告→担当A調査）: 以前はcsvが空（シートのデータ行が0件）のとき
  // ここで即returnしてBigQuery側を一切更新せずスキップしていた。そのため「シートの最後の1件を
  // 削除して0件にした」場合、WRITE_TRUNCATEが一度も走らずBQ側にだけ削除済みのはずの古い行が
  // 残り続けるバグになっていた（スポット人件費の削除がダッシュボードに反映されない不具合の
  // 真因の一つと判明）。空でもロードジョブ自体は実行してテーブルを実際に空にする
  // （schemaを明示しているため空データでも正常にテーブル作成/空化できる）。
  var job = { configuration: { load: {
    destinationTable: { projectId: BQ_PROJECT, datasetId: BQ_SALES_DATASET, tableId: table },
    sourceFormat: 'CSV', skipLeadingRows: 0, allowQuotedNewlines: true,
    writeDisposition: 'WRITE_TRUNCATE', maxBadRecords: 0, schema: { fields: schema }
  }}};
  var blob = Utilities.newBlob(csv || '', 'application/octet-stream', table + '.csv');
  var ins = BigQuery.Jobs.insert(job, BQ_PROJECT, blob);
  var jobId = ins.jobReference.jobId;
  var loc = (ins.jobReference && ins.jobReference.location) || 'asia-northeast1';
  var st = null;
  for (var i = 0; i < 90; i++) { st = BigQuery.Jobs.get(BQ_PROJECT, jobId, { location: loc }); if (st.status && st.status.state === 'DONE') break; Utilities.sleep(2000); }
  if (st && st.status && st.status.errorResult) {
    var detail = (st.status.errors || []).slice(0, 5).map(function (e) { return e.message; });
    return { ok: false, table: table, error: st.status.errorResult.message, detail: detail };
  }
  var loaded = (st && st.statistics && st.statistics.load) ? st.statistics.load.outputRows : null;
  return { ok: true, table: table, rows: Number(loaded || 0) };
}
// 一度だけ実行: salesデータセットが無ければ作成
function bqSetupSalesDataset(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  try {
    BigQuery.Datasets.insert({ datasetReference: { projectId: BQ_PROJECT, datasetId: BQ_SALES_DATASET }, location: 'asia-northeast1' }, BQ_PROJECT);
    return { ok: true, created: true };
  } catch (e) {
    if (String(e).indexOf('Already Exists') >= 0) return { ok: true, created: false, note: 'already exists' };
    return { ok: false, error: String(e && e.message || e) };
  }
}
// 5テーブル全部を同期（専用トークン認証・ログイン不要。bqLoadOrdersと同じ方針）
function bqSyncAllSales(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var targets = bqSalesTargets_(), results = [];
  var storeIdx = bqStoreNameIndex_(); // 全ターゲット共通の店舗名索引（1回だけ作る。2026-08-28追加）
  var laborData = null; // PL人件費API切替（2026-08-31）。fact_daily_storeの時だけ遅延構築する
  for (var i = 0; i < targets.length; i++) {
    var t = targets[i];
    try {
      var sh = (t.src === 'local') ? SpreadsheetApp.getActiveSpreadsheet().getSheetByName(t.sheet)
                                    : SpreadsheetApp.openById(t.src).getSheetByName(t.sheet);
      if (!sh) { results.push({ ok: false, table: t.table, error: 'シートが見つかりません: ' + t.sheet }); continue; }
      var rowOverride = null;
      if (t.table === 'fact_daily_store') {
        if (!laborData) laborData = bqBuildApiLaborCostMap_();
        rowOverride = (function (ld, sIdx) { return function (row) { return bqApplyApiLaborCostRow_(row, ld, sIdx); }; })(laborData, storeIdx);
      }
      var csv = bqSheetToCsv_(sh, t.schema, t.startRow, storeIdx, rowOverride);
      var loadRes = bqLoadSheetToTable_(csv, t.table, t.schema);
      if (t.table === 'fact_daily_store' && loadRes) loadRes.laborSplit = LABOR_SPLIT_DIAG_; // 2026-11-19: 人件費splitを使えたかを応答に載せる（外から確認用）
      results.push(loadRes);
      // stg_spotが更新できたらbqGetSpotの応答キャッシュ(10分)を無効化する。
      // これが漏れていると、手動同期でBigQuery側は最新でも、アプリ側は古いキャッシュ応答
      // （IDが無い旧スキーマ時代のもの等）を最大10分間返し続けてしまう（2026-08-24実地判明）。
      if (loadRes && loadRes.ok && t.table === 'stg_spot') bqCacheGenBump_('spot');
      if (loadRes && loadRes.ok && t.table === 'stg_loan_principal') bqCacheGenBump_('loan');
    } catch (e) {
      results.push({ ok: false, table: t.table, error: String(e && e.message || e) });
    }
  }
  var allOk = results.every(function (r) { return r.ok; });
  // 鮮度表示（dataFreshness・2026-08-23追加）用に、最後に成功したBQ同期の時刻をScript Propertiesへ記録。
  // 既存の戻り値・動作は変えない（呼び出し元のbq-sales-reconcileタスクはtimeを見ていないため無影響）。
  try { PropertiesService.getScriptProperties().setProperty('BQ_SYNC_LAST_OK', JSON.stringify({ time: new Date().toISOString(), ok: allOk })); } catch (eProp) {}
  return { ok: allOk, results: results, time: new Date().toISOString() };
}

// 画面に「データがいつまで揃っているか」を表示するための軽量アクション（2026-08-23追加・
// 実装指示書_ダッシュボード高速化）。ログイン必須（他の軽量トークン系と違い、担当店舗の権限は
// 問わない全社共通の情報のため、単にログイン済みかどうかだけ見る）。
// 2026-09-11改修（判定_高速化検証と実装GO §2-1-3・D提案）: 従来はBigQuery全件スキャン
// （fact_daily_store・実測で重い）＋スプレッドシート末尾300行スキャンの2箇所を毎回読んでいたが、
// レーンP側のkd_同期の実行記録（kd_sync_runs）を直接読むだけで同じ目的（「データはいつ最後に
// 同期されたか・成功したか」）を軽く果たせるようになったため置き換える。kd_sync_runsは
// authenticatedロールのみRLSで読めるが、GASはユーザーのSupabase JWTを保持していないため、
// 「ジョブごとの最新1件だけ」を返す専用ビュー（kd_sync_status_v・anon読み取り許可）を新設して
// それを直読みする（fetchStoreDirectory_と同じanonキー直読みパターン）。
// 返り値の意味が変わる点に注意: 旧bqMaxDate/sheetMaxDate（データ自体の最新日）ではなく、
// syncedAt/syncedOk（kd_同期処理が最後にいつ・成功したか）になる（app.js側のfreshnessLine()も
// 合わせて改修）。
function dataFreshness(p, session) {
  try {
    var res = UrlFetchApp.fetch(
      'https://uuvsxzhpxtghojoubjcc.supabase.co/rest/v1/kd_sync_status_v?select=*',
      { headers: { apikey: STORE_DIRECTORY_ANON_KEY_, Authorization: 'Bearer ' + STORE_DIRECTORY_ANON_KEY_ }, muteHttpExceptions: true }
    );
    if (res.getResponseCode() !== 200) throw new Error('kd_sync_status_v http ' + res.getResponseCode());
    var rows = JSON.parse(res.getContentText());
    var byJob = {};
    rows.forEach(function (r) { byJob[r.job] = r; });
    // ダッシュボードの体感に一番直結する「日次サマリ（トップKPI等）」の同期を代表値にする
    var main = byJob['kd_dashboard_daily_summary'] || rows[0] || null;
    return {
      ok: true,
      source: 'kd_sync_runs（Supabase・GAS内BigQuery/スプレッドシート走査は廃止）',
      syncedAt: main ? main.finished_at : null,
      syncedOk: main ? (main.status === 'success') : null,
      jobs: rows.map(function (r) { return { job: r.job, finishedAt: r.finished_at, status: r.status, rows: r.rows, error: r.error || null }; })
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// W1: 初回表示のGAS往復集約（2026-09-02・実装指示書_表示集計層kdと高速化実行計画§10.1 W1）。
// fetchDataFast()（app.js）がログイン直後に個別に呼んでいた「data＋BQ系6action＋freshness＋version」
// の計9回のGAS往復を、セッション検証を1回だけにしたうえで1回の実行にまとめる。1つでも失敗しても
// 他の結果は返す（個別のfetchXxxBQ()と同じ「部分成功」の考え方をサーバー側に集約）。
//
// 🔍実測での重要な注意（2026-09-02・app.jsへの組み込みは見送り）: 全店(社長)スコープで実測した
// ところ、data+BQ系6action+freshnessの合計が約34秒かかった。これはBigQuery呼び出しがApps Script
// 内では並列化できず順番に実行されるため。一方、現行のfetchDataFast()は6つのBQ系actionを
// awaitせず並列発火しており、ブラウザ側の同時接続で実質並列に走る＝合計時間はおそらく最も遅い
// 1本（media想定・実測12秒）に近い。つまり「1回にまとめる」とGAS呼び出しのオーバーヘッドは
// 8回分減らせるが、その代わりブラウザ側の並列性を失い、体感はむしろ悪化する可能性が高いと判断し、
// 本関数はfetchDataFast()に組み込んでいない（データは正しく返る・関数自体は動作確認済み）。
// 真のボトルネックは「GAS呼び出し回数」より「個々のBigQueryクエリ自体の重さ（媒体別日次の
// 21,000件超スキャン等）」であり、これはkd_dashboard_daily_summary等の事前集計テーブル
// （レーンP・W2）でしか根本解決できない。将来的にkd_側の集計テーブルが揃った時点で、
// 「kd_サマリ1回＋BQ系の裏読みは並列のまま」という形の利用を検討すること。
function bootstrapDashboard_(p, session) {
  var out = { ok: true };
  function safe(key, fn) {
    try { out[key] = fn(); } catch (e) { out[key] = { ok: false, error: String(e && e.message || e) }; }
  }
  safe('data', function () { return getData(p, session); });
  safe('version', function () { return dataVersion(); });
  // BQモード用の6系統。p.bq==='1'のとき（=クライアントのS.useBqDaily時）だけ実行する
  // （シートモードのアカウントに余計なBigQueryクエリを発生させないため）
  if (String(p.bq) === '1') {
    safe('daily', function () { return bqDailyStore({ months: p.months }, session); });
    safe('pl', function () { return bqGetPL({}, session); });
    safe('spot', function () { return bqGetSpot({}, session); });
    safe('loan', function () { return bqGetLoanPrincipal({}, session); });
    safe('deposit', function () { return bqGetDeposit({}, session); });
    safe('media', function () { return bqGetMedia({ months: 3, alsoPriorYear: 1 }, session); });
  }
  safe('freshness', function () { return dataFreshness(p, session); });
  return out;
}

// 2026-08-22 追加（dash-syncのGAS往復簡略化）。ns-portal側のdash-syncがこれまで
// 「ログイン→スプレッドシート全読み」で取っていた実績データを、ログイン不要・BQ_LOAD_TOKEN認証のみで
// BigQueryから直接返す軽量アクション（GCPサービスアカウント鍵が組織ポリシーで作れなかったため、
// 代わりにGAS側の既存BigQueryアクセス権をそのまま使う方式）。スプレッドシートは一切読まない。
function bqDailyStoreForSync(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var months = Number(p.months) || 2;
  var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - months);
  var cutoffStr = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd');
  var sql = 'SELECT date, store_name, net_sales, cogs, labor_cost_total FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.fact_daily_store` WHERE date >= DATE(\'' + cutoffStr + '\') ORDER BY date';
  var rows = bqRows_(sql);
  if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
  var out = [['日付', '店舗名', '純売上', '仕入', '人件費合計']];
  for (var i = 1; i < rows.length; i++) {
    var r = rows[i];
    out.push([String(r[0]).replace(/-/g, '/'), r[1], Number(r[2] || 0), Number(r[3] || 0), Number(r[4] || 0)]);
  }
  return { ok: true, sheets: { daily: out } };
}

// ===== PL経費(DB_PL)のBigQueryミラー・読み出し =====
// 2026-08-22 追加（PLタブのデータソース切替。ユーザー指摘によりDB_PLのみ対応・入金DBは対象外）。
// DB_PLは「ダッシュボード」自身のスプレッドシートに同居するローカルシート
// （PL管理システム本体とは別。savePlEntries/savePlBulkがDB_PLとPL管理システムの両方に書く設計。
//  1615行目付近のコメント参照）。年月列は文字列'yyyy/MM'または日付セルどちらもあり得るため、
//  汎用のbqSheetToCsv_ではなく専用の変換にする。
var BQ_STG_PL_SCHEMA = [
  { name: 'year_month', type: 'STRING' }, { name: 'store_name', type: 'STRING' },
  { name: 'item', type: 'STRING' }, { name: 'category', type: 'STRING' },
  { name: 'amount', type: 'NUMERIC' }, { name: 'memo', type: 'STRING' },
  { name: 'sub_item', type: 'STRING' }   // 補助科目（2026-08-23追加。DB_PLのG列と対応）
];
function bqPlYm_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy/MM');
  return String(v || '').trim();
}
function bqCsvStr_(v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }
// ===== 2026-10-05追加: PL同期の安全装置とkd即時反映 =====
// 年月が空の行がDB_PLにあると、そのままBigQuery/Supabase(kd)へ広がってPLが崩れる（2026-10の事故）。
// 空の行があるうちは同期を止める（前回の正しい値が画面に残る）。直したら次の保存・同期で自動的に再開する。
function plBlankYmCount_() {
  try {
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
    if (!sh || sh.getLastRow() < 2) return 0;
    var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues(), n = 0;
    for (var i = 0; i < vals.length; i++) {
      if (String(vals[i][2] || '').trim() && !/^\d{4}\/\d{2}$/.test(bqPlYm_(vals[i][0]))) n++;
    }
    return n;
  } catch (e) { return 0; }
}
// レーンP(Supabase)のkd_を即時に入れ替えるよう依頼する（失敗しても保存自体には影響させない）。
function kdNotifyEntries_(kinds) { try { var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN'); if (!tk) return; UrlFetchApp.fetch('https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/keiei-kd-refresh', {method:'post', contentType:'application/json', muteHttpExceptions:true, payload: JSON.stringify({op:'entries', kinds:kinds, token:tk})}); } catch (e) {} }
function bqSyncPL(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!sh) return { ok: false, error: 'DB_PLシートがありません' };
  var lastRow = sh.getLastRow();
  if (lastRow < 2) { bqCacheGenBump_('pl'); return { ok: true, rows: 0, note: 'データ行がありません' }; }
  var lastCol = Math.max(sh.getLastColumn(), 7);   // G列（補助科目）が無い旧シートでも6列で読めるようにする
  var values = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var lines = [];
  for (var i = 0; i < values.length; i++) {
    var r = values[i];
    if (!String(r[2] || '').trim()) continue; // 勘定科目が空の行はスキップ（テンプレートの空行対策）
    var amt = Number(r[4]);
    lines.push([
      bqCsvStr_(bqPlYm_(r[0])), bqCsvStr_(r[1]), bqCsvStr_(r[2]), bqCsvStr_(r[3]),
      isFinite(amt) ? amt.toFixed(6) : '0', bqCsvStr_(r[5]), bqCsvStr_(r[6])
    ].join(','));
  }
  var blankYm = plBlankYmCount_();
  if (blankYm > 0) return { ok: false, error: 'DB_PLに年月が空の行が ' + blankYm + ' 件あるため同期を止めました（年月を直すと自動で再開します）' };
  var csv = lines.join('\n');
  var plSyncRes = bqLoadSheetToTable_(csv, 'stg_pl', BQ_STG_PL_SCHEMA);
  // PL画面のキャッシュ（bqGetPL・実装指示書_ダッシュボード高速化タスク3）を無効化。
  // 同期直後にキャッシュが古いままだと「入力したのに反映されない」に見えるため。
  if (plSyncRes && plSyncRes.ok) { bqCacheGenBump_('pl'); kdNotifyEntries_(['pl']); }
  return plSyncRes;
}
// PLタブ用: DB_PLのBQミラーを読む。bqDailyStoreと同じ方針（ログイン必須・店舗スコープ制限）で、
// 既存のingestPL()がそのまま解釈できる形（{sheets:{PL:[[年月,店舗名,勘定科目,区分,金額,メモ,補助科目],...]}}）で返す。
// 全社共通経費（店舗名が空欄）は店舗スコープに関わらず常に含める（plAgg側で選択状況に応じて除外される）。
function bqGetPL(p, session) {
  try {
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    var where = '';
    if (restricted) {
      var allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (allowNames.length) {
        // 2026-12-23: 担当店舗だけのアカウントには、店の指定がない全社共通の行を返さない
        where = "WHERE store_name IN ('" + allowNames.map(function (n) { return String(n).replace(/'/g, "''"); }).join("','") + "')";
      }
    }
    var ck = bqCacheKey_('pl', [bqCacheGen_('pl'), restricted && allowNames.length ? 'own.' + allowNames.slice().sort().join('.') : 'all']);
    var cached = bqCacheGet_(ck);
    if (cached) return cached;
    var sql = 'SELECT year_month, store_name, item, category, amount, memo, sub_item FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_pl` ' + where + ' ORDER BY year_month';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var out = [['年月', '店舗名', '勘定科目', '区分', '金額', 'メモ', '補助科目']];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      out.push([r[0], r[1], r[2], r[3], Number(r[4] || 0), r[5], r[6]]);
    }
    var res = { ok: true, sheets: { PL: out } };
    bqCachePut_(ck, res);
    return res;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ================== スポット人件費（2026-08-23追加） ==================
// タイミー等の単発人件費。DB_スポット人件費に1行ずつ記録し、①日別の人件費率（PA＋社員＋スポット、
// フロントのstat()で合算・分析_日別店舗/fact_daily_storeは一切触らない）②月次PL（自動｜スポット人件費、
// L区分でDB_PLへ集計upsert）の2系統に反映する。

// 保存済みの内容をすぐBQへミラー（savePlEntries等と同じ理由：翌朝の定期同期まで待たせない）。
// 失敗してもシート側の保存・削除自体は成功として扱う（シートが正・戻り値でok/errorを返し、
// 呼び出し元(saveSpotEntry/deleteSpotEntry)が画面へ警告表示できるようにする。2026-08-26修正:
// 以前はここで例外を握りつぶし呼び出し元へ一切伝えていなかったため、「削除しました」と表示された
// のにBigQuery側（BQモードで見ている社長・本部の画面）には古いデータが残り続ける不具合があった
// （担当Fが実機報告から原因調査・担当Aへ依頼）。次のbqSyncSales定期同期でも追いつくが、それまでの
// 間「反映が遅れている可能性」をユーザーに知らせられるようにする）。
function bqSyncSpotNow_() {
  try {
    var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
    if (!tk) return { ok: false, error: 'BQ_LOAD_TOKEN未設定' };
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_スポット人件費');
    if (!sh) return { ok: false, error: 'シートが見つかりません' };
    var csv = bqSheetToCsv_(sh, BQ_STG_SPOT_SCHEMA, 2, bqStoreNameIndex_());
    var res = bqLoadSheetToTable_(csv, 'stg_spot', BQ_STG_SPOT_SCHEMA);
    if (res && res.ok) { bqCacheGenBump_('spot'); kdNotifyEntries_(['spot']); }
    return res;
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
// ダッシュボード初期表示（BQモード）用: stg_spotを店舗権限フィルタ付きで読む。bqGetPLと同じ方針。
function bqGetSpot(p, session) {
  try {
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    var allowNames = [], where = '';
    if (restricted) {
      allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (allowNames.length) {
        where = "WHERE store_name IN ('" + allowNames.map(function (n) { return String(n).replace(/'/g, "''"); }).join("','") + "')";
      }
    }
    var ck = bqCacheKey_('spot', [bqCacheGen_('spot'), restricted && allowNames.length ? allowNames.slice().sort().join('.') : 'all']);
    var cached = bqCacheGet_(ck);
    if (cached) return cached;
    var sql = 'SELECT work_date, store_name, kind, amount, headcount, memo, entered_by, entered_at, id FROM `' +
      BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_spot` ' + where + ' ORDER BY work_date';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var out = [['日付', '店舗名', '区分', '金額', '人数', 'メモ', '入力者', '入力日時', 'ID']];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      out.push([r[0], r[1], r[2], Number(r[3] || 0), r[4] == null ? '' : Number(r[4]), r[5], r[6], r[7], r[8]]);
    }
    var res = { ok: true, sheets: { 'スポット人件費': out } };
    bqCachePut_(ck, res);
    return res;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ================== 借入返済元金（2026-08-26追加・A-5） ==================
// bqSyncSpotNow_/bqGetSpotと同じ考え方。syncBankLoanToPl_の保存直後に呼んで翌朝の定期同期を待たせない。
function bqSyncLoanNow_() {
  try {
    var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
    if (!tk) return;
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_借入返済元金');
    if (!sh) return;
    var csv = bqSheetToCsv_(sh, BQ_STG_LOAN_SCHEMA, 2, bqStoreNameIndex_());
    var res = bqLoadSheetToTable_(csv, 'stg_loan_principal', BQ_STG_LOAN_SCHEMA);
    if (res && res.ok) { bqCacheGenBump_('loan'); kdNotifyEntries_(['loan']); }
  } catch (e) { /* 即時同期失敗は無視（次回定期同期で追いつく） */ }
}
// 簡易キャッシュフロー（PLタブ）用: stg_loan_principalを店舗権限フィルタ付きで読む。bqGetSpotと同じ方針。
// 全社共通行（store_name=''）は店舗が絞られていても常に含める（bqGetPLの空欄店舗の扱いと同じ）。
function bqGetLoanPrincipal(p, session) {
  try {
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    var allowNames = [], where = '';
    if (restricted) {
      allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (allowNames.length) {
        // 2026-12-23: 担当店舗だけのアカウントには、店の指定がない全社共通の行を返さない
        where = "WHERE store_name IN ('" + allowNames.map(function (n) { return String(n).replace(/'/g, "''"); }).join("','") + "')";
      }
    }
    var ck = bqCacheKey_('loan', [bqCacheGen_('loan'), restricted && allowNames.length ? 'own.' + allowNames.slice().sort().join('.') : 'all']);
    var cached = bqCacheGet_(ck);
    if (cached) return cached;
    var sql = 'SELECT year_month, store_name, corp_name, principal_amount, memo FROM `' +
      BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_loan_principal` ' + where + ' ORDER BY year_month';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var out = [['年月', '店舗', '法人', '元金額', 'メモ']];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      out.push([r[0], r[1], r[2], Number(r[3] || 0), r[4]]);
    }
    var res = { ok: true, sheets: { '借入返済元金': out } };
    bqCachePut_(ck, res);
    return res;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}
// スポット人件費の保存（ID一致なら更新・無ければ追加。saveEventと同じ型）。
function saveSpotEntry(p, session) {
  var store = String(p.store || '').trim();
  if (!store) return { ok: false, error: '店舗が未指定です' };
  if (!scopeAllows_(session, store)) return { ok: false, error: 'この店舗の入力権限がありません' };
  var date = String(p.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '日付が不正です' };
  var kind = String(p.kind || 'タイミー').trim().slice(0, 20) || 'タイミー';
  var amount = Number(p.amount) || 0;
  if (amount <= 0) return { ok: false, error: '金額を入力してください' };
  var headcountRaw = String(p.headcount == null ? '' : p.headcount).trim();
  var headcount = headcountRaw === '' ? '' : (Number(headcountRaw) || 0);
  var memo = String(p.memo || '').trim().slice(0, 200);
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_スポット人件費');
  if (!sh) return { ok: false, error: 'DB_スポット人件費シートがありません' };
  var id = String(p.id || '').trim() || Utilities.getUuid().slice(0, 8);
  var last = sh.getLastRow(), found = -1;
  if (last >= 2) {
    var ids = sh.getRange(2, 9, last - 1, 1).getValues();
    for (var i = 0; i < ids.length; i++) if (String(ids[i][0]).trim() === id) { found = i + 2; break; }
  }
  // 既存行の更新なら、元の店舗（変更前）にも編集権限が必要（担当外店舗の記録を書き換えられないようにする）
  if (found > 0) {
    var prevStore = String(sh.getRange(found, 2).getValue()).trim();
    if (prevStore && !scopeAllows_(session, prevStore)) return { ok: false, error: '元の店舗の編集権限がありません' };
  }
  var d = date.split('-');
  var who = (session && (session.name || session.id)) || '不明';
  var whenStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
  var row = [new Date(Number(d[0]), Number(d[1]) - 1, Number(d[2])), store, kind, amount, headcount, memo, who, whenStr, id];
  var target = found > 0 ? found : last + 1;
  sh.getRange(target, 1, 1, 9).setValues([row]);
  sh.getRange(target, 1).setNumberFormat('yyyy/m/d');
  var bqRes = bqSyncSpotNow_();
  var out = { ok: true, id: id };
  if (!bqRes || !bqRes.ok) out.bqWarn = 'BigQueryへの反映に失敗した可能性があります（' + ((bqRes && bqRes.error) || '不明') + '）。数分後にもう一度確認してください';
  return out;
}
function deleteSpotEntry(p, session) {
  var id = String(p.id || '').trim(); if (!id) return { ok: false, error: 'idが必要です' };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_スポット人件費');
  if (!sh) return { ok: false, error: 'DB_スポット人件費シートがありません' };
  var last = sh.getLastRow();
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 9).getValues();
    for (var i = 0; i < vals.length; i++) {
      if (String(vals[i][8]).trim() === id) {
        var store = String(vals[i][1]).trim();
        if (store && !scopeAllows_(session, store)) return { ok: false, error: 'この店舗の削除権限がありません' };
        sh.deleteRow(i + 2);   // 2026-10-13 復旧: 10/5の編集で消えていた行削除（これが無く「削除完了」と出るのに残り続けた）
        var bqRes = bqSyncSpotNow_();
        var out = { ok: true };
        if (!bqRes || !bqRes.ok) out.bqWarn = 'BigQueryへの反映に失敗した可能性があります（' + ((bqRes && bqRes.error) || '不明') + '）。数分後にもう一度確認してください';
        return out;
      }
    }
  }
  return { ok: false, error: '該当データが見つかりません' };
}
// 月次PLへの自動計上：DB_スポット人件費を年月×店舗で合計し、DB_PLへ「自動｜スポット人件費」（L区分）として
// upsert（syncSeisanFeeToPlと同じ「対象月×このメモの行だけ差し替え」方式）。
// 対象月＝今回データがある月 ∪ 既存の自動計上行がある月（入力を全部消した月の掃除漏れを防ぐ）。
var PL_SPOT_MEMO = '自動｜スポット人件費';
// 専用トークン認証版（GitHub Actionsの毎日バッチ用）。実処理はsyncSpotLaborToPl_()に分離し、
// 画面のボタンから叩く refreshSpotPl（ログインセッション認証）と共有する（2026-08-24追加）。
function syncSpotLaborToPl(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  return syncSpotLaborToPl_(tk);
}
// 画面の「🔄 スポット人件費をPLへ反映」ボタン用。ログインしていれば誰でも実行できる
// （全店舗・全月を対象に再計算するだけの読み書きで、対象月×自動計上メモの行を差し替えるのみ・
//  何度実行しても安全な設計のため、店舗スコープでの絞り込みは行わない）。
function refreshSpotPl(p, session) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk) return { ok: false, error: 'サーバー側の設定が不足しています（BQ_LOAD_TOKEN未設定）' };
  return syncSpotLaborToPl_(tk);
}
function syncSpotLaborToPl_(tk) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_スポット人件費');
  var totals = {};   // 'yyyy/MM\t店舗' -> 金額合計
  if (sh) {
    var lastS = sh.getLastRow();
    if (lastS >= 2) {
      sh.getRange(2, 1, lastS - 1, 4).getValues().forEach(function (r) {   // A日付 B店舗名 C区分 D金額
        var d = r[0], store = String(r[1] || '').trim(), amt = Number(r[3]) || 0;
        if (!store || !amt || !(d instanceof Date)) return;
        var ym = Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy/MM');
        var k = ym + '\t' + store;
        totals[k] = (totals[k] || 0) + amt;
      });
    }
  }
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!dp) return { ok: false, error: 'DB_PLシートがありません' };
  var dlast = dp.getLastRow();
  var dlastCol = Math.max(dp.getLastColumn(), 7);
  var allRows = dlast >= 2 ? dp.getRange(2, 1, dlast - 1, dlastCol).getValues() : [];
  var months = {};
  Object.keys(totals).forEach(function (k) { months[k.split('\t')[0]] = true; });
  allRows.forEach(function (r) { if (String(r[5]) === PL_SPOT_MEMO) months[ymOf_(r[0])] = true; });
  var keep = [];
  allRows.forEach(function (r) {
    if (r[0] === '' && r[1] === '' && r[2] === '') return;
    var ym = ymOf_(r[0]);
    if (months[ym] && String(r[5]) === PL_SPOT_MEMO) return;   // 差し替え対象は捨てる
    keep.push(r);
  });
  Object.keys(totals).forEach(function (k) {
    var parts = k.split('\t'), ym = parts[0], store = parts[1];
    var y = +ym.slice(0, 4), mo = +ym.slice(5, 7);
    keep.push([new Date(y, mo - 1, 1), store, 'スポット人件費', 'L', totals[k], PL_SPOT_MEMO, '']);
  });
  if (dlast >= 2) dp.getRange(2, 1, dlast - 1, dlastCol).clearContent();
  if (keep.length) { dp.getRange(2, 1, keep.length, 7).setValues(keep); dp.getRange(2, 1, keep.length, 1).setNumberFormat('yyyy/m/d'); }

  // ② PL管理システム ✍販管費入力：DB_PLと同じキー（年月×店舗×スポット人件費）で差し替える。
  // syncSeisanFeeToPlと同じ理由で抜けていた（2026-08-24発覚・対応）。
  var plsysSpot = '';
  try {
    var pshSp = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (pshSp) {
      var lastRSp = pshSp.getLastRow(), nRSp = Math.max(lastRSp - 2, 0);
      var ASp = nRSp > 0 ? pshSp.getRange(3, 1, nRSp, 3).getValues() : [];
      var ESp = nRSp > 0 ? pshSp.getRange(3, 5, nRSp, 2).getValues() : [];
      var GSp = nRSp > 0 ? pshSp.getRange(3, 7, nRSp, 1).getValues() : [];
      var monthsSp = {};
      Object.keys(totals).forEach(function (k) { monthsSp[k.split('\t')[0]] = true; });
      for (var iSp0 = 0; iSp0 < nRSp; iSp0++) { if (String(ESp[iSp0][1]) === PL_SPOT_MEMO) monthsSp[bqPlYm_(ASp[iSp0][0])] = true; }
      var keepPSp = [];
      for (var iSp = 0; iSp < nRSp; iSp++) {
        if (String(ASp[iSp][0]) === '' && String(ASp[iSp][2]) === '') continue;
        if (monthsSp[bqPlYm_(ASp[iSp][0])] && String(ESp[iSp][1]) === PL_SPOT_MEMO) continue;   // 差し替え対象は捨てる
        keepPSp.push([ASp[iSp][0], ASp[iSp][1], ASp[iSp][2], ESp[iSp][0], ESp[iSp][1], GSp[iSp][0]]);
      }
      Object.keys(totals).forEach(function (k) {
        var partsSp = k.split('\t'), ymSp = partsSp[0], storeSp = partsSp[1];
        keepPSp.push([ymSp, storeSp, 'スポット人件費', totals[k], PL_SPOT_MEMO, '']);
      });
      if (nRSp > 0) { pshSp.getRange(3, 1, nRSp, 3).clearContent(); pshSp.getRange(3, 5, nRSp, 2).clearContent(); pshSp.getRange(3, 7, nRSp, 1).clearContent(); }
      if (keepPSp.length) {
        pshSp.getRange(3, 1, keepPSp.length, 3).setValues(keepPSp.map(function (r) { return [r[0], r[1], r[2]]; }));
        pshSp.getRange(3, 5, keepPSp.length, 2).setValues(keepPSp.map(function (r) { return [r[3], r[4]]; }));
        pshSp.getRange(3, 7, keepPSp.length, 1).setValues(keepPSp.map(function (r) { return [r[5]]; }));
      }
      plsysSpot = 'PL管理システムにも反映しました';
    } else plsysSpot = 'PL管理システムに「' + PL_INPUT_SHEET + '」シートが見つかりません（DB_PLのみ反映）';
  } catch (eSp) { plsysSpot = 'PL管理システムへの反映に失敗（DB_PLのみ反映）: ' + String(eSp && eSp.message || eSp); }

  var bqSync = bqSyncPL({ token: tk });
  return { ok: true, months: Object.keys(months).length, stores: Object.keys(totals).length, plsys: plsysSpot, bqSync: bqSync };
}

// ================== 運営委託費のPL自動連携（2026-08-23追加） ==================
// 業務委託（精算対象）の店舗について、精算ダッシュボード（別GASプロジェクト）が計算済みの
// 「業務委託費（税抜）」を毎月取得し、DB_PLへ自動計上する。既存の広告費自動連携
// （PL_AUTO_MEMO='媒体販促費（自動計上）'）と同じ考え方で、専用メモでマークした行だけを
// 差し替える（手入力行・他の自動行には触らない）。対象店舗はnippo店舗管理画面の
// 「💰精算対象」フラグ（Supabase stores.seisan_target）が正——ここで店舗を追加/除外すれば
// 次回の同期から自動的に反映される。黒霧屋は元々このフラグがOFFのため自動的に対象外になる。
var PL_SEISAN_MEMO = '運営委託費（自動計上）';
function syncSeisanFeeToPl(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var seisanUrl = PropertiesService.getScriptProperties().getProperty('SEISAN_WEBAPP_URL');
  var plSyncToken = PropertiesService.getScriptProperties().getProperty('PL_SYNC_TOKEN');
  if (!seisanUrl || !plSyncToken) return { ok: false, error: 'SEISAN_WEBAPP_URL または PL_SYNC_TOKEN が未設定です（スクリプトプロパティ）' };

  // 対象月: 指定が無ければ先月（精算書は通常、翌月に発行されるため）
  var ym = String((p || {}).ym || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym)) {
    var d0 = new Date(); d0.setMonth(d0.getMonth() - 1);
    ym = Utilities.formatDate(d0, 'Asia/Tokyo', 'yyyy-MM');
  }

  // 対象店舗: Supabase store_directory_v から精算対象(seisan_target=true)の店舗一覧。
  // seisan_store_name（精算システム側の表記が違う場合の別名。2026-08-23追加）があれば
  // 精算システムへの問い合わせにはそちらを使い、PLへの書き込みは常にstores.name（正本）を使う。
  var storeRes = UrlFetchApp.fetch(
    'https://uuvsxzhpxtghojoubjcc.supabase.co/rest/v1/store_directory_v?select=name,seisan_target,seisan_store_name,aliases',
    { headers: { apikey: STORE_DIRECTORY_ANON_KEY_, Authorization: 'Bearer ' + STORE_DIRECTORY_ANON_KEY_ }, muteHttpExceptions: true }
  );
  if (storeRes.getResponseCode() !== 200) return { ok: false, error: '店舗一覧の取得に失敗しました' };
  // is_activeでは絞らない：業務委託店舗はnippo/シフト管理の対象外という意味でis_active=falseに
  // なっているだけで、精算・PL上は稼働中（2026-08-23の実地テストで判明）。seisan_targetのみで判定。
  var allStoreRows = JSON.parse(storeRes.getContentText());
  var stores = allStoreRows
    .filter(function (s) { return s.seisan_target; })
    .map(function (s) { return { name: s.name, seisanName: s.seisan_store_name || s.name }; });
  if (!stores.length) return { ok: true, ym: ym, synced: 0, note: '精算対象の店舗がありません' };
  var storeNames = stores.map(function (s) { return s.name; });
  // 自動化前に人が手入力していた「運営委託費」の古い行（表記ゆれの店舗名・別メモで残っている場合が
  // ある）も掃除の対象にするため、対象店舗のkind='name'別名も含めた名前セットを作る
  // （2026-08-23追加。5月分でMostFun/FumDiningというメモの旧手入力行と二重計上になっていたのを発覚・対応）。
  var cleanupNames = {};
  allStoreRows.forEach(function (s) {
    if (storeNames.indexOf(s.name) < 0) return;
    cleanupNames[s.name] = true;
    (s.aliases || []).forEach(function (a) { if (a.kind === 'name') cleanupNames[a.alias] = true; });
  });

  var results = [], errors = [];
  var byStore = {};
  stores.forEach(function (s) {
    var store = s.name;
    try {
      // 2026-09-19修正: この関数を含む精算ダッシュボードへの4箇所のUrlFetchApp.fetch呼び出しは
      // 全てcontentType:'application/json'で送っていたが、じんべぇ川崎・黒霧屋新横浜宛の呼び出しで
      // 断続的に「このエンドポイントはJSON APIです」（doGetのフォールバック文言）が返る不具合が
      // 発生していた（週次連携ジョブの実行ログで確認・ユーザー報告「運営委託費が反映されない」の
      // 一因）。GASのexec URLは内部でリダイレクトを挟むことがあり、application/json指定だと
      // その際にPOSTがGETへ化ける事例が他所（tori-dashboard app.js・ns-portal pl-fee-reflect）でも
      // 確認済み。既にtext/plain;charset=utf-8への統一でこの問題を回避している他の呼び出しに合わせ、
      // 精算ダッシュボード宛の4箇所（sd_apiTransferEx/sd_apiCategorizedLines/sd_apiMarkPlSynced/
      // sd_apiAddExternalLine）も同じcontentTypeへ統一した（doPostはe.postData.contentsを
      // そのままJSON.parseするだけなのでcontentType自体の変更による解析への影響は無い）。
      var res = UrlFetchApp.fetch(seisanUrl, {
        method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
        payload: JSON.stringify({ fn: 'sd_apiTransferEx', args: [plSyncToken, s.seisanName, ym] })
      });
      var j = JSON.parse(res.getContentText());
      if (!j.ok) { errors.push(store + ': ' + (j.error || 'unknown')); return; }
      var r = j.result;
      // paid===false: 精算はあるが未振込（未確定）。確定額ではないのでPLに反映しない
      // （2026-08-24追加。振込前の金額を毎回反映すると、修正が入るたびPLの数字がブレるため）。
      if (!r || !r.found || !r.hasSales || r.paid === false) {
        var extra = (r && r.masterNames) ? '／精算システム側の店舗名一覧: ' + r.masterNames.join('、') : '';
        results.push(store + '（精算システム側の名前: ' + s.seisanName + '）: データ無し（スキップ）／理由: ' + (r && r.reason || '不明') + extra);
        return;
      }
      byStore[store] = Math.round(r.transferEx);
      results.push(store + ': ¥' + Math.round(r.transferEx).toLocaleString('ja-JP'));
    } catch (e) {
      errors.push(store + ': ' + String(e && e.message || e));
    }
  });

  // DB_PLへ反映: 対象月×対象店舗×このメモの既存行を削除し、取得できた分だけ入れ直す
  // ※G列（補助科目）を含めて読み書きすること。6列だけ読み書きすると、他の行のG列の値が
  // 元の行位置に取り残されたまま行の中身（A〜F）だけ入れ替わり、値がズレる（2026-08-23判明・対策済み）。
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!sh) return { ok: false, error: 'DB_PLシートがありません' };
  var lastRow = sh.getLastRow();
  var lastColSeisan = Math.max(sh.getLastColumn(), 7);
  var ymSlash = ym.slice(0, 4) + '/' + ym.slice(5, 7);
  var keep = [];
  if (lastRow >= 2) {
    sh.getRange(2, 1, lastRow - 1, lastColSeisan).getValues().forEach(function (r) {
      if (r[0] === '' && r[1] === '' && r[2] === '') return;
      var sameMonth = bqPlYm_(r[0]) === ymSlash;
      // 2026-08-31修正（ユーザー報告「運営委託費が2倍になっている」で発覚）: 以前はstoreNames
      // （今回のstores.nameそのもの）としか一致判定しておらず、店舗名の表記が過去に変わった
      // （エイリアス統合等）場合、旧い表記で書き込まれた自動計上行がstoreNamesに含まれず
      // 一致せず、削除されずに残り続けていた（じんべぇ川崎／じんべえ川崎店 のように新旧の表記で
      // 同額が二重に計上される不具合）。isOldManualと同じcleanupNames（正準名＋全別名）で
      // 判定するよう修正し、どの表記で書かれていても確実に一掃されるようにする。
      var isMyAuto = String(r[5]) === PL_SEISAN_MEMO && cleanupNames[String(r[1]).trim()];
      // 自動化前の手入力「運営委託費」行（表記ゆれの店舗名・別メモ）も対象店舗なら一緒に差し替える
      // （メモが自分のものでなくても、勘定科目が運営委託費で対象店舗なら旧手入力とみなす）
      var isOldManual = String(r[2]).trim() === '運営委託費' && String(r[5]) !== PL_SEISAN_MEMO && cleanupNames[String(r[1]).trim()];
      if (sameMonth && (isMyAuto || isOldManual)) return; // 差し替え対象は捨てる（今回取れなかった店舗の古い行も一掃）
      keep.push(r);
    });
  }
  var y = Number(ym.slice(0, 4)), mo = Number(ym.slice(5, 7));
  Object.keys(byStore).forEach(function (store) {
    keep.push([new Date(y, mo - 1, 1), store, '運営委託費', 'O', byStore[store], PL_SEISAN_MEMO, '']);
  });
  if (lastRow >= 2) sh.getRange(2, 1, lastRow - 1, lastColSeisan).clearContent();
  if (keep.length) { sh.getRange(2, 1, keep.length, 7).setValues(keep); sh.getRange(2, 1, keep.length, 1).setNumberFormat('yyyy/m/d'); }

  // ② PL管理システム ✍販管費入力：DB_PLと同じキー（年月×対象店舗×運営委託費）で差し替える。
  // 今まではDB_PL・BigQueryだけ更新しており、PL管理システム側の「月次PL」画面には一切
  // 反映されていなかった（ダッシュボードとPL管理システムで運営委託費の数字が食い違う不具合。
  // 2026-08-24発覚・対応。他の自動連携＝savePlEntries/savePlBulk/mfConfirmImportは元から
  // 両方へ書いていたが、このsyncSeisanFeeToPlだけDB_PL側の反映のみで抜けていた）。
  var plsysSeisan = '';
  try {
    var pshS = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (pshS) {
      var lastRS = pshS.getLastRow(), nRS = Math.max(lastRS - 2, 0);
      var AS = nRS > 0 ? pshS.getRange(3, 1, nRS, 3).getValues() : [];
      var ES = nRS > 0 ? pshS.getRange(3, 5, nRS, 2).getValues() : [];
      var GS = nRS > 0 ? pshS.getRange(3, 7, nRS, 1).getValues() : [];
      var keepPS = [];
      for (var iS = 0; iS < nRS; iS++) {
        if (String(AS[iS][0]) === '' && String(AS[iS][2]) === '') continue;
        var sameMonthS = bqPlYm_(AS[iS][0]) === ymSlash;
        var isMyAutoS = String(ES[iS][1]) === PL_SEISAN_MEMO && cleanupNames[String(AS[iS][1]).trim()]; // 2026-08-31修正（上のDB_PL側と同じ理由。storeNames単独一致だと旧表記の行が一掃されない）
        var isOldManualS = String(AS[iS][2]).trim() === '運営委託費' && String(ES[iS][1]) !== PL_SEISAN_MEMO && cleanupNames[String(AS[iS][1]).trim()];
        if (sameMonthS && (isMyAutoS || isOldManualS)) continue;
        keepPS.push([AS[iS][0], AS[iS][1], AS[iS][2], ES[iS][0], ES[iS][1], GS[iS][0]]);
      }
      Object.keys(byStore).forEach(function (store) {
        keepPS.push([ymSlash, store, '運営委託費', byStore[store], PL_SEISAN_MEMO, '']);
      });
      if (nRS > 0) { pshS.getRange(3, 1, nRS, 3).clearContent(); pshS.getRange(3, 5, nRS, 2).clearContent(); pshS.getRange(3, 7, nRS, 1).clearContent(); }
      if (keepPS.length) {
        pshS.getRange(3, 1, keepPS.length, 3).setValues(keepPS.map(function (r) { return [r[0], r[1], r[2]]; }));
        pshS.getRange(3, 5, keepPS.length, 2).setValues(keepPS.map(function (r) { return [r[3], r[4]]; }));
        pshS.getRange(3, 7, keepPS.length, 1).setValues(keepPS.map(function (r) { return [r[5]]; }));
      }
      plsysSeisan = 'PL管理システムにも反映しました';
    } else plsysSeisan = 'PL管理システムに「' + PL_INPUT_SHEET + '」シートが見つかりません（DB_PLのみ反映）';
  } catch (eS) { plsysSeisan = 'PL管理システムへの反映に失敗（DB_PLのみ反映）: ' + String(eS && eS.message || eS); }

  // DB_PL（シート）を更新しただけではPLタブのBigQueryモードに反映されない
  // （bqSyncPLで別途ミラーする設計のため）。書き忘れると「反映されない」に見えるので、
  // ここで自動的にBQミラーも同期する（2026-08-23発覚・修正）。
  var bqSync = bqSyncPL({ token: tk });

  return { ok: true, ym: ym, synced: Object.keys(byStore).length, detail: results, errors: errors, plsys: plsysSeisan, bqSync: bqSync };
}

// ================== A-9: 精算書の勘定科目・補助科目→PL自動連携（2026-08-31追加） ==================
// ns-portal/docs/設計書_広告費自動連携と精算書PL科目連携_2026-08-31.md §2・§4。
// 精算ダッシュボード側（SeisanDashboard.gs）で明細に勘定科目・補助科目を付けられるようになった
// （A-9・sd_apiCategorizedLines）。ここではその明細を店舗×年月×勘定科目×補助科目でDB_PLへ
// 「自動｜精算書」として計上する。既存のsyncSeisanFeeToPl（運営委託費）とは別メモで完全に独立
// （SeisanDashboard側が「対象外」「運営委託費」を除外して送ってくるため、こちらは受け取った行を
// そのまま計上するだけで二重計上にはならない）。
var PL_SEISAN_CAT_MEMO = '自動｜精算書';
// 勘定科目名→区分(S/F/L/A/R/O/X)。tori-dashboard/app.jsのPL_ITEM_CATと同じ24科目
// （SeisanDashboard.gsのSD_ACCOUNT_LISTとも同じ名前で揃えてある）。
// フロントJS(app.js)からは直接参照できない別ファイルのため、区分判定にだけ使う最小限を複製している。
// この一覧を変更した場合はapp.jsのPL_ITEM_CAT・SeisanDashboard.gsのSD_ACCOUNT_LISTも合わせて直すこと
// （変更頻度が低い固定リストのため、3箇所を自動同期する仕組みまでは作らない＝過剰実装を避ける）。
var PL_SEISAN_ACCOUNT_CAT_ = {
  '役員報酬': 'L', '法定福利費': 'L', '通勤手当': 'L', '旅費交通費': 'L', '賞与積立': 'L', '退職金等': 'L',
  '家賃': 'R', 'リース料': 'R', '家賃更新按分': 'R', '広告宣伝費': 'A', '販売促進費': 'A',
  '水道光熱費': 'O', '通信費': 'O', '消耗品・備品費': 'O', '修繕費': 'O', '衛生管理費': 'O', 'カード手数料': 'O',
  '支払手数料': 'O', '支払報酬料': 'O', '採用教育費': 'O', '接待交際費': 'O', '会議費': 'O', '慶弔見舞費': 'O',
  '保険料': 'O', '租税公課': 'O', '減価償却費': 'O', '福利厚生費': 'O', '諸会費': 'O', '雑費': 'O', '本部経費（按分）': 'O',
  'その他売上': 'S', '銀行返済': 'X', '仕入（食材・飲料）': 'F', '運営委託費': 'O'
};
function plSeisanGuessCat_(name) {
  if (PL_SEISAN_ACCOUNT_CAT_[name]) return PL_SEISAN_ACCOUNT_CAT_[name];
  if (/給料|雑給|人件費|法定福利|通勤/.test(name)) return 'L';
  if (/広告|販促/.test(name)) return 'A';
  if (/家賃|賃料/.test(name)) return 'R';
  if (/仕入/.test(name)) return 'F';
  if (/売上/.test(name)) return 'S';
  return 'O';
}
// ym単月、またはymFrom〜ymTo（さかのぼり一括同期用）のどちらかを指定する。
function syncSeisanCategoriesToPl(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var seisanUrl = PropertiesService.getScriptProperties().getProperty('SEISAN_WEBAPP_URL');
  var plSyncToken = PropertiesService.getScriptProperties().getProperty('PL_SYNC_TOKEN');
  if (!seisanUrl || !plSyncToken) return { ok: false, error: 'SEISAN_WEBAPP_URL または PL_SYNC_TOKEN が未設定です（スクリプトプロパティ）' };

  var months = [];
  var ymFrom = String((p || {}).ymFrom || '').trim(), ymTo = String((p || {}).ymTo || '').trim();
  if (ymFrom && ymTo) {
    if (!/^\d{4}-\d{2}$/.test(ymFrom) || !/^\d{4}-\d{2}$/.test(ymTo)) return { ok: false, error: '対象期間が不正です' };
    var y1 = +ymFrom.slice(0, 4), m1 = +ymFrom.slice(5, 7), y2 = +ymTo.slice(0, 4), m2 = +ymTo.slice(5, 7);
    var n = (y2 - y1) * 12 + (m2 - m1) + 1;
    if (n < 1) return { ok: false, error: '終了月が開始月より前です' };
    if (n > 36) return { ok: false, error: 'さかのぼりは36ヶ月までです（分割して実行してください）' };
    for (var i = 0; i < n; i++) { var yy = y1 + Math.floor((m1 - 1 + i) / 12), mm = (m1 - 1 + i) % 12 + 1; months.push(yy + '-' + ('0' + mm).slice(-2)); }
  } else {
    var ym = String((p || {}).ym || '').trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) {
      var d0 = new Date(); d0.setMonth(d0.getMonth() - 1);
      ym = Utilities.formatDate(d0, 'Asia/Tokyo', 'yyyy-MM');
    }
    months = [ym];
  }

  var storeRes = UrlFetchApp.fetch(
    'https://uuvsxzhpxtghojoubjcc.supabase.co/rest/v1/store_directory_v?select=name,seisan_target,seisan_pl_categories_target,seisan_store_name,aliases',
    { headers: { apikey: STORE_DIRECTORY_ANON_KEY_, Authorization: 'Bearer ' + STORE_DIRECTORY_ANON_KEY_ }, muteHttpExceptions: true }
  );
  if (storeRes.getResponseCode() !== 200) return { ok: false, error: '店舗一覧の取得に失敗しました' };
  var allStoreRows = JSON.parse(storeRes.getContentText());
  // 2026-09-05変更: この関数（勘定科目ベースの経費PL連携）だけはseisan_targetではなく
  // seisan_pl_categories_targetで対象店舗を判定する（syncSeisanFeeToPl＝運営委託費の自動連携とは
  // 独立にON/OFFできるようにするため。設計書_業務委託精算書自動連携_2026-09-04.md参照。
  // 既存店舗はマイグレーションでseisan_targetの値をそのまま引き継いでいるため挙動は変わらない。
  // 黒霧屋 新横浜のみ「運営委託費は対象外・個別経費のPL反映は対象」という設定になっている）。
  var stores = allStoreRows.filter(function (s) { return s.seisan_pl_categories_target; })
    .map(function (s) { return { name: s.name, seisanName: s.seisan_store_name || s.name }; });
  if (!stores.length) return { ok: true, months: months, synced: 0, note: '精算対象の店舗がありません' };
  var storeNames = stores.map(function (s) { return s.name; });
  // syncSeisanFeeToPlの2026-08-31修正と同じ理由: 店舗名の表記が過去に変わった場合でも
  // 自分が書いた行を確実に一掃できるよう、正準名＋全別名（kind='name'）のセットで判定する
  // （storeNames単独一致だと、旧い表記で書かれた行が削除されず二重計上になる）。
  var cleanupNames = {};
  allStoreRows.forEach(function (s) {
    if (storeNames.indexOf(s.name) < 0) return;
    cleanupNames[s.name] = true;
    (s.aliases || []).forEach(function (a) { if (a.kind === 'name') cleanupNames[a.alias] = true; });
  });

  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!sh) return { ok: false, error: 'DB_PLシートがありません' };
  var pshS = null;
  try { pshS = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET); } catch (eOpen) {}

  var monthResults = [], errors = [], subPairs = [];
  months.forEach(function (ym) {
    var ymSlash = ym.slice(0, 4) + '/' + ym.slice(5, 7);
    var y = Number(ym.slice(0, 4)), mo = Number(ym.slice(5, 7));
    var newRows = []; // [store, account, sub, amountEx]
    // 2026-09-05追加（設計書_業務委託精算書自動連携_2026-09-04.md 9-1・9-3章）: 店舗×月ごとの同期
    // 試行結果を精算書側へ書き戻すための記録。実際に振込確定済みで同期を試みた店舗だけを対象にする
    // （未確定の店舗は精算書側が自分のロック状態から「振込確定待ち」と判定できるため報告不要）。
    var syncReport = {}; // seisanName -> {ok, error}
    stores.forEach(function (s) {
      try {
        var res = UrlFetchApp.fetch(seisanUrl, {
          method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
          payload: JSON.stringify({ fn: 'sd_apiCategorizedLines', args: [plSyncToken, s.seisanName, ym] })
        });
        var j = JSON.parse(res.getContentText());
        if (!j.ok) { errors.push(ym + ' ' + s.name + ': ' + (j.error || 'unknown')); syncReport[s.seisanName] = { ok: false, error: j.error || 'unknown' }; return; }
        var r = j.result;
        if (!r || !r.found || !r.hasSales || r.paid === false || !r.lines) return; // 未確定・データ無しはスキップ（syncSeisanFeeToPlと同じ方針）
        syncReport[s.seisanName] = { ok: true }; // ここまで来れば取得は成功（対象科目0件でも成功扱い）
        r.lines.forEach(function (line) {
          newRows.push([s.name, line.account, line.subAccount || '', line.amountEx]);
          subPairs.push([line.account, line.subAccount || '']);
        });
      } catch (e) { errors.push(ym + ' ' + s.name + ': ' + String(e && e.message || e)); syncReport[s.seisanName] = { ok: false, error: String(e && e.message || e) }; }
    });

    try {
      // DB_PL: この月×対象店舗×自分のメモの行を差し替え
      var lastRow = sh.getLastRow();
      var lastCol = Math.max(sh.getLastColumn(), 7);
      var keep = [];
      if (lastRow >= 2) {
        sh.getRange(2, 1, lastRow - 1, lastCol).getValues().forEach(function (r2) {
          if (r2[0] === '' && r2[1] === '' && r2[2] === '') return;
          var sameMonth = bqPlYm_(r2[0]) === ymSlash;
          var isMine = String(r2[5]) === PL_SEISAN_CAT_MEMO && cleanupNames[String(r2[1]).trim()];
          if (sameMonth && isMine) return;
          keep.push(r2);
        });
        newRows.forEach(function (nr) { keep.push([new Date(y, mo - 1, 1), nr[0], nr[1], plSeisanGuessCat_(nr[1]), nr[3], PL_SEISAN_CAT_MEMO, nr[2]]); });
        sh.getRange(2, 1, lastRow - 1, lastCol).clearContent();
        if (keep.length) { sh.getRange(2, 1, keep.length, 7).setValues(keep); sh.getRange(2, 1, keep.length, 1).setNumberFormat('yyyy/m/d'); }
      } else if (newRows.length) {
        var out = newRows.map(function (nr) { return [new Date(y, mo - 1, 1), nr[0], nr[1], plSeisanGuessCat_(nr[1]), nr[3], PL_SEISAN_CAT_MEMO, nr[2]]; });
        sh.getRange(2, 1, out.length, 7).setValues(out); sh.getRange(2, 1, out.length, 1).setNumberFormat('yyyy/m/d');
      }

      // PL管理システム ✍販管費入力にも同じキーで反映（syncSeisanFeeToPlと同じ二重反映パターン）
      if (pshS) {
        try {
          var lastRS = pshS.getLastRow(), nRS = Math.max(lastRS - 2, 0);
          var AS = nRS > 0 ? pshS.getRange(3, 1, nRS, 3).getValues() : [];
          var ES = nRS > 0 ? pshS.getRange(3, 5, nRS, 2).getValues() : [];
          var GS = nRS > 0 ? pshS.getRange(3, 7, nRS, 1).getValues() : [];
          var keepPS = [];
          for (var iS = 0; iS < nRS; iS++) {
            if (String(AS[iS][0]) === '' && String(AS[iS][2]) === '') continue;
            var sameMonthS = bqPlYm_(AS[iS][0]) === ymSlash;
            var isMineS = String(ES[iS][1]) === PL_SEISAN_CAT_MEMO && cleanupNames[String(AS[iS][1]).trim()];
            if (sameMonthS && isMineS) continue;
            keepPS.push([AS[iS][0], AS[iS][1], AS[iS][2], ES[iS][0], ES[iS][1], GS[iS][0]]);
          }
          newRows.forEach(function (nr) { keepPS.push([ymSlash, nr[0], nr[1], nr[3], PL_SEISAN_CAT_MEMO, nr[2]]); });
          if (nRS > 0) { pshS.getRange(3, 1, nRS, 3).clearContent(); pshS.getRange(3, 5, nRS, 2).clearContent(); pshS.getRange(3, 7, nRS, 1).clearContent(); }
          if (keepPS.length) {
            pshS.getRange(3, 1, keepPS.length, 3).setValues(keepPS.map(function (r3) { return [r3[0], r3[1], r3[2]]; }));
            pshS.getRange(3, 5, keepPS.length, 2).setValues(keepPS.map(function (r3) { return [r3[3], r3[4]]; }));
            pshS.getRange(3, 7, keepPS.length, 1).setValues(keepPS.map(function (r3) { return [r3[5]]; }));
          }
        } catch (eS) { errors.push(ym + ' PL管理システム反映エラー: ' + String(eS && eS.message || eS)); }
      }
    } catch (eWrite) {
      // DB_PLへの書き込み自体が失敗した場合、この月に取得成功していた店舗も含めて「同期失敗」として
      // 報告する（取得は成功したがシートに反映できていない、という誤った「成功」報告を防ぐため）。
      errors.push(ym + ' DB_PL書き込みエラー: ' + String(eWrite && eWrite.message || eWrite));
      Object.keys(syncReport).forEach(function (k) { if (syncReport[k].ok) syncReport[k] = { ok: false, error: 'DB_PL書き込みエラー: ' + String(eWrite && eWrite.message || eWrite) }; });
    }

    // 精算書側（seisan-dashboard）へ店舗×月の同期試行結果を書き戻す（設計書9-2の6状態モデル用）。
    // 既存のsyncSeisanCategoriesToPl自体のトリガー・頻度は一切変更していない。
    if (seisanUrl && plSyncToken) {
      var syncedAtIso = new Date().toISOString();
      Object.keys(syncReport).forEach(function (seisanName) {
        try {
          UrlFetchApp.fetch(seisanUrl, {
            method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
            payload: JSON.stringify({
              fn: 'sd_apiMarkPlSynced',
              args: [plSyncToken, seisanName, ym, { ok: syncReport[seisanName].ok, error: syncReport[seisanName].error || '', syncedAt: syncedAtIso }]
            })
          });
        } catch (eMark) { errors.push(ym + ' ' + seisanName + ': 同期状態の書き戻しに失敗: ' + String(eMark && eMark.message || eMark)); }
      });
    }
    monthResults.push(ym + ': ' + newRows.length + '件');
  });

  if (subPairs.length) ensureSubItemMaster_(subPairs); // 新しい補助科目をDB_補助科目マスタへ学習させる
  var bqSync = bqSyncPL({ token: tk });
  return { ok: true, months: months, detail: monthResults, errors: errors, plsysUpdated: !!pshS, bqSync: bqSync };
}

// ================== 銀行借入 利息・元金のPL自動連携（2026-08-26追加・A-5） ==================
// ns-portal/docs/実装指示書_ラウンド3_2026-08-26.md A-5（ユーザー確定版）:
// ①支払利息＝DB_PLへ「自動｜支払利息」（O区分）として店舗按分どおりに費用計上
// ②返済元金＝DB_PLには入れず（勘定科目区分Xは「PL外（財務CF）」の意味で既に予約済み。
//   フロント側のplCatOf()/plAgg()はF/L/A/R以外を一律Oへ丸めてしまうため、Xのつもりで
//   書いてもO区分の費用として販管費計・営業利益に混ざってしまう＝書いてはいけない）、
//   専用シートDB_借入返済元金に集計して置くだけにする。PLタブの「簡易キャッシュフロー」
//   セクションが営業利益からこの元金を差し引いて表示する（app.js側）。
// データ源: ns-info-system（F-8）の返済データ共有ビューAPI（トークン認証・GET）。
var LOAN_INTEREST_MEMO = '自動｜支払利息';
function syncBankLoanToPl(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  return syncBankLoanToPl_(tk);
}
function syncBankLoanToPl_(tk) {
  var feedToken = PropertiesService.getScriptProperties().getProperty('LOAN_REPAYMENT_FEED_TOKEN');
  if (!feedToken) return { ok: false, error: 'LOAN_REPAYMENT_FEED_TOKEN が未設定です（スクリプトプロパティ。ns-info-systemの返済データAPI用トークン）' };

  var feedRes = UrlFetchApp.fetch('https://ns-info-system.vercel.app/api/loan-repayment-feed', {
    headers: { Authorization: 'Bearer ' + feedToken }, muteHttpExceptions: true
  });
  if (feedRes.getResponseCode() !== 200) return { ok: false, error: '返済データ取得に失敗しました（HTTP ' + feedRes.getResponseCode() + '）' };
  var feed = JSON.parse(feedRes.getContentText());
  var feedRows = feed.rows || [];

  // 店舗名解決: F-8のstoreName（ns-info-system info.stores由来）→ このダッシュボードの内部店舗名。
  // 2システム間の店舗マスタが完全には一致していない既知の問題があるため（2026-08-26調査レポート参照）、
  // 完全一致→store_directory_vの別名(kind='name')→どちらも不一致なら「全社共通」（空欄）に
  // フォールバックする（黙って捨てない・数値自体は必ずどこかの行に残す設計）。
  var nameSet = {}, aliasMap = {};
  try {
    var storeRes = UrlFetchApp.fetch(STORE_DIRECTORY_URL_, {
      headers: { apikey: STORE_DIRECTORY_ANON_KEY_, Authorization: 'Bearer ' + STORE_DIRECTORY_ANON_KEY_ }, muteHttpExceptions: true
    });
    if (storeRes.getResponseCode() === 200) {
      JSON.parse(storeRes.getContentText()).forEach(function (s) {
        nameSet[s.name] = true;
        (s.aliases || []).forEach(function (a) { if (a.kind === 'name') aliasMap[a.alias] = s.name; });
      });
    }
  } catch (eDir) { /* 店舗マスタ取得失敗時は全件「全社共通」寄りになるが致命的ではないので続行 */ }
  function resolveLoanStore_(name) {
    if (!name) return '';
    if (nameSet[name]) return name;
    if (aliasMap[name]) return aliasMap[name];
    return ''; // 不一致は全社共通行として扱う（数値を捨てない）
  }

  // 年月×店舗で集計（利息・元金は別々の行き先に反映するので個別に合計する）
  var interestByYmStore = {}, principalRows = [];
  feedRows.forEach(function (r) {
    var ym = String(r.yearMonth || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    var store = resolveLoanStore_(r.storeName);
    var interest = Math.round(Number(r.interestAmount || 0));
    var principal = Math.round(Number(r.principalAmount || 0));
    if (interest) {
      // キーはymOf_()と同じ'yyyy/MM'（スラッシュ）形式にする。ym('yyyy-MM')のままだと
      // 下の「対象月×メモの行だけ差し替え」判定（ymOf_(r[0])で作るmonths）と形式が食い違い、
      // 既存の自動計上行が二度と「今回の対象月」と認識されず、実行のたびに重複が積み上がる
      // （syncSpotLaborToPl_のtotalsキーがyyyy/MM形式なのはこのため。自己レビューで発見・修正）。
      var ik = ym.replace('-', '/') + '\t' + store;
      interestByYmStore[ik] = (interestByYmStore[ik] || 0) + interest;
    }
    if (principal) {
      principalRows.push([ym, store, String(r.corporationName || ''), principal, '']);
    }
  });

  // ① 支払利息 → DB_PL（自動｜支払利息, O区分）。syncSpotLaborToPl_と同じ「対象月×このメモの行だけ差し替え」方式。
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!dp) return { ok: false, error: 'DB_PLシートがありません' };
  var dlast = dp.getLastRow();
  var dlastCol = Math.max(dp.getLastColumn(), 7);
  var allRows = dlast >= 2 ? dp.getRange(2, 1, dlast - 1, dlastCol).getValues() : [];
  var months = {};
  Object.keys(interestByYmStore).forEach(function (k) { months[k.split('\t')[0]] = true; });
  allRows.forEach(function (r) { if (String(r[5]) === LOAN_INTEREST_MEMO) months[ymOf_(r[0])] = true; });
  var keep = [];
  allRows.forEach(function (r) {
    if (r[0] === '' && r[1] === '' && r[2] === '') return;
    var ym = ymOf_(r[0]);
    if (months[ym] && String(r[5]) === LOAN_INTEREST_MEMO) return;   // 差し替え対象は捨てる
    keep.push(r);
  });
  Object.keys(interestByYmStore).forEach(function (k) {
    var parts = k.split('\t'), ym = parts[0], store = parts[1];
    var y = +ym.slice(0, 4), mo = +ym.slice(5, 7);
    keep.push([new Date(y, mo - 1, 1), store, '支払利息', 'O', interestByYmStore[k], LOAN_INTEREST_MEMO, '']);
  });
  if (dlast >= 2) dp.getRange(2, 1, dlast - 1, dlastCol).clearContent();
  if (keep.length) { dp.getRange(2, 1, keep.length, 7).setValues(keep); dp.getRange(2, 1, keep.length, 1).setNumberFormat('yyyy/m/d'); }

  // ② PL管理システム ✍販管費入力：DB_PLと同じキー（年月×店舗×支払利息）で差し替える
  // （syncSeisanFeeToPl/syncSpotLaborToPl_と同じ理由。ここを忘れるとダッシュボードとPL管理システムの数字が食い違う）。
  var plsysLoan = '';
  try {
    var pshL = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (pshL) {
      var lastRL = pshL.getLastRow(), nRL = Math.max(lastRL - 2, 0);
      var AL = nRL > 0 ? pshL.getRange(3, 1, nRL, 3).getValues() : [];
      var EL = nRL > 0 ? pshL.getRange(3, 5, nRL, 2).getValues() : [];
      var GL = nRL > 0 ? pshL.getRange(3, 7, nRL, 1).getValues() : [];
      var monthsL = {};
      Object.keys(interestByYmStore).forEach(function (k) { monthsL[k.split('\t')[0]] = true; });
      for (var iL0 = 0; iL0 < nRL; iL0++) { if (String(EL[iL0][1]) === LOAN_INTEREST_MEMO) monthsL[bqPlYm_(AL[iL0][0])] = true; }
      var keepPL = [];
      for (var iL = 0; iL < nRL; iL++) {
        if (String(AL[iL][0]) === '' && String(AL[iL][2]) === '') continue;
        if (monthsL[bqPlYm_(AL[iL][0])] && String(EL[iL][1]) === LOAN_INTEREST_MEMO) continue;   // 差し替え対象は捨てる
        keepPL.push([AL[iL][0], AL[iL][1], AL[iL][2], EL[iL][0], EL[iL][1], GL[iL][0]]);
      }
      Object.keys(interestByYmStore).forEach(function (k) {
        var partsL = k.split('\t'), ymL = partsL[0], storeL = partsL[1];
        keepPL.push([ymL, storeL, '支払利息', interestByYmStore[k], LOAN_INTEREST_MEMO, '']);
      });
      if (nRL > 0) { pshL.getRange(3, 1, nRL, 3).clearContent(); pshL.getRange(3, 5, nRL, 2).clearContent(); pshL.getRange(3, 7, nRL, 1).clearContent(); }
      if (keepPL.length) {
        pshL.getRange(3, 1, keepPL.length, 3).setValues(keepPL.map(function (r) { return [r[0], r[1], r[2]]; }));
        pshL.getRange(3, 5, keepPL.length, 2).setValues(keepPL.map(function (r) { return [r[3], r[4]]; }));
        pshL.getRange(3, 7, keepPL.length, 1).setValues(keepPL.map(function (r) { return [r[5]]; }));
      }
      plsysLoan = 'PL管理システムにも反映しました';
    } else plsysLoan = 'PL管理システムに「' + PL_INPUT_SHEET + '」シートが見つかりません（DB_PLのみ反映）';
  } catch (eL) { plsysLoan = 'PL管理システムへの反映に失敗（DB_PLのみ反映）: ' + String(eL && eL.message || eL); }

  // ③ 返済元金 → DB_借入返済元金（毎回全件差し替え。このシートは他の入力と混在しないため単純上書きでよい）
  var loanSh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_借入返済元金');
  if (!loanSh) {
    loanSh = SpreadsheetApp.getActiveSpreadsheet().insertSheet('DB_借入返済元金');
    loanSh.getRange(1, 1, 1, 5).setValues([['年月', '店舗', '法人', '元金額', 'メモ']]).setFontWeight('bold').setBackground('#efe9dd');
    loanSh.setFrozenRows(1);
  }
  var loanLast = loanSh.getLastRow();
  if (loanLast >= 2) loanSh.getRange(2, 1, loanLast - 1, 5).clearContent();
  if (principalRows.length) loanSh.getRange(2, 1, principalRows.length, 5).setValues(principalRows);

  // BQミラー（両方とも即時反映。翌朝の定期同期を待たせない）
  var bqSyncLoan = bqSyncPL({ token: tk });
  bqSyncLoanNow_();

  return {
    ok: true, generatedAt: feed.generatedAt, interestMonths: Object.keys(months).length,
    interestStores: Object.keys(interestByYmStore).length, principalRows: principalRows.length,
    plsys: plsysLoan, bqSync: bqSyncLoan
  };
}

// 簡易キャッシュフローの法人税率設定（既定34%・PL_TAX_RATEスクリプトプロパティ。2026-08-26追加・A-5）。
function plTaxRate_() {
  var v = Number(PropertiesService.getScriptProperties().getProperty('PL_TAX_RATE'));
  return (v > 0 && v < 1) ? v : 0.34;
}
function setPlTaxRate(p, session) {
  if (!(session.role === '社長' || session.role === '本部')) return { ok: false, error: '権限がありません' };
  var v = Number(p.rate);
  if (!(v >= 0 && v < 1)) return { ok: false, error: '税率は0〜1の範囲で指定してください（例: 0.34 = 34%）' };
  PropertiesService.getScriptProperties().setProperty('PL_TAX_RATE', String(v));
  return { ok: true, rate: v };
}

// 既存のingestDeposit()がそのまま解釈できる形（{sheets:{deposit:[[店舗名,日付,入金額,メモ],...]}}）で返す。
// 繰越（開始残高）計算のdepositCarry()はこのBQミラーを経由せず、常にローカルシートを直接読む
// （全期間の累計が必要なため。ここで切り替わるのは「今月の明細」を表示する部分だけ）。
function bqGetDeposit(p, session) {
  try {
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    var where = '';
    if (restricted) {
      var allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (allowNames.length) {
        where = "WHERE store_name IN ('" + allowNames.map(function (n) { return String(n).replace(/'/g, "''"); }).join("','") + "')";
      }
    }
    var ck = bqCacheKey_('deposit', [restricted && allowNames.length ? allowNames.slice().sort().join('.') : 'all']);
    var cached = bqCacheGet_(ck);
    if (cached) return cached;
    var sql = 'SELECT store_name, date, amount, memo FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_deposit` ' + where + ' ORDER BY date';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var out = [['店舗名', '日付', '入金額', 'メモ']];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      // DATE型は'YYYY-MM-DD'文字列で返るため、bqDailyStoreと同じくシート版と揃えて'YYYY/MM/DD'に変換
      out.push([r[0], String(r[1]).replace(/-/g, '/'), Number(r[2] || 0), r[3]]);
    }
    var res = { ok: true, sheets: { deposit: out } };
    bqCachePut_(ck, res);
    return res;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// 媒体別日次タブ用: 媒体別DBのBQミラー(stg_media)を読む。bqGetDepositと同じ方針。
// 2026-08-23追加: 媒体別日次シートが21,000件超まで育ち、ログイン直後・更新(⌘R)時の
// 生シート読込がGAS側でタイムアウトし「同期エラー」になる不具合（前日のLark配信と同根の
// 問題。あちらは自動配信のみ対応し、ダッシュボード本体のログイン処理は未対応だった）への対応。
function bqGetMedia(p, session) {
  try {
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    var where = '';
    if (restricted) {
      var allowNames = sessStores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (allowNames.length) {
        where = "WHERE store_name IN ('" + allowNames.map(function (n) { return String(n).replace(/'/g, "''"); }).join("','") + "')";
      }
    }
    // 全期間(2万件超)を毎回まるごと返すと、BQ結果をApps Script側で1行ずつ配列に組み立てる
    // 処理自体が重く、シート直読みとあまり変わらない速度になってしまっていた（実地報告で発覚・
    // 2026-08-23）。bqDailyStoreと同じくmonthsで絞る（クライアント側はmonthsWindow()=既定13ヶ月を渡す）。
    var months = Number(p.months) || 0;
    // 2026-08-26修正（担当D依頼）: 上のmonths絞り込みだけだと「媒体別 売上」パネルの前年比が
    // 常に「前年 ―」になっていた（stg_media自体は2023-11から3年弱のデータがあるのに、フロントが
    // 直近3ヶ月しか受け取らないため前年同期間が1件も無かった＝データ不足ではなくこの絞り込みが原因と
    // mediaDateRangeDiagで確定）。前年比を必要とするmediaTableRows()のために、直近months分に加えて
    // 「ちょうど1年前の同じ幅」の期間もOR条件で一緒に返す（p.alsoPriorYearが真の時のみ・
    // 呼び出し元がmonthsWindow()の全期間を要求する場合は不要なので明示オプトインにしてある）。
    if (months > 0) {
      var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - months);
      var cutoffStr = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd');
      var dateCond = "date >= DATE('" + cutoffStr + "')";
      if (p.alsoPriorYear) {
        var priorEnd = new Date(); priorEnd.setFullYear(priorEnd.getFullYear() - 1);
        var priorStart = new Date(priorEnd); priorStart.setMonth(priorStart.getMonth() - months);
        var priorEndStr = Utilities.formatDate(priorEnd, 'Asia/Tokyo', 'yyyy-MM-dd');
        var priorStartStr = Utilities.formatDate(priorStart, 'Asia/Tokyo', 'yyyy-MM-dd');
        dateCond = '(' + dateCond + " OR (date >= DATE('" + priorStartStr + "') AND date <= DATE('" + priorEndStr + "')))";
      }
      where += (where ? ' AND ' : 'WHERE ') + dateCond;
    }
    var ck = bqCacheKey_('media', [months, p.alsoPriorYear ? 1 : 0, restricted && allowNames.length ? allowNames.slice().sort().join('.') : 'all']);
    var cached = bqCacheGet_(ck);
    if (cached) return cached;
    var sql = 'SELECT store_name, date, media_name, guests, parties, net_sales FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_media` ' + where + ' ORDER BY date';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var out = [['店舗名', '営業日', '媒体名', '客数', '客組数', '純売上']];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      out.push([r[0], String(r[1]).replace(/-/g, '/'), r[2], Number(r[3] || 0), Number(r[4] || 0), Number(r[5] || 0)]);
    }
    var res = { ok: true, sheets: { media: out } };
    bqCachePut_(ck, res);
    return res;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ================== デリバリー売上（ロケットナウ等）を媒体別売上へ合流 ==================
// 2026-09-14 指示書_デリバリー売上取込_担当別_2026-09-11.md「担当Aへ」①②③対応。
// stg_delivery_order（担当D新設・BQ_LOAD_TOKEN認証のbqLoadDeliveryOrdersで投入済み）を店舗×日で
// 集計し、bqGetMediaと同じ「シート形式」（ingestMedia()がそのまま読める見出し）で返す。
// media_name列は固定で'ロケットナウ'（tpl_media_alias側にも自己参照で登録済み）。
// store_idはUUID（delivery_store_map経由で解決済み）のため、店舗マスタ(fetchStoreDirectory_)の
// id→name索引で当社の店舗名文字列へ変換してから返す（既存のstore_name文字列ベースの仕組みに
// 合流させるため）。未登録の店舗ID（店舗マスタに無いid）は誤爆より安全側でスキップする。
// ⚠️レジ二重計上について: 2026-09-11にユーザー確認済み「ロケットナウ注文はレジに打っていない」
// →単純合算でよい（設計書§7 Q2）。ただし実データでの新旧突合（レジ＋ロケットナウ＝実態と一致するか）は
// 未実施のため、実機確認まではこの内訳を参考値として扱うこと。
function bqGetDelivery(p, session) {
  try {
    var months = Number(p.months) || 0;
    var where = '';
    if (months > 0) {
      var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - months);
      var cutoffStr = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd');
      where = "WHERE T.txn_date >= DATE('" + cutoffStr + "')";
    }
    where += (where ? ' AND ' : 'WHERE ') + 'T.store_id IS NOT NULL';
    // 2026-10-13（ユーザー指示）: 月次精算（確定・is_settled=TRUE）を取り込んだ「店舗×月」は、その月の日次速報（is_settled=FALSE）を使わず
    // 確定の行だけで集計する（速報と確定の両方が入って二重計上になるのを防ぐ。確定が無い月は従来どおり速報を使う）。
    var tbl = '`' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_delivery_order`';
    where += ' AND (IFNULL(T.is_settled, FALSE) OR NOT EXISTS (SELECT 1 FROM ' + tbl + ' S2 WHERE IFNULL(S2.is_settled, FALSE) AND S2.store_id = T.store_id AND IFNULL(S2.channel, \'\') = IFNULL(T.channel, \'\') AND FORMAT_DATE(\'%Y-%m\', S2.txn_date) = FORMAT_DATE(\'%Y-%m\', T.txn_date)))';
    // 全店ぶんを1つのキャッシュ（店舗数が少なく軽いため）に持ち、店舗権限スコープの絞り込みは
    // 他のbqGet系と同じくキャッシュ取得後・応答直前に毎回適用する（bqGetMedia等と同じ安全側の設計）。
    var ck = bqCacheKey_('delivery', [months, 'settled-v2-channel']);
    var cached = bqCacheGet_(ck);
    if (!cached) {
      // 2026-12-19: 媒体（channel）別に集計する（Uber Eats追加。これまでは全部「ロケットナウ」にまとまっていた）。
      var sql = 'SELECT T.txn_date, T.store_id, IFNULL(T.channel, \'\') AS channel, COUNT(DISTINCT T.order_no) AS orders, SUM(T.sales) AS net_sales FROM ' + tbl + ' T ' +
        where + ' GROUP BY T.txn_date, T.store_id, channel ORDER BY T.txn_date';
      var rows = bqRows_(sql);
      if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
      var dir = fetchStoreDirectory_();
      var idToName = {};
      if (dir) for (var i = 0; i < dir.length; i++) idToName[dir[i].id] = dir[i].name;
      var out = [['店舗名', '営業日', '媒体名', '客数', '客組数', '純売上']];
      for (var r = 1; r < rows.length; r++) {
        var row = rows[r];
        var storeName = idToName[row[1]];
        if (!storeName) continue; // 店舗マスタに無いid（未登録の店舗）は誤爆より安全側でスキップ
        var orders = Number(row[3] || 0);
        var chName = { rocketnow: 'ロケットナウ', ubereats: 'Uber Eats' }[String(row[2] || '')] || (String(row[2] || '') || 'ロケットナウ');
        // 客数の概念が無いため、客単価等の既存計算式(net/guests)がそのまま意味を持つよう注文数を代用
        out.push([storeName, String(row[0]).replace(/-/g, '/'), chName, orders, orders, Number(row[4] || 0)]);
      }
      cached = { ok: true, sheets: { delivery: out } };
      bqCachePut_(ck, cached);
    }
    var sessStores = String(session && session.stores || '').trim();
    var restricted = sessStores && sessStores !== '全店';
    if (!restricted) return cached;
    var allowSet = {};
    sessStores.split(/[,、]/).forEach(function (s) { var t = s.trim(); if (t) allowSet[t] = true; });
    var rowsAll = (cached.sheets && cached.sheets.delivery) || [];
    var filtered = [rowsAll[0]];
    for (var j = 1; j < rowsAll.length; j++) { if (allowSet[rowsAll[j][0]]) filtered.push(rowsAll[j]); }
    return { ok: true, sheets: { delivery: filtered } };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// デリバリー分析タブ（2026-10-06追加）: stg_delivery_orderの注文明細を、時刻・注文内容つきで返す（読み取り専用）。
// bqGetDeliveryは店舗×日の集計だけで時間帯・商品が分からないため、別アクションとして追加した。
// 商品名の分解・時間帯集計・按分はクライアント(delivery-analysis.js)側で行う（注文数は日に数十件規模で軽い）。
// CANCELはマイナス行（売上がマイナス）で入っているため、そのまま返してクライアントで符号を扱う。
function bqGetDeliveryOrders(p, session) {
  try {
    var months = Number((p || {}).months) || 0;
    var where = 'WHERE T.store_id IS NOT NULL';
    if (months > 0) {
      var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - months);
      where += " AND T.txn_date >= DATE('" + Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd') + "')";
    }
    // 2026-10-13（ユーザー指示）: bqGetDeliveryと同じ。月次精算（確定・is_settled=TRUE）を取り込んだ「店舗×月」は、その月の日次速報を使わず確定の行だけ返す（二重計上防止）。
    var tbl = '`' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_delivery_order`';
    where += ' AND (IFNULL(T.is_settled, FALSE) OR NOT EXISTS (SELECT 1 FROM ' + tbl + ' S2 WHERE IFNULL(S2.is_settled, FALSE) AND S2.store_id = T.store_id AND IFNULL(S2.channel, \'\') = IFNULL(T.channel, \'\') AND FORMAT_DATE(\'%Y-%m\', S2.txn_date) = FORMAT_DATE(\'%Y-%m\', T.txn_date)))';
    var ck = bqCacheKey_('deliveryOrders', [months, 'settled-v3-channel']);
    var cached = bqCacheGet_(ck);
    if (!cached) {
      // 2026-10-13（ユーザー指示）: 確定行を使う月は、金額は確定のまま、注文の時刻だけ「同じ注文番号の日次速報」の取引日時を使う
      // （月次精算の取引日時は時刻が正しくなく、時間帯別が崩れるため）。同じ注文番号の速報が無い注文は、確定の時刻のまま。
      var sql = "SELECT FORMAT_DATETIME('%Y-%m-%d %H:%M:%S', COALESCE(D.txn_at, T.txn_at)) AS txn_at_str, T.store_id, T.txn_type, T.order_no, T.items_text, T.sales, T.channel FROM " +
        tbl + ' T LEFT JOIN (SELECT channel, order_no, MIN(txn_at) AS txn_at FROM ' + tbl + ' WHERE NOT IFNULL(is_settled, FALSE) GROUP BY channel, order_no) D ' +
        'ON IFNULL(T.is_settled, FALSE) AND D.channel = T.channel AND D.order_no = T.order_no ' + where + ' ORDER BY COALESCE(D.txn_at, T.txn_at)';
      var rows = bqRows_(sql);
      if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
      var dir = fetchStoreDirectory_();
      var idToName = {};
      if (dir) for (var i = 0; i < dir.length; i++) idToName[dir[i].id] = dir[i].name;
      var out = [['店舗名', '日時', '取引タイプ', '注文番号', '注文内容', '売上', '媒体']];
      for (var r = 1; r < rows.length; r++) {
        var row = rows[r];
        var storeName = idToName[row[1]];
        if (!storeName) continue; // 店舗マスタに無いidはスキップ（bqGetDeliveryと同じ安全側）
        out.push([storeName, String(row[0]), String(row[2]), String(row[3]), String(row[4] == null ? '' : row[4]), Number(row[5] || 0), String(row[6] == null ? '' : row[6])]);
      }
      cached = { ok: true, sheets: { deliveryOrders: out } };  // 7列目=媒体(channel)
      bqCachePut_(ck, cached);
    }
    var sessStores = String(session && session.stores || '').trim();
    if (!sessStores || sessStores === '全店') return cached;
    var allowSet = {};
    sessStores.split(/[,、]/).forEach(function (s) { var t = s.trim(); if (t) allowSet[t] = true; });
    var all = (cached.sheets && cached.sheets.deliveryOrders) || [];
    var filtered = [all[0]];
    for (var j = 1; j < all.length; j++) { if (allowSet[all[j][0]]) filtered.push(all[j]); }
    return { ok: true, sheets: { deliveryOrders: filtered } };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// 2026-09-15一時診断（読み取り専用・書き込み一切なし）: 「売上決済額－手数料≠入金予定額」の
// 差異調査用。stg_delivery_orderの店舗負担クーポン(coupon_store)・消費税(tax)・手数料割引
// (fee_discount)も含めた内訳をそのまま返すだけ（原因が分かり次第削除してよい）。
function diagDeliverySettlementBreakdown(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '権限がありません（社長・本部のみ）' };
  try {
    var sourceFile = String((p || {}).sourceFile || '').trim();
    var where = "WHERE is_settled = true AND source_file IS NOT NULL";
    if (sourceFile) where += " AND source_file = '" + sourceFile.replace(/'/g, "''") + "'";
    var sql = 'SELECT store_id, source_file, SUM(sales) AS sales, SUM(coupon_store) AS coupon_store, ' +
      'SUM(fee_total) AS fee_total, SUM(tax) AS tax, SUM(fee_discount) AS fee_discount, SUM(payout_expected) AS payout_expected, COUNT(*) AS n ' +
      'FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_delivery_order` ' + where + ' GROUP BY store_id, source_file';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var out = [];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      out.push({
        store_id: r[0], source_file: r[1], sales: Number(r[2] || 0), coupon_store: Number(r[3] || 0),
        fee_total: Number(r[4] || 0), tax: Number(r[5] || 0), fee_discount: Number(r[6] || 0),
        payout_expected: Number(r[7] || 0), rowCount: Number(r[8] || 0)
      });
    }
    return { ok: true, rows: out };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// 直近days日分の合計(純売上・仕入れ・人件費合計)をBQとシートで突合。差額が出たテーブル名をmismatchedに返す
// （通知メールはこの関数自体では送らない。呼び出し元＝ns-daily-importの日次タスクが
//  mismatchedを見てemailNotify()するのが役割分担。GASの権限を増やさないための設計）
function bqReconcileSales(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var days = Number((p || {}).days) || 35;
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('分析_日別店舗');
  if (!sh) return { ok: false, error: '分析_日別店舗が見つかりません' };
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return { ok: false, error: 'データがありません' };
  var values = sh.getRange(2, 1, lastRow - 1, 35).getValues();
  var cutoff = new Date(); cutoff.setDate(cutoff.getDate() - days);
  var cutoffStr = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy-MM-dd');
  var sheetSum = { net_sales: 0, cogs: 0, labor_cost_total: 0, count: 0 };
  for (var i = 0; i < values.length; i++) {
    var d = values[i][0];
    // 2026-08-22 修正: 時刻付きのDate同士で比較すると「今日の現在時刻」がズレを生み境界日が
    // 抜け落ちる(BQ側はDATE型の日付のみ比較のため)。日付文字列同士の比較に統一して一致させる。
    if (!(Object.prototype.toString.call(d) === '[object Date]')) continue;
    var dStr = Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM-dd');
    if (dStr < cutoffStr) continue;
    sheetSum.net_sales += Number(values[i][17]) || 0;        // 18列目: 純売上
    sheetSum.labor_cost_total += Number(values[i][25]) || 0; // 26列目: 人件費合計
    sheetSum.cogs += Number(values[i][26]) || 0;             // 27列目: 仕入れ
    sheetSum.count++;
  }
  var sql = 'SELECT SUM(net_sales) AS net_sales, SUM(cogs) AS cogs, SUM(labor_cost_total) AS labor_cost_total, COUNT(*) AS cnt ' +
    'FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.fact_daily_store` WHERE date >= DATE(\'' + cutoffStr + '\')';
  var bqRows = bqRows_(sql);
  if (!bqRows || bqRows.length < 2) return { ok: false, error: 'BQクエリ失敗（先にbqSyncSalesを実行済みか確認）' };
  var row = bqRows[1];
  var bq = { net_sales: Number(row[0] || 0), cogs: Number(row[1] || 0), labor_cost_total: Number(row[2] || 0), count: Number(row[3] || 0) };
  var diffs = {
    net_sales: Math.round(sheetSum.net_sales - bq.net_sales),
    cogs: Math.round(sheetSum.cogs - bq.cogs),
    labor_cost_total: Math.round(sheetSum.labor_cost_total - bq.labor_cost_total)
  };
  var threshold = 100; // 円。丸め誤差程度は許容
  var mismatched = [];
  for (var k in diffs) if (Math.abs(diffs[k]) >= threshold) mismatched.push(k);
  return { ok: true, days: days, sinceDate: cutoffStr, sheet: sheetSum, bq: bq, diffs: diffs, mismatched: mismatched };
}

// ================== 軽量レポート数値（Lark/Chatwork自動配信用・2026-08-23追加） ==================
// 背景: 媒体別日次シートが21,000件超まで育ち、ログイン→スプレッドシート全読みを待つ
// 従来方式（Puppeteerでダッシュボードを開いてスクリーンショット）がGAS側の読込待ちで
// 詰まり、自動配信全体が止まる問題が発生した（2026-08-22）。この方式はログイン・画面描画・
// スクリーンショットを一切使わず、必要な数字だけをBigQueryから直接返す。
// 専用トークン認証・ログイン不要（bqDailyStoreForSyncと同じ方針）。
// ランチ/ディナー内訳・Google口コミはBigQuery未対応のため省略（呼び出し側のbuildText()は
// これらが無くても正常に動く設計になっている）。
// 一時的な診断用（2026-08-23）: DB_PLの運営委託費(自動計上)行を年月×店舗ごとに件数と
// 合計を返す。二重計上が無いか確認するため。読み取り専用（BigQuery stg_plを見るだけ）。
// 2026-09-05一時追加（実機E2E不一致の調査用・読み取り専用・原因特定でき次第削除）:
// DB_PLシート（BigQueryミラーの元になっているスプレッドシート本体）の生データを、
// 店舗名・対象月で絞り込んでそのまま返す。
function dbPlDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var store = String((p || {}).store || '').trim();
  var ymSlash = String((p || {}).ymSlash || '').trim(); // 例: '2026/08'
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!sh) return { ok: false, error: 'DB_PLシートがありません' };
  var lastRow = sh.getLastRow(), lastCol = Math.max(sh.getLastColumn(), 7);
  var all = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];
  var rows = all.filter(function (r) {
    if (r[0] === '' && r[1] === '') return false;
    if (store && String(r[1]).trim() !== store) return false;
    if (ymSlash && bqPlYm_(r[0]) !== ymSlash) return false;
    return true;
  }).map(function (r) { return { 対象月: bqPlYm_(r[0]), 店舗: r[1], 勘定科目: r[2], 区分: r[3], 金額: r[4], メモ: r[5], 補助科目: r[6] }; });
  return { ok: true, totalRows: all.length, matched: rows.length, rows: rows };
}
function plSeisanDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var ym = String((p || {}).ym || '').trim();
  var where = "WHERE item = '運営委託費'" + (ym ? " AND year_month = '" + ym.replace(/'/g, "''") + "'" : '');
  var sql = 'SELECT year_month, store_name, amount, memo, COUNT(*) OVER (PARTITION BY year_month, store_name) as dup_count ' +
    'FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_pl` ' + where + ' ORDER BY year_month, store_name';
  var rows = bqRows_(sql);
  if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
  var out = [];
  for (var i = 1; i < rows.length; i++) out.push(rows[i]);
  return { ok: true, header: rows[0], rows: out };
}

// 一時的な診断用（2026-08-23）: DB_店舗ID対応（dinii明細の店舗名）とfact_daily_store.store_name
// （店舗別実績の店舗名）が一致しているか突合する。明細分析の店舗別・客数/組数の実績差し替えが
// 効かない店舗（表記ゆれで突合できていない店舗）を特定するため。読み取り専用。
// 診断用（2026-09-02追加）: 「DB_権限定義」シートの内容をそのまま返す（読み取り専用・専用トークン
// 認証）。ユーザー報告「予約タブがチーム長等で開くと経営ダッシュボードになる」の調査用。新しいタブを
// 追加したときにこのシートの更新が追いつかない、という同種の問題が今後も起こり得るため、一時使い捨て
// にせず常設の診断actionとして残す（storeNameAudit等と同じ方針）。
// 使い方: ?action=roleDefDiag&token=<BQ_LOAD_TOKEN>
function roleDefDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_権限定義');
  if (!sh) return { ok: true, exists: false, rows: [] };
  var last = sh.getLastRow();
  if (last < 2) return { ok: true, exists: true, rows: [] };
  var vals = sh.getRange(2, 1, last - 1, 4).getValues();
  var rows = vals.filter(function (r) { return String(r[0]).trim() || String(r[1]).trim(); })
    .map(function (r) { return { 区分: r[0], 名称: r[1], 表示するタブ: r[2], 使える機能: r[3] }; });
  return { ok: true, exists: true, rows: rows };
}
function storeMapDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var diniiNames = Object.values(bqStoreMap_());
  var real = bqRows_('SELECT DISTINCT store_name FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.fact_daily_store` ORDER BY store_name');
  var realNames = real ? real.slice(1).map(function (r) { return r[0]; }) : [];
  var unmatched = diniiNames.filter(function (n) { return realNames.indexOf(n) < 0; });
  return { ok: true, diniiNames: diniiNames, realNames: realNames, unmatched: unmatched };
}

// 診断用（2026-08-28追加）: 分析_日別店舗ほかBQミラー対象8テーブルのDISTINCT store_nameを、
// Supabase store_aliases（bqStoreNameIndex_・store_directory_vのaliases）と突き合わせ、
// どのエイリアスにも一致しない（＝表記ゆれ未登録の可能性がある）店舗名だけを一覧で返す。
// じんべぇ 川崎／じんべぇ 新横浜／エース 本厚木の3件がBQ側で売上シートの生表記のまま入っており
// Chatwork/Lark配信から見つからなくなっていた不具合（2026-08-28担当D実機調査）を踏まえ、
// 「取込むCSVによって今後も同種の表記ゆれが起こり得る」という指摘への恒常チェック手段として新設。
// 読み取り専用・専用トークン認証。使い方: ?action=storeNameAudit&token=<BQ_LOAD_TOKEN>
function storeNameAudit(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var idx = bqStoreNameIndex_();
  if (!idx) return { ok: false, error: '店舗マスタ（Supabase store_directory_v）の取得に失敗しました' };
  var tables = ['fact_daily_store', 'stg_payment', 'stg_media', 'stg_siire', 'stg_jinken', 'stg_deposit', 'stg_spot', 'stg_loan_principal'];
  var out = {};
  for (var i = 0; i < tables.length; i++) {
    var t = tables[i];
    try {
      var rows = bqRows_('SELECT DISTINCT store_name FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.' + t +
        '` WHERE store_name IS NOT NULL AND store_name != \'\' ORDER BY store_name');
      var names = rows ? rows.slice(1).map(function (r) { return r[0]; }) : [];
      var unmatched = names.filter(function (n) { return !idx[storeKey_(n)]; });
      if (unmatched.length) out[t] = unmatched;
    } catch (e) {
      out[t] = { error: String(e && e.message || e) };
    }
  }
  var clean = Object.keys(out).length === 0;
  return {
    ok: true, clean: clean, unmatched_by_table: out,
    note: clean ? '全テーブルで未登録の店舗名表記は見つかりませんでした'
      : '下記の店舗名はSupabase store_aliasesのどのエイリアスにも一致しません。新しい表記ゆれ・新規店舗・入力ミスのいずれかの可能性があるため確認してください（一致すればbqSyncSales側は自動で正規化されます。エイリアス登録はstore_aliasesテーブルへの追加のみで対応可能）'
  };
}

// 一時的な診断用（2026-08-23）: 「ダッシュボード全体が遅い」報告を受け、BQモード(useBqDaily)の各アクション
// 実体を計測し、ボトルネックが「BigQueryのクエリ実行そのもの」なのか別要因なのかを切り分ける。
// 読み取り専用・専用トークン認証。実データは返さず時間だけ返す（全店・直近13ヶ月＝クライアントの既定と同条件）。
function bqPerfDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var now = function () { return new Date().getTime(); };
  var sess = { stores: '全店' };
  var T = {}, t0 = now();
  var today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  var monthStart = today.slice(0, 8) + '01';
  var s;
  s = now(); try { var d1 = bqDetail({ from: monthStart, to: today, store: 'all' }, sess); T.bqDetail_明細分析 = { ms: now() - s, ok: !!(d1 && d1.ok), rows: d1 ? { hour: (d1.hour || []).length, item: (d1.item || []).length, store: (d1.store || []).length, hourItem: (d1.hourItem || []).length } : null }; } catch (e) { T.bqDetail_明細分析 = { ms: now() - s, error: String(e) }; }
  s = now(); try { var d2 = bqDailyStore({ months: 13 }, sess); T.bqDailyStore_推移分析 = { ms: now() - s, ok: !!(d2 && d2.ok), rows: d2 && d2.sheets ? d2.sheets.daily.length : null }; } catch (e) { T.bqDailyStore_推移分析 = { ms: now() - s, error: String(e) }; }
  s = now(); try { var d3 = bqGetPL({}, sess); T.bqGetPL_PLタブ = { ms: now() - s, ok: !!(d3 && d3.ok) }; } catch (e) { T.bqGetPL_PLタブ = { ms: now() - s, error: String(e) }; }
  s = now(); try { var d4 = bqGetDeposit({ months: 13 }, sess); T.bqGetDeposit_入金管理 = { ms: now() - s, ok: !!(d4 && d4.ok) }; } catch (e) { T.bqGetDeposit_入金管理 = { ms: now() - s, error: String(e) }; }
  s = now(); try { var d5 = bqGetMedia({ months: 3 }, sess); T.bqGetMedia_媒体別 = { ms: now() - s, ok: !!(d5 && d5.ok) }; } catch (e) { T.bqGetMedia_媒体別 = { ms: now() - s, error: String(e) }; }
  T.grandTotal_5アクション合計 = now() - t0;
  var freshness = null;
  s = now(); try { freshness = dataFreshness({}, sess); T.dataFreshness = { ms: now() - s, ok: !!(freshness && freshness.ok !== false) }; } catch (e) { T.dataFreshness = { ms: now() - s, error: String(e) }; }
  return { ok: true, timing_ms: T, freshness: freshness, note: 'いずれも全店・直近13ヶ月分でクライアントと同条件。キャッシュがあれば効いた状態での計測（実利用に近い）。' };
}

// 一時的な診断用（2026-08-23）: 「広告管理タブが「DB_広告シートを受信できていません」になる」報告を受け、
// 実際にgetData()（action:'data'）をログイン中のクライアントと同じexclude条件で叩いた時、
// レスポンスのsheetsに実際どのキーが含まれるか・各キー何行あるかをそのまま返す。読み取り専用。
// exclude省略可（省略時はBQモードのフェーズ1と同じ既定 = media,deposit,dinii,予約,daily,PL を除外）。
function dataKeysDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var exclude = String((p || {}).exclude || 'media,deposit,dinii,予約,daily,PL');
  var now = function () { return new Date().getTime(); };
  var s = now();
  try {
    var d = getData({ months: Number(p.months) || 13, exclude: exclude }, { stores: '全店' });
    var keys = {};
    for (var k in (d.sheets || {})) keys[k] = (d.sheets[k] || []).length;
    return { ok: true, ms: now() - s, excludeUsed: exclude, receivedKeys: Object.keys(d.sheets || {}), rowsPerKey: keys, storesOk: !!(d.stores && d.stores.length) };
  } catch (e) {
    return { ok: false, ms: now() - s, error: String(e && e.message || e) };
  }
}

// 一時的な診断用（2026-08-26）: 担当D依頼「媒体別売上パネルの前年比が全行前年比較不可になる」の調査用。
// stg_media（媒体別日次のBQミラー）に前年同期間のデータがそもそも存在しないのでは、という仮説の確認。
// 読み取り専用・数値の書き換えは一切行わない。
// 診断用（2026-08-31）: ユーザー報告「予約管理タブの同期がずっと止まっている・予約分析が
// データなしになる」の調査用。stg_reservationの店舗別・最新日付・件数を返す（読み取り専用）。
// store省略可（省略時は全店の内訳を返す）。
function rsvDateRangeDiag_(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  try {
    var storeMap = rsvStoreMap_();
    var sql = 'SELECT store_id, MIN(visit_date) AS min_d, MAX(visit_date) AS max_d, COUNT(*) AS n, MAX(imported_at) AS last_imported ' +
      'FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_reservation` GROUP BY store_id ORDER BY max_d DESC';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var out = [];
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      out.push({ store: storeMap[r[0]] || r[0], minDate: r[1], maxDate: r[2], count: Number(r[3]), lastImported: r[4] });
    }
    return { ok: true, byStore: out };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}
function mediaDateRangeDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  try {
    var sql = 'SELECT MIN(date) AS min_d, MAX(date) AS max_d, COUNT(*) AS n, COUNT(DISTINCT store_name) AS stores FROM `' +
      BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_media`';
    var rows = bqRows_(sql);
    if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
    var r = rows[1];
    return { ok: true, minDate: r[0], maxDate: r[1], count: Number(r[2]), stores: Number(r[3]) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// 一時的な診断用（2026-08-23）: 明細分析(dinii明細集計)とダッシュボード(fact_daily_store=分析_日別店舗の
// BQミラー)の「売上・客数・組数」がどれくらい・なぜ違うのかを、実際の数字で突合する。読み取り専用。

// ===== 前年比の比較対象日（共通関数・2026-11-06）=====
// 定義: 「前年同月の 第N週・同曜日」（N=その月で同じ曜日の何回目か）。364日前ではない。
// 前年同月に同じ第N曜日が無いときは comparison_date=null（第4曜日などへ代替しない）。
// 正本は tori-dashboard shared/prev-year-date.js（画像日報・ダッシュボード）。ハブSQL jp_prev_year_same_nth_weekday も同じ。
// **3箇所は必ず揃えて直すこと**。
function getPreviousYearComparableDate(date) {
  var WD_JA = ['日', '月', '火', '水', '木', '金', '土'];
  var WD_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var dt;
  if (date instanceof Date) dt = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  else { var m0 = String(date || '').match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/); if (!m0) return null; dt = new Date(+m0[1], +m0[2] - 1, +m0[3]); }
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var fmt = function (x) { return x.getFullYear() + '-' + pad(x.getMonth() + 1) + '-' + pad(x.getDate()); };
  var y = dt.getFullYear(), m = dt.getMonth(), d = dt.getDate(), dow = dt.getDay();
  var weekIndex = Math.ceil(d / 7);
  var py = y - 1;
  var firstDow = new Date(py, m, 1).getDay();
  var firstDay = 1 + ((dow - firstDow) + 7) % 7;
  var day = firstDay + 7 * (weekIndex - 1);
  var dim = new Date(py, m + 1, 0).getDate();
  var found = day <= dim;
  return { target_date: fmt(dt), weekday: WD_EN[dow], weekday_ja: WD_JA[dow], week_index: weekIndex,
    comparison_date: found ? fmt(new Date(py, m, day)) : null, found: found,
    label: '第' + weekIndex + WD_JA[dow] + '曜日', reason: found ? null : 'comparison_target_not_found' };
}

// store省略可（省略時は全店合計）。ym必須（YYYY-MM、その月まるごと）。
function detailVsDailyDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var store = String((p || {}).store || '').trim();
  var ym = String((p || {}).ym || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: 'ymはYYYY-MM形式で指定してください' };
  var y = Number(ym.slice(0, 4)), mo = Number(ym.slice(5, 7));
  var from = ym + '-01';
  var to = Utilities.formatDate(new Date(y, mo, 0), 'Asia/Tokyo', 'yyyy-MM-dd'); // その月の末日
  var out = { ok: true, store: store || '(全店)', from: from, to: to };
  try {
    var maxDinii = bqRows_('SELECT MAX(business_date) d FROM ' + BQ_TABLE);
    out.diniiMaxBusinessDate = (maxDinii && maxDinii[1] && maxDinii[1][0]) ? String(maxDinii[1][0]) : null;
    var maxDaily = bqRows_('SELECT MAX(date) d FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.fact_daily_store`');
    out.dailyMaxDate = (maxDaily && maxDaily[1] && maxDaily[1][0]) ? String(maxDaily[1][0]) : null;
    var diniiWhere = "WHERE business_date BETWEEN DATE('" + from + "') AND DATE('" + to + "')";
    if (store) {
      var id = reverseStoreId_(store);
      if (!id) return { ok: false, error: '明細分析側の店舗名マップにありません: ' + store };
      out.storeId = id;
      diniiWhere += " AND store_id = '" + String(id).replace(/'/g, '') + "'";
    }
    var dinii = bqRows_("SELECT SUM(sales_incl) sales_incl, SUM(price_excl*qty) sales_excl, COUNT(DISTINCT check_id) checks, SUM(IF(menu LIKE '%お通し%', qty, 0)) guests FROM " + BQ_TABLE + ' ' + diniiWhere);
    out.detail明細分析側 = (dinii && dinii[1]) ? { sales_incl: Number(dinii[1][0] || 0), sales_excl: Number(dinii[1][1] || 0), checks: Number(dinii[1][2] || 0), guests: Number(dinii[1][3] || 0) } : null;
    var dailyWhere = "WHERE date BETWEEN DATE('" + from + "') AND DATE('" + to + "')" + (store ? " AND store_name = '" + store.replace(/'/g, "''") + "'" : '');
    var daily = bqRows_('SELECT SUM(net_sales) net_sales, SUM(guests_total) guests, SUM(parties_total) checks FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.fact_daily_store` ' + dailyWhere);
    out.dashboard側 = (daily && daily[1]) ? { net_sales: Number(daily[1][0] || 0), guests: Number(daily[1][1] || 0), checks: Number(daily[1][2] || 0) } : null;
    if (out.detail明細分析側 && out.dashboard側 && out.dashboard側.net_sales) {
      out.salesRatio_incl大dashboard比 = Number((out.detail明細分析側.sales_incl / out.dashboard側.net_sales).toFixed(3));
      out.salesRatio_excl大dashboard比 = Number((out.detail明細分析側.sales_excl / out.dashboard側.net_sales).toFixed(3));
    }
    // fix-v72の実績差し替えロジックが実際に働いているかを、bqDetail()自体を呼んで直接確認する
    // （このdetailVsDailyDiagのdetail明細分析側は差し替え前の生の推定値のため、それだけでは確認できない）。
    try {
      var bd = bqDetail({ from: from, to: to, store: store || 'all' }, { stores: '全店' });
      if (bd && bd.ok && bd.store && bd.store.length > 1) {
        var H = bd.store[0], iSales = H.indexOf('sales'), iChk = H.indexOf('checks'), iG = H.indexOf('guests');
        var rowsOut = [];
        for (var bi = 1; bi < bd.store.length; bi++) {
          if (store && bd.store[bi][0] !== store) continue;
          rowsOut.push({ store: bd.store[bi][0], sales: bd.store[bi][iSales], checks: bd.store[bi][iChk], guests: bd.store[bi][iG] });
        }
        out.bqDetail実際の出力 = rowsOut;
      } else {
        out.bqDetail実際の出力 = { error: (bd && bd.error) || '取得失敗' };
      }
    } catch (eBd) { out.bqDetail実際の出力 = { error: String(eBd && eBd.message || eBd) }; }
    return out;
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}

function reportDataBQ(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var kind = (p.kind === 'weekly' || p.kind === 'monthly') ? p.kind : 'daily';
  var storeList = String(p.stores || '').trim() ? String(p.stores).split(',').map(function (s) { return s.trim(); }).filter(Boolean) : [];
  var single = storeList.length === 1 ? storeList[0] : null;
  var storeWhere = storeList.length
    ? " AND store_name IN (" + storeList.map(function (s) { return "'" + s.replace(/'/g, "''") + "'"; }).join(',') + ")"
    : '';

  // 対象日: 指定が無ければテーブル内の最新日。
  // 単純にMAX(date)を取ると、月末まで日付欄だけ先に埋まっているテンプレート行（実績はまだ0件）を
  // 拾ってしまう（2026-08-23の実地テストで発覚：8日も先の未来日を「本日」として送ってしまった）。
  // 実績（純売上または客数）が入っている行に限定して最新日を取る。
  var d0 = String(p.date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d0)) {
    var latest = bqRows_('SELECT MAX(date) AS d FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.fact_daily_store`' +
      ' WHERE net_sales > 0 OR guests_total > 0');
    if (!latest || latest.length < 2 || !latest[1][0]) return { ok: false, error: '対象日が見つかりません' };
    d0 = String(latest[1][0]);
  }
  var d0Date = new Date(d0 + 'T00:00:00+09:00');
  var fmt = function (dt) { return Utilities.formatDate(dt, 'Asia/Tokyo', 'yyyy-MM-dd'); };
  var addDays = function (dt, n) { return new Date(dt.getTime() + n * 86400000); };
  var addYears = function (dt, n) { var x = new Date(dt.getTime()); x.setFullYear(x.getFullYear() + n); return x; };

  var periodStart, periodEnd, title, sub, salesLabel;
  if (kind === 'daily') {
    periodStart = periodEnd = d0Date;
    title = '日報'; sub = d0.replace(/-/g, '/'); salesLabel = '本日売上';
  } else if (kind === 'weekly') {
    var wd = (d0Date.getUTCDay() + 6) % 7; // 月曜=0
    periodStart = addDays(d0Date, -wd); periodEnd = addDays(periodStart, 6);
    title = '週報'; sub = fmt(periodStart).replace(/-/g, '/') + '〜' + fmt(periodEnd).replace(/-/g, '/'); salesLabel = '週間売上';
  } else {
    periodStart = new Date(d0Date.getFullYear(), d0Date.getMonth(), 1);
    periodEnd = new Date(d0Date.getFullYear(), d0Date.getMonth() + 1, 0);
    title = '月報'; sub = fmt(periodStart).slice(0, 7).replace('-', '/') + '月'; salesLabel = '月間売上';
  }
  var prevStart = addYears(periodStart, -1), prevEnd = addYears(periodEnd, -1);
  // 日報の前年比は「前年同月の第N週・同曜日」（getPreviousYearComparableDate・2026-11-06）。画像日報と同じ定義。
  // 比較対象が無い（前年同月に同じ第5曜日が無い）ときは prevSales=null → 文章は「—」。週報・月報は従来どおり暦の前年。
  var cmp = null;
  if (kind === 'daily') {
    cmp = getPreviousYearComparableDate(d0);
    if (cmp && cmp.comparison_date) { prevStart = new Date(cmp.comparison_date + 'T00:00:00+09:00'); prevEnd = prevStart; }
    else { prevStart = null; prevEnd = null; }
  }
  var monthStart = new Date(d0Date.getFullYear(), d0Date.getMonth(), 1);
  var monthPrevStart = addYears(monthStart, -1), monthPrevEnd = addYears(d0Date, -1);

  var T = '`' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.fact_daily_store`';
  var rangeWhere = function (a, b) { return "date BETWEEN DATE('" + fmt(a) + "') AND DATE('" + fmt(b) + "')"; };
  var totSql = 'SELECT SUM(net_sales) sales, SUM(guests_total) guests, SUM(cogs) cogs, SUM(labor_cost_total) labor FROM ' + T +
    ' WHERE ' + rangeWhere(periodStart, periodEnd) + storeWhere;
  var prevSql = prevStart ? 'SELECT SUM(net_sales) sales FROM ' + T + ' WHERE ' + rangeWhere(prevStart, prevEnd) + storeWhere : null;
  var cumSql = 'SELECT SUM(net_sales) sales FROM ' + T + ' WHERE ' + rangeWhere(monthStart, d0Date) + storeWhere;
  var cumPrevSql = 'SELECT SUM(net_sales) sales FROM ' + T + ' WHERE ' + rangeWhere(monthPrevStart, monthPrevEnd) + storeWhere;
  var byStoreSql = 'SELECT store_name, SUM(net_sales) sales FROM ' + T + ' WHERE ' + rangeWhere(periodStart, periodEnd) + storeWhere + ' GROUP BY store_name';
  var byStorePrevSql = prevStart ? 'SELECT store_name, SUM(net_sales) sales FROM ' + T + ' WHERE ' + rangeWhere(prevStart, prevEnd) + storeWhere + ' GROUP BY store_name' : null;

  var tot = bqRows_(totSql);
  if (!tot || tot.length < 2) return { ok: false, error: 'BigQueryクエリ失敗' };
  var prev = prevSql ? bqRows_(prevSql) : null, cum = bqRows_(cumSql), cumPrev = bqRows_(cumPrevSql);
  var byStore = bqRows_(byStoreSql), byStorePrev = byStorePrevSql ? bqRows_(byStorePrevSql) : null;

  var sales = Number(tot[1][0] || 0), guests = Number(tot[1][1] || 0);
  var cogsV = Number(tot[1][2] || 0), laborV = Number(tot[1][3] || 0);
  // スポット人件費（タイミー等）も人件費率に合算する（2026-08-23追加）。stg_spotが未作成/未同期でも日報を止めない。
  try {
    var spotWhere = "work_date BETWEEN DATE('" + fmt(periodStart) + "') AND DATE('" + fmt(periodEnd) + "')";
    var spotRes = bqRows_('SELECT SUM(amount) spot FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_spot` WHERE ' + spotWhere + storeWhere);
    if (spotRes && spotRes[1] && spotRes[1][0] != null) laborV += Number(spotRes[1][0]);
  } catch (eSpot) { /* stg_spot未作成でもここは無視 */ }
  var prevSales = (prev && prev[1] && prev[1][0] != null) ? Number(prev[1][0]) : null;
  var cumSales = (cum && cum[1] && cum[1][0] != null) ? Number(cum[1][0]) : null;
  var cumPrevSales = (cumPrev && cumPrev[1] && cumPrev[1][0] != null) ? Number(cumPrev[1][0]) : null;

  var prevByStore = {};
  if (byStorePrev) for (var i = 1; i < byStorePrev.length; i++) prevByStore[byStorePrev[i][0]] = Number(byStorePrev[i][1] || 0);
  var rows = [];
  if (byStore) for (var j = 1; j < byStore.length; j++) {
    rows.push({ store: byStore[j][0], sales: Number(byStore[j][1] || 0), prevSales: prevByStore[byStore[j][0]] || 0 });
  }
  rows.sort(function (a, b) { return b.sales - a.sales; });

  var media = [];
  if (single) {
    var mediaSql = 'SELECT media_name, SUM(net_sales) sales FROM `' + BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_media` ' +
      "WHERE store_name = '" + single.replace(/'/g, "''") + "' AND " + rangeWhere(periodStart, periodEnd) +
      ' GROUP BY media_name ORDER BY sales DESC LIMIT 5';
    var mrows = bqRows_(mediaSql);
    if (mrows) for (var k = 1; k < mrows.length; k++) media.push({ media: mrows[k][0], sales: Number(mrows[k][1] || 0) });
  }

  return {
    ok: true, title: title, sub: sub, kind: kind, salesLabel: salesLabel, hasDinii: false,
    singleStore: single, fileKey: (storeList[0] || 'all'),
    tot: {
      sales: sales, prevSales: prevSales, guests: guests,
      fr: sales > 0 ? (cogsV / sales) : null, lr: sales > 0 ? (laborV / sales) : null,
      cum: cumSales, cumPrev: cumPrevSales,
      prevCmp: cmp   // 日報のみ: {target_date, weekday_ja, week_index, comparison_date|null, label, reason}（2026-11-06）
    },
    rows: rows, media: media
  };
}

// パフォーマンス計測：getData と同じ処理を段階ごとに時間計測して返す（データ本体は返さない）。
// 認証はBQ投入と同じ専用トークン。ログイン不要なので外部からも計測できる。
function perfDiag(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String(p.token) !== tk) return { ok: false, error: 'unauthorized' };
  var months = Number(p.months) || 13;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var now = function () { return new Date().getTime(); };
  var T = { months: months }, t0 = now();
  // 1) 初期セットアップ（毎回handleで走る。存在チェックの束）
  var s = now(); setupIfNeeded(); T.setupIfNeeded = now() - s;
  // 2) 配信対象シートの解決
  s = now(); var list = configuredSheets(ss); T.configuredSheets = now() - s;
  // 3) ローカル各シートの読み込み（キーごとの内訳＋行数）
  var perSheet = {}; s = now();
  for (var i = 0; i < list.length; i++) {
    var s2 = now(); var sh = ss.getSheetByName(list[i].name);
    var rows = sh ? sh.getLastRow() : 0;
    if (sh) readSheet(sh, months, list[i].key);
    perSheet[list[i].key] = { ms: now() - s2, rows: rows };
  }
  T.localSheetsTotal = now() - s; T.perSheet = perSheet;
  // 4) 管理シート（別スプレッド24を openById で開く＋整備）
  s = now(); var mss = mgmtOpen(); T.mgmtOpen = now() - s;
  s = now(); if (mss) { try { mgmtEnsure(mss); } catch (e) {} } T.mgmtEnsure = now() - s;
  // 5) 管理シートの各タブ読み込み
  var perMgmt = {}; s = now();
  if (mss) for (var t = 0; t < MGMT_TABS.length; t++) {
    var s3 = now(); var msh = mgmtFindTab(mss, MGMT_TABS[t].re);
    var mr = (msh && msh.getLastRow() > 1) ? msh.getLastRow() : 0;
    if (mr) readSheet(msh, months, MGMT_TABS[t].key);
    perMgmt[MGMT_TABS[t].key] = { ms: now() - s3, rows: mr };
  }
  T.mgmtSheetsTotal = now() - s; T.perMgmt = perMgmt;
  // 6) BigQuery明細集計（キャッシュ有効。cache=falseで毎回実行）
  s = now(); bqDetailSheets_(null, null); T.bqDetailSheets = now() - s;
  // 7) dataVersion（Drive API 2回＝更新検知。version アクションで別途毎回呼ばれる）
  s = now(); dataVersion(); T.dataVersion = now() - s;
  T.grandTotal = now() - t0;
  return { ok: true, timing_ms: T, note: 'setupIfNeeded+configuredSheets+localSheets+mgmt+bq がdataアクション相当。dataVersionはversionアクションで毎回別途。' };
}

// 変更検知用の軽量な署名（全データを読まずに作る）
function dataVersion() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var list = configuredSheets(ss), parts = [];
  for (var i = 0; i < list.length; i++) {
    var sh = ss.getSheetByName(list[i].name);
    if (sh) parts.push(list[i].key + ':' + sh.getLastRow()); // getLastRow は全読込より圧倒的に速い
  }
  var v = parts.join('|');
  try { v += '@' + DriveApp.getFileById(ss.getId()).getLastUpdated().getTime(); } catch (e) {} // 既存行の編集も検知（Drive権限があれば）
  try { v += '@M' + DriveApp.getFileById(MGMT_SHEET_ID).getLastUpdated().getTime(); } catch (e) {} // 管理シートの編集も検知
  return v;
}

// ================== アカウント管理（社長・本部のみ） ==================

function listAccounts(session) {
  if (!isAdmin(session)) return { ok: false, error: 'アカウント管理の権限がありません' };
  var rows = accountRows().map(function (a) {
    return { id: a.id, name: a.name, role: a.role, stores: a.stores, active: a.active, memo: a.memo, tabs: a.tabs, perms: a.perms, position: a.position, email: a.email, media: a.media, hasPw: a.pw !== '' };
  });
  return { ok: true, accounts: rows };
}

function saveAccount(p, session) {
  if (!isAdmin(session)) return { ok: false, error: 'アカウント管理の権限がありません' };
  var id = String(p.accountId || '').trim();
  if (!id) return { ok: false, error: 'ログインIDが未指定です' };
  var role = String(p.role || '店舗');
  if (['社長', '本部', 'マネージャー', '店舗', '外販'].indexOf(role) < 0) return { ok: false, error: '権限は 社長/本部/マネージャー/店舗/外販 のいずれかです' };

  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
  var rows = accountRows();
  var target = null;
  for (var i = 0; i < rows.length; i++) if (rows[i].id === id) { target = rows[i]; break; }

  var values = [
    id,
    (String(p.pw || '') ? pwEncode_(String(p.pw)) : (target ? target.pw : '')),   // 新パスワードは必ずハッシュ化
    String(p.name || (target ? target.name : id)),
    role,
    String(p.stores || (target ? target.stores : '全店')),
    (String(p.active || 'TRUE').toUpperCase() === 'FALSE') ? 'FALSE' : 'TRUE',
    String(p.memo || (target ? target.memo : '')),
    String(p.tabs != null ? p.tabs : (target ? target.tabs : '')),  // 表示タブ（空欄＝権限の既定）
    String(p.perms != null ? p.perms : (target ? target.perms : '')),  // 使える機能（空欄＝権限の既定）
    String(p.position != null ? p.position : (target ? target.position : '')),  // 役職
    String(p.email != null ? p.email : (target ? target.email : '')).trim().toLowerCase(),  // 統合アカウントのメール
    String(p.media != null ? p.media : (target ? target.media : ''))  // 担当媒体（権限「外販」で使う）
  ];
  if (!values[1]) return { ok: false, error: '新規アカウントにはパスワードが必要です' };

  if (target) sh.getRange(target.row, 1, 1, 12).setValues([values]);
  else sh.getRange(sh.getLastRow() + 1, 1, 1, 12).setValues([values]);
  return { ok: true };
}

function deleteAccount(p, session) {
  if (!isAdmin(session)) return { ok: false, error: 'アカウント管理の権限がありません' };
  var id = String(p.accountId || '').trim();
  if (id === session.id) return { ok: false, error: '自分自身のアカウントは削除できません' };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
  var rows = accountRows();
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].id === id) { sh.deleteRow(rows[i].row); return { ok: true }; }
  }
  return { ok: false, error: '該当アカウントが見つかりません' };
}

// ================== 目標（予実管理）とイベント ==================
// 権限：全店でないアカウントは担当店舗のみ編集可
function scopeAllows_(session, store) {
  var s = String(session && session.stores || '').trim();
  if (!s || s === '全店') return true;
  return s.split(/[,、]/).map(function (x) { return x.trim(); }).indexOf(store) >= 0;
}
// 目標保存：日別売上目標（DB_目標）＋月次目標（DB_目標月次）。対象月×店舗の行を差し替え（他は保持）
function saveTargets(p, session) {
  var store = String(p.store || '').trim();
  var month = String(p.month || '').trim();  // YYYY-MM
  if (!store || !/^\d{4}-\d{2}$/.test(month)) return { ok: false, error: 'store/monthが不正です' };
  if (!scopeAllows_(session, store)) return { ok: false, error: 'この店舗の目標を編集する権限がありません' };
  var daily; try { daily = JSON.parse(p.daily || '[]'); } catch (e) { daily = []; }
  var y = Number(month.slice(0, 4)), mo = Number(month.slice(5, 7));
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  // DB_目標（日別）
  var sh = ss.getSheetByName('DB_目標');
  var last = sh.getLastRow(), keep = [];
  if (last >= 2) sh.getRange(2, 1, last - 1, 3).getValues().forEach(function (r) {
    if (r[0] === '') return;
    var d = (r[0] instanceof Date) ? r[0] : new Date(r[0]);
    var same = String(r[1]).trim() === store && d.getFullYear() === y && (d.getMonth() + 1) === mo;
    if (!same) keep.push(r);
  });
  var rows = [];
  daily.forEach(function (a) {
    var d = Number(a[0]), v = a[1];
    if (v === '' || v == null) return; v = Number(v);
    if (!(v > 0)) return;
    rows.push([new Date(y, mo - 1, d), store, v]);
  });
  var out = keep.concat(rows);
  if (last >= 2) sh.getRange(2, 1, last - 1, 3).clearContent();
  if (out.length) { sh.getRange(2, 1, out.length, 3).setValues(out); sh.getRange(2, 1, out.length, 1).setNumberFormat('yyyy/m/d'); }
  // DB_目標月次
  var sm = ss.getSheetByName('DB_目標月次');
  var l2 = sm.getLastRow(), keep2 = [];
  if (l2 >= 2) sm.getRange(2, 1, l2 - 1, 7).getValues().forEach(function (r) {
    if (r[0] === '') return;
    var d = (r[0] instanceof Date) ? r[0] : new Date(r[0]);
    var same = String(r[1]).trim() === store && d.getFullYear() === y && (d.getMonth() + 1) === mo;
    if (!same) keep2.push(r);
  });
  var mvals = [p.pa, p.emp, p.cost, p.dinii, p.review].map(function (v) { v = String(v == null ? '' : v).trim(); return v === '' ? 0 : (Number(v) || 0); });
  var hasM = mvals.some(function (v) { return v > 0; });
  var out2 = keep2.slice();
  if (hasM) out2.push([new Date(y, mo - 1, 1), store, mvals[0], mvals[1], mvals[2], mvals[3], mvals[4]]);
  if (l2 >= 2) sm.getRange(2, 1, l2 - 1, 7).clearContent();
  if (out2.length) { sm.getRange(2, 1, out2.length, 7).setValues(out2); sm.getRange(2, 1, out2.length, 1).setNumberFormat('yyyy/m/d'); }
  return { ok: true, dailyRows: rows.length, monthly: hasM };
}
// 日別売上目標を1日だけ更新（日別予実テーブルの「編集」から）。月次目標や他日には触れない。
// goalが空/0なら該当日の行を削除、正数なら更新（無ければ追加）。
function saveTargetDay(p, session) {
  var store = String(p.store || '').trim();
  var date = String(p.date || '').trim();  // YYYY-MM-DD
  if (!store || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: 'store/dateが不正です' };
  if (!scopeAllows_(session, store)) return { ok: false, error: 'この店舗の目標を編集する権限がありません' };
  var gv = String(p.goal == null ? '' : p.goal).trim();
  var goal = gv === '' ? 0 : (Number(gv) || 0);
  var parts = date.split('-'), y = Number(parts[0]), mo = Number(parts[1]), da = Number(parts[2]);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('DB_目標');
  if (!sh) return { ok: false, error: 'DB_目標シートがありません' };
  var last = sh.getLastRow(), foundRow = -1;
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 3).getValues();
    for (var i = 0; i < vals.length; i++) {
      var r = vals[i]; if (r[0] === '') continue;
      var d = (r[0] instanceof Date) ? r[0] : new Date(r[0]);
      if (String(r[1]).trim() === store && d.getFullYear() === y && (d.getMonth() + 1) === mo && d.getDate() === da) { foundRow = 2 + i; break; }
    }
  }
  if (goal > 0) {
    if (foundRow > 0) { sh.getRange(foundRow, 3).setValue(goal); }
    else { var nr = sh.getLastRow() + 1; sh.getRange(nr, 1, 1, 3).setValues([[new Date(y, mo - 1, da), store, goal]]); sh.getRange(nr, 1).setNumberFormat('yyyy/m/d'); }
  } else if (foundRow > 0) {
    sh.deleteRow(foundRow);
  }
  return { ok: true, goal: goal };
}
// イベント保存（ID一致なら更新・無ければ追加）。対象店舗はカンマ区切りで保存し、その店舗の画面にだけ表示される。
function saveEvent(p, session) {
  var date = String(p.date || '').trim(), name = String(p.name || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !name) return { ok: false, error: '日付とイベント名が必要です' };
  var id = String(p.id || '').trim() || Utilities.getUuid().slice(0, 8);
  var venue = String(p.venue || '').trim(), stores = String(p.stores || '').trim(), memo = String(p.memo || '').trim();
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_イベント');
  var d = date.split('-');
  var row = [id, new Date(Number(d[0]), Number(d[1]) - 1, Number(d[2])), name, venue, stores, memo];
  var last = sh.getLastRow(), found = -1;
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 1).getValues();
    for (var i = 0; i < vals.length; i++) if (String(vals[i][0]).trim() === id) { found = i + 2; break; }
  }
  var target = found > 0 ? found : last + 1;
  sh.getRange(target, 1, 1, 6).setValues([row]);
  sh.getRange(target, 2).setNumberFormat('yyyy/m/d');
  return { ok: true, id: id };
}
function deleteEvent(p, session) {
  var id = String(p.id || '').trim(); if (!id) return { ok: false, error: 'idが必要です' };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_イベント');
  var last = sh.getLastRow();
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 1).getValues();
    for (var i = 0; i < vals.length; i++) if (String(vals[i][0]).trim() === id) { sh.deleteRow(i + 2); return { ok: true }; }
  }
  return { ok: false, error: '該当イベントが見つかりません' };
}

// ================== 入金取込（口座CSV → 入金DB） ==================
// 売上DBスプレッドシート（CSV取込_入金 の親）。ダッシュボードから取り込んだ入金は
// ここにも書き込んで、既存の「CSV取込_入金に貼り付け」運用と同じ状態を保つ。
var SALES_DB_ID = '1z_22yVxPRo7cpL9A4nluYzXbQ9FH_zFk9Mb5gHiOF3E';
// 入金DBシートのヘッダー行（1列目が「店舗」の行）を探す。売上DB側は1行目がタイトル・2行目が見出し。
function depositHeaderRow_(sh) {
  var scan = Math.min(sh.getLastRow(), 5);
  if (scan < 1) return -1;
  var v = sh.getRange(1, 1, scan, 1).getValues();
  for (var r = 0; r < scan; r++) { if (String(v[r][0]).trim() === '店舗') return r + 1; }
  return -1;
}
// 店舗名の正規化。
// 2026-09-02修正（重大バグ・ユーザー報告A-hf⑤入金二重計上）: 従来はごく一部の店舗だけを
// 手作業で登録した静的な表（STORE_CANONICAL_BY_NOSPACE_）で正規化しており、新しい表記ゆれ
// （例:「じんべえ 川崎店」旧表記と「じんべぇ 川崎」新表記が入金DBシートに混在）が来ると
// スルーしてしまい、店舗名が一致しないため入金取込の重複防止（exist[]キー）が効かず、
// 同じ入金が二重計上される実害が出ていた（じんべぇ川崎・新横浜だけで過大計上¥6,708,000）。
// resolveAdStore_と同じ方式（Supabase store_aliasesを正本として解決・取得できない間だけ
// 旧・静的表にフォールバック）に統一し、未登録の新しい表記ゆれにも自動対応できるようにした。
var STORE_CANONICAL_BY_NOSPACE_ = {
  '横濱ホルモン会館エース本厚木店': '横濱ホルモン会館　エース　本厚木店',
  'うお蔵新横浜店': '黒霧屋 新横浜'
};
function normStoreName_(s) {
  var t = String(s == null ? '' : s).trim();
  if (!t) return t;
  var key = storeKey_(t);
  var dir = fetchStoreDirectory_();
  if (dir) {
    for (var i = 0; i < dir.length; i++) {
      var aliases = dir[i].aliases || [];
      for (var j = 0; j < aliases.length; j++) {
        if (storeKey_(aliases[j].alias) === key) return dir[i].name;
      }
    }
    return t; // 未登録の表記は解決できない（ゲートウェイ原則②：無理に推測して誤爆させない）
  }
  // フォールバック: store_aliasesが取得できない間だけ、旧・静的表（ごく一部のみ登録）を使う
  var nospace = t.replace(/[\s　]/g, '');
  return STORE_CANONICAL_BY_NOSPACE_[nospace] || t;
}
// 広告側の店舗名（⚙️店舗マスタの「匠味（新横浜）」等）を、売上側の店舗名へ解決する。
// Day6②: 正本はSupabase store_aliases（表記ゆれ・口コミ別掲載名を1つのテーブルに統合済みなので
// DB_店舗名対応→DB_店舗親子の2段引きは不要・1段で解決できる）。取得できない間だけ現行シート方式にフォールバック。
// 解決できなければ元の名前を返す。※権限チェックのために使う。
function resolveAdStore_(name) {
  var cur = String(name == null ? '' : name).trim();
  if (!cur) return '';
  var key = storeKey_(cur);
  var dir = fetchStoreDirectory_();
  if (dir) {
    for (var i = 0; i < dir.length; i++) {
      var aliases = dir[i].aliases || [];
      for (var j = 0; j < aliases.length; j++) {
        if (storeKey_(aliases[j].alias) === key && storeKey_(dir[i].name) !== key) return dir[i].name;
      }
    }
    return cur;
  }
  // フォールバック: 現行のシート方式（DB_店舗名対応→DB_店舗親子の順に引く）
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  function lookup(sheetName) {
    var sh = ss.getSheetByName(sheetName);
    if (!sh || sh.getLastRow() < 2) return null;
    var v = sh.getRange(1, 1, sh.getLastRow(), 2).getValues();
    for (var i = 0; i < v.length; i++) {
      var a = String(v[i][0]).trim(), b = String(v[i][1]).trim();
      if (!a || !b) continue;
      if (storeKey_(a) === key && storeKey_(b) !== key) return b;   // 左＝別表記/子 → 右＝正式/親
    }
    return null;
  }
  var mapped = lookup('DB_店舗名対応');
  if (mapped) cur = mapped;
  var parent = lookup('DB_店舗親子');
  if (parent) cur = parent;
  return cur;
}
// 広告関連（広告費・売上）の権限判定。広告側の店舗名でも、解決後の売上店舗で担当かどうかを見る。
function adScopeAllows_(session, name) {
  if (scopeAllows_(session, name)) return true;
  var resolved = resolveAdStore_(name);
  return resolved && resolved !== name ? scopeAllows_(session, resolved) : false;
}
// 入金管理タブの「口座CSVを取込」から呼ばれる。rows=[[YYYY-MM-DD, 入金額, 摘要, 識別トークン],...]
// 識別トークン＝入金DBのE列（取引時刻）。フロント(depTokenize)が 取引時刻／残高{n}／#出現順 の順で決定済み。
// 売上DB側の既存スクリプト(importBankDepositCSV)と完全に同じ 6列構成・同じ重複キーで追記する：
//   入金DB列: A店舗 B日付 C入金額 D摘要 E取引時刻 F取込日時
//   重複キー: 店舗__日付__取引時刻(トークン)__金額  ← 既存スクリプトと一致するので相互に重複しない
function importDeposits(p, session) {
  var store = normStoreName_(p.store);
  if (!store) return { ok: false, error: '店舗が未指定です' };
  if (!scopeAllows_(session, p.store)) return { ok: false, error: 'この店舗の入金を取り込む権限がありません' };
  var rows; try { rows = JSON.parse(p.rows || '[]'); } catch (e) { rows = []; }
  if (!rows.length) return { ok: false, error: '取込対象の行がありません' };
  if (rows.length > 3000) return { ok: false, error: '一度に取り込めるのは3000行までです' };

  // 2026-09-08修正（重複計上バグ・ユーザー報告「じんべぇ 川崎で同じ入金が2重に入っている」）:
  // 下の「既存行読み取り→重複判定→書き込み」にロックが無く、同じ取込がほぼ同時に2回呼ばれると
  // （手動取込ボタンの連打・応答が遅い間のブラウザ再送等。1回の取込が数分かかることがあるため
  // 発生しやすい）、両方が書き込み前の状態を見て「新規行」と判定し二重に書き込まれていた
  // （実害: じんべぇ 川崎3件が2026-09-08 12:49/12:51の2回に分けて重複書込・要データ修正別途）。
  // 店舗をまたいでもシート書き込み位置(getLastRow)が競合しうるため、スクリプト全体でロックする。
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(120000); // 1回の取込が数分かかることがあるため長めに待つ
  } catch (e) {
    return { ok: false, error: '他の入金取込処理と混み合っています。1分ほど待って再試行してください' };
  }
  try {
    return importDeposits_locked_(store, rows);
  } finally {
    lock.releaseLock();
  }
}
// 2026-12-01 追加（入金の取り違え防止・社長承認）: 取り込む CSV の入金が、すでに「別の店舗」の入金として登録されていれば取込を止める。
//   実例: 新横浜の CSV を川崎の店舗名で取り込み、川崎に新横浜の入金23行が重複登録された。重複防止のキーは店舗名込みなので、店舗の選び間違いは
//   「重複」として飛ばされない。別々の口座の同じ日・同じ金額・同じ残高は実際には起きないので、日付・金額・残高（識別トークン）が全て同じ行が
//   他店に2件以上あれば店舗の選び間違いとみなす。残高の無い行（取引時刻・出現順のトークン）は見分けられないので対象外。
//   existing=[{store, ymd:'YYYY/M/D', amt:数値, tok:文字列}]（既存の入金DBの行）。店舗は呼び出し側で正規化済みであること。
function depositCrossStoreHits_(store, rows, existing) {
  var idx = {};
  existing.forEach(function (e) {
    var tk = String(e.tok == null ? '' : e.tok).trim();
    if (tk.indexOf('残高') !== 0) return;
    var k = e.ymd + '__' + e.amt + '__' + tk;
    (idx[k] = idx[k] || {})[e.store] = 1;
  });
  var n = 0, byStore = {};
  rows.forEach(function (a) {
    var m = String(a[0]).match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) return;
    var amt = Number(a[1]) || 0; if (!(amt > 0)) return;
    var tok = String(a[3] == null ? '' : a[3]).trim(); if (tok.indexOf('残高') !== 0) return;
    var o = idx[(+m[1]) + '/' + (+m[2]) + '/' + (+m[3]) + '__' + amt + '__' + tok];
    if (!o || o[store]) return;   // 同じ店舗にもある＝ふつうの重複（取込側で飛ばす）
    n++; Object.keys(o).forEach(function (s) { byStore[s] = (byStore[s] || 0) + 1; });
  });
  return { count: n, stores: Object.keys(byStore) };
}
function depositCrossStoreGuard_(targets, store, rows) {
  var worst = null;
  targets.forEach(function (t) {
    var sh = t.sh, head = depositHeaderRow_(sh);
    if (head < 0) return;
    var last = sh.getLastRow(); if (last <= head) return;
    var v = sh.getRange(head + 1, 1, last - head, 5).getValues();
    var existing = [];
    for (var i = 0; i < v.length; i++) {
      if (String(v[i][0]).trim() === '') continue;
      var d = v[i][1], ymd;
      if (d instanceof Date) ymd = d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
      else { var m = String(d).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/); ymd = m ? (+m[1]) + '/' + (+m[2]) + '/' + (+m[3]) : String(d); }
      existing.push({ store: normStoreName_(v[i][0]), ymd: ymd, amt: Number(String(v[i][2]).replace(/[,¥\s]/g, '')) || 0, tok: v[i][4] });
    }
    var r = depositCrossStoreHits_(store, rows, existing);
    if (r.count >= 2 && (!worst || r.count > worst.count)) worst = r;
  });
  if (!worst) return '';
  return 'この CSV の入金のうち ' + worst.count + ' 件が、すでに「' + worst.stores.join('・') + '」の入金として登録されています（日付・金額・残高が同じ）。'
    + '店舗の選び間違い（別の店舗の CSV を選んでいる）の可能性があるため、取り込みを止めました。店舗と CSV を確認して、もう一度やり直してください。';
}
function importDeposits_locked_(store, rows) {
  var tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  var now = new Date();
  // 取込先: ①売上DB（既存運用の本体） ②このスプレッドシート（ダッシュボードの配信元）。
  // ②がIMPORTRANGE等の数式（＝売上DBから自動同期）なら追記しない（数式を壊さない）。
  var targets = [];
  try {
    var src = SpreadsheetApp.openById(SALES_DB_ID).getSheetByName('入金DB');
    if (src) targets.push({ label: '売上DB', sh: src });
  } catch (e) { /* 権限が無い場合はダッシュボード側のみ */ }
  var dst = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('入金DB');
  if (dst && !String(dst.getRange(1, 1).getFormula() || '')) targets.push({ label: 'ダッシュボード', sh: dst });
  if (!targets.length) return { ok: false, error: '入金DBシートが見つかりません' };
  // 既存セル値の正規化（Date/数値/文字列が混在し得るため、キー化して重複判定する）
  function dKey(v) {
    if (v instanceof Date) return v.getFullYear() + '/' + (v.getMonth() + 1) + '/' + v.getDate();
    var m = String(v).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    return m ? (+m[1]) + '/' + (+m[2]) + '/' + (+m[3]) : String(v);
  }
  // 2026-09-02修正（重大バグ・ユーザー報告A-hf⑤の原因②: 表記ゆれとは無関係の完全一致重複が
  // 34件・2年分見つかった）: 従来は「時刻型ならHH:mm:ssへ整形・文字列ならそのままtrim」だけで、
  // 既存行（シート保存済み・Date型に化けている場合あり）と新規取込行（取込元サイトの生文字列。
  // 秒の有無や区切り文字が回によって微妙に違うことがある）とで表記が食い違うと、同じ取引でも
  // 別キー扱いになり重複防止が効かなかった。時刻を「数字だけ抜き出してHH:MM（秒は切り捨て）」に
  // 統一し、多少表記が違っても同じ取引なら同じキーになるようにする。
  function tKey(v) {
    if (v instanceof Date) return Utilities.formatDate(v, tz, 'HH:mm');
    var digits = String(v == null ? '' : v).replace(/[^\d]/g, ''); // "10:30:00"→"103000" "10:30"→"1030"
    if (!digits) return '';
    digits = digits.padStart(4, '0');
    return digits.slice(0, 2) + ':' + digits.slice(2, 4); // 秒以降は切り捨て
  }
  function aKey(v) { return String(Number(String(v).replace(/[,¥\s]/g, '')) || 0); }
  // 店舗の選び間違い（他店の CSV）なら、何も書かずに止める（2026-12-01）
  var crossMsg = depositCrossStoreGuard_(targets, store, rows);
  if (crossMsg) return { ok: false, error: crossMsg };
  var added = 0, dup = 0, detail = {};
  targets.forEach(function (t, ti) {
    var sh = t.sh;
    var head = depositHeaderRow_(sh);
    if (head < 0) { detail[t.label] = 'ヘッダー行なし'; return; }
    var last = sh.getLastRow();
    var exist = {};
    if (last > head) {
      var v = sh.getRange(head + 1, 1, last - head, 6).getValues();
      for (var i = 0; i < v.length; i++) {
        if (String(v[i][0]).trim() === '') continue;
        // 既存スクリプトと同じキー: 店舗+日付+取引時刻+金額
        exist[normStoreName_(v[i][0]) + '__' + dKey(v[i][1]) + '__' + tKey(v[i][4]) + '__' + aKey(v[i][2])] = 1;
      }
    }
    var out = [], skipped = 0;
    rows.forEach(function (a) {
      var m = String(a[0]).match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) return;
      var amt = Number(a[1]) || 0; if (!(amt > 0)) return;
      var desc = String(a[2] || '').slice(0, 100), tok = String(a[3] == null ? '' : a[3]).trim();
      // 2026-09-02修正: 既存行側のキーはtKey()（時刻をHH:MMへ正規化）を通しているのに、新規取込側は
      // 生の文字列(tok)のままキーに使っていたため、表記が少しでも違う（秒の有無等）と重複防止が
      // すり抜けていた（実害34件・過大計上¥1,975,000）。両側とも同じtKey()を通して揃える。
      var key = store + '__' + ((+m[1]) + '/' + (+m[2]) + '/' + (+m[3])) + '__' + tKey(tok) + '__' + amt;
      if (exist[key]) { skipped++; return; }
      exist[key] = 1;
      out.push([store, new Date(+m[1], +m[2] - 1, +m[3]), amt, desc, tok, now]);
    });
    if (out.length) {
      var r0 = sh.getLastRow() + 1;
      sh.getRange(r0, 5, out.length, 1).setNumberFormat('@'); // E列(取引時刻)は文字列固定（時刻型変換による重複バグ防止）
      sh.getRange(r0, 1, out.length, 6).setValues(out);
      sh.getRange(r0, 2, out.length, 1).setNumberFormat('yyyy/m/d');
      sh.getRange(r0, 3, out.length, 1).setNumberFormat('#,##0');
      sh.getRange(r0, 6, out.length, 1).setNumberFormat('yyyy/m/d HH:mm');
    }
    detail[t.label] = out.length + '件追加' + (skipped ? '（重複' + skipped + '件スキップ）' : '');
    if (ti === 0) { added = out.length; dup = skipped; }
  });
  return { ok: true, added: added, dup: dup, detail: detail };
}

// 2026-09-07 一時診断（PayPay銀行取込が2〜3分→46分に悪化した件の原因切り分け）。
// importDeposits内の各ステップを個別に計測して返す。書き込みは一切行わない（読み取りのみ）。
// 調査が終わったら削除してよい。
function diagDepositsPerf_(p, session) {
  var t = {};
  var t0 = Date.now();
  var dirBefore = CacheService.getScriptCache().get('store_directory_v1');
  t.fetchStoreDirectory_cacheHit = !!dirBefore;
  var dir = fetchStoreDirectory_();
  t.fetchStoreDirectory_ms = Date.now() - t0;

  var t1 = Date.now();
  var salesSs = SpreadsheetApp.openById(SALES_DB_ID);
  t.openSalesDB_ms = Date.now() - t1;

  var t2 = Date.now();
  var salesSh = salesSs.getSheetByName('入金DB');
  var salesLast = salesSh ? salesSh.getLastRow() : -1;
  t.salesDB_getLastRow_ms = Date.now() - t2;
  t.salesDB_rowCount = salesLast;

  var t3 = Date.now();
  var salesHead = salesSh ? depositHeaderRow_(salesSh) : -1;
  if (salesSh && salesLast > salesHead && salesHead > 0) {
    salesSh.getRange(salesHead + 1, 1, salesLast - salesHead, 6).getValues();
  }
  t.salesDB_readValues_ms = Date.now() - t3;

  var t4 = Date.now();
  var localSs = SpreadsheetApp.getActiveSpreadsheet();
  t.openLocalSS_ms = Date.now() - t4;

  var t5 = Date.now();
  var localSh = localSs.getSheetByName('入金DB');
  var localLast = localSh ? localSh.getLastRow() : -1;
  t.localDB_getLastRow_ms = Date.now() - t5;
  t.localDB_rowCount = localLast;

  var t6 = Date.now();
  var localHead = localSh ? depositHeaderRow_(localSh) : -1;
  if (localSh && localLast > localHead && localHead > 0) {
    localSh.getRange(localHead + 1, 1, localLast - localHead, 6).getValues();
  }
  t.localDB_readValues_ms = Date.now() - t6;

  t.total_ms = Date.now() - t0;
  return { ok: true, timings: t };
}

// 2026-09-08 一時診断（入金の二重計上バグの実害範囲を確認するため）。importDeposits_locked_と
// 全く同じキー（店舗+日付+取引時刻+金額）で入金DB（売上DB・ダッシュボード両方）を走査し、
// 同一キーが2行以上ある箇所をシート上の行番号付きで返す。読み取り専用。原因のLockService修正
// （a6p10）は別途適用済みなので、これは既存データのクリーンアップ調査用。調査が終わったら削除してよい。
function diagDepositDupScan_(p, session) {
  var tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  function dKey(v) {
    if (v instanceof Date) return v.getFullYear() + '/' + (v.getMonth() + 1) + '/' + v.getDate();
    var m = String(v).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    return m ? (+m[1]) + '/' + (+m[2]) + '/' + (+m[3]) : String(v);
  }
  function tKey(v) {
    if (v instanceof Date) return Utilities.formatDate(v, tz, 'HH:mm');
    var digits = String(v == null ? '' : v).replace(/[^\d]/g, '');
    if (!digits) return '';
    digits = digits.padStart(4, '0');
    return digits.slice(0, 2) + ':' + digits.slice(2, 4);
  }
  function aKey(v) { return String(Number(String(v).replace(/[,¥\s]/g, '')) || 0); }
  function scan(sh, label) {
    if (!sh) return { label: label, error: 'シートなし' };
    var head = depositHeaderRow_(sh);
    if (head < 0) return { label: label, error: 'ヘッダー行なし' };
    var last = sh.getLastRow();
    if (last <= head) return { label: label, rowCount: 0, dupGroups: [] };
    var v = sh.getRange(head + 1, 1, last - head, 6).getValues();
    var groups = {};
    for (var i = 0; i < v.length; i++) {
      var r = v[i];
      if (String(r[0]).trim() === '') continue;
      var key = normStoreName_(r[0]) + '__' + dKey(r[1]) + '__' + tKey(r[4]) + '__' + aKey(r[2]);
      if (!groups[key]) groups[key] = [];
      groups[key].push({ sheetRow: head + 1 + i, store: r[0], date: dKey(r[1]), amount: r[2], desc: r[3], time: r[4], importedAt: r[5] });
    }
    var dupGroups = [];
    for (var k in groups) { if (groups[k].length > 1) dupGroups.push(groups[k]); }
    return { label: label, rowCount: v.length, dupGroupCount: dupGroups.length, dupGroups: dupGroups };
  }
  var results = [];
  try {
    var src = SpreadsheetApp.openById(SALES_DB_ID).getSheetByName('入金DB');
    results.push(scan(src, '売上DB'));
  } catch (e) { results.push({ label: '売上DB', error: String(e) }); }
  var dst = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('入金DB');
  results.push(scan(dst, 'ダッシュボード'));
  return { ok: true, results: results };
}

// 2026-09-08 一時対応（ユーザー承認済み）: diagDepositDupScan_で見つかった11件の重複ペア（LockService
// 修正=a6p10より前に発生・すべて2026-09-02〜09-08分）を、売上DB・ダッシュボード両方の入金DBから
// 削除する。安全のため対象行を削除直前に再読込し、店舗/日付/金額が期待値と一致する場合だけ削除する
// （一致しなければスキップしてreportで報告・シートが想定と変わっていた場合の誤削除を防ぐ）。
// 行番号がずれないよう降順で処理。実行は1回きりの想定（削除後は不要）。
function cleanupDepositDuplicates_(p, session) {
  // 2026-09-08実機確認: 当初PropertiesService.getScriptProperties()によるBQ_LOAD_TOKEN専用トークン認証
  // （dbPlDiag等の既存トークン系診断と全く同じコードパターン）を使っていたが、コード内容が
  // 完全に一致するdbPlDiagは正常に動作する一方、この関数だけ原因不明の"unauthorized"を返し続けた
  // （byte単位比較でも差異なし・再デプロイでも解消せず）。原因は特定できなかったが、
  // diagDepositDupScan_と同じセッション認証方式に切り替えたところ問題なく動作したため、
  // 以後の同種の書き込み系一時アクションはトークン認証よりセッション認証を優先すること。
  if (!session) return { ok: false, error: 'unauthorized' };
  function dKey(v) {
    if (v instanceof Date) return v.getFullYear() + '/' + (v.getMonth() + 1) + '/' + v.getDate();
    var m = String(v).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    return m ? (+m[1]) + '/' + (+m[2]) + '/' + (+m[3]) : String(v);
  }
  function aKey(v) { return String(Number(String(v).replace(/[,¥\s]/g, '')) || 0); }
  // 2026-09-08にdiagDepositDupScan_で特定した削除対象（各ペアのうち取込日時が新しい方の行）。
  var TARGETS = [
    { row: 4742, store: '鶏武者 新横浜', date: '2026/9/2', amount: 107000 },
    { row: 4750, store: '鳥一代 恵比寿', date: '2026/9/4', amount: 139000 },
    { row: 4753, store: '芝の鳥一代', date: '2026/9/3', amount: 41000 },
    { row: 4756, store: 'エース 本厚木', date: '2026/9/3', amount: 37000 },
    { row: 4760, store: 'じんべぇ 川崎', date: '2026/9/4', amount: 214000 },
    { row: 4782, store: '鳥一代 恵比寿', date: '2026/9/6', amount: 66000 },
    { row: 4785, store: '鶏武者 川崎店', date: '2026/9/6', amount: 44000 },
    { row: 4787, store: '鶏武者 新横浜', date: '2026/9/6', amount: 150000 },
    { row: 4802, store: 'じんべぇ 川崎', date: '2026/9/5', amount: 143000 },
    { row: 4803, store: 'じんべぇ 川崎', date: '2026/9/6', amount: 109000 },
    { row: 4804, store: 'じんべぇ 川崎', date: '2026/9/7', amount: 84000 },
  ].sort(function (a, b) { return b.row - a.row; }); // 降順（行番号の大きい方から削除）
  function cleanupSheet(sh, label) {
    if (!sh) return { label: label, error: 'シートなし' };
    var deleted = [], skipped = [];
    TARGETS.forEach(function (t) {
      var v = sh.getRange(t.row, 1, 1, 6).getValues()[0];
      var storeOk = normStoreName_(v[0]) === normStoreName_(t.store) || String(v[0]).trim() === t.store;
      var dateOk = dKey(v[1]) === t.date;
      var amtOk = aKey(v[2]) === aKey(t.amount);
      if (storeOk && dateOk && amtOk) {
        sh.deleteRow(t.row);
        deleted.push({ row: t.row, store: v[0], date: dKey(v[1]), amount: v[2] });
      } else {
        skipped.push({ row: t.row, expected: t, actual: { store: v[0], date: dKey(v[1]), amount: v[2] } });
      }
    });
    return { label: label, deletedCount: deleted.length, deleted: deleted, skippedCount: skipped.length, skipped: skipped };
  }
  var results = [];
  try {
    var src = SpreadsheetApp.openById(SALES_DB_ID).getSheetByName('入金DB');
    results.push(cleanupSheet(src, '売上DB'));
  } catch (e) { results.push({ label: '売上DB', error: String(e) }); }
  var dst = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('入金DB');
  results.push(cleanupSheet(dst, 'ダッシュボード'));
  return { ok: true, results: results };
}

// 2026-09-11一時診断（読み取り専用）: ユーザー報告「推移分析タブで『年初来』を選んでも
// 3ヶ月分ぐらいしか出ない」の原因切り分け。推移分析・ダッシュボード・目標管理が共有する
// D.dailyの元＝'daily'キーのシートに、実際どこまで過去の日付が入っているかを、件数と
// 最古/最新日付だけ返す（金額・店舗名等の中身は一切返さない）。原因が判明したら削除してよい。
function diagDailyRange_(p, session) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var list = configuredSheets(ss);
    var target = null;
    for (var i = 0; i < list.length; i++) { if (list[i].key === 'daily') { target = list[i]; break; } }
    if (!target) return { ok: false, error: "'daily'キーに対応するシートが見つかりません（接続設定 または DB_*）" };
    var sh = ss.getSheetByName(target.name);
    if (!sh) return { ok: false, error: 'シート「' + target.name + '」が見つかりません' };
    var lr = sh.getLastRow(), lc = sh.getLastColumn();
    if (lr < 2) return { ok: true, sheetName: target.name, totalRows: 0 };
    var vals = sh.getRange(1, 1, lr, lc).getValues();
    var h0 = 0;
    while (h0 < Math.min(5, vals.length) && String(vals[h0].join('')).trim() === '') h0++;
    if (h0 > 0) vals = vals.slice(h0);
    var header = vals[0];
    var di = -1, dkeys = ['日付', '営業日', '取得日', '勤務日', '入金日', '年月日', '来店日', 'タイムスタンプ'];
    for (var c = 0; c < lc && di < 0; c++) {
      for (var k = 0; k < dkeys.length; k++) { if (String(header[c]).indexOf(dkeys[k]) >= 0) { di = c; break; } }
    }
    if (di < 0) return { ok: false, error: '日付列が見つかりません（ヘッダー: ' + header.join(',') + '）' };
    var minT = null, maxT = null, n = 0;
    for (var r = 1; r < vals.length; r++) {
      var dv = vals[r][di], t;
      if (dv instanceof Date) t = new Date(dv.getFullYear(), dv.getMonth(), dv.getDate()).getTime();
      else { var mm2 = String(dv).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/); t = mm2 ? new Date(+mm2[1], +mm2[2] - 1, +mm2[3]).getTime() : NaN; }
      if (isNaN(t)) continue;
      n++;
      if (minT === null || t < minT) minT = t;
      if (maxT === null || t > maxT) maxT = t;
    }
    var tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
    return {
      ok: true, sheetName: target.name, totalRows: vals.length - 1, validDateRows: n,
      minDate: minT !== null ? Utilities.formatDate(new Date(minT), tz, 'yyyy-MM-dd') : null,
      maxDate: maxT !== null ? Utilities.formatDate(new Date(maxT), tz, 'yyyy-MM-dd') : null
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// 2026-09-10一時対応（担当Cからの申し送り・ns-portal WORKLOG「続き83」）: 勘定科目/補助科目の分離
// バグ修正前に、ns-portal側`pl-fee-reflect`が「勘定科目/補助科目」という結合文字列のまま
// account_nameとして送ってしまっていた9件が、DB_PL・PL管理システム双方に結合形式の行として
// 残っている。ns-portal側は既に正しい形（勘定科目・補助科目を分離）へ正規化し、同じ内容を
// writePlFeeで再送・追加済みのため、この古い結合形式の行を消さないと同じ経費が二重計上される。
// 対象はこの9件専用（使い捨て・固定リスト）。dryRun（既定true）のときは実際には削除せず、
// 一致した行の内容だけを返す（安全確認用。ユーザーが内容を見て問題なければdryRun:falseで
// 呼び直して削除する想定）。社長・本部のみ実行可能。
var PL_LEGACY_CLEANUP_TARGETS_ = [
  { ym: '2026-09', account: '支払手数料/Mostfun', stores: ['本部'] },
  { ym: '2026-08', account: '広告宣伝費/TAGZ', stores: ['鳥一代 恵比寿'] },
  { ym: '2026-08', account: '広告宣伝費/食べログ', stores: ['鳥一代 恵比寿', '鳥一代 新橋', '鳥一代 本店', '鳥一代 はなれ', '芝の鳥一代', '鶏武者 川崎店', '鶏武者 新横浜'] },
  { ym: '2026-08', account: '販売促進費/合）310', stores: ['鳥一代 恵比寿'] },
  { ym: '2026-08', account: '販売促進費/合）ReBORN', stores: ['黒霧屋 新横浜'] },
  { ym: '2026-08', account: '採用教育費/ＧＳホールディングス', stores: ['鶏武者 新横浜', '鳥一代 恵比寿'] }
];
function plLegacyTargetHit_(ymSlash, store, account) {
  var ymDash = bqPlYm_(ymSlash).replace('/', '-');
  var storeN = normStoreName_(store);
  return PL_LEGACY_CLEANUP_TARGETS_.some(function (t) {
    if (t.ym !== ymDash || t.account !== String(account).trim()) return false;
    return t.stores.some(function (s) { return normStoreName_(s) === storeN || s === String(store).trim(); });
  });
}
function cleanupPlLegacyCombined_(p, session) {
  if (!session || !isAdmin(session)) return { ok: false, error: '社長・本部のみ実行できます' };
  var dryRun = !(p.dryRun === 'false' || p.dryRun === false);

  // ① DB_PL
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  var dbPl = { error: 'DB_PLシートがありません' };
  if (sh) {
    var lastRow = sh.getLastRow();
    var lastCol = Math.max(sh.getLastColumn(), 7);
    var allRows = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];
    var matchIdx = [], matched = [];
    for (var i = 0; i < allRows.length; i++) {
      var r = allRows[i];
      if (r[0] === '' && r[1] === '') continue;
      if (!plLegacyTargetHit_(r[0], r[1], r[2])) continue;
      matchIdx.push(i);
      matched.push({ row: i + 2, ym: bqPlYm_(r[0]), store: String(r[1]), account: String(r[2]), amount: r[4], memo: String(r[5]) });
    }
    var deletedDbPl = 0;
    if (!dryRun && matchIdx.length) {
      var keep = [];
      for (var k = 0; k < allRows.length; k++) { if (matchIdx.indexOf(k) < 0) keep.push(allRows[k]); }
      sh.getRange(2, 1, lastRow - 1, lastCol).clearContent();
      if (keep.length) { sh.getRange(2, 1, keep.length, lastCol).setValues(keep); sh.getRange(2, 1, keep.length, 1).setNumberFormat('yyyy/m/d'); }
      deletedDbPl = matchIdx.length;
    }
    dbPl = { matched: matched.length, deleted: deletedDbPl, rows: matched };
  }

  // ② PL管理システム（✍販管費入力）
  var plsys = { error: 'PL管理システムを開けません' };
  try {
    var pshS = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (pshS) {
      var lastRS = pshS.getLastRow(), nRS = Math.max(lastRS - 2, 0);
      var AS = nRS > 0 ? pshS.getRange(3, 1, nRS, 3).getValues() : [];
      var ES = nRS > 0 ? pshS.getRange(3, 5, nRS, 2).getValues() : [];
      var GS = nRS > 0 ? pshS.getRange(3, 7, nRS, 1).getValues() : [];
      var matchIdxS = [], matchedS = [];
      for (var iS = 0; iS < nRS; iS++) {
        if (String(AS[iS][0]) === '' && String(AS[iS][2]) === '') continue;
        if (!plLegacyTargetHit_(AS[iS][0], AS[iS][1], AS[iS][2])) continue;
        matchIdxS.push(iS);
        matchedS.push({ row: iS + 3, ym: bqPlYm_(AS[iS][0]), store: String(AS[iS][1]), account: String(AS[iS][2]), amount: ES[iS][0], memo: String(ES[iS][1]) });
      }
      var deletedPlsys = 0;
      if (!dryRun && matchIdxS.length) {
        var keepA = [], keepE = [], keepG = [];
        for (var m = 0; m < nRS; m++) {
          if (matchIdxS.indexOf(m) >= 0) continue;
          keepA.push(AS[m]); keepE.push(ES[m]); keepG.push(GS[m]);
        }
        pshS.getRange(3, 1, nRS, 3).clearContent(); pshS.getRange(3, 5, nRS, 2).clearContent(); pshS.getRange(3, 7, nRS, 1).clearContent();
        if (keepA.length) {
          pshS.getRange(3, 1, keepA.length, 3).setValues(keepA);
          pshS.getRange(3, 5, keepE.length, 2).setValues(keepE);
          pshS.getRange(3, 7, keepG.length, 1).setValues(keepG);
        }
        deletedPlsys = matchIdxS.length;
      }
      plsys = { matched: matchedS.length, deleted: deletedPlsys, rows: matchedS };
    }
  } catch (eP) { plsys = { error: String(eP && eP.message || eP) }; }

  var bqRes = null;
  if (!dryRun && dbPl.deleted) {
    try { bqRes = bqSyncPL({ token: PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN') }); } catch (eB) { bqRes = { ok: false, error: String(eB) }; }
  }
  // 2026-09-10追加: alert()だと結果をコピーしづらいというユーザー指摘への対応。見つかった行を
  // このスプレッドシートに新しいタブ「PL古い行チェック結果」として書き出す（毎回まるごと洗い替え）。
  // 行番号も一緒に出すので、手動削除するときにその行番号へ直接ジャンプできる。
  try { plLegacyReportSheet_(dbPl.rows || [], plsys.rows || []); } catch (eR) {}
  return { ok: true, dryRun: dryRun, dbPl: dbPl, plsys: plsys, bq: bqRes };
}
function plLegacyReportSheet_(dbRows, plsysRows) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('PL古い行チェック結果');
  if (!sh) sh = ss.insertSheet('PL古い行チェック結果');
  sh.clear();
  sh.getRange(1, 1, 1, 6).setValues([['シート', '行番号', '年月', '店舗', '勘定科目', '金額']]).setFontWeight('bold').setBackground('#efe9dd');
  var rows = [];
  dbRows.forEach(function (r) { rows.push(['DB_PL', r.row, r.ym, r.store, r.account, r.amount]); });
  plsysRows.forEach(function (r) { rows.push(['PL管理システム(✍販管費入力)', r.row, r.ym, r.store, r.account, r.amount]); });
  if (rows.length) sh.getRange(2, 1, rows.length, 6).setValues(rows);
  sh.setFrozenRows(1);
  sh.setColumnWidths(1, 6, 150);
}

// ================== 手入力の反映（PL経費・広告費・予約CSV） ==================
// PL管理システム（✍販管費入力＝手入力経費の本体）。ダッシュボードからの経費入力はここにも書いて、
// PL側の「DB_PLへ転記」を後で実行しても消えない状態を保つ。
var PL_SYSTEM_ID = '1ZJ5a3ZgsRGfJHVhIXo2b-OK-2gZMvUAHl7J9WFms7dQ';
var PL_INPUT_SHEET = '✍ 販管費入力';
var PL_AUTO_MEMO = '媒体販促費（自動計上）';   // PL側トリガーが管理する自動行のマーカー（触らない）
// 年月の正規化（Date/『2026/7』/『2026-07』→ 'YYYY/MM'）
function ymOf_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone() || 'Asia/Tokyo', 'yyyy/MM');
  var m = String(v).match(/(\d{4})[\/\-年\.]\s*(\d{1,2})/);
  return m ? m[1] + '/' + ('0' + m[2]).slice(-2) : String(v);
}
// 店舗名の照合キー（スペース・括弧などの記号を全部除去）。管理シートの「黒霧屋（新横浜）」と
// ダッシュボードの「黒霧屋 新横浜」のような表記違いを吸収する。
function storeKey_(s) {
  return String(s == null ? '' : s).normalize('NFKC').replace(/[^0-9A-Za-z぀-ヿ㐀-鿿豈-﫿]/g, '').toLowerCase();
}
// ダッシュボードの店舗名 → 管理シート（⚙️店舗マスタ）の表記へ変換。一致が無ければそのまま返す。
function mgmtStoreName_(mss, dashName) {
  try {
    var sh = mgmtFindTab(mss, /店舗マスタ/);
    if (sh && sh.getLastRow() > 1) {
      var v = sh.getRange(2, 2, sh.getLastRow() - 1, 1).getValues(); // B列=店舗名
      var key = storeKey_(dashName);
      for (var i = 0; i < v.length; i++) { var nm = String(v[i][0]).trim(); if (nm && storeKey_(nm) === key) return nm; }
    }
  } catch (e) {}
  return dashName;
}

// 補助科目のその場追加（2026-08-23追加）: 保存された勘定科目×補助科目の組が
// DB_補助科目マスタに無ければ末尾に追加する（表示順=999・有効=TRUE）。既にあれば何もしない。
// 1回の保存（最大300行）ごとに読み書きするだけなので負荷は小さい。
function ensureSubItemMaster_(pairs) {
  if (!pairs || !pairs.length) return;
  try {
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_補助科目');
    if (!sh) return;
    var last = sh.getLastRow();
    var known = {};
    if (last >= 2) {
      sh.getRange(2, 1, last - 1, 2).getValues().forEach(function (r) {
        known[String(r[0]).trim() + '\t' + String(r[1]).trim()] = true;
      });
    }
    var add = [];
    var seen = {};
    pairs.forEach(function (pr) {
      var item = String(pr[0] || '').trim(), sub = String(pr[1] || '').trim();
      if (!item || !sub) return;
      var k = item + '\t' + sub;
      if (known[k] || seen[k]) return;
      seen[k] = true;
      add.push([item, sub, 999, true]);
    });
    if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, 4).setValues(add);
  } catch (e) { /* マスタ追加に失敗しても本体の保存は失敗させない */ }
}

// PL経費の保存：対象月×店舗の手入力行を丸ごと差し替え。entries=[[科目,区分,金額,メモ,補助科目],...]
// 反映先: ①このスプレッドシートのDB_PL（ダッシュボード表示用・AUTO行は保持）
//        ②PL管理システムの「✍ 販管費入力」（手入力の本体。D列の区分式は触らない）
// store='__common__' は全社共通（DB_PLでは店舗空欄／PL側では『本社・共通』）。社長・本部のみ。
function savePlEntries(p, session) {
  var ym = String(p.ym || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: '対象月が不正です' };
  var isCommon = String(p.store) === '__common__';
  if (isCommon && !isAdmin(session)) return { ok: false, error: '全社共通経費は社長・本部のみ入力できます' };
  var store = isCommon ? '' : String(p.store || '').trim();
  if (!isCommon) {
    if (!store) return { ok: false, error: '店舗が未指定です' };
    if (!scopeAllows_(session, store)) return { ok: false, error: 'この店舗の経費を編集する権限がありません' };
  }
  var entries; try { entries = JSON.parse(p.entries || '[]'); } catch (e) { entries = []; }
  var clean = [];
  entries.forEach(function (a) {
    var item = String(a[0] || '').trim().slice(0, 60);
    var cat = String(a[1] || 'O').trim().toUpperCase();
    if (['S', 'F', 'L', 'A', 'R', 'O', 'X'].indexOf(cat) < 0) cat = 'O';
    var amt = Number(a[2]) || 0;
    var memo = String(a[3] || '').trim().slice(0, 100);
    var sub = String(a[4] || '').trim().slice(0, 60);   // 補助科目（任意・2026-08-23追加）
    if (item && amt > 0) clean.push([item, cat, amt, memo, sub]);
  });
  if (clean.length > 300) return { ok: false, error: '一度に保存できるのは300行までです' };
  var y = Number(ym.slice(0, 4)), mo = Number(ym.slice(5, 7));
  var ymSlash = ym.slice(0, 4) + '/' + ym.slice(5, 7);
  // ① DB_PL（対象月×店舗の行を差し替え。媒体販促費（自動計上）は保持）
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!dp) return { ok: false, error: 'DB_PLシートがありません' };
  var dlast = dp.getLastRow(), keep = [];
  var dlastCol = Math.max(dp.getLastColumn(), 7);
  if (dlast >= 2) {
    dp.getRange(2, 1, dlast - 1, dlastCol).getValues().forEach(function (r) {
      if (r[0] === '' && r[1] === '' && r[2] === '') return;
      var same = ymOf_(r[0]) === ymSlash && String(r[1]).trim() === store;
      // 2026-10-05修正（ユーザー報告「仕入れ移動の承認済みが消えた」）: 店舗間の仕入れ移動の行（メモが「店舗間移動:…」）は
      // 経費の入力・修正の対象外。移動元の行は金額がマイナスのため、この「丸ごと差し替え」で捨てられて、
      // 移動先の行だけが残り、履歴から消える（片方しか無い移動は履歴に出さない）不具合だった。常に残す。
      if (same && String(r[5]) !== PL_AUTO_MEMO && String(r[5]).indexOf('店舗間移動:') !== 0) return;   // 差し替え対象は捨てる
      keep.push(r);
    });
  }
  var out = keep.concat(clean.map(function (a) { return [new Date(y, mo - 1, 1), store, a[0], a[1], a[2], a[3], a[4]]; }));
  if (dlast >= 2) dp.getRange(2, 1, dlast - 1, dlastCol).clearContent();
  if (out.length) { dp.getRange(2, 1, out.length, 7).setValues(out); dp.getRange(2, 1, out.length, 1).setNumberFormat('yyyy/m/d'); }
  ensureSubItemMaster_(clean.map(function (a) { return [a[0], a[4]]; }));
  // ② PL管理システム ✍販管費入力（A年月/B店舗/C科目/E金額/Fメモ/G補助科目。D列の式は触らない）
  var plsys = '';
  try {
    var psh = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (psh) {
      var plStore = isCommon ? '本社・共通' : store;
      var lastR = psh.getLastRow(), n = Math.max(lastR - 2, 0);   // データは3行目から（D列の式で行数は伸びている）
      var A = n > 0 ? psh.getRange(3, 1, n, 3).getValues() : [];
      var E = n > 0 ? psh.getRange(3, 5, n, 2).getValues() : [];
      var G = n > 0 ? psh.getRange(3, 7, n, 1).getValues() : [];
      var keepP = [];
      for (var i = 0; i < n; i++) {
        if (String(A[i][0]) === '' && String(A[i][2]) === '') continue;                 // 空行
        if (ymOf_(A[i][0]) === ymSlash && String(A[i][1]).trim() === plStore) continue; // 差し替え対象
        keepP.push([A[i][0], A[i][1], A[i][2], E[i][0], E[i][1], G[i][0]]);
      }
      clean.forEach(function (a) { keepP.push([ymSlash, plStore, a[0], a[2], a[3] || 'ダッシュボードから入力', a[4]]); });
      if (n > 0) { psh.getRange(3, 1, n, 3).clearContent(); psh.getRange(3, 5, n, 2).clearContent(); psh.getRange(3, 7, n, 1).clearContent(); }
      if (keepP.length) {
        psh.getRange(3, 1, keepP.length, 3).setValues(keepP.map(function (r) { return [r[0], r[1], r[2]]; }));
        psh.getRange(3, 5, keepP.length, 2).setValues(keepP.map(function (r) { return [r[3], r[4]]; }));
        psh.getRange(3, 7, keepP.length, 1).setValues(keepP.map(function (r) { return [r[5]]; }));
      }
      plsys = 'PL管理システムにも反映しました';
    } else plsys = 'PL管理システムに「' + PL_INPUT_SHEET + '」シートが見つかりません（DB_PLのみ反映）';
  } catch (e) { plsys = 'PL管理システムへの反映に失敗（DB_PLのみ反映）: ' + String(e && e.message || e); }
  // DB_PL（シート）を更新しただけではBigQueryモードのPLタブに反映されない（bqSyncPLで別途ミラーする
  // 設計のため）。syncSeisanFeeToPlでは対応済みだったが、この画面からの手入力保存は同期を呼んでおらず
  // 「入力してもBQモードでは翌朝8時の自動同期まで反映されない」状態だった（2026-08-23発覚・修正）。
  try {
    var tkPl = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
    if (tkPl) bqSyncPL({ token: tkPl });
  } catch (eSync) { /* BQ同期に失敗してもシート保存自体は成功として扱う（次回同期で追いつく） */ }
  return { ok: true, saved: clean.length, plsys: plsys };
}

// 媒体販促費の実額を手入力で確定させたあと、PL画面の「広告費（DB_広告・自動連携）」を二重計上しない
// ようにする設定（2026-09-07追加・ユーザー要望）。対象は「DB_広告除外設定」という新しいシート
// （無ければ自動作成）。シート名が「DB_」で始まるので、読み取りは既存の自動配信の仕組み
// （configuredSheets）にそのまま乗る＝キー「広告除外設定」としてapp.js側へ配信される。書き込みは
// この関数だけが担当する。この設定はPL画面の集計にだけ影響し、媒体別画面・推移分析タブなど
// ダッシュボード側の広告費表示は今まで通りDB_広告の全件を使う（意図的に無関係のまま）。
function apiSetAdExclude(p, session) {
  var store = String(p.store || '').trim();
  var ym = String(p.ym || '').trim();
  if (!store || !/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: 'store/ymが不正です' };
  if (!scopeAllows_(session, store)) return { ok: false, error: 'この店舗を編集する権限がありません' };
  var exclude = String(p.exclude) === 'true';
  var y = Number(ym.slice(0, 4)), mo = Number(ym.slice(5, 7));
  var ymSlash = ym.slice(0, 4) + '/' + ym.slice(5, 7);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('DB_広告除外設定');
  if (!sh) {
    sh = ss.insertSheet('DB_広告除外設定');
    sh.getRange(1, 1, 1, 4).setValues([['年月', '店舗名', '設定日時', '設定者']]);
    sh.getRange(1, 1, 1, 4).setFontWeight('bold');
    SpreadsheetApp.flush();   // 直後のgetLastRow()が古い値を返す不具合対策（seisan-dashboardと同じ理由）
  }
  var last = sh.getLastRow(), keep = [];
  if (last >= 2) {
    sh.getRange(2, 1, last - 1, 4).getValues().forEach(function (r) {
      if (r[0] === '' && r[1] === '') return;
      if (ymOf_(r[0]) === ymSlash && String(r[1]).trim() === store) return;   // 対象は捨てて下で入れ直す
      keep.push(r);
    });
  }
  if (exclude) keep.push([new Date(y, mo - 1, 1), store, new Date(), (session && (session.name || session.id)) || '不明']);
  if (last >= 2) sh.getRange(2, 1, last - 1, 4).clearContent();
  if (keep.length) {
    sh.getRange(2, 1, keep.length, 4).setValues(keep);
    sh.getRange(2, 1, keep.length, 1).setNumberFormat('yyyy/m/d');
  }
  return { ok: true, exclude: exclude };
}

// 広告費の保存：管理シートの💾広告費DBへ upsert（キー=年月×店舗×媒体×プラン・同一キー上書き）。
// 金額が空/0なら該当行を削除。列構成は既存のまま（年月|店舗|媒体|プラン|広告費|入力日|更新日|備考|キー）。
// ダッシュボードの広告データは💾広告費DB由来（getDataで管理シート優先）なので、これだけで両方に反映される。
function saveAdFee(p, session) {
  var ym = String(p.ym || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: '対象月が不正です' };
  var dashStore = String(p.store || '').trim();
  if (!dashStore) return { ok: false, error: '店舗が未指定です' };
  if (!adScopeAllows_(session, dashStore)) return { ok: false, error: 'この店舗の広告費を編集する権限がありません' };
  var media = String(p.media || '').trim().slice(0, 40);
  if (!media) return { ok: false, error: '媒体を入力してください' };
  var plan = String(p.plan || '').trim().slice(0, 40) || '一式';
  var costRaw = String(p.cost == null ? '' : p.cost).trim();
  var cost = costRaw === '' ? 0 : (Number(costRaw.replace(/[,¥\s]/g, '')) || 0);
  var memo = String(p.memo || '').trim().slice(0, 100);
  var mss = mgmtOpen();
  if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  var sh = mgmtFindTab(mss, /広告費DB/);
  if (!sh) return { ok: false, error: '管理シートに💾広告費DBタブが見つかりません' };
  // ヘッダー行と「年月」列の位置を検出（A列が空でB列始まりのレイアウトに対応）
  var scan = sh.getRange(1, 1, Math.min(sh.getLastRow(), 6), Math.min(sh.getLastColumn(), 12)).getValues();
  var hr = -1, c0 = -1;
  for (var r = 0; r < scan.length && hr < 0; r++) {
    for (var c = 0; c < scan[r].length; c++) {
      if (String(scan[r][c]).trim() === '年月') { hr = r + 1; c0 = c + 1; break; }
    }
  }
  if (hr < 0) return { ok: false, error: '💾広告費DBの見出し行（年月）が見つかりません' };
  // 対象月リスト（ymTo指定で期間一括。例 2026-01〜2026-12 → 12ヶ月分を同条件でupsert）
  var ymTo = String(p.ymTo || '').trim();
  var mlist = [];
  {
    var y1 = +ym.slice(0, 4), m1 = +ym.slice(5, 7);
    var y2 = y1, m2 = m1;
    if (ymTo) {
      if (!/^\d{4}-\d{2}$/.test(ymTo)) return { ok: false, error: '終了月が不正です' };
      y2 = +ymTo.slice(0, 4); m2 = +ymTo.slice(5, 7);
    }
    var nMon = (y2 - y1) * 12 + (m2 - m1) + 1;
    if (nMon < 1) return { ok: false, error: '終了月が開始月より前です' };
    if (nMon > 36) return { ok: false, error: '期間一括は36ヶ月までです' };
    for (var mi = 0; mi < nMon; mi++) { var yy = y1 + Math.floor((m1 - 1 + mi) / 12), mm = (m1 - 1 + mi) % 12 + 1; mlist.push(yy + '/' + ('0' + mm).slice(-2)); }
  }
  var store = mgmtStoreName_(mss, dashStore);   // 管理シートの店舗マスタ表記へ変換
  var now = new Date();
  var last = sh.getLastRow();
  var v = last > hr ? sh.getRange(hr + 1, c0, last - hr, 4).getValues() : [];  // 年月|店舗|媒体|プラン
  var foundBy = {};   // ymSlash → 行番号
  for (var i = 0; i < v.length; i++) {
    if (String(v[i][0]) === '' && String(v[i][1]) === '') continue;
    if (storeKey_(v[i][1]) === storeKey_(store) && String(v[i][2]).trim() === media && String(v[i][3]).trim() === plan) {
      foundBy[ymOf_(v[i][0])] = hr + 1 + i;
    }
  }
  if (cost <= 0) {   // 削除（該当月の行を下から順に削除）
    var delRows = mlist.map(function (ms) { return foundBy[ms]; }).filter(function (r) { return r > 0; });
    if (!delRows.length) return { ok: false, error: '削除対象（' + store + '×' + media + '×' + plan + '）が見つかりません' };
    delRows.sort(function (a, b) { return b - a; }).forEach(function (r) { sh.deleteRow(r); });
    return { ok: true, deleted: true, months: delRows.length };
  }
  var appendRows = [];
  mlist.forEach(function (ms) {
    var key = ms + '_' + store + '_' + media + '_' + plan;
    var fr = foundBy[ms];
    if (fr > 0) {   // 上書き（広告費・更新日・備考・キー）
      sh.getRange(fr, c0 + 4).setValue(cost).setNumberFormat('#,##0');
      sh.getRange(fr, c0 + 6).setValue(now).setNumberFormat('yyyy/mm/dd');
      sh.getRange(fr, c0 + 7).setValue(memo);
      sh.getRange(fr, c0 + 8).setValue(key);
    } else {
      appendRows.push([ms, store, media, plan, cost, now, now, memo, key]);
    }
  });
  if (appendRows.length) {
    var nr = sh.getLastRow() + 1;
    sh.getRange(nr, c0, appendRows.length, 9).setValues(appendRows);
    sh.getRange(nr, c0 + 4, appendRows.length, 1).setNumberFormat('#,##0');
    sh.getRange(nr, c0 + 5, appendRows.length, 2).setNumberFormat('yyyy/mm/dd');
  }
  return { ok: true, months: mlist.length, added: appendRows.length, updated: mlist.length - appendRows.length };
}

// ================== A-8: 広告費のtoken書き込み（担当C invoicesのad-cost-reflectから呼ばれる） ==================
// 経緯: 設計書_広告費自動連携と精算書PL科目連携_2026-08-31.md §4・WORKLOG「担当Aへの依頼・A-8」。
// invoices側は請求書の仕訳登録と同時に広告費を確定するため、ログインセッションを持たないサーバー間
// 呼び出し（Supabase Edge Function → GAS）で書き込む必要がある。saveAdFee（本部ログイン前提のUI用
// action）とは別に、専用トークン認証（AD_COST_WRITE_TOKEN。BQ_LOAD_TOKENとは別の専用トークン＝
// 依頼どおりinvoices側だけに渡す想定のため使い回さない）の軽量actionとして新設する。
// 1回の呼び出しで複数店舗ぶん（allocations配列）をまとめて書ける点がsaveAdFeeとの違い。
function writeAdCost(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('AD_COST_WRITE_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  // 2026-09-01追加（設計書_広告費自動連携と精算書PL科目連携_2026-08-31.md §5・ラウンド5指示書§6.1
  // 「A-8拡張」）: p.account/p.account_name が指定された場合は勘定科目汎用の経路（DB_PL直接計上＋
  // 精算対象店舗は精算書へも自動追加）へ分岐する。実際の呼び出しはaction='writePlFee'（下のwritePlFee
  // 経由）を使う想定だが、念のためwriteAdCost経由でも同じ経路に入れるようここにも残す。p.media指定時
  // （従来どおり）は下の💾広告費DBへの書き込みのまま・完全に独立した経路のため、担当C invoicesの
  // ad-cost-reflect（既存の広告費呼び出し）には一切影響しない。
  if (p.account || p.account_name) return writeAccountCostToPl_(p);
  var ym = String(p.year_month || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: '年月が不正です（例: 2026-08）' };
  var media = String(p.media || '').trim().slice(0, 40);
  if (!media) return { ok: false, error: '媒体が未指定です' };
  var allocations = Array.isArray(p.allocations) ? p.allocations : [];
  if (!allocations.length) return { ok: false, error: 'allocations（店舗×金額）が空です' };
  var mss = mgmtOpen();
  if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  var sh = mgmtFindTab(mss, /広告費DB/);
  if (!sh) return { ok: false, error: '管理シートに💾広告費DBタブが見つかりません' };
  var scan = sh.getRange(1, 1, Math.min(sh.getLastRow(), 6), Math.min(sh.getLastColumn(), 12)).getValues();
  var hr = -1, c0 = -1;
  for (var r = 0; r < scan.length && hr < 0; r++) {
    for (var c = 0; c < scan[r].length; c++) {
      if (String(scan[r][c]).trim() === '年月') { hr = r + 1; c0 = c + 1; break; }
    }
  }
  if (hr < 0) return { ok: false, error: '💾広告費DBの見出し行（年月）が見つかりません' };
  var ymSlash = ym.slice(0, 4) + '/' + ym.slice(5, 7);
  var plan = '一式';
  var memo = ['請求書連携', p.vendor_name ? '発行元:' + String(p.vendor_name).trim().slice(0, 40) : '', p.source_invoice_id ? 'invoice:' + String(p.source_invoice_id).trim().slice(0, 40) : '']
    .filter(Boolean).join(' / ').slice(0, 100);
  var now = new Date();
  var last = sh.getLastRow();
  var v = last > hr ? sh.getRange(hr + 1, c0, last - hr, 4).getValues() : []; // 年月|店舗|媒体|プラン
  var foundBy = {}; // storeKey → 行番号（対象月・対象媒体・プラン一式のみ）
  for (var i = 0; i < v.length; i++) {
    if (String(v[i][0]) === '' && String(v[i][1]) === '') continue;
    if (ymOf_(v[i][0]) !== ymSlash) continue;
    if (String(v[i][2]).trim() !== media || String(v[i][3]).trim() !== plan) continue;
    foundBy[storeKey_(v[i][1])] = hr + 1 + i;
  }
  var results = [], appendRows = [];
  allocations.forEach(function (a) {
    var dashStore = String((a && a.store_name) || '').trim();
    var amt = Number((a && a.amount) || 0);
    if (!dashStore) { results.push({ store: dashStore, ok: false, error: '店舗名が空です' }); return; }
    if (!isFinite(amt) || amt < 0) { results.push({ store: dashStore, ok: false, error: '金額が不正です' }); return; }
    var store = mgmtStoreName_(mss, dashStore);
    var key = ymSlash + '_' + store + '_' + media + '_' + plan;
    var fr = foundBy[storeKey_(store)];
    if (fr > 0) {
      sh.getRange(fr, c0 + 4).setValue(amt).setNumberFormat('#,##0');
      sh.getRange(fr, c0 + 6).setValue(now).setNumberFormat('yyyy/mm/dd');
      sh.getRange(fr, c0 + 7).setValue(memo);
      sh.getRange(fr, c0 + 8).setValue(key);
      results.push({ store: store, ok: true, updated: true });
    } else {
      appendRows.push([ymSlash, store, media, plan, amt, now, now, memo, key]);
      results.push({ store: store, ok: true, updated: false });
    }
  });
  if (appendRows.length) {
    var nr = sh.getLastRow() + 1;
    sh.getRange(nr, c0, appendRows.length, 9).setValues(appendRows);
    sh.getRange(nr, c0 + 4, appendRows.length, 1).setNumberFormat('#,##0');
    sh.getRange(nr, c0 + 5, appendRows.length, 2).setNumberFormat('yyyy/mm/dd');
  }
  // 設計書§4 Q1確定仕様: シート書き込みと同時にBigQuery stg_ad_costへも反映（二重書き）。
  // stg_pl等と同じ「シート全体を都度ミラーする」方式（bqSyncPL参照）。失敗してもシート保存自体は成功扱いにする。
  var bqRes = null;
  try { bqRes = bqSyncAdCost({ token: PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN') }); }
  catch (eBq) { bqRes = { ok: false, error: String(eBq && eBq.message || eBq) }; }
  return { ok: true, media: media, year_month: ym, results: results, bq: bqRes };
}

// ================== A-8拡張: 勘定科目汎用のPL自動計上（2026-09-01・設計書§5） ==================
// invoices側 pl-fee-reflect/confirm から呼ばれる本来の入口（action='writePlFee'）。writeAdCostと
// 同じAD_COST_WRITE_TOKEN認証をここでも行う（writeAdCost経由の分岐と処理は完全に共通）。
function writePlFee(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('AD_COST_WRITE_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  return writeAccountCostToPl_(p);
}
// カード手数料・PayPay手数料など、MF会計仕訳（invoices側の会計入力）で確定した経費を、writeAdCostと
// 同じAD_COST_WRITE_TOKEN認証のまま、任意の勘定科目でDB_PL（＋PL管理システム）へ自動計上する。
// syncSeisanCategoriesToPl等の既存PL自動連携と違い、この処理は「1回の呼び出し=1件の仕訳」という
// 増分呼び出し（invoices側が仕訳を処理するたびに都度呼ぶ想定）のため、月全体を洗い替える方式ではなく
// 「この月×このメモ×このsource_key」の行だけを店舗単位でupsertする（他の仕訳の行には一切触れない）。
// これにより「同じ仕訳からは1回だけ」の二重計上ガード（design§5）と、同じ科目・同じ月に複数の別々の
// 仕訳が積み上がっても正しく合算される、の両方を満たす。
// 精算対象店舗（Supabase stores.seisan_target）については、精算書側の新規token authアクション
// sd_apiAddExternalLine（seisan-dashboard）を呼び、同じ内容を精算書の明細にも自動追加する。
// 呼び出し例（invoices側pl-fee-reflect/confirmが実際に送ってくる形）: {token,
//   year_month:'2026-08', account_name:'カード手数料', allocations:[{store_name:'鳥一代 恵比寿', amount:12345}],
//   source_invoice_id:'...', vendor_name:'○○カード'}（account/sub_account/source_key/taxは別名または追加項目として許容）
function writeAccountCostToPl_(p) {
  var ym = String(p.year_month || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: '年月が不正です（例: 2026-08）' };
  var account = String(p.account_name || p.account || '').trim().slice(0, 60);
  if (!account) return { ok: false, error: '勘定科目（account_name）が未指定です' };
  var subAccount = String(p.sub_account || '').trim().slice(0, 60);
  var sourceKey = String(p.source_key || p.source_invoice_id || p.mf_journal_id || '').trim().slice(0, 80);
  if (!sourceKey) return { ok: false, error: 'source_key（冪等キー・仕訳ID等）が未指定です' };
  var allocations = Array.isArray(p.allocations) ? p.allocations : [];
  if (!allocations.length) return { ok: false, error: 'allocations（店舗×金額）が空です' };
  var tax = String(p.tax || '10%');
  var vendorLabel = p.vendor_name ? String(p.vendor_name).trim().slice(0, 40) : '';
  var memo = '自動｜' + account;
  var noteTag = '外部連携:' + sourceKey;
  // 2026-09-10修正（PL管理画面の内訳に補助科目の代わりにUUIDらしき文字列が表示される不具合。
  // 担当Cからの申し送り対応）: 従来はG列（補助科目）にsubAccountを一切書き込まず、冪等キー
  // （noteTag）だけを書き込んでいたため、subAccountが完全に失われ、代わりにnoteTag（sourceKeyの
  // UUID等を含む）がそのまま補助科目として画面に表示されてしまっていた。DB_PLの列構成
  // （年月/店舗名/勘定科目/区分/金額/メモ/補助科目の7列固定。gas/Code.gs 279行目付近のテンプレート
  // 参照）は他の複数のPL自動連携関数（savePlEntries等）が「動的に読んだ列数と同じ7列固定」で
  // 全行を読み直し・書き直しする前提になっており、ここで列を追加すると他の連携が壊れる（列数不一致
  // でsetValuesが例外になる）ため、新しい列は増やさない。代わりに、補助科目セルの値そのものに
  // 「<subAccount>　<noteTag>」という形で両方を持たせ、末尾のnoteTag部分だけを一致条件に使う
  // （app.js側は表示時に「外部連携:」以降を切り落として補助科目だけ見せる＝plCleanSub_参照）。
  var subCell = subAccount ? (subAccount + '　' + noteTag) : noteTag;
  var y = Number(ym.slice(0, 4)), mo = Number(ym.slice(5, 7));
  var ymSlash = ym.slice(0, 4) + '/' + ym.slice(5, 7);

  var results = [], validAllocs = [];
  allocations.forEach(function (a) {
    var dashStore = String((a && a.store_name) || '').trim();
    var amt = Number((a && a.amount) || 0);
    if (!dashStore) { results.push({ store: dashStore, ok: false, error: '店舗名が空です' }); return; }
    if (!isFinite(amt) || amt < 0) { results.push({ store: dashStore, ok: false, error: '金額が不正です' }); return; }
    validAllocs.push({ store: dashStore, amount: amt });
  });
  if (!validAllocs.length) return { ok: false, error: '有効な店舗×金額がありません', results: results };

  // ① DB_PL：この月×このメモ×このsource_keyの行だけを店舗単位でupsert
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!sh) return { ok: false, error: 'DB_PLシートがありません' };
  var lastRow = sh.getLastRow();
  var lastCol = Math.max(sh.getLastColumn(), 7);
  var allRows = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];
  var byStoreIdx = {}; // store -> allRowsのindex（同月・同メモ・同source_keyの既存行のみ）
  for (var i = 0; i < allRows.length; i++) {
    var r = allRows[i];
    if (r[0] === '' && r[1] === '') continue;
    // 補助科目セル（r[6]）は「<subAccount>　<noteTag>」または（subAccount無し・旧バグ行含む）
    // noteTagのみ、のいずれかの形。末尾が今回のnoteTagと完全一致するかで判定する
    // （subAccountの内容自体は問わない＝後で新しいsubAccountに差し替えてよい）。
    var cellStr = String(r[6] || '');
    var hasTag = cellStr === noteTag || cellStr.slice(-(noteTag.length + 1)) === ('　' + noteTag);
    if (bqPlYm_(r[0]) !== ymSlash || String(r[5]) !== memo || !hasTag) continue;
    byStoreIdx[String(r[1]).trim()] = i;
  }
  var cat = plSeisanGuessCat_(account);
  validAllocs.forEach(function (a) {
    var idx = byStoreIdx[a.store];
    var row = [new Date(y, mo - 1, 1), a.store, account, cat, a.amount, memo, subCell];
    if (idx != null) { allRows[idx] = row; results.push({ store: a.store, ok: true, updated: true }); }
    else { allRows.push(row); results.push({ store: a.store, ok: true, updated: false }); }
  });
  if (lastRow >= 2) sh.getRange(2, 1, lastRow - 1, lastCol).clearContent();
  if (allRows.length) { sh.getRange(2, 1, allRows.length, 7).setValues(allRows); sh.getRange(2, 1, allRows.length, 1).setNumberFormat('yyyy/m/d'); }

  // ② PL管理システム（✍販管費入力）にも同じキーでupsert（既存の各PL自動連携と同じ二重反映パターン）
  var plsysNote = '';
  try {
    var pshS = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (pshS) {
      var lastRS = pshS.getLastRow(), nRS = Math.max(lastRS - 2, 0);
      var AS = nRS > 0 ? pshS.getRange(3, 1, nRS, 3).getValues() : [];
      var ES = nRS > 0 ? pshS.getRange(3, 5, nRS, 2).getValues() : [];
      var GS = nRS > 0 ? pshS.getRange(3, 7, nRS, 1).getValues() : [];
      var byStoreIdxS = {};
      for (var iS = 0; iS < nRS; iS++) {
        if (String(AS[iS][0]) === '' && String(AS[iS][2]) === '') continue;
        var cellStrS = String(GS[iS][0] || '');
        var hasTagS = cellStrS === noteTag || cellStrS.slice(-(noteTag.length + 1)) === ('　' + noteTag);
        if (bqPlYm_(AS[iS][0]) !== ymSlash || String(ES[iS][1]) !== memo || !hasTagS) continue;
        byStoreIdxS[String(AS[iS][1]).trim()] = iS;
      }
      validAllocs.forEach(function (a) {
        var idxS = byStoreIdxS[a.store];
        if (idxS != null) { AS[idxS] = [ymSlash, a.store, account]; ES[idxS] = [a.amount, memo]; GS[idxS] = [subCell]; }
        else { AS.push([ymSlash, a.store, account]); ES.push([a.amount, memo]); GS.push([subCell]); }
      });
      if (nRS > 0) { pshS.getRange(3, 1, nRS, 3).clearContent(); pshS.getRange(3, 5, nRS, 2).clearContent(); pshS.getRange(3, 7, nRS, 1).clearContent(); }
      if (AS.length) {
        pshS.getRange(3, 1, AS.length, 3).setValues(AS);
        pshS.getRange(3, 5, AS.length, 2).setValues(ES);
        pshS.getRange(3, 7, AS.length, 1).setValues(GS);
      }
      plsysNote = 'PL管理システムにも反映しました';
    } else plsysNote = 'PL管理システムに「' + PL_INPUT_SHEET + '」シートが見つかりません（DB_PLのみ反映）';
  } catch (eP) { plsysNote = 'PL管理システムへの反映に失敗（DB_PLのみ反映）: ' + String(eP && eP.message || eP); }

  // ③ 精算対象店舗（Supabase stores.seisan_target）は精算書にも同じ内容を自動追加
  var seisanResults = [];
  try {
    var seisanUrl = PropertiesService.getScriptProperties().getProperty('SEISAN_WEBAPP_URL');
    var plSyncToken = PropertiesService.getScriptProperties().getProperty('PL_SYNC_TOKEN');
    if (seisanUrl && plSyncToken) {
      var storeRes = UrlFetchApp.fetch(
        'https://uuvsxzhpxtghojoubjcc.supabase.co/rest/v1/store_directory_v?select=name,seisan_target,seisan_store_name',
        { headers: { apikey: STORE_DIRECTORY_ANON_KEY_, Authorization: 'Bearer ' + STORE_DIRECTORY_ANON_KEY_ }, muteHttpExceptions: true }
      );
      if (storeRes.getResponseCode() === 200) {
        var dirRows = JSON.parse(storeRes.getContentText());
        var seisanNameOf = {};
        dirRows.forEach(function (s) { if (s.seisan_target) seisanNameOf[s.name] = s.seisan_store_name || s.name; });
        validAllocs.forEach(function (a) {
          var seisanName = seisanNameOf[a.store];
          if (!seisanName) return; // 精算対象外の店舗はスキップ
          try {
            var res = UrlFetchApp.fetch(seisanUrl, {
              method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
              payload: JSON.stringify({
                fn: 'sd_apiAddExternalLine',
                args: [plSyncToken, seisanName, ym, {
                  item: vendorLabel ? account + '（' + vendorLabel + '）' : account,
                  amount: a.amount, tax: tax, account: account, subAccount: subAccount, sourceKey: sourceKey
                }]
              })
            });
            var j = JSON.parse(res.getContentText());
            seisanResults.push({ store: a.store, ok: !!(j.ok && j.result && j.result.ok), detail: j.result || j });
          } catch (eSd) { seisanResults.push({ store: a.store, ok: false, error: String(eSd && eSd.message || eSd) }); }
        });
      }
    }
  } catch (eDir) { /* 店舗一覧取得に失敗しても致命的ではない（DB_PL計上自体は完了しているため） */ }

  var bqRes2 = null;
  try { bqRes2 = bqSyncPL({ token: PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN') }); }
  catch (eBq2) { bqRes2 = { ok: false, error: String(eBq2 && eBq2.message || eBq2) }; }

  return { ok: true, account: account, year_month: ym, results: results, plsys: plsysNote, seisan: seisanResults, bq: bqRes2 };
}

/* 2026-10-19新設: 請求書由来の自動計上行（メモ「自動｜<科目>」＋補助科目セルの「外部連携:<請求書ID>」）の作り直し。
 * 書き込みの重なりで補助科目(G列)＋請求書IDが別の行のものになった行を、請求書側の正しい記録（ns-portal invoice_pl_reflections）から入れ直す。
 * 入力: { token(AD_COST_WRITE_TOKEN), months:['2026-08',...], invoice_ids:[...], rows:[{ym,store,account,sub,amount,source}], dry? }
 * 動き: 対象月×メモが「自動｜」で始まる×G列に invoice_ids のどれかの外部連携タグがある行を全て外し、rows を入れ直す。dry=true なら書き込まず差分だけ返す。 */
function repairPlAutoRows(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('AD_COST_WRITE_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var months = (Array.isArray(p.months) ? p.months : []).map(String);
  var ids = {}; (Array.isArray(p.invoice_ids) ? p.invoice_ids : []).forEach(function (x) { ids[String(x)] = true; });
  var want = Array.isArray(p.rows) ? p.rows : [];
  if (!months.length) return { ok: false, error: 'months は必須です' };
  var monthSet = {}; months.forEach(function (m) { monthSet[m.slice(0, 4) + '/' + m.slice(5, 7)] = true; });
  var tagOf = function (cell) { var m = String(cell || '').match(/外部連携:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/); return m ? m[1] : ''; };
  var keyOf = function (ym, store, account, amount) { return [ym, String(store).trim(), String(account).trim(), Math.round(Number(amount) || 0)].join('|'); };
  // 取り除く行の決め方: 対象月×メモが「自動｜」で始まる行のうち、(年月・店舗・科目・金額)が請求書側の正しい行と同じものを、1対1で外す。
  // 補助科目や請求書IDがずれている行・請求書IDが欠けた行も、金額・店舗・科目が合えば外して入れ直す。どれにも当たらない行は触らない（レポートだけ返す）
  var left = {};
  want.forEach(function (w) { var k = keyOf(String(w.ym).slice(0, 4) + '/' + String(w.ym).slice(5, 7), w.store, w.account, w.amount); left[k] = (left[k] || 0) + 1; });
  var isAuto = function (ymCell, memo) { return !!monthSet[bqPlYm_(ymCell)] && String(memo).indexOf('自動｜') === 0; };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!sh) return { ok: false, error: 'DB_PLシートがありません' };
  var lastRow = sh.getLastRow(), lastCol = Math.max(sh.getLastColumn(), 7);
  var all = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];
  var keep = [], removed = [], unknown = [];
  all.forEach(function (r) {
    if (r[0] === '' && r[1] === '' && r[2] === '') return;
    if (isAuto(r[0], r[5])) {
      var k = keyOf(bqPlYm_(r[0]), r[1], r[2], r[4]);
      if (left[k] > 0) { left[k]--; removed.push({ ym: bqPlYm_(r[0]), store: r[1], account: r[2], amount: r[4], sub: String(r[6]) }); return; }
      if (ids[tagOf(r[6])] && Number(r[4]) !== 0) unknown.push({ ym: bqPlYm_(r[0]), store: r[1], account: r[2], amount: r[4], sub: String(r[6]) });
    }
    keep.push(r);
  });
  // 区分（D列）の正規化: 対象月の「自動｜」の行は、勘定科目から決まる区分（PL_ITEM_CATと同じ）にそろえる（同じ科目に A と O など複数の区分が混ざっていたため）
  var normalized = 0;
  keep.forEach(function (r) {
    if (isAuto(r[0], r[5]) && String(r[2]).trim()) {
      var c = plSeisanGuessCat_(String(r[2]).trim());
      if (c && r[3] !== c) { r[3] = c; normalized++; }
    }
  });
  var added = want.map(function (w) {
    var y = Number(String(w.ym).slice(0, 4)), mo = Number(String(w.ym).slice(5, 7));
    var tag = '外部連携:' + w.source;
    return [new Date(y, mo - 1, 1), String(w.store), String(w.account), plSeisanGuessCat_(String(w.account)), Number(w.amount), '自動｜' + w.account, w.sub ? (String(w.sub) + '　' + tag) : tag];
  });
  if (p.dry) return { ok: true, dry: true, removed: removed.length, added: added.length, normalized: normalized, unknown: unknown.length, unknown_rows: unknown.slice(0, 100), removed_rows: removed.slice(0, 400), added_rows: added.slice(0, 400).map(function (a) { return { ym: bqPlYm_(a[0]), store: a[1], account: a[2], amount: a[4], sub: a[6] }; }) };
  var out = keep.concat(added);
  if (lastRow >= 2) sh.getRange(2, 1, lastRow - 1, lastCol).clearContent();
  if (out.length) { sh.getRange(2, 1, out.length, 7).setValues(out); sh.getRange(2, 1, out.length, 1).setNumberFormat('yyyy/m/d'); }
  // PL管理システム（✍販管費入力）も同じ決め方で入れ直す
  var plsys = '';
  try {
    var pshS = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (pshS) {
      var left2 = {};
      want.forEach(function (w) { var k2 = keyOf(String(w.ym).slice(0, 4) + '/' + String(w.ym).slice(5, 7), w.store, w.account, w.amount); left2[k2] = (left2[k2] || 0) + 1; });
      var lastRS = pshS.getLastRow(), nRS = Math.max(lastRS - 2, 0);
      var AS = nRS > 0 ? pshS.getRange(3, 1, nRS, 3).getValues() : [];
      var ES = nRS > 0 ? pshS.getRange(3, 5, nRS, 2).getValues() : [];
      var GS = nRS > 0 ? pshS.getRange(3, 7, nRS, 1).getValues() : [];
      var keepPS = [];
      for (var iS = 0; iS < nRS; iS++) {
        if (String(AS[iS][0]) === '' && String(AS[iS][2]) === '') continue;
        if (isAuto(AS[iS][0], ES[iS][1])) {
          var k3 = keyOf(bqPlYm_(AS[iS][0]), AS[iS][1], AS[iS][2], ES[iS][0]);
          if (left2[k3] > 0) { left2[k3]--; continue; }
        }
        keepPS.push([AS[iS][0], AS[iS][1], AS[iS][2], ES[iS][0], ES[iS][1], GS[iS][0]]);
      }
      added.forEach(function (a) { keepPS.push([bqPlYm_(a[0]), a[1], a[2], a[4], a[5], a[6]]); });
      if (nRS > 0) { pshS.getRange(3, 1, nRS, 3).clearContent(); pshS.getRange(3, 5, nRS, 2).clearContent(); pshS.getRange(3, 7, nRS, 1).clearContent(); }
      if (keepPS.length) {
        pshS.getRange(3, 1, keepPS.length, 3).setValues(keepPS.map(function (r3) { return [r3[0], r3[1], r3[2]]; }));
        pshS.getRange(3, 5, keepPS.length, 2).setValues(keepPS.map(function (r3) { return [r3[3], r3[4]]; }));
        pshS.getRange(3, 7, keepPS.length, 1).setValues(keepPS.map(function (r3) { return [r3[5]]; }));
      }
      plsys = 'PL管理システムにも反映しました';
    } else plsys = 'PL管理システムに「' + PL_INPUT_SHEET + '」シートが見つかりません（DB_PLのみ反映）';
  } catch (eP) { plsys = 'PL管理システムへの反映に失敗（DB_PLのみ反映）: ' + String(eP && eP.message || eP); }
  var bq = null;
  try { bq = bqSyncPL({ token: PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN') }); } catch (eB) { bq = { ok: false, error: String(eB && eB.message || eB) }; }
  return { ok: true, removed: removed.length, added: added.length, normalized: normalized, unknown: unknown.length, plsys: plsys, bq: bq };
}

// 💾広告費DBシート全体を stg_ad_cost へミラー（WRITE_TRUNCATE。bqSyncPLと同じ方式）。
// writeAdCostから毎回呼ばれるほか、単独でも呼べる（手入力saveAdFee後の手動再同期用）。
var BQ_STG_AD_COST_SCHEMA = [
  { name: 'year_month', type: 'STRING' }, { name: 'store_name', type: 'STRING' },
  { name: 'media', type: 'STRING' }, { name: 'plan', type: 'STRING' },
  { name: 'amount', type: 'NUMERIC' }, { name: 'memo', type: 'STRING' },
  { name: 'updated_at', type: 'STRING' }, { name: 'key', type: 'STRING' }
];
function bqSyncAdCost(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var mss = mgmtOpen();
  if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  var sh = mgmtFindTab(mss, /広告費DB/);
  if (!sh) return { ok: false, error: '管理シートに💾広告費DBタブが見つかりません' };
  var scan = sh.getRange(1, 1, Math.min(sh.getLastRow(), 6), Math.min(sh.getLastColumn(), 12)).getValues();
  var hr = -1, c0 = -1;
  for (var r = 0; r < scan.length && hr < 0; r++) {
    for (var c = 0; c < scan[r].length; c++) {
      if (String(scan[r][c]).trim() === '年月') { hr = r + 1; c0 = c + 1; break; }
    }
  }
  if (hr < 0) return { ok: true, table: 'stg_ad_cost', rows: 0, note: '見出し行が見つかりません（未セットアップ）' };
  var last = sh.getLastRow();
  if (last <= hr) return bqLoadSheetToTable_('', 'stg_ad_cost', BQ_STG_AD_COST_SCHEMA);
  var vals = sh.getRange(hr + 1, c0, last - hr, 9).getValues(); // 年月|店舗|媒体|プラン|広告費|入力日|更新日|備考|キー
  var lines = [];
  for (var i = 0; i < vals.length; i++) {
    var r2 = vals[i];
    if (String(r2[0]) === '' && String(r2[1]) === '') continue;
    var amt2 = Number(r2[4]);
    var upd = r2[6] instanceof Date ? Utilities.formatDate(r2[6], 'Asia/Tokyo', 'yyyy-MM-dd') : String(r2[6] || '');
    lines.push([
      bqCsvStr_(ymOf_(r2[0])), bqCsvStr_(r2[1]), bqCsvStr_(r2[2]), bqCsvStr_(r2[3]),
      isFinite(amt2) ? amt2.toFixed(6) : '0', bqCsvStr_(r2[7]), bqCsvStr_(upd), bqCsvStr_(r2[8])
    ].join(','));
  }
  return bqLoadSheetToTable_(lines.join('\n'), 'stg_ad_cost', BQ_STG_AD_COST_SCHEMA);
}
// 2026-09-11追加（判定_高速化検証と実装GO §2-1-4）: kd_pl_monthly_summaryの広告費・ROAS充填用に
// stg_ad_cost（上のbqSyncAdCostが書き込んでいるBigQueryミラー）を読み出す専用action。
// bqDailyStoreForSync/bqGetSpotと同型（BQ_LOAD_TOKEN認証・読み取り専用・サーバー間呼び出し専用。
// ダッシュボードのブラウザからは呼ばない）。レーンPのkd_pl再集計リフレッシュから呼ばれる想定
// （§2-3-3「bqGetAdCost（A実装後）をリフレッシュに接続」）。
function bqGetAdCost(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var months = Number(p.months) || 0; // 0=全期間
  var where = '';
  if (months > 0) {
    var cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - months);
    // stg_ad_costのyear_monthはymOf_()が作る'yyyy/MM'形式で保存されている（bqSyncAdCost参照）
    var cutoffYm = Utilities.formatDate(cutoff, 'Asia/Tokyo', 'yyyy/MM');
    where = "WHERE year_month >= '" + cutoffYm.replace(/'/g, '') + "'";
  }
  var sql = 'SELECT year_month, store_name, media, plan, amount, memo FROM `' +
    BQ_PROJECT + '.' + BQ_SALES_DATASET + '.stg_ad_cost` ' + where + ' ORDER BY year_month';
  var rows = bqRows_(sql);
  if (!rows) return { ok: false, error: 'BigQueryクエリ失敗' };
  var out = [['年月', '店舗名', '媒体', 'プラン', '広告費', 'メモ']];
  for (var i = 1; i < rows.length; i++) {
    var r = rows[i];
    out.push([r[0], r[1], r[2], r[3], Number(r[4] || 0), r[5]]);
  }
  return { ok: true, sheets: { 広告費: out } };
}

// PL経費の期間一括計上：開始月〜終了月の各月に 店舗×科目×補助科目 の行を作成（既存の同科目・同補助科目行は差し替え）。
// 金額が空/0なら期間内のその科目（＋補助科目）の行を削除。DB_PLとPL管理システム（✍販管費入力）の両方に反映。
function savePlBulk(p, session) {
  var ym1 = String(p.ym1 || '').trim(), ym2 = String(p.ym2 || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym1) || !/^\d{4}-\d{2}$/.test(ym2)) return { ok: false, error: '開始月・終了月が不正です' };
  var isCommon = String(p.store) === '__common__';
  if (isCommon && !isAdmin(session)) return { ok: false, error: '全社共通経費は社長・本部のみ入力できます' };
  var store = isCommon ? '' : String(p.store || '').trim();
  if (!isCommon) {
    if (!store) return { ok: false, error: '店舗が未指定です' };
    if (!scopeAllows_(session, store)) return { ok: false, error: 'この店舗の経費を編集する権限がありません' };
  }
  var item = String(p.item || '').trim().slice(0, 60);
  if (!item) return { ok: false, error: '勘定科目が未指定です' };
  var cat = String(p.cat || 'O').trim().toUpperCase();
  if (['S', 'F', 'L', 'A', 'R', 'O', 'X'].indexOf(cat) < 0) cat = 'O';
  var amtRaw = String(p.amount == null ? '' : p.amount).trim();
  var amount = amtRaw === '' ? 0 : (Number(amtRaw.replace(/[,¥\s]/g, '')) || 0);
  var memo = String(p.memo || '').trim().slice(0, 100);
  var sub = String(p.sub || '').trim().slice(0, 60);   // 補助科目（任意・2026-08-23追加）
  var y1 = +ym1.slice(0, 4), m1 = +ym1.slice(5, 7), y2 = +ym2.slice(0, 4), m2 = +ym2.slice(5, 7);
  var n = (y2 - y1) * 12 + (m2 - m1) + 1;
  if (n < 1) return { ok: false, error: '終了月が開始月より前です' };
  if (n > 36) return { ok: false, error: '一括計上できるのは36ヶ月までです' };
  var months = {}, list = [];
  for (var i = 0; i < n; i++) { var yy = y1 + Math.floor((m1 - 1 + i) / 12), mm = (m1 - 1 + i) % 12 + 1; var ms = yy + '/' + ('0' + mm).slice(-2); months[ms] = 1; list.push([yy, mm, ms]); }
  // ① DB_PL：期間内の 店舗×科目×補助科目 行（AUTO以外）を除去 → 金額>0なら各月分を追加
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!dp) return { ok: false, error: 'DB_PLシートがありません' };
  var dlast = dp.getLastRow(), keep = [];
  var dlastCol = Math.max(dp.getLastColumn(), 7);
  if (dlast >= 2) {
    dp.getRange(2, 1, dlast - 1, dlastCol).getValues().forEach(function (r) {
      if (r[0] === '' && r[1] === '' && r[2] === '') return;
      if (months[ymOf_(r[0])] && String(r[1]).trim() === store && String(r[2]).trim() === item && String(r[6] || '').trim() === sub && String(r[5]) !== PL_AUTO_MEMO) return;
      keep.push(r);
    });
  }
  var out = keep.slice();
  if (amount > 0) list.forEach(function (mo) { out.push([new Date(mo[0], mo[1] - 1, 1), store, item, cat, amount, memo, sub]); });
  if (dlast >= 2) dp.getRange(2, 1, dlast - 1, dlastCol).clearContent();
  if (out.length) { dp.getRange(2, 1, out.length, 7).setValues(out); dp.getRange(2, 1, out.length, 1).setNumberFormat('yyyy/m/d'); }
  if (amount > 0 && sub) ensureSubItemMaster_([[item, sub]]);
  // ② PL管理システム ✍販管費入力：同じ差し替え（D列の区分式は触らない）
  var plsys = '';
  try {
    var psh = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (psh) {
      var plStore = isCommon ? '本社・共通' : store;
      var lastR = psh.getLastRow(), nR = Math.max(lastR - 2, 0);
      var A = nR > 0 ? psh.getRange(3, 1, nR, 3).getValues() : [];
      var E = nR > 0 ? psh.getRange(3, 5, nR, 2).getValues() : [];
      var G = nR > 0 ? psh.getRange(3, 7, nR, 1).getValues() : [];
      var keepP = [];
      for (var i2 = 0; i2 < nR; i2++) {
        if (String(A[i2][0]) === '' && String(A[i2][2]) === '') continue;
        if (months[ymOf_(A[i2][0])] && String(A[i2][1]).trim() === plStore && String(A[i2][2]).trim() === item && String(G[i2][0] || '').trim() === sub) continue;
        keepP.push([A[i2][0], A[i2][1], A[i2][2], E[i2][0], E[i2][1], G[i2][0]]);
      }
      if (amount > 0) list.forEach(function (mo) { keepP.push([mo[2], plStore, item, amount, memo || 'ダッシュボードから一括計上', sub]); });
      if (nR > 0) { psh.getRange(3, 1, nR, 3).clearContent(); psh.getRange(3, 5, nR, 2).clearContent(); psh.getRange(3, 7, nR, 1).clearContent(); }
      if (keepP.length) {
        psh.getRange(3, 1, keepP.length, 3).setValues(keepP.map(function (r) { return [r[0], r[1], r[2]]; }));
        psh.getRange(3, 5, keepP.length, 2).setValues(keepP.map(function (r) { return [r[3], r[4]]; }));
        psh.getRange(3, 7, keepP.length, 1).setValues(keepP.map(function (r) { return [r[5]]; }));
      }
      plsys = 'PL管理システムにも反映しました';
    } else plsys = 'PL管理システムに「' + PL_INPUT_SHEET + '」シートが見つかりません（DB_PLのみ反映）';
  } catch (e) { plsys = 'PL管理システムへの反映に失敗（DB_PLのみ反映）: ' + String(e && e.message || e); }
  // savePlEntriesと同じ理由でBQミラーも同期する（2026-08-23発覚・修正）。
  try {
    var tkPl2 = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
    if (tkPl2) bqSyncPL({ token: tkPl2 });
  } catch (eSync2) { /* BQ同期に失敗してもシート保存自体は成功として扱う（次回同期で追いつく） */ }
  return { ok: true, months: n, deleted: amount <= 0, plsys: plsys };
}

/* ================== 店舗間の仕入れ移動（2026-09-23追加・ユーザー要望） ==================
 * 「本店で仕入れた食材を実際に他店へ融通したら、両店の仕入・原価率にそれぞれ反映してほしい」に対応。
 * 新しいテーブル・Edge Functionは作らず、savePlEntries等と同じくDB_PLシートへ直接2行追加する
 * 方式にした（PLタブは現状D.pl＝DB_PLシート由来のデータだけを見て計算しており、kd_pl_monthly_summary
 * 〈Supabase側の新しい直読み経路〉はまだ検証パネル止まりでPL表自体には使われていない＝そちらに
 * 書いても画面には反映されないため）。移動元は原価(F)からマイナス、移動先はプラスとして1行ずつ
 * 追加し、原価率（F%）は既存のcost_total集計にそのまま乗るので自動的に反映後の金額になる。
 * 2行は同じメモ「店舗間移動:<id>:<日付>」で紐付け、取り消しはこのメモを持つ2行を削除するだけ
 * （savePlEntries同様、DB_PL編集に別途の取り消し履歴シートは無いため、こちらも同じ扱いにした）。
 * 財務データの店舗間付け替えのため社長・本部のみ操作可。 */
// DB_PLへの実際の書き込み（2行1組）＋BQ同期だけを切り出した内部関数（2026-10-02リファクタ）。
// costTransferAdd（管理画面からの直接入力）とcostTransferApprove（現場フォーム申請の承認）の
// 両方から呼ぶ。呼び出し元で金額・店舗の妥当性検証は済ませておくこと（ここでは検証しない）。
function costTransferWriteRow_(date, fromStore, toStore, item, amount) {
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!dp) return { ok: false, error: 'DB_PLシートがありません' };
  var y = Number(date.slice(0, 4)), mo = Number(date.slice(5, 7));
  var ymDate = new Date(y, mo - 1, 1); // DB_PLは月次粒度のため日付は月初に丸める（元の日付はメモに残す）
  var id = Utilities.getUuid().split('-')[0];
  var tag = '店舗間移動:' + id + ':' + date;
  dp.appendRow([ymDate, fromStore, item + '（店舗間移動→' + toStore + '）', 'F', -amount, tag, '']);
  dp.appendRow([ymDate, toStore, item + '（店舗間移動←' + fromStore + '）', 'F', amount, tag, '']);
  return { ok: true, id: id, item: item, fromStore: fromStore, toStore: toStore, amount: amount, date: date };
}
function costTransferAdd(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '店舗間の仕入れ移動は社長・本部のみ登録できます' };
  var date = String(p.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: '移動日が不正です' };
  var fromStore = String(p.fromStore || '').trim(), toStore = String(p.toStore || '').trim();
  if (!fromStore || !toStore) return { ok: false, error: '移動元・移動先の店舗を選んでください' };
  if (fromStore === toStore) return { ok: false, error: '移動元と移動先は別の店舗にしてください' };
  // 2026-10-05: 同じ店舗間の移動を複数商品まとめて登録できるように（items=[{item,amount}]のJSON）。従来の単品(item/amount)も受け付ける。
  var list = [];
  if (p.items) { try { list = JSON.parse(p.items) || []; } catch (e) { return { ok: false, error: '商品の形式が不正です' }; } }
  else list = [{ item: p.item, amount: p.amount }];
  if (!list.length) return { ok: false, error: '商品を入力してください' };
  var clean = [];
  for (var i = 0; i < list.length; i++) {
    var item = String(list[i].item || '').trim().slice(0, 60);
    var amount = Number(list[i].amount);
    if (!item) return { ok: false, error: '品名を入力してください' };
    if (!isFinite(amount) || amount <= 0) return { ok: false, error: '「' + item + '」の金額を正しく入力してください' };
    clean.push({ item: item, amount: amount });
  }
  var ids = [], total = 0, names = [];
  for (var j = 0; j < clean.length; j++) {
    var res = costTransferWriteRow_(date, fromStore, toStore, clean[j].item, clean[j].amount);
    if (!res.ok) return { ok: false, error: (ids.length ? '一部（' + ids.length + '品目）は登録済みです。' : '') + (res.error || '登録に失敗しました') };
    ids.push(res.id); total += clean[j].amount; names.push(clean[j].item);
  }
  try {
    var tkPlT = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
    if (tkPlT) bqSyncPL({ token: tkPlT });
  } catch (eSyncT) { /* BQ同期に失敗してもシート保存自体は成功として扱う（次回同期で追いつく） */ }
  return { ok: true, id: ids[0], ids: ids, count: ids.length, total: total, date: date, fromStore: fromStore, toStore: toStore };
}
function costTransferCancel(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '店舗間の仕入れ移動の取り消しは社長・本部のみ行えます' };
  var id = String(p.id || '').trim();
  if (!id) return { ok: false, error: 'idが指定されていません' };
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!dp) return { ok: false, error: 'DB_PLシートがありません' };
  var lastRow = dp.getLastRow();
  if (lastRow < 2) return { ok: false, error: '対象の移動が見つかりません' };
  var lastCol = Math.max(dp.getLastColumn(), 7);
  var vals = dp.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var prefix = '店舗間移動:' + id + ':';
  var toDelete = [];
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][5] || '').indexOf(prefix) === 0) toDelete.push(2 + i);
  }
  if (!toDelete.length) return { ok: false, error: '対象の移動が見つかりません（既に取り消し済みの可能性があります）' };
  // 行番号の大きい順に消す（先に消すと後ろの行番号がずれるため）
  toDelete.sort(function (a, b) { return b - a; }).forEach(function (r) { dp.deleteRow(r); });

  try {
    var tkPlC = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
    if (tkPlC) bqSyncPL({ token: tkPlC });
  } catch (eSyncC) { /* 無視 */ }
  return { ok: true, deleted: toDelete.length };
}
function costTransferList(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '店舗間の仕入れ移動は社長・本部のみ閲覧できます' };
  // 2026-10-05追加（ユーザー報告「毎回読み込みが遅い」）: DB_PLを変更するcostTransferAdd/
  // Cancel/Approveは既にbqSyncPL経由でbqCacheGen_('pl')を進めているため、変更が無ければ
  // この世代番号もキャッシュキーに含めるだけで安全に10分キャッシュできる（savePlEntries等の
  // 他のPL読み出しと同じ既存パターンを流用。新しい仕組みは増やさない）。
  var ck = bqCacheKey_('ctlist', [bqCacheGen_('pl')]);
  var cached = bqCacheGet_(ck);
  if (cached) return cached;
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!dp) return { ok: true, rows: [] };
  var lastRow = dp.getLastRow();
  if (lastRow < 2) return { ok: true, rows: [] };
  var lastCol = Math.max(dp.getLastColumn(), 7);
  var vals = dp.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var byId = {};
  for (var i = 0; i < vals.length; i++) {
    var memo = String(vals[i][5] || '');
    var m = memo.match(/^店舗間移動:([^:]+):(\d{4}-\d{2}-\d{2})$/);
    if (!m) continue;
    var tid = m[1], tdate = m[2];
    var store = String(vals[i][1] || '').trim();
    var amount = Number(vals[i][4]) || 0;
    var item = String(vals[i][2] || '').replace(/（店舗間移動[→←][^）]*）$/, '');
    var rec = byId[tid] || { id: tid, date: tdate, item: item, amount: 0 };
    if (amount < 0) { rec.fromStore = store; rec.amount = Math.abs(amount); } else { rec.toStore = store; }
    byId[tid] = rec;
  }
  var rows = Object.keys(byId).map(function (k) { return byId[k]; })
    .filter(function (r) { return r.fromStore && r.toStore; }); // 片方しか無い＝データ異常。UIには出さない
  rows.sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });
  var res = { ok: true, rows: rows.slice(0, 200) };
  bqCachePut_(ck, res);
  return res;
}

// 仕入れ移動の復元（2026-10-05）: 承認済みの申請(Supabase)のうち、DB_PLに対応する2行が無いものを書き戻す。
// 照合キー=移動日・移動元・移動先・品名・金額。execute=falseなら書き込まず一覧だけ出す。
// 画面の「直近の移動履歴」から登録した移動（申請を経由しないもの）は申請の記録が無いので対象外。
function costTransferRestoreCore_(execute) {
  var out = [];
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  var last = dp.getLastRow(), cols = Math.max(dp.getLastColumn(), 7);
  var vals = last >= 2 ? dp.getRange(2, 1, last - 1, cols).getValues() : [];
  var byId = {};
  vals.forEach(function (r) {
    var m = String(r[5] || '').match(/^店舗間移動:([^:]+):(\d{4}-\d{2}-\d{2})$/);
    if (!m) return;
    var rec = byId[m[1]] || (byId[m[1]] = { date: m[2] });
    var amt = Number(r[4]) || 0, item = String(r[2] || '').replace(/（店舗間移動[→←][^）]*）$/, '');
    rec.item = item;
    if (amt < 0) { rec.from = String(r[1]).trim(); rec.amount = Math.abs(amt); } else { rec.to = String(r[1]).trim(); if (!rec.amount) rec.amount = amt; }
  });
  var have = {};
  Object.keys(byId).forEach(function (id) { var x = byId[id]; if (x.from && x.to) have[[x.date, x.from, x.to, x.item, Math.round(x.amount)].join('|')] = 1; });
  var reqs = costTransferRequestsRaw_('approved'), missing = 0, wrote = 0;
  reqs.forEach(function (rq) {
    (rq.items || []).forEach(function (it) {
      var amt = Math.round(Number(it.unitPrice || 0) * Number(it.qty || 0)) || Math.round(Number(it.amount) || 0);
      if (!it.name || !(amt > 0)) return;
      var name = String(it.name).slice(0, 60), key = [rq.date, rq.fromStore, rq.toStore, name, amt].join('|');
      if (have[key]) return;
      missing++;
      out.push('  ' + (execute ? '書き戻し: ' : '欠けている: ') + rq.date + ' ' + rq.fromStore + '→' + rq.toStore + ' ' + name + ' ' + amt.toLocaleString() + '円');
      if (execute) { var w = costTransferWriteRow_(rq.date, rq.fromStore, rq.toStore, name, amt); if (w.ok) { wrote++; have[key] = 1; } }
    });
  });
  if (execute && wrote) { try { bqSyncPL({ token: PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN') }); } catch (e) {} }
  out.unshift('承認済み申請 ' + reqs.length + '件 / DB_PLの移動 ' + Object.keys(byId).length + '件 / 欠けている明細 ' + missing + '件' + (execute ? ' / 書き戻し ' + wrote + '件' : '（確認のみ・まだ書き込んでいません）'));
  Logger.log(out.join('\n'));
}
function costTransferRestorePreview() { costTransferRestoreCore_(false); }
function costTransferRestoreRun() { costTransferRestoreCore_(true); }
/* ================== 仕入れ移動：品目マスタ・申請キュー（2026-10-05・Supabase直結化） ==================
 * 2026-10-02に追加した現場向け公開フォームは、読み込み・送信のたびにGASが巨大なスプレッドシート
 * 全体を開くコストを払っていた（数秒〜十数秒）。ユーザー要望「今後スプレッドシートを使わないように
 * 組み替えていく」の第一弾として、品目マスタ・申請キューをns-portalのSupabase（cost_transfer_items・
 * cost_transfer_requests。ns-portal/supabase/2026-10-05_cost_transfer_public_form.sql）へ移した。
 * 公開フォーム自身（読み込み・送信）はブラウザから直接Supabase/Edge Function（cost-transfer-submit）を
 * 叩くようになり、ここから完全に切り離された（costTransferPublicInfo/Submitは削除）。
 * 管理者側（承認待ち・品目マスタ編集・リンク発行）はこれまで通りGAS・セッション認証のままで、
 * 中身だけ「スプレッドシートを読む」から「SUPABASE_URL/SUPABASE_SERVICE_KEYで直接読み書きする」に
 * 差し替える（ds_sessions向けのsessionSupaPut_等と同じ既存パターン。rsvStoreMap_参照）。 */
function costTransferSupaHeaders_() {
  var url = PropertiesService.getScriptProperties().getProperty('SUPABASE_URL');
  var key = PropertiesService.getScriptProperties().getProperty('SUPABASE_SERVICE_KEY');
  if (!url || !key) return null;
  return { url: url, headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' } };
}
function costTransferItemsRaw_() {
  var h = costTransferSupaHeaders_();
  if (!h) return [];
  try {
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/cost_transfer_items?select=id,name,unit_price,active&order=name.asc', { headers: h.headers, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return [];
    var rows = JSON.parse(res.getContentText() || '[]');
    return rows.map(function (r) { return { id: r.id, name: String(r.name || ''), unitPrice: Number(r.unit_price) || 0, active: r.active !== false }; });
  } catch (e) { return []; }
}
function costTransferItemList(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '品目マスタは社長・本部のみ閲覧できます' };
  return { ok: true, items: costTransferItemsRaw_() };
}
function costTransferItemSave(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '品目マスタは社長・本部のみ編集できます' };
  var name = String(p.name || '').trim().slice(0, 60);
  if (!name) return { ok: false, error: '品名を入力してください' };
  var unitPrice = Number(p.unitPrice);
  if (!isFinite(unitPrice) || unitPrice <= 0) return { ok: false, error: '単価を正しく入力してください' };
  var active = p.active !== false;
  var h = costTransferSupaHeaders_();
  if (!h) return { ok: false, error: 'Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です' };
  var id = String(p.id || '').trim();
  try {
    var res = id
      ? UrlFetchApp.fetch(h.url + '/rest/v1/cost_transfer_items?id=eq.' + encodeURIComponent(id), {
          method: 'patch', headers: h.headers, muteHttpExceptions: true,
          payload: JSON.stringify({ name: name, unit_price: unitPrice, active: active, updated_at: new Date().toISOString() })
        })
      : UrlFetchApp.fetch(h.url + '/rest/v1/cost_transfer_items', {
          method: 'post', headers: h.headers, muteHttpExceptions: true,
          payload: JSON.stringify({ name: name, unit_price: unitPrice, active: active })
        });
    if (res.getResponseCode() >= 300) return { ok: false, error: 'Supabase保存失敗[' + res.getResponseCode() + ']: ' + res.getContentText().slice(0, 200) };
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
function costTransferItemDelete(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '品目マスタは社長・本部のみ編集できます' };
  var id = String(p.id || '').trim();
  if (!id) return { ok: false, error: '対象が指定されていません' };
  var h = costTransferSupaHeaders_();
  if (!h) return { ok: false, error: 'Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です' };
  try {
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/cost_transfer_items?id=eq.' + encodeURIComponent(id), { method: 'delete', headers: h.headers, muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) return { ok: false, error: 'Supabase削除失敗[' + res.getResponseCode() + ']' };
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}

/* ================== 仕入れ移動：公開フォームリンク（2026-10-05・app_secretsへ移行） ==================
 * トークンの置き場所をGASスクリプトプロパティ(COST_TRANSFER_FORM_TOKEN)からSupabaseの
 * app_secrets（key='cost_transfer_form_token'。LINE通知の合言葉等と同じ置き場所）へ統一。
 * 公開フォーム側（Edge Function）も同じ場所を見るため、ここで発行した値が即座に有効になる。
 * 再発行すると古いリンクは即座に使えなくなる（値を上書きするだけなので取り消し不要）という
 * 挙動はこれまで通り。 */
function costTransferLinkInfo(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '公開リンクの確認は社長・本部のみ行えます' };
  var h = costTransferSupaHeaders_();
  if (!h) return { ok: false, error: 'Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です' };
  try {
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/app_secrets?key=eq.cost_transfer_form_token&select=value,updated_at', { headers: h.headers, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return { ok: false, error: 'Supabase取得失敗[' + res.getResponseCode() + ']' };
    var rows = JSON.parse(res.getContentText() || '[]');
    return { ok: true, token: rows.length ? String(rows[0].value || '') : '', createdAt: rows.length ? (rows[0].updated_at || '') : '' };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
function costTransferLinkRegenerate(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '公開リンクの再発行は社長・本部のみ行えます' };
  var h = costTransferSupaHeaders_();
  if (!h) return { ok: false, error: 'Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です' };
  var tk = Utilities.getUuid().replace(/-/g, '');
  try {
    var hUpsert = Object.assign({}, h.headers, { Prefer: 'resolution=merge-duplicates' });
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/app_secrets?on_conflict=key', {
      method: 'post', headers: hUpsert, muteHttpExceptions: true,
      payload: JSON.stringify({ key: 'cost_transfer_form_token', value: tk, updated_at: new Date().toISOString() })
    });
    if (res.getResponseCode() >= 300) return { ok: false, error: 'Supabase更新失敗[' + res.getResponseCode() + ']: ' + res.getContentText().slice(0, 200) };
    return { ok: true, token: tk };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}

/* ================== 仕入れ移動：申請の承認フロー（2026-10-05・Supabase直結化） ==================
 * 現場の公開フォーム送信は（ブラウザ→Edge Function経由で）cost_transfer_requestsへpendingで
 * 溜まるだけで、DB_PLには一切触れない。社長・本部がcostTransferApproveで承認して初めて、明細の
 * 品目ごとにcostTransferWriteRow_でDB_PLへ反映される（ここはスプレッドシートのまま・変更なし）。 */
function costTransferRequestsRaw_(filterStatus) {
  var h = costTransferSupaHeaders_();
  if (!h) return [];
  try {
    var qs = 'select=id,submitted_at,transfer_date,from_store,to_store,items,total,note,status,approver,approved_at&order=submitted_at.desc';
    if (filterStatus) qs += '&status=eq.' + encodeURIComponent(filterStatus);
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/cost_transfer_requests?' + qs, { headers: h.headers, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return [];
    var rows = JSON.parse(res.getContentText() || '[]');
    return rows.map(function (r) {
      return {
        id: r.id, submittedAt: r.submitted_at || '', date: r.transfer_date || '',
        fromStore: String(r.from_store || ''), toStore: String(r.to_store || ''),
        items: r.items || [], total: Number(r.total) || 0, note: String(r.note || ''),
        status: String(r.status || 'pending'), approver: String(r.approver || ''), approvedAt: r.approved_at || ''
      };
    });
  } catch (e) { return []; }
}
function costTransferPendingList(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '承認待ち一覧は社長・本部のみ閲覧できます' };
  return { ok: true, rows: costTransferRequestsRaw_('pending') };
}
function costTransferApprove(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '承認は社長・本部のみ行えます' };
  var reqId = String(p.id || '').trim();
  if (!reqId) return { ok: false, error: 'idが指定されていません' };
  var h = costTransferSupaHeaders_();
  if (!h) return { ok: false, error: 'Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です' };
  var target = null;
  var all = costTransferRequestsRaw_();
  for (var i = 0; i < all.length; i++) { if (all[i].id === reqId) { target = all[i]; break; } }
  if (!target) return { ok: false, error: '対象の申請が見つかりません' };
  if (target.status !== 'pending') return { ok: false, error: '既に' + (target.status === 'approved' ? '承認' : '却下') + '済みです' };
  if (!target.items.length) return { ok: false, error: '明細が空です' };
  var writtenIds = [];
  for (var j = 0; j < target.items.length; j++) {
    var it = target.items[j] || {};
    var amt = Math.round(Number(it.unitPrice || 0) * Number(it.qty || 0)) || Number(it.amount) || 0;
    if (!it.name || !(amt > 0)) continue;
    var w = costTransferWriteRow_(target.date, target.fromStore, target.toStore, String(it.name).slice(0, 60), amt);
    if (w.ok) writtenIds.push(w.id);
  }
  if (!writtenIds.length) return { ok: false, error: 'DB_PLへ書き込める明細がありませんでした' };
  // PLへの書き込み（上）は既に完了済み。申請の状態更新がここで失敗しても、二重計上防止のため
  // PL反映自体は取り消さず、「手動確認してください」で管理者に気付けるようにする。
  try {
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/cost_transfer_requests?id=eq.' + encodeURIComponent(reqId), {
      method: 'patch', headers: h.headers, muteHttpExceptions: true,
      payload: JSON.stringify({ status: 'approved', approver: session.name || session.role || '', approved_at: new Date().toISOString() })
    });
    if (res.getResponseCode() >= 300) return { ok: false, error: 'PLへは反映しましたが、申請の状態更新に失敗しました[' + res.getResponseCode() + ']（二重承認しないよう手動確認してください）' };
  } catch (e) {
    return { ok: false, error: 'PLへは反映しましたが、申請の状態更新でエラー: ' + String(e && e.message || e) + '（二重承認しないよう手動確認してください）' };
  }
  try {
    var tkPlA = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
    if (tkPlA) bqSyncPL({ token: tkPlA });
  } catch (eSyncA) { /* 無視 */ }
  return { ok: true, writtenIds: writtenIds };
}
function costTransferReject(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '却下は社長・本部のみ行えます' };
  var reqId = String(p.id || '').trim();
  if (!reqId) return { ok: false, error: 'idが指定されていません' };
  var h = costTransferSupaHeaders_();
  if (!h) return { ok: false, error: 'Script PropertiesにSUPABASE_URL/SUPABASE_SERVICE_KEYが未設定です' };
  var target = null;
  var all = costTransferRequestsRaw_();
  for (var i = 0; i < all.length; i++) { if (all[i].id === reqId) { target = all[i]; break; } }
  if (!target) return { ok: false, error: '対象の申請が見つかりません' };
  if (target.status !== 'pending') return { ok: false, error: '既に処理済みです' };
  var reason = String(p.reason || '').trim().slice(0, 200);
  var payload = { status: 'rejected', approver: session.name || session.role || '', approved_at: new Date().toISOString() };
  if (reason) payload.reject_reason = reason; // 旧シート版はメモ欄に追記で上書きしていたが、専用列に分離（元のメモを壊さない）
  try {
    var res = UrlFetchApp.fetch(h.url + '/rest/v1/cost_transfer_requests?id=eq.' + encodeURIComponent(reqId), {
      method: 'patch', headers: h.headers, muteHttpExceptions: true, payload: JSON.stringify(payload)
    });
    if (res.getResponseCode() >= 300) return { ok: false, error: 'Supabase更新失敗[' + res.getResponseCode() + ']' };
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}

// MF取込マスタの新規マッピングをDB_科目対応へ反映（キー=MF勘定科目×MF補助科目。既存キーは上書き・無ければ追加）。
// mappings=[[mfItem, mfSub, item, sub, cat, exclude], ...]
function mfEnsureCategoryMap_(mappings) {
  if (!mappings || !mappings.length) return;
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_科目対応');
  if (!sh) return;
  var last = sh.getLastRow();
  var rowByKey = {};
  if (last >= 2) {
    sh.getRange(2, 1, last - 1, 6).getValues().forEach(function (r, i) {
      rowByKey[String(r[0]).trim() + '\t' + String(r[1]).trim()] = i + 2;
    });
  }
  var toAppend = [];
  mappings.forEach(function (m) {
    var mfItem = String(m[0] || '').trim(), mfSub = String(m[1] || '').trim();
    if (!mfItem) return;
    var item = String(m[2] || '').trim().slice(0, 60);
    var sub = String(m[3] || '').trim().slice(0, 60);
    var cat = String(m[4] || 'O').trim().toUpperCase();
    if (['S', 'F', 'L', 'A', 'R', 'O', 'X'].indexOf(cat) < 0) cat = 'O';
    var exclude = !!m[5];
    var key = mfItem + '\t' + mfSub;
    var row = [mfItem, mfSub, item, sub, cat, exclude];
    if (rowByKey[key]) sh.getRange(rowByKey[key], 1, 1, 6).setValues([row]);
    else toAppend.push(row);
  });
  if (toAppend.length) sh.getRange(sh.getLastRow() + 1, 1, toAppend.length, 6).setValues(toAppend);
}

// MF取込の確定処理（2026-08-24追加）。プレビューでユーザーが確定した行をDB_PL（＋PL管理システム）へ書き込み、
// 未対応科目の解決結果をDB_科目対応へ・新しい補助科目をDB_補助科目へ学習させる。
// entries=[[ym(YYYY-MM), item, cat, amount, sub], ...]（同一store・複数月・複数科目が混在してよい）
// newMappings=[[mfItem, mfSub, item, sub, cat, exclude], ...] newSubItems=[[item, sub], ...]
function mfConfirmImport(p, session) {
  var isCommon = String(p.store) === '__common__';
  if (isCommon && !isAdmin(session)) return { ok: false, error: '全社共通経費は社長・本部のみ入力できます' };
  var store = isCommon ? '' : String(p.store || '').trim();
  if (!isCommon) {
    if (!store) return { ok: false, error: '店舗が未指定です' };
    if (!scopeAllows_(session, store)) return { ok: false, error: 'この店舗の経費を編集する権限がありません' };
  }
  var entries; try { entries = JSON.parse(p.entries || '[]'); } catch (e) { entries = []; }
  var newMappings; try { newMappings = JSON.parse(p.newMappings || '[]'); } catch (e2) { newMappings = []; }
  var newSubItems; try { newSubItems = JSON.parse(p.newSubItems || '[]'); } catch (e3) { newSubItems = []; }

  var clean = [], keySet = {}, monthSet = {};
  entries.forEach(function (a) {
    var ym = String(a[0] || '').trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    var item = String(a[1] || '').trim().slice(0, 60);
    var cat = String(a[2] || 'O').trim().toUpperCase();
    if (['S', 'F', 'L', 'A', 'R', 'O', 'X'].indexOf(cat) < 0) cat = 'O';
    var amt = Number(a[3]) || 0;
    var sub = String(a[4] || '').trim().slice(0, 60);
    if (!item) return;
    var ymSlash = ym.slice(0, 4) + '/' + ym.slice(5, 7);
    monthSet[ymSlash] = 1;
    keySet[ymSlash + '\t' + item + '\t' + sub] = 1;
    if (amt > 0) clean.push([ymSlash, item, cat, amt, sub]);
  });
  if (clean.length > 500) return { ok: false, error: '一度に確定できるのは500行までです（月・科目を分けて取り込んでください）' };
  if (!clean.length) return { ok: false, error: '確定する行がありません' };

  var todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Tokyo', 'yyyy-MM-dd');
  var memoTag = '[MF取込 ' + todayStr + ']';

  // ① DB_PL：対象キー（年月×店舗×科目×補助科目）に一致する既存行を除去 → 確定分を追加
  var dp = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_PL');
  if (!dp) return { ok: false, error: 'DB_PLシートがありません' };
  var dlast = dp.getLastRow(), keep = [];
  var dlastCol = Math.max(dp.getLastColumn(), 7);
  if (dlast >= 2) {
    dp.getRange(2, 1, dlast - 1, dlastCol).getValues().forEach(function (r) {
      if (r[0] === '' && r[1] === '' && r[2] === '') return;
      var key = ymOf_(r[0]) + '\t' + String(r[2]).trim() + '\t' + String(r[6] || '').trim();
      if (String(r[1]).trim() === store && keySet[key] && String(r[5]) !== PL_AUTO_MEMO) return;
      keep.push(r);
    });
  }
  var out = keep.concat(clean.map(function (a) {
    var y = +a[0].slice(0, 4), mo = +a[0].slice(5, 7);
    return [new Date(y, mo - 1, 1), store, a[1], a[2], a[3], memoTag, a[4]];
  }));
  if (dlast >= 2) dp.getRange(2, 1, dlast - 1, dlastCol).clearContent();
  if (out.length) { dp.getRange(2, 1, out.length, 7).setValues(out); dp.getRange(2, 1, out.length, 1).setNumberFormat('yyyy/m/d'); }
  ensureSubItemMaster_(newSubItems);

  // ② PL管理システム ✍販管費入力：同じキーで差し替え（D列の区分式は触らない）
  var plsys = '';
  try {
    var psh = SpreadsheetApp.openById(PL_SYSTEM_ID).getSheetByName(PL_INPUT_SHEET);
    if (psh) {
      var plStore = isCommon ? '本社・共通' : store;
      var lastR = psh.getLastRow(), nR = Math.max(lastR - 2, 0);
      var A = nR > 0 ? psh.getRange(3, 1, nR, 3).getValues() : [];
      var E = nR > 0 ? psh.getRange(3, 5, nR, 2).getValues() : [];
      var G = nR > 0 ? psh.getRange(3, 7, nR, 1).getValues() : [];
      var keepP = [];
      for (var i = 0; i < nR; i++) {
        if (String(A[i][0]) === '' && String(A[i][2]) === '') continue;
        var keyP = ymOf_(A[i][0]) + '\t' + String(A[i][2]).trim() + '\t' + String(G[i][0] || '').trim();
        if (String(A[i][1]).trim() === plStore && keySet[keyP]) continue;
        keepP.push([A[i][0], A[i][1], A[i][2], E[i][0], E[i][1], G[i][0]]);
      }
      clean.forEach(function (a) { keepP.push([a[0], plStore, a[1], a[3], memoTag, a[4]]); });
      if (nR > 0) { psh.getRange(3, 1, nR, 3).clearContent(); psh.getRange(3, 5, nR, 2).clearContent(); psh.getRange(3, 7, nR, 1).clearContent(); }
      if (keepP.length) {
        psh.getRange(3, 1, keepP.length, 3).setValues(keepP.map(function (r) { return [r[0], r[1], r[2]]; }));
        psh.getRange(3, 5, keepP.length, 2).setValues(keepP.map(function (r) { return [r[3], r[4]]; }));
        psh.getRange(3, 7, keepP.length, 1).setValues(keepP.map(function (r) { return [r[5]]; }));
      }
      plsys = 'PL管理システムにも反映しました';
    } else plsys = 'PL管理システムに「' + PL_INPUT_SHEET + '」シートが見つかりません（DB_PLのみ反映）';
  } catch (e) { plsys = 'PL管理システムへの反映に失敗（DB_PLのみ反映）: ' + String(e && e.message || e); }

  mfEnsureCategoryMap_(newMappings);

  try {
    var tkPl3 = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
    if (tkPl3) bqSyncPL({ token: tkPl3 });
  } catch (eSync3) { /* BQ同期に失敗してもシート保存自体は成功として扱う（次回同期で追いつく） */ }

  return { ok: true, saved: clean.length, months: Object.keys(monthSet).length, plsys: plsys };
}

// 売上・反響の保存：管理シートの💾売上DBへ upsert（キー＝年月×店舗×媒体・同一キーは上書き）。
// 列は既存のまま（年月|店舗|媒体|集客手数料|アクセス数|NET件数|NET人数|TEL件数|TEL人数|総組数|総人数|総売上（円）|入力日|更新日|備考|キー|電話数）。
// ダッシュボードは「電話数」列を電話件数として読むため、TEL件数と同じ値を電話数列にも書いて整合させる。
// ※ダッシュボードの表示項目・予想売上の計算式は変更しない（この関数はシートに値を書くだけ）。
function saveAdSales(p, session) {
  var ym = String(p.ym || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: '対象月が不正です' };
  var dashStore = String(p.store || '').trim();
  if (!dashStore) return { ok: false, error: '店舗が未指定です' };
  if (!adScopeAllows_(session, dashStore)) return { ok: false, error: 'この店舗の売上を編集する権限がありません' };
  var media = String(p.media || '').trim().slice(0, 40);
  if (!media) return { ok: false, error: '媒体を選択してください' };
  var vals; try { vals = JSON.parse(p.values || '{}'); } catch (e) { vals = {}; }
  function n_(k) { var s = String(vals[k] == null ? '' : vals[k]).replace(/[,¥\s]/g, '').trim(); return s === '' ? 0 : (Number(s) || 0); }
  var mss = mgmtOpen();
  if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  mgmtEnsure(mss);   // 電話数列などが無ければ整える
  var sh = mgmtFindTab(mss, /売上DB/);
  if (!sh) return { ok: false, error: '管理シートに💾売上DBタブが見つかりません' };
  // 見出し行を検出し、列位置を名前で解決（A列が空でB列始まりのレイアウトに対応）
  var scanR = Math.min(sh.getLastRow(), 8), scanC = Math.max(sh.getLastColumn(), 18);
  var grid = sh.getRange(1, 1, scanR, scanC).getValues();
  var hr = -1;
  for (var r = 0; r < grid.length; r++) { if (grid[r].join(',').indexOf('アクセス') >= 0) { hr = r + 1; break; } }
  if (hr < 0) return { ok: false, error: '💾売上DBの見出し行（アクセス数）が見つかりません' };
  var H = grid[hr - 1].map(function (h) { return String(h).trim(); });
  function ci(names) {
    for (var i = 0; i < names.length; i++) { var e = H.indexOf(names[i]); if (e >= 0) return e + 1; }
    for (var j = 0; j < names.length; j++) { for (var c = 0; c < H.length; c++) { if (H[c].indexOf(names[j]) >= 0) return c + 1; } }
    return -1;
  }
  var col = {
    ym: ci(['年月']), store: ci(['店舗']), media: ci(['媒体']), fee: ci(['集客手数料']),
    access: ci(['アクセス数', 'アクセス']), netGrp: ci(['NET件数']), netPpl: ci(['NET人数']),
    telCnt: ci(['TEL件数']), telPpl: ci(['TEL人数']), totGrp: ci(['総組数']), totPpl: ci(['総人数']),
    totSales: ci(['総売上（円）', '総売上']), inDate: ci(['入力日']), upDate: ci(['更新日']),
    memo: ci(['備考']), key: ci(['キー']), tel2: ci(['電話数'])
  };
  if (col.ym < 0 || col.store < 0 || col.media < 0) return { ok: false, error: '💾売上DBの列（年月・店舗・媒体）が見つかりません' };
  var ymSlash = ym.slice(0, 4) + '/' + ym.slice(5, 7);
  var store = mgmtStoreName_(mss, dashStore);
  var last = sh.getLastRow(), found = -1;
  if (last > hr) {
    var v = sh.getRange(hr + 1, 1, last - hr, sh.getLastColumn()).getValues();
    for (var i = 0; i < v.length; i++) {
      var rr = v[i];
      if (String(rr[col.ym - 1]) === '' && String(rr[col.store - 1]) === '') continue;
      if (ymOf_(rr[col.ym - 1]) === ymSlash && storeKey_(rr[col.store - 1]) === storeKey_(store) &&
          String(rr[col.media - 1]).trim() === media) { found = hr + 1 + i; break; }
    }
  }
  var now = new Date();
  var key = ymSlash + '_' + store + '_' + media;
  var telCnt = n_('telCnt');
  // 書き込む値（列が存在するものだけ）
  var put = [
    [col.fee, n_('fee'), '#,##0'], [col.access, n_('access'), '#,##0'],
    [col.netGrp, n_('netGrp'), '#,##0'], [col.netPpl, n_('netPpl'), '#,##0'],
    [col.telCnt, telCnt, '#,##0'], [col.telPpl, n_('telPpl'), '#,##0'],
    [col.totGrp, n_('totGrp'), '#,##0'], [col.totPpl, n_('totPpl'), '#,##0'],
    [col.totSales, n_('totSales'), '#,##0'], [col.tel2, telCnt, '#,##0'],
    [col.upDate, now, 'yyyy/mm/dd'], [col.key, key, null]
  ];
  var row = found;
  if (row < 0) {   // 新規追加：まずキー列を書いてから各値
    row = sh.getLastRow() + 1;
    sh.getRange(row, col.ym).setValue(ymSlash);
    sh.getRange(row, col.store).setValue(store);
    sh.getRange(row, col.media).setValue(media);
    if (col.inDate > 0) sh.getRange(row, col.inDate).setValue(now).setNumberFormat('yyyy/mm/dd');
  }
  put.forEach(function (a) {
    if (a[0] > 0) { var rg = sh.getRange(row, a[0]); rg.setValue(a[1]); if (a[2]) rg.setNumberFormat(a[2]); }
  });
  return { ok: true, updated: found > 0, row: row, store: store, media: media };
}

// 予約CSVの取込：管理シートの💾予約DBへ追記。rows=[[予約No,来店日,来店時間,人数,ステータス,受付窓口,作成日,作成時間],...]
// 重複判定＝店舗＋来店日＋来店時間＋人数＋受付窓口＋作成日＋作成時間の全一致（同じCSVを2回取り込んでも安全）。
function importReservations(p, session) {
  var dashStore = String(p.store || '').trim();
  if (!dashStore) return { ok: false, error: '店舗が未指定です' };
  if (!scopeAllows_(session, dashStore)) return { ok: false, error: 'この店舗の予約を取り込む権限がありません' };
  var rows; try { rows = JSON.parse(p.rows || '[]'); } catch (e) { rows = []; }
  if (!rows.length) return { ok: false, error: '取込対象の行がありません' };
  if (rows.length > 5000) return { ok: false, error: '一度に取り込めるのは5000行までです' };
  var mss = mgmtOpen();
  if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  if (mss) mgmtEnsure(mss);   // 💾予約DBが無ければ雛形を自動作成
  var sh = mgmtFindTab(mss, /予約DB|予約明細|予約一覧/);
  if (!sh) return { ok: false, error: '管理シートに💾予約DBタブが見つかりません' };
  // ヘッダー行と列位置を名前で解決
  var scan = sh.getRange(1, 1, Math.min(sh.getLastRow(), 6), Math.max(sh.getLastColumn(), 9)).getValues();
  var hr = -1;
  for (var r = 0; r < scan.length; r++) { if (scan[r].join(',').indexOf('来店日') >= 0) { hr = r + 1; break; } }
  if (hr < 0) return { ok: false, error: '💾予約DBの見出し行（来店日）が見つかりません' };
  var H = sh.getRange(hr, 1, 1, sh.getLastColumn()).getValues()[0].map(function (h) { return String(h).trim(); });
  function ci(kws) { for (var k = 0; k < kws.length; k++) { var i2 = H.indexOf(kws[k]); if (i2 >= 0) return i2 + 1; } for (var k2 = 0; k2 < kws.length; k2++) { for (var c = 0; c < H.length; c++) { if (H[c].indexOf(kws[k2]) >= 0) return c + 1; } } return -1; }
  var col = { st: ci(['店舗名', '店舗']), no: ci(['予約No', '予約番号']), d: ci(['来店日']), tm: ci(['来店時間']), n: ci(['人数']), stat: ci(['ステータス']), win: ci(['受付窓口', '経路', '媒体']), cd: ci(['作成日']), ct: ci(['作成時間', '作成時刻']) };
  if (col.st < 0 || col.d < 0) return { ok: false, error: '💾予約DBの列（店舗名・来店日）が見つかりません' };
  var store = mgmtStoreName_(mss, dashStore);
  var tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  function dstr(v) {
    if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
    var m = String(v).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    return m ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) : String(v).trim();
  }
  function tstr(v) { if (v instanceof Date) return Utilities.formatDate(v, tz, 'H:mm'); var m = String(v).match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) + ':' + m[2] : String(v).trim(); }
  // 既存キー（店舗＋来店日＋来店時間＋人数＋受付窓口＋作成日＋作成時間）
  var last = sh.getLastRow(), exist = {};
  if (last > hr) {
    var vAll = sh.getRange(hr + 1, 1, last - hr, sh.getLastColumn()).getValues();
    for (var i = 0; i < vAll.length; i++) {
      var rr = vAll[i]; if (String(rr[col.st - 1]) === '' && String(rr[col.d - 1]) === '') continue;
      exist[storeKey_(rr[col.st - 1]) + '|' + dstr(rr[col.d - 1]) + '|' + tstr(rr[col.tm - 1]) + '|' + (Number(rr[col.n - 1]) || 0) + '|' + String(rr[col.win - 1] || '').trim() + '|' + dstr(rr[col.cd - 1]) + '|' + tstr(rr[col.ct - 1])] = 1;
    }
  }
  var width = sh.getLastColumn(), outRows = [], dup = 0;
  rows.forEach(function (a) {
    var d = String(a[1] || '').trim(); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    var tm = String(a[2] || '').trim(), n = Number(a[3]) || 0, stat = String(a[4] || '').trim();
    var win = String(a[5] || '').trim(), cd = String(a[6] || '').trim(), ct = String(a[7] || '').trim();
    var key = storeKey_(store) + '|' + d + '|' + tstr(tm) + '|' + n + '|' + win + '|' + dstr(cd) + '|' + tstr(ct);
    if (exist[key]) { dup++; return; }
    exist[key] = 1;
    var row = []; for (var c = 0; c < width; c++) row.push('');
    row[col.st - 1] = store;
    if (col.no > 0) row[col.no - 1] = String(a[0] || '').trim();
    row[col.d - 1] = d;
    if (col.tm > 0) row[col.tm - 1] = tm;
    if (col.n > 0) row[col.n - 1] = n;
    if (col.stat > 0) row[col.stat - 1] = stat;
    if (col.win > 0) row[col.win - 1] = win;
    if (col.cd > 0) row[col.cd - 1] = cd;
    if (col.ct > 0) row[col.ct - 1] = ct;
    outRows.push(row);
  });
  if (outRows.length) sh.getRange(sh.getLastRow() + 1, 1, outRows.length, width).setValues(outRows);
  return { ok: true, added: outRows.length, dup: dup, store: store };
}

/* ---- 単価設定（⚙単価設定）のダッシュボードからの編集 ----
 * 2026-08-30追加。これまで「⚙単価設定」タブはユーザーがスプレッドシートを直接編集する運用
 * だったが、ユーザーから「スプレッドシートではなくダッシュボード上で設定できるようにしてほしい」
 * と依頼があり追加。保存先は従来どおり同じ⚙単価設定タブ（＝新しいデータ源は増やさない。
 * getData()のMGMT_TABS経由でこれまでどおりD.tanka等に反映される）。 */
// 店舗が空欄（＝全店共通）の行は社長・本部のみ編集可、店舗が指定されていればその店舗の担当者も編集可
function tankaEditAllowed_(session, store) {
  if (!store) return isAdmin(session);
  return scopeAllows_(session, store);
}
function saveTanka(p, session) {
  var store = String(p.store || '').trim();
  var media = String(p.media || '').trim();
  var price = Number(p.price);
  if (!(price > 0)) return { ok: false, error: '設定単価は1以上の数字で入力してください' };
  var avg = Number(p.avg) || 0;
  var cvRaw = Number(p.cv) || 0;
  var cv = cvRaw >= 1 ? cvRaw / 100 : cvRaw; // 30 でも 0.3 でもOK（30以上=%表記とみなす）
  var memo = String(p.memo || '').trim();
  var oldStore = String(p.oldStore || '').trim();
  var oldMedia = String(p.oldMedia || '').trim();
  if (!tankaEditAllowed_(session, store)) return { ok: false, error: '全店共通の単価設定は社長・本部のみ編集できます' };
  if (oldStore && oldStore !== store && !tankaEditAllowed_(session, oldStore)) return { ok: false, error: '元の店舗の単価設定を編集する権限がありません' };
  var mss = mgmtOpen(); if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  mgmtEnsure(mss);
  var sh = mgmtFindTab(mss, /単価設定/); if (!sh) return { ok: false, error: '⚙単価設定タブが見つかりません' };
  var last = sh.getLastRow(), found = -1;
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 2).getValues();
    for (var i = 0; i < vals.length; i++) {
      if (String(vals[i][0] || '').trim() === oldStore && String(vals[i][1] || '').trim() === oldMedia) { found = i + 2; break; }
    }
  }
  var row = [store, media, price, avg || '', cv || '', memo];
  var target = found > 0 ? found : sh.getLastRow() + 1;
  sh.getRange(target, 1, 1, 6).setValues([row]);
  return { ok: true };
}
function deleteTanka(p, session) {
  var store = String(p.store || '').trim();
  var media = String(p.media || '').trim();
  if (!tankaEditAllowed_(session, store)) return { ok: false, error: 'この単価設定を削除する権限がありません' };
  var mss = mgmtOpen(); if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  var sh = mgmtFindTab(mss, /単価設定/); if (!sh) return { ok: false, error: '⚙単価設定タブが見つかりません' };
  var last = sh.getLastRow();
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 2).getValues();
    for (var i = 0; i < vals.length; i++) {
      if (String(vals[i][0] || '').trim() === store && String(vals[i][1] || '').trim() === media) { sh.deleteRow(i + 2); return { ok: true }; }
    }
  }
  return { ok: false, error: '該当の設定が見つかりませんでした（既に削除済みかもしれません）' };
}

// ================== 媒体手数料設定（A-6 Phase2・2026-08-31追加） ==================
// 参照モック`docs/mockups/NStyle_統合ポータル_予約管理_UI_v3`v3.1の「予約媒体・手数料設定」モーダル。
// 計算方式=予約売上×手数料率／予約人数×単価／予約件数×単価／固定費、のいずれか。
// 対象店舗が空欄＝全店（saveTanka/deleteTankaと同じ「店舗×媒体」キー設計・同じ権限方式を踏襲）。
var MEDIA_FEE_METHODS = ['予約売上 × 手数料率', '予約人数 × 単価', '予約件数 × 単価', '固定費'];
function saveMediaFee(p, session) {
  var media = String(p.media || '').trim();
  if (!media) return { ok: false, error: '媒体を選択してください' };
  var method = String(p.method || '').trim();
  if (MEDIA_FEE_METHODS.indexOf(method) < 0) return { ok: false, error: '計算方式が不正です' };
  var value = String(p.value || '').trim();
  if (!value) return { ok: false, error: '手数料率／単価を入力してください' };
  var store = String(p.store || '').trim();
  var plan = String(p.plan || '').trim();
  var memo = String(p.memo || '').trim();
  var oldMedia = String(p.oldMedia || '').trim() || media;
  var oldStore = String(p.oldStore || '').trim();
  if (!tankaEditAllowed_(session, store)) return { ok: false, error: '全店共通の手数料設定は社長・本部のみ編集できます' };
  if (oldStore && oldStore !== store && !tankaEditAllowed_(session, oldStore)) return { ok: false, error: '元の店舗の手数料設定を編集する権限がありません' };
  var mss = mgmtOpen(); if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  mgmtEnsure(mss);
  var sh = mgmtFindTab(mss, /媒体手数料設定/); if (!sh) return { ok: false, error: '⚙媒体手数料設定タブが見つかりません' };
  var last = sh.getLastRow(), found = -1;
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 4).getValues();
    for (var i = 0; i < vals.length; i++) {
      if (String(vals[i][0] || '').trim() === oldMedia && String(vals[i][3] || '').trim() === oldStore) { found = i + 2; break; }
    }
  }
  var row = [media, method, value, store, plan, memo];
  var target = found > 0 ? found : sh.getLastRow() + 1;
  sh.getRange(target, 1, 1, 6).setValues([row]);
  return { ok: true };
}
function deleteMediaFee(p, session) {
  var media = String(p.media || '').trim();
  var store = String(p.store || '').trim();
  if (!tankaEditAllowed_(session, store)) return { ok: false, error: 'この手数料設定を削除する権限がありません' };
  var mss = mgmtOpen(); if (!mss) return { ok: false, error: '管理シートを開けません（MGMT_SHEET_ID）' };
  var sh = mgmtFindTab(mss, /媒体手数料設定/); if (!sh) return { ok: false, error: '⚙媒体手数料設定タブが見つかりません' };
  var last = sh.getLastRow();
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 4).getValues();
    for (var i = 0; i < vals.length; i++) {
      if (String(vals[i][0] || '').trim() === media && String(vals[i][3] || '').trim() === store) { sh.deleteRow(i + 2); return { ok: true }; }
    }
  }
  return { ok: false, error: '該当の設定が見つかりませんでした（既に削除済みかもしれません）' };
}

// ================== イベント自動取得（横浜アリーナ等） ==================
// 会場名→対象店舗（DB_会場店舗）を引く。無ければ空文字（＝全店向け扱い）。
function venueStores_(ss, venue) {
  var sh = ss.getSheetByName('DB_会場店舗');
  if (!sh || sh.getLastRow() < 2) return '';
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
  for (var i = 0; i < v.length; i++) {
    if (String(v[i][0]).trim() === String(venue).trim()) return String(v[i][1] || '').trim();
  }
  return '';
}
// ns-daily-import の arena-events タスクから呼ばれる。会場・取得月・イベント配列を受け取り、
// DB_会場店舗で対象店舗を自動付与して DB_イベント を差し替える（自動行=ya_接頭辞。手動行は保持）。
function saveArenaEvents(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String(p.token) !== tk) return { ok: false, error: 'unauthorized' };
  setupIfNeeded(); // DB_イベント / DB_会場店舗 の存在を保証
  var venue = String(p.venue || '').trim() || '横浜アリーナ';
  var months, events;
  try { months = JSON.parse(p.months || '[]'); events = JSON.parse(p.events || '[]'); }
  catch (e) { return { ok: false, error: 'bad json' }; }
  var monthSet = {}; months.forEach(function (m) { monthSet[m] = 1; });
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var stores = venueStores_(ss, venue);
  var PFX = 'ya_';
  // 新イベント行（IDは日付+名前ハッシュで安定＝毎回同じ→冪等）
  var newIds = {}, rows = events.map(function (e) {
    var dt = String(e.date).split('-');
    var id = PFX + dt.join('') + '_' + md5Hex_(String(e.name)).slice(0, 6);
    newIds[id] = 1;
    return [id, new Date(+dt[0], +dt[1] - 1, +dt[2]), String(e.name), venue, stores, '自動取得'];
  });
  var ev = ss.getSheetByName('DB_イベント');
  var last = ev.getLastRow(), keep = [], removed = 0;
  if (last >= 2) ev.getRange(2, 1, last - 1, 6).getValues().forEach(function (r) {
    if (r[0] === '') return;
    var id = String(r[0]);
    if (id.indexOf(PFX) !== 0 || String(r[3]).trim() !== venue) { keep.push(r); return; }   // 手動イベント＋他会場の自動行は常に保持（会場ごとに独立更新）
    var d = (r[1] instanceof Date) ? r[1] : new Date(r[1]);
    var ym = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2);
    if (!monthSet[ym]) { keep.push(r); return; }                // 取得範囲外の自動行は歴史として保持
    if (!newIds[id]) removed++;                                 // 取得範囲内だが今回無い＝掲載終了→削除
  });
  var out = keep.concat(rows);
  if (last >= 2) ev.getRange(2, 1, last - 1, 6).clearContent();
  if (out.length) { ev.getRange(2, 1, out.length, 6).setValues(out); ev.getRange(2, 2, out.length, 1).setNumberFormat('yyyy/m/d'); }
  return { ok: true, upserted: rows.length, removed: removed, stores: stores ? stores.split(/[,、]/).map(function (s) { return s.trim(); }).filter(Boolean) : [] };
}

// ================== タスクキュー（スマホ→Mac側の取込タスク依頼） ==================
// ns-daily-import側で実行できるタスクの許可リスト（config.js/lark-listener.jsの一覧と合わせる。
// 新タスクを追加したら、あちら側と一緒にここにも追記すること）
var QUEUE_TASKS = [
  { key: 'smaregi-payroll',      label: 'スマレジ人件費' },
  { key: 'zeroregi-akihabara',   label: 'ZeroRegi売上(秋葉原)' },
  { key: 'infomart-siire',       label: 'インフォマート仕入れ' },
  { key: 'dinii-media',          label: 'Dinii媒体別' },
  { key: 'dinii-orders',         label: 'Dinii注文明細' },
  { key: 'dinii-questionnaire',  label: 'Diniiアンケート' },
  { key: 'dinii-payment-ns',     label: 'Dinii支払い(NS)' },
  { key: 'dinii-payment-nstyle', label: 'Dinii支払い(N-Style)' },
  { key: 'arena-events',         label: '横浜アリーナ イベント' },
];
function queueTaskLabel_(key) { for (var i = 0; i < QUEUE_TASKS.length; i++) if (QUEUE_TASKS[i].key === key) return QUEUE_TASKS[i].label; return key; }

// スマホ側：タスクを依頼（TASK_QUEUE_TOKEN認証）。許可リスト外のタスク名は拒否。
function queueTask(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('TASK_QUEUE_TOKEN');
  if (!tk || String(p.token) !== tk) return { ok: false, error: 'unauthorized' };
  var key = String(p.task || '').trim();
  var allowed = QUEUE_TASKS.some(function (t) { return t.key === key; });
  if (!allowed) return { ok: false, error: '不明なタスク: ' + key };
  setupIfNeeded(); // DB_タスクキューの存在を保証
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_タスクキュー');
  var id = Utilities.getUuid().slice(0, 8);
  sh.appendRow([id, key, new Date(), 'pending', '', '']);
  var r = sh.getLastRow();
  sh.getRange(r, 3).setNumberFormat('yyyy/m/d h:mm:ss');
  return { ok: true, id: id, label: queueTaskLabel_(key) };
}
// スマホ側：直近の依頼状況を返す（結果画面用）。最新10件。
function queueStatus(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('TASK_QUEUE_TOKEN');
  if (!tk || String(p.token) !== tk) return { ok: false, error: 'unauthorized' };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_タスクキュー');
  if (!sh || sh.getLastRow() < 2) return { ok: true, items: [] };
  var last = sh.getLastRow();
  var n = Math.min(10, last - 1);
  var vals = sh.getRange(last - n + 1, 1, n, 6).getValues();
  var items = vals.map(function (r) {
    return { id: r[0], task: r[1], label: queueTaskLabel_(r[1]), at: r[2] instanceof Date ? r[2].toISOString() : String(r[2]), status: r[3], doneAt: r[4] instanceof Date ? r[4].toISOString() : String(r[4] || ''), result: String(r[5] || '') };
  }).reverse();
  return { ok: true, items: items };
}
// Mac側：未処理(pending)を受領してprocessingに変え、そのリストを返す（BQ_LOAD_TOKEN認証）。
// 受領と同時に状態を変えるので、同じ依頼を二重に拾うことはない。
function pendingTasks(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String(p.token) !== tk) return { ok: false, error: 'unauthorized' };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_タスクキュー');
  if (!sh || sh.getLastRow() < 2) return { ok: true, tasks: [] };
  var last = sh.getLastRow();
  var vals = sh.getRange(2, 1, last - 1, 6).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][3]) !== 'pending') continue;
    sh.getRange(i + 2, 4).setValue('processing');
    out.push({ id: vals[i][0], task: vals[i][1] });
  }
  return { ok: true, tasks: out };
}
// Mac側：実行結果を報告（BQ_LOAD_TOKEN認証）
function ackTask(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String(p.token) !== tk) return { ok: false, error: 'unauthorized' };
  var id = String(p.id || '').trim(); if (!id) return { ok: false, error: 'idが必要です' };
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_タスクキュー');
  var last = sh.getLastRow();
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 1).getValues();
    for (var i = 0; i < vals.length; i++) {
      if (String(vals[i][0]) === id) {
        var row = i + 2;
        sh.getRange(row, 4).setValue(String(p.status === 'failed' ? 'failed' : 'done'));
        sh.getRange(row, 5).setValue(new Date());
        sh.getRange(row, 5).setNumberFormat('yyyy/m/d h:mm:ss');
        sh.getRange(row, 6).setValue(String(p.summary || '').slice(0, 500));
        return { ok: true };
      }
    }
  }
  return { ok: false, error: '該当タスクが見つかりません' };
}

// ================== 週報（提出・フィードバック・招待） ==================
// 週の区切りは「火曜〜翌月曜」。分析用の月内ブロック週（1-7日…）とは別物なので混同しないこと。
// 締切: 提出＝週明け火曜16:00 ／ フィードバック＝水曜16:00
var WEEKLY_DUE_HOUR = 16;

// 任意の日付を含む「火曜始まりの週」の火曜日を返す
function weekStartTue_(d) {
  var x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  var diff = (x.getDay() - 2 + 7) % 7;   // 火曜=2
  x.setDate(x.getDate() - diff);
  return x;
}
function ymd_(d) {
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
}
function parseYmd_(s) {
  var m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}
function sheetOrCreate_(name, headers, note) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#efe9dd');
    if (note) sh.getRange('A1').setNote(note);
    sh.setFrozenRows(1); sh.setColumnWidths(1, headers.length, 140);
  }
  return sh;
}
function weeklySheets_() {
  return {
    rep: sheetOrCreate_('DB_週報', ['ID', '週開始日(火)', '投稿者ID', '投稿者名', '店舗', '役職', '提出日時', '更新日時'],
      '週報の提出記録（1行=1提出）。ダッシュボードの「週報」タブから投稿されます。手で編集しないでください。'),
    ans: sheetOrCreate_('DB_週報回答', ['週報ID', '表示順', '項目名', '回答'],
      '週報の各項目の回答（縦持ち）。フォーマットを変えたい場合は DB_週報テンプレート を編集してください。'),
    fb: sheetOrCreate_('DB_週報FB', ['ID', '週報ID', '投稿者ID', '投稿者名', '本文', '日時'],
      '週報へのフィードバック。1つの週報に複数人が書けます。'),
    inv: sheetOrCreate_('DB_招待', ['トークン', '権限', '役職', '担当店舗', '発行者', '発行日時', '有効期限', '使用済み', '使用者ID'],
      'アカウント招待リンク。発行はダッシュボードのアカウント管理から。使用済み=TRUE の行は再利用できません。')
  };
}
// テンプレート（社長が自由に編集する場所）。無ければ初期サンプルを入れて作る。
// 役職・権限ごとの「表示タブ / 使える機能」の既定を置く場所。
// ここを編集すれば、コードを変えずに全員へ反映される（アカウント個別の上書きより弱い）。
function roleDefSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('DB_権限定義');
  if (!sh) {
    sh = ss.insertSheet('DB_権限定義');
    sh.getRange(1, 1, 1, 4).setValues([['区分', '名称', '表示するタブ', '使える機能']])
      .setFontWeight('bold').setBackground('#efe9dd');
    var T = 'ダッシュボード,目標管理,推移分析,明細分析,PL（損益）,入金管理,広告管理,口コミ,週報,週報管理,AI検索';
    var ALL = '口座CSVを取込,経費を入力,広告費を入力,売上を入力,予約CSVを取込';
    sh.getRange(2, 1, 6, 4).setValues([
      ['権限', '社長',        T + ',アカウント管理', ALL],
      ['権限', '本部',        T + ',アカウント管理', ALL],
      ['権限', 'マネージャー', T,                    'なし'],
      ['権限', '店舗',        'ダッシュボード,目標管理,推移分析,明細分析,入金管理,口コミ,週報,AI検索', 'なし'],
      ['役職', '店長',        '', ''],
      ['役職', '社員',        '', ''],
    ]);
    sh.getRange('A1').setNote(
      '役職・権限ごとの既定値。空欄の行は上の「権限」の既定に従います。\n' +
      '・区分=権限（社長/本部/マネージャー/店舗/外販）または 役職（店長/社員 など任意）\n' +
      '・役職の行を書くと、その役職の人は権限より優先してこの設定になります\n' +
      '・使える機能に「なし」と書くと1つも使えません（空欄＝上位の既定に従う）\n' +
      '・アカウント個別に設定した内容は、このシートより優先されます');
    sh.setFrozenRows(1); sh.setColumnWidths(1, 2, 110); sh.setColumnWidth(3, 380); sh.setColumnWidth(4, 300);
  }
  return sh;
}
function weeklyTemplateSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('DB_週報テンプレート');
  if (!sh) {
    sh = ss.insertSheet('DB_週報テンプレート');
    sh.getRange(1, 1, 1, 5).setValues([['役職', '表示順', '項目名', '入力形式', '必須']])
      .setFontWeight('bold').setBackground('#efe9dd');
    sh.getRange(2, 1, 7, 5).setValues([
      ['店長', 1, '今週の振り返り（できたこと）', '長文', 'TRUE'],
      ['店長', 2, '課題・うまくいかなかったこと', '長文', 'TRUE'],
      ['店長', 3, '来週の重点KPI', '短文', 'TRUE'],
      ['店長', 4, '来週やること（タスク）', '長文', 'TRUE'],
      ['社員', 1, '今週やったこと', '長文', 'TRUE'],
      ['社員', 2, '来週やること', '長文', 'TRUE'],
      ['社員', 3, '困っていること・相談したいこと', '長文', 'FALSE'],
    ]);
    sh.getRange('A1').setNote('週報のフォーマット。行を足す/消す/並べ替えるだけでダッシュボードの入力欄が変わります（再デプロイ不要）。役職はアカウントの「役職」と一致させてください。入力形式は 長文/短文/数値。');
    sh.setFrozenRows(1); sh.setColumnWidths(1, 5, 150); sh.setColumnWidth(3, 260);
  }
  return sh;
}

// 週報を保存（同じ人・同じ週なら上書き）
function saveWeekly(p, session) {
  var week = String(p.week || '').trim();
  if (!parseYmd_(week)) return { ok: false, error: '週の指定が不正です' };
  var answers = p.answers;
  if (typeof answers === 'string') { try { answers = JSON.parse(answers); } catch (e) { answers = null; } }
  if (!answers || !answers.length) return { ok: false, error: '回答がありません' };

  var sh = weeklySheets_();
  var now = new Date();
  var last = sh.rep.getLastRow();
  var id = '', row = -1, submittedAt = now;
  if (last >= 2) {
    var vals = sh.rep.getRange(2, 1, last - 1, 3).getValues();
    for (var i = 0; i < vals.length; i++) {
      // 同じ投稿者＆同じ週の行があれば更新（二重投稿を防ぐ）
      if (String(vals[i][2]).trim() === session.id && ymd_(new Date(vals[i][1])) === week) {
        id = String(vals[i][0]).trim(); row = i + 2;
        submittedAt = sh.rep.getRange(row, 7).getValue() || now;
        break;
      }
    }
  }
  if (!id) id = Utilities.getUuid().slice(0, 12);
  var rec = [id, parseYmd_(week), session.id, session.name || session.id,
             String(p.store || session.stores || ''), String(p.position || session.position || ''), submittedAt, now];
  var target = row > 0 ? row : sh.rep.getLastRow() + 1;
  sh.rep.getRange(target, 1, 1, 8).setValues([rec]);
  sh.rep.getRange(target, 2).setNumberFormat('yyyy/m/d');

  // 回答は入れ替え（この週報IDの既存行を消してから書き直す）
  var aLast = sh.ans.getLastRow();
  if (aLast >= 2) {
    var aVals = sh.ans.getRange(2, 1, aLast - 1, 1).getValues();
    for (var j = aVals.length - 1; j >= 0; j--) if (String(aVals[j][0]).trim() === id) sh.ans.deleteRow(j + 2);
  }
  var rows = answers.map(function (a, idx) {
    return [id, Number(a.order || idx + 1), String(a.label || ''), String(a.value == null ? '' : a.value)];
  });
  if (rows.length) sh.ans.getRange(sh.ans.getLastRow() + 1, 1, rows.length, 4).setValues(rows);
  return { ok: true, id: id };
}

// フィードバックを追加
function saveFeedback(p, session) {
  var reportId = String(p.reportId || '').trim();
  var body = String(p.body || '').trim();
  if (!reportId || !body) return { ok: false, error: '対象の週報と本文が必要です' };
  var sh = weeklySheets_();
  sh.fb.appendRow([Utilities.getUuid().slice(0, 12), reportId, session.id, session.name || session.id, body, new Date()]);
  return { ok: true };
}

// ---- 招待リンク ----
function createInvite(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '招待リンクの発行権限がありません' };
  var role = String(p.role || '').trim();
  if (['社長', '本部', 'マネージャー', '店舗', '外販'].indexOf(role) < 0) return { ok: false, error: '権限の指定が不正です' };
  var days = Number(p.days || 7); if (!(days > 0 && days <= 60)) days = 7;
  // 1リンク＝1人しか登録できないため、同じ条件で複数人ぶん欲しい場合は count でまとめて発行する
  var count = Number(p.count || 1); if (!(count >= 1 && count <= 20)) count = 1;
  var exp = new Date(); exp.setDate(exp.getDate() + days);
  var sh = weeklySheets_();
  var now = new Date(), tokens = [], rows = [];
  for (var i = 0; i < count; i++) {
    var token = Utilities.getUuid().replace(/-/g, '');   // 32桁・推測不可
    tokens.push(token);
    rows.push([token, role, String(p.position || ''), String(p.stores || ''), session.id, now, exp, 'FALSE', '']);
  }
  sh.inv.getRange(sh.inv.getLastRow() + 1, 1, rows.length, 9).setValues(rows);
  return { ok: true, tokens: tokens, token: tokens[0], expires: ymd_(exp) };
}
// トークンの中身を返す（未ログインで呼ばれる。権限・役職・店舗だけ返し、他の情報は一切返さない）
function checkInvite(p) {
  var token = String(p.token || '').trim();
  if (!token) return { ok: false, error: 'リンクが不正です' };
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
// 招待リンクから従業員が自分でアカウントを作る（未ログインで呼ばれる）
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

  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('アカウント');
  sh.getRange(sh.getLastRow() + 1, 1, 1, 10).setValues([[
    id, pwEncode_(pw), name, chk.role, chk.stores, 'TRUE', '招待リンクから登録', '', '', chk.position
  ]]);
  // トークンを使用済みにする（1回きり）
  var ish = weeklySheets_().inv;
  var last = ish.getLastRow();
  var vals = ish.getRange(2, 1, last - 1, 1).getValues();
  for (var j = 0; j < vals.length; j++) {
    if (String(vals[j][0]).trim() === token) { ish.getRange(j + 2, 8).setValue('TRUE'); ish.getRange(j + 2, 9).setValue(id); break; }
  }
  return { ok: true };
}

// ================== 入金備考（DB_入金備考） ==================
// 日別入金明細の各行に付けるメモ。日付×店舗で1つ。社長・本部のみ編集できる。
// 「DB_」始まりなので再デプロイ不要で配信される（雛形の自動生成のみ再デプロイ要）。
function depNoteSheet_() {
  return sheetOrCreate_('DB_入金備考', ['日付', '店舗', '備考', '更新者', '更新日時'],
    '入金管理の日別明細に表示されるメモ。日付×店舗で1件。ダッシュボードの入金管理タブ（社長・本部のみ）から入力します。');
}
function saveDepNote(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '入金の備考は社長・本部のみ編集できます' };
  var date = String(p.date || '').trim();
  var store = String(p.store || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !store) return { ok: false, error: '日付と店舗が必要です' };
  var note = String(p.note == null ? '' : p.note);
  var sh = depNoteSheet_();
  var d = date.split('-');
  var dateVal = new Date(Number(d[0]), Number(d[1]) - 1, Number(d[2]));
  var last = sh.getLastRow(), found = -1;
  if (last >= 2) {
    var vals = sh.getRange(2, 1, last - 1, 2).getValues();
    for (var i = 0; i < vals.length; i++) {
      var rd = vals[i][0] ? ymd_(new Date(vals[i][0])) : '';
      if (rd === date && String(vals[i][1]).trim() === store) { found = i + 2; break; }
    }
  }
  if (!note) {
    // 空で保存＝削除
    if (found > 0) sh.deleteRow(found);
    return { ok: true, deleted: true };
  }
  var row = [dateVal, store, note, session.name || session.id, new Date()];
  var target = found > 0 ? found : sh.getLastRow() + 1;
  sh.getRange(target, 1, 1, 5).setValues([row]);
  sh.getRange(target, 1).setNumberFormat('yyyy/m/d');
  return { ok: true };
}

// ================== 現金売上の月次照合（レジ再取得 vs 支払いDB） ==================
// 2026-09-26 追加（ユーザー要望: 毎月3日に前月の現金売上をレジ側で取り直して管理システムと店舗×日で照合し、
// ずれていればレジの正しい値へ管理システム側を修正できるようにする）。売上DB「支払いDB」は
// 全12店舗の現金売上の正本（Dinii=支払い取込、秋葉原=ZeroRegi日別売上取込の両方がここへ入る）。
// 列: 店舗名,営業日,店内客数,店内組数,店外客数,店外組数,純売上,支払合計,現金,ポイント,クレジット,電子マネー,
//     掛売,商品券,QR決済,モバイル決済,キャンペーン,その他（=18列。データは3行目から＝1行目説明・2行目見出し）。
// 呼び出し元: ns-daily-import（lib/cash-recon.js・lib/cash-fix.js）。BQ_LOAD_TOKEN認証・ログイン不要。
// 書き換え後は呼び出し側が rebuildAnalysis（分析_日別店舗の再生成）と bqSyncSales（BQミラー）を続けて呼ぶ。
var CASH_RECON_SHEET_ = '支払いDB';
var CASH_RECON_LOG_SHEET_ = '支払い修正ログ';
function cashReconAuth_(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  return !!tk && String((p || {}).token || '').trim() === String(tk).trim();
}
function cashReconYmd_(v) {
  if (Object.prototype.toString.call(v) === '[object Date]') return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd');
  var m = String(v == null ? '' : v).trim().match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
  return m ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) : '';
}
function cashReconNum_(v) {
  var n = Number(String(v == null ? '' : v).replace(/[,\s"円¥]/g, ''));
  return isFinite(n) ? n : 0;
}
function cashReconKey_(store, ymd) {
  return String(store == null ? '' : store).normalize('NFKC').replace(/[\s\u3000]/g, '').toLowerCase() + '|' + ymd;
}

// 読み取り専用。month='YYYY-MM' の店舗×日の行（数値16列）を返す。
function cashReconRead(p) {
  if (!cashReconAuth_(p)) return { ok: false, error: 'unauthorized' };
  var m = String((p || {}).month || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return { ok: false, error: 'month は YYYY-MM 形式で指定してください' };
  var sh = SpreadsheetApp.openById(SALES_DB_ID).getSheetByName(CASH_RECON_SHEET_);
  if (!sh) return { ok: false, error: CASH_RECON_SHEET_ + 'シートがありません' };
  var last = sh.getLastRow();
  if (last < 3) return { ok: true, month: p.month, count: 0, rows: [] };
  var vals = sh.getRange(3, 1, last - 2, 18).getValues();
  var prefix = m[1] + '-' + m[2], rows = [];
  for (var i = 0; i < vals.length; i++) {
    var ymd = cashReconYmd_(vals[i][1]);
    if (!ymd || ymd.indexOf(prefix) !== 0) continue;
    var store = String(vals[i][0] == null ? '' : vals[i][0]).trim();
    if (!store) continue;
    var v = [];
    for (var c = 2; c < 18; c++) v.push(cashReconNum_(vals[i][c]));
    rows.push({ row: i + 3, store: store, date: ymd, values: v });
  }
  return { ok: true, month: p.month, count: rows.length, rows: rows };
}

// 店舗×日の1行を、レジの正しい値（数値16列）で書き換える（無ければ末尾へ追加）。
// p.rows = JSON文字列 [{store,date:'YYYY-MM-DD',values:[16個の数値],matchStore?}]（最大200件）。p.dryRun=true なら書き込まない。
// matchStore＝既存行を探すときの店舗名（cashReconReadで見えたシート上の表記。「うお蔵 新横浜店」等の表記ゆれで
// 別行として二重追加しないための指定。省略時はstoreで探す）。storeは新規追加する行に書く正式名。
// 既存行は3〜18列目（数値16列）だけを更新し、店舗名・営業日セルは触らない（表記・書式を壊さない）。
// 同じ店舗×日が2行以上ある場合は最初の1行だけ更新し duplicates に報告する（削除はしない）。
// 変更はすべて「支払い修正ログ」シートへ（修正前・修正後・実行者付き）記録する。
function paymentDailyReplace(p) {
  if (!cashReconAuth_(p)) return { ok: false, error: 'unauthorized' };
  var req;
  try { req = JSON.parse(p.rows || '[]'); } catch (e) { return { ok: false, error: 'rows がJSONとして読めません' }; }
  if (!Array.isArray(req) || !req.length) return { ok: false, error: 'rows が空です' };
  if (req.length > 200) return { ok: false, error: '1回に書き換えられるのは200件までです' };
  var dryRun = String(p.dryRun) === 'true' || p.dryRun === true;
  var operator = String(p.operator || 'unknown').slice(0, 60);
  for (var q = 0; q < req.length; q++) {
    var r = req[q];
    if (!r || !String(r.store || '').trim()) return { ok: false, error: 'rows[' + q + '].store が空です' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.date || ''))) return { ok: false, error: 'rows[' + q + '].date は YYYY-MM-DD 形式' };
    if (!Array.isArray(r.values) || r.values.length !== 16) return { ok: false, error: 'rows[' + q + '].values は数値16個' };
    for (var k = 0; k < 16; k++) if (typeof r.values[k] !== 'number' || !isFinite(r.values[k])) return { ok: false, error: 'rows[' + q + '].values[' + k + '] が数値ではありません' };
  }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return { ok: false, error: '他の処理が実行中です。少し待って再実行してください' };
  try {
    var ss = SpreadsheetApp.openById(SALES_DB_ID);
    var sh = ss.getSheetByName(CASH_RECON_SHEET_);
    if (!sh) return { ok: false, error: CASH_RECON_SHEET_ + 'シートがありません' };
    var last = sh.getLastRow();
    var vals = last >= 3 ? sh.getRange(3, 1, last - 2, 18).getValues() : [];
    var index = {};
    for (var i = 0; i < vals.length; i++) {
      var ymd = cashReconYmd_(vals[i][1]);
      if (!ymd) continue;
      var key = cashReconKey_(vals[i][0], ymd);
      (index[key] = index[key] || []).push(i);
    }
    var sample = last >= 3 ? vals[vals.length - 1][1] : null; // 追加行の日付セルの型を既存に合わせる
    var replaced = 0, appended = 0, unchanged = 0, duplicates = [], details = [], logRows = [];
    var now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss');
    for (var j = 0; j < req.length; j++) {
      var a = req[j], key2 = cashReconKey_(a.matchStore || a.store, a.date), hit = index[key2];
      if (hit && hit.length) {
        var idx = hit[0], before = [];
        for (var c2 = 2; c2 < 18; c2++) before.push(cashReconNum_(vals[idx][c2]));
        var same = true;
        for (var c3 = 0; c3 < 16; c3++) if (before[c3] !== a.values[c3]) { same = false; break; }
        if (hit.length > 1) duplicates.push({ store: a.store, date: a.date, rows: hit.map(function (x) { return x + 3; }) });
        if (same) { unchanged++; details.push({ store: a.store, date: a.date, result: 'unchanged', row: idx + 3 }); continue; }
        if (!dryRun) sh.getRange(idx + 3, 3, 1, 16).setValues([a.values]);
        replaced++;
        details.push({ store: a.store, date: a.date, result: 'replaced', row: idx + 3, before: before, after: a.values });
        logRows.push([now, operator, dryRun ? '書換(dryRun)' : '書換', String(vals[idx][0]), a.date, JSON.stringify(before), JSON.stringify(a.values), hit.length > 1 ? '重複行あり（最初の行のみ更新）' : '']);
      } else {
        var dateCell = a.date.replace(/-/g, '/');
        if (Object.prototype.toString.call(sample) === '[object Date]') {
          var pd = a.date.split('-'); dateCell = new Date(Number(pd[0]), Number(pd[1]) - 1, Number(pd[2]));
        }
        if (!dryRun) {
          var target = sh.getLastRow() + 1;
          sh.getRange(target, 1, 1, 18).setValues([[a.store, dateCell].concat(a.values)]);
          if (Object.prototype.toString.call(sample) === '[object Date]') sh.getRange(target, 2).setNumberFormat('yyyy/m/d');
        }
        appended++;
        details.push({ store: a.store, date: a.date, result: 'appended', after: a.values });
        logRows.push([now, operator, dryRun ? '追加(dryRun)' : '追加', a.store, a.date, '', JSON.stringify(a.values), '支払いDBに該当行が無かったため追加']);
      }
    }
    if (logRows.length && !dryRun) {
      var lg = ss.getSheetByName(CASH_RECON_LOG_SHEET_);
      if (!lg) {
        lg = ss.insertSheet(CASH_RECON_LOG_SHEET_);
        lg.getRange(1, 1, 1, 8).setValues([['日時', '実行者', '操作', '店舗', '営業日', '修正前(数値16列JSON)', '修正後(数値16列JSON)', '備考']]);
        lg.setFrozenRows(1);
      }
      lg.getRange(lg.getLastRow() + 1, 1, logRows.length, 8).setValues(logRows);
    }
    return { ok: true, dryRun: dryRun, replaced: replaced, appended: appended, unchanged: unchanged, duplicates: duplicates, details: details };
  } finally {
    lock.releaseLock();
  }
}

// レジ照合で管理システムの現金売上が修正されたあと、精算対象店舗の精算書「N月現金売上」行を更新する中継。
// 精算ダッシュボード(別GAS)の sd_apiCashSync を、既存のPL自動連携と同じ SEISAN_WEBAPP_URL / PL_SYNC_TOKEN で呼ぶ。
// p.ym='YYYY-MM'、p.stores=精算システム側の店舗名のJSON配列。事前に rebuildAnalysis（分析_日別店舗の再生成）を済ませておくこと。
function seisanCashSync(p) {
  if (!cashReconAuth_(p)) return { ok: false, error: 'unauthorized' };
  var props = PropertiesService.getScriptProperties();
  var seisanUrl = props.getProperty('SEISAN_WEBAPP_URL'), plSyncToken = props.getProperty('PL_SYNC_TOKEN');
  if (!seisanUrl || !plSyncToken) return { ok: false, error: 'SEISAN_WEBAPP_URL または PL_SYNC_TOKEN が未設定です（スクリプトプロパティ）' };
  var ym = String((p || {}).ym || '');
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: 'ym は YYYY-MM 形式' };
  var stores;
  try { stores = JSON.parse(p.stores || '[]'); } catch (e) { return { ok: false, error: 'stores がJSONとして読めません' }; }
  if (!Array.isArray(stores) || !stores.length) return { ok: true, results: ['対象店舗がありません'] };
  var res = UrlFetchApp.fetch(seisanUrl, {
    method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
    payload: JSON.stringify({ fn: 'sd_apiCashSync', args: [plSyncToken, ym, stores] })
  });
  var j;
  try { j = JSON.parse(res.getContentText()); } catch (e) { return { ok: false, error: '精算ダッシュボードの応答を解釈できません（HTTP ' + res.getResponseCode() + '）' }; }
  if (!j.ok) return { ok: false, error: j.error || 'unknown' };
  return { ok: true, results: (j.result && j.result.results) || [] };
}

// SMBC GMO PAYMENT（カード決済代行・N-Style分）の月次カード売上取込から、精算対象店舗の精算書へ
// 「カード売上」（売上・S区分）「カード手数料」（経費・O区分）を明細として追加する中継（2026-09-30）。
// ns-daily-import（tasks/smbc-card-deposit.js）がBQ_LOAD_TOKEN認証で呼ぶ（人の確認を待たず自動反映。
// writeAccountCostToPl_はinvoices側の人手確認済み仕訳から呼ばれる設計のためAD_COST_WRITE_TOKEN認証・
// ここはns-daily-importの月次自動取込からの呼び出しのため、cashReconRead等と同じBQ_LOAD_TOKENに揃える）。
// 精算対象外の店舗（store_directory_v.seisan_target=false。例: 黒霧屋 新横浜）は何もしない
// （syncSeisanFeeToPl等、既存のseisan_target判定と同じ扱い）。DB_PL（経営ダッシュボードのPLタブ）へは
// 書かない（ユーザー要望は「業務委託精算書に入るように」のみのため。書く場合は別途writeAccountCostToPl_
// 経由に変更すること）。sd_apiAddExternalLineは既存のwriteAccountCostToPl_と同じ関数を流用（精算側の
// 変更は不要）。p.ym='YYYY-MM'、p.lines=JSON配列 [{storeName（stores.name）, salesAmount, feeAmount}]。
function smbcCardSeisanSync(p) {
  if (!cashReconAuth_(p)) return { ok: false, error: 'unauthorized' };
  var ym = String((p || {}).ym || '');
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: 'ym は YYYY-MM 形式' };
  var lines;
  try { lines = JSON.parse(p.lines || '[]'); } catch (e) { return { ok: false, error: 'lines がJSONとして読めません' }; }
  if (!Array.isArray(lines) || !lines.length) return { ok: true, results: ['対象がありません'] };
  var props = PropertiesService.getScriptProperties();
  var seisanUrl = props.getProperty('SEISAN_WEBAPP_URL'), plSyncToken = props.getProperty('PL_SYNC_TOKEN');
  if (!seisanUrl || !plSyncToken) return { ok: false, error: 'SEISAN_WEBAPP_URL または PL_SYNC_TOKEN が未設定です（スクリプトプロパティ）' };

  var storeRes = UrlFetchApp.fetch(
    'https://uuvsxzhpxtghojoubjcc.supabase.co/rest/v1/store_directory_v?select=name,seisan_pl_categories_target,seisan_store_name',
    { headers: { apikey: STORE_DIRECTORY_ANON_KEY_, Authorization: 'Bearer ' + STORE_DIRECTORY_ANON_KEY_ }, muteHttpExceptions: true }
  );
  if (storeRes.getResponseCode() !== 200) return { ok: false, error: '店舗一覧の取得に失敗しました' };
  var seisanNameOf = {};
  // 2026-09-30修正（ユーザー指摘）: 判定をseisan_target→seisan_pl_categories_targetに変更。
  // カード売上は運営委託費とは別の「個別科目のPL反映」枠にあたるため、syncSeisanCategoriesToPl
  // （a6p7）と同じ判定にする。これにより黒霧屋 新横浜（seisan_target=false・pl_categories_target=true）
  // も対象に含まれる。
  JSON.parse(storeRes.getContentText()).forEach(function (s) { if (s.seisan_pl_categories_target) seisanNameOf[s.name] = s.seisan_store_name || s.name; });

  var results = [];
  lines.forEach(function (ln) {
    var storeName = String((ln && ln.storeName) || '').trim();
    var seisanName = seisanNameOf[storeName];
    if (!seisanName) { results.push(storeName + ': 精算対象外のためスキップ'); return; }
    // 2026-09-30追加: 振込明細書は月2回（前半1-15日・後半16日-末）に分けて発行されるため、
    // 同じ年月でも前半分・後半分は別々の明細行として区別する（halfLabelが無い呼び出しは従来どおり
    // 無印のitem・sourceKeyのまま＝後方互換）。区別しないとsourceKeyが衝突し、後半分の登録で
    // 前半分の明細が上書きされてしまう。
    var half = String(ln.halfLabel || '').trim(); // '前半' / '後半' / ''
    var halfTag = half ? ':' + half : '';
    var halfText = half ? ym + half + '分' : '';
    [
      { key: 'sales', account: 'カード売上', kubun: '売上', amount: Number(ln.salesAmount) || 0 },
      { key: 'fee', account: 'カード手数料', kubun: '変動費', amount: Number(ln.feeAmount) || 0 },
    ].forEach(function (line) {
      if (!(line.amount > 0)) return; // 0円は登録しない（未取扱の月等）
      try {
        var res = UrlFetchApp.fetch(seisanUrl, {
          method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
          payload: JSON.stringify({
            fn: 'sd_apiAddExternalLine',
            args: [plSyncToken, seisanName, ym, {
              item: (halfText ? halfText + ' ' : '') + line.account + '（SMBC GMO PAYMENT）', amount: line.amount, tax: '10%',
              account: line.account, subAccount: '', kubun: line.kubun, sourceKey: 'smbc-card:' + storeName + ':' + ym + halfTag + ':' + line.key,
            }]
          })
        });
        var j = JSON.parse(res.getContentText());
        results.push(storeName + halfTag + '（' + line.account + '）: ¥' + line.amount.toLocaleString('ja-JP') + (j.ok && j.result && j.result.ok ? ' 登録OK' : ' 失敗: ' + JSON.stringify(j).slice(0, 150)));
      } catch (e) {
        results.push(storeName + halfTag + '（' + line.account + '）: 失敗 ' + String(e && e.message || e));
      }
    });
  });
  return { ok: true, results: results };
}

// smbcCardSeisanSyncの精算書二重計上（自動取込経路とinvoices仕訳作成経路の両方から同じ明細が入ってしまっていた
// 2026-09-30〜10-01のバグ）を解消した際、既に入ってしまった旧sourceKey（smbc-card:<storeName>:<ym><:half>:<key>）
// の明細を削除するための一時運用関数。精算GAS sd_apiRemoveExternalLine（v5.24）へ中継。
// p.store=精算システム側の店舗名、p.ym='YYYY-MM'、p.sourceKeys=削除対象sourceKeyのJSON配列。専用トークン認証。
function smbcRemoveDupLines(p) {
  if (!cashReconAuth_(p)) return { ok: false, error: 'unauthorized' };
  var props = PropertiesService.getScriptProperties();
  var seisanUrl = props.getProperty('SEISAN_WEBAPP_URL'), plSyncToken = props.getProperty('PL_SYNC_TOKEN');
  if (!seisanUrl || !plSyncToken) return { ok: false, error: 'SEISAN_WEBAPP_URL または PL_SYNC_TOKEN が未設定です（スクリプトプロパティ）' };
  var store = String((p || {}).store || '').trim();
  var ym = String((p || {}).ym || '');
  if (!store) return { ok: false, error: 'store は必須' };
  if (!/^\d{4}-\d{2}$/.test(ym)) return { ok: false, error: 'ym は YYYY-MM 形式' };
  var sourceKeys;
  try { sourceKeys = JSON.parse(p.sourceKeys || '[]'); } catch (e) { return { ok: false, error: 'sourceKeys がJSONとして読めません' }; }
  if (!Array.isArray(sourceKeys) || !sourceKeys.length) return { ok: true, results: ['対象がありません'] };
  var results = [];
  sourceKeys.forEach(function (sourceKey) {
    try {
      var res = UrlFetchApp.fetch(seisanUrl, {
        method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
        payload: JSON.stringify({ fn: 'sd_apiRemoveExternalLine', args: [plSyncToken, store, ym, sourceKey] })
      });
      var j = JSON.parse(res.getContentText());
      results.push(sourceKey + ': ' + (j.ok ? JSON.stringify(j.result) : '失敗 ' + JSON.stringify(j).slice(0, 150)));
    } catch (e) {
      results.push(sourceKey + ': 失敗 ' + String(e && e.message || e));
    }
  });
  return { ok: true, results: results };
}

// ===== 明細の日次分解（レーンP kd_detail_item_daily / kd_detail_hour_daily 用・2026-10-05追加・担当A） =====
// 入力 {token(BQ_LOAD_TOKEN), from, to, part?('item'|'hour'|'both'既定), store?(店舗名・省略=全店)} ※1回=最大1か月
// 出力 {ok, logic_ver, from, to, sheets:{item:[ヘッダ+行], hour:[ヘッダ+行]}}
//   item: 店舗, 営業日, daypart(lunch/dinner), 商品(menu), カテゴリ, 数量, 売上税込, 売上税抜
//   hour: 店舗, 営業日, daypart, 時(会計時刻), 売上税込, 売上税抜, 会計数, お通し数, 数量, ドリンク税抜, フード税抜, カラオケ税抜
// daypartはbqDetailと同じ lunchCutoffMatrix_ の店舗×曜日ルール（会計時刻基準）。計算式を変えたら BQ_DETAIL_LOGIC_VER を増やす。
function bqLunchExprForSync_() {
  var defaultCutoff = 16;
  var matrix = lunchCutoffMatrix_();
  var sidMap = bqStoreMap_();
  var hourDecExpr = "(EXTRACT(HOUR FROM checkout_at) + EXTRACT(MINUTE FROM checkout_at)/60.0)";
  var dowExpr = "EXTRACT(DAYOFWEEK FROM business_date)";
  var storeParts = [];
  for (var sid in sidMap) {
    var days = matrix[sidMap[sid]];
    var e;
    if (!days) e = hourDecExpr + " < " + defaultCutoff;
    else {
      var dowParts = [];
      for (var dow = 0; dow <= 6; dow++) {
        var info = days[dow];
        dowParts.push("WHEN " + (dow + 1) + " THEN " + ((info && info.lunchOk) ? (hourDecExpr + " < " + info.cutoff) : 'FALSE'));
      }
      e = "(CASE " + dowExpr + " " + dowParts.join(' ') + " ELSE FALSE END)";
    }
    storeParts.push("WHEN store_id='" + String(sid).replace(/'/g, "''") + "' THEN " + e);
  }
  return storeParts.length ? "(CASE " + storeParts.join(' ') + " ELSE " + hourDecExpr + " < " + defaultCutoff + " END)" : (hourDecExpr + " < " + defaultCutoff);
}
function bqDetailItemDailyForSync(p) {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  if (!tk || String((p || {}).token || '').trim() !== String(tk).trim()) return { ok: false, error: 'unauthorized' };
  var from = String(p.from || '').slice(0, 10), to = String(p.to || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return { ok: false, error: 'bad date range' };
  if ((new Date(to) - new Date(from)) / 86400000 > 31) return { ok: false, error: '期間は最大1か月（32日未満）にしてください' };
  var part = (p.part === 'item' || p.part === 'hour') ? p.part : 'both';
  var where = "WHERE business_date BETWEEN DATE('" + from + "') AND DATE('" + to + "')";
  if (p.store && p.store !== 'all') {
    var id = reverseStoreId_(p.store);
    if (!id) return { ok: false, error: 'store_id未対応: ' + p.store };
    where += " AND store_id = '" + String(id).replace(/'/g, '') + "'";
  }
  var T = BQ_TABLE;
  var isLunch = bqLunchExprForSync_();
  var DP = "IF(" + isLunch + ", 'lunch', 'dinner')";
  var L = 'price_excl*qty';
  var CAT = "CONCAT(IFNULL(category,''),'|',IFNULL(menu,''))";
  var IS_KARA = "menu LIKE '%カラオケ%'", IS_SVC = "menu LIKE '%サービス料%'";
  var IS_COURSE = "(category LIKE '%コース%' OR category LIKE '%プラン%' OR menu LIKE '%コース%')";
  var DRINK_RE = "r'ビール|サワー|ハイボール|酎ハイ|チューハイ|ソフトドリンク|ドリンク|ワイン|日本酒|焼酎|カクテル|ウイスキー|ウィスキー|梅酒|レモン|ホッピー|果実酒|スパークリング|シャンパン|ノンアル|茶割|ハイ|飲み放題|飲放|生ビール|瓶ビール|グラス|ボトル|日本酒|酒'";
  var IS_DRINK = "REGEXP_CONTAINS(" + CAT + ", " + DRINK_RE + ")";
  var KARA = "SUM(CASE WHEN " + IS_KARA + " THEN " + L + " ELSE 0 END)";
  var DRINK = "SUM(CASE WHEN " + IS_KARA + " THEN 0 WHEN " + IS_SVC + " THEN (" + L + ")*0.5 WHEN " + IS_COURSE + " THEN LEAST(1800,price_excl)*qty WHEN " + IS_DRINK + " THEN " + L + " ELSE 0 END)";
  var FOOD = "SUM(CASE WHEN " + IS_KARA + " THEN 0 WHEN " + IS_SVC + " THEN (" + L + ")*0.5 WHEN " + IS_COURSE + " THEN GREATEST(price_excl-1800,0)*qty WHEN " + IS_DRINK + " THEN 0 ELSE " + L + " END)";
  var m = bqStoreMap_(), idx = bqStoreNameIndex_();
  var nm = function (sid) { var n = m[sid] || sid; return bqResolveStoreName_(idx, n); };
  var sheets = {};
  try {
    if (part !== 'hour') {
      var it = bqRows_("SELECT store_id, CAST(business_date AS STRING) AS d, " + DP + " AS dp, menu, ANY_VALUE(category) AS category, SUM(qty) AS qty, SUM(sales_incl) AS sales_incl, SUM(" + L + ") AS sales_excl FROM " + T + " " + where + " GROUP BY store_id, d, dp, menu");
      if (!it) return { ok: false, error: 'BigQueryクエリ失敗(item)' };
      var oi = [['店舗', '営業日', 'daypart', '商品', 'カテゴリ', '数量', '売上税込', '売上税抜']];
      for (var i = 1; i < it.length; i++) { var r = it[i]; oi.push([nm(r[0]), r[1], r[2], r[3], r[4] || '', Number(r[5] || 0), Number(r[6] || 0), Number(r[7] || 0)]); }
      sheets.item = oi;
    }
    if (part !== 'item') {
      var hr = bqRows_("SELECT store_id, CAST(business_date AS STRING) AS d, " + DP + " AS dp, EXTRACT(HOUR FROM checkout_at) AS hr, SUM(sales_incl) AS sales_incl, SUM(" + L + ") AS sales_excl, COUNT(DISTINCT check_id) AS checks, SUM(IF(menu LIKE '%お通し%', qty, 0)) AS guests_otoshi, SUM(qty) AS qty, " + DRINK + " AS drink_excl, " + FOOD + " AS food_excl, " + KARA + " AS karaoke_excl FROM " + T + " " + where + " GROUP BY store_id, d, dp, hr");
      if (!hr) return { ok: false, error: 'BigQueryクエリ失敗(hour)' };
      var oh = [['店舗', '営業日', 'daypart', '時', '売上税込', '売上税抜', '会計数', 'お通し数', '数量', 'ドリンク税抜', 'フード税抜', 'カラオケ税抜']];
      for (var k = 1; k < hr.length; k++) { var q = hr[k]; oh.push([nm(q[0]), q[1], q[2], Number(q[3] || 0), Number(q[4] || 0), Number(q[5] || 0), Number(q[6] || 0), Number(q[7] || 0), Number(q[8] || 0), Number(q[9] || 0), Number(q[10] || 0), Number(q[11] || 0)]); }
      sheets.hour = oh;
    }
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  return { ok: true, logic_ver: BQ_DETAIL_LOGIC_VER, from: from, to: to, sheets: sheets };
}
// エディタから実行する規模確認（読み取り専用）。直近1か月の item/hour の行数をログに出す（レーンPの容量見積り用）。
function bqDetailItemDailySizeCheck() {
  var tk = PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN');
  var to = new Date(); to.setDate(to.getDate() - 1);
  var from = new Date(to); from.setDate(from.getDate() - 29);
  var f = function (d) { return Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM-dd'); };
  var t0 = new Date().getTime();
  var r = bqDetailItemDailyForSync({ token: tk, from: f(from), to: f(to), part: 'both' });
  var msg = r.ok ? ('期間 ' + f(from) + '〜' + f(to) + ' / item ' + (r.sheets.item.length - 1) + '行 / hour ' + (r.sheets.hour.length - 1) + '行 / ' + (new Date().getTime() - t0) + 'ms / logic_ver ' + r.logic_ver) : ('失敗: ' + r.error);
  Logger.log(msg);
  return msg;
}
// エディタから実行して確認するための公開版（末尾が _ の関数は実行メニューに出ないため）。DB_PLの年月が空の行の数をログに出す。
function plBlankYmCheck() { var n = plBlankYmCount_(); Logger.log(n === 0 ? '年月が空の行はありません（0件）' : ('年月が空の行が ' + n + ' 件あります。DB_PLを直してください')); return n; }

// ===== legacyDepositExport 開始（旧入金DBの読み取り専用の取り出し・2026-11-28 銀行入金の正本化 段階3）=====
// 旧入金DB（売上DBの「入金DB」6列）と、DB_入金備考を、そのまま読んで返す【読み取り専用】の専用処理。
// 銀行入金の正本化（Supabase一本化）の段階3（旧シートの移行）で使う。社長指示（2026-11-28）: 旧シートの取得は専用の読み取り処理を追加する（案B）。
//
// 守ること:
//   ・既存の処理は変更しない（この関数を呼ぶ道を 1 行足すだけ）。
//   ・シートへ書き込まない・行を並べ替えない・書式を変えない・シートを新しく作らない（getSheetByName だけ。depNoteSheet_ は作成してしまうので使わない）。
//   ・社長・本部のログインだけ（取引の摘要・登録日時を含むため）。
//   ・返す値は、6 列をそのまま（日付・登録日時は文字列に直す）。行番号（シート上の行）も付ける。
//   ・転送の取りこぼしを見つけるため、行ごとの文字列から計算した指紋（fingerprint）を一緒に返す（受け取り側が同じ計算をして一致を確かめる）。
//
// 使い方（ログイン後）: action=legacyDepositExport  [source=salesdb|dashboard]  [offset=0] [limit=0（0＝全部）]
//   応答: { ok, source, sheet_rows, rows:[{row_no,store,date,amount,desc,token,registered_at}], notes:[{date,store,note,updated_by,updated_at}], fingerprint, notes_fingerprint, exported_at }
function legacyDepositExport(p, session) {
  if (!isAdmin(session)) return { ok: false, error: '旧入金DBの取り出しは社長・本部のみです' };
  var tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
  var which = String(p && p.source || 'salesdb');
  var sh = null, label = '';
  try {
    if (which === 'dashboard') { sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('入金DB'); label = 'dashboard'; }
    else { sh = SpreadsheetApp.openById(SALES_DB_ID).getSheetByName('入金DB'); label = 'salesdb'; }
  } catch (e) { return { ok: false, error: '入金DBを開けません: ' + String(e && e.message || e) }; }
  if (!sh) return { ok: false, error: '入金DBシートが見つかりません（' + which + '）' };
  var head = depositHeaderRow_(sh);
  if (head < 0) return { ok: false, error: '入金DBのヘッダー行が見つかりません' };
  var last = sh.getLastRow();
  var offset = Math.max(0, Number(p && p.offset) || 0), limit = Math.max(0, Number(p && p.limit) || 0);
  var rows = [], lines = [];
  var total = Math.max(0, last - head);
  if (total > 0) {
    var from = head + 1 + offset, n = (limit > 0 ? Math.min(limit, total - offset) : total - offset);
    if (n > 0) {
      var v = sh.getRange(from, 1, n, 6).getValues();
      for (var i = 0; i < v.length; i++) {
        var r = v[i];
        if (String(r[0]).trim() === '') continue;   // 空行は返さない（行番号は飛ぶ＝シート上の位置が分かる）
        var o = {
          row_no: from + i,
          store: String(r[0]).trim(),
          date: ymdCell_(r[1], tz),
          amount: Number(String(r[2]).replace(/[,¥\s]/g, '')) || 0,
          desc: String(r[3] == null ? '' : r[3]),
          token: tokenCell_(r[4], tz),
          registered_at: tsCell_(r[5], tz)
        };
        rows.push(o);
        lines.push([o.row_no, o.store, o.date, o.amount, o.desc, o.token, o.registered_at].join('|'));
      }
    }
  }
  // 備考（ダッシュボード側のスプレッドシート。シートが無ければ空。作らない）
  var notes = [], nlines = [];
  var nsh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('DB_入金備考');
  if (nsh && nsh.getLastRow() >= 2 && (!p || !Number(p.offset))) {
    var nv = nsh.getRange(2, 1, nsh.getLastRow() - 1, 5).getValues();
    for (var k = 0; k < nv.length; k++) {
      var x = nv[k];
      if (!x[0] || String(x[1]).trim() === '') continue;
      var no = { date: ymdCell_(x[0], tz), store: String(x[1]).trim(), note: String(x[2] == null ? '' : x[2]), updated_by: String(x[3] == null ? '' : x[3]), updated_at: tsCell_(x[4], tz) };
      notes.push(no);
      nlines.push([no.date, no.store, no.note, no.updated_by, no.updated_at].join('|'));
    }
  }
  return {
    ok: true, source: label, sheet_rows: total, offset: offset, count: rows.length,
    rows: rows, notes: notes,
    fingerprint: legacyDigest_(lines), notes_fingerprint: legacyDigest_(nlines),
    exported_at: new Date().toISOString()
  };
}
function ymdCell_(v, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  var m = String(v == null ? '' : v).match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  return m ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) : String(v == null ? '' : v);
}
function tokenCell_(v, tz) {   // 取引時刻（E列は文字列固定のはずだが、時刻型に化けた行も、そのままの見た目で返す）
  if (v instanceof Date) return Utilities.formatDate(v, tz, 'HH:mm:ss');
  return String(v == null ? '' : v).trim();
}
function tsCell_(v, tz) {      // 登録日時（Date → 秒までの日時＋時差。空は空）
  if (v instanceof Date) return Utilities.formatDate(v, tz, "yyyy-MM-dd'T'HH:mm:ssXXX");
  return String(v == null ? '' : v).trim();
}
function legacyDigest_(lines) {   // 行ごとの文字列を改行でつないだものの SHA-256（16進）
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, lines.join('\n'), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { var h = (b < 0 ? b + 256 : b).toString(16); return h.length === 1 ? '0' + h : h; }).join('');
}
// ===== legacyDepositExport 終了 =====

/* ===== v5（2026-12-24 担当A）セッションの読み直し・外販の受け口・新規アカウントの担当店舗 ===== */
// ① 後ろにある方が使われる（JavaScriptの決まり）。毎回（60秒だけ控える）アカウントを読み直してから通す
function requireSession(p) {
  var token = String(p.token || '');
  if (!token) throw new Error('unauthorized');
  var sess = sessionGet(token);
  if (!sess) throw new Error('unauthorized');
  var now = sessionFresh_(sess);
  if (!now) { sessionDel(token); throw new Error('unauthorized'); }
  if (p.action === 'saveAccount' && isAdmin(now)) saveAccountStoresCheck_(p);
  return now;
}

// アカウントの今の状態。null=もう使えない。読めないときは例外（画面はログアウトさせない）
function sessionFresh_(sess) {
  var id = String(sess.id || '');
  var cache = CacheService.getScriptCache(), key = 'sfresh_' + id;
  var hit = cache.get(key);
  if (hit) return JSON.parse(hit).s;
  var fresh;
  try { fresh = id.indexOf('portal:') === 0 ? sessionFreshPortal_(id.slice(7)) : sessionFreshAccount_(id); }
  catch (e) { throw new Error('session_check_failed'); }
  cache.put(key, JSON.stringify({ s: fresh }), 60);
  return fresh;
}
function sessionFreshAccount_(id) {
  var rows = accountRows();
  for (var i = 0; i < rows.length; i++) {
    var a = rows[i];
    if (a.id === id) return !a.active ? null : { id: a.id, name: a.name, role: a.role, stores: a.stores, tabs: a.tabs, perms: a.perms, position: a.position, media: a.media };
  }
  return null;
}
function sessionFreshPortal_(uid) {
  var u = acctRest_('get', 'users?select=name,role,is_active&id=eq.' + encodeURIComponent(uid))[0];
  if (!u || u.is_active === false) return null;
  var portalRole = String(u.role || '').trim(), role = PORTAL_ROLE_MAP_[portalRole];
  if (!role) return null;
  var stores = '全店';
  if (!PORTAL_ROLE_ALL_STORES_[portalRole]) {
    stores = acctRest_('get', 'user_stores?select=stores(name)&user_id=eq.' + encodeURIComponent(uid))
      .map(function (r) { return r.stores && r.stores.name; }).filter(Boolean).join('、');
    if (!stores) return null;
  }
  return { id: 'portal:' + uid, name: u.name || '', role: role, stores: stores, tabs: '', perms: '', position: '', media: '' };
}

// ② 新しく作るアカウントは、社長・本部以外は担当店舗が必須（空でも全店にしない）
function saveAccountStoresCheck_(p) {
  var role = String(p.role || '店舗');
  if (role === '社長' || role === '本部') return;
  if (String(p.stores || '').split(/[,、]/).join('').trim()) return;
  var id = String(p.accountId || '').trim();
  if (accountRows().some(function (a) { return a.id === id && String(a.stores || '').trim(); })) return;   // 既存は今の担当店舗が残る
  throw new Error('担当店舗を1つ以上選んでください');
}

// ③ 社長・本部・マネージャー・店舗のどれでもない人（外販など）は、許した読み出しだけ。行は担当媒体だけ
function gaihanHandle_(action, p, session) {
  if (action === 'version') return { ok: true, version: dataVersion() };
  if (action === 'data') return gaihanData_(getData(p, session), session);
  if (action === 'bqGetMedia') return gaihanData_(bqGetMedia(p, session), session);
  if (action === 'dataFreshness') { var f = dataFreshness(p, session); return { ok: f.ok, syncedAt: f.syncedAt, syncedOk: f.syncedOk }; }
  if (action === 'bootstrap') {
    var b = bootstrapDashboard_(p, session), res = { ok: true, version: b.version };
    if (b.data) res.data = gaihanData_(b.data, session);
    if (b.media) res.media = gaihanData_(b.media, session);
    return res;
  }
  return { ok: false, error: '権限がありません' };
}
// 返すのは媒体の行だけ（ほかのシート・店舗マスタ・税率は返さない）
function gaihanData_(r, session) {
  if (!r || !r.ok) return { ok: false, error: (r && r.error) || '読み込めませんでした' };
  var norm = function (v) { return String(v || '').trim().toLowerCase(); };
  var allow = {};
  String(session.media || '').split(/[,、]/).map(norm).filter(Boolean).forEach(function (m) { allow[m] = true; });
  var rows = (r.sheets && r.sheets.media) || [], out = [];
  for (var h = 0; h < Math.min(rows.length, 10); h++) {
    var head = rows[h].map(function (c) { return String(c).trim(); });
    var col = head.indexOf('媒体名') >= 0 ? head.indexOf('媒体名') : head.indexOf('媒体');
    if (col < 0) continue;
    out = [rows[h]].concat(rows.slice(h + 1).filter(function (x) { return allow[norm(x[col])]; }));
    break;
  }
  return { ok: true, updated: r.updated, account: session, sheets: { media: out } };
}
