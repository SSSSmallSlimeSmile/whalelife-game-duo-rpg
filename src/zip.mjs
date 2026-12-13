// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
//
// 最小 zip 读写。不引第三方包：宿主插件目录里没有 node_modules，也不想为这一个功能去装。
// 只做世界包需要的那一小块：读中央目录、deflate 解压、写 store / deflate。不支持 zip64、加密、多卷。
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const EOCD = 0x06054b50;
// bit 11：文件名是 UTF-8。中文名（清单.md）必须置这一位，否则解压端会按 cp437 认。
const UTF8 = 0x0800;
const STORE = 0;
const DEFLATE = 8;

function fail(message) {
  const error = new Error(message);
  error.code = 'E_ZIP';
  throw error;
}

// 只读中央目录，不碰任何文件内容。导入时先用它把坏包判死，再决定要不要解压。
export function readZipDirectory(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) fail('这个文件太小，不是 zip');

  let eocd = -1;
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail('找不到 zip 目录结尾（文件可能损坏，或不是 zip）');

  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) fail('不支持 zip64');
  if (cdOffset + cdSize > buf.length) fail('zip 目录超出文件范围');

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) fail('zip 目录项损坏');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & UTF8 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
    if (flags & 0x1) fail('不支持加密的 zip 条目：' + name);
    if (method !== STORE && method !== DEFLATE) fail('不支持的压缩方式：' + name);
    entries.push({ name, method, compressed, size, localOffset, isDir: name.endsWith('/') });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { buffer: buf, entries };
}

export function readZipEntry(buffer, entry) {
  const buf = entry.buffer ?? buffer;
  const p = entry.localOffset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== LOCAL) fail('zip 条目头损坏：' + entry.name);
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const end = start + entry.compressed;
  if (end > buf.length) fail('zip 条目超出文件范围：' + entry.name);
  const raw = buf.subarray(start, end);
  if (entry.method === STORE) {
    if (entry.compressed !== entry.size) fail('zip 条目长度不符：' + entry.name);
    return Buffer.from(raw);
  }
  try {
    const out = inflateRawSync(raw);
    if (out.length !== entry.size) fail('zip 条目解压后长度不符：' + entry.name);
    return out;
  } catch (error) {
    fail('解压失败（文件可能损坏）：' + entry.name);
  }
}

// 整包解到内存。调用前必须先用 checkZipSafety 过一遍。
export function readZip(buffer) {
  const { entries } = readZipDirectory(buffer);
  return entries.map(entry => (entry.isDir
    ? { name: entry.name, isDir: true }
    : { name: entry.name, isDir: false, data: readZipEntry(buffer, entry) }));
}

// 一条路径是否干净：不带 ..、不带绝对路径、不带盘符、不带反斜杠逃逸。
export function safeRelativePath(name) {
  if (typeof name !== 'string' || !name.trim()) return false;
  const path = name.replace(/\\/g, '/');
  if (path.startsWith('/') || /^[a-z]:/i.test(path)) return false;
  const parts = path.split('/');
  if (parts.some(part => part === '..')) return false;
  if (parts.some(part => part === '.' || part === '')) return false;
  // 控制字符和 NUL 直接拒
  if (/[\u0000-\u001f]/.test(path)) return false;
  return true;
}

// 导入前的安全闸。不解压内容，只读中央目录。
// 上限三档：条目数、单文件、总量——解压炸弹靠这三条挡。
export const ZIP_LIMITS = Object.freeze({
  entries: 2000,
  fileSize: 50 * 1024 * 1024,
  totalSize: 400 * 1024 * 1024,
  packSize: 60 * 1024 * 1024,
});

// 可执行的东西一个都不许进世界包。不是看不起，是它在这里没有用途，而代价是别人的机器。
const BANNED_EXT = /\.(exe|dll|so|dylib|bat|cmd|ps1|psm1|vbs|vbe|wsf|wsh|scr|com|msi|jar|sh)$/i;
const ALLOWED_EXT = /\.(json|md|png|jpg|jpeg|webp)$/i;

export function checkZipSafety(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length > ZIP_LIMITS.packSize) fail('压缩包太大（上限 60 MB）');
  const { entries } = readZipDirectory(buf);

  if (!entries.length) fail('这个压缩包里没有文件');
  if (entries.length > ZIP_LIMITS.entries) fail(`压缩包条目太多（${entries.length} 个，上限 ${ZIP_LIMITS.entries}）`);

  let total = 0;
  for (const entry of entries) {
    const name = entry.name;
    if (!safeRelativePath(name.replace(/\/$/, ''))) fail('压缩包里有不安全的路径：' + name);
    if (entry.isDir) continue;
    if (BANNED_EXT.test(name)) fail('压缩包里有可执行文件，整个包不接收：' + name);
    if (!ALLOWED_EXT.test(name)) fail('压缩包里有不认识的扩展名，只收 json / md / png / jpg / webp：' + name);
    if (entry.size > ZIP_LIMITS.fileSize) fail(`单个文件太大（${name}，上限 50 MB）`);
    total += entry.size;
    if (total > ZIP_LIMITS.totalSize) fail('解压后总量超标（上限 400 MB）');
  }
  return { count: entries.filter(entry => !entry.isDir).length, totalSize: total };
}

// 写：图片本来压过，走 store；其余走 deflate。
export function writeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const file of files) {
    const name = file.name.replace(/\\/g, '/');
    if (!safeRelativePath(name)) fail('导出时遇到不安全的路径：' + name);
    const body = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
    const method = /\.(png|jpg|jpeg|webp)$/i.test(name) ? STORE : DEFLATE;
    const packed = method === STORE ? body : deflateRawSync(body, { level: 9 });
    const nameBuf = Buffer.from(name, 'utf8');
    // 目录项签名、版本、标志、方式、时间日期、crc、长度、文件名长度、额外长度
    const crc = crc32(body);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(UTF8, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    locals.push(header, nameBuf, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += header.length + nameBuf.length + packed.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
