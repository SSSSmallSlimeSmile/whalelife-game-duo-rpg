// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
//
// 设置的真身在 data/settings/。
//
// 宿主检查已装插件时，会把「与发行包不一致」的配置文件当成被改过：升级预览会卡在
// 「本机配置与新版对不上」那一步（core/official-package-files.ts 比的是 mutableJson 里
// 那几个文件）。data/ 是宿主认可的持久目录，不参与比对。所以玩家会改的这几样——尺度、
// 开桌、出图、形象、人格——从 0.2.16 起都搬进 data/settings/；插件根目录那几份同名文件
// 只当「出厂默认」：data 里没有就从那儿取。
//
// 老版本（0.2.15 及以前）的设置留在根目录：第一次运行时先把它们搬到 data/settings/，
// 再把根目录那份还原成出厂默认——不然宿主一直当它「被改过」，往后每次升级还会撞。
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = dirname(HERE);
export const SETTINGS_DIR = join(PLUGIN_ROOT, 'data', 'settings');
const DEFAULTS_DIR = join(PLUGIN_ROOT, 'defaults');

// 跟着这台机器走、玩家会改的文件。发行包里也有一份同名文件，内容 = 出厂默认。
const MOVED = ['gm-settings.json', 'game-settings.json', 'art-settings.json', 'visuals.json', 'persona.md'];
// 玩家可能存过、但发行包本来就不带的（没有出厂默认可还原）：搬走之后旧位置那份删掉。
const LEGACY_ONLY = ['art-persona.md'];

let ensured = false;

export function ensureSettings() {
  if (ensured) return SETTINGS_DIR;
  ensured = true;
  try {
    migrate();
  } catch (error) {
    // 搬不动也不能让插件起不来：读的代码各自有兜底（读不到就用默认）。
    console.warn('[duo-rpg] 设置迁移没做成：' + (error?.message ?? error));
  }
  return SETTINGS_DIR;
}

function migrate() {
  mkdirSync(SETTINGS_DIR, { recursive: true });
  for (const name of MOVED) {
    const live = join(SETTINGS_DIR, name);
    const legacy = join(PLUGIN_ROOT, name);
    const def = join(DEFAULTS_DIR, name);
    if (!existsSync(live)) {
      if (existsSync(legacy)) copyFileSync(legacy, live);   // 老版本那份就是玩家的设置
      else if (existsSync(def)) copyFileSync(def, live);    // 新装：取出厂默认
    }
    // 根目录那份还原成出厂默认：data 里已有真身，留着旧内容只会让宿主当它被改过。
    if (existsSync(live) && existsSync(legacy) && existsSync(def)) {
      const want = readFileSync(def);
      if (!readFileSync(legacy).equals(want)) writeFileSync(legacy, want);
    }
  }
  for (const name of LEGACY_ONLY) {
    const live = join(SETTINGS_DIR, name);
    const legacy = join(PLUGIN_ROOT, name);
    if (!existsSync(legacy)) continue;
    if (!existsSync(live)) copyFileSync(legacy, live);
    rmSync(legacy, { force: true });
  }
}

// data/settings/<name> 的绝对路径（文件不一定已经存在，缺了就是代码里的默认值）。
export function settingsPath(name) {
  ensureSettings();
  return join(SETTINGS_DIR, name);
}
