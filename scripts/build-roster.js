'use strict';

/**
 * 把 update-roster.js 产出的 anchors 转成游戏使用的 roster.json。
 * 行数据没有变化时不写文件，避免每小时产生无意义提交。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RAW = path.join(ROOT, 'data', 'roster-raw.json');
const OUT = path.join(ROOT, 'roster.json');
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

function buildPayload(data) {
  const rows = [];
  const seen = new Set();
  for (const a of Array.isArray(data.anchors) ? data.anchors : []) {
    const uid = toInt(a && a.uid);
    const name = typeof a?.name === 'string' ? a.name.trim().slice(0, 100) : '';
    if (!uid || !name || seen.has(uid)) continue;
    seen.add(uid);
    rows.push([
      uid,
      name,
      facePath(a.face),
      Math.max(0, toInt(a.follower)),
      Math.max(0, toInt(a.guards)),
      0,
      typeof a.group === 'string' ? a.group.slice(0, 120) : '',
      Math.max(0, toInt(a.roomid)),
    ]);
  }
  return { v: 1, updatedAt: data.generatedAt || new Date().toISOString(), rows };
}

function main() {
  const data = JSON.parse(fs.readFileSync(RAW, 'utf8'));
  const payload = buildPayload(data);
  if (payload.rows.length < 100) {
    console.log('[build] 行数异常（' + payload.rows.length + '），不写入');
    return;
  }
  if (fs.existsSync(OUT)) {
    try {
      const old = JSON.parse(fs.readFileSync(OUT, 'utf8'));
      if (JSON.stringify(old.rows) === JSON.stringify(payload.rows)) {
        console.log('[build] 无变化');
        return;
      }
    } catch {
      /* 旧文件损坏时覆盖 */
    }
  }
  fs.writeFileSync(OUT, JSON.stringify(payload), 'utf8');
  console.log('[build] 写入 ' + payload.rows.length + ' 位主播');
}

main();
