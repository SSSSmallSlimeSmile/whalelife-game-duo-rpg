// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
import { mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync, lstatSync } from 'node:fs';
import { defaultWorldId, loadWorld, worldDirectory } from './worlds.mjs';

// 外部按编号选包。同一次请求里可传已校验的包，避免每份自定剧本重读整张地图。
function packOf(world = defaultWorldId()) {
  return typeof world === 'string' ? loadWorld(world) : world;
}

function dirOf(worldId) {
  const root = worldDirectory(worldId);
  const stat = lstatSync(new URL('custom', root), { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error('自定义剧本目录无效');
  return new URL('custom/', root);
}

const customId = /^custom_[0-9a-z]{6}$/;
function field(value, name, max = 8000, optional = false) {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || (!optional && !value.trim())) throw Error(name + ' 必须填写文字');
  if (Array.from(value).length > max) throw Error(name + ' 不能超过 ' + max + ' 字');
  return value.trim();
}
function list(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error(name + ' 必须是数组');
  return value;
}
function texts(value, name) {
  return list(value,name).map((v,i) => field(v, name + '[' + i + ']'));
}
const LENGTHS = ['短篇','中篇','长篇'];
// 长短标签：剧本自带 length 就用它；没写就按任务条数推（2 条以内短篇，3-4 中篇，5 条以上长篇；没有任务＝漫游，不打标）。
export function lengthOf(sc) {
  const raw = typeof sc?.length === 'string' ? sc.length.trim() : '';
  if (LENGTHS.includes(raw)) return raw;
  const n = Array.isArray(sc?.quests) ? sc.quests.length : 0;
  return n === 0 ? '' : n <= 2 ? '短篇' : n <= 4 ? '中篇' : '长篇';
}
const withLength = list => list.map(sc => ({ ...sc, length: lengthOf(sc) }));
function normalize(v, rooms) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('剧本必须是一个 JSON 对象');
  const title = field(v.title,'title 标题',40);
  const hook = field(v.hook,'hook 引子',400);
  const details = field(v.details,'details 底细',1200);
  const opening = field(v.opening,'opening 开场白',8000,true);
  const startingRoom = field(v.startingRoom,'startingRoom 起始房间',80,true);
  if (startingRoom && !Object.hasOwn(rooms,startingRoom)) throw Error('startingRoom 找不到房间 ' + startingRoom);
  const quests = list(v.quests,'quests').map((q,i) => ({
    id: String(i+1), title: field(q?.title,'quests[' + i + '].title'),
    evidence: texts(q?.evidence,'quests[' + i + '].evidence'),
  }));
  const seen = new Set();
  const ends = list(v.ends,'ends').map((e,i) => {
    const prefix = 'ends[' + i + '].';
    const tone = field(e?.tone,prefix+'tone');
    if (!['成','败','悬'].includes(tone) || seen.has(tone)) throw Error(prefix + 'tone 只能选成、败、悬，且不能重复');
    seen.add(tone);
    return { tone, condition: field(e.condition,prefix+'condition'), vibe: field(e.vibe,prefix+'vibe') };
  });
  const genre = typeof v.genre === 'string' ? Array.from(v.genre.trim()).slice(0,8).join('') : '';
  const length = typeof v.length === 'string' ? v.length.trim() : '';
  if (length && !LENGTHS.includes(length)) throw Error('length 只能写短篇、中篇、长篇，或留空');
  return { title,hook,genre,length,details,opening,startingRoom,quests,ends,rewards:texts(v.rewards,'rewards') };
}

export function validateScenario(input, world) {
  const { scenarios, rooms } = packOf(world);
  const json = typeof input === 'string' ? input : JSON.stringify(input);
  if (!json) throw Error('请填写剧本');
  if (Array.from(json).length > 8000) throw Error('剧本 JSON 不能超过 8000 字符');
  let value;
  try { value = JSON.parse(json); } catch { throw Error('JSON 格式错误，请检查引号、逗号和括号'); }
  if (Object.hasOwn(scenarios,value?.id)) throw Error('id 与内置剧本冲突');
  return normalize(value, rooms);
}
function customPath(id, dir) {
  if (typeof id !== 'string' || !customId.test(id)) throw Error('只能操作自定义剧本');
  return new URL(id + '.json',dir);
}
export function getScenario(id, world) {
  const pack = packOf(world);
  if (Object.hasOwn(pack.scenarios,id)) return structuredClone(pack.scenarios[id]);
  if (typeof id !== 'string' || !customId.test(id)) throw Error('这个剧本不属于这个世界');
  const file = customPath(id, dirOf(pack.id));
  if (!lstatSync(file,{throwIfNoEntry:false})?.isFile()) throw Error('这个剧本不属于这个世界');
  return { id, ...normalize(JSON.parse(readFileSync(file,'utf8')), pack.rooms) };
}
export function listScenarios(world) {
  const pack = packOf(world);
  const dir = dirOf(pack.id);
  const result = Object.values(pack.scenarios);
  let files;
  try { files = readdirSync(dir).sort(); } catch (e) { if (e.code === 'ENOENT') return withLength(result); throw e; }
  for (const file of files) {
    if (!file.endsWith('.json') || !customId.test(file.slice(0,-5))) continue;
    const id = file.slice(0,-5);
    if (Object.hasOwn(pack.scenarios,id)) continue;
    try { result.push(getScenario(id, pack)); }
    catch (error) { console.warn('跳过损坏的剧本', file, error.message); }
  }
  return withLength(result);
}
export function saveScenario(input, world) {
  const pack = packOf(world);
  const value = validateScenario(input, pack);
  const dir = dirOf(pack.id);
  mkdirSync(dir,{recursive:true});
  const now = Date.now();
  for (let i=0; i<100; i++) {
    const id = 'custom_' + (now+i).toString(36).slice(-6);
    if (Object.hasOwn(pack.scenarios,id)) throw Error('id 与内置剧本冲突');
    try {
      writeFileSync(customPath(id, dir), JSON.stringify({id,...value},null,2)+'\n',{flag:'wx'});
      return id;
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw Error('生成的剧本编号重复，请重试');
}
export function deleteScenario(id, world) {
  const pack = packOf(world);
  if (Object.hasOwn(pack.scenarios,id)) throw Error('只能操作自定义剧本');
  const file = customPath(id, dirOf(pack.id));
  if (!lstatSync(file,{throwIfNoEntry:false})?.isFile()) throw Error('该剧本不存在');
  unlinkSync(file);
}

