#!/usr/bin/env node
/**
 * 全店舗 日報（Slack 自動配信・TK-255）— 日次＋月次累計の文章を作って投稿（2026-11-11／2026-11-30 画像から文章に変更）
 *
 *   データ: Edge Function daily-report-card の action=all_stores（RPC all_stores_report_vm＝店舗別日報と同じ daily_report_card_vm を全対象店舗分）
 *   投稿  : 親＝日次の文章（見出し・配信状況・合計・注目・店舗別）、スレッド返信＝月次累計の文章（notify-slack・thread_ts）。画像は作らない。
 *   数字  : 全店舗専用の別計算は作らない（合計・累計は店舗別の金額の合算のみ）。直営店は店舗別日報の VM と再照合し、1件でも不一致・検算NGなら送らず exit 2。
 *   重複  : dedupe_key=all_stores_report:<日付>:parent / :monthly。同日の再実行は duplicate（親の ts を使ってスレッドも重複しない）。
 *
 * 使い方: node scripts/all-stores-report-card.mjs --date 2026-11-10 --channel report.all-stores [--test] [--no-send] [--out ./out] [--data-file data.json]
 * 環境変数: NOTIFY_SLACK_SECRET / DAILY_REPORT_API / NOTIFY_SLACK_URL / REPORT_DEDUPE_SUFFIX（再送時のみ）
 */
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => {
  if (v.startsWith('--')) a.push([v.slice(2), (arr[i + 1] && !arr[i + 1].startsWith('--')) ? arr[i + 1] : true]);
  return a;
}, []));
const API = process.env.DAILY_REPORT_API || 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/daily-report-card';
const SLACK_API = process.env.NOTIFY_SLACK_URL || 'https://uuvsxzhpxtghojoubjcc.supabase.co/functions/v1/notify-slack';
const SECRET = process.env.NOTIFY_SLACK_SECRET || '';
const OUT = args.out || '.';
const SUFFIX = process.env.REPORT_DEDUPE_SUFFIX || '';
const log = (...a) => console.log('[all-stores-report]', ...a);

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const ymd = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? { y: +m[1], m: +m[2], d: +m[3] } : null; };
const md = (s) => { const t = ymd(s); return t ? `${t.m}/${t.d}` : ''; };
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));   // Slack の文章で記号として扱われる文字
const pct = (v, d = 1) => (num(v) === null ? '—' : (num(v) * 100).toFixed(d) + '%');
const yenS = (n) => (num(n) === null ? '—' : '¥' + Math.round(num(n)).toLocaleString('ja-JP'));
const cnt = (n) => (num(n) === null ? '—' : Math.round(num(n)).toLocaleString('ja-JP'));

// データの読み取りは、一時的な失敗（時間切れなど）に備えて最大 2 回までやり直す（2026-11-30）。ここは読み取りだけで、Slack への送信はやり直さない。
const RETRY_WAIT_MS = Number(process.env.REPORT_RETRY_WAIT_MS || 20000);
async function api(body) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-notify-secret': SECRET }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(`daily-report-card ${body.action} 失敗: HTTP ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
      return j;
    } catch (e) {
      if (attempt >= 3) throw e;
      log(`データ取得に失敗（${attempt}/3）。${RETRY_WAIT_MS / 1000}秒後にやり直します: ${e.message}`);
      await new Promise((res) => setTimeout(res, RETRY_WAIT_MS));
    }
  }
}

// 2026-12-01: 対象日の売上が未取込かどうか。休業の登録は仕組みに無いため、売上0だけでは「休業」と書かない。
// 行が無い、または売上0なのに勤務（人件費）や仕入れがある日は、営業していて売上が届いていない（レジ締め忘れ・取り込み失敗）
const salesMissing = (v) => !v.has_data || (!(num(v.sales_today) > 0) && (num(v.labor_today) > 0 || num(v.cogs_today) > 0));

// ---------- 行モデル（計算は作らない。VM のキーを選ぶ・null 化ルールは店舗別日報(normalize)と同じ） ----------
const GRADE = {
  excellent: { label: '優秀', cls: 'g-ex' }, normal: { label: '普通', cls: 'g-no' },
  warn: { label: '要改善', cls: 'g-wa' }, danger: { label: '危険水準', cls: 'g-da' },
};
const ratingOf = (vm) => (vm.ratings && vm.ratings.fl) || {};
const gradeOf = (vm) => GRADE[ratingOf(vm).grade] || null;   // 基準未設定(unset)・保留(hold)は非表示

function dailyRow(s) {
  const v = s.vm, S = num(v.sales_today);
  const open = !!v.has_data && S > 0;
  const B = v.breakdown, show = !!(B && B.status === 'ok' && num(B.total) !== null);
  let lr = num(v.labor_ratio_today), fr = num(v.food_cost_ratio_today), fl = num(v.fl_ratio_today);
  if (S > 0 && !(num(v.labor_today) > 0)) lr = null;
  if (S > 0 && !(num(v.cogs_today) > 0)) fr = null;
  if (fr === null || lr === null) fl = null;
  return {
    name: s.store_name, consigned: s.consigned, open,
    noData: !v.has_data && !(num(v.mtd_sales) > 0),   // 月内に一度も売上データが無い店は「休業」と区別する
    missing: salesMissing(v),
    sales: open ? S : null,
    lunch: open && show ? (B.has_lunch ? num(B.lunch) : null) : null, dinner: open && show ? num(B.dinner) : null,
    budget: open ? num(v.budget_ratio_today) : null,
    yoy: open && v.ly_found && num(v.ly_sales) > 0 ? num(v.yoy_same_week_ratio) : null,
    guests: open ? num(v.guests_today) : null, avg: open ? num(v.avg_spend_today) : null,
    labor: open ? lr : null, food: open ? fr : null, fl: open ? fl : null,
    review: open ? num(v.google_review_day_increase) : null,
    grade: gradeOf(v), rating: ratingOf(v), targetLabor: num(v.target_labor_rate),
  };
}
function monthlyRow(s) {
  const v = s.vm, m = s.mtd, S = num(v.mtd_sales);
  const open = S > 0;
  const missingDay = salesMissing(v);   // 対象日の売上が未取込（累計はその日の分が足りない）
  let lr = num(v.mtd_labor_ratio), fr = num(v.mtd_food_cost_ratio), fl = num(v.mtd_fl_ratio);
  if (S > 0 && !(lr > 0)) lr = null;
  if (S > 0 && !(fr > 0)) fr = null;
  if (fr === null || lr === null) fl = null;
  const lyOk = num(m.ly_days) > 0 && num(m.ly_sales) > 0;
  const lunch = num(m.lunch), dinner = num(m.dinner);
  return {
    name: s.store_name, consigned: s.consigned, open, noData: !(S > 0), missingDay,
    sales: open ? S : null,
    lunch: open && num(m.bd_bad_days) === 0 ? (lunch > 0 ? lunch : null) : null, dinner: open && num(m.bd_bad_days) === 0 ? dinner : null,
    budget: open ? num(v.mtd_budget_ratio) : null,
    yoy: open && lyOk ? num(m.sales_on_ly_days) / num(m.ly_sales) : null,
    guests: open ? num(v.mtd_guests) : null, avg: open && num(v.mtd_guests) > 0 ? S / num(v.mtd_guests) : null,
    labor: open ? lr : null, food: open ? fr : null, fl: open ? fl : null,
    review: open ? num(v.google_review_month_increase) : null,
    grade: gradeOf(v), rating: ratingOf(v), targetLabor: num(v.target_labor_rate),
    // 合計用（金額の合算のみ）
    _fls: num(v.fl_sales_mtd), _laborAmt: lr !== null && num(v.fl_sales_mtd) !== null ? lr * num(v.fl_sales_mtd) : null, _cost: num(v.cost_mtd),
    _budget: num(v.mtd_budget), _lyS: lyOk ? num(m.sales_on_ly_days) : 0, _lyD: lyOk ? num(m.ly_sales) : 0,
  };
}
// 合計行（月次のみ）。比率の平均は使わない: FL = (Σ原価＋Σ人件費) ÷ ΣFL用売上（原価・人件費が計測されている店だけ）
function totalRow(rows) {
  const open = rows.filter((r) => r.open);
  const sum = (f) => open.reduce((a, r) => a + (num(f(r)) || 0), 0);
  const meas = open.filter((r) => r.labor !== null && r.food !== null && num(r._fls) > 0);
  const fls = meas.reduce((a, r) => a + r._fls, 0);
  const lab = meas.reduce((a, r) => a + r._laborAmt, 0), cost = meas.reduce((a, r) => a + r._cost, 0);
  const withBud = open.filter((r) => num(r._budget) > 0);
  const budS = withBud.reduce((a, r) => a + r.sales, 0), budD = withBud.reduce((a, r) => a + r._budget, 0);
  const lyS = sum((r) => r._lyS), lyD = sum((r) => r._lyD);
  const guests = sum((r) => r.guests), sales = sum((r) => r.sales);
  return {
    name: `合計（${rows.length}店舗）`, sales, lunch: sum((r) => r.lunch), dinner: sum((r) => r.dinner),
    budget: budD > 0 ? budS / budD : null, yoy: lyD > 0 ? lyS / lyD : null, guests, avg: guests > 0 ? sales / guests : null,
    labor: fls > 0 ? lab / fls : null, food: fls > 0 ? cost / fls : null, fl: fls > 0 ? (lab + cost) / fls : null,
    review: sum((r) => r.review), _total: true,
  };
}

// ---------- アラート（基準は店舗別の目標・FL評価設定から。該当店舗がある帯だけ表示） ----------
function alerts(rows, kind) {
  const out = [];
  const open = rows.filter((r) => r.open);
  // ①人件費率 超過: 店舗別の目標(目標管理)を超えた店のうち超過幅が最大の1店
  const lab = open.filter((r) => r.labor !== null && r.targetLabor !== null && r.labor > r.targetLabor)
    .sort((a, b) => (b.labor - b.targetLabor) - (a.labor - a.targetLabor))[0];
  if (lab) out.push({ lv: 'bad', t: '人件費率 超過', sub: `（目標≦${(lab.targetLabor * 100).toFixed(1)}%）`, store: lab.name, val: pct(lab.labor), diff: `（+${((lab.labor - lab.targetLabor) * 100).toFixed(1)}pt）` });
  // ②FL比率 悪化: FL評価設定の基準（普通の上限）を超え、最も外れた1店。基準未設定・評価保留の店は対象外
  const th = (r) => (r.rating && r.rating.thresholds) || null;
  const settled = open.filter((r) => r.fl !== null && th(r) && !['unset', 'hold'].includes(r.rating.grade));
  const worst = settled.filter((r) => r.fl * 100 > th(r).normal_max).sort((a, b) => (b.fl * 100 - th(b).normal_max) - (a.fl * 100 - th(a).normal_max))[0];
  if (worst) out.push({ lv: 'bad', t: 'FL比率 悪化', sub: `（基準≦${th(worst).normal_max}%）`, store: worst.name, val: pct(worst.fl), diff: `（+${(worst.fl * 100 - th(worst).normal_max).toFixed(1)}pt）` });
  // ③売上 目標達成: 予算比100%以上のうち最も高い1店（110%固定にしない）
  const sale = open.filter((r) => r.budget !== null && r.budget >= 1).sort((a, b) => b.budget - a.budget)[0];
  if (sale) out.push({ lv: 'good', t: '売上 目標達成', sub: '（予算比≧100%）', store: sale.name, val: pct(sale.budget), diff: '' });
  // ④FL比率 良好: FL評価設定の「優秀」基準以下で、最も余裕のある1店
  const best = settled.filter((r) => r.fl * 100 <= th(r).excellent_max).sort((a, b) => (th(b).excellent_max - b.fl * 100) - (th(a).excellent_max - a.fl * 100))[0];
  if (best) out.push({ lv: 'good', t: 'FL比率 良好', sub: `（基準≦${th(best).excellent_max}%）`, store: best.name, val: pct(best.fl), diff: '' });
  return out;
}

// ---------- 検算（不一致があれば送らない） ----------
async function selfCheck(data, date) {
  const issues = [];
  const st = data.stores || [];
  // 店舗数は固定しない（2026-11-29: 店舗の追加で配信が止まらないように）。代わりに、空・重複・直営数の食い違いを不一致として扱う
  if (!st.length) issues.push('店舗が0件');
  if (new Set(st.map((x) => x.store_id)).size !== st.length) issues.push('店舗が重複している');
  const directN = st.filter((x) => !x.consigned).length;
  if (!directN || directN !== num(data.direct_total)) issues.push(`直営の店舗数が合わない(${directN}/${data.direct_total})`);
  if (!args['data-file'] && SECRET) {
    // 直営8店: 店舗別日報と同じ経路（action=vm）で取り直し、表示に使う主要キーが完全一致すること
    const KEYS = ['sales_today', 'guests_today', 'budget_ratio_today', 'labor_ratio_today', 'food_cost_ratio_today', 'fl_ratio_today', 'mtd_sales', 'mtd_guests', 'mtd_budget_ratio', 'mtd_labor_ratio', 'mtd_food_cost_ratio', 'mtd_fl_ratio', 'cost_today', 'cost_mtd', 'google_review_day_increase', 'google_review_month_increase'];
    for (const s of st.filter((x) => !x.consigned)) {
      const j = await api({ action: 'vm', store_id: s.store_id, date });
      for (const k of KEYS) if (String(num(j.vm[k])) !== String(num(s.vm[k]))) issues.push(`${s.store_name} ${k} が店舗別日報と不一致`);
      if ((j.vm.ratings?.fl?.grade) !== (s.vm.ratings?.fl?.grade)) issues.push(`${s.store_name} FL評価が不一致`);
    }
  }
  for (const s of st.filter((x) => !x.consigned)) {
    const m = s.mtd;
    if (Math.abs(num(m.media_total_vm) - num(m.media_total_db)) > 1) issues.push(`${s.store_name} 営業区分別売上の月間合計が媒体別売上と不一致`);
    if (num(m.bd_bad_days) === 0 && Math.abs(num(m.lunch) + num(m.dinner) - num(s.vm.mtd_sales)) > Math.max(1, num(s.vm.mtd_sales) * 0.001)) issues.push(`${s.store_name} ランチ+ディナー累計 ≠ 累計売上`);
    if (num(s.vm.sales_today) > 0 && s.vm.breakdown?.status === 'ok' && Math.abs(num(s.vm.breakdown.lunch) + num(s.vm.breakdown.dinner) - num(s.vm.sales_today)) > Math.max(1, num(s.vm.sales_today) * 0.001)) issues.push(`${s.store_name} ランチ+ディナー ≠ 当日売上`);
  }
  return issues;
}

// ---------- 文章（値が無い項目は書かない） ----------
const MARK = { 'g-ex': '🟢', 'g-no': '🔵', 'g-wa': '🟡', 'g-da': '🔴' };   // 優秀=緑・普通=青・要改善=黄・危険水準=赤
const join = (list) => list.filter(Boolean).join('・');
const signed = (n) => (n >= 0 ? '+' : '') + n + '件';
function valueLines(r) {
  const cmp = join([r.budget !== null && `予算比 ${pct(r.budget)}`, r.yoy !== null && `前年比 ${pct(r.yoy)}`]);
  const out = [`　売上 *${yenS(r.sales)}* ${cmp ? `（${cmp}）` : ''}`.trimEnd(), `　客数 ${cnt(r.guests)}人・客単価 ${yenS(r.avg)}`];
  if (r.lunch > 0) out.push(`　昼 ${yenS(r.lunch)}／夜 ${yenS(r.dinner)}`);
  const c = join([r.labor !== null && `人件費 ${pct(r.labor)}`, r.food !== null && `原価 ${pct(r.food)}`, r.fl !== null && `FL ${pct(r.fl)}`, r.review !== null && `口コミ ${signed(r.review)}`]);
  if (c) out.push('　' + c);
  return out;
}
function storeText(r, i) {
  if (!r.open) return `${i + 1}. *${esc(r.name)}*　${r.missing ? '⏳ 売上未取込' : r.noData ? '売上データなし' : '売上なし（休業または未取込）'}`;
  return [`${i + 1}. *${esc(r.name)}*${r.grade ? `　${MARK[r.grade.cls]}${r.grade.label}` : ''}${r.missingDay ? '　⏳ 当日分は未取込' : ''}`, ...valueLines(r)].join('\n');
}
function totalText(rows, kind) {
  const t = totalRow(rows);
  if (kind === 'daily') { t.budget = null; t.yoy = null; t.lunch = null; t.labor = null; t.food = null; t.fl = null; }   // 日次の合計は金額・客数・口コミだけ
  return [`*全体合計（${rows.length}店舗）*`, ...valueLines(t)].join('\n');
}
function alertText(list) {
  if (!list.length) return '該当する店舗はありません';
  return list.map((a) => `${a.lv === 'bad' ? '⚠️' : '✅'} ${a.t}：${esc(a.store)} ${a.val}${a.diff}`).join('\n');
}
// 1つの欄は 3,000 文字までなので、段落の区切りで分ける。expand=true は「もっと見る」で畳まれないようにする指定
function toBlocks(parts) {
  const chunks = [];
  for (const p of parts) {
    const last = chunks.length - 1;
    if (last >= 0 && chunks[last].length + p.length + 2 <= 2900) chunks[last] += '\n\n' + p; else chunks.push(p);
  }
  return chunks.map((t) => ({ type: 'section', expand: true, text: { type: 'mrkdwn', text: t } }));
}
// 2026-12-01: 売上が未取込の店があるときは、見出しの下で知らせる（合計に含まれていないことが分かるように）
function missingText(rows, kind) {
  const list = rows.filter((r) => (kind === 'daily' ? r.missing : r.missingDay));
  if (!list.length) return null;
  return `⏳ *売上未取込 ${list.length}店舗*（${list.map((r) => esc(r.name)).join('・')}）\n${kind === 'daily' ? '下の合計に含まれていません' : '当日分が累計に含まれていません'}。レジ締めと取り込みを確認してください。`;
}
function reportParts(kind, rows, head) {
  return [head, missingText(rows, kind), totalText(rows, kind), `*注目*\n${alertText(alerts(rows, kind))}`, '*店舗別*', ...rows.map(storeText)].filter(Boolean);
}

async function slackSend(body) {
  const r = await fetch(SLACK_API, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-notify-secret': SECRET }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error('Slack送信失敗: HTTP ' + r.status + ' ' + JSON.stringify(j).slice(0, 300));
  return j;
}

(async () => {
  const date = String(args.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date YYYY-MM-DD が必要です');
  let data;
  if (args['data-file']) data = JSON.parse(fs.readFileSync(args['data-file'], 'utf8'));
  else { if (!SECRET) throw new Error('NOTIFY_SLACK_SECRET が未設定です'); data = (await api({ action: 'all_stores', date })).data; }
  const stores = data.stores || [];
  const issues = await selfCheck(data, date);
  if (issues.length) { console.error('[all-stores-report] 検算NG（配信しません）:\n - ' + issues.join('\n - ')); process.exit(2); }
  log(`検算OK: ${stores.length}店 / ${args['data-file'] ? '（--data-file のため店舗別日報との再照合は省略）' : '直営8店の店舗別日報との再照合 一致・不一致0'}`);
  const dRows = stores.map(dailyRow), mRows = stores.map(monthlyRow);
  const directTotal = num(data.direct_total);
  const direct = stores.filter((s) => !s.consigned).map((s) => s.store_name);
  const delivered = new Set(data.delivered_direct || []);
  const okN = direct.filter((n) => delivered.has(n)).length;
  const missing = direct.filter((n) => !delivered.has(n));
  const mark = args.test ? '【テスト】' : '';
  // 再送のとき（REPORT_RESEND_NOTE=1）だけ、親投稿の最初に付ける一文（2026-12-12 社長指示）
  const resend = process.env.REPORT_RESEND_NOTE === '1';
  const resendNote = '【再送】\n数字にズレがあったため更新して再送しております。';
  const d = ymd(date), wk = '日月火水木金土'[new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay()];
  const head = `${resend ? '【再送】' : ''}${mark}${md(date)} 全店舗 日報`;
  const status = okN >= directTotal ? `✅ 直営${okN}/${directTotal}店舗 配信成功` : `⚠ 直営${okN}/${directTotal}店舗 配信成功（未配信: ${missing.join('・')}）`;
  const monthHead = `${mark}全店舗 月次累計（${md(data.month_from)}〜${md(date)}）`;
  const dailyParts = reportParts('daily', dRows, `${resend ? resendNote + '\n\n' : ''}📊 *${mark}${md(date)}（${wk}） 全店舗 日報*\n${esc(status)}`);
  const monthlyParts = reportParts('monthly', mRows, `📅 *${monthHead}*`);
  fs.mkdirSync(OUT, { recursive: true });
  for (const [kind, parts] of [['daily', dailyParts], ['monthly', monthlyParts]]) {
    const f = path.join(OUT, `all-stores-${kind}-${date}.txt`);
    fs.writeFileSync(f, parts.join('\n\n'));
    log('本文:', f, parts.join('\n\n').length, '文字');
  }
  if (args['no-send']) { console.log(JSON.stringify({ ok: true, sent: false })); return; }

  const channel = args.channel || process.env.SLACK_CHANNEL_KEY;
  if (!channel) throw new Error('--channel が必要です');
  const parent = await slackSend({
    action: 'send', channel_key: channel, source: 'tori-dashboard', event: 'report_all_stores_daily',
    text: `${head}\n${status}`,
    blocks: toBlocks(dailyParts),
    dedupe_key: `all_stores_report:${date}:parent${mark ? ':test' : ''}${SUFFIX}`, username: '経営日報', icon_emoji: ':bar_chart:',
    ref: { table: 'all_stores_report', id: `daily:${date}` },
  });
  log(`✓ 親投稿 ${parent.status} / ts=${parent.ts}`);
  if (!parent.ts) throw new Error('親投稿の投稿ID(ts)が取得できません');
  const th = await slackSend({
    action: 'send', channel_key: channel, source: 'tori-dashboard', event: 'report_all_stores_monthly', thread_ts: parent.ts,
    text: monthHead,
    blocks: toBlocks(monthlyParts),
    dedupe_key: `all_stores_report:${date}:monthly${mark ? ':test' : ''}${SUFFIX}`, username: '経営日報', icon_emoji: ':bar_chart:',
    ref: { table: 'all_stores_report', id: `monthly:${date}` },
  });
  log(`✓ スレッド返信 ${th.status} / ts=${th.ts}`);
  console.log(JSON.stringify({ ok: true, date, direct_ok: okN, direct_total: directTotal, parent: { status: parent.status, ts: parent.ts }, thread: { status: th.status, ts: th.ts } }));
})().catch((e) => { console.error('[all-stores-report] 失敗:', e.message || e); process.exit(1); });
