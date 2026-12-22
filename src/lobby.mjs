// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
import { rooms, startingRoom } from './world.mjs';
import { listScenarios } from './scenarios.mjs';

export function lobbyCards(world) {
  return listScenarios(world).map(({ id, title, hook, genre, length }) => ({ id, title, genre: typeof genre === 'string' ? genre.trim() : '', length: typeof length === 'string' ? length : '',
    hook: hook.match(/^[^。！？\n]*[。！？]?/u)?.[0] || hook,
    custom: id.startsWith('custom_') }));
}

// 房间名只取本包地图中的键，覆盖标签不额外生成房间。
export function lobbyCatalog(pack) {
  const cards = lobbyCards(pack);
  const labels = pack.startRoomLabels ?? {};
  const rooms = Object.fromEntries(Object.entries(pack.rooms).map(([id, room]) =>
    [id, Object.hasOwn(labels, id) ? labels[id] ?? room.name : room.name]));
  const scenarios = Object.fromEntries(cards.map(card => [card.id, card.title]));
  return { worldId: pack.id, rooms, scenarios, cards };
}

export function lobbyView(state) {
  const finished = state.finished === true;
  return {
    phase: 'lobby', round: 1, current: 0, finished, rounds: null, rankings: [],
    message: finished ? '这一桌散了' : '挑选剧本',
    board: { phase: 'lobby', artKey: state.artKey, worldId: state.worldId, rooms: state.roomNames,
      scenarios: state.scenarios, settings: state.settings },
    players: state.players.map(({role, name}, seat) => ({role, name, seat})),
    actions: finished ? [] : [...state.scenarios.map(s => ({ id: 'begin-' + s.id, label: '开始《' + s.title + '》', payload: { type: 'json', label: '开桌参数', placeholder: '{"startRoom":"","tone":"","clock":{}}' } })),
      { id: 'lobby-refresh', label: '刷新剧本', payload: { type: 'json', label: '刷新参数', placeholder: '{"world":""}' } },
      { id: 'lobby-abandon', label: '放弃这一桌' }],
  };
}

export function tableOptions(settings, draft, sc, tones, phases, world = { rooms, startingRoom }) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw Error('开桌参数格式不对');
  const game = { scenario: sc.id };
  for (const key of ['carryLegacy','tableHint','vectorRecall']) {
    game[key] = draft[key] ?? settings[key];
    if (typeof game[key] !== 'boolean') throw Error(key + ' 必须是开关');
  }
  const room = draft.startRoom ?? (Object.hasOwn(world.rooms, settings.startRoom) ? settings.startRoom : 'followScenario');
  game.startRoom = room === 'followScenario' ? sc.startingRoom || world.startingRoom : room;
  if (typeof game.startRoom !== 'string' || !Object.hasOwn(world.rooms,game.startRoom)) throw Error('起始房间不存在');
  game.tone = draft.tone ?? settings.tone;
  if (typeof game.tone !== 'string' || (game.tone && !Object.hasOwn(tones,game.tone))) throw Error('基调不存在');
  const phase = draft.clock?.phase ?? settings.clock.phase;
  const weather = draft.clock?.weather ?? settings.clock.weather;
  if (!phases.includes(phase)) throw Error('开场时辰不存在');
  if (typeof weather !== 'string' || !/^\p{Script=Han}{1,6}$/u.test(weather)) throw Error('天气请填 1 到 6 个汉字');
  game.clock = { day: 1, phase, weather };
  return game;
}

