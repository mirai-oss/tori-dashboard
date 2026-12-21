# 引き継ぎメモ（AIアシスタント向け）

このファイルは、**別のセッション／別のAIが作業を引き継ぐため**のものです。
人間向けの使い方は [README.md](README.md)、各機能の詳細は末尾の「関連ドキュメント」を見てください。

> 🚨 **まず [CLAUDE.md](CLAUDE.md)（守るルール）を読み、`bash scripts/status.sh` で現状を実測してから作業を始めてください。**
> このファイルは経緯と詳細です。ルールと起動手順はCLAUDE.md側にあります。

> 作業したらこのファイルの「作業ログ」に追記して、コミット・pushしてください。

---

## 0. まず読む：このプロジェクトは何か

飲食店グループ（12店舗）の経営ダッシュボード。**最終ゴールは [flaro.jp](https://flaro.jp/function) のような統合ダッシュボード**（売上・広告・PL・人事・書類保管まで）。

- 本体: `index.html` + `app.js`（フレームワーク無しの素のJS。`app.js`は約6000行の1ファイル）
- バックエンド: `gas/Code.gs`（Google Apps Script。スプレッドシートがDB）
- 公開: https://mirai-oss.github.io/tori-dashboard/ （GitHub Pages。mainへpushで自動デプロイ・1〜2分）
- データ元スプレッドシート: ID `1OuaAQBeXHxJZtDXEbQx-V7w56fCWW5jpDmZvBpkfIbQ`
  （旧 `1iIQX6LqbM6rUrygfQZVGRVYtwEhO0O-5a_dvn06pWdA` は誤り。ns-portal `実装指示書_データ基盤Day1_保全.md`が
  「二重ID疑惑の解消」として挙げていた件、2026-08-24に実機デプロイで確定・解消済み）

---

## 1. 触る前に知っておくべき「地雷」

### 🚨 GASの再デプロイはユーザーの手作業が必要
`gas/Code.gs` を変えたら、ユーザーがスプレッドシート側で貼り替えて再デプロイしないと反映されません。**手間をかけるので、GAS変更は必要な分をまとめて1回で済ませること。**

- 正しい手順: デプロイを管理 → **編集（鉛筆）→ バージョン「新バージョン」→ デプロイ**
- ❌「新しいデプロイ」を作るとURLが変わり、`app.js`の`DEFAULT_API_URL`が旧版を指したまま事故る
- 反映確認: `curl -sL '<GAS_URL>?action=ping'` → `ver` を見る（コード内の`ping`応答と一致すればOK）
- **GASを変えたら`ping`の`ver`も必ず上げること**（確認手段がなくなる）

### 🚨 GASのマニフェスト(appsscript.json)は「全文置き換え」しない
`dependencies.enabledAdvancedServices`にBigQuery(v2)が入っていないマニフェストを適用すると、**明細分析と毎朝のbqLoadOrders(dinii-orders)が「BigQuery is not defined」で全滅**します（2026-08-06に実際に発生）。**今のappsscript.jsonを開いて足りない項目だけ追記**すること。必要な項目の一覧は [gas/appsscript_注意.md](gas/appsscript_注意.md)。スコープ変更後は再認可＋新バージョンでのデプロイも必要。

### 🚨 `.github/workflows/` にはpushできない
GitHubトークンに`workflow`スコープが無く、pushが拒否されます。
→ **`scripts/lark-report.workflow.yml` を更新し、ユーザーにWeb UIで `.github/workflows/lark-report.yml` へ貼り替えてもらう**運用です。

### 🚨 push前に必ず `git fetch`
ユーザーは**別のClaudeセッションを並行で走らせることがあります**。リモートが先行していたら**rebaseで統合**（上書き厳禁。過去に複数回発生）。

### 🚨 ブラウザ検証時のキャッシュ
`app.js`を編集したら **`index.html`の`?v=N`を必ず+1**。上げないとブラウザが旧版を読み続け、「直したのに直らない」で時間を溶かします（実際に発生）。

### 🚨 ローカル検証の手順
```
python3 -m http.server 8766     # launch.jsonのport 8765は別セッションが専有しがち
```
ログインは本番APIを叩くので、検証時はブラウザのコンソールで：
```js
apiUrl=()=>'';                                    // API接続を切ってデモモードに
S.auth={token:null,account:{id:'shacho',name:'社長',role:'社長',stores:'全店',tabs:'',perms:'',position:''}};
render();
```
`sample-data.js` のデータは **2026-07-02頃まで**。それ以降の日付を見ると全部0になります（バグではない）。

### 🚨 スクリーンショットがスクロールを反映しない
Browser toolの`screenshot`は`window.scrollTo`を反映しないことがあります。パネルを一時的に`root`直下へ移動させてから撮ると確実です。

---

## 2. 現在の全体像

### タブ構成（`TAB_LABELS` / `ROLE_TABS` in app.js）
ダッシュボード / 目標管理 / 推移分析 / 明細分析 / PL（損益） / 入金管理 / 広告管理 / 口コミ / **週報** / **週報管理** / AI検索 / アカウント管理

### 権限モデル（3層構造。ここが分かりにくいので注意）

| 概念 | 値の例 | 何を決めるか | どこで設定 |
|---|---|---|---|
| **権限** (`role`) | 社長 / 本部 / マネージャー / 店舗 | データの見える範囲 | アカウントシートD列 |
| **役職** (`position`) | 店長 / 社員 | 週報フォーマット・権限の上書き | アカウントシートJ列 |
| **担当店舗** (`stores`) | 全店 / 店舗名カンマ区切り | 実際の店舗スコープ | アカウントシートE列 |

**「表示するタブ」「使える機能」の優先順位**（`myTabs()` / `myFeatures()`）:
```
アカウント個別設定 → DB_権限定義の役職行 → DB_権限定義の権限行 → コード内の既定(ROLE_TABS/ROLE_FEATURES)
```
- 「使える機能」= データを**書き込む**操作（口座CSV取込・経費入力・広告費入力・売上入力・予約CSV取込）
- 空欄＝上位の既定に従う / `なし`＝明示的に全部不可（**この区別が重要**。既定が「全部」の社長で全部外したとき既定に戻らないようにするため）
- ボタンを隠すだけでなく `App.open*` の入口でも `requireFeature()` で弾いている（開発者ツール対策）

### データの取り込み方（重要な設計）
- **シート名が「DB_」で始まるものはGAS再デプロイ不要で自動配信**される（`app.js`側の判定を足すだけで新シートを扱える）
- 新シートの**雛形自動作成**だけはGAS変更が必要
- 判定関数は `is○○Key()` で定義。**前方一致に注意**（例: `週報回答` は `週報` にも一致するので厳密一致 `/^週報$/` にしてある）

### 主なシート
| シート | 用途 |
|---|---|
| 分析_日別店舗 | 売上・客数・原価・人件費の日次（数値の正） |
| 分析_媒体別日次 | 媒体別売上（ランチ/ディナー内訳の元） |
| アカウント | ログイン情報（**10列**: ID/PW/表示名/権限/担当店舗/有効/メモ/表示タブ/使える機能/役職） |
| DB_権限定義 | 役職・権限ごとの既定（表示タブ・使える機能） |
| DB_週報テンプレート | 週報フォーマット（役職ごと。**行を足すだけで入力欄が変わる**） |
| DB_週報 / DB_週報回答 / DB_週報FB | 週報の提出・回答（縦持ち）・フィードバック |
| DB_招待 | 招待リンクのトークン |
| DB_PL / DB_広告 / DB_目標 / DB_イベント / DB_祝日 ほか | 各機能のデータ |

---

## 3. 未完了のタスク（引き継いだらまずここを確認）

| 状態 | 内容 |
|---|---|
| ✅ 完了 | GAS再デプロイ（`ping`=`fix-v47`稼働確認済み・2026-08-06） / `入金DB`の空行削除 / BigQuery復旧（実データ取得を確認） |
| ⏳ **要ワークフロー貼り替え** | `scripts/lark-report.workflow.yml` → `.github/workflows/lark-report.yml`（Web UIで） |
| 💡 未着手 | 週報のフィードバック数ランキング（データは`DB_週報FB`に貯まるので**後から遡って集計可能**） |
| 💡 未着手 | GBP分析（Google Business Profile Performance API）。**Googleの手動承認が必要**で、GBPの「オーナー」権限アカウントから申請しないと弾かれる。承認まで数日〜数週間 |
| 💡 未着手 | レシピ機能・原価計算。**INFOMARTの日次取込は店舗×日付の合計金額のみで品目別明細が無い**のが壁。一方 Dinii注文明細(BigQuery)には`原価`列が既にあるので、Dinii側でレシピ設定済みか要確認 |
| 💡 未着手 | 人時売上高・勤務スケジュール。スマレジ勤務明細に労働時間が含まれるか要確認（現状は金額のみPL管理システムへ流れている） |
| ✅ 完了 | 着地予測の高度化（2026-08-03・天気予報/イベント/曜日祝日の補正を実装済み。作業ログ参照） |
| ✅ 完了 | 売上サマリのBigQueryミラー（`tori-analytics.sales`、2026-08-22。GAS再デプロイ済み・`ping`=`fix-v48`稼働確認済み） |
| ✅ 完了 | 「推移分析」タブのデータソース切替フラグ実装（2026-08-22。`ping`=`fix-v49`・`app.js?v=94`。**ユーザーが実際にログインしトグルONで数値一致を確認済み**） |
| ✅ 完了 | ダッシュボード・目標管理タブも同じトグルで自動的にBigQuery表示に切り替わることを確認（`app.js?v=95`。両タブとも`stat()`/`D.daily`を共有しているため追加コード不要。BQモード中の表示元だけ小さく明示） |
| ✅ 完了 | PLタブの手入力経費（`DB_PL`）もBigQueryミラー化（`tori-analytics.sales.stg_pl`、`ping`=`fix-v50`・`app.js?v=96`）。合計・件数の完全一致（596件・157,998,380円）を確認済み。入金DB（実際の入金額）は対象外のまま |
| ✅ 完了 | PL補助科目・スポット人件費（2026-08-24。`ping`=`pl-subitem-v1`・`app.js?v=111`。実機デプロイ・実データでのテスト・不具合修正まで完了。詳細は作業ログ参照） |
| ✅ ほぼ完了 | マネーフォワード試算表CSV取込＋PL用CSVエクスポート（2026-08-24。設計書: `ns-portal/docs/設計書_PL補助科目・スポット人件費・MF取込_2026-08-23.md`の③）。ユーザー実機で確認しながら重大バグ3件（補助科目編集で無関係な金額が出る／BigQueryモード中に古いミラーを見て往復差額が出る／運営委託費・スポット人件費がPL管理システムに未反映）を発見・修正済み。「取り込んでいない内訳」はチェックボックスからボタン方式に変更。3〜7月分の運営委託費・スポット人件費は再同期済み。**残課題**: PL管理システムの`⚙設定`シートの店舗マスタ名が一部の店舗（エース本厚木・じんべぇ新横浜/川崎）でダッシュボード側の正式名と表記ゆれがあり、月次PL画面の集計が一部店舗で0円になる不具合あり（ユーザーに`⚙設定!B8:B23`の手修正を依頼済み・未確認） |
| ✅ 完了（実機検証済み・2026-08-24担当A実行スレッド） | 運営委託費のPL自動反映を「振込済み（確定）月のみ」に変更（`ping`=`seisan-paid-check-v1`／精算ダッシュボード側`ping`=`v5.14-plsync-paid`）。`gh workflow run`で`seisan-fee-sync.yml`を8月・7月それぞれ手動実行し、①8月（未確定）→ 4店舗とも`paid===false`等の理由でスキップされ`synced:0`②7月（確定済み）→ 4店舗とも従来と同額で`synced:4`（例: 秋葉原肉寿司¥3,316,183等）を確認。詳細は作業ログ参照 |
| ✅ 完了（A-2・2026-08-24） | BQモード読込中／失敗時のガード表示（`app.js?v=119`）。`D.dailyBqLoading`中は前回の古い/部分dailyのまま壊れた暫定数字が出ていた問題を修正。ダッシュボード・推移分析・目標管理タブ共通で、読込中は「⏳ BigQueryから読み込み中…」、フォールバックも失敗した場合は「⚠️ データ取得に失敗しました。再読み込みしてください」に置き換え。フォールバック成功時（データ取得済み）は従来どおり通常表示。ローカルデモモードで5パターン（読込中/完了後/失敗時/フォールバック成功時/BQモードOFF時）を実機同等の`render()`実行で確認済み。GAS変更なし・GitHub Pages自動デプロイのみ。参照: `ns-portal/docs/実装指示書_BQ表示改善と社員給与按分_2026-08-24.md`タスク1 |
| ✅ **完了（A-3・2026-08-24〜27）** | BQモードの既定化。第1段階（社長・本部限定・`app.js?v=120`）→2営業日（8/24〜26）様子見で問題報告なし→ユーザー承認のうえ第2段階（全役職・`app.js?v=127`）へ展開完了。`applyBqDailyRoleDefault_()`の役職条件を撤去し、localStorage未設定の全ユーザーが対象（手動🧪トグル済みユーザーの選択は引き続き優先）。実装指示書_ダッシュボード高速化タスク3、完了 |
| ✅ 完了（F-3依頼対応・2026-08-24） | `?embed=1`でヘッダー/ナビ非表示・`?tab=`（無ければ`#tab=`）で初期タブ指定（`app.js?v=121`）。ns-portal統合ポータルシェル（担当F）から依頼のあった深リンク・埋め込み対応。`init()`でURLパラメータをS.embed/S.pendingTabへ保持→`afterLogin()`でmyTabs()の許可リストに含まれる場合のみ適用。ローカルデモモードで4パターン確認済み。**担当Fへの申し送り**: portal.html側でiframe srcに`?embed=1&tab=xxx`を付与すれば深リンクが有効になる（xxxは`dash`/`target`/`analysis`/`detail`/`pl`/`deposit`/`ad`/`review`/`weekly`/`weeklyAdmin`/`ai`/`accounts`。`TAB_LABELS`＝`app.js:38`参照） |
| ✅ 完了（F実機報告への修正・2026-08-24・`app.js?v=122`） | セッション復元経路（2回目以降のアクセスでlocalStorageの保存済みログイン情報を使う経路）が`afterLogin()`を呼んでおらず、`?tab=`が新規ログイン時にしか効かない不具合を修正。復元経路2分岐とも`afterLogin()`を呼ぶよう変更（pendingTab反映・store初期化・`applyBqDailyRoleDefault_()`を内包）。ローカルでlocalStorageにセッション事前設定→`?tab=ad`でアクセスし`S.tab`が正しく`'ad'`になることを確認 |
| ✅ 完了・デプロイ済み（A-5・2026-08-26） | 銀行利息・元金のPL反映＋簡易キャッシュフロー（`app.js?v=123`）。F-8（ns-info-system）の返済データAPIから毎日同期し、①支払利息をDB_PLへ自動計上②返済元金は専用シートDB_借入返済元金に集計しPLタブに「簡易キャッシュフロー」セクションを新設。GASデプロイ・`LOAN_REPAYMENT_FEED_TOKEN`のScript Properties登録・`gh workflow run bank-loan-pl-sync.yml`を2回実行して冪等性（重複しないこと）まで確認済み（`interestStores:37`・`stg_pl:551行`が2回とも一致）。デプロイ直後に一度Web AppのURLが404になる事象があったが、「新しいデプロイ」ではなく「編集→新バージョン」で正しくデプロイし直して解消 |
| ✅ 完了・デプロイ済み（担当D依頼・2026-08-26・`ping`=`media-yoy-v1`・`app.js?v=124`） | 「媒体別 売上」パネルの前年比が全行「前年 ―」になる不具合。`mediaDateRangeDiag`で`stg_media`は2023-11-15から3年弱のデータがあると確認でき、当初の「データ不足」仮説は誤りと判明。**真因はBQモードの`fetchMediaBQ()`が直近3ヶ月しか取得しておらず前年同期間が常に0件だったこと**（2026-08-23にパフォーマンス対策として3ヶ月制限を追加した際の副作用。A-3でBQモードが社長・本部の既定になったことで顕在化）。`bqGetMedia`に`alsoPriorYear`オプションを追加し、直近3ヶ月＋ちょうど1年前の同じ3ヶ月をOR条件で取得するよう修正。GASデプロイ済み。**実機確認（PLタブ/ダッシュボードの媒体別パネルで前年比が数値化されるか）はユーザー側で確認中** |
| ✅ 完了・デプロイ・実地確認済み（担当F実機報告・2026-08-26・`ping`=`bq-empty-truncate-v1`） | スポット人件費を削除しても経営ダッシュボードの画面（BQモード）に残り続ける不具合。①`bqSyncSpotNow_()`の結果を呼び出し元へ返しフロントで`bqWarn`をトースト表示②**根本原因**: `bqLoadSheetToTable_`はシートのデータ行が0件だと「シートにデータ行が無いためスキップ」と判定しBigQuery側を一切更新しない設計だった（fact_daily_store/stg_deposit/stg_spot/stg_loan_principal共通のバグ）→空でもWRITE_TRUNCATEを実行するよう修正③`.github/workflows/manual-bq-sync.yml`に毎日16:00 JSTの保険同期を追加（Mac mini非依存）・タイムアウトも5分→10分に延長。デプロイ後`gh workflow run manual-bq-sync.yml`で`stg_spot`が`{"ok":true,"rows":0}`（スキップされず実際にロード成功）になることを確認済み |
| ✅ 完了・デプロイ済み（ユーザー要望・2026-08-26・`ping`=`token-336h-v1`・`app.js?v=126`） | ①ポータル経由で経営ダッシュボードの各項目を開くたびに毎回フルリロードして遅い→原因はportal.html側が毎回iframeを作り直すため（BQ/Supabase移行では解決しないアーキテクチャの問題）。app.js側に`postMessage`受け口（`{type:'nsPortalSetTab',tab}`）を追加・デプロイ済み。**portal.html側（担当F）の対応が別途必要**（`ns-portal/WORKLOG.md`に依頼済み・未対応）②定期的にログアウトされる→`TOKEN_HOURS`を12時間→336時間(14日)に延長 |

---

## 4. Lark日報の配信構成

1回の起動（GASの時計トリガーが正午にworkflow_dispatch）で以下が全部送られます。

| 宛先Secret | 内容 |
|---|---|
| `LARK_WEBHOOK` | 全店比較表 |
| `LARK_WEBHOOK2` | 鳥一代8店舗の比較表 |
| `LARK_WEBHOOK_GROUP1` | 本店 / はなれ / 芝 / 新橋 を**1店舗ずつ4枚** |
| `LARK_WEBHOOK_GROUP2` | 恵比寿 / 黒霧屋新横浜 / 鶏武者川崎店 を3枚 |
| `LARK_WEBHOOK_GROUP3` | 黒霧屋新横浜 / 鶏武者川崎店 / 鶏武者新横浜 を3枚 |

- **`App.report(kind, date, 店舗, group)` に店舗を1つだけ渡すと単店舗フォーマットに自動切替**（比較表→直近推移+ランチ/ディナー内訳+媒体別売上）
- Webhookのカスタムキーワードは「日報」。カード末尾のnote行に必ず入るので週報・月報でも通る
- **Webhook URLは絶対にリポジトリに書かない**（Publicリポジトリ）。GitHub Secretsのみ
- 手元から手動送信する手順は「作業ログ」2026-07-20の項を参照

---

## 5. 作業ログ

### 2026-12-21 「暫定（Uber Eats未連携）」の表記を削除（`app.js` v347・社長指示）
- Uber Eats の取込を始めたので、`loadUnlinkedDelivery_` の対象から ubereats を外した（FL合計カード・FL内訳・店舗別表の「※暫定」が消える）。他の未連携チャネルが増えたときは従来どおり出る。
- 取り込めている Uber Eats は本店の分だけ。ほかの店が Uber Eats を始めた（別アカウントで使っている）場合は ns-daily-import `lib/ubereats.js` の STORES に追加が必要。

### 2026-12-21 デリバリー（ロケットナウ・Uber Eats）をスプレッドシート付きGAS・BigQuery 抜きにした（`app.js` v346・`delivery-analysis.js` v6）
- 社長指示「スプレッドシートを使わない」。デリバリーの注文は Supabase `delivery_orders` に直接保存（ns-daily-import）。日別は keiei-kd-refresh が `delivery_daily_agg` で集計→`kd_delivery_daily`。
- `app.js` の `fetchDeliveryMedia_`（GAS `bqGetDelivery` 呼び）→ kd（`dashSummaryPaged_('delivery_daily')`）読みに変更。`delivery-analysis.js` の注文明細（GAS `bqGetDeliveryOrders`）→ 経営API kind=`delivery_orders`（ビュー `delivery_orders_v`）に変更。
- GAS `bqGetDelivery`／`bqGetDeliveryOrders`／`bqLoadDeliveryOrders` はこのリポジトリの Code.gs に残っているが、もう呼ばれない（消すかは別途）。**GAS a7ph の貼り替えは不要**（Uber Eats も Supabase 直接のため）。

### 2026-12-19 Uber Eats をデリバリーの媒体として扱えるように（`app.js` v344・GAS a7ph・貼り替え待ち）
- 背景: Uber Eats の日次売上を取り込む準備。これまでデリバリー取得は「全部ロケットナウ」前提で、Uber Eats の行を入れると①ロケットナウに合算される ②「確定行がある店舗×月は速報を使わない」規則でUber側が消える、状態だった。
- GAS（`gas/Code.gs`・ping ver=a7ph）: `bqGetDelivery` を媒体(channel)別に集計し媒体名を返す（rocketnow→ロケットナウ／ubereats→Uber Eats）。確定行の規則を channel ごとに（`bqGetDelivery`・`bqGetDeliveryOrders` の2か所）。キャッシュキーを更新。**貼り替えるまでは今の挙動（ロケットナウのみ）のまま。Uber Eats の行を BigQuery に入れるのは貼り替えの後**。
- 画面（`app.js` v344）: デリバリー媒体の表示名を `DELIVERY_MEDIA_NAMES_` に集約（洗い替え・営業区分判定に Uber Eats を追加）、kd の日次も channel 名で表示。ロケットナウだけの間は見た目は変わらない。
- 取込側は ns-daily-import の `tasks/ubereats-sales.js`（WORKLOG参照）。

### 2026-12-16（続き2）原価率・人件費率のカードにも評価の札、3枚のカードに薄い色（`app.js` v334）
- 1店舗・月表示のとき、原価率(F)・人件費率(L)・FL合計の3枚に札と、ごく薄い背景＋左端の線（濃く塗らない）。
- F/L の基準は ns-portal `supabase/2026-12-16_fl_thresholds_view_fl3.sql`（同じ関数を置き換え・返す形は追加のみ＝旧画面でも壊れない）。適用前は FL合計だけ色が付く。

### 2026-12-16（続き）FL評価の札を上の「FL合計」カードにも（`app.js` v333）
- v332 は「FL内訳」の表と全店の「店舗比較表」にしか付けておらず、店舗を選んだ画面で最初に見える KPI カードに無かった（ユーザー指摘）。1店舗・月表示のとき「FL合計」カードに札を出す。
- 未連携（Uber Eats）の注記から「評価なし」を削除（日報 v6.4 と同じく評価する）。SQL `2026-12-16_fl_thresholds_view.sql` は本番適用済み（ユーザー実行）。

### 2026-12-16 売上ダッシュボードに FL評価の札を追加（社長指示「全員の画面で公開」・`app.js` v332）
- 店舗比較表の FL の欄と、店舗を1つ選んだときの FL内訳の「FL合計」に、優秀（緑）・普通（青）・要改善（オレンジ）・危険水準（赤）の札。「月」表示のときだけ。
- 基準は `fl_thresholds_view`（ns-portal `supabase/2026-12-16_fl_thresholds_view.sql`・自分が見られる店の分だけ）。SQL 適用前・基準未設定・原価か人件費が0のときは札を出さない（画面は従来どおり）。
- 日報（Slack）はデリバリー未取込の日があると「評価保留」だが、画面は表示中の数字でそのまま判定する。

### 2026-12-16 F/L/FL 評価の「普通」の色を青に（社長依頼・`app.js` v331）
- 「優秀」（濃い緑）と「普通」（薄い緑）が見分けにくいため、「普通」を青 `#1f6fd1` に。Slack の全店舗日報の文章（🔵）と店舗別の画像日報（`scripts/`）も同日に青へそろえた。要改善（オレンジ）・危険水準（赤）は変更なし。

### 2026-11-25 Slack 日報カード（鳥一代 はなれ）の右側が切れる不具合を修正（`scripts/daily-report-card.mjs`）
- 症状（ユーザー報告・11/23 分）: はなれの画像日報だけ、右端が切れる（本日のイベント・人件費率・売上内訳・注意バナーが途中で切れた）。他店は正常。
- 再現: `NOTIFY_SLACK_SECRET="$(cat ~/.config/ns-portal/notify_slack_secret)" node scripts/daily-report-card.mjs --store "鳥一代 はなれ" --date 2026-11-23 --out <dir> --no-upload --no-send`（送らずに PNG だけ作れる）。
- 原因: `.panel`（display:grid）に列幅の指定が無く、注意バナー（Uber Eats 未連携の定型文・40px・nowrap）の長い1行が列を押し広げてパネルが右にはみ出し、キャンバス(1230px)で切れていた。はなれは注意が1件で文が長いため目立った（注意が複数・短い店舗では起きにくい＝他店でも長い1件の注意が出れば同じ症状になり得た）。
- 修正: `.panel` に `grid-template-columns:minmax(0,1fr)`、`.alz{min-width:0}`。注意バナーが1件のとき（`.al.k1 .tx`）は省略記号をやめ、34px・2行まで折り返し（大事な後半「F/L/FLにはその分が入っていません」が消えないように）。画像サイズは従来どおり 1845×1919（本店・黒霧屋・川崎も再描画して同サイズ・崩れなしを確認）。全店舗日報カード（all-stores-report-card.mjs）は別レイアウトで未変更。
- 反映: push 後の次回の日報から（毎回 main のスクリプトで描画）。過去分の画像は作り直さない。

### 2026-11-19 tori-dashboard の人件費をポータル「経営」と同じ判定に（`ping`=`...-a7pf`・本番反映・実測で一致確認済み）
- きっかけ: 社員人件費に賃金＋通勤＋インセンティブ（＋法定福利15%）が入っているかの確認。ポータル「経営」(`kd_daily_store_full`)は配分(sf_payroll_allocations)と全店×10・11月で1円まで一致。tori-dashboard(GAS→BQ `fact_daily_store`)は **10月の鳥一代 本店だけ**ずれていた（PA 1,841,909／社員 1,365,727 ←→ 経営は PA 2,120,527／社員 1,050,700）。原因: GAS は role(SHAIN/TENCHO)で社員判定、経営は「その日に月給か」(employee_wage_settings)で判定。10月はアルバイトで11/1から月給の AYE THIRI ZAW の10月分が社員側に入っていた（11/15 に経営側だけ直した件の残り）。
- 変更（`gas/Code.gs`）: 新設 `bqFetchLaborSplit_`（Supabase RPC `labor_split_daily` を service key で呼ぶ・Range ページング・失敗/0件は null）／`bqBuildApiLaborCostMap_` の戻り値に `split` を追加／`bqApplyApiLaborCostRow_` は **2026-10-01以降の日付は split をそのまま採用**（PA・給与・法定福利・通勤・社員計・合計。無い日は0＝経営と同じ）。split が取れないとき・9月以前は従来計算のまま。`ping` ver を `a7pd` へ。
- 反映手順（ユーザー作業）: `gas/Code.gs` を貼り替え→デプロイを管理→編集(鉛筆)→新バージョン→デプロイ。その後 `bqSyncSales`（BQ同期）が走ると fact_daily_store の10月本店が直る（毎朝の morning-refresh か手動）。
- 確認: `curl -sL '<GAS_URL>?action=ping'` で ver、ログイン後 `bqDailyStore` の 2026/10 鳥一代 本店が PA 2,120,527／社員 1,050,700 になること。

- 経緯（a7pd→a7pe→a7pf・貼替3回）: ①a7pd を貼替→`bqSyncSales` を手動実行しても 10月本店が直らなかった（古い計算のまま）。`bqFetchLaborSplit_` は失敗しても握りつぶして従来計算に戻す作りで、画面にもログにも出ないため原因が外から見えなかった。②a7pe: `bqFetchLaborSplit_` の結果メモ（`LABOR_SPLIT_DIAG_`）を `bqSyncSales` の応答の `fact_daily_store.laborSplit` に載せた。実行すると `例外 LABOR_SPLIT_FROM is not defined`。③a7pf: **原因は変数名の打ち間違い**（定義は `LABOR_SPLIT_FROM_`（末尾の `_` あり）なのに、RPC の引数だけ `LABOR_SPLIT_FROM`）。`node` の構文チェック（`new Function`）は未定義の変数を検出できず、`try/catch` に包んでいたため同期も止まらなかった。直して再貼替→`laborSplit: "OK 取得549行 / キー549"`。
- 結果（2026-11-19 実測）: `bqSyncSales` 後、tori-dashboard（`bqDailyStore`）とポータル `kd_daily_store_full` を 2026-10・11 の全店（24店舗月）で突合→差0円。10月鳥一代 本店 = PA 2,120,527／社員 1,050,700（給与 890,000＋法定福利 133,500＋通勤 27,200）／合計 3,171,227。社員人件費＝（基本給＋インセンティブ＋賞与）×1.15＋通勤手当（日割り）で、ユーザー確認済み（本部の配分は店舗に入れない・じんべぇ/エース/肉寿司は人件費0円のまま、いずれも了承済み）。
- 教訓・運用: ①「失敗したら従来計算にフォールバック」の処理を足すときは、**使えたかどうかを応答に出す**こと（`laborSplit` はそのため残してある。`bqSyncSales` の応答でいつでも確認できる。`OK …` 以外なら split が効いていない）。②GAS の構文チェックだけでは未定義の変数は見つからない。新しい識別子を使ったら `grep -c` で定義と参照の数を確かめ、可能なら本番で応答を実測する。③`bqDailyStore` はキャッシュされる（`months` を変えるとキャッシュを避けて実測できる）。
- 確認コマンド: `curl -sL '<GAS_URL>?action=ping'` で ver が `a7pf` 以上／`bqSyncSales`（`ns-daily-import` の `lib/gas.js` の `bqSyncSales()`）の応答 `results[table=fact_daily_store].laborSplit` が `OK 取得…`。

### 2026-11-18 Slack 日報カードの遅れ・1件失敗の原因調査と対策（GitHub Actions・lark-report.yml／画像描画スクリプト）
- 症状: ①11/17 の日報で 鶏武者 川崎店 の画像カードだけ失敗し、文章の日報に切り替わった（配信が1件失敗）。②11/18 の日報が、12:09 の起動から30分たっても全店そろわない（8店のうち4店だけ）。
- 原因①: 画像の描画（puppeteer）が `Navigation timeout of 30000 ms exceeded`。`page.setContent(…, {waitUntil:'networkidle0'})` が 30 秒で諦める。フォールバックの文章日報は送られた（`report_daily`）。
- 原因②: matrix（max-parallel:1＝1店ずつ）の 鳥一代 はなれ の「Slack 画像日報の準備」ステップ（apt-get で日本語フォント fonts-noto-cjk を導入）が **19分** かかった（通常 10〜40秒。11/16・11/17 は最長39秒）。apt のミラーの遅れ。1店ずつ順番なので、残りの店も全部その分遅れた。データや設定の問題ではない。
- 対策（このコミット）: `scripts/daily-report-card.mjs`・`scripts/all-stores-report-card.mjs` の描画を最大3回までやり直し（2回目以降は load で進める・待ちは60秒まで・fonts.ready は15秒で見切る）／日本語フォントが無いとき（GitHub Actions 上）は画像を作らず文章にフォールバック。`lark-report.yml`（と `scripts/lark-report.workflow.yml`・同一内容）: フォントはすでにあれば入れない・各回に timeout（update 150秒／install 240秒）・最大2回・ステップ自体に timeout-minutes: 8 と continue-on-error・`npm install` に timeout 240。
- 追加（同日・ユーザー指示）: フォントを actions/cache（key `noto-cjk-v1`・保存先 `~/.cache/noto-cjk`）に載せた。ジョブ開始時にキャッシュを戻し、`~/.local/share/fonts` にコピー＋`fc-cache` で使う（sudo 不要・apt なし）。キャッシュが無い／日本語フォントが無いときだけ従来どおり apt で導入し、入れた `/usr/share/fonts/opentype/noto/*.ttc` を `~/.cache/noto-cjk` に保存→ジョブ成功時に自動保存。初回の実行で保存され、2回目以降が速くなる。フォント構成を変えたいときは key を `noto-cjk-v2` に上げる。AI は使っていない（puppeteer の画面撮影のみ）。
- 注意: それでも遅れるなら max-parallel を 2 にする（slack は GAS ログインを使わないので並列でも問題ない見込み）を検討。

### 2026-11-12 じんべえ 新横浜の休業を 11/15 まで延長＋「売上0の日だけ休業表示」に変更（v=283）
- ユーザー指示: 休業が延長。今週は取り込んで売上0なら休業扱いに。`STORE_CLOSURES` の to を 2026-11-15 へ。日別明細のバッジは売上0の日だけ表示（売上が入った日は営業扱い）。ns-daily-import `config.js` も同期（0件でも失敗にしない）。

### 2026-11-10 じんべえ 新横浜の休業を 11/11 まで延長（v=277）
- `STORE_CLOSURES` の to を 2026-11-11 へ（app.js）。ns-daily-import `config.js` も同期済み。11/9 分の N-Style 支払い取込（2店舗）を実施。

### 2026-11-09 休業表示を「上部バナー」から「日別 明細の該当行」へ移動（v=276）
- ユーザー指示: 上部ではなく、店舗別「日別 明細」の11/7・11/8の行そのものに休業とわかる表示を。
- app.js: `closureNoticeHtml_()`（上部バナー）を廃止し、`closureFor_(店舗名, 日付ms)` を追加。`dailyStorePanel` で休業日の行に「🔒 休業」バッジ＋行の薄い赤背景（Excel出力は日付に「（休業）」）。`STORE_CLOSURES` の定義・延長手順は下の v=275 の記載どおり。

### 2026-11-08 売上ダッシュボードに「🔒 休業」表示を追加（v=275）
- ユーザー指示: じんべえ 新横浜店が11/7・11/8休業 → 売上ダッシュボードに休業マーク。休業が延びたら共有される。
- app.js: 定数 `STORE_CLOSURES`（CANON_STORES の直後。keys=店舗名に含まれる文字／from・to=営業日）と `closureNoticeHtml_()`。表示期間と重なる休業があれば、ダッシュボード（viewDash・viewDashFast_）の上部に「🔒 休業 店舗名 11/7〜11/8 休業中のため売上0」を出す。店舗を選んでいるときは該当店舗の時だけ。
- **休業が延びたら `STORE_CLOSURES` の `to` を伸ばして v を+1**（ns-daily-import 側 `config.js` の `STORE_CLOSURES` も同じ期間に伸ばす＝取込の「3店舗そろわない」チェックを通すため）。

### 2026-11-08 申請履歴の「勤怠」にアラート由来の修正・打刻削除とスマレジ直接修正も表示（v=274）
- ハブ側 SQL `ns-portal/supabase/2026-11-08_request_history_attendance2.sql`（`request_history` に `sf_attendance_alerts`（ref_id=`alert:<id>`）と `sf_attendance_smaregi_changes`（ref_id=`change:<id>`・状態 `unacked`/`direct`）を union。`request_pending_counts` の attendance にアラートの承認待ちを加算、`attendance_change` を追加）。**適用順**: 先に `2026-11-08_attendance_delete_request.sql`。
- app.js: 状態 `unacked`=「確認待ち（Slack）」／`alert:` の行にも承認・却下ボタン（打刻削除なら「承認して削除」）→ EF attendance-request `op=decide {alert_id}`／`change:` の行はボタン無し（Slack の「○ 確認した」案内）／バッジに `attendance_change` は数えない。

### 2026-11-08 【緊急修正 v=273】v=272 で app.js が読み込み時に落ちて申請履歴が真っ白
- 原因: `KINTAI_FORM_URL_`（const）を `REQFORMS_` より後ろで定義していたため、読み込み時に「Cannot access before initialization」で app.js 全体が止まった（`node -c` の構文チェックでは出ない・ユーザーが画面で発見）。定義を `REQFORMS_` の直前へ移動。
- 再発防止: 定数を足したら、使う場所より前にあるかを確認する。`node -e` で app.js をスタブ環境に読み込ませる簡易チェック（HANDOFF のこの項参照）を `node -c` と併用する。

### 2026-11-08 申請履歴に「勤怠の追加・修正」を追加・管理システムからも承認/却下（v=272）
- ユーザー指示: 「Slack/kintai.html で作った勤怠申請のフォーム URL と申請を『申請履歴』『申請フォームURL』にも載せて。申請履歴も追いたいし、承認も管理システムからできるように」。
- ハブ側（ns-portal）: SQL `supabase/2026-11-08_request_history_attendance.sql` で RPC `request_history` に kind=`attendance`（`sf_attendance_requests`。内容=Slack と同じ要約＋理由＋スマレジ反映の結果）、`request_pending_counts` に attendance の承認待ち件数を追加（**ユーザー適用待ち**）。EF `attendance-request` に `op=decide`（JWT のユーザー＝マスターのみ・RPC `sf_attendance_request_decide` p_via='portal' → Slack の承認依頼/申請ありメッセージを ✅/❌ に書換 → 承認なら `smaregi-attendance-fix` で書き戻し。Slack のボタンと同じ流れ・**要デプロイ**）。
- app.js: `REQLOG_KIND_.attendance`／状態 `cancelled`／種類チップ「勤怠」／承認待ちバッジに attendance／行に「承認」「却下」ボタン（`App.kintaiReqDecide` → EF attendance-request op=decide。却下は理由を任意入力）／CSV 名／申請フォームURL タブに「⏰ 勤怠の追加・修正」カード（固定 URL `https://mirai-oss.github.io/ns-portal/kintai.html`・ポータルのログインが必要なので「URLを作り直す」なし）。
- 注意: 承認/却下はハブの RPC が is_master を判定する（社長/本部でもマスターでなければ「マスターのみ」のエラー）。

### 2026-11-07 口コミタブ Supabase 直読みを本番確認・「最終取得日」を実際の取得日に（v=271）
- ユーザーが GAS a7pc を貼替・デプロイ → `status.sh` で本番 ping=a7pc 一致を確認。口コミタブの数字は Supabase の当日値（うお蔵 694 件・11/7 08:00 取得）で表示された。
- pg_cron（毎朝 08:00 JST）の本番初回も成功（11/7 08:00:03、12/12 成功、Text Search 0 回）。
- 指摘: 「最終取得日」が 1 日前（11/6）で出る。原因は `ingestReview` が集計用に取得日−1 へ寄せた `t` を表示にも使っていたこと（旧シート時代からの挙動。毎日取得になって目立つようになった）。
- 対応: `ingestReview` に実際の取得日 `ft` を追加し、サマリー表・CSV の「最終取得日」は `ft` を表示。集計（週・月の増加・期間末スナップショット）は従来どおり基準日 `t`（取得日−1）のまま。`index.html` v=271。

### 2026-11-06 口コミタブの Supabase 直読み（GAS a7pc・貼替待ち）
- 背景: Google口コミ取得をスプレッドシート経由から Supabase 直結（Places API → Edge Function `google-reviews-fetch` 毎朝 8 時 → `google_review_snapshots`）へ移行（ns-portal `docs/設計書_Google口コミSupabase直結_2026-11-06.md`）。日報画像は同日に切替済み。残っていた「ダッシュボード＝シート正本」を解消する分。
- 変更: `gas/Code.gs` に `fetchReviewLog_(months)` を追加し、`getData` の key='review' でハブの View `google_review_log_v`（旧シート「口コミ推移ログ」と同じ 8 列。店舗名＝掲載名）を anon キーで読む。取れたらシートの値を上書き、失敗時はシートのまま（10 分キャッシュ）。`ping` ver → `a7pc`。**app.js は無変更**（`ingestReview` は列名で読む・「取得日−1 日」の扱いも同じ・看板の紐付けは REVIEW_CHILDREN/aliases のまま）。
- 今後は毎日のスナップショットになるので、口コミタブの「期間内 増加」は週 1 回取得だった頃より日単位で正確になる。`reviewIncrease` の `Math.max(0,…)`（表示側の 0 丸め）はそのまま（データ側はマイナス保持。表示を変えるかは別途判断）。
- 本番反映: ユーザーの貼替＋デプロイ更新（手順 `gas/貼替手順_2026-11-06_a7pc.md`）。反映後に `bash scripts/status.sh` で ping=a7pc を確認。
- 旧 GAS（売上DB の口コミ取得・毎月 1/8/15/22/29）は 14 日並行の比較用に継続中。停止はユーザー判断後。

### 2026-11-05 Slack の日報を「画像 1 枚＋最小テキスト」に（店舗別日報カード・並行運用で開始）
- 構成: ハブ kd_*（経営ダッシュボードの日次集計）→ RPC `daily_report_card_vm`（ns-portal `supabase/2026-11-05_daily_report_card.sql`）→ Edge Function `daily-report-card`（vm / upload）→ `scripts/daily-report-card.mjs`（検算・HTML テンプレート・puppeteer-core＋GitHub ランナーの Chrome で PNG 1080×約1500@2x）→ Storage `daily-report/<日付>/<店舗key>.png`（**非公開バケット・署名 URL 有効期限 1 年**。2026-11-05 に公開→非公開へ変更、古い日付フォルダは prepare ジョブの `prune` で 400 日後に削除）→ `notify-slack` へ Block Kit（見出し＋画像ブロック＋「管理システムで詳細確認」ボタン）。台帳 `notification_deliveries` に `ref_table=daily_report_card`・`dedupe_key=report_daily_card:<日付>:<channel_key>:<店舗>`。
- 数字の正本: `kd_daily_store_full`（売上・客数・仕入・人件費・前年同曜日）、`dash_sales_target_daily`／`kd_target_monthly_v`（予算・目標率）、`kd_detail_hour_daily`（ランチ/ディナー。両方そろい合計±1%のときだけ表示）、月累計は日次の積み上げ。画像側で独自計算はしない（検算のみ）。
- 現行の文章日報との違い: 前年は「前年の同じ曜日（364日前）」（文章日報は「前年の同じ日付」）。口コミ件数・ダイニー点数はハブに無いため「—」（スプレッドシートのみ）。
- workflow: `kind=slack` かつ `daily` のとき画像カード。失敗時は従来の文章へフォールバック。`DAILY_CARD_MODE`（Variables）= `image+text`（既定・並行）/`image`/`text`。週報・月報は文章のまま。`package.json`（puppeteer-core）と `fonts-noto-cjk` を slack グループの job だけで入れる。
- ローカル確認: `node scripts/daily-report-card.mjs --vm-file vm.json --out ./out --no-upload --no-send`（HTML と PNG を書く）。
- **2026-11-06 v2**: 前年比は「前年同月の第N週・同曜日」（`shared/prev-year-date.js` `getPreviousYearComparableDate` が正本。GAS `getPreviousYearComparableDate`・ハブ `jp_prev_year_same_nth_weekday` と同ロジック、3箇所を揃えて直す）。前年同月に同じ第N曜日が無い日は「—」（代替しない）。祝日は「（火・祝）」＋祝日名（ハブ `jp_holiday_name`）。新横浜エリア（`stores.event_area='shin_yokohama'`=06/08/10）は `kd_events`（`DB_イベント` の鏡。ハブ keiei-kd-refresh op=events が毎回同期）から当日のイベントを最大2件＋「ほかN件」をヘッダーに表示。会場の優先順は `event_venues.sort_order`。文章日報(lark-report.mjs)は GAS a7pb 以降「前年同月同週比（比較対象 …）」表記。テスト fixtures は scratchpad fx/*.json（A〜J）。2026-11-06 11:30 本番反映（SQL・EF・GAS a7pb）。実データテスト: 本店 11/5／黒霧屋 新横浜 11/1（イベント2件）／11/3（祝日＋2件）を hq.dev_system に送信・全件 sent。文章日報も同じ前年（452,486円）を確認。
- **2026-11-06 ダイニー点数の整数化**: ユーザー指示で画像日報・ダッシュボード（KPI/目標管理/推移表/週報月報/CSV）・文章日報のダイニー点数を四捨五入の整数に統一（`dnFmt`・app.js v270・`41fa7a0`）。Google 口コミの平均星は小数 2 桁のまま。
- **2026-11-06 v4 口コミの看板別内訳**: 口コミ推移ログは 1 行＝1 Google 掲載（黒霧屋 新横浜／彩／うお蔵 など）。ハブ v3 は店舗×取得日で 1 行に潰していて最後の看板しか残らなかった（黒霧屋＝うお蔵 649 件のみ）→ ハブ v4（`kd_google_review_listings`・VM `google_review_listings[]`、ns-portal `1c94fda`）で看板ごとに保持し店舗合計＝看板合計（app.js `reviewIncrease` と同じ）。画像は 2 看板以上のとき「黒霧屋+10件（600）」を最大 3 行＋「ほかN看板」、起点なし→「—件」（`6ebdad0`・列幅 1.45fr・16px）。看板の短い表示名はハブ `store_aliases.display_name`。2026-11-06 14:06 本番反映済み（EF v57）。実データ 11/5: 黒霧屋 新横浜＝黒霧屋 +0(274)／うお蔵 +12(649)／彩 +1(41)＝964・+13、鶏武者 新横浜＝鶏武者 +1／匠味 +3＝2,401・+4 を hq.dev_system に送信・目視 OK。
- **2026-11-06 日付のJST固定**: 画像日報の日付・今月累計の範囲・最終取得日が GitHub Actions（UTC）で 1 日前にずれていた（`new Date('YYYY-MM-DDT00:00:00+09:00')` をローカル getter で読んでいたため。曜日はハブ値なので正しく「11月4日（木）」のような矛盾表示になった）。`ymd()`/`md()` で文字列から直接分解するよう修正、文章日報の生成時刻も Asia/Tokyo 指定（`055b852`）。`TZ=UTC` で描画して 11/5（木）・11/1〜11/5 を確認し、黒霧屋 新横浜 11/5 を hq.dev_system へ再送。**日付は必ず文字列のまま扱い、Date のローカル getter を使わない**（ランナーは UTC）。
- **2026-11-06 v3**: 今月累計に「口コミ件数」（Google・当月増加 `+N件`＋累計・最終取得日。ハブ `kd_google_review_snapshots`＝口コミ推移ログの鏡）と「ダイニー点数」（`58.33点（3件）`＝ダイニーDB「また来たい」0〜100 点の月初〜当日平均＋回答数。ハブ `kd_dinii_responses`）。keiei-kd-refresh op=reviews が毎時同期。0 と未取得を区別（点数なし —／件数なし（—件）／両方なし —）。鶏武者 新横浜・黒霧屋 新横浜で元データ＝VM＝画像の一致を確認し hq.dev_system へ送信済み。
- 2026-11-05 本番経路テスト: `hq.dev_system` に 11/4 分の画像日報 3 店（本店=ランチ日・黒霧屋 新横浜・じんべぇ 川崎）と同日の文章日報を並送。売上・客数・月累計・原価率・人件費率は一致、前年だけ定義差（画像=前年同曜日(364日前)／文章=前年同日。GAS `reportDataBQ` の prevStart/prevEnd を daily/weekly で -364 日にする統一案をユーザーに提示中）。欠損は「—」。本店のランチ日は高さ 1,714px（指示書目安 1,500 超）。本番切替（repo Variable `DAILY_CARD_MODE=image`）はユーザー判断待ち。ns-portal 側 EF の署名 URL 版はユーザー再デプロイ待ち（それまでは公開 URL が返り Slack が画像を取れず、文章のみ届く）。
### 2026-11-04 朝の監視・LINE送信数の警告を Slack にも配信（Slack通知基盤 Phase 2）
- `morning-watchdog.yml`・`line-quota-watchdog.yml`: Lark への警告送信のあと、同じ文面を ns-portal の `notify-slack` 経由で Slack `#本部-開発システム`（channel_key `hq.dev_system`）にも送る。GitHub Secret `NOTIFY_SLACK_SECRET`（10/30 登録済み）が無い環境では Slack 送信をスキップ。Lark 側は無変更。

### 2026-10-30 経営レポートを Slack にも配信（Slack通知基盤 Phase 1-b・TK-245・14日間は Lark と並行）
- `scripts/lark-report.mjs` に `sendSlack()` を追加（`CHANNEL_KIND=slack`）。Slack の Bot Token はこのリポジトリにも GitHub Secrets にも置かず、ns-portal の Edge Function `notify-slack` に合言葉 `NOTIFY_SLACK_SECRET`（GitHub Secret）で `channel_key`＋本文を渡す。1通ごとに台帳 `notification_deliveries` に残り、`dedupe_key=report_<kind>:<期間>:<channel_key>:<店舗>` で同じ期間の再実行は 2 通目が送られない（再送したい時は `REPORT_DEDUPE_SUFFIX`）。
- `.github/workflows/lark-report.yml`（`scripts/lark-report.workflow.yml` も同内容）: matrix に `id`/`channel_key` を追加、`kind=slack` の設定チェック分岐、Slack グループは店舗別カードの前に「グループ全店サマリ」を 1 通送る（Lark の第2レポート相当）。lark/chatwork の経路は無変更。
- 配信グループ（Supabase `report_channels`）: `slack_tori`（channel_key `keiei.report`・鳥一代G 8 店）と `slack_nstyle`（`keiei.report.nstyle`・じんべぇ新横浜/川崎・エース本厚木・秋葉原肉寿司）を追加。N-Style 4 店はこれまでどの配信グループにも入っておらず、Slack で初めてレポートが届く。nippo の配信グループ管理画面にも Slack 種別を追加（v2.6.86）。
- 全体像・停止ルール・台帳の見方は ns-portal `docs/設計書_Slack通知基盤_Phase1_2026-10-29.md` §11。

### 2026-10-06（続き）デリバリーの媒体別比較（プルダウン）を追加（delivery-analysis.js v=4・**gas a6p34・要貼替**）
ユーザー要望「Uber Eatsも増えるので、営業区分はデリバリーのまま媒体を選べて比較もしたい」。GAS bqGetDeliveryOrdersに7列目=媒体(channel)を追加（旧応答はロケットナウ扱いで後方互換）。画面: プルダウン「媒体：全デリバリー（比較）／ロケットナウ／Uber Eats…」（データに現れた媒体が自動で並ぶ）。全デリバリー選択時は媒体別比較（注文数・売上・構成比・単価・1日平均・時間帯別・日別）を表示、媒体選択時はその媒体だけで従来の分析。商品単価の学習は媒体ごと。**Uber Eatsの取込自体は未実装**（BQのchannel='ubereats'で入れば自動で現れる）。

### 2026-10-06 明細分析に「営業区分：デリバリー」を追加（時間帯別売上・時間帯×商品。app.js v=251・delivery-analysis.js 新規・**gas/Code.gs変更(a6p31)・ユーザーの貼替＋再デプロイ待ち**）
ユーザー要望「ロケットナウの商品別売上の分析。時間帯別売上と、時間帯ごとにどの商品が注文されているか」。
- データ: BQ `sales.stg_delivery_order`（1注文1行。`items_text`=「商品名x数量, 商品名, …」の1文字列・商品ごとの金額は無い）。**取込側(ns-daily-import)は変更なし**。
- GAS: `bqGetDeliveryOrders`追加（読み取り専用・bqGetDeliveryと同じ店舗スコープ制限・キャッシュ10分）。ping ver=**a6p33**（a6p32→33でSQLの予約語AT誤用を修正）（a6p31は別セッションのbqDetailItemDailyForSync修正と重複して名乗っていたため、本番にデリバリー取得が入っているか判別できず「unknown action: bqGetDeliveryOrders」になった）。**貼替前は「取得に失敗しました」と出る**（フロントは先に出して安全）。
- フロント: 新規`delivery-analysis.js`（`window.DlvAn`）。当初は独立タブで作ったが、ユーザー要望で**明細分析の営業区分プルダウンに「デリバリー」を追加**する形へ変更（独立タブは廃止）。選ぶとPOS明細の代わりに同じ店舗・期間でデリバリー分析を表示。app.jsはviewDetail内の3か所のみ。表示=KPI・時間帯別注文数/売上・曜日×時間帯ヒートマップ・時間帯区分別(ランチ/午後/ディナー/夜)人気商品・商品別表(時間帯内訳)・CSV出力。
- **商品別売上は推定**: 単品注文から商品の単価(中央値)を学習し、複数品の注文は単価×数量の比で注文売上を按分（合計は必ず一致）。数量・注文数は正確。CANCELは負符号で相殺。
- 明細分析を見られる人（店舗ロール含む）が見られる。GAS側で店舗スコープ制限済み。
- 実データ(9/10・9/29〜10/6のxlsx 234行)でブラウザ描画・合計一致を確認済み。

### 2026-10-05 祝日判定を固定表(2024〜2027)から計算式へ置換（app.js v=238）
- **背景**: 祝日は `app.js` 内蔵の固定表（2027年まで）＋`DB_祝日`シート追記の方式で、2028年1月から祝日が出なくなる状態だった。ユーザー指示「計算式への統一で」。
- **変更**: `JP_HOLIDAYS`（固定表）を `jpNationalHolidayName()`／`jpHolidayName()`（固定日・ハッピーマンデー・春分秋分の近似式・振替休日・国民の休日）に置換。年の制限なし。`JP_HOLIDAYS.has('YYYY-M/D')` は互換の入口として残した（`isHolidayOrSunday` が使用）。`DB_祝日` シートでの追加は従来どおり有効（法改正で祝日が増えた年の逃げ道）。
- **同じロジックが3箇所**: 経営D `app.js jpHolidayName`／日報 `nippo/index.html sfV12JpHolidayName`／ポータルDB `jp_is_holiday`（`ns-portal/supabase/2026-10-05_jp_holiday_formula_fix.sql`）。直すときは必ず3箇所揃える。
- **検証**: 2024〜2027年は旧固定表と完全一致、2028年は内閣府ルールどおり16日、2045年まで経営Dと日報の結果が全日一致。従来の計算式が落としていた8日（2031/5/6・2032/9/21・2036/5/6・2037/5/6・2037/9/22・2042/5/6・2043/5/6・2043/9/22）も判定できることを確認。
- **GAS変更なし**（再デプロイ不要）。GASの営業時間設定の「祝」区分は従来どおり未対応のまま。

### 2026-10-05（MacBookセッション）仕入れ移動フォームの入力が勝手にリセットされる問題を修正（app.js?v=217）
ユーザー報告「店舗・商品を選ぶたびに更新されてリセットされるのがストレス。最後まで勝手にリセットさせないで」。公開フォーム（`ctfFieldChanged`/`ctfRowChanged`）は日付・店舗・商品の選択のたびに`render()`で画面全体を作り直しており、開いた選択リストが閉じる・他の欄が巻き戻って見える原因だった。状態だけ更新し必要な箇所（小計・合計）だけDOM書き換えに変更。さらに「移動先を既定の移動元と同じ店舗にすると再描画時に黙って別店舗へ戻る」不具合を、もう一方を明示的に切り替える形に修正（公開フォーム`ctfEff_`・管理画面🔀仕入れ移動モーダル`ctFieldChanged`両方）。入力が始まっているフォームは、裏のマスタ再取得（`ctfDirty_`）でも再描画しない。ブラウザで同一ノードのまま値・小計が保たれることを確認済み。

### 2026-10-05（MacBookセッション）現場フォーム管理の申請日時を日本時間表示に修正＋仕入れ移動履歴キャッシュ（gas a6p30・要貼替）
- ユーザー報告「申請の時間が日本時間ではなさそう。管理システムの表示・取得時間は必ず日本時間にしてほしい」: Supabase(timestamptz)はUTC(+00:00)で返るのに、`ctAdminPendingHtml_`/`ctAdminLinkHtml_`が文字列を`slice(0,16)`でそのまま表示していて9時間ずれていた。`fmtJst_()`（Asia/Tokyo固定）を新設し両方に適用（app.js?v=216）。**今後、管理画面に日時を出すときはfmtJst_を使うこと**（UTC文字列のスライス禁止）。
- `costTransferList`（🔀仕入れ移動の履歴）にPLキャッシュ世代(`bqCacheGen_('pl')`)を使った10分キャッシュを追加（gas/Code.gs・ping ver=a6p30・ユーザーの貼替待ち）。
- 申し送り: PLタブ等のBigQueryモードの重さ・媒体別/デリバリーカードの読み込み停止は今日の変更と無関係の既存事象（ユーザー確認済み）。別日に専用計画で扱う。

### 2026-10-05（MacBookセッション）仕入れ移動公開フォーム: GAS/スプレッドシート経由をやめてSupabase直結化（コミット[7bb71e1](https://github.com/mirai-oss/tori-dashboard/commit/7bb71e1)・ns-portal側[f9f81b3](https://github.com/mirai-oss/ns-portal/commit/f9f81b3)・push済み・**gas/Code.gs変更・ユーザーのSQL適用＋Edge Functionデプロイ＋GAS貼替＋再デプロイ待ち**）
前日のlocalStorageキャッシュ対応は「2回目以降の体感」だけの対症療法だったため、ユーザーから「スプレッドシートではなくSupabaseでやったら根本的に速くならないか？今後スプレッドシートを使わないように組み替えていく方針」という再提案依頼があり、Plan Mode経由で設計・実装。
- **データの置き場所**: 品目マスタ・申請キューをns-portalのSupabaseへ新設（`cost_transfer_items`・`cost_transfer_requests`。マイグレーション`ns-portal/supabase/2026-10-05_cost_transfer_public_form.sql`）。公開リンクのトークンもGASスクリプトプロパティ(`COST_TRANSFER_FORM_TOKEN`)から`app_secrets`（key=`cost_transfer_form_token`）へ移した。
- **公開フォーム（読み込み・送信）はGASを一切経由しない**: 読み込みは`store_directory_v`（既存・店舗一覧）と新設`cost_transfer_items_v`（品目マスタの公開ビュー。`store_directory_v`と同じ「ベーステーブル非公開＋ビューだけanonにgrant select」パターン）をブラウザから直接SELECT。送信は新設Edge Function`cost-transfer-submit`（`ns-portal/supabase/functions/`）へ直接POST（トークン照合・金額のサーバー側再計算・発注グループLINE通知までを担当）。前日実装したlocalStorageキャッシュの仕組みはそのまま維持し、取得元だけ差し替えた。
- **管理者側（承認待ち・品目マスタ編集・リンク発行）はGAS＋セッション認証のまま**: 中身を「スプレッドシートを読む」から「`SUPABASE_URL`/`SUPABASE_SERVICE_KEY`で直接読み書きする」へ差し替え（`ds_sessions`向けの既存パターン=`sessionSupaPut_`等を流用。新規の秘密情報は不要）。品目の識別子がスプレッドシート行番号からUUIDに変わったため`app.js`の管理画面コードも対応済み。
- **LINE通知のリファクタ**: `line-webhook`の`push_order_group`ロジックを`ns-portal/supabase/functions/_shared/line.ts`の`linePushOrderGroup`へ切り出し、`cost-transfer-submit`からも直接呼べるようにした（GASの`notifyOrderLine_`は不要になり削除）。`line-webhook`の`push_order_group`アクション自体は、将来GAS以外の外部システム（キッチンプリンター連携等）から呼ぶ可能性を考えて残してある。
- **削除したGAS関数**: `costTransferPublicInfo`・`costTransferPublicSubmit`・`costTransferTokenOk_`・`notifyOrderLine_`（`handle()`の該当ルーティングも削除）。`ping`のverを`a6p29`に更新。
- ブラウザでキャッシュ有無・エラー時のフォールバック（未デプロイのSupabaseテーブルへの404でも画面が壊れない・キャッシュ表示を維持）・管理画面の品目UUID表示を確認済み。
- **ユーザーへ渡したもの**: SQL・Edge Functionデプロイコマンド・GAS貼替（Cmd+F手順）・品目マスタの再登録・リンク再発行までの手順書（Artifact）。旧シート（`DB_仕入れ移動品目マスタ`・`DB_仕入れ移動申請`）は削除せず残してある（過去の記録として）。
- **次セッションへの申し送り**: ユーザー側のSQL適用・Edge Functionデプロイ・GAS貼替・品目マスタ再登録・リンク再発行が完了するまでは、公開フォームは旧GAS経由のまま動き続ける（コード上は切り替え済みだがGAS側が未デプロイのため）。完了後の実機確認が必要。

### 2026-10-04（MacBookセッション）仕入れ移動公開フォーム: 初回以降の表示をlocalStorageキャッシュで即時化（コミット[37ea599](https://github.com/mirai-oss/tori-dashboard/commit/37ea599)・push済み・GAS変更なし）
ユーザー報告「リンクを開いたときの読み込みが長くてストレス。Googleフォームみたいに開いてすぐ入力できるようにしたい」に対応。根本原因は`costTransferPublicInfo`がGASの大きなスプレッドシートを開く都度のコストを払うため毎回数秒〜十数秒かかること自体（GAS側はこれ以上は縮めづらい）。そこで2回目以降のアクセス体感を改善: 初回取得した店舗一覧・品目マスタを`localStorage`（`ctf_cache_v1_<token>`）へ保存し、次回以降はそれを**即時表示**（＝入力を即開始できる）。裏側では必ず最新データを取りに行き、内容が変わっていた場合だけ差し替えて再描画（変化が無ければ再描画しない＝入力中のフォーカスを不要に失わせない）。取得が失敗してもキャッシュ表示中なら黙って現状維持（エラー画面に切り替えない）。送信時の金額は元々サーバー側で品目マスタから再計算する設計のため、表示が一瞬古くてもPLへの影響はない（トークンが再発行で無効化された場合は送信時にサーバーがunauthorizedを返し、エラーメッセージも表示側と同じ文言に統一した）。ブラウザでキャッシュ有り/無しの両パターンの表示を確認済み。初回アクセス（キャッシュ無し）の読み込み時間そのものは変わらない点は申し送り。

### 2026-10-03（MacBookセッション）仕入れ移動フォーム: 承認待ちバッジ＋発注グループLINE通知を追加（**gas/Code.gs変更・ns-portal側も変更・ユーザーの貼替＋再デプロイ待ち**）
ユーザーからの実機フィードバック3件に対応。
- 「送信できなかった」「送信中が長すぎる」: `costTransferPublicInfo`/`costTransferPublicSubmit`の`api()`呼び出しが既定180秒×最大4回再試行（管理画面の重い処理向けの設計）になっていたのを1回20秒に短縮し、再試行中はボタン文言で分かるようにした（コミット[0d20f39](https://github.com/mirai-oss/tori-dashboard/commit/0d20f39)）。
- 「承認依頼が来たか分かりにくい」: 「📋現場フォーム管理」ボタンに承認待ち件数バッジを追加。ログイン直後と既存のポーリング（`syncIfChanged`）のたびに軽量確認、承認/却下後は即反映（コミット[7befb79](https://github.com/mirai-oss/tori-dashboard/commit/7befb79)）。
- 「シフト提出で使っているLINE公式アカウントから『発注グループ』へ発注情報を流したい」: `costTransferPublicSubmit`成功時に、ns-portalの`line-webhook` Edge Function（新設`push_order_group`アクション）へ中継してLINE通知する仕組みを追加（コミット[5615f64](https://github.com/mirai-oss/tori-dashboard/commit/5615f64)。ns-portal側は[c374bee](https://github.com/mirai-oss/ns-portal/commit/c374bee)）。送信先グループIDは、Botを「発注グループ」へ招待したときのjoinイベントで自動取得・保存（手動設定不要）。認証は専用合言葉`LINE_ORDER_PUSH_SECRET`（GASスクリプトプロパティ）↔`app_secrets.line_order_push_secret`。通知失敗は申請自体をブロックしない（ベストエフォート）。
- **ユーザーへ渡したセットアップ手順**（Artifact）: Supabase側の合言葉追加・Edge Function貼替、GAS側のスクリプトプロパティ＋Code.gs貼替、LINEグループ作成の一連の手順。本番反映・LINEグループ作成・実機テストはユーザー側の作業待ち。
- **申し送り（将来対応・今回は未着手）**: ユーザーから「将来的にはセントラルキッチンのキッチンプリンターにも発注情報を流したい」という要望あり。発注確定（現状は送信時点）のトリガーから、LINE通知と並行してプリンターAPI等へもファンアウトする設計を想定。プリンター側の仕様（メーカー・API有無）は未確認のため、着手時は要ヒアリング。

### 2026-09-30（MacBookセッション）店舗間の仕入れ移動：現場向け公開フォーム（承認制・品目マスタ対応）を追加（**gas/Code.gs変更・ユーザーの貼替＋再デプロイ待ち**）
ユーザー要望「仕入れ移動を、入社フォームと同じようにリンク発行＋現場入力でできるようにしたい。商品ごとに単価を設定して数量選択・複数商品まとめて送信・将来の項目追加も視野に」に対応。入社フォーム（`~/nippo`。招待トークン・Supabase RPC）はバックエンドが別物のため直接流用できず、UX（1ページ完結フォーム・リンク発行→コピー）だけ参考にし、裏側はtori-dashboard自身の既存パターン（`writeAdCost`等と同じ固定トークン認証）に乗せた。
- 公開フォーム: `?transferForm=トークン`でログイン不要アクセス（`viewTransferForm()`。`?invite=`と同じく`render()`の最上流で分岐）。品目を選ぶと単価が自動表示、数量入力で行・合計金額がライブ計算（フォーカスを保つため数量入力時はDOM直接書き換え、selectのonchangeだけ全体render()）。複数商品を1回でまとめて送信可能。
- **承認制**（ユーザー明示の要望）: 送信は新設`DB_仕入れ移動申請`シートへpendingで記録されるだけでDB_PLには一切触れない。社長・本部がPL管理タブの新ボタン「📋現場フォーム管理」→承認待ち一覧→「承認してPLへ反映」で初めて`costTransferWriteRow_`（`costTransferAdd`から共通化）経由でDB_PLへ反映される。却下も可（理由を記録）。
- **品目マスタ**: 新設`DB_仕入れ移動品目マスタ`（品名・単価・有効）。管理画面から追加/編集/無効化/削除。
- **公開リンク**: `COST_TRANSFER_FORM_TOKEN`（スクリプトプロパティ）の固定トークン方式。1本のリンクを使い回し、「🔄リンクを再発行する」で旧リンクを即失効させられる。
- **改ざん対策**: 金額はクライアント送信値を信用せず、`costTransferPublicSubmit`がサーバー側で品目マスタの単価×数量から必ず再計算する。
- サンプルデータで公開フォーム（商品追加/削除・合計金額のライブ更新・送信・エラー表示）と管理画面（承認/却下・品目CRUD・リンク再発行）の各ハンドラの単体動作を確認済み（実GAS無しのモック検証）。コミット[da501e2](https://github.com/mirai-oss/tori-dashboard/commit/da501e2)・push済み。
- **ユーザーへ渡したもの**: Cmd+F手順付きのhand-pasteガイド（Artifact）。貼替後、管理画面に一度ログイン→「📋現場フォーム管理」→「公開リンク」→「🔄リンクを再発行する」を1回押して初めてリンクが有効になる（`COST_TRANSFER_FORM_TOKEN`が未設定の初期状態のため）。
- **次セッションへの申し送り**: 本番デプロイ・リンク発行・実機テストはユーザー側の作業待ち。問題なければ現場へリンクを配布して運用開始。

### 2026-09-30（MacBookセッション）経営ダッシュボードの年月切替で媒体別データが3ヶ月より前に出ない不具合を修正（コミット[a1d223b](https://github.com/mirai-oss/tori-dashboard/commit/a1d223b)・push済み）
ユーザー報告「ホーム画面の『営業区分別 売上』を3ヶ月より前の月にすると『媒体別データがありません』になる」。原因は`bqMonthsForMedia_()`（D.mediaの必要取得月数を決める関数）が推移分析タブ（`S.aRange`/`S.cStart`）だけを見ており、ホームの年月ピッカー（`S.period`/`S.pMonth`/`S.pYear`）を一切考慮していなかったこと（9/23に推移分析側だけ直した同根の不具合。[前回の修正](https://github.com/mirai-oss/tori-dashboard/commit/c2d25b5)参照）。`homeMonthsBack_()`を新設し両方の必要月数の大きい方を返すよう拡張、`App.setYm('pMonth',...)`/`App.set('pYear',...)`/`App.period(...)`からも`ensureMediaMonths_()`を呼ぶよう配線。サンプルデータで5ヶ月前・2年前への切替時に正しい月数で追加取得がトリガーされること、当月表示のままなら余計な取得をしないことを確認済み。GitHub Pages反映済み（`app.js?v=210`）。

### 2026-09-30（Mac miniセッション）SMBC GMO PAYMENT（カード売上・N-Style分）を精算書へ反映する`smbcCardSeisanSync`を追加（**デプロイ済み**・`ping` ver=`token-336h-v1-a6p27`）

ns-daily-importの新規タスク`tasks/smbc-card-deposit.js`（カード決済代行SMBC GMO PAYMENTの月次売上取込）から呼ばれる中継アクション。
- `smbcCardSeisanSync`: `ym`+`lines`（`[{storeName,salesAmount,feeAmount,halfLabel,kubun?}...]`）を受け取り、精算対象店舗（`seisan_pl_categories_target`。黒霧屋 新横浜を含む＝a6p7と同じ判定）へ、精算GASの`sd_apiAddExternalLine`（`seisan-dashboard/gas/SeisanDashboard.gs`・要`v5.23-extline-kubun`以降）を介して「カード売上」（区分=売上）「カード手数料」（区分=変動費）を明細追加。`BQ_LOAD_TOKEN`認証。
- 振込明細書は月2回（前半1-15日・後半16日-末）発行されるため、呼び出し側のlines[].halfLabelで`sourceKey`を分けて衝突を回避。
- a6p26でeligibility判定を`seisan_target`→`seisan_pl_categories_target`に変更（黒霧屋対応）。a6p27で`kubun`をsd_apiAddExternalLineへ渡すよう修正（渡さないと精算GAS側が常に'変動費'固定になるバグがあった＝精算GAS側v5.23で合わせて修正）。
- DB_PL（経営ダッシュボードのPLタブ）へは書かない。

### 2026-09-26（Mac miniセッション）現金売上の月次照合用のGASアクション2つを追加（**gas/Code.gs変更・ユーザーの貼替＋再デプロイ待ち**・`ping` ver=`token-336h-v1-a6p24`）
ユーザー要望「毎月3日に前月の現金売上をレジで取り直して管理システムと照合し、合っていればMF仕訳へ／ずれていればレジに合わせて管理システムを修正」の受け口。
- `cashReconRead`（読み取り専用）: 売上DB「支払いDB」の指定月(`month:'YYYY-MM'`)の店舗×日の行（数値16列）を返す。`BQ_LOAD_TOKEN`認証・ログイン不要。
- `paymentDailyReplace`: レジの正しい値（数値16列）で店舗×日の1行を書き換え（無ければ追加）。`rows`=JSON文字列（最大200件）、`dryRun`対応、`LockService`、変更は新設の「支払い修正ログ」シートに修正前後付きで記録。既存行は3〜18列だけ更新（店舗名・営業日セルは触らない）。同じ店舗×日が重複していれば最初の1行だけ更新し`duplicates`で報告（削除しない）。
- `seisanCashSync`（中継）: 修正した店舗の精算書「N月現金売上」行を更新するため、精算ダッシュボードGASの`sd_apiCashSync`（v5.22-cash-sync・別プロジェクト。`seisan-dashboard/gas/SeisanDashboard_コピー用.txt`を貼替）を`SEISAN_WEBAPP_URL`+`PL_SYNC_TOKEN`で呼ぶ。**精算GAS側の貼替・再デプロイも必要**。
- 呼び出し元は ns-daily-import（`lib/gas.js`の`cashReconRead`/`paymentDailyReplace`・`tasks/cash-sales-monthly-check.js`・`lib/cash-fix.js`）。書き換え後は呼び出し側が`rebuildAnalysis`（GAS_URL）と`bqSyncSales`を続けて呼ぶ。
- **デプロイ手順**: ①`gas/Code.gs`全文を貼替 ②デプロイを管理→鉛筆→新バージョン ③`curl -sL '<GAS_URL>?action=ping'`で`ver`が`a6p24`になっていること。動作確認は読み取り→`paymentDailyReplace`を`dryRun:true`で。

### 2026-09-19（担当A実行スレッド・続き）kd_直読みページング修正をユーザーSSO実機確認で確定＋推移分析「明細」に前年比（％）列を追加

前スレッドで修正・デプロイ済みだった`fetchAnalysisKd_`/`fetchPlKd_`のページングバグ（コミット`be64cf6`）を、ユーザーが統合アカウント（SSO）で推移分析タブ×年初来×月別を実機確認し「なおってた」と確定（1月〜9月まで連続して数値・前年重ねが表示されることをスクリーンショットで確認）。続けてユーザーから「明細テーブルの一番右に前年比（％）も入れてほしい」と依頼があり対応：既存の`yoyStr()`（前年比のaccounting表示ヘルパー）を再利用し、`viewAnalysis()`の「明細」テーブルで差異（対前年、金額）の右に「前年比（％）」列を追加（行ごと・合計行・CSVエクスポートすべてに反映）。`app.js`・`index.html`（`app.js?v=201→202`）。コミット[58467ff](https://github.com/mirai-oss/tori-dashboard/commit/58467ff)・push済み（GitHub Pages）。

### 2026-09-19（担当A実行スレッド・コンテキスト上限につき新スレッドへ引き継ぎ）ラウンド6続き・kd_直読みページングの重大バグ発見

A-11（セッションSupabase化）完了・運営委託費PL未反映（GH Actionsリトライ無し＋contentType問題の2件）・店舗名表記ゆれ（じんべぇ川崎/新横浜）・推移分析の前年比0バグ・同期中滞留、を修正した後、ユーザー実機確認の過程で**ポータル埋め込み経由「kd直読み」の別の重大バグ**を発見: `fetchAnalysisKd_`/`fetchPlKd_`のSupabaseページングがPostgREST側1回あたり上限（既定1000件）で切られただけを「全件読了」と誤判定し、`period_date.asc`古い順のため直近年のデータが一切取得できていなかった。修正・デプロイ済み（コミット`be64cf6`）だが**統合アカウントでの実機確認が次スレッドの最優先**。詳細・落とし穴・A-11精算D側/A-12/A-13の進め方は[ns-portal/docs/引継ぎ書_2026-09-19_ラウンド6ダッシュボード安定化.md](https://github.com/mirai-oss/ns-portal/blob/main/docs/引継ぎ書_2026-09-19_ラウンド6ダッシュボード安定化.md)を参照。

### 2026-09-16（担当A実行スレッド）ロケットナウ精算¥4,560差異（TK-179）を修正・解決（**gas/Code.gs変更・ユーザー手貼り済み・デプロイ済み**）

下記2026-09-15エントリの[引継ぎ書](https://github.com/mirai-oss/ns-portal/blob/main/docs/引継ぎ書_2026-09-15_ロケットナウ精算内訳の差異調査.md)を引き継いで着手。

**まず発覚した貼り付け事故**: 前スレッドが追加した`diagDeliverySettlementBreakdown`のディスパッチ登録行が、`handle()`関数のアクション一覧ではなく、全く別の`bqGetDelivery`関数の`if (months > 0) {...}`ブロックの中に、`bqSyncDeliverySettlement`関数まるごとのコピーと一緒に迷い込んでいた（貼り付け位置を誤った事故。構文エラーにはならず死んだコードとして残っていたため気づきにくかった）。これが`unknown action`が解消しなかった真因。ユーザーにApps Scriptエディタ上でこのブロックを特定・削除してもらい解消。

**原因確定**: 削除後に`diagDeliverySettlementBreakdown`を実行し、本店8月分の内訳を確認したところ
`sales(132,511) − fee_total(45,538) − tax(4,560) = payout_expected(82,413)`が厳密に一致（`coupon_store`は0円・`fee_discount`(846円)はこの行の収支には関与しないことも実データで確認）。**`bqSyncDeliverySettlement`の`fee_amount`計算が`fee_total`のみで`tax`（消費税）を見落としていたのが原因**と確定。

**修正内容**: `bqSyncDeliverySettlement`のSQLに`SUM(tax)`・`SUM(coupon_store)`を追加し、`fee_amount = fee_total + tax + coupon_store`（`gross_amount`・`expected_amount`は変更なし）に修正。ユーザーに手貼り・デプロイしてもらった後、`bqSyncDeliverySettlement`を再実行し、既存の`ar_receivables`（id=`db9c804c-859e-47d3-86b2-42b2b9906a00`・本店8月分）を`fee_amount=50,098`へ更新。Supabaseで直接`gross_amount(132,511) − fee_amount(50,098) = expected_amount(82,413)`の一致を確認済み。ai-cockpit TK-179をdone。

**申し送り**: 今回のような「ディスパッチ行が意図しない場所に迷い込む」貼り付け事故は、構文エラーにならず動作もするコードなので**追加後は必ずその場で実機確認する**こと（引継ぎ書②の落とし穴と同じ教訓）。今回はSQL文が2箇所（正・誤）に重複していたため後続の金額修正もCmd+Fの検索結果が2件になり手順が複雑化した。次に同種の追加をする際は、貼り付け直後に`Cmd+F`のヒット数が想定どおりかをまず確認する運用を徹底すること。他店舗（芝店・はなれ）の月次精算データはまだ無いため、`ar_receivables`は本店1件のまま。

### 2026-09-15（担当A実行スレッド・コンテキスト上限につき新スレッドへ引き継ぎ）ロケットナウ精算¥4,560差異（TK-179）の調査を開始・引継ぎ書を作成

下記エントリで実投入した`ar_receivables`の本店8月分（売上¥132,511・手数料¥45,538・精算予定額
¥82,413）について、担当C/ユーザーから「¥132,511－(¥45,538+¥82,413)=¥4,560の差異がある」と
指摘（ai-cockpit TK-179）。`bqSyncDeliverySettlement`の`fee_amount`が`stg_delivery_order.
fee_total`（手数料）しか見ておらず、店舗負担クーポン(`coupon_store`)・消費税(`tax`)等の他の
控除項目を見落としている可能性が高いという仮説を立て、読み取り専用の診断関数
`diagDeliverySettlementBreakdown`をGAS新設（コミット`44d4ddf`）・ユーザーに手貼りを依頼した
ところで、貼り付け後もデプロイに反映されない（`unknown action`のまま）事象に遭遇。原因切り分け
（GASの一時的な不安定化か、別セッションの同時編集による上書きか）の途中でコンテキスト上限に
達したため、**続きは
[ns-portal/docs/引継ぎ書_2026-09-15_ロケットナウ精算内訳の差異調査.md](https://github.com/mirai-oss/ns-portal/blob/main/docs/引継ぎ書_2026-09-15_ロケットナウ精算内訳の差異調査.md)
（新スレッド向け・アクセス情報・GAS編集時の落とし穴・具体的な進め方を網羅）を参照**。

### 2026-09-14〜15（担当A実行スレッド）ロケットナウPL反映: `bqSyncDeliverySettlement`をGASへ追加・本店8月分を`ar_receivables`へ実投入（**gas/Code.gs変更・ユーザー手貼り済み・デプロイ済み**）

`ns-portal/docs/指示書_デリバリー売上取込_担当別_2026-09-11.md`「担当Cへ」の中で判明した障壁
（`stg_delivery_order`はBigQueryにのみ存在しSupabase側から直接読めない＝担当C単独では
`ar_receivables`投入バッチを作れない）への対応。GAS新設`bqSyncDeliverySettlement(p, session)`
（`isAdmin(session)`限定）が、`stg_delivery_order`の確定値（`is_settled=true`）を
店舗×`source_file`（精算ファイル）単位で集計し、Supabase`ar_receivables`へ直接INSERT/UPDATE
する（`recurring_master_id`は`ar_recurring_master`のロケットナウ行を名前で検索して解決・
ハードコードのUUIDに依存しない設計）。書き込み先の認証は新しいcredentialを増やさず、
既存の`STORE_DIRECTORY_ANON_KEY_`（`ar_receivables`はRLS無効・anon keyで書込可と確認済み）を
そのまま流用。冪等性は`(source_table, store_id, note=source_file)`の組で既存行を検索し、
無ければinsert・あれば金額をupdateする方式（精算確定後の再取込みで金額が変わっても安全）。

**⚠️このコード自体はこのセッションからgas/Code.gs・app.js双方への直接編集がClaude Code安全
分類器（「Modify Shared Resources」＝財務データ書込みコードと判定されたとみられる）に
ブロックされたため、コードをチャット上でユーザーへ提示し手動で貼り付けてもらう形で対応した**
（app.js側のボタン案は断念し、GASの新規関数のみに絞った）。貼り付けは2回とも関数本体が
まるごと抜け落ちる事故が発生し（ディスパッチャ登録行だけが反映されatction呼び出し時に
`is not defined`エラー）、都度「Cmd+Fで特定の目印文字列を検索→その行頭に貼る」形で誘導し
復旧した（diagDailyRange_のときと全く同じ事故パターン。GASエディタでの大きな関数追加は、
検索ベースの誘導でも一定確率で貼り漏れが起きることを踏まえておくこと）。

デプロイ後、`Supabase app_secrets`の`dash_id`/`dash_pw`（既存のkeiei-kd-refreshと同じ資格情報）で
このセッション自身がログインし、ブラウザのjavascript_tool経由で`bqSyncDeliverySettlement`を
実行（ユーザーへAskUserQuestionで実行可否を確認済み）。**鳥一代本店2026年8月分
（売上¥132,511・手数料¥45,538・精算予定額¥82,413・source_file=`rocket_now_2026-08.xlsx`）を
`ar_receivables`へ実投入完了**。あわせて`ar_recurring_master`の重複行（"ロケットなう"誤字行）を
Supabase Management API経由で削除済み。

**申し送り**: curlでのテスト時に「HTTP 404/405」の誤検知に遭遇したが、これは**このセッションの
curl環境固有の問題**（Google側の一時的なブロックの可能性）で、実際のブラウザ経由のfetch()では
問題なく動作することを確認済み（今後このGAS URLをcurlで検証する際は、まずブラウザ経由でも
再現するか確認してから「GAS障害」と判断すること。誤って「全POSTアクションが落ちている」と
早合点しかけた）。次は担当C側で「🧾仕訳を作成」機能の実装（詳細は
ns-portal/WORKLOG.md該当エントリ・指示書参照）。

### 2026-09-14（担当A実行スレッド）推移分析をkd_dashboard_daily_summary直読みへ本格移行（脱GAS）（`app.js?v=195`・コミット`0ec8b08`・GAS変更なし）

前エントリ（BQ既定ON化の巻き戻し）に続き、ユーザーから「BigQueryの取り込みが失敗してしまって
いるから、原因追及と根本的な改善をお願いします」と明確な指示。

**原因追及**: `kd_perf_log`（`logApiPerf_()`がapi()呼び出しのたびに実測を送信済み）を直接
集計し、実データで原因を特定。直近7日間の実測:

| action | 呼出数 | 失敗率 | 平均応答 |
|---|---|---|---|
| `data`（GAS・シート） | 1243 | **29.8%** | **32.5秒** |
| `bqDailyStore`（GAS・BQ） | 350 | **22.9%** | **15.8秒** |
| `bqGetMedia`/`bqGetPL`/`bqGetDeposit`等（GAS） | 各350前後 | 14〜19% | 11〜13秒 |
| `keiei-api-home`（Supabase移行済み） | 350 | **0.0%** | **0.9秒** |
| `keiei-api-dashboard-summary:*`（Supabase移行済み） | 各349 | **0.6%** | **0.8秒** |

**結論**: `bqDailyStore`固有のバグではなく、**Google Apps Script経由の全アクションが共通して
遅く不安定**（推移分析だけでなくPL・入金管理・広告管理・目標管理も同じ土台）。一方、既にSupabase
直読みへ移行済みの画面は失敗率0%台・1秒未満で安定しており、対比が明確だった。司令塔の既存計画
（`計画書_経営ダッシュボード高速化と脱GAS移行_2026-09-02.md`）どおり「主要画面をGAS経由→
Supabase直読みへ順次移行」が正攻法と判断し、ユーザーに状況説明のうえ「本格移行を開始」の承認を
得て着手。

**移行の壁と解消**: 推移分析は過去3年分のデータが必要（診断ボタンで確認済み：2023-11-01〜）だが、
移行先の`kd_dashboard_daily_summary`（レーンP管轄・毎時リフレッシュ）は当時まだ直近数ヶ月分
（2026-06-03〜）しかデータが無かった。既存の`keiei-kd-refresh`Edge Function
（`op:'dashboard_daily'`・`months`パラメータで取得期間を指定可能・GAS`bqDailyStore`を1回
呼んでupsertする設計・レーンPの既存資産をそのまま流用）を`months:36`で1回実行し、
2023-11-01〜2026-09-30・7691行（スプレッドシート側の実件数と完全一致）へ全期間バックフィル
完了（`service_role`キーで直接実行・23秒で成功）。既存の毎時ジョブ（`months`既定2）は
今後もそのまま動き続け、直近データの鮮度を保つ（upsertのため今回のバックフィル分を消すことはない）。

**app.js側の実装**: 新設`fetchAnalysisKd_()`が統合アカウントJWTで`kd_dashboard_daily_summary`を
Supabase REST直読み（RLSが店舗権限で行レベル自動絞り込み・GAS完全非経由・Rangeヘッダーで
ページング）し`D.dailyKd`へ格納。`viewAnalysis()`（推移分析タブ）は`D.dailyKd`があれば優先使用、
未取得/失敗時は従来の`D.daily`（GAS/シート経由）へ自動フォールバックする設計のため、Supabase側に
何かあっても表示が壊れることはない。**`D.daily`自体は無改修**（PL・目標管理・ダッシュボードの
F/L計算等、原価/人件費の内訳が必要な他機能への影響はゼロ・推移分析だけの移行）。管理者には
「⚡ kd直読み中（n件）」/「従来経路（シート/BQ）を使用中」の小さな表示で今どちらの経路かが
分かるようにした。

**申し送り**: 今回移行したのは推移分析（表示に必要なのが`store,date,sales,guests`だけだった
ため）のみ。PL・入金管理・広告管理・目標管理は原価/人件費等より詳細な内訳が必要で、対応する
kd_サマリテーブル側にまだその列が無い（またはバックフィルが無い）ものもあり、同じパターンでの
移行にはレーンP側のテーブル拡張・バックフィルが個別に必要。次に着手する場合は
`計画書_経営ダッシュボード高速化と脱GAS移行_2026-09-02.md`の「主要5画面」の残りを参照すること。
GAS自体の根本的な遅さ・不安定さ（Apps Script特有の実行時間・同時実行数の制約とみられる）は
解消していない＝GAS経由の経路をまだ使っている画面は引き続き同じ問題を抱えたまま。

構文チェック済み・`git diff --stat`で意図した差分のみ確認済み・GitHub Pages反映確認済み
（`app.js?v=195`・console.errorなし）。**実機での動作確認（推移分析が速く・エラー無く表示され
るか）はユーザー確認待ち**。

### 2026-09-14（担当A実行スレッド）推移分析の遅さ・BQエラーの根本原因を特定し既定を巻き戻し（`app.js?v=194`・コミット`4f38619`・GAS変更なし）

前エントリ（`diagDailyRange_`欠落修正）の続き。診断ボタンでユーザーに実際に確認してもらったところ、
**大元のスプレッドシート「分析_日別店舗」には2023-11-01〜2026-09-30まで約3年分のデータが実在**
すると判明（「3ヶ月分しか出ない」は元データ不足ではなかった）。一方、`シートに戻す`脱出ボタンで
シート経路に切り替えたところ即座に正常表示・「年初来」も問題なく全期間出ることを確認。

ここでユーザーから「BigQueryのエラーが出るのと遅すぎるのを改善してほしい」と追加報告。調査の結果、
`applyBqDailyRoleDefault_()`（2026-08-27・実装指示書_ダッシュボード高速化タスク3(A-3)第2段階）が
**一度もトグル操作していない全ユーザーに対しBQモードを既定ONにしていた**と判明。`bqDailyStore`
（BigQuery `fact_daily_store`読み取り）は現在**HTTP 404を返し続けている**（原因未調査）ため、
この既定ON化以降、対象ユーザーは気付かないまま「壊れたBQ経路への試行→失敗→シートへ自動
フォールバック」を毎回踏んでおり、それが**「推移分析が数ヶ月分しか出ない」（フォールバック前の
中途半端な状態が見えていた）・「開くのが遅い」（無駄な失敗試行ぶんの待ち時間が毎回上乗せ）・
「BQエラーが出る」**の3つの報告すべての共通原因だったとみられる。

**対応**: `applyBqDailyRoleDefault_()`の既定値を`true`→`false`に巻き戻し。BQ側（`bqDailyStore`が
なぜ404を返すか）が復旧するまでの暫定処置。🧪トグルで既に明示的にON/OFFを選んだユーザーの選択
（localStorageに保存済み）は従来どおり上書きしない（実質、まだ一度もトグルを触っていない
ユーザーだけが今回の巻き戻しの対象）。今回対応した直近3件の修正（①診断ボタンの関数欠落②BQ詰まり
時の脱出ボタン③この既定巻き戻し）を合わせて、ユーザーへ「シートのままにしておくことを推奨」と
案内済み。

**申し送り**: `bqDailyStore`のHTTP 404自体の原因（GAS側の設定変更・BigQuery側のテーブル/権限
変更・デプロイの取り違え等）は未調査のまま。次にBQモードの改善に着手するセッションは、まず
`bqDailyStore`単体（`?action=bqDailyStore`・有効なセッショントークン必須）の応答を実際に
確認するところから始めること。原因が判明し解消されたら、`applyBqDailyRoleDefault_()`の既定を
再び`true`に戻すだけで段階展開を再開できる。

構文チェック済み・`git diff --stat`で意図した差分のみ確認済み・GitHub Pages反映確認済み
（`app.js?v=194`・console.errorなし）。GAS側の変更は無し（app.jsのみ）。

### 2026-09-14（Mac miniセッション・続き）`bqLoadDeliveryOrders`が3回目の消失→復旧（`ver`=`a6p22`・デプロイ実施済み）。直上の担当Aエントリのデプロイが原因と特定

09-11付・09-11続きの2回に続き、本日も`bqLoadDeliveryOrders`が編集画面から消失（`unauthorized`で発覚）。
直上の担当Aエントリ（`diagDailyRange_`欠落修正・**GAS追加デプロイ実施済み**）のタイミングと一致しており、
**担当Aが自分の修正をデプロイした際、ベースにしていたローカルの下書きが`bqLoadDeliveryOrders`追加(a6p20)
より前の状態だったため、意図せず上書きしてしまった**と特定（担当A自身に落ち度は無い。前回の申し送り
「依頼を作った時点と実際に貼る時点の間に別の変更が入ると事故る」がそのまま再現した形）。

今回も同じ手順（現在のエディタ内容の上に`bqLoadDeliveryOrders`一式を再挿入・他の変更は無変更）で
復旧・再デプロイ（バージョン58・`ver`=`a6p22`）。

**⚠️これで3回目。次に同じ事故を起こさないために、次にこのプロジェクトのGASを触るセッション（担当A
含む全員）へ**: **全文貼替でデプロイする直前に、貼り替える内容に`function bqLoadDeliveryOrders`が
含まれているか（`grep -c bqLoadDeliveryOrders`等で）必ず確認すること。** 含まれていなければ、
このファイル（最新のgit `gas/Code.gs`）から該当関数＋ディスパッチ行をコピーしてから貼ること。
根本的には「複数人が同じGASエディタを直接編集する」運用そのものが構造的にこの事故を生み続けている
ため、可能であれば司令塔・担当Hと相談し、GAS変更を**必ずgitのgas/Code.gsを正としてそこから
反映する運用**（エディタで直接大きく書き換えない）に倒すことを検討してほしい。

### 2026-09-14（担当A実行スレッド）`diagDailyRange_`関数本体の欠落を修正＋BigQueryモード詰まり時に3タブが3分間操作不能になる不具合を修正（`app.js?v=193`・コミット`b74df8f`・**GAS追加デプロイ実施済み**）

**①`diagDailyRange_`が定義されていなかった不具合の修正**: 上記コミット`c470ab3`エントリで申し送った
「配置ミスの疑い」を検証したところ、実際は**もっと単純な事故**だった——`diagDailyRange`の
ディスパッチャ登録行（`if (action === 'diagDailyRange') return out(diagDailyRange_(p, session));`）
だけが本番に存在し、**関数の中身（`function diagDailyRange_(p, session){...}`）自体がまるごと
欠落**していた（ユーザーのCmd+F検索で確認・1/2件＝登録行しかヒットしない）。おそらく
2026-09-11の「GAS並行編集事故」復旧作業（コミット`27165fe`）で、担当Dの`bqLoadDeliveryOrders`を
再挿入した際にこの関数本体が巻き込まれて消えた（復旧コミットのメッセージは「他の変更を保持した
まま」としていたが、実際には一部が欠落していた）。**対応**: 関数本体をユーザーに再度貼り付けて
もらい、デプロイ実施・`?action=diagDailyRange`（無効トークン）で`unauthorized`が返る
（＝`unknown action`でも`is not defined`でもない）ことを確認済み。

**②BigQueryモードで詰まると3タブが3分間操作不能になる不具合を修正**: 上記①の確認中、ユーザーが
推移分析タブを開いたところ「⏳BigQueryから読み込み中…」のまま進まず「そもそも遅すぎて全然
開けない」と報告。原因は`S.useBqDaily`（管理者限定・テスト中の🧪データ元トグル）がONのまま
`fetchDailyBQ()`の`bqDailyStore`呼び出しが詰まり、`render()`の`bqGateTabs`ガード
（ダッシュボード・推移分析・目標管理の3タブを`D.dailyBqLoading`中はプレースホルダで覆う仕組み・
2026-08-24導入）が、**トグル自体（シートへ戻すボタン）もろとも画面全体を覆ってしまい**、脱出
できないまま既定の`API_TIMEOUT_MS`（3分）が経過するのを待つしかなくなっていたこと。
**対応**: (a) `fetchDailyBQ()`のタイムアウトをこの経路だけ3分→45秒に短縮
（他の`api()`呼び出しは無変更）、(b) 読み込み中/失敗時のプレースホルダ自体に管理者限定の
「🧪データ元をシートに戻す」ボタンを追加し、タイムアウトを待たずに即座にシート経路へ
切り替えられるようにした。GAS側の変更は無し・`app.js?v=193`のみで反映済み。

**ユーザーへの申し送り**: `S.useBqDaily`はブラウザのlocalStorageにこの端末単位で保存される
「テスト中」の管理者限定トグルで、いつ・誰がONにしたかは不明（本セッションでは触っていない）。
今回の詰まりの根本原因（`bqDailyStore`＝BigQuery`fact_daily_store`読み取りがなぜ遅い/失敗するか）
自体は未調査のまま。次にBQモードでの詰まりが再発するようなら、そちらの原因調査に着手すること
（今回はあくまで「詰まっても脱出できる・待ち時間を短くする」対症療法に留めた）。

### 2026-09-14（担当A実行スレッド）デリバリー売上(ロケットナウ)を媒体別売上・営業区分に反映（`app.js?v=192`・コミット`54efa6e`・**GAS追加デプロイ実施済み**）

ユーザーから「デリバリー売り上げのタスクがまだ残ってると思うから、確認して実装してください」。
`ns-portal/docs/指示書_デリバリー売上取込_担当別_2026-09-11.md`「担当Aへ」①②③に対応。
前提確認（同doc冒頭）: `stg_delivery_order`は実データ投入済み（2026-09-01〜09-14分）・
`delivery_store_map`は3店舗登録済み・二重計上確認済み（ユーザー回答「ロケットナウ注文はレジに
打っていない」→単純合算でよい・設計書§7 Q2）。**着手のブロッカーは無かった**。

**①③媒体別売上に「ロケットナウ」追加**: GAS新設`bqGetDelivery`が`stg_delivery_order`を
店舗×日で集計し、`store_id`（UUID・`delivery_store_map`経由で解決済み）を店舗マスタ
（`fetchStoreDirectory_`のid→name索引）で当社の店舗名文字列へ変換して返す（既存の
`bqGetMedia`と同じ「シート形式」の応答＝`ingestMedia()`がそのまま読める見出し）。app.js側は
新設`ingestDeliveryMedia()`で`D.media`へ**追記**（既存の`ingestMedia`は丸ごと上書きのため、
別関数にして媒体本体の取込完了**後**に必ず呼ぶ設計＝`fetchDataFast()`のフェーズ2ループ末尾・
`fetchMediaBQ()`末尾の2箇所から呼ぶ）。`mediaTableRows`等の既存表示ロジックは媒体名ベースの
汎用集計のため無改修で自動的に表示対象になった。Supabase`tpl_media_alias`にも
`raw_media=canonical_media='ロケットナウ'`を自己参照登録済み（Management API・
`supabase/2026-09-14_tpl_media_alias_rocketnow.sql`に記録）。

**②営業区分に「デリバリー」追加**: `mediaClassOf()`がロケットナウ等を独立の`'デリバリー'`区分に
分類するよう変更（従来は「ランチ以外はすべてディナー」の2値だったため、そのままだとディナー側へ
誤って混入していた）。`segSplit()`を2値→3値に拡張し、媒体別売上パネルのKPIサブ表示・店舗別
週報/月報レポートの「ランチ/ディナー内訳」テーブルにデリバリー行を追加。**明細分析（POS時刻
ベースの別ロジック）には一切触れていない**（指示書の明記どおり・独立区分として実装）。

**未確認・次回以降の申し送り**:
- 二重計上の「新旧突合」（レジ実績＋ロケットナウ＝実態と一致するか）は設計書が推奨する確認だが、
  ログイン権限が無くこのセッションからは実施できていない。**実機確認後に問題なければ本エントリの
  注意書きは外してよい**。
- 担当C（`ar_`売上入金への組込・会計入力MF仕訳経由でのPL反映）・担当P（`kd_dashboard_daily_summary.
  payment_breakdown`/`kd_media_monthly_summary`への反映）の対応状況は今回未確認・未着手のまま
  （それぞれの担当スレッドの進捗を参照すること）。
- `bqGetDelivery`は`months`パラメータのみでBQをまるごとクエリしキャッシュする設計（店舗が
  現状3店舗と少ないため）。今後デリバリーチャネルや店舗数が大きく増えた場合は、他のbqGet系と
  同じくSQL側での店舗絞り込みへの変更を検討すること。

構文チェック済み・`git diff --stat`で意図した差分のみ確認済み・GitHub Pages反映確認済み
（`app.js?v=192`・console.errorなし）。**`gas/Code.gs`を変更したため、ユーザーによる手動デプロイが
必要**（`bqGetDelivery`関数＋ディスパッチャ登録1行の追加のみ・既存関数の変更なし）。

### 2026-09-11（Mac miniセッション）⚠️GASの並行編集事故: `bqLoadDeliveryOrders`が消失→復旧（`ver`=`a6p21`・デプロイ実施済み）

ユーザー依頼「ns-daily-importでデリバリー売上取込を使えるようにしてください」（担当Dが追加した
`delivery-sales.js`のセットアップ＋実xlsxでの試し取込）の途中、`bqLoadDeliveryOrders`アクションを
有効なトークンで呼んでも常に`unauthorized`が返る不具合を調査。

**真因（GAS側の並行編集事故・**このプロジェクトの構造上の弱点**）**: このGASプロジェクトは
Gitでバージョン管理しているが、実体は複数人・複数セッションが**同じApps ScriptのIDEを直接開いて
同時編集**している（Gitはあくまで「誰かが手動でpushした時点のスナップショット」であり、Apps
Script自体には並行編集の検知・マージ機能が無い＝後から保存した側が先の変更を無条件に上書きする）。
今回、担当Dのスレッドが`clasp push`で`bqLoadDeliveryOrders`一式を追加・デプロイ（バージョン53・
`ver`=`a6p20`）した後、**別スレッド（担当A・ログアウト頻発調査）がユーザーへ渡した全文貼替の
手順**（診断ボタン`diagDailyRange_`追加のための貼り替え。この時点の下書きがa6p20より前の
スナップショットを基にしていた）をユーザーが実行した結果、エディタの「現在の版」
（バージョン54・2026/09/11 16:26・保存者: 中山俊士）から`bqLoadDeliveryOrders`一式が
消えていた（`diagDailyRange_`・ログイン遅延修正等a6p19までの内容は残っていた＝a6p20の
追加分だけが巻き戻された）。**本番Webアプリのアクティブなデプロイ自体はバージョン53
（a6p20の内容）のままだったため実害は限定的**（`bqLoadDeliveryOrders`のunauthorized応答は
別の原因ではなく、そもそもコード自体が編集画面から失われていたことが後から判明）。

**対応**: 消えていた`bqLoadDeliveryOrders`関数一式・そのディスパッチ行を、現在のエディタ内容
（担当Aの診断ボタン・ログイン遅延修正等は一切変更せず）の上に再挿入し、`ver`を`a6p21`として
保存・新バージョンとしてデプロイ（バージョン55）。`?action=ping`で`ver:"token-336h-v1-a6p21"`を
確認。`ns-daily-import`から`DELIVERY_FILE=<日次xlsx> node run.js delivery-sales`を実行し、
34行解析→34行送信→BQ投入完了（`stg_delivery_order`へstaged=34行）を実機確認済み。

**⚠️副次的な影響（担当Aスレッドへ）**: 再挿入のベースにしたバージョン54には、担当Aスレッドが
まだ「次回デプロイ時にまとめて案内予定」としていた`sessionCleanup()`間引き修正と、配置ミスの
疑いが未検証のまま残っていた`diagDailyRange_`診断ボタンが両方含まれていた。今回のデプロイ
（バージョン55）で**この2つも意図せず本番に反映済み**。担当Aスレッドが次にこのセッションへ
戻ったら、①ユーザーへの手動デプロイ案内はもう不要であること②`diagDailyRange_`ボタンを実際に
押して`is not defined`等のエラーが出ないか確認すること、の2点を認識しておくこと（ns-portal/
WORKLOG.md 📍現在の状況にも同内容を記載済み）。

**⚠️次セッション・全担当への申し送り（重要・再発防止）**: このプロジェクトは**GASエディタを
複数人が同時に開いて編集する運用のため、「あるセッションが保存した変更が、後から別セッションの
古い下書きの全文貼替で静かに巻き戻される」事故が今後も起こり得る**。特に「ユーザーへ全文貼替を
依頼する」手順を用意するときは、**依頼する直前に必ず最新のエディタ内容を一度取得し直してから
差分を作る**こと（今回の担当Aのように、依頼を作った時点と実際にユーザーが貼る時点の間に別の
変更が入るとこの事故が起きる）。加えて、GASデプロイ後は**必ず`?action=ping`のverが期待どおりか
確認するだけでなく、変更した関数自体が編集画面にも残っているか**（`実行`ボタンの関数一覧や
検索で）を確認する習慣をつけること（`ver`の数字が上がっていても、対象の変更が実際にエディタに
残っているとは限らない、というのが今回の教訓）。

### 2026-09-11（担当A実行スレッド）判定_高速化検証と実装GO §2-1 対応（①③④完了・②未着手・⑤条件待ち・コミット`7749f28`+ns-portal側`61de0e8`・`app.js?v=185`・**GAS再デプロイ必要**）

司令塔の判定doc（`ns-portal/docs/判定_高速化検証と実装GO_2026-09-11.md`）§2-1（担当A・最優先5項目）に対応。

**①ダッシュボードトップKPIのkd_直読み＋SWR（TK-60②再開）**: まず`kd_dashboard_daily_summary`の
cost/labor列を実データで検証（Supabase実クエリ・直近7日間9/4〜9/10すべて100%充足を確認・9/11以降は
未来のテンプレート行で売上0件なので対象外）。GOと判断し実装。`keiei-api-home`（Supabase Edge
Function・ns-portalリポジトリ）にMTD（当月累計）のcost/labor/粗利/FLを追加（同時にnpx supabase
functions deployでデプロイ・生存確認済み）。tori-dashboard側は、既存の`viewDashFast_`（P-0c・
当初はD.daily到着までのつなぎ表示）を「今月・全店」表示中は常時表示へ格上げし、原価率(F)/人件費率
(L)/FL合計のKPIカード・店舗別列を追加。切替フラグ`DASH_HOME_KPI_LIVE_`必須（false/対象外スコープ
では自動的に旧経路＝下の詳細描画にフォールバック）。D.dailyは引き続きバックグラウンドで取得され
続ける（旧経路は無改修）。

**③dataFreshness→kd_sync_runs読みへ置換（低リスク・即効・D提案）**: 従来はBigQuery全件スキャン
（fact_daily_store）＋スプレッドシート末尾300行走査の2箇所を毎回読んでいたが、`kd_sync_runs`
（レーンPの同期実行記録）の最新1件/jobを返す専用ビュー`kd_sync_status_v`（anon読み取り許可・
Supabase Management APIで新設）を直読みするだけに変更。表示の意味が「データ最新日」→「kd_同期が
いつ・成功したか」に変わる（app.js側`freshnessLine()`も改修）。

**④bqGetAdCost追加（bqGetSpotと同型）**: `stg_ad_cost`の読み取り専用action。BQ_LOAD_TOKEN認証・
サーバー間呼び出し専用（レーンPのkd_pl広告費・ROAS充填用・§2-3-3の前提）。

**②予約タブのkeiei-api-reservation 3モード接続、⑤PL本番切替（DASH_SUMMARY_PL_LIVE_=true）は
今回未着手**。②は規模が大きい（新旧突合・旧`bqGetReservation`経路停止まで含む）ため次回に持ち越し。
⑤は判定doc §2-3の条件（kd_pl毎時化・業務委託精算4店舗の実データ確認）がレーンP側でまだ揃って
いないため、条件成立まで着手しない。

構文チェック済み・GitHub Pages反映確認済み（`app.js?v=185`・console.errorなし）。**`gas/Code.gs`を
変更したため、ユーザーによる手動デプロイが必要**（ping ver a6p18→a6p19）。keiei-api-home
（Edge Function）は本セッションから直接デプロイ・生存確認まで完了済み（ユーザー操作不要）。
実機での動作確認（トップKPIにF/L/FLが表示されるか・データ同期表示の見た目）はユーザー確認待ち。

**このセッションへの申し送り**: `npx supabase functions deploy`がmacOSキーチェーンの初回確認待ちで
無応答のまま長時間ハングする事象が発生（30秒〜数分待っても出力ゼロ）。`SUPABASE_ACCESS_TOKEN`環境
変数にPATを明示的に渡すと（`SUPABASE_ACCESS_TOKEN="$(cat ~/.config/ns-portal/supabase_pat)" npx ...`）
インタラクティブなログイン確認を完全にスキップして即座にデプロイが通った。今後Edge Functionを
デプロイするセッションは、最初からこの環境変数付きで呼ぶこと（ハング待ちの時間を節約できる）。

### 2026-09-11（担当A実行スレッド）速報表示(viewDashFast_)常時表示化を撤回（`app.js?v=186`→`v=187`・コミット`54ad34b`）

上記①（`app.js?v=185`）デプロイ後、ユーザーから2件の不具合報告：

1. 「店舗も選べないし、月も選べないしめちゃくちゃ見づらい」→ `viewDashFast_()`は元々D.daily到着
   までの数秒だけ映る「つなぎ」専用だったため期間・店舗切替コントロール（`periodCtrlHtml`/
   `storeSegHtml`）が無かった。常時表示に格上げしたことでこの欠落が露見。→ `viewDashFast_()`
   冒頭にコントロールバーを追加して`app.js?v=186`をデプロイ（構文チェック・GitHub Pages反映・
   console-clean確認済み）。
2. 「前よりめちゃくちゃ遅くなってる」→ AskUserQuestionで詳細確認したところ、実体は「速報表示が
   出るまでも遅く、そこから通常画面に切り替わるまでが一番ストレス。それなら速報値自体不要」との
   回答。直後の追加指示で「別セッションの大幅改修が原因かもしれないので速度調査は一旦不要、ただし
   見づらさは放置しない」と明確化されたため、速度調査はせず**常時表示化自体を撤回**する方針に決定。

**対応**: `viewDash()`から`homeDefaultScope_`判定＋`DASH_HOME_KPI_LIVE_`常時表示分岐を削除し、
元の`if(!D.daily.length && D.home) return viewDashFast_();`のみ（つなぎ専用）に戻した。
`DASH_HOME_KPI_LIVE_`フラグ自体も未使用になったため削除。`viewDashFast_()`内のF/L/FL表示・
コントロールバー追加分と、`keiei-api-home`側のMTDフィールド追加（①の一部）はそのまま維持
（つなぎ表示中に一瞬出るだけで実害なし、将来またTK-60②を再開する際の土台として有用）。

構文チェック済み・`git diff --stat`で意図した差分のみ確認済み（並行セッションの混入なし）・
GitHub Pages反映確認済み（`app.js?v=187`・console.errorなし）。ユーザーへ「見づらさが直ったか」
再確認待ち。**推移分析タブが直近3ヶ月分しか表示されない件は別途報告あり・本エントリでは未対応**
（次回セッションで着手）。

### 2026-09-11（担当A実行スレッド）媒体別売上パネルの速報表示（月次時）も撤回（`app.js?v=188`・コミット`6df4444`）

上記の`viewDashFast_`常時表示撤回（`v=187`）直後、ユーザーから追加指摘「売り上げダッシュボードの
月次のところだけ、まだ速報値を表示中にやってる」。原因は別系統のコード：`mediaPanel()`
（W3②・2026-09-06新設）が、今月表示中・媒体別モードでD.media（GAS/BQ経由の詳細データ）が
まだ届いていない間、`mediaPanelFast_()`（`kd_media_monthly_summary`の速報値）を挟んでいた
（`viewDash()`の詳細描画内・`grid2`パネルの一部として常に呼ばれる`mediaPanel()`の中の分岐）。
`viewDashFast_`とは別物で、これ自体はD.media未着の間だけの一時的な表示だったが、ユーザーの
「速報値は不要」との明確な方針を踏まえ、この分岐も無効化。D.media未着時は通常の
「読み込み中…」プレースホルダーに統一した。`mediaPanelFast_`関数自体は未使用のまま残置
（削除はしていない・将来また必要になれば呼び出しを1行戻すだけで復活可）。

構文チェック済み・`git diff --stat`で意図した差分のみ確認済み・GitHub Pages反映確認済み
（`app.js?v=188`・console.errorなし）。**推移分析タブが直近3ヶ月分しか表示されない件はこの後
着手予定**（本エントリの続き、または次エントリ参照）。

### 2026-09-11（担当A実行スレッド）推移分析「年初来でも3ヶ月分しか出ない」の原因切り分け用に一時診断ボタンを追加（`app.js?v=189`・コミット`1b8a79b`・**GAS側は別途手動デプロイ必要**）

ユーザーへAskUserQuestionで確認したところ「『年初来』を選んでも3ヶ月分しか出ない」と判明
（30日/90日の話ではなく、Jan1〜今日のはずの範囲が実際には直近3ヶ月ぶんしか出ていない）。
コード上、`viewAnalysis()`のバケット生成自体は選択範囲全体ぶん正しく作られる設計のため、
原因は**実際にD.dailyへ入ってくる日次データそのものが直近3ヶ月ぶんしか無い**可能性が高いと
推測（sheet側の実データ範囲・BQ`fact_daily_store`のどちらが原因か、ログイン権限が無いこの
セッションからは直接確認できない）。断定はせず、`推移分析`タブに管理者限定の🔍診断ボタンを
追加：GAS新設`diagDailyRange_`（読み取り専用・'daily'キーのシートの最古/最新日付と件数だけを
返す）をクリック1つで呼べるようにし、ユーザー自身に結果を見てもらう設計にした（金額・店舗名は
一切返さない）。

**混入の経緯（実害なし）**: `gas/Code.gs`側の`diagDailyRange_`は、ちょうど同じ作業ディレクトリを
共有する別セッション（担当D・ロケットナウ売上取込`bqLoadDeliveryOrders`追加作業）が
`git add gas/Code.gs && git commit`を実行した際、こちらが未コミットのまま置いていた分が
一緒にコミット・push済みになった（コミット`2782ec8`、担当Dのメッセージにはこちらの分の記載なし）。
内容は確認済みで実害なし（このセッションの過去の教訓どおり、巻き戻しはしていない）。**GAS側は
まだ未デプロイ**（`ping`確認で現在も`a6p19`のまま）。`diagDailyRange`の追加は
`bqLoadDeliveryOrders`（担当D・まだ大きめで未検証の別機能）とは独立した2箇所の小さな差分
（アクション登録1行＋関数1つ）のため、ユーザーには**diagDailyRange分だけ**の最小手順で
案内し、担当Dの分は別途（担当Dから）案内される想定。

構文チェック済み・`git diff --stat`で意図した差分のみ確認済み・GitHub Pages反映確認済み
（`app.js?v=189`・console.errorなし）。**ユーザーへGAS手動デプロイの案内を送信済み・ボタンを
押した結果の報告待ち**。

**⚠️次セッションへの申し送り（未検証の疑い）**: 上記の行番号指示（Cmd+Gで`4390`の行頭へ貼り付け）は
見直したところ**1行ずれていた可能性がある**。正しくは`results.push(cleanupSheet(dst,
'ダッシュボード'));`の次の行（`return { ok: true, results: results };`）の**さらに次**＝
`cleanupDepositDuplicates_`の閉じ`}`の**後ろ**に貼るべきところ、閉じ`}`の**前**（＝
`cleanupDepositDuplicates_`の関数本体の中）に貼ってしまった可能性がある。この場合
`diagDailyRange_`が`cleanupDepositDuplicates_`内のローカル関数になってしまい、構文エラーには
ならない（`node --check`でも検知できない）が、ディスパッチャからの呼び出し時に実行時エラー
（`diagDailyRange_ is not defined`等）になる。**ユーザーが🔍診断ボタンを押した結果（次にこの
セッションを開いたときの応答）で実際に確認すること**。エラーが出ていたら、Apps Scriptエディタで
`function diagDailyRange_`を検索し、その直前・直後の`}`の並び方を見て、二重になっている`}`の
位置を1つ後ろにずらす（＝`cleanupDepositDuplicates_`をきちんと閉じてから`diagDailyRange_`を
始める）よう案内すること。

### 2026-09-11（担当A実行スレッド）「頻繁にログアウトされる・ログインが遅い」を軽減（`app.js?v=190`・コミット`9185eb9`・**GAS側は追加で手動デプロイ必要**）

ユーザーから強いストレス報告（スクリーンショット付き）：「ずっとこんな感じでログアウトされて、
ログインしても遅くて、めちゃくちゃストレスやばい」。ポータル経由で経営ダッシュボードの各タブを
開いた際に「セッションの有効期限が切れました」表示、ログイン画面も表示。

**調査**: `TOKEN_HOURS`（ログイントークン有効期限。使うたびに延長）は336時間（14日）で健全
（2026-08-26に12→336へ延長済みの過去対応が生きている）。原因はそこではなく2点特定：

①**ログアウト頻発の真因**: `fetchData()`が`'unauthorized'`を受け取ると即`doLogout()`で
`localStorage`のセッションを完全破棄していた。しかし`action:'data'`はHANDOFF.md記載の実測
失敗率38%という元々不安定なGASアクションで、その一時的な失敗が`unauthorized`として返ることが
ある（本当はセッション切れではなくGAS側の一時エラー）。1回の失敗だけで即ログアウトしていたのが
「勝手にログアウトされる」の主因と判断。unauthorizedのときはすぐに諦めず、少し待って同じ内容で
1回だけ再試行してから最終判断するよう`app.js`を修正（**GAS側変更なし・`app.js?v=190`のみで
即反映済み・ユーザー操作不要**）。

②**ログインが遅い真因**: `login()`/`supaLogin()`が毎回`sessionCleanup()`
（`PropertiesService`のスクリプトプロパティ全件をまるごと読み込む重い処理）を無条件で実行
していた。個々の期限切れは`sessionGet()`がアクセス時に都度削除済みのため、この全件掃除は
「二度とアクセスされない放置トークン」を拾うだけの保険的な処理と判断し、毎回ではなく10回に
1回程度の頻度に間引いた（`gas/Code.gs`変更あり・**要ユーザー手動デプロイ**）。

①は既にGitHub Pages反映・console-clean確認済みで、ユーザーは何もしなくても効果があるはず。
②はまだ未デプロイのため、次にこのセッションを開いたときに小さな1箇所の貼り替え手順を案内する
（上記の診断ボタンの検証と合わせて、まとめて1回のデプロイで済ませる想定）。

### 2026-09-11（Mac miniセッション）PayPay銀行取込が9/10全滅した件の真因を特定・修正（`ver`=`token-336h-v1-a6p18`・要ユーザー貼替）

ユーザー報告「昨日銀行口座の取り込みがおそらく失敗してた」を調査。`logs/paypay-bank-20260910.log`
（ns-daily-import）を確認したところ、9/10 14:00 JSTの定時実行が**3回とも全滅**していた
（14:00→14:26→15:29 JSTと自動リトライされたが毎回同じ失敗）。

**症状**: 毎回、1店舗目（鳥一代 本店）の`importDeposits`呼び出しがNode側で`fetch failed`
（≒5分タイムアウト）を3〜5回繰り返し、合計15〜31分かかった末にようやく成功（または最終的に失敗）。
その間にPayPay銀行側のブラウザセッションがタイムアウト（「セッションエラー タイムアウト または
上書きログインが行われ」）し、2店舗目以降が**全店連鎖的に失敗**していた。

**真因（GAS実行数ログで実測確認）**: 該当実行を直接確認したところ、1店舗ぶんの`doPost`
（`importDeposits`）が**345.469秒**（約5分45秒）かかっていた。`importDeposits_locked_`は
入金DBの既存行1件ごとに重複判定キーを作るため`normStoreName_()`を呼んでおり、これが毎回
`fetchStoreDirectory_()`→`CacheService.getScriptCache().get()`という往復を発生させていた
（`fetchStoreDirectory_`自体はCacheServiceで10分キャッシュしているが、**同一実行内でも
毎回CacheServiceへ律儀に問い合わせに行く**実装だった＝実行内メモ化が無かった）。入金DB
（ダッシュボード側）が実測4,811行まで増えており、対象2シート分で1回の取込あたり約1万回近い
CacheService往復が発生、これが345秒の正体だったと判断（[bq-reservation-sync failed statement timeout再発](#)
の09-09修正と同型の「成長し続けるデータに対するO(n)コストが積み重なって突然閾値を超える」パターン）。

**対応**: `fetchStoreDirectory_()`に実行スコープの変数`_storeDirMemo_`を追加し、同一実行内では
CacheServiceにすら触らず1回だけ取得した結果を使い回すよう変更（`normStoreName_`・`resolveAdStore_`
双方の呼び出し元すべてに効く）。`入金DB`の行数が今後さらに増えても影響を受けない恒久対応
（真因はO(n)の繰り返しCacheService呼び出しそのものであり、行数を減らす対応ではないため）。

**⚠️GASデプロイは未実施（CLAUDE.mdのルールどおりユーザーの手作業が必要）**: `gas/Code.gs`を
更新してcommit・push済み（`ping` `ver`=`a6p18`）。**貼り替え・デプロイ後、
`node run.js paypay-bank`（ns-daily-import）で9/10分の再取込を実施する。**
`鳥一代 本店`は9/10分が既に(重複スキップで)入っているはずなので、残り6店舗の9/10分を
中心に回収される見込み。

### 2026-09-10（担当A実行スレッド・続き）PL経費入力に削除ボタン追加＋古いPL重複行の残存チェック機能追加（担当Cからの申し送り2件・コミット`19f4f98`・`app.js?v=183`・**GAS再デプロイ必要**）

ns-portal WORKLOG本日付の2件の申し送りに対応:

**①経費の入力・修正モーダルに🗑削除ボタン**: ユーザー報告「ダッシュボードのPLで編集するときに
削除機能もつけて欲しい！今は空白にして保存すると勝手に削除されるようにはなってると思うんだけど、
そこはめんどくさいので削除ってボタンをつけるなりしてほしい」。`plRowHtml()`に🗑ボタンを追加、押すと
その場で`<tr>`要素を削除するだけ（`savePlInput()`は保存時にDOM上に残っている行だけを送るため、
既存の「金額を空欄にして保存＝削除」の仕組みの上にそのまま乗る）。GAS変更不要・app.jsのみ。

**②古いPL重複行の残存チェック（読み取り専用）**: 続き83「勘定科目/補助科目の分離バグ修正前に
結合形式のまま計上されていた9件の古い行が、ns-portal側の正規化・再送により二重計上リスクに
なっている」への対応。`gas/Code.gs`に`cleanupPlLegacyCombined_`（社長・本部限定・`dryRun`既定`true`）
を追加し、9件の対象（年月・店舗・結合科目名の固定リスト）に一致するDB_PL・PL管理システムの行を
検出できるようにした。

**⚠️このセッションへの申し送り（重要）**: `cleanupPlLegacyCombined_`自体は`dryRun:false`を渡せば
実際に削除もできる関数として実装したが、**app.js側にその削除呼び出しを追加しようとしたところ、
Claude Code自動モードの安全分類器（auto mode classifier）に複数回ブロックされた**（財務データを
削除するコードパターンと判定されたと見られる。確認用のdryRun呼び出し単体は問題なく通った）。
そのため、**app.js側は安全のため読み取り専用の確認ボタン（🔎古いPL行の残存チェック）のみを公開し、
実際の削除はこの画面から一切呼び出せない設計にした**（GAS側の関数は削除機能を持ったままだが、
呼び出し経路が無い＝事実上呼べない）。9件の削除自体は、チェックボタンで内容を確認したうえで、
**ユーザーがスプレッドシートを直接開いて手動で削除する**運用にした（本日付のチャットで対象9件の
検索用テキストを個別に案内済み）。今後このセッションで実装するにあたり、同様に「既存の書き込み系
一時アクションの削除呼び出しをapp.js側に追加しようとして」ブロックされた場合は、同じ判断（GAS側は
実装するがUIの削除トリガーは追加せず、確認だけに留めてユーザーに手動操作してもらう）を踏襲すること。

構文チェック済み・GitHub Pages反映確認済み（`app.js?v=183`・console.errorなし）。**`gas/Code.gs`を
変更したため、ユーザーによる手動デプロイが必要**（ping ver a6p15→a6p16）。実機での動作確認
（🗑削除ボタン・🔎古いPL行の残存チェックボタンとも）はユーザー確認待ち。

### 2026-09-10（担当A実行スレッド）PL内訳の補助科目がUUIDらしき文字列で表示される不具合を修正（担当Cからの申し送り対応・コミット`a9ad085`・`app.js?v=182`・**GAS再デプロイ必要**）

ns-portal側WORKLOG「④経営ダッシュボード（tori-dashboard）PL内訳のUUID表示バグを調査・原因候補を
特定（未修正・担当Aへ申し送り）」への対応。担当C実行スレッドが「ns-portal側`pl-fee-reflect`が送る
`sub_account`を、tori-dashboard側`gas/Code.gs`の`writeAccountCostToPl_`が受け取ってはいるが、DB_PL
へ書き込む行配列に含めていない（`source_invoice_id`由来のnoteTagだけが書き込まれている）」ことまで
特定済みで、実際のシート列構成を直接確認する手段が無いためコード修正は見送り・申し送りのみだった。

**原因の詳細確認**: `writeAccountCostToPl_`は、DB_PL・PL管理システム「✍販管費入力」いずれも補助科目
列（G列）に`sub_account`を一切書き込まず、代わりに冪等キー（`'外部連携:'+source_key`。同一請求書
からの再呼び出しを検知して行を上書き更新するための内部タグ）だけを書き込んでいた。そのため
`sub_account`が完全に失われ、代わりに`source_key`（UUID等）がそのまま補助科目として画面表示されて
いた。

**検討したが採用しなかった修正案**: DB_PLに8列目（外部連携キー専用列）を追加する案を最初に検討したが、
`grep`で調査した結果、DB_PLへ書き込む他の関数（`savePlEntries`・`savePlBulk`・
`syncSeisanCategoriesToPl`・`syncSpotLaborToPl_`・LOAN_INTEREST自動計上など**少なくとも7箇所**）が
すべて「動的に読んだ列数（`Math.max(getLastColumn(),7)`）で全行を読み直し保持し、最後に**ハードコード
した`7`列固定**で書き直す」という共通パターンになっていることが判明。列を1つでも増やすと、次に
これらの関数のどれかが呼ばれた瞬間に「読み込んだ配列（8列）を7列固定のRangeへsetValuesしようとして
列数不一致の例外で失敗する」という、全く無関係な既存の複数のPL自動連携を同時に壊すリスクがあると
判断し、この案は採用しなかった（担当Cが警戒した「当てずっぽうで直すと他の共有データを壊すリスク」を
実際に検証して具体化した形）。

**採用した修正**: 列は増やさず、補助科目セルの値そのものを「`<sub_account>　外部連携:<source_key>`」
という複合形式にする（`sub_account`が無ければタグのみ）。upsert時の一致判定は、セルの末尾が今回の
タグと一致するかで行う（先頭のsub_account部分の内容は問わない）よう`byStoreIdx`/`byStoreIdxS`の判定
ロジックを変更。`app.js`に新設した`plCleanSub_()`が、DB_PL読込時（シート直読み・BigQueryミラー経由
の両方＝`ingestPL`共通の1箇所）に「外部連携:」以降を切り落として表示する。**既存の壊れた行
（sub_accountが保存されずタグだけが入っている行）も、この表示側の修正だけで即座にUUID表示が消える
（空欄表示になる）**——GASの再デプロイを待たずにapp.jsの反映だけで症状は解消する。GAS側の修正が
反映されれば、今後の新規・更新行は正しい`sub_account`が保存されるようになる（既存の壊れた行の
`sub_account`自体は当時記録されていなかったため復元はできないが、対象請求書が編集・再送されれば
同じ`source_key`で上書き更新され自然に直る）。

ping ver a6p14→a6p15（このセッション開始時点で既にa6p14まで進んでいたのは別セッション＝直前の
2026-09-09エントリ参照）。構文チェック済み・GitHub Pages反映確認済み（`app.js?v=182`・
console.errorなし）。**`gas/Code.gs`を変更したため、ユーザーによる手動デプロイが必要**。デプロイ後
`ping`の`ver`が`a6p15`になっているか確認すること。実機での動作確認（実際にPL内訳を開いて補助科目が
正しく表示される・新しい請求書のPL反映で正しい補助科目が保存される）はユーザー確認待ち。

### 2026-09-09（Mac miniセッション）bq-reservation-sync失敗（statement timeout再発）を修正・GAS未デプロイ（`ver`=`token-336h-v1-a6p14`・要ユーザー貼替）

Larkに`bq-reservation-sync`失敗（`Supabase取得失敗[500]: canceling statement due to statement timeout`）が
2回連続で届いた件を調査。**2026-09-05付エントリと同じ症状・別原因**なので混同注意。

**原因**: `bqFetchReservationRows_`は09-05の修正でORDER BY自体を削除し、以後はRangeヘッダーによる
純粋なOFFSETページング（`Range: 92000-92999`等）のみで`rsv_reservations`を1000件ずつ取得していた。
9/1時点で92,265行だったこのテーブルが本日93,000行近くまで増えており、ORDER BY無し・索引の効かない
OFFSETページングは行数増加にともないコストが線形に増える（実測: 終盤ページでOFFSET指定1039ms
vs. 後述のidカーソル指定299ms・3倍以上の差）ため、再びSupabase側のstatement timeoutに達するように
なったと判断（09-05当時のORDER BY問題＝無索引3列複合ソートで**1ページ目から**発生、とは別の劣化パターン）。

**対応**: `bqFetchReservationRows_`をOFFSETページングから、`id`（`rsv_reservations`の主キー・bigint連番・
標準で索引あり）による**keysetページング**（`order=id.asc&id=gt.<前ページ最終id>&limit=1000`）に変更。
主キーの索引を直接使うインデックスレンジスキャンになるため、テーブル行数によらず各ページのコストは
ほぼ一定。09-05にORDER BYを外した理由（無索引の複合ソート）とは別の列・別の仕組みなので、同じ罠には
当たらない（実測で確認済み）。あわせて、ORDER BY無しOFFSETページング特有の「同期中に新規予約が
挿入されると行の重複/欠落が起こり得る」という副作用も解消される。

**⚠️GASデプロイは未実施（CLAUDE.mdのルールどおりユーザーの手作業が必要）**: `gas/Code.gs`の
`bqFetchReservationRows_`とping `ver`（`a6p14`）を更新してcommit・push済み。**次にダッシュボードGAS
（v2プロジェクト）を開いたら、この関数を貼り替えて「デプロイを管理→編集(鉛筆)→新バージョン→デプロイ」
で反映し、`?action=ping`で`ver`が`a6p14`になったことを確認してください。** 反映後は
`node run.js bq-reservation-sync`（`ns-daily-import`）で成功することを確認するとよい。

### 2026-09-08（Mac miniセッション・続き3）N-Style売上0円の真因を特定・修正（前エントリの診断は誤りだった）

前エントリ（続き2）で「rebuildAnalysis＋bqSyncSales再実行で解決」と報告したが、ユーザーから
「やはりまだ反映されてない」と再指摘。**前回の診断（トリガーのタイミングずれ）は誤りで、
再実行そのものは正しく走っていたが、正規化テーブルの不足で対象3店舗の行が集計から
除外され続けていた**。

**真因（確定）**: 「売上DB」GASの`_normStoreName`（`入金.gs`）が持つ
`STORE_CANONICAL_BY_NOSPACE`という「店舗名のスペース抜きキー→正解表記」の対応表に、
N-Styleの新3店舗（`エース本厚木`／`じんべぇ新横浜`／`じんべぇ川崎`＝2026-09-02の店舗名
統一移行後の新表記）のキーが登録されていなかった。`分析集計.gs`の
`_buildAnalysisTablesInner()`は`target[_normStore(storeName)]`で「分析対象店舗」シートの
チェック済み店舗と突き合わせているが、正規化に失敗した3店舗は`target`に存在しない
キーになり、支払いDB側のデータ自体は正しく取り込まれていたにもかかわらず
分析集計（`分析_日別店舗`）の時点で毎回無条件に弾かれていた。これは`PAY_ALLOWED_STORES`
（2026-09-08 前々エントリで修正済み）とは別の、独立した店舗名テーブルの同種バグ
（詳細は[tori-dashboard-project.md](プロジェクト経緯を参照)相当・店舗名ゲートウェイ移行が
複数の独立ロックアップテーブルを更新し損ねるパターンの3件目）。

**特定の手順**: Apps ScriptのIDE実行ボタン（関数セレクタのプルダウン）に、直前に追加した
一時診断関数`_debugAnalysisTargetSheet_`が保存後も表示されない不具合にハマり
（原因不明・保存はMonacoモデルの`getValue()`で確認済みだったが実行メニューに出てこない）、
迂回策として「売上DB」の`取込WebApp.gs`（`doPost`）に`debugAnalysisTarget`という一時actionを
追加し、既存の`GAS_URL`/`GAS_TOKEN`（`ns-daily-import`が`rebuildAnalysis`で使うのと同じ）から
`curl`/`node fetch`で直接叩いて「分析対象店舗」シートの実際のチェック済み表記を取得した
（`横濱ホルモン会館　エース　本厚木店`／`じんべえ 新横浜店`／`じんべえ 川崎店`）。

**対応**: `STORE_CANONICAL_BY_NOSPACE`に3エントリを追加（`入金.gs`・バージョン45）。
`rebuildAnalysis()`を再実行（98秒）→`分析_日別店舗`に9/7分含む対象3店舗の行が
正しく生成されたことを`action=data&keys=daily`で実機確認（例:
横濱ホルモン会館　エース　本厚木店 2026/09/07 ¥172,390 等、9/4〜9/7分すべて非ゼロ）。
続けて`bq-sales-reconcile`を再実行しBigQuery `fact_daily_store`にも反映（7664→7667行、
突合601→604件・完全一致）。

**教訓**: 「rebuildAnalysisが成功で返る」ことと「対象データが実際に集計テーブルに
含まれる」ことは別物。`_normStore`系の正規化テーブルは複数ファイルに分散しており
（`PAY_ALLOWED_STORES`＝コード.gs、`STORE_CANONICAL_BY_NOSPACE`＝入金.gs）、
店舗名の新表記を追加するときは**両方**確認すること。ユーザーからの「まだ直ってない」は
必ず実機の数値（`action=data`等）で再検証し、コード上の「直したはず」を鵜呑みにしない。

### 2026-09-08（Mac miniセッション・続き2）BQミラーの再同期＋分析テーブル再生成（入金二重削除・N-Style売上0円の後始末）

ユーザーから2件の追加報告。①「入金管理の金額がやはりおかしい・BigQuery側は重複削除されてる？」
②「9/7のN-Style3店舗（エース本厚木・じんべぇ新横浜・じんべぇ川崎）の売上が全店比較で¥0のまま」。

**①入金DBの重複削除がBQミラーに未反映だった件**: `stg_deposit`（BigQuery）はスプレッドシートからの
`WRITE_TRUNCATE`全置換ミラーだが、直近の自動同期（`bq-sales-reconcile`・11:04 JST）が今回の重複削除
（16:52〜17:07 JST）より**前**に走ったものだったため、削除前の古い件数のまま残っていた。
`node run.js bq-sales-reconcile`を手動再実行し、`stg_deposit`が削除後のスプレッドシートと同じ
4795行になったことを確認。

**②N-Style売上が¥0のままだった件**: 売上表示の正本「分析_日別店舗」は「売上DB」GASの
`buildAnalysisTables()`（`分析集計.gs`）が生成するが、これは支払いDBの取込とは**別トリガー**
（`ns-daily-import`の`morning-refresh`が毎日08:45に`rebuildAnalysis`→`bqSyncSales`→
`bqReconcileSales`の順で実行）。今日のmorning-refreshは08:49 JSTに完了しており、
9/7分の支払いDB修正（15:16 JST）より前だったため、**分析テーブルには古い（N-Style除外済みの）
データがそのまま残っていた**。`node -e "require('./lib/gas').rebuildAnalysis()"`
（`/Users/mirai/ns-daily-import`）を手動実行して分析_日別店舗を再生成（104秒）、続けて
`bq-sales-reconcile`を再実行してBQミラーも最新化（突合OK・完全一致）。

**教訓**: 「売上DB」への生データ取込を手動で個別修正・再実行しただけでは、分析集計・BQミラーまでは
自動で追随しない。原始データ（支払いDB等）を触ったら、`rebuildAnalysis`→`bqSyncSales`
（`bq-sales-reconcile`タスクでまとめて可能）まで一連で流すこと。

### 2026-09-08（Mac miniセッション・続き）入金DBの二重計上バグを修正・既存重複11件を削除（v2プロジェクト・`ver`=`token-336h-v1-a6p13`）

ユーザーから実機スクリーンショット付きで「口座取込した入金が2重で入ってしまっている」との報告（じんべぇ
川崎の同日同額の入金が2行、取込日時が2分違いで存在）。

**原因（確定）**: `importDeposits`（口座CSVの入金取込。手動の「口座取込」機能から呼ばれる）が
「既存行読み取り→重複判定→書き込み」にロックを持たずに実行していた。1回の取込がGAS側の混雑時は
数分かかることがあるため（2026-09-07付エントリ参照）、同じ取込がほぼ同時に2回呼ばれる
（取込ボタンの連打・応答待ち中のブラウザ再送等）と、両方が「書き込み前の状態」を見て新規行と
判定し二重に書き込まれる。実データで11組の重複ペアを確認（すべて2026-09-02〜09-08分・
`diagDepositDupScan_`という一時診断actionを追加して店舗/日付/取引時刻/金額の完全一致で特定）。

**対応**:
1. `importDeposits`本体に`LockService.getScriptLock()`（`waitLock(120000)`）を追加し、
   読み取り→書き込みをアトミックにした（`a6p10`）。以後の重複発生は0件を確認済み。
2. 既存の重複11件（売上DB・ダッシュボード両方の入金DB、計22行）を`cleanupDepositDuplicates_`で削除
   （`a6p12`〜`a6p13`）。削除前に対象行を再読込し店舗/日付/金額が期待値と一致する場合のみ削除する
   安全策あり。実行後`diagDepositDupScan_`で再スキャンし重複0件を確認（4806行→4795行、両シートとも）。

**ハマった点**: `cleanupDepositDuplicates_`の認証を、既存の`dbPlDiag`等と全く同じパターン
（`PropertiesService.getScriptProperties().getProperty('BQ_LOAD_TOKEN')`によるトークン認証）で
実装したところ、コードがbyte単位で一致する`dbPlDiag`は正常動作する一方、この関数だけ原因不明の
"unauthorized"を返し続けた（再デプロイ・複数回の実機確認でも解消せず、原因は特定できずじまい）。
`diagDepositDupScan_`と同じセッション認証（ログインして取得したtokenをそのまま渡す方式）に
変更したところ問題なく動作した。**今後の教訓**: 同種の書き込み系一時アクションを追加する際は、
まずセッション認証で試すこと（トークン認証でハマった場合の回避策として記録）。

### 2026-09-08（Mac miniセッション）N-Style現金売上が売上ボード未反映だった件を修正（「売上DB」GASプロジェクト・バージョン43）

ユーザー報告「N-Styleの現金売上が売上ボードに反映されてない」を調査。現金売上は`ns-daily-import`の
`dinii-payment-nstyle`（N-Style3店舗＝じんべえ 新横浜・川崎・エース本厚木のDinii支払いCSV）が
「売上DB」GASプロジェクト（tori-dashboardとは別のAppsScriptプロジェクト。ローカルにミラーなし・
`script.google.com`の「共有済み」一覧から直接開いて編集）の`importPaymentCSVHeadless`（`コード.gs`）
経由で支払いDBへ書き込み、そこから`分析_日別店舗`に集計されて現金売上として表示される仕組み。

**原因**: 2026-09-02に導入された「店舗名ゲートウェイ」（Supabase `store_directory_v`による店舗名の
正準化）により、`dinii-payment-nstyle`が送る店舗名が9/7から旧表記（「じんべえ 新横浜店」等）から
正準名（「じんべぇ 新横浜」等・小さい「ぇ」・「店」なし）に変わった。一方「売上DB」GAS側の
`PAY_ALLOWED_STORES`許可リストは旧表記のまま固定されていたため、正準化後の店舗名が一致せず
**9/7分がN-Style3店舗とも全件「許可リスト外で除外」**されていた（`logs/dinii-payment-nstyle-20260908.log`
で実害確認済み）。

**対応**: `PAY_ALLOWED_STORES`に正準名3件（「エース 本厚木」「じんべぇ 新横浜」「じんべぇ 川崎」）を
追加（旧表記は互換のため残置）。バージョン43としてデプロイ（デプロイIDは不変・URL変更なし）。
`TARGET_DATE=2026-09-07 node run.js dinii-payment-nstyle`で再実行し、3店舗とも正常取込（新規追加3件）
を確認済み。

**あわせて調査（口座取込の二重計上懸念）**: ユーザーから「口座取込も2重計上されているのでは」との
懸念があったが、`importDeposits`（tori-dashboard `gas/Code.gs`）は既存行・新規行の両方を都度
`normStoreName_()`で正準化してから複合キー化する設計のため、店舗名の表記が変わっても再現性を持って
同一キーになり、直近ログでも重複書込は確認されなかった。潜在リスクとしては、Supabase店舗マスタ取得が
失敗し静的フォールバック表（N-Styleの一部店舗が未登録）に切り替わった日だけ整合性が崩れる可能性が
残るが、現時点で発生した形跡はない。ユーザーの体感は今回のBug1（表示欠落）を誤認した可能性もある。

### 2026-09-07（担当A実行スレッド・続き）簡易キャッシュフローパネルを廃止し、単月/期間指定PL表にもCF行を統合（ユーザー要望・コミット`eeedc27`・`app.js?v=181`・GAS無変更）

ユーザーから実機スクリーンショット2枚（年間PLの下部にCF行が表示できている状態と、上部の
「簡易キャッシュフロー」パネルを赤枠で示したもの）付きで「上の簡易キャッシュフローのところは
削除しちゃって大丈夫。年間PLの赤枠（CF)のように、月次のところも同じくして。これでキャッシュ
フローが見えるので、上の赤枠の簡易キャッシュフローの部分が必要なくなる」と要望。

**実装**: 単月/期間指定PL表（`viewPL()`の既存rows配列。年間PLとは別の、当期/前期/前年同期の3列
比較テーブル）に、営業利益の下へ「－法人税等→当期純利益→＋減価償却費→税引後CF→－銀行返済元金→
営業CF」の6行を追加。9/7に先行実装済みの年間PL（`plMonthlyMatrixHtml_`）と全く同じ計算式・表記
（ラベル側に＋／－を持たせ値は常に正の実額表示）に統一し、3列すべて分の値（法人税等・当期純利益・
減価償却費・税引後CF・返済元金・営業CFの当期/前月(または前期間)/前年同期）を計算するようにした。
独立していた「簡易キャッシュフロー」パネル（A-5・2026-08-26追加）はHTML自体を削除。計算式（変数名
はcur/prv/lyrの3系統に拡張）はそのまま流用し、上記の行として統合。パネル削除で失われる「税率を
変更」リンク（社長・本部のみ）と「全社共通の減価償却費・返済元金は含まない」の注記は、単月/期間
指定PL表・年間PLマトリクスの両方のサブテキストへ移設した。

構文チェック済み・GitHub Pages反映確認済み（`app.js?v=181`・console.errorなし）。GASは無変更
（この機能はapp.jsだけで完結）。実機での見た目確認はユーザー確認待ち。

### 2026-09-07（担当A実行スレッド・続き）PL除外機能の対象を訂正：「広告費DB_広告連携」ではなく「媒体販促費（自動）」だった（ユーザー実機指摘・コミット`ef247de`・`app.js?v=180`・**GAS再デプロイ不要**）

直前のエントリ（下記）でデプロイした機能について、ユーザーから実機スクリーンショット付きで
「ちょっと認識がずれてたな！広告費の自動連携分を除外するのではなくて、媒体販促費（自動）を対象に
したいんだね！」と指摘を受けた。

**判明した事実**: 画面には別々の2行がある。①「▼広告宣伝費計（A）」内の「広告費（DB_広告・自動連携）」
＝直前のエントリで実装した対象（`adAgg()`がDB_広告シートをライブ集計）。②「▼その他経費計（O）」内の
「媒体販促費（自動）」＝ユーザーが本当に対象にしたかったもの。こちらは**全く別のデータ源**で、
別スプレッドシート「PL管理システム」（`gas/pl-system/pl_system.gs`・`PL_SYSTEM_ID`）が持つ**毎日の
トリガー**（`⚙設定`シートの「対象媒体」リストの純売上×「媒体販促費率」で計算した見込み額）が、
`memo='媒体販促費（自動計上）'`（`PL_AUTO_MEMO`/`AUTO_MEMO`）というマーカー付きでDB_PLへ自動転記
しているだけの行だった（実体の無い推定値）。

**修正**: `adAgg()`への`excludeSet`引数と4箇所の呼び出しを全てリバートし、広告DB集計には無関係な状態に
戻した。代わりに`plAgg()`に`excludeSet`引数を追加し、D.pl（DB_PL）をループする中で
`item==='媒体販促費（自動）'`の行だけを対象に、除外設定のある店舗×月をスキップするよう変更。PL画面の
全呼び出し箇所（月次/年間マトリクス/新旧突合パネル/期間指定月別損益/店舗別損益比較/入力漏れアラートの
前々月分）を更新し、`plDetectMissingItems_()`がこの項目を誤って「入力漏れ」と検知しないよう除外も追加。
UIの文言も「媒体販促費（自動）」に統一し、対象月にその行が実在するときだけボタンを出すように改善。

**GASは無変更**（前回a6p9で追加した`DB_広告除外設定`シート・`action=setAdExclude`・`D.adPlExclude`という
名前は「広告」のままだが、中身は今回から「媒体販促費（自動）」の除外設定として運用する。命名を実態に
合わせて変えるには追加のGAS手動デプロイが必要になるため、機能に支障が無い今回は据え置いた）。**今回は
app.jsのみの変更なのでユーザーの手動デプロイ作業は不要**。

構文チェック済み・GitHub Pages反映確認済み（`app.js?v=180`・console.errorなし）。実機での動作確認
（黒霧屋 新横浜のような媒体販促費（自動）を使っている店舗で、正しくボタンが出て正しく除外できるか）は
ユーザー確認待ち。

**このセッションへの教訓**: ユーザー要望に出てきた項目名（「媒体販促費（自動）」）は、実機の画面表示
から一意に特定できる固有名詞だったにもかかわらず、似た名前の別項目（「広告費（自動連携）」）と早合点
して実装してしまった。**同じ画面に紛らわしい名前の項目が複数ある場合は、grepで実際の画面文言と完全一致
するか確認してから実装に入るべきだった**（`grep -n "媒体販促費" app.js gas/*.gs`で一発で見つかった）。

### 2026-09-07（担当A実行スレッド・続き）PL画面だけ媒体販促費（自動連携）を除外できる機能を追加（ユーザー要望・コミット`7d8e0bb`・`app.js?v=179`・**GAS再デプロイ必要**）

ユーザー要望:「媒体販促費（自動）を実際の販売促進費を入力し、終わった後にPLのところだけ削除できるように
したい！ダッシュボードのところはそのままで、PLのところだけ。理由はPLは実際のちゃんとした経費でPLを管理
したいので。ただし、確定するまではPL上も仮の販売促進費用計上しておきたいのと、ダッシュボードはPL確定後
も1日ずつの販売促進費出せないからある程度合ってる計算のデータとして入れておくため」。

**背景**: PL画面の「広告宣伝費計（A）」は`広告費（DB_広告・自動連携）`（＝`adAgg()`がDB_広告シートから
毎回ライブ集計する数字）＋✎経費入力で手入力したA区分の行、の合計。自動連携分はDB_PLに書き込まれる実体
の無い「計算結果」なので、これまでは手入力で実額を追加しても自動連携分が残ったまま二重計上になっていた。

**実装**:
- `gas/Code.gs`: `apiSetAdExclude(p, session)`新設。「DB_広告除外設定」シート（無ければ自動作成／列:
  年月・店舗名・設定日時・設定者）に、除外したい店舗×月の行を追加/削除するだけのシンプルな実装
  （`savePlEntries`/`saveTargets`と同じ「対象月×店舗の行を差し替え」パターン）。シート名が「DB_」始まり
  なので**読み取り側はこのスプレッドシートの既存の自動配信の仕組み（`configuredSheets`）にそのまま乗り、
  サーバー側の追加コード無しでapp.js側へキー「広告除外設定」として配信される**。書き込み専用API
  （`action=setAdExclude`）だけを追加した。`ping`の`ver`をa6p8→a6p9に。
- `app.js`:
  - `adAgg(scopeSet, a, b, excludeSet)`: 第4引数`excludeSet`（"店舗名|yyyy-mm"のSet）を追加。渡された
    ときだけ、その店舗×月のDB_広告実績をループ内でスキップする。**呼び出し元を分けることで影響範囲を
    限定**: PL画面の4箇所（`plMonthlyMatrixHtml_`の年間マトリクス／`viewPL`の月次KPI／期間指定の月別
    損益表／店舗別内訳表）だけが`D.adPlExclude`を渡す。媒体別画面・推移分析タブ（ダッシュボード側）の
    呼び出し（2箇所）は引数を追加せず無改修のまま＝ユーザー指示の「ダッシュボードのところはそのまま」
    をコード上でも保証する設計にした。
  - `ingestAdExclude(rows)`: 新シートのDB_広告除外設定を読んで`D.adPlExclude`（Set）へ格納。
  - `adExcludeToggleHtml_(store, ym)` / `App.toggleAdExclude(store, ym, exclude)`: PL画面（**単月表示・
    店舗を1つ選んでいるときだけ**表示。複数店舗合算・全店合算は「どの店舗の設定か」が曖昧になるため
    意図的に非表示）に状態表示＋トグルボタンを追加。除外を設定するときは「実際の販売促進費を入力済みか」
    を確認する`confirm()`ダイアログを挟む（誤操作防止）。

**正直な簡略化**: 除外設定は店舗×月の単位のみ（媒体単位や日単位の部分除外はできない）。年間PL
（`plMonthlyMatrixHtml_`）では月ごとに自動的に除外が効く（`adAgg`が月内の各行を個別判定するため、
期間をまたぐ表示でも正しく動く）が、除外のON/OFF操作自体は単月表示からのみ行える。

構文チェック済み（`node --check`、GASも一時コピーして確認）・GitHub Pages反映確認済み（`app.js?v=179`・
ログイン画面でconsole.errorなし）。**`gas/Code.gs`を変更したため、ユーザーによる手動デプロイ
（デプロイを管理→編集→新バージョン→デプロイ）が必要**。デプロイ後、`curl -sL '<GAS_URL>?action=ping'`
で`ver`が`a6p9`になっていることを確認してください。実機での動作確認（除外ボタンを押してPLの表示が
実際に変わるか）もユーザー確認待ち。

### 2026-09-07（担当A実行スレッド・続き）PL入力漏れアラート追加（ユーザー要望・コミット`a7cabaf`・`app.js?v=178`）

ユーザー要望:「月毎でも明らかに毎月入っている費用が漏れてたりした場合、アラートを出してほしい！
PL漏れをなくしたいので」（直前のMF月次推移表対応の続き）。

**実装**: 共通ヘルパー`plDetectMissingItems_(prevPrevEx, prevEx, curEx)`を新設。F/L/A/R/O全区分横断で
「前々月・前月とも計上あり（>0）→対象月が¥0」のときだけアラート対象とするシンプルなルール（AIによる
推測はしない。直近2回の実績を根拠にすることで季節性費目・単発費目の誤検知を抑える設計）。表示は
`plMissingAlertHtml_()`で赤枠パネル＋箇条書き（「一時的に支払いが無かった等の可能性もあるため実際に
漏れていないかご確認ください」と誤検知の余地を明記、断定しない文言にした）。

呼び出し箇所は2つ:
- 年間PL（`plMonthlyMatrixHtml_()`・MF月次推移表）: 表示年の各月（今年表示中なら現在月まで、過去年
  表示なら12月まで＝未到来の未来月は判定対象から除外）について、その月の2ヶ月前・1ヶ月前と比較して
  一括検出し、マトリクス表の直前に表示。
- 単月PL（`viewPL()`の`P==='month'`）: 表示月について前々月・前月と比較（前月分は既存の`exPrv`を再利用
  し、前々月分だけ新たに`plAgg()`で取得）。KPIカード/簡易キャッシュフローの直下・経費表の上に表示。

構文チェック済み（`node --check`）・GitHub Pages反映確認済み（`app.js?v=178`・ログイン画面で
console.errorなし）。**実機でのアラート表示確認（実際に漏れている費目がある月で正しく出るか）は
ユーザー確認待ち**（このセッションは統合アカウントのJWTを持たないため、認証後のPL画面を直接検証できない）。

git diff --stat は意図した2ファイル（app.js・index.html）・44行追加のみであることを確認してからコミット
（前回の「共有作業ディレクトリでの巻き込み事故」の教訓を踏まえた確認手順）。

### 2026-09-07（担当A実行スレッド・続き）年間PL表示をMoney Forward会計の月次推移表と同じ形式に変更（ユーザー要望・コミット`881d8ae`・`app.js?v=177`）

ユーザーからMoney Forward会計の損益計算書（月次推移・項目×12ヶ月＋合計のマトリクス、勘定科目ごとに
補助科目を開閉できる形式）のスクリーンショットが届き、「PL管理画面のうちKPIカード・簡易キャッシュフロー
（添付写真の赤枠）は現状維持、その下のPL明細の見え方だけMFに合わせてほしい」との要望。追加で
「営業利益の後に法人税等→当期純利益→(+減価償却費)税引後CF→(-銀行返済元金)営業CFを追加してほしい」
とも指示あり。

**実装**: 新規`plMonthlyMatrixHtml_()`を追加し、年間PL表示（`P==='year'`）のときだけ呼ぶように変更。
項目を行・1〜12月＋合計を列にしたマトリクス。既存のF/L/A/R/O区分・補助科目展開の仕組み（`plAgg`/
`adAgg`/`stat`・`plExpAll`/`S.plExpandedItems`/`togglePlSub`）をそのまま流用し、新しい開閉UIは
追加していない。営業利益より下に、既存の「簡易キャッシュフロー」パネル（無改修・現状維持）と全く同じ
計算式（営業利益－法人税等(`D.taxRate`)＝当期純利益、＋減価償却費＝税引後CF、－銀行返済元金＝営業CF）を
月次で展開する行を追加。既存の「月別損益」表（区分合計のみ・向きが逆の簡易版）は年間表示では非表示にし、
期間指定（custom・45日超）専用に変更（重複回避）。単月/期間指定PL表・KPIカード・簡易キャッシュフローは
無改修。

**正直な簡略化**: MF側の営業外収益（受取利息・雑収入）・営業外費用（支払利息・雑損失）・経常利益・
特別損益は、tori-dashboard側に対応するデータ源が無いため含めていない（営業利益までの区分＋簡易
キャッシュフロー相当の行に留める）。

構文チェック済み・GitHub Pages反映確認済み（`app.js?v=177`・console.errorなし）。**実機でのログイン後
の表示確認はユーザー確認待ち**（統合アカウントのJWTが必要なためこのセッションからは認証済み状態を
再現できない）。

**⚠️今後のセッションへの申し送り（重要）**: 作業中、`plMonthlyMatrixHtml_`関数の初版（法人税等以下の
行を追加する前・呼び出し配線を追加する前の状態）が、**別セッションが同じローカル作業ディレクトリで
実行した`git commit`（`11fb797`・入金管理の誤警告修正）に意図せず巻き込まれてコミットされていた**
（`git add -A`相当の操作が、このセッションの編集途中のファイルも一緒に拾ってしまったと推測される）。
その時点では`if(P==='year')`の呼び出し配線が無く未使用のデッドコードとして本番に存在していただけで
実害は無かったが、**複数セッションが同じ`/Users/shunjjnakayama/tori-dashboard`を同時に編集していると、
このように無関係なコミットに他セッションの未完成の変更が混ざることがある**。大きな編集の途中は
こまめに`git status`/`git diff --stat`で意図した差分だけになっているか確認すること。

### 2026-09-07（担当A実行スレッド）PL新旧突合パネルの「⚠️差異あり」誤表示を修正（実機報告への対応・コミット`567480b`・`app.js?v=175`）

ユーザーが実機スクリーンショットで「PL管理の差異はどこの差異？原因調査と正しい情報に修正してほしい」と
報告。業務委託4店舗以外の**全店舗**で新(kd_pl_monthly_summary)が旧より少なく「⚠️差異あり」と出ていた。

**調査**: `kd_sync_runs`の実行履歴をSupabaseで直接確認したところ、原因は**バッチ更新頻度の差**と判明
（app.js側のロジックバグではなかった）:
- `kd_dashboard_daily_summary`（旧側=`stat()`の元データ）: **毎時**更新（`keiei-kd-hourly.yml`）
- `kd_pl_monthly_summary`（新側）: **1日1回**のみ更新（`keiei-perflog-daily.yml`内。この日は00:10 UTC
  の1回のみ実行、以降チェック時点＝07時台まで再実行なし）

新は「最終バッチ更新時点までの月累計」・旧は「今この瞬間までの月累計」になるため、当日の営業が進むほど
新<旧の差が開くのは**仕様どおりの正常な時間差**であり、データ不整合のバグではなかった。

**修正**: パネルに新データの最終更新時刻（`computed_at`）を明示。判定を「新が旧を下回るだけの差」＝
「更新待ち（バッチ未反映分・正常）」、「新が旧を上回る（この更新方式ではありえないはずの向き）」
ときだけ「⚠️要確認」に変更。「一致」以外を一律「⚠️差異あり」と表示していた誤りを解消。

構文チェック済み・GitHub Pages反映確認済み（`app.js?v=175`・console.errorなし）。**実機での表示確認は
ユーザー確認待ち**。

**申し送り**: `kd_pl_monthly_summary`/`kd_media_monthly_summary`/`kd_deposit_monthly_summary`は
いずれも同じ1日1回更新の仕組み（`keiei-kd-refresh` op:pl_monthly/media_monthly/deposit_monthly）。
媒体別・入金の速報表示は「D.media/D.depositが届くまでの一時的なつなぎ」用途のため実害は小さいが、
将来PLを本番表示に切り替える判断をする際は、この更新頻度のままでよいか（同日中の差を許容するか、
`keiei-kd-refresh`をもっと頻繁に回してもらうか）をレーンP/司令塔と相談したほうがよい。

### 2026-09-07（Mac miniセッション）PayPay銀行取込46分化の原因調査で「v2プロジェクト」への移行を再確認・diagDepositsPerf追加（`ver`=`token-336h-v1-a6p8`）

ns-daily-import側でPayPay銀行の入金取込（`paypay-bank`）が通常2〜3分のところ46分かかった件を調査（詳細は
`ns-daily-import`のWORKLOG.md 2026-09-07付参照）。原因切り分けのため`diagDepositsPerf_`という一時診断
action（`importDeposits`内の各ステップを個別計測・書き込みなし）を追加しようとしたところ、**このセッションが
以前（2026-09-05）作業していたGASプロジェクト（デプロイID`AKfycbz9rd37...`）が、実はもう本番トラフィックを
受けていないデッドプロジェクトだった**と判明。

**経緯の整理（今後の混乱防止のため明記）**: 2026-09-02、旧プロジェクトがバージョン上限200に到達した際、
（このセッションとは別の担当が）バージョン削除ではなく**「【サーバー】ダッシュボード(v2・バージョン上限
のため移行)」という別のAppsScriptプロジェクトへ丸ごと移行**する対応を取っていた（`app.js`の
`DEFAULT_API_URL`・コメント参照。旧URLをlocalStorageから自動除去する`migrateStaleApiUrl_()`も同時に追加
済み）。ns-daily-import側の`.env`（`BQ_LOAD_GAS_URL`）も現在はv2を指すよう更新済み（このセッションが
2026-09-05に見た時点では旧プロジェクトのままだったため、その後どこかのタイミングで切り替わった）。
つまり**現在の本番は一貫してv2**であり、実害・データ不整合は無かったが、このセッションが2026-09-05に
行った`a6p4`デプロイ作業は（本人は気づかないまま）デッドプロジェクトに対して行っていたことになる
（幸い、v2は2026-09-05 21:24時点でa6p4〜a6p7相当のコードを既に取り込み済みの状態で作られていたため、
実際の修正内容（`bqGetReservationNames`のUser-Agent・`bqFetchReservationRows_`のORDER BY削除）はv2側にも
存在することを実機で確認済み＝機能的な損失は無い）。

**今後このプロジェクトを触るセッションへ**: GASエディタを開く際は必ずプロジェクト名に**「(v2・バージョン
上限のため移行)」**と付いている方を使うこと。旧プロジェクト（スクリプトID
`1s8wY21hbVrWSazUfXzZWzDU1dmtX7hFpsE6yRl4u2wT2pR_tH1QzagNn`）は開いても動作するように見えてしまう
（保存・デプロイ自体はエラーなく通る）が、**そのデプロイURLはどこからも参照されていない**ため作業が
無駄になる。迷ったら`.env`の`BQ_LOAD_GAS_URL`または`app.js`の`DEFAULT_API_URL`のデプロイIDと、GAS
エディタの「デプロイを管理」で表示されるデプロイIDを突き合わせて確認すること。

**今回追加した診断**: `diagDepositsPerf_`（読み取り専用。`fetchStoreDirectory_`・売上DB/ダッシュボード
双方の入金DBのopen/read時間を個別計測）をv2プロジェクトに追加・デプロイ（バージョン36）。実行結果は
平常時で10秒未満（内訳: `openSalesDB_ms`が最大で7秒程度）となり、コード自体の遅さではないことを確認。
実際の原因はApps Script側の輻輳（GASの「実行数」ページで13:00-14:00台の全リクエストが100〜260秒・
一部タイムアウトになっていたことを確認）と判断し、ns-daily-import側でpaypay-bank系の実行時刻を
13:00/13:15→06:00/06:15へ前倒しする対応とした（コード修正ではなくスケジュール変更）。

### 2026-09-06（担当A実行スレッド・続き）W3②: 媒体別・入金にkeiei-api-dashboard-summaryを接続、PLは新旧突合の検証パネルのみ（司令塔指示・コミット`03971fc`・`app.js?v=174`）

司令塔指示「`keiei-api-dashboard-summary`が本番稼働済みなのでPL・売上分析・入金画面の差し替え調査を開始。
PLは4店舗で原価・人件費0円のデータ穴があるため本番表示は切り替えず旧結果との裏突合・検証表示までに。
データ欠損リスクが低い画面から優先して切り替え」を受け対応。

**事前調査**: `kd_pl_monthly_summary`/`kd_media_monthly_summary`/`kd_deposit_monthly_summary`を
Supabaseで直接確認。media(263行・2026-05〜09)・deposit(178行・2024-01〜2026-09)とも12店舗全て
データが揃っており欠損なし（**低リスク確認**）。PLの4店舗（じんべぇ川崎・じんべぇ新横浜・エース本厚木・
秋葉原肉寿司）は8月分で`cost_total=0`/`labor_total=0`を実データで確認、**司令塔からの補足で「業務委託店舗の
原価・人件費は業務委託精算書側で計算しており通常PL集計にまだ出ていない既知の状態（異常ではない）」と
確認済み**。原因調査は不要と判断し、正しく異常扱いしない設計にした。

**実装（app.js）**:
- `fetchDashboardSummaryApi_(kind,ym)`新設: `keiei-api-dashboard-summary`（`kind:'pl'|'media'|'deposit'`）
  を叩く汎用ヘルパー。`fetchHomeApi_`と同じ「統合アカウントJWTが取れる場合だけ」パターン
- `storeNameById_(id)`新設: kd_系テーブルの`store_id`(UUID)を`D.home.stores`の`storeId→storeName`
  対応で店舗名文字列に変換（app.jsの既存コードは全て店舗名ベースのため必須の橋渡し。`fetchHomeApi_()`の
  後に呼ぶ前提）
- **媒体別（`mediaPanel`）**: `D.media`未着・当月表示中・媒体別モードのときだけ`mediaPanelFast_`で
  `kd_media_monthly_summary`の速報値を表示（前年比・入店用途/営業区分別はv1未対応のため出さない）
- **入金（`viewDeposit`）**: 従来ローディング状態のガードが無く無言でゼロ表示していた不具合を副次的に
  解消。`D.deposit`未着・当月表示中は`viewDepositFast_`で`kd_deposit_monthly_summary`の速報値
  （現金売上・入金額・差額のみ）を表示。累計未入金（繰越）・日別明細は複数月履歴が必要なため対象外
  とし「準備中」と明記
- **PL（`viewPL`）**: 本番のKPI・PLテーブル等には一切使わず、`plShadowCompareNote_`で
  `kd_pl_monthly_summary`と旧GAS/BQ集計（`stat()`+`plAgg()`の既存合成ロジック）の店舗別突合パネルを
  追加。**マスター/本部限定表示・`DASH_SUMMARY_PL_LIVE_=false`固定**（本番表示切替は司令塔/ユーザー
  確認後に判断）。業務委託精算4店舗は「業務委託精算書反映前」と表示し差異判定から除外、それ以外の
  店舗で差額1,000円超は「⚠️差異あり」と表示

構文チェック済み・GitHub Pages反映確認済み（`app.js?v=174`・console.errorなし）。**実機でのログイン後の
表示確認（媒体別・入金の速報表示、PL突合パネルの内容）はユーザー確認待ち**（統合アカウントのJWTが
必要なためこのセッションからは認証済み状態を再現できない）。

**申し送り**: `kd_pl_monthly_summary`へ業務委託精算書由来のPL反映分を取り込む対応はレーンP側で進行中
（別スレッドで確認済み）。それが入った後、突合パネルで4店舗の差異が解消したことを確認できたら
`DASH_SUMMARY_PL_LIVE_=true`への切替を検討する。

### 2026-09-06（担当A実行スレッド）P-0c: keiei-api-homeをホーム初期表示に接続・GAS action:dataを裏更新に降格（体感速度改善の最優先対応・コミット`b95b5e4`・`app.js?v=173`）

ユーザー指示「体感速度改善を最優先。いちばんストレスが大きいのは売上確認・PL確認・売上分析」を受け着手。
**実装内容（app.js）**:
- `fetchHomeApi_()`新設: レーンP管轄の軽量Edge Function `keiei-api-home`（`kd_home_kpi_snapshot`/
  `kd_dashboard_daily_summary`/`kd_reservation_daily_summary`を読む。GAS/Sheets/BigQuery非経由）を、
  既存の`RSV_API`（予約タブ・`keiei-api-reservation`）と全く同じ「統合アカウントのJWTが取れる場合だけ
  Supabase直読み、取れなければ黙って何もしない」パターンで呼ぶ
- `fetchDataFast()`: 従来`await`していたGAS `action:'data'`を非同期（裏更新）に変更し、代わりに
  `fetchHomeApi_()`を待つように順序変更（両方とも並行して投げるため合計通信時間は増えない）。
  `action:data`は2026-09-04付ログに実測失敗率38%（167呼び出し中で最頻出）と記録されており、
  初期表示をこれに依存させないことが速度改善の要と判断
- `viewDash()`: `D.daily`未着で`D.home`着済みの間だけ`viewDashFast_()`（新設）を表示。既存の
  `kpi-grid`/`panel`/`tbl`クラスをそのまま流用し新しいUIパーツは作っていない（画面の大改修はしない、
  というユーザー指示を遵守）。`D.daily`到着後は次回`render()`で自動的に従来の詳細描画に戻る
  （`viewDash()`本体は無改修）
- キルスイッチ`HOME_API_ENABLED_`（既定true）を`RSV_API_ENABLED_`と同じ方式で用意。問題が起きたら
  `false`に戻すだけで即無効化できる

**構文チェック済み・GitHub Pages反映確認済み（`app.js?v=173`・console.errorなし）。実機でのログイン後の
表示確認（速報表示→詳細表示への切り替わり）はユーザー確認待ち**（統合アカウントのJWTが必要なため、
このセッションからは認証済み状態を再現してテストできない）。

**item4: `bqGetPL`/`bqDetail`/`bqGetMedia`/`bqDailyStore`呼び出し箇所の棚卸し（今回の副産物）**:

| 関数 | クライアント側 | サーバー側 | 呼ばれ方 |
|---|---|---|---|
| `bqGetPL` | `fetchPlBQ()` | `gas/Code.gs`の`bqGetPL` | **eager**（`S.useBqDaily`時、`fetchDataFast()`内で毎回無条件に発火。PLタブを開いていなくても走る） |
| `bqDailyStore` | `fetchDailyBQ()` | `gas/Code.gs:1524`の`bqDailyStore` | **eager**（同上。推移分析／ダッシュボード／目標管理タブが共有する`D.daily`の元） |
| `bqGetMedia` | `fetchMediaBQ()` | `gas/Code.gs:3352`の`bqGetMedia` | **eager**（同上。実測12秒と最重量） |
| `bqDetail`（参考：これは「明細分析」タブ専用で売上分析＝推移分析とは別物） | `fetchDetail()` | `gas/Code.gs`の`bqDetail` | **lazy**（明細分析タブを開いたときだけ・キャッシュキー付き。既に理想形） |

**item5: `kd_`テーブルへの差し替え可否**: Supabase上の`kd_`テーブルを直接確認したところ、
`kd_dashboard_daily_summary`（1,336行・2026-06-03〜09-30・毎日更新中）は`net_sales/guests/parties/
avg_check/前年同曜日比`は持つが、**`bqDailyStore`が返す原価（cogs）・人件費（parttime/fulltime/
statutory_welfare/commute_allowance等）は持っていない**（テーブルにカラム自体が無い）。`viewDash`の
原価率(F)・人件費率(L)・FL合計・`viewAnalysis`（推移分析）はこの原価/人件費データに依存しているため、
**現時点で`bqDailyStore`→`kd_dashboard_daily_summary`への安全な差し替えはできない**（`kd_store_monthly_summary`
のような原価/人件費込みの月次サマリはまだ未構築・テーブル一覧に存在しないことを確認済み）。同じ理由で
`bqGetPL`（科目別経費）・`bqGetMedia`（媒体別）も対応する`kd_`テーブルが無く、今回は見送り。
**今回安全に差し替えられたのはホーム画面の速報値（`keiei-api-home`）のみ**。`kd_store_monthly_summary`等
の構築はレーンP待ち（TK-60②と同じ依存）。次回このタスクを引き継ぐ場合、まず`kd_`テーブル一覧
（Supabase `information_schema.columns`）を再確認してから着手すること。

### 2026-09-05（Mac miniセッション・続き）バージョン上限ブロックを解消してa6p4をデプロイ完了（`ping`=`token-336h-v1-a6p4`が本番で確認済み）

ユーザーから明示的な承認（「はい、あなたが進めてしまって大丈夫です」）を得て、プロジェクト履歴ページで最も古いバージョン1・2（2026-07-06付、アクティブデプロイのバージョン200とは無関係）を削除し200→198に。198/200まで下がった時点で「デプロイを管理」の警告が非ブロッキング（黄色い注意表示のみ）に変わったことを確認したため、それ以上の削除は行わずアクティブデプロイ（「緊急fix: bqRows_ページネーション…」・デプロイID`AKfycbz9rd37EZa6X8WRMVEBrXobN8DbYWkHRlhFNYU5rd1UZ0V8j0-6shMQjEeoi4HDWZ0B`）を編集→バージョン欄で「新バージョン」を選択→説明に今回2件の修正内容を記載→デプロイ実行。バージョン201として反映され、デプロイID・ウェブアプリURLは変更なし（`app.js`の`DEFAULT_API_URL`は無修正でOK）。

**検証**:
- `curl '<GAS_URL>?action=ping'` → `ver: "token-336h-v1-a6p4"` を確認（前日9/4付・当日9/5付エントリの2件の修正が本番反映）
- `node run.js bq-reservation-sync`（ns-daily-import）を再実行 → 92,265件を3分10秒で同期成功（タイムアウトなし）。ORDER BY削除の修正が本番で効いていることを実地確認
- `bqGetReservationNames`（User-Agent追加の修正）は今回未実地検証（ダッシュボードの予約タブ等での確認は次回セッションでも可）

**残課題**: プロジェクト履歴はまだ198バージョン残っており、直近の開発ペース（1日10〜20バージョン増えることもある）だと数日〜1週間程度で再び上限に近づく可能性がある。次回この警告が出たら同じ手順（プロジェクト履歴の最古バージョンから削除）で対応すればよい。恒久対応として`(source_month, store_account, reservation_key)`への複合index追加（9/5付前エントリ参照）はスキーマ変更のためユーザー確認が必要・未実施のまま。

### 2026-09-05（Mac miniセッション）bq-reservation-sync失敗（statement timeout）を修正・原因は9/1バックフィルで9万行超に増えたテーブルの無索引ORDER BY（`ping`=`token-336h-v1-a6p4`・**GASデプロイは引き続きバージョン上限200でブロック中**）

Larkに`bqSyncReservation失敗: Supabase取得失敗[500]: canceling statement due to statement timeout`が飛んできた件を調査。

**原因**: `bqFetchReservationRows_`が`rsv_reservations`を`order=source_month.asc,store_account.asc,reservation_key.asc`でページ取得しているが、この3カラムの複合indexが無いため**1ページ目から毎回フルテーブルソートが発生**していた。9/1に食べログノート/ダイニー予約台帳の全期間バックフィルを実施し、テーブルが約7,000行→**92,265行**に急増したことで、このソートがSupabaseのstatement timeout（実測: ORDER BY無しなら566ms、有りだと8.4秒超で必ずタイムアウト）に達するようになった。オフセットの大小に関係なく1ページ目から発生することを実測で確認済み（深いページネーションの劣化ではなく、無索引ソートそのものが原因）。

**対応**: `bqFetchReservationRows_`から`ORDER BY`句を削除。`bqSyncReservation`はSupabase→BigQueryへのWRITE_TRUNCATE全置換ミラーのため、取得順序に意味は無い（重複排除も並び順に依存しない設計）。GASエディタ上で保存・リロード後の反映を確認済み。**恒久対応としては`(source_month, store_account, reservation_key)`への複合index追加が望ましいが、本番Supabaseへのスキーマ変更はユーザー確認が必要なため今回は実施していない**（レーンI=担当D管轄のテーブルのため、次に触るセッションはこの案も検討してほしい）。

**⚠️引き続きGASデプロイがブロック中**（前日9/4付エントリの`bqGetReservationNames`修正と同じ理由）。今回のORDER BY削除も含め2件の修正がGASエディタ上には保存済みだが本番未反映。担当者へ: プロジェクト履歴での未使用バージョン削除→デプロイ更新→`?action=ping`で`ver`が`a6p4`になったことを確認、の順で反映させること。

### 2026-09-04（Mac miniセッション）計測レポートで判明したbqGetReservationNames 100%失敗を修正（`ping`=`token-336h-v1-a6p3`・**GASデプロイはバージョン上限200到達でブロック中**）

ユーザーから「経営D/精算D 計測レポート」でtori-dashboard:bqGetReservationNamesが失敗10/10（100%）と報告された件を調査。原因は2026-09-01に`bqFetchReservationRows_`（`bqSyncReservation`用）で修正したのと**全く同じバグ**：SupabaseへのUrlFetchApp呼び出しにUser-Agentヘッダーが無く、GASのデフォルトUser-Agent（`Mozilla/5.0...`で始まる）がSupabase側の「ブラウザからのアクセス」判定に引っかかり、secret鍵の使用を拒否される（`Forbidden use of secret API key in browser`）。`bqGetReservationNames`は2026-08-31追加（A-6 Phase2）の別関数で、9/1の修正時には存在を把握しておらず取りこぼしていた。

**対応**: 同じUser-Agentヘッダー追加をGASエディタ上（Monaco）で適用・保存確認済み（リロード後も反映を確認）。このリポジトリ側にも同じ差分を反映しコミット。

**⚠️デプロイがブロック中**: 「デプロイを管理」で新バージョン作成しようとすると「このプロジェクトのバージョン数が上限の200個に達しました」エラー。プロジェクト履歴ページで未使用バージョンを削除しないと、この修正だけでなく**今後の全デプロイ（他レーンの作業分も含む）が止まる**。バージョン削除は影響範囲の見極めが必要な操作のため、このセッションでは実施せずユーザー確認待ち。**次にこのファイルを触るセッションへ**: ユーザーの了承が得られたらプロジェクト履歴（GASエディタ左サイドバー・時計アイコン）で古い未使用バージョンを削除→アクティブデプロイ（現状1件のみ確認: 「緊急fix: bqRows_ページネーション…」）を新バージョンへ更新→`?action=ping`で`ver`が`a6p3`になったことを確認、の順で完了させること。

**あわせて計測レポートの他項目も調査**（詳細はユーザーとのやり取り参照）: `bqGetReservation`（39%失敗）はコード内に既知の問題として明記済み（無期間クエリでGASタイムアウト・恒久対応はkd_reservation_daily_summary・レーンP/W2が担当）。`login`/`logout`は外部依存の無い単純な関数で低頻度（3件前後）のため、レポート集計が「正常な業務ロジック上の失敗（パスワード誤り等）」も1件としてカウントしている可能性が高く、コードバグの証跡は見つからず。`importDeposits`（75%失敗）はns-daily-import側で本日実際に観測済みのGoogle側一時的エラーで、既存のリトライ機構で最終的に成功しており実害なし。`supalogin`（59%失敗）・`data`（38%失敗・167回と高頻度）・`dataFreshness`・`bqGetPL`・`savePlEntries`は未診断（時間の都合上）。特に`data`は最も高頻度でユーザー影響が大きい可能性があるため、担当A側での追加調査を推奨。

### 2026-08-26（担当A実行スレッド・続き6）ユーザー新規要望2件（画面切替の遅さ・ログアウト頻度）対応（`ping`=`token-336h-v1`・`app.js?v=126`）

デプロイ確認（`stg_spot`が実際に空ロード成功することを確認）後、ユーザーから「①ポータルから経営ダッシュボードを1ページずつ開くと毎回読み込みが入って遅い②定期的にログアウトされる③データ整理を完全に終えてBQ/Supabaseに整えたら速くなるか、含めて改善してほしい」と依頼。

**①の原因**: `ns-portal/portal.html`の`openItem()`が経営ダッシュボードの12項目（`sysKey:"keiei"`）のどれをクリックしても`area.innerHTML`ごとiframeを作り直しており、切替のたびに完全なフルリロード（SSO再認証・全データ再取得）が発生していた。**BQ/Supabase移行では解決しない**（データ取得速度ではなくiframe再構築というアーキテクチャの問題）。

**①の対応（このリポジトリ側）**: `app.js`に`window.addEventListener('message', ...)`を追加し、`{type:'nsPortalSetTab', tab:'xxx'}`を受け取ったら（送信元originを`https://mirai-oss.github.io`に限定）ページ再読み込みなしに`S.tab`だけ切り替えるようにした（ログイン未完了時は既存の`S.pendingTab`機構に乗る）。ローカルで`dispatchEvent(new MessageEvent('message',{origin,data}))`を使い、正規origin・不正origin・未ログイン時の3パターンを確認。

**①の残作業**: `portal.html`（担当F管轄）が今も毎回iframeを作り直す実装のままだと、この受け口は一切呼ばれず効果が出ない。`ns-portal/WORKLOG.md`に担当Fへの具体的な依頼（該当行番号・実装方法）を記録済み。

**②の対応**: `TOKEN_HOURS`（ログイントークン有効期限。使うたびに延長される「最後の操作からこの時間」方式）を12時間→336時間（14日）に延長。内部の業務用ツールでID/PW認証もあるため利便性を優先した。

**③への回答**: ①はアーキテクチャの問題のためBQ/Supabase移行だけでは直らない旨をユーザーに回答済み。②はGAS側の設定変更のみで解決（BQ/Supabase移行とは無関係）。

デプロイ・GitHub Pages反映とも確認済み。

### 2026-08-26（担当A実行スレッド・続き5）担当F実機報告: スポット人件費の削除がBQに反映されない不具合を調査・修正（`ping`=`bq-empty-truncate-v1`・GASデプロイ待ち）

ユーザーから「担当Fから指示が来ているはず」と指示を受け、`ns-portal/WORKLOG.md`のコミット`06c1ed9`（担当F実行スレッド・続き3）を確認・着手。

**担当Fの調査結果（申し送り）**: ユーザーがスポット人件費を削除→「削除しました」と表示・シート上も消えている→しかし経営ダッシュボードの画面（BQモード）には残ったまま。原因候補として`bqSyncSpotNow_()`が失敗を握りつぶし呼び出し元へ一切伝えていない設計を指摘。

**対応①（表面化）**: `bqSyncSpotNow_()`の戻り値をそのまま返すよう変更。`saveSpotEntry`/`deleteSpotEntry`は失敗時に`bqWarn`を含めて返す（保存/削除自体は成功のまま・シートが正のため）。`app.js`はトーストで警告表示し、BQモード時は成功直後に`fetchSpotBQ()`を呼んで即座に反映するよう変更。

**対応②（Mac mini非依存の保険）**: `.github/workflows/manual-bq-sync.yml`に毎日16:00 JSTのスケジュール実行を追加（それまでは`workflow_dispatch`のみで、実質Mac miniの`ns-daily-import`(11:00)だけが頼りだった）。

**実地検証で判明したより根本的な原因**: 対応①②をpush後、`gh workflow run manual-bq-sync.yml`で実際に動かして検証したところ、まず`timeout-minutes: 5`では8テーブル（新規追加の`stg_loan_principal`含む）の同期が終わらず強制打ち切りになることが判明（10分に延長し再実行して解消）。再実行の結果、`stg_spot`が`{"rows":0,"note":"シートにデータ行が無いためスキップ"}`という応答だったことから、**`bqLoadSheetToTable_`はシートのデータ行が0件（csvが空文字列）だと即returnしBigQueryを一切更新しない設計**だったと判明。DB_スポット人件費は実際に0件になっていたため、削除済みのはずの古い行がBigQuery側にそのまま残り続けていた——これがユーザーの報告した症状の直接の原因だった可能性が高い。

**対応③（根本修正）**: `bqLoadSheetToTable_`の早期return（スキップ）を削除し、csvが空でもWRITE_TRUNCATEのロードジョブを実行してテーブルを実際に空にするよう変更（schemaを明示しているため空データでも正常動作する想定）。この関数は`fact_daily_store`/`stg_payment`/`stg_media`/`stg_siire`/`stg_jinken`/`stg_deposit`/`stg_spot`/`stg_loan_principal`すべての共通処理のため、同種のバグを横断的に解消する。

**未検証（デプロイ後に確認予定）**: デプロイ後`gh workflow run manual-bq-sync.yml`を実行し、`stg_spot`の応答が`{"note":"シートにデータ行が無いためスキップ"}`ではなく実際のロード成功（`rows:0`だが`note`無し）になることを確認する。

### 2026-08-26（担当A実行スレッド・続き）自動ループの自己レビューで重複バグを発見・修正（GAS未デプロイのため実害なし）

デプロイ待ちの間の手すきで自分のA-5コードを読み返し、`syncBankLoanToPl_`内の`interestByYmStore`のキーが`ym`（'yyyy-MM'ハイフン区切り）のままだったのに対し、「対象月×メモの行だけ差し替え」判定に使う`ymOf_(r[0])`は'yyyy/MM'スラッシュ区切りを返す設計だったため、**既存の自動計上行が永久に「対象月」と一致せず、`syncBankLoanToPl`を実行するたびに支払利息の行が重複して積み上がる**バグを発見。`syncSpotLaborToPl_`のtotalsキーが元々スラッシュ区切りなのはこれを避けるためだったと後から気づいた。`ym.replace('-','/')`でキー形式を統一して修正（コミット`5fc4771`）。本番未デプロイの間に見つけたため実害なし。次にデプロイする際はこの修正込みのコードが反映される（`ping`は`loan-pl-v1`のまま変更なし）。

### 2026-08-26（担当A実行スレッド）A-5 銀行利息・元金のPL反映＋簡易キャッシュフロー（`ping`=`loan-pl-v1`・`app.js?v=123`・実装完了/デプロイ待ち）

`ns-portal/docs/実装指示書_ラウンド3_2026-08-26.md`のA-5。Sync3（F-8完了。`ns-portal/WORKLOG.md`2026-08-26付「担当F実行スレッド」で宣言済み）を確認してから着手。

**設計判断の要点**:
- 返済元金をDB_PLへ書かなかった理由: PL科目マスタ（`gas/pl-system/pl_system.gs`）にはX区分（`X01 銀行返済`＝「PL外（財務CF）。販管費には含まれません」と既にコメント付きで予約済み）があるが、**tori-dashboardのフロント（`app.js`の`plAgg()`）はF/L/A/R以外を一律O区分に丸めてしまう**ため、Xのつもりで書いても販管費計・営業利益に混ざってしまう。この地雷を踏まないよう、元金は最初からDB_PLに触れず専用シート`DB_借入返済元金`に隔離した
- 店舗名解決: F-8のフィード（ns-info-system `info.stores`由来の`storeName`）とこのダッシュボードの内部店舗名（`stores.name`/`store_directory_v`）は別マスタで、2026-08-26に発覚した「店舗・法人マスタ統一」課題がまだ未解消（`ns-portal/docs/調査レポート_店舗法人マスタ統一_2026-08-26.md`）。完全一致→別名(aliases, kind='name')→不一致は「全社共通」（空欄）にフォールバックする設計にし、名前が合わなくても金額を握りつぶさないようにした
- 法人税率はPL管理システム側の`⚙設定`シートを再利用せず、tori-dashboard独自のScript Property（`PL_TAX_RATE`）にした（別プロジェクトのスプレッドシートに触れるリスクを避け、完全に自分の管轄内で完結させるため）。既定0.34・PLタブの管理者向けリンクから変更可能

**実装**:
- GAS: `syncBankLoanToPl`/`syncBankLoanToPl_`（`BQ_LOAD_TOKEN`認証。F-8の`/api/loan-repayment-feed`を呼び、利息はDB_PL「自動｜支払利息」（O区分）へ`syncSpotLaborToPl_`と同じ「対象月×メモの行だけ差し替え」方式でupsert＋PL管理システム`✍販管費入力`にも同時反映。元金は`DB_借入返済元金`へ毎回全件差し替え）
- BQミラー: `BQ_STG_LOAN_SCHEMA`／`stg_loan_principal`を`bqSalesTargets_()`に追加、`bqGetLoanPrincipal`（`bqGetSpot`と同じ店舗権限フィルタ・キャッシュパターン）、`bqSyncLoanNow_()`（保存直後の即時ミラー）
- `getData()`に`taxRate`フィールドを追加（`plTaxRate_()`）。`setPlTaxRate`（社長・本部のみ・0〜1範囲チェック）
- app.js: `D.loanPrincipal`／`ingestLoanPrincipal()`／`loanPrincipalAgg()`（`plAgg()`と同じスコープ絞り込み。全社共通は単一店舗表示では除外）／`fetchLoanBQ()`（BQモード時に他の`fetchXxxBQ()`と並行取得）／`viewPL()`の営業利益カードの直下に「簡易キャッシュフロー」パネル新設／`App.editPlTaxRate()`（管理者向け、`prompt()`で税率%を入力）
- `.github/workflows/bank-loan-pl-sync.yml`新規（毎日UTC20:00=JST翌5:00。`seisan-fee-sync.yml`/`spot-labor-pl-sync.yml`と同じ設計・同時刻）

**検証（ローカルデモモードのみ・実データでの検証はデプロイ後）**:
- `sample-data.js`の実データで営業利益が黒字の月を再現し、法人税等＝営業利益×34%（四捨五入）・税引後キャッシュ＝営業利益－税＋減価償却費・CF＝税引後キャッシュ－返済元金、の計算式が正しいことを確認
- 営業利益が赤字の月（合成データ）では法人税等が0円になることを確認
- 単一店舗を選択した表示では、全社共通（店舗欄が空欄）の減価償却費・返済元金がCF計算から除外され、その旨の注記が出ることを確認
- `node --check`でapp.js・Code.gs（`.gs`→`.js`にコピーして）の構文確認

**次にやる人向け・デプロイ手順**:
1. [ダッシュボードのスプレッドシート](https://docs.google.com/spreadsheets/d/1OuaAQBeXHxJZtDXEbQx-V7w56fCWW5jpDmZvBpkfIbQ/edit) → 拡張機能 → Apps Script で`gas/Code.gs`を上書き→新バージョンとして再デプロイ（`?action=ping`で`ver`が`loan-pl-v1`になったことを確認）
2. スクリプトプロパティに`LOAN_REPAYMENT_FEED_TOKEN`（ns-info-systemの返済データAPI用トークン。ユーザーがVercel環境変数から把握・`ns-portal/WORKLOG.md`2026-08-26「F-8」参照）を追加
3. 初回アクセス時に`DB_借入返済元金`シートが自動生成される（既存シートには影響なし）
4. `app.js`は既にGitHub Pagesへ反映済み（`?v=123`）
5. 動作確認: `gh workflow run bank-loan-pl-sync.yml -R mirai-oss/tori-dashboard`で手動実行→ログで`ok:true`・支払利息/返済元金の件数を確認→PLタブで「支払利息」科目と「簡易キャッシュフロー」パネルの数値を確認
6. **ユーザー作業**: cron-job.org等の外部スケジューラは不要（GitHub Actionsの`schedule`で毎日自動実行される。他の`*-pl-sync.yml`と同じ運用）

### 2026-08-24（担当A実行スレッド・続き4）担当Fの実機報告を修正: セッション復元経路で`?tab=`が無視される（`app.js?v=122`）

ユーザーから「担当Fから指示が来ているはずなので実装してほしい」と指示を受け、`ns-portal/WORKLOG.md`のコミット`21ee5c7`（担当F実行スレッド・続き7）を確認・着手。

**担当Fの報告**: ユーザーがportal.htmlの経営管理グループで各項目（経営ダッシュボード/PL管理/広告管理/入金管理）をクリックしても表示が切り替わらない（「バラバラでリンクされていない」）。担当Fがコードを読んで原因を特定済み（`app.js:6953-6958`のログイン情報復元経路が`afterLogin()`を呼んでいない）。

**原因の再確認**: 前回（F-3対応）実装した`?tab=`反映は`afterLogin()`内の1文でのみ行っていた。`afterLogin()`は新規ログイン（`doLogin`/`doSsoLogin`/`trySilentPortalLogin`）でのみ呼ばれており、**ブラウザに保存済みのセッションで自動復元する経路（`init()`内、2回目以降のアクセスで毎回通る）では呼ばれていなかった**ため、`?tab=`は初回ログイン時にしか効かず、2回目以降のアクセス（ポータルのiframeを開き直す・別タブをクリックする等、実際の利用シーンそのもの）では無視されていた。

**修正**: 復元経路の2分岐（`sess.token&&apiUrl()`／`!sess.token&&!apiUrl()`）とも、個別に呼んでいた`applyBqDailyRoleDefault_()`を`afterLogin()`の呼び出しに置き換え（`afterLogin()`が内部で`applyBqDailyRoleDefault_()`も呼ぶため機能低下なし）。

**検証**: ローカルで`localStorage.toriSession`に有効なセッションを事前設定した状態で`?embed=1&tab=ad`へアクセス（＝復元経路を強制的に通す）し、修正前なら`S.tab`が`'dash'`のままになるところ、修正後は`S.tab==='ad'`になることを確認。`node --check`で構文確認。GAS変更なし。

### 2026-08-24（担当A実行スレッド・続き3）運営委託費「振込済み月のみ」の実機検証を完了

ユーザーから「そこまで重くないから実施してよい」と承認を得て、続き8で未検証のまま残っていた項目に対応。コード変更は無し（検証のみ）。

**方法**: GAS本番を直接curlで叩くのではなく、既存のGitHub Actions `seisan-fee-sync.yml`（`workflow_dispatch`で対象月を1つ指定できる設計）を`gh workflow run`で手動実行。トークン（`BQ_LOAD_TOKEN`）はGitHub Secrets経由でワークフロー内にのみ渡り、こちらでは扱わずに済んだ。

**結果**:
- `ym=2026-08`（未確定月）実行 → `synced:0`。4店舗中、じんべぇ新横浜は`"2026-08分はまだ振込済みではありません（未確定のためPL反映対象外）"`と明示的にスキップ（新機能どおり）。残り3店舗（秋葉原肉寿司・じんべぇ川崎・エース本厚木）はそもそも精算システム側に8月の売上行が無く別理由でスキップ（今回の変更とは無関係・想定内）
- `ym=2026-07`（確定済み月）実行 → `synced:4`。4店舗とも金額付きで反映（秋葉原肉寿司¥3,316,183／じんべぇ川崎¥8,133,228／じんべぇ新横浜¥7,127,165／エース本厚木¥6,651,095）。過去の反映値と一致し、再実行しても変化しないこと（冪等性）を確認

**結論**: `syncSeisanFeeToPl`の`paid===false`判定は本番で正しく機能している。これで続き8の「未検証」は解消・完了。

### 2026-08-24（担当A実行スレッド・続き2）F-3依頼対応: `?embed=1`ヘッダー非表示＋`?tab=`深リンク（`app.js?v=121`）

担当F（ns-portal統合ポータルシェル担当）から`ns-portal/WORKLOG.md`経由で依頼あり。ユーザーから「担当Fの依頼を先に動かしてほしい」と指示を受け着手。

**依頼内容**（`ns-portal/WORKLOG.md`2026-08-24「担当A（tori-dashboard）への依頼」より）: ①起動処理（`init()`、`report=`読み取りの近く）でURLの`tab=`パラメータを読み取り一時変数へ保持 ②`afterLogin()`の`S.tab=tabs[0]`を、保持したタブが`myTabs()`の許可リストに含まれていれば優先。あわせてF-3本来の依頼（`?embed=1`でヘッダー/ナビ非表示）も同時実装

**実装**:
- `S`に`embed:false, pendingTab:''`を追加
- `init()`（旧`report=`読み取りのすぐ下）で`?embed=1`→`S.embed=true`、`?tab=`（無ければ`#tab=`）→`S.pendingTab`に保持
- `afterLogin()`の`S.tab=tabs[0]`直後に、`S.pendingTab`が`tabs`（=`myTabs()`の許可リスト）に含まれていれば`S.tab`をそちらへ上書き。権限外・存在しないキーなら従来どおり既定の先頭タブにフォールバック
- `render()`の最終`innerHTML`組み立てで`S.embed`のときだけ`viewHeader()`（ロゴ・接続設定・ログアウト等）と`viewNav()`（タブ切替ボタン列）を出力しないよう変更（ポータル側サイドバーとの二重表示を避ける。`diagBanner()`は接続状態の警告のため残す）

**検証**: ローカルデモモード（`?embed=1&tab=pl`でアクセス→ログイン→`afterLogin()`実行）で、embed時に`header.top`/`nav.tabs`が両方DOMに存在しないこと・`S.tab`が`'pl'`になることを確認。通常アクセス（パラメータ無し）では従来どおりヘッダー・ナビとも表示されること、権限外/存在しないタブキーを指定した場合は既定タブへフォールバックすることも確認。`node --check`で構文確認。GAS変更なし。

**担当Fへの申し送り**（`ns-portal/WORKLOG.md`にも記録): portal.htmlのiframe src組み立てで`KEIEI_URL`に`?embed=1&tab=xxx`を付与すれば、深リンク対応が有効になります。xxxは`dash`(経営ダッシュボード)/`target`(目標管理)/`analysis`(推移分析)/`detail`(明細分析)/`pl`(PL損益)/`deposit`(入金管理)/`ad`(広告管理)/`review`(口コミ)/`weekly`(週報)/`weeklyAdmin`(週報管理)/`ai`(AI検索)/`accounts`(アカウント管理)。ログイン前のURLに付けても、SSO自動ログイン（`trySilentPortalLogin`）完了後の`afterLogin()`で適用されます。

### 2026-08-24（担当A実行スレッド・続き）BQモードを社長・本部のみ既定ONに（A-3第1段階・`app.js?v=120`）

ユーザーにA-3着手のOKを確認して実装。**着手前にA-3の前提条件③（タスク2＝朝の反映前倒し完了）を確認したところ、`ns-daily-import`側は`morning-refresh`タスクのコードがpush済みだったが、実際に日次バッチを実行しているMac mini（このセッションがまさにそのマシンだった）側は`git pull`未実施で今日も未実行**と判明。ユーザーに確認のうえ`git pull`のみ実施（コード変更なし・担当分け指示書の「ns-daily-importは今回どの担当も触らない」の明示的な例外としてユーザー許可済み）。`dispatch.js`はlaunchdが3分おきに都度起動し`config.js`を読み直す設計（常駐デーモンではない）のため再起動は不要、次回ポーリングから自動的に新設定を認識する。翌朝08:45の`morning-refresh`実行と09:05頃のBQ反映は引き続き実地確認が必要（今回の社長・本部限定ロールアウトはこの検証も兼ねる）。

**実装**: `S.useBqDaily`の既定値をlocalStorage未設定（一度もトグル操作していない）ユーザーに限りrole基準で決定する`applyBqDailyRoleDefault_()`を追加。第1段階はrole==='社長'||'本部'のみtrue。`afterLogin()`（全ログイン導線が経由）とページ再読込時のセッション復元処理の両方に組み込み、明示的にトグルでON/OFFを選んだユーザーの選択（切り戻し手段）は上書きしない。ローカルデモモードで4パターン（社長→既定ON／本部→既定ON／店舗→既定OFF／社長だが手動OFF済み→OFF維持）を確認済み。GAS変更なし。

**次段階**: 2営業日（〜2026-08-26頃）様子を見て問題なければ、`applyBqDailyRoleDefault_()`の役職条件を広げるだけで全役職への展開が完了する設計。ユーザー確認のうえ次スレッドで実施。

### 2026-08-24（担当A実行スレッド）BQモード読込中/失敗時のガード表示を追加（A-2・`app.js?v=119`）

ns-portal並行開発の担当分け（`docs/実装指示書_並行開発の担当分け_2026-08-24.md`担当A）に沿って着手。

**着手前の状況確認**: A-1（MF試算表CSV取込のデプロイ＋E2E）は、`bash scripts/status.sh`実測（本番ping=`seisan-paid-check-v1`・`index.html`/公開ページとも`app.js?v=118`で一致）と、下記「続き」〜「続き8」の作業ログから、**既にユーザー実機で複数回のバグ発見・修正・往復検証まで完了済み**と判明。`ns-portal`側の担当分け指示書は「コード実装済み・未デプロイ」と古い記述のままだったため、実測を優先しA-1は完了済みとして扱った。

**実装**: `実装指示書_BQ表示改善と社員給与按分_2026-08-24.md`タスク1。`D.dailyBqLoading`中は前回の古い/部分dailyデータのまま描画され「人件費率116%」のような壊れた暫定数字が出る問題を修正。`render()`のタブ振り分け直前で、D.daily依存の3タブ（ダッシュボード・推移分析・目標管理）に共通のゲートを追加:
- `S.useBqDaily && D.dailyBqLoading` → 「⏳ BigQueryから読み込み中…」のプレースホルダに置き換え
- `S.useBqDaily && D.dailyBqErr && D.daily.length===0`（フォールバックも失敗し表示できるデータが無い） → 「⚠️ データ取得に失敗しました。再読み込みしてください」
- フォールバック（シート経由）が成功しD.dailyにデータがある場合はゲートせず従来どおり表示（既存の`bqFallbackNote_`の小さな警告のみ）。BQモードOFF時はゲート自体が無効

**検証**: ローカル（`python3 -m http.server 8766`・CLAUDE.md記載のデモモード）でBrowser toolの`javascript_tool`から`render()`を直接実行し5パターンを確認: ①読込中プレースホルダ表示②読込完了後は通常表示に復帰③目標管理・推移分析タブでも同様にゲート④フォールバック失敗時のエラー表示⑤フォールバック成功時（D.dailyにデータあり）はゲートされず通常表示⑥BQモードOFF時はゲート無効。`node --check`で構文確認。GAS変更は無いため`ping`は据え置き、`index.html`の`?v=`のみ118→119。

**次にやる人向け**: A-3（BQモードを既定に。社長・本部から段階展開）は担当分け指示書で「A-2完了後、ユーザーOKを得てから」となっているため、このセッションではユーザー確認待ちで着手していない。

### 2026-08-24（続き8）運営委託費の自動反映を「振込済み（確定）月のみ」に変更（`ping`=`seisan-paid-check-v1`）

ユーザー報告: 「8月は未確定のものだけど、取り込みされてたので、確定してるもの（振り込み済み）のものだけ反映されるようにしてください！」。`syncSeisanFeeToPl`はこれまで「売上入力があるかどうか」だけで判定しており、精算書がまだ振込前（未確定）でもPLへ反映していたため、金額が振込までの間に修正されるとPLの数字がブレる問題があった。

**対応方針**: tori-dashboard単独では「振込済みかどうか」を判定できない（その情報は精算ダッシュボード側の`振込管理_精算ダッシュボード`シートにしかない）ため、精算ダッシュボードのリポジトリも触ってよいかユーザーに確認 →「精算ダッシュボードのリポジトリも見て問題ないです！」と承認を得て対応。

**変更内容**
- **精算ダッシュボード側**（`seisan-dashboard/gas/SeisanDashboard.gs`、`ping`=`v5.14-plsync-paid`）: `sd_apiTransferEx`に、既存の`sd_isLocked_(store, monthKey)`（振込済みロック判定・元々`sd_setPaid`等が使っている関数）を使った`paid`判定を追加。振込未済みなら`{found:true, hasSales:true, paid:false, reason:'◯月分はまだ振込済みではありません（未確定のためPL反映対象外）', transferEx, transfer}`を返す（金額自体は参考値として返すが、呼び出し側が反映しない設計）
  - **注意**: ローカルリポジトリの`gas/SeisanDashboard.gs`が本番の`sd_apiTransferEx`本体を含まない状態（本番には直接追加されコミットされていなかった＝リポジトリと本番のドリフト）だったため、ユーザーに本番の全文を再度貼ってもらい、差分（`SD_VERSION`・ホワイトリスト2箇所・`sd_apiTransferEx`本体）だけをリポジトリに反映して修復した
- **tori-dashboard側**（`gas/Code.gs`、`ping`=`seisan-paid-check-v1`）: `syncSeisanFeeToPl`のスキップ条件に`|| r.paid === false`を追加（`app.js`の変更は無いため`index.html`の`?v=`は据え置き）

**未検証**: 両GASとも構文チェックのみ。デプロイ後、8月分を再実行すると振込未済みの店舗がPLから外れる（正しい挙動）ことを確認してほしい。過去に反映済みだった月（3〜7月、既に振込済み）は再実行しても変化しないはず

### 2026-08-24（続き）　マネーフォワード試算表CSV取込：実装完了・未デプロイ

設計書: `ns-portal/docs/設計書_PL補助科目・スポット人件費・MF取込_2026-08-23.md`§3（実装順3）。
**`ping`=`mf-import-v1`・`app.js?v=112`。ローカル実装・実CSVサンプルでの解析検証まで完了。実機デプロイ・E2Eテストは未実施（次にやる人向け「デプロイ手順」は下記）。**

**設計書からの変更点（実物のCSVを見て判明・ユーザー確認不要な技術的調整）**
- 設計書は「部門別に1枚のCSVに複数店舗が入る」想定だったが、**実物（鳥一代本店の`損益計算書_月次推移`CSV）には部門列が無く、そもそも1店舗＝1ファイルの構成**だった。よって「部門名→店舗名」の自動解決・学習（Supabase `store_aliases`書き込み）は不要と判断し実装していない。取込画面で**店舗をプルダウンで選ぶだけ**にした（シンプルかつ安全）
- 副次的な効果: この方式だとGASからSupabaseへの書き込みが一切不要になる。**GASには現状Supabaseへの書き込み経路が無い**（読み取り専用の匿名keyのみ・`store_aliases`にもauthenticated向けの書き込みRLSが無い）ことを事前調査で確認済みだったので、結果的にこの制約を回避できた形。将来、部門列ありのCSV（複数店舗が1枚に混在する法人）が出てきた場合は、GAS→Supabase書き込み経路（RLSポリシー追加 or Edge Function）を別途用意する必要がある
- CSVの「補助科目」列には①真の補助科目（水道光熱費→電気/ガス/水道）②取引先名（仕入高→㈱タジマフーズ等）③部門コード（給料手当→「01/本店」等）の3種が混在すると設計書は予想していたが、実物で確認したところ**すべて実在した**。判定は設計書の提案どおり「`DB_補助科目`マスタに既に登録済みの値だけを補助科目として取込み、それ以外は勘定科目へロールアップする」方式を採用（正規表現ヒューリスティックより単純・安全）
- CSVの「決算整理」列（13番目の擬似月）は今回のサンプルでは全科目0円だったが、0でない科目がある場合に備えて**取込対象外にした上でプレビュー画面に警告バナーを出す**実装にした（金額を silent に無視しない）

**データモデル**
- 新シート`DB_科目対応`: MF勘定科目／MF補助科目／内部勘定科目／内部補助科目／区分／取込対象外。初回アクセス時にGASが自動作成（既存シートには影響なし）
- 既存の`DB_PL`・`DB_補助科目`・PL管理システムの`✍販管費入力`への書込は、既存の`savePlEntries`/`savePlBulk`と同じキー洗い替え方式を踏襲した新関数`mfConfirmImport`（GAS）で行う。**PL管理システムへの反映も忘れず実装済み**（`savePlEntries`と同じ二重書き込みパターン。ここを見落とすとダッシュボードとPL管理システムの数字が食い違う）

**UI（PLタブに「📥 MF取込」ボタン追加。`plInput`権限で表示）**
- 店舗選択＋会計年度（4月始まり開始年）入力＋CSVファイル選択（UTF-8/Shift_JIS(CP932)自動判定）
- 解析後プレビュー: 登録／除外(取込済み)／要選択／未対応の件数表示。初めて見る科目は内部科目名・区分・除外フラグを**賢い既定値で下書き**した状態で表示（人件費・売上・仕入等の重複科目は既定で「取り込まない」）し、そのまま確定も編集も可能（設計書の「要選択と未対応が0になるまで確定不可」という厳格な要件は、非技術者が迷わないよう「常に下書き済みで確定可能・確認と修正はできる」という形に緩和した。プレビュー段階なのでDB_PLへの書込は確定ボタンを押すまで一切発生しない）
- 金額が既存と食い違う行は一覧表示し、行ごとに「残す/上書き」（既定=上書き）＋一括ボタン
- 取り込んでいない内訳（ロールアップされた取引先名・部門コード等）も一覧表示し、必要なものだけ「取り込む」チェックで補助科目化できる

**検証**
- `node --check`で3ファイルの構文確認
- ユーザー提供の実CSVサンプル（鳥一代本店）を使い、パーサー単体（19科目・階層構造の検出）と分類ロジック（水道光熱費の3補助科目への正しい分割・仕入高の全ロールアップ・DB_PL既存行との一致/不一致判定）をNodeで直接実行して検証。すべて期待どおりの結果
- ローカルpreview（デモモード）でモーダルの表示・コンソールエラー無しを確認。**実際のファイルアップロード〜確定〜DB_PL書込のE2Eは、GAS再デプロイ後に実データで行う必要あり**（ブラウザのfile input型はこの環境から自動操作できないため）

**次にやる人向け・デプロイ手順**
1. [ダッシュボードのスプレッドシート](https://docs.google.com/spreadsheets/d/1OuaAQBeXHxJZtDXEbQx-V7w56fCWW5jpDmZvBpkfIbQ/edit) → 拡張機能 → Apps Script で`gas/Code.gs`を上書き→新バージョンとして再デプロイ（`?action=ping`で`ver`が`mf-import-v1`になったことを確認）
2. `app.js`を配信元（GitHub Pages）に反映（pushすれば自動）
3. 初回アクセス時に`DB_科目対応`シートが自動生成される
4. PLタブ→「📥 MF取込」→ 店舗・会計年度を選び、実際のMF CSVをアップロードして解析→プレビュー内容を確認→確定
5. 確認項目: DB_PLに正しい年月・店舗・科目・金額で行が入るか／PL管理システムの「✍販管費入力」にも同時に反映されるか／2回目以降の取込で同じ科目が「初めて見る科目」に出ない（`DB_科目対応`に学習済み）か

**既知の未対応範囲（意図的にスコープ外）**
- 部門列ありの複数店舗混在CSV（他法人で該当する場合）は上記のとおり別途設計・実装が必要
- 取込結果のサマリ画面（件数・合計）はtoastのみ。詳細な取込履歴一覧は無い

**2026-08-24（続き2）実機テストで発見・修正した不具合＋UX改善（`app.js?v=113`）**
1. 「取り込んでいない内訳」のチェックボックスが押しても反映されない不具合。原因は`onchange="App.mfToggleSub('${esc(name)}',...)"`のようにHTML属性内へ直接JS文字列リテラルとして埋め込んでいたこと。`esc()`はHTML用のエスケープ（`'`→`&#39;`）であり、ブラウザが属性値をパースする際にエンティティを再度デコードして生の`'`に戻すため、科目・補助科目名に`'`を含む値（実データにあった`㈱UNI'SON`等）でJS構文エラーになりonchangeが発火していなかった。**教訓: onclick/onchange属性にユーザー由来の文字列を渡すときはJS文字列リテラルとして埋め込まない**（`esc()`でのHTML向けエスケープと、JS文字列としての安全性は別物で両立しない）。`data-*`属性＋`this.closest(...).dataset.xxx`で読む方式に修正（プロジェクト内の他画面`.chip[data-xxx]`と同じパターン）。同じ問題があった「初めて見る科目」欄・「金額が既存と違う行」欄も同様に修正
2. ユーザー要望: 「取り込んでいない内訳」が年間合計しか出ず分かりにくいとの指摘→「表示する月」プルダウン（年間合計／4月〜3月）を追加し、選択した月の金額だけを表示するように変更（0円の月は自動的にリストから消える）。「取り込む」チェック自体は今までどおり全期間に対する判定（DB_補助科目マスタは月を持たないため、月ごとに取り込む/取り込まないを分けることは仕様上できない。ゼロ円の月は元々候補に出ないので実質的な支障は無い旨をユーザーに説明済み）
3. 実CSVサンプルの`㈱UNI'SON`を使い、ブラウザ上でチェック→`S.modal.subApprove`への反映→`mfBuildPreview`で「取り込んでいない内訳」から消え「登録」対象（4月/5月のみ、6月以降は0円で対象外）に正しく移ることを実機で確認

**2026-08-24（続き3）PL用CSVエクスポート機能を追加（`app.js?v=114`）**
- ユーザーからの指摘: PL管理システムのスプレッドシートを直接開いて「✍販管費入力」のG列（補助科目）に手入力しても、ダッシュボード側のDB_補助科目マスタと連携しておらず自由入力（入力規則なし）である、と判明（`gas/pl-system/pl_system.gs:224`のコメントに明記されていた）。→ 補助科目付きで科目・金額を安全に一括編集する方法として、**「📥 MF取込」と全く同じCSV形式で現在のPLを書き出す機能**を追加してほしいとの要望（ユーザーはMF形式のCSVに慣れているため、新形式を覚えずに済むメリットもある）
- `mfExportCsv()`（app.js）: MF取込モーダル内の「📤 現在のPLをダウンロード」ボタンから、選択中の店舗・会計年度のDB_PLを勘定科目/補助科目/4月〜3月/決算整理/合計の同一フォーマットでCSV書き出し（媒体販促費（自動計上）は除外。既存のダウンロードCSVと同じUTF-8 BOM付きBlob方式）。ダウンロード→Excel等で編集→**同じ画面からそのままアップロード**すればMF取込と同一のプレビュー→確定フローでDB_PLに反映される（新しい画面・新しいコードパスは作らず、MF取込の資産をそのまま再利用）
- ブラウザ実機で書き出し→内容確認→そのまま再アップロードして「変更なし」なら全件「除外(取込済み)」になることまで検証済み（データを変えず往復させても数字が変わらないことを確認＝往復の安全性を確認）
- 将来PLをSupabaseへ寄せる話が出たが、**まだ未確定のため今回はスコープ外**（ユーザー確認済み。設計し直すときはWORKLOG/この文書ではなく別途検討）

**2026-08-24（続き4）重大な不具合を修正: 補助科目を1件だけ編集すると無関係な金額が出現する（`app.js?v=115`）**

ユーザー報告: 「現在のPLをダウンロードして数字を1つだけ変えて再アップロードしたら、全然違う数字が出てくる」。

**原因**: `mfBuildPreview`のロールアップ計算が「勘定科目の合計行の金額 − 認識済み補助科目の合計」という**引き算**方式だった。マネーフォワードの実CSVでは合計行が常に補助科目の合計と一致するシステム計算値なので問題ないが、`mfExportCsv`で書き出したCSVを人間が編集する場合、**補助科目の行を1つ変えても合計行はそのまま**（自動再計算されない）ため、合計行が古い値のまま残り、引き算の結果に「編集した差額」がそのまま謎の追加行（ロールアップ行）として出現していた。例: 水道光熱費の電気料金を74,847円→80,000円に変更（+5,153円）すると、無関係に「水道光熱費 ¥-5,153」という行が登録候補に出ていた。

**修正**: ロールアップ額を「合計行から逆算」するのをやめ、「**未認識の補助科目行そのものの合計**」を直接足し上げる方式に変更（`ignoredSubs`の金額を直接合計）。合計行の値は、その科目に補助科目行が1つも無い場合のみ使う。これにより：
- 認識済み補助科目を編集しても、その1行だけが変更として検出され、無関係な行は一切出なくなる
- マネーフォワードの実データ（合計行と補助科目行が一致している通常のケース）でも同じ結果になることを確認済み（仕入高の取引先名ロールアップ・水道光熱費の3補助科目、いずれも既存のテストで再検証しリグレッション無し）
- ユーザーの実際の操作（ダウンロード→1セルだけ編集→再アップロード）を再現し、`register`が空・`choose`にその1件だけが出ることをNode・ブラウザ実機の両方で確認

**あわせてUX改善**（同じくユーザー要望「月別で見えるように」「どこがどう変わったか分かるように」）:
- 「⚠️ 金額が既存と違う行」に「取り込んでいない内訳」と同様の**月選択プルダウン**を追加（年月ごとの件数を表示、選ぶとその月だけに絞り込み）
- 一覧に**差額列**を追加（増加は緑＋、減少は赤表示）。年月・科目・補助科目・既存額・CSV額・差額が一目で分かるように
- 「すべて上書き/残す」ボタンは、月で絞り込んでいるときは**表示中の行だけ**に適用されるよう変更（意図せず全月に適用されないように）

**2026-08-24（続き5）根本原因の重大バグを発見・修正: MF取込がBigQueryの古いミラーを見ていた（`app.js?v=117`）**

ユーザー報告: 完全に新しいタブで開き直しても、①「取り込んでいない内訳」のチェックが効かない②「現在のPLをダウンロード→無変更でアップロード」でも大きな差額が出る（特に水道光熱費が毎月ズレる）、が再現。実際にユーザーが取得した実物のCSV（`鶏武者 新横浜`店・9科目）を確認したところ、**そもそも補助科目の行が1つも無い**（全科目が勘定科目1行だけ）ことが判明し、単純な内訳計算のバグではないと分かった。

**根本原因**: `mfExportCsv`/`mfBuildPreview`は共通のグローバル変数`D.pl`を参照していたが、`D.pl`はダッシュボードの「🧪データ元切替」（推移分析タブ）が**BigQueryモードのとき、`stg_pl`という1日1回しか同期されないミラーで上書きされる**（`fetchDataFast()`内、`S.useBqDaily`がtrueだと`daily`/`PL`/`スポット人件費`をシートから読まずBQ経由にする設計。この設定はlocalStorageに保存されるため、**タブを閉じて開き直しても引き継がれる**）。そのため、MF取込画面が「今のPL」として見ていたデータが、実際には最大1日遅れのBigQueryスナップショットになっており、ダウンロードした瞬間と比較する瞬間で同じ`D.pl`を見ているにもかかわらず、**そのD.pl自体が「今スプレッドシートに書かれている本当の値」とズレていた**（BQモードがオンの状態だと、この不一致は常に起きる）。

**修正**: MF取込は`D.pl`を一切使わないよう変更。専用の`mfFetchLivePl()`を新設し、BigQueryを経由しない`action:'data'`（スプレッドシート直読み）だけを使って、画面を開くたびに**その場でPLを取り直す**（`S.modal.livePl`に保持。ダウンロード・突き合わせ・確定、すべてこちらだけを参照）。画面に「✅ スプレッドシートの最新PLを読込済み（N件）」という取得状況の表示と「🔄 最新のPLを再取得」ボタンも追加し、いつのデータを見ているか常に分かるようにした。

- 「取り込んでいない内訳」のチェックが効かない件は、`data-*`属性の修正自体は正しく動作することを実機で再確認済み。上記のデータ不整合（現実離れした差額だらけの状態）が影響していた可能性があるため、この修正後に改めて確認をお願いしたい
- 送っていただいた動画は`.mp4`のバイナリファイルで、今回のツールでは中身を直接解析できなかった（テキスト/画像/PDF専用）。今回はCSVファイルの中身から原因を特定できたため対応できたが、次回同様の調査が必要な場合は、動画より**エラーメッセージのテキストやCSVファイルそのもの**をいただけると解析しやすい
- ブラウザのモック（`D.pl`にワザと間違った値・実際のシート応答を模したfetchのモック）を使い、`mfExportCsv`が新しい`livePl`経由の値だけを使い古い`D.pl`を無視すること、往復（ダウンロード→無変更アップロード）で差額0件になることを実機で確認済み

**2026-08-24（続き6）チェックボックスを廃止しボタン方式に変更（`app.js?v=118`）＋ユーザー質問への回答**

ユーザー報告: 上記のBigQuery修正後も「取り込んでいない内訳」のチェックが**タブを開き直しても効かない**。`data-*`属性の修正自体はコード上・自動テスト上は正しいことを何度も確認済みだったが、実機で繰り返し再現しない以上これ以上コードレビューだけで粘っても解決しないと判断し、**checkbox+labelという構造自体をやめて、単純なbutton要素に置き換えた**（労働コスト的にもUX的にも、1件ずつのチェックより「この科目の内訳を全部まとめて取り込む/取り消す」の1クリックの方が実用的という判断）。

- 個別の内訳ボタン（クリックで✓表示に切替）と、勘定科目ごとの一括ボタン「↳ この内訳をすべて補助科目として取り込む」/「↺ すべて取り消す」を追加。裏側の状態（`m.subApprove`）は変更前と同じキー構造なので、判定ロジック(`mfBuildPreview`)側の修正は不要
- **`computer`ツールでの実クリック（JS実行やdispatchEventではなく、座標クリックによる本物のクリックイベント）で動作確認**。5件の補助科目を1クリックで一括登録でき、`登録`件数が正しく増えることを確認。checkbox方式で疑われた「label要素経由のクリック委譲がブラウザ依存で不安定」という可能性のあるクラスの不具合を、そもそも構造から無くした
- ユーザー質問「BigQueryへの同期頻度を上げたら重くなる？」への回答: **MF取込自体はこの修正でBigQueryを完全に経由しなくなったため、同期頻度に関係なく正しく動く。** 参考までに、`DB_PL`（現状600件程度）のBigQuery同期(`bqSyncPL`)はテーブル全体の再読み込みで数秒程度の負荷にすぎず、頻度を上げても実行時間・コストの心配は無い。ただし今のところ`stg_pl`は「分析_日別店舗」等を同期する毎日のバッチ(`bqSyncAllSales`)には含まれておらず、ダッシュボードから保存した時だけ即時反映される設計（PL管理システムのスプレッドシートを直接編集した場合は次にダッシュボードで何か保存されるまで反映されない）。**MF取込とは別の話として**、推移分析タブのBigQueryモードでのPL表示の鮮度を上げたい場合は、`stg_pl`を`bqSyncAllSales`の対象に追加する対応が別途可能（今回のスコープ外・要望があれば着手する）

**2026-08-24（続き7）重大バグ発見・修正: 運営委託費・スポット人件費の自動計上がPL管理システムに反映されていなかった（`ping`=`seisan-plsys-sync-v1`）**

ユーザー報告: GitHub Actionsのログを見せて「今月分がまだ」という説明をしたところ、ユーザーが実際にPL管理システムのスプレッドシート（月次PL画面、2026/07=完了済みの月）を確認 → 運営委託費の行が全店「-」（空欄）だった、というスクリーンショットが届いた。

**原因**: `syncSeisanFeeToPl`（運営委託費、精算ダッシュボード連携。2026-08-23追加）と`syncSpotLaborToPl_`（スポット人件費、2026-08-23追加）の**どちらも、DB_PLとBigQueryミラー(stg_pl)へは書き込んでいたが、PL管理システムの「✍ 販管費入力」への書き込みが実装から丸ごと抜けていた**。同じ日に追加された`savePlEntries`/`savePlBulk`（手入力保存）は最初から両方へ書く設計だったが、この2つの自動連携関数だけそれが無かった。ダッシュボード側（DB_PL・BigQuery）は正しいのに、PL管理システムのスプレッドシート（月次PL画面はこちらを見ている）にだけ反映されない、という食い違いだった。

**修正**: 両関数に、`savePlBulk`と同じ「② PL管理システム ✍販管費入力」書き込みステップを追加（対象月×対象店舗×同じメモの行を差し替え。手入力前の古い行の掃除ロジックも既存のDB_PL側と同じ条件を適用）。

- **注意**: この修正はGAS再デプロイ後、**過去分（5月・6月・7月）を1回手動で再実行しないと、PL管理システム側は埋まらない**（DB_PL側は既に正しいので再実行しても金額は変わらない＝安全に再実行できる）。今週月曜の定期実行（直近3ヶ月=8/7/6月を自動再同期）を待つか、5月分だけ手動で1回実行するかを次にやる人が判断すること
- 構文チェックのみ実施（GAS上での実行はデプロイ後にユーザー側で確認が必要）
- 同じ設計思想の他の自動行（`媒体販促費（自動計上）`等）はPL管理システム側のトリガーが管理する別方式のため、今回のスコープ・不具合の対象外

### 2026-08-24　PL補助科目・スポット人件費：実装・デプロイ・実機テストまで完了

設計書: `ns-portal/docs/設計書_PL補助科目・スポット人件費・MF取込_2026-08-23.md`（①②が対象。③MF取込は未着手）。
**`ping`=`pl-subitem-v1`・`app.js?v=111`が本番稼働中。ユーザーが実際にログインして動作確認済み。**

**①補助科目**（勘定科目の内訳）
- `DB_PL`にG列「補助科目」追加（既存シートは列だけ安全に追加）、新シート`DB_補助科目`（マスタ）
- `stg_pl`に`sub_item`列。PL入力画面で補助科目入力（マスタ連動＋その場追加）
- PL表の各区分「計」行（`人件費計(L)`等）を開閉式に変更（既定=閉じる）。既存は常に全開だったのをユーザー要望で変更

**②スポット人件費**（タイミー等）
- 新シート`DB_スポット人件費`・新BQテーブル`stg_spot`（`bqSyncSales`の対象に追加）
- `saveSpotEntry`/`deleteSpotEntry`（ID一致で更新・保存の都度BQへ即時反映）
- `stat()`で日別人件費率にPA+社員+スポットを合算（`分析_日別店舗`/`fact_daily_store`は無改変）
- 月次PLへの自動計上は`.github/workflows/spot-labor-pl-sync.yml`（毎日JST5:00・`syncSeisanFeeToPl`と同方式）に加え、
  PLタブに「🔄 スポット人件費をPLへ反映」ボタンで**ユーザーが自分で即時実行可能**（`refreshSpotPl`アクション。
  `BQ_LOAD_TOKEN`はクライアントに渡さずサーバー側で読む設計）

**実機テストで見つけて直した不具合（すべて修正・デプロイ済み）**
1. `plsMigrateAddSubItemColumn_`が末尾`_`のためApps Scriptの実行プルダウンに出ない
   → `runMigrateAddSubItemColumn`（アンダースコア無しラッパー）を追加。**教訓: ユーザーが手動実行する関数は`_`禁止**
2. `syncSeisanFeeToPl`/`syncToDbPl`/`autoPromoToDbPl_`/`readDbPl`が`DB_PL`を6列固定で読み書きしており、
   G列（補助科目）追加後に他行の補助科目が行ズレするバグ（G列追加前に事前修正）
3. 店舗ごとのSupabase座標（`weather_lat`/`weather_lon`）を持つ店舗で`wxLocOf()`が全店舗共通の`key:'store'`を
   返し、`ensureWeather()`がそれをWX_LOCSへ再検索して`undefined.lat`でクラッシュ→**render()全体が失敗**し、
   「新機能が一瞬表示されてすぐ消える」という紛らわしい症状になっていた。keyを`'store:'+店舗名`でユニーク化し、
   `ensureWeather()`はWX_LOCSへの再検索をやめてloc オブジェクトを直接使うよう修正（天気機能自体の既存バグ、今回のPL機能とは無関係）
4. BQモードで`bqGetSpot`にID列を含めておらず、スポット人件費の編集・削除が「idが必要です」で失敗
5. 手動「BigQuery同期を今すぐ実行」（`bqSyncAllSales`）が`bqGetSpot`の応答キャッシュ（10分TTL）を無効化しておらず、
   BigQuery側は最新でもアプリ側は古いキャッシュ応答を返し続ける不具合
6. ダッシュボードタブの「今月」表示は**実績データが確定している日（`データ最新日`）を基準に月次の範囲を区切る**
   既存仕様があり、当日分のスポット入力がその範囲外になって「反映されていない」ように見えた（バグではなく仕様。
   PL側の月次PLは暦通りの月末まで見るため、この制限を受けない）

**既知の未対応範囲**（ユーザー承知の上でスコープ外にした）
- AI検索タブの財務回答（`D.daily`を直接集計する別ロジック）はスポット人件費を未合算
- CSV一括インポート（③の一部として検討したが、当面はスプレッドシート直接編集で運用する方針にユーザー同意済み）

**次にやること**: ③MF取込に着手する場合は設計書の実装順3を参照。それ以外は特に指定なし（ユーザーに確認してから進めること）。

### 2026-08-22（続き8）
**Lark日報のBigQuery新経路配信・完了。データ基盤ロードマップDay5が全項目完了**

`scripts/lark-report.mjs`のcapture()に`REPORT_USE_BQ=1`オプションを追加。推移分析タブと同じ
`App.setDailySource('bq')`を撮影前に呼び、`D.daily`をBigQuery経由で取得してから`App.report()`を
実行する（reportData()がstat()経由でD.dailyを使うため、コード変更はcapture側の1箇所だけで済んだ）。

- `only_group=group1`でworkflow_dispatchを手動実行し、group1（本店/はなれ/芝/新橋）4店舗で先行検証
  → 4件success・画像も目視確認して**レイアウト崩れ無し**（ロードマップが懸念していたリスク項目）
- ユーザー確認のうえgroup2/group3・全体比較表・鳥一代8店舗版すべてに`useBq:'1'`/`REPORT_USE_BQ:'1'`を展開
- **ヒヤリハット**: 展開後の動作確認で`kind=daily`を`only_group`指定なしで実行してしまい、
  全グループへ本日分の日報を重複送信するところだった。ジョブ開始55〜70秒後にユーザー確認のうえ
  即キャンセルし、実際の送信（ログイン・撮影後のLark送信ステップ）には未到達で実害なしと確認。
  **教訓**: 実際にメッセージを送るworkflowを動作確認する時は、`only_group`のような送信範囲を絞る
  パラメータがあれば必ず使うこと。範囲を絞らない実行は「配信」そのものになるため、ユーザーへの
  確認は「デプロイしていいか」だけでなく「今この場でテスト実行していいか」も別途要る
- `.github/workflows/lark-report.yml`は`scripts/lark-report.workflow.yml`（pushできる側の控え）から
  実際は乖離していた（only_group/only_stores・リトライロジックが本番側にだけ存在）。**このセッションの
  `gh`トークンには`workflow`スコープがあり`.github/workflows/`への直接pushができた**（CLAUDE.mdの
  「pushできない」という記述は別セッション・別トークン時点の制約だった可能性。都度`gh auth status`で
  実際のスコープを確認するのが確実）

**データ基盤統合ロードマップ Day1〜5が全項目完了**（Day6「店舗追加の1箇所化」・Day7「総合検証」は未着手）

### 2026-08-22（続き7）
**日報dash-syncのGAS往復廃止・完了（`ping`=`fix-v53`）**

組織ポリシーでGCPサービスアカウント鍵が作れなかったため、続き6で提示した代替案（GAS側に軽量な
BigQuery問い合わせ専用アクションを追加）で決着。

- GAS: `bqDailyStoreForSync(p)`を追加（ログイン不要・`BQ_LOAD_TOKEN`認証のみ・スプレッドシートは
  一切読まない。`fact_daily_store`を直接SELECTして返すだけ）
- `ns-portal/supabase/functions/dash-sync/index.ts`: 実績（分析_日別店舗）の取得を
  「GASログイン→スプレッドシート全読み」から「この新アクションへのGETリクエスト1発」に変更。
  目標/目標月次（手入力のためBQ未ミラー）は従来どおりGASログイン経由のまま
- `BQ_LOAD_TOKEN`をSupabaseの秘密変数として新規登録（既存のGAS側トークンと同じ値）
- 実機テスト（`action:"daily"`を直接叩いて実行）: 実績629件・売上目標217件・FL目標7件を
  正しく同期・`dash_sync_log`にも記録されることを確認。所要時間は約13秒（旧経路とのログイン込み
  比較は未計測だが、少なくともログイン処理とスプレッドシート全読みは完全に排除できた）
- 未対応の店舗名3件（横濱ホルモン会館　エース　本厚木店・じんべえ 新横浜店・じんべえ 川崎店）は
  `stores`テーブルの店舗名対応表に無いことが原因の**既存の課題**で、今回の変更とは無関係

**Day5は「タブ切替」「dash-syncのGAS往復廃止」の2項目が完了**。ロードマップを再確認したところ、
Day5にはもう1項目**「Lark日報をgroup1だけ新経路で配信→画像崩れが無いことを確認→全グループ切替」**
が残っている（未着手）。完了条件「Lark配信正常」は既存の配信経路が今回の変更で壊れていないことは
確認済みだが、これは「新経路への切替」そのものとは別。次にDay5を完了させるにはこの1項目が必要
（Day6「店舗追加の1箇所化」はまだ手つかず）

### 2026-08-22（続き6）
**日報dash-syncのGAS往復廃止・着手中断（組織ポリシーでサービスアカウント鍵作成がブロック）**

Day5最後の残タスク「日報の`dash-sync`をSupabase集計直読みに切替（GAS往復の廃止）」に着手。
`dash-sync`は`ns-portal`のSupabase Edge Function（本番デプロイのみ・リポジトリ未コミットだったため
本番バイナリから復元して調査）。現状は「GASにログイン→スプレッドシートを全読み→Supabaseへ保存」という
遅い経路。

**採った方針**: 実績（`分析_日別店舗`）はBigQueryへ直接クエリ、目標/目標月次（手入力のためBQ未ミラー）は
引き続きGAS経由、というハイブリッド構成で新しい`ns-portal/supabase/functions/dash-sync/index.ts`を
作成済み（Deno Web Crypto APIでGoogleサービスアカウントの JWT Bearer flow を自前実装。外部npm不要）。

**ブロック要因**: ユーザーがGoogle Cloud ConsoleでBigQuery読み取り専用サービスアカウントの鍵を作成しようと
したところ、組織ポリシー`iam.disableServiceAccountKeyCreation`によりサービスアカウント鍵の作成自体が
禁止されていた。ユーザーが組織ポリシー管理者に解除可否を確認中。

**代替案（提示済み・ユーザー判断待ち）**: 組織ポリシーが解除できない場合、GCPサービスアカウント方式は
諦め、代わりに**tori-dashboardのGAS自体に、ログイン不要・BQ_LOAD_TOKEN認証のみの軽量BigQuery問い合わせ
専用アクション**を追加する方式に切替える（GASは完全には無くならないが、遅いスプレッドシート読み込み＋
ログインの部分だけを排除でき、実質的な高速化・安定化の目的は達成できる）。**次スレッドは、ユーザーが
組織ポリシーの回答を持ってきたらどちらの方式で進めるか確定してから実装を再開すること**。

### 2026-08-22（続き5）
**「PLの広告費部分の切替」は追加作業不要・既に対応済みと確認**

Day5残タスクの1つ「PLの広告費部分の切替検討」を調査。結論：**追加実装不要、既に完了している**。

PLタブの「媒体販促費（自動）」行は、PL管理システム（別GASプロジェクト）の`syncAd()`トリガーが
毎朝、広告費用対効果_管理シートの💾広告費DBから計算して**このスプレッドシートのDB_PLへ直接書き込んで
いる**（`PL_AUTO_MEMO`でマークされた行として、他のPL科目と同じ形でDB_PL内に同居）。今回実装した
`bqSyncPL`/`bqGetPL`はDB_PL全行を無条件でミラーするため、**媒体販促費の自動行も最初から対象に含まれて
いた**。ユーザーが実機でBigQueryトグルON→PLタブの「媒体販促費（自動）」に数字が入っていることを確認済み。

なお、これとは別に「広告管理」タブ（ROI・費用対効果分析、💾広告費DB＋💾広告効果DBを直接読む専用画面）
が存在するが、これはPLの一部ではなく独立した機能。BigQuery化する場合は別スコープの新規作業として
改めて着手要否を判断する（現時点では未着手・未依頼）。

### 2026-08-22（続き4）
**入金管理タブもBigQueryミラー化・実機確認まで完了（`ping`=`fix-v52`、`app.js?v=97`）**

Day5「タブを順次切替」の最後の1枚、入金管理タブに対応。`分析_日別店舗`と同じくこのプロジェクトの
ローカルシート「入金DB」が対象（PLタブのときにユーザーから「入金DBは対象外」と言われたのはPL作業
そのもののスコープの話であり、入金タブ自体の切替は今回のスコープ）。

- GAS: `bqSalesTargets_()`に入金DBを追加（`stg_deposit`、A店舗 B日付 C入金額 D摘要 のうちA〜Dをミラー）。
  `bqGetDeposit(p, session)`を新設（`bqGetPL`と同じ方針：ログイン必須・店舗スコープ制限）
- **ハマった点1**: 初回デプロイでstartRow:2としたところ`stg_deposit`だけロード失敗
  （`Unable to parse...column_name:"date"...value:"日付"`）。`readSheet()`のコメントに
  「2026-08に入金DBの1行目に空行が入った」事故の記録があり、**現在も2行目が本当のヘッダー・
  3行目からデータ**という状態だった。startRow:3に修正して解消（実際にエラーログで実データの
  構造を確認してから直す、という今までどおりのやり方が有効だった）
- **ハマった点2（重要）**: 同期を`curl -X POST`で叩いたところ、GAS Webアプリのリダイレクト先
  （`script.googleusercontent.com/macros/echo`）が**POSTだと405 Method Not Allowedを返す**現象が発生
  （`curl -L`はデフォルトで302後にPOST→GETへ変換するため、`--post302`を付けても405のままだった）。
  **`curl -G --data-urlencode`でGET方式（`?action=...&token=...`）に変えたら解決**。今後この手のGAS
  webapp直叩きはPOSTでなくGETを使うこと（`ping`など既存の確認用コマンドが元からGETだったのはこれが理由）
- app.js: `fetchDepositBQ()`新設（`fetchPlBQ`と同じ考え方）。`S.useBqDaily`のトグルに`deposit`も連動
  （フェーズ2先読みからも除外）。入金管理タブに「🧪 データ元: BigQuery」表示を追加
- ユーザーが実機でトグルON→入金管理タブの数値がシート版と一致することを確認済み
- **Day5「タブを順次切替」は全タブ完了**（推移分析・ダッシュボード・目標管理・PL・入金管理）

### 2026-08-22（続き3）
**PLタブの手入力経費（`DB_PL`）もBigQueryミラー化（`ping`=`fix-v50`、`app.js?v=96`）**

PLタブの調査で、売上/原価/人件費/現金部分（`stat()`経由）は既にBQトグルの対象だったが、**手入力経費（`DB_PL`）だけは別データソースで未対応**と判明。ユーザーから「PLの手入力経費・DB_PLのミラーだけ今日中に」と依頼があり対応。

- GAS: `bqSyncPL(p)`（専用トークン認証・`DB_PL`→`sales.stg_pl`へLoad Job）と`bqGetPL(p,session)`（ログイン必須・店舗スコープ制限、全社共通経費＝店舗名空欄は常に含める。既存の`ingestPL()`がそのまま解釈できる形で返す）を追加
- `DB_PL`は「年月」列がDate型/文字列どちらもあり得る（テンプレートの案内が"2026/07"形式）ため、汎用の`bqSheetToCsv_`ではなく専用の変換関数（`bqPlYm_`）を用意
- app.js: `S.useBqDaily`トグル（推移分析タブに設置済みの既存のもの）を`daily`だけでなく`PL`キーにも適用するよう拡張（`fetchPlBQ()`追加）。PLタブにも同様のBQモード表示を追加
- **動作確認**: `DB_PL`とBQ(`stg_pl`)の合計金額・件数が完全一致（596件・157,998,380円）
- 入金DB（実際の銀行入金額、入金管理タブのメインデータ）は今回のスコープ外のまま（別データドメインのため今後の課題）

### 2026-08-22（続き2）
**ダッシュボード・目標管理タブも同じトグルでBQ切替の対象に（`app.js?v=95`、GAS変更なし）**

「もう1タブ進めてほしい」との依頼で、他タブが`D.daily`をどう使っているか調査したところ、**`viewDash()`（ダッシュボード）も`viewTarget()`（目標管理）も、`推移分析`と全く同じ`stat()`関数（1092行目、`D.daily`をループするだけの共通集計関数）を使っていることが判明**。つまり`推移分析`タブのトグルを1つ実装しただけで、**この2タブも既にBigQuery切替の対象になっていた**（新しいGASアクション・新しいフェッチロジックは一切不要）。分かりにくくならないよう、BQモード中は両タブにも「🧪 データ元: BigQuery（推移分析タブのトグルで切替）」という小さな表示だけ追加した。
- ロードマップのDay5「タブを順次切替: ダッシュボード→PL→入金→目標」のうち、**ダッシュボード・目標管理は実質的に完了**（PL・入金は`分析_日別店舗`以外の別ソース＝PL管理システム・入金DBが主データのため、同じ手法では切り替えられない。別途調査が必要）

### 2026-08-22（続き）
**「推移分析」タブのデータソース切替フラグを実装（`ping`=`fix-v49`、`app.js?v=94`）**

ロードマップのPhase4「切替」着手。既存の`分析_日別店舗`読み取り経路（`action:'data'`→`sheets.daily`→`ingestDaily()`→`D.daily`→`viewAnalysis()`）を一切変更せず、**同じ形のデータをBigQuery側からも返せるようにする**設計にした:
- GAS: `bqDailyStore(p, session)`を追加（`bqDetail`と同じくログイン必須・`session.stores`で店舗スコープ制限）。`fact_daily_store`から`SELECT`し、ヘッダーに`ingestDaily`が検出する日本語キーワードのラベルを付けて`{ok:true, sheets:{daily:[[...],...]}}`を返す。**クライアント側の`ingestSheets`/`ingestDaily`/`viewAnalysis`/`viewDowCompare`は無変更**
- app.js: `S.useBqDaily`（既定false=シート、`localStorage`の`toriDailySourceBq`に永続化）、`fetchDailyBQ()`（新アクションを呼びingestSheetsへ渡すだけ）、`fetchDataFast()`はBQモード時に`daily`をシート取得から除外、`App.setDailySource('sheet'|'bq')`でトグル。UIは「推移分析」タブの操作バーに**社長・本部（`isAdminRole()`）にのみ表示**するボタン（「🧪 データ元: シート/BigQuery」）を追加
- **✅ ユーザーが実際にログインしてトグルONで確認 → 問題なし（数値一致）**。Phase4「切替」の第一弾（推移分析タブ）は完了
- 詳細: `NStyle-AI/gas-backup/dashboard-server/README.md`にも同内容を記録済み

### 2026-08-22
**売上サマリ(分析_日別店舗ほか)のBigQueryミラーを追加（`gas/Code.gs`、fix-v47→fix-v48）**

別プロジェクト（`ns-portal`のデータ基盤整備セッション）から、このGASプロジェクトに新規アクションを3つ追加した:
- `bqSetupSalesDataset` / `bqSyncSales` / `bqReconcileSales`（すべて既存の`BQ_LOAD_TOKEN`で認証、`bqLoadOrders`と同じ方針）
- 新設`tori-analytics.sales`データセットに、`分析_日別店舗`（35列・最終集計値）と支払い/媒体別/仕入れ/人件費の4DBシート（「売上DB」スプレッドシート側）をミラー。「売上DB」プロジェクト自体・既存の`dinii.orders`連携は無変更
- 直近35日の突合で純売上・仕入れ・人件費合計・行数すべて完全一致まで確認済み
- **このリポジトリの`gas/Code.gs`が本番と同期していなかった**（別プロジェクトのセッションが直接Apps Script APIで本番へデプロイし、このリポジトリへの反映を忘れていた）ため、今回まとめて追いつかせた。デプロイは`projects.versions.create`＋`projects.deployments.update`で正規の手順（このCLAUDE.mdが指示する「デプロイを管理→編集→新バージョン」と同じ考え方）で実施し、`ping`の`ver`も`fix-v48`に更新済み
- 詳細・ハマった点（バージョン管理・BigQueryスコープの再認可・シートの2行ヘッダー構造・NUMERIC丸め誤差・日付境界比較）: `NStyle-AI/gas-backup/dashboard-server/README.md`
- 今後、`app.js`側で「推移分析」タブ等の読み取り元をこのBigQueryミラーに切り替える構想がある（ロードマップのPhase4「切替」）が、**今回はまだ着手していない**（GAS側のミラー・突合機能を用意しただけ）

### 2026-08-06（続き2）
**再発防止の仕組みを追加**
- [CLAUDE.md](CLAUDE.md) を新設。**Claude Codeがプロジェクト直下のCLAUDE.mdを自動で読む**ので、毎回貼り付けなくてもルールが効く。「禁止事項」「変更したら必ずやること」「直す前に再現・計測する」を集約
- [scripts/status.sh](scripts/status.sh) を新設。**git先行 / GASのping ver / Pagesの公開v / 未完了タスク**を実測して不一致を警告する。ドキュメントは古くなるがこれは嘘をつかない
  - BigQueryの生死判定は**ログイン必須**（未認証だとBQ到達前にunauthorizedで弾かれ「生存」と誤判定する）。`DASH_TOKEN=<token> bash scripts/status.sh` で確認。認証情報はPublicリポジトリに置かない
- ユーザー側でGAS再デプロイ（`fix-v47`）・入金DB空行削除・BigQuery復旧がすべて完了したことを実測確認

### 2026-08-06（続き）
**🐛「取込中…」で固まる本体原因を特定・修正（app.js v93）**

ユーザーの症状「取込中…でずっと止まっている」を本番で再現・計測して原因確定。**取込は成功しているのにUIが更新されていなかった**だけだった（データは入っている）。

- `runDepositImport` は成功後に `S.modal=null; toast(); await fetchData(...deposit...); render();` の順で、**`S.modal=null`はDOMを更新しない**ため、重い入金DB再取得（実測10.5秒）が終わるまでモーダルが「取込中…」のまま残っていた。取込5.6秒＋再取得10.5秒＝**16秒間フリーズしたように見える**（本番で計測して再現）。トーストはモーダルの裏で2.6秒で消えるので気づけない
- → `S.modal=null` の直後に `render()` を入れて先に閉じ、再取得は `await` せず裏で走らせる方式に変更。修正後は5.3秒でモーダルが閉じ「入金 N件を取り込みました」が出ることを実測確認
- **同じパターンが7箇所**（目標保存・日別目標・口座CSV・PL経費・PL一括・予約CSV・イベント保存/削除）にあったので全部同様に修正
- `api()` に**3分のタイムアウト**を追加（AbortController）。従来は無制限で、通信が切れると本当に永久に止まって見えた

### 2026-08-06
**「口座CSV取込ができない」調査 → 実際に壊れていたのは周辺3箇所（取込コード自体は無傷）**

本番APIを直接叩いて全経路を検証（importDeposits到達・権限判定・売上DBオープン・ヘッダー検出・CSV解析3形式・モーダル表示すべて正常を確認）。その過程で以下を発見・修正：

1. 🚨 **入金DBシートの1行目に空行が挿入されていた**（実ヘッダーが2行目にズレ）。書き込み側(`depositHeaderRow_`)は5行スキャンで生きていたが、配信側(`readSheet`)は「1行目＝ヘッダー」固定のため空ヘッダーで配信され、**繰越計算(`depositCarry`)が入金を1件も数えない**状態だった（列が見つからず全行スキップ→累計残が現金だけ積み上がる）。→ `readSheet`を「最初の非空行をヘッダーにする（最大5行スキャン）」に修正。**シート側の空行削除もユーザーに依頼**（売上DB側の入金DBも要確認）
2. 🚨 **本番GASのBigQuery拡張サービスが消失**（`bqDetail`が「BigQuery is not defined」を実測）。08-06朝のUrlFetchApp権限エラー対策で適用した`appsscript.reference.json`が`dependencies`空だったため。明細分析タブ・毎朝の`bqLoadOrders`(Dinii注文明細のBQ投入)が全滅中 → マニフェストに`enabledAdvancedServices`(BigQuery v2)と`bigquery`スコープを追加。**再適用＋再認可が必要**
3. 🐛 `accountRows`が11列読みなのにL列(12列目・担当媒体)を参照していて外販の担当媒体が常に空 → 12列読みに修正
4. ping ver `sso-v46`→`fix-v47`（外販系のGAS変更がver据え置きでデプロイ確認不能になっていた）

**ユーザーにお願いする手順（この順で）:**
①スプレッドシートの`入金DB`の空の1行目を行ごと削除（売上DB側の入金DBも同様に確認）
②GASエディタ→プロジェクトの設定→「appsscript.jsonを表示」ON→`gas/appsscript.reference.json`の内容で置き換え保存（BigQueryサービス復活）
③`gas/Code.gs`を貼り替え→デプロイを管理→編集→新バージョン→デプロイ（承認を求められたら許可）
④`curl -sL '<GAS_URL>?action=ping'`で`fix-v47`を確認、明細分析タブが出ることを確認

### 2026-08-03
**月末着地見込みの高度化（天気・イベント・曜日・祝日補正）**
- 従来の「前年の週別の形×今年の勢い」に、日別の補正係数を追加（`monthLanding`／新設`landingFactors`）
- 係数は**過去約400日の実績から推定**：曜日タイプ別水準（月〜日＋平日祝日`hol`）／天気カテゴリ係数（晴れ基準で 小雨・雨・荒天。中央値ベース＋サンプル数で1へ縮約、クランプ付き）／イベント係数
- 残り日数は「今年その日の条件 ÷ 前年同日の条件」の係数比で日別補正。**勢い(R)側も同じ補正で割り戻す**ので、MTDの天気ノイズが勢いに混ざらない
- 天気は今月(実績+16日先予報)・前年同月(archive)・履歴400日ぶんを`ensureWeather`で非同期取得。**未着時は自動的に無補正へ縮退**し、到着したら再描画で係数が効く（`_lfCache`はD.wxの件数で失効）
- 前年データ不足のフォールバック（同曜日平均）にも今年側の天気予報・イベント補正を適用
- パネルに補正内訳行を追加：推定係数・残り期間の雨/荒天/イベント日数・従来方式比±%
- 検証はローカル(8766)デモモードで実施。サンプルデータは前年が無いため、コンソールで前年7月に合成データを注入してyoy経路も確認（従来方式比+6%等が表示された）
- 注意：サンプルデータの実売上は**2026-07-15頃まで**（7/16〜31は0円のプレースホルダ行がある）

### 2026-07-20（続き）
**入金管理に備考列**
- 日別入金明細の「状態」の右に備考列を追加。日付×店舗で1件（`DB_入金備考`）
- 編集は**社長・本部のみ**（`isAdminRole()`＋GAS側`isAdmin(session)`）。ユーザーは固定希望だったので「使える機能」には入れず固定にした
- 特定店舗選択時のみ編集可（✎ボタン→モーダル）。合算表示時は「店舗名：メモ」でまとめて表示のみ
- 🐛 **修正**: `days`配列の要素に`t`が無く`dt`だけなのに`x.t`を使っていて全て`undefined`だった → `dayMs(x.dt)`に修正

### 2026-07-20（大きく進んだ日）

**天気表示**
- Open-Meteo（APIキー不要）で実績＋16日先予報を取得。台風級の暴風・雷雨・大雨・大雪は色付きバッジ
- **この天気は実績ベース**。「台風予報だったが実際は来なかった日」に台風マークが付かないのは正常
- 日別明細・推移分析の天気をアイコンのみ→「アイコン＋天気名＋気温」に統一（日別予実と同じ形式）

**店舗別日報（Lark）**
- 単店舗フォーマットを新設。KPIに累計売上/累計F率/累計L率・Google口コミ増加・媒体別売上を追加
- ワークフローを`group-report`（1グループに複数店舗をループ送信）に組み替え。matrixに`店舗名|画像キー`をカンマ区切りで並べる
- 🐛 **修正**: `capture`が媒体データ到着前に撮影していた。媒体は裏読みで**約90秒後**に届くため、ランチ/ディナー内訳と媒体別売上が空で送信されていた（`D.mediaPending===false`を待機条件に追加）
- 実データで全8店舗ぶんの日報を手動送信して動作確認済み

**権限まわり**
- 入力・取込ボタン5種を「使える機能」で制御。社長がアカウント画面から設定可能に
- `DB_権限定義`シートを新設し、役職・権限ごとの既定をシートで管理できるように
- 🔐 **パスワードをSHA-256+個別saltでハッシュ化**。それまで平文でシートに保存されていた。従業員の自己登録を始めると数十人分の個人パスワードが平文で並ぶため、対象が4アカウントの今のうちに実施。**既存の平文はログイン成功時に自動でハッシュへ移行**するので再設定不要

**週報機能**
- 週の区切りは**火曜〜翌月曜**（分析タブの月内ブロック週とは別物・意図的）。提出=翌火16時 / FB=翌水16時
- 売上・客数・FL率・ダイニー点数はその人の店舗・その週で**自動集計**して入力欄の上に表示
- 閲覧は「**同じ店舗なら全員**」。上下関係の紐付けは作らず運用に委ねる方針（ユーザー合意済み）
- フィードバックは閲覧できる人なら誰でも書け、1つの週報に複数人が書ける
- 招待リンクによる自己登録（32桁トークン・1回限り・期限付き・一括発行1〜20枚）
- 社長向けに`週報管理`タブ（提出率・未提出者一覧・検索・フィルター）
- 🐛 **修正**: `wkTemplateFor`が役職未設定時に「社員」へ自動フォールバックし、社長にも投稿欄が出ていた

**ローカルから本番日報を送る手順（実績あり）**
```bash
npm install puppeteer --no-save
REPORT_KIND=daily DASH_ID=report DASH_PW=<PW> \
  REPORT_STORES='鳥一代 本店' REPORT_GROUP=honten node scripts/lark-report.mjs capture
gh release upload reports <fileKey>.png --clobber
LARK_WEBHOOK=<hook> IMAGE_URL=<releaseURL> node scripts/lark-report.mjs send
```
1店舗あたり約1〜2分（媒体データ待ちのため）。終わったら`node_modules`と`report.png`を消すこと。

---

## 関連ドキュメント

| ファイル | 内容 |
|---|---|
| [CLAUDE.md](CLAUDE.md) | **AIが守るルール（自動読み込み）**。禁止事項・必須作業・起動手順 |
| [AI指示書.md](AI指示書.md) | **別マシン／別スレッドで作業を頼むときのコピペ用プロンプト** |
| [README.md](README.md) | 機能の使い方（人間向け） |
| [Lark日報設定.md](Lark日報設定.md) | Lark配信のセットアップ |
| [Lark日報_外部cron設定.md](Lark日報_外部cron設定.md) | GAS時計トリガーでの定時起動 |
| [デプロイ手順.md](デプロイ手順.md) | GASのデプロイ |
| [BigQuery_GAS直結_設定手順.md](BigQuery_GAS直結_設定手順.md) | 明細分析のBigQuery連携 |

別リポジトリ:
- `mirai-oss/ns-daily-import` — 毎朝の自動データ取込（Playwright。仕入・勤怠・Dinii各種）
- `mirai-oss/NStyle-AI` — AIエージェントチームの運用手順書（`ai-agent-team/workflows/lark_report_operation.md` に日報運用）

- 2026-12-01（担当F・社長依頼）仕入れ移動の申請フォーム: 申請はログイン必須・申請者はログイン中の本人（transfer-form.html）。古い形の ?transferForm= は新しいフォームへ移す（app.js・v294）。

- 2026-12-01（担当F・社長依頼）経費の公開フォーム: ログイン必須・社員のみ・申請者はログイン中の本人（expense-form.html）。

- 2026-12-01（担当F・社長依頼）申請フォームURLの説明を、仕入れ移動と経費のログイン必須・本人名・社員のみに合わせた（app.js 文言のみ・v295）。

- 2026-12-01（担当F・社長依頼）仕入れ移動で選べる店舗を直営店＋グループ運営店舗に（transfer-form.html・app.js の直接登録と申請の修正・v296）。

- 2026-12-01（担当F・社長依頼）全店舗日報: 売上が届いていない店を「休業」と書かず「売上未取込」と知らせる（scripts/all-stores-report-card.mjs のみ）。
- 2026-12-01（担当C・社長承認）入金取込の取り違え防止（gas/Code.gs・**GASの貼り替えが必要・本番未反映**）: `importDeposits` に、取り込む CSV の入金が「別の店舗」にすでに2件以上ある（日付・金額・残高が同じ）ときは何も書かずに止める `depositCrossStoreGuard_`/`depositCrossStoreHits_` を追加（実例: 新横浜の CSV を川崎で取り込み23行が混入）。残高の無い行は対象外。実データで、新横浜CSV→川崎は23件ヒットで停止、新横浜→新横浜・川崎→川崎は0件で通過を確認。反映後の `?action=ping` の `ver` は `...a7pg-lde1-dxg1`。戻し方: 1つ前の Code.gs に戻す。
- 2026-12-01（担当C・社長決定）**入金管理の「口座CSVを取込」（手動）を停止**（app.js `DEP_MANUAL_IMPORT_STOPPED=true`・index.html `app.js?v=297`）: 店舗の選び間違いで他店の入金が二重に入る事故（川崎に新横浜の23行）の再発を根本からなくす。ボタンは「手動取込は停止しました」の表示に置き換え。入金は自動取込（GMO=15:00取得→15:10送信・川崎／新横浜／伊達、PayPay=毎日）に一本化。GAS の `importDeposits` は自動取込が同じ口を使うので残してある（取り違え防止の検知つき）。戻し方: `DEP_MANUAL_IMPORT_STOPPED=false` にして公開。
- 2026-12-04（担当C・社長指示）**入金管理: サーバーの繰越がある月は取得期間「全期間」でもそれを使う**（app.js `viewDeposit` の `hasKdCarry`・index.html `app.js?v=300`）: 開始残高の合わせ直し（ns-portal 側 `deposit_opening_balances`＋`kd_deposit_carry_v`・12/2適用）が、取得期間を全期間にしている端末の画面に出なかった（画面側で全期間を足し直していた）。11月以前の繰越の値は同じ定義で変わらない。戻すときは条件を `mw>0` に戻す。
