// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hostModels, resolveModel } from './host-models.mjs';

const COMFY = 'http://127.0.0.1:8188';
const GEMINI = 'gemini-3.1-flash-image';
export const IP_WORKFLOW = 'kan-ipadapter-sdxl.json';

// 仅额外识别施工单指定的只读模板，其他文件仍限本插件根目录。
export function workflowFile(dir, name) {
  if (name === IP_WORKFLOW) return new URL('../../../comfy/workflows/' + name, dir);
  if (!/^[A-Za-z0-9._-]{3,64}\.json$/.test(name)) throw Error('工作流文件名不对');
  return new URL('./' + name, dir);
}

export function geminiProviders() {
  const providers = new Map();
  for (const model of hostModels()) {
    if (!/^gemini(?:$|[-_.])/i.test(model.provider) || providers.has(model.provider)) continue;
    providers.set(model.provider, { id: model.provider, name: model.providerName, modelId: model.id });
  }
  return [...providers.values()];
}

async function reference(dir, players, kind, who, signal) {
  const cast = String(who ?? '').split('+').map(part => part.trim()).filter(Boolean);
  const names = (kind === 'group' || kind === 'duo')
    ? (cast.length ? cast : Object.keys(players).filter(n => players[n]?.portrait))
    : kind === 'portrait' ? [who] : [];
  let slot = 0;
  for (const name of names) {
    const file = players[name]?.portrait;
    if (!file) continue;
    const data = await readFile(new URL('portraits/' + file, dir), { signal }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!data?.length) continue;
    const ext = file.split('.').pop();
    const mime = 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
    // 文件名只求无害：ASCII 名字照用，中文名落到 p1/p2，不把玩家名写进磁盘。
    const slug = /^[a-z0-9_-]{1,24}$/i.test(name) ? name.toLowerCase() : 'p' + (slot + 1);
    const hash = createHash('sha256').update(data).digest('hex').slice(0, 16);
    return { name, data, mime, side: slot === 0 ? 'left' : 'right', filename: 'wd-' + slug + '-' + hash + '.' + ext };
  }
}

const isPng = bytes => bytes.length >= 24 && bytes.toString('hex', 0, 8) === '89504e470d0a1a0a';

// Gemini 也可能返回 JPEG。只在需要时通过管道转成图库约定的 PNG。
async function asPng(bytes, signal) {
  if (isPng(bytes)) return bytes;
  const jpeg = bytes.toString('hex', 0, 3) === 'ffd8ff';
  const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!jpeg && !webp) throw Error('Gemini 返回了无法识别的图片');
  return new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', ['-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
      '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
    { encoding: 'buffer', windowsHide: true, signal, timeout: 30000, maxBuffer: 64 * 1024 * 1024 },
    (error, data) => {
      if (error || !isPng(data)) reject(Error('云端图片转 PNG 失败，请检查本机 FFmpeg'));
      else resolve(data);
    });
    child.stdin.on('error', () => {}); // 转码失败由上面的回调统一报告。
    child.stdin.end(bytes);
  });
}

async function cloud({ art, kind, prompt, referencePrompt, signal }, ref, request) {
  const providers = geminiProviders();
  const provider = (art.provider && providers.find(p => p.id === art.provider)) || providers[0];
  if (!provider) throw Error('宿主没有可用的 Gemini 连接，请检查模型服务');
  const connection = resolveModel(provider.modelId);
  if (connection.id !== provider.modelId || !connection.key) throw Error('请检查宿主 Gemini 连接和密钥');
  const endpoint = new URL(connection.url);
  endpoint.pathname = endpoint.pathname.replace(/\/chat\/completions$/, '')
    .replace(/\/openai$/, '').replace(/\/v1(?:beta)?$/, '') + '/v1beta/models/' + GEMINI + ':generateContent';
  const side = (kind === 'group' || kind === 'duo') && ref?.side ? ' on the ' + ref.side : '';
  const description = ref && kind === 'portrait' ? referencePrompt ?? prompt : prompt;
  const parts = [{ text: description + (ref ? '. Match the reference face, hair and eyes for the character' + side + '.' : '') }];
  if (ref) parts.push({ inline_data: { mime_type: ref.mime, data: ref.data.toString('base64') } });
  const aspectRatio = kind === 'portrait' ? '2:3' : kind === 'closeup' ? '1:1' : '3:2';
  // 不回显连接、请求头、异常正文或供应商响应。
  let response;
  try {
    response = await request(endpoint.href, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(240000)]),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': connection.key },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: {
        responseModalities: ['IMAGE'], imageConfig: { aspectRatio },
      } }),
    });
  } catch {
    throw Error('Gemini 连接失败或超时');
  }
  if (!response.ok) throw Error('Gemini 出图失败 HTTP ' + response.status);
  const result = await response.json().catch(() => null);
  const data = result?.candidates?.[0]?.content?.parts?.find(part => part?.inlineData?.data)?.inlineData.data;
  if (!data) throw Error('Gemini 没有返回图片');
  return asPng(Buffer.from(data, 'base64'), signal);
}

async function inputImage(dir, ref, json, signal, templateName) {
  const config = new URL('../../../comfy/data/config.json', dir);
  try {
    const { comfy_root: root } = JSON.parse(await readFile(config, 'utf8'));
    if (root && isAbsolute(root)) {
      for (const input of [join(root, 'ComfyUI', 'input'), join(root, 'input')]) {
        const target = join(input, ref.filename);
        // 只核对随指定工作流使用的原参考图。换图后不能再沿用旧发色、眼睛。
        if (templateName === 'kan_ref_v3.png') {
          const original = await readFile(join(input, templateName)).catch(() => null);
          ref.matchesTemplate = original?.equals(ref.data);
        }
        try {
          await writeFile(target, ref.data, { flag: 'wx', signal });
          return ref.filename;
        } catch (error) {
          if (error.code === 'EEXIST' && (await readFile(target)).equals(ref.data)) return ref.filename;
          if (error.code !== 'ENOENT') break;
        }
      }
    }
  } catch { /* 便携目录不可用时交给本机上传接口 */ }
  signal.throwIfAborted();
  const form = new FormData();
  form.append('image', new Blob([ref.data], { type: ref.mime }), ref.filename);
  form.append('overwrite', 'false');
  const uploaded = await json('/upload/image', { method: 'POST', body: form }, 30000);
  if (!uploaded?.name) throw Error('ComfyUI 未接收参考图');
  return [uploaded.subfolder, uploaded.name].filter(Boolean).join('/');
}

// 只锁脸：IPAdapter 的 PLUS 预设会把整张参考图（衣服、构图、背景）一起编码，
// 所以先把参考图裁成一张脸再喂进去，衣服和场景完全交给提示词。
async function cropToFace(ref, box, signal) {
  const b = { x: 0.41, y: 0.005, w: 0.29, h: 0.20, ...(box || {}) };
  const vf = 'crop=iw*' + b.w + ':ih*' + b.h + ':iw*' + b.x + ':ih*' + b.y;
  const png = await new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', ['-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
      '-vf', vf, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'],
    { encoding: 'buffer', windowsHide: true, signal, timeout: 30000, maxBuffer: 32 * 1024 * 1024 },
    (error, data) => {
      if (error || !isPng(data)) reject(error || Error('裁脸失败，请检查本机 FFmpeg'));
      else resolve(data);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(ref.data);
  });
  ref.data = png;
  ref.mime = 'image/png';
  ref.filename = ref.filename.replace(/\.[^.]+$/, '') + '-face.png';
  ref.cropped = true;
}

// 没有形象图时越过适配器和加载器，避免把模板自带的人像画进其他镜头。
function bypassReference(wf, adapters) {
  for (const node of Object.values(wf)) {
    for (const [key, link] of Object.entries(node.inputs ?? {})) {
      if (!Array.isArray(link) || !adapters.includes(wf[link[0]])) continue;
      const model = wf[link[0]].inputs.model;
      const loader = wf[model[0]];
      node.inputs[key] = loader.class_type === 'IPAdapterUnifiedLoader' ? loader.inputs.model : model;
    }
  }
  for (const [id, node] of Object.entries(wf)) {
    if (adapters.includes(node)) delete wf[id];
  }
  for (const [id, node] of Object.entries(wf)) {
    if (!['LoadImage', 'IPAdapterUnifiedLoader'].includes(node.class_type)) continue;
    const used = Object.values(wf).some(n => Object.values(n.inputs ?? {}).some(v => Array.isArray(v) && String(v[0]) === id));
    if (!used) delete wf[id];
  }
}

export async function drawImage(options, request = fetch) {
  const { dir, art, kind, who, players = {}, width, height, signal, client, frame, negativeExtra = '', seedShift = 0 } = options;
  let { prompt } = options;
  signal.throwIfAborted();
  if (art.backend === 'cloud') return cloud(options, await reference(dir, players, kind, who, signal), request);

  async function json(path, init, ms = 10000) {
    const res = await request(COMFY + path, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) });
    if (!res.ok) throw Error('ComfyUI ' + path + ' ' + res.status);
    return res.json();
  }

  const wf = JSON.parse(await readFile(workflowFile(dir, art.workflow), 'utf8'));
  const adapters = Object.values(wf).filter(n => n.class_type === 'IPAdapterAdvanced'
    && wf[n.inputs.image?.[0]]?.class_type === 'LoadImage');
  if (adapters.length) {
    const ref = await reference(dir, players, kind, who, signal);
    if (ref) {
      if (kind === 'portrait') prompt = options.referencePrompt ?? prompt;
      if (art.workflow === IP_WORKFLOW) await cropToFace(ref, players[ref.name]?.faceBox, signal);
      const template = art.workflow === IP_WORKFLOW ? wf[adapters[0].inputs.image[0]].inputs.image : '';
      const filename = await inputImage(dir, ref, json, signal, template);
      if (kind === 'portrait' && ref.matchesTemplate) {
        const sampler = Object.values(wf).find(node => node.class_type === 'KSampler');
        const tags = wf[sampler.inputs.positive[0]].inputs.text.split(',')
          .filter(tag => /\b(?:hair|eyes|bob|bangs)\b/i.test(tag));
        if (tags.length) prompt = tags.join(',') + ', ' + prompt;
      }
      for (const node of adapters) {
        wf[node.inputs.image[0]].inputs.image = filename;
        // 七分身/全身画幅拉长，裁脸后的参考残影会在边缘显出来；此时把适配收紧到只定脸型，
        // 身份靠 prompt 里的 look 兜底（实测黑短发+红眼能撑住）。
        // 只有真的拉长了画幅（七分身/全身）才收紧适配；「其它」画幅跟半身一样，别跟着紧。
        const tall = kind === 'portrait' && (frame === 'cowboy' || frame === 'full');
        node.inputs.weight = (kind === 'group' || kind === 'duo') ? 0.55 : tall ? 0.5 : 0.75;
        if (kind === 'portrait' && art.workflow === IP_WORKFLOW) node.inputs.end_at = tall ? 0.3 : 0.4;
      }
    } else bypassReference(wf, adapters);
  }
  let seed = Math.floor(Math.random() * 2147483000);
  if (kind === 'portrait') seed = players[who]?.seed ?? seed;
  if (kind === 'group' || kind === 'duo') {
    // 谁入画就按谁的种子合，换人换脸；缺一个就退回随机。
    const cast = String(who ?? '').split('+').map(part => part.trim()).filter(Boolean);
    const seeds = (cast.length ? cast : Object.keys(players)).map(name => players[name]?.seed).filter(Boolean);
    if (seeds.length) seed = seeds.reduce((acc, value) => (acc * 31 + value) % 2147483000, 7);
  }
  // 重画时给固定种子挪一格：同一句话同一个种子会被 ComfyUI 当成同一个任务、原样返回旧图。
  if (seedShift) seed = (seed + seedShift) % 2147483000;
  for (const node of Object.values(wf)) {
    if (node.class_type !== 'KSampler') continue;
    const inputs = node.inputs;
    inputs.seed = seed;
    if (art.steps) inputs.steps = art.steps;
    if (art.cfg) inputs.cfg = art.cfg;
    wf[inputs.positive[0]].inputs.text = prompt;
    // 只要有人的镜头，工作流自带的那条 1boy/male 负向就得摘掉，否则画面上的人被压没。
    if (kind !== 'closeup') {
      const negative = wf[inputs.negative[0]].inputs;
      negative.text = negative.text.replace(/\b(?:1boy|male)\b,?\s*/g, '');
    }
    if (kind === 'closeup') wf[inputs.negative[0]].inputs.text += ', (human face:1.5), eyes, portrait, people, person';
    // 单人像：动作描述里带「转身回看」这种句子时，模型容易画成一背一正两个人；负向按住多人和多视角。
    if (kind === 'portrait') wf[inputs.negative[0]].inputs.text += ', multiple people, multiple figures, extra person, duplicate person, two people, 2girls, 2boys, multiple views, split image, character sheet, turnaround, reference sheet, side by side';

    // 多人要一张同框的戏，不是两张竖图拼起来。模型很容易画成分屏，负向里按住。
    if ((kind === 'group' || kind === 'duo')) wf[inputs.negative[0]].inputs.text += ', split screen, two panels, diptych, side by side, divided image, comic panel, border, frame line, collage, two separate pictures, posing for the camera, photo pose, extra people, third person, extra character, crowd, background figures, duplicate person';
    // 全身 / 七分身：模型爱把画面推近成半身特写（人头大、身子被裁）；负向按住特写词，跟正向加权的构图词一起使劲。
    if (kind === 'portrait' && (frame === 'full' || frame === 'cowboy')) {
      wf[inputs.negative[0]].inputs.text += ', cropped, close-up, headshot, out of frame, cut off, upper body';
    }
    // 画风的负向词单独走一项：换档时正负一起换，免得古早味和写实词互相打架。
    if (negativeExtra) wf[inputs.negative[0]].inputs.text += ', ' + negativeExtra;
    Object.assign(wf[inputs.latent_image[0]].inputs, { width, height });
  }
  signal.throwIfAborted();
  const queued = await json('/prompt', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: wf, client_id: 'duo-rpg-' + client }),
  }, 15000);
  const pid = queued?.prompt_id;
  if (!pid) throw Error('ComfyUI 没给任务号');
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    await delay(2000, undefined, { signal });
    const hist = await json('/history/' + encodeURIComponent(pid)).catch(() => null);
    const entry = hist?.[pid];
    if (entry?.status?.status_str === 'error') throw Error('ComfyUI 那边报错了，去看它自己的输出。');
    for (const node of Object.values(entry?.outputs ?? {})) {
      const image = node?.images?.[0];
      if (!image?.filename) continue;
      const q = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder ?? '', type: image.type ?? 'output' });
      const res = await request(COMFY + '/view?' + q, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
      if (!res.ok) throw Error('取图失败 ' + res.status);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (!isPng(bytes)) throw Error('取回的图片不是 PNG');
      return bytes;
    }
  }
  throw Error('等了四分钟还没出图，ComfyUI 大概卡住了。');
}
