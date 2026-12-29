/*
 * 打包 duo-rpg 的 .wlpkg.gz。
 *
 * 格式与宿主 tools/build-community-package.mjs 一致：
 *   gzip( headerJSON + "\n" + 按 header.files 顺序拼接的文件内容 )
 *   header = { format: 1, files: [{ path, size, sha256 }] }
 *
 * 文件清单 = git ls-files。好处是天然不含运行数据（data/matches、data/saves）、
 * 生成物（art/、portraits/、scenes/*.png）、临时与备份（*.bak-*、tmp/、backups/）。
 * 所以打包前工作树必须干净，否则打出来的包会缺刚改的东西。
 *
 * 用法：node scripts/package.mjs [输出目录]
 */
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(process.argv[2] ?? join(root, 'dist'));

const yaml = readFileSync(join(root, 'plugin.yaml'), 'utf8');
const id = /^id:\s*(.+)$/m.exec(yaml)?.[1]?.trim();
const version = /^version:\s*(.+)$/m.exec(yaml)?.[1]?.trim();
if (!id || !version) throw Error('plugin.yaml 缺 id 或 version');

const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' }).trim();
if (dirty) throw Error('工作树不干净，先提交或还原再打包：\n' + dirty);

const list = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(Boolean)
  .filter(rel => {
    const parts = rel.split('/');
    if (parts.includes('scripts')) return false;   // 打包脚本自己不进包
    if (parts[0] === 'portraits') return false;    // 形象图是本机私货，不随包发布（gitignore 已经挡了，这里再兜一道）
    if (parts[0] === 'data') return false;         // 宿主把根目录 data/ 留给用户数据，不许进包
    if (parts.some(p => p.startsWith('.'))) return false;
    if (rel.includes('.bak-')) return false;
    return true;
  })
  .sort();

const digest = buf => createHash('sha256').update(buf).digest('hex');
const files = list.map(rel => {
  let buf = readFileSync(join(root, rel));
  // 包里的形象卡去掉肖像引用：肖像图本身不进包，引用留着只会指向一张不存在的图。
  if (rel === 'visuals.json' || rel === 'defaults/visuals.json') {
    try {
      const vis = JSON.parse(buf.toString('utf8'));
      for (const card of Object.values(vis?.players ?? {})) { delete card.portrait; delete card.portraits; }
      // 识别模型是本机模型服务里的 id，别台不一定有：清空 = 自动挑（否则别人点了识别会查不到模型）。
      if ('lookModel' in vis) vis.lookModel = '';
      buf = Buffer.from(JSON.stringify(vis, null, 2) + '\n', 'utf8');
    } catch (error) { throw Error('visuals.json 解析失败，不能带着坏卡打包：' + error.message); }
  }
  return { path: rel, size: buf.length, sha256: digest(buf), buf };
});

// 根目录那几份同名文件只是「出厂默认」（0.2.16 起设置的真身在 data/settings/），
// 必须和 defaults/ 里那份逐字节相同；不一样说明本地改过没还原，别打进包。
for (const name of ['gm-settings.json', 'game-settings.json', 'art-settings.json', 'visuals.json', 'persona.md']) {
  const def = join(root, 'defaults', name);
  let want; try { want = readFileSync(def); } catch { throw Error('缺出厂默认文件：defaults/' + name); }
  if (!want.equals(readFileSync(join(root, name)))) throw Error('根目录的 ' + name + ' 与 defaults/' + name + ' 不一致，先还原再打包');
}

const header = { format: 1, files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })) };
const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');

mkdirSync(outDir, { recursive: true });
const name = `${id}-${version}.wlpkg.gz`;
const dest = join(outDir, name);

await pipeline(
  Readable.from([headerBuf, Buffer.from('\n'), ...files.map(f => f.buf)]),
  createGzip({ level: 9 }),
  createWriteStream(dest),
);

const pkg = readFileSync(dest);
console.log(JSON.stringify({
  ok: true, file: dest, bytes: pkg.length, files: files.length,
  version, sha256: digest(pkg),
}, null, 2));
