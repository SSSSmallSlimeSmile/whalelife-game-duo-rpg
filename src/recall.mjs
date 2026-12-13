// 记忆检索：本地 ollama 的 bge-m3 把记忆和这一步的动作都变成向量，按相似度召回。
// 拿不到模型、超时、返回值不对，一律当作「没有召回」，退回关键词那套，绝不拖垮结算。
const OLLAMA = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const MODEL = process.env.OLLAMA_EMBED_MODEL || 'bge-m3';
const DIMS = 256;
const TIMEOUT = 6000; // 冷启动要加载 1.1GB 的模型，实测 2–4 秒；热了只要几十毫秒。

async function callEmbed(input) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(`${OLLAMA}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, input, dimensions: DIMS }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const list = data?.embeddings;
    if (!Array.isArray(list) || !list.length) return null;
    return list.map(v => (Array.isArray(v) ? v : null));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 归一化后按 int8 量化再 base64：一条 256 维只占 344 个字符左右，存档不至于被向量撑胖。
export function pack(vec) {
  if (!Array.isArray(vec) || !vec.length) return '';
  const out = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    const n = Number(vec[i]);
    out[i] = Math.max(-127, Math.min(127, Math.round((Number.isFinite(n) ? n : 0) * 127)));
  }
  return Buffer.from(out.buffer).toString('base64');
}

export function unpack(str) {
  if (typeof str !== 'string' || !str) return null;
  try {
    const buf = Buffer.from(str, 'base64');
    if (buf.length < 8) return null;
    return new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    return null;
  }
}

function dot(a, b) {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += a[i] * b[i];
  return sum;
}

// 给还没有向量的记忆补上。一次请求把缺的都发过去，省得一条一发。
export async function indexMemories(memories) {
  const missing = (memories ?? []).filter(m => m && !m.v && typeof m.text === 'string' && m.text.trim());
  if (!missing.length) return 0;
  const vectors = await callEmbed(missing.map(m => `${m.kind}：${m.text}`));
  if (!vectors) return 0;
  let filled = 0;
  missing.forEach((m, i) => {
    const vec = vectors[i];
    if (!Array.isArray(vec)) return;
    m.v = pack(vec);
    filled += 1;
  });
  return filled;
}

// 按这一步的动作召回几条旧事。query 为空或模型不在，返回空数组。
export async function recall(memories, query, limit = 3) {
  const text = String(query ?? '').trim();
  if (!text || !Array.isArray(memories) || !memories.length) return [];
  const vectors = await callEmbed([text]);
  const queryVec = vectors?.[0];
  if (!Array.isArray(queryVec)) return [];
  const q = new Int8Array(queryVec.length);
  for (let i = 0; i < queryVec.length; i += 1) {
    const n = Number(queryVec[i]);
    q[i] = Math.max(-127, Math.min(127, Math.round((Number.isFinite(n) ? n : 0) * 127)));
  }
  const scored = [];
  for (const item of memories) {
    const vec = unpack(item?.v);
    if (!vec) continue;
    scored.push({ item, score: dot(q, vec) });
  }
  if (!scored.length) return [];
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(entry => ({ ...entry.item, score: entry.score }));
}

export async function available() {
  return (await callEmbed(['ping'])) !== null;
}
