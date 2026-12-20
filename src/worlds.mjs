// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
import { readFileSync, readdirSync, rmSync } from 'node:fs';

const root = new URL('../worlds/', import.meta.url);
const worldKey = /^[a-z][a-z0-9_]{2,23}$/;
const directions = new Set(['north', 'south', 'east', 'west', 'up', 'down']);

export function defaultWorldId() {
  const worlds = listWorlds();
  return worlds.some(w => w.id === 'village') ? 'village' : worlds[0]?.id ?? 'village';
}

export function worldDirectory(id) {
  if (typeof id !== 'string' || !worldKey.test(id)) throw Error('世界编号不合法');
  return new URL(id + '/', root);
}

function readJson(dir, file) {
  return JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
}

function manifest(id, dir = worldDirectory(id)) {
  const meta = readJson(dir, 'world.json');
  if (meta?.schema !== 1 || meta.id !== id) throw Error('世界包版本或编号不匹配：' + id);
  if (typeof meta.title !== 'string' || !meta.title.trim()) throw Error('世界包缺少标题：' + id);
  return meta;
}

// 只扫入口。临时目录和缺入口的文件夹不参与枚举。
export function listWorlds() {
  const worlds = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !worldKey.test(entry.name)) continue;
    try {
      const { id, title, summary } = manifest(entry.name);
      worlds.push({ id, title, summary });
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('跳过无效的世界包入口', entry.name, err.message);
    }
  }
  return worlds;
}

// 删一个世界包：只删「以后还能开的那份」。快照把世界冻在 state 里，老局照样能翻。
export function deleteWorld(id) {
  const dir = worldDirectory(id);
  const alive = listWorlds();
  if (!alive.some(item => item.id === id)) throw Error('没有这个世界包：' + id);
  if (alive.length <= 1) throw Error('只剩这一个世界了，删了就没得玩。');
  const { title } = manifest(id);
  rmSync(dir, { recursive: true, force: true });
  return { id, title, rest: alive.filter(item => item.id !== id).map(item => item.id) };
}

function record(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('世界包字段格式不对：' + field);
  return value;
}

export function loadWorld(id, dir = worldDirectory(id)) {
  const meta = manifest(id, dir);
  const { startingRoom, attireEra, seeds, attire } = meta;
  const map = record(readJson(dir, 'map.json').rooms, 'rooms');
  const cast = record(readJson(dir, 'npcs.json'), 'npcs');
  const scripts = record(readJson(dir, 'scenarios.json'), 'scenarios');
  // 怪物和武器是可选的：没有这两个文件的世界（轨道站）照常开，只是打不了架。
  let creatures = {}, items = {};
  for (const [file, key] of [['creatures.json', 'creatures'], ['items.json', 'items']]) {
    try { const got = record(readJson(dir, file), key); if (key === 'creatures') creatures = got; else items = got; }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  if (typeof startingRoom !== 'string' || !Object.hasOwn(map, startingRoom)) throw Error('起始屋不存在：' + startingRoom);
  if (typeof attireEra !== 'string' || !attireEra.trim()) throw Error('这个世界包不完整，缺 attireEra');
  if (!Object.keys(cast).length) throw Error('这个世界包不完整，缺 npcs');
  if (!seeds?.human || !seeds?.whale) throw Error('这个世界包不完整，缺 seeds');
  if (meta.events !== undefined) {
    if (!Array.isArray(meta.events) || meta.events.length > 24) throw Error('环境事件必须是数组，最多 24 条');
    const ids = new Set();
    for (const event of meta.events) {
      const { id, title, text, rooms } = record(event, 'events');
      if (typeof id !== 'string' || !/^[a-z][a-z0-9_]{1,23}$/.test(id) || ids.has(id)) {
        throw Error('环境事件编号无效或重复：' + id);
      }
      ids.add(id);
      event.title = typeof title === 'string' ? title.trim() : '';
      event.text = typeof text === 'string' ? text.trim() : '';
      if (!event.title || event.title.length > 12) throw Error('环境事件标题要 1–12 个字符：' + id);
      if (event.text.length < 8 || event.text.length > 240) throw Error('环境事件正文要 8–240 个字符：' + id);
      if (rooms === undefined) continue;
      if (!Array.isArray(rooms)) throw Error('环境事件的 rooms 必须是数组：' + id);
      for (const room of rooms) {
        if (typeof room !== 'string' || !Object.hasOwn(map, room)) {
          throw Error('环境事件引用了不存在的房间：' + id + '.' + room);
        }
      }
    }
  }
  // 世界的初始服装（可选，但给了就要两位都写）：每段 3–200 字符的英文短语。
  let worldAttire = null;
  if (attire !== undefined) {
    const a = record(attire, 'attire');
    worldAttire = {};
    for (const role of ['human', 'whale']) {
      const text = typeof a[role] === 'string' ? a[role].trim() : '';
      if (text.length < 3 || text.length > 200 || !/[a-z]/i.test(text) || /[^\x20-\x7e\s]/.test(text)) {
        throw Error('世界包的初始服装不完整：attire.' + role + '（要 3–200 个字符的英文短语）');
      }
      worldAttire[role] = text;
    }
  }

  const npcs = {}, looks = {};
  for (const [key, card] of Object.entries(cast)) {
    const { legacyId = key, name, home, defaultSpot, desc, tone, look } = card;
    if (Object.hasOwn(map, key) || Object.hasOwn(map, legacyId)) throw Error('人物 id 与房间 id 撞名：' + key);
    if (typeof legacyId !== 'string' || !/^[a-z][a-z0-9_]*$/.test(legacyId) || Object.hasOwn(npcs, legacyId)) {
      throw Error('人物编号无效或重复：' + key);
    }
    if (typeof home?.room !== 'string' || !Object.hasOwn(map, home.room)) throw Error('人物所在房间不存在：' + key);
    const npc = { name, room: home.room };
    const spot = home.spot ?? defaultSpot;
    if (spot != null) {
      if (!map[home.room].spots?.some(s => s.id === spot)) throw Error('人物所在分区不存在：' + key);
      npc.spot = spot;
    }
    npcs[legacyId] = { ...npc, desc, tone };
    looks[legacyId] = { look };
  }

  // 盘面房间沿用原形状，画面描述只进画风快照，不发给裁判或地图。
  const roomArt = Object.create(null);
  const rooms = Object.fromEntries(Object.entries(map).map(([key, source]) => {
    const { art = [], light = '', ...room } = source;
    room.exits ??= {};
    for (const [direction, target] of Object.entries(record(room.exits, key + '.exits'))) {
      if (!directions.has(direction) || typeof target !== 'string' || !Object.hasOwn(map, target)) {
        throw Error('房间出口无效：' + key + '.' + direction + ' → ' + target);
      }
    }
    // 地图坐标、层和「还没探明方向的门」：都可选，缺了由引擎推。
    if (room.pos !== undefined && (!Array.isArray(room.pos) || room.pos.length !== 2 || !room.pos.every(v => Number.isFinite(v)))) {
      throw Error('房间坐标无效：' + key + '.pos（要 [x, y] 两个数字）');
    }
    if (room.z !== undefined && !Number.isInteger(room.z)) throw Error('房间层数无效：' + key + '.z（要整数）');
    if (room.doors !== undefined) {
      const doors = record(room.doors, key + '.doors');
      const norm = {};
      for (const [dir, value] of Object.entries(doors)) {
        if (!directions.has(dir)) throw Error('未探明门的方向无效：' + key + '.' + dir);
        if (room.exits[dir]) throw Error('同一方向不能既是出口又是门：' + key + '.' + dir);
        const label = typeof value === 'string' ? value : (value?.label ?? '');
        norm[dir] = { label: String(label).trim().slice(0, 12) || '一扇门' };
      }
      room.doors = norm;
    }
    // 分区名里的 {human} {whale} {pair} 留到开局再换（那时才知道这桌玩家的名字）。
    for (const spot of room.spots ?? []) {
      spot.name = spot.name.replace(/\{(\w+)\}/g, (all, ref) => {
        if (ref === 'human' || ref === 'whale' || ref === 'pair') return all;
        const person = Object.hasOwn(cast, ref) ? cast[ref] : seeds[ref];
        if (!person?.name) throw Error('分区名称引用了未知人物：' + ref);
        return person.name;
      });
    }
    roomArt[key] = { art, light };
    return [key, room];
  }));
  // 剧本可以自带衣着覆盖（可选）：这一场戏里两人穿什么，比如应急服。
  const scenarios = Object.fromEntries(Object.entries(scripts).map(([key, data]) => {
    const sc = { ...data, id: key };
    if (data?.attire !== undefined) {
      const a = record(data.attire, key + '.attire');
      const out = {};
      for (const role of ['human', 'whale']) {
        if (typeof a[role] === 'string' && a[role].trim()) out[role] = a[role].trim().slice(0, 200);
      }
      sc.attire = out;
    }
    return [key, sc];
  }));
  // 世界包不必为漫游档多写一份：没有就按这个包自己的摘要和起点补一份。
  if (!Object.hasOwn(scenarios, 'unlimited')) {
    const summary = typeof meta.summary === 'string' ? meta.summary.trim() : '';
    scenarios.unlimited = {
      id: 'unlimited',
      genre: '漫游',
      title: '漫游 · ' + meta.title,
      hook: [summary, '这一局没有案子，也没有要赶的活。可以随便走、随便聊，看看这个地方长什么样。'].filter(Boolean).join('\n'),
      preface: [summary, '这一局没有案子，也没有输赢。随便走走，看看这个地方长什么样。'].filter(Boolean).join(' '),
      details: '这一档不设收束，也不判成败。照着玩家走，别催，别自己造一个案子出来收尾，也别把「任务完成」这类话写进场面。',
      opening: '',
      startingRoom: '',
      quests: [],
      rewards: [],
      ends: [],
      synthesized: true,
    };
  }
  return { ...meta, rooms, npcs, scenarios, creatures, items, worldArt: { attireEra, attire: worldAttire, npcs: looks, rooms: roomArt } };
}

// 兼容层和缺字段的历史存档共用这一份模板；每张桌各自持有副本。
export const defaultWorld = loadWorld(defaultWorldId());

