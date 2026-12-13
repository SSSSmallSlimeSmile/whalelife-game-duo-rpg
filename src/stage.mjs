// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
import { randomUUID } from 'node:crypto';

const tables = new Map();
const ttl = 5 * 60 * 1000;
const priority = ['finish', 'ask', 'goto', 'free'];

function remove(key, slot, entry) {
  const slots = tables.get(key);
  if (!entry || slots?.get(slot) !== entry) return;
  clearTimeout(entry.timer);
  slots.delete(slot);
  if (!slots.size) tables.delete(key);
}

export function cancelStage({ artKey, slot, token }) {
  const entry = tables.get(artKey)?.get(slot);
  if (entry && entry.token === token) remove(artKey, slot, entry);
  return {};
}

export function stage({ artKey, slot, payload, action, seq, kind }) {
  if (typeof artKey !== 'string' || !artKey.trim() || artKey.length > 128) throw Error('缺少或无效的 artKey，请刷新棋盘');
  if (slot !== 'begin' && !priority.includes(slot)) throw Error('未知的暂存槽');
  if (typeof payload !== 'string') throw Error('暂存内容必须是文字');
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (slot === 'ask') {
    if (Array.from(payload).length > 300) throw Error('问题不能超过 300 字');
  } else if (bytes > (slot === 'begin' ? 8192 : 2048)) throw Error('暂存内容过长');
  if (slot === 'begin') {
    let draft;
    try { draft = JSON.parse(payload); } catch { throw Error('开桌参数格式不对'); }
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw Error('开桌参数格式不对');
  }
  if (slot === 'finish' && !['', 'plain', 'verdict'].includes(payload)) throw Error('收局方式不对');
  if (kind !== undefined && (slot !== 'free' || kind !== 'gm')) throw Error('未知的手记类型');
  if (action !== undefined && (typeof action !== 'string' || !action || action.length > 256 || action.includes('#'))) throw Error('动作编号不对');
  if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) throw Error('棋盘序号不对');
  if (!tables.has(artKey) && tables.size >= 1024) throw Error('暂存已满，请稍后再试');
  const slots = tables.get(artKey) ?? new Map();
  // 网页携带盘面序号。同一局两个页签不能把对方尚未提交的内容覆盖掉。
  for (const [name, entry] of slots) {
    if (Date.now() - entry.at >= ttl) remove(artKey, name, entry);
    else if (seq !== undefined && entry.seq !== undefined) {
      if (entry.seq >= seq) throw Error('已有一步等待提交，请刷新棋盘再试');
      remove(artKey, name, entry);
    }
  }
  remove(artKey, slot, slots.get(slot));
  const token = randomUUID();
  const entry = { payload, action, seq, kind, token, at: Date.now() };
  entry.timer = setTimeout(() => remove(artKey, slot, entry), ttl);
  entry.timer.unref();
  slots.set(slot, entry);
  tables.set(artKey, slots);
  return { token, bytes };
}

export function takeStage(state, action) {
  const key = state.artKey ?? 'legacy-' + state.seed;
  const slots = tables.get(key);
  if (!slots || state.players[state.current]?.role !== 'human') return;
  const names = state.phase === 'lobby' ? ['begin'] : action === 'free' ? priority : ['free'];
  for (const slot of names) {
    const entry = slots.get(slot);
    if (!entry) continue;
    if (Date.now() - entry.at >= ttl || (entry.seq !== undefined && entry.seq !== (state.seq ?? 0))) {
      remove(key, slot, entry);
      continue;
    }
    if (entry.action ? entry.action !== action : slot !== 'begin' && action !== 'free') continue;
    remove(key, slot, entry);
    return { slot, payload: entry.payload, kind: entry.kind };
  }
}

