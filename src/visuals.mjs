// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rooms } from './world.mjs';
import { ensureSettings } from './store.mjs';

export { drawImage, geminiProviders, workflowFile, IP_WORKFLOW } from './art-backends.mjs';
export const roomIds = Object.keys(rooms);

export const DEFAULT_VISUALS = {
  "style": "anime",
  "attireEra": "medieval 14th century European fantasy village",
  "attireMode": "period",
  "lookMode": "manual",
  "lookModel": "",
  "players": {
    "human": {
      "look": "East-Asian man in his late twenties, short messy black hair, calm dark eyes, mature features, sharp jawline, lean build, light stubble",
      "attire": "auto",
      "attirePeriod": "linen shirt, rough woollen vest, patched trousers, muddy leather boots, short cloak",
      "lookPreset": "",
      "attireModern": "",
      "portraitNotes": {},
    },
    "whale": {
      "look": "young woman in her early twenties, smooth skin, healthy complexion, sharp chin, short black chin-length bob, wispy choppy bangs, hair framing both sides of her face, a single thin crimson streak in the left fringe, red inner hair layer beneath the black hair showing at both sides of her face, piercing red eyes, calm expression, tall and slender build, slender fingers",
      "attire": "auto",
      "attirePeriod": "homespun wool tunic, leather belt, patched linen apron over a plain dress, worn leather boots",
      "lookPreset": "",
      "attireModern": "",
      "portraitNotes": {},
      "negative": "earrings, stud earrings, hoop earrings, ear piercing",
    }
  },
  "npcs": {
    "marta_innkeeper": {
      "look": "woman in her fifties, plump, grey-streaked bun, flour-stained apron, shrewd eyes"
    },
    "sera_stranger": {
      "look": "hooded traveller, face half in shadow, worn cloak, foreign silver clasp"
    },
    "tobias_blacksmith": {
      "look": "huge burly blacksmith, soot-black arms, burn scars on both hands, leather apron"
    },
    "elder_morris": {
      "look": "stooped old elder, long white beard, gnarled oak staff, patched wool robe"
    },
    "captain_aldric": {
      "look": "weathered ex-soldier, short cropped grey hair, old legion badge, limp, chainmail under tabard"
    }
  }
};

// 视觉卡按角色槽存，不按名字存：玩家改了名字，卡和肖像都还在。
export const ROLE_KEYS = ['human', 'whale'];
// 旧版文件可能用玩家名当键；这里留一对通用名，既作兜底显示名，也按此顺序落到角色槽上。
const LEGACY_KEYS = ['玩家一', '玩家二'];

/** 名字 → 角色槽。seats 是这一局两人的名字，形如 { human: '玩家一', whale: '玩家二' }。 */
export function roleOf(name, seats = {}) {
  const n = String(name ?? '').trim();
  if (!n) return '';
  if (ROLE_KEYS.includes(n)) return n;
  // 平台显示名常带括号注音（「勘（kan）」），传「勘」也该认。
  const bare = text => String(text ?? '').replace(/\s*[（(][^()（）]*[)）]\s*$/, '').trim();
  for (const role of ROLE_KEYS) {
    const seat = String(seats?.[role] ?? '').trim();
    if (!seat) continue;
    const bs = bare(seat);
    if (n === seat || (bs && n === bs) || (bs && bare(n) === bs)) return role;
  }
  const legacy = LEGACY_KEYS.indexOf(n);
  return legacy >= 0 ? ROLE_KEYS[legacy] : '';
}

/** 取某人的视觉卡：先按角色槽，再退回按名字（兼容旧文件）。 */
export function playerCard(cards, who, seats = {}) {
  const role = roleOf(who, seats);
  const byRole = role ? cards?.players?.[role] : null;
  return byRole ?? cards?.players?.[String(who ?? '').trim()] ?? null;
}

/** 这几张角色卡上写的专属负向词（如「耳钉」），出图时叠到通用负向词后面。 */
export function negativeFor(cards, { kind = 'portrait', who = '', cast = [], seats = {} } = {}) {
  const names = kind === 'group'
    ? (Array.isArray(cast) && cast.length ? cast : String(who ?? '').split('+'))
    : kind === 'portrait' ? [who] : [];
  const out = [];
  for (const name of names) {
    const card = playerCard(cards, String(name ?? '').trim(), seats);
    const neg = typeof card?.negative === 'string' ? card.negative.trim() : '';
    if (neg) out.push(neg);
  }
  return [...new Set(out)].join(', ');
}

/** 把角色槽的卡摊回「名字 → 卡」，给只认名字的旧代码用。 */
export function namedPlayers(cards, seats = {}) {
  const out = {};
  for (const [index, role] of ROLE_KEYS.entries()) {
    const card = cards?.players?.[role];
    if (!card) continue;
    // 没给名字时退回旧名，只认名字的老代码路径照样查得到卡。
    const name = String(seats?.[role] ?? '').trim() || LEGACY_KEYS[index] || role;
    out[name] = card;
  }
  return out;
}
const pathOf = dir => join(dir instanceof URL ? fileURLToPath(dir) : dir, 'data', 'settings', 'visuals.json');
const validSeed = seed => Number.isInteger(seed) && seed >= 100000 && seed <= 999999999;
const validPortrait = value => typeof value === 'string' && /^[a-z0-9_-]{1,32}\.(png|jpe?g|webp)$/.test(value);
export const MAX_PORTRAITS = 6;
const validAttireText = text => typeof text === 'string' && text.trim().length >= 3 && text.trim().length <= 200
  && /[a-z]/i.test(text) && !/[^\x20-\x7e\s]/.test(text);
const validLook = look => typeof look === 'string' && look.trim().length >= 10 && look.trim().length <= 400
  && /[a-z]/i.test(look) && !/[^\x20-\x7e\s]/.test(look);

/** @returns {{players: Record<string, {look: string, attire: string, attirePeriod?: string, attireModern?: string, lookPreset?: string, portrait?: string, portraits?: string[], portraitNotes?: Record<string, string>, seed?: number}>, npcs: typeof DEFAULT_VISUALS.npcs, style: string, attireEra: string}} */
export function normalizeVisuals(raw) {
  const result = structuredClone(DEFAULT_VISUALS);
  if (['period', 'modern'].includes(raw?.attireMode)) result.attireMode = raw.attireMode;
  // 世界包可以带自己的时代：别让卡上的中世纪一直压着它。
  if (validAttireText(raw?.attireEra)) result.attireEra = raw.attireEra.trim();
  // 外貌写法：manual 手写 / auto 模型识别形象图后自动填充；lookModel 空 = 自动挑视觉模型。
  if (raw?.lookMode === 'auto' || raw?.lookMode === 'manual') result.lookMode = raw.lookMode;
  if (typeof raw?.lookModel === 'string' && raw.lookModel.trim().length <= 64) result.lookModel = raw.lookModel.trim();
  // 新文件用角色槽当键；旧文件用玩家名，按顺序落到 human / whale。
  const rawCards = raw?.players && typeof raw.players === 'object' ? raw.players : {};
  const oldCards = Object.entries(rawCards).filter(([key]) => !ROLE_KEYS.includes(key) && !LEGACY_KEYS.includes(key));
  for (const role of ROLE_KEYS) {
    const value = rawCards[role] ?? rawCards[LEGACY_KEYS[ROLE_KEYS.indexOf(role)]] ?? oldCards.shift()?.[1];
    const card = result.players[role];
    if (!value || typeof value !== 'object') continue;
    if (validLook(value.look)) card.look = value.look.trim();
    if (['auto', 'period', 'modern'].includes(value.attire)) card.attire = value.attire;
    if (validAttireText(value.attirePeriod)) card.attirePeriod = value.attirePeriod.trim();
    if (typeof value.attireModern === 'string' && (value.attireModern.trim() === '' || validAttireText(value.attireModern))) card.attireModern = value.attireModern.trim();
    // 角色专属的负向词（比如「不要耳钉」），出图时叠在通用负向词后面。
    if (typeof value.negative === 'string' && value.negative.trim()) card.negative = value.negative.trim().slice(0, 300);
    // 形象预设：玩家自己上传/粘贴的原文（任意语言），不被识别覆盖，编辑形象时当准绳。
    if (typeof value.lookPreset === 'string') card.lookPreset = value.lookPreset.trim().slice(0, 2000);
    // 留空的固定种子不写入文件，每次出图重新抽取。
    if (!Object.hasOwn(value, 'seed')) delete card.seed;
    else if (validSeed(value.seed)) card.seed = value.seed;
    // 形象图另作参考输入，不把路径写进提示词。
    // 可以多张（为人物三视图 / 参考图 LoRA 留的）：portraits 是数组，portrait 恒等于第一张，旧代码照旧读得到。
    const shots = Array.isArray(value.portraits) ? value.portraits.filter(validPortrait) : [];
    if (validPortrait(value.portrait) && !shots.includes(value.portrait)) shots.unshift(value.portrait);
    const uniq = [...new Set(shots)].slice(0, MAX_PORTRAITS);
    if (uniq.length) { card.portraits = uniq; card.portrait = uniq[0]; }
    else { delete card.portrait; delete card.portraits; }
    // 每张形象图的备注（部位描述之类；为三视图 / 参考图 LoRA 留的），按文件名记，重排不丢。
    const rawNotes = value.portraitNotes && typeof value.portraitNotes === 'object' ? value.portraitNotes : {};
    const notes = {};
    for (const file of uniq) {
      const note = rawNotes[file];
      if (typeof note === 'string' && note.trim()) notes[file] = note.trim().slice(0, 120);
    }
    card.portraitNotes = notes;   // 始终带上（可能是空对象）：与发行默认同结构，升级合并不撞。
  }
  for (const [id, card] of Object.entries(result.npcs)) {
    const look = raw?.npcs?.[id]?.look;
    if (typeof look === 'string' && look.trim()) card.look = look;
  }
  return result;
}

export async function readVisuals(dir) {
  ensureSettings();
  try {
    return normalizeVisuals(JSON.parse(await readFile(pathOf(dir), 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return normalizeVisuals(null);
  }
}

export async function writeVisuals(dir, obj, signal) {
  ensureSettings();
  const cards = obj?.players;
  if (!cards || !ROLE_KEYS.every(role => Object.hasOwn(cards, role))
    || Object.keys(cards).some(key => !ROLE_KEYS.includes(key))) {
    throw Error('players 必须正好有 human 和 whale 两张卡');
  }
  for (const name of ROLE_KEYS) {
    const card = cards[name];
    if (!validLook(card?.look)) throw Error(name + '的外貌（look）须为 10–400 个字符的英文短语');
    if (!['auto', 'period', 'modern'].includes(card.attire)) throw Error(name + '的服装（attire）只能是 auto、period 或 modern');
    for (const [field, label] of [['attirePeriod', '世界装'], ['attireModern', '现代装']]) {
      if (!Object.hasOwn(card, field)) continue;
      // 现代装可以留空（空 = 没有这一档）；世界装要真填。
      if (field === 'attireModern' && String(card[field] ?? '').trim() === '') continue;
      if (!validAttireText(card[field])) throw Error(name + '的' + label + '描述须为 3–200 个字符的英文短语');
    }
    if (Object.hasOwn(card, 'seed') && !validSeed(card.seed)) throw Error(name + '的种子（seed）须为 100000–999999999 的整数');
  }
  const saved = await readVisuals(dir);
  if (obj?.attireMode) saved.attireMode = normalizeVisuals({ attireMode: obj.attireMode }).attireMode;
  if (obj?.lookMode === 'manual' || obj?.lookMode === 'auto') saved.lookMode = obj.lookMode;
  if (typeof obj?.lookModel === 'string') saved.lookModel = obj.lookModel.trim().slice(0, 64);
  // 只覆盖传进来的字段：空串/空对象也算「传了」（清空 lookPreset 之类），没传的保留原值。
  const fresh = normalizeVisuals({ players: cards }).players;
  const keep = ['negative', 'portraits', 'portrait', 'portraitNotes', 'seed'];
  const TEXT = ['lookPreset', 'attireModern'];
  for (const role of ROLE_KEYS) {
    const given = cards[role] ?? {};
    const prev = saved.players?.[role] ?? {};
    const next = { ...prev };
    for (const [k, val] of Object.entries(fresh[role])) {
      if (!keep.includes(k) && !TEXT.includes(k)) next[k] = val;
    }
    for (const field of keep) {
      if (Object.hasOwn(prev, field)) next[field] = prev[field];
      else delete next[field];
    }
    for (const field of TEXT) {
      if (Object.hasOwn(given, field)) next[field] = String(given[field] ?? '').trim();
      else if (Object.hasOwn(prev, field)) next[field] = prev[field];
      else delete next[field];
    }
    for (const field of ['portraitNotes', 'negative']) {
      if (Object.hasOwn(given, field)) {
        if (Object.hasOwn(fresh[role], field)) next[field] = fresh[role][field];
        else delete next[field];
      } else if (Object.hasOwn(prev, field)) next[field] = prev[field];
      else delete next[field];
    }
    saved.players[role] = next;
  }
  await writeFile(pathOf(dir), JSON.stringify(saved, null, 2) + '\n', { signal });
  return saved;
}

// 人像的构图档。尺寸跟着构图走，半身 2:3，七分身和全身拉到 3:5，不然脚会被切。
export const FRAMES = {
  upper: { label: '半身', text: 'upper body', height: 1216 },
  cowboy: { label: '七分身', text: '(cowboy shot:1.2), from head to mid-thigh', height: 1408 },
  full: { label: '全身', text: '(full body:1.3), head to toe, full figure visible', height: 1408 },
  // 其它：不锁构图，画面按那句描述走。画幅跟半身一样，不然留一堆空。
  free: { label: '其它', text: 'free composition, framing follows the description, no fixed crop', height: 1216 },
};

export const SHOTS = {
  scene: { width: 1216, height: 832, framing: 'wide establishing shot, environmental storytelling, depth of field' },
  closeup: { width: 1024, height: 1024, framing: 'extreme close-up, macro, sharp focus on object detail' },
  portrait: { width: 832, height: 1216, framing: 'character portrait, upper body, detailed costume, shallow depth of field' },
  group: { width: 1216, height: 832, framing: 'single scene, one continuous background, everyone sharing the same frame, medium shot' },
  // 旧存档与旧前端还叫 duo，读的时候并到 group。
  duo: { width: 1216, height: 832, framing: 'single scene, one continuous background, everyone sharing the same frame, medium shot' },
};

// 互动的档：跟人像的构图一样，人数由前端挑。
export const PARTIES = {
  solo: { label: '单人' },
  two: { label: '双人' },
  three: { label: '三人' },
  all: { label: '其它' },
};

const STYLE_PREFIX = 'masterpiece, high quality anime illustration, detailed background art, expressive lighting';

// 画风档：写进正向前缀，也给出一段负向词。retro 就是原来那套老词，留着当对照。
export const ART_STYLES = {
  modern: {
    label: '新番',
    prefix: 'masterpiece, best quality, modern anime key visual, clean crisp lineart, cel shading, 2020s anime style, vivid colors, detailed background art',
    negative: 'retro anime, 90s anime, flat color, washed out, faded colors, lowres',
  },
  realistic: {
    label: '半写实动漫',
    prefix: 'masterpiece, best quality, anime key visual, 2.5D anime illustration, stylised anime face with visible clean lineart, cel-shaded skin with soft gradients, expressive large anime eyes, painted textured background, 2020s anime movie still',
    negative: 'photorealistic, 3d render, cgi, live action, real human face, realistic photograph, plastic skin, doll, figurine, glossy skin, waxy skin, uncanny valley, chibi',
  },
  pencil: {
    label: '铅笔淡彩',
    prefix: 'soft pencil sketch, muted watercolour wash, fine hatching, textured paper, gentle linework, delicate shading',
    negative: 'photorealistic, cgi, 3d render, glossy, saturated colors, cel shading',
  },
  anireal: {
    label: 'Anireal 胶片',
    prose: true,
    prefix: 'A cinematic anime film still, painted with semi-realistic detail, rich painterly texture',
    negative: 'photorealistic, 3d render, cgi, live action, plastic skin, waxy skin, flat color, retro anime, 90s anime, oversaturated',
  },
  retro: {
    label: '古早动画',
    prefix: STYLE_PREFIX,
    negative: '',
  },
};
export const DEFAULT_STYLE = 'modern';

// 光影档：接在提示词末尾。auto 按房间给个基础光。
export const ART_LIGHTING = {
  auto: { label: '跟随场面', text: '' },
  daylight: { label: '自然日光', text: 'soft natural daylight, gentle shadows' },
  candle: { label: '烛火暖光', text: 'warm candlelight and hearth glow, amber tones, soft shadow falloff' },
  moonlight: { label: '月夜冷光', text: 'cold moonlight, blue night palette, deep shadows' },
  overcast: { label: '阴雨灰', text: 'overcast grey light, rainy haze, muted low contrast' },
  backlight: { label: '高反差逆光', text: 'strong backlight, rim light, high contrast' },
};
export const DEFAULT_LIGHTING = 'auto';

const AUTO_LIGHT = {
  tavern: 'warm candlelight and hearth glow, amber tones',
  cellar: 'dim lantern light, deep shadows',
  street: 'soft overcast daylight, damp cobblestones',
  market: 'soft natural daylight',
  blacksmith: 'orange forge glow, drifting sparks, warm high contrast',
  temple: 'cool light from high windows, soft haze',
  village_gate: 'soft natural daylight',
  forest_path: 'dappled forest light, green shade',
};
// 光影：手选档位优先；自动档先看这一局这间房自带的光（世界包 map.json 的 light），
// 读不到才回落柳谷那张旧表——别的世界的房间在这张表里查不到。
function lightOf(lighting, room, roomLight) {
  const def = ART_LIGHTING[lighting];
  if (def && def.text) return def.text;
  const own = String(roomLight ?? '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
  return own || AUTO_LIGHT[room] || 'soft natural daylight';
}
export function resolvedLight(lighting, room, roomLight) { return lightOf(lighting, room, roomLight); }
const moods = new Map([
  ['smile', 'soft warm smile, eyes crinkled'],
  ['gaze', 'steady quiet gaze at the viewer'],
  ['calm', 'calm composed expression'],
  ['tired', 'tired, faint shadows under the eyes'],
  ['alert', 'alert guarded expression, brows slightly drawn'],
  ['laugh', 'breaking into a laugh, teeth showing'],
  ['reach', 'reaching out a hand toward the other, arm extended'],
  ['turn', 'turning away, looking back over the shoulder'],
  ['walk', 'walking side by side, mid stride'],
  ['hand', 'offering something in an open palm'],
  ['bow', 'head lowered, listening closely'],
  ['arms', 'arms folded, leaning against a wall'],
  ['look_up', 'looking up, hair falling back from the face'],
]);

export function faceMood(mood, custom) {
  return !String(custom ?? '').trim() && moods.has(mood) ? mood : '';
}

/** 自定义短语：只留 ASCII，去掉会搅乱提示词的标点。 */
export function moodText(mood, custom) {
  let free = String(custom ?? '').replace(/[^\x20-\x7e]/g, ' ').replace(/[\[\]{}():|]/g, ' ').replace(/\s+/g, ' ').trim();
  // 按逗号收口，别把最后一个短语切成半截（close con）。
  if (free.length > 200) free = free.slice(0, Math.max(free.lastIndexOf(',', 200), 80)).trim();
  if (free.length >= 3) return free;
  return moods.get(mood) ?? '';
}
const clothingFallback = {
  period: 'period-accurate rustic clothing',
  modern: 'modern casual clothes, contemporary outfit',
};

/** 这个人这一局穿哪套：卡上 auto 就跟全局默认；锁脸时强制现代装。 */
function outfitOf(card, mode) {
  const key = card.attire === 'auto' ? mode : card.attire;
  const text = key === 'modern' ? card.attireModern : card.attirePeriod;
  return { key, text: text || clothingFallback[key] };
}

export function isPortraitSubject(who, seats = {}) {
  if (typeof who !== 'string' || !who) return false;
  if (ROLE_KEYS.includes(who) || LEGACY_KEYS.includes(who)) return true;
  if (roleOf(who, seats)) return true;
  return Object.hasOwn(DEFAULT_VISUALS.npcs, who);
}

const locations = new Map([
  ['tavern', 'inside a candlelit timber tavern, wooden mugs on the table, stone hearth'],
  ['cellar', 'in a dim cellar with oak barrels'],
  ['street', 'in a cobbled village street'],
  ['market', 'among wooden market stalls'],
  ['blacksmith', 'beside a glowing forge'],
  ['temple', 'inside a stone temple'],
  ['village_gate', 'beside a timber gate'],
  ['forest_path', 'on a narrow forest path'],
]);

// 每间房的三段英文画面：地点与建筑 / 陈设与物件 / 光与氛围。
// 中文那份 description、tags 只给文字用，喂出图模型会被剥成空白，所以另写一套。
const ROOM_ART = {
  tavern: [
    'Inside a low-beamed timber tavern, the plank floor worn smooth by years of boots',
    'long bench tables crowd the room, clay mugs and bowls left across them, a stone hearth burning against the far wall, narrow shuttered windows',
    'firelight and lantern glow fall amber through the pipe smoke, hanging pots and stacked stools, the corners sinking into shadow',
  ],
  cellar: [
    'A narrow stone cellar under the tavern, the ceiling low enough to stoop, rough masonry walls',
    'oak barrels stacked along the wall in two rows, a thin film of dust over the lids, sacks and crates pushed into the far corner',
    'a single lantern hangs from a beam, its light not reaching the far end, cold damp air curling along the floor',
  ],
  street: [
    'A cobbled village street between two rows of low timber-framed houses, slate roofs leaning in',
    'flagstones polished by generations of feet, wooden shutters, a rain barrel under the eaves, a timber gate visible far to the north',
    'overcast daylight, wet stone catching a pale sheen, smoke rising from chimneys, muted green and grey palette',
  ],
  market: [
    'An open market square ringed by timber stalls, awnings furled against the weather',
    'empty trestle tables standing in rows, trampled cabbage leaves and straw underfoot, crates and barrels stacked behind the stalls',
    'flat grey daylight, the square quiet and waiting, dust and loose straw drifting across the stones',
  ],
  blacksmith: [
    'A low stone forge workshop open to the street, soot-black walls, a wide workbench',
    'an anvil on a stump, tongs and hammers hung in rows, a water trough by the door, the stone floor wet and scattered with sparks',
    'red-orange forge light and drifting sparks, heavy heat haze, the far corners in deep shadow',
  ],
  temple: [
    'A small stone shrine of fitted grey blocks, columns worn round at the edges, a high narrow window',
    'a carved effigy of the harvest goddess on the altar, a few wax candles, dry sheaves of wheat and a clay bowl of grain',
    'candle flames stuttering in the draught, cool light from the high window, shadows shifting along the wall',
  ],
  village_gate: [
    'A timber gate and palisade at the north end of the village, a wooden watchtower above it',
    'heavy cross-braced planks, iron hinges rusted, a muddy road running out through the gate toward dark woods',
    'overcast daylight, wind moving the treeline, the road vanishing into black pines',
  ],
  forest_path: [
    'A narrow dirt path winding into old dark woodland',
    'thick trunks close on both sides, roots across the trail, low branches drooping overhead, dead leaves underfoot',
    'scant forest light filtering through the canopy, green shade, mist between the trunks',
  ],
};

export function backgroundPrompt(room, { style = DEFAULT_STYLE, lighting = DEFAULT_LIGHTING, roomLight = '' } = {}) {
  if (!roomIds.includes(room)) throw Error('房间不对');
  const prefix = (ART_STYLES[style] ?? ART_STYLES[DEFAULT_STYLE]).prefix;
  const art = ROOM_ART[room];
  const light = lightOf(lighting, room, roomLight);
  const scrub = s => String(s ?? '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
  // anireal 走三段式散文：地点 / 陈设 / 光影，句号断开；指定光影时整段替换第三段。
  if (ART_STYLES[style]?.prose === true) {
    const third = lighting === 'auto' ? (light || art[2]) : light;
    return [prefix, art[0], art[1], third, 'The room stands empty, with no people and no lettering']
      .map(scrub).filter(Boolean).join('. ').replace(/\.\s*\./g, '.').trim();
  }
  // 其余画风仍是 tag 流，但用英文那套，别再把中文丢进 CLIP。
  return [prefix, SHOTS.scene.framing, DEFAULT_VISUALS.attireEra, ...art,
    'empty setting, no people, no lettering', light]
    .map(scrub).filter(Boolean).join(', ');
}

// 动作描述里已经转身/背对了，就别再写「看着镜头」——两句并存模型会画成两个人。
const turnsAway = line => /turning away|looking back|over the shoulders?|from behind|facing away|back view|back to (?:the )?(?:viewer|camera)|profile view/i.test(String(line ?? ''));

// 自定义描述已经把某几项说过了——形象卡里那些重复项就不再写一遍（留自定义那份：它带权重、排在前面）。
const LOOK_STOP = new Set(['a', 'an', 'the', 'and', 'or', 'with', 'of', 'in', 'on', 'at', 'to', 'for', 'from', 'by', 'as', 'is', 'are', 'her', 'his', 'its', 'their', 'both', 'two', 'one', 'that', 'this']);
const lookWords = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w && !LOOK_STOP.has(w));
export function dedupeLook(look, customText) {
  const said = new Set(lookWords(customText));
  if (!said.size) return String(look ?? '');
  const kept = String(look ?? '').split(',').map(x => x.trim()).filter(Boolean).filter(part => {
    const ws = lookWords(part);
    if (!ws.length) return true;
    return ws.filter(w => said.has(w)).length / ws.length < 0.5;
  });
  return kept.join(', ');
}
export function buildVisualPrompt({ visuals, kind = 'scene', who, cast = [], mood, custom = '', artPrompt = '', room = 'tavern', place = '', reference = false, noOutfit = false, frame = 'upper', party = 'two', style = DEFAULT_STYLE, lighting = DEFAULT_LIGHTING, seats = {}, roomLight = '', blankBg = false }) {
  if (!Object.hasOwn(SHOTS, kind)) throw Error('镜头类型不对');
  // 旧存档和旧前端还叫 duo，一律并到 group：多人同框，不预设性别构成。
  const shot = kind === 'duo' ? 'group' : kind;
  const prose = ART_STYLES[style]?.prose === true;
  const cards = normalizeVisuals(visuals);
  const prefix = (ART_STYLES[style] ?? ART_STYLES[DEFAULT_STYLE]).prefix;
  const light = lightOf(lighting, room, roomLight);
  const frameText = (FRAMES[frame] ?? FRAMES.upper).text;
  // 世界包为这间屋带来了自己的英文画面就优先用；柳谷那八间仍走写死的表，别把太空站画成酒馆。
  const where = place || locations.get(room) || locations.get('tavern');
  // 自定义那句（不是下拉里挑的表情）提到最前面并加权重——房间陈设一整段会把它的权重吃掉。
  const customText = String(custom ?? '').trim() ? moodText(mood, custom) : '';
  const customLead = customText && !(shot === 'group' && party === 'all') ? '(' + customText + ':1.35)' : '';
  // 空白背景：不写陈设、时代、光，只留一张干净底。
  const blankBack = '(plain white background:1.35), (no background details:1.35), simple background';
  const sceneWhere = blankBg ? '' : where;
  const sceneLight = blankBg ? '' : light;
  const background = cards.attireEra === DEFAULT_VISUALS.attireEra ? 'rustic wooden houses in background' : where;
  const scrub = s => String(s ?? '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
  // anireal 吃整句散文：人物 / 动作 / 环境三段，段间句号。
  // 多人同框时 look 太长会把模型带成三个人：每人只留最前面几项外貌，够定人就行。
  const compactLook = look => {
    const parts = String(look ?? '').split(',').map(part => part.trim()).filter(Boolean).slice(0, 5).join(', ');
    return parts.length > 120 ? parts.slice(0, Math.max(parts.lastIndexOf(',', 110), 40)).trim() : parts;
  };
  const proseOf = lines => [prefix, ...lines].map(scrub).filter(Boolean).join('. ').replace(/\.\s*\./g, '.').trim();
  // 人像只留场景的地点头一句：陈设写多了会跟人物抢构图。
  const sceneHead = t => String(t ?? '').split(/[,.;]/)[0].trim();
  let framing = SHOTS[shot].framing;
  if (shot === 'portrait') framing = 'character portrait, ' + frameText + ', detailed costume, shallow depth of field';
  let subject = '';
  let expression = '';
  const otherEra = cards.attireEra !== DEFAULT_VISUALS.attireEra;
  let attire = otherEra && cards.attireMode !== 'modern' ? '' : clothingFallback[cards.attireMode] ?? clothingFallback.period;
  let anchor = otherEra ? cards.attireEra : 'medieval village setting';

  if (shot === 'portrait') {
    if (!isPortraitSubject(who, seats)) throw Error('人像得选一个人');
    // 名字只用来认人；卡挂在角色槽上，改名字不会把卡弄丢。
    const player = playerCard(cards, who, seats);
    const npc = cards.npcs[who];
    const look = (player ?? npc)?.look;
    if (!look) throw Error('认不出这个人，形象卡里没有他');
    const moodLine = moodText(mood, custom);
    const trimmedLook = customText ? dedupeLook(look, customText) : look;
    if (prose) {
      // 性别只由 look 里的词决定，不额外叠加按性别写死的 booru 计数标记。
      const outfit = player ? outfitOf(player, cards.attireMode) : null;
      // 人像先写人：衣服只说衣服，时代/地点/光一律挪到末尾，只留地点句头，别让三整段陈设抢构图。
      const wear = noOutfit || !outfit ? '' : outfit.text;
      const era = outfit?.key === 'modern' ? '' : cards.attireEra;
      const sceneTail = blankBg ? 'plain white background, no background details'
        : [sceneHead(where), era, light].filter(Boolean).join(', ');
      return proseOf([
        customText,
        (trimmedLook ? 'The frame holds ' + trimmedLook : '') + (wear ? (trimmedLook ? ', dressed in ' : 'dressed in ') + wear : ''),
        [frameText, frame === 'free' || turnsAway(customText || moodLine) ? '' : 'looking at the viewer', customText ? '' : moodLine].filter(Boolean).join(', '),
        sceneTail,
      ]);
    }
    // 形象图和旧文字卡可能冲突。锁脸时让参考图决定发色和五官。
    if (reference && player) {
      // 只锁脸：参考图已经裁成一张脸，衣服和场景全交给提示词，跟着 attireMode 走。
      // look 仍然写进文字里当兜底，免得 0.4 的适配强度把发色和眼睛让掉。
      const outfit = outfitOf(player, cards.attireMode);
      const era = outfit.key === 'modern' ? background : cards.attireEra;
      // 衣服交给自定义描述时，卡上那身就不再写进提示词，免得「衣服敞开」和「羊毛束腰外衣」打架。
      const wear = noOutfit ? '' : outfit.text;
      return [prefix, customLead, 'solo', frameText, frame === 'free' || turnsAway(customText || moodLine) ? '' : 'looking at viewer', trimmedLook ? '(' + trimmedLook + ':1.2)' : '', customText ? '' : moodLine,
        wear, blankBg ? blankBack : 'detailed fabric', blankBg ? '' : noOutfit ? '' : sceneHead(era), sceneLight].filter(Boolean).join(', ');
    }
    subject = trimmedLook ? '(' + trimmedLook + ':1.2)' : '';
    expression = customText ? '' : moodLine;
    if (player) {
      // NPC 永远跟时代走，只有两位玩家能选现代装。
      const outfit = outfitOf(player, cards.attireMode);
      attire = outfit.text;
      if (outfit.key === 'modern') anchor = background;
      else if (cards.attireEra && !String(outfit.text).includes(cards.attireEra)) attire += ', ' + cards.attireEra;
      if (noOutfit) attire = '';
    } else {
      attire = otherEra ? '' : 'medieval rustic clothing, ' + cards.attireEra;
    }
  } else if (shot === 'group') {
    const moodLine = moodText(mood, custom);
    // 谁入画由前端一位一位挑，多人档不写死具体的人。
    const cardOf = name => playerCard(cards, name, seats) ?? cards.npcs[name] ?? null;
    const asked = (Array.isArray(cast) && cast.length ? cast : String(who ?? '').split('+'))
      .map(name => String(name ?? '').trim()).filter(Boolean);
    const lineup = asked.map(cardOf).filter(Boolean);
    // 没点名就退回原配；人数不够时从 NPC 里补，最多补到三人。
    if (!lineup.length) for (const role of ROLE_KEYS) { const card = cards.players[role]; if (card) lineup.push(card); }
    for (const card of Object.values(cards.npcs)) { if (lineup.length >= 3) break; if (!lineup.includes(card)) lineup.push(card); }
    const pair = [lineup[0], lineup[1]].filter(Boolean);
    const trio = [lineup[0], lineup[1], lineup[2]].filter(Boolean);
    const wearOf = card => {
      if (noOutfit || !card) return '';
      const outfit = outfitOf(card, cards.attireMode);
      if (outfit.key === 'modern') anchor = background;
      return outfit.text ? ' in ' + outfit.text : '';
    };
    const personOf = card => {
      const base = customText ? dedupeLook(card.look, customText) : card.look;
      if (!String(base ?? '').trim()) return 'a figure' + wearOf(card);
      const [head, ...rest] = compactLook(base).split(', ');
      return head + (rest.length ? ' with ' + rest.join(', ') : '') + wearOf(card);
    };
    // 人数：单人 / 双人 / 三人 / 其它（不点人头）。
    // 一律缝进同一句，模型才不会按逗号数人头；外貌压短，衣服跟衣服走。
    const soloCard = lineup[0] ?? cards.players[ROLE_KEYS[0]];
    if (party === 'solo' && soloCard) {
      if (prose) {
        const soloLook = customText ? dedupeLook(soloCard.look, customText) : soloCard.look;
        return proseOf([
          customText,
          'A single figure' + (soloLook ? ', ' + soloLook : '') + wearOf(soloCard),
          ['medium shot', 'alone in the frame', customText ? '' : moodLine].filter(Boolean).join(', '),
          sceneWhere, blankBg ? blankBack : sceneLight,
        ]);
      }
      subject = (sceneWhere ? sceneWhere + ', ' : '') + 'one person only, ' + compactLook(customText ? dedupeLook(soloCard.look, customText) : soloCard.look) + wearOf(soloCard);
      expression = customText ? '' : moodLine;
      attire = '';
    } else if (party === 'three' && trio.length === 3) {
      if (prose) {
        return proseOf([
          customText,
          personOf(trio[0]) + ' stands with ' + personOf(trio[1]) + ' and ' + personOf(trio[2])
            + ', the three of them together' + (sceneWhere ? ' ' + sceneWhere : ''),
          ['medium shot', 'caught in the same moment', customText ? '' : moodLine].filter(Boolean).join(', '),
          blankBg ? blankBack : sceneLight,
        ]);
      }
      subject = (sceneWhere ? sceneWhere + ', ' : '') + 'exactly three people, ' + trio.map(personOf).join('; ') + ', standing together';
      expression = customText ? '' : moodLine;
      attire = '';
    } else if (party === 'all') {
      // 其它：不点名。人数、面孔、衣着全交给那句描述，不塞具体的人。
      const free = String(custom ?? '').trim();
      const crowd = free || 'a loose gathering of villagers and travellers, nobody in particular picked out';
      if (prose) {
        return proseOf([
          crowd + (sceneWhere ? ', ' + sceneWhere : ''),
          'medium shot, the group sharing one frame',
          blankBg ? blankBack : sceneLight,
        ]);
      }
      subject = (sceneWhere ? sceneWhere + ', ' : '') + crowd + ', several people, faces left undefined';
      expression = '';
      attire = '';
    } else if (prose) {
      const lead = personOf(pair[0]) + ' stands close to ' + personOf(pair[1])
        + ', the two of them turned toward each other' + (sceneWhere ? ' ' + sceneWhere : '');
      return proseOf([
        customText,
        lead,
        ['medium shot', 'caught in their own exchange', customText ? '' : moodLine].filter(Boolean).join(', '),
        blankBg ? blankBack : sceneLight,
      ]);
    } else {
      subject = (sceneWhere ? sceneWhere + ', ' : '') + 'exactly two people, ' + pair.map(personOf).join('; and ') + ', turned toward each other';
      expression = customText ? '' : moodLine;
    }
  } else {
    subject = String(artPrompt).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 900);
    if (!/[a-z]/i.test(subject)) throw Error('这一轮裁判没给英文画面提示词，再走一步试试。');
    if (shot === 'closeup') {
      const objects = subject.split(/[,.;]+/).filter(part =>
        !/\b(faces?|eyes?|heads?|portraits?|people|person|men|man|wom[ae]n|girls?|boys?|smiles?|gaze|looking)\b/i.test(part));
      subject = 'object only, still life, ' + (objects.join(',').trim() || 'a small detail of the setting');
    }
  }
  if (shot === 'portrait' && anchor) anchor = sceneHead(anchor);
  if (otherEra && (attire.includes(anchor) || subject.includes(anchor))) anchor = '';
  const parts = [prefix, customLead, framing, subject, expression, attire, anchor, blankBg ? blankBack : sceneLight].filter(Boolean);
  if (prose) return parts.map(scrub).join('. ').replace(/\.\s*\./g, '.').trim();
  return parts.join(', ').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ');
}
