// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
// 自定义动作/表情：CLIP 吃不了中文，先翻成英文短语再拼进提示词。
import { gmSettings } from './gm.mjs';
import { resolveModel } from './host-models.mjs';

const SYSTEM = [
  '你是一台画面短语翻译器。把玩家写的中文换成英文。',
  '只输出一串逗号分隔的英文短语，写画面里看得见的东西：动作、姿态、衣物状态、表情、人物之间的距离、视角。',
  '不加解释、不加引号、不加句号、不写人名、不写画风和画师。',
  '8 到 24 个词。',
].join('\n');

const CACHE_MAX = 80;
const cache = new Map();

export function hasNonAscii(text) {
  return /[^\x20-\x7e]/.test(String(text ?? ''));
}

/** 中文（或中英混写）翻成英文短语；纯英文原样返回。翻不出来就报错，不静默出一张错图。 */
export async function toEnglishPhrase(text) {
  const raw = String(text ?? '').trim().slice(0, 90);
  if (!raw) return '';
  if (!hasNonAscii(raw)) return raw;
  if (cache.has(raw)) return cache.get(raw);

  const s = gmSettings();
  const p = resolveModel(s.artModel || s.model);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  let data;
  try {
    const response = await fetch(p.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + p.key,
        'User-Agent': 'WhaleLifeWillowdale/0.1',
      },
      body: JSON.stringify({
        model: p.model,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: raw },
        ],
        temperature: 0.2,
        // 推理型模型会把额度先吃进 reasoning_content，正文只剩空串——给够。
        max_tokens: 1500,
      }),
      signal: ctl.signal,
    });
    if (!response.ok) throw Error(`自定义短语翻译接口 ${response.status}`);
    data = await response.json();
  } finally {
    clearTimeout(timer);
  }
  let out = String(data?.choices?.[0]?.message?.content ?? '')
    .replace(/^["'\u201c\u201d]+|["'\u201c\u201d]+$/g, '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/[\[\]{}():|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 按逗号收口，别把最后一个词切成半截（facing viewe）。
  const clipped = out.length > 120 ? out.slice(0, out.lastIndexOf(',', 120) > 40 ? out.lastIndexOf(',', 120) : 120) : out;
  out = clipped.trim();
  if (!/[a-z]/i.test(out)) throw Error('自定义短语没翻成英文，换个说法再点一次');
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(raw, out);
  return out;
}
