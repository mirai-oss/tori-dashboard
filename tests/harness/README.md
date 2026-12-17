# 経営ダッシュボード 読み直しの試験ページ（TK-192・本番につながない）
1. `node tests/harness/build.mjs`（`out/` に、直す前=origin/main の app.js と、今の app.js を並べた試験ページを作る）
2. tori-dashboard の直下で `python3 -m http.server 8765` → ブラウザで `http://127.0.0.1:8765/tests/harness/run.html` を開いて「実行」（約6分）
3. 表（数字が空だった時間・描き直し回数・合計の一致・別の利用者・店の切り替え）が出る。通信は `stub.js` が全部受けて作り物の数字（仮の店名・仮の金額）だけを返し、本番へは出ない（許可していない宛先は BLOCKED と数える）。
