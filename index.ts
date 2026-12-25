// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { GM_HELP, act, artWorld, bot, configuredWorldId, lobbySettings, modelActions, modelView, newGame, readGameConfig, recordArt, view, worldOf } from './src/engine.mjs';
import { validateScenario, saveScenario, deleteScenario } from './src/scenarios.mjs';
import { deleteWorld, listWorlds, loadWorld } from './src/worlds.mjs';
import { relicChoices } from './src/relics.mjs';
import { exportWorld, importWorld, listWorldPacks, ZIP_LIMITS } from './src/worldpack.mjs';
import { stage, cancelStage } from './src/stage.mjs';
import { settingsPath } from './src/store.mjs';
import { lobbyCards, lobbyCatalog } from './src/lobby.mjs';
import { scenarioOf } from './src/world.mjs';
import { toEnglishPhrase } from './src/translate.mjs';
import { resolveModel as resolveHostModel } from './src/host-models.mjs';
import { voiceProviders, voiceSay } from './src/voice.mjs';
import {
  ART_LIGHTING, ART_STYLES, DEFAULT_LIGHTING, DEFAULT_STYLE, DEFAULT_VISUALS,
  backgroundPrompt, buildVisualPrompt, drawImage, faceMood, geminiProviders, IP_WORKFLOW, resolvedLight,
  FRAMES, isPortraitSubject, namedPlayers, negativeFor, PARTIES, playerCard, readVisuals, roleOf, SHOTS, workflowFile, writeVisuals,
} from './src/visuals.mjs';
import {
  BEHAVIOR_LEVELS,
  CONTENT_LEVELS,
  DEFAULT_DRAW_PROMPT,
  DEFAULT_PROMPT,
  DETAIL_LEVELS,
  SETTINGS_PATH,
  contentHint,
  defaultModelId,
  detailHint,
  gmSettings,
  listModels,
  normalizeBehavior,
  normalizeContent,
  normalizeDetail,
} from './src/gm.mjs';

const id = 'duo-rpg';
const title = '双人跑团';
const base = '/plugins/games/' + id + '/';

const assets = [
  ['board.js', 'text/javascript; charset=utf-8'],
  ['board.css', 'text/css; charset=utf-8'],
] as const;

// 两份人格各自落在文件里，裁判人格开局冻结，插图人格按次读取。
// persona.md 是裁判（写世界），art-persona.md 是插图（写画面提示词）。
const personaFile = settingsPath('persona.md');
const artPersonaFile = settingsPath('art-persona.md');
const PERSONA_MIN = 40;
const PERSONA_MAX = 20000;

type WorldArt = ReturnType<typeof worldOf>['worldArt'];

// 局内底图使用开桌时的三段房间描述，画风和手选光影仍按本次设置。
const hash8 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 8);

function tableBackground(room: string, worldArt: WorldArt, style = DEFAULT_STYLE, lighting = DEFAULT_LIGHTING) {
  const roomArt = worldArt.rooms?.[room];
  // 换了世界，房间名也可能对不上——这时候别硬画酒馆，直接报清楚。
  if (!roomArt) throw Error('这个世界没有这间屋的画面：' + room);
  const { art, light } = roomArt;
  const prefix = (ART_STYLES[style] ?? ART_STYLES[DEFAULT_STYLE]).prefix;
  const selected = ART_LIGHTING[lighting]?.text;
  if (ART_STYLES[style]?.prose === true) {
    return [prefix, art[0], art[1], selected || light || art[2], 'The room stands empty, with no people and no lettering']
      .join('. ');
  }
  return [prefix, SHOTS.scene.framing, worldArt.attireEra, ...art,
    'empty setting, no people, no lettering', selected || light].join(', ');
}

function tablePrompt(params: Parameters<typeof buildVisualPrompt>[0], worldArt: WorldArt, wear: any = null) {
  const visuals = { ...params.visuals, npcs: worldArt.npcs };
  // 所有镜头的光影都在末尾。手选光影照旧；自动档先读这间房自带的光（世界包 map.json 的 light），
  // 读不到再回落 visuals 里那张旧表——别的世界的房间在旧表里查不到。
  const roomLight = worldArt.rooms?.[params.room ?? 'tavern']?.light ?? '';
  // 出图跟着世界包走：别的世界的房间不在柳谷那八间表里，不能回落成酒馆。
  const roomArt = worldArt.rooms?.[params.room ?? '']?.art;
  const place = Array.isArray(roomArt) && roomArt.length ? roomArt.filter(Boolean).join('. ') : '';
  // 这一局穿什么：本局换的（outfits）> 剧本自带 > 世界包的初始服装 > 卡上写的那身。
  // 卡上那身是柳谷的，换个世界就不合身了，所以世界包优先；没写 attire 的老包才回落 attireEra。
  const coatOf = (key: string) => wear?.outfits?.[key] || wear?.scenario?.[key] || (worldArt as any).attire?.[key] || '';
  const eraChanged = !!(worldArt.attireEra && worldArt.attireEra !== DEFAULT_VISUALS.attireEra);
  const players: Record<string, any> = {};
  let anyCoat = false;
  for (const [key, card] of Object.entries(visuals.players ?? {})) {
    const coat = coatOf(key) || (eraChanged ? worldArt.attireEra : '');
    if (coat) { players[key] = { ...(card as any), attirePeriod: coat }; anyCoat = true; }
    else players[key] = card;
  }
  const eraAware: any = eraChanged || anyCoat
    ? { ...visuals, ...(eraChanged ? { attireEra: worldArt.attireEra } : {}), players }
    : visuals;
  let prompt = buildVisualPrompt({ ...params, visuals: eraAware, place, roomLight });
  // normalizeVisuals 会重置 era。只替换人像里由模板填入的时代，保留自定义短语。
  if (params.kind !== 'portrait' || params.noOutfit || worldArt.attireEra === DEFAULT_VISUALS.attireEra) return prompt;
  const card = playerCard(visuals, params.who, (params as any).seats);
  if ((card?.attire === 'auto' ? visuals.attireMode : card?.attire) === 'modern') return prompt;
  const at = ART_STYLES[params.style]?.prose === true ? prompt.indexOf(DEFAULT_VISUALS.attireEra) : prompt.lastIndexOf(DEFAULT_VISUALS.attireEra);
  return at < 0 ? prompt : prompt.slice(0, at) + worldArt.attireEra + prompt.slice(at + DEFAULT_VISUALS.attireEra.length);
}

async function bodyOf(req: any, max = 64 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > max) throw Error('请求体太大');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function apply(ctx: any) {
  const games = ctx.get('games');

  await games.registerGame({
    id,
    title,
    category: '文字跑团',
    renderer: base + 'board.js',
    description: '两人一桌的合作跑团：各走一步，两步一轮，裁判只写世界。挑一个世界和一个案子开局，出门漫游，或写一份自己的剧本。玩家的名字在门厅里填。',
    tags: ['多人合作', '文字跑团', '外部裁判写场面'],
    seating: {
      inviteWhale: { default: true },
      botCount: { min: 0, max: 0, defaultWithWhale: 0, defaultWithoutWhale: 0 },
    },
  }, { newGame, view, act, bot, modelView, modelActions }, ctx.signal);

  const sharedTable = await games.getTablePage(id);

  ctx.web.page(base + 'table', (_req: any, res: any) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    // 只给本游戏的页面装配入口，平台原模板与其它游戏保持原样。
    const entry = base + 'board.js';
    const versioned = entry + '?v=' + Date.now();
    const imports = JSON.stringify({ imports: { [entry]: versioned } });
    res.end(sharedTable.replace('<head>', '<head><script type="importmap">' + imports + '</script>')
      .replace('</head>', '<script type="module" src="' + versioned + '"></script></head>'));
  }, { title, navigation: true, settings: true });

  // 每次请求现读磁盘：改完 board.js / board.css 硬刷页面就生效，不用重载插件。
  for (const [name, mime] of assets) {
    ctx.web.page(base + name, async (_req: any, res: any) => {
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'no-cache');
      try {
        res.end(await readFile(new URL('./web/' + name, import.meta.url)));
      } catch {
        res.statusCode = 404;
        res.end('missing');
      }
    });
  }

  // 裁判设定：一条 POST 路由，不带 text 就是读，带了就是存。
  // 宿主只给 ctx.web.api 挂 POST，而且给的是原始 (req, res)，响应要自己发。
  ctx.web.api(base + 'settings/persona', async (req: any, res: any) => {
    const send = (code: number, value: any) => {
      if (res.destroyed || res.writableEnded) return;
      res.statusCode = code;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(value));
    };
    try {
      if (req.method !== 'POST') throw Error('这只收 POST');
      const raw = await bodyOf(req);
      const payload = raw.trim() ? JSON.parse(raw) : {};
      const kind = payload?.kind === 'art' ? 'art' : 'gm';
      const file = kind === 'art' ? artPersonaFile : personaFile;
      const fallback = (kind === 'art' ? DEFAULT_DRAW_PROMPT : DEFAULT_PROMPT).trim();
      const label = kind === 'art' ? '插图人格' : '裁判人格';
      if (!Object.hasOwn(payload, 'text')) {
        const text = await readFile(file, 'utf8').catch(() => '');
        send(200, {
          ok: true,
          kind,
          label,
          text: text.trim() || fallback,
          isDefault: !text.trim() || text.trim() === fallback,
          defaultText: fallback,
          bytes: Buffer.byteLength(text, 'utf8'),
        });
        return;
      }
      const text = String(payload?.text ?? '').trim();
      if (text.length < PERSONA_MIN) throw Error(`太短了，至少 ${PERSONA_MIN} 字，不然${label}太薄`);
      if (text.length > PERSONA_MAX) throw Error(`太长了，最多 ${PERSONA_MAX} 字`);
      await writeFile(file, text + '\n', 'utf8');
      const back = (await readFile(file, 'utf8')).trim();
      if (back !== text) throw Error('写进去了但回读不一致，别信这次保存');
      send(200, { ok: true, kind, label, bytes: Buffer.byteLength(back, 'utf8'), isDefault: back === fallback, note: kind === 'art' ? '下一张生效' : '下一局开桌生效' });
    } catch (error: any) {
      send(400, { ok: false, error: error?.message || String(error) });
    }
  });

  // 设定：越界尺度 detail / 内容尺度 content / 裁判模型 model / 插图模型 artModel。
  // 不带这四个字段就是读；带了就合并写进 gm-settings.json。裁判尺度在开局时冻结。
  ctx.web.api(base + 'settings/gm', async (req: any, res: any) => {
    const send = (code: number, value: any) => {
      if (res.destroyed || res.writableEnded) return;
      res.statusCode = code;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(value));
    };
    try {
      if (req.method !== 'POST') throw Error('这只收 POST');
      const raw = await bodyOf(req);
      const payload = raw.trim() ? JSON.parse(raw) : {};
      let saved: any = {};
      try {
        saved = JSON.parse(await readFile(SETTINGS_PATH, 'utf8')) ?? {};
      } catch {
        saved = {};
      }
      const snapshot = async () => {
        const cur = gmSettings();
        const models = await listModels();
        return {
          detail: cur.detail,
          content: cur.content,
          behavior: cur.behavior,
          model: cur.model,
          artModel: cur.artModel,
          sceneMin: cur.sceneMin,
          sceneMax: cur.sceneMax,
          askMin: cur.askMin,
          askMax: cur.askMax,
          name: DETAIL_LEVELS[cur.detail]?.name ?? '',
          hint: detailHint(cur.detail),
          contentName: CONTENT_LEVELS[cur.content]?.name ?? '',
          behaviorName: BEHAVIOR_LEVELS[cur.behavior]?.name ?? '',
          behaviorBlurb: BEHAVIOR_LEVELS[cur.behavior]?.blurb ?? '',
          behaviorLevels: BEHAVIOR_LEVELS,
          contentHint: contentHint(cur.content),
          levels: DETAIL_LEVELS,
          contentLevels: CONTENT_LEVELS,
          models,
          defaultModel: defaultModelId() || models[0]?.id || '',
        };
      };
      const keys = ['detail', 'content', 'behavior', 'model', 'artModel', 'sceneMin', 'sceneMax', 'askMin', 'askMax'];
      if (!keys.some(k => Object.hasOwn(payload, k))) {
        const snap = await snapshot();
        send(200, { ok: true, ...snap, isDefault: snap.detail === 1 && snap.content === 0 && !snap.model && !snap.artModel });
        return;
      }
      const back: any = { ...saved };
      if (Object.hasOwn(payload, 'detail')) {
        const level = Number(payload.detail);
        if (!Number.isInteger(level) || level < 0 || level > 3) throw Error('越界尺度只能是 0 到 3 的整数');
        back.detail = normalizeDetail(level);
      }
      if (Object.hasOwn(payload, 'content')) {
        const level = Number(payload.content);
        if (!Number.isInteger(level) || level < 0 || level > 2) throw Error('内容尺度只能是 0 到 2 的整数');
        back.content = normalizeContent(level);
      }
      if (Object.hasOwn(payload, 'behavior')) {
        const level = Number(payload.behavior);
        if (!Number.isInteger(level) || level < 0 || level > 3) throw Error('行为尺度只能是 0 到 3 的整数');
        back.behavior = normalizeBehavior(level);
      }
      for (const key of ['model', 'artModel'] as const) {
        if (!Object.hasOwn(payload, key)) continue;
        const value = payload[key];
        if (typeof value !== 'string') throw Error(`${key} 得是字符串`);
        const trimmed = value.trim();
        if (trimmed.length > 80) throw Error('模型名太长');
        if (trimmed) back[key] = trimmed;
        else delete back[key];
      }
      // 正文长度：软区间，只给裁判一个大致目标，超了不砍也不提醒。
      if (Object.hasOwn(payload, 'sceneMin') || Object.hasOwn(payload, 'sceneMax')) {
        const pick = (key: string, fallback: number) => {
          const value = Object.hasOwn(payload, key) ? payload[key] : saved?.[key] ?? fallback;
          const n = Number(value);
          if (!Number.isInteger(n) || n < 80 || n > 2000) throw Error('正文长度只能是 80 到 2000 的整数');
          return n;
        };
        const min = pick('sceneMin', 150);
        const max = pick('sceneMax', 400);
        if (min >= max) throw Error('最少字数得小于最多字数');
        back.sceneMin = min;
        back.sceneMax = max;
      }
      // 问裁判答复长度：同样是软区间，默认 60 到 200 字。
      if (Object.hasOwn(payload, 'askMin') || Object.hasOwn(payload, 'askMax')) {
        const pick = (key: string, fallback: number) => {
          const value = Object.hasOwn(payload, key) ? payload[key] : saved?.[key] ?? fallback;
          const n = Number(value);
          if (!Number.isInteger(n) || n < 20 || n > 1000) throw Error('答复长度只能是 20 到 1000 的整数');
          return n;
        };
        const min = pick('askMin', 60);
        const max = pick('askMax', 200);
        if (min >= max) throw Error('最少字数得小于最多字数');
        back.askMin = min;
        back.askMax = max;
      }
      await writeFile(SETTINGS_PATH, JSON.stringify(back, null, 2) + '\n', 'utf8');
      const reread = JSON.parse(await readFile(SETTINGS_PATH, 'utf8'));
      if (Object.hasOwn(back, 'model') && reread?.model !== back.model) throw Error('写进去了但回读不一致，别信这次保存');
      if (Object.hasOwn(back, 'artModel') && reread?.artModel !== back.artModel) throw Error('写进去了但回读不一致，别信这次保存');
      const snap = await snapshot();
      send(200, { ok: true, ...snap, isDefault: snap.detail === 1 && snap.content === 0 && !snap.model && !snap.artModel, note: Object.hasOwn(payload, 'detail') || Object.hasOwn(payload, 'content') ? '裁判尺度下一局生效，插图尺度下一张生效' : '下一回合生效' });
    } catch (error: any) {
      send(400, { ok: false, error: error?.message || String(error) });
    }
  });

  const dir = new URL('./', import.meta.url);
  const artDir = new URL('./art/', dir);
  const controller = new AbortController();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
  ctx.effect?.(() => () => controller.abort());

  function post(route: string, handle: (payload: any, req?: any) => Promise<any>, bodyMax = 64 * 1024) {
    ctx.web.api(base + route, async (req: any, res: any) => {
      function send(code: number, data: any) {
        if (res.destroyed || res.writableEnded) return;
        res.statusCode = code;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(data));
      }
      try {
        if (req.method !== 'POST') throw Error('这只收 POST');
        const raw = await bodyOf(req, bodyMax);
        signal.throwIfAborted();
        const { code = 200, ...result } = await handle(raw.trim() ? JSON.parse(raw) : {}, req);
        const httpCode = Number.isInteger(code) && code >= 100 && code <= 599 ? code : 200;
        send(httpCode, { ok: true, ...result });
      } catch (error: any) {
        send(400, { ok: false, error: error?.message ?? String(error) });
      }
    });
  }

  // 开桌设置：剧本、起始房间、基调、开场时辰与天气、向量召回。落 game-settings.json，下一局开桌生效。
  // 正在玩的那局不受影响——state 里存了自己那份快照。
  const gameSettingsFile = settingsPath('game-settings.json');
  const TONES: Record<string, string> = { '': '不设基调', light: '轻快', grim: '阴冷', mystery: '悬疑', warm: '温情' };
  const PHASES = ['清晨', '上午', '正午', '下午', '黄昏', '入夜', '夜', '深夜'];
  // 只缓存门厅的静态包。自定剧本每次列目录，真正开局由引擎从磁盘重读。
  const packs = new Map<string, { until: number, pack: ReturnType<typeof loadWorld> }>();
  function catalog(world: unknown, raw: any) {
    const worlds = listWorlds();
    if (typeof world !== 'string' || !worlds.some((item: { id: string }) => item.id === world)) throw Error('没有这个世界');
    const now = Date.now();
    for (const [key, entry] of packs) if (entry.until <= now) packs.delete(key);
    let cached = packs.get(world);
    if (!cached) {
      cached = { pack: loadWorld(world), until: now + 3000 };
      packs.set(world, cached);
    }
    const data = lobbyCatalog(cached.pack);
    const settings = lobbySettings(raw, cached.pack, data.cards);
    const { phase, weather } = settings.clock;
    return { worlds, ...data, settings: { ...settings, clock: { phase, weather } }, tones: TONES, phases: PHASES };
  }
  const validStartRoom = (id: unknown, rooms: Record<string, string>) => typeof id === 'string'
    && (id === 'followScenario' || Object.hasOwn(rooms, id));
  post('lobby', async ({ world }) => {
    const raw = readGameConfig();
    const picked = world ?? configuredWorldId(raw);
    const data = catalog(picked, raw);
    return { ...data, relics: await relicChoices(loadWorld(picked)) };
  });
  // GM 手记的写法清单：只读，不写存档、不进事件流，点一次不会再往手记历史里堆一条。
  post('gm/help', async () => ({ help: GM_HELP }));
  post('stage', async payload => stage(payload));
  post('stage/cancel', async payload => cancelStage(payload));
  // 门厅那颗「存档」：列本插件自己的局。官方「历史对局」页只认当前会话，空着还回不来，
  // 所以这里自己盘一遍 matches 目录，只挑 gameId 是本插件的。只读，不改任何文件。
  const savesDir = new URL('../../data/matches/', import.meta.url);
  post('saves', async () => {
    let files: string[] = [];
    try { files = await readdir(savesDir); } catch { return { saves: [] }; }
    const saves: any[] = [];
    for (const name of files) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      try {
        const match = JSON.parse(await readFile(new URL(name, savesDir), 'utf8'));
        if (match?.gameId !== id || match.id + '.json' !== name) continue;
        const state = match.state ?? {};
        saves.push({
          id: match.id,
          title: state.scenario?.title || match.title || '双人跑团',
          scenario: state.scenario?.id ?? '',
          round: Number(state.round) || 0,
          phase: state.phase ?? '',
          finished: match.finished === true,
          abandoned: match.abandoned === true || match.state?.abandoned === true,
          startedAt: typeof match.startedAt === 'string' ? match.startedAt : '',
          // 0.1.15 起平台能搁置/恢复：这两样是切局要用的
          version: Number(match.version) || 0,
          suspended: Boolean(match.suspendedAt),
          suspendedAt: typeof match.suspendedAt === 'string' ? match.suspendedAt : '',
        });
      } catch { /* 坏档跳过，不拖累整张清单 */ }
    }
    saves.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    return { saves };
  });
  // 存档位（插件自己的快照）：落在 data/saves/，平台看不见、不占对局名额。
  // 「同时开几桌」做不到（平台一局一桌），能做到的是一排名，挑一条解冻。
  const snapDir = new URL('./data/saves/', import.meta.url);
  const SNAP_ID = /^[0-9a-f]{16}$/;

  async function matchFiles() {
    try { return (await readdir(savesDir)).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)); }
    catch { return []; }
  }

  // 新页面按本桌编号取，旧页面没传编号时仍从未搁置的对局里选。
  async function liveMatch(matchId?: string) {
    let best: any = null;
    for (const name of await matchFiles()) {
      if (matchId !== undefined && name !== matchId + '.json') continue;
      try {
        const match = JSON.parse(await readFile(new URL(name, savesDir), 'utf8'));
        if (match?.gameId !== id || match.id + '.json' !== name) continue;
        if (match.finished === true || match.suspendedAt || match?.state?.phase !== 'table') continue;
        if (!best || String(match.startedAt ?? '') >= String(best.startedAt ?? '')) best = match;
      } catch { /* 坏档跳过，不拖累整张清单 */ }
    }
    return best;
  }

  function worldTitleOf(state: any) {
    const worldId = String(state?.worldId ?? '');
    try { return loadWorld(worldId).title; } catch { return worldId; }
  }

  function snapshotLabel(state: any) {
    const scenario = String(state?.scenarioSnapshot?.title ?? state?.scenario ?? '');
    const round = Number(state?.round) || 1;
    return [worldTitleOf(state), scenario, '第' + round + '轮'].filter(Boolean).join(' · ');
  }

  // 存一份：从当前正在玩的那局抄整份 state，不挑字段（记忆簿也带上）。
  post('saves/snapshot', async (payload: any) => {
    const match = await liveMatch(payload?.matchId);
    if (!match) throw Error('现在桌上没有正在玩的一局，先开一桌再存。');
    const state = match.state ?? {};
    const snapId = randomUUID().replace(/-/g, '').slice(0, 16);
    const given = String(payload?.label ?? '').trim();
    const label = (given || snapshotLabel(state)).slice(0, 60);
    const savedAt = new Date().toISOString();
    const record = {
      id: snapId, label, matchId: String(match.id ?? ''),
      worldId: String(state.worldId ?? ''), scenario: String(state.scenario ?? ''),
      round: Number(state.round) || 1, savedAt, state,
    };
    await mkdir(snapDir, { recursive: true });
    const temp = new URL(snapId + '.json.tmp', snapDir);
    await writeFile(temp, JSON.stringify(record) + '\n', { encoding: 'utf8', flag: 'wx' });
    await rename(temp, new URL(snapId + '.json', snapDir));
    return { id: snapId, label, round: record.round, savedAt };
  });

  post('saves/list', async () => {
    let files: string[] = [];
    try { files = await readdir(snapDir); } catch { return { snaps: [] }; }
    const snaps: any[] = [];
    for (const name of files) {
      const hit = /^([0-9a-f]{16})\.json$/.exec(name);
      if (!hit) continue;
      try {
        const rec = JSON.parse(await readFile(new URL(name, snapDir), 'utf8'));
        if (rec?.id !== hit[1]) continue;
        snaps.push({
          id: rec.id, label: String(rec.label ?? ''), worldId: String(rec.worldId ?? ''),
          inviteWhale: Array.isArray(rec.state?.players)
            ? rec.state.players.some((p: any) => p?.role === 'whale') : rec.state?.seating?.inviteWhale !== false,
          scenario: String(rec.scenario ?? ''), round: Number(rec.round) || 0,
          savedAt: String(rec.savedAt ?? ''), matchId: String(rec.matchId ?? ''),
        });
      } catch { /* 坏档跳过 */ }
    }
    snaps.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
    return { snaps };
  });

  // 只删 data/saves/ 里那一份，对局存档一个字节不碰；回执带 matches 文件数供核对。
  post('saves/delete', async ({ id: snapId }: any) => {
    const key = String(snapId ?? '');
    if (!SNAP_ID.test(key)) throw Error('存档位编号不对');
    try { await rm(new URL(key + '.json', snapDir)); }
    catch (error: any) {
      if (error?.code === 'ENOENT') throw Error('没有这份存档位');
      throw error;
    }
    return { ok: true, matches: (await matchFiles()).length };
  });

  post('scenarios', async ({ op, input, id, world }: any) => {
    const pack = loadWorld(world ?? configuredWorldId());
    if (op === 'validate') return { title: validateScenario(input, pack).title };
    if (op === 'save') return { id: saveScenario(input, pack) };
    if (op === 'delete') deleteScenario(id, pack);
    else if (op !== 'list') throw Error('未知的剧本操作');
    return { cards: lobbyCards(pack) };
  });
  post('settings/game', async (payload: any) => {
    const raw = readGameConfig();
    const current = configuredWorldId(raw);
    const incoming = payload.settings ?? {};
    const world = Object.hasOwn(incoming, 'world') ? incoming.world : payload.world ?? current;
    const data = catalog(world, raw);
    if (!Object.hasOwn(payload, 'settings')) return data;
    // 保留文件里其它字段（worldPicks 等），别让存一次设置把它们洗掉。
    const next = { ...raw, ...data.settings };
    const switching = world !== current;
    if (Object.hasOwn(incoming, 'scenario')) {
      const id = incoming.scenario;
      if (typeof id === 'string' && Object.hasOwn(data.scenarios, id)) next.scenario = id;
      else if (!switching || id !== raw.scenario) throw Error('没有这个剧本：' + id);
    }
    if (Object.hasOwn(incoming, 'startRoom')) {
      const id = incoming.startRoom;
      if (validStartRoom(id, data.rooms)) next.startRoom = id;
      else if (switching && id === raw.startRoom) next.startRoom = 'followScenario';
      else throw Error('没有这个房间：' + id);
    }
    if (Object.hasOwn(incoming, 'tone')) {
      const tone = String(incoming.tone ?? '');
      if (!Object.hasOwn(TONES, tone)) throw Error('没有这个基调：' + tone);
      next.tone = tone;
    }
    if (Object.hasOwn(incoming, 'clock')) {
      const clock = incoming.clock ?? {};
      if (Object.hasOwn(clock, 'phase')) {
        const phase = String(clock.phase ?? '');
        if (!PHASES.includes(phase)) throw Error('没有这个时辰：' + phase);
        next.clock.phase = phase;
      }
      if (Object.hasOwn(clock, 'weather')) {
        const weather = String(clock.weather ?? '').trim();
        if (!/^\p{Script=Han}{1,6}$/u.test(weather)) throw Error('天气写 1–6 个汉字，比如 雨、阴、大雪');
        next.clock.weather = weather;
      }
    }
    if (Object.hasOwn(incoming, 'carryLegacy')) {
      if (typeof incoming.carryLegacy !== 'boolean') throw Error('携带遗产需要布尔值。');
      next.carryLegacy = incoming.carryLegacy;
    }
    if (Object.hasOwn(incoming, 'vectorRecall')) next.vectorRecall = incoming.vectorRecall !== false;
    if (Object.hasOwn(incoming, 'tableHint')) {
      if (typeof incoming.tableHint !== 'boolean') throw Error('桌边提示需要布尔值。');
      next.tableHint = incoming.tableHint;
    }
    await writeFile(gameSettingsFile, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return { ...data, note: '下一局开桌生效' };
  });
  let saving = Promise.resolve();
  post('settings/visuals', async payload => {
    if (!Object.hasOwn(payload, 'visuals')) {
      await saving;
      return { visuals: await readVisuals(dir) };
    }
    const result = saving.then(() => writeVisuals(dir, payload.visuals, signal));
    saving = result.then(() => {}, () => {});
    return { visuals: await result };
  });

  // 形象图：仅给人像和多人镜头作参考，不喂裁判。落 portraits/<slug>.<ext>，
  // 文件名记进 visuals.json 的 portrait 字段；请求体是 dataURL，所以单独放宽上限。
  const portraitsDir = new URL('./portraits/', dir);
  // 卡按角色槽存：换了名字也找得到同一张肖像。
  const PORTRAIT_SLUG: Record<string, string> = { human: 'xiaoyou', whale: 'kan' };
  const PORTRAIT_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

  // 多张形象图：为人物三视图 / 参考图 LoRA 预留。portraits 是文件名数组，portrait 恒等于第一张（旧调用方照旧读）。
  const PORTRAIT_MAX = 6;
  const portraitFile = (slug: string, slot: number, ext: string) => slot === 0 ? slug + '.' + ext : slug + '-' + (slot + 1) + '.' + ext;
  const portraitUrl = (who: string, n = 0) => base + 'portrait.png?who=' + encodeURIComponent(who) + (n ? '&n=' + n : '');
  const portraitViews = (who: string, files: string[]) => files.map((file, n) => ({ n, file, url: portraitUrl(who, n) }));

  post('settings/portrait', async (payload: any) => {
    const who = String(payload.who ?? '').trim();
    const role = roleOf(who);
    const slug = role ? PORTRAIT_SLUG[role] : '';
    if (!slug) throw Error('形象图只给桌上那两位');
    const players = structuredClone((await readVisuals(dir)).players);
    const list: string[] = Array.isArray(players[role]?.portraits) && players[role].portraits.length
      ? players[role].portraits.slice()
      : (players[role]?.portrait ? [players[role].portrait] : []);
    // 每张图的备注（部位描述之类），按文件名记，重排不丢。
    const notes: Record<string, string> = structuredClone(players[role]?.portraitNotes ?? {});

    const apply = async () => {
      if (list.length) { players[role].portraits = list.slice(); players[role].portrait = list[0]; }
      else { delete players[role].portraits; delete players[role].portrait; }
      const kept: Record<string, string> = {};
      for (const file of list) if (notes[file]) kept[file] = notes[file];
      if (Object.keys(kept).length) players[role].portraitNotes = kept; else delete players[role].portraitNotes;
      await writeVisuals(dir, { players }, signal);
    };
    const reply = (extra: any = {}) => ({
      who, portrait: list[0] ?? '', portraits: list.slice(), images: portraitViews(who, list),
      notes: list.map(file => notes[file] ?? ''), ...extra,
    });

    if (!['image', 'remove', 'cover', 'order', 'note'].some(key => Object.hasOwn(payload, key))) return reply();

    // 设为封面：把第 n 张挪到第一位（portrait 恒等于第一张，出图参考拿的就是它）
    if (Object.hasOwn(payload, 'cover')) {
      const n = Number(payload.cover);
      if (!Number.isInteger(n) || n < 0 || n >= list.length) throw Error('要当封面的形象图编号不对');
      if (n > 0) {
        const [pick] = list.splice(n, 1);
        list.unshift(pick);
        await apply();
        const back = (await readVisuals(dir)).players?.[role]?.portraits ?? [];
        if (back.length !== list.length || back[0] !== list[0]) throw Error('封面没记上，去看看 visuals.json');
      }
      return reply();
    }

    // 拖动排序：封面（第一张）不动；order 是全量排列，新顺序第 i 格取旧列表的第 order[i] 张
    if (Object.hasOwn(payload, 'order')) {
      const raw = payload.order;
      if (!Array.isArray(raw) || raw.length !== list.length) throw Error('排序要给全所有图的编号');
      const order: number[] = raw.map(Number);
      const seen = new Set(order);
      if (order.some(i => !Number.isInteger(i) || i < 0 || i >= list.length) || seen.size !== list.length) throw Error('排序的编号不对');
      if (order[0] !== 0) throw Error('封面固定第一张，不能挪');
      const next = order.map(i => list[i]);
      list.length = 0;
      list.push(...next);
      await apply();
      const backOrder = (await readVisuals(dir)).players?.[role]?.portraits ?? [];
      if (backOrder.length !== list.length || backOrder.some((f, i) => f !== list[i])) throw Error('新顺序没记上，去看看 visuals.json');
      return reply();
    }

    // 改某张图的备注（部位描述）；text 为空就是删掉这条备注
    if (Object.hasOwn(payload, 'note')) {
      const n = Number(payload.note);
      const text = String(payload.text ?? '').trim().slice(0, 120);
      if (!Number.isInteger(n) || n < 0 || n >= list.length) throw Error('要改备注的形象图编号不对');
      if (text) notes[list[n]] = text; else delete notes[list[n]];
      await apply();
      const backNote = (await readVisuals(dir)).players?.[role]?.portraitNotes ?? {};
      if ((backNote[list[n]] ?? '') !== text) throw Error('备注没记上，去看看 visuals.json');
      return reply();
    }

    // 删掉第 n 张
    if (Object.hasOwn(payload, 'remove')) {
      const n = Number(payload.remove);
      if (!Number.isInteger(n) || n < 0 || n >= list.length) throw Error('要删的形象图编号不对');
      await rm(new URL(list[n], portraitsDir), { force: true });
      list.splice(n, 1);
      await apply();
      const back = (await readVisuals(dir)).players?.[role]?.portraits ?? [];
      if (back.length !== list.length) throw Error('形象卡没删掉那张图，去看看 visuals.json');
      return reply();
    }

    const image = String(payload.image ?? '').trim();
    if (!image) {                     // 空串 = 清空这个人所有形象图
      for (const file of list) await rm(new URL(file, portraitsDir), { force: true });
      list.length = 0;
      await apply();
      return reply();
    }

    const hit = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(image);
    if (!hit) throw Error('只认 PNG / JPEG / WebP，而且得是 dataURL 那种格式');
    const buf = Buffer.from(hit[2], 'base64');
    if (buf.length < 2048) throw Error('这张太小了，不像是图');
    if (buf.length > 8 * 1024 * 1024) throw Error('超过 8MB 了，裁一裁再传');
    const ext = PORTRAIT_EXT[hit[1]];

    const replace = Object.hasOwn(payload, 'index');
    let slot = list.length;
    if (replace) {
      const n = Number(payload.index);
      if (!Number.isInteger(n) || n < 0 || n >= list.length) throw Error('要换的形象图编号不对');
      slot = n;
    } else if (list.length >= PORTRAIT_MAX) {
      throw Error('形象图最多 ' + PORTRAIT_MAX + ' 张，先删掉旧的再传');
    }

    // 文件名：第 1 张保持 <slug>.<ext>（老图名不变），后面的叫 <slug>-2.png、<slug>-3.png……
    const oldName = replace ? list[slot] : '';
    let name = '';
    if (replace && oldName.endsWith('.' + ext)) name = oldName;
    else {
      const used = new Set(list);
      for (let k = replace ? slot : 0; k < 60; k++) {
        const candidate = portraitFile(slug, k, ext);
        if (!used.has(candidate) || candidate === oldName) { name = candidate; break; }
      }
      if (!name) throw Error('形象图文件名排满了，先删几张旧的');
    }

    await mkdir(portraitsDir, { recursive: true });
    const file = new URL(name, portraitsDir);
    await writeFile(file, buf, { signal });
    const back = await readFile(file, { signal });
    if (back.length !== buf.length) throw Error('写进去了但回读长度不对，别信这次保存');
    if (replace) {
      if (oldName !== name) await rm(new URL(oldName, portraitsDir), { force: true });
      list[slot] = name;
    } else {
      list.push(name);
    }
    await apply();
    const saved = (await readVisuals(dir)).players?.[role]?.portraits ?? [];
    if (saved.length !== list.length || saved[0] !== list[0]) throw Error('形象卡没记住这张图，去看看 visuals.json');
    return reply({ bytes: buf.length });
  }, 12 * 1024 * 1024);

  // 形象识别：让宿主的视觉模型读形象图，写成英文外貌短语 + 每张图的备注。
  // 分两步：look-vision 只回预览（不落盘），look-apply 才写进去（写前先让你看）。
  const LOOK_SYSTEM = [
    '你读图写人物外貌，给 AI 绘图提示词用；如果还给了「形象预设」文字，就跟图一起整理成同一份。',
    '优先级：形象预设是准绳，形象参考图只是辅助——预设里写到的每一处（性别与年龄感、体型、发型、挑染位置、瞳色、脸型五官等）一律照预设，图只用来补预设没写到的特征；图文冲突时以预设为准。',
    '只看固定不变的外表：性别与年龄感、发型发长发色、刘海与挑染、瞳色、脸型五官、肤色、体型、胡须/痣/疤等显著特征、常驻神情。',
    '以第一张（封面）为准判断性别、年龄感和体型；Q 版或三视图只参考发型、发色、挑染、瞳色这类固定特征，不要把 Q 版的幼态比例照搬过来。',
    'look 不写衣服、配饰、姿势、背景、画风、画质、人名；衣服另写进 modern。',
    '给了「形象预设」时把预设和图合起来整理：预设写到的每一处（挑染位置、瞳色、发型、体型等）原样保留，不许改成别的说法；图里看得到而预设没写到的特征补进去；两者冲突时以预设为准；同一件事只写一遍，整理成一段通顺、不重复的英文逗号短语。',
    'modern 写这个人的现代装（外套、上衣、下装、鞋），英文逗号短语，40–200 个字符。预设里有「现代装：…」那一行时，就把它逐字翻成英文当 modern，不许用图里的衣物替换；预设没写现代装，才从图里认；都看不出、或者不是现代衣物，就写空串。',
    '只输出一个 JSON 对象，不要代码块、不要解释、不要多余的字，格式：',
    '{"look":"英文逗号分隔的外貌短语，30–55 个词，开头像 woman in her late twenties, ...","modern":"现代装的英文短语或空串","notes":["第一张图的备注","第二张图的备注"]}',
    'notes 与送来的图一一对应（送几张就几条），每条 2–12 个字，写这张图是什么角度 / 构图 / 形态，如「正面半身」「左侧脸」「背面全身」「三视图」「Q 版」；看不出来就写空串。',
  ].join('\n');
  const cleanLook = (text: string) => String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[\u201c\u201d\u2018\u2019"'`]/g, ' ')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/^[, ]+|[, ]+$/g, '')
    .trim();
  // 从一段话里切出第一个可解析的 JSON 对象（模型爱在前后加解释 / 代码块）。
  const jsonObjectIn = (text: string): any => {
    const s = String(text ?? '');
    for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
      let depth = 0, inStr = false, esc = false;
      for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            try { return JSON.parse(s.slice(start, i + 1)); } catch { break; }
          }
        }
      }
    }
    return null;
  };
  post('settings/look-vision', async (payload: any) => {
    const who = String(payload?.who ?? '').trim();
    const role = roleOf(who);
    const slug = role ? PORTRAIT_SLUG[role] : '';
    if (!slug) throw Error('形象图只给桌上那两位');
    const current = await readVisuals(dir);
    const card: any = current.players?.[role] ?? {};
    const files: string[] = Array.isArray(card.portraits) && card.portraits.length
      ? card.portraits.slice()
      : (card.portrait ? [card.portrait] : []);
    if (!files.length) throw Error('先传一张形象图，再让模型识别');
    // 送哪几张：前端传 indexes（0 起）就照它挑；不传就前 4 张。最多 6 张。
    let picked: number[];
    if (Array.isArray(payload?.indexes)) {
      const rawIdx: number[] = (payload.indexes as any[]).map((x: any) => Number(x));
      picked = [...new Set(rawIdx)]
        .filter((n: number) => Number.isInteger(n) && n >= 0 && n < files.length)
        .sort((a: number, b: number) => a - b);
      if (!picked.length) throw Error('至少勾选一张形象图再识别');
    } else {
      picked = files.slice(0, 4).map((_, i) => i);
    }
    picked = picked.slice(0, 6);
    const send = picked.map(i => files[i]);
    const parts: any[] = [];
    for (const file of send) {
      const buf = await readFile(new URL('./' + file, portraitsDir), { signal });
      const ext = /\.jpe?g$/i.test(file) ? 'jpeg' : (/\.webp$/i.test(file) ? 'webp' : 'png');
      parts.push({ type: 'image_url', image_url: { url: 'data:image/' + ext + ';base64,' + buf.toString('base64') } });
    }
    const list = listModels() as any[];
    const wanted = String(payload?.model ?? '').trim();
    // 自动挑的那份永远算出来：指定了模型先试它，它在这台机器上没有（别台带来的旧 id）就回落自动挑。
    const score = (m: any) => {
      const t = [m.id, m.model, m.name].join(' ').toLowerCase();
      if (t.includes('gemini')) return 4;
      if (t.includes('vision') || /\bvl\b/.test(t)) return 3;
      return 1;
    };
    const ordered = list.slice().sort((a: any, b: any) => score(b) - score(a)).map((m: any) => m.id);
    const s0 = gmSettings();
    const fallbackModel = s0.artModel || s0.model;
    const auto: string[] = ordered.slice(0, 4);
    if (fallbackModel && !auto.includes(fallbackModel)) auto.push(fallbackModel);
    const candidates: string[] = wanted ? [wanted, ...auto.filter((id: string) => id !== wanted)] : auto;
    if (!candidates.length) throw Error('宿主的模型服务里没有可用的聊天模型');
    // 前端可以勾掉「带入形象预设」：usePreset === false 就不带预设，纯靠这几张图。
    const preset = payload?.usePreset === false ? '' : (typeof card.lookPreset === 'string' ? card.lookPreset.trim() : '');
    const askText = '看这几张图，写这个人的外貌短语、现代装和每张图的备注（' + send.length + ' 张，同一个人）。'
      + (preset
        ? '\n\n这个人的形象预设（最高优先级，先于上面的图；预设写到的每一处都照它原样保留，图只作辅助、补预设没写到的；包括「现代装：」那一行也照它翻成英文。冲突时以预设为准）：\n' + preset.slice(0, 1200)
        : '');
    const messages = [
      { role: 'system', content: LOOK_SYSTEM },
      { role: 'user', content: [{ type: 'text', text: askText }, ...parts] },
    ];
    let look = '';
    let modern = '';
    let used = '';
    let notes: string[] = [];
    const errors: string[] = [];
    for (const mid of candidates) {
      let p;
      try { p = resolveHostModel(mid); } catch (e: any) { errors.push(String(e?.message || e)); continue; }
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 60000);
      try {
        const response = await fetch(p.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + p.key, 'User-Agent': 'duo-rpg/0.2' },
          body: JSON.stringify({ model: p.model, messages, max_tokens: 600, temperature: 0.3 }),
          signal: ctl.signal,
        });
        if (!response.ok) throw Error('HTTP ' + response.status);
        const data: any = await response.json();
        const raw = String(data?.choices?.[0]?.message?.content ?? '');
        const parsed = jsonObjectIn(raw);
        let text: string;
        let mod = '';
        if (parsed && typeof parsed.look === 'string') {
          text = cleanLook(parsed.look);
          mod = typeof parsed.modern === 'string' ? cleanLook(parsed.modern) : '';
          notes = (Array.isArray(parsed.notes) ? parsed.notes : [])
            .map((x: any) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 120));
        } else {
          text = cleanLook(raw);
          notes = [];
        }
        if (text.length > 395) {
          const cut = text.lastIndexOf(',', 395);
          text = text.slice(0, cut > 120 ? cut : 395).trim();
        }
        if (mod.length > 200) mod = mod.slice(0, 200).trim();
        if (mod && (mod.length < 3 || !/[a-z]/i.test(mod) || /[^\x20-\x7e]/.test(mod))) mod = '';
        if (text.length < 10 || text.length > 400 || !/[a-z]/i.test(text)) throw Error('回的这段不像英文外貌短语');
        look = text;
        modern = mod;
        used = p.label || p.model;
        break;
      } catch (e: any) {
        errors.push((p.label || p.model) + '：' + String(e?.message || e));
      } finally {
        clearTimeout(timer);
      }
    }
    if (!look) throw Error('模型识别没成：' + (errors.slice(0, 2).join('；') || '没有可用的模型'));
    // 只回预览，不落盘；等用户看过点「写入」才走 settings/look-apply。
    const oldNotes: Record<string, string> = card.portraitNotes ?? {};
    return {
      who, look, modern, usedModel: used, images: picked, usedPreset: !!preset,
      prev: card.look ?? '', prevModern: card.attireModern ?? '',
      notes: picked.map((n, i) => {
        const file = files[n];
        return { n, file, text: notes[i] ?? '', has: !!(oldNotes[file] && oldNotes[file].trim()) };
      }),
    };
  });

  // 把识别结果写进去：外貌 + 每张图的备注。已有的备注不覆盖（手写的保留）。
  post('settings/look-apply', async (payload: any) => {
    const who = String(payload?.who ?? '').trim();
    const role = roleOf(who);
    if (!role) throw Error('形象卡只给桌上那两位');
    const look = String(payload?.look ?? '').trim();
    if (!(look.length >= 10 && look.length <= 400 && /[a-z]/i.test(look) && !/[^\x20-\x7e\s]/.test(look))) {
      throw Error('外貌（look）须为 10–400 个字符的英文短语');
    }
    const current = await readVisuals(dir);
    const players = structuredClone(current.players);
    if (!players[role]) throw Error('形象卡里没有这个人');
    const files: string[] = Array.isArray(players[role].portraits) && players[role].portraits.length
      ? players[role].portraits.slice()
      : (players[role].portrait ? [players[role].portrait] : []);
    const notes: Record<string, string> = structuredClone(players[role].portraitNotes ?? {});
    const applied: Array<{ n: number; text: string; kept?: boolean }> = [];
    if (Array.isArray(payload?.notes)) {
      for (const item of payload.notes) {
        const n = Number(item?.n);
        const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!Number.isInteger(n) || n < 0 || n >= files.length || !text) continue;
        const file = files[n];
        if (notes[file]) { applied.push({ n, text: notes[file], kept: true }); continue; }
        notes[file] = text;
        applied.push({ n, text });
      }
    }
    const kept: Record<string, string> = {};
    for (const file of files) if (notes[file]) kept[file] = notes[file];
    if (Object.keys(kept).length) players[role].portraitNotes = kept; else delete players[role].portraitNotes;
    players[role].look = look;
    // 现代装：payload 里带了 modern 这一项就改（空串＝清掉这一档）；没带就不碰。
    let modernOut: string | null = null;
    if (Object.hasOwn(payload ?? {}, 'modern')) {
      const modern = String(payload?.modern ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (modern && !(modern.length >= 3 && modern.length <= 200 && /[a-z]/i.test(modern) && !/[^\x20-\x7e]/.test(modern))) {
        throw Error('现代装须为 3–200 个字符的英文短语，或留空');
      }
      if (modern) players[role].attireModern = modern; else delete players[role].attireModern;
      modernOut = modern;
    }
    await writeVisuals(dir, { players }, signal);
    const back = await readVisuals(dir);
    if ((back.players?.[role]?.look ?? '') !== look) throw Error('外貌没写进 visuals.json');
    if (modernOut !== null && ((back.players?.[role]?.attireModern ?? '') !== modernOut)) throw Error('现代装没写进 visuals.json');
    return {
      ok: true, who, role, look,
      modern: modernOut,
      usedModel: String(payload?.usedModel ?? ''),
      notes: files.map(f => kept[f] ?? ''),
      applied,
    };
  });

  // 形象预设（txt / md）：玩家自己写的人物设定原文。先整理成英文短语给你看，点「写入」才落盘。
  // 预设里可以带一行「现代装：…」，那一行归 attireModern；其余都算外貌。
  const splitPreset = (text: string) => {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const lookLines: string[] = [];
    const modernLines: string[] = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      const m = t.match(/^(现代装|现代服装|日常装|modern(?:\s*outfit)?)\s*[:：]\s*(.*)$/i);
      if (m) { if (m[2].trim()) modernLines.push(m[2].trim()); continue; }
      const l = t.match(/^(外貌|形象|外观|look|appearance)\s*[:：]\s*(.*)$/i);
      if (l) { if (l[2].trim()) lookLines.push(l[2].trim()); continue; }
      lookLines.push(t);
    }
    return { lookText: lookLines.join('，'), modernText: modernLines.join('，') };
  };
  const PRESET_SYSTEM = [
    '你整理人物外貌设定，写成 AI 绘图提示词用的英文短语。',
    '保留原文里的每一处细节，不许添加、不许删改：性别与年龄感、发型发长与挑染、瞳色、脸型五官、肤色、体型、胡须、痣疤、常驻神情。',
    '按这个顺序排：性别与年龄感、发型与挑染、瞳色、脸型五官、肤色、体型、显著特征。',
    '不写衣服、姿势、背景、画风、人名。',
    '只输出一个 JSON 对象，不要代码块、不要解释：{"look":"英文逗号分隔的外貌短语，最多 55 个词","modern":"现代装英文短语或空串"}',
  ].join('\n');
  const PRESET_DIRECT_SYSTEM = [
    '把下面的人物外貌描述逐条翻成英文短语（AI 绘图提示词用）。',
    '不改措辞、不重排、不增不减：发型、挑染位置、瞳色、脸型、体型、年龄感、胡须、痣疤都要翻出来。',
    '不写姿势、背景、画风、人名。',
    '只输出一个 JSON 对象，不要代码块、不要解释：{"look":"英文逗号分隔的外貌短语","modern":"现代装英文短语或空串"}',
  ].join('\n');
  post('settings/look-preset', async (payload: any) => {
    const who = String(payload?.who ?? '').trim();
    const role = roleOf(who);
    if (!role) throw Error('形象卡只给桌上那两位');
    const rawText = String(payload?.text ?? '').replace(/\r\n?/g, '\n').trim();
    if (!rawText) throw Error('形象预设是空的');
    if (rawText.length > 2000) throw Error('形象预设太长了（最多 2000 字）');
    const { lookText, modernText } = splitPreset(rawText);
    if (!lookText) throw Error('预设里没读到外貌（只有现代装那一行不够）');
    if (payload?.apply === true) {
      const look = String(payload?.look ?? '').trim();
      if (!(look.length >= 10 && look.length <= 400 && /[a-z]/i.test(look) && !/[^\x20-\x7e\s]/.test(look))) {
        throw Error('外貌（look）须为 10–400 个字符的英文短语');
      }
      const modern = String(payload?.modern ?? '').trim();
      if (modern && !(modern.length >= 3 && modern.length <= 200 && /[a-z]/i.test(modern) && !/[^\x20-\x7e\s]/.test(modern))) {
        throw Error('现代装须为 3–200 个字符的英文短语，或留空');
      }
      const current = await readVisuals(dir);
      const players = structuredClone(current.players);
      if (!players[role]) throw Error('形象卡里没有这个人');
      players[role].look = look;
      players[role].lookPreset = rawText;
      if (modern) players[role].attireModern = modern; else delete players[role].attireModern;
      await writeVisuals(dir, { players }, signal);
      const back = await readVisuals(dir);
      if ((back.players?.[role]?.look ?? '') !== look) throw Error('外貌没写进 visuals.json');
      if (back.players?.[role]?.lookPreset !== rawText) throw Error('形象预设没写进 visuals.json');
      return { ok: true, who, role, look, modern, lookPreset: rawText };
    }
    const via = payload?.via === 'model' ? 'model' : 'direct';
    const asciiOnly = (t: string) => !/[^\x20-\x7e]/.test(t);
    // 纯英文且给了原文：不劳模型，直接清洗后当预览。
    if (via === 'direct' && asciiOnly(lookText) && (!modernText || asciiOnly(modernText))) {
      let look = cleanLook(lookText);
      if (look.length > 395) {
        const cut = look.lastIndexOf(',', 395);
        look = look.slice(0, cut > 120 ? cut : 395).trim();
      }
      if (look.length < 10 || look.length > 400 || !/[a-z]/i.test(look)) throw Error('预设里那段外貌不像英文短语（10–400 字符）');
      const modern = modernText ? cleanLook(modernText).slice(0, 200) : '';
      return { who, via, look, modern, usedModel: '原文', parsed: { lookText, modernText } };
    }
    const list = listModels() as any[];
    const wanted = String(payload?.model ?? '').trim();
    let candidates: string[];
    if (wanted) candidates = [wanted];
    else {
      const s0 = gmSettings();
      const fallback = s0.artModel || s0.model;
      candidates = fallback ? [fallback] : [];
      for (const m of list) {
        const mid = String(m?.id ?? '');
        if (mid && !candidates.includes(mid)) candidates.push(mid);
      }
      candidates = candidates.slice(0, 4);
    }
    if (!candidates.length) throw Error('宿主的模型服务里没有可用的聊天模型');
    const userText = '外貌：' + lookText + (modernText ? '\n现代装：' + modernText : '');
    const messages = [
      { role: 'system', content: via === 'model' ? PRESET_SYSTEM : PRESET_DIRECT_SYSTEM },
      { role: 'user', content: userText },
    ];
    let look = '';
    let modern = '';
    let used = '';
    const errors: string[] = [];
    for (const mid of candidates) {
      let m;
      try { m = resolveHostModel(mid); } catch (e: any) { errors.push(String(e?.message || e)); continue; }
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 45000);
      try {
        const response = await fetch(m.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + m.key, 'User-Agent': 'duo-rpg/0.2' },
          body: JSON.stringify({ model: m.model, messages, max_tokens: 1200, temperature: 0.2 }),
          signal: ctl.signal,
        });
        if (!response.ok) throw Error('HTTP ' + response.status);
        const data: any = await response.json();
        const raw = String(data?.choices?.[0]?.message?.content ?? '');
        const parsed = jsonObjectIn(raw);
        let text: string;
        let mod: string;
        if (parsed && typeof parsed.look === 'string') {
          text = cleanLook(parsed.look);
          mod = typeof parsed.modern === 'string' ? cleanLook(parsed.modern) : '';
        } else {
          text = cleanLook(raw);
          mod = '';
        }
        if (text.length > 395) {
          const cut = text.lastIndexOf(',', 395);
          text = text.slice(0, cut > 120 ? cut : 395).trim();
        }
        if (mod.length > 200) mod = mod.slice(0, 200).trim();
        if (mod && (mod.length < 3 || !/[a-z]/i.test(mod))) mod = '';
        if (text.length < 10 || text.length > 400 || !/[a-z]/i.test(text)) throw Error('回的这段不像英文外貌短语');
        look = text;
        modern = mod;
        used = m.label || m.model;
        break;
      } catch (e: any) {
        errors.push((m.label || m.model) + '：' + String(e?.message || e));
      } finally {
        clearTimeout(timer);
      }
    }
    if (!look) throw Error('预设整理没成：' + (errors.slice(0, 2).join('；') || '没有可用的模型'));
    return { who, via, look, modern, usedModel: used, parsed: { lookText, modernText } };
  });

  // —— 嗓子：谁来念。voice.json 里列后端：本机插件 / 浏览器自带 / 云端 TTS。
  // 三种都归到同一个出口；本机插件这条路自动扫 /plugins/<id>/say，新装一个插件就自动出现在列表里。
  const voiceFile = new URL('./voice.json', dir);
  const pluginsRoot = new URL('../../../', dir);
  const hostConfigFile = new URL('../../../../config/config.json', dir);
  let hostPortCache = 0;
  async function hostPort() {
    if (hostPortCache) return hostPortCache;
    try {
      const raw = JSON.parse(await readFile(hostConfigFile, 'utf8'));
      const port = Number(raw?.web?.port);
      if (port > 0) hostPortCache = port;
    } catch { /* 读不到就按默认端口 */ }
    if (!hostPortCache) hostPortCache = Number(process.env.WHALELIFE_PORT) || 9270;
    return hostPortCache;
  }

  // 有哪些嗓子可选。cloud 那条会现读宿主 config 看这家供应商有没有 key。
  post('voice/providers', async () => voiceProviders({ voiceFile, pluginsRoot, configFile: hostConfigFile }));

  // 念一句。plugin 这条由那个插件自己出声，本路由只等它回执；cloud 这条回来一段 WAV 给页面播。
  // 转发给本机插件时要带上同一个会话——voice-gsv 的 /say 认登录，没 cookie 会回「请先登录」。
  post('voice/say', async (payload: any, req: any) => voiceSay({
    provider: payload?.provider,
    text: String(payload?.text ?? ''),
    // 语气：调用方带「名字@语气」；空就是本色。只有本机插件嗓子认这一项。
    voice: typeof payload?.voice === 'string' ? payload.voice : '',
    voiceFile, pluginsRoot, configFile: hostConfigFile, dir,
    hostPort: await hostPort(),
    base,
    cookie: String(req?.headers?.cookie ?? ''),
    signal,
  }));

  // 云端合成好的音频按内容哈希落盘，同一句重念直接命中，不再问一遍云端。
  ctx.web.page(base + 'voice.wav', async (req: any, res: any) => {
    try {
      const f = String(new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams.get('f') ?? '');
      if (!/^[0-9a-f]{16}$/.test(f)) throw Error('文件名不对');
      const buf = await readFile(new URL('voice-cache/' + f + '.wav', dir), { signal });
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(buf);
    } catch {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('no voice');
    }
  });

  ctx.web.page(base + 'portrait.png', async (req: any, res: any) => {
    try {
      const query = new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams;
      const who = String(query.get('who') ?? '').trim();
      const role = roleOf(who);
      if (!role || !PORTRAIT_SLUG[role]) throw Error('谁');
      // n 是第几张（0 起，省略就是第一张）。多张形象图（三视图之类）按序号取。
      const card: { portrait?: string; portraits?: string[] } = (await readVisuals(dir)).players?.[role] ?? {};
      const list: string[] = Array.isArray(card.portraits) && card.portraits.length
        ? card.portraits
        : (card.portrait ? [card.portrait] : []);
      const n = Math.max(0, Math.floor(Number(query.get('n') ?? 0)) || 0);
      const portrait = list[n] ?? '';
      if (!portrait) throw Error('没有');
      const buf = await readFile(new URL('./' + portrait, portraitsDir), { signal });
      const type = portrait.endsWith('.webp') ? 'image/webp' : portrait.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
      res.setHeader('Content-Type', type);
      res.setHeader('Cache-Control', 'no-cache');
      res.end(buf);
    } catch {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('no portrait');
    }
  });

  // 八间房各一张底图（scene-bg/<room>.png）。只认房间表里的 id，别的一律 404。
  ctx.web.page(base + 'scene-bg.png', async (req: any, res: any) => {
    try {
      const query = new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams;
      const room = String(query.get('room') ?? '').trim();
      const world = worldOfAsk({ world: query.get('world') });
      const buf = await readFile(backgroundFile(room, world), { signal });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(buf);
    } catch {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('no background');
    }
  });

  // 页面只想知道“哪几间屋已经有底图”，免得画一堆破图标。
  // 不带 world（比如旧快照里根本没有 worldId）时扫全部世界并报出每间屋属于哪个世界，
  // 否则换过世界之后横幅会永远不出现——它拿着默认世界的名单去查另一套房间。
  post('scene-bg/list', async (payload: any = {}) => {
    const asked = String(payload?.world ?? '').trim();
    const worlds = listWorlds().map(w => w.id).filter(id => !asked || id === asked);
    const rooms: string[] = [];
    const byRoom: Record<string, string> = {};
    for (const world of worlds) {
      for (const room of Object.keys(packOf(world).rooms)) {
        if (byRoom[room]) continue;
        if (await exists(backgroundFile(room, world))) { rooms.push(room); byRoom[room] = world; }
      }
    }
    return { rooms, byRoom, world: asked || worlds[0] || worldOfAsk(payload) };
  });

  // ── 世界包：导出 / 导入 ─────────────────────────────────────────
  // zip 只当搬运：进来是包，落地是目录，之后一切仍按目录读。
  // 导入先读中央目录判死（路径穿越、可执行文件、解压炸弹），落地之后再跑一遍 loadWorld。
  ctx.web.page(base + 'worlds/export', async (req: any, res: any) => {
    try {
      const query = new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams;
      const world = String(query.get('id') ?? '').trim() || configuredWorldId(readGameConfig());
      const { zip } = await exportWorld(world);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="' + world + '.zip"');
      res.setHeader('Content-Length', String(zip.length));
      res.setHeader('Cache-Control', 'no-store');
      res.end(zip);
    } catch (error: any) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: error?.message ?? String(error) }));
    }
  });

  // 世界包清单：门厅那抽屉要的。只读目录，不动任何文件。
  post('worlds/list', async () => ({ worlds: await listWorldPacks(), limits: ZIP_LIMITS }));

  // 删世界包：连带把门厅默认世界挪到剩下的第一个——否则默认世界没了，门厅读不到入口整页报错。
  post('worlds/delete', async ({ id: worldId }: any) => {
    const current = configuredWorldId(readGameConfig());
    const info = deleteWorld(worldId);
    packs.delete(info.id);
    if (current === info.id) {
      let saved: any = {};
      try { saved = JSON.parse(await readFile(gameSettingsFile, 'utf8')) ?? {}; } catch { saved = {}; }
      await writeFile(gameSettingsFile, JSON.stringify({ ...saved, world: info.rest[0] }, null, 2) + '\n', 'utf8');
      info.switchedTo = info.rest[0];
    }
    return { ok: true, ...info, worlds: listWorlds() };
  });

  // 导入收原始二进制，不套 JSON：10 MB 的包转 base64 要多出三分之一。
  ctx.web.api(base + 'worlds/import', async (req: any, res: any) => {
    const send = (code: number, data: any) => {
      if (res.destroyed || res.writableEnded) return;
      res.statusCode = code;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(data));
    };
    try {
      if (req.method !== 'POST') throw Error('这只收 POST');
      const query = new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > ZIP_LIMITS.packSize) throw Error('压缩包太大（上限 60 MB）');
        chunks.push(Buffer.from(chunk));
      }
      if (!size) throw Error('没有收到文件');
      signal.throwIfAborted();
      const info = await importWorld(Buffer.concat(chunks), {
        mode: String(query.get('mode') ?? 'fail'),
        as: String(query.get('as') ?? ''),
      });
      send(200, { ok: true, ...info });
    } catch (error: any) {
      send(error?.code === 'E_EXISTS' ? 409 : 400, {
        ok: false,
        error: error?.message ?? String(error),
        worldId: error?.worldId ?? '',
      });
    }
  });

  // 出图设定：换工作流文件、压步数/CFG。落在 art-settings.json，下一张生效。
  // 旧设置默认本地。云端只记供应商 ID。
  const artSettingsFile = settingsPath('art-settings.json');
  const ART_FALLBACK = { backend: 'local', provider: '', workflow: 'art-anifr.json', portraitWorkflow: 'art-anifr.json', steps: null as number | null, cfg: null as number | null, style: DEFAULT_STYLE as string, lighting: DEFAULT_LIGHTING as string, transSrcMax: 200, transOutMax: 260 };

  async function readArtSettings() {
    try {
      const raw = JSON.parse(await readFile(artSettingsFile, 'utf8'));
      const workflow = typeof raw?.workflow === 'string' && /^[A-Za-z0-9._-]{3,64}\.json$/.test(raw.workflow)
        ? raw.workflow : ART_FALLBACK.workflow;
      const steps = Number.isInteger(raw?.steps) && raw.steps >= 1 && raw.steps <= 80 ? raw.steps : null;
      const cfg = typeof raw?.cfg === 'number' && raw.cfg >= 1 && raw.cfg <= 15 ? raw.cfg : null;
      const portraitWorkflow = typeof raw?.portraitWorkflow === 'string' && /^[A-Za-z0-9._-]{3,64}\.json$/.test(raw.portraitWorkflow)
        ? raw.portraitWorkflow : ART_FALLBACK.portraitWorkflow;
      const backend = raw?.backend === 'cloud' ? 'cloud' : 'local';
      const provider = typeof raw?.provider === 'string' ? raw.provider : '';
      const style = typeof raw?.style === 'string' && Object.hasOwn(ART_STYLES, raw.style) ? raw.style : ART_FALLBACK.style;
      const lighting = typeof raw?.lighting === 'string' && Object.hasOwn(ART_LIGHTING, raw.lighting) ? raw.lighting : ART_FALLBACK.lighting;
      const transSrcMax = Number.isInteger(raw?.transSrcMax) && raw.transSrcMax >= 40 && raw.transSrcMax <= 500 ? raw.transSrcMax : ART_FALLBACK.transSrcMax;
      const transOutMax = Number.isInteger(raw?.transOutMax) && raw.transOutMax >= 60 && raw.transOutMax <= 600 ? raw.transOutMax : ART_FALLBACK.transOutMax;
      return { backend, provider, workflow, portraitWorkflow, steps, cfg, style, lighting, transSrcMax, transOutMax };
    } catch {
      return { ...ART_FALLBACK };
    }
  }

  post('settings/art', async (payload: any) => {
    if (!Object.hasOwn(payload, 'settings')) {
      await saving;
      const settings = await readArtSettings();
      const info: any = { model: '', steps: null, cfg: null, sizes: SHOTS, portrait: null };
      async function describeWorkflow(name: string) {
        try {
          const wf = JSON.parse(await readFile(workflowFile(dir, name), 'utf8'));
          const out: any = { model: '', steps: null, cfg: null };
          for (const node of Object.values<any>(wf)) {
            if (node.class_type === 'CheckpointLoaderSimple') out.model = String(node.inputs?.ckpt_name ?? '');
            if (node.class_type === 'UNETLoader') out.model = String(node.inputs?.unet_name ?? '');
            if (node.class_type === 'KSampler') {
              out.steps = node.inputs?.steps ?? null;
              out.cfg = node.inputs?.cfg ?? null;
            }
          }
          return out;
        } catch (error: any) {
          return { error: '读不到工作流文件：' + String(error?.message ?? error).slice(0, 120) };
        }
      }
      Object.assign(info, await describeWorkflow(settings.workflow));
      info.portrait = await describeWorkflow(settings.portraitWorkflow);
      // 只列真工作流：能解析、里面有个 KSampler 的节点对象。gm-settings 那种不算。
      const files: string[] = [];
      for (const name of await readdir(dir)) {
        if (!name.endsWith('.json') || name.includes('.bak')) continue;
        try {
          const parsed = JSON.parse(await readFile(new URL('./' + name, dir), 'utf8'));
          if (Object.values<any>(parsed ?? {}).some((node: any) => node?.class_type === 'KSampler')) files.push(name);
        } catch {}
      }
      if (!files.includes(IP_WORKFLOW) && await exists(workflowFile(dir, IP_WORKFLOW))) files.push(IP_WORKFLOW);
      let providers: any[] = [];
      try { providers = geminiProviders(); } catch { /* 本地出图不依赖宿主模型表 */ }
      // 当前世界包自带的推荐生图设置。不是配置，只是便条——要玩家点一下才套。
      let recommend: any = null;
      try {
        const art = (loadWorld(configuredWorldId(readGameConfig())) as any)?.art;
        if (art && typeof art === 'object' && !Array.isArray(art)) recommend = art;
      } catch { /* 当前世界包读不出来就不给推荐 */ }
      return { settings, info, files, providers, recommend };
    }
    const current = await readArtSettings();
    const next = { ...current, ...payload.settings };
    const { backend, provider } = next;
    if (backend !== 'local' && backend !== 'cloud') throw Error('出图后端不对');
    if (provider !== current.provider && provider !== '' && !geminiProviders().some((p: any) => p.id === provider)) {
      throw Error('找不到这条 Gemini 连接');
    }
    const workflow = String(next.workflow ?? '').trim();
    if (!/^[A-Za-z0-9._-]{3,64}\.json$/.test(workflow)) throw Error('工作流得是这一层目录里的 .json 文件名');
    if ((backend === 'local' || workflow !== current.workflow) && !await exists(workflowFile(dir, workflow))) throw Error('没有这个工作流文件：' + workflow);
    const steps = next.steps === null || next.steps === '' ? null : Number(next.steps);
    if (steps !== null && (!Number.isInteger(steps) || steps < 1 || steps > 80)) throw Error('步数只能是 1–80，或者留空用工作流自己的');
    const cfg = next.cfg === null || next.cfg === '' ? null : Number(next.cfg);
    if (cfg !== null && (!(cfg >= 1) || !(cfg <= 15))) throw Error('CFG 只能是 1–15，或者留空用工作流自己的');
    const portraitWorkflow = String(next.portraitWorkflow ?? current.portraitWorkflow).trim();
    if (!/^[A-Za-z0-9._-]{3,64}\.json$/.test(portraitWorkflow)) throw Error('人像工作流得是这一层目录里的 .json 文件名');
    if (portraitWorkflow !== current.portraitWorkflow && !await exists(workflowFile(dir, portraitWorkflow))) throw Error('没有这个人像工作流文件：' + portraitWorkflow);
    const style = String(next.style ?? current.style).trim();
    if (!Object.hasOwn(ART_STYLES, style)) throw Error('画风只能是 ' + Object.keys(ART_STYLES).join(' / '));
    const lighting = String(next.lighting ?? current.lighting).trim();
    if (!Object.hasOwn(ART_LIGHTING, lighting)) throw Error('光影只能是 ' + Object.keys(ART_LIGHTING).join(' / '));
    const transSrcMax = next.transSrcMax === undefined ? current.transSrcMax : Number(next.transSrcMax);
    if (!Number.isInteger(transSrcMax) || transSrcMax < 40 || transSrcMax > 500) throw Error('描述原文上限只能是 40–500 字');
    const transOutMax = next.transOutMax === undefined ? current.transOutMax : Number(next.transOutMax);
    if (!Number.isInteger(transOutMax) || transOutMax < 60 || transOutMax > 600) throw Error('译文上限只能是 60–600 字符');
    const saved = { backend, provider, workflow, portraitWorkflow, steps, cfg, style, lighting, transSrcMax, transOutMax };
    await writeFile(artSettingsFile, JSON.stringify(saved, null, 2) + '\n', 'utf8');
    const back = await readArtSettings();
    if (back.backend !== backend || back.provider !== provider || back.workflow !== workflow
      || back.portraitWorkflow !== portraitWorkflow || back.steps !== steps || back.cfg !== cfg
      || back.style !== style || back.lighting !== lighting
      || back.transSrcMax !== transSrcMax || back.transOutMax !== transOutMax) throw Error('写进去了但回读不一致，别信这次保存');
    return { settings: back, note: '下一张生效' };
  });

  // 文件名反解。人像带构图，多人带人数，位置固定才不会互相误认。
  function parseArtName(name: string) {
    let hit = /^r(\d{2,5})-portrait(?:-([^.]+?))?(?:-(upper|cowboy|full|free))?\.png$/.exec(name);
    if (hit) return { round: Number(hit[1]), kind: 'portrait', who: hit[2] ?? '', frame: hit[3] ?? 'upper', party: 'two' };
    hit = /^r(\d{2,5})-group(?:-(solo|three|all))?(?:-([^.]+?))?\.png$/.exec(name);
    if (hit) return { round: Number(hit[1]), kind: 'group', who: hit[3] ?? '', frame: 'upper', party: hit[2] ?? 'two' };
    hit = /^r(\d{2,5})-duo(?:\.png$|-(.+?)\.png$)/.exec(name);
    if (hit) return { round: Number(hit[1]), kind: 'duo', who: hit[2] ?? '', frame: 'upper', party: 'two' };
    hit = /^r(\d{2,5})-(scene|closeup)\.png$/.exec(name);
    if (hit) return { round: Number(hit[1]), kind: hit[2], who: '', frame: 'upper', party: 'two' };
    return null;
  }

  // 出图要知道「这一局两位叫什么」，卡按角色槽存、名字每局可变。
  const seatsCache = new Map<string, { at: number; seats: any }>();
  async function seatsFor(matchId: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,79}$/.test(matchId)) return {};
    const hit = seatsCache.get(matchId);
    if (hit && Date.now() - hit.at < 8000) return hit.seats;
    let seats: any = {};
    try {
      const raw = await readFile(new URL(matchId + '.json', new URL('../../data/matches/', dir)), 'utf8');
      const match = JSON.parse(raw);
      const players: any[] = match?.state?.players ?? [];
      const human = players.find(p => p?.role === 'human')?.name;
      const whale = players.find(p => p?.role === 'whale')?.name;
      seats = { human: String(human ?? ''), whale: String(whale ?? ''),
        whaleLabel: match?.view?.players?.find((p: any) => p.role === 'whale')?.name,
        game: String(match?.gameId ?? '') };
      seatsCache.set(matchId, { at: Date.now(), seats });
    } catch { /* 读不到就当没名字，后面按旧名回落 */ }
    return seats;
  }

  function shotOf(payload: any, seats: any = {}) {
    const m = String(payload.m ?? payload.matchId ?? '').trim();
    const folder = m.slice(0, 8);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,79}$/.test(m) || m.includes('..') || folder.endsWith('.')) {
      throw Error('对局编号不对');
    }
    const value = payload.r ?? payload.round;
    const round = Number(value);
    if (!/^\d+$/.test(String(value)) || !Number.isInteger(round) || round > 99999) throw Error('轮次不对');
    const kind = payload.kind ?? 'scene';
    if (typeof kind !== 'string' || !Object.hasOwn(SHOTS, kind)) throw Error('镜头类型不对');
    // 多人每一位单独挑，名单用 + 串起来，例如 你+同伴、同伴+玛塔。
    const castIn: string[] = kind === 'group' && Array.isArray(payload.cast)
      ? payload.cast.map((name: any) => String(name ?? '').trim()).filter(Boolean) : [];
    // 平台显示的人格名可能不同于本桌名字。文件名不能直接带路径符或构图分隔符。
    const subject = (name: string) => {
      const value = name === seats.whaleLabel && seats.whale && name !== seats.human ? seats.whale : name;
      return /[<>:"/\\|?*%#+.]|-(upper|cowboy|full|free)$/.test(value) ? roleOf(value, seats) || value : value;
    };
    const rawWho = String(payload.who ?? '').trim();
    const cast = kind === 'group' ? (castIn.length ? castIn : rawWho ? rawWho.split('+') : []).map(subject) : [];
    const who: string = kind === 'portrait' ? subject(rawWho) : cast.join('+');
    if (kind === 'portrait' && !isPortraitSubject(who, seats)) throw Error('人像得选一个人');
    if (cast.some(name => !isPortraitSubject(name, seats))) throw Error('多人镜头里有不认识的人');
    // 构图也要能区分：同一个人的半身和全身是两张不同的图，不能互相覆盖、不能互相命中缓存。
    const frame: string = kind === 'portrait' && Object.hasOwn(FRAMES, payload.frame) ? String(payload.frame) : 'upper';
    // 人数同理：单人 / 三人 / 其它各占一张，互不覆盖。
    const party: string = kind === 'group' && Object.hasOwn(PARTIES, payload.party) ? String(payload.party) : 'two';
    const tag = who ? '-' + who : '';
    const extra = kind === 'portrait' && frame !== 'upper' ? ':' + frame
      : kind === 'group' && party !== 'two' ? ':' + party : '';
    const key = `${m}:${round}:${kind}:${who}${extra}`;
    // 文件名要能反解：人数紧跟在 group 后面，人名再跟；人像仍是「名字 + 构图」。
    const suffix = kind === 'portrait' ? tag + (frame !== 'upper' ? '-' + frame : '')
      : kind === 'group' ? (party !== 'two' ? '-' + party : '') + tag : '';
    const relPath = `${folder}/r${String(round).padStart(2, '0')}-${kind}${suffix}.png`;
    return { m, round, kind, who, cast, frame, party, key, relPath, seats, file: new URL(relPath, artDir) };
  }

  function exists(file: URL) {
    return access(file).then(() => true, () => false);
  }

  async function saveImage(file: URL, bytes: Buffer) {
    signal.throwIfAborted();
    await mkdir(new URL('./', file), { recursive: true });
    const temp = new URL(randomUUID() + '.tmp', file);
    try {
      await writeFile(temp, bytes, { signal });
      signal.throwIfAborted();
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  // 生成共用一条队列。读图库不排队，轮到生成前再查一次，合并跨轮的重复请求。
  let queue = Promise.resolve();
  function enqueue(task: () => Promise<void>) {
    const result = queue.then(() => {
      signal.throwIfAborted();
      return task();
    });
    queue = result.catch(() => {});
    return result;
  }

  type Job = { started: number; finished?: number; state: string; error: string; reused: boolean };
  const jobs = new Map<string, Job>();
  function startJob(key: string): Job {
    const job = { started: Date.now(), state: 'running', error: '', reused: false };
    jobs.set(key, job);
    return job;
  }

  function finish(job: Job, error?: unknown) {
    job.state = error ? 'failed' : 'done';
    job.error = error instanceof Error ? error.message : String(error ?? '');
    job.finished = Date.now();
    if (jobs.size > 256) {
      for (const [key, old] of jobs) {
        if (old.finished && old !== job) jobs.delete(key);
        if (jobs.size <= 256) break;
      }
    }
  }

  // 出图失败的分类：前端靠它决定给不给那颗「改用云端画这张」。不自动切云。
  function failCode(message: string): string {
    const s = String(message ?? '');
    if (/Gemini|云端/.test(s)) return 'cloud_failed';
    if (/工作流/.test(s)) return 'workflow_missing';
    if (/CUDA|CUBLAS|显存|out of memory/i.test(s)) return 'local_cuda';
    if (/ComfyUI|8188|ECONNREFUSED|fetch failed/i.test(s)) return 'local_down';
    if (/四分钟|超时|timeout/i.test(s)) return 'local_timeout';
    if (/翻|英文/.test(s)) return 'translate_failed';
    return 'failed';
  }

  function status(job?: Job) {
    return {
      state: job?.state ?? 'none', error: job?.error ?? '', reused: job?.reused ?? false,
      failCode: job?.state === 'failed' ? failCode(job.error) : '',
      ms: job ? (job.finished ?? Date.now()) - job.started : 0,
    };
  }

  // 底图按世界分目录：worlds/<id>/scenes/<room>.png。
  // 之前全塞在插件根的 scene-bg/ 下，几个世界一同名就撞了，所以只认新路径。
  function packOf(world: string) {
    const now = Date.now();
    const hit = packs.get(world);
    if (hit && hit.until > now) return hit.pack;
    const pack = loadWorld(world);
    packs.set(world, { pack, until: now + 3000 });
    return pack;
  }
  function worldOfAsk(query: any) {
    const raw = String(query?.world ?? '').trim();
    if (raw && /^[a-z][a-z0-9_]{2,23}$/.test(raw)) return raw;
    return configuredWorldId(readGameConfig());
  }
  function backgroundFile(room: string, world: string) {
    if (!Object.hasOwn(packOf(world).rooms, room)) throw Error('房间不对');
    return new URL('./worlds/' + world + '/scenes/' + room + '.png', dir);
  }

  type ArtSettings = Awaited<ReturnType<typeof readArtSettings>>;
  async function drawBackground(room: string, art: ArtSettings, worldArt?: WorldArt) {
    return drawImage({
      dir, art, signal, client: 'bg-' + room, kind: 'scene', ...SHOTS.scene,
      prompt: worldArt ? tableBackground(room, worldArt, art.style, art.lighting)
        : backgroundPrompt(room, { style: art.style, lighting: art.lighting }),
      negativeExtra: ART_STYLES[art.style]?.negative ?? '',
    });
  }

  // 出图能不能用：没配就把按钮停掉，别让人点了干等一分钟。结果缓存 8 秒，免得每轮都打一次端口。
  let readyCache: { at: number; value: any } = { at: 0, value: null };
  post('art/ready', async (payload: any) => {
    if (payload?.force !== true && readyCache.value && Date.now() - readyCache.at < 8000) return readyCache.value;
    const art = await readArtSettings();
    let ready = true;
    let why = '';
    if (art.backend === 'cloud') {
      if (!geminiProviders().length) {
        ready = false;
        why = '云端出图要在宿主的「模型服务」里配一家 Gemini';
      }
    } else {
      for (const name of new Set([art.workflow, art.portraitWorkflow])) {
        if (!name) continue;
        if (!await exists(workflowFile(dir, name))) {
          ready = false;
          why = '这台机器没装出图工作流（' + name + '），出图先关着';
          break;
        }
      }
      if (ready) {
        const alive = await fetch('http://127.0.0.1:8188/system_stats', { signal: AbortSignal.timeout(1500) })
          .then(r => r.ok).catch(() => false);
        if (!alive) {
          ready = false;
          why = 'ComfyUI 没起（127.0.0.1:8188 不通）';
        }
      }
    }
    const value = { ready, why, backend: art.backend, workflow: art.workflow };
    readyCache = { at: Date.now(), value };
    return value;
  });

  post('art/scene-bg', async payload => {
    // 底图按世界包走：每间房的画面来自 worlds/<id>/map.json 里那三段 art。
    // 世界包没给某间房的 art 就当场说清，不拿柳谷的词去凑。
    const world = worldOfAsk(payload);
    const pack = packOf(world);
    const rooms: string[] = payload.room === undefined ? Object.keys(pack.rooms) : [String(payload.room)];
    const query = payload.query === true || payload.mode === 'status';
    const art = await readArtSettings();
    const items = [];
    for (const room of rooms) {
      const file = backgroundFile(room, world);
      const key = 'bg:' + room;
      const cached = await exists(file);
      let job = jobs.get(key);
      if (!query && job?.state !== 'running') {
        job = startJob(key);
        const current = job;
        if (cached && payload.force !== true) {
          job.reused = true;
          finish(job);
        } else {
          enqueue(async () => {
            if (payload.force !== true && await exists(file)) current.reused = true;
            else await saveImage(file, await drawBackground(room, art, pack.worldArt));
          }).then(() => finish(current), error => finish(current, error));
        }
      }
      const result = status(job);
      if (!job || result.state === 'done') result.state = cached ? 'done' : 'none';
      items.push({ room, relPath: 'worlds/' + world + '/scenes/' + room + '.png', ...result });
    }
    const running = items.some(i => i.state === 'running');
    const failed = items.find(i => i.state === 'failed');
    const done = items.filter(i => i.state === 'done').length;
    return {
      code: running && !query ? 202 : 200, items, done, total: items.length,
      state: running ? 'running' : failed ? 'failed' : done === items.length ? 'done' : 'none',
      error: failed?.error ?? '', reused: items.every(i => i.reused),
    };
  });

  type Shot = ReturnType<typeof shotOf>;
  async function publish(shot: Shot, artKey: string, bytes: Buffer) {
    await saveImage(shot.file, bytes);
    recordArt(artKey, shot.round, shot.kind, shot.who, shot.relPath);
  }

  async function reuse(shot: Shot, artKey: string, cache: URL | undefined, job: Job) {
    if (!cache) return false;
    const bytes = await readFile(cache, { signal }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!bytes) return false;
    await publish(shot, artKey, bytes);
    job.reused = true;
    return true;
  }

  async function runArt(shot: Shot, payload: any, cache: URL | undefined, job: Job, artIn: ArtSettings, worldArt: WorldArt, roomFile?: URL, wear: any = null) {
    if (await reuse(shot, payload.artKey, cache, job)) return;
    const { m, kind, who } = shot;
    // 人像可以单走一条工作流（换模型/换后端），场景与多人仍用主工作流。
    const art: ArtSettings = kind === 'portrait' && artIn.portraitWorkflow && artIn.portraitWorkflow !== artIn.workflow
      ? { ...artIn, workflow: artIn.portraitWorkflow } : artIn;
    await saving;
    const visuals = await readVisuals(dir);
    const rawPrompt = payload.artPrompt ?? payload.prompt ?? '';
    const artPrompt = (kind === 'scene' || kind === 'closeup') && /[\u3400-\u9fff]/.test(rawPrompt)
      ? await toEnglishPhrase(rawPrompt) : rawPrompt;
    // 没有本轮提示词时也能补房间底图。剧情重画只替换该轮，不能污染跨局底图。
    const background = kind === 'scene' && !String(artPrompt).trim();
    // 中文进不了 CLIP：自定义短语先翻成英文，翻不出来就报错，不静默出一张错图。
    const custom = await toEnglishPhrase(payload.custom);
    const { frame } = shot;
    const seats = (payload as any).seats ?? (shot as any).seats ?? {};
    const params = { visuals, kind, who, cast: shot.cast ?? [], mood: payload.mood, custom, room: payload.room, artPrompt, noOutfit: payload.noOutfit === true, blankBg: payload.blankBg === true, frame, party: shot.party, style: art.style, lighting: art.lighting, seats };
    const bytes = background ? await drawBackground(payload.room, art, worldArt) : await drawImage({
      dir, art, signal, client: m.slice(0, 8), kind, who, players: namedPlayers(visuals, seats),
      seedShift: Number.isInteger(payload.seedShift) ? payload.seedShift : 0,
      negativeExtra: (ART_STYLES[art.style]?.negative ?? '')
        + (payload.blankBg === true ? ', worst quality, low quality, lowres, bad anatomy, bad hands, blurry, jpeg artifacts' : '')
        + (negativeFor(visuals, { kind, who, cast: shot.cast ?? [], seats }) ? ', ' + negativeFor(visuals, { kind, who, cast: shot.cast ?? [], seats }) : ''),
      ...SHOTS[kind as keyof typeof SHOTS],
    ...(kind === 'portrait' ? { height: FRAMES[frame as keyof typeof FRAMES].height } : {}),
      prompt: tablePrompt(params, worldArt, wear),
      referencePrompt: kind === 'portrait' ? tablePrompt({ ...params, reference: true }, worldArt, wear) : undefined,
    });
    if (background && roomFile) await saveImage(roomFile, bytes);
    else if (kind === 'portrait' && cache) await saveImage(cache, bytes);
    await publish(shot, payload.artKey, bytes);
  }

  post('art', async payload => {
    const shot = { ...shotOf(payload, await seatsFor(String(payload.m ?? payload.matchId ?? '').trim())) };
    const { m, round, kind, who, key, relPath, file, frame, party } = shot;
    // 刷新后若尚未重建盘面缓存，从本局存档的内存副本恢复画面资料。
    let world = artWorld(payload.artKey);
    const query = payload.query === true || payload.mode === 'status';
    const cloudAvailable = geminiProviders().length > 0;
    if (!world && (!query || payload.room)) {
      const match = await matchOf(m);
      world = worldOf(match?.gameId === id && match.id === m ? match.state : undefined);
    }
    if (payload.room && shot.cast.some(name => {
      if (roleOf(name, shot.seats)) return false;
      return world.npcs[name]?.room !== payload.room;
    })) throw Error('多人镜头只能选同屋的 NPC');
    const existing = jobs.get(key);
    const url = base + 'art.png?' + new URLSearchParams({
      m, r: String(round), kind, who,
      ...(kind === 'group' && party !== 'two' ? { party: String(party) } : {}),
      ...(kind === 'portrait' && frame !== 'upper' ? { frame: String(frame) } : {}),
    });
    if (query || existing?.state === 'running') {
      const result = status(existing);
      if (!existing || result.state === 'done') result.state = await exists(file) ? 'done' : 'none';
      return { code: query ? 200 : 202, ...result, relPath, cloudAvailable, ...(!query && { url }) };
    }
    let room: URL | undefined;
    if (kind === 'scene' && payload.room != null) {
      // 旧档可以保留已移除世界的画面资料，此时只用本局画册，不读写别的世界的底图。
      if (!Object.hasOwn(world.worldArt.rooms, payload.room)) throw Error('房间不对');
      if (listWorlds().some(w => w.id === world.worldId) && Object.hasOwn(packOf(world.worldId).rooms, payload.room)) {
        room = backgroundFile(payload.room, world.worldId);
      }
    }
    const mood = kind === 'portrait' && faceMood(payload.mood, payload.custom);
    // 表情缓存的键要跟着画面走：换画风 / 换光影 / 换衣服 / 换世界都不能拿回旧图。
    // 哈希里用解析后的光影词（不是 "auto"），酒馆暖光和酒窖暗光才分得开。
    let faces = '';
    if (mood) {
      const artNow = await readArtSettings();
      // 跟 tablePrompt 用同一个房间默认值（它缺省按 tavern 算），免得缓存键和真正拼进提示词的光对不上。
      const roomNow = String(payload.room ?? 'tavern');
      const lightNow = resolvedLight(artNow.lighting, roomNow, world.worldArt?.rooms?.[roomNow]?.light ?? '');
      faces = who + '-' + mood + (shot.frame !== 'upper' ? '-' + shot.frame : '') + '-' + hash8(JSON.stringify({
        visuals: await readVisuals(dir), who, custom: String(payload.custom ?? ''),
        frame: shot.frame, style: artNow.style, lighting: artNow.lighting, light: lightNow,
        room: roomNow, noOutfit: payload.noOutfit === true, blankBg: payload.blankBg === true, world: world.worldId ?? '',
        outfits: (world as any).outfits ?? null, scenarioAttire: (world as any).scenarioAttire ?? null,
      }));
    }
    // 重画：前端带一个 seedShift，给固定种子挪一格，绕开 ComfyUI 的「同 prompt 同种子直接返回旧图」；
    // 同时不走表情缓存，不然还是拿回同一张。
    const shiftRaw = Number(payload.seedShift ?? 0);
    const seedShift = Number.isInteger(shiftRaw) ? ((shiftRaw % 100000) + 100000) % 100000 : 0;
    const cache = seedShift || payload.force === true ? undefined : mood ? new URL('faces/' + faces + '.png', file) : room;
    if ((kind === 'closeup' || (kind === 'scene' && payload.room == null)) && !String(payload.artPrompt ?? payload.prompt ?? '').trim()) {
      throw Error('这一轮裁判没给画面提示词，再走一步试试。');
    }

    const job = startJob(key);
    try {
      if (await reuse(shot, payload.artKey, cache, job)) finish(job);
      else {
        // 入队时固定后端，等待本机显卡期间切换设置不能把本地任务转发到云端。
        // 单次覆盖：本地这张失败了，玩家点「改用云端画这张」时这一单走云端，不改全局设置。
        const artNow = await readArtSettings();
        const art = payload.backend === 'cloud' ? { ...artNow, backend: 'cloud' } : artNow;
        enqueue(() => runArt(shot, { ...payload, seedShift }, cache, job, art, world.worldArt, room, { outfits: (world as any).outfits ?? null, scenario: (world as any).scenarioAttire ?? null })).then(() => finish(job), error => finish(job, error));
      }
    } catch (error) {
      finish(job, error);
    }
    return { code: job.state === 'running' ? 202 : 200, ...status(job), relPath, url, cloudAvailable };
  });

  // 列出这一局画过的所有图：刷新后仍能把往轮的图摆回来。
  post('art/list', async payload => {
    const m = String(payload.m ?? payload.matchId ?? '').trim();
    const folder = m.slice(0, 8);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,79}$/.test(m) || m.includes('..') || folder.endsWith('.')) {
      throw Error('对局编号不对');
    }
    const names = await readdir(new URL(folder + '/', artDir)).catch(() => [] as string[]);
    const items: any[] = [];
    for (const name of names) {
      const parsed = parseArtName(name);
      if (!parsed) continue;
      items.push({ ...parsed, relPath: folder + '/' + name });
    }
    items.sort((a, b) => a.round - b.round || a.kind.localeCompare(b.kind) || String(a.who).localeCompare(String(b.who)));
    return { items };
  });

  // 相册：扫 art/，按剧本分组、按对局展开。只动视图，物理目录不动。
  const matchesDir = new URL('../../data/matches/', dir);
  // 相册缩略图用：只认 art/ 下的一层 png，路径守住不出目录。
  function resolveArtRel(rel: string): URL | null {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,79}\/[^\\/:*?"<>|]+\.png$/.test(rel) || rel.includes('..')) return null;
    return new URL(rel, artDir);
  }

  async function matchOf(folder: string) {
    const files = await readdir(matchesDir).catch(() => [] as string[]);
    const hit = files.find(name => name.startsWith(folder) && name.endsWith('.json'));
    if (!hit) return null;
    const raw = await readFile(new URL(hit, matchesDir), 'utf8').catch(() => '');
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
  }

  // 分区快照兜底：平台存的 view 是上一轮结算那一刻的，老对局里没有 rooms，
  // 地图就只剩一张空壳。这里按对局存档现算一份，让布局页看得见 GM 改过的屋。
  post('layout', async (payload: any) => {
    const wanted = String(payload?.matchId ?? '');
    const files = (await readdir(matchesDir).catch(() => [] as string[])).filter(name => name.endsWith('.json'));
    let hit: any = null;
    for (const name of files) {
      const raw = await readFile(new URL(name, matchesDir), 'utf8').catch(() => '');
      if (!raw) continue;
      let m: any;
      try { m = JSON.parse(raw); } catch { continue; }
      const mid = String(m?.id ?? '');
      if (wanted && !(mid === wanted || mid.startsWith(wanted) || wanted.startsWith(mid.slice(0, 8)))) continue;
      if (!wanted && m?.finished === true) continue;
      if (!hit || String(m?.startedAt ?? '') > String(hit?.startedAt ?? '')) hit = m;
    }
    if (!hit?.state) throw Error('没找到这一局');
    const v: any = view(hit.state);
    return { matchId: hit.id, rooms: v.board.rooms, here: v.board.room.id, seq: v.seq };
  });

  post('art/album', async () => {
    const folders = await readdir(artDir).catch(() => [] as string[]);
    const groups: any[] = [];
    const byKey = new Map<string, any>();
    for (const folder of folders) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,79}$/.test(folder) || folder.startsWith('.')) continue;
      const names = (await readdir(new URL(folder + '/', artDir)).catch(() => [] as string[]))
        .filter(name => parseArtName(name));
      if (!names.length) continue;

      const match = await matchOf(folder);
      const sc = match?.state?.scenario ? match.state.scenarioSnapshot ?? scenarioOf(String(match.state.scenario)) : null;
      const label = match ? String(match.title ?? '未命名') + ' · ' + String(sc?.title ?? '其它') : '未归档';
      const key = label;
      let group = byKey.get(key);
      if (!group) { group = { label, matches: [] }; byKey.set(key, group); groups.push(group); }

      const shots: any[] = [];
      for (const name of names) {
        const parsed = parseArtName(name);
        if (parsed) shots.push({ ...parsed, relPath: folder + '/' + name });
      }
      shots.sort((a, b) => a.round - b.round || a.kind.localeCompare(b.kind) || String(a.who).localeCompare(String(b.who)));
      const sizes = await Promise.all(names.map(name => stat(new URL(folder + '/' + name, artDir)).then(s => s.size).catch(() => 0)));
      group.matches.push({
        folder,
        matchId: match?.id ?? '',
        startedAt: match?.startedAt ?? '',
        finished: match?.finished === true,
        live: match ? match.finished !== true : false,
        bytes: sizes.reduce((sum, n) => sum + n, 0),
        shots,
      });
    }
    for (const group of groups) {
      group.matches.sort((a: any, b: any) => String(b.startedAt).localeCompare(String(a.startedAt)));
      group.bytes = group.matches.reduce((sum: number, m: any) => sum + m.bytes, 0);
      group.count = group.matches.reduce((sum: number, m: any) => sum + m.shots.length, 0);
    }
    groups.sort((a: any, b: any) => b.count - a.count);
    return { groups };
  });

  // 删图：只删 art/ 里的 png，不碰存档；正在进行的那一局不许删。
  post('art/delete', async payload => {
    const paths: string[] = Array.isArray(payload?.paths) ? payload.paths.map(String) : [];
    if (!paths.length) throw Error('没选要删的图');
    if (paths.length > 200) throw Error('一次最多删 200 张');
    const deleted: string[] = [];
    const refused: { path: string; why: string }[] = [];
    const locked = new Set<string>();
    for (const rel of paths) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,79}\/[^\\/:*?"<>|]+\.png$/.test(rel) || rel.includes('..')) {
        refused.push({ path: rel, why: '路径不对' });
        continue;
      }
      const [folder] = rel.split('/');
      if (!locked.has(folder)) {
        const match = await matchOf(folder);
        if (match && match.finished !== true) locked.add(folder);
      }
      if (locked.has(folder)) { refused.push({ path: rel, why: '这一局还在玩，先收局再删' }); continue; }
      if (!parseArtName(rel.split('/')[1])) { refused.push({ path: rel, why: '不是对局里的图' }); continue; }
      try {
        await rm(new URL(rel, artDir));
        deleted.push(rel);
      } catch {
        refused.push({ path: rel, why: '文件不在了' });
      }
    }
    return { deleted, refused, bytes: deleted.length };
  });

  // 试画不挂某一局：座位名从最近的跑团对局里找——这样传「小幽」「勘」这种中文名也认得。
  async function trySeats() {
    try {
      const folder = new URL('../../data/matches/', dir);
      const files = (await readdir(folder)).filter(n => n.endsWith('.json'));
      const timed = await Promise.all(files.map(async n => {
        const info = await stat(new URL(n, folder)).catch(() => null);
        return { n, t: info?.mtimeMs ?? 0 };
      }));
      timed.sort((a, b) => b.t - a.t);
      for (const item of timed.slice(0, 24)) {
        const seats = await seatsFor(item.n.replace(/\.json$/, ''));
        if (seats?.game === 'duo-rpg' && (seats?.human || seats?.whale)) return seats;
      }
    } catch { /* 没有存档就当没名字 */ }
    return {};
  }

  // 试画的 who 常写角色键（human / whale），players 里也留一份，取出图种子和参考图用。
  function tryPlayers(visuals: any, seats: any) {
    const players: Record<string, any> = {};
    for (const [name, card] of Object.entries(namedPlayers(visuals, seats))) {
      players[name] = card;
      // 平台名带括号注音（「勘（kan）」）时，传「勘」也能查同一张卡。
      const bare = String(name).replace(/\s*[（(][^()（）]*[)）]\s*$/, '').trim();
      if (bare && bare !== name) players[bare] = card;
    }
    for (const role of ['human', 'whale']) {
      if (visuals?.players?.[role]) players[role] = visuals.players[role];
    }
    return players;
  }

  // 试画时若只想要「纯靠 look 文字」的样子，就把固定种子拿掉：让 drawImage 走随机种子。
  function seedlessPlayers(players: any) {
    const out: any = {};
    for (const [key, card] of Object.entries(players)) out[key] = card && typeof card === 'object' ? { ...card, seed: undefined } : card;
    return out;
  }

  // 生图调试页：不挂在任何一局上，拿当前设置直接试画一张，参数改完立刻能看。
  // 页面自己读 settings/art 与 settings/visuals，这里只管出图和取图。
  let tryJob: any = null;
  function tryState() {
    if (!tryJob) return { state: 'none' };
    return {
      state: tryJob.state, error: tryJob.error ?? '', url: tryJob.url ?? '',
      ms: tryJob.ms ?? Date.now() - tryJob.startedAt, kind: tryJob.kind, who: tryJob.who ?? '',
    };
  }
  post('art/try', async (payload: any) => {
    const kind = String(payload.kind ?? 'portrait');
    if (!Object.hasOwn(SHOTS, kind)) throw Error('镜头不对');
    const trySeat = await trySeats();
    if (kind === 'portrait' && !isPortraitSubject(payload.who, trySeat)) throw Error('人像得选一个人');
    // 试画也要跟着世界包走：别的世界的房间不在柳谷那八间里。
    const worldId = typeof payload.world === 'string' && payload.world.trim() ? payload.world.trim() : configuredWorldId();
    const worldArt = loadWorld(worldId).worldArt;
    const worldRooms = worldArt.rooms ?? {};
    const room = String(payload.room ?? '').trim() || Object.keys(worldRooms)[0] || 'tavern';
    if (!Object.hasOwn(worldRooms, room)) throw Error('房间不对');
    const frame = Object.hasOwn(FRAMES, payload.frame) ? String(payload.frame) : 'upper';
    const party = Object.hasOwn(PARTIES, payload.party) ? String(payload.party) : 'two';
    const castTry: string[] = Array.isArray(payload.cast) ? payload.cast.map((n: any) => String(n ?? '').trim()).filter(Boolean) : [];
    if (kind === 'group' && castTry.some((n: string) => !isPortraitSubject(n, trySeat))) throw Error('多人镜头里有不认识的人');
    const whoTry = kind === 'group' ? (castTry.length ? castTry.join('+') : String(payload.who ?? '').trim()) : payload.who;
    const mode = payload.mode === 'direct' ? 'direct' : 'build';
    const art = await readArtSettings();
    const visuals = await readVisuals(dir);
    const id = randomUUID();
    const job: any = { id, state: 'running', startedAt: Date.now(), kind, who: payload.who ?? '' };
    tryJob = job;
    enqueue(async () => {
      try {
        let prompt: string;
        if (mode === 'direct') {
          prompt = String(payload.prompt ?? '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
          if (!/[a-z]/i.test(prompt)) throw Error('直接出图得写一段英文提示词');
        } else {
          const custom = await toEnglishPhrase(payload.custom);
          prompt = tablePrompt({
            visuals, kind, who: whoTry, cast: castTry, mood: payload.mood, custom, room,
            artPrompt: payload.artPrompt ?? '', noOutfit: payload.noOutfit === true, blankBg: payload.blankBg === true, frame, party,
            style: art.style, lighting: art.lighting, seats: trySeat,
          }, worldArt);
        }
        const bytes = await drawImage({
          dir, art, signal, client: 'try', kind, who: whoTry,
          players: payload.randomSeed === true ? seedlessPlayers(tryPlayers(visuals, trySeat)) : tryPlayers(visuals, trySeat),
          width: SHOTS[kind as keyof typeof SHOTS].width,
          height: kind === 'portrait' ? FRAMES[frame as keyof typeof FRAMES].height : SHOTS[kind as keyof typeof SHOTS].height,
          prompt, negativeExtra: (ART_STYLES[art.style]?.negative ?? '')
            + (payload.blankBg === true ? ', worst quality, low quality, lowres, bad anatomy, bad hands, blurry, jpeg artifacts' : '')
            + (negativeFor(visuals, { kind, who: whoTry, cast: castTry, seats: trySeat }) ? ', ' + negativeFor(visuals, { kind, who: whoTry, cast: castTry, seats: trySeat }) : ''),
        });
        await saveImage(new URL('tmp/try-' + id + '.png', dir), bytes);
        job.state = 'done';
        job.url = base + 'art/try.png?id=' + id;
        job.ms = Date.now() - job.startedAt;
      } catch (error: any) {
        job.state = 'failed';
        job.error = String(error?.message ?? error).slice(0, 200);
        job.ms = Date.now() - job.startedAt;
      }
    });
    return { code: 202, ...tryState(), prompt: '' };
  });
  post('art/try/status', async () => tryState());
  // 试画结果刷新不丢：取 tmp 里最新一张 try-*.png
  post('art/try/latest', async () => {
    const tmpDir = new URL('tmp/', dir);
    let names: string[] = [];
    try { names = await readdir(tmpDir); } catch { return { url: '', at: 0 }; }
    let best = '';
    let bestAt = 0;
    for (const n of names) {
      if (!/^try-[0-9a-f-]{36}\.png$/.test(n)) continue;
      const info = await stat(new URL(n, tmpDir)).catch(() => null);
      if (info && info.mtimeMs > bestAt) { bestAt = info.mtimeMs; best = n; }
    }
    if (!best) return { url: '', at: 0 };
    return { url: base + 'art/try.png?id=' + best.slice(4, -4), at: bestAt };
  });
  post('art/try/info', async () => {
    const art = await readArtSettings();
    let stylePrompt = '';
    let lightingPrompt = '';
    try {
      const visuals = await readVisuals(dir);
      stylePrompt = buildVisualPrompt({
        visuals, kind: 'portrait', who: 'whale', mood: '', room: 'tavern', frame: 'upper',
        style: art.style, lighting: art.lighting,
      });
      lightingPrompt = buildVisualPrompt({
        visuals, kind: 'portrait', who: 'whale', mood: '', room: 'tavern', frame: 'upper',
        style: art.style, lighting: art.lighting === 'auto' ? 'candle' : art.lighting,
      });
    } catch { /* 提示词拼不出来就给空串，不挡页面 */ }
    return { settings: art, styles: ART_STYLES, lighting: ART_LIGHTING, stylePrompt, lightingPrompt,
      seats: await trySeats(), worlds: listWorlds(), worldId: configuredWorldId() };
  });
  ctx.web.page(base + 'art/try.png', async (req: any, res: any) => {
    try {
      const id = String(new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams.get('id') ?? '');
      if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('id 不对');
      const buf = await readFile(new URL('tmp/try-' + id + '.png', dir), { signal });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(buf);
    } catch {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('no art');
    }
  });

  // 设置页：开桌 · 形象 · 出图 · 试画，都在这一页。
  ctx.web.page(base + 'settings', async (_req: any, res: any) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    try {
      res.end(await readFile(new URL('./web/settings.html', import.meta.url)));
    } catch {
      res.statusCode = 404;
      res.end('missing settings.html');
    }
  }, { title: '双人跑团 · 设置', navigation: false });

  // 试画：单独一页。同一个 html，只给 body 多一个 only-try，把左边那半藏掉。
  ctx.web.page(base + 'try', async (_req: any, res: any) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    try {
      const html = await readFile(new URL('./web/settings.html', import.meta.url), 'utf8');
      res.end(String(html).replace('双人跑团 · 设置', '双人跑团 · 试画').replace('<body>', '<body class="only-try">'));
    } catch {
      res.statusCode = 404;
      res.end('missing settings.html');
    }
  }, { title: '双人跑团 · 试画', navigation: false });

  // 相册缩略图：按 rel 路径取图，只认 art/ 下的一层 png。
  ctx.web.page(base + 'art/raw.png', async (req: any, res: any) => {
    try {
      const query = new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams;
      const file = resolveArtRel(String(query.get('p') ?? ''));
      if (!file) throw Error('路径不对');
      const buf = await readFile(file, { signal });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'max-age=60');
      res.end(buf);
    } catch {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('no art');
    }
  });

  ctx.web.page(base + 'art.png', async (req: any, res: any) => {
    try {
      const query = new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams;
      const params = Object.fromEntries(query);
      const { file } = shotOf(params, await seatsFor(String(params.m ?? params.matchId ?? '').trim()));
      const buf = await readFile(file, { signal });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(buf);
    } catch {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('no art');
    }
  });
}
