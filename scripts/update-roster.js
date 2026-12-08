'use strict';

/**
 * B站虚拟主播数据更新脚本（零依赖，Node 24+）
 *
 * 作用：抓取 B站「虚拟主播」分区当前正在直播的房间，并把新房间累加到
 *       同目录下的 roster.json 与 roster.js（前端直接读取 roster.js）。
 *
 * 累加规则：
 * - 已经在册的主播保留在图鉴里，本轮没开播只标记 live = 0，不删除。
 * - 新抓到的直播间追加进卡池，历史累计的主播数量会越来越多。
 *
 * 用法：node update-roster.js
 * 建议：用「设置每小时自动更新.bat」把它加入 Windows 计划任务，整点自动执行。
 *
 * 安全策略：
 * - 拉取失败或结果异常少时不覆盖旧数据，避免把卡池清空。
 * - 先写临时文件再原子替换，页面不会读到写了一半的数据。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const ROSTER_JSON = process.env.ROSTER_JSON || path.join(ROOT, 'roster.json');
const ROSTER_JS = process.env.ROSTER_JS || path.join(ROOT, 'roster.js');

const LIVE_LIST_URL =
  'https://api.live.bilibili.com/room/v1/Area/getRoomList' +
  '?parent_area_id=9&area_id=0&sort_type=online&page={page}&page_size=30&platform=web';
const MASTER_INFO_URL = 'https://api.live.bilibili.com/live_user/v1/Master/info?uid={uid}';
const GUARD_URL =
  'https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topList' +
  '?roomid={roomid}&ruid={uid}&page=1&page_size=1';

const MAX_PAGES = 300;
const PAGE_DELAY_MS = 180;
const MIN_EXPECTED_ROOMS = 100;
const ENRICH_BUDGET = 240;
const ENRICH_CONCURRENCY = 3;
const ENRICH_GAP_MS = 90;
const STATS_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://live.bilibili.com/',
  Accept: 'application/json, text/plain, */*',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------ 工具 ------------------------------ */

function toInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function safeText(value, maxLen = 80) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function validFaceUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return '';
    const host = url.hostname.toLowerCase();
    if (host === 'hdslb.com' || host.endsWith('.hdslb.com')) return url.href;
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) return url.href;
  } catch {
    /* ignore */
  }
  return '';
}

/* 稀有度阶梯：与前端 app.js 的 GRADES 保持一致 */
const GRADES = [
  { key: 'N', minFollower: 0 },
  { key: 'UC', minFollower: 10000 },
  { key: 'R', minFollower: 50000 },
  { key: 'SR', minFollower: 200000 },
  { key: 'SSR', minFollower: 500000, minGuards: 300 },
  { key: 'UR', minFollower: 800000, minGuards: 1000 },
  { key: 'SP', minFollower: 1000000, minGuards: 1500 },
  { key: 'SSP', minFollower: 1500000, minGuards: 2000 },
  { key: 'SEC', minFollower: 2000000, minGuards: 3000 },
];

function gradeOf(follower, guards) {
  const f = Number(follower);
  const g = guards == null ? null : Number(guards);
  let key = 'N';
  for (const grade of GRADES) {
    const byFans = Number.isFinite(f) && f >= grade.minFollower;
    const byGuards = grade.minGuards ? Number.isFinite(g) && g >= grade.minGuards : false;
    if (!byFans && !byGuards) continue;
    key = grade.key;
  }
  return key;
}

async function biliGet(url, retries = 1) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(12000) });
      if (res.status === 412) {
        if (attempt < retries) {
          await sleep(1500);
          continue;
        }
        throw new Error('B站接口限流(412)');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json && (json.code === -352 || json.code === -412)) {
        if (attempt < retries) {
          await sleep(1500);
          continue;
        }
        throw new Error(`B站接口风控(${json.code})`);
      }
      return json;
    } catch (err) {
      if (attempt >= retries) throw err;
      await sleep(800);
    }
  }
}

/* ------------------------------ 读取旧数据 ------------------------------ */

function readOldRoster() {
  if (!fs.existsSync(ROSTER_JSON)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(ROSTER_JSON, 'utf8'));
    if (!data || !Array.isArray(data.anchors)) return [];
    return data.anchors;
  } catch (err) {
    console.warn('[warn] 旧 roster.json 读取失败，将按空数据处理：', err.message);
    return [];
  }
}

/* ------------------------------ 抓取直播间 ------------------------------ */

async function collectLiveRooms() {
  const rooms = new Map();
  let pages = 0;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = LIVE_LIST_URL.replace('{page}', String(page));
    const json = await biliGet(url, page === 1 ? 2 : 1);

    if (!json || json.code !== 0 || !Array.isArray(json.data)) {
      throw new Error((json && json.message) || `直播列表第 ${page} 页异常`);
    }
    if (!json.data.length) break;

    pages = page;
    for (const item of json.data) {
      const roomid = toInt(item.roomid);
      const uid = toInt(item.uid);
      if (!roomid || !uid || rooms.has(uid)) continue;
      rooms.set(uid, {
        uid,
        roomid,
        name: safeText(item.uname, 80),
        face: validFaceUrl(item.face),
        area: safeText(item.area_v2_name || item.area_name, 40),
        online: toInt(item.online),
      });
    }
    await sleep(PAGE_DELAY_MS);
  }

  return { rooms: [...rooms.values()], pages };
}

/* ------------------------------ 补全粉丝 / 舰长 ------------------------------ */

async function enrichOne(entry) {
  try {
    const master = await biliGet(MASTER_INFO_URL.replace('{uid}', String(entry.uid)), 1);
    const info = master && master.code === 0 && master.data && master.data.info;
    if (!info || master.data.follower_num == null) return false;

    const follower = toInt(master.data.follower_num);
    const name = safeText(info.uname, 80) || entry.name;
    const face = validFaceUrl(info.face) || entry.face;

    let guards = entry.guards == null ? null : toInt(entry.guards);
    try {
      const guard = await biliGet(
        GUARD_URL.replace('{roomid}', String(entry.roomid)).replace('{uid}', String(entry.uid)),
        1
      );
      if (guard && guard.code === 0 && guard.data && guard.data.info) {
        guards = toInt(guard.data.info.num);
      }
    } catch {
      /* 舰长接口失败时保留旧值 */
    }

    entry.follower = follower;
    entry.guards = guards;
    entry.name = name;
    entry.face = face;
    entry.grade = gradeOf(follower, guards);
    entry.statsAt = new Date().toISOString();
    return true;
  } catch {
    return false;
  }
}

async function enrichMany(entries) {
  let cursor = 0;
  let done = 0;

  async function worker() {
    while (cursor < entries.length) {
      const entry = entries[cursor];
      cursor += 1;
      if (await enrichOne(entry)) done += 1;
      await sleep(ENRICH_GAP_MS);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(ENRICH_CONCURRENCY, entries.length) }, () => worker())
  );
  return done;
}

/* ------------------------------ 合并（累加） ------------------------------ */

function mergeRoster(rooms, oldAnchors, nowIso) {
  const oldByUid = new Map();
  for (const item of oldAnchors) {
    const uid = toInt(item.uid);
    if (uid) oldByUid.set(uid, item);
  }

  const merged = [];
  const liveUids = new Set();

  for (const room of rooms) {
    if (liveUids.has(room.uid)) continue;
    liveUids.add(room.uid);

    const old = oldByUid.get(room.uid) || null;
    const follower =
      old && old.follower != null && Number.isFinite(Number(old.follower))
        ? Number(old.follower)
        : null;
    const guards =
      old && old.guards != null && Number.isFinite(Number(old.guards))
        ? Number(old.guards)
        : null;

    merged.push({
      uid: room.uid,
      roomid: room.roomid,
      name: room.name || (old ? safeText(old.name, 80) : ''),
      face: room.face || (old ? validFaceUrl(old.face) : ''),
      follower,
      guards,
      area: room.area || (old ? safeText(old.area, 40) : ''),
      live: 1,
      online: room.online,
      grade: gradeOf(follower, guards),
      statsAt: old && typeof old.statsAt === 'string' ? old.statsAt : null,
      firstSeenAt:
        old && typeof old.firstSeenAt === 'string'
          ? old.firstSeenAt
          : old && typeof old.statsAt === 'string'
            ? old.statsAt
            : nowIso,
      lastSeenAt: nowIso,
    });
  }

  /* 历史主播：本轮没开播也不删除，只标记为离线，保证卡池持续累加 */
  for (const old of oldAnchors) {
    const uid = toInt(old.uid);
    const roomid = toInt(old.roomid);
    if (!uid || !roomid || liveUids.has(uid)) continue;

    const follower =
      old.follower != null && Number.isFinite(Number(old.follower)) ? Number(old.follower) : null;
    const guards =
      old.guards != null && Number.isFinite(Number(old.guards)) ? Number(old.guards) : null;

    merged.push({
      uid,
      roomid,
      name: safeText(old.name, 80),
      face: validFaceUrl(old.face),
      follower,
      guards,
      area: safeText(old.area, 40),
      live: 0,
      online: 0,
      grade: gradeOf(follower, guards),
      statsAt: typeof old.statsAt === 'string' ? old.statsAt : null,
      firstSeenAt:
        typeof old.firstSeenAt === 'string'
          ? old.firstSeenAt
          : typeof old.statsAt === 'string'
            ? old.statsAt
            : null,
      lastSeenAt:
        typeof old.lastSeenAt === 'string'
          ? old.lastSeenAt
          : typeof old.statsAt === 'string'
            ? old.statsAt
            : null,
    });
  }

  return merged;
}

/* ------------------------------ 写出 ------------------------------ */

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function buildStats(anchors) {
  const stats = { total: anchors.length, live: 0 };
  for (const grade of GRADES) stats[grade.key] = 0;
  for (const anchor of anchors) {
    if (anchor.live) stats.live += 1;
    stats[anchor.grade] = (stats[anchor.grade] || 0) + 1;
  }
  return stats;
}

function writeRoster(anchors) {
  const data = {
    generatedAt: new Date().toISOString(),
    source: 'bilibili',
    stats: buildStats(anchors),
    anchors,
  };

  const json = JSON.stringify(data);
  const js = `window.VTUBER_DATA = ${json.replace(/</g, '\\u003c')};\n`;

  writeAtomic(ROSTER_JSON, json);
  writeAtomic(ROSTER_JS, js);
  return data;
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  console.log(`[${new Date().toLocaleString('zh-CN')}] 开始更新 B站虚拟主播数据…`);

  const oldAnchors = readOldRoster();
  console.log(`[info] 旧数据 ${oldAnchors.length} 位`);

  const { rooms, pages } = await collectLiveRooms();
  console.log(`[info] 抓到 ${pages} 页，正在直播 ${rooms.length} 个房间`);

  if (rooms.length < MIN_EXPECTED_ROOMS) {
    throw new Error(`在播房间只有 ${rooms.length} 个，疑似接口异常，已放弃覆盖旧数据`);
  }

  const merged = mergeRoster(rooms, oldAnchors, new Date().toISOString());

  const now = Date.now();
  const candidates = merged
    .filter((entry) => entry.live === 1)
    .filter((entry) => {
      if (entry.follower == null) return true;
      if (!entry.statsAt) return true;
      const at = Date.parse(entry.statsAt);
      return !Number.isFinite(at) || now - at > STATS_TTL_MS;
    })
    .sort((a, b) => b.online - a.online)
    .slice(0, ENRICH_BUDGET);

  console.log(`[info] 需要补全/刷新资料 ${candidates.length} 位`);
  const enriched = candidates.length ? await enrichMany(candidates) : 0;
  console.log(`[info] 已补全 ${enriched} 位`);

  for (const entry of merged) {
    entry.grade = gradeOf(entry.follower, entry.guards);
  }

  merged.sort(
    (a, b) => (b.live || 0) - (a.live || 0) || (b.follower || 0) - (a.follower || 0)
  );

  const data = writeRoster(merged);
  const gradePart = GRADES.map((grade) => `${grade.key} ${data.stats[grade.key] || 0}`).join('，');
  console.log(
    `[done] 已写入 roster.json / roster.js：累计 ${data.stats.total} 位` +
      `（在播 ${data.stats.live} 位，本轮新增 ${Math.max(0, data.stats.total - oldAnchors.length)} 位）`
  );
  console.log(`[done] 稀有度分布：${gradePart}`);
  console.log('[done] 打开或刷新 index.html 即可看到最新卡池（页面也会在整点自动重载数据）。');
}

main().catch((err) => {
  console.error(`[error] 更新失败：${err && err.message ? err.message : err}`);
  console.error('[error] 旧数据保持不变。');
  process.exitCode = 1;
});
