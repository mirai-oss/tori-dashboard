// 使い方: node tests/harness/build.mjs  → tests/harness/out/ に h.html・app_before.js(main)・app_after.js(今のファイル) を作る
import fs from 'fs'; import { execSync } from 'child_process';
const root = new URL('../../', import.meta.url).pathname, out = root + 'tests/harness/out/'; fs.mkdirSync(out, { recursive: true });
let html = fs.readFileSync(root + 'index.html', 'utf8');
html = html.replace(/<script src="https:[^"]*"><\/script>\s*/g, '');            // 外部の部品は全部外す（通信しない）
html = html.replace(/<link[^>]*href="https:[^"]*"[^>]*>\s*/g, '');
html = html.replace(/<script src="app\.js[^"]*"><\/script>/, '<script>document.write(\'<script src="app_\'+(new URLSearchParams(location.search).get("app")||"after")+\'.js"><\\/script>\');</script><script>try{window.__D=D;window.__S=S;window.__App=App;}catch(e){}</script>');
html = html.replace('<script src="sample-data.js', '<script src="stub.js"></script>\n<script src="sample-data.js');
html = html.replace(/src="(sample-data\.js|shared\/prev-year-date\.js|delivery-analysis\.js)/g, 'src="../../../$1');
fs.writeFileSync(out + 'h.html', html);
fs.copyFileSync(root + 'tests/harness/stub.js', out + 'stub.js');
fs.writeFileSync(out + 'app_before.js', execSync('git -C ' + root + ' show origin/main:app.js', { maxBuffer: 1e8 }));
fs.copyFileSync(root + 'app.js', out + 'app_after.js');
console.log('built', out);
