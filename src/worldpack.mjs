// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
//
// 世界包的导入导出。
//
// zip 只当搬运：进的是包，落的是目录，之后一切仍按目录读。
// 导入先读中央目录判死（路径穿越、可执行文件、解压炸弹），再落盘，
// 落盘后必须过一遍 loadWorld —— 包里的 json 能解析不等于能开局。
import { readdir, readFile, writeFile, mkdir, rm, rename, stat } from 'node:fs/promises';
import { readZip, checkZipSafety, writeZip, ZIP_LIMITS } from './zip.mjs';
import { loadWorld, worldDirectory } from './worlds.mjs';

const root = new URL('../worlds/', import.meta.url);
const dataRoot = new URL('../data/', import.meta.url);

// 世界包本体 = 这个世界的 json 与底图。
// 不含 custom/（玩家自己贴进来的案子不属于这个世界）、不含存档、不含画过的图。
const SKIP_DIRS = new Set(['custom', 'tmp', 'backups', 'node_modules']);
const KEEP_FILE = /\.(json|md|png|jpg|jpeg|webp)$/i;

async function walk(dirUrl, prefix = '', out = []) {
  let entries;
  try {
    entries = await readdir(dirUrl, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const name = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(new URL(entry.name + '/', dirUrl), name, out);
      continue;
    }
    if (!entry.isFile() || !KEEP_FILE.test(entry.name)) continue;
    out.push({ name, data: await readFile(new URL(entry.name, dirUrl)) });
  }
  return out;
}

// 导出：只导世界包本体。给别人的是一个世界，不是我玩过什么。
// 导出时给 world.json 补一份"推荐生图设置"——这台机器上实际在跑的那套。
// 只写进 zip 里那份副本，不碰磁盘；作者自己写过 art 的，以作者的为准。
// 不带工作流文件名：那是"我这台机器的哪个文件"，换台机器就对不上。
async function localArtRecommendation() {
  try {
    const settings = JSON.parse(await readFile(new URL('../art-settings.json', import.meta.url), 'utf8'));
    const out = {};
    if (typeof settings.style === 'string') out.style = settings.style;
    if (typeof settings.lighting === 'string') out.lighting = settings.lighting;
    if (Number.isInteger(settings.steps)) out.steps = settings.steps;
    if (typeof settings.cfg === 'number') out.cfg = settings.cfg;
    const name = typeof settings.workflow === 'string' ? settings.workflow : '';
    if (/^[A-Za-z0-9._-]{3,64}\.json$/.test(name)) {
      try {
        const wf = JSON.parse(await readFile(new URL('../' + name, import.meta.url), 'utf8'));
        const loras = [];
        for (const node of Object.values(wf ?? {})) {
          if (!node || typeof node !== 'object') continue;
          if (node.class_type === 'UNETLoader' && !out.modelHint) out.modelHint = String(node.inputs?.unet_name ?? '');
          if (node.class_type === 'CheckpointLoaderSimple' && !out.modelHint) out.modelHint = String(node.inputs?.ckpt_name ?? '');
          if ((node.class_type === 'LoraLoaderModelOnly' || node.class_type === 'LoraLoader') && node.inputs?.lora_name) {
            const lora = String(node.inputs.lora_name).split(/[\\/]/).pop().replace(/\.safetensors$/i, '');
            const strength = Number(node.inputs.strength_model ?? node.inputs.strength_clip);
            loras.push(Number.isFinite(strength) && strength !== 1 ? lora + ' ×' + strength : lora);
          }
          if (node.class_type === 'KSampler') {
            if (out.steps == null && node.inputs?.steps != null) out.steps = node.inputs.steps;
            if (out.cfg == null && node.inputs?.cfg != null) out.cfg = node.inputs.cfg;
            if (!out.sampler && node.inputs?.sampler_name) out.sampler = String(node.inputs.sampler_name);
            if (!out.scheduler && node.inputs?.scheduler) out.scheduler = String(node.inputs.scheduler);
          }
        }
        if (loras.length) out.loras = loras;
      } catch { /* 工作流读不到就只给画风/光影 */ }
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

export async function exportWorld(id) {
  const dir = worldDirectory(id);
  const files = await walk(dir);
  const manifest = files.find(file => file.name === 'world.json');
  if (!manifest) throw Error('这个世界没有 world.json，不是一个世界包');
  let artPatched = false;
  try {
    const meta = JSON.parse(manifest.data.toString('utf8'));
    if (!meta.art || typeof meta.art !== 'object' || Array.isArray(meta.art)) {
      const art = await localArtRecommendation();
      if (art) {
        meta.art = art;
        manifest.data = Buffer.from(JSON.stringify(meta, null, 2) + '\n', 'utf8');
        artPatched = true;
      }
    }
  } catch { /* world.json 坏了就原样导出，导入那边会拒 */ }
  const zip = writeZip(files);
  return { zip, files: files.length, bytes: zip.length, artPatched };
}

// 导入前先把包里的 world.json 找出来（允许整包外面多套一层文件夹，很多人压缩时顺手就套了）。
function locateManifest(entries) {
  const files = entries.filter(entry => !entry.isDir);
  const atRoot = files.find(file => file.name === 'world.json');
  if (atRoot) return { prefix: '', files, meta: JSON.parse(atRoot.data.toString('utf8')) };

  const tops = new Set(files.map(file => file.name.split('/')[0]));
  if (tops.size === 1) {
    const top = [...tops][0];
    const inner = files.find(file => file.name === top + '/world.json');
    if (inner) {
      return {
        prefix: top + '/',
        files: files.filter(file => file.name.startsWith(top + '/')),
        meta: JSON.parse(inner.data.toString('utf8')),
      };
    }
  }
  throw Error('压缩包里找不到 world.json（要放在根目录，或者外面只套一层文件夹）');
}

export const WORLD_ID_OK = /^[a-z][a-z0-9_]{2,23}$/;

// 导入。mode: 'fail'（撞名就拒）/ 'overwrite'（覆盖，旧备份一份）/ 'rename'（用 as 换 id）
export async function importWorld(buffer, { mode = 'fail', as = '' } = {}) {
  const safety = checkZipSafety(buffer);
  const entries = readZip(buffer);
  const { prefix, files, meta } = locateManifest(entries);

  if (meta?.schema !== 1) throw Error('这个世界包版本不对（world.json 里 schema 不是 1）');
  const packId = typeof meta.id === 'string' ? meta.id : '';
  if (!WORLD_ID_OK.test(packId)) throw Error('世界编号不合法：' + JSON.stringify(packId));
  if (typeof meta.title !== 'string' || !meta.title.trim()) throw Error('世界包缺少标题');

  const id = as || packId;
  if (!WORLD_ID_OK.test(id)) throw Error('另存的编号不合法：' + JSON.stringify(id));

  const dir = worldDirectory(id);
  let exists = false;
  try {
    await stat(dir);
    exists = true;
  } catch {}

  if (exists && mode === 'fail') {
    const error = new Error('已经有一个叫「' + id + '」的世界了');
    error.code = 'E_EXISTS';
    error.worldId = id;
    throw error;
  }

  // 覆盖前先备份到 backups/worlds/，出问题能整目录拿回来。
  let backup = '';
  if (exists) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const backupDir = new URL('worlds/', new URL('backups/', dataRoot));
    await mkdir(backupDir, { recursive: true });
    const target = new URL(id + '-' + stamp + '/', backupDir);
    await rm(target, { recursive: true, force: true });
    await rename(dir, target);
    backup = 'data/backups/worlds/' + id + '-' + stamp;
  }

  const stash = new URL(id + '.incoming-' + Date.now() + '/', root);
  try {
    // 先写到一边，校验过了才挪到正位。写到一半失败不会留半个世界袋。
    for (const file of files) {
      const rel = file.name.startsWith(prefix) ? file.name.slice(prefix.length) : file.name;
      if (!rel || !KEEP_FILE.test(rel)) continue;
      const target = new URL(rel, stash);
      await mkdir(new URL('./', target), { recursive: true });
      await writeFile(target, file.data);
    }
    // world.json 里的 id 要跟落地目录名对上，否则 loadWorld 直接拒。
    const manifestUrl = new URL('world.json', stash);
    const text = await readFile(manifestUrl, 'utf8');
    const manifest = JSON.parse(text);
    if (manifest.id !== id) {
      manifest.id = id;
      await writeFile(manifestUrl, JSON.stringify(manifest, null, 2) + '\n');
    }
    await mkdir(root, { recursive: true });
    await rm(dir, { recursive: true, force: true });
    await rename(stash, dir);
  } catch (error) {
    await rm(stash, { recursive: true, force: true }).catch(() => {});
    if (backup) {
      // 回滚：把备份挪回原位，别把人家的世界弄丢了。
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      const backupDir = new URL('worlds/', new URL('backups/', dataRoot));
      await rename(new URL(id + '-' + backup.slice(backup.lastIndexOf('/') + 1) + '/', backupDir), dir).catch(() => {});
    }
    throw error;
  }

  // 落地之后再验一遍：能开局才算导入成功。
  try {
    const world = loadWorld(id);
    return {
      id,
      title: world.title,
      rooms: Object.keys(world.rooms).length,
      npcs: Object.keys(world.npcs).length,
      scenarios: Object.keys(world.scenarios).length,
      files: safety.count,
      bytes: safety.totalSize,
      backup,
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw Error('这个世界的 json 过不了开局校验：' + error.message);
  }
}

export async function listWorldPacks() {
  const out = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !WORLD_ID_OK.test(entry.name)) continue;
    try {
      const world = loadWorld(entry.name);
      out.push({ id: world.id, title: world.title, rooms: Object.keys(world.rooms).length });
    } catch {}
  }
  return out;
}

export { ZIP_LIMITS };
