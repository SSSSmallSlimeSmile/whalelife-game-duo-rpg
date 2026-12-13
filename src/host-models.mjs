// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
//
// 模型清单只从宿主「模型服务」读：config/config.json 的 providers + models。
// 不再问 MiraRouter 要 /models 列表，也不自带供应商——页面上能选的，
// 就是宿主设置页里那几个聊天模型。
import { accessSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.WHALELIFE_CONFIG,
  process.env.WHALELIFE_HOME ? join(process.env.WHALELIFE_HOME, 'config', 'config.json') : '',
  join(process.cwd(), 'config', 'config.json'),
  'K:\\WhaleLife\\whalelife\\config\\config.json',
].filter(Boolean);

let configCache = null;
let configAt = 0;

function readConfig() {
  const now = Date.now();
  if (configCache && now - configAt < 3000) return configCache;
  for (const path of CANDIDATES) {
    try {
      accessSync(path);
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      configCache = raw;
      configAt = now;
      return raw;
    } catch {
      // 换下一个候选
    }
  }
  throw Error('读不到宿主的 config/config.json，模型清单没法列');
}

// 宿主的 api_key 允许写 ${ENV:名字}，这里照它的规矩解一下。
function apiKeyOf(value) {
  const text = String(value ?? '').trim();
  const hit = /^\$\{ENV:([A-Za-z0-9_]+)\}$/.exec(text);
  if (!hit) return text;
  const resolved = process.env[hit[1]];
  if (!resolved) throw Error(`供应商的 key 指向环境变量 ${hit[1]}，这个变量现在没值`);
  return resolved;
}

// 只列能在对话里用的：type=chat 且 enabled。
export function hostModels() {
  const config = readConfig();
  const providers = new Map((config.providers ?? []).map(p => [p.id, p]));
  const list = [];
  for (const m of config.models ?? []) {
    if (m?.type !== 'chat' || !m?.enabled) continue;
    const p = providers.get(m.provider);
    if (!p?.base_url) continue;
    list.push({
      id: m.id,
      name: m.name || m.model || m.id,
      model: m.model || m.name || m.id,
      provider: m.provider,
      providerName: p.name || m.provider,
      contextWindow: m.context_window ?? null,
    });
  }
  return list;
}

export function defaultHostModelId() {
  try {
    const config = readConfig();
    const bound = config.model_bindings?.chat;
    const list = hostModels();
    if (bound && list.some(m => m.id === bound)) return bound;
    return list[0]?.id ?? '';
  } catch {
    return '';
  }
}

// 页面存的是宿主模型 id。旧存档里可能存的是模型名，两种都认。
export function resolveModel(idOrName) {
  const wanted = String(idOrName ?? '').trim();
  const list = hostModels();
  const hit = (wanted && list.find(m => m.id === wanted))
    || (wanted && list.find(m => m.model === wanted))
    || (wanted && list.find(m => m.name === wanted))
    || list.find(m => m.id === defaultHostModelId())
    || list[0];
  if (!hit) throw Error('宿主的模型服务里没有可用的聊天模型');
  const config = readConfig();
  const p = (config.providers ?? []).find(x => x.id === hit.provider);
  if (!p?.base_url) throw Error(`模型 ${hit.name} 的供应商 ${hit.provider} 找不到地址`);
  return {
    id: hit.id,
    label: hit.name,
    model: hit.model,
    url: String(p.base_url).replace(/\/+$/, '') + '/chat/completions',
    key: apiKeyOf(p.api_key),
  };
}
