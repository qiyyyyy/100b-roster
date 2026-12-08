'use strict';

/**
 * 把仓库根目录的 roster.json（游戏格式）还原成 update-roster.js 需要的
 * anchors 结构，作为本次抓取的旧数据种子，保证历史主播不会丢。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const GAME_ROSTER = path.join(ROOT, 'roster.json');
const OUT_DIR = path.join(ROOT, 'data');
const OUT = path.join(OUT_DIR, 'roster-raw.json');

function toInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function fullFace(face) {
  if (typeof face !== 'string' || !face || face === 'noface') return '';
  return 'https://i0.hdslb.com' + face;
}

function main() {
  let rows = [];
  let updatedAt = new Date().toISOString();
  if (fs.existsSync(GAME_ROSTER)) {
    const data = JSON.parse(fs.readFileSync(GAME_ROSTER, 'utf8'));
    rows = Array.isArray(data.rows) ? data.rows : [];
    updatedAt = data.updatedAt || updatedAt;
  }
  const anchors = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const uid = toInt(row[0]);
    const roomid = toInt(row[7]);
    if (!uid || !roomid) continue;
    anchors.push({
      uid,
      roomid,
      name: typeof row[1] === 'string' ? row[1] : '',
      face: fullFace(row[2]),
      follower: toInt(row[3]),
      guards: toInt(row[4]),
      area: '',
      live: 0,
      online: 0,
      grade: '',
      statsAt: null,
      firstSeenAt: null,
      lastSeenAt: null,
    });
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    OUT,
    JSON.stringify({ generatedAt: updatedAt, source: 'seed', stats: {}, anchors }),
    'utf8'
  );
  console.log('[seed] ' + anchors.length + ' anchors');
}

main();
