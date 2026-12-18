// 嗓子：谁来说话。voice.json 里列可选后端，三种都走同一个出口：
//   plugin  —— 本机某个插件注册了 /plugins/<id>/say，POST {text} 就出声（播放由它负责）
//   browser —— 不用插件，页面用浏览器自带的语音念
//   cloud   —— 云端 TTS。两种协议，看条目上的 proto：
//              gemini     Gemini 原生 generateContent，回来 24k 单声道 PCM，包成 WAV
//              openai-tts 宿主「模型服务」里 type=tts 的那类，POST {base}/tools/tts，回音频字节
// 云端不必手写：宿主 config 里每个启用的 tts 模型都会自动变成一条可选嗓子。
// 新插件只要注册 /plugins/<自己的 id>/say，扫一遍就自动出现在列表里，不用改这里。
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 本机插件的嗓子不写死在这里——扫到才算有。这张表只给扫到的插件配好读的名字。
const DEFAULT_LABELS = {
  'voice-gsv': { name: '本机 · GSV 嗓音', note: '本机那个嗓子，最快', order: 1 },
};

const DEFAULT_PROVIDERS = [
  { id: 'browser', name: '浏览器自带语音', kind: 'browser', note: '不走插件，用系统/浏览器的音色念', order: 2 },
  {
    id: 'gemini-tts', name: '云端 · Gemini TTS', kind: 'cloud', proto: 'gemini',
    provider: 'gemini-pay', model: 'gemini-2.5-flash-preview-tts', voice: 'Kore',
    note: '一句要二十秒上下，音色清亮；比本机慢很多',
  },
];

const VOICE_MIN_CHARS = 1;
const VOICE_MAX_CHARS = 500;

export async function readVoiceFile(file) {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const providers = Array.isArray(raw?.providers)
      ? raw.providers.filter(p => p && typeof p.id === 'string' && typeof p.name === 'string' && typeof p.kind === 'string')
      : [];
    if (!providers.length) throw Error('voice.json 里一个后端都没有');
    const labels = raw && typeof raw.labels === 'object' && raw.labels ? raw.labels : {};
    return { default: typeof raw?.default === 'string' ? raw.default : '', providers, labels };
  } catch {
    return { default: '', providers: DEFAULT_PROVIDERS, labels: DEFAULT_LABELS };
  }
}

// 扫本机插件：谁注册了 /plugins/<id>/say，就当成一条嗓子。
async function scanPlugins(root) {
  const found = [];
  let dirs = [];
  let scanRoot = '';
  try {
    scanRoot = (root instanceof URL ? fileURLToPath(root) : String(root)).replace(/[\\/]+$/, '') + '/';
    dirs = await readdir(root, { withFileTypes: true });
  } catch { return found; }
  let disabled = [];
  try {
    const list = JSON.parse(await readFile(scanRoot + '../config/plugins.json', 'utf8'))?.disabled;
    if (Array.isArray(list)) disabled = list.map(String);
  } catch { /* 没有 plugins.json 就当没有停用列表 */ }
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    if (disabled.includes(entry.name)) continue;
    let src = '';
    // root 可能是 file:// URL，也可能是普通路径；先归一成路径再拼。
    // 也别用 new URL(相对, root)：root 末尾没斜杠时会把最后一段当文件名，永远读不到。
    try { src = await readFile(scanRoot + entry.name + '/index.ts', 'utf8'); } catch { continue; }
    const hit = src.match(/ctx\.web\.api\(\s*["'`]\/plugins\/([a-z0-9_-]+)\/say["'`]/);
    if (hit) {
      const one = { id: hit[1], name: '本机插件 · ' + hit[1], kind: 'plugin', url: '/plugins/' + hit[1] + '/say' };
      // 有的嗓子带「语气」：音色库在它自己的 data/config.json 里（voices 数组，name + tone）。
      // 扫得到就顺带挂上语气列表；扫不到就算了——没这一维的嗓子照样能选。
      try {
        const vc = JSON.parse(await readFile(scanRoot + entry.name + '/data/config.json', 'utf8'));
        if (Array.isArray(vc?.voices)) {
          const tones = [];
          const seen = new Set();
          for (const v of vc.voices) {
            const nm = String(v?.name || '').trim();
            const tn = String(v?.tone || '').trim();
            if (!nm || !tn) continue;
            const key = nm + '@' + tn;
            if (seen.has(key)) continue;
            seen.add(key);
            tones.push(key);
          }
          // voice_name 可能带语气后缀（如 furina@auto）：toneBase 只取名字那一段，
          // 不然前端拼 base + '@auto' 会拼出 furina@auto@auto。
          const rawName = String(vc.voice_name || '').trim();
          const base = (rawName ? rawName.split('@')[0] : String(vc.voices[0]?.name || '')).trim();
          if (tones.length && base) { one.tones = tones; one.toneBase = base; }
        }
      } catch { /* 没有 data/config.json 或不是音色库：没有语气这一说 */ }
      found.push(one);
    }
  }
  return found;
}

async function readHostConfig(configFile) {
  try { return JSON.parse(await readFile(configFile, 'utf8')); } catch { return null; }
}

function resolveKey(value) {
  if (typeof value !== 'string') return '';
  const env = value.match(/^\$\{ENV:([A-Za-z0-9_]+)\}$/);
  if (env) return process.env[env[1]] || '';
  return value.trim();
}

function hostProvider(config, wanted) {
  const list = Array.isArray(config?.providers) ? config.providers : [];
  if (wanted) {
    const hit = list.find(p => p?.id === wanted);
    return hit && hit.enabled !== false ? hit : null;
  }
  return list.find(p => p?.enabled !== false) || null;
}

// 列表、缓存和请求统一使用能拼接 API 路径的地址。
function cloudRoot(host) {
  if (typeof host?.base_url !== 'string') return '';
  const raw = host.base_url.trim();
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.search || url.hash || url.username || url.password) return '';
    return url.href.replace(/\/+$/, '').replace(/\/openai$/i, '');
  } catch { return ''; }
}

// 宿主「模型服务」里 type=tts 的模型，一个一条嗓子。
// 名字、地址、key 全从 config 来，页面不用再手填；换一家、加一个模型都自动出现。
function hostTtsModels(config) {
  const list = Array.isArray(config?.models) ? config.models : [];
  const providers = new Map((Array.isArray(config?.providers) ? config.providers : []).map(p => [p?.id, p]));
  const out = [];
  for (const m of list) {
    if (!m?.id || !m.provider || m.type !== 'tts' || m.enabled === false) continue;
    const p = providers.get(m.provider);
    if (!cloudRoot(p) || p.enabled === false) continue;
    // protocol 不是 openai-compatible / gemini 的是本机插件（voice-gsv 这类），
    // 它们已经由 scanPlugins 扫到了；再当云端列一条、走 /tools/tts 只会失败。
    const protoRaw = String(p.protocol ?? 'openai-compatible');
    if (protoRaw !== 'openai-compatible' && !protoRaw.startsWith('gemini')) continue;
    // gemini 那家走原生 generateContent，其它一律当 OpenAI 风格的 /tools/tts。
    const proto = protoRaw.startsWith('gemini') ? 'gemini' : 'openai-tts';
    out.push({
      id: 'cloud:' + m.id,
      name: '云端 · ' + (m.name || m.model || m.id),
      kind: 'cloud',
      proto,
      provider: m.provider,
      model: m.model || m.name || m.id,
      note: (p.name || m.provider) + ' · ' + (m.model || ''),
      order: 4,
    });
  }
  return out;
}

async function selectVoices({ voiceFile, pluginsRoot, configFile }) {
  const cfg = await readVoiceFile(voiceFile);
  const scanned = await scanPlugins(pluginsRoot);
  const labels = { ...DEFAULT_LABELS, ...(cfg.labels || {}) };
  // 本机插件那条：存在与否一律以扫描为准；voice.json 里的同名条目只当名字/地址的覆盖层。
  // 扫不到就不出现——免得别的机器上列出一条点了 404 的嗓子。
  const cfgPlugins = new Map(
    (cfg.providers || []).filter(p => p && p.enabled !== false && p.kind === 'plugin').map(p => [p.id, p]),
  );
  const list = [];
  for (const p of scanned) {
    const c = cfgPlugins.get(p.id) || {};
    const lab = labels[p.id] || {};
    list.push({
      ...p,
      ...(typeof c.url === 'string' && c.url ? { url: c.url } : {}),
      name: c.name || lab.name || p.name,
      note: c.note || lab.note || '',
      order: c.order ?? lab.order ?? 500,
    });
    cfgPlugins.delete(p.id);
  }
  const overrides = new Map();
  for (const p of cfg.providers) {
    // cloud:<id> 只是宿主条目的展示和音色覆盖。宿主条目无效时不可单独出声。
    if (p.id.startsWith('cloud:')) {
      overrides.set(p.id, p);
      continue;
    }
    if (!p || p.enabled === false || p.kind === 'plugin') continue;
    list.push({ ...p, order: p.order ?? 100 });
  }
  list.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

  const config = configFile ? await readHostConfig(configFile) : null;

  // 宿主里那些 tts 模型：voice.json 里同 id 的条目可以覆盖名字/音色，但不决定存在与否。
  for (const p of hostTtsModels(config)) {
    const o = overrides.get(p.id);
    if (o?.enabled === false) continue;
    list.push(o ? { ...p, name: o.name || p.name, note: o.note || p.note, voice: o.voice, order: o.order ?? p.order } : p);
  }
  list.sort((a, b) => (a.order ?? 4) - (b.order ?? 4));

  const providers = list.map(p => {
    const out = { id: p.id, name: p.name, kind: p.kind, note: p.note || '', status: 'ready' };
    if (p.kind === 'cloud') {
      const host = hostProvider(config, p.provider);
      if (!cloudRoot(host)) { out.status = 'no-provider'; out.note = out.note || '找不到有效的云端供应商地址'; }
      else if (!resolveKey(host.api_key)) { out.status = 'no-key'; out.note = '这家供应商没有 key'; }
      else out.note = out.note || (host.name + ' · ' + (p.model || ''));
      out.model = p.model || '';
      out.proto = p.proto || 'gemini';
      // 念的时候还要靠这两个找供应商和音色，别在出口处丢掉。
      out.provider = p.provider || '';
      if (p.voice) out.voice = p.voice;
    }
    // 本机嗓子带语气的（比如 voice-gsv）：把可选语气挂出去，页面拿它填下拉。
    if (p.kind === 'plugin' && Array.isArray(p.tones) && p.tones.length) {
      out.tones = p.tones;
      out.toneBase = p.toneBase || '';
    }
    return out;
  });
  // 本机绑定按插件协议匹配，云端绑定按宿主模型 ID 匹配。
  const hostModels = Array.isArray(config?.models) ? config.models : [];
  const hostProviders = Array.isArray(config?.providers) ? config.providers : [];
  let boundId = '';
  const bound = config?.model_bindings?.tts;
  if (typeof bound === 'string' && bound) {
    const bm = hostModels.find(m => m?.id === bound && m?.type === 'tts' && m?.enabled !== false);
    if (bm) {
      const bp = hostProviders.find(p => p?.id === bm.provider);
      const bproto = String(bp?.protocol ?? 'openai-compatible');
      if (bp && bp.enabled !== false && bproto) {
        boundId = (bproto !== 'openai-compatible' && !bproto.startsWith('gemini'))
          ? bproto
          : 'cloud:' + bm.id;
      }
    }
  }
  // 顺序：voice.json 里显式写的 default > 宿主「使用配置」绑定 > 第一个可用
  const ready = providers.filter(p => p.status === 'ready');
  const def = ready.find(p => p.id === cfg.default) || ready.find(p => p.id === boundId) || ready[0];
  return { config, choices: { default: def?.id || '', providers } };
}

export async function voiceProviders(options) {
  // 含凭据的宿主快照只在本次后端调用中使用。
  return (await selectVoices(options)).choices;
}

function wrapWav(pcm, rate) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);   // PCM
  head.writeUInt16LE(1, 22);   // 单声道
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

async function pruneCache(cacheDir, keep = 40) {
  let names = [];
  try { names = (await readdir(cacheDir)).filter(n => n.endsWith('.wav')); } catch { return; }
  if (names.length <= keep) return;
  const rows = [];
  for (const n of names) {
    const info = await stat(new URL(n, cacheDir)).catch(() => null);
    rows.push({ n, at: info?.mtimeMs ?? 0 });
  }
  rows.sort((a, b) => b.at - a.at);
  for (const row of rows.slice(keep)) await unlink(new URL(row.n, cacheDir)).catch(() => {});
}

function cloudLink(conf, config) {
  const host = hostProvider(config, conf.provider);
  if (!host) throw Error('找不到云端供应商');
  const key = resolveKey(host.api_key);
  if (!key) throw Error('这家供应商没有 key');
  const root = cloudRoot(host);
  if (!root) throw Error('这家供应商没写地址');
  return { host, key, root };
}

// Gemini 原生：generateContent，回来 base64 的 24k PCM。
async function synthGemini({ conf, text, config, signal }) {
  const { key, root } = cloudLink(conf, config);
  const model = conf.model || 'gemini-2.5-flash-preview-tts';
  const url = root + '/models/' + encodeURIComponent(model) + ':generateContent';
  const body = {
    contents: [{ parts: [{ text: 'Read this aloud in the language it is written in: ' + text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: conf.voice || 'Kore' } } },
    },
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Error(data?.error?.message || ('云端返回 ' + res.status));
  const inline = data?.candidates?.[0]?.content?.parts?.find((part) => part?.inlineData)?.inlineData;
  if (!inline?.data) throw Error('云端没给音频');
  const pcm = Buffer.from(inline.data, 'base64');
  const rate = Number(String(inline.mimeType || '').match(/rate=(\d+)/)?.[1] || 24000);
  return { buf: wrapWav(pcm, rate), rate };
}

// OpenAI 风格 tts（宿主 tts 模型那类，比如 DeepSeek 的 /tools/tts）：直接回音频字节。
async function synthOpenaiTts({ conf, text, config, signal }) {
  const { key, root } = cloudLink(conf, config);
  const url = root + '/tools/tts';
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      voice_id: conf.voice || 'stella',
      format: 'wav',
      filter_markdown: true,
    }),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw Error('云端合成失败 ' + res.status + (detail ? '：' + detail.slice(0, 160) : ''));
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1000) throw Error('云端返回的音频太小，可能合成失败');
  return { buf, rate: 0 };
}

async function cloudSay({ conf, text, config, dir, base, signal }) {
  const proto = conf.proto || 'gemini';
  // 同一句重念不再问一遍云端：内容哈希当文件名，盘上有就直接给。
  const { host, root } = cloudLink(conf, config);
  const hash = createHash('sha1').update(JSON.stringify([
    host.id, root, conf.id, proto, conf.voice || '', conf.model || '', text,
  ])).digest('hex').slice(0, 16);
  const cacheDir = new URL('voice-cache/', dir);
  const cacheFile = new URL(hash + '.wav', cacheDir);
  const hit = await stat(cacheFile).catch(() => null);
  if (hit?.size) return { url: base + 'voice.wav?f=' + hash, bytes: hit.size, rate: 24000, ms: 0, cached: true };
  const started = Date.now();
  const out = proto === 'openai-tts'
    ? await synthOpenaiTts({ conf, text, config, signal })
    : await synthGemini({ conf, text, config, signal });
  await mkdir(cacheDir, { recursive: true });
  await writeFile(cacheFile, out.buf);
  await pruneCache(cacheDir);
  return { url: base + 'voice.wav?f=' + hash, bytes: out.buf.length, rate: out.rate || 0, ms: Date.now() - started };
}

async function pluginSay({ conf, text, hostPort, cookie, signal, voice }) {
  const path = conf.url || ('/plugins/' + conf.id + '/say');
  const url = 'http://127.0.0.1:' + hostPort + path;
  // voice：调用方点名「名字@语气」（或 名字@auto）；空就不传，嗓子按自己的配置念。
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ text, ...(voice ? { voice } : {}) }),
    signal,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.ok === false) throw Error(data?.error || ('这条嗓子没通（' + res.status + '）'));
  return { queued: data?.queued === true };
}

export async function voiceSay({ provider, text, voiceFile, pluginsRoot, configFile, dir, hostPort, base, cookie, signal, voice }) {
  const body = String(text ?? '').trim();
  if (body.length < VOICE_MIN_CHARS) throw Error('没有要念的文字');
  if (body.length > VOICE_MAX_CHARS) throw Error('一次最多念 ' + VOICE_MAX_CHARS + ' 字');
  if (provider !== undefined && (typeof provider !== 'string' || !provider.trim()))
    throw Error('所选嗓子不可用，请重新选择');
  const { config, choices } = await selectVoices({ voiceFile, pluginsRoot, configFile });
  const requested = provider?.trim();
  const pick = choices.providers.find(p => p.id === (requested ?? choices.default) && p.status === 'ready');
  if (!pick) throw Error(requested ? '所选嗓子不可用，请重新选择' : '没有可用的嗓子');
  const conf = { ...pick };
  if (pick.kind === 'browser') return { provider: pick.id, kind: 'browser' };
  const started = Date.now();
  if (pick.kind === 'cloud') {
    const out = await cloudSay({ conf, text: body, config, dir, base, signal });
    return { provider: pick.id, kind: 'audio', ...out };
  }
  const out = await pluginSay({ conf, text: body, hostPort, cookie, signal, voice: typeof voice === 'string' ? voice.trim() : '' });
  return { provider: pick.id, kind: 'plugin', ms: Date.now() - started, queued: out.queued };
}
