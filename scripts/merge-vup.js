'use strict';

/**
 * 从 LAPLACE 的 vup.json 拉取真实主播数据，增量合并进 roster.json。
 * 数据源：https://vup-json.xn--7dvy22i.com/vup-full.json（每小时更新）
 *
 * 规则：
 * - 只合入 type=vtuber 的条目；group/unknown 等跳过。
 * - 已有 UID 更新资料；新 UID 追加；不删除旧条目。
 * - 新数据里粉丝/舰长/投稿为 0 时保留旧值，避免把有效数据覆盖成 0。
 * - 行数据没有变化时不写文件，避免每小时产生无意义提交。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'roster.json');
const VUP_URL = 'https://vup-json.xn--7dvy22i.com/vup-full.json';
const FACE_RE = /^\/bfs\/(?:face|garb|baselabs|album)\/[\w./-]+$/;

function toInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function facePath(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (!text) return 'noface';
  try {
    const p = new URL(text, 'https://i0.hdslb.com').pathname;
    return FACE_RE.test(p) ? p : 'noface';
  } catch {
    return 'noface';
  }
}

async function fetchVup(url, attempts = 3) {
  let lastError = null;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'application/json,text/plain,*/*',
        },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text.trim().startsWith('{')) throw new Error('response is not JSON');
      return JSON.parse(text);
    } catch (err) {
      lastError = err;
      console.warn(`[vup] attempt ${i}/${attempts} failed: ${err.message}`);
      if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw lastError;
}

async function main() {
  let source = null;
  try {
    source = await fetchVup(VUP_URL);
  } catch (err) {
    console.warn(`[vup] skipped, source unreachable: ${err.message}`);
    return;
  }
  if (!source || typeof source !== 'object') {
    console.warn('[vup] skipped, invalid payload');
    return;
  }

  const current = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const map = new Map();
  for (const row of Array.isArray(current.rows) ? current.rows : []) {
    const uid = toInt(row && row[0]);
    if (uid && Array.isArray(row)) map.set(uid, row);
  }

  let added = 0;
  let updated = 0;
  for (const [key, value] of Object.entries(source)) {
    if (!value || value.type !== 'vtuber') continue;
    const uid = toInt(key);
    const name = typeof value.name === 'string' ? value.name.trim().slice(0, 100) : '';
    if (!uid || !name) continue;

    const old = map.get(uid);
    const oldFace = old && old[2] && old[2] !== 'noface' ? old[2] : 'noface';
    const face = facePath(value.face);
    const row = [
      uid,
      name,
      face === 'noface' ? oldFace : face,
      toInt(value.followers) || toInt(old && old[3]),
      toInt(value.guards) || toInt(old && old[4]),
      toInt(value.videos) || toInt(old && old[5]),
      (typeof value.group_name === 'string' ? value.group_name.trim().slice(0, 120) : '') ||
        (old && typeof old[6] === 'string' ? old[6] : ''),
      toInt(value.room) || toInt(old && old[7]),
    ];
    if (old) updated += 1;
    else added += 1;
    map.set(uid, row);
  }

  if (added + updated < 1000) {
    console.warn(`[vup] skipped, suspiciously small: ${added + updated}`);
    return;
  }

  const rows = Array.from(map.values()).sort((a, b) => b[3] - a[3] || a[0] - b[0]);
  const oldRows = Array.isArray(current.rows) ? current.rows : [];
  if (JSON.stringify(rows) === JSON.stringify(oldRows)) {
    console.log(`no roster changes (${rows.length} rows)`);
    return;
  }

  const payload = {
    v: 1,
    updatedAt: new Date().toISOString(),
    rows,
  };
  fs.writeFileSync(OUT, JSON.stringify(payload), 'utf8');
  console.log(`roster updated: +${added} new, ${updated} matched, ${rows.length} total`);
}

main().catch((err) => {
  console.warn(`[vup] merge skipped: ${err && err.message ? err.message : err}`);
});
