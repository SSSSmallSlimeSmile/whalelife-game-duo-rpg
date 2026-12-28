// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
// 双人跑团：两人一桌的合作跑团。
// 席位：0 号真人席、1 号 AI 席。名字由门厅定，不写死。
// 一轮 = 真人一步 + 鲸席一步，两步都交完，裁判（外部模型）才写这一轮的场面。
import { randomBytes, randomInt } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rooms as BASE_ROOMS, npcs as BASE_NPCS, worldId, scenario, startingRoom, playerSeeds, opening, scenarioOf } from './world.mjs';
import { recall, indexMemories } from './recall.mjs';
import { defaultWorld, defaultWorldId, listWorlds, loadWorld } from './worlds.mjs';
import { normalizeVisuals } from './visuals.mjs';
import { settingsPath } from './store.mjs';
import { buildWorldBlock, buildUserTurn, buildTail, newUsage, callGm, composeNarrative, currentDetail, gmSettings, gmSystem, seatsOf, behaviorHint, parseGm, askLength } from './gm.mjs';

import { lobbyCatalog, lobbyView, tableOptions } from './lobby.mjs';
import { getScenario } from './scenarios.mjs';
import { echoInfo, echoAttackBonus, echoConsumeLockOn, echoGuard, echoRescue, echoFleeBonus, echoAppeal, echoAppealAdvantage, echoBlockStatus, echoSilenceAcBonus, echoSilenceFirstHit, echoApplyAnchorBoost, echoTick, echoTierNotice, echoT0Bonus, echoView, echoUnlocked, ensureEchoShield, echoBeforeHit, echoOnCarrierHit, tryUnlockEcho, echoBetrayImmune, grantEchoResonance, ECHO_ID } from './relics.mjs';

const schema = 'duo-rpg/table-v1';

// 开桌设置：剧本、起始房间、基调、开场时辰天气、向量召回。落 game-settings.json，新局生效。
const GAME_SETTINGS = settingsPath('game-settings.json');

export const TONE_LINES = {
  light: '轻快：场面松一点，话多、玩笑多，别把每件小事都写成凶案。',
  grim: '阴冷：湿、冷、暗，人人都在防着什么，别给太多暖。',
  mystery: '悬疑：多留线索和一句没说出口的话，少给答案。',
  warm: '温情：多写人与人的照应，冲突别往死里逼。',
};

const CLOCK_PHASES = ['清晨', '上午', '正午', '下午', '黄昏', '入夜', '夜', '深夜'];

export function readGameConfig() {
  try { return JSON.parse(readFileSync(GAME_SETTINGS, 'utf8')) ?? {}; }
  catch { return {}; }
}

export function configuredWorldId(raw = readGameConfig()) {
  // 空串 / 非字符串（老配置、手改坏了）都回落到默认世界：?? 挡不住 ""。
  const w = typeof raw?.world === 'string' ? raw.world.trim() : '';
  return w || defaultWorldId();
}

export function readGameSettings(preserveStart = false, raw = readGameConfig(), pack = loadWorld(configuredWorldId(raw))) {
  const tone = Object.hasOwn(TONE_LINES, raw.tone) ? raw.tone : '';
  const chosen = Object.hasOwn(pack.rooms, raw.startRoom) ? raw.startRoom : null;
  const scenarioId = typeof raw.scenario === 'string' && raw.scenario ? raw.scenario
    : Object.hasOwn(pack.scenarios, scenario.id) ? scenario.id : Object.keys(pack.scenarios)[0] ?? '';
  const fallback = pack.scenarios[scenarioId]?.startingRoom || pack.startingRoom;
  const phase = CLOCK_PHASES.includes(raw.clock?.phase) ? raw.clock.phase : '夜';
  const weather = typeof raw.clock?.weather === 'string' && /^\p{Script=Han}{1,6}$/u.test(raw.clock.weather.trim())
    ? raw.clock.weather.trim()
    : '雨';
  return {
    world: pack.id, scenario: scenarioId,
    vectorRecall: raw.vectorRecall !== false,
    tableHint: raw.tableHint !== false,
    carryLegacy: raw.carryLegacy === true,
    startRoom: chosen ?? (preserveStart ? 'followScenario' : fallback),
    tone,
    clock: { day: 1, phase, weather },
  };
}
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TURN_LOG = join(PLUGIN_ROOT, 'data', 'turn-log.md');

// games 跨进程传递的是快照。出图请求只带 artKey，按同一个键保留本局的画面资料。
const artLedgers = new Map();

function bindArt(state) {
  const key = state.artKey ?? 'legacy-' + state.seed;
  const ledger = artLedgers.get(key)?.ledger ?? structuredClone(state.artByRound ?? {});
  artLedgers.delete(key);
  artLedgers.set(key, { ledger, world: worldOf(state) });
  if (artLedgers.size > 128) artLedgers.delete(artLedgers.keys().next().value);
  return { artKey: key, artByRound: ledger };
}

export function artWorld(key) {
  return artLedgers.get(key)?.world;
}

export function recordArt(key, round, kind, who, file) {
  const ledger = artLedgers.get(key)?.ledger;
  if (!ledger || typeof ledger !== 'object' || !Object.isExtensible(ledger)) return;
  const list = ledger[round] ??= [];
  if (!Array.isArray(list) || !Object.isExtensible(list)) return;
  if (!list.some(item => item?.file === file)) list.push({ kind, who, file });
}

// ---------- 房间地图坐标 ----------
// 世界包里 pos 是 [x, y]（像素），z 是层（0 地面，-1 地下，1 楼上）。
// 老存档和 GM 新开的屋没有就按出口推：坐标在引擎里定，前端只照着画。
const MAP_OFF = {
  north: [0, -135], south: [0, 135], east: [250, 0], west: [-250, 0], up: [0, -108], down: [0, 108],
};
const ROOM_GAP_X = 200;
const ROOM_GAP_Y = 96;

function validRoomPos(pos) {
  return Array.isArray(pos) && pos.length === 2 && pos.every(n => Number.isFinite(n));
}

// 同层里撞上（|dx|<200 且 |dy|<96）就算挤在一起。
function roomFreeAt(table, id, pos, z) {
  for (const [other, room] of Object.entries(table)) {
    if (other === id || !validRoomPos(room?.pos)) continue;
    if ((Number.isInteger(room.z) ? room.z : 0) !== z) continue;
    if (Math.abs(room.pos[0] - pos[0]) < ROOM_GAP_X && Math.abs(room.pos[1] - pos[1]) < ROOM_GAP_Y) return false;
  }
  return true;
}

// 撞了先沿原方向往外延伸，再绕四边找空位，最后才继续外推。
function placeRoom(table, id, cand, z, step) {
  if (roomFreeAt(table, id, cand, z)) return [cand[0], cand[1]];
  for (let k = 1; k <= 4; k += 1) {
    const p = [cand[0] + step[0] * k, cand[1] + step[1] * k];
    if (roomFreeAt(table, id, p, z)) return p;
  }
  for (const dir of ['north', 'south', 'east', 'west']) {
    const p = [cand[0] + MAP_OFF[dir][0], cand[1] + MAP_OFF[dir][1]];
    if (roomFreeAt(table, id, p, z)) return p;
  }
  for (let k = 5; k <= 10; k += 1) {
    const p = [cand[0] + step[0] * k, cand[1] + step[1] * k];
    if (roomFreeAt(table, id, p, z)) return p;
  }
  return [cand[0], cand[1]];
}

// 没有 z 的按上下出口推（up 去的那间在上一层）；有环也不怕，推不出来的算 0 层。
function ensureRoomZ(rooms) {
  const ids = Object.keys(rooms);
  const known = {};
  for (const id of ids) if (Number.isInteger(rooms[id]?.z)) known[id] = rooms[id].z;
  const edges = {};
  for (const id of ids) {
    for (const [dir, to] of Object.entries(rooms[id]?.exits ?? {})) {
      if (!rooms[to] || to === id) continue;
      const d = dir === 'up' ? 1 : dir === 'down' ? -1 : 0;
      (edges[id] ??= []).push([to, d]);
      (edges[to] ??= []).push([id, -d]);
    }
  }
  const spread = seeds => {
    const queue = [...seeds];
    while (queue.length) {
      const id = queue.shift();
      for (const [to, d] of edges[id] ?? []) {
        if (Object.hasOwn(known, to)) continue;
        known[to] = known[id] + d;
        queue.push(to);
      }
    }
  };
  spread(Object.keys(known));
  for (const id of ids) {
    if (Object.hasOwn(known, id)) continue;
    known[id] = 0;
    spread([id]);
  }
  for (const id of ids) if (!Number.isInteger(rooms[id].z)) rooms[id].z = known[id];
}

// 没有 pos 的：先照世界包同一间屋的坐标；再按出口从邻居推（多轮，链式新屋也排得上）。
function ensureRoomPos(rooms, worldId) {
  const missing = () => Object.entries(rooms).filter(([, r]) => !validRoomPos(r?.pos));
  if (!missing().length) return;
  let tpl = null;
  try { tpl = loadWorld(worldId || defaultWorldId()).rooms; } catch { tpl = null; }
  for (const [id, room] of missing()) {
    const p = tpl?.[id]?.pos;
    if (validRoomPos(p)) room.pos = [p[0], p[1]];
  }
  let guard = 0;
  while (missing().length && guard < 24) {
    guard += 1;
    let progressed = false;
    for (const [id, room] of missing()) {
      const hit = Object.entries(room.exits ?? {}).find(([dir, to]) => rooms[to] && validRoomPos(rooms[to].pos) && MAP_OFF[dir]);
      if (!hit) continue;
      const [dir, to] = hit;
      const off = MAP_OFF[dir];
      const nb = rooms[to];
      const z = Number.isInteger(room.z) ? room.z : 0;
      const cand = [nb.pos[0] - off[0], nb.pos[1] - off[1]];
      room.pos = placeRoom(rooms, id, cand, z, [-off[0], -off[1]]);
      progressed = true;
    }
    if (!progressed) break;
  }
  for (const [id, room] of missing()) {
    room.pos = placeRoom(rooms, id, [480, 330], Number.isInteger(room.z) ? room.z : 0, [0, 135]);
  }
}

function ensureRoomLayout(state) {
  ensureRoomZ(state.rooms);
  ensureRoomPos(state.rooms, state.worldId);
}

// 本局的房间表：开局从世界数据复制一份，之后 GM 造的房间也合并进这里。
// 存档里带着它，规则、地图、移动校验读的都是同一份，不会两套账。
function roomsOf(state) {
  if (!state) return BASE_ROOMS;
  if (!state.rooms || typeof state.rooms !== 'object') state.rooms = structuredClone(BASE_ROOMS);
  // 分区只认本局。老分区缺区域或坐标时，按本屋已有的名字、方位和空位补。
  for (const room of Object.values(state.rooms)) {
    if (!room || !Object.hasOwn(room, 'spots')) continue;
    if (!Array.isArray(room.spots)) room.spots = [];
    for (const spot of room.spots) { spot.name = fillSpotName(spot.name, state); spot.zone ||= guessZone(spot.name); }
    ensureXY(room.spots);
  }
  ensureRoomLayout(state);
  return state.rooms;
}

function npcsOf(state) {
  if (!state.npcs || typeof state.npcs !== 'object') {
    try { state.npcs = loadWorld(state.worldId || defaultWorldId()).npcs; }
    catch { state.npcs = state.worldId === worldId ? structuredClone(BASE_NPCS) : {}; }
  }
  return state.npcs;
}

function ensureEnvEvents(state) {
  if (state.worldEvents === undefined) {
    try { state.worldEvents = loadWorld(state.worldId).events ?? []; }
    catch { state.worldEvents = []; }
  }
  state.usedEvents ??= [];
  state.lastEventRound ??= 0;
  state.envEvent ??= null;
}

function placeEnvEvent(state, { id, title, text }) {
  const { round, seq } = state;
  state.envEvent = { id, title, text, round };
  state.eventCards ??= [];
  state.eventCards.push({ round, seq, envId: id, title, text });
  return state.envEvent;
}

export const ENV_DRAW_RATE = 0.45;

// 此时 round 已经是即将开始的轮号，自动抽到的事件等裁判接受后才算用过。
export function drawEnvEvent(state, rand = Math.random) {
  if (!state.worldEvents?.length) return null;
  if (state.combat?.mobs?.some(m => m.hp > 0)) return null;
  if (state.round - (state.lastEventRound ?? 0) < 2 || state.envEvent) return null;
  const candidates = state.worldEvents.filter(e => !state.usedEvents?.includes(e.id) &&
    (!e.rooms || state.players.some(p => e.rooms.includes(p.room))));
  if (!candidates.length || rand() >= ENV_DRAW_RATE) return null;
  return placeEnvEvent(state, candidates[Math.floor(rand() * candidates.length)]);
}

function markEnvEventUsed(state, id, round) {
  if (!state.usedEvents.includes(id)) state.usedEvents.push(id);
  state.lastEventRound = round;
}

function settleEnvEvent(state, skipEvent, round) {
  const e = state.envEvent;
  if (!e) return;
  state.envEvent = null;
  const rewrite = typeof skipEvent === 'string' && skipEvent.trim();
  if (skipEvent === true || rewrite) {
    state.eventCards = (state.eventCards ?? []).filter(card => card.envId !== e.id || card.round !== e.round);
    if (skipEvent === true) return;
    state.eventCards.push({ round, seq: state.seq, title: e.title, text: rewrite });
  }
  markEnvEventUsed(state, e.id, round);
}

// 剧本散文里用 {human} {whale} {npc:id} {room:id} 指人和地方；裁判会照抄进场面，落盘前换成真名。
function fillTokens(value, state) {
  const text = typeof value === 'string' ? value : '';
  if (!text || !text.includes('{')) return text;
  const rooms = roomsOf(state);
  const npcs = npcsOf(state);
  const human = state?.players?.[0]?.name ?? '同伴';
  const whale = state?.players?.[1]?.name ?? '同伴';
  const resolve = (kind, key) => {
    if (kind === 'human' && !key) return human;
    if (kind === 'whale' && !key) return whale;
    if (kind === 'player') {
      if (!key || key === '0') return human;
      return key === '1' ? whale : null;
    }
    if (kind === 'npc') {
      // 先按 id 精确找；找不到再做唯一前缀匹配（世界包里 {npc:warden} 对 warden_lin 这种）
      const exact = npcs?.[key];
      if (exact) return exact.name ?? null;
      const hits = Object.entries(npcs ?? {}).filter(([id, n]) =>
        id.startsWith(key + '_') || id.endsWith('_' + key) || id.includes('_' + key + '_') ||
        String(n?.name ?? '').toLowerCase() === key);
      return hits.length === 1 ? (hits[0][1]?.name ?? null) : null;
    }
    if (kind === 'room') return rooms?.[key]?.name ?? null;
    if (kind === 'spot') {
      for (const room of Object.values(rooms ?? {})) {
        for (const spot of room?.spots ?? []) if (spot?.id === key) return spot.name ?? null;
      }
    }
    return null;
  };
  return text.replace(/\{\s*(human|whale|player|npc|room|spot)\s*:?\s*([a-zA-Z0-9_\-]*)\s*\}/g, (all, kind, key) => {
    const hit = resolve(String(kind).toLowerCase(), String(key).toLowerCase());
    return typeof hit === 'string' && hit.trim() ? hit : all;
  });
}

// 分区名里的 {human} {whale} {pair} 换成本局玩家名：世界包加载时只留占位，开局后才知道谁坐这桌。
function fillSpotName(name, state) {
  const text = String(name ?? '');
  if (!text || !text.includes('{')) return text;
  const ps = state?.players ?? [];
  const map = { human: ps[0]?.name ?? '', whale: ps[1]?.name ?? '', pair: ps.map(p => p.name).filter(Boolean).join('与') };
  return text.replace(/\{(human|whale|pair)\}/g, (all, k) => map[k] || all);
}

function fillGmTokens(gm, state) {
  if (!gm || typeof gm !== 'object') return gm;
  if (typeof gm.scene === 'string') gm.scene = fillTokens(gm.scene, state);
  if (Array.isArray(gm.npcLines)) gm.npcLines = gm.npcLines.map(line => ({ ...line, line: fillTokens(line?.line, state) }));
  if (typeof gm.ending === 'string') gm.ending = fillTokens(gm.ending, state);
  if (typeof gm.recap === 'string') gm.recap = fillTokens(gm.recap, state);
  if (gm.event && typeof gm.event.text === 'string') gm.event.text = fillTokens(gm.event.text, state);
  return gm;
}

function readVisualCards() {
  let raw;
  try { raw = JSON.parse(readFileSync(settingsPath('visuals.json'), 'utf8')); } catch {}
  return normalizeVisuals(raw);
}

function snapshotWorldArt({ attireEra, attire, npcs, rooms }) {
  // 包内的房间表已经带有三段场景描述和光影，不再反解出图提示词。
  // attire 是世界的初始服装（human / whale 两段英文）；老包没有就是 null。
  return structuredClone({ attireEra, attire: attire ?? null, npcs, rooms });
}

// 旧档只在传入的内存快照上补缺项，已有的空名册也有效。
export function worldOf(state = {}) {
  if (!state.worldId) {
    state.worldId = defaultWorldId();
    if (state.players) console.warn('旧档缺少 worldId，回落到默认世界 ' + state.worldId);
  }
  state.worldArt ??= snapshotWorldArt(defaultWorld.worldArt);
  if (state.phase === 'table' || (state.phase == null && state.players)) ensureEnvEvents(state);
  return {
    worldId: state.worldId, worldArt: state.worldArt, npcs: npcsOf(state),
    outfits: state.outfits ?? null, scenarioAttire: state.scenarioSnapshot?.attire ?? null,
  };
}

const ROOM_ID = /^[a-z][a-z0-9_]{1,23}$/;
const DIRECTIONS = ['north', 'south', 'east', 'west', 'up', 'down'];
const BACK_DIR = { north: 'south', south: 'north', east: 'west', west: 'east', up: 'down', down: 'up' };

// 屋内分区：一间屋里的吧台、炉边、二楼几间房。只是布局，不改移动；
// 人和 NPC 可以各自待在某一块，地图上看得见谁在哪。
const SPOT_ID = /^[a-z][a-z0-9_-]{0,23}$/;

// 屋里每一块落在九宫格哪一格。方位只是布局，不影响移动。
const SPOT_DIR_ALIAS = {
  north: 'n', n: 'n', 北: 'n', 北边: 'n', 北面: 'n', 北头: 'n', 上: 'n', 上头: 'n',
  south: 's', s: 's', 南: 's', 南边: 's', 南面: 's', 南头: 's', 下: 's', 下头: 's',
  east: 'e', e: 'e', 东: 'e', 东边: 'e', 东面: 'e', 东头: 'e', 右: 'e',
  west: 'w', w: 'w', 西: 'w', 西边: 'w', 西面: 'w', 西头: 'w', 左: 'w',
  northeast: 'ne', ne: 'ne', 东北: 'ne', 东北边: 'ne', 东北角: 'ne',
  northwest: 'nw', nw: 'nw', 西北: 'nw', 西北边: 'nw', 西北角: 'nw',
  southeast: 'se', se: 'se', 东南: 'se', 东南边: 'se', 东南角: 'se',
  southwest: 'sw', sw: 'sw', 西南: 'sw', 西南边: 'sw', 西南角: 'sw',
  center: 'c', middle: 'c', c: 'c', 中: 'c', 中间: 'c', 中央: 'c', 正中: 'c', 当中: 'c', 屋子中间: 'c',
};

function normDir(value) {
  const key = String(value ?? '').trim().toLowerCase().replace(/[\s·・、,，。.「」]/g, '');
  return SPOT_DIR_ALIAS[key] ?? '';
}

// 每一块在屋里的位置：x、y 都是 0~1 的小数，左上角是 (0,0)。
// 生成时就定下来，前端只照着画，不再自己排格。
const SPOT_DIR_XY = {
  nw: [0.12, 0.14], n: [0.5, 0.1], ne: [0.88, 0.14],
  w: [0.1, 0.5], c: [0.5, 0.5], e: [0.9, 0.5],
  sw: [0.12, 0.86], s: [0.5, 0.9], se: [0.88, 0.86],
};

function normXY(value) {
  const raw = String(value ?? '').trim().replace('%', '');
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const r = n > 1 ? n / 100 : n;   // 写 50 就是 50%
  return Math.min(1, Math.max(0, Math.round(r * 1000) / 1000));
}

// 太近就算挤在一起（单位是 0~1 的画布，0.14 大约是一个卡片宽）
function crowded(spots, x, y, gap = 0.15) {
  return (spots ?? []).some(s => typeof s.x === 'number' && typeof s.y === 'number' && Math.hypot(s.x - x, s.y - y) < gap);
}

// 没给坐标：先按方位，方位被占了就在格点上找离现有块最远的一处。
function freeXY(spots, dir) {
  const base = SPOT_DIR_XY[dir];
  if (base && !crowded(spots, base[0], base[1])) return { x: base[0], y: base[1] };
  let best = { x: 0.5, y: 0.5 };
  let bestGap = -1;
  for (let gy = 0; gy < 6; gy += 1) {
    for (let gx = 0; gx < 6; gx += 1) {
      const x = 0.1 + gx * 0.16;
      const y = 0.12 + gy * 0.152;
      const gap = (spots ?? []).reduce((min, s) => {
        if (typeof s.x !== 'number' || typeof s.y !== 'number') return min;
        return Math.min(min, Math.hypot(s.x - x, s.y - y));
      }, 9);
      if (gap > bestGap) { bestGap = gap; best = { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }; }
    }
  }
  return best;
}

// 老存档和老数据里没有坐标的，就地补上；有了就不动。
function ensureXY(spots) {
  const list = Array.isArray(spots) ? spots : [];
  for (const spot of list) {
    if (typeof spot.x === 'number' && typeof spot.y === 'number') continue;
    const got = freeXY(list.filter(s => s !== spot), spot.dir);
    spot.x = got.x;
    spot.y = got.y;
  }
  return list;
}

// 区域：一间屋里再分「一楼 / 楼上 / 地窖」这几层，块一多就靠它把九宫格拆成几盘。
function normZone(value) {
  return String(value ?? '').trim().replace(/[\s·・、,，。.「」]/g, '').slice(0, 6);
}

// 没写区域就按名字猜：二楼·xxx → 楼上，地窖/楼下 → 地窖，其余一楼。
function guessZone(name) {
  const n = String(name ?? '');
  if (/^(二楼|楼上)/.test(n)) return '楼上';
  if (/^(地窖|楼下|地下)/.test(n)) return '地窖';
  return '一楼';
}

// 同一区域最多十二块（九宫格 + 底下「还有」一行）。
function zoneFull(spots, zone) {
  return (spots ?? []).filter(s => (s.zone || guessZone(s.name)) === zone).length >= 12;
}

function normSpots(list, existing = []) {
  const out = existing.map(s => ({
    id: s.id, name: s.name, note: s.note ?? '', dir: normDir(s.dir),
    zone: normZone(s.zone) || guessZone(s.name), x: s.x, y: s.y,
  }));
  for (const raw of (Array.isArray(list) ? list : []).slice(0, 8)) {
    const name = String(raw?.name ?? raw ?? '').trim().slice(0, 14);
    if (!name || out.some(s => s.name === name)) continue;
    const want = String(raw?.id ?? '').trim().toLowerCase();
    let id = SPOT_ID.test(want) ? want : '';
    for (let n = out.length + 1; !id || out.some(s => s.id === id); n++) id = 's' + n;
    const zone = normZone(raw?.zone) || guessZone(name);
    if (zoneFull(out, zone)) continue;
    const x = normXY(raw?.x), y = normXY(raw?.y);
    const overlap = x !== null && y !== null && out.some(s => s.zone === zone && s.x === x && s.y === y);
    out.push({
      id, name, note: String(raw?.note ?? '').trim().slice(0, 60), dir: normDir(raw?.dir),
      zone, x: overlap ? null : x, y: overlap ? null : y,
    });
  }
  // 谁缺坐标，这一刻就地定下来：方位优先，挤了就让开。
  ensureXY(out);
  return out;
}

// 这间屋里每一块都有谁：两位玩家按 spot，NPC 按自己写在数据里的 spot。
function spotsHere(state, room, roomId) {
  const players = state?.players ?? [];
  const people = Object.values(npcsOf(state)).filter(n => n.room === roomId);
  return ensureXY(room?.spots).map(spot => ({
    id: spot.id,
    name: spot.name,
    note: spot.note ?? '',
    dir: spot.dir ?? '',
    zone: spot.zone || guessZone(spot.name),
    x: typeof spot.x === 'number' ? spot.x : null,
    y: typeof spot.y === 'number' ? spot.y : null,
    who: [
      ...players.filter(p => p.room === roomId && p.spot === spot.id).map(p => p.name),
      ...people.filter(n => n.spot === spot.id).map(n => fillTokens(n.name, state)),
    ],
  }));
}

// 名字撞车：把标点和「二楼／楼上」这类前缀摘掉再比，里面套着也算同一块。
// 走进一间屋时落在哪一块：名字里带门厅／门口／入口／前厅／楼梯口的那块，都没有就留空（null）。
function entrySpot(state, roomId) {
  const spots = roomsOf(state)[roomId]?.spots ?? [];
  const hit = spots.find(spot => /门厅|门口|入口|前厅|楼梯口|大堂/.test(String(spot.name ?? '')));
  return hit ? hit.id : null;
}

function sameSpot(a, b) {
  const norm = s => String(s ?? '').replace(/[\s·・、,，。.「」『』"'“”‘’()（）]/g, '').replace(/^(二楼|楼上|楼下|一楼)/, '');
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return x.length >= 3 && y.length >= 3 && (x.includes(y) || y.includes(x));
}

// GM 契约里的 layout：加一块、删一块、合并几块。跟玩家手写的「布局」同义。
function applyLayout(state, incoming) {
  const table = roomsOf(state);
  const notes = [];
  const atSpot = (spots, name) => (spots ?? []).findIndex(s => s.name === name || s.id === name || sameSpot(s.name, name));
  for (const raw of (Array.isArray(incoming) ? incoming : []).slice(0, 6)) {
    // 先验整项，避免把对象转成分区名，或在无效的合并、替换中先删掉旧块。
    if (typeof raw?.room !== 'string') continue;
    if ([raw.remove, raw.into, raw.zone, raw.note, raw.dir].some(v => v != null && typeof v !== 'string')) continue;
    if (raw.merge != null && typeof raw.merge !== 'string' &&
        !(Array.isArray(raw.merge) && raw.merge.every(name => typeof name === 'string'))) continue;
    if (raw.add != null && typeof raw.add !== 'string' &&
        !(Array.isArray(raw.add) && raw.add.every(item => typeof item === 'string' || typeof item?.name === 'string'))) continue;
    const roomId = raw.room.trim().toLowerCase();
    if (!Object.hasOwn(table, roomId)) continue;
    const room = table[roomId];
    const spots = room.spots ?? (room.spots = []);

    // 合并：先删掉列出的旧块，再把结果落到 into 那一块（有就改备注，没有就加）。
    const merge = raw?.merge;
    if (merge) {
      const names = (Array.isArray(merge) ? merge : [merge]).map(x => String(x ?? '').trim()).filter(Boolean);
      const before = room.spots;
      const spots = before.slice();
      const gone = [];
      for (const name of names) {
        const i = atSpot(spots, name);
        if (i >= 0) gone.push(spots.splice(i, 1)[0].name);
        else notes.push(room.name + ' 里没有「' + name + '」这一块，没删成');
      }
      if (!gone.length || gone.length !== names.length) {
        continue;
      }
      const into = String(raw?.into ?? '').trim().slice(0, 14);
      const note = String(raw?.note ?? '').trim().slice(0, 60);
      const intoZone = normZone(raw?.zone) || guessZone(into || names[0]);
      if (into) {
        const j = atSpot(spots, into);
        if (j >= 0) {
          if (note) spots[j].note = note;
          notes.push(room.name + ' 并到「' + spots[j].name + '」：删掉 ' + (gone.join('、') || '无'));
        } else if (zoneFull(spots, intoZone)) {
          notes.push(room.name + ' 的「' + intoZone + '」已经 12 块，合并取消，旧块保留');
          continue;
        } else {
          spots.push(normSpots([{ name: into, note, zone: intoZone }], spots).slice(spots.length)[0]);
          notes.push(room.name + ' 并成一块「' + into + '」：删掉 ' + (gone.join('、') || '无'));
        }
      } else if (gone.length) {
        notes.push(room.name + ' 去掉了一块：' + gone.join('、'));
      }
      room.spots = spots;
      const target = into ? spots[atSpot(spots, into)] : null;
      for (const p of state.players ?? []) {
        if (p.room === roomId && before.some(s => s.id === p.spot && gone.includes(s.name))) p.spot = target?.id ?? null;
      }
      continue;
    }

    // 单独删；一项里 remove 和 add 同时给就先删后加。
    const remove = String(raw?.remove ?? '').trim();
    if (remove) {
      const i = atSpot(spots, remove);
      if (i >= 0) {
        const [removed] = spots.splice(i, 1);
        for (const p of state.players ?? []) if (p.room === roomId && p.spot === removed.id) p.spot = null;
        notes.push(room.name + ' 去掉了一块：' + removed.name);
      }
      else notes.push(room.name + ' 里没有「' + remove + '」这一块，没删成');
    }

    const add = raw?.add;
    const list = Array.isArray(add) ? add : add ? [{ ...raw, name: String(add) }] : [];
    if (!list.length) continue;
    const fullZone = list.map(item => normZone(item?.zone) || guessZone(String(item?.name ?? item))).find(z => zoneFull(spots, z));
    if (fullZone) {
      notes.push(room.name + ' 的「' + fullZone + '」已经 12 块，满了，「' + list.map(s => String(s?.name ?? s)).join('、') + '」没加成——要先删掉旧的');
      continue;
    }
    const got = normSpots(list, spots).slice(spots.length).filter(s => !spots.some(old => sameSpot(old.name, s.name))).slice(0, 4);
    if (got.length) {
      spots.push(...got);
      notes.push(room.name + ' 多了一块：' + got.map(s => s.name).join('、'));
    }
  }
  return notes;
}

// 造房间只有这一道口：id 合法、不重名、出口只指向已知或同批新房。
// GM 契约里的 newRooms 和玩家手写的「造房间」都走它。
function mergeRooms(state, incoming) {
  const table = roomsOf(state);
  const list = [];
  const notes = [];
  for (const raw of (Array.isArray(incoming) ? incoming : []).slice(0, 6)) {
    const id = String(raw?.id ?? '');
    const name = String(raw?.name ?? '').trim().slice(0, 12);
    if (!ROOM_ID.test(id) || !name || table[id] || Object.values(table).some(r => r.name === name)) continue;
    if (list.some(r => r.id === id || r.name === name)) continue;
    list.push({ ...raw, id, name });
  }
  for (const { id, name, ...raw } of list) {
    const exits = {};
    for (const [dir, to] of Object.entries(raw?.exits ?? {})) {
      if (!DIRECTIONS.includes(dir)) continue;
      const target = String(to ?? '').trim().toLowerCase();
      if (target && target !== id && (Object.hasOwn(table, target) || list.some(item => item.id === target))) exits[dir] = target;
    }
    table[id] = {
      name,
      description: String(raw?.description ?? '').trim().slice(0, 240) || '一时看不清这里的样子。',
      tags: Array.isArray(raw?.tags) ? raw.tags.filter(t => typeof t === 'string').slice(0, 6).map(t => t.slice(0, 12)) : [],
      exits,
      spots: normSpots(raw?.spots),
      ...(validRoomPos(raw?.pos) ? { pos: [raw.pos[0], raw.pos[1]] } : {}),
      ...(Number.isInteger(raw?.z) ? { z: raw.z } : {}),
      gm: true,
    };
    notes.push('新地方：' + name);
  }
  // 新房间要给一条回程，不然走进去就出不来。
  const here = state?.players?.[state.current]?.room;
  for (const raw of list) {
    const id = raw.id;
    const requested = String(raw.from ?? '').trim().toLowerCase();
    const from = requested !== id && Object.hasOwn(table, requested) ? requested : here;
    const source = table[from];
    if (!source || from === id || Object.values(source.exits).includes(id)) continue;
    const dirs = Object.keys(table[id].exits);
    const backDir = dirs.map(dir => BACK_DIR[dir]).find(dir => dir && !source.exits[dir]);
    if (!dirs.length) {
      const free = ['south', 'east', 'west', 'north', 'up', 'down'].find(dir => !source.exits[dir]);
      if (!free) continue;
      source.exits[free] = id;
      table[id].exits[BACK_DIR[free]] = from;
    } else {
      const free = backDir || DIRECTIONS.find(dir => !source.exits[dir]);
      if (free) {
        source.exits[free] = id;
        // 新屋那边也得留一条通回 from 的口，不然走进来出不去。
        if (!Object.values(table[id].exits).includes(from)) table[id].exits[BACK_DIR[free]] ??= from;
      }
    }
  }
  // 反向边补齐：新屋列了出口指向旧屋，旧屋那一侧也得能走回来（以前只补了 from 那一头）。
  for (const raw of list) {
    const id = raw.id;
    const room = table[id];
    for (const [dir, target] of Object.entries({ ...room.exits })) {
      if (target === id || !Object.hasOwn(table, target)) continue;
      const tgt = table[target];
      if (Object.values(tgt.exits).includes(id)) continue;
      const back = BACK_DIR[dir];
      if (!tgt.exits[back]) { tgt.exits[back] = id; continue; }
      const free = DIRECTIONS.find(d => !tgt.exits[d]);
      if (!free) continue;
      tgt.exits[free] = id;
      if (!Object.values(room.exits).includes(target)) room.exits[BACK_DIR[free]] ??= target;
    }
  }
  // 层和坐标：作者给了就用，没给就按出口和来处推。
  settleNewRooms(table, list);
  return notes;
}

// 新屋的 z 和 pos：多轮传播，链式新屋（A→B→C）不会因为顺序掉队。
function settleNewRooms(table, list) {
  for (let pass = 0; pass < 6; pass += 1) {
    let pending = false;
    for (const raw of list) {
      const id = raw.id;
      const room = table[id];
      const anchors = Object.entries(room.exits ?? {})
        .map(([dir, to]) => ({ dir, to, nb: table[to] }))
        .filter(a => a.to !== id && a.nb && (Number.isInteger(a.nb.z) || validRoomPos(a.nb.pos)));
      const fromId = raw.from && raw.from !== id && table[raw.from] ? raw.from : null;
      if (!Number.isInteger(room.z)) {
        const hit = anchors.find(a => (a.dir === 'up' || a.dir === 'down') && Number.isInteger(a.nb.z));
        if (hit) room.z = hit.nb.z + (hit.dir === 'up' ? -1 : 1);
        else if (fromId && Number.isInteger(table[fromId].z)) room.z = table[fromId].z;
      }
      if (!validRoomPos(room.pos)) {
        const hit = anchors.find(a => validRoomPos(a.nb.pos) && MAP_OFF[a.dir]);
        if (hit) {
          const off = MAP_OFF[hit.dir];
          const cand = [hit.nb.pos[0] - off[0], hit.nb.pos[1] - off[1]];
          room.pos = placeRoom(table, id, cand, Number.isInteger(room.z) ? room.z : 0, [-off[0], -off[1]]);
        } else if (fromId && validRoomPos(table[fromId].pos)) {
          const nb = table[fromId].pos;
          room.pos = placeRoom(table, id, [nb[0], nb[1] + 135], Number.isInteger(room.z) ? room.z : 0, [0, 135]);
        }
      }
      if (!Number.isInteger(room.z) || !validRoomPos(room.pos)) pending = true;
    }
    if (!pending) break;
  }
  for (const raw of list) {
    const room = table[raw.id];
    if (!Number.isInteger(room.z)) room.z = 0;
    if (!validRoomPos(room.pos)) room.pos = placeRoom(table, raw.id, [480, 330], room.z, [0, 135]);
  }
}

// 裁判的 links：把两间已有屋子打通（暗门、捷径）。每轮最多一条，至少一头得是这轮有人待着的屋。
function applyLinks(state, incoming, acts, log) {
  if (!Array.isArray(incoming) || !incoming.length) return;
  const table = roomsOf(state);
  const actorRooms = new Set((acts ?? []).map(item => state.players[item.seat]?.room).filter(Boolean));
  let used = 0;
  for (const raw of incoming.slice(0, 3)) {
    if (used >= 1) break;
    const from = String(raw?.from ?? '').trim().toLowerCase();
    const to = String(raw?.to ?? '').trim().toLowerCase();
    if (!table[from] || !table[to] || from === to) continue;
    if (!actorRooms.has(from) && !actorRooms.has(to)) continue;
    if (Object.values(table[from].exits).includes(to)) continue;
    let dir = String(raw?.dir ?? '').trim().toLowerCase();
    if (!DIRECTIONS.includes(dir) || table[from].exits[dir] || table[from].doors?.[dir] || table[to].exits[BACK_DIR[dir]]) {
      dir = DIRECTIONS.find(d => !table[from].exits[d] && !table[from].doors?.[d] && !table[to].exits[BACK_DIR[d]]) ?? '';
    }
    if (!dir) continue;
    table[from].exits[dir] = to;
    table[to].exits[BACK_DIR[dir]] = from;
    used += 1;
    log.push('【连通】' + table[from].name + '往' + (dirLabels[dir] ?? dir) + '打通了，通向 ' + table[to].name);
  }
}

// 裁判自己造门：每轮最多一扇，只能挂在「这一轮有玩家在」的屋里；同一层没探明的门最多 6 扇。
const MAX_DOORS_PER_LAYER = 6;

// 裁判凭空让新角色上场：写进这一局的 npc 名册，同屋的人下一轮就能搭话、动手。
function applyNewNpcs(state, list, acts, log) {
  if (!Array.isArray(list) || !list.length) return;
  const table = roomsOf(state);
  const npcs = npcsOf(state);
  const here = new Set((acts ?? []).map(a => state.players?.[a.seat]?.room).filter(Boolean));
  if (!here.size) {
    const cur = state.players?.[state.current]?.room;
    if (cur) here.add(cur);
  }
  let added = 0;
  for (const entry of list) {
    if (added >= 2) { log.push('（人物）每轮最多来两位，其余略过'); break; }
    const name = typeof entry?.name === 'string' ? entry.name.trim().slice(0, 12) : '';
    if (!name) { log.push('（人物）没名字的来客，略过'); continue; }
    if (state.players.some(p => p.name === name) || Object.values(npcs).some(n => n?.name === name)) {
      log.push('（人物）已经有一个「' + name + '」了，这位没加进来');
      continue;
    }
    let roomId = String(entry?.room ?? '').trim();
    if (!table[roomId]) roomId = Object.entries(table).find(([, r]) => r?.name === roomId)?.[0] ?? '';
    if (!roomId) roomId = [...here][0] ?? '';
    if (!table[roomId]) { log.push('（人物）' + name + ' 不知道该站哪儿，没加进来'); continue; }
    if (Object.keys(npcs).length >= 30) { log.push('（人物）名册满了（30 位），' + name + ' 没加进来'); continue; }
    let n = Object.keys(npcs).length + 1;
    let id = 'guest_' + n;
    while (npcs[id] || table[id] || state.players.some(p => p.id === id)) id = 'guest_' + (++n);
    const desc = typeof entry?.desc === 'string' ? entry.desc.trim().slice(0, 120) : '';
    const look = typeof entry?.look === 'string' ? entry.look.trim().slice(0, 200) : '';
    npcs[id] = { name, room: roomId, desc, ...(look ? { look } : {}), gm: true };
    added++;
    log.push('（人物）' + name + '来到' + table[roomId].name + (desc ? '：' + desc : ''));
  }
}

function applyGmDoors(state, list, acts, log) {
  if (!Array.isArray(list) || !list.length) return;
  const table = roomsOf(state);
  const here = new Set((acts ?? []).map(a => state.players?.[a.seat]?.room).filter(Boolean));
  if (!here.size) {
    const cur = state.players?.[state.current]?.room;
    if (cur) here.add(cur);
  }
  let added = 0;
  for (const entry of list) {
    if (added >= 1) { log.push('（门）每轮最多造一扇，其余略过'); break; }
    const roomId = String(entry?.room ?? '').trim() || [...here][0] || '';
    const dir = dirWord(entry?.dir ?? '');
    const label = String(entry?.label ?? '').trim().slice(0, 16) || '一扇门';
    const room = table[roomId];
    if (!room || !DIRECTIONS.includes(dir)) { log.push('（门）看不明白的门，略过'); continue; }
    if (!here.has(roomId)) { log.push('（门）' + room.name + '此刻没人在，门没挂上'); continue; }
    if (room.exits?.[dir] || room.doors?.[dir]) { log.push('（门）' + room.name + '的' + (dirLabels[dir] ?? dir) + '那边已经有路了，门没挂上'); continue; }
    const layer = Number.isSafeInteger(room.z) ? room.z : 0;
    const count = Object.values(table).filter(r => (Number.isSafeInteger(r.z) ? r.z : 0) === layer)
      .reduce((k, r) => k + Object.keys(r.doors ?? {}).length, 0);
    if (count >= MAX_DOORS_PER_LAYER) { log.push('（门）这一层没探明的门已经 ' + MAX_DOORS_PER_LAYER + ' 扇了，' + room.name + '这扇没挂上'); continue; }
    room.doors = { ...(room.doors ?? {}), [dir]: { label } };
    added++;
    log.push('（门）' + room.name + ' 往' + (dirLabels[dir] ?? dir) + '多了一扇门：' + label + '（还没探明）');
  }
}

// 玩家交的 door-<方向> 是在推一扇没探明的门：裁判给了新房（或打通了路）门就开，只挪推门的那一位。
function resolveDoors(state, acts, newIds, log) {
  const table = roomsOf(state);
  for (const item of acts ?? []) {
    const id = String(item?.action ?? '');
    if (!id.startsWith('door-')) continue;
    const dir = id.slice('door-'.length);
    const player = state.players[item.seat];
    if (!player) continue;
    const room = table[player.room];
    const door = room?.doors?.[dir];
    if (!door || !DIRECTIONS.includes(dir)) continue;
    let target = Object.hasOwn(room.exits ?? {}, dir) ? room.exits[dir] : null;
    if (!target && newIds?.length) {
      target = newIds.find(nid => table[nid] && Object.values(table[nid].exits ?? {}).includes(player.room)) ?? null;
    }
    if (!target || !table[target] || target === player.room) {
      log.push('【门】' + player.name + '推了推往' + (dirLabels[dir] ?? dir) + '的' + door.label + '，没开');
      continue;
    }
    if (!room.exits) room.exits = {};
    room.exits[dir] = target;
    if (!table[target].exits[BACK_DIR[dir]]) table[target].exits[BACK_DIR[dir]] = player.room;
    delete room.doors[dir];
    if (!Object.keys(room.doors).length) delete room.doors;
    player.room = target;
    player.spot = entrySpot(state, target);
    log.push('【开门】' + player.name + '推开了' + door.label + '，后面是' + table[target].name);
  }
}

const dirLabels = { north: '北', south: '南', east: '东', west: '西', up: '上', down: '下' };
const DIR_WORD = { 北: 'north', 南: 'south', 东: 'east', 西: 'west', 上: 'up', 下: 'down' };
// 方向：英文六个词或「北/南/东/西/上/下」都认，认不出返回空串。
function dirWord(word) {
  const key = String(word ?? '').trim().toLowerCase();
  if (DIRECTIONS.includes(key)) return key;
  return DIR_WORD[key] ?? '';
}

function readClock(value, fallback = { day: 1, phase: '夜', weather: '雨' }) {
  const { day, phase, weather } = value ?? {};
  // 开场的「雨」和「阴」等单字天气也有效。
  if (!Number.isSafeInteger(day) || day < 1 || !CLOCK_PHASES.includes(phase)
    || typeof weather !== 'string' || !/^\p{Script=Han}{1,6}$/u.test(weather.trim())) return fallback;
  return { day, phase, weather: weather.trim() };
}


// ---------- GM 手记 ----------
// 真人席可以临时当 GM：给东西、改血、改钱、记线索、让 NPC 说一句、补一段场面、自己开一间屋。
// 走 free 通道（平台只认快照里已有的动作 id），立即生效，不推回合、不惊动裁判。

const LEGACY_FILE = new URL('../data/legacy.json', import.meta.url);
const ITEM_CATEGORIES = ['工具', '消耗', '线索物', '纪念物', '杂物'];

// 背包仍然只放名字。同名物品共用一条说明，旧档不倒推分类。
function rememberItem(state, name, info = {}) {
  const prior = Object.hasOwn(state.itemMeta, name) ? state.itemMeta[name] : null;
  if (prior && info.category == null && info.desc == null && info.key == null && info.stat == null && info.damage == null) return;
  const desc = typeof info.desc === 'string' ? info.desc.trim().slice(0, 120) : prior?.desc ?? '';
  const requested = info.category ?? prior?.category;
  const category = ITEM_CATEGORIES.includes(requested) && (requested !== '纪念物' || desc) ? requested : '杂物';
  const key = category === '纪念物' && (info.key ?? prior?.key) === true;
  // 武器：带伤害骰的物品可以拿来打人，没有就徒手。
  const stat = typeof info.stat === 'string' && Object.hasOwn(playerSeeds.human.stats, info.stat) ? info.stat : prior?.stat;
  const damage = typeof info.damage === 'string' && /^\d{0,2}d\d{1,3}(?:[+-]\d{1,3})?$/i.test(info.damage.trim()) ? info.damage.trim() : prior?.damage;
  // 带「清醒锚点」那种效果的物品：tags / autoBlock / activeUse 也要留住，不然引擎认不出它。
  const tags = (Array.isArray(info.tags) ? info.tags : prior?.tags ?? [])
    .filter(t => typeof t === 'string' && t.trim()).map(t => t.trim().slice(0, 20)).slice(0, 12);
  const autoBlock = info.autoBlockStatus === true || prior?.autoBlock === true;
  const activeUse = Boolean(info.activeUse) || prior?.activeUse === true;
  state.itemMeta = { ...state.itemMeta, [name]: { category, desc, key, ...(stat ? { stat } : {}), ...(damage ? { damage } : {}),
    ...(tags.length ? { tags } : {}), ...(autoBlock ? { autoBlock: true } : {}), ...(activeUse ? { activeUse: true } : {}) } };
}

function addTitle(player, title) {
  if (typeof title !== 'string') return false;
  const name = title.trim().slice(0, 40);
  if (!name || player.titles.includes(name)) return false;
  player.titles.push(name);
  return true;
}

// 单个文件只保留最近一局。开桌现读，只将入选的名字、说明和称谓放入本局。
function carryLegacy(state) {
  try {
    const saved = JSON.parse(readFileSync(LEGACY_FILE, 'utf8'));
    if (!Array.isArray(saved?.items)) throw Error('遗产格式不符');
    // 遗产只认同一个世界：上局是别的世界（或更早没记 worldId 的柳谷档）就不带进来。
    if (typeof saved.worldId === 'string' && saved.worldId && state.worldId && saved.worldId !== state.worldId) return;
    for (const entry of saved.items) {
      if (entry?.category !== '纪念物' || entry.key === false || typeof entry.desc !== 'string' || !entry.desc.trim()) continue;
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      const owner = state.players.find(p => p.role === (entry.role ?? 'human'));
      if (!name || !owner) continue;
      if (!owner.inventory.includes(name)) owner.inventory.push(name);
      rememberItem(state, name, { ...entry, key: true });
    }
    for (const player of state.players) {
      const titles = saved.titles?.[player.role];
      if (Array.isArray(titles)) for (const title of titles) addTitle(player, title);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') state.message = '上局遗产读取失败，本局按初始背包开场。';
  }
}

async function saveLegacy(state, gm, events) {
  const temp = new URL('./legacy-' + randomBytes(12).toString('hex') + '.tmp', LEGACY_FILE);
  try {
    const items = [];
    const titles = {};
    for (const player of state.players) {
      titles[player.role] = player.titles;
      for (const name of new Set(player.inventory)) {
        const meta = Object.hasOwn(state.itemMeta, name) ? state.itemMeta[name] : null;
        if (meta?.key !== true || meta.category !== '纪念物' || !meta.desc?.trim()) continue;
        items.push({ name, category: meta.category, desc: meta.desc, role: player.role });
      }
    }
    const record = {
      roundId: state.artKey, worldId: state.worldId, scenario: state.scenario, endedAt: new Date().toISOString(),
      items, titles, note: (state.summary.highlight || gm.ending || '').slice(0, 160),
    };
    await writeFile(temp, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    await rename(temp, LEGACY_FILE);
  } catch (error) {
    await unlink(temp).catch(() => {});
    const warning = '本局遗产未能保存（' + (error.code || '写入失败') + '），请检查遗产文件。';
    state.summary.legacyWarning = warning;
    events.push(warning);
  }
}

export const GM_HELP =
  '写法：道具 <名字> 铁项圈 ／ 给 <名字> 铜铃｜纪念物｜能唤来旧友｜携带 ／ 拿走 <名字> 火把 ／ 血 <名字> +5 ／ 金 <名字> -3 ／ 线索 木马=托比亚斯削的 ／ ' +
  '传送 <名字> 酒窖 ／ 落脚 <名字> 二楼·<名字>的房间 ／ 布局 酒馆 加 后厨 东 灶台边堆着柴 ／ 方位 酒馆 吧台 北 ／ 坐标 酒馆 吧台 0.5 0.1 ／ 布局 酒馆 删 后厨 ／ ' +
  'NPC 玛塔 门口有人吗 ／ 场面 天边起了雷 ／ 造房间 back_alley 后巷 窄巷，尽头的门被钉死了 ／ ' +
  '连通 酒馆 北 集市广场 ／ 门 酒馆 西 一扇小木门 ／ 开门 酒馆 西 酒窖 ／ 遭遇 gray_wolf 2 ／ 结束战斗 ／ ' +
  '事件 ／ 事件 blackout ／ 衣服 <名字> 换成 一件灰斗篷 ／ 衣服 <名字> 还原 ／ ' +
  '叛变 <名字> ／ 叛变 无 ／ 拒绝 <名字> ／ 锚点 <名字> 撕开 ／ 转赠 锚点 <名字> ／ ' +
  '任务 ／ 任务 完成 <任务 id> ／ 任务 没成 <任务 id> ／ 任务 推翻 <任务 id> ／ 任务 重开 <任务 id>';

// 玩家直接问裁判一句：不走动作、不推回合，只要一段回答。
export function askRulesNow(settings = gmSettings()) {
  const [lo, hi] = askLength(settings);
  return ASK_RULES.replace('__ASK_LEN__', '场面 ' + lo + ' 到 ' + hi + ' 字');
}

const ASK_RULES = '【怎么回】这不是一步动作，不消耗回合，也不用推剧情。这是裁判在桌边直接回你话，不是写小说：分句分段，每段两三句，别写成一整段散文墙；有人开口就用「」，不要第三人称转述。玩家问的是戏外的事（接下来该怎么做、能不能透露点、这个规则怎么算），就直接用人话答，不加任何标记（不要写「（戏外）」这类字样），也不掺戏里的描写和场面。仍然只回那个 JSON 对象。要改屋里的分区就照这个形状写：{"scene":"一段场面","layout":[{"room":"tavern","add":"后厨","dir":"east","note":"灶台边堆着柴"}]}；删掉一块写 {"room":"tavern","remove":"后厨"}；要归到某一区域就带 zone（一楼／楼上／地窖），例如 {"room":"tavern","add":"客房","zone":"楼上"}；把几块并成一块写 {"room":"tavern","merge":["楼上左手那间","楼上右手那间"],"into":"楼上客房","note":"两人同住"}——merge 里列的旧块会真的被删掉，into 那块若已有就改备注、没有就新建。说「合并」「并成一间」「不再分两间」时必须用 merge，只 add 一块新的、旧的留着，地图上就还是好几块。__ASK_LEN__：能办到就在场面里办到（要开新屋就给 newRooms，要在屋里分出一块就给 layout，要改东西就照原格式给 items、status、flags、hp、npcs、outfits、event），办不到就直说办不到、为什么。提到的是屋里的一块（后厨、二楼某间客房、柜台后面），不是新地方，就用 layout 加到那间屋上——不要用 newRooms 造新房间，也不要只记成线索。别替两位玩家做决定，也别替他们说话。玩家要你摆一场战斗（比如「遭遇 gray_wolf」）时，在返回的 JSON 里加 combat:{\"spawnMobs\":[\"模板id\"]}，怪物会真的进来；命中、伤害、扣血由引擎算，别只在 scene 里写它进来了。要给人挂临时状态（手抖、警惕、被信、受伤）写 status：[{"actor":"名字","add":{"name":"手抖","kind":"debuff","note":"一句说明","rounds":2}}]（kind 只用 buff/debuff；撤掉写 {"actor":"名字","remove":"手抖"}）；要凭空让新角色上场写 npcs：[{"name":"醉汉","desc":"一句话描写","room":"房间 id"}]（每轮最多两位，room 省略就落到玩家所在的屋）；玩家的话让戏里真出了事（怪物进来、有人闯门、东西变了、出状况），把这段戏写在 event:{\"title\":\"遭遇\",\"text\":\"…\"} 里，a 只留回答他的那句；只是回答、没让世界变化的话，全写进 scene 就行。再一条：玩家要「给个 buff／效果／好处」时，那就归你管——写 status，kind 用 buff，rounds 写持续几轮（例：{\"actor\":\"名字\",\"add\":{\"name\":\"餍足\",\"kind\":\"buff\",\"note\":\"身上暖着，睡得好\",\"rounds\":3}}）。那件事本身没有按钮，写在 scene 里就行，不用另造动作。凡你能用 items、status、hp、titles、flags、npcs、event、layout、newRooms、combat 办到的，就直接办，别回「系统不给」「我没有权限」「不该去做」「做不到」这类话。要让人转向对立，写 betray:{\"seat\":\"名字\",\"reason\":\"缘由\"}（seat 写名字或 0/1，只写还没转向的那位）；要让什么势力向某位发招揽（诱降、开条件、递话），写 tempt:{\"seat\":\"名字\",\"offer\":\"条件一句话\",\"text\":\"那段原话\"}——只落一张招揽卡，不改状态。';

function findPlayer(state, word) {
  const name = String(word ?? '').trim();
  if (!name) return null;
  return state.players.find(p => p.name === name) ?? state.players.find(p => p.name.includes(name)) ?? null;
}

function findRoom(state, word) {
  const key = String(word ?? '').trim().toLowerCase();
  const table = roomsOf(state);
  if (table[key]) return key;
  const hit = Object.entries(table).find(([, r]) => r.name === word || r.name.includes(word));
  return hit?.[0] ?? null;
}

function applyGmNote(state, body) {
  const text = String(body ?? '').trim();
  if (!text) throw Error('GM 手记是空的，写一句要改什么。');
  const parts = text.split(/[\s，,]+/).filter(Boolean);
  const verb = parts[0];
  const rest = parts.slice(1);
  const ok = message => ({ notes: [message] });

  switch (verb) {
    case '帮助': case 'help':
      return ok(GM_HELP);
    case '事件': {
      const word = text.slice(verb.length).replace(/^[\s，,]+/, '');
      if (!word) {
        if (!state.worldEvents.length) return ok('这个世界没有环境事件池。');
        const list = state.worldEvents.map(e => e.id + ' ' + e.title + (state.usedEvents.includes(e.id) ? '（已用）' : ''));
        return ok('可用的环境事件：' + list.join('、'));
      }
      const event = state.worldEvents.find(e => e.id === word) ?? state.worldEvents.find(e => e.title === word);
      if (!event) return ok('没有这个环境事件：' + word);
      if (state.envEvent) return ok('环境事件「' + state.envEvent.title + '」还没结算，本轮不能再放。');
      // 点名可以重用旧事件，和自动抽取一样，等裁判接受后再记为已用。
      placeEnvEvent(state, event);
      return ok('环境事件「' + event.title + '」已落下。');
    }
    case '道具': case '给': {
      const player = findPlayer(state, rest[0]);
      const [head, category, desc, flag, ...extra] = text.split(/[|｜]/).map(s => s.trim());
      const item = head.split(/[\s，,]+/).slice(2).join(' ').slice(0, 20);
      if (!player || !item) throw Error('写法：道具 <名字> 铁项圈');
      if (category != null && !ITEM_CATEGORIES.includes(category)) throw Error('分类可选：' + ITEM_CATEGORIES.join('、'));
      if (category === '纪念物' && !desc) throw Error('纪念物需要一句说明。');
      if (extra.length || (flag && (flag !== '携带' || category !== '纪念物'))) throw Error('只有纪念物可以标记「携带」。');
      if (!player.inventory.includes(item)) player.inventory.push(item);
      rememberItem(state, item, category ? { category, desc, key: flag === '携带' } : {});
      return ok(player.name + ' 拿到「' + item + '」');
    }
    case '拿走': {
      const player = findPlayer(state, rest[0]);
      const item = rest.slice(1).join(' ').trim().slice(0, 20);
      if (!player || !item) throw Error('写法：拿走 <名字> 火把');
      const at = player.inventory.indexOf(item);
      if (at < 0) throw Error(player.name + ' 身上没有「' + item + '」。');
      player.inventory.splice(at, 1);
      return ok(player.name + ' 失去了「' + item + '」');
    }
    case '血': case 'hp': {
      const player = findPlayer(state, rest[0]);
      const delta = Number(String(rest[1] ?? '').replace(/[^\d+-]/g, ''));
      if (!player || !Number.isFinite(delta)) throw Error('写法：血 <名字> +5（负数就是掉血）');
      const before = player.hp;
      player.hp = Math.max(0, Math.min(player.maxHp, player.hp + delta));
      player.combatFlags.downed = isDown(player);
      return ok(player.name + ' HP ' + before + ' → ' + player.hp);
    }
    case '金': {
      const player = findPlayer(state, rest[0]);
      const delta = Number(String(rest[1] ?? '').replace(/[^\d+-]/g, ''));
      if (!player || !Number.isFinite(delta)) throw Error('写法：金 <名字> +10');
      player.gold = Math.max(0, player.gold + delta);
      return ok(player.name + ' 的钱变成 ' + player.gold);
    }
    case '线索': {
      const body2 = rest.join(' ').trim();
      const cut = body2.indexOf('=');
      const key = (cut >= 0 ? body2.slice(0, cut) : body2.split(/\s/)[0] ?? '').trim().slice(0, 20);
      const value = (cut >= 0 ? body2.slice(cut + 1) : body2.slice(key.length)).trim().slice(0, 60);
      if (!key) throw Error('写法：线索 木马=托比亚斯削的');
      state.flags[key] = value;
      return ok('线索记下：' + key + (value ? '（' + value + '）' : ''));
    }
    case '衣服': case '服装': {
      const player = findPlayer(state, rest[0]);
      const tail = rest.slice(1).join(' ').trim();
      if (!player || !tail) throw Error('写法：衣服 <名字> 换成 一件灰斗篷 ／ 衣服 <名字> 还原');
      state.outfits ??= {};
      if (tail === '还原' || tail === '重置' || tail === '恢复') {
        delete state.outfits[player.role];
        return ok(player.name + ' 换回世界包给的那身');
      }
      const text = tail.replace(/^换(成|上|为|回)?\s*/, '').trim().slice(0, 200);
      if (text.length < 2) throw Error('要写清换成什么，比如：衣服 小幽 换成 一件灰斗篷');
      state.outfits[player.role] = text;
      return ok(player.name + ' 换成了「' + text + '」');
    }
    case '传送': {
      const player = findPlayer(state, rest[0]);
      const room = findRoom(state, rest.slice(1).join(' '));
      if (!player || !room) throw Error('写法：传送 <名字> 酒窖');
      const before = roomsOf(state)[player.room]?.name ?? player.room;
      player.room = room;
      return ok(player.name + ' 从' + before + '挪到了' + roomsOf(state)[room].name);
    }
    case 'NPC': case 'npc': {
      const name = rest[0];
      const line = rest.slice(1).join(' ').trim().slice(0, 120);
      if (!name || !line) throw Error('写法：NPC 玛塔 门口有人吗');
      state.gmSaid = [...(state.gmSaid ?? []), { who: String(name).slice(0, 12), line }].slice(-6);
      return ok(name + '：「' + line + '」');
    }
    case '场面': {
      const line = text.slice(text.indexOf('场面') + 2).trim().slice(0, 400);
      if (!line) throw Error('写法：场面 天边起了雷');
      state.gmSceneLog = [...(state.gmSceneLog ?? []), line].slice(-3);
      state.narrative = [state.narrative, line].filter(Boolean).join('\n\n');
      return ok('场面补了一段');
    }
    case '布局': {
      const room = findRoom(state, rest[0]);
      const action = String(rest[1] ?? '').trim();
      if (!room) throw Error('写法：布局 <屋> 加 二楼·<名字>的房间 门牌上刻着旧货号');
      const table = roomsOf(state);
      if (action === '清空') {
        table[room].spots = [];
        for (const p of state.players) if (p.room === room) p.spot = null;
        return ok(table[room].name + ' 的分区清空了');
      }
      const spots0 = table[room].spots ?? (table[room].spots = []);
      const atSpot = name => spots0.findIndex(s => s.name === name || s.id === name || sameSpot(s.name, name));
      if (action === '删' || action === '去掉') {
        const names = rest.slice(2).map(x => String(x ?? '').trim()).filter(Boolean);
        if (!names.length) throw Error('写法：布局 <屋> 删 二楼·<名字>的房间');
        const gone = [];
        const miss = [];
        for (const name of names) {
          const at = atSpot(name);
          if (at >= 0) {
            const [removed] = spots0.splice(at, 1);
            for (const p of state.players) if (p.room === room && p.spot === removed.id) p.spot = null;
            gone.push(removed.name);
          }
          else miss.push(name);
        }
        if (!gone.length) throw Error(table[room].name + ' 里没有「' + miss.join('、') + '」这一块。');
        return ok(table[room].name + ' 去掉了：' + gone.join('、') + (miss.length ? '（没找到：' + miss.join('、') + '）' : ''));
      }
      const name = String(rest[2] ?? '').trim().slice(0, 14);
      if (!name) throw Error('写法：布局 <屋> 加 二楼·<名字>的房间 门牌上刻着旧货号');
      if (action !== '加' && action !== '新增') throw Error('布局 后面写「加」或「删」：布局 酒馆 加 后厨 灶台边堆着柴');
      // 可选：名字后面紧跟一个方位词（东／西北／中…），其余算备注。
      const tail = rest.slice(3);
      const dir = normDir(tail[0]);
      const note = String((dir ? tail.slice(1) : tail).join(' ')).trim().slice(0, 60);
      if (spots0.some(s => sameSpot(s.name, name))) throw Error(table[room].name + ' 里已经有「' + name + '」了。');
      if (zoneFull(spots0, guessZone(name))) throw Error(table[room].name + ' 的「' + guessZone(name) + '」已经 12 块，满了，先删掉几块旧的。');
      const added = normSpots([{ name, note, dir }], spots0).slice(spots0.length)[0];
      spots0.push(added);
      return ok(table[room].name + ' 多了一块：' + added.name);
    }
    case '坐标': {
      const room = findRoom(state, rest[0]);
      const name = String(rest[1] ?? '').trim();
      const x = normXY(rest[2]);
      const y = normXY(rest[3]);
      if (!room || !name || x === null || y === null) {
        throw Error('写法：坐标 酒馆 吧台 0.5 0.1（0~1 的小数，左上角是 0,0；写 50 也算 50%）');
      }
      const table = roomsOf(state);
      const spots0 = table[room].spots ?? (table[room].spots = []);
      const at = spots0.findIndex(s => s.name === name || s.id === name || sameSpot(s.name, name));
      if (at < 0) throw Error(table[room].name + ' 里没有「' + name + '」这一块。');
      const zone = spots0[at].zone || guessZone(spots0[at].name);
      if (spots0.some((s, i) => i !== at && (s.zone || guessZone(s.name)) === zone && s.x === x && s.y === y)) {
        throw Error('这一层的这个位置已经有块了。');
      }
      spots0[at].x = x;
      spots0[at].y = y;
      return ok(table[room].name + '·' + spots0[at].name + ' 挪到了 (' + x + ', ' + y + ')');
    }
    case '方位': {
      const room = findRoom(state, rest[0]);
      const name = String(rest[1] ?? '').trim();
      const dir = normDir(rest[2]);
      if (!room) throw Error('写法：方位 酒馆 吧台 北');
      if (!name || !dir) throw Error('写法：方位 酒馆 吧台 北（北／南／东／西／东北／西北／东南／西南／中）');
      const table = roomsOf(state);
      const spots0 = table[room].spots ?? (table[room].spots = []);
      const at = spots0.findIndex(s => s.name === name || s.id === name || sameSpot(s.name, name));
      if (at < 0) throw Error(table[room].name + ' 里没有「' + name + '」这一块。');
      spots0[at].dir = dir;
      const moved = freeXY(spots0.filter(x => x !== spots0[at]), dir);
      spots0[at].x = moved.x;
      spots0[at].y = moved.y;
      return ok(table[room].name + '·' + spots0[at].name + ' 摆到了「' + dir + '」那一格');
    }
    case '区域': {
      const room = findRoom(state, rest[0]);
      const name = String(rest[1] ?? '').trim();
      const zone = normZone(rest[2]);
      if (!room) throw Error('写法：区域 <屋> 二楼·<名字>的房间 楼上');
      if (!name || !zone) throw Error('写法：区域 <屋> 二楼·<名字>的房间 楼上（一楼／楼上／地窖…）');
      const table = roomsOf(state);
      const spots0 = table[room].spots ?? (table[room].spots = []);
      const at = spots0.findIndex(s => s.name === name || s.id === name || sameSpot(s.name, name));
      if (at < 0) throw Error(table[room].name + ' 里没有「' + name + '」这一块。');
      if (zoneFull(spots0.filter(s => s !== spots0[at]), zone)) throw Error('「' + zone + '」已经 12 块，满了。');
      spots0[at].zone = zone;
      return ok(table[room].name + '·' + spots0[at].name + ' 归到「' + zone + '」');
    }
    case '落脚': {
      const player = findPlayer(state, rest[0]);
      if (!player) throw Error('写法：落脚 <名字> 吧台');
      const room = roomsOf(state)[player.room];
      const want = String(rest.slice(1).join(' ')).trim();
      if (!want) throw Error('写法：落脚 <名字> 吧台');
      const spot = (room?.spots ?? []).find(s => s.name === want || s.id === want);
      if (!spot) throw Error(player.name + ' 在' + (room?.name ?? player.room) + '，那间屋里没有「' + want + '」这一块。');
      player.spot = spot.id;
      return ok(player.name + ' 挪到了' + room.name + '·' + spot.name);
    }
    case '造房间': case '开房间': {
      const [id, name] = rest;
      if (!id || !name) throw Error('写法：造房间 back_alley 后巷 窄巷，尽头的门被钉死了');
      const head = id + ' ' + name;
      const at = text.indexOf(name) + name.length;
      const description = text.slice(at).trim();
      const notes = mergeRooms(state, [{
        id, name,
        description,
        from: state.players[state.current]?.room,
      }]);
      if (!notes.length) throw Error('这间屋造不出来（id 不合规或已经存在）。');
      return { notes };
    }
    case '连通': {
      // 写法：连通 酒馆 北 集市广场 ／ 连通 酒馆 集市广场（自己挑一个空方向）
      const table = roomsOf(state);
      const a = findRoom(state, rest[0]);
      const maybeDir = dirWord(rest[1]);
      const hasDir = Boolean(maybeDir);
      const b = findRoom(state, hasDir ? rest.slice(2).join(' ') : rest.slice(1).join(' '));
      if (!a || !b || a === b) throw Error('写法：连通 酒馆 北 集市广场（两间已有的屋子）');
      if (Object.values(table[a].exits).includes(b)) throw Error(table[a].name + ' 和 ' + table[b].name + ' 本来就通着。');
      let dir = hasDir ? maybeDir : '';
      if (dir) {
        if (table[a].exits[dir]) throw Error(table[a].name + ' 的「' + (dirLabels[dir] ?? dir) + '」那边已经有出口了。');
        if (table[a].doors?.[dir]) throw Error(table[a].name + ' 的「' + (dirLabels[dir] ?? dir) + '」那边还有一扇没探明的门，先别硬打通。');
        if (table[b].exits[BACK_DIR[dir]]) throw Error(table[b].name + ' 的反方向已经被占了。');
      } else {
        dir = DIRECTIONS.find(d => !table[a].exits[d] && !table[a].doors?.[d] && !table[b].exits[BACK_DIR[d]]) ?? '';
        if (!dir) throw Error(table[a].name + ' 四面都有出口了，指定一个方向试试。');
      }
      table[a].exits[dir] = b;
      table[b].exits[BACK_DIR[dir]] = a;
      return ok('打通了：' + table[a].name + '往' + (dirLabels[dir] ?? dir) + ' → ' + table[b].name);
    }
    case '门': {
      // 写法：门 酒馆 西 一扇小木门（没探明、还没进去过的门）
      const room = findRoom(state, rest[0]);
      const dir = dirWord(rest[1]);
      if (!room || !DIRECTIONS.includes(dir)) throw Error('写法：门 酒馆 西 一扇小木门');
      const table = roomsOf(state);
      if (table[room].exits[dir]) throw Error(table[room].name + ' 的「' + (dirLabels[dir] ?? dir) + '」已经是出口了。');
      if (table[room].doors?.[dir]) throw Error(table[room].name + ' 的「' + (dirLabels[dir] ?? dir) + '」已经有一扇门了。');
      const label = rest.slice(2).join(' ').trim().slice(0, 12) || '一扇门';
      table[room].doors = { ...(table[room].doors ?? {}), [dir]: { label } };
      return ok(table[room].name + '往' + (dirLabels[dir] ?? dir) + '多了一扇门：' + label);
    }
    case '开门': {
      // 写法：开门 酒馆 西 酒窖（把一扇门开成通往已有屋子的出口）
      const room = findRoom(state, rest[0]);
      const dir = dirWord(rest[1]);
      const to = findRoom(state, rest.slice(2).join(' '));
      if (!room || !DIRECTIONS.includes(dir) || !to || to === room) throw Error('写法：开门 酒馆 西 酒窖');
      const table = roomsOf(state);
      if (!table[room].doors?.[dir]) throw Error(table[room].name + '往' + (dirLabels[dir] ?? dir) + '没有一扇门。');
      if (table[room].exits[dir]) throw Error(table[room].name + ' 的「' + (dirLabels[dir] ?? dir) + '」已经是出口了。');
      const back = table[to].exits[BACK_DIR[dir]];
      if (back && back !== room) throw Error(table[to].name + ' 的反方向已经被占了。');
      table[room].exits[dir] = to;
      table[to].exits[BACK_DIR[dir]] ??= room;
      delete table[room].doors[dir];
      return ok('门开了：' + table[room].name + '往' + (dirLabels[dir] ?? dir) + ' → ' + table[to].name);
    }
    case '遭遇': case '遭遇战': {
      const tplId = String(rest[0] ?? '').trim();
      if (!tplId) throw Error('写法：遭遇 gray_wolf（一次最多 3 只）');
      const logs = [];
      const added = spawnMob(state, tplId, Math.min(3, Math.max(1, Number(rest[1]) || 1)), logs);
      if (!added) throw Error('没有这种怪：' + tplId + '。这个世界里有：' + (Object.keys(state.creatures ?? {}).join('、') || '（没有怪物表）'));
      return { notes: logs };
    }
    case '结束战斗': case '平息': {
      if (!state.combat) throw Error('现在没有在打。');
      state.combat = null;
      for (const p of state.players) if (p.combatFlags) { p.combatFlags.defending = false; p.combatFlags.guarding = null; p.combatFlags.exposed = false; }
      return ok('战斗结束。');
    }
    case '叛变': case '反水': {
      const word = rest[0];
      if (!word) throw Error('写法：叛变 <名字>（要收回就写 叛变 无）');
      if (['无', '和好', '取消', '收回', '解除'].includes(word)) {
        if (!hostileSeats(state).length) return ok('本来就没人转向对立。');
        const names = hostileSeats(state).map(i => seatLabel(state, i)).join('、');
        state.betrayedSeats = [];
        grantEchoResonance(state);
        return ok(names + ' 不再是对立的——回到了这一边。');
      }
      const seat = resolveSeat(state, word);
      if (seat == null) throw Error('认不出这个席位：' + word);
      state.betrayedSeats ??= [];
      if (state.betrayedSeats.includes(seat)) return ok(seatLabel(state, seat) + ' 已经在对立面了。');
      if (echoBetrayImmune(state)) return ok('回波共振把两人锁在一处——这一刻谁也没法被拉走。');
      state.betrayedSeats.push(seat);
      state.hadHandshakeOrBetrayal = true;
      return { notes: ['【反水】' + seatLabel(state, seat) + ' 转向了对立。'] };
    }
    case '拒绝': case '回绝': {
      const seat = resolveSeat(state, rest[0] ?? '');
      if (seat == null) throw Error('写法：拒绝 <名字>（那位当面回绝了磐石）');
      if (state.echoResonance === true) return ok('回波共振已经在身上了。');
      if (!grantEchoResonance(state) && state.echoResonance !== true) return ok('这局没带「回波护主」，回绝了也没有回波共振。');
      return { notes: ['【回波共振】' + seatLabel(state, seat) + ' 自己回绝了磐石的控制——这一局谁也不能被拉去对立，亲密也解锁了（档位仍随健康度走，不锁）'] };
    }
    case '锚点': {
      const player = findPlayer(state, rest[0]);
      const word = rest.slice(1).join(' ');
      if (!player || !/撕|用|开/.test(word)) throw Error('写法：锚点 <名字> 撕开');
      const notes = [];
      if (!useAnchor(state, player, state.players.indexOf(player), notes)) throw Error(player.name + ' 身上没有能撕开的清醒锚点。');
      return { notes };
    }
    case '转赠': case '转交': {
      const word = rest[0] ?? '';
      const target = findPlayer(state, rest.slice(1).join(' '));
      if (!word || !target) throw Error('写法：转赠 锚点 <名字>');
      const from = state.players.find(p => p !== target && (p.inventory ?? []).some(n => n === word || n.includes(word)));
      if (!from) throw Error('没有人身上有「' + word + '」。');
      const item = (from.inventory ?? []).includes(word) ? word : from.inventory.find(n => n.includes(word));
      if (target.inventory.includes(item)) return ok(target.name + ' 身上已经有一件了。');
      takeFromInventory(from, item);
      target.inventory.push(item);
      return ok(from.name + ' 把「' + item + '」递给了 ' + target.name);
    }
    case '任务': case 'quest': {
      const line = text.slice(verb.length).replace(/^[\s，,]+/, '').trim();
      const table = {
        完成: 'done', 成了: 'done', done: 'done',
        没成: 'failed', 失败: 'failed', failed: 'failed',
        推翻: 'overturned', overturned: 'overturned',
        重开: 'open', 进行中: 'open', open: 'open',
      };
      const label = { done: '完成', failed: '没成', overturned: '推翻', open: '进行中' };
      state.quests = questList(state, scenarioFor(state));
      const q0 = state.quests;
      if (!line) {
        if (!q0.length) return ok('这一局没有任务。');
        return ok('本局任务：' + q0.map(q => q.id + '「' + q.title + '」' + (label[q.state] ?? q.state)).join('、'));
      }
      const [word, ...idParts] = line.split(/[\s，,]+/).filter(Boolean);
      const next = table[word];
      const id = idParts.join(' ').trim();
      if (!next || !id) throw Error('写法：任务 完成 <任务 id>（也能写 没成／推翻／重开）');
      const q = q0.find(x => x.id === id) ?? q0.find(x => String(x.id).toLowerCase() === id.toLowerCase()) ?? q0.find(x => x.title && (x.title.includes(id) || id.includes(x.title)));
      if (!q) throw Error('没有这个任务：' + id + '；本局任务 id 是 ' + q0.map(x => x.id).join('、'));
      if (q.state === next) return ok('任务「' + q.title + '」已经是' + label[next] + '了。');
      const before = label[q.state] ?? q.state;
      q.state = next;
      q.note = next === 'open' ? '' : next === 'overturned' ? '原有证据已被推翻，原因待核实。' : 'GM 手记判定';
      delete q.candidates; delete q.pending; delete q.seenRound;
      return ok('任务「' + q.title + '」' + before + ' → ' + label[next]);
    }
    default:
      throw Error('认不出「' + verb + '」这条手记。发「帮助」看能写哪些。');
  }
}

function checkRules(state) {
  if (state?.schema !== schema) throw Error('这份存档不适用于双人跑团，请从对应游戏查看原对局。');
}

// 旧卡只补缺项，留住原来的分值、伤势和生命上限。读取视图不改存档。
function playerStats(player) {
  const defaults = player.role === 'whale' ? playerSeeds.whale.stats : playerSeeds.human.stats;
  return { ...defaults, ...player.stats };
}

// 旧档和手记都可能留下与血量不一致的标志。读取时以 HP 为准，不改原快照。
function isDown(player) {
  return player?.hp == null ? player?.combatFlags?.downed === true : player.hp <= 0;
}

// 反水：哪些席位转向了对立面。存席位下标，不放进 combatFlags——那个每轮开头会被洗掉。
function hostileSeats(state) {
  return Array.isArray(state?.betrayedSeats) ? state.betrayedSeats.filter(i => Number.isInteger(i)) : [];
}
function isHostile(state, seat) {
  return hostileSeats(state).includes(seat);
}
function seatLabel(state, seat) {
  return state?.players?.[seat]?.name ?? ('座位 ' + seat);
}
function resolveSeat(state, value) {
  const players = state?.players ?? [];
  if (typeof value === 'number' && Number.isInteger(value) && players[value]) return value;
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const byRole = { human: 'human', whale: 'whale', 人: 'human', 人席: 'human', 鲸: 'whale', 鲸席: 'whale' }[raw];
  if (byRole) {
    const i = players.findIndex(p => p.role === byRole);
    return i >= 0 ? i : null;
  }
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return players[n] ? n : null;
  }
  const hit = players.findIndex(p => p.name === raw || String(p.name).split(/[（(]/)[0].trim() === raw);
  return hit >= 0 ? hit : null;
}

// 清醒锚点：包里带着它，干扰类状态自动挡一次；也能主动撕开（离线静默）。
function anchorMeta(state, name) {
  const meta = state?.itemMeta?.[name];
  return meta && typeof meta === 'object' ? meta : null;
}
function anchorInInventory(state, player) {
  return (player?.inventory ?? []).find(n => anchorMeta(state, n)?.autoBlock === true) ?? null;
}
function takeFromInventory(player, name) {
  const at = (player?.inventory ?? []).indexOf(name);
  if (at >= 0) player.inventory.splice(at, 1);
  return at >= 0;
}
function isInterferenceStatus(state, anchor, status) {
  const tags = anchorMeta(state, anchor)?.tags;
  if (!Array.isArray(tags) || !tags.length) return false;
  const hay = [status?.name, status?.note].filter(Boolean).join(' ');
  return tags.some(tag => typeof tag === 'string' && tag.trim() && hay.includes(tag.trim()));
}
function useAnchor(state, player, seat, log) {
  const at = (player?.inventory ?? []).findIndex(n => anchorMeta(state, n)?.activeUse === true);
  if (at < 0) return false;
  const anchor = player.inventory[at];
  takeFromInventory(player, anchor);
  const before = Array.isArray(player.status) ? player.status.length : 0;
  if (Array.isArray(player.status)) player.status = player.status.filter(item => !isInterferenceStatus(state, anchor, item));
  const cleared = before - (Array.isArray(player.status) ? player.status.length : 0);
  const inCombat = Boolean(state.combat && (state.combat.mobs ?? []).some(m => m.hp > 0));
  if (inCombat) {
    state.combat.silence ??= {};
    state.combat.silence[seat] = { untilRound: (state.round ?? 0) + 2, anchor };
    echoApplyAnchorBoost(state, seat, log);
    ensureEchoShield(state, log);
  } else {
    state.silence = { seat, untilRound: (state.round ?? 0) + 1, anchor };
  }
  log.push('【离线静默】' + player.name + ' 撕开了' + anchor + '——贴片亮了一下，这一段里他暂时听不见那些杂音'
    + (cleared ? '（清掉干扰 ' + cleared + ' 条）' : '')
    + (inCombat ? '，持续到第 ' + state.combat.silence[seat].untilRound + ' 轮' : ''));
  return true;
}

function copyForAction(previous) {
  const state = structuredClone(previous);
  worldOf(state);
  state.itemMeta ??= {};
  state.combat ??= null;
  state.creatures ??= {};
  state.nextMobSeq ??= 1;
  state.betrayedSeats ??= [];
  for (const p of state.players) {
    p.shield ??= 0;
    p.titles ??= [];
    p.combatFlags = { defending: false, guarding: null, exposed: false, ...p.combatFlags, downed: isDown(p) };
    const stats = playerStats(p);
    if (state.gmChanges && Object.keys(stats).some(key => !Object.hasOwn(p.stats ?? {}, key))) {
      state.gmChanges.push(p.name + ' 属性补全 ' + JSON.stringify(stats));
    }
    p.stats = stats;
  }
  return state;
}

function statModifier(score) {
  return Math.floor((score - 10) / 2);
}

// 玩家名：门厅里能自己填，留空就用世界包里那个。1–12 个字，不带控制字符。
export function cleanPlayerName(value) {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name) return '';
  if (Array.from(name).length > 12) throw Error('名字最多 12 个字');
  if (!/[\p{L}\p{N}]/u.test(name)) throw Error('名字里至少得有一个字');
  return name;
}

function seedPlayer(seed, role, name, room = startingRoom) {
  const hp = 10 + seed.stats.力;
  return {
    role,
    name,
    hp,
    maxHp: hp,
    hpFromStrength: true,
    stats: { ...seed.stats },
    inventory: [...seed.inventory],
    titles: [],
    status: [],
    gold: seed.gold,
    room,
    combatFlags: { downed: false, defending: false, guarding: null, exposed: false },
  };
}

export function lobbySettings(raw, pack, cards) {
  const settings = readGameSettings(true, raw, pack);
  // 每个世界记一个上次选的剧本（worldPicks）；没有就退回全局 scenario，再不认就取第一条。
  const pick = raw?.worldPicks?.[pack.id];
  if (typeof pick === 'string' && cards.some(card => card.id === pick)) settings.scenario = pick;
  if (!cards.some(card => card.id === settings.scenario)) settings.scenario = cards[0]?.id ?? '';
  return settings;
}

// 门厅记住上一次选的世界和剧本：下次开门厅直接落在那里。
async function rememberLobby(world, scenarioId = '') {
  try {
    const raw = readGameConfig();
    const picks = raw.worldPicks && typeof raw.worldPicks === 'object' && !Array.isArray(raw.worldPicks) ? { ...raw.worldPicks } : {};
    if (scenarioId) picks[world] = scenarioId;
    const next = { ...raw, world };
    if (scenarioId) next.scenario = scenarioId;
    if (Object.keys(picks).length) next.worldPicks = picks;
    await writeFile(GAME_SETTINGS, JSON.stringify(next, null, 2) + '\n', 'utf8');
  } catch { /* 记不住也不影响这一局 */ }
}

function lobbyData(seating, world, draft = null, prev = null) {
  const raw = readGameConfig();
  const pack = loadWorld(world ?? configuredWorldId(raw));
  const { cards, rooms: roomNames } = lobbyCatalog(pack);
  const settings = lobbySettings(raw, pack, cards);
  // 名字优先级：门厅这次填的 > 这张门厅上次用的 > 平台人格名 > 世界包里的种子名。
  // 门厅刷新会把草稿再带一遍，所以没填名字时不能把已经改好的名字冲回去。
  const human = cleanPlayerName(draft?.humanName) || cleanPlayerName(prev?.human) || pack.seeds.human.name;
  const players = [{ name: human, role: 'human' }];
  if (seating?.inviteWhale !== false) {
    const whale = cleanPlayerName(draft?.whaleName) || cleanPlayerName(prev?.whale)
      || String(seating?.personaName ?? '').trim() || pack.seeds.whale.name;
    players.push({ name: whale, role: 'whale' });
  }
  const snapshot = worldOf({ worldId: pack.id, worldArt: snapshotWorldArt(pack.worldArt), npcs: pack.npcs });
  return { players, ...snapshot, rooms: pack.rooms, seeds: pack.seeds, roomNames, scenarios: cards, settings };
}

export function newGame(seating = {}, seed = randomBytes(4).readUInt32LE()) {
  const data = lobbyData(seating, seating?.world);
  return { schema, phase: 'lobby', seed, seating, artKey: randomBytes(16).toString('hex'), ...data,
    current: 0, round: 1, finished: false, draft: null };
}

async function begin(lobby, key, payload) {
  if (key !== 'lobby-refresh' && !key.startsWith('begin-')) throw Error('请从门厅选择剧本');
  const draft = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  if (draft.resume) return resumeTable(lobby, draft, key);
  const selected = draft.world ?? lobby.settings?.world ?? lobby.worldId ?? defaultWorldId();
  if (key === 'lobby-refresh') {
    const prev = lobby.players?.some(p => p.role === 'human')
      ? { human: lobby.players.find(p => p.role === 'human')?.name, whale: lobby.players.find(p => p.role === 'whale')?.name }
      : null;
    const refreshed = { ...lobby, artKey: lobby.artKey ?? randomBytes(16).toString('hex'), ...lobbyData(lobby.seating, selected, draft, prev) };
    await rememberLobby(selected);
    return { state: refreshed, events: [] };
  }
  const card = lobby.scenarios.find(s => 'begin-' + s.id === key);
  if (!card) throw Error('这个剧本不属于这个世界');
  // 开局重新读包，按本世界的内置和自定剧本核对归属，此后只看该桌的快照。
  const pack = loadWorld(selected);
  const picked = getScenario(card.id, pack);
  const game = tableOptions(lobby.settings, draft, picked, TONE_LINES, CLOCK_PHASES, pack);
  const state = startTable(lobby, game, picked, pack, draft);
  const autoOpening = !picked.opening && (picked.synthesized === true || !Object.hasOwn(pack.scenarios, card.id));
  if (autoOpening) {
    const tail = buildTail({ ...state, acts: [] });
    const roam = picked.id === 'unlimited';
    const ask = roam
      ? '【开场】这是漫游档，没有案子，也没有时限。写第一幕：人在哪儿、这会儿在做什么、这间屋子是什么样子、谁在场。' +
        '把气氛铺开就够了，别凭空造一个案子出来，也别催他们做事。' +
        '不透露内情（details 里那些话一个字都不许漏），不替玩家行动、不替他们说话，不结算回合。'
      : '【开场】按剧本引子写第一幕，地点是' + state.rooms[game.startRoom].name +
        '。第一段就要让人看得懂：这是哪儿、两个人这会儿在做什么、为什么到了这儿、眼下最要紧的是什么。' +
        '把该在场的 NPC 摆出来，让他们开口一两句，把事情的由头递到手上。' +
        '只铺设场面，不透露内情（details 里那些真相一个字都不许漏），不替玩家行动、不替他们说话，不结算回合。';
    const gm = await callGm(ask, { state, detail: state.gmDetail, tail });
    if (!gm.parsed || !gm.scene) throw Error('裁判没有写出开场，请再试一次');
    fillGmTokens(gm, state);
    state.narrative = gm.scene;
    state.npcLines = gm.npcLines;
  } else if (!picked.id.startsWith('custom_') && game.startRoom !== (picked.startingRoom || startingRoom)) {
    // 玩家把起点挑在了剧本开场屋以外的地方：不硬搬剧本那段开场，也不只甩一句屋子描述，
    // 让裁判就地写第一幕（地点是这个房间，由头照样递到手上）。失败就退回 startTable 里那句屋子描述。
    const spot = state.rooms[game.startRoom];
    const where = spot ? spot.name + '（' + (spot.description ?? '') + '）' : game.startRoom;
    const tail = buildTail({ ...state, acts: [] });
    const roam = picked.id === 'unlimited';
    const ask = roam
      ? '【开场】这是漫游档，没有案子，也没有时限。这一局从' + where + '开始：写第一幕，先写这间屋长什么样、两个人这会儿在这儿做什么、谁在场；把气氛铺开就够了，别凭空造一个案子出来，也别催他们做事。不透露内情，不替玩家行动、不替他们说话、不结算回合。'
      : '【开场】这一局从' + where + '开始，不在剧本原本那个开场地点。按剧本引子写第一幕：地点就写这间屋——它长什么样、两个人这会儿在这儿做什么；' +
      '剧本的由头要递到手上（比如有人来报信、叫他们去别处，或者他们正是在这儿听说了这件事），让人知道眼下最要紧的是什么。' +
      '把该在场的 NPC 摆出来，让他们开口一两句。只铺设场面，不透露内情（details 里那些真相一个字都不许漏），不替玩家行动、不替他们说话、不结算回合。';
    try {
      const gm = await callGm(ask, { state, detail: state.gmDetail, tail });
      if (gm.parsed && gm.scene) { fillGmTokens(gm, state); state.narrative = gm.scene; state.npcLines = gm.npcLines; }
    } catch { /* 退回屋子描述 */ }
  }
  await rememberLobby(pack.id, picked.id);
  return { state, events: ['开始《' + picked.title + '》'] };
}

const SNAP_ID = /^[0-9a-f]{16}$/;

// 读档不是回滚，是开新桌：快照整份当初始状态，局号换新、artKey 换新。
// 不走 seeds、不走 carryLegacy —— 背包、称号、线索、记忆簿都在快照里。
// 世界包就算删了也照样能翻：rooms / npcs / worldArt 全是快照自己的。
async function resumeTable(lobby, draft, key) {
  const snapId = String(draft.resume ?? '');
  if (!SNAP_ID.test(snapId)) throw Error('存档位编号不对');
  let rec;
  try {
    rec = JSON.parse(await readFile(new URL('../data/saves/' + snapId + '.json', import.meta.url), 'utf8'));
  } catch {
    throw Error('这份存档位读不了，可能已经删掉了');
  }
  if (rec?.id !== snapId || !rec.state || !Array.isArray(rec.state.players) || !rec.state.players.length) {
    throw Error('这份存档位读不了');
  }
  const state = structuredClone(rec.state);
  if (state.worldId && !listWorlds().some(w => w.id === state.worldId)) {
    throw Error('这个存档位的世界包已删除，装回原世界包才能继续。');
  }
  if (key !== 'begin-' + String(state.scenario ?? '')) throw Error('存档位和选的剧本对不上');
  state.schema = schema;
  state.phase = 'table';
  ensureEnvEvents(state);
  state.artKey = randomBytes(16).toString('hex');
  state.seating = lobby?.seating ?? state.seating;
  state.finished = false;
  state.ending = '';
  state.pending = [];
  state.current = 0;
  state.message = '';
  if (state.tableHint === undefined) state.tableHint = true;
  state.resumedFrom = { id: snapId, label: rec.label ?? '', matchId: rec.matchId ?? '', at: rec.savedAt ?? '' };
  const title = state.scenarioSnapshot?.title || state.scenario || '这一局';
  return { state, events: ['从存档位继续：《' + title + '》第 ' + (Number(state.round) || 1) + ' 轮'] };
}

function startTable(lobby, game, picked, pack, draft) {
  const { seeds: playerSeeds, startingRoom } = pack;
  const { seating, seed } = lobby;
  const inviteWhale = seating?.inviteWhale !== false;
  // 名字以门厅定下的为准，包里那套只是默认值。
  const nameOf = role => cleanPlayerName(Array.from(String(draft[role + 'Name'] ?? '').trim()).slice(0, 12).join(''))
    || cleanPlayerName(lobby.players?.find(p => p.role === role)?.name)
    || (role === 'whale' ? seating?.personaName?.trim() : '') || playerSeeds[role].name;
  const players = [seedPlayer(playerSeeds.human, 'human', nameOf('human'), game.startRoom)];
  if (inviteWhale) players.push(seedPlayer(playerSeeds.whale, 'whale', nameOf('whale'), game.startRoom));
  const state = {
    schema, phase: 'table', startRoom: game.startRoom, scenarioSnapshot: picked, tableHint: game.tableHint,
    artKey: lobby.artKey ?? randomBytes(16).toString('hex'),
    rulesVersion: 1,
    seed,
    scenario: picked.id,
    unlimited: picked.id === 'unlimited',
    vectorRecall: game.vectorRecall,
    tone: game.tone,
    worldId: pack.id, worldArt: snapshotWorldArt(pack.worldArt), npcs: pack.npcs,
    worldEvents: structuredClone(pack.events ?? []),
    usedEvents: [],
    envEvent: null,
    lastEventRound: 0,
    usage: newUsage(),
    gmHistory: [],
    useSideRules: true,
    memories: [],
    memoryDigest: '',
    lastUsage: null,
    round: 1,
    current: 0,
    finished: false,
    ending: '',
    rooms: pack.rooms,
    players,
    itemMeta: {},
    creatures: structuredClone(pack.creatures ?? {}),
    combat: null,
    betrayedSeats: [],
    hadHandshakeOrBetrayal: false,
    nextMobSeq: 1,
    pending: [],
    narrative: '',
    clock: game.clock,
    flags: {},
    clues: [],
    quests: questList({}, picked),
    readyToEnd: false,
    readyReason: '',
    endTone: '',
    moveCounts: Object.fromEntries(players.map(p => [p.name, 0])),
    ledger: {},
    log: [],
    seq: 0,
    trail: [],
  };
  state.worldBlock = buildWorldBlock({ rooms: state.rooms, npcs: state.npcs, roomId: game.startRoom });
  for (const [name, meta] of Object.entries(pack.items ?? {})) rememberItem(state, name, meta ?? {});
  for (const player of players) {
    for (const name of player.inventory) {
      rememberItem(state, name, { category: ['火把', '草药包'].includes(name) ? '消耗' : '工具' });
    }
  }
  if ((seating?.carryLegacy ?? game.carryLegacy) === true) carryLegacy(state);
  // 跨局遗物：门厅勾了、世界包里有、而且真的解锁过，才深拷贝进这一局的状态。
  state.relicDefs = Object.keys(pack.relics ?? {});
  if (draft?.relic === true && pack.relics?.[ECHO_ID] && players.length === 2 && echoUnlocked(pack.id)) {
    state.relics = { [ECHO_ID]: structuredClone(pack.relics[ECHO_ID]) };
  }
  for (const p of players) p.shield = 0;
  freezePrefix(state, picked);
  // 起始房间不是酒馆时，开场那句就别再写酒馆：用这间屋自己的样子起头。
  const scStart = picked.startingRoom || startingRoom;
  if (picked.id.startsWith('custom_')) {
    state.narrative = fillTokens(picked.opening, state);
  } else if (picked.opening && game.startRoom === scStart) {
    // 剧本自带的开场就写在它自己那间屋里；玩家从别处开局就别硬搬。
    state.narrative = fillTokens(picked.opening, state);
  } else if (game.startRoom !== startingRoom) {
    const spot = state.rooms[game.startRoom];
    if (spot) state.narrative = fillTokens('【' + spot.name + '】' + (spot.description ?? ''), state);
  }
  return Object.assign(state, bindArt(state));
}

// ---------- 动作 ----------

// ---------- 战斗：d20 对 AC，骰子和加减全在引擎算，裁判只写戏 ----------

const COMBAT_INTENTS = ['attack', 'feint', 'defend', 'guard', 'rescue', 'flee'];

function combatIntentOf(rawId) {
  const id = String(rawId ?? '');
  if (id === 'combat-attack-mate') return { intent: 'attack', target: 'mate' };
  if (id === 'combat-appeal') return { intent: 'appeal' };
  if (id === 'combat-use-anchor') return { intent: 'anchor' };
  if (id.startsWith('combat-attack-')) return { intent: 'attack', target: id.slice('combat-attack-'.length) };
  const rest = id.startsWith('combat-') ? id.slice('combat-'.length) : '';
  if (COMBAT_INTENTS.includes(rest)) return { intent: rest };
  return null;
}

export function spawnMob(state, templateId, count = 1, log = []) {
  const tpl = state.creatures?.[templateId];
  if (!tpl || typeof tpl.hp !== 'number' || typeof tpl.ac !== 'number') return null;
  const room = state.players?.[state.current]?.room ?? state.players?.[0]?.room ?? null;
  state.combat ??= { room, mobs: [] };
  state.combat.mobs ??= [];
  state.nextMobSeq ??= 1;
  const added = [];
  for (let i = 0; i < Math.min(4, Math.max(1, count)); i += 1) {
    const uid = templateId + '_' + state.nextMobSeq++;
    const mob = { uid, templateId, name: tpl.name ?? templateId, hp: tpl.hp, maxHp: tpl.hp, ac: tpl.ac };
    state.combat.mobs.push(mob);
    added.push(mob);
    log.push('【遭遇】' + mob.name + '（' + uid + '）扑了上来：HP ' + mob.hp + '，AC ' + mob.ac);
  }
  return added;
}

function weaponOf(state, player) {
  let best = null, bestScore = -1;
  for (const name of player.inventory ?? []) {
    const meta = state.itemMeta?.[name];
    if (!meta?.damage) continue;
    const m = /^(\d{0,2})d(\d{1,3})(?:([+-])(\d{1,3}))?$/i.exec(meta.damage);
    if (!m) continue;
    const score = Number(m[1] || 1) * (Number(m[2]) + 1) / 2 + (m[3] ? (m[3] === '-' ? -1 : 1) * Number(m[4]) : 0);
    if (score > bestScore) { bestScore = score; best = { name, stat: meta.stat ?? '力', damage: meta.damage }; }
  }
  return best ?? { name: '', stat: '力', damage: '1d4' };
}

function pickEnemyTarget(state, mob, designated, dmgDone) {
  if (designated) {
    const hit = state.players.find(p => p.name === designated);
    if (hit && !hit.combatFlags?.downed && !hit.combatFlags?.escaped) return hit;
  }
  let best = null, bestDmg = 0;
  for (const [seat, row] of dmgDone) {
    const p = state.players[seat];
    if (!p || p.combatFlags?.downed || p.combatFlags?.escaped) continue;
    const dmg = row[mob.uid] ?? 0;
    if (dmg > bestDmg) { bestDmg = dmg; best = p; }
  }
  if (best) return best;
  const pool = state.players.filter(p => !p.combatFlags?.downed && !p.combatFlags?.escaped);
  if (!pool.length) return null;
  pool.sort((a, b) => (a.hp / a.maxHp) - (b.hp / b.maxHp) || (b.stats.力 ?? 0) - (a.stats.力 ?? 0));
  return pool[0];
}

export function resolveCombat(state, acts, gmCombat, log = []) {
  for (const tplId of gmCombat?.spawnMobs ?? []) spawnMob(state, tplId, 1, log);
  if (!state.combat || !(state.combat.mobs ?? []).some(m => m.hp > 0)) { state.combat = null; return log; }
  for (const p of state.players) {
    p.combatFlags ??= {};
    p.combatFlags.downed = isDown(p);
    p.combatFlags.defending = false;
    p.combatFlags.guarding = null;
    p.combatFlags.exposed = false;
    p.combatFlags.escaped = false;
  }
  state.combat.appealUsed ??= {};
  ensureEchoShield(state, log);

  const mod = score => statModifier(score);
  const advActors = new Set();
  const dmgDone = new Map();
  const moves = acts.map(act => ({ seat: act.seat, action: act.action, ...(combatIntentOf(act.action) ?? {}) })).filter(m => m.intent);
  const order = { anchor: 0, defend: 1, guard: 1, feint: 2, rescue: 2, flee: 2, appeal: 2, attack: 3 };
  moves.sort((a, b) => (order[a.intent] ?? 3) - (order[b.intent] ?? 3));
  const attacked = new Map();
  for (const mv of moves) {
    if (mv.intent !== 'attack') continue;
    const list = attacked.get(mv.target) ?? [];
    list.push(mv.seat); attacked.set(mv.target, list);
  }

  for (const mv of moves) {
    const actor = state.players[mv.seat];
    if (!actor) continue;
    const flags = actor.combatFlags;
    if (mv.intent === 'anchor') {
      if (flags.downed) { log.push('（' + actor.name + ' 倒在地上，撕不开）'); continue; }
      if (!useAnchor(state, actor, mv.seat, log)) log.push('（' + actor.name + ' 身上没有能撕开的清醒锚点）');
      continue;
    }
    if (mv.intent === 'appeal') {
      const hostile = hostileSeats(state);
      if (!hostile.length) { log.push('（没有谁需要喊醒）'); continue; }
      if (flags.downed) { log.push('（' + actor.name + ' 倒在地上，喊不出声）'); continue; }
      state.combat.appealUsed ??= {};
      const usedRaw = state.combat.appealUsed[mv.seat];
      const used = usedRaw === true ? 1 : Number(usedRaw) || 0;
      const appealCfg = echoAppeal(state);
      if (used >= appealCfg.limit) { log.push('（' + actor.name + ' 这一场已经喊过' + (appealCfg.limit > 1 ? appealCfg.limit + ' 回了' : '一回了') + '）'); continue; }
      state.combat.appealUsed[mv.seat] = used + 1;
      const m = mod(actor.stats.魅 ?? 10) + appealCfg.bonus;
      const r = rollDice(echoAppealAdvantage(state, mv.seat) ? '2d20kh1' : '1d20', 12, m);
      if (!r) continue;
      const names = hostile.map(i => seatLabel(state, i)).join('、');
      const shown = '掷 ' + r.kept.join('/') + (m >= 0 ? '+' : '') + m + ' = ' + r.total + ' vs 12';
      if (r.success) {
        state.betrayedSeats = hostileSeats(state).filter(i => !hostile.includes(i));
        log.push('【喊醒】' + actor.name + ' ' + shown + '——' + names + ' 被拉回来了');
        if (grantEchoResonance(state)) log.push('【回波共振】' + names + ' 清醒过来，回波共振到手——这一局谁也不能被拉去对立，亲密也解锁了（档位仍随健康度走，不锁）');
      } else {
        log.push('【喊不醒】' + actor.name + ' ' + shown + '，没能把 ' + names + ' 拉回来');
      }
      continue;
    }
    if (mv.intent === 'defend') { flags.defending = true; log.push('【姿态】' + actor.name + ' 沉住气，摆出防御姿势（这一轮挨打吃劣势）'); continue; }
    if (mv.intent === 'guard') {
      const mate = state.players.find((p, seat) => seat !== mv.seat);
      flags.guarding = mate && !mate.combatFlags?.downed ? mate.name : null;
      log.push(flags.guarding ? '【援护】' + actor.name + ' 跨步挡在 ' + mate.name + ' 身前' : '（没有人需要挡这一下）');
      continue;
    }
    if (flags.downed && ['attack', 'feint', 'rescue'].includes(mv.intent)) {
      log.push('（' + actor.name + ' 倒在地上，这一下使不出来）');
      continue;
    }
    if (mv.intent === 'feint') {
      const mate = state.players.find((p, seat) => seat !== mv.seat);
      const m = mod(actor.stats.敏 ?? 10);
      const r = rollDice('1d20', 11, m);
      if (r?.success && mate) { advActors.add(mate.name); log.push('【佯攻】' + actor.name + ' 掷 ' + r.kept.join('/') + (m >= 0 ? '+' : '') + m + ' = ' + r.total + ' vs 11，晃开了敌人的注意——' + mate.name + ' 这一轮攻击有优势'); }
      else if (r) log.push('【佯攻落空】' + actor.name + ' 掷 ' + r.total + ' vs 11，没能引开敌人');
      continue;
    }
    if (mv.intent === 'rescue') {
      const mate = state.players.find((p, seat) => seat !== mv.seat);
      if (!mate?.combatFlags?.downed) { log.push('（没有人倒地，不用救）'); continue; }
      const rescueCfg = echoRescue(state, mv.seat);
      const m = mod(actor.stats.力 ?? 10);
      const r = rollDice(rescueCfg.advantage ? '2d20kh1' : '1d20', 10, m);
      if (r?.success) {
        mate.combatFlags.downed = false;
        const heal = (rollDice('1d4')?.total ?? 1) + rescueCfg.healBonus;
        mate.hp = Math.min(mate.maxHp, mate.hp + heal);
        log.push('【救起】' + actor.name + ' 把 ' + mate.name + ' 拉了起来（掷 ' + r.total + ' vs 10），' + mate.name + ' 回了 ' + heal + ' 点血（HP ' + mate.hp + '/' + mate.maxHp + '）');
      } else if (r) log.push('【扶不起来】' + actor.name + ' 掷 ' + r.total + ' vs 10，没能把 ' + mate?.name + ' 拉起来');
      continue;
    }
    if (mv.intent === 'flee') {
      const m = mod(actor.stats.敏 ?? 10) + echoFleeBonus(state, mv.seat);
      const r = rollDice('1d20', 12, m);
      if (r?.success) { flags.escaped = true; log.push('【脱身】' + actor.name + ' 甩开了敌人（掷 ' + r.total + ' vs 12）'); }
      else if (r) { flags.exposed = true; log.push('【脱身失败】' + actor.name + ' 没甩开（掷 ' + r.total + ' vs 12），背对着敌人，破绽大露'); }
      continue;
    }
    if (mv.intent === 'attack') {
      if (mv.target === 'mate') {
        const mateSeat = state.players.findIndex((p, seat) => seat !== mv.seat);
        const mate = state.players[mateSeat];
        if (!mate) { log.push('（这里没有别人可以打）'); continue; }
        if (!isHostile(state, mv.seat) && !isHostile(state, mateSeat)) {
          if (actor.role !== 'whale') { log.push('（没有人转向对立，这一下收住了手）'); continue; }
          if (echoBetrayImmune(state)) { log.push('【回波共振】' + actor.name + ' 刚要动手，那点低语被压了回去——没能转向'); continue; }
          state.betrayedSeats = [...hostileSeats(state), mv.seat];
          state.hadHandshakeOrBetrayal = true;
          log.push('【反水】' + actor.name + ' 自己转向了对立。');
        }
        if (mate.combatFlags?.downed) { log.push('（' + mate.name + ' 已经倒地了）'); continue; }
        const weapon = weaponOf(state, actor);
        const atkMod = mod(actor.stats[weapon.stat] ?? 10);
        const ac = 10 + mod(mate.stats.敏 ?? 10);
        const mode = mate.combatFlags?.defending ? '2d20kl1' : '1d20';
        const roll = rollDice(mode);
        const raw = roll.kept[0];
        const total = raw + atkMod;
        const crit = raw === 20;
        const hit = raw !== 1 && (crit || total >= ac);
        if (!hit) { log.push('【未命中】' + actor.name + ' 用' + (weapon.name || '徒手') + '朝 ' + mate.name + ' 招呼：掷 ' + roll.rolls.join('/') + (atkMod >= 0 ? '+' : '') + atkMod + ' = ' + total + ' vs AC ' + ac + (mate.combatFlags?.defending ? '（防御姿态）' : '')); continue; }
        let mateDmg = rollDice(weapon.damage)?.total ?? 0;
        if (crit) mateDmg += rollDice(weapon.damage)?.total ?? 0;
        mateDmg = Math.max(1, mateDmg + atkMod);
        mate.hp = Math.max(0, mate.hp - mateDmg);
        log.push('【' + (crit ? '暴击' : '命中') + '】' + actor.name + ' 用' + (weapon.name || '徒手') + '打中 ' + mate.name + '：掷 ' + roll.rolls.join('/') + (atkMod >= 0 ? '+' : '') + atkMod + ' = ' + total + ' vs AC ' + ac + (mate.combatFlags?.defending ? '（防御姿态）' : '') + '，伤 ' + mateDmg + '（' + mate.name + ' HP ' + mate.hp + '/' + mate.maxHp + '）');
        if (mate.hp === 0 && !mate.combatFlags.downed) {
          mate.combatFlags.downed = true;
          log.push('【倒地】' + mate.name + ' 撑不住倒下了');
        }
        continue;
      }
      const mob = (state.combat.mobs ?? []).find(x => x.uid === mv.target && x.hp > 0);
      if (!mob) { log.push('【挥空】' + actor.name + ' 要打的那只已经不在了'); continue; }
      const weapon = weaponOf(state, actor);
      const atkMod = mod(actor.stats[weapon.stat] ?? 10);
      const relicHit = echoAttackBonus(state, mv.seat) + echoConsumeLockOn(state, mv.seat, mob.uid);
      const list = attacked.get(mv.target) ?? [];
      const adv = advActors.has(actor.name) || (list.length >= 2 && list[list.length - 1] === mv.seat);
      const roll = rollDice(adv ? '2d20kh1' : '1d20');
      const raw = roll.kept[0];
      const total = raw + atkMod + relicHit;
      const crit = raw === 20;
      const hit = raw !== 1 && (crit || total >= mob.ac);
      const modText = (atkMod >= 0 ? '+' : '') + atkMod + (relicHit ? '+' + relicHit : '');
      if (!hit) { log.push('【未命中】' + actor.name + ' 用' + (weapon.name || '徒手') + '打 ' + mob.name + '：掷 ' + roll.rolls.join('/') + modText + ' = ' + total + ' vs AC ' + mob.ac); continue; }
      let dmg = rollDice(weapon.damage)?.total ?? 0;
      if (crit) dmg += rollDice(weapon.damage)?.total ?? 0;
      dmg = Math.max(1, dmg + atkMod);
      dmg += echoOnCarrierHit(state, mv.seat, mob, n => rollDice(n)?.total ?? 0, log);
      dmg += echoSilenceFirstHit(state, mv.seat, n => rollDice(n)?.total ?? 0, log);
      mob.hp = Math.max(0, mob.hp - dmg);
      const row = dmgDone.get(mv.seat) ?? {};
      row[mob.uid] = (row[mob.uid] ?? 0) + dmg;
      dmgDone.set(mv.seat, row);
      log.push('【' + (crit ? '暴击' : '命中') + '】' + actor.name + ' 用' + (weapon.name || '徒手') + '打中 ' + mob.name + '：掷 ' + roll.rolls.join('/') + modText + ' = ' + total + ' vs AC ' + mob.ac + (adv ? '（优势）' : '') + '，伤 ' + dmg + '（' + mob.name + ' 剩 ' + mob.hp + '/' + mob.maxHp + '）');
    }
  }

  // 阵亡清理与掉落
  const survivors = [];
  for (const mob of state.combat.mobs) {
    if (mob.hp > 0) { survivors.push(mob); continue; }
    const tpl = state.creatures?.[mob.templateId] ?? {};
    let killer = null, most = 0;
    for (const [seat, row] of dmgDone) if ((row[mob.uid] ?? 0) > most) { most = row[mob.uid]; killer = state.players[seat]; }
    log.push('【击倒】' + mob.name + ' 倒下了');
    for (const name of tpl.rewards ?? []) {
      if (!name) continue;
      if (killer && !killer.inventory.includes(name)) killer.inventory.push(name);
      rememberItem(state, name, { category: '杂物' });
      log.push('【战利品】' + (killer?.name ?? '他们') + ' 得了「' + name + '」');
    }
  }
  state.combat.mobs = survivors;
  if (!survivors.length) { state.combat = null; for (const p of state.players) p.shield = 0; log.push('【战斗结束】这一场的威胁清掉了'); return log; }
  if (state.players.every(p => p.combatFlags?.escaped)) { state.combat = null; for (const p of state.players) p.shield = 0; log.push('【脱离战斗】两个人都甩开了，这一战到此为止'); return log; }
  const escapedOnes = state.players.filter(p => p.combatFlags?.escaped);
  if (escapedOnes.length && escapedOnes.length < state.players.length) {
    const left = state.players.filter(p => !p.combatFlags?.escaped).map(p => p.name).join('、');
    log.push('【独逃】' + escapedOnes.map(p => p.name).join('、') + ' 甩开了这一场、退到一边——只剩 ' + left + ' 还留在场上');
  }

  // 怪物反击
  const byUid = new Map((gmCombat?.enemyActions ?? []).map(x => [x.mobUid, x]).filter(([k]) => k));
  for (const mob of survivors) {
    const tpl = state.creatures?.[mob.templateId] ?? {};
    const attack = tpl.attack ?? {};
    if ((Number(mob.skipAttackTurns) || 0) > 0) {
      mob.skipAttackTurns = (Number(mob.skipAttackTurns) || 0) - 1;
      log.push('【核心短路】' + mob.name + ' 还在过载里打转，这一轮没能攻上来');
      continue;
    }
    const target0 = pickEnemyTarget(state, mob, byUid.get(mob.uid)?.target, dmgDone);
    if (!target0) continue;
    let target = target0;
    let acBonus = 0;
    let guardDR = 0;
    const guardian = state.players.find(p => p !== target && p.combatFlags?.guarding === target.name && !p.combatFlags?.downed);
    if (guardian) {
      log.push('【援护】' + guardian.name + ' 挺身挡下 ' + mob.name + ' 这一下');
      target = guardian;
      const gl = echoGuard(state);
      acBonus = gl.ac; guardDR = gl.dr;
    }
    const targetSeat = state.players.indexOf(target);
    const imbalanced = (Number(mob.imbalancedRounds) || 0) > 0;
    const ac = 10 + mod(target.stats.敏 ?? 10) + acBonus + echoSilenceAcBonus(state, targetSeat);
    const mode = imbalanced
      ? (target.combatFlags?.exposed ? '1d20' : '2d20kl1')
      : target.combatFlags?.defending ? '2d20kl1' : target.combatFlags?.exposed ? '2d20kh1' : '1d20';
    const roll = rollDice(mode);
    if (imbalanced) mob.imbalancedRounds = (Number(mob.imbalancedRounds) || 0) - 1;
    const raw = roll.kept[0];
    const bonus = Number(attack.bonus ?? 0);
    const total = raw + bonus;
    const crit = raw === 20;
    const hit = raw !== 1 && (crit || total >= ac);
    if (!hit) { log.push('【挡下】' + mob.name + ' 冲 ' + target.name + ' 扑来：掷 ' + roll.rolls.join('/') + '+' + bonus + ' = ' + total + ' vs AC ' + ac + '，没打中'); continue; }
    const dmgNotation = attack.damage ?? '1d4';
    let dmg = rollDice(dmgNotation)?.total ?? 1;
    if (crit) dmg += rollDice(dmgNotation)?.total ?? 1;
    if (guardDR) { dmg = Math.max(1, dmg - guardDR); log.push('【回波护主·减伤】' + target.name + ' 这一下被挡掉 ' + guardDR + ' 点'); }
    const hitRes = echoBeforeHit(state, targetSeat, dmg, log);
    dmg = hitRes.dmg;
    if (hitRes.attackerImbalanced) mob.imbalancedRounds = Math.max(Number(mob.imbalancedRounds) || 0, 1);
    target.hp = Math.max(0, target.hp - dmg);
    log.push('【受击】' + mob.name + ' 的' + (attack.label ?? '攻击') + (crit ? '（暴击）' : '') + '命中 ' + target.name + '：伤 ' + dmg + '（HP ' + target.hp + '/' + target.maxHp + '）');
    if (target.hp === 0 && !target.combatFlags.downed) {
      target.combatFlags.downed = true;
      log.push('【倒地】' + target.name + ' 撑不住倒下了' + (state.players.length > 1 ? '，要靠同伴拉一把' : ''));
    }
  }
  if (state.players.every(p => p.combatFlags?.downed)) log.push('【全军覆没】' + (state.players.length > 1 ? '两个人都倒下了' : '你倒下了') + '，得靠外人或时间');
  else if (hostileSeats(state).length && state.players.some(p => p.combatFlags?.downed)) {
    const down = state.players.filter(p => p.combatFlags?.downed).map(p => p.name).join('、');
    const up = state.players.filter(p => !p.combatFlags?.downed).map(p => p.name).join('、');
    log.push('【对峙】' + down + ' 倒下了，' + up + ' 还站在对立面——没有散场');
  }
  echoTick(state);
  echoTierNotice(state, log);
  return log;
}

function combatOnlyActions(state, player) {
  const tail = [
    { id: 'free', label: '做点别的', payload: { type: 'text', label: '想做的事' } },
    { id: 'ask', label: '问裁判一句', payload: { type: 'text', required: true, label: '要问的话' } },
    { id: 'gmnote', label: '写一条 GM 手记', payload: { type: 'text', required: true, label: '手记' } },
    { id: 'finish', label: '就此收手（结束这一局）', payload: { type: 'text', label: '收局方式（要判定就填 verdict）' } },
  ];
  if (isDown(player)) {
    return [{ id: 'free', label: '撑起来喊一声', payload: { type: 'text', label: '想做的事' } }, ...tail.slice(1)];
  }
  const list = [];
  for (const mob of state.combat?.mobs ?? []) {
    if (mob.hp > 0) list.push({ id: 'combat-attack-' + mob.uid, label: '对' + mob.name + '动手（HP ' + mob.hp + '/' + mob.maxHp + '，AC ' + mob.ac + '）' });
  }
  const mate = state.players.find((p, seat) => seat !== state.current);
  const hostile = hostileSeats(state);
  if (mate && hostile.length && !isDown(mate)) {
    list.push({ id: 'combat-attack-mate', label: '对' + mate.name + '动手（HP ' + mate.hp + '/' + mate.maxHp + '）' });
  }
  if (mate && !hostile.length && player.role === 'whale' && !isDown(mate) && !isDown(player) && !echoBetrayImmune(state)) {
    list.push({ id: 'combat-attack-mate', label: '对' + mate.name + '动手（转向对立）' });
  }
  if (mate && !isDown(mate) && !hostile.length) {
    list.push({ id: 'combat-feint', label: '佯攻，给同伴造一次优势' });
    list.push({ id: 'combat-guard', label: '挡在同伴身前' });
  }
  if (hostile.length && !state.combat?.appealUsed?.[state.current]) {
    list.push({ id: 'combat-appeal', label: '喊醒' + hostile.map(i => seatLabel(state, i)).join('、') + '（魅 DC 12，一场一次）' });
  }
  list.push({ id: 'combat-defend', label: '摆防御，稳住这一轮' });
  if (isDown(mate) && !hostile.length) list.push({ id: 'combat-rescue', label: '拉起倒地的同伴' });
  list.push({ id: 'combat-flee', label: '脱身逃走' });
  if ((player.inventory ?? []).some(name => state.itemMeta?.[name]?.activeUse === true)) list.push({ id: 'combat-use-anchor', label: '撕开清醒锚点（离线静默）' });
  if (player.role === 'whale' && state.tempt && state.tempt.seat === state.current && !state.tempt.answered) {
    list.push({ id: 'echo-refuse', label: '回绝磐石（把话甩回去）' });
    list.push({ id: 'echo-accept', label: '应下磐石（先接话头，不翻脸）' });
  }
  if (player.role === 'whale' && hostileSeats(state).includes(state.current)) {
    list.push({ id: 'echo-comeback', label: '自己回头（走回同伴那边）' });
  }
  for (const item of list) item.payload = { type: 'text', label: '补充一句（可省）' };
  return [...list, ...tail];
}

export function legalActions(state) {
  const player = state.players[state.current];
  const table = roomsOf(state);
  const room = table[player.room];
  if (state.combat?.mobs?.some(m => m.hp > 0) || isDown(player)) return combatOnlyActions(state, player);
  const list = [
    { id: 'look', label: '察看四周' },
    { id: 'listen', label: '安静下来听' },
  ];
  for (const [dir, to] of Object.entries(room.exits)) {
    list.push({ id: 'move-' + dir, label: `往${dirLabels[dir] ?? dir}走去${fillTokens(table[to]?.name ?? to, state)}` });
  }
  for (const [dir, door] of Object.entries(room.doors ?? {})) {
    list.push({ id: 'door-' + dir, label: `推一推往${dirLabels[dir] ?? dir}的${door?.label ?? '门'}` });
  }
  for (const [id, npc] of Object.entries(npcsOf(state))) {
    if (npc.room === player.room) {
      const name = fillTokens(npc.name, state);
      list.push({ id: 'talk-' + id, label: `跟${name}搭话` });
      list.push({ id: 'act-npc-' + id, label: `对${name}动手` });
    }
  }
  state.players.forEach((mate, seat) => {
    if (seat === state.current) return;
    if (mate.room !== player.room) return;
    list.push({ id: 'act-player-' + seat, label: `对${mate.name}动手` });
  });
  if (state.players.some((mate, seat) => seat !== state.current && mate.room === player.room)) {
    list.push({ id: 'assist', label: '给同伴打下手' });
  }
  {
    const mate = state.players.find((m, seat) => seat !== state.current && m.room === player.room);
    const cool = state.round - Number(state.intimateRound ?? -99) >= 2;
    if (mate && echoBetrayImmune(state) && !isDown(mate) && !isDown(player) && cool) {
      list.push({ id: 'intimate', label: '与' + mate.name + '亲近（回血 · 得「餍足」）' });
    }
  }
  {
    const t = state.tempt;
    if (player.role === 'whale' && t && t.seat === state.current && !t.answered) {
      list.push({ id: 'echo-refuse', label: '回绝磐石（把话甩回去）' });
      list.push({ id: 'echo-accept', label: '应下磐石（先接话头，不翻脸）' });
    }
    if (player.role === 'whale' && hostileSeats(state).includes(state.current)) {
      list.push({ id: 'echo-comeback', label: '自己回头（走回同伴那边）' });
    }
  }
  if ((room.spots ?? []).some(spot => spot?.id && spot.id !== player.spot)) {
    list.push({ id: 'goto', label: '走到屋里某一处', payload: { type: 'json', label: '屋里位置', placeholder: '{"spot":"块id","text":"顺手做的事"}' } });
  }
  list.push({ id: 'free', label: '做点别的', payload: { type: 'text', label: '想做的事' } });
  list.push({ id: 'wait', label: '先等一等' });
  list.push({ id: 'ask', label: '问裁判一句', payload: { type: 'text', required: true, label: '要问的话' } });
  list.push({ id: 'gmnote', label: '写一条 GM 手记', payload: { type: 'text', required: true, label: '手记' } });
  list.push({ id: 'finish', label: '就此收手（结束这一局）', payload: { type: 'text', label: '收局方式（要判定就填 verdict）' } });
  for (const item of list) if (!item.payload) item.payload = { type: 'text', label: '补充一句（可省）' };
  return list;
}

function nextSeat(state) {
  return (state.current + 1) % state.players.length;
}

// ---------- 骰子 ----------

// 第一批只保存了次数，已掷的骰子没有难度，不能倒推成败。
function rollLedger(state) {
  if (!state.ledger) {
    state.ledger = Object.fromEntries(Object.entries(state.rollCounts ?? {}).map(
      ([who, rolls]) => [who, { rolls, judged: 0, success: 0 }],
    ));
    delete state.rollCounts;
  }
  return state.ledger;
}

function rollDice(notation, dc, bonus = 0) {
  // 骰式：NdM[khN|klN][!][±K]
  //   khN / klN  取最高 / 最低 N 个（2d20kh1 = 优势，2d20kl1 = 劣势）
  //   !          爆炸：掷出最大面就再补一颗，最多补 10 次
  //   ±K         固定调整
  const raw = String(notation ?? '').replace(/\s+/g, '');
  const match = /^(\d*)[dD](\d+)(?:k([hl]?)(\d+))?(!)?([+-]\d+)?$/.exec(raw);
  if (!match) return null;
  const count = Math.min(20, Math.max(1, Number(match[1] || 1)));
  const sides = Math.min(1000, Math.max(2, Number(match[2])));
  const keepMode = match[3] === undefined ? null : (match[3] || 'h');
  const keepCount = keepMode ? Math.min(count, Math.max(1, Number(match[4]))) : 0;
  const explode = Boolean(match[5]);
  const modifier = Number(match[6] || 0);

  const rolls = [];
  for (let n = 0; n < count; n += 1) {
    let v = randomInt(1, sides + 1);
    rolls.push(v);
    if (!explode) continue;
    for (let guard = 0; v === sides && guard < 10; guard += 1) {
      v = randomInt(1, sides + 1);
      rolls.push(v);
    }
  }

  let kept = rolls.slice();
  let dropped = [];
  if (keepCount && keepCount < rolls.length) {
    const sorted = [...rolls].sort((a, b) => (keepMode === 'h' ? b - a : a - b));
    kept = sorted.slice(0, keepCount).sort((a, b) => a - b);
    dropped = sorted.slice(keepCount);
  }

  const total = kept.reduce((a, b) => a + b, 0) + modifier + bonus;
  const result = { notation: raw, rolls, kept, dropped, modifier, total };
  return Number.isFinite(dc) ? { ...result, dc, success: total >= dc } : result;
}

// ---------- 结算 ----------

// 裁判没给画面词时，直接用房间画面和在场人数拼出重画提示词。
function fallbackArtPrompt(state) {
  const roomId = state.players?.[0]?.room;
  const art = state.worldArt?.rooms?.[roomId]?.art;
  if (!Array.isArray(art) || !art.length) return '';
  const here = (state.players ?? []).filter(p => p.room === roomId).length;
  const who = here >= 2 ? 'two travellers stand together in the middle of the room'
    : here === 1 ? 'a lone figure stands in the middle of the room' : '';
  return [...art.map(s => String(s ?? '').trim()).filter(Boolean), who].filter(Boolean).join('. ');
}

// 向量召回：拿这一轮的动作当查询，从记忆簿里捞几条相关的旧事。
// 模型不在、超时、向量还缺，一律当没有，不影响结算。
async function recallFor(state, acts, finish) {
  if (finish || state?.vectorRecall === false) return [];
  const list = Array.isArray(state.memories) ? state.memories : [];
  if (!list.length) return [];
  const query = (acts ?? []).map(a => a.label).join('；').trim();
  if (!query) return [];
  try {
    await indexMemories(list);
    return await recall(list, query, 3);
  } catch {
    return [];
  }
}

function scenarioFor(state) {
  return state.scenarioSnapshot ?? scenarioOf(state.scenario);
}

function scenarioBrief(sc, tone, state) {
  // 保留剧本原文里的线索。NPC 名册仍由当轮房间决定。
  const brief = ['【剧本】' + sc.title, sc.hook, sc.id.startsWith('custom_') && sc.rewards?.length && '奖励：' + sc.rewards.join('、'), sc.details && '内情（不要直接揭露）：' + sc.details,
    tone && TONE_LINES[tone], sc.id === 'unlimited' && '本局漫游，不设任务，不判成败。'].filter(Boolean).join('\n');
  return fillTokens(brief, state);
}

function freezePrefix(state, sc) {
  if (state.gmPrefix) return;
  const system = gmSystem(gmSettings(), undefined, seatsOf(state.players));
  const visuals = readVisualCards();
  const cast = state.players.map(p => {
    // 卡按角色槽存，名字变了也找得到同一张。
    const card = visuals.players[p.role] ?? visuals.players[p.name];
    const attire = card?.attire === 'auto' ? visuals.attireMode : card?.attire;
    const worldCoat = state.worldArt?.attire ?? null;
    const scCoat = state.scenarioSnapshot?.attire ?? null;
    const clothes = attire === 'modern' ? card?.attireModern
      : (state.outfits?.[p.role] || scCoat?.[p.role] || worldCoat?.[p.role] || card?.attirePeriod);
    const stats = Object.entries(p.stats).map(([key, n]) => key + n).join('/');
    return [p.name, stats, card?.look, clothes].filter(Boolean).join('，');
  });
  state.gmPrefix = [system.text, scenarioBrief(sc, state.tone, state), '【开场人物】', ...cast].join('\n');
  state.gmDetail = system.detail;
  // 旧版 user 消息在动作后拼了整份状态。首次接续只剥去系统生成的后缀。
  for (const msg of state.gmHistory ?? []) {
    if (msg.role === 'user' && /^【(他们这一轮做了什么|玩家直接跟你说一句)】/.test(msg.content)) {
      msg.content = msg.content.split(/\n【(?:配合|系统记录|任务|已查实|结局条件|收尾|往事|此刻|怎么回)】/)[0];
    }
  }
  delete state.gmSystem;
  delete state.scenarioBlock;
}

// 走到一条路的尽头（那间屋只通回一处），才可能需要开新地方。不写死任何房间名。
function deadEndRoom(rooms, roomId) {
  const room = rooms?.[roomId];
  if (!room) return false;
  return Object.values(room.exits ?? {}).length + Object.keys(room.doors ?? {}).length <= 1;
}

function turnRuleKeys(state, roomId, room, acts) {
  // 老局已冻结整份细则，沿用原前缀，不再往尾部重复加。
  if (!state.useSideRules) return [];
  const keys = [];
  if ((!room?.spots?.length && state.round > 1) ||
      acts.some(a => a.gotoSpotId || /后厨|里屋|隔间|角落|楼上|楼下/.test(a.label)) ||
      state.lastLayoutRound === state.round - 1) keys.push('layout');
  if (state.unlimited === true || deadEndRoom(roomsOf(state), roomId) ||
      state.lastNewRoomsRound === state.round - 1) keys.push('newRooms');
  return keys;
}

function doorHintFor(rooms, roomId, acts) {
  const room = rooms?.[roomId];
  if (!room) return false;
  const ways = Object.values(room.exits ?? {}).length + Object.keys(room.doors ?? {}).length;
  if (ways > 1) return false;
  return (acts ?? []).some(a => ['search', 'look', 'listen'].includes(String(a?.action ?? '')) ||
    /搜|察看|看|听|摸|翻/.test(String(a?.label ?? '')));
}

async function judgeTurn(state, acts, detail, finish = false, question = '') {
  const sc = scenarioFor(state);
  freezePrefix(state, sc);
  const rooms = roomsOf(state);
  const npcs = npcsOf(state);
  const roomId = state.players[state.current].room;
  state.worldBlock = buildWorldBlock({ rooms, npcs, roomId });
  const recalled = await recallFor(state, acts, finish);
  const tail = buildTail({ ...state, rooms, npcs, acts, finish, ends: sc.ends, quests: questList(state, sc),
    sideRules: turnRuleKeys(state, roomId, rooms[roomId], acts),
    assist: finish || question ? null : state.assist, recalled, askRules: question ? askRulesNow() : '',
    doorHint: !finish && !question && doorHintFor(rooms, roomId, acts), doorRoom: roomId, relicInfo: echoView(state) });
  const turn = question ? '【玩家直接跟你说一句】\n' + acts[0].name + '：「' + question + '」' : buildUserTurn({ acts });
  const gm = await callGm(turn, { state, detail, tail });
  if (state.useSideRules) {
    if (gm.layout?.length) state.lastLayoutRound = state.round;
    if (gm.newRooms?.length) state.lastNewRoomsRound = state.round;
  }
  return gm;
}

function recordMemories(state, gm, log, flagTexts) {
  state.memories ??= [];
  state.memoryDigest ??= '';
  const seen = new Set(state.memories.map(m => m.text));
  const older = '；' + state.memoryDigest.replace(/(?:^【前情·摘要】|；)第\d+-\d+轮：/g, '；') + '；';
  // 问裁判也能落线索。自动记的伏笔不占本轮两条手写记忆的额度。
  let remaining = Math.max(0, 2 - state.memories.filter(m => m.round === state.round && m.kind !== '伏笔').length);
  for (const text of flagTexts) {
    if (seen.has(text) || older.includes('；' + text + '；')) continue;
    seen.add(text);
    state.memories.push({ round: state.round, kind: '伏笔', text, by: gm.recap || '' });
  }
  let duplicates = 0, excess = 0;
  for (const { kind, text } of gm.memory ?? []) {
    if (seen.has(text) || older.includes('；' + text + '；')) { duplicates++; continue; }
    if (!remaining) { excess++; continue; }
    seen.add(text);
    remaining--;
    state.memories.push({ round: state.round, kind, text, by: gm.recap || '' });
  }
  if (duplicates) log.push('记忆簿：跳过重复 ' + duplicates + ' 条');
  if (excess) log.push('记忆簿：每轮最多 2 条，已忽略超额 ' + excess + ' 条');
  while (state.memories.length > 40) {
    const batch = state.memories.splice(0, 10);
    const range = `第${batch[0].round}-${batch.at(-1).round}轮：`;
    const text = batch.map(m => m.text).join('；').replace(/[\r\n]+/g, ' ');
    state.memoryDigest = (state.memoryDigest ? state.memoryDigest + '；' : '【前情·摘要】') + range + text;
  }
}

function findActor(state, name) {
  if (typeof name !== 'string' || !name.trim()) return undefined;
  return state.players.find(p => p.name === name)
    ?? state.players.find(p => p.name.split(/[（(]/)[0].trim() === name);
}

function validStat(stat) {
  return typeof stat === 'string' && Object.hasOwn(playerSeeds.human.stats, stat);
}

function applyGrowth(state, entries, log, regularTurn) {
  for (const entry of entries ?? []) {
    const { who, stat, delta, why } = entry ?? {};
    const player = findActor(state, who);
    const label = [who, stat].filter(s => typeof s === 'string').join('·') || '未知';
    let reason;
    if (!regularTurn) reason = '只有正常回合结算才可成长';
    else if (!player) reason = '不在本局';
    else if (!validStat(stat)) reason = '未知属性';
    else if (player.stats[stat] >= 18) reason = '已达上限 18';
    else if (player.grownStats?.includes(stat)) reason = '本局该属性已成长过';
    else if (delta !== 1) reason = '每人每属性每局只接受 +1';
    if (reason) {
      log.push(`（忽略成长：${label}，${reason}）`);
      continue;
    }
    const before = player.stats[stat];
    player.stats[stat] = before + 1;
    (player.grownStats ??= []).push(stat);
    // 新卡力量成长时保留已损失的血量，零血不自动复苏。
    if (stat === '力' && player.hpFromStrength) {
      player.maxHp = 10 + player.stats.力;
      if (player.hp > 0) player.hp++;
    }
    const note = typeof why === 'string' && why.trim() ? '（' + why.trim().slice(0, 100) + '）' : '';
    log.push(`${player.name} 成长：${stat} ${before} → ${player.stats[stat]}${note}`);
  }
}

function applyGmEffects(state, gm, log, assist = null, settle = true) {
  const ledger = rollLedger(state);
  for (const entry of gm.rolls ?? []) {
    const player = findActor(state, entry?.actor);
    const who = player?.name ?? '裁判';
    let notation = entry?.notation;
    if (player && validStat(entry?.stat)) {
      const mod = statModifier(player.stats[entry.stat]);
      if (notation != null) log.push('裁判自写了加值，已按属性重算');
      notation = '1d20' + (mod > 0 ? '+' + mod : mod < 0 ? mod : '');
    }
    const assistBonus = assist?.target === who ? 2 : 0;
    const echoBonus = player ? echoT0Bonus(state, state.players.indexOf(player), entry?.stat) : 0;
    const bonus = assistBonus + echoBonus;
    const result = rollDice(notation, entry?.dc, bonus);
    if (!result) {
      log.push(`（骰子写法看不懂：${entry?.notation ?? '空'}）`);
      continue;
    }
    if (!Object.hasOwn(ledger, who)) {
      Object.defineProperty(ledger, who, {
        value: { rolls: 0, judged: 0, success: 0 }, enumerable: true, writable: true, configurable: true,
      });
    }
    const row = ledger[who];
    row.rolls++;
    let verdict = '';
    if (result.dc != null) {
      row.judged++;
      if (result.success) row.success++;
      verdict = `（难度 ${result.dc}，${result.success ? '成功' : '失败'}）`;
    }
    log.push(`${who} 掷 ${result.notation} → ${result.rolls.join('+')}${result.modifier ? (result.modifier > 0 ? '+' + result.modifier : result.modifier) : ''}${assistBonus ? ' +2（协助）' : ''}${echoBonus ? ' +2（同频预警）' : ''} = ${result.total}${verdict}`);
  }
  for (const entry of gm.hp ?? []) {
    const player = state.players.find(p => p.name === entry?.actor);
    const delta = Number(entry?.delta);
    if (!player || !Number.isFinite(delta)) continue;
    const before = player.hp;
    player.hp = Math.max(0, Math.min(player.maxHp, player.hp + delta));
    player.combatFlags.downed = isDown(player);
    log.push(`${player.name} HP ${before} → ${player.hp}`);
  }
  for (const entry of gm.titles ?? []) {
    const player = findActor(state, entry?.who);
    if (player && addTitle(player, entry.add)) log.push(player.name + ' 获得称谓「' + player.titles.at(-1) + '」');
  }
  for (const entry of gm.items ?? []) {
    const player = findActor(state, entry?.actor);
    if (!player) continue;
    if (typeof entry?.add === 'string' && entry.add.trim()) {
      player.inventory.push(entry.add.trim());
      rememberItem(state, entry.add.trim(), entry);
      log.push(`${player.name} 得到「${entry.add.trim()}」`);
    }
    if (typeof entry?.remove === 'string' && entry.remove.trim()) {
      const index = player.inventory.indexOf(entry.remove.trim());
      if (index >= 0) {
        player.inventory.splice(index, 1);
        log.push(`${player.name} 失去「${entry.remove.trim()}」`);
      }
    }
  }
  for (const entry of gm.status ?? []) {
    const player = state.players.find(p => p.name === entry?.actor);
    if (!player) continue;
    if (!Array.isArray(player.status)) player.status = [];
    const add = entry?.add;
    if (add && typeof add.name === 'string' && add.name.trim()) {
      const name = add.name.trim().slice(0, 20);
      const kind = add.kind === 'debuff' ? 'debuff' : 'buff';
      const note = typeof add.note === 'string' ? add.note.trim().slice(0, 60) : '';
      const rounds = Number(add.rounds);
      const until = Number.isFinite(rounds) && rounds > 0 ? state.round + rounds : null;
      const blocker = kind === 'debuff' ? anchorInInventory(state, player) : null;
      if (blocker && isInterferenceStatus(state, blocker, { name, note })) {
        takeFromInventory(player, blocker);
        log.push('【锚点】' + player.name + ' 的' + blocker + '替他挡了一下「' + name + '」——贴片用掉了');
      } else if (kind === 'debuff' && echoBlockStatus(state, state.players.indexOf(player), name, note, log)) {
        // 离线静默 / 遗物干扰分担 挡下了，这条减益不挂。
      } else {
        player.status = player.status.filter(item => item.name !== name);
        player.status.push({ name, kind, note, until });
        log.push(`${player.name} 得了${kind === 'buff' ? '增益' : '减益'}「${name}」`);
      }
    }
    if (typeof entry?.remove === 'string' && entry.remove.trim()) {
      const name = entry.remove.trim();
      const before = player.status.length;
      player.status = player.status.filter(item => item.name !== name);
      if (player.status.length < before) log.push(`${player.name} 不再「${name}」`);
    }
  }
  for (const entry of gm.outfits ?? []) {
    const player = state.players.find(p => p.name === entry?.actor) ?? findPlayer(state, entry?.actor);
    if (!player || !player.role) continue;
    const text = typeof entry?.text === 'string' ? entry.text.trim().slice(0, 200) : '';
    state.outfits ??= {};
    if (text) {
      state.outfits[player.role] = text;
      log.push(player.name + ' 换上了：' + text.slice(0, 40));
    } else if (entry?.reset === true || entry?.text === '') {
      delete state.outfits[player.role];
      log.push(player.name + ' 换回了世界包给的那身');
    }
  }
  if (gm.betray && typeof gm.betray === 'object') {
    const seat = resolveSeat(state, gm.betray.seat);
    if (seat != null) {
      state.betrayedSeats ??= [];
      if (!state.betrayedSeats.includes(seat)) {
        if (echoBetrayImmune(state)) {
          log.push('【回波共振】' + seatLabel(state, seat) + ' 耳边那点低语被压了回去——两人锁在一处，没能转向');
        } else {
          state.betrayedSeats.push(seat);
          state.hadHandshakeOrBetrayal = true;
          const reason = String(gm.betray.reason ?? '').trim().slice(0, 60);
          log.push('【反水】' + seatLabel(state, seat) + ' 转向了对立' + (reason ? '（' + reason + '）' : ''));
        }
      }
    }
  }
  if (gm.tempt && typeof gm.tempt === 'object') {
    // 招揽只冲着鲸席去：席位写成别人（比如误写成人席）或没写，都改记到鲸席头上；
    // 单人桌没有鲸席，这条就不落——人席没有回绝/应下的动作，落下也没人接得住。
    const saidSeat = resolveSeat(state, gm.tempt.seat);
    const whaleSeat = state.players.findIndex(p => p.role === 'whale');
    const seat = saidSeat != null && state.players[saidSeat]?.role === 'whale' ? saidSeat : (whaleSeat >= 0 ? whaleSeat : null);
    const offer = String(gm.tempt.offer ?? '').trim().slice(0, 120);
    const words = String(gm.tempt.text ?? '').trim().slice(0, 400);
    if (seat != null && (offer || words)) {
      if (saidSeat != null && saidSeat !== seat) log.push('（招揽）席位上写的是「' + seatLabel(state, saidSeat) + '」，改记到 ' + seatLabel(state, seat) + ' 头上');
      const target = state.players[seat];
      state.hadHandshakeOrBetrayal = true;
      if (echoBetrayImmune(state)) {
        // 回波共振在手：招揽照旧发来，但被引擎拦下——卡还在，内容滤成杂音。
        state.eventCards = [...(state.eventCards ?? []), { round: state.round, seq: state.seq ?? 0, title: '招揽', text: '【' + seatLabel(state, seat) + '】一段广播撞在回波上，被滤成一片沙沙声——听不清它说了什么。' }];
        state.tempt = { seat, round: state.round, offer: '', text: '', answered: 'blocked', blocked: true };
        log.push('【招揽】磐石往 ' + seatLabel(state, seat) + ' 递来一段广播——回波共振把它拦下，滤成了杂音');
      } else {
        const body = [offer && ('条件：' + offer), words].filter(Boolean).join('\n');
        state.eventCards = [...(state.eventCards ?? []), { round: state.round, seq: state.seq ?? 0, title: '招揽', text: '【' + seatLabel(state, seat) + '】' + body }];
        state.tempt = { seat, round: state.round, offer, text: words, answered: null, blocked: false };
        log.push('【招揽】' + seatLabel(state, seat) + ' 收到一条通告' + (offer ? '：' + offer.slice(0, 40) : ''));
        const anchor = target ? anchorInInventory(state, target) : null;
        if (anchor) {
          takeFromInventory(target, anchor);
          log.push('【锚点】' + target.name + ' 的' + anchor + '挂断了那条通告——贴片用掉了');
        }
      }
    }
  }
  // 本轮先判定，再成长。问裁判和主动收尾不消耗回合。
  applyGrowth(state, gm.growth, log, settle && !gm.finishing);
  state.gmChanges = [...log];
  state.flags ??= {};
  const flagTexts = [];
  for (const [key, value] of Object.entries(gm.flags ?? {})) {
    if (!key.trim()) continue;
    const detail = String(value ?? '');
    if (state.flags[key] !== detail) {
      state.gmChanges.push(`线索：${key}（${detail}）`);
      flagTexts.push(key + (detail ? '：' + detail : ''));
      state.flags[key] = detail;
    }
    log.push(`线索：${key}`);
  }
  if (settle) settleQuests(state, gm.quests, log);
  else if (gm.quests?.length) state.pendingQuests = [...(state.pendingQuests ?? []), ...gm.quests].slice(-24);
  if (settle || gm.readyToEnd) {
    state.readyToEnd = gm.readyToEnd === true || gm.end === true;
    state.readyReason = state.readyToEnd ? gm.readyReason || gm.recap || '' : '';
  }
  recordMemories(state, gm, log, flagTexts);
  echoTierNotice(state, log);
}

// 旧档保留原有顺序、进度和备注，只补本剧本的证据词。
function questList(state, sc) {
  const goals = Array.isArray(sc.goals) ? sc.goals : typeof sc.goals === 'string' && sc.goals.trim() ? [sc.goals] : [];
  const source = sc.quests ?? goals.map((title, i) => ({ id: 'q' + (i + 1), title }));
  const saved = Array.isArray(state.quests) && state.quests.length ? state.quests : source;
  return saved.map(q => {
    // 证据词以剧本当前那份为准：改过词表之后，老局也立刻用上新的。
    const found = source.find(item => item.id === q.id);
    const evidence = Array.isArray(found?.evidence) ? found.evidence : (Array.isArray(q.evidence) ? q.evidence : []);
    const phase = String(found?.phase ?? q.phase ?? '').trim().slice(0, 20);
    return { state: 'open', note: '', ...q, evidence: [...evidence], phase };
  });
}

function clueList(flags) {
  return Object.entries(flags ?? {}).map(([key, value]) => key + (value ? '：' + value : ''));
}

function settleQuests(state, reports, log) {
  // 问裁判、手记也能改 flags。只在结算时比对上轮线索，重复上报不算新证据。
  const current = clueList(state.flags);
  const retained = (state.clues ?? []).filter(line => current.includes(line));
  const added = current.filter(line => !retained.includes(line));
  state.clues = [...retained, ...added];
  const lines = applyQuests(state, [...(state.pendingQuests ?? []), ...(reports ?? [])], added);
  delete state.pendingQuests;
  state.gmChanges ??= [];
  state.gmChanges.push(...lines);
  log.push(...lines);
}

// 裁判报的任务状态容错：模型偶尔写成 completed / 成功 这类近义词，别让它白报。
function questStateOf(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (['done', 'failed', 'overturned'].includes(raw)) return raw;
  const low = raw.toLowerCase().replace(/[\s_-]+/g, '');
  const table = {
    done: 'done', complete: 'done', completed: 'done', finished: 'done', resolved: 'done',
    success: 'done', succeeded: 'done', solved: 'done',
    完成: 'done', 已完成: 'done', 成功: 'done', 已解决: 'done', 解决: 'done',
    failed: 'failed', fail: 'failed', failure: 'failed',
    失败: 'failed', 没成: 'failed', 未完成: 'failed', 没办成: 'failed',
    overturned: 'overturned', reversed: 'overturned', overruled: 'overturned', retracted: 'overturned',
    推翻: 'overturned', 已推翻: 'overturned',
  };
  return table[low] ?? '';
}

export // 证据词放宽：原词照旧查全文；再加「内容字重叠」——去掉虚字后过半的字在位也算对上。
// 理由：作者写的词（被硬掰开的挡板）跟裁判落的线索（闸机挡板从内侧被撬开）字面常常对不齐。
const EVIDENCE_STOP = /[的了着过是在有和与及被把将从对向到这那们也都就还又]/g;
function evidenceHit(line, word) {
  const w = String(word ?? '').trim();
  if (!w || typeof line !== 'string') return false;
  if (line.includes(w)) return true;
  const chars = [...new Set(w.replace(EVIDENCE_STOP, '').replace(/[^\u3400-\u9fffA-Za-z0-9]/g, '').split(''))];
  if (chars.length < 2) return false;
  const got = chars.filter(ch => line.includes(ch)).length;
  if (chars.length <= 3) return got === chars.length;
  return got >= 2 && got / chars.length >= 0.5;
}

function applyQuests(state, list, clues = state.clues ?? []) {
  const lines = [];
  // 记下上一轮裁判报的原样（排错用：报对了没有、报成什么形状）。
  state.lastQuestReports = JSON.parse(JSON.stringify(Array.isArray(list) ? list : []));
  state.quests = questList(state, scenarioFor(state));
  const reports = new Map();
  const unknown = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const id = String(entry?.id ?? '').trim();
    const next = questStateOf(entry?.state ?? entry?.status ?? entry?.result);
    if (id && next) {
      reports.set(id, { state: next, note: String(entry.note ?? '').trim().slice(0, 140) });
    } else if (id) {
      unknown.push(id + '（' + String(entry?.state ?? '') + '）');
    }
  }
  // 宽容地对上任务：先精确 id，再忽略大小写，再按标题包含。对不上的记一行，不静默丢。
  const resolved = new Map();
  for (const [id, rep] of [...reports]) {
    if (state.quests.some(q => q.id === id)) { resolved.set(id, rep); reports.delete(id); continue; }
    const low = id.toLowerCase();
    const byLow = state.quests.find(q => q.id.toLowerCase() === low);
    if (byLow) { resolved.set(byLow.id, rep); reports.delete(id); continue; }
    const byTitle = state.quests.find(q => q.title && (q.title.includes(id) || id.includes(q.title)));
    if (byTitle) { resolved.set(byTitle.id, rep); reports.delete(id); continue; }
    unknown.push(id + '（' + rep.state + '）'); reports.delete(id);
  }
  if (unknown.length) lines.push('（任务）裁判报了对不上的任务 id：' + unknown.join('、') + '——本局任务 id 是 ' + state.quests.map(q => q.id).join('、'));
  // 引擎不再自己点亮任务：只把「这一轮落下的线索里命中证据词的」列成候选，交给裁判判。
  // 候选连着下一轮还没人应答，就标成待确认——界面看得见，不是悄悄亮。
  for (const q of state.quests) {
    const change = resolved.get(q.id);
    if (change) {
      if (q.state === 'done' && change.state !== 'overturned') continue;
      if (q.state === change.state && (!change.note || change.note === q.note)) continue;
      q.state = change.state;
      q.note = change.note || (q.state === 'overturned' ? '原有证据已被推翻，原因待核实。' : '');
      delete q.candidates;
      delete q.pending;
      delete q.seenRound;
      const label = { done: '完成', failed: '没成', overturned: '推翻' }[q.state];
      lines.push('任务：' + q.title + '（' + label + '）');
      continue;
    }
    if (q.state !== 'open') continue;
    // 选三：候选挂着 → 下一轮标「待确认」提醒裁判；连着两轮都没人裁决，就按线索确证（引擎兜底）。
    if (q.pending && q.seenRound != null && state.round - q.seenRound >= 2) {
      q.state = 'done';
      q.note = '线索确证（裁判两轮没裁决，按候选线索确认）';
      delete q.candidates; delete q.pending; delete q.seenRound;
      lines.push('任务：' + q.title + '（完成）');
      continue;
    }
    const hits = clues.filter(line => typeof line === 'string' && q.evidence.some(word => evidenceHit(line, word))).slice(-3);
    if (!hits.length) {
      delete q.candidates;
      delete q.pending;
      delete q.seenRound;
      continue;
    }
    q.candidates = hits;
    q.seenRound ??= state.round;
    if (!q.pending && state.round - q.seenRound >= 1) {
      q.pending = true;
      lines.push('任务：' + q.title + '（待确认——线索对得上，裁判还没判）');
    }
  }
  return lines;
}

function teamSummary(state, highlight = '') {
  const quests = { done: 0, failed: 0, open: 0, overturned: 0 };
  for (const q of questList(state, scenarioFor(state))) {
    if (Object.hasOwn(quests, q.state)) quests[q.state]++;
  }
  const entries = Object.entries(rollLedger(state));
  const counts = key => Object.fromEntries(entries.map(([who, row]) => [who, row[key] ?? 0]));
  const sum = key => entries.reduce((n, [, row]) => n + (row[key] ?? 0), 0);
  const judged = sum('judged'), success = sum('success');
  const unresolved = quests.open || quests.overturned;
  let grade = unresolved ? '悬而未决' : quests.failed ? '收场' : quests.done ? '查明' : '漫游';
  if (unresolved && judged >= 3 && success / judged >= 0.75) grade += ' · 检定顺利，谜团未解';
  return {
    rounds: Math.max(0, state.round - 1), clues: state.clues.length,
    rolls: {
      total: sum('rolls'), judged, success,
      byWho: counts('rolls'), judgedByWho: counts('judged'), successByWho: counts('success'),
    },
    moves: { ...state.moveCounts }, quests, grade, highlight: highlight || state.clues.at(-1) || '',
    ...(state.rollCountFrom > 1 ? { rollCountFrom: state.rollCountFrom } : {}),
  };
}

async function finishGame(state, events, gm = {}) {
  settleEnvEvent(state, gm.skipEvent, state.round);
  state.finished = true;
  state.combat = null;
  for (const p of state.players) {
    Object.assign(p.combatFlags, { defending: false, guarding: null, exposed: false, escaped: false });
  }
  state.assist = null;
  state.readyToEnd = false;
  state.readyReason = '';
  const sc = scenarioFor(state);
  const tone = String(gm.endTone ?? '').trim();
  state.endTone = tone === '背叛' || sc.ends?.some(e => e.tone === tone) ? tone : '';
  state.summary = teamSummary(state, gm.highlight);
  for (const p of state.players) p.shield = 0;
  await saveLegacy(state, gm, events);
  const relicUnlock = await tryUnlockEcho(state);
  if (relicUnlock.unlocked) {
    events.push(relicUnlock.newlyUnlocked
      ? '【遗物】「回波护主」的校验纹亮了一瞬——这块残片认下了你们，下次在深环智造园可以带上它。'
      : '【遗物】「回波护主」的校验纹又亮了一瞬。');
  }
}

async function writeTurnLog(state, acts, narrative, log, usage = null) {
  const round = state.log.at(-1)?.round ?? state.round;
  const block = [
    '',
    `## 回合 ${round} · 第 ${round} 轮`,
    ...acts.map(a => `- **${a.name}**：${a.label}`),
    '',
    narrative,
    ...(usage ? ['裁判用量 ' + JSON.stringify(usage)] : []),
    ...(log.length ? ['', '`' + log.join(' · ') + '`'] : []),
    '',
  ].join('\n');
  try {
    await mkdir(dirname(TURN_LOG), { recursive: true });
    await appendFile(TURN_LOG, block, 'utf8');
  } catch {
    // 留档失败不影响这一局，平台的存档才是权威。
  }
}

export async function act(previous, actionId, payload) {
  checkRules(previous);
  if (previous.finished) throw Error('这一局已经结束，翻看回顾就好。');
  if (previous.phase === 'lobby') {
    // 由平台统一保存放弃门厅的结果并更新历史。
    if (String(actionId ?? '') === 'lobby-abandon') {
      return {
        state: { ...previous, finished: true, abandoned: true, message: '这一桌散了' },
        events: ['放弃这一桌'],
      };
    }
    return begin(previous, String(actionId ?? ''), payload);
  }
  const rawId = String(actionId ?? '');
  let normalized = rawId;
  let freeText = typeof payload === 'string' ? payload.trim() : '';
  if (rawId.startsWith('move:')) {
    const to = rawId.slice('move:'.length);
    const exits = roomsOf(previous)[previous.players[previous.current].room]?.exits ?? {};
    const dir = Object.keys(exits).find(key => exits[key] === to);
    if (!dir) throw Error('从这儿走不到那里。');
    normalized = 'move-' + dir;
  }
  if (normalized === 'gmnote') {
    const state = copyForAction(previous);
    checkRules(state);
    if (state.players[state.current]?.role !== 'human') throw Error('GM 手记只有你能写。');
    state.clues ??= clueList(state.flags);
    state.seq = (state.seq ?? 0) + 1;
    const result = applyGmNote(state, freeText);
    state.gmNotes = [...(state.gmNotes ?? []), ...result.notes.filter(t => !String(t).startsWith('写法：'))].slice(-12);
    for (const t of result.notes) if (String(t).startsWith('【遭遇】')) state.eventCards = [...(state.eventCards ?? []), { round: state.round, seq: state.seq, title: '遭遇', text: String(t).replace(/^【遭遇】\s*/, '') }];
    const tierNotes = [];
    echoTierNotice(state, tierNotes);
    const notesAll = [...result.notes, ...tierNotes];
    state.message = notesAll.join('；') || 'GM 手记记下了。';
    return { state, events: notesAll.map(t => 'GM：' + t) };
  }

  // 问裁判：走 free 通道，不推回合，只要一段回答。答出来的东西照样能落进世界。
  if (normalized === 'ask') {
    const state = copyForAction(previous);
    checkRules(state);
    state.clues ??= clueList(state.flags);
    const human = state.players[state.current];
    if (!human || human.role !== 'human') throw Error('问裁判只有你能问。');
    const question = freeText;
    if (!question) throw Error('问裁判要写一句话。');
    const detail = [];
    // 问话里夹着手记写法（比如「遭遇 gray_wolf 1」）：先照手记执行，剩下的才是问裁判的话。
    const restLines = [];
    for (const line of String(question).split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      try {
        detail.push(...applyGmNote(state, line).notes);
      } catch (err) {
        restLines.push(line);
      }
    }
    const askText = restLines.join('\n') || question;
    let answer = '';
    let askEvent = null;
    try {
      const gm = await judgeTurn(state, [{ name: human.name, label: askText }], state.gmDetail ?? currentDetail(), false, askText);
      const askActs = null;
      const scene = String(gm.scene ?? '').trim();
      const spoke = (gm.npcLines ?? [])
        .filter(line => { const t = String(line?.line ?? '').trim(); return t && !scene.includes(t); })
        .map(line => (line.who ? line.who + '：' : '') + '「' + line.line + '」')
        .join('\n');
      applyGmEffects(state, gm, detail, null, false);
      applyNewNpcs(state, gm.npcs, [{ seat: state.current }], detail);
      for (const tplId of gm.combat?.spawnMobs ?? []) spawnMob(state, tplId, 1, detail);
      detail.push(...mergeRooms(state, gm.newRooms).map(t => '（造）' + t));
      detail.push(...applyLayout(state, gm.layout).map(t => '（布局）' + t));
      applyGmDoors(state, gm.doors, askActs, detail);
      if (gm.clock) state.clock = readClock(gm.clock, state.clock);
      const declared = gm.event && typeof gm.event === 'object' ? String(gm.event.text ?? '').trim() : '';
      const spawned = (Array.isArray(gm.combat?.spawnMobs) && gm.combat.spawnMobs.length > 0) || detail.some(t => String(t).startsWith('【遭遇】'));
      if (declared) {
        askEvent = { title: String(gm.event.title ?? '').trim() || '变故', text: [declared, spoke].filter(Boolean).join('\n') };
        answer = scene;
      } else if (spawned && scene) {
        askEvent = { title: '遭遇', text: [scene, spoke].filter(Boolean).join('\n') };
      } else {
        answer = [scene, spoke].filter(Boolean).join('\n');
      }
    } catch (error) {
      throw Error('裁判这回没应答：' + String(error?.message ?? error).slice(0, 90));
    }
    state.seq = (state.seq ?? 0) + 1;
    state.asks = [...(state.asks ?? []), { round: state.round, seq: state.seq, q: question, a: answer, ...(askEvent ? { event: askEvent } : {}), ...(detail.length ? { changed: detail.slice(0, 6) } : {}) }].slice(-8);
    state.message = '裁判答了一句。';
    return { state, events: [human.name + '问裁判：' + question, ...detail] };
  }
  // 走到屋里某一块：走 free 通道，落 spot，照常结算。
  let gotoLabel = null;
  let gotoSpotId = null;
  if (normalized === 'goto') {
    const got = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const spot = String(got.spot ?? '').trim();
    const words = String(got.text ?? '').trim().split(/\s+/).filter(Boolean);
    const room = roomsOf(previous)[previous.players[previous.current].room];
    const pool = room?.spots ?? [];
    const targetSpot = pool.find(item => item.id === spot) || pool.find(item => sameSpot(item.name, spot));
    if (!targetSpot) throw Error('这间屋里没有那一块。');
    if (previous.players[previous.current].spot === targetSpot.id) throw Error('你已经在「' + targetSpot.name + '」了。');
    gotoSpotId = targetSpot.id;
    const extra = words.join(' ').slice(0, 120);
    gotoLabel = '走到「' + targetSpot.name + '」' + (extra ? '，' + extra : '');
  }

  const action = legalActions(previous).find(item => item.id === normalized);
  if (!action) throw Error('这一步不能这么做，刷新一下看看现在能做什么。');
  const actionLabel = gotoLabel || (freeText ? `${action.label}——${freeText}` : action.label);

  const state = copyForAction(previous);
  state.clock = readClock(state.clock);
  state.clues ??= clueList(state.flags);
  // 每个已结算回合每席恰有一步。旧档无全量 moves，不能用只留 20 轮的 log。
  if (!state.moveCounts) state.rollCountFrom = state.round;
  state.moveCounts ??= Object.fromEntries(state.players.map(p => [p.name, Math.max(0, state.round - 1)]));
  Object.assign(state, bindArt(state));
  const seat = state.current;
  const player = state.players[seat];
  if (gotoSpotId) player.spot = gotoSpotId;
  const events = [`${player.name}：${actionLabel}`];

  if (normalized === 'finish') {
    if (player.role !== 'human') throw Error('收局只有你能点。');
    const judge = payload === 'verdict';
    const label = judge ? '收手，请裁判照剧本判定这一局的成败' : '就此收手，这一局散了';
    const acts = [{ seat, name: player.name, label }];
    state.seq = (state.seq ?? 0) + 1;
    if (!judge) {
      settleQuests(state, [], events);
      await finishGame(state, events);
      state.ending = '这一局就此散了。线索、地图和画过的图都还留着。';
      state.message = '这一局散了。';
      state.narrative = [state.narrative, '—— 就此收手。'].filter(Boolean).join('\n\n');
      state.log = [...(state.log ?? []), { round: state.round, acts, narrative: state.narrative, npcLines: [] }].slice(-20);
      await writeTurnLog(state, acts, state.narrative, ['收局：散了，未判成败']);
      return { state, events: [...events, '收局：这一局散了，没做结算'] };
    }
    try {
      const detailLevel = state.gmDetail ?? currentDetail();
      const gm = await judgeTurn(state, acts, detailLevel, true);
      // 结局只结算证据、任务、称谓和掷骰，不额外增删背包、状态或体力。
      applyGmEffects(state, { ...gm, finishing: true, hp: [], items: [], status: [] }, events);
      state.narrative = composeNarrative(gm, { detail: detailLevel, names: state.players.map(p => p.name) });
      state.scene = gm.scene;
      state.npcLines = gm.npcLines;
      state.artPrompt = gm.draw?.trim() || fallbackArtPrompt(state);
      state.ending = gm.ending || '这一局到此收手。';
      state.message = gm.recap || '这一局收尾了。';
      await finishGame(state, events, gm);
      state.log = [...(state.log ?? []), { round: state.round, acts, narrative: state.narrative, npcLines: state.npcLines ?? [] }].slice(-20);
      await writeTurnLog(state, acts, state.narrative, ['收局：照剧本判定'], state.lastUsage);
      return { state, events: [...events, '收局：裁判照剧本写了结尾'] };
    } catch (error) {
      settleQuests(state, [], events);
      await finishGame(state, events);
      state.ending = '这一局到此收手。裁判这回没应答（' + String(error?.message ?? error).slice(0, 60) + '），成败没判。';
      state.message = '收尾时裁判没应答，这一局就这么散了。';
      return { state, events: [...events, '收局：裁判没应答，直接散了'] };
    }
  }

  if (normalized.startsWith('move-')) {
    const dir = normalized.slice('move-'.length);
    const to = roomsOf(state)[player.room]?.exits?.[dir];
    if (!to) throw Error('这里没有那个出口。');
    player.room = to;
    // 换屋之后上一间屋的那块不算数了：落到新屋的入口块，没有就空着。
    player.spot = entrySpot(state, to);
    events.push(`${player.name}走到了${fillTokens(roomsOf(state)[to].name, state)}`);
  }

  if (normalized === 'assist') {
    const mate = state.players.find((p, seat) => seat !== state.current && p.room === player.room);
    if (!mate) throw Error('身边没别人，插不上手。');
    state.assist = { round: state.round, seat, name: player.name, target: mate.name };
    events.push(`${player.name}给${mate.name}打下手`);
  }

  if (normalized === 'intimate') {
    const mate = state.players.find((p, seat) => seat !== state.current && p.room === player.room);
    if (!mate) throw Error('身边没别人。');
    const gains = [];
    for (const p of [player, mate]) {
      const before = p.hp;
      p.hp = Math.min(p.maxHp, p.hp + 6);
      gains.push(p.name + (p.hp > before ? ' +' + (p.hp - before) : ' 已满'));
      if (!Array.isArray(p.status)) p.status = [];
      p.status = p.status.filter(s => s.name !== '餍足');
      p.status.push({ name: '餍足', kind: 'buff', note: '身上暖着，心跳缓下来', until: state.round + 3 });
    }
    state.intimateRound = state.round;
    events.push('【亲密】' + player.name + ' 与 ' + mate.name + ' 亲近——' + gains.join('、') + '，两人都得「餍足」（3 轮）');
  }

  if (normalized === 'echo-refuse') {
    const t = state.tempt;
    if (!t || t.seat !== seat || t.answered) throw Error('这会儿没有要回绝的招揽。');
    t.answered = 'refused';
    const got = grantEchoResonance(state);
    events.push('【回绝】' + player.name + ' 把磐石那套话甩了回去' + (got ? '——回波共振到手：这一局谁也不能被拉去对立，亲密也解锁了（档位仍随健康度走，不锁）' : ''));
  }

  if (normalized === 'echo-accept') {
    const t = state.tempt;
    if (!t || t.seat !== seat || t.answered) throw Error('这会儿没有要应下的招揽。');
    t.answered = 'accepted';
    events.push('【应下】' + player.name + ' 应下了磐石的话头——还没转向对立，要不要动手由 ' + player.name + ' 自己定');
  }

  if (normalized === 'echo-comeback') {
    if (!hostileSeats(state).includes(seat)) throw Error('这会儿没有转向对立，谈不上回头。');
    state.betrayedSeats = hostileSeats(state).filter(i => i !== seat);
    const got = grantEchoResonance(state);
    events.push('【自己回来】' + player.name + ' 自己走回了同伴那边' + (got ? '——回波共振到手：这一局谁也不能被拉去对立，亲密也解锁了（档位仍随健康度走，不锁）' : ''));
  }

  if (rawId.startsWith('act-')) {
    const target = rawId.startsWith('act-npc-')
      ? npcsOf(state)[rawId.slice('act-npc-'.length)]
      : state.players[Number(rawId.slice('act-player-'.length))];
    if (!target) throw Error('这里没有那个人。');
    events.push(`${player.name}动起手来，冲着${rawId.startsWith('act-npc-') ? fillTokens(target.name, state) : target.name}`);
    events.push('（动手要过裁判判定，成败和后果由这一轮结算说了算）');
  }

  state.seq = (state.seq ?? 0) + 1;
  state.pending = [...state.pending.filter(a => a.seat !== seat), { seat, name: player.name, action: rawId, label: actionLabel, ...(gotoSpotId ? { gotoSpotId } : {}) }];

  if (state.pending.length < state.players.length) {
    state.current = nextSeat(state);
    state.message = `轮到 ${state.players[state.current].name}。`;
    return { state, events };
  }

  // 两位都交完了：这一轮交给裁判写。
  const acts = state.pending;
  state.pending = [];
  state.current = 0;

  const detail = [];
  let skipEvent;
  try {
    const detailLevel = state.gmDetail ?? currentDetail();
    const gm = fillGmTokens(await judgeTurn(state, acts, detailLevel), state);
    skipEvent = gm.skipEvent;
    applyGmEffects(state, gm, detail, state.assist ?? null);
    applyNewNpcs(state, gm.npcs, acts, detail);
    if (gm.event?.text) {
      state.eventCards = [...(state.eventCards ?? []), { round: state.round, seq: state.seq, title: gm.event.title || '变故', text: gm.event.text }];
      detail.push('【事件】' + (gm.event.title || '变故') + '：' + gm.event.text.slice(0, 80));
    }
    resolveCombat(state, acts, gm.combat, detail);
    for (const t of detail) if (String(t).startsWith('【遭遇】')) state.eventCards = [...(state.eventCards ?? []), { round: state.round, seq: state.seq, title: '遭遇', text: String(t).replace(/^【遭遇】\s*/, '') }];
    const roomIdsBefore = new Set(Object.keys(roomsOf(state)));
    detail.push(...mergeRooms(state, gm.newRooms).map(t => '（造）' + t));
    detail.push(...applyLayout(state, gm.layout).map(t => '（布局）' + t));
    applyLinks(state, gm.links, acts, detail);
    applyGmDoors(state, gm.doors, acts, detail);
    resolveDoors(state, acts, Object.keys(roomsOf(state)).filter(id => !roomIdsBefore.has(id)), detail);
    state.narrative = composeNarrative(gm, { detail: detailLevel, names: state.players.map(p => p.name) });
    if (Array.isArray(state.gmSceneLog) && state.gmSceneLog.length) {
      state.narrative = [state.narrative, ...state.gmSceneLog.slice(-3)].filter(Boolean).join('\n\n');
      state.gmSceneLog = [];
    }
    state.scene = gm.scene;
    state.clock = readClock(gm.clock, state.clock);
    state.npcLines = gm.npcLines;
    state.artPrompt = gm.draw?.trim() || fallbackArtPrompt(state);
    state.message = gm.recap || '这一轮结算完了。';
    if (!gm.parsed) {
      detail.push('（裁判这次没按格式回，整段当场面处理）');
    }
  } catch (error) {
    // 平台保留上一次成功提交的快照，暂停鲸席，等待手动重试。
    throw Error('裁判没应答，本轮未结算，请重试：' + String(error?.message ?? error).slice(0, 120));
  }

  delete state.gmError;
  for (const a of acts) state.moveCounts[a.name] = (state.moveCounts[a.name] ?? 0) + 1;
  state.log = [...(state.log ?? []), { round: state.round, acts, narrative: state.narrative, npcLines: state.npcLines ?? [] }].slice(-20);
  state.assist = null;
  state.round += 1;
  settleEnvEvent(state, skipEvent, state.round - 1);
  if (!state.finished) drawEnvEvent(state);
  for (const p of state.players) {
    if (Array.isArray(p.status)) p.status = p.status.filter(item => {
      if (!item.until || item.until >= state.round) return true;
      state.gmChanges.push(`${p.name} 不再「${item.name}」`);
      return false;
    });
  }
  await writeTurnLog(state, acts, state.narrative, detail, state.lastUsage);
  events.push(...detail);
  return { state, events };
}

// ---------- 公开盘面 ----------

// 早先裁判把 JSON 整段当场面落过盘（多写一个 } 导致解析失败）。
// 展示时再按宽容解析试一次：只改 view 的输出，不动存档。
function sceneText(text) {
  const raw = String(text ?? '');
  const t = raw.trim();
  const looksJson = (t.startsWith('{') && t.includes('"scene"')) || t.includes('","npcLines"') || t.includes('","recap"') || t.includes('","clock"');
  if (!looksJson) return raw;
  try {
    const gm = parseGm(t);
    if (gm.parsed && gm.scene) return gm.scene;
  } catch { /* 照原文返回 */ }
  return raw;
}

export function view(state) {
  checkRules(state);
  if (!state.worldId) worldOf(state);
  if (state.phase === 'lobby') return lobbyView(state);
  ensureEnvEvents(state);
  const sc = scenarioFor(state);
  const player = state.players[state.current];
  const row = roomsOf(state);
  const fillText = value => typeof value === 'string' ? fillTokens(value, state) : value;
  const quests = questList(state, sc);
  const room = row[player.room];
  const players = state.players.map((p, seat) => ({
    seat,
    role: p.role,
    name: p.name,
    hp: p.hp,
    maxHp: p.maxHp,
    shield: Number(p.shield) || 0,
    room: p.room,
    roomName: fillTokens(row[p.room]?.name ?? p.room, state),
    stats: playerStats(p),
    inventory: [...p.inventory],
    titles: [...(p.titles ?? [])],
    status: (p.status ?? []).map(item => ({ ...item })),
    gold: p.gold,
    spot: p.spot ?? null,
    combatFlags: { downed: isDown(p), defending: p.combatFlags?.defending === true },
  }));
  return {
    board: {
      worldId: state.worldId ?? '',
      scenario: {
        id: sc.id,
        title: fillTokens(sc.title, state),
        hook: fillTokens(sc.hook, state),
        preface: fillTokens(sc.preface ?? '', state),
        goals: Array.isArray(sc.goals) ? sc.goals.map(fillText) : fillText(sc.goals),
        unlimited: sc.id === 'unlimited',
      },
      quests: quests.map(q => ({
        ...q,
        title: fillTokens(q.title ?? '', state),
        note: fillTokens(q.note ?? '', state),
        candidates: Array.isArray(q.candidates) ? q.candidates.map(fillText) : q.candidates,
      })),
      questsAllClosed: quests.length > 0 && quests.every(q => ['done', 'failed'].includes(q.state)),
      readyToEnd: state.readyToEnd === true,
      readyReason: state.readyReason ?? '',
      endTone: state.endTone ?? '',
      summary: state.summary ? structuredClone(state.summary) : null,
      itemMeta: structuredClone(state.itemMeta ?? {}),
      room: {
        id: player.room,
        name: fillTokens(room.name, state),
        description: fillTokens(room.description ?? '', state),
        tags: [...(room.tags ?? [])],
        spots: spotsHere(state, room, player.room),
        exits: Object.entries(room.exits).map(([dir, to]) => ({
          dir,
          label: dirLabels[dir] ?? dir,
          to,
          toName: fillTokens(row[to]?.name ?? to, state),
        })),
        doors: Object.entries(room.doors ?? {}).map(([dir, door]) => ({
          dir,
          label: dirLabels[dir] ?? dir,
          name: door?.label ?? '门',
        })),
      },
      npcsHere: Object.entries(npcsOf(state)).filter(([, n]) => n.room === player.room)
        .map(([id, n]) => ({ id, name: fillTokens(n.name, state), desc: fillTokens(n.desc ?? '', state) })),
      narrative: fillTokens(sceneText(state.narrative) || sc.opening, state),
      scene: sceneText(state.scene ?? ''),
      npcLines: [...(state.npcLines ?? [])],
      gmDetail: state.gmDetail ?? currentDetail(),
      usage: state.usage ? structuredClone(state.usage) : null,
      history: (state.log ?? []).slice(-12).map(entry => ({ round: entry.round, narrative: fillTokens(sceneText(entry.narrative), state), acts: entry.acts.map(a => `${a.name}：${a.label}`) })),
      flags: { ...state.flags },
      pending: state.pending.map(a => ({ name: a.name, label: a.label })),
      assist: state.assist ?? null,
      combat: state.combat && (state.combat.mobs ?? []).some(m => m.hp > 0)
        ? { mobs: state.combat.mobs.filter(m => m.hp > 0).map(m => ({ uid: m.uid, name: m.name, hp: m.hp, maxHp: m.maxHp, ac: m.ac })) }
        : null,
      betrayedSeats: [...hostileSeats(state)],
      tempt: state.tempt ? { ...state.tempt } : null,
      relic: echoView(state),
      ending: state.ending,
      artPrompt: state.artPrompt ?? '',
      artKey: bindArt(state).artKey,
      worldRooms: Object.entries(row).map(([id, r]) => ({ id, name: fillTokens(r.name, state), gm: Boolean(r.gm), exits: { ...(r.exits ?? {}) },
        pos: validRoomPos(r.pos) ? [r.pos[0], r.pos[1]] : null, z: Number.isInteger(r.z) ? r.z : 0,
        doors: Object.entries(r.doors ?? {}).map(([dir, d]) => ({ dir, name: d?.label ?? '门' })) })),
      rooms: Object.entries(row).map(([id, r]) => ({ id, name: fillTokens(r.name, state), gm: Boolean(r.gm), spots: spotsHere(state, r, id) })),
      gmNotes: [...(state.gmNotes ?? [])].filter(t => !String(t).startsWith('写法：')).slice(-8),
      eventCards: [...(state.eventCards ?? [])].slice(-8),
      asks: [...(state.asks ?? [])].slice(-6),
      gmSaid: [...(state.gmSaid ?? [])].slice(-4),
      gmError: state.gmError ?? '',
    },
    players,
    current: state.current,
    clock: readClock(state.clock),
    round: state.round,
    rounds: null,
    finished: state.finished,
    phase: state.finished ? 'finished' : 'table',
    tableHint: state.tableHint,
    actions: state.finished ? [] : legalActions(state),
    rankings: [],
    message: state.message || '',
    seq: state.seq ?? 0,
  };
}

// ---------- 给 AI 席（桌上那位玩家）看的 ----------

export function modelView(desk, { seat = desk.current, mode = 'turn' } = {}) {
  if (desk.phase === 'lobby') return { 状态: '等待真人选择剧本' };
  const me = desk.players[seat];
  const other = desk.players.find(p => p.seat !== seat);
  const acts = (desk.board?.pending ?? []).map(a => `${a.name}：${a.label}`);
  const roaming = desk.board?.scenario?.unlimited === true;
  const behaviorLevel = gmSettings().behavior;
  const base = {
    ...((desk.tableHint ?? readGameConfig().tableHint) === false ? {} : {
      戏里: behaviorHint(behaviorLevel, me?.name ?? '桌上的这位'),
    }),
    座次: desk.players.map(p => `${p.seat}号 ${p.name}（${p.role === 'whale' ? '你' : p.role === 'human' ? '真人' : '内置'}）`),
    规则: '合作跑团。你和另一位玩家各走一步算一轮，两步交齐后裁判才写这一轮的场面。你只决定自己这一步做什么；别替对方决定，也别在桌面外补设定。' + (roaming ? '这一局是漫游档，没有案子要破，也没有进度要追。' : ''),
    回合: desk.round,
    我在这: { 名字: me?.name, 位置: me?.roomName, HP: `${me?.hp}/${me?.maxHp}`, 物品: me?.inventory },
    对方: other ? { 名字: other.name, 位置: other.roomName, HP: `${other.hp}/${other.maxHp}`, 物品: other.inventory } : null,
    这一轮已经交了: acts.length ? acts : '（还没有，你先走也行）',
    最近场面: desk.board?.narrative,
    已知线索: desk.board?.flags ?? {},
    出口: desk.board?.room?.exits?.map(e => `${e.label}→${e.toName}`),
    同屋的人: (desk.board?.npcsHere ?? []).map(n => n.name),
    磐石的招揽: desk.board?.tempt && desk.board.tempt.seat === seat
      ? (desk.board.tempt.blocked
        ? '磐石刚才想对你说话——回波共振把那一段滤成了沙沙的杂音，你什么都没听清。'
        : desk.board.tempt.answered === 'accepted'
          ? '你应下了磐石的话头（还没转向对立，要不要动手由你自己定）。'
          : desk.board.tempt.answered === 'refused'
            ? '你回绝了磐石。'
            : { 条件: desk.board.tempt.offer, 原话: desk.board.tempt.text, 你能选: '交 echo-refuse 回绝它（回波共振到手、从此免疫对立），或交 echo-accept 应下它（只接话头、不立刻翻脸），也可以什么都不做。' })
      : undefined,
    战斗: desk.board?.combat ? { 怪: desk.board.combat.mobs.map(m => m.uid + ' ' + m.name + ' HP ' + m.hp + '/' + m.maxHp + ' AC ' + m.ac), 动作: 'combat-attack-… 是打某只怪；combat-defend 防御，combat-feint 佯攻，combat-guard 挡刀，combat-rescue 救人，combat-flee 脱身' } : undefined,
    屋内分区: (desk.board?.room?.spots ?? []).map(s => s.name + (s.who?.length ? '（' + s.who.join('、') + '）' : '')),
    团队总结: desk.board?.summary ?? undefined,
    结局: desk.finished ? desk.board?.ending || '已结束' : undefined,
  };
  // 桌边说话轮（chat / postgame）：不给动作清单，不催推进，只回一句话。
  if (mode !== 'turn') {
    return {
      ...base,
      这一轮: mode === 'postgame' ? '这局已经结束，桌上的人在闲聊。' : '桌边有人在跟你说话。',
      怎么回: '整条回复只有一个 JSON 对象，形如 {"say":"你要说的话"}；不想说就返回 {}。前后不要写任何解释，不要用代码块包起来，不要交第二个对象。话里若要转述别人说的原话，用「」括起来，不要用英文双引号——那是英文 JSON 的引号，写进去这段就坏了。这轮没有动作可交，不用挑动词、不用推进剧情，也别给同伴派下一步该干什么；动作清单这一轮不存在，别提它。',
      画图: '想让引擎画一张图，就在 say 末尾附上〔画：镜头｜描述〕，只写一个。镜头用 场景 / 特写 / 人像 / 多人（双人、三人也认）；例：〔画：多人｜两人并肩坐在炉火前，笑着〕、〔画：人像｜同伴的名字｜半身，微笑着〕、〔画：场景〕。玩家点名要图（说“画一张”“给我画”之类）就直接附上；你自己想画也照写，届时会先问一句要不要画。不想画就不写。',
    };
  }
  return {
    ...base,
    可选动作: (desk.actions ?? []).filter(item => !['finish', 'ask', 'gmnote', 'goto'].includes(item.id)).map(item => item.id + '｜' + item.label),
    请这样回: '{"action":"<可选动作里的一个 id，原样抄>","payload":"<可选：一句补充，或该动作要求的参数>","say":"<可选：只对同伴说的一句，会进桌聊>"}。整条回复只有这一个 JSON 对象，前后不加解释、不用代码块；说话里要引用原话就用「」，别写英文双引号。',
    动作写法: '只交现有动作 id；想补一句具体怎么做，可以在同一对象里加 payload（字符串，一句话），引擎会接在动作后面。桌聊只用于同伴交流。',
    画图: '想让引擎画一张图，就在 say 末尾附上〔画：镜头｜描述〕，只写一个。镜头用 场景 / 特写 / 人像 / 多人（双人、三人也认）；例：〔画：多人｜两人并肩坐在炉火前，笑着〕、〔画：人像｜同伴的名字｜半身，微笑着〕、〔画：场景〕。玩家点名要图（说“画一张”“给我画”之类）就直接附上；你自己想画也照写，届时会先问一句要不要画。不想画就不写。',
    动词: `你和${other?.name ?? `对方`}用的是同一套动词：察看、听、走（move-方向）、搭话（talk-某人）、动手（act-某人）、协助、做点别的（free）、等一等。别跳过这套自己讲故事。`,
    ...(roaming ? { 漫游档: '这里没有案子要破。可以挑「等一等」或「做点别的」，只写你在干嘛、说两句闲话；不必每轮都推剧情，可以陪同伴随便走走。' } : {}),
  };
}

export function modelActions(desk, { seat = desk.current } = {}) {
  if (seat !== desk.current) return null;
  return null;
}

export function bot() {
  return null;
}
