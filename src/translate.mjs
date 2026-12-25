// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
// 自定义动作/表情：CLIP 吃不了中文，先翻成英文短语再拼进提示词。
import { readFileSync } from 'node:fs';
import { gmSettings } from './gm.mjs';
import { resolveModel } from './host-models.mjs';
import { settingsPath } from './store.mjs';

const ART_SETTINGS = settingsPath('art-settings.json');
// 翻译长度上限跟着「画面」设置走，每次现读盘；读不到或值不合法就回落默认。
function limits() {
  try {
    const o = JSON.parse(readFileSync(ART_SETTINGS, 'utf8'));
    const src = Number.isInteger(o?.transSrcMax) && o.transSrcMax >= 40 && o.transSrcMax <= 500 ? o.transSrcMax : 200;
    const out = Number.isInteger(o?.transOutMax) && o.transOutMax >= 60 && o.transOutMax <= 600 ? o.transOutMax : 260;
    return { src, out };
  } catch { return { src: 200, out: 260 }; }
}

const SYSTEM = [
  '你是一台画面短语翻译器。把玩家写的中文换成英文。',
  '只输出一串逗号分隔的英文短语，写画面里看得见的东西：动作、姿态、衣物状态、表情、人物之间的距离、视角。',
  '不加解释、不加引号、不加句号、不写人名、不写画风和画师。',
  '原文里的物件、动作、朝向、距离一处都别丢，最多 32 个词。',
].join('\n');

const CACHE_MAX = 80;
const cache = new Map();

export function hasNonAscii(text) {
  return /[^\x20-\x7e]/.test(String(text ?? ''));
}

/** 中文（或中英混写）翻成英文短语；纯英文原样返回。翻不出来就报错，不静默出一张错图。 */
export async function toEnglishPhrase(text) {
  const lim = limits();
  const raw = String(text ?? '').trim().slice(0, lim.src);
  if (!raw) return '';
  if (!hasNonAscii(raw)) return raw;
  const cacheKey = lim.src + ':' + lim.out + ':' + raw;
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const s = gmSettings();
  const p = resolveModel(s.artModel || s.model);
  // 推理型模型偶尔把额度吃进 reasoning_content，正文空串——重试一次，并给够额度。
  let emptyTries = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    let data;
    try {
      const response = await fetch(p.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + p.key,
          'User-Agent': 'duo-rpg/0.2',
        },
        body: JSON.stringify({
          model: p.model,
          messages: [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: raw },
          ],
          temperature: 0.2,
          // 推理型模型会把额度先吃进 reasoning_content，正文只剩空串——给够。
          max_tokens: 3000,
        }),
        signal: ctl.signal,
      });
      if (!response.ok) throw Error(`自定义短语翻译接口 ${response.status}`);
      data = await response.json();
    } finally {
      clearTimeout(timer);
    }
    const content = String(data?.choices?.[0]?.message?.content ?? '');
    if (!content.trim()) {
      emptyTries++;
      console.warn('[duo-rpg] 翻译返回空正文（尝试 ' + attempt + '/2），稍后重试');
      continue;
    }
    let out = content
      .replace(/^[\"'\u201c\u201d]+|[\"'\u201c\u201d]+$/g, '')
      .replace(/[^\x20-\x7e]/g, ' ')
      .replace(/[\[\]{}():|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // 按逗号收口，别把最后一个词切成半截（facing viewe）。
    const clipped = out.length > lim.out ? out.slice(0, out.lastIndexOf(',', lim.out) > 40 ? out.lastIndexOf(',', lim.out) : lim.out) : out;
    out = clipped.trim();
    if (!/[a-z]/i.test(out)) {
      console.warn('[duo-rpg] 翻译结果无英文（尝试 ' + attempt + '/2）');
      continue;
    }
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(cacheKey, out);
    return out;
  }
  if (emptyTries === 2) throw Error('翻译模型这次没回英文（额度被推理占了），等两秒再点一次');
  throw Error('自定义短语没翻成英文，换个说法再点一次');
}
