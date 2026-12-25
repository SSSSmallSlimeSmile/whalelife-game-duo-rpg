// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
// 双人跑团的棋盘：左页读场面，右页查房间、线索和同行的人。
// 平台传入 {match, board, details}，match.view 是公开盘面。

const GAME_ID = (() => {
  const m = location.pathname.match(/^\/plugins\/games\/([^/]+)\//);
  return m ? m[1] : 'duo-rpg';
})();
const BASE = '/plugins/games/' + GAME_ID + '/';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function publicView(match, board) {
  return match?.view ?? board?.view ?? match ?? {};
}

function paragraphs(container, text, lineClass = 'wd-line') {
  for (const block of String(text ?? '').split(/\n{2,}/)) {
    const line = block.trim();
    if (line) container.append(el('p', lineClass, line));
  }
}

// —— 输入区两种形态：从候选里挑（平台的候选面板）、自己写一句（我们的卡） ——
// 两者同一时刻只露一个，切换状态跨次重绘要记住。
let inputMode = 'dock';

function actionPanel() {
  return document.querySelector('.action-panel');
}

function isMyTurn() {
  const view = latest?.view;
  if (!view || view.finished) return false;
  return view.players?.[view.current]?.role === 'human';
}

function applyDock() {
  // 只收平台那排候选按钮；卡片本身不藏（切换按钮现在住在卡片里）。
  const panel = actionPanel();
  const actions = panel ? panel.querySelector('#actions') : null;
  // 用 display 而不是 hidden：平台那排按钮自带 display:flex，hidden 压不住。
  if (actions) actions.style.display = inputMode !== 'dock' && isMyTurn() ? 'none' : '';
}

// 平台把 view.actions 整个铺成候选按钮，收局那颗不该混在里面，免得手滑。
let finishGuardOn = false;
function guardFinishButton() {
  if (finishGuardOn) return;
  const strip = () => {
    const actions = document.querySelector('#actions');
    if (!actions) return;
    for (const node of [...actions.querySelectorAll('button')]) {
      const text = node.textContent || '';
      if (['就此收手', '问裁判', 'GM 手记', '走到屋里'].some(word => text.includes(word))) node.remove();
    }
  };
  const begin = () => {
    const actions = document.querySelector('#actions');
    if (!actions) return false;
    new MutationObserver(strip).observe(actions, { childList: true });
    finishGuardOn = true;
    strip();
    return true;
  };
  if (!begin()) {
    document.addEventListener('DOMContentLoaded', begin, { once: true });
    setTimeout(begin, 400);
  }
}
guardFinishButton();

// 输入区整块挂进「轮到你」那张卡片，插在平台的候选按钮之前。
function clearInputArea() {
  document.querySelectorAll('.wd-input').forEach(node => node.remove());
}

function mountInputArea(node) {
  const panel = actionPanel();
  if (!panel) return;
  clearInputArea();
  const anchor = panel.querySelector('#actions');
  if (anchor) panel.insertBefore(node, anchor);
  else panel.append(node);
}

// —— 轮到鲸席时留一行占位，不然页面看着像卡死 ——
let thinkingTimer = null;

function stopThinking() {
  if (thinkingTimer) {
    clearInterval(thinkingTimer);
    thinkingTimer = null;
  }
}

function thinkingBar(whoName) {
  const who = String(whoName || '同伴');
  const box = el('div', 'wd-thinking');
  box.append(el('span', 'wd-thinking-dot'));
  const text = el('span', 'wd-thinking-text', who + ' 正在想');
  const clock = el('span', 'wd-thinking-clock', '0s');
  box.append(text, clock);
  const start = Date.now();
  const paint = () => {
    const secs = Math.floor((Date.now() - start) / 1000);
    clock.textContent = secs + 's';
    if (secs >= 45) {
      text.textContent = who + ' 还在想';
      box.classList.add('is-slow');
    }
  };
  paint();
  stopThinking();
  thinkingTimer = setInterval(paint, 1000);
  return box;
}

// —— 浮层拖动：抓住标题栏挪纸卡，拖不出视口；位置按浮层名记住 ——
const DRAG_STORE = 'wd-sheet-pos:';

function saveDragPos(sheet, key) {
  if (!key) return;
  try {
    localStorage.setItem(DRAG_STORE + key, JSON.stringify({
      left: parseFloat(sheet.style.left || '') || 0,
      top: parseFloat(sheet.style.top || '') || 0,
    }));
  } catch (_) { /* 隐私模式写不进去就算了，不挡玩法 */ }
}

function restoreDragPos(sheet, key) {
  if (!key) return;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(DRAG_STORE + key) || 'null'); } catch (_) { saved = null; }
  if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
    sheet.style.left = saved.left + 'px';
    sheet.style.top = saved.top + 'px';
  }
  // 窗口大小变过，旧位置可能落在屏幕外；挂进 DOM 后夹回视口里
  requestAnimationFrame(() => clampSheet(sheet, key));
}

function clampSheet(sheet, key) {
  const rect = sheet.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const maxLeft = Math.max(4, window.innerWidth - rect.width - 4);
  const maxTop = Math.max(4, window.innerHeight - rect.height - 4);
  const wantLeft = Math.min(Math.max(rect.left, 4), maxLeft);
  const wantTop = Math.min(Math.max(rect.top, 4), maxTop);
  if (wantLeft !== rect.left || wantTop !== rect.top) {
    sheet.style.left = ((parseFloat(sheet.style.left || '') || 0) + wantLeft - rect.left) + 'px';
    sheet.style.top = ((parseFloat(sheet.style.top || '') || 0) + wantTop - rect.top) + 'px';
    saveDragPos(sheet, key);
  }
}

window.addEventListener('resize', () => {
  for (const sheet of document.querySelectorAll('.wd-sheet[data-wd-drag]')) clampSheet(sheet, sheet.dataset.wdDrag);
});

function makeDraggable(sheet, head, key) {
  sheet.dataset.wdDrag = key || '';
  let active = false;
  let startX = 0, startY = 0, baseLeft = 0, baseTop = 0, startRect = null;

  head.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    if (event.target.closest('button, a, input, textarea, select')) return;
    active = true;
    startX = event.clientX;
    startY = event.clientY;
    baseLeft = parseFloat(sheet.style.left || '') || 0;
    baseTop = parseFloat(sheet.style.top || '') || 0;
    startRect = sheet.getBoundingClientRect();
    sheet.classList.add('is-dragging');
    try { head.setPointerCapture(event.pointerId); } catch (_) { /* 老浏览器兜底 */ }
    event.preventDefault();
  });

  head.addEventListener('pointermove', event => {
    if (!active || !startRect) return;
    const maxLeft = Math.max(4, window.innerWidth - startRect.width - 4);
    const maxTop = Math.max(4, window.innerHeight - startRect.height - 4);
    const left = Math.min(Math.max(startRect.left + event.clientX - startX, 4), maxLeft);
    const top = Math.min(Math.max(startRect.top + event.clientY - startY, 4), maxTop);
    sheet.style.left = (baseLeft + left - startRect.left) + 'px';
    sheet.style.top = (baseTop + top - startRect.top) + 'px';
  });

  const stop = () => {
    if (!active) return;
    active = false;
    sheet.classList.remove('is-dragging');
    saveDragPos(sheet, key);
  };
  head.addEventListener('pointerup', stop);
  head.addEventListener('pointercancel', stop);

  restoreDragPos(sheet, key);
}

// —— 全文浮层：挂在 body 上，棋盘重绘不打断阅读 ——
let sheetMask = null;
let latest = null;
let lonelySeq = 0;
let lonelyAt = 0;
let lonelyText = '';
let lonelyBaseVer = -1;
let lonelyHiddenSeq = 0;

function closeSheet() {
  if (sheetMask) sheetMask.remove();
  sheetMask = null;
}

function historyRounds(scene) {
  const rounds = Array.isArray(scene.history) ? scene.history.slice() : [];
  return rounds;
}

function sheetContent(scene) {
  const body = el('div', 'wd-sheet-body');

  if (scene.scenario?.hook) body.append(el('p', 'wd-hook', scene.scenario.hook));

  const rounds = historyRounds(scene);
  for (const entry of rounds) {
    const box = el('section', 'wd-sheet-round');
    box.append(el('div', 'wd-sheet-tag', `第 ${entry.round} 轮`));
    if (entry.acts?.length) box.append(el('div', 'wd-sheet-acts', '已经交了：' + entry.acts.join('；')));
    paragraphs(box, entry.narrative, 'wd-sheet-text');
    body.append(box);
  }

  // 最新一段（可能已经在 history 里了，比对文本避免重复）
  const narrative = String(scene.narrative ?? '').trim();
  const shown = rounds.map(r => String(r.narrative ?? '').trim()).filter(Boolean);
  if (narrative && !shown.includes(narrative)) {
    const box = el('section', 'wd-sheet-round is-latest');
    box.append(el('div', 'wd-sheet-tag', '当前场面'));
    paragraphs(box, narrative, 'wd-sheet-text');
    body.append(box);
  }

  const tail = el('div', 'wd-sheet-tail');
  if (scene.room) {
    tail.append(el('div', '', `此刻在：${scene.room.name}`));
    if (scene.room.description) tail.append(el('div', '', scene.room.description));
    if (scene.room.exits?.length) {
      tail.append(el('div', '', '出口：' + scene.room.exits.map(e => `${e.label}→${e.toName}`).join('　')));
    }
    if (scene.npcsHere?.length) {
      tail.append(el('div', '', '这里的人：' + scene.npcsHere.map(n => n.name).join('、')));
    }
  }
  const flags = Object.keys(scene.flags ?? {});
  if (flags.length) tail.append(el('div', '', '已知线索：' + flags.join('、')));
  if (scene.pending?.length) {
    tail.append(el('div', '', '这一轮已经交了：' + scene.pending.map(p => `${p.name} ${p.label}`).join('；')));
  }
  if (scene.ending) tail.append(el('div', '', '结局：' + scene.ending));
  body.append(tail);

  return body;
}

function openSheet() {
  if (!latest) return;
  closeSheet();
  const mask = el('div', 'wd-sheet-mask');
  mask.addEventListener('click', event => {
    if (event.target === mask) closeSheet();
  });

  const sheet = el('div', 'wd-sheet');
  const head = el('div', 'wd-sheet-head');
  head.append(el('h3', 'wd-sheet-title', latest.scene?.scenario?.title ?? '本局剧本'));
  const close = el('button', 'wd-btn', '收起');
  close.type = 'button';
  close.addEventListener('click', closeSheet);
  head.append(close);
  sheet.append(head);
  makeDraggable(sheet, head, 'full');
  sheet.append(sheetContent(latest.scene ?? {}));
  mask.append(sheet);
  document.body.append(mask);
  sheetMask = mask;
  close.focus();
}

// 地图在这份文件里生成（原来 src/map-svg.mjs 那一版已并入，且加了楼层分层）。
// 坐标（pos）、层（z）、没探明的门（doors）都由引擎给；这边只照着画，不猜拓扑、不自己排位。

function mapXml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

const MAP_DIR_LABEL = { north: '北', south: '南', east: '东', west: '西', up: '上', down: '下' };

// 世界包/存档给的房间表 → 画图用的表：x/y 取自 pos，z 取自 z。
// 极旧的快照里没有 pos：只按数组顺序排成每行四间的整齐网格兜底，不猜出口方向。
function mapTable(roomsSpec) {
  const table = Object.create(null);
  const list = Array.isArray(roomsSpec) ? roomsSpec.filter(r => r && r.id) : [];
  const missing = [];
  for (const r of list) {
    const pos = Array.isArray(r.pos) && r.pos.length === 2 && Number.isFinite(r.pos[0]) && Number.isFinite(r.pos[1]) ? r.pos : null;
    table[r.id] = {
      name: r.name || r.id,
      exits: r.exits ?? {},
      doors: Array.isArray(r.doors) ? r.doors : [],
      x: pos ? pos[0] : 0,
      y: pos ? pos[1] : 0,
      z: Number.isInteger(r.z) ? r.z : 0,
    };
    if (!pos) missing.push(r);
  }
  const offset = Object.keys(table).length - missing.length;
  missing.forEach((r, i) => {
    const n = offset + i;
    table[r.id].x = 110 + (n % 4) * 230;
    table[r.id].y = 110 + Math.floor(n / 4) * 130;
  });
  return table;
}

function layerOf(table) {
  const out = {};
  for (const [id, room] of Object.entries(table)) out[id] = room.z ?? 0;
  return out;
}

function layerLabel(n) {
  if (!n) return '地面';
  if (n > 0) return n === 1 ? '二层' : n === 2 ? '三层' : n + ' 层';
  const k = Math.abs(n);
  return k === 1 ? '地下一层' : k === 2 ? '地下二层' : '地下' + k + '层';
}

// 一层一张图：楼层就是房间的 z。
function mapFloors(table) {
  return [...new Set(Object.values(table).map(room => room.z ?? 0))].sort((x, y) => y - x);
}

// 罗盘：右上角一枚，替掉每条边上的“北/南”“西/东”。
function compassSvg(cx, cy, r) {
  return '<g class="wd-compass" aria-hidden="true">' +
    '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="#fffdf6" fill-opacity="0.9" stroke="#294744" stroke-width="1.2"/>' +
    '<path d="M' + cx + ' ' + (cy - r + 7) + ' L' + (cx + 7) + ' ' + (cy + 3) + ' L' + (cx - 7) + ' ' + (cy + 3) + ' Z" fill="#ae5136"/>' +
    '<path d="M' + cx + ' ' + (cy + r - 7) + ' L' + (cx + 7) + ' ' + (cy - 3) + ' L' + (cx - 7) + ' ' + (cy - 3) + ' Z" fill="#ded7c6"/>' +
    '<text x="' + cx + '" y="' + (cy - r - 7) + '" font-size="14" font-weight="600" fill="#294744">北</text>' +
    '</g>';
}

// 地下第 n 层也照这个办：顺着 up 一路爬到地面那间，就画在它的位置上。
function groundAnchor(table, layer, id) {
  let cur = id;
  const seen = new Set([id]);
  for (let i = 0; i < 12; i++) {
    if ((layer[cur] ?? 0) === 0) return cur;
    let up = null;
    for (const [dir, to] of Object.entries(table[cur]?.exits ?? {})) {
      if (dir === 'up' && table[to]) { up = to; break; }
    }
    if (!up) {
      for (const [oid, oroom] of Object.entries(table)) {
        if (oroom?.exits?.down === cur && (layer[oid] ?? 0) > (layer[cur] ?? 0)) { up = oid; break; }
      }
    }
    if (!up || seen.has(up)) break;
    seen.add(up);
    cur = up;
  }
  return (layer[cur] ?? 0) === 0 ? cur : id;
}

// 地图折叠的 UI 状态（纯前端，不进 view 契约）：
//  - compactMode：左上 [全览 / 精简] 开关（精简 = 收掉所有无人分支、清空门的手动展开）
//  - unfoldedDoorRooms：手动点开过 ?×N 的屋子
//  - foldedBranches：手动 [-] 收起的无人死胡同分支（入口房间 id）
const mapFoldState = { compactMode: false, foldAll: false, unfoldedDoorRooms: new Set(), foldedBranches: new Set() };

// 找可折叠的死胡同分支：一条桥边（parent → R）背后那撮房间，
// 满足「≥2 间、没有跨层出口、屋里没人」才能折。返回 [{ root: R, parent, members:Set }]。
function branchCandidates(shown, table, occupied) {
  const vis = shown.filter(d => !d.muted).map(d => d.id);
  const visSet = new Set(vis);
  const adj = new Map(vis.map(id => [id, new Set()]));
  for (const id of vis) {
    for (const [dir, to] of Object.entries(table[id]?.exits ?? {})) {
      if (to !== id && visSet.has(to)) { adj.get(id).add(to); adj.get(to).add(id); }
    }
  }
  const crosses = id => Object.entries(table[id]?.exits ?? {}).some(([dir, to]) => (dir === 'up' || dir === 'down') && table[to]);
  const out = [];
  const seenPairs = new Set();
  for (const id of vis) {
    for (const nb of adj.get(id)) {
      const key = id + '|' + nb;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key); seenPairs.add(nb + '|' + id);
      const comp = new Set([nb]);
      const queue = [nb];
      while (queue.length) {
        const cur = queue.shift();
        for (const nxt of adj.get(cur)) {
          if (cur === nb && nxt === id) continue;
          if (comp.has(nxt)) continue;
          comp.add(nxt); queue.push(nxt);
        }
      }
      if (comp.has(id)) continue;      // 不是桥，还有别的路
      if (comp.size < 2) continue;     // 单间不折
      let ok = true;
      for (const m of comp) { if (crosses(m) || occupied.has(m)) { ok = false; break; } }
      if (!ok) continue;
      out.push({ root: nb, parent: id, members: comp });
    }
  }
  return out;
}

// 一层一张图：当前层画实，地面其余房间当淡底；地下房间顶掉它上面那间的位置。
// 图层顺序从下到上：连线 → 没探明的门 → 房间框 → 跨层角标 / 玩家名字贴。
function renderMapFloor({ currentRoom, positions, rooms: roomsSpec, floor, flash } = {}) {
  const table = mapTable(roomsSpec);
  const layer = layerOf(table);
  const floors = mapFloors(table);
  const active = floors.includes(floor) ? floor : floors[0];
  const people = Object.entries(positions ?? {}).filter(([name]) => name.trim());

  const drawn = [];
  const topped = new Set();
  for (const id of Object.keys(table)) {
    const L = layer[id] ?? 0;
    if (L === active) {
      const anchor = L === 0 ? id : groundAnchor(table, layer, id);
      if (anchor && anchor !== id) topped.add(anchor);
      drawn.push({ id, anchor: anchor || id, muted: false });
    } else if (L === 0 && active !== 0) {
      drawn.push({ id, anchor: id, muted: true });
    }
  }
  const shown = drawn.filter(d => !(d.muted && topped.has(d.id)));
  if (!shown.length) {
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 320" width="100%" height="100%" role="img" aria-label="世界地图"><text x="400" y="160" font-size="20" fill="#7d725e">这一层没有房间</text></svg>';
  }

  const used = {};
  const pts = {};
  for (const d of shown) {
    const base = table[d.anchor] ?? table[d.id];
    const n = used[d.anchor] ?? 0;
    used[d.anchor] = n + 1;
    pts[d.id] = { x: base.x + (n ? 150 * n : 0), y: base.y + (n ? 70 * n : 0) };
  }

  const xs = Object.values(pts).map(p => p.x);
  const ys = Object.values(pts).map(p => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const offX = 126 - minX, offY = 100 - minY;
  const spots = {};
  for (const [id, p] of Object.entries(pts)) spots[id] = { x: p.x + offX, y: p.y + offY };

  const mutedOf = Object.fromEntries(shown.map(d => [d.id, d.muted]));
  // —— 折叠：死胡同分支（没人、没跨层出口、≥2 间）。有人进去就自动解开。——
  const occupied = new Set(Object.values(positions ?? {}).filter(Boolean));
  const cands = branchCandidates(shown, table, occupied);
  const candRootSet = new Set(cands.map(c => c.root));
  for (const root of [...mapFoldState.foldedBranches]) if (!candRootSet.has(root)) mapFoldState.foldedBranches.delete(root);
  cands.sort((a, b) => b.members.size - a.members.size);
  const outerCands = [];
  const outerUsed = new Set();
  for (const c of cands) {
    if ([...c.members].some(m => outerUsed.has(m))) continue;
    outerCands.push(c);
    for (const m of c.members) outerUsed.add(m);
  }
  if (mapFoldState.foldAll) {
    for (const c of outerCands) mapFoldState.foldedBranches.add(c.root);
    mapFoldState.foldAll = false;
  }
  const folded = [];
  const foldedMembers = new Set();
  for (const c of cands) {
    if (!mapFoldState.foldedBranches.has(c.root)) continue;
    if (foldedMembers.has(c.root) || [...c.members].some(m => foldedMembers.has(m))) continue;
    folded.push(c);
    for (const m of c.members) foldedMembers.add(m);
  }
  const visible = shown.filter(d => !foldedMembers.has(d.id));
  const outerCandRoots = new Set(outerCands.map(c => c.root));
  const routes = [];
  const doorsLayer = [];
  const roomLayer = [];
  const topLayer = [];
  const seenEdge = new Set();
  const DOOR_EDGE = { north: [0, -31], south: [0, 31], east: [94, 0], west: [-94, 0] };

  for (const d of visible) {
    const { id, muted } = d;
    const track = table[id];
    const { x, y } = spots[id];

    for (const [direction, to] of Object.entries(track?.exits ?? {})) {
      if (!spots[to] || foldedMembers.has(to)) continue;
      if (mutedOf[to] !== muted) continue;
      if (!['north', 'south', 'east', 'west'].includes(direction)) continue;
      const key = [id, to].sort().join('|');
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      const endPoint = spots[to];
      routes.push('<line x1="' + x + '" y1="' + y + '" x2="' + endPoint.x + '" y2="' + endPoint.y + '" stroke="#526761" stroke-width="' + (muted ? 1.4 : 2) + '"' + (muted ? ' stroke-opacity="0.32" stroke-dasharray="4 7"' : '') + '/>');
    }

    // 没探明的门：从框边中点向外伸一小段虚线，末端一个 22x22 的虚线小方框，里面一个 ?。
    // 竖直方向的门（up / down）看不出框边，画成虚线胶囊角标摆在框底下。
    const doors = Array.isArray(track.doors) ? track.doors : [];
    let northDoor = false;
    let southDoor = false;
    const vDoors = [];
    const foldDoors = !muted && doors.length > 0 && !occupied.has(id) && !mapFoldState.unfoldedDoorRooms.has(id);
    if (foldDoors) {
      const tip = doors.map(d => (MAP_DIR_LABEL[d?.dir] ?? d?.dir ?? '') + '：' + (d?.name || '门')).join(' / ');
      const label = '? ×' + doors.length;
      const cw = 16 + Array.from(label).length * 10;
      topLayer.push(
        '<g class="map-door-cluster" data-room="' + id + '" style="cursor:pointer">' +
        '<title>' + mapXml(tip) + '（点一下展开）</title>' +
        '<rect x="' + (x + 94 - cw) + '" y="' + (y - 31 - 12) + '" width="' + cw + '" height="18" rx="9" fill="#fffdf6" stroke="#8a7c62" stroke-width="1.3" stroke-dasharray="3 3"/>' +
        '<text x="' + (x + 94 - cw / 2) + '" y="' + (y - 31 + 1) + '" font-size="12" fill="#8a7c62">' + mapXml(label) + '</text>' +
        '</g>');
    }
    for (const door of (foldDoors ? [] : doors)) {
      const dir = door?.dir;
      const label = door?.name || '门';
      const tip = (MAP_DIR_LABEL[dir] ?? dir) + '：' + label;
      if (DOOR_EDGE[dir]) {
        if (dir === 'north') northDoor = true;
        if (dir === 'south') southDoor = true;
        let sx, sy, ex, ey, bx, by;
        if (dir === 'north') { sx = x; sy = y - 31; ex = x; ey = y - 49; bx = x - 11; by = y - 71; }
        else if (dir === 'south') { sx = x; sy = y + 31; ex = x; ey = y + 49; bx = x - 11; by = y + 49; }
        else if (dir === 'east') { sx = x + 94; sy = y; ex = x + 112; ey = y; bx = x + 112; by = y - 11; }
        else { sx = x - 94; sy = y; ex = x - 112; ey = y; bx = x - 134; by = y - 11; }
        doorsLayer.push(
          '<g class="wd-door" data-room="' + id + '" data-dir="' + dir + '"' + (muted ? ' opacity="0.5"' : '') + ' style="cursor:pointer">' +
          '<title>' + mapXml(tip) + '</title>' +
          '<line x1="' + sx + '" y1="' + sy + '" x2="' + ex + '" y2="' + ey + '" stroke="#8a7c62" stroke-width="2" stroke-dasharray="4 4"/>' +
          '<rect x="' + bx + '" y="' + by + '" width="22" height="22" rx="6" fill="#fffdf6" stroke="#8a7c62" stroke-width="1.4" stroke-dasharray="3 3"/>' +
          '<text x="' + (bx + 11) + '" y="' + (by + 16) + '" font-size="14" font-weight="700" fill="#8a7c62">?</text>' +
          '</g>');
      } else if (dir === 'up' || dir === 'down') {
        vDoors.push({ dir, tip });
      }
    }

    const stairs = Object.entries(track?.exits ?? {})
      .filter(([dir, to]) => (dir === 'up' || dir === 'down') && table[to])
      .map(([dir, to]) => {
        const name = table[to].name;
        const short = Array.from(name).length > 4 ? (dir === 'up' ? '上层' : '下层') : name;
        const text = (dir === 'up' ? '↑ ' : '↓ ') + short;
        const w = 18 + Array.from(text).length * 13;
        return { dir, to, name, text, w };
      });
    const here = id === currentRoom;
    const guests = people.filter(([, room]) => room === id).slice(0, 2);
    // 北边有没探明的门时，名字贴要整个让到门的小方框（顶在 y-71）上方：18px 只让得开那条虚线，让不开方块。
    const dy = northDoor ? 40 : 0;
    const markers = guests.map(([person], index) => {
      const label = String(person).trim();
      const cx = x + (index - (guests.length - 1) / 2) * 84;
      const half = Array.from(label).length * 8;
      return '<g><title>' + mapXml(person) + '</title>' +
        '<circle cx="' + (cx - half - 9) + '" cy="' + (y - 42 - dy) + '" r="4.5" fill="' + (index === 0 ? '#21746a' : '#ae5136') + '"' + (muted ? ' opacity="0.5"' : '') + '/>' +
        '<text x="' + cx + '" y="' + (y - 36 - dy) + '" font-size="16">' + mapXml(label) + '</text></g>';
    });
    roomLayer.push(
      '<g class="wd-room' + (flash && flash.id === id ? ' wd-room-flash' : '') + '" data-room="' + id + '"' + (muted ? ' opacity="0.55"' : '') + '>',
      '<rect x="' + (x - 94) + '" y="' + (y - 31) + '" width="188" height="62" rx="12" fill="' + (muted ? '#f4f1e6' : (here ? '#fff1ca' : '#fffdf6')) + '" stroke="' + (muted ? '#bdb6a4' : (here ? '#b98a3c' : '#294744')) + '" stroke-width="' + (muted ? 1.2 : (here ? 4 : 1.5)) + '"' + (muted ? ' stroke-dasharray="5 5"' : '') + '/>',
      '<text x="' + x + '" y="' + (y + 8) + '" font-size="23" font-weight="600">' + mapXml(track.name) + '</text>',
      '</g>');

    // 跨层角标：贴框底边外侧，胶囊形。点一下只换楼层看一眼，不消耗回合。
    const totalW = stairs.reduce((sum, b) => sum + b.w, 0) + Math.max(0, stairs.length - 1) * 8;
    let cursor = x - totalW / 2;
    for (const { dir, to, name, text, w } of stairs) {
      const bx = cursor;
      cursor += w + 8;
      const by = y + 38 + (southDoor ? 28 : 0);
      topLayer.push(
        '<g class="wd-stairs" data-goto="' + to + '"' + (muted ? ' opacity="0.6"' : '') + ' style="cursor:pointer">' +
        '<title>' + mapXml((dir === 'up' ? '上楼：' : '下楼：') + name) + '</title>' +
        '<rect x="' + bx + '" y="' + by + '" width="' + w + '" height="22" rx="11" fill="#fffdf6" stroke="#7d725e" stroke-width="1.4"/>' +
        '<text x="' + (bx + w / 2) + '" y="' + (by + 15) + '" font-size="13" fill="#5b5343">' + mapXml(text) + '</text>' +
        '</g>');
    }

    // 竖直方向的门（虚线角标），接在跨层角标下面
    const vBase = y + 38 + (southDoor ? 28 : 0) + (stairs.length ? 26 : 0);
    vDoors.forEach(({ dir, tip }, i) => {
      const by = vBase + i * 24;
      doorsLayer.push(
        '<g class="wd-door" data-room="' + id + '" data-dir="' + dir + '"' + (muted ? ' opacity="0.5"' : '') + ' style="cursor:pointer">' +
        '<title>' + mapXml(tip) + '</title>' +
        '<rect x="' + (x - 24) + '" y="' + (by - 15) + '" width="48" height="22" rx="11" fill="#fffdf6" stroke="#8a7c62" stroke-width="1.4" stroke-dasharray="3 3"/>' +
        '<text x="' + x + '" y="' + (by + 1) + '" font-size="13" fill="#8a7c62">' + (dir === 'up' ? '↑ ?' : '↓ ?') + '</text>' +
        '</g>');
    });

    topLayer.push(...markers);

    // 展开态：可折叠分支的入口挂一颗小小 [-]（点一下收起这一支）。
    if (!muted && outerCandRoots.has(id)) {
      topLayer.push(
        '<g class="map-branch-toggle" data-root="' + id + '" style="cursor:pointer">' +
        '<title>收起这一支（房间里没人时可折）</title>' +
        '<rect x="' + (x - 94) + '" y="' + (y - 31 - 10) + '" width="16" height="16" rx="4" fill="#fffdf6" stroke="#526761" stroke-width="1.2"/>' +
        '<text x="' + (x - 86) + '" y="' + (y - 31 + 2) + '" font-size="14" font-weight="700" fill="#526761">−</text>' +
        '</g>');
    }
  }

  // 折叠态：原入口位置只留一枚 +N 间 的虚线胶囊。
  for (const c of folded) {
    const p = spots[c.root];
    let doorSum = 0;
    for (const m of c.members) doorSum += (table[m]?.doors?.length ?? 0);
    const label = '+' + c.members.size + ' 间' + (doorSum ? ' · ?×' + doorSum : '');
    const cw = 22 + Array.from(label).length * 13;
    topLayer.push(
      '<g class="map-branch-pill" data-root="' + c.root + '" style="cursor:pointer">' +
      '<title>展开这一支（' + c.members.size + ' 间）</title>' +
      '<rect x="' + (p.x - cw / 2) + '" y="' + (p.y - 13) + '" width="' + cw + '" height="26" rx="13" fill="#fffdf6" stroke="#8a7c62" stroke-width="1.4" stroke-dasharray="4 4"/>' +
      '<text x="' + p.x + '" y="' + (p.y + 5) + '" font-size="14" fill="#5b5343">' + mapXml(label) + '</text>' +
      '</g>');
  }

  const width = (maxX - minX) + 320;
  const height = (maxY - minY) + 200;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-8 -8 ' + width + ' ' + height + '" width="100%" height="100%" role="img" aria-label="世界地图" text-anchor="middle" fill="#172f35">' +
    routes.join('') + doorsLayer.join('') + roomLayer.join('') + topLayer.join('') + compassSvg(width - 56, 56, 24) + '</svg>';
}

let mapDialog = null;
let mapFloor = null;
let mapMode = 'map';   // 'map' 世界地图 ｜ 'layout' 地点布局
let mapFocus = null;    // 下钻到哪一间屋
let mapZone = null;     // 这间屋看的是哪一区域（一楼／楼上／地窖…）
let mapZoneRoom = null; // 区域是跟着屋走的，换屋就重置

// 三层：地图点房间 → 这间屋的九宫格 → 点一块看细节。
const SPOT_SLOTS = ['nw', 'n', 'ne', 'w', 'c', 'e', 'sw', 's', 'se'];
const SPOT_SLOT_LABEL = { nw: '西北', n: '北', ne: '东北', w: '西', c: '中', e: '东', sw: '西南', s: '南', se: '东南' };

// 每块的位置是后端生成时给的 x / y（0~1）。这边只照着画，不自己排格、不自己猜。

// 点一块：另开一张小窗，不占地图本体的位置；能拖，位置按 'spot' 记着。
let spotFloat = null;

function closeSpotFloat() {
  if (!spotFloat) return;
  spotFloat.remove();
  spotFloat = null;
  window.removeEventListener('pointerdown', onSpotOutside, true);
}

function onSpotOutside(event) {
  if (!spotFloat) return;
  if (event.target.closest('.wd-spot-float') || event.target.closest('.wd-pin')) return;
  closeSpotFloat();
}

function showSpotFloat(spot, room, pin) {
  if (!spot) return;
  closeSpotFloat();
  const who = Array.isArray(spot.who) ? spot.who.filter(Boolean) : [];
  const sheet = el('section', 'wd-sheet wd-spot-float');
  const head = el('div', 'wd-sheet-head');
  head.append(el('h3', 'wd-sheet-title', spot.name || '这一块'));
  const close = el('button', 'wd-btn wd-detail-close', '收起');
  close.type = 'button';
  close.addEventListener('click', closeSpotFloat);
  head.append(close);

  const body = el('div', 'wd-spot-body');
  body.append(el('div', 'wd-detail-dir', '在「' + (room?.name ?? '') + '」的' + (SPOT_SLOT_LABEL[spot.dir] ?? '一角')));
  body.append(el('div', 'wd-detail-note', spot.note || '没有更多记录了。'));
  const whoLine = el('div', 'wd-detail-who', who.length ? '这儿有：' : '这会儿没人。');
  for (const name of who) whoLine.append(el('span', 'wd-lay-chip', name));
  body.append(whoLine);
  body.append(el('div', 'wd-detail-tip',
    'GM 手记：落脚 ' + (who[0] || '名字') + ' ' + (spot.name || '') + ' ／ 方位 ' + (room?.name ?? '') + ' ' + (spot.name || '') + ' 北'));
  sheet.append(head, body);

  // 先挂上去量尺寸，再摆到点的那块旁边；右边放不下就摆左边，四边留 8px
  sheet.style.visibility = 'hidden';
  document.body.append(sheet);
  const size = sheet.getBoundingClientRect();
  const rect = pin?.getBoundingClientRect();
  let left = rect ? rect.right + 12 : (window.innerWidth - size.width) / 2;
  let top = rect ? rect.top : 120;
  if (rect && left + size.width > window.innerWidth - 8) left = rect.left - size.width - 12;
  left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - size.width - 8));
  top = Math.min(Math.max(8, top), Math.max(8, window.innerHeight - size.height - 8));
  sheet.style.left = left + 'px';
  sheet.style.top = top + 'px';
  sheet.style.visibility = '';
  makeDraggable(sheet, head, 'spot');
  spotFloat = sheet;
  window.addEventListener('pointerdown', onSpotOutside, true);
  if (pin) pin.classList.add('is-open');
}

function renderLayoutHtml({ rooms, focusId, hereId, me } = {}) {
  const list = Array.isArray(rooms) ? rooms : [];
  if (!list.length) return '<div class="wd-layout"><div class="wd-layout-empty">正在读这一局的房间…</div></div>';
  const focus = list.find(r => r.id === focusId) ?? list.find(r => r.id === hereId) ?? list[0];
  const spots = Array.isArray(focus.spots) ? focus.spots : [];

  // 一间屋再分区域：一楼 / 楼上 / 地窖。块多了就靠它把九宫格拆成几盘，不摊成一地。
  const groups = [];
  for (const spot of spots) {
    const zone = spot.zone || '一楼';
    const hit = groups.find(g => g.zone === zone);
    if (hit) hit.spots.push(spot); else groups.push({ zone, spots: [spot] });
  }
  // 停在哪一片：手动切过的优先；没切过就停在“我在的那片”，再不行停第一片。
  const mine = groups.find(g => g.spots.some(s => Array.isArray(s.who) && me && s.who.includes(me)));
  const zone = groups.some(g => g.zone === mapZone) ? mapZone : (mine?.zone ?? groups[0]?.zone ?? '');
  mapZone = zone;

  const nav = '<div class="wd-layout-nav"><span class="wd-crumb">地点 › ' + mapXml(focus.name) + '</span>' +
    (focus.id === hereId ? '<span class="wd-here-tag">你在这</span>' : '') +
    '<button type="button" class="wd-btn wd-back-map">← 回地图</button></div>';

  let grid;
  if (!spots.length) {
    grid = '<div class="wd-layout-empty">这间屋还没分过块。想让吧台、窗边、几间客房各占一块，让 GM 记一句：<b>布局 ' + mapXml(focus.name) + ' 加 窗边 东 靠窗那张桌</b></div>';
  } else {
    let tabs = '';
    if (groups.length > 1) {
      tabs = '<div class="wd-zones">' + groups.map(g =>
        '<button type="button" class="wd-zone-chip' + (g.zone === zone ? ' is-on' : '') + '" data-zone="' + mapXml(g.zone) + '">' +
        mapXml(g.zone) + ' · ' + g.spots.length + '</button>').join('') + '</div>';
    }
    const active = groups.find(g => g.zone === zone) ?? groups[0];
    // 坐标是后端给的（0~1，左上角原点），这边只换算成百分比，不重排。
    const pins = active.spots.map(spot => {
      const x = typeof spot.x === 'number' ? Math.min(1, Math.max(0, spot.x)) : 0.5;
      const y = typeof spot.y === 'number' ? Math.min(1, Math.max(0, spot.y)) : 0.5;
      const who = Array.isArray(spot.who) ? spot.who.filter(Boolean) : [];
      // 留一圈边距，0 和 1 也不会把卡片切在纸外面
      const pos = ' style="left:' + (8 + x * 84).toFixed(2) + '%;top:' + (10 + y * 80).toFixed(2) + '%"';
      return '<button type="button" class="wd-pin' + (me && who.includes(me) ? ' has-me' : '') + '" data-spot="' + mapXml(spot.id) + '"' + pos + '>' +
        '<span class="wd-pin-name">' + mapXml(spot.name) + '</span>' +
        (who.length ? '<span class="wd-pin-who">' + who.map(w => '<span class="wd-lay-chip">' + mapXml(w) + '</span>').join('') + '</span>' : '') +
        (spot.note ? '<span class="wd-pin-dot" title="' + mapXml(spot.note) + '">·</span>' : '') +
        '</button>';
    }).join('');
    // 平面图底下垫一层这间屋的底图（很淡，别抢字的戏）
    const under = bgRooms?.has(focus.id)
      ? '<div class="wd-floor-bg" style="background-image:url(\'' + bgUrl(focus.id) + '\')"></div>'
      : '';
    grid = tabs + '<div class="wd-floor">' + under + pins + '</div>';
  }

  const others = list.filter(r => r.id !== focus.id && (r.spots ?? []).length)
    .map(r => {
      const zones = new Set((r.spots ?? []).map(s => s.zone || '一楼'));
      const tag = zones.size > 1 ? ' · ' + zones.size + ' 层' : '';
      return '<button type="button" class="wd-room-chip" data-room="' + mapXml(r.id) + '">' + mapXml(r.name) + ' · ' + r.spots.length + ' 块' + tag + ' ▸</button>';
    })
    .join('');

  return '<div class="wd-layout">' + nav +
    '<div class="wd-layout-body"><div class="wd-layout-grid-wrap">' + grid + '</div>' +
    '</div>' +
    (others ? '<div class="wd-layout-others"><span class="wd-others-label">别的屋</span>' + others + '</div>' : '') +
    '<div class="wd-layout-hint">GM 手记示例　布局 ' + mapXml(focus.name) + ' 加 窗边 东 靠窗那张桌 ／ 方位 ' + mapXml(focus.name) + ' 窗边 北</div></div>';
}

// 平台存的 view 是上一轮结算那一刻的；老对局里没有 rooms，布局页就成了空壳。
// 快照里没有，就向插件要一份现算的，按 对局 + seq 缓存。
let liveRooms = null;
let liveRoomsKey = '';
let liveRoomsState = '';

function roomsFor(view, then) {
  const snap = view?.board?.rooms;
  if (Array.isArray(snap) && snap.length) return snap;
  const key = (latest?.match?.id ?? '') + ':' + (view?.seq ?? 0);
  if (liveRooms && liveRoomsKey === key) return liveRooms;
  if (liveRoomsState === key) return [];
  liveRoomsState = key;
  postGame('layout', { matchId: latest?.match?.id ?? '' })
    .then(data => {
      if (Array.isArray(data.rooms)) { liveRooms = data.rooms; liveRoomsKey = key; then?.(); }
      else liveRoomsState = '';
    })
    .catch(() => { liveRoomsState = ''; });
  return [];
}

// —— 世界地图上的门：确认气泡（贴在虚框旁边，不一点就交回合）——
let doorAskEl = null;
let doorAskOutside = null;
let mapFlash = null;
let mapSayTimer = null;

function closeDoorAsk() {
  if (doorAskOutside) { document.removeEventListener('pointerdown', doorAskOutside, true); doorAskOutside = null; }
  if (doorAskEl) { doorAskEl.remove(); doorAskEl = null; }
}

// 把地图顶上那句「此处：…」临时改成提示，1.8 秒后自己变回去。
function mapSay(text) {
  const here = mapDialog?.querySelector('.wd-map-here');
  if (!here) return;
  const back = here.textContent;
  here.textContent = text;
  clearTimeout(mapSayTimer);
  mapSayTimer = setTimeout(() => { if (here.isConnected) here.textContent = back; }, 1800);
}

function showDoorAsk(anchor, dir, name) {
  closeDoorAsk();
  const bubble = el('div', 'wd-door-ask');
  const text = el('span', 'wd-door-ask-text', '推开「' + name + '」？');
  const yes = el('button', 'wd-btn wd-door-ask-yes', '确认');
  const no = el('button', 'wd-btn wd-door-ask-no', '算了');
  yes.type = 'button';
  no.type = 'button';
  no.addEventListener('click', closeDoorAsk);
  yes.addEventListener('click', async () => {
    const match = latest?.match;
    if (!match?.id) { closeDoorAsk(); return; }
    yes.disabled = true;
    text.textContent = '提交中…';
    try {
      await stageAction(match, { action: 'door-' + dir });
      closeDoorAsk();
    } catch (error) {
      text.textContent = '没交上：' + (error?.message || error);
      yes.disabled = false;
    }
  });
  bubble.append(text, yes, no);
  bubble.style.visibility = 'hidden';
  document.body.append(bubble);
  const box = bubble.getBoundingClientRect();
  const part = (anchor?.querySelector?.('rect') ?? anchor)?.getBoundingClientRect?.();
  if (part) {
    let left = part.right + 10;
    let top = part.top + part.height / 2 - box.height / 2;
    if (left + box.width > window.innerWidth - 8) left = part.left - box.width - 10;
    bubble.style.left = Math.max(8, Math.min(left, window.innerWidth - box.width - 8)) + 'px';
    bubble.style.top = Math.max(8, Math.min(top, window.innerHeight - box.height - 8)) + 'px';
  } else {
    bubble.style.left = Math.max(8, (window.innerWidth - box.width) / 2) + 'px';
    bubble.style.top = '120px';
  }
  bubble.style.visibility = '';
  doorAskEl = bubble;
  doorAskOutside = (event) => {
    if (event.target === bubble || bubble.contains(event.target)) return;
    if (event.target.closest?.('.wd-door')) return;
    closeDoorAsk();
  };
  document.addEventListener('pointerdown', doorAskOutside, true);
}

function refreshMap() {
  if (!mapDialog) return;
  if (doorAskEl) closeDoorAsk();
  const { scene, view } = latest;
  const players = Array.isArray(view.players) ? view.players : [];
  const currentRoom = scene.room?.id ?? players[view.current]?.room;
  const positions = Object.fromEntries(players
    .filter(player => typeof player?.name === 'string' && player.room)
    .map(player => [player.name, player.room]));
  const spec = scene.worldRooms ?? scene.rooms ?? (scene.room ? [scene.room] : []);
  const table = mapTable(spec);
  const layer = layerOf(table);
  const floors = mapFloors(table);
  const hereLayer = layer[currentRoom] ?? 0;
  if (mapFloor === null || !floors.includes(mapFloor)) {
    mapFloor = floors.includes(hereLayer) ? hereLayer : floors[0];
  }
  const roomName = table[currentRoom]?.name ?? scene.room?.name ?? '未知';

  const bar = mapDialog.querySelector('.wd-map-floors');
  if (bar) {
    bar.innerHTML = '';
    for (const n of floors) {
      const doorCount = Object.values(table).filter(r => (r.z ?? 0) === n).reduce((sum, r) => sum + (r.doors?.length ?? 0), 0);
      const layerText = layerLabel(n) + (doorCount ? ' · ' + doorCount + '扇未探明' : '');
      const btn = el('button', 'wd-map-floor' + (n === mapFloor ? ' is-on' : ''), layerText);
      btn.type = 'button';
      const who = players.filter(player => player?.room && (layer[player.room] ?? 0) === n).map(player => player.name);
      if (who.length) btn.title = layerLabel(n) + '：' + who.join('、');
      if (who.length && n !== mapFloor) btn.append(el('span', 'wd-map-dot', '●'));
      btn.addEventListener('click', () => { mapFloor = n; refreshMap(); });
      bar.append(btn);
    }
  }

  const modeBar = mapDialog.querySelector('.wd-map-modebar');
  if (modeBar) {
    modeBar.replaceChildren();
    modeBar.append(el('span', 'wd-map-mode-cap', '显示'));
    for (const on of [false, true]) {
      const b = el('button', 'wd-map-mode' + (mapFoldState.compactMode === on ? ' is-on' : ''), on ? '精简' : '全览');
      b.type = 'button';
      b.title = on ? '收掉没人的死胡同分支和门' : '全部展开';
      b.addEventListener('click', () => {
        if (mapFoldState.compactMode === on) return;
        mapFoldState.compactMode = on;
        if (on) { mapFoldState.unfoldedDoorRooms.clear(); mapFoldState.foldAll = true; }
        else { mapFoldState.foldedBranches.clear(); }
        refreshMap();
      });
      modeBar.append(b);
    }
  }
  const here = mapDialog.querySelector('.wd-map-here');
  const chart = mapDialog.querySelector('.wd-map-chart');
  const floorsBar = mapDialog.querySelector('.wd-map-floors');
  const tabsEl = mapDialog.querySelector('.wd-map-tabs');
  if (tabsEl) tabsEl.querySelectorAll('.wd-map-tab').forEach(b => b.classList.toggle('is-on', b.dataset.mode === mapMode));

  if (mapMode === 'layout') {
    if (floorsBar) floorsBar.hidden = true;
    if (modeBar) modeBar.hidden = true;
    const rooms = roomsFor(view, () => { if (mapDialog && mapMode === 'layout') refreshMap(); });
    const zoneRoom = mapFocus || currentRoom;
    if (mapZoneRoom !== zoneRoom) { mapZone = null; mapZoneRoom = zoneRoom; }
    const focus = rooms.find(r => r.id === zoneRoom) ?? rooms.find(r => r.id === currentRoom) ?? rooms[0];
    if (here) here.textContent = focus ? '看：' + focus.name : '';
    chart.innerHTML = renderLayoutHtml({ rooms, focusId: mapFocus || currentRoom, hereId: currentRoom, me: players[0]?.name ?? '' });

    const back = chart.querySelector('.wd-back-map');
    if (back) back.addEventListener('click', () => { mapMode = 'map'; mapFocus = null; refreshMap(); });
    chart.querySelectorAll('.wd-zone-chip[data-zone]').forEach(btn => {
      btn.addEventListener('click', () => { mapZone = btn.dataset.zone; refreshMap(); });
    });
    chart.querySelectorAll('.wd-room-chip[data-room]').forEach(btn => {
      btn.addEventListener('click', () => { mapFocus = btn.dataset.room; refreshMap(); });
    });
    chart.querySelectorAll('.wd-pin[data-spot]').forEach(pin => {
      pin.addEventListener('click', () => {
        const opened = pin.classList.contains('is-open');
        chart.querySelectorAll('.wd-pin.is-open').forEach(p => p.classList.remove('is-open'));
        if (opened) { closeSpotFloat(); return; }
        const room = rooms.find(r => r.id === (mapFocus || currentRoom)) ?? focus;
        const spot = (room?.spots ?? []).find(x => x.id === pin.dataset.spot);
        showSpotFloat(spot, room, pin);
      });
    });
    return;
  }
  if (floorsBar) floorsBar.hidden = false;
  if (modeBar) modeBar.hidden = false;
  here.textContent = '此处：' + roomName;
  chart.innerHTML = renderMapFloor({ currentRoom, positions, rooms: spec, floor: mapFloor, flash: mapFlash });
  // 折起来的门（?×N）点开；收起分支的 [-] 与展开的胶囊。
  chart.querySelectorAll('g.map-door-cluster[data-room]').forEach(g => {
    g.addEventListener('click', (event) => {
      event.stopPropagation();
      mapFoldState.unfoldedDoorRooms.add(g.getAttribute('data-room'));
      refreshMap();
    });
  });
  chart.querySelectorAll('g.map-branch-toggle[data-root]').forEach(g => {
    g.addEventListener('click', (event) => {
      event.stopPropagation();
      mapFoldState.foldedBranches.add(g.getAttribute('data-root'));
      refreshMap();
    });
  });
  chart.querySelectorAll('g.map-branch-pill[data-root]').forEach(g => {
    g.addEventListener('click', (event) => {
      event.stopPropagation();
      mapFoldState.foldedBranches.delete(g.getAttribute('data-root'));
      refreshMap();
    });
  });
  // 没探明的门：不在你这间屋只提示；在你这间屋且轮到你，才弹确认气泡（不一点就交回合）。
  chart.querySelectorAll('g.wd-door[data-room]').forEach(g => {
    g.style.cursor = 'pointer';
    g.addEventListener('click', (event) => {
      event.stopPropagation();
      const roomId = g.getAttribute('data-room');
      const dir = g.getAttribute('data-dir');
      const me = players.find(p => p?.role === 'human');
      if (!me || me.room !== roomId) { mapSay('那扇门不在你所在的房间。'); return; }
      if (!isMyTurn()) { mapSay('现在轮到同伴走，等轮到你再去推门。'); return; }
      const door = (table[roomId]?.doors ?? []).find(item => item.dir === dir);
      showDoorAsk(g, dir, door?.name || '门');
    });
  });
  // 跨层角标：只换楼层看一眼，不消耗回合；落到那层后给目标房间闪一下。
  chart.querySelectorAll('g.wd-stairs[data-goto]').forEach(g => {
    g.style.cursor = 'pointer';
    g.addEventListener('click', (event) => {
      event.stopPropagation();
      const to = g.getAttribute('data-goto');
      if (!Object.hasOwn(layer, to)) return;
      mapFloor = layer[to];
      mapFlash = { id: to, at: Date.now() };
      refreshMap();
      setTimeout(() => {
        if (mapFlash && mapFlash.id === to && mapDialog) { mapFlash = null; refreshMap(); }
      }, 1500);
    });
  });
  // 点地图上的房间：下钻到那间屋的九宫格。
  chart.querySelectorAll('g.wd-room[data-room]').forEach(group => {
    group.style.cursor = 'pointer';
    group.addEventListener('click', () => {
      mapFocus = group.getAttribute('data-room');
      mapMode = 'layout';
      refreshMap();
    });
  });
}

function closeMap() {
  if (!mapDialog) return;
  closeSpotFloat();
  if (doorAskEl) closeDoorAsk();
  mapDialog.remove();
  mapDialog = null;
  mapMode = 'map';
  mapFocus = null;
  mapZone = null;
  mapZoneRoom = null;
}

function toggleMap() {
  if (mapDialog) return closeMap();
  if (!latest?.root.isConnected || latest.preview) return;
  const mask = el('div', 'wd-sheet-mask');
  mask.id = 'wd-map';
  mask.setAttribute('aria-label', '世界地图');
  mask.addEventListener('click', (event) => { if (event.target === mask) closeMap(); });

  const sheet = el('div', 'wd-sheet wd-map-sheet');
  const head = el('div', 'wd-sheet-head wd-map-head');
  head.append(el('h3', 'wd-sheet-title', '世界地图'), el('span', 'wd-map-here'));
  const close = el('button', 'wd-btn', '收起');
  close.type = 'button';
  close.title = '关闭地图（M / Esc）';
  close.addEventListener('click', closeMap);
  head.append(close);

  const tabs = el('div', 'wd-map-tabs');
  for (const [mode, label] of [['map', '世界地图'], ['layout', '地点布局']]) {
    const t = el('button', 'wd-map-tab' + (mapMode === mode ? ' is-on' : ''), label);
    t.type = 'button';
    t.dataset.mode = mode;
    t.addEventListener('click', () => {
      mapMode = mode;
      tabs.querySelectorAll('.wd-map-tab').forEach(b => b.classList.toggle('is-on', b === t));
      refreshMap();
    });
    tabs.append(t);
  }
  const bar = el('div', 'wd-map-toolbar');
  bar.append(tabs, el('div', 'wd-map-floors'), el('div', 'wd-map-modebar'));
  sheet.append(head, bar, el('div', 'wd-map-chart'));
  makeDraggable(sheet, head, 'map');
  mask.append(sheet);
  mapDialog = mask;
  refreshMap();
  document.body.append(mask);
}

function escClose(event) {
  if (event.key !== 'Escape') return;
  if (settingsOverlay) {
    event.preventDefault();
    closeSettingsOverlay();
    return;
  }
  if (spotFloat) {
    event.preventDefault();
    closeSpotFloat();
    return;
  }
  if (doorAskEl) {
    event.preventDefault();
    closeDoorAsk();
    return;
  }
  if (mapDialog) {
    event.preventDefault();
    closeMap();
    return;
  }
  if (sheetMask || settingsMask || journalMask) {
    closeSheet();
    closeSettings();
    closeJournal();
    return;
  }
  if (galleryMask) {
    event.preventDefault();
    closeGallery();
  }
}

// —— 全屏：只有一处入口（右上工具条），文字跟真实状态同步 ——
function syncFullButtons() {
  const on = Boolean(document.fullscreenElement);
  document.querySelectorAll('button[data-wd-full]').forEach((b) => {
    b.textContent = on ? '退出全屏' : '全屏';
  });
}
async function toggleFullscreen(btn) {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (error) {
    if (btn) btn.textContent = '全屏被拦了';
    return;
  }
  syncFullButtons();
}
if (typeof document !== 'undefined' && !window.__wdFullWatcher) {
  window.__wdFullWatcher = true;
  document.addEventListener('fullscreenchange', syncFullButtons);
}

// —— 右上工具条：看全文 / 日志 / 地图 / 全屏 / 局内 ——
function toolsBar(withSheet, withJournal = false) {
  const tools = el('div', 'wd-tools');
  if (withSheet) {
    const sheetBtn = el('button', 'wd-btn', '看全文');
    sheetBtn.type = 'button';
    sheetBtn.addEventListener('click', openSheet);
    tools.append(sheetBtn);
  }
  if (withJournal) {
    const journalBtn = el('button', 'wd-btn', '日志');
    journalBtn.type = 'button';
    journalBtn.title = '世界观、当前所在、已知线索和同行的人（快捷键 J）';
    journalBtn.addEventListener('click', openJournal);
    tools.append(journalBtn);
  }
  const mapBtn = el('button', 'wd-btn', '地图');
  mapBtn.type = 'button';
  mapBtn.title = '查看世界地图（快捷键 M）';
  mapBtn.addEventListener('click', toggleMap);
  tools.append(mapBtn);
  const fullBtn = el('button', 'wd-btn', document.fullscreenElement ? '退出全屏' : '全屏');
  fullBtn.type = 'button';
  fullBtn.dataset.wdFull = '1';
  fullBtn.title = '把整页铺满，按 Esc 退出';
  fullBtn.addEventListener('click', () => toggleFullscreen(fullBtn));
  tools.append(fullBtn);

  const setBtn = el('button', 'wd-btn', '局内');
  setBtn.type = 'button';
  setBtn.title = '收局 · 存个点 · 尺度 · 人格 · GM 手记';
  setBtn.dataset.wdRound = '1';
  setBtn.addEventListener('click', () => {
    openSettings();
    settingsMask?.querySelector('.wd-end')?.scrollIntoView({ block: 'nearest' });
  });
  tools.append(setBtn);
  return tools;
}

async function postGame(route, body) {
  const response = await fetch(BASE + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw Error(data.error || ('HTTP ' + response.status));
  return data;
}

const npcNames = {
  marta_innkeeper: '玛塔', sera_stranger: '瑟拉', tobias_blacksmith: '托比亚斯',
  elder_morris: '莫里斯长老', captain_aldric: '奥德里克队长',
};

// 形象图放大：抽屉那张缩略图太小，点开铺到屏幕中间；点空白、按 Esc 关。
function openPortraitView(name) {
  const mask = el('div', 'wd-sheet-mask wd-portrait-mask');
  const box = el('figure', 'wd-portrait-big');
  const img = el('img');
  img.alt = name + '的形象图';
  img.src = BASE + 'portrait.png?who=' + encodeURIComponent(name);
  const closeBtn = el('button', 'wd-btn wd-portrait-close', '收起');
  closeBtn.type = 'button';
  box.append(closeBtn, img, el('figcaption', '', name + ' · 点图、点空白或按 Esc 收起'));
  mask.append(box);
  const close = () => {
    mask.remove();
    window.removeEventListener('keydown', onKey, true);
  };
  const onKey = event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      close();
    }
  };
  mask.addEventListener('click', event => {
    if (event.target === mask || event.target === img) close();
  });
  closeBtn.addEventListener('click', close);
  window.addEventListener('keydown', onKey, true);
  document.body.append(mask);
}

let settingsMask = null;

function closeSettings() {
  if (settingsMask) settingsMask.remove();
  settingsMask = null;
}

function openSettings() {
  closeSettings();
  const mask = el('div', 'wd-drawer-mask');
  mask.addEventListener('click', event => {
    if (event.target === mask) closeSettings();
  });

  const drawer = el('aside', 'wd-drawer');
  const head = el('div', 'wd-drawer-head');
  head.append(el('h3', 'wd-drawer-title', '局内'));
  const close = el('button', 'wd-btn', '收起');
  close.type = 'button';
  close.addEventListener('click', closeSettings);
  head.append(close);
  drawer.append(head);

  // 四、GM 手记：你可以临时改世界，不消耗回合、不惊动裁判。
  const gmSec = el('section', 'wd-drawer-sec wd-gm-note');
  gmSec.append(el('div', 'wd-drawer-label', 'GM 手记'));
  gmSec.append(el('p', 'wd-drawer-hint',
    '你可以临时当 GM：给道具、改血、记线索、让 NPC 说一句、补一段场面、自己开一间屋。不消耗回合，也不惊动裁判。写法：道具 <名字> 铁项圈 ／ 血 <名字> +5 ／ 线索 木马=托比亚斯削的 ／ NPC 玛塔 门口有人吗 ／ 场面 天边起了雷 ／ 造房间 back_alley 后巷 窄巷的尽头被钉死了 ／ 传送 <名字> 房间名 ／ 拿走 <名字> 手。分类写法如「给 <名字> 铜铃｜纪念物｜能唤来旧友｜携带」。可选工具、消耗、线索物、纪念物、杂物。最后的「携带」可省略，仅纪念物可用。'));
  const gmInput = document.createElement('input');
  gmInput.type = 'text';
  gmInput.className = 'wd-gm-input';
  gmInput.placeholder = '给 ' + seatNamesOf(latest?.view).whale + ' 铜铃｜纪念物｜能唤来旧友｜携带';
  gmInput.spellcheck = false;
  gmSec.append(gmInput);
  const gmRow = el('div', 'wd-drawer-row');
  const gmSend = el('button', 'wd-btn wd-btn-main', '记下这条');
  gmSend.type = 'button';
  const gmHelp = el('button', 'wd-btn', '帮助');
  gmHelp.type = 'button';
  gmRow.append(gmSend, gmHelp);
  gmSec.append(gmRow);
  const gmStatus = el('div', 'wd-persona-status', '');
  gmSec.append(gmStatus);
  const gmList = el('div', 'wd-gm-log', '');
  const paintNotes = notes => {
    gmList.textContent = '';
    for (const note of [...(notes ?? [])].filter(t => !String(t).startsWith('写法：')).slice(-4).reverse()) {
      gmList.append(el('div', 'wd-gm-line', note));
    }
  };
  paintNotes(latest?.view?.board?.gmNotes);
  gmSec.append(gmList);

  // 写法清单：只读，不写存档、不进事件流。点一次展开，再点收起。
  let helpBox = null;
  gmHelp.addEventListener('click', async () => {
    if (helpBox && helpBox.isConnected) { helpBox.remove(); helpBox = null; return; }
    gmStatus.textContent = '取写法清单…';
    try {
      const data = await postGame('gm/help', {});
      const text = String(data.help ?? '');
      if (!text) throw Error('没拿到写法清单');
      helpBox = el('div', 'wd-gm-help');
      const lines = text.replace(/^写法：/, '').split(/[／|]/).map(t => t.trim()).filter(Boolean);
      for (const line of lines) helpBox.append(el('div', 'wd-gm-help-line', line));
      gmStatus.textContent = '';
      gmList.before(helpBox);
    } catch (error) {
      gmStatus.textContent = '取不到写法清单：' + (error?.message || error);
    }
  });

  const sendGm = async text => {
    const body = text.trim();
    if (!body) { gmStatus.textContent = '先写一句要改什么。'; return; }
    gmSend.disabled = true;
    gmStatus.textContent = '提交中…';
    const data = await submitFree({ action: 'gmnote', payload: body.slice(0, 160) }, gmStatus, '记下了。');
    if (data) {
      gmInput.value = '';
      const notes = data?.active?.view?.board?.gmNotes;
      if (Array.isArray(notes)) paintNotes(notes);
      gmStatus.textContent = '记下了。';
    }
    gmSend.disabled = false;
  };
  gmSend.addEventListener('click', () => sendGm(gmInput.value));
  gmInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendGm(gmInput.value); }
  });
  drawer.append(gmSec);

  // 五、收局由真人确认
  const endSec = el('section', 'wd-drawer-sec wd-end');
  endSec.append(el('div', 'wd-drawer-label', '收局'));
  endSec.append(el('p', 'wd-drawer-hint', '由你决定何时收局。收局后可以查看团队总结和回放。'));
  const judgeRow = el('label', 'wd-drawer-row wd-end-judge');
  const judgeBox = document.createElement('input');
  judgeBox.type = 'checkbox';
  judgeRow.append(judgeBox, el('span', 'wd-end-judge-text', '照剧本判定成败收尾（不勾就是直接散）'));
  endSec.append(judgeRow);
  const endRow = el('div', 'wd-drawer-row');
  const endBtn = el('button', 'wd-btn wd-btn-main', '结束这一局');
  endBtn.type = 'button';
  endRow.append(endBtn);
  endSec.append(endRow);
  const restartRow = el('div', 'wd-drawer-row');
  const restartBtn = el('button', 'wd-btn', '收局并重开一局');
  restartBtn.type = 'button';
  restartRow.append(restartBtn);
  endSec.append(restartRow);
  const endStatus = el('div', 'wd-persona-status', '');
  endSec.append(endStatus);
  drawer.append(endSec);

  // 六、存个点：整份 state 抄到 data/saves/，之后在门厅「存档 → 存档位」里挑它重开。
  const snapSec = el('section', 'wd-drawer-sec wd-snap-sec');
  snapSec.append(el('div', 'wd-drawer-label', '存个点'));
  snapSec.append(el('p', 'wd-drawer-hint', '把这一局此刻整份抄下来：轮次、线索、任务、背包、称号、记忆都带上。之后在门厅的「存档 → 存档位」里挑它，就能拿那一刻另开一桌；原来这局不受影响，同一份也能读好几次（各走各的分支）。'));
  const snapRow = el('div', 'wd-drawer-row');
  const snapName = document.createElement('input');
  snapName.type = 'text';
  snapName.className = 'wd-snap-name';
  snapName.maxLength = 60;
  snapName.placeholder = '起个名（不填就用「世界 · 剧本 · 第几轮」）';
  const snapBtn = el('button', 'wd-btn wd-btn-main', '存个点');
  snapBtn.type = 'button';
  snapRow.append(snapName, snapBtn);
  snapSec.append(snapRow);
  const snapStatus = el('div', 'wd-persona-status', '');
  snapSec.append(snapStatus);
  snapBtn.addEventListener('click', async () => {
    if (snapBtn.dataset.busy === '1') return;
    snapBtn.dataset.busy = '1';
    snapBtn.disabled = true;
    snapStatus.textContent = '正在抄这一份…';
    try {
      const out = await postGame('saves/snapshot', { matchId: latest?.match?.id, label: snapName.value.trim() });
      snapStatus.textContent = '存好了：' + (out.label || '') + '。门厅「存档 → 存档位」里能读到。';
      snapName.value = '';
    } catch (error) {
      snapStatus.textContent = '没存上：' + (error?.message || error);
    } finally {
      snapBtn.dataset.busy = '';
      snapBtn.disabled = false;
    }
  });
  drawer.append(snapSec);

  if (!isMyTurn()) {
    endBtn.disabled = true;
    endStatus.textContent = '轮到你的时候才能收局（现在轮到另一位）。';
  }
  endBtn.addEventListener('click', async () => {
    if (endBtn.dataset.armed !== '1') {
      endBtn.dataset.armed = '1';
      endBtn.textContent = '再点一次，真收？';
      endStatus.textContent = judgeBox.checked
        ? '会请裁判照剧本判个成败，再收。'
        : '这一局会直接散掉，不做判定。';
      return;
    }
    endBtn.dataset.armed = '0';
    endBtn.disabled = true;
    endBtn.textContent = '正在收…';
    endStatus.textContent = judgeBox.checked ? '裁判正在写结尾，等一会儿…' : '正在收局…';
    // 走 free 通道，平台只认存档里已经有的动作 id，不用去改核心校验
    const action = { action: 'finish', ...(judgeBox.checked ? { payload: 'verdict' } : {}) };
    const ok = await submitFree(action, endStatus, judgeBox.checked
      ? '收局了：裁判在写结尾，写完页面会自己刷。'
      : '收局了：这一局散了，页面会自己刷。');
    if (!ok) {
      endBtn.disabled = false;
      endBtn.textContent = '结束这一局';
    } else {
      setTimeout(closeSettings, 900);
    }
  });

  if (!isMyTurn()) {
    restartBtn.disabled = true;
  }
  restartBtn.addEventListener('click', async () => {
    if (restartBtn.dataset.armed !== '1') {
      restartBtn.dataset.armed = '1';
      restartBtn.textContent = '再点一次：收局后自动开新的一桌';
      endStatus.textContent = judgeBox.checked
        ? '会照剧本判个成败收尾，等局后记录写完，再自动开同剧本的新桌。'
        : '直接收这一局，等局后记录写完，再自动开同剧本的新桌。';
      return;
    }
    restartBtn.dataset.armed = '0';
    restartBtn.disabled = true;
    endBtn.disabled = true;
    restartBtn.textContent = '正在重开…';
    const ok = await submitFree({ action: 'finish', ...(judgeBox.checked ? { payload: 'verdict' } : {}) }, endStatus,
      '收局了，等局后记录写完就开新桌…');
    if (!ok) {
      restartBtn.disabled = false;
      endBtn.disabled = false;
      restartBtn.textContent = '收局并重开一局';
      return;
    }
    await restartWhenFree(endStatus, restartBtn, endBtn);
  });

  // 搁置：走平台的 suspend，和「收局」不一样——不收局、不写局后感想，之后能接着玩。
  const suspendRow = el('div', 'wd-drawer-row');
  const suspendBtn = el('button', 'wd-btn', '搁置这一局（先去做别的）');
  suspendBtn.type = 'button';
  suspendRow.append(suspendBtn);
  endSec.insertBefore(suspendRow, endStatus);
  suspendBtn.addEventListener('click', async () => {
    if (suspendBtn.dataset.armed !== '1') {
      suspendBtn.dataset.armed = '1';
      suspendBtn.textContent = '再点一次：把这一局搁到一边';
      endStatus.textContent = '搁置不是收局：进度原样留着，之后在大厅「未完对局」里点「恢复对局」接着玩。';
      return;
    }
    suspendBtn.dataset.armed = '0';
    suspendBtn.disabled = true;
    endStatus.textContent = '正在搁置…';
    try {
      const match = latest?.match;
      if (!match?.id) throw Error('这一局还没开起来。');
      await tableCommand({ op: 'suspend', id: match.id, version: match.version });
      endStatus.textContent = '搁置了。回大厅能看见它，点「恢复对局」接着玩。';
      setTimeout(() => { location.href = '/plugins/games/lobby'; }, 900);
    } catch (error) {
      endStatus.textContent = '没搁置成：' + (error?.message || error);
      suspendBtn.disabled = false;
      suspendBtn.textContent = '搁置这一局（先去做别的）';
    }
  });

  // 收局和存个点提到最前：这两件是每局都要用的，不该压在抽屉最底下
  // 插在标题栏之后。插到 firstChild 前面会把「局内」这个标题挤到中间去。
  drawer.insertBefore(snapSec, drawer.children[1] ?? null);
  drawer.insertBefore(endSec, drawer.children[1] ?? null);
  mask.append(drawer);
  document.body.append(mask);
  settingsMask = mask;
  drawer.addEventListener('keydown', event => event.stopPropagation());
}

// —— 自由行动：先挑一个动词，后面接一句自己想干的 ——
// 补充描述在子插件暂存，平台只收到原动作编号。
const FREE_VERBS = [
  { id: 'look', label: '察看' },
  { id: 'listen', label: '听' },
  { id: 'move', label: '走' },
  { id: 'talk', label: '搭话' },
  { id: 'act', label: '动手' },
  { id: 'assist', label: '协助' },
  { id: 'free', label: '其它' },
  { id: 'wait', label: '等一等' },
];

// 只列这一盘真能交的动词：平台按 view.actions 校验，凭空多一个就会被判「这一步已失效」。
function freeVerbs(view) {
  const list = (view?.actions ?? []).map(item => item?.id).filter(id => typeof id === 'string');
  const has = id => list.includes(id);
  const hasPrefix = head => list.some(id => id.startsWith(head));
  return FREE_VERBS.filter(item => {
    if (item.id === 'move') return hasPrefix('move-');
    if (item.id === 'talk') return hasPrefix('talk-');
    if (item.id === 'act') return hasPrefix('act-') || hasPrefix('combat-attack-');
    return has(item.id);
  });
}
// 平台 0.1.15 起动作自带 payload，暂存槽撤了：一步直接交。
let submitting = false;
async function stageAction(match, { action = 'free', payload }) {
  if (submitting) throw Error('上一步还在提交，请稍候。');
  submitting = true;
  try {
    let current = match;
    for (let attempt = 0; ; attempt++) {
      if (!current.view?.board?.artKey) throw Error('缺少对局标识，请刷新棋盘。');
      const option = current.view.actions.find(item => item.id === action);
      if (!option) throw Error('棋盘已经变化，请刷新后重试。');
      // 升级前开的旧局，快照里没有 payload 声明：这一步先交纯动作，走完一步棋盘刷成新版就能带字。
      const accepts = option.payload?.type === 'text' || option.payload?.type === 'json';
      const stale = payload !== undefined && !accepts;
      try {
        const result = await lobbyAction(current, action, stale ? undefined : payload);
        return stale ? { ...(result ?? {}), __staleBoard: true } : result;
      } catch (error) {
        // 页面拿着的快照旧了（连写两条、刚被平台推着刷过），重取一次当前盘面再交，交完就算数。
        if (attempt >= 1 || !/变化|失效|版本|刷新|不一致/.test(String(error?.message ?? ''))) throw error;
        const fresh = await tableCommand().catch(() => null);
        const active = fresh?.active;
        if (!active || active.id !== current.id || active.finished) throw error;
        current = active;
        if (latest) latest.match = active;
      }
    }
  } finally {
    submitting = false;
  }
}

async function submitFree(step, status, doneText) {
  const match = latest?.match;
  if (!match?.id || match.version === undefined) {
    status.textContent = '这一局还没开起来，交不上去。';
    return false;
  }
  status.textContent = '提交中…';
  try {
    const data = await stageAction(match, step);
    status.textContent = data?.__staleBoard
      ? '这一局是升级前开的旧棋盘：这步只能交纯动作，走完这一步下一轮就能带字了。'
      : (doneText || '交了。轮到我走，页面会自己刷。');
    return data ?? true;
  } catch (error) {
    status.textContent = '没交上：' + (error?.message || error);
    return false;
  }
}

// 收局之后开下一桌：平台要求上一局 finished、局后记录也写完，才放行 start。
// 局后感想是鲸席的任务，有时会排在主会话后面一直等，所以等 25 秒就跳过它。
async function restartWhenFree(status, btn, other) {
  const url = new URL('/plugins/games/api', location.origin);
  const call = async body => {
    const response = await fetch(url, body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : undefined);
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, error: data?.error, data };
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const began = Date.now();
  let skipped = false;
  while (Date.now() - began < 90000) {
    const state = await call();
    const match = state.data?.active;
    const gameId = (state.data?.games ?? []).find(item => item?.id === GAME_ID)?.id ?? GAME_ID;
    if (!match || match.finished) {
      const started = await call({ op: 'start', gameId, seating: { inviteWhale: true } });
      if (started.ok) {
        status.textContent = '新的一桌开好了，正在进去…';
        location.href = BASE + 'table';
        return;
      }
      const message = String(started.error ?? '');
      if (!message.includes('局后记录')) {
        status.textContent = '开不了新桌：' + message;
        btn.disabled = false;
        other.disabled = false;
        btn.textContent = '收局并重开一局';
        return;
      }
      if (!skipped && Date.now() - began > 25000) {
        skipped = true;
        if (match?.id) await call({ op: 'skipReflection', id: match.id });
        status.textContent = '局后感想等太久，跳过它，存档还留着。这就开新桌…';
        continue;
      }
      status.textContent = skipped
        ? '正在开新桌…'
        : '局后感想还在写，写完就自动开新桌（最多等 90 秒）。';
    }
    await wait(1500);
  }
  status.textContent = '等了 90 秒还没开成，先停这儿。存档和回放都在，去大厅也能手动开。';
  btn.disabled = false;
  other.disabled = false;
  btn.textContent = '收局并重开一局';
}

// 问裁判：一句话丢给裁判，不消耗回合。答出来的世界变化照样落盘。
function renderAsk(view) {
  const box = el('div', 'wd-free wd-ask');
  box.append(el('div', 'wd-free-title', '直接问裁判一句：这不是一步动作，不消耗回合'));

  const row = el('div', 'wd-free-row wd-ask-row');
  const input = document.createElement('textarea');
  input.className = 'wd-free-input wd-ask-input';
  input.rows = 2;
  input.maxLength = 300;
  input.placeholder = '比如：往北那条巷子尽头有什么？／这村子还有第二个门吗？';
  const send = el('button', 'wd-btn wd-ask-send', '问一句');
  send.type = 'button';
  row.append(input, send);

  const status = el('div', 'wd-free-status', '');
  box.append(row, status);

  const ask = async () => {
    const text = input.value.trim();
    if (!text) { status.textContent = '先写一句要问什么。'; return; }
    send.disabled = true;
    status.textContent = '裁判在想，等几秒…';
    const ok = await submitFree({ action: 'ask', payload: text.slice(0, 300) }, status, '问出去了，裁判答完页面会自己刷。');
    if (ok) input.value = '';
    send.disabled = false;
  };
  send.addEventListener('click', ask);
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); ask(); }
    event.stopPropagation();
  });
  return box;
}

function renderFree(scene, view) {
  const box = el('div', 'wd-free');
  box.append(el('div', 'wd-free-title', '自己来一句：先挑动词，后面接你要做的事'));

  const row = el('div', 'wd-free-row');
  const verb = document.createElement('select');
  verb.className = 'wd-free-select';
  verb.title = '动词';
  for (const item of freeVerbs(view)) {
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = item.label;
    verb.append(option);
  }
  row.append(verb);

  const target = document.createElement('select');
  target.className = 'wd-free-select';
  target.title = '方向或对象';
  row.append(target);

  const input = document.createElement('textarea');
  input.className = 'wd-free-input wd-free-area';
  input.rows = 1;
  input.maxLength = 160;
  input.placeholder = '补充一句，比如：把灯举高，看门闩上那道痕';
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight || 36, 132) + 'px'; };
  input.addEventListener('input', grow);
  row.append(input);
  row.style.alignItems = 'flex-end';

  const send = el('button', 'wd-btn wd-free-send', '交这一步');
  send.type = 'button';
  row.append(send);

  const status = el('div', 'wd-free-status', '');
  box.append(row, status);

  const exits = scene.room?.exits ?? [];
  const npcsHere = scene.npcsHere ?? [];
  const matesHere = (view?.players ?? []).filter(p => p.seat !== view?.current && p.room === scene.room?.id);

  function option(value, text) {
    const node = document.createElement('option');
    node.value = value;
    node.textContent = text;
    return node;
  }

  function fillTarget() {
    target.replaceChildren();
    if (verb.value === 'move') {
      const moves = (view?.actions ?? []).filter(item => typeof item?.id === 'string' && item.id.startsWith('move-'));
      const spots = (scene.room?.spots ?? []).filter(spot => spot?.id && spot?.name);
      const mine = (view?.players ?? []).find(p => p.seat === view?.current)?.spot ?? null;
      const inside = spots.filter(spot => spot.id !== mine);
      if (inside.length) {
        const group = document.createElement('optgroup');
        group.label = '屋里';
        for (const spot of inside) {
          const who = (spot.who ?? []).filter(Boolean);
          group.append(option('spot:' + spot.id, spot.name + (who.length ? '（' + who.join('、') + '）' : '')));
        }
        target.append(group);
      }
      if (moves.length) {
        const group = document.createElement('optgroup');
        group.label = '出门';
        for (const item of moves) group.append(option(item.id, item.label));
        target.append(group);
      }
      target.hidden = !target.options.length;
    } else if (verb.value === 'talk') {
      for (const npc of npcsHere) target.append(option('talk-' + npc.id, npc.name));
      target.hidden = !npcsHere.length;
    } else if (verb.value === 'act') {
      const mobs = (view?.board?.combat?.mobs ?? []).filter(mob => mob.hp > 0);
      if (mobs.length) {
        for (const mob of mobs) target.append(option('combat-attack-' + mob.uid, mob.name + '（HP ' + mob.hp + '/' + mob.maxHp + '，AC ' + mob.ac + '）'));
        target.hidden = !target.options.length;
        status.textContent = '战斗中：对怪动手由引擎掷骰算命中、伤害。';
        send.disabled = !target.hidden && !target.value;
        return;
      }
      for (const npc of npcsHere) target.append(option('act-npc-' + npc.id, npc.name));
      for (const mate of matesHere) target.append(option('act-player-' + mate.seat, mate.name));
      target.hidden = !target.options.length;
      // 动手是要过判定的，先说一句，免得以为是白打。
      status.textContent = target.hidden ? '这里没别人可以动手。' : '动手要过裁判的骰子，打空也会被回手。';
    } else {
      target.hidden = true;
      if (verb.value === 'free') {
        status.textContent = '这一句想干什么就写什么，裁判照这句判，不套动作。';
      }
    }
    send.disabled = !target.hidden && !target.value;
  }

  async function fire() {
    if (send.disabled) return;
    const inside = verb.value === 'move' && target.value.startsWith('spot:');
    const action = inside ? 'goto' : ['move', 'talk', 'act'].includes(verb.value) ? target.value : verb.value;
    const text = input.value.trim();
    const payload = inside ? { spot: target.value.slice(5), text } : (text || undefined);
    if (!action) {
      status.textContent = '先挑一个动词和对象。';
      return;
    }
    send.disabled = true;
    const ok = await submitFree({ action, ...(payload === undefined ? {} : { payload }) }, status);
    if (ok) { input.value = ''; input.style.height = ''; }
    send.disabled = !target.hidden && !target.value;
  }

  verb.addEventListener('change', fillTarget);
  send.addEventListener('click', fire);
  input.addEventListener('keydown', event => {
    // 回车提交，Shift+回车换行（输入法选词中的回车不算）
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      fire();
    }
    event.stopPropagation();
  });

  if (!freeVerbs(view).some(item => item.id === 'assist') && !matesHere.length) {
    box.insertBefore(el('div', 'wd-free-note', '同伴不在这间屋：协助这会儿用不上，动手也没有对象。'), row);
  }
  fillTarget();
  return box;
}

// —— 动作记录：搬进右边的「本桌聊天」，桌聊和动作两张卡一个切一个 ——
let chatTab = 'chat';

function clockOf(at) {
  const date = new Date(at ?? Date.now());
  if (Number.isNaN(date.getTime())) return '';
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}

// 门厅/开桌时的内部动作（刷新剧本、放弃这一桌）是流程开销，不该出现在叙事时间线里。
const INTERNAL_EVENTS = /^(刷新剧本|放弃这一桌|GM：写法：)/;
function visibleEvent(event) {
  if (!event || event.kind === 'chat') return false;
  return !INTERNAL_EVENTS.test(String(event.text ?? '').trim());
}
function actLogPanel(match) {
  const box = el('div', 'wd-actlog');
  box.id = 'wd-actlog';
  const events = (match?.events ?? []).filter(visibleEvent);
  if (!events.length) {
    box.append(el('p', 'wd-actlog-empty', '还没有动作。走一步就有一条。'));
    return box;
  }
  let lastRound = null;
  for (const event of events) {
    if (event.round !== lastRound) {
      box.append(el('div', 'wd-actlog-round', '第 ' + event.round + ' 轮'));
      lastRound = event.round;
    }
    const line = el('div', 'wd-actlog-line');
    const time = clockOf(event.at);
    if (time) line.append(el('span', 'wd-actlog-time', time));
    if (event.automatic === 'plan') line.append(el('span', 'wd-actlog-tag', '按计划'));
    appendActionText(line, event.text);
    box.append(line);
  }
  return box;
}

// —— 回合实录：只留最新一轮在正文，更早的并进「前情」——
function tlLine(event) {
  const line = el('div', 'wd-tl-line');
  const time = clockOf(event.at);
  if (time) line.append(el('span', 'wd-tl-time', time));
  if (event.automatic === 'plan') line.append(el('span', 'wd-tl-tag', '按计划'));
  appendActionText(line, event.text);
  return line;
}

// 骰子、线索、成长、得失这些前头不带【】的段，也要各自成行——不然「谁掷的、掷出什么」会跟动作挤成一句。
const ACTION_SEG = /\s+(?=(?:线索：|（骰子写法看不懂|（忽略成长|裁判自写了加值|[^\s（【]{1,14}(?:（[^）]{0,10}）)?\s+(?:掷\s|HP\s+\d|得到「|失去「|获得称谓|成长：|得了(?:增益|减益)?「|不再「|换上了|换回了)))/u;
function appendActionText(line, text) {
  const parts = [];
  for (const chunk of displayText(text).split(/\r?\n|(?=【[^】\n]+】)/)) {
    for (const seg of chunk.split(ACTION_SEG)) {
      const s = seg.trim();
      if (s) parts.push(s);
    }
  }
  parts.forEach((part, i) => {
    if (!i) line.append(document.createTextNode(part));
    else line.append(el('div', 'wd-tl-sub', part));
  });
}

function groupEvents(match) {
  const events = (match?.events ?? []).filter(visibleEvent);
  const byRound = new Map();
  for (const event of events) {
    const round = event.round ?? 0;
    if (!byRound.has(round)) byRound.set(round, []);
    byRound.get(round).push(event);
  }
  const rounds = [...byRound.keys()].sort((a, b) => a - b);
  return { byRound, rounds };
}

// 「问裁判」那一答不算一步动作，但裁判说的就是戏里发生的事——插在时间线上，紧跟在问话后面。
// 台词在场面里已经写过一遍的，别再说第二遍。
function dedupeQuotes(text) {
  const seen = new Set();
  return String(text ?? '').split('\n').filter(line => {
    const tail = line.match(/「([^」]{2,})」\s*$/);
    if (tail) {
      const key = tail[1].trim();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }
    for (const hit of line.matchAll(/「([^」]{2,})」/g)) seen.add(hit[1].trim());
    return true;
  }).join('\n');
}

// 旧存档里的问裁判没有 event 字段：那几轮真出了事的（changed 里有【遭遇】），把整段当事件显示。
function askEventOf(ask) {
  if (ask?.event && String(ask.event.text ?? '').trim()) return { title: ask.event.title || '变故', text: String(ask.event.text) };
  const changed = Array.isArray(ask?.changed) ? ask.changed : [];
  if (changed.some(t => String(t).startsWith('【遭遇】')) && String(ask?.a ?? '').trim()) return { title: '遭遇', text: String(ask.a) };
  return null;
}

function askReplyCard(ask) {
  if (askEventOf(ask)) return null;
  const answer = dedupeQuotes(ask?.a ?? '').trim();
  if (!answer) return null;
  const box = el('div', 'wd-tl-ask');
  const body = el('div', 'wd-tl-ask-a');
  paragraphs(body, answer, 'wd-tl-ask-line');
  box.append(body);
  const changed = Array.isArray(ask.changed) ? ask.changed.filter(Boolean) : [];
  if (changed.length) box.append(el('div', 'wd-tl-ask-note', changed.join('；')));
  return box;
}

// 问裁判答出来的「戏里真出了事」：当成特殊事件，垫纸色底、带边框，排在正文里（时间线之后、当前场面上方）。
function eventCard(ev) {
  const box = el('div', 'wd-event');
  const head = el('div', 'wd-event-head');
  head.append(el('span', 'wd-event-tag', '事件'), el('span', 'wd-event-title', ev.title || '变故'));
  box.append(head);
  paragraphs(box, dedupeQuotes(ev.text).trim(), 'wd-event-line');
  return box;
}

function askEventsNow(view) {
  const asks = view?.board?.asks ?? [];
  const cur = view?.board?.round ?? view?.round ?? null;
  return asks.filter(item => askEventOf(item) && (cur === null || item.round === cur));
}

function askForEvent(event, asks) {
  const text = String(event?.text ?? '');
  if (!text.includes('问裁判：')) return null;
  for (let i = asks.length - 1; i >= 0; i--) {
    const q = String(asks[i]?.q ?? '').trim();
    if (q && text.trim().endsWith(q)) return asks[i];
  }
  return null;
}

function roundTimeline(match) {
  const { byRound, rounds } = groupEvents(match);
  if (!rounds.length) return null;
  const box = el('div', 'wd-timeline');
  box.id = 'wd-timeline';
  const asks = match?.view?.board?.asks ?? [];
  // 最近两轮展开在正文，更早的收进「前情」。
  for (const round of rounds.slice(-2)) {
    const block = el('div', 'wd-tl-block');
    block.append(el('div', 'wd-tl-round', '第 ' + round + ' 轮'));
    for (const event of byRound.get(round)) {
      block.append(tlLine(event));
      const ask = askForEvent(event, asks);
      const card = ask ? askReplyCard(ask) : null;
      if (card) block.append(card);
    }
    box.append(block);
  }
  return box;
}

// 聊天栏恢复成纯桌聊：把上一版注入的两张卡清掉
function clearChatTabs() {
  const chat = document.querySelector('.chat');
  if (!chat) return;
  chat.querySelector('.wd-chat-tabs')?.remove();
  chat.querySelector('#wd-actlog')?.remove();
  const stream = chat.querySelector('#chat-stream');
  const form = chat.querySelector('#chat-form');
  if (stream) stream.hidden = false;
  if (form) form.hidden = false;
  const title = chat.querySelector('#chat-title');
  if (title) title.textContent = '本桌聊天';
}

function paintChatTab(chat) {
  const isChat = chatTab === 'chat';
  const stream = chat.querySelector('#chat-stream');
  const form = chat.querySelector('#chat-form');
  const log = chat.querySelector('#wd-actlog');
  if (stream) stream.hidden = !isChat;
  // 输入框两张卡都留着：翻动作记录时也能顺手说一句话，这句走桌聊
  if (form) form.hidden = false;
  if (log) log.hidden = isChat;
  const input = chat.querySelector('#chat-input');
  if (input) input.placeholder = isChat ? '和同桌玩家聊聊…' : '边看边聊，这句进桌聊…';
  const title = chat.querySelector('#chat-title');
  if (title) title.textContent = isChat ? '本桌聊天' : '动作记录';
  for (const button of chat.querySelectorAll('.wd-chat-tab')) {
    button.classList.toggle('on', button.dataset.tab === chatTab);
  }
}

function injectChatTabs(match) {
  const chat = document.querySelector('.chat');
  if (!chat) return;
  // 列表压在输入框上面：核记录时手里还能打字
  const mountLog = node => {
    const formNode = chat.querySelector('#chat-form');
    if (formNode) formNode.before(node);
    else chat.append(node);
  };
  const fresh = actLogPanel(match);
  const old = chat.querySelector('#wd-actlog');
  if (old) old.replaceWith(fresh);
  let tabs = chat.querySelector('.wd-chat-tabs');
  if (!tabs) {
    tabs = el('div', 'wd-chat-tabs');
    tabs.setAttribute('role', 'tablist');
    for (const [key, label] of [['chat', '桌聊'], ['log', '动作记录']]) {
      const button = el('button', 'wd-chat-tab', label);
      button.type = 'button';
      button.dataset.tab = key;
      button.setAttribute('role', 'tab');
      button.addEventListener('click', () => {
        chatTab = key;
        paintChatTab(chat);
      });
      tabs.append(button);
    }
    const head = chat.querySelector('.panel-head');
    if (head) head.after(tabs);
    else chat.prepend(tabs);
    mountLog(fresh);
  } else if (!old) {
    mountLog(fresh);
  }
  paintChatTab(chat);
}

function clockText(clock) {
  const { day, phase, weather } = clock ?? {};
  if (!Number.isSafeInteger(day) || day < 1
    || !['清晨', '上午', '正午', '下午', '黄昏', '入夜', '夜', '深夜'].includes(phase)
    || typeof weather !== 'string' || !/^\p{Script=Han}{1,6}$/u.test(weather.trim())) return '';
  return `第 ${day} 天 · ${phase} · ${weather.trim()}`;
}

// —— 顶部状态条：时间、轮次和两人的血量与位置 ——
function statusLine(view) {
  const bar = el('div', 'wd-status');
  const round = `第 ${view.round ?? 1} 回合`;
  bar.append(el('span', 'wd-status-round', [clockText(view.clock), round].filter(Boolean).join(' · ')));
  for (const player of view.players ?? []) {
    const chip = el('span', 'wd-chip' + (player.seat === view.current && !view.finished ? ' wd-chip-on' : ''));
    chip.append(el('span', 'wd-chip-name', player.name));
    chip.append(el('span', 'wd-chip-meta', `HP ${player.hp}/${player.maxHp} · ${player.roomName ?? '?'}` + (player.combatFlags?.downed ? ' · 倒地' : '')));
    bar.append(chip);
  }
  const relic = view.board?.relic;
  if (relic) {
    bar.append(el('span', 'wd-relic-chip' + (relic.suspended ? ' is-off' : ''),
      '遗物 ' + (relic.suspended ? '挂起' : 'T' + (relic.tier ?? 0) + ' ' + (relic.tierName ?? ''))));
  }
  const fighting = view.board?.combat;
  if (fighting?.mobs?.length) {
    const box = el('span', 'wd-status-combat');
    box.append(el('span', 'wd-mob-tag', '⚔ 战斗'));
    for (const mob of fighting.mobs) {
      box.append(el('span', 'wd-mob-chip', mob.name + ' ' + mob.hp + '/' + mob.maxHp));
    }
    bar.append(box);
  }
  return bar;
}

// —— 日志浮层：剧本、此刻所在、已知线索、同行的人。按 J 开关 ——
let journalMask = null;

function closeJournal() {
  if (journalMask) journalMask.remove();
  journalMask = null;
}

function statRow(player) {
  const row = el('div', 'wd-stat-row');
  for (const [key, score] of Object.entries(player.stats ?? {})) {
    const mod = Math.floor((score - 10) / 2);
    const cell = el('span', 'wd-stat-cell', key + score + ' ');
    cell.append(el('span', 'wd-stat-mod', '(' + (mod > 0 ? '+' : '') + mod + ')'));
    row.append(cell);
  }
  return row;
}

function relicBlock(view) {
  const relic = view.board?.relic;
  if (!relic) return null;
  const sec = el('section', 'wd-jr-sec wd-relic-sec');
  sec.append(el('div', 'wd-sheet-tag', '遗物 · ' + (relic.name ?? '遗物')));
  sec.append(el('div', 'wd-jr-line wd-relic-line',
    (relic.suspended ? '已挂起（有人站到了对立面）' : 'T' + (relic.tier ?? 0) + ' · ' + (relic.tierName ?? '') + (relic.resonance && relic.tier < 2 ? ' · 回波共振已得（不锁档，免疫）' : (relic.betrayImmune ? ' · 叛变免疫' : '')))
    + '　携带：' + (relic.carrier || '—') + '　护着：' + (relic.protected || '—')));
  const crisis = Number(relic.crisis);
  if (Number.isFinite(crisis)) {
    sec.append(el('div', 'wd-jr-line wd-relic-crisis', '危急度 ' + Math.round(crisis * 100) + '%'
      + (relic.shieldGranted ? '　护盾已挂上' : '')
      + (relic.markedTargetUid ? '　破绽已标记' : '')));
  }
  return sec;
}

function journalStatus(view) {
  const body = el('div', 'wd-sheet-body');
  const round = view.round ?? 0;
  for (const player of view.players ?? []) {
    const sec = el('section', 'wd-jr-sec');
    const card = el('div', 'wd-stat-card');
    const head = el('div', 'wd-stat-head');
    head.append(el('span', 'wd-stat-name', player.name));
    head.append(el('span', 'wd-stat-hp', 'HP ' + player.hp + ' / ' + player.maxHp));
    card.append(head);
    const bar = el('div', 'wd-stat-bar');
    const fill = el('i', 'wd-stat-fill');
    const pct = Math.max(0, Math.min(100, Math.round((Number(player.hp) / Math.max(1, Number(player.maxHp))) * 100)));
    fill.style.width = pct + '%';
    if (pct <= 30) fill.classList.add('is-low');
    bar.append(fill);
    card.append(bar);
    card.append(el('div', 'wd-jr-line', '在「' + (player.roomName ?? player.room) + '」　金 ' + (player.gold ?? 0)));
    card.append(statRow(player));
    const list = Array.isArray(player.status) ? player.status : [];
    if (list.length) {
      const ul = el('ul', 'wd-stat-list');
      for (const item of list) {
        const debuff = item.kind === 'debuff';
        const li = el('li', 'wd-stat-item ' + (debuff ? 'is-debuff' : 'is-buff'));
        li.append(el('span', 'wd-stat-kind', debuff ? '减益' : '增益'));
        li.append(el('span', 'wd-stat-title', item.name ?? ''));
        if (item.note) li.append(el('span', 'wd-stat-note', item.note));
        if (item.until) li.append(el('span', 'wd-stat-note', '还有 ' + Math.max(0, Number(item.until) - round) + ' 轮'));
        ul.append(li);
      }
      card.append(ul);
    } else {
      card.append(el('p', 'wd-jr-text', '身上没挂着什么。'));
    }
    if (player.titles?.length) card.append(el('div', 'wd-jr-line wd-titles', '称谓　' + player.titles.join('、')));
    sec.append(card);
    body.append(sec);
  }
  const relicBox = relicBlock(view);
  if (relicBox) body.append(relicBox);
  if (!(view.players ?? []).length) body.append(el('p', 'wd-jr-text', '还没读到人。'));
  return body;
}

function journalPack(view) {
  const body = el('div', 'wd-sheet-body');
  for (const player of view.players ?? []) {
    const sec = el('section', 'wd-jr-sec');
    sec.append(el('div', 'wd-sheet-tag', player.name + '的行李'));
    const items = Array.isArray(player.inventory) ? player.inventory : [];
    if (items.length) {
      const groups = new Map(['工具', '消耗', '线索物', '纪念物', '杂物'].map(key => [key, []]));
      const meta = view.board?.itemMeta ?? {};
      for (const item of items) {
        const info = Object.hasOwn(meta, item) ? meta[item] : null;
        (groups.get(info?.category) ?? groups.get('杂物')).push({ item, info });
      }
      for (const [category, rows] of groups) {
        if (!rows.length) continue;
        const group = el('div', 'wd-pack-group');
        group.append(el('div', 'wd-pack-category', category));
        const ul = el('ul', 'wd-pack-list');
        for (const { item, info } of rows) {
          const li = el('li', 'wd-pack-item', item);
          if (category === '纪念物' && info?.key === true) li.append(el('span', 'wd-pack-key', '可继承'));
          if (info?.desc) li.append(el('span', 'wd-pack-desc', info.desc));
          ul.append(li);
        }
        group.append(ul);
        sec.append(group);
      }
    } else {
      sec.append(el('p', 'wd-jr-text', '空着手。'));
    }
    sec.append(el('div', 'wd-jr-line', '钱袋：' + (player.gold ?? 0) + ' 金'));
    body.append(sec);
  }
  if (!(view.players ?? []).length) body.append(el('p', 'wd-jr-text', '还没读到人。'));
  return body;
}

function journalContent(scene, view) {
  const body = el('div', 'wd-sheet-body');
  const scenario = scene.scenario ?? {};

  const intro = el('section', 'wd-jr-sec');
  intro.append(el('div', 'wd-sheet-tag', '剧本'));
  intro.append(el('div', 'wd-jr-title', scenario.title ?? '本局剧本'));
  if (scenario.hook) intro.append(el('p', 'wd-jr-text', scenario.hook));
  const usage = scene.usage;
  if (usage) {
    const count = key => {
      const missing = usage.missing?.[key] ?? 0;
      const note = !missing ? ''
        : missing === usage.requests ? '未提供' : missing + ' 次未提供';
      return (usage[key] ?? 0) + (note ? '（' + note + '）' : '');
    };
    const since = usage.sinceRound > 1 ? '（第 ' + usage.sinceRound + ' 轮起）' : '';
    const text = usage.requests ? '输入 ' + count('prompt_tokens') + ' · 输出 ' + count('completion_tokens')
      + ' · 缓存命中 ' + count('cached_tokens') : '尚未调用';
    intro.append(el('div', 'wd-jr-line wd-usage', '裁判累计 token' + since + '　' + text));
  }
  body.append(intro);

  const quests = Array.isArray(scene.quests) ? scene.quests : [];
  const qPhases = quests.length ? questPhases(quests) : null;
  const journalLi = (q) => {
    const mark = { done: '✓', failed: '✕', overturned: '⊘', open: q.pending ? '？' : '·' }[q.state] ?? '·';
    const li = el('li', 'wd-quest-item wd-quest-' + (q.state || 'open') + (q.pending ? ' wd-quest-pending' : ''));
    li.append(el('span', 'wd-quest-mark', mark), el('span', 'wd-quest-title', q.title ?? ''));
    if (q.note) li.append(el('span', 'wd-quest-note', q.note));
    else if (q.pending && q.candidates?.length) li.append(el('span', 'wd-quest-note', '线索对得上，裁判还没判：' + q.candidates.at(-1)));
    return li;
  };
  if (quests.length) {
    const box = el('section', 'wd-jr-sec');
    if (!qPhases) {
      const closed = quests.filter(q => q.state === 'done' || q.state === 'failed').length;
      box.append(el('div', 'wd-sheet-tag', '任务 · ' + closed + '/' + quests.length));
      const ul = el('ul', 'wd-quest-list');
      for (const q of quests) ul.append(journalLi(q));
      box.append(ul);
    } else {
      const activeIdx = qPhases.findIndex(g => g.state === 'active');
      const active = activeIdx >= 0 ? qPhases[activeIdx] : null;
      const lockedCount = qPhases.filter(g => g.state === 'locked').length;
      const tag = el('div', 'wd-sheet-tag', active
        ? '任务 · ' + active.name + '（' + active.closed + '/' + active.total + '）'
        : '任务 · 已全数结案');
      if (active) tag.append(el('span', 'wd-phase-badge', '第 ' + (activeIdx + 1) + '/' + qPhases.length + ' 幕'));
      box.append(tag);
      if (lockedCount) box.append(el('div', 'wd-jr-line wd-phase-sub', '后续还有 ' + lockedCount + ' 幕未展开'));
      for (const g of qPhases) {
        if (g.state === 'active') {
          const det = document.createElement('details');
          det.className = 'wd-phase-det is-active';
          det.open = true;
          const sm = document.createElement('summary');
          sm.textContent = g.name + '（' + g.closed + '/' + g.total + '）';
          det.append(sm);
          const ul = el('ul', 'wd-quest-list');
          for (const q of g.items) ul.append(journalLi(q));
          det.append(ul);
          box.append(det);
        } else if (g.state === 'done') {
          const det = document.createElement('details');
          det.className = 'wd-phase-det is-done';
          const sm = document.createElement('summary');
          sm.textContent = '✓ ' + g.name + '（' + g.closed + '/' + g.total + ' 已结）';
          det.append(sm);
          const ul = el('ul', 'wd-quest-list');
          for (const q of g.items) ul.append(journalLi(q));
          det.append(ul);
          box.append(det);
        } else {
          box.append(el('div', 'wd-phase-locked', g.name + ' · 尚未推进至此幕'));
        }
      }
    }
    if (!view.finished && scene.questsAllClosed) box.append(el('p', 'wd-jr-text', '任务都清了——成也罢、败也罢。可以结算，也可以接着玩。'));
    body.append(box);
  }
  // 悬着的：待确认的任务、被推翻的结论、以及还没人追问的旁枝线索
  {
    const clueLines = Object.entries(scene.flags ?? {}).map(([key, value]) => key + (value ? '：' + value : ''));
    const covered = line => quests.some(q => (q.evidence ?? []).some(word => word && line.includes(word)));
    const unlockedQuests = qPhases ? qPhases.filter(g => g.state !== 'locked').flatMap(g => g.items) : quests;
    const phaseTag = q => {
      if (!qPhases || !q.phase) return '';
      return '[' + q.phase.split(' · ')[0] + '] ';
    };
    const waiting = unlockedQuests.filter(q => q.state === 'open' && q.pending);
    const dropped = unlockedQuests.filter(q => q.state === 'overturned');
    const stray = clueLines.filter(line => !covered(line)).slice(-4);
    if (waiting.length || dropped.length || stray.length) {
      const box = el('section', 'wd-jr-sec wd-loose');
      box.append(el('div', 'wd-sheet-tag', '悬着的'));
      const ul = el('ul', 'wd-quest-list');
      for (const q of waiting) {
        const li = el('li', 'wd-quest-item wd-quest-pending');
        li.append(el('span', 'wd-quest-mark', '？'));
        li.append(el('span', 'wd-quest-title', phaseTag(q) + (q.title ?? '')));
        li.append(el('span', 'wd-quest-note', '线索对得上，还没人拍板：' + ((q.candidates ?? []).at(-1) ?? '')));
        ul.append(li);
      }
      for (const q of dropped) {
        const li = el('li', 'wd-quest-item wd-quest-overturned');
        li.append(el('span', 'wd-quest-mark', '⊘'));
        li.append(el('span', 'wd-quest-title', phaseTag(q) + (q.title ?? '')));
        if (q.note) li.append(el('span', 'wd-quest-note', q.note));
        ul.append(li);
      }
      if (stray.length) ul.append(el('li', 'wd-jr-line wd-loose-cap', '还没人追问的：'));
      for (const line of stray) {
        const li = el('li', 'wd-quest-item wd-quest-stray');
        li.append(el('span', 'wd-quest-mark', '·'));
        li.append(el('span', 'wd-quest-title', line));
        ul.append(li);
      }
      box.append(ul);
      body.append(box);
    }
  }


  if (scene.room) {
    const where = el('section', 'wd-jr-sec');
    where.append(el('div', 'wd-sheet-tag', `此刻 · 第 ${view.round ?? 1} 轮`));
    const time = clockText(view.clock);
    if (time) where.append(el('div', 'wd-jr-line', '时间：' + time));
    where.append(el('div', 'wd-jr-title', scene.room.name ?? ''));
    if (scene.room.description) where.append(el('p', 'wd-jr-text', scene.room.description));
    const exits = (scene.room.exits ?? []).map(exit => `${exit.label} → ${exit.toName}`);
    if (exits.length) where.append(el('div', 'wd-jr-line', '出口：' + exits.join('　')));
    if (scene.npcsHere?.length) where.append(el('div', 'wd-jr-line', '这里的人：' + scene.npcsHere.map(npc => npc.name).join('、')));
    body.append(where);
  }

  const flags = Object.keys(scene.flags ?? {});
  const clues = el('section', 'wd-jr-sec');
  clues.append(el('div', 'wd-sheet-tag', '已知线索'));
  if (flags.length) {
    const list = el('ul', 'wd-jr-list');
    for (const key of flags) list.append(el('li', '', key));
    clues.append(list);
  } else {
    clues.append(el('p', 'wd-jr-text', '还什么都没查出来。'));
  }
  body.append(clues);

  const crew = el('section', 'wd-jr-sec');
  crew.append(el('div', 'wd-sheet-tag', '同行的人'));
  crew.append(playerList(view));
  body.append(crew);

  if (scene.pending?.length) {
    body.append(el('p', 'wd-jr-line', '这一轮已经交了：' + scene.pending.map(p => `${p.name} ${p.label}`).join('；')));
  }
  if (scene.ending) body.append(el('p', 'wd-jr-line', '结局：' + scene.ending));
  return body;
}

function openJournal() {
  if (!latest) return;
  closeJournal();
  const mask = el('div', 'wd-sheet-mask');
  mask.addEventListener('click', event => {
    if (event.target === mask) closeJournal();
  });
  const sheet = el('div', 'wd-sheet');
  const head = el('div', 'wd-sheet-head');
  head.append(el('h3', 'wd-sheet-title', '日志'));
  const close = el('button', 'wd-btn', '收起');
  close.type = 'button';
  close.addEventListener('click', closeJournal);
  head.append(close);
  const scene = latest.scene ?? {};
  const view = latest.view ?? {};
  // 日志只留世界页；状态和背包搬到输入卡片里了。
  const current = journalContent(scene, view);
  sheet.append(head, current);

  makeDraggable(sheet, head, 'journal');
  mask.append(sheet);
  document.body.append(mask);
  journalMask = mask;
  close.focus();
}

// —— 输入区：四页——候选、自由写、状态、背包，一个切一个 ——
function renderInputArea(scene, view) {
  const wrap = el('div', 'wd-input');
  const bar = el('div', 'wd-tabs');

  const freeBox = renderFree(scene, view);
  const statusBox = journalStatus(view);
  statusBox.classList.add('wd-input-sheet');
  const packBox = journalPack(view);
  packBox.classList.add('wd-input-sheet');
  const askBox = renderAsk(view);
  askBox.classList.add('wd-input-sheet');
  const slot = el('div', 'wd-input-slot');
  const hint = el('span', 'wd-tabs-hint', '');
  const tabs = {};
  const paint = () => {
    for (const key of Object.keys(tabs)) tabs[key].classList.toggle('on', inputMode === key);
    slot.hidden = inputMode === 'dock';
    freeBox.hidden = inputMode !== 'free';
    statusBox.hidden = inputMode !== 'status';
    packBox.hidden = inputMode !== 'pack';
    askBox.hidden = inputMode !== 'ask';
    hint.textContent = inputMode === 'free' ? '随便写，裁判认这句话'
      : inputMode === 'status' ? '身上挂着的，撑到什么时候'
      : inputMode === 'pack' ? '谁手里有什么'
      : inputMode === 'ask' ? '问一句抽象的，裁判回你一段'
      : '点下面的按钮，一步就走完';
    applyDock();
  };
  for (const [key, label] of [['dock', '从候选里挑'], ['free', '自己写一句'], ['status', '状态'], ['pack', '背包'], ['ask', '问裁判']]) {
    const button = el('button', 'wd-tab', label);
    button.type = 'button';
    button.dataset.page = key;
    button.addEventListener('click', () => {
      inputMode = key;
      paint();
    });
    tabs[key] = button;
    bar.append(button);
  }

  bar.append(hint);
  // 定高槽：四页共用一块底线高度，切页时不改动外框尺寸，页面就不会被拽着变形。
  slot.append(freeBox, statusBox, packBox, askBox);
  wrap.append(bar, slot);
  paint();
  return wrap;
}

// 同一局同一轮重绘时保留选择、已加载的图片和正在轮询的任务。

let currentArt = null;
let galleryMask = null;

function closeGallery() {
  galleryMask?.remove();
  galleryMask = null;
}

const FRAME_LABELS = { upper: '半身', cowboy: '七分身', full: '全身', free: '其它' };
const PARTY_LABELS = { solo: '单人', two: '双人', three: '三人', all: '其它' };
// 镜头名的唯一一份。fillGallery 是模块级的，之前引用了 artBox 里的局部 labels，
// 点「全部 N 张」直接 ReferenceError，画廊压根没打开。
const SHOT_LABELS = { scene: '场景', closeup: '特写', portrait: '人像', group: '多人' };
// all（其它）不选人：人数和面孔全交给描述，提示词里不塞具体的人。
const CAST_SIZE = { solo: 1, two: 2, three: 3, all: 0 };

// 画廊按镜头分页：点标题切一页，一次只显示一类，不让一长条把别的类冲散。
const GALLERY_ORDER = ['portrait', 'group', 'scene', 'closeup'];

function gallerySection(key, list) {
  const section = el('section', 'wd-gallery-cat');
  section.append(el('h4', 'wd-gallery-cat-head', SHOT_LABELS[key] + ' · ' + list.length + ' 张'));
  for (const item of list) {
    const row = el('button', 'wd-gallery-row');
    row.type = 'button';
    const img = el('img', 'wd-art-img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = item.url;
    // 入画名单用 + 串着存，列出来时翻成名字，别显示 marta_innkeeper。
    const detail = [
      item.who ? String(item.who).split('+').map(name => npcNames[name] ?? name).join(' + ') : '',
      item.frame && item.frame !== 'upper' ? FRAME_LABELS[item.frame] : '',
      item.party && item.party !== 'two' ? PARTY_LABELS[item.party] : '',
    ].filter(Boolean).join(' · ');
    row.append(img, el('span', '', '第 ' + item.round + ' 轮' + (detail ? ' · ' + detail : '')));
    row.onclick = () => enlargeArt(img);
    section.append(row);
  }
  return section;
}

// 「全部剧照」那一页：一格格纯图，不带轮次和时间线，点开看大图。
function galleryGrid(list) {
  const grid = el('div', 'wd-gal-grid');
  const cells = [];
  for (const item of list) {
    const cell = el('button', 'wd-gal-cell');
    cell.type = 'button';
    const img = el('img', 'wd-art-img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = item.url;
    cell.append(img);
    cell.onclick = () => enlargeArt(img);
    cells.push({ cell, img });
    grid.append(cell);
  }
  // 横着排：行高 8px、行间 8px，一张图占 n 行时总高 16n-8，
  // 取刚好包住它所需的最少行数——图不会被裁，也不会留深色补边。
  const fit = () => {
    for (const { cell, img } of cells) {
      const w = cell.clientWidth || (grid.clientWidth ? grid.clientWidth / 3 - 8 : 0);
      if (!w) continue;
      const ratio = img.naturalWidth && img.naturalHeight ? img.naturalHeight / img.naturalWidth : 1.25;
      cell.style.gridRowEnd = 'span ' + Math.max(1, Math.ceil((w * ratio + 8) / 16));
    }
  };
  grid.__fit = fit;
  for (const { img } of cells) {
    img.addEventListener('load', fit);
    if (img.complete) fit();
  }
  return grid;
}

function fillGallery(items) {
  if (!galleryMask) return;
  const rows = galleryMask.querySelector('.wd-sheet-body');
  rows.replaceChildren();
  const buckets = new Map();
  for (const item of items) {
    const key = item.kind === 'duo' ? 'group' : item.kind;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const keys = GALLERY_ORDER.filter(key => buckets.get(key)?.length);
  for (const key of buckets.keys()) if (!keys.includes(key)) keys.push(key);
  if (!keys.length) {
    rows.append(el('p', 'wd-gal-empty', '这一局还没画过图。'));
    return;
  }
  // 默认停在「全部剧照」。各分类仍可从页签点开。

  const tabs = el('div', 'wd-gal-tabs');
  tabs.setAttribute('role', 'tablist');
  const body = el('div', 'wd-gal-body');
  rows.append(tabs, body);

  const paint = key => {
    for (const btn of tabs.children) btn.classList.toggle('is-on', btn.dataset.key === key);
    body.replaceChildren(key === 'all' ? galleryGrid(items) : gallerySection(key, buckets.get(key)));
    requestAnimationFrame(() => body.querySelector('.wd-gal-grid')?.__fit?.());
  };
  const allTab = el('button', 'wd-gal-tab', '全部剧照 · ' + items.length + ' 张');
  allTab.type = 'button';
  allTab.dataset.key = 'all';
  allTab.setAttribute('role', 'tab');
  allTab.onclick = () => paint('all');
  tabs.append(allTab);
  for (const key of keys) {
    const tab = el('button', 'wd-gal-tab', SHOT_LABELS[key] + ' · ' + buckets.get(key).length + ' 张');
    tab.type = 'button';
    tab.dataset.key = key;
    tab.setAttribute('role', 'tab');
    tab.onclick = () => paint(key);
    tabs.append(tab);
  }
  paint('all');
}

function openGallery(items) {
  closeGallery();
  const mask = el('div', 'wd-sheet-mask wd-gallery');
  const sheet = el('div', 'wd-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', '本局画廊');
  const head = el('div', 'wd-sheet-head');
  const close = el('button', 'wd-btn', '收起');
  close.type = 'button';
  close.onclick = closeGallery;
  mask.onclick = event => { if (event.target === mask) closeGallery(); };
  head.append(el('h3', 'wd-sheet-title', '本局画廊'), close);
  sheet.append(head, el('div', 'wd-sheet-body'));
  mask.append(sheet);
  galleryMask = mask;
  fillGallery(items);
  document.body.append(mask);
  makeDraggable(sheet, head, 'gallery');
  close.focus();
}

function enlargeArt(img) {
  closeSheet();
  const mask = el('div', 'wd-sheet-mask wd-art-mask');
  const close = el('button', 'wd-btn', '收起');
  close.type = 'button';
  mask.onclick = closeSheet;
  const big = img.cloneNode();
  big.className = 'wd-art-img';
  mask.append(big, close);
  document.body.append(mask);
  sheetMask = mask;
  close.focus();
}

function artSelect(label, choices) {
  const select = el('select', 'wd-free-select');
  select.setAttribute('aria-label', label);
  for (const [value, text] of choices) select.add(new Option(text, value));
  return select;
}

function artBox(scene, view, match) {
  const m = match?.id;
  if (!m) {
    currentArt?.stop();
    currentArt = null;
    return el('div', 'wd-art');
  }
  // 同一局不重建：一轮走完到下一轮，正在画的那张回来才有地方落。
  if (currentArt?.m === m) {
    currentArt.update(scene, view);
    return currentArt.box;
  }
  currentArt?.stop();

  const box = el('div', 'wd-art');
  const S = { scene, view, r: Number(view.round ?? 1) };
  const timers = new Map();
  const requests = new Map();
  const photos = new Map();
  const busy = new Set();
  let open = '';
  let pickedPerson = false;
  let disposed = false;
  let queriedRound = 0;
  let listVersion = 0;
  let lastDone = '';
  let recent = null;
  let artUnavailable = false;
  let artOpen = false;   // 画廊平时收着，点了才铺开

  const bar = el('div', 'wd-art-bar');
  const note = el('span', 'wd-art-note');
  note.setAttribute('role', 'status');
  const options = el('div', 'wd-art-options');
  options.style.display = 'none';
  // 选择器里放的是这一桌的人名，不是写死的两个名字。
  const who = artSelect('人物', (() => { const n = seatNamesOf(S.view); return [[n.human, n.human], [n.whale, n.whale]]; })());
  const party = artSelect('人数', [['solo', '单人'], ['two', '双人'], ['three', '三人'], ['all', '其它']]);
  // 每一位单独挑：多人不再写死是哪两位。
  const castBox = el('div', 'wd-cast');
  const castSels = [0, 1, 2].map(i => artSelect('第 ' + (i + 1) + ' 位', []));
  castBox.append(...castSels);
  const frame = artSelect('构图', [['upper', '半身'], ['cowboy', '七分身'], ['full', '全身'], ['free', '其它']]);
  const MOOD_CUSTOM = '__custom';
  const mood = artSelect('表情或动作', [
    ['smile', '微笑'], ['gaze', '凝视'], ['calm', '平静'],
    ['tired', '疲倦'], ['alert', '警觉'], ['laugh', '大笑'],
    ['reach', '伸手去够'], ['turn', '转身回看'], ['walk', '并肩走着'],
    ['hand', '递过来一件东西'], ['bow', '低头在听'], ['arms', '抱臂靠着'],
    ['look_up', '抬头看'], [MOOD_CUSTOM, '自定义…'],
  ]);
  const custom = el('input', 'wd-free-select wd-art-custom');
  custom.type = 'text';
  custom.placeholder = '中文也行，如：伸手递过去、回头笑一下';
  custom.setAttribute('aria-label', '自定义动作');
  custom.maxLength = 200;
  custom.style.display = 'none';
  // 「其它」这一档，构图全交给那句描述：朝向不写死，标题也改口。
  const syncFrameWord = () => {
    const free = frame.value === 'free';
    mood.setAttribute('aria-label', free ? '构图或动作描述' : '表情或动作');
    custom.placeholder = free
      ? '写构图也行，如：背对镜头，坐在窗边，只露侧脸'
      : '中文也行，如：伸手递过去、回头笑一下';
  };
  frame.addEventListener('change', syncFrameWord);
  const noOutfit = el('label', 'wd-art-nofit');
  const noOutfitBox = el('input');
  noOutfitBox.type = 'checkbox';
  noOutfit.append(noOutfitBox, el('span', '', '衣服听描述（不套卡上那身）'));
  noOutfit.style.display = 'none';
  // 空白背景：不写房间陈设和光影，只留一张干净底（没写描述就纯白）。
  const blankBg = el('label', 'wd-art-nofit');
  const blankBgBox = el('input');
  blankBgBox.type = 'checkbox';
  blankBg.append(blankBgBox, el('span', '', '自定义背景（无提示词就空白背景）'));
  blankBg.style.display = 'none';
  blankBg.title = '勾上就不画房间陈设和光，背景留白；人物照常画';
  const tip = el('span', 'wd-art-tip');
  const submit = el('button', 'wd-btn wd-btn-main', '画一张');
  submit.type = 'button';
  const redraw = el('button', 'wd-btn', '重画场景');
  redraw.type = 'button';
  redraw.onclick = () => run({ m, round: S.r, kind: 'scene', force: true });
  // 本地出图失败才露的一颗按钮：这一张改用云端画（宿主配了 Gemini 才有）。不自动切云。
  let lastFailedShot = null;
  const cloudBtn = el('button', 'wd-btn wd-art-cloud', '改用云端画这张');
  cloudBtn.type = 'button';
  cloudBtn.style.display = 'none';
  cloudBtn.onclick = () => {
    cloudBtn.style.display = 'none';
    if (lastFailedShot) run(lastFailedShot, false, { backend: 'cloud' });
  };
  options.append(party, castBox, who, frame, mood, tip, custom, noOutfit, blankBg, submit, redraw);
  // 这台机器没配出图（缺工作流 / ComfyUI 没起 / 云端没配 Gemini），按钮就别让人点了。
  // 探测会失败就当能用——真点下去那一层还会再报一次，不吞错。
  const probeArt = async () => {
    try {
      const state = await postGame('art/ready', {});
      if (state?.ready === false) {
        const why = state.why || '这台机器没配好出图';
        artUnavailable = true;
        submit.disabled = true;
        submit.title = why;
        redraw.disabled = true;
        note.textContent = '出图没配：' + why + '（文字照常玩）';
      }
    } catch { /* 探测失败不挡人 */ }
  };
  probeArt();

  const gallery = el('div', 'wd-art-gallery');
  const labels = SHOT_LABELS;
  // 旧图文件名里还叫 duo，列出来的时候一起认。
  const kindLabel = kind => labels[kind] ?? labels.group;
  const buttons = {};

  const peopleNow = () => {
    const n = seatNamesOf(S.view);
    return [[n.human, n.human], [n.whale, n.whale],
      ...((S.scene.npcsHere ?? []).map(x => [x.id, x.name]))];
  };
  // 每位单独挑，默认还是那两位；同屋的 NPC 也在列表里。
  function fillCast(preserve) {
    const list = peopleNow();
    const ids = list.map(([id]) => id);
    if (!ids.length) return;
    const n = CAST_SIZE[party.value] ?? 2;
    const seats = seatNamesOf(S.view);
    const npc0 = list.find(([id]) => id !== seats.human && id !== seats.whale)?.[0] ?? ids[0];
    const want = [seats.human, seats.whale, npc0];
    castSels.forEach((sel, i) => {
      const keep = preserve ? sel.value : '';
      sel.replaceChildren(...list.map(([id, name]) => new Option(name, id)));
      const fallback = want[i] ?? ids[i] ?? ids[0];
      sel.value = ids.includes(keep) ? keep : (ids.includes(fallback) ? fallback : ids[0]);
      sel.style.display = i < n ? '' : 'none';
    });
  }
  const castNow = () => castSels.slice(0, CAST_SIZE[party.value] ?? 2)
    .map(sel => sel.value).filter(Boolean);
  party.addEventListener('change', () => { fillCast(false); paint(); });
  const shotKey = shot => shot.round + ':' + shot.kind + ':' + (shot.kind === 'group'
    ? (shot.party || 'two') + ':' + (shot.who || '')
    : (shot.who || '') + (shot.frame && shot.frame !== 'upper' ? ':' + shot.frame : ''));
  const photoUrl = shot => BASE + 'art.png?' + new URLSearchParams({
    m, r: String(shot.round), kind: shot.kind, who: shot.who || '',
    ...(shot.frame && shot.frame !== 'upper' ? { frame: shot.frame } : {}),
    ...(shot.party && shot.party !== 'two' ? { party: shot.party } : {}),
    t: String(Date.now()),
  });
  const shotFrame = () => frame.value || 'upper';
  // 同一轮同一镜头的不同档也各算一张：人像看构图，多人看人数。
  const variantOf = kind => kind === 'portrait' ? who.value + (shotFrame() !== 'upper' ? ':' + shotFrame() : '')
    : kind === 'group' ? party.value + ':' + castNow().join('+') : '';
  const busyNow = kind => busy.has(S.r + ':' + kind + ':' + variantOf(kind));
  const hasPhoto = kind => photos.has(S.r + ':' + kind + ':' + variantOf(kind));

  function syncWho() {
    const list = peopleNow();
    const keep = who.value;
    who.replaceChildren(...list.map(([id, name]) => new Option(name, id)));
    who.value = list.some(([id]) => id === keep) ? keep : list[0][0];
  }

  function paint() {
    for (const [kind, button] of Object.entries(buttons)) {
      const menu = kind === 'portrait' || kind === 'group';
      const painting = busyNow(kind);
      const suffix = painting ? ' · 画着…' : hasPhoto(kind) && kind !== 'portrait' ? ' · 换一张' : '';
      button.textContent = labels[kind] + suffix + (menu ? ' ▾' : '');
      button.setAttribute('aria-expanded', String(open === kind));
      button.classList.toggle('on', open === kind);
      button.disabled = painting && open !== kind;
    }
    const worldShot = open === 'scene' || open === 'closeup';
    const roomScene = open === 'scene' && S.scene.room?.id;
    const ready = !worldShot || roomScene || Boolean(S.scene.artPrompt);
    options.style.display = open ? 'flex' : 'none';
    party.style.display = open === 'group' ? '' : 'none';
    castBox.style.display = open === 'group' && party.value !== 'all' ? 'flex' : 'none';
    if (open === 'group') fillCast(true);
    who.style.display = open === 'portrait' ? '' : 'none';
    frame.style.display = open === 'portrait' ? '' : 'none';
    mood.style.display = open === 'portrait' || open === 'group' ? '' : 'none';
    tip.style.display = worldShot || open === 'portrait' || open === 'group' ? '' : 'none';
    if (roomScene) tip.textContent = '优先使用' + S.scene.room.name + '底图';
    else if (worldShot) tip.textContent = ready ? '用这一轮的场面提示词' : '这一轮裁判没给提示词，再走一步试试';
    else if (open === 'portrait') tip.textContent = mood.value === MOOD_CUSTOM ? '中文会自动翻成英文' : '同一表情沿用本局画像';
    else if (open === 'group') tip.textContent = party.value === 'all' ? '不选人，画面全凭那句描述' : '每一位在下拉里挑，本局在场的人都在';
    custom.style.display = open && !worldShot && mood.value === MOOD_CUSTOM ? '' : 'none';
    const customOpen = open && !worldShot && mood.value === MOOD_CUSTOM;
    noOutfit.style.display = customOpen ? '' : 'none';
    blankBg.style.display = customOpen ? '' : 'none';
    const painting = busyNow(open);
    redraw.style.display = roomScene ? '' : 'none';
    redraw.disabled = artUnavailable || painting;
    redraw.textContent = S.scene.artPrompt ? '重画本轮场景' : '重画共用底图';
    submit.disabled = artUnavailable || painting || !ready;
    submit.textContent = painting ? '画着…' : roomScene || open === 'portrait' ? '取图' : hasPhoto(open) ? '换一张' : '画一张';
  }

  function showPhoto(shot, redraw = false) {
    const key = shotKey(shot);
    if (!redraw && photos.has(key)) return;
    const img = el('img', 'wd-art-img');
    const person = peopleNow().find(([id]) => id === shot.who);
    img.alt = '第 ' + shot.round + ' 轮 · ' + (person ? person[1] : kindLabel(shot.kind));
    const card = el('button', 'wd-art-card');
    card.type = 'button';
    card.title = img.alt + '，点击放大';
    card.onclick = () => enlargeArt(img);
    img.onload = () => {
      if (disposed) return;
      card.append(img);
      if (photos.has(key)) photos.get(key).replaceWith(card);
      else gallery.append(card);
      photos.set(key, card);
      while (gallery.children.length > 10) gallery.firstElementChild?.remove();
      if (shot.who && !pickedPerson) who.value = shot.who;
      paint();
    };
    img.onerror = () => { photos.delete(key); };
    img.src = shot.url ?? photoUrl(shot);
  }

  function paintRecent(items, version) {
    const chat = document.querySelector('.chat');
    if (!chat || !items.length) {
      recent?.remove();
      recent = null;
      closeGallery();
      return;
    }
    // 列表没有时间戳。优先刚画完的图，重新打开时按接口的逆序取图。
    const cover = items.find(item => shotKey(item) === lastDone) ?? items[0];
    const section = recent ?? el('section', 'wd-recent-art');
    section.classList.toggle('is-open', artOpen);
    const bar = el('button', 'wd-recent-bar');
    bar.type = 'button';
    bar.title = artOpen ? '收起画廊' : '展开画廊';
    const thumb = el('img', 'wd-recent-thumb');
    thumb.alt = '';
    thumb.src = cover.url;
    bar.append(
      thumb,
      el('span', 'wd-recent-text', `画廊 · ${cover.caption} · 共 ${items.length} 张`),
      el('span', 'wd-recent-caret', artOpen ? '▾' : '▸'),
    );
    bar.onclick = () => {
      artOpen = !artOpen;
      paintRecent(items, version);
    };
    section.replaceChildren(bar);
    if (artOpen) {
      const body = el('div', 'wd-recent-body');
      const img = el('img', 'wd-art-img');
      img.alt = cover.caption;
      const zoom = el('button', 'wd-recent-zoom');
      zoom.type = 'button';
      zoom.title = '点击放大';
      zoom.append(img);
      zoom.onclick = () => enlargeArt(img);
      const footer = el('div', 'wd-recent-footer');
      const all = el('button', 'wd-recent-all', `全部 ${items.length} 张`);
      all.type = 'button';
      all.onclick = () => openGallery(items);
      footer.append(el('span', '', cover.caption), all);
      img.onload = () => {
        const backdrop = el('img', 'wd-recent-blur');
        backdrop.alt = '';
        backdrop.src = img.src;
        body.prepend(backdrop);
      };
      img.src = cover.url;
      body.append(zoom, footer);
      section.append(body);
    }
    recent = section;
    if (section.nextElementSibling !== chat) chat.before(section);
    fillGallery(items);
  }

  async function loadList() {
    const version = ++listVersion;
    try {
      const data = await postGame('art/list', { m });
      if (disposed || version !== listVersion) return;
      const items = (data.items ?? []).map(item => ({
        ...item, url: photoUrl(item), caption: `第 ${item.round} 轮 · ${kindLabel(item.kind)}`,
      })).sort((a, b) => a.round - b.round).reverse();
      paintRecent(items, version);
      for (const item of items) {
        if (item.round !== S.r) continue;
        showPhoto(item);
      }
    } catch { /* 列不出来就算了，按钮照样能画 */ }
  }

  async function run(input, query = false, extra = null) {
    // 轮询沿用提交时的构图和名单，不重新读取已切换的下拉框。
    const shot = input.kind === 'portrait' ? { ...input, frame: input.frame ?? shotFrame() }
      : input.kind === 'group' && !input.party ? { ...input, party: party.value, cast: castNow(), who: castNow().join('+') }
      : input;
    const key = shotKey(shot);
    const seq = (requests.get(key) ?? 0) + 1;
    requests.set(key, seq);
    // 这一张已经画过了：再点就是「换一张」。带一个随机偏移给固定种子挪一格，绕开同种子同 prompt 的缓存。
    const seedShift = !query && photos.has(key) ? 1 + Math.floor(Math.random() * 99991) : 0;
    const here = () => !disposed && currentArt?.box === box;
    if (!query) {
      busy.add(key);
      cloudBtn.style.display = 'none';
      if (here()) note.textContent = '正在提交…';
      paint();
    }
    try {
      const data = await postGame('art', query ? { ...shot, query: true } : {
        ...shot, artKey: S.scene.artKey, room: S.scene.room?.id, ...(seedShift ? { seedShift } : {}),
        ...(extra?.backend ? { backend: extra.backend, force: true } : {}),
        ...(shot.kind === 'scene' || shot.kind === 'closeup'
          ? { prompt: S.scene.artPrompt ?? '' }
          : mood.value === MOOD_CUSTOM
            ? { mood: 'smile', custom: custom.value.trim(), noOutfit: noOutfitBox.checked, blankBg: blankBgBox.checked }
            : { mood: mood.value, ...(shot.kind === 'portrait' ? { frame: shot.frame } : {}) }),
      });
      if (requests.get(key) !== seq) return;
      if (data.state === 'running') {
        busy.add(key);
        if (here()) note.textContent = '画着，已等 ' + Math.floor(data.ms / 1000) + ' 秒…';
        if (!timers.has(key)) {
          timers.set(key, setTimeout(() => {
            timers.delete(key);
            if (!disposed) run(shot, true);
          }, 2500));
        }
      } else {
        const active = busy.delete(key);
        if (data.state === 'failed' && here()) {
          note.textContent = data.error;
          // 本地挂了才给这条出路；云端自己失败、翻译失败之类不给。
          if (data.cloudAvailable && /^(local_|workflow_)/.test(data.failCode || '')) {
            lastFailedShot = shot;
            cloudBtn.style.display = '';
          }
        }
        if (data.state === 'done') {
          cloudBtn.style.display = 'none';
          if (active && here()) {
            note.textContent = data.reused ? (shot.kind === 'scene' ? '已沿用房间底图' : '已沿用本局画像') : '画好了';
            lastDone = key;
            loadList();
          }
          showPhoto(shot, active);
        }
        if (active && data.state === 'none' && here()) note.textContent = '任务已中断，请重新提交。';
      }
    } catch (error) {
      if (requests.get(key) !== seq) return;
      busy.delete(key);
      if (here()) note.textContent = error.message;
    }
    paint();
  }

  function update(nextScene, nextView) {
    if (disposed) return;
    S.scene = nextScene;
    S.view = nextView;
    S.r = Number(nextView.round ?? 1);
    syncWho();
    paint();
    if (queriedRound === S.r) return;
    queriedRound = S.r;
    loadList();
    for (const kind of Object.keys(labels)) {
      run({ m, round: S.r, kind, ...(kind === 'portrait' ? { who: who.value } : {}) }, true);
    }
  }

  for (const kind of Object.keys(labels)) {
    const button = el('button', 'wd-btn wd-art-btn');
    buttons[kind] = button;
    button.type = 'button';
    button.dataset.kind = kind;
    button.onclick = () => {
      if (kind === 'portrait') pickedPerson = true;
      open = open === kind ? '' : kind;
      paint();
    };
    bar.append(button);
  }
  who.onchange = paint;
  mood.onchange = paint;
  party.onchange = paint;
  submit.onclick = () => {
    if (open === 'scene' || open === 'closeup') {
      if (!S.scene.artPrompt && !(open === 'scene' && S.scene.room?.id)) {
        note.textContent = '这一轮裁判没给画面提示词，再走一步试试。';
        return;
      }
    } else if (mood.value === MOOD_CUSTOM && !custom.value.trim()) {
      note.textContent = '自定义那格还没写东西。';
      return;
    }
    run({ m, round: S.r, kind: open, ...(open === 'portrait' ? { who: who.value } : {}) });
  };
  bar.append(note, cloudBtn);
  box.append(bar, options, gallery);

  currentArt = {
    m,
    box,
    update,
    stop: () => {
      disposed = true;
      timers.forEach(clearTimeout);
      timers.clear();
      recent?.remove();
      closeGallery();
    },
  };
  update(scene, view);
  return box;
}


// —— 嗓子：鲸席交完这一步，把他的台词念出来。开着才念，同一句只念一遍 ——
let spokenKey = '';

function ttsOn() {
  try { return localStorage.getItem('wd-tts') === '1'; } catch { return false; }
}

function ttsSet(on) {
  try { localStorage.setItem('wd-tts', on ? '1' : '0'); } catch {}
}

let speakChain = Promise.resolve();

function ttsChatOn() {
  try { return localStorage.getItem('wd-tts-chat') === '1'; } catch { return false; }
}

function ttsChatSet(on) {
  try { localStorage.setItem('wd-tts-chat', on ? '1' : '0'); } catch {}
}

// 谁来念：设定里选中的那条后端，记在本地，换一局也还在。
function ttsProvider() {
  try { return localStorage.getItem('wd-tts-provider') || ''; } catch { return ''; }
}

function ttsProviderSet(id) {
  try { localStorage.setItem('wd-tts-provider', String(id || '')); } catch {}
}

// 语气：设定里选的那一档（「名字@语气」或「名字@auto」），空 = 本色。只有带语气的本机嗓子认这一项。
function ttsTone() {
  try { return localStorage.getItem('wd-tts-tone') || ''; } catch { return ''; }
}

// 浏览器自带语音：不经过插件，系统念。没这个能力就安静地算了。
function speakBrowser(text) {
  try {
    const synth = window.speechSynthesis;
    if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') return false;
    const utter = new window.SpeechSynthesisUtterance(text);
    utter.lang = 'zh-CN';
    utter.rate = 1.02;
    synth.speak(utter);
    return true;
  } catch { return false; }
}

// 排一条队：动作里的台词和桌聊里的发言撞在一起时，一句念完再念下一句
function speakLine(text) {
  const body = String(text ?? '').trim();
  if (!body) return Promise.resolve();
  const line = body.slice(0, 400);
  speakChain = speakChain.then(async () => {
    const provider = ttsProvider();
    if (provider === 'browser') { speakBrowser(line); return; }
    try {
      const res = await fetch(BASE + 'voice/say', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: provider || undefined, text: line, voice: ttsTone() || undefined })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok === false) return;
      if (data?.kind === 'browser') { speakBrowser(line); return; }
      if (data?.url) { try { await new window.Audio(data.url).play(); } catch {} }
    } catch {}
  });
  return speakChain;
}

let spokenChatSeq = 0;
let spokenChatInit = false;

// 本桌聊天里鲸席自己的发言：只认鲸席交上来的那几条，开页面那一刻已有的不补念
function speakChat(match) {
  if (!ttsChatOn()) return;
  const events = (match?.events ?? []).filter(event => event && event.kind === 'chat' && String(event.text ?? '').trim());
  if (!events.length) return;
  const players = match?.view?.players ?? latest?.view?.players ?? [];
  const whaleSeat = players.find(player => player && player.role === 'whale')?.seat;
  if (whaleSeat === undefined) return;
  const mine = events.filter(event => event.seat === whaleSeat);
  if (!mine.length) return;
  const last = mine[mine.length - 1];
  const seq = Number(last.seq ?? 0) || 0;
  if (!spokenChatInit) {
    spokenChatInit = true;
    spokenChatSeq = seq;
    return;
  }
  if (seq <= spokenChatSeq) return;
  spokenChatSeq = seq;
  speakLine(stripArtMark(last.text));
}

// 这一桌两位叫什么，全部从盘面读：改了名字，选择器、地图、嗓子都跟着走。
function seatNamesOf(view) {
  const out = { human: '', whale: '' };
  for (const player of view?.players ?? []) if (player?.role) out[player.role] = String(player.name ?? '');
  out.human = out.human || '你';
  out.whale = out.whale || '同伴';
  return out;
}

function speakLatest(match) {
  if (!ttsOn()) return;
  const { byRound, rounds } = groupEvents(match);
  if (!rounds.length) return;
  const round = rounds[rounds.length - 1];
  const lines = (byRound.get(round) ?? [])
    .map(event => displayText(event.text))
    .filter(text => text.startsWith(seatNamesOf(match?.view ?? latest?.view).whale));
  if (!lines.length) return;
  const payload = lines.join('。');
  const key = (match && match.id ? match.id : '') + ':' + round + ':' + payload.length + ':' + payload.slice(0, 12);
  if (key === spokenKey) return;
  spokenKey = key;
  speakLine(payload);
}

// —— 房间底图：八间房各存一张，走到哪间就换哪张；点一下看大图 ——
// 页面先问一次“哪几间屋有底图”，有才画。文件在插件目录 scene-bg/<room>.png。
let bgRooms = null;
let bgWorld = '';
let bgByRoom = {};
let bgAsking = false;

// 底图按世界分目录，换世界得重问一次——否则会拿着柳谷那八张去画太空站。
function askBgRooms() {
  const world = deskWorld(latest) || '';
  if (bgRooms && bgWorld === world) return;
  if (bgAsking) return;
  bgAsking = true;
  postGame('scene-bg/list', world ? { world } : {})
    .then(data => {
      bgRooms = new Set(Array.isArray(data?.rooms) ? data.rooms : []);
      bgWorld = world;
      bgByRoom = data?.byRoom ?? {};
      bgAsking = false;
      mountSceneBand();
    })
    .catch(() => { bgAsking = false; });
}

function bgUrl(room) {
  const w = bgByRoom[room] || bgWorld;
  return 'scene-bg.png?room=' + encodeURIComponent(room)
    + (w ? '&world=' + encodeURIComponent(w) : '');
}

function sceneBand(scene) {
  const room = scene?.room?.id;
  if (!room || !bgRooms || !bgRooms.has(room)) return null;
  const band = el('figure', 'wd-band');
  const img = el('img', 'wd-band-img');
  img.src = bgUrl(room);
  img.alt = (scene.room.name ?? '') + '的样子';
  img.title = '点开看大图';
  img.addEventListener('click', () => enlargeArt(img));
  band.append(img, el('figcaption', 'wd-band-cap', (scene.room.name ?? '') + ' · 点开看大图'));
  return band;
}

function mountSceneBand() {
  if (!latest || latest.preview) return;
  const story = latest.root?.querySelector('.wd-story');
  const sceneEl = story?.querySelector('.wd-scene');
  if (!story || !sceneEl || story.querySelector('.wd-band')) return;
  const band = sceneBand(latest.scene);
  // 横幅放在动作记录之上，紧跟在开场卡后面；没有时间线时才退回场面之前。
  const anchor = story.querySelector('.wd-timeline') || sceneEl;
  if (band) story.insertBefore(band, anchor);
}

// 开桌前与已存档的门厅共用同一张菜单。只把选择和本桌参数提交给平台。
let lobbyRefresh, starting = false;
const lobbyUpdates = new WeakMap();

function deskWorld(desk) {
  return desk?.view.board?.worldId ?? desk?.view.board?.settings?.world;
}

async function syncLobbyWorld(desk, world) {
  if (!world || deskWorld(desk) === world) return desk;
  async function activeLobby() {
    const fresh = (await tableCommand()).active;
    if (fresh?.id !== desk.id || fresh.finished || fresh.view.phase !== 'lobby') throw Error('当前桌已变化，请重新进入。');
    return fresh;
  }
  if (!desk.view.board?.artKey) {
    await lobbyAction(desk, 'lobby-refresh');
    desk = await activeLobby();
    if (deskWorld(desk) === world) return desk;
  }
  // stageAction 已包含一次平台提交，不能再用旧版本号刷新第二次。
  await stageAction(desk, { action: 'lobby-refresh', payload: { world } });
  const fresh = await activeLobby();
  if (deskWorld(fresh) !== world) throw Error('门厅未切换到所选世界，请重试。');
  return fresh;
}
async function tableCommand(body) {
  const response = await fetch('/plugins/games/api', body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {});
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '游戏平台没有应答');
  return data;
}
async function abandonDesk(match) {
  if (!match.view.actions.some(a => a.id === 'lobby-abandon')) {
    if (!match.view.actions.some(a => a.id === 'lobby-refresh')) throw Error('旧门厅无法刷新，请先进剧本再收局。');
    await lobbyAction(match, 'lobby-refresh');
    const fresh = (await tableCommand()).active;
    if (fresh?.id !== match.id || fresh.view.phase !== 'lobby') throw Error('当前桌已变化，请重新进入。');
    match = fresh;
  }
  return lobbyAction(match, 'lobby-abandon');
}
function lobbyAction(match, action, payload) {
  const command = { op: 'action', id: match.id, version: match.version, action };
  if (payload !== undefined) command.payload = payload;
  return tableCommand(command);
}

// 门厅那颗「存档」：原先直接跳官方「历史对局」页，那页只认当前会话，
// 空着的时候一跳过去就回不来。这里自己开一张抽屉，列本插件的局。
async function resumeSnapshot(snap, status) {
  const say = text => { if (status?.isConnected) status.textContent = text; };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  if (snap.worldId && !(await postGame('worlds/list', {})).worlds.some(w => w.id === snap.worldId)) {
    throw Error('这个存档位的世界包已删除，装回原世界包才能继续。');
  }
  say('先看这一桌的现状…');
  let active = (await tableCommand().catch(() => null))?.active ?? null;
  if (active && !active.finished) {
    if (active.view?.phase === 'table') {
      // 平台 0.1.15 起有搁置：把当前这局挂起而不是收掉，进度原样留着，
      // 之后在大厅「未完对局」里点「恢复对局」还能接着玩。
      say('先把当前这一局搁到一边（不收局，之后能从大厅恢复）…');
      await tableCommand({ op: 'suspend', id: active.id, version: active.version });
    } else {
      say('先把这张没开场的门厅散掉…');
      await abandonDesk(active);
    }
  }
  // 平台一局一桌：收掉之后还得等它把局后记录写完，才放行 start。
  const began = Date.now();
  let desk = null, skipped = false;
  while (Date.now() - began < 90000) {
    if (!desk) {
      const failed = await tableCommand({ op: 'start', gameId: GAME_ID, seating: { inviteWhale: snap.inviteWhale !== false } })
        .then(() => null, error => String(error?.message || error));
      if (!failed) {
        desk = (await tableCommand()).active;
      } else if (!/请先完成当前对局|及局后记录/.test(failed)) {
        throw Error('开不了新桌：' + failed);
      } else if (!skipped && Date.now() - began > 25000) {
        skipped = true;
        const cur = (await tableCommand().catch(() => null))?.active;
        if (cur?.id) await tableCommand({ op: 'skipReflection', id: cur.id }).catch(() => {});
        say('已请求跳过局后感想，等平台放行…');
      } else {
        say('等上一局的局后记录写完（最多 90 秒）…');
      }
    }
    if (desk) break;
    await wait(1500);
  }
  if (!desk) throw Error('上一局的局后记录等了 90 秒还没放行，稍后再从存档里点一次。');
  const world = snap.worldId || undefined;
  const scenario = String(snap.scenario || '');
  if (!scenario) throw Error('这份存档位没记剧本，读不了。');
  const action = 'begin-' + scenario;
  desk = await syncLobbyWorld(desk, world);
  if (!desk.view.actions.some(item => item.id === action)) {
    await lobbyAction(desk, 'lobby-refresh');
    const fresh = (await tableCommand()).active;
    if (fresh?.id !== desk.id || !fresh.view.actions.some(item => item.id === action)) {
      throw Error('门厅里没有这个剧本，读不了（剧本可能被删了）。');
    }
    desk = fresh;
  }
  say('读档了，正在进去…');
  await stageAction(desk, { action, payload: { resume: snap.id, world } });
  location.href = BASE + 'table';
}

// 门厅那颗「存档」：原先直接跳官方「历史对局」页，那页只认当前会话，
// 空着的时候一跳过去就回不来。这里自己开一张抽屉，分两栏：对局存档 / 存档位。
// —— 世界包抽屉 ——
// 导出的只有世界包本体：地图、人物、剧本、底图。存档、记忆、画过的对局图一概不带。
// 导入走插件自己的路由，收原始二进制；撞名不静默覆盖，先问一句。
async function importWorldZip(file, { mode = 'fail', as = '' } = {}) {
  const query = 'mode=' + encodeURIComponent(mode) + (as ? '&as=' + encodeURIComponent(as) : '');
  const res = await fetch(BASE + 'worlds/import?' + query, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409) {
    const error = new Error(data.error || '已经有一个同名的世界了');
    error.conflict = true;
    error.worldId = data.worldId || '';
    throw error;
  }
  if (!res.ok || data.ok === false) throw Error(data.error || ('导入失败（' + res.status + '）'));
  return data;
}

async function openWorldPacks() {
  const mask = el('div', 'wd-sheet-mask');
  const sheet = el('div', 'wd-sheet wd-packs-sheet');
  const head = el('div', 'wd-sheet-head');
  head.append(el('h3', 'wd-sheet-title', '世界包'));
  const close = el('button', 'wd-btn wd-sheet-close', '收起');
  head.append(close);
  const body = el('div', 'wd-sheet-body');
  const foot = el('div', 'wd-saves-foot');
  const pick = el('button', 'wd-btn wd-btn-main', '导入世界包（zip）');
  const status = el('p', 'wd-saves-msg', '一个世界包就是一张地图、一组人、一批剧本和一叠底图。导出时不带存档和记忆。');
  foot.append(pick);
  sheet.append(head, body, foot, status);
  mask.append(sheet);
  document.body.append(mask);

  const input = el('input');
  input.type = 'file';
  input.accept = '.zip,application/zip';
  input.hidden = true;
  document.body.append(input);

  const shut = () => {
    mask.remove();
    input.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = event => { if (event.key === 'Escape') { event.stopPropagation(); shut(); } };
  close.onclick = shut;
  mask.addEventListener('click', event => { if (event.target === mask) shut(); });
  document.addEventListener('keydown', onKey, true);
  makeDraggable(sheet, head, 'packs');

  const paint = async () => {
    body.replaceChildren(el('p', 'wd-saves-msg', '正在翻世界…'));
    let data;
    try { data = await postGame('worlds/list', {}); }
    catch (e) { body.replaceChildren(el('p', 'wd-saves-msg', '没翻到世界：' + e.message)); return; }
    if (!mask.isConnected) return;
    const worlds = Array.isArray(data.worlds) ? data.worlds : [];
    body.replaceChildren();
    for (const world of worlds) {
      const row = el('article', 'wd-save');
      const main = el('div', 'wd-save-main');
      main.append(el('strong', '', world.title || world.id));
      main.append(el('small', '', world.id + ' · ' + world.rooms + ' 间房'));
      const out = el('button', 'wd-btn', '导出 zip');
      out.onclick = async () => {
        const wname = world.title || world.id;
        status.textContent = '正在打包「' + wname + '」…';
        out.disabled = true;
        try {
          const res = await fetch(BASE + 'worlds/export?id=' + encodeURIComponent(world.id),
            { credentials: 'same-origin' });
          if (!res.ok) throw new Error('服务器回了 ' + res.status);
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = world.id + '.zip';
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 4000);
          status.textContent = '打包完成：「' + wname + '」'
            + (blob.size / 1048576).toFixed(1) + ' MB，浏览器该在下载了。';
        } catch (err) {
          status.textContent = '打包失败：' + ((err && err.message) || err);
        } finally {
          out.disabled = false;
        }
      };
      const del = el('button', 'wd-btn', '删掉');
      del.onclick = async () => {
        if (!del.dataset.armed) {
          del.dataset.armed = '1';
          del.textContent = '再点一次，真删？';
          del.timer = setTimeout(() => {
            if (del.isConnected && del.dataset.armed) { delete del.dataset.armed; del.textContent = '删掉'; }
          }, 4000);
          return;
        }
        clearTimeout(del.timer);
        del.disabled = true;
        const wname = world.title || world.id;
        status.textContent = '正在删「' + wname + '」…';
        try {
          const info = await postGame('worlds/delete', { id: world.id });
          await lobbyRefresh?.(info.rest[0], info.id);
          const extra = info.switchedTo ? '，门厅默认世界改成「' + info.switchedTo + '」' : '';
          status.textContent = '删掉了「' + wname + '」' + extra + '。老局和存档位不受影响。';
          await paint();
        } catch (err) {
          status.textContent = '删不掉：' + ((err && err.message) || err);
          del.disabled = false;
          delete del.dataset.armed;
          del.textContent = '删掉';
        }
      };
      row.append(main, out, del);
      body.append(row);
    }
    if (!worlds.length) body.append(el('p', 'wd-saves-msg', '一个世界都没有。'));
  };

  const done = info => {
    status.textContent = '导入了「' + info.title + '」（' + info.rooms + ' 间房、' + info.npcs + ' 个人、'
      + info.scenarios + ' 个剧本）。关掉这张，门厅会自己刷新。';
    setTimeout(() => location.reload(), 1400);
  };

  input.onchange = async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    status.textContent = '正在读「' + file.name + '」…';
    try {
      done(await importWorldZip(file));
    } catch (e) {
      if (!e.conflict) { status.textContent = e.message; return; }
      // 撞名：不静默覆盖。给两颗按钮，覆盖或换个编号另存。
      status.replaceChildren();
      const box = el('div', 'wd-packs-conflict');
      box.append(el('p', '', e.message + '。覆盖它，还是换个编号另存？'));
      const name = el('input');
      name.type = 'text';
      name.placeholder = '另存的编号';
      name.value = (e.worldId || 'world') + '_copy';
      name.hidden = true;
      const over = el('button', 'wd-btn wd-btn-abandon', '覆盖');
      const keep = el('button', 'wd-btn', '另存为…');
      const go = el('button', 'wd-btn wd-btn-main', '就这样存');
      go.hidden = true;
      over.onclick = async () => {
        status.textContent = '正在覆盖…';
        try { done(await importWorldZip(file, { mode: 'overwrite' })); }
        catch (err) { status.textContent = err.message; }
      };
      keep.onclick = () => { name.hidden = false; go.hidden = false; };
      go.onclick = async () => {
        const as = name.value.trim();
        if (!/^[a-z][a-z0-9_]{2,23}$/.test(as)) { status.textContent = '编号要小写英文开头，3–24 位，能带数字和下划线。'; return; }
        status.textContent = '正在另存为「' + as + '」…';
        try { done(await importWorldZip(file, { mode: 'rename', as })); }
        catch (err) { status.textContent = err.message; }
      };
      box.append(name, over, keep, go);
      status.append(box);
    }
  };
  pick.onclick = () => input.click();

  await paint();
}

// —— 剧本抽屉 ——
// 往当前世界里贴一个自定义剧本：填表或粘 JSON，也认 .json 文件。
// 存进这个世界自己的 custom/，门厅开局时就能选到它；用的是那个世界的房间和人物。
async function openScenarioPack(worldOf, onSaved) {
  const mask = el('div', 'wd-sheet-mask');
  const sheet = el('div', 'wd-sheet wd-saves-sheet');
  const head = el('div', 'wd-sheet-head');
  head.append(el('h3', 'wd-sheet-title', '剧本'));
  const close = el('button', 'wd-btn wd-sheet-close', '收起');
  head.append(close);
  const body = el('div', 'wd-sheet-body');
  const status = el('p', 'wd-saves-msg', '剧本存进上面选的世界，门厅开局时就能选到它；用的是那个世界的房间和人物。');
  sheet.append(head, body, status);
  mask.append(sheet);
  document.body.append(mask);
  const shut = () => { mask.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = event => { if (event.key === 'Escape') { event.stopPropagation(); shut(); } };
  close.onclick = shut;
  mask.addEventListener('click', event => { if (event.target === mask) shut(); });
  document.addEventListener('keydown', onKey, true);
  makeDraggable(sheet, head, 'scripts');

  let world = (typeof worldOf === 'function' ? worldOf() : worldOf) || '';
  const say = text => { status.textContent = text; };

  const loadRooms = async () => {
    let got = {};
    try { got = (await postGame('settings/game', { world })).rooms || {}; } catch (e) { got = {}; }
    return got;
  };
  let rooms = await loadRooms();

  const row = (label, input) => {
    const wrap = el('label', 'wd-field');
    wrap.append(el('span', '', label), input);
    return wrap;
  };

  const worldPick = el('select');
  try {
    const data = await postGame('worlds/list', {});
    for (const w of (Array.isArray(data.worlds) ? data.worlds : [])) {
      worldPick.append(new Option((w.title || w.id) + '（' + w.rooms + ' 间房）', w.id));
    }
  } catch (e) { /* 翻不到就只留当前世界这一条 */ }
  if (world) worldPick.value = world;
  if (!worldPick.value && worldPick.options.length) world = worldPick.value;
  worldPick.onchange = async () => {
    world = worldPick.value;
    rooms = await loadRooms();
    const keep = roomPick.value;
    roomPick.replaceChildren();
    roomPick.append(new Option('跟随开桌设置', ''));
    for (const [id, name] of Object.entries(rooms)) roomPick.append(new Option(name, id));
    if (keep && Object.prototype.hasOwnProperty.call(rooms, keep)) roomPick.value = keep;
    checked = null; saveJson.disabled = true;
    say('下面换成了「' + (worldPick.selectedOptions[0]?.textContent || world) + '」，存进去只存在这个世界。');
    await paint();
  };

  const roomPick = el('select');
  roomPick.append(new Option('跟随开桌设置', ''));
  for (const [id, name] of Object.entries(rooms)) roomPick.append(new Option(name, id));

  const form = el('form', 'wd-script-form');
  const fTitle = el('input'); fTitle.maxLength = 40; fTitle.placeholder = '必填，最多 40 字';
  const fHook = el('textarea'); fHook.maxLength = 400; fHook.placeholder = '第一句会显示在门厅，最多 400 字';
  const fDetails = el('textarea'); fDetails.maxLength = 1200; fDetails.placeholder = '只给裁判的真相，最多 1200 字';
  const fOpening = el('textarea'); fOpening.placeholder = '留空时开局由裁判生成，会调用一次模型';
  const fRewards = el('textarea'); fRewards.placeholder = '一行一条';
  const fQuests = el('textarea'); fQuests.placeholder = '一行一条';
  const saveForm = el('button', 'wd-btn wd-btn-main', '保存剧本');
  saveForm.type = 'button';
  form.append(
    row('世界', worldPick),
    row('标题', fTitle), row('引子', fHook), row('底细', fDetails),
    row('开场白', fOpening), row('奖励', fRewards), row('任务', fQuests),
    row('起始房间', roomPick), saveForm
  );

  const paste = el('textarea', 'wd-script-json');
  paste.rows = 7;
  paste.placeholder = '{"title":"雾中来信","hook":"门口有封信。","details":"信来自旅店老板。","opening":"你捡起信封。"}';
  const fileLabel = el('label', 'wd-filepick');
  const fileInput = el('input'); fileInput.type = 'file'; fileInput.accept = '.json,application/json'; fileInput.hidden = true;
  fileLabel.append(fileInput, el('span', '', '选择文件…'));
  const check = el('button', 'wd-btn', '校验');
  const saveJson = el('button', 'wd-btn wd-btn-main', '保存 JSON');
  saveJson.disabled = true;
  const pasteRow = el('div', 'wd-script-actions');
  pasteRow.append(fileLabel, check, saveJson);

  const list = el('div', 'wd-saves-list');
  const formBox = el('details', 'wd-script-box');
  formBox.open = true;
  formBox.append(el('summary', '', '填写表单'), form);
  const pasteBox = el('details', 'wd-script-box');
  pasteBox.append(el('summary', '', '粘贴 JSON'), paste, pasteRow);
  body.append(formBox, pasteBox, list);

  let checked = null;
  const lines = text => String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const fromForm = () => {
    const input = { title: fTitle.value, hook: fHook.value, details: fDetails.value };
    if (fOpening.value.trim()) input.opening = fOpening.value;
    input.rewards = lines(fRewards.value);
    input.quests = lines(fQuests.value).map(title => ({ title }));
    if (roomPick.value) input.startingRoom = roomPick.value;
    return input;
  };

  async function paint() {
    list.replaceChildren(el('p', 'wd-saves-msg', '正在翻剧本…'));
    let cards = [];
    try { cards = (await postGame('scenarios', { op: 'list', world })).cards || []; }
    catch (e) { list.replaceChildren(el('p', 'wd-saves-msg', '没翻到剧本：' + e.message)); return; }
    if (!mask.isConnected) return;
    const own = cards.filter(c => c.custom);
    list.replaceChildren();
    if (!own.length) { list.append(el('p', 'wd-saves-msg', '这个世界还没有自定义剧本。')); return; }
    for (const card of own) {
      const item = el('article', 'wd-save');
      const main = el('div', 'wd-save-main');
      main.append(el('strong', '', card.title), el('small', '', card.id));
      const del = el('button', 'wd-btn', '删掉');
      del.onclick = async () => {
        if (del.dataset.armed !== '1') {
          del.dataset.armed = '1'; del.textContent = '再点一次，真删？';
          del.timer = setTimeout(() => {
            if (del.isConnected && del.dataset.armed) { delete del.dataset.armed; del.textContent = '删掉'; }
          }, 4000);
          return;
        }
        clearTimeout(del.timer);
        del.disabled = true;
        try {
          await postGame('scenarios', { op: 'delete', id: card.id, world });
          say('删掉了《' + card.title + '》。已开局的存档不受影响。');
          await paint();
          if (onSaved) onSaved();
        } catch (e) {
          say('删不掉：' + e.message);
          del.disabled = false; delete del.dataset.armed; del.textContent = '删掉';
        }
      };
      item.append(main, del);
      list.append(item);
    }
  }

  async function store(input) {
    try {
      const saved = await postGame('scenarios', { op: 'save', input, world });
      say('已保存《' + (input.title || saved.id) + '》，回门厅就能选到它。');
      await paint();
      if (onSaved) onSaved();
      return true;
    } catch (e) {
      say('没保存成：' + e.message);
      return false;
    }
  }

  saveForm.onclick = async () => {
    if (!fTitle.value.trim() || !fHook.value.trim() || !fDetails.value.trim()) {
      say('标题、引子、底细都要填。');
      return;
    }
    saveForm.disabled = true;
    try { if (await store(fromForm())) form.reset(); }
    finally { saveForm.disabled = false; }
  };

  check.onclick = async () => {
    const input = paste.value;
    checked = null; saveJson.disabled = true;
    if (!input.trim()) { say('先把 JSON 粘进来。'); return; }
    check.disabled = true;
    try {
      const result = await postGame('scenarios', { op: 'validate', input, world });
      checked = input; saveJson.disabled = false;
      say('《' + result.title + '》校验通过。');
    } catch (e) {
      say('校验没过：' + e.message);
    } finally { check.disabled = false; }
  };
  paste.addEventListener('input', () => { checked = null; saveJson.disabled = true; });
  saveJson.onclick = async () => {
    if (checked !== paste.value) return;
    if (await store(paste.value)) { paste.value = ''; checked = null; saveJson.disabled = true; }
  };
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      if (file.size > 400000) throw Error('这个文件 ' + Math.round(file.size / 1024) + ' KB，太大了；剧本 JSON 一般就几 KB。');
      const text = await file.text();
      if (!text.trim()) throw Error('这个文件是空的。');
      paste.value = text;
      paste.dispatchEvent(new Event('input'));
      pasteBox.open = true;
      say('已读入「' + file.name + '」，正在校验…');
      check.click();
    } catch (e) {
      say(e.message);
    } finally {
      fileInput.value = '';
    }
  });

  await paint();
}

// 回放：直接读这一局的真存档，按回合摊出来，不跳去官方那张列表页。
let replayReturn = null;
const REPLAY_NOISE = /^(刷新剧本|放弃这一桌|GM：写法：|2 位玩家已入座)/;
async function openReplay(matchId) {
  const mask = el('div', 'wd-sheet-mask');
  const sheet = el('section', 'wd-sheet wd-replay-sheet');
  const head = el('div', 'wd-sheet-head');
  const close = el('button', 'wd-btn wd-sheet-close', '收起');
  const back = el('button', 'wd-btn wd-replay-back', '← 返回存档');
  const acts = el('div', 'wd-sheet-actions');
  acts.append(back, close);
  head.append(el('h3', 'wd-sheet-title', '回放'), acts);
  const body = el('div', 'wd-sheet-body wd-replay-body');
  body.append(el('p', 'wd-saves-msg', '正在翻这一局的记录…'));
  sheet.append(head, body);
  mask.append(sheet);
  document.body.append(mask);
  const shut = () => { mask.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = event => { if (event.key === 'Escape') { event.stopPropagation(); shut(); } };
  close.onclick = shut;
  back.onclick = () => { const r = replayReturn; replayReturn = null; shut(); openSaves(r); };
  mask.addEventListener('click', event => { if (event.target === mask) shut(); });
  document.addEventListener('keydown', onKey, true);
  makeDraggable(sheet, head, 'replay');

  let match;
  try {
    const url = new URL('/plugins/games/api', location.origin);
    url.searchParams.set('id', matchId);
    const res = await fetch(url);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Error(json?.error || ('HTTP ' + res.status));
    match = json?.match;
  } catch (e) {
    body.replaceChildren(el('p', 'wd-saves-msg', '翻不到这一局的记录：' + (e?.message || e)));
    return;
  }
  if (!match) { body.replaceChildren(el('p', 'wd-saves-msg', '没有这一局的记录。')); return; }

  const events = Array.isArray(match.events) ? match.events : [];
  const moves = Array.isArray(match.moves) ? match.moves : [];
  const view = match.view || moves.at(-1)?.view || {};
  const board = view.board || {};
  const names = {};
  for (const p of (view.players || [])) if (p && p.seat != null) names[p.seat] = p.name;

  const groups = new Map();
  for (const ev of events) {
    if (!ev || !(ev.round >= 1) || ev.kind === 'system') continue;
    const text = String(ev.text ?? '').trim();
    if (!text || REPLAY_NOISE.test(text)) continue;
    if (!groups.has(ev.round)) groups.set(ev.round, []);
    groups.get(ev.round).push(ev);
  }
  const narrByRound = new Map();
  for (const mv of moves) {
    const r = mv?.round;
    const nar = mv?.view?.board?.narrative;
    if (r >= 1 && nar) narrByRound.set(r, nar);
  }
  const rounds = [...new Set([...groups.keys(), ...narrByRound.keys()])].sort((a, b) => a - b);

  body.replaceChildren();
  const when = match.startedAt ? match.startedAt.slice(0, 16).replace('T', ' ') : '';
  const stateText = match.finished ? (match.abandoned || view.phase === 'lobby' ? '门厅没收就散了' : '已收局') : (match.suspended ? '已搁置' : '未结束');
  const titleText = board.scenario?.title || match.title || '双人跑团';
  const meta = el('div', 'wd-replay-meta');
  meta.append(el('strong', '', titleText), el('span', '', [when, stateText, rounds.length ? '共 ' + rounds.length + ' 轮' : ''].filter(Boolean).join(' · ')));
  body.append(meta);
  if (!rounds.length) {
    body.append(el('p', 'wd-saves-msg', view.phase === 'lobby' ? '这一局在门厅就散了，没开场。' : '这一局没有留下回合记录。'));
    return;
  }
  for (const round of rounds) {
    const box = el('section', 'wd-sheet-round wd-replay-round');
    box.append(el('div', 'wd-sheet-tag', '第 ' + round + ' 轮'));
    for (const ev of (groups.get(round) || [])) {
      const row = el('p', 'wd-replay-ev' + (ev.kind === 'chat' ? ' is-chat' : ''));
      if (ev.kind === 'chat') {
        row.append(el('b', '', (names[ev.seat] || '同桌') + '：'), document.createTextNode(displayText(ev.text)));
      } else {
        row.append(document.createTextNode(displayText(ev.text)));
      }
      box.append(row);
    }
    const nar = narrByRound.get(round);
    if (nar) box.append(el('p', 'wd-replay-scene', String(nar).trim()));
    body.append(box);
  }
  const ending = String(board.ending || moves.at(-1)?.view?.board?.ending || '').trim();
  if (ending) {
    const end = el('section', 'wd-replay-end');
    end.append(el('div', 'wd-sheet-tag', '结局'), el('p', 'wd-replay-scene', ending));
    body.append(end);
  }
}

async function openSaves(restore = null) {
  const mask = el('div', 'wd-sheet-mask');
  const sheet = el('div', 'wd-sheet wd-saves-sheet');
  const head = el('div', 'wd-sheet-head');
  head.append(el('h3', 'wd-sheet-title', '存档'));
  const close = el('button', 'wd-btn wd-sheet-close', '收起');
  head.append(close);
  const tabs = el('div', 'wd-saves-tabs');
  const tabMatch = el('button', 'wd-btn wd-saves-tab is-on', '对局存档');
  const tabPark = el('button', 'wd-btn wd-saves-tab', '搁置中');
  const tabSnap = el('button', 'wd-btn wd-saves-tab', '存档位');
  tabMatch.type = 'button'; tabSnap.type = 'button'; tabPark.type = 'button';
  tabs.append(tabMatch, tabPark, tabSnap);
  const body = el('div', 'wd-sheet-body');
  const foot = el('div', 'wd-saves-foot');
  const menu = el('button', 'wd-btn wd-btn-main', '回到剧本菜单');
  const official = el('button', 'wd-btn', '历史对局页');
  official.title = '官方那张页，只列当前会话的局，能逐回合回放。';
  foot.append(menu, official);
  sheet.append(head, tabs, body, foot);
  mask.append(sheet);
  document.body.append(mask);

  const shut = () => { mask.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = event => { if (event.key === 'Escape') { event.stopPropagation(); shut(); } };
  close.onclick = shut;
  mask.addEventListener('click', event => { if (event.target === mask) shut(); });
  document.addEventListener('keydown', onKey, true);
  menu.onclick = () => { shut(); location.assign(BASE + 'table'); };
  official.onclick = () => { shut(); document.getElementById('history-tab')?.click(); };
  makeDraggable(sheet, head, 'saves');

  let active = null;
  try { active = (await tableCommand())?.active ?? null; } catch { active = null; }

  // 平台 0.1.15 起能搁置 / 恢复：把当前这桌搁到一边，再把选中的那一局恢复出来。
  async function switchMatch(save, status) {
    const say = text => { if (status?.isConnected) status.textContent = text; };
    say('先看这一桌的现状…');
    const cur = (await tableCommand()).active;
    if (cur && cur.id !== save.id && !cur.finished) {
      say('先把当前这一桌搁到一边…');
      await tableCommand({ op: 'suspend', id: cur.id, version: cur.version });
    }
    let v = Number(save.version) || 0;
    if (!save.suspended) {
      say('先把这一局挂起一下…');
      await tableCommand({ op: 'suspend', id: save.id, version: v });
      v += 1;
    }
    say('正在切到这一局…');
    await tableCommand({ op: 'resume', id: save.id, version: v });
    location.href = BASE + 'table';
  }

  // 「放弃这一局」：把搁置的局恢复出来，再按它此刻的阶段收掉——门厅交 lobby-abandon，桌上交 finish。
  async function abandonParked(save, status) {
    const say = text => { if (status?.isConnected) status.textContent = text; };
    say('先看这一桌的现状…');
    const cur = (await tableCommand()).active;
    if (cur && cur.id !== save.id && !cur.finished) {
      say('先把当前这一桌搁到一边…');
      await tableCommand({ op: 'suspend', id: cur.id, version: cur.version });
    }
    say('把这一局恢复出来，好把它收掉…');
    await tableCommand({ op: 'resume', id: save.id, version: Number(save.version) || 0 });
    const live = (await tableCommand()).active;
    if (!live || live.id !== save.id) throw Error('没能恢复这一局。');
    const phase = live.view?.phase;
    const acts = live.view?.actions || [];
    const pick = phase === 'lobby'
      ? acts.find(x => x.id === 'lobby-abandon')
      : acts.find(x => x.id === 'finish');
    if (!pick) throw Error('这一局眼下没有可用的收尾动作（' + (phase || '未知') + '）。');
    say('正在放弃…');
    await tableCommand({ op: 'action', id: live.id, version: live.version, action: pick.id });
  }

  const paintMatches = async () => {
    body.replaceChildren(el('p', 'wd-saves-msg', '正在翻存档…'));
    let data;
    try { data = await postGame('saves', {}); }
    catch (e) { body.replaceChildren(el('p', 'wd-saves-msg', '没翻到存档：' + e.message)); return; }
    if (!mask.isConnected) return;
    const all = Array.isArray(data.saves) ? data.saves : [];
    const saves = all.filter(save => !(save.suspended && !save.finished));
    body.replaceChildren();
    if (!saves.length) {
      body.append(el('p', 'wd-saves-msg', all.length ? '没有对局存档了——搁置的那些在「搁置中」那一栏。' : '这个会话里还没有存档。开一局之后，这里会列出每一桌。'));
      return;
    }
    for (const save of saves) {
      const isActive = Boolean(active && active.id === save.id);
      const when = save.startedAt ? save.startedAt.slice(0, 16).replace('T', ' ') : '';
      const state = save.finished
        ? (save.abandoned ? '门厅没收就散了' : '已收局')
        : (save.phase === 'lobby' ? '门厅还开着，没开场' : '玩到第 ' + save.round + ' 轮') + (save.suspended ? '（已搁置）' : '');
      const row = el('article', 'wd-save' + (isActive ? ' is-active' : ''));
      const main = el('div', 'wd-save-main');
      main.append(el('h4', '', save.title), el('p', '', state + (when ? ' · ' + when : '')));
      row.append(main);
      const line = el('p', 'wd-saves-msg', '');
      const enter = el('button', 'wd-btn', isActive && !save.finished ? '回到这一桌' : save.finished ? '看回放' : '切到这一局');
      if (isActive && !save.finished) {
        enter.onclick = () => location.assign(BASE + 'table');
      } else if (save.finished) {
        enter.onclick = () => { replayReturn = { tab: 'match', scroll: sheet.scrollTop }; shut(); openReplay(save.id); };
      } else {
        enter.onclick = async () => {
          if (enter.dataset.armed !== '1') {
            enter.dataset.armed = '1';
            enter.textContent = '再点一次：搁起当前这桌，切过去';
            line.textContent = '切过去会把当前这张桌搁到一边（不收局、不写感想），之后还能从这张表里切回来。';
            return;
          }
          enter.disabled = true;
          try { await switchMatch(save, line); }
          catch (error) {
            enter.disabled = false;
            enter.dataset.armed = '';
            enter.textContent = '切到这一局';
            line.textContent = '没切成：' + (error?.message || error);
          }
        };
      }
      row.append(enter);
      body.append(row, line);
    }
  };

  const paintSnaps = async () => {
    body.replaceChildren(el('p', 'wd-saves-msg', '正在翻存档位…'));
    let data;
    try { data = await postGame('saves/list', {}); }
    catch (e) { body.replaceChildren(el('p', 'wd-saves-msg', '没翻到存档位：' + e.message)); return; }
    if (!mask.isConnected) return;
    const snaps = Array.isArray(data.snaps) ? data.snaps : [];
    body.replaceChildren();
    body.append(el('p', 'wd-saves-msg', '存档位是桌上按「存个点」抄下来的一份完整状态。读它＝拿那一刻开一张新桌，原来那局不受影响，同一份可以读好几次。'));
    if (!snaps.length) {
      body.append(el('p', 'wd-saves-msg', '还没有存档位。在桌上打开「局内 → 存个点」就能存一份。'));
      return;
    }
    for (const snap of snaps) {
      const when = snap.savedAt ? snap.savedAt.slice(0, 16).replace('T', ' ') : '';
      const row = el('article', 'wd-save wd-snap-row');
      const main = el('div', 'wd-save-main');
      main.append(el('h4', '', snap.label || '（没起名）'));
      main.append(el('p', '', '第 ' + (snap.round || 1) + ' 轮' + (when ? ' · ' + when : '')));
      row.append(main);
      const go = el('button', 'wd-btn wd-btn-main', '继续这一份');
      go.type = 'button';
      const del = el('button', 'wd-btn', '删掉');
      del.type = 'button';
      const line = el('p', 'wd-saves-msg', '');
      go.onclick = async () => {
        if (go.dataset.armed !== '1') {
          go.dataset.armed = '1';
          go.textContent = '再点一次：会收掉当前桌再读';
          line.textContent = '读档会先把现在这一桌收掉（局后记录照写），再拿这份开一张新桌。';
          return;
        }
        go.disabled = true; del.disabled = true;
        line.textContent = '正在读档…';
        try {
          await resumeSnapshot(snap, line);
        } catch (error) {
          go.disabled = false; del.disabled = false;
          go.dataset.armed = '';
          go.textContent = '继续这一份';
          line.textContent = '没读成：' + (error?.message || error);
        }
      };
      del.onclick = async () => {
        if (del.dataset.armed !== '1') {
          del.dataset.armed = '1';
          del.textContent = '再点一次，真删？';
          return;
        }
        del.disabled = true; go.disabled = true;
        line.textContent = '正在删…';
        try {
          await postGame('saves/delete', { id: snap.id });
          if (mask.isConnected) await paintSnaps();
        } catch (error) {
          del.disabled = false; go.disabled = false;
          del.dataset.armed = ''; del.textContent = '删掉';
          line.textContent = '没删成：' + (error?.message || error);
        }
      };
      row.append(go, del);
      body.append(row, line);
    }
  };

  const paintPark = async () => {
    body.replaceChildren(el('p', 'wd-saves-msg', '正在翻搁置的局…'));
    let data;
    try { data = await postGame('saves', {}); }
    catch (e) { body.replaceChildren(el('p', 'wd-saves-msg', '没翻到存档：' + e.message)); return; }
    if (!mask.isConnected) return;
    const park = (Array.isArray(data.saves) ? data.saves : []).filter(save => save.suspended && !save.finished);
    body.replaceChildren();
    body.append(el('p', 'wd-saves-msg', '搁置的局：不收局、不写感想，切过去接着玩。切的时候会把当前这桌搁到一边。'));
    if (!park.length) {
      body.append(el('p', 'wd-saves-msg', '现在没有搁置的局。在桌上「局内 → 搁置这一局」可以把它挂起来。'));
      return;
    }
    for (const save of park) {
      const when = save.startedAt ? save.startedAt.slice(0, 16).replace('T', ' ') : '';
      const state = save.phase === 'lobby' ? '门厅还开着，没开场' : '玩到第 ' + save.round + ' 轮';
      const row = el('article', 'wd-save');
      const main = el('div', 'wd-save-main');
      main.append(el('h4', '', save.title), el('p', '', state + (when ? ' · ' + when : '')));
      row.append(main);
      const line = el('p', 'wd-saves-msg', '');
      const enter = el('button', 'wd-btn wd-btn-main', '切到这一局');
      enter.type = 'button';
      enter.onclick = async () => {
        if (enter.dataset.armed !== '1') {
          enter.dataset.armed = '1';
          enter.textContent = '再点一次：搁起当前这桌，切过去';
          line.textContent = '切过去会把当前这张桌搁到一边（不收局、不写感想），之后还能从这张表里切回来。';
          return;
        }
        enter.disabled = true;
        try { await switchMatch(save, line); }
        catch (error) {
          enter.disabled = false;
          enter.dataset.armed = '';
          enter.textContent = '切到这一局';
          line.textContent = '没切成：' + (error?.message || error);
        }
      };
      const drop = el('button', 'wd-btn', '放弃这一局');
      drop.type = 'button';
      drop.onclick = async () => {
        if (drop.dataset.armed !== '1') {
          drop.dataset.armed = '1';
          drop.textContent = '再点一次，真放弃';
          line.textContent = '放弃就是直接把这一局收掉，不玩到底；收了就散了。';
          return;
        }
        drop.disabled = true; enter.disabled = true;
        try {
          await abandonParked(save, line);
          line.textContent = '放弃了。';
          await paintPark();
        } catch (error) {
          drop.disabled = false; enter.disabled = false;
          drop.dataset.armed = ''; drop.textContent = '放弃这一局';
          line.textContent = '没放弃成：' + (error?.message || error);
        }
      };
      row.append(enter, drop);
      body.append(row, line);
    }
  };

  const paintTab = which => {
    tabMatch.classList.toggle('is-on', which === 'match');
    tabPark.classList.toggle('is-on', which === 'park');
    tabSnap.classList.toggle('is-on', which === 'snap');
    return which === 'snap' ? paintSnaps() : which === 'park' ? paintPark() : paintMatches();
  };
  tabMatch.onclick = () => void paintTab('match');
  tabPark.onclick = () => void paintTab('park');
  tabSnap.onclick = () => void paintTab('snap');
  const startTab = restore?.tab === 'snap' || restore?.tab === 'park' ? restore.tab : 'match';
  void paintTab(startTab).then(() => {
    if (!restore || !restore.scroll) return;
    const put = () => { if (sheet.isConnected) sheet.scrollTop = restore.scroll; };
    put();
    requestAnimationFrame(put);
  });
}
function renderLobby(root, match, allowAbandon = false) {
  root.classList.add('wd-lobby');
  const top = el('header', 'wd-foyer-head');
  const title = el('div');
  const collection = el('small');
  title.append(collection, el('h1','','双人跑团'),
    el('p','','两人一桌，一步一轮，裁判只写世界'));
  const valley = el('div','wd-valley');
  valley.setAttribute('aria-hidden','true');
  valley.innerHTML = '<svg viewBox="0 0 350 125" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="1.6">' +
    '<circle cx="238" cy="41" r="28" fill="#dfb56b" stroke="none"/><path d="M5 89 64 54 103 73 166 23 214 68 278 42 345 86M120 59l35-17 8 5 10-9 20 12" opacity=".42"/>' +
    '<path d="M5 101Q65 70 129 93T343 97M29 108Q79 86 137 102T308 108M117 91V65l23-21 23 21v33M109 70l31-31 31 31m-31-31h47l26 29h-48m40 0v31m-54-60V26h10v13M132 93V75h12v21M179 78h10v10h-10z"/>' +
    [36,65,90,228,257,279,312].map((x,i)=>'<path transform="translate('+x+' '+(i<3?86:95)+') scale('+(0.68+i%3*.25)+')" d="M0 0v-53l-10 20h6l-12 16h9l-13 13h40L7-17h9L4-33h6L0-53" fill="#526755"/>').join('') + '</svg>';
  top.append(title,valley);
  const caption = el('div','wd-foyer-caption');
  const number = el('small');
  caption.append(el('h2','','挑选剧本'),number);
  const list = el('div','wd-choices');
  const options = el('div','wd-options');
  options.hidden = true;
  const foot = el('div','wd-foyer-foot');
  const status = el('p','wd-foyer-msg','正在取剧本…');
  status.setAttribute('role','status');
  const start = el('button','wd-btn wd-btn-main','开始');
  const settings = el('button','wd-btn','设置');
  const history = el('button','wd-btn','存档');
  start.disabled = true;
  settings.onclick = () => openSettingsOverlay(BASE+'settings');
  history.onclick = () => void openSaves();
  const packs = el('button','wd-btn','世界包');
  const scripts = el('button','wd-btn','剧本');
  scripts.title = '往这个世界里贴一个自定义剧本，或者选一份 JSON 文件导进来。';
  scripts.onclick = () => void openScenarioPack(() => selectedWorld, () => void refresh());

  packs.title = '导入别人的世界，或把这个世界打包发出去。';
  packs.onclick = () => void openWorldPacks();
  foot.append(start,settings,history,packs,scripts);
  // 常驻：门厅只要还开着（没开场、也没作废），右下角就留一颗「放弃这一桌」。
  // 平台一局一桌，点了它就能去玩别的；不用等门厅卡住才冒出来。
  const abandon = match && match.finished !== true && !match.view?.finished && match.view?.phase === 'lobby'
    ? el('button','wd-btn wd-btn-abandon','放弃这一桌') : null;
  if (abandon) {
    abandon.title = '把这一桌散掉，好去开别的游戏。已经开场的局不会出现在这里，得回桌上收局。';
    abandon.style.marginLeft = 'auto';
    // 刚开出的空门厅（还没挑剧本）不摆它：这一桌还没东西可放弃。
    // 只有选中剧本之后才露出；救援路径（allowAbandon）照旧一直显示。
    if (!allowAbandon) abandon.style.display = 'none';
    foot.append(abandon);
    abandon.onclick = async () => {
      if (abandon.disabled) return;
      if (abandon.dataset.armed !== '1') {
        abandon.dataset.armed = '1';
        abandon.textContent = '再点一次，真放弃？';
        return;
      }
      abandon.disabled = true;
      status.textContent = '正在收拾这一桌…';
      try {
        await abandonDesk(match);
        status.textContent = '散了。这个标签页会自动刷新，之后就能重开一局。';
        abandon.textContent = '已放弃';
        setTimeout(() => location.reload(), 900);
      } catch (e) {
        status.textContent = e.message;
        abandon.disabled = false; abandon.dataset.armed = '';
        abandon.textContent = '放弃这一桌';
      }
    };
  }
  root.append(top,caption,list,options,foot,status);
  let selected = '', current, dirty = false, loading = false, moreOpen = false;
  let relicOffer = null;
  // 上次选过的剧本：记在浏览器里，按世界分别存；门厅一开就自动选回它。
  const PICK_STORE = 'wd-lobby-picks';
  const readPicks = () => { try { return JSON.parse(localStorage.getItem(PICK_STORE) || '{}') || {}; } catch { return {}; } };
  let selectedWorld = deskWorld(match);
  const worldRow = el('label','wd-world-row');
  const worldSelect = el('select');
  worldSelect.id = 'wd-world';
  worldRow.append(el('span','','世界'),worldSelect);
  worldSelect.onchange = () => void refresh(worldSelect.value);
  // 平台轮询会在换世界后重绘同一张门厅，沿用本地已填写的控件。
  if (match) lobbyUpdates.set(root, fresh => {
    if (fresh.id !== match.id) return false;
    if (fresh.version > match.version) {
      match = fresh;
      if (!loading && !starting) void refresh(deskWorld(fresh));
    }
    return true;
  });
  const controls = {};
  function parameters(data) {
    options.replaceChildren();
    const s = data.settings;
    const field = (name, label, value, pairs, target) => {
      const row = el('label');
      const input = el(pairs ? 'select' : 'input');
      input.name = name;
      if (pairs) for (const [key,text] of Object.entries(pairs)) input.add(new Option(text,key));
      if (typeof value === 'boolean') {
        input.type = 'checkbox'; input.checked = value;
        row.append(input,el('span','',label)); row.className = 'wd-switch';
      } else {
        if (!pairs) input.maxLength = 6;
        input.value = value;
        row.append(el('span','',label),input);
      }
      input.oninput = () => { dirty = true; };
      controls[name] = input;
      (target || options).append(row);
    };
    {
      const hadWhale = match ? (match.view?.players ?? []).some(p => p.role === 'whale') : true;
      field('inviteWhale','邀请鲸席',hadWhale);
    }
    {
      // 名字：这一桌怎么称呼你们。留在门厅草稿里，点「开始」时一起带过去。
      const seated = {};
      for (const p of match?.view?.players ?? []) if (p.role) seated[p.role] = String(p.name ?? '');
      // 名字记在浏览器里：下次开门厅自动填回上次用的，不用每次重填。
      const NAME_STORE = 'wd-player-names';
      const readNames = () => { try { return JSON.parse(localStorage.getItem(NAME_STORE) || '{}') || {}; } catch { return {}; } };
      const nameField = (key, label, value, hint) => {
        const row = el('label');
        const input = el('input');
        input.name = key; input.type = 'text'; input.maxLength = 12;
        input.value = readNames()[key] || value; input.placeholder = '留空就用默认';
        input.oninput = () => { dirty = true; try { const o = readNames(); const v = input.value.trim(); if (v) o[key] = v; else delete o[key]; localStorage.setItem(NAME_STORE, JSON.stringify(o)); } catch {} };
        const tail = el('span','',hint);
        tail.style.cssText = 'font-size:12px;color:#93917f;';
        row.append(el('span','',label), input, tail);
        controls[key] = input;
        options.append(row);
      };
      nameField('humanName', '你的名字', seated.human ?? '', '游戏里就这样称呼你');
      nameField('whaleName', '同伴的名字', seated.whale ?? '', '没请鲸席时不用管');
    }
    if (match) {
      const has = (match.view?.players ?? []).some(p => p.role === 'whale');
      const names = (match.view?.players ?? []).map(p => p.seat).filter(Boolean);
      const note = el('div','wd-seat-note', has ? ('这一桌坐着：' + names.join(' + ') + '。') : '这一桌只有你一个人——开桌时没请鲸席。');
      note.style.cssText = 'grid-column:1/-1;font-size:12px;line-height:1.7;color:#6b6a60;border-top:1px dashed rgba(0,0,0,.12);padding-top:8px;margin-top:2px;';
      const hint = el('span', '', ' 上面那颗勾还能改：门厅还没开场，点「开始」时会按新席位把这一张重开，什么都不会丢。');
      hint.style.color = '#93917f';
      note.append(hint);
      options.append(note);
    }
    const more = el('details','wd-more');
    more.append(el('summary','','更多选项 · 起点 / 基调 / 时辰 / 天气 / 细节'));
    // 起点不是「跟随剧本」时自己摊开，免得设了却看不见。
    more.open = moreOpen || (s.startRoom && s.startRoom !== 'followScenario');
    more.addEventListener('toggle', () => { moreOpen = more.open; });
    options.append(more);
    field('startRoom','起始房间',s.startRoom,{ followScenario: '跟随剧本', ...data.rooms }, more);
    field('tone','基调',s.tone,data.tones, more);
    field('phase','开场时辰',s.clock.phase,Object.fromEntries(data.phases.map(p => [p,p])), more);
    field('weather','天气',s.clock.weather, null, more);
    field('vectorRecall','向量召回',s.vectorRecall, null, more);
    field('tableHint','桌边提示',s.tableHint, null, more);
    // 遗物并进「带纪念物」：只有解锁过才出现，勾上就一起带。
    relicOffer = (data.relics ?? [])[0] || null;
    field('carryLegacy', relicOffer ? ('带纪念物 · 附赠遗物「' + relicOffer.name + '」') : '带纪念物', s.carryLegacy, null, more);
    controls.carryLegacy.title = relicOffer ? (relicOffer.desc || relicOffer.name) : '';
  }
  function choose(id) {
    selected = id;
    if (id) { try { const p = readPicks(); p[selectedWorld] = id; localStorage.setItem(PICK_STORE, JSON.stringify(p)); } catch {} }
    for (const card of list.children) {
      const on = card.dataset.id === id;
      card.classList.toggle('is-chosen',on);
      const button = card.querySelector('.wd-pick');
      button.setAttribute('aria-pressed',String(on));
      button.textContent = on ? '已选中' : '选它';
    }
    options.hidden = !id;
    start.disabled = !id || starting;
    status.textContent = starting ? '正在开场…' : id ? '' : '选一个剧本，再调整这一桌的开场。';
    if (abandon && !allowAbandon) abandon.style.display = id ? '' : 'none';
  }
  async function refresh(world = selectedWorld, deleted) {
    if (deleted && deleted !== selectedWorld) world = selectedWorld;
    if (!root.isConnected || loading) return;
    const switching = Boolean(current && world && world !== selectedWorld);
    worldSelect.disabled = true;
    if (switching) {
      start.disabled = true;
      if (abandon) abandon.disabled = true;
      list.inert = true;
      status.textContent = '正在换世界…';
    }
    loading = true;
    try {
      if (switching && match) match = await syncLobbyWorld(match, world);
      const data = await postGame('lobby', { world: world || undefined });
      if (!root.isConnected) return;
      if (world && data.worldId !== world) throw Error('门厅返回的世界不一致，请刷新重试。');
      // 内容一样也要先记账：不然来回切世界后 selectedWorld 停在旧值，
      // 下一次刷新会被判成「又在换世界」，白提交一遍 lobby-refresh。
      const sameAsBefore = Boolean(current) && JSON.stringify(current) === JSON.stringify(data);
      selectedWorld = data.worldId;
      current = data;
      if (sameAsBefore) { worldSelect.value = data.worldId; return; }
      const worlds = data.worlds ?? [];
      const worldTitle = worlds.find(w => w.id === data.worldId)?.title || data.worldId;
      collection.textContent = worldTitle ? worldTitle + '　 /　剧本集' : '剧本集';
      worldSelect.replaceChildren(...worlds.map(w => new Option(w.title || w.id,w.id)));
      worldSelect.value = data.worldId;
      if (worlds.length > 1) caption.before(worldRow);
      else worldRow.remove();
      if (!dirty) parameters(data);
      else {
        const room = controls.startRoom;
        const previous = room.value;
        room.replaceChildren(new Option('跟随剧本','followScenario'),
          ...Object.entries(data.rooms).map(([id,name]) => new Option(name,id)));
        room.value = Object.hasOwn(data.rooms,previous) || previous === 'followScenario' ? previous : 'followScenario';
      }
      selectedWorld = data.worldId;
      current = data;
      number.textContent = data.cards.length + ' 份剧本';
      list.replaceChildren();
      for (const sc of data.cards) {
        const card = el('article','wd-choice');
        card.dataset.id = sc.id;
        const tools = el('div','wd-choice-tools');
        if (sc.custom) {
          const remove = el('button','wd-remove','删除');
          remove.onclick = async () => {
            if (!confirm('删除《'+sc.title+'》？已开局的存档会保留。')) return;
            try { await postGame('scenarios',{op:'delete',id:sc.id,world:data.worldId}); await refresh(); }
            catch (e) { status.textContent = e.message; }
          };
          tools.append(remove);
        }
        const pick = el('button','wd-pick','选它');
        pick.setAttribute('aria-label','选择《'+sc.title+'》');
        pick.onclick = () => choose(sc.id);
        tools.append(pick);
        const heading = el('h3','',sc.title);
        if (sc.genre) heading.append(el('span','wd-genre',sc.genre));
        if (sc.length) heading.append(el('span','wd-len',sc.length));
        card.append(el('small','',sc.custom ? '自定义' : '内置 · ' + (worldTitle || '剧本')),
          heading,el('p','',sc.hook),tools);
        list.append(card);
      }
      const memoPick = readPicks()[data.worldId];
      const wantedPick = [memoPick, data.settings?.scenario].find(id => id && data.cards.some(c => c.id === id)) || '';
      choose(switching ? wantedPick : data.cards.some(c=>c.id===selected) ? selected : wantedPick);
    } catch (e) {
      if (switching) {
        worldSelect.value = selectedWorld;
        // 平台可能已换桌面，随后目录请求才失败。把这张门厅也切回原世界。
        if (match && deskWorld(match) === world) {
          try { match = await syncLobbyWorld(match, selectedWorld); }
          catch (restoreError) {
            status.textContent = e.message + '（恢复原世界失败，' + restoreError.message + '）';
            return;
          }
        }
      }
      status.textContent = e.message;
    } finally {
      loading = false;
      worldSelect.disabled = starting;
      if (switching) {
        list.inert = false;
        start.disabled = starting || !selected;
        if (abandon) abandon.disabled = false;
      }
    }
  }
  start.onclick = async () => {
    if (!selected || starting || loading) return;
    const c = controls;
    const draft = { world:selectedWorld, startRoom:c.startRoom.value, tone:c.tone.value, vectorRecall:c.vectorRecall.checked,
      tableHint:c.tableHint.checked, carryLegacy:c.carryLegacy.checked, relic:Boolean(relicOffer && c.carryLegacy.checked),
      humanName:c.humanName.value.trim(), whaleName:c.whaleName.value.trim(),
      clock:{phase:c.phase.value, weather:c.weather.value.trim()} };
    // 名字最多 12 个字，跟引擎那边同一条线。
    for (const key of ['humanName','whaleName']) {
      draft[key] = Array.from(draft[key]).slice(0, 12).join('');
    }
    try { const o = JSON.parse(localStorage.getItem('wd-player-names') || '{}') || {}; for (const key of ['humanName','whaleName']) { if (draft[key]) o[key] = draft[key]; else delete o[key]; } localStorage.setItem('wd-player-names', JSON.stringify(o)); } catch {}
    if (!/^\p{Script=Han}{1,6}$/u.test(draft.clock.weather)) {
      status.textContent = '天气请填 1 到 6 个汉字'; c.weather.focus(); return;
    }
    starting = true;
    worldSelect.disabled = true;
    start.disabled = true;
    status.textContent = '正在开场…';
    const action = 'begin-' + selected;
    try {
      let desk = match;
      const wantWhale = c.inviteWhale.checked;
      if (desk && desk.view?.phase === 'lobby') {
        const hasWhale = (desk.view?.players ?? []).some(p => p.role === 'whale');
        const stale = desk.finished === true;
        if (stale) desk = null;               // 收了但没开场的门厅：不占位，直接开新的
        else if (hasWhale !== wantWhale) {
          // 席位只能在开桌那一刻定下：门厅还没开场，改席位＝把这一张散掉、按新席位重开一张。
          status.textContent = wantWhale ? '正在把同伴请上桌…' : '正在把同伴撤下…';
          try { await abandonDesk(desk); }
          catch (e) { status.textContent = e.message; throw e; }
          desk = null;
        }
      }
      if (!desk) {
        let created;
        for (let attempt = 0; attempt < 8 && !created; attempt++) {
          try {
            created = await tableCommand({ op:'start', gameId:GAME_ID, seating:{ inviteWhale: wantWhale } });
          } catch (e) {
            // 刚作废的那张门厅，平台可能还认一会儿；原文是「请先完成当前对局及局后记录」。
            if (!/请先完成当前对局|及局后记录/.test(e.message) || attempt === 7) throw e;
            await new Promise(r => setTimeout(r, 400));
          }
        }
        desk = (await tableCommand()).active;
        if (desk?.id !== created.id) throw Error('当前桌已变化，请重新进入。');
      }
      // 首次开桌或换席重开时，平台先按持久设置建桌，此时才有 artKey。
      desk = await syncLobbyWorld(desk, draft.world);
      if (!desk.view.board?.artKey || !desk.view.actions.some(a=>a.id===action)) {
        // 设置浮层里刚存的新剧本还不在平台动作快照里。
        await lobbyAction(desk,'lobby-refresh');
        const fresh = (await tableCommand()).active;
        if (fresh?.id !== desk.id || !fresh.view.actions.some(a=>a.id===action)) throw Error('剧本列表已变化，请重选。');
        desk = fresh;
      }
      await stageAction(desk, { action, payload: draft });
      status.textContent = '已开场。';
    } catch(e) {
      const line = document.querySelector('#board .wd-foyer-msg') || status;
      line.textContent = e.message;
    } finally {
      starting = false;
      worldSelect.disabled = false;
      start.disabled = !selected;
      const visible = document.querySelector('#board .wd-lobby');
      if (visible && visible !== root) {
        visible.querySelector('.wd-foyer-foot button').disabled = !visible.querySelector('.is-chosen');
        const selector = visible.querySelector('#wd-world');
        if (selector) selector.disabled = false;
      }
    }
  };
  lobbyRefresh = refresh;
  void refresh();
}

// 平台在尚未开桌时不会调用 renderBoard。只在本游戏可开桌时把同一门厅放到开桌页。
function mountEntry() {
  const games = document.getElementById('games');
  if (!games || document.documentElement.dataset.game !== GAME_ID) return;
  let rescuing = false, rescuedAt = 0;
  const style = () => {
    if (document.querySelector('link[href*="/'+GAME_ID+'/board.css"]')) return;
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = BASE+'board.css?v=' + Date.now(); document.head.append(css);
  };
  const attach = async () => {
    const games = document.getElementById('games');
    if (!games || document.documentElement.dataset.game !== GAME_ID) return;
    if (games.closest('[hidden]') || games.querySelector('.wd-lobby')) return;
    const form = games.querySelector('form.table-start');
    const blocked = !form || form.querySelector('button[type=submit]')?.disabled;
    style();
    if (!blocked) {
      const root = el('div','wd');
      games.append(root);
      renderLobby(root,null);
      return;
    }
    // 开桌被挡住（多半是上一张门厅没收）：如果那张正是我们没开场的桌，就把「放弃」摆出来。
    if (rescuing || Date.now() - rescuedAt < 5000) return;
    rescuing = true;
    try {
      const desk = (await tableCommand()).active;
      if (!desk || desk.gameId !== GAME_ID || desk.finished || desk.view?.phase !== 'lobby') return;
      if (!games.isConnected || games.closest('[hidden]') || games.querySelector('.wd-lobby')) return;
      const root = el('div','wd');
      games.append(root);
      renderLobby(root, desk, true);
      // 这张门厅还卡着，平台不会放新的一局；先让「放弃这一桌」显眼。
      const msg = root.querySelector('.wd-foyer-msg');
      if (msg) msg.textContent = '上一张门厅没开场就放下了，平台会挡住新开的一局。先点下面那颗「放弃这一桌」。';
    } catch { /* 取不到就当没这回事 */ }
    finally { rescuing = false; rescuedAt = Date.now(); }
  };
  new MutationObserver(attach).observe(games,{childList:true});
  attach();
}
if (typeof window !== 'undefined') {
  mountEntry();
  window.addEventListener('focus',()=>lobbyRefresh?.());
  window.addEventListener('message', e=>{
    if (e.origin!==location.origin) return;
    if (e.data?.type==='wd-scenarios-changed') lobbyRefresh?.();
    if (e.data?.type==='wd-world-changed' && e.source===settingsOverlay?.querySelector('iframe')?.contentWindow) {
      lobbyRefresh?.(e.data.world);
    }
  });
  if (typeof BroadcastChannel !== 'undefined') {
    const updates = new BroadcastChannel('duo-rpg-scenarios');
    updates.onmessage = () => lobbyRefresh?.();
  }
}


// 任务分幕：数组里带 phase 就按幕分组；状态判定与后端 buildTail 对齐
// （done：该幕所有任务均非 open；active：第一个仍有 open 的幕；locked：之后的幕）。
function questPhases(quests) {
  const list = Array.isArray(quests) ? quests : [];
  if (!list.some(q => q && q.phase)) return null;
  const groups = [];
  for (const q of list) {
    const name = q.phase || '未分幕';
    const last = groups[groups.length - 1];
    if (last && last.name === name) last.items.push(q);
    else groups.push({ name, items: [q] });
  }
  for (const g of groups) {
    g.total = g.items.length;
    g.closed = g.items.filter(q => (q.state || 'open') !== 'open').length;
  }
  const activeIdx = groups.findIndex(g => g.items.some(q => (q.state || 'open') === 'open'));
  groups.forEach((g, i) => {
    g.state = activeIdx === -1 ? 'done' : (i < activeIdx ? 'done' : (i === activeIdx ? 'active' : 'locked'));
  });
  return groups;
}

export // 开场卡：这局在哪儿、为什么在这儿、要弄清什么。漫游档不列目标。
function briefCard(scene, view) {
  const sc = scene.scenario ?? {};
  const box = el('div', 'wd-brief');
  const head = el('div', 'wd-brief-head');
  head.append(el('span', 'wd-brief-tag', '这一局'));
  if (sc.title) head.append(el('span', 'wd-brief-title', sc.title));
  const where = (view.players ?? []).map(p => p.name + ' @ ' + (p.roomName ?? p.room)).join('　·　');
  if (where) head.append(el('span', 'wd-brief-where', where));
  box.append(head);
  if (!sc.unlimited && sc.hook) box.append(el('p', 'wd-brief-hook', sc.hook));
  if (sc.unlimited) {
    box.append(el('p', 'wd-brief-free', '漫游没有案子和输赢，想去哪就去哪，随时可以收局。'));
    return box;
  }
  const qs = scene.quests ?? [];
  if (qs.length) {
    const groups = questPhases(qs);
    const fold = document.createElement('details');
    fold.className = 'wd-brief-goals';
    const sum = document.createElement('summary');
    const marks = { done: '✓', failed: '✕', overturned: '↺', open: '·' };
    if (!(scene.history ?? []).length) fold.open = true;
    const briefLi = (q) => {
      const li = el('li');
      li.className = 'is-' + (q.state || 'open');
      li.append(el('span', 'wd-brief-mark', marks[q.state] ?? '·'), document.createTextNode(q.title ?? ''));
      if (q.note) li.append(el('em', 'wd-brief-note', q.note));
      return li;
    };
    if (!groups) {
      const closed = qs.filter(q => q.state === 'done' || q.state === 'failed').length;
      sum.textContent = '要弄清的事（' + closed + '/' + qs.length + '）';
      fold.append(sum);
      const list = el('ul');
      for (const q of qs) list.append(briefLi(q));
      fold.append(list);
    } else {
      const active = groups.find((g) => g.state === 'active');
      if (active) {
        sum.textContent = '要弄清的事 · ' + active.name + '（' + active.closed + '/' + active.total + '）';
        fold.append(sum);
        for (const g of groups) {
          if (g.state === 'done') {
            fold.append(el('div', 'wd-phase-done', '✓ ' + g.name + '（已结案 ' + g.closed + '/' + g.total + '）'));
          } else if (g.state === 'active') {
            const blk = el('div', 'wd-phase-active');
            blk.append(el('div', 'wd-phase-head', g.name));
            const list = el('ul');
            for (const q of g.items) list.append(briefLi(q));
            blk.append(list);
            fold.append(blk);
          }
        }
      } else {
        const closedAll = qs.filter(q => (q.state || 'open') !== 'open').length;
        sum.textContent = '要弄清的事 · 已全数查明（' + closedAll + '/' + qs.length + '）';
        fold.append(sum);
        for (const g of groups) fold.append(el('div', 'wd-phase-done', '✓ ' + g.name + '（已结案 ' + g.closed + '/' + g.total + '）'));
      }
    }
    box.append(fold);
  }
  return box;
}

// 第 0 轮 · 前情提要：剧本自带的前因后果，开场先摆一遍，免得一进桌不知道自己在干嘛。
function prefaceCard(scene, view) {
  const text = String(scene.scenario?.preface ?? '').trim();
  if (!text) return null;
  const fold = document.createElement('details');
  fold.className = 'wd-preface';
  if (Number(view.round ?? 1) <= 1) fold.open = true;
  const sum = document.createElement('summary');
  sum.textContent = '第 0 轮 · 前情提要';
  fold.append(sum);
  const body = el('div', 'wd-preface-body');
  paragraphs(body, text);
  fold.append(body);
  return fold;
}

export function renderBoard({ match, board, details, preview = false } = {}) {
  const view = publicView(match, board);
  const scene = view.board ?? {};
  stopThinking();
  if (!preview && board.id === 'board') {
    const [css, ...extra] = document.querySelectorAll('link[href*="/' + GAME_ID + '/board.css"]');
    for (const duplicate of extra) duplicate.remove();
    if (css && !css.href.includes('?v=')) css.href = BASE + 'board.css?v=' + Date.now();
    document.querySelector('#games > .wd-lobby')?.remove();
    if (view.phase === 'lobby' && !match.finished && lobbyUpdates.get(board.firstElementChild)?.(match)) return;
  }
  board.replaceChildren();
  const root = el('div', 'wd');
  board.append(root);
  if (view.phase === 'lobby') {
    if (details) details.hidden = true;
    if (match?.view?.finished) {
      root.classList.add('wd-lobby');
      const done = el('div','wd-foyer-done');
      done.append(el('h2','','这一桌散了'),
        el('p','','门厅没开场就收掉了。按「存档」能翻到这一桌，也能回剧本菜单重开一局。'),
        (() => { const b = el('button','wd-btn wd-btn-main','回去开一局');
          b.onclick = async () => {
            if (b.disabled) return;
            b.disabled = true;
            b.textContent = '正在开新的一桌…';
            try {
              let created;
              for (let attempt = 0; attempt < 8 && !created; attempt++) {
                try { created = await tableCommand({ op:'start', gameId:GAME_ID, seating:{ inviteWhale: true } }); }
                catch (e) {
                  if (!/请先完成当前对局|及局后记录/.test(e.message) || attempt === 7) throw e;
                  await new Promise(r => setTimeout(r, 400));
                }
              }
              location.assign(BASE + 'table');
            } catch (e) {
              b.disabled = false; b.textContent = '回去开一局';
              const line = done.querySelector('p');
              if (line) line.textContent = '开不了新的一桌：' + e.message;
            }
          };
          return b; })());
      root.append(done);
      return;
    }
    if (preview || board.id !== 'board') {
      root.append(el('p','','门厅 · 等待选择剧本'));
      return;
    }
    latest = null;
    renderLobby(root,match);
    return;
  }
  lobbyRefresh = null;
  latest = { scene, view, match, root, preview };

  const head = el('div', 'wd-head');
  const headLeft = el('div', 'wd-head-left');
  headLeft.append(el('h2', 'wd-title', scene.scenario?.title ?? '本局剧本'));
  if (!preview) headLeft.append(statusLine(view));
  const headRight = el('div', 'wd-head-right');
  if (!preview) headRight.append(toolsBar(!view.finished, true));
  head.append(headLeft, headRight);
  root.append(head);

  const main = el('div', 'wd-main');
  const story = el('div', 'wd-story');
  if (!preview) story.append(briefCard(scene, view));
  if (!preview) { const pf = prefaceCard(scene, view); if (pf) story.append(pf); }
  const sceneBox = el('div', 'wd-scene');
  paragraphs(sceneBox, scene.narrative ?? '（还没开场）');
  if (!preview) askBgRooms();
  const timelineBox = preview ? null : roundTimeline(match);
  if (timelineBox) story.append(timelineBox);
  if (!preview) for (const ev of askEventsNow(view)) story.append(eventCard(ev));
  if (!preview) {
    const curR = Number(view.round ?? view.board?.round ?? 0);
    for (const ev of (view.board?.eventCards ?? [])) {
      const r = Number(ev?.round ?? 0);
      if (!curR || r === curR || r === curR - 1) story.append(eventCard(ev));
    }
  }
  story.append(sceneBox);
  if (!preview && !view.finished && view.players?.[view.current]?.role === 'whale') story.append(thinkingBar(seatNamesOf(view).whale));
  if (!preview && scene.pending?.length) {
    story.append(el('div', 'wd-pending', '这一轮已经交了：' + scene.pending.map(p => `${p.name} ${p.label}`).join('；')));
  }
  if (!preview && scene.gmError) story.append(el('div', 'wd-error', '裁判这次没应答：' + scene.gmError));
  if (!preview && scene.ending) story.append(el('div', 'wd-ending', scene.ending));
  if (!preview && !view.finished && (scene.readyToEnd || scene.questsAllClosed)) {
    const bar = el('div', 'wd-end-hint');
    const reason = scene.readyReason || (scene.questsAllClosed ? '所有任务都有了结果。' : '裁判觉得故事可以收尾了。');
    bar.append(el('span', '', '这局该收了吧——' + reason));
    const go = el('button', 'wd-link', '去结算');
    go.type = 'button';
    go.addEventListener('click', () => {
      openSettings();
      settingsMask?.querySelector('.wd-end')?.scrollIntoView({ block: 'nearest' });
    });
    const later = el('button', 'wd-link', '继续玩');
    later.type = 'button';
    later.addEventListener('click', () => bar.remove());
    bar.append(go, later);
    story.append(bar);
  }
  // 人像和多人镜头在开场就能画。
  if (!preview) story.append(artBox(scene, view, match));
  main.append(story);
  root.append(main);
  mountSceneBand();

  // 前情：更早几轮的动作记录和场面一起收进去，默认合着
  const archive = el('div', 'wd-archive');
  if (!preview) {
    const { byRound, rounds } = groupEvents(match);
    const narrativeNow = String(scene.narrative ?? '').trim();
    const past = historyRounds(scene);
    const pastByRound = new Map(past.map(entry => [entry.round, entry]));
    const allRounds = [...new Set([...rounds, ...past.map(entry => entry.round)])].sort((a, b) => a - b);
    const recentRounds = new Set(allRounds.slice(-2));
    const olderRounds = allRounds.filter(round => !recentRounds.has(round));
    const entries = [];
    for (const round of olderRounds) {
      const events = byRound.get(round) ?? [];
      const narrative = String(pastByRound.get(round)?.narrative ?? '').trim();
      const keepNarrative = narrative && narrative !== narrativeNow ? narrative : '';
      if (!events.length && !keepNarrative) continue;
      entries.push({ round, events, narrative: keepNarrative });
    }
    if (entries.length) {
      const fold = document.createElement('details');
      fold.className = 'wd-past';
      const summary = document.createElement('summary');
      summary.textContent = `前情（${entries.length} 轮）`;
      fold.append(summary);
      const body = el('div', 'wd-past-body');
      for (const entry of entries) {
        body.append(el('div', 'wd-past-round', `第 ${entry.round} 轮`));
        for (const event of entry.events) {
          body.append(tlLine(event));
          const ask = askForEvent(event, scene.asks ?? view?.board?.asks ?? []);
          const card = ask ? askReplyCard(ask) : null;
          if (card) body.append(card);
        }
        if (entry.narrative) paragraphs(body, entry.narrative, 'wd-past-line');
      }
      fold.append(body);
      archive.append(fold);
    }
  }
  if (archive.childElementCount) {
    archive.classList.add('wd-archive-top');
    story.insertBefore(archive, timelineBox ?? sceneBox);
  }

  if (!preview && !view.finished && isMyTurn()) {
    mountInputArea(renderInputArea(scene, view));
  } else {
    clearInputArea();
    applyDock();
  }

  if (!preview) clearChatTabs();
  if (details) details.hidden = true;

  refreshSheet();
  if (journalMask) journalMask.querySelector('.wd-sheet-body')?.replaceWith(journalContent(scene, view));
  refreshMap();
  if (!preview) {
    speakLatest(match);
    speakChat(match);
    watchLonelyChat(match);
    scanArtMarks(match);
    // 共享桌在棋盘返回后同步重绘气泡，在浏览器绘制前再清一次。
    queueMicrotask(scrubChatMarks);
  }
}

// 桌聊发出去却没被看见时，浮一行提示让你点一下重发，不必自己再打一遍。
function humanSeatOf(match) {
  const roles = match?.roles ?? [];
  const i = roles.indexOf('human');
  return i < 0 ? 0 : i;
}
function dropLonelyBar() {
  document.querySelector('.wd-lonely')?.remove();
}
function resendChat(text) {
  const input = document.getElementById('chat-input');
  const form = document.getElementById('chat-form');
  if (!input || !form || !text) return false;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  form.requestSubmit();
  return true;
}
function watchLonelyChat(match) {
  const chat = document.querySelector('.chat');
  if (!chat || !match || match.finished) { dropLonelyBar(); return; }
  const seat = humanSeatOf(match);
  let lastHuman = null;
  let lastOther = 0;
  for (const event of match.events ?? []) {
    if (!event || event.kind !== 'chat') continue;
    if (event.seat === seat) lastHuman = event;
    else lastOther = Math.max(lastOther, event.seq ?? 0);
  }
  const seq = lastHuman?.seq ?? 0;
  if (!lastHuman || seq <= lastOther) {
    dropLonelyBar();
    if (seq !== lonelySeq) { lonelySeq = seq; lonelyText = ''; lonelyAt = 0; }
    return;
  }
  if (seq !== lonelySeq) {
    lonelySeq = seq;
    lonelyText = String(lastHuman.text ?? '');
    lonelyAt = Date.now();
    lonelyBaseVer = match.version ?? -1;
    lonelyHiddenSeq = 0;
  }
  if (lonelyHiddenSeq === seq) { dropLonelyBar(); return; }
  const moved = (match.version ?? -1) !== lonelyBaseVer;
  if (!moved) { dropLonelyBar(); return; }
  let bar = chat.querySelector('.wd-lonely');
  if (!bar) {
    bar = el('div', 'wd-lonely', '这句好像落在结算的缝里了');
    const again = el('button', 'wd-lonely-redo', '重发');
    const drop = el('button', 'wd-lonely-drop', '算了');
    again.type = 'button';
    drop.type = 'button';
    again.addEventListener('click', () => { resendChat(lonelyText); dropLonelyBar(); });
    drop.addEventListener('click', () => { lonelyHiddenSeq = lonelySeq; dropLonelyBar(); });
    bar.append(again, drop);
    const form = chat.querySelector('#chat-form');
    if (form) form.before(bar); else chat.append(bar);
  }
}
// —— 桌聊里同伴要画图：在话里附〔画：镜头｜描述〕，不消耗回合 ——
const ART_MARK_TEST = /[〔【]\s*画\s*[：:]/;
const artMarkDone = new Set();
let artMarkLoadedFor = '';
const artQueue = [];
let artQueueBusy = false;

function stripArtMark(text) {
  return String(text ?? '')
    .replace(/[〔【]\s*画\s*[：:]\s*[^〕】]*\s*[〕】]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/(^|[^\n])\s+$/gm, '$1')
    .trim();
}

function displayText(text) {
  const value = String(text ?? '');
  return ART_MARK_TEST.test(value) ? stripArtMark(value) || '……' : value;
}

function artMarkBodies(text) {
  const out = [];
  const re = /[〔【]\s*画\s*[：:]\s*([^〕】]+?)\s*[〕】]/g;
  let hit;
  while ((hit = re.exec(String(text ?? '')))) out.push(hit[1]);
  return out;
}

function scrubChatMarks() {
  const stream = document.getElementById('chat-stream');
  if (!stream) return;
  for (const bubble of stream.querySelectorAll('.bubble')) {
    const raw = bubble.textContent ?? '';
    if (!ART_MARK_TEST.test(raw)) continue;
    const clean = stripArtMark(raw);
    bubble.textContent = clean || '……';
  }
}

function loadArtMarkDone(matchId) {
  if (artMarkLoadedFor === matchId) return;
  artMarkLoadedFor = matchId;
  artMarkDone.clear();
  try {
    const saved = JSON.parse(localStorage.getItem('wd-artmark:' + matchId) ?? '[]');
    for (const seq of Array.isArray(saved) ? saved : []) artMarkDone.add(Number(seq));
  } catch {}
}

function saveArtMarkDone(matchId) {
  try {
    localStorage.setItem('wd-artmark:' + matchId, JSON.stringify([...artMarkDone].slice(-80)));
  } catch {}
}

function humanAskedArt(match, seq) {
  const seat = humanSeatOf(match);
  let last = null;
  for (const event of match.events ?? []) {
    if (event && event.kind === 'chat' && event.seat === seat && (event.seq ?? 0) < seq) last = event;
  }
  if (!last) return false;
  return /画|图|生图|出图|照片|写真|插图/.test(String(last.text ?? ''));
}

const ART_SHOT_WORD = { scene: '场景', closeup: '特写', portrait: '人像', group: '多人' };

function parseArtMark(body, view) {
  const parts = String(body).split(/[｜|]/).map(s => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const head = parts[0];
  let kind = '';
  if (/特写/.test(head)) kind = 'closeup';
  else if (/人像/.test(head)) kind = 'portrait';
  else if (/场景/.test(head)) kind = 'scene';
  else if (/多人|双人|三人|单人|合影|群像|合照|group|duo/i.test(head)) kind = 'group';
  if (!kind) return { kind: 'group', cast: [], desc: parts.join('｜') };
  const pool = new Map();
  for (const p of view?.players ?? []) if (p?.name) pool.set(String(p.name), String(p.name));
  for (const n of view?.board?.npcsHere ?? []) if (n?.name) pool.set(String(n.name), String(n.id ?? n.name));
  for (const v of Object.values(npcNames ?? {})) if (!pool.has(v)) pool.set(v, v);
  const cast = [];
  const desc = [];
  for (const part of parts.slice(1)) {
    const subs = part.split(/[、,，+＋]/).map(s => s.trim()).filter(Boolean);
    if (subs.length && subs.every(s => pool.has(s))) {
      cast.push(...subs.map(s => pool.get(s)));
    } else if ((kind === 'portrait' || kind === 'group') && !cast.length) {
      // 名字与描述紧挨时只认开头的已知名字，长名优先，余下的仍作描述。
      let rest = part;
      const names = [...pool.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
      while (cast.length < (kind === 'portrait' ? 1 : 3)) {
        const name = names.find(n => rest.startsWith(n));
        if (!name) break;
        cast.push(pool.get(name));
        rest = rest.slice(name.length).replace(/^[、,，+＋\s]+/, '');
      }
      if (rest) desc.push(rest);
    } else desc.push(part);
  }
  const party = /三人/.test(head) ? 'three' : /双人|duo/i.test(head) ? 'two' : '';
  return { kind, cast, desc: desc.join('｜'), party };
}

function artMarkLabel(mark) {
  const word = ART_SHOT_WORD[mark.kind] ?? '多人';
  return word + (mark.desc ? ' · ' + mark.desc : '');
}

function artPayloadFor(mark, match, view) {
  const scene = view.board ?? {};
  const names = seatNamesOf(view);
  const payload = { m: match.id, round: Number(view.round ?? 1), kind: mark.kind, artKey: scene.artKey };
  if (mark.kind === 'scene' || mark.kind === 'closeup') {
    const prompt = (mark.desc || scene.artPrompt || '').trim();
    if (!prompt) throw Error('这一轮没有画面提示词，也没写画什么。');
    payload.prompt = prompt;
  } else if (mark.kind === 'portrait') {
    payload.who = mark.cast[0] || names.whale;
    payload.frame = 'upper';
    payload.mood = 'smile';
    if (mark.desc) payload.custom = mark.desc;
  } else {
    const cast = mark.cast.slice(0, 3);
    if (cast.length === 1) payload.party = 'solo';
    else if (cast.length === 2) payload.party = 'two';
    else if (cast.length === 3) payload.party = 'three';
    else {
      payload.party = mark.party || 'all';
      payload.cast = [];
    }
    if (cast.length) {
      payload.cast = cast;
      payload.who = cast.join('+');
    }
    payload.mood = 'smile';
    if (mark.desc) payload.custom = mark.desc;
  }
  return payload;
}

function artBar(text, buttons = [], ms = 0) {
  const chat = document.querySelector('.chat');
  if (!chat) return null;
  const bar = el('div', 'wd-artask');
  bar.append(el('span', 'wd-artask-text', text));
  for (const [label, fn] of buttons) {
    const button = el('button', '', label);
    button.type = 'button';
    button.addEventListener('click', () => fn(bar));
    bar.append(button);
  }
  const form = chat.querySelector('#chat-form');
  if (form) form.before(bar);
  else chat.append(bar);
  if (ms > 0) setTimeout(() => bar.remove(), ms);
  return bar;
}

function showArtResult(job, url) {
  const story = document.querySelector('.wd-story');
  if (!story) return;
  const box = el('div', 'wd-artask-art');
  box.append(el('div', 'wd-artask-cap', '第 ' + job.payload.round + ' 轮 · ' + (job.whale || '同伴') + '画的 · ' + job.label));
  const img = el('img', 'wd-art-img');
  img.alt = job.label;
  img.src = url;
  img.addEventListener('click', () => enlargeArt(img));
  box.append(img);
  story.append(box);
  box.scrollIntoView({ block: 'nearest' });
}

async function runArtJob(job) {
  const submit = job.payload;
  let data = await postGame('art', submit);
  let waited = 0;
  while (data.state === 'running' && waited < 240) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    waited += 2.5;
    data = await postGame('art', { ...submit, query: true });
  }
  if (data.state === 'running') throw Error('画了四分钟还没出来，先不画了。');
  if (data.state !== 'done') throw Error(data.error || (data.state === 'failed' ? '这张没画成。' : '画图中断。'));
  const url = data.url || (BASE + 'art.png?' + new URLSearchParams({
    m: submit.m, r: String(submit.round), kind: submit.kind, who: submit.who || '',
    ...(submit.kind === 'group' && submit.party && submit.party !== 'two' ? { party: submit.party } : {}),
    ...(submit.kind === 'portrait' && submit.frame && submit.frame !== 'upper' ? { frame: submit.frame } : {}),
  }));
  showArtResult(job, url);
  if (job.bar) { job.bar.remove(); job.bar = null; }
  artBar('画好了：' + job.label, [], 6000);
}

async function pumpArtQueue() {
  if (artQueueBusy) return;
  const job = artQueue.shift();
  if (!job) return;
  artQueueBusy = true;
  try {
    await runArtJob(job);
  } catch (error) {
    if (job.bar) { job.bar.remove(); job.bar = null; }
    artBar('' + (error?.message || '画图没成。'), [], 7000);
  } finally {
    artQueueBusy = false;
    pumpArtQueue();
  }
}

function scanArtMarks(match) {
  scrubChatMarks();
  if (!match || !match.id || match.finished) return;
  const view = match.view ?? latest?.view;
  if (!view || view.phase === 'lobby') return;
  loadArtMarkDone(match.id);
  const human = humanSeatOf(match);
  for (const event of match.events ?? []) {
    if (!event || event.kind !== 'chat' || event.seat === human) continue;
    const text = String(event.text ?? '');
    if (!ART_MARK_TEST.test(text)) continue;
    const seq = Number(event.seq ?? 0);
    if (!seq || artMarkDone.has(seq)) continue;
    artMarkDone.add(seq);
    saveArtMarkDone(match.id);
    for (const body of artMarkBodies(text)) {
      const mark = parseArtMark(body, view);
      if (!mark) continue;
      let payload;
      try { payload = artPayloadFor(mark, match, view); }
      catch (error) { artBar('' + error.message, [], 6000); continue; }
      const job = { payload, label: artMarkLabel(mark), whale: seatNamesOf(view).whale };
      if (humanAskedArt(match, seq)) {
        job.bar = artBar((job.whale || '同伴') + '在画：' + job.label);
        artQueue.push(job);
        pumpArtQueue();
      } else {
        const bar = el('div', 'wd-artask');
        bar.append(el('span', 'wd-artask-text', (job.whale || '同伴') + '想画一张：' + job.label));
        const yes = el('button', '', '画');
        const no = el('button', '', '算了');
        yes.type = 'button';
        no.type = 'button';
        yes.addEventListener('click', () => {
          bar.remove();
          job.bar = artBar((job.whale || '同伴') + '在画：' + job.label);
          artQueue.push(job);
          pumpArtQueue();
        });
        no.addEventListener('click', () => bar.remove());
        bar.append(yes, no);
        const chat = document.querySelector('.chat');
        const form = chat?.querySelector('#chat-form');
        if (chat) { if (form) form.before(bar); else chat.append(bar); }
      }
    }
  }
}

setInterval(() => {
  if (!latest?.match || latest.preview) return;
  watchLonelyChat(latest.match);
  scanArtMarks(latest.match);
}, 3000);

// 浮层开着时，棋盘重绘只更新它的内容，不动阅读位置
export function refreshSheet() {
  if (!sheetMask || !latest) return;
  const sheet = sheetMask.querySelector('.wd-sheet');
  if (!sheet) return;
  const scroll = sheet.scrollTop;
  const body = sheet.querySelector('.wd-sheet-body');
  if (body) body.replaceWith(sheetContent(latest.scene ?? {}));
  sheet.scrollTop = scroll;
}

function playerList(view) {
  const list = el('div', 'wd-players');
  for (const player of view.players ?? []) {
    const card = el('div', 'wd-player' + (player.seat === view.current && !view.finished ? ' wd-active' : ''));
    card.append(el('div', 'wd-player-name', player.name));
    card.append(el('div', 'wd-player-meta', `HP ${player.hp}/${player.maxHp} · 在${player.roomName ?? '?'}`));
    card.append(statRow(player));
    card.append(el('div', 'wd-player-items', (player.inventory ?? []).join('、') || '空手'));
    list.append(card);
  }
  return list;
}

export function renderPlayers({ match, root }) {
  if (match?.view?.phase === 'lobby') { root.replaceChildren(); return; }
  root.replaceChildren(playerList(publicView(match, root)));
}

function rollDetail(judged, success) {
  return judged > 0 ? '，其中 ' + judged + ' 次检定，成功 ' + success + ' 次' : '';
}

export function renderRanking({ match, root }) {
  const view = publicView(match, root);
  root.replaceChildren();
  const box = el('div', 'wd-ending-box');
  const { summary, endTone, ending } = view.board ?? {};
  box.append(el('h3', '', endTone ? '结局 · ' + endTone : ending ? '结局' : '这一局结束了'));
  box.append(el('p', '', ending || '（没有写下结局）'));
  if (summary) {
    const { quests, rolls } = summary;
    box.append(el('h3', 'wd-team-grade', '团队 · ' + summary.grade));
    box.append(el('p', '', [summary.rounds + ' 轮', summary.clues + ' 条线索', rolls.total + ' 次掷骰' + rollDetail(rolls.judged, rolls.success)].join('　')));
    if (summary.legacyWarning) box.append(el('p', 'wd-quest-note', summary.legacyWarning));
    if (summary.rollCountFrom) box.append(el('p', 'wd-quest-note', '旧档的掷骰次数从第 ' + summary.rollCountFrom + ' 轮起统计。'));
    if (Object.values(quests).some(Boolean)) {
      box.append(el('p', '', '完成 ' + quests.done + '　失败 ' + quests.failed + '　待查 ' + quests.open + '　推翻 ' + quests.overturned));
    }
    if (summary.highlight) box.append(el('p', 'wd-team-highlight', summary.highlight));
  }
  const list = el('ul', '');
  for (const player of view.players ?? []) {
    const name = player.name;
    const rolls = summary?.rolls;
    const stats = summary ? (summary.moves[name] ?? 0) + ' 步，掷骰 ' + (rolls.byWho[name] ?? 0) + ' 次'
      + rollDetail(rolls.judgedByWho?.[name], rolls.successByWho?.[name]) + '，' : '';
    list.append(el('li', '', name + '：' + stats + 'HP ' + player.hp + '/' + player.maxHp));
  }
  box.append(list);
  root.append(box);
}

// 开桌设置在牌桌上开一张纸片（内嵌 iframe），不整页跳走：全屏留得住。
let settingsOverlay = null;
function closeSettingsOverlay() {
  if (!settingsOverlay) return;
  settingsOverlay.remove();
  settingsOverlay = null;
  lobbyRefresh?.();
}
function openSettingsOverlay(src) {
  if (typeof document === 'undefined') return;
  if (settingsOverlay) {
    const box = settingsOverlay.querySelector('iframe');
    if (box && box.getAttribute('src') !== src) box.src = src;
    return;
  }
  const mask = el('div', 'wd-set-mask');
  const card = el('div', 'wd-set-box');
  const bar = el('div', 'wd-set-bar');
  const wide = el('button', 'wd-btn', '放大');
  wide.type = 'button';
  wide.style.marginLeft = 'auto';
  const shut = el('button', 'wd-btn', '关掉');
  shut.type = 'button';
  bar.append(wide, shut);
  const view = document.createElement('iframe');
  view.className = 'wd-set-frame';
  view.setAttribute('title', '开桌设置');
  view.src = src;
  card.append(bar, view);
  mask.append(card);
  document.body.append(mask);
  settingsOverlay = mask;
  // 放大：铺满视口，再点还原。状态记着，下次打开还是那副样子。
  const setWide = on => {
    card.classList.toggle('wd-set-wide', on);
    mask.classList.toggle('wd-set-wide', on);
    wide.textContent = on ? '还原' : '放大';
    try { localStorage.setItem('wd-set-wide', on ? '1' : '0'); } catch {}
  };
  wide.addEventListener('click', () => setWide(!card.classList.contains('wd-set-wide')));
  try { if (localStorage.getItem('wd-set-wide') === '1') setWide(true); } catch {}
  shut.addEventListener('click', closeSettingsOverlay);
  // 点遮罩空白处收，跟别的浮层一个手感。
  mask.addEventListener('click', event => { if (event.target === mask) closeSettingsOverlay(); });
}
if (typeof window !== 'undefined') {
  // 里面那页点「回桌」时发这个，父层收掉浮层，地址和全屏都不动。
  window.addEventListener('message', event => {
    if (event.origin !== location.origin) return;
    const type = event.data && event.data.type;
    if (type === 'wd-close-settings') closeSettingsOverlay();
    // 里面「试画 ⇄ 设置」不再让 iframe 自己跳：换 src，浮层、全屏、位置都留着。
    if (type === 'wd-open-settings' && settingsOverlay && typeof event.data.src === 'string') {
      const box = settingsOverlay.querySelector('iframe');
      if (box && event.data.src.startsWith(BASE)) box.src = event.data.src;
    }
  });
}

// 顶栏加一颗「开桌设置」：不碰官方 index.html，导航重画时自己补回来。
function mountSettingsLink() {
  if (typeof document === 'undefined') return;
  const nav = document.querySelector('.topbar nav');
  if (!nav || nav.querySelector('.wd-settings-link')) return;
  const link = document.createElement('a');
  // 借官方顶栏那套版式（nav-button 管尺寸、quiet 管描边），大小才对得齐「游戏桌／历史对局」
  link.className = 'nav-button quiet wd-settings-link';
  link.style.textDecoration = 'none';
  // 字号/字体直接抄旁边那颗官方按钮的计算值 —— .nav-button 本身没定字号，
  // <a> 继承父级、<button> 走浏览器默认，两者对不齐，只能照抄。
  const sibling = nav.querySelector('.nav-button:not(.wd-settings-link)');
  if (sibling) {
    const cs = getComputedStyle(sibling);
    link.style.fontSize = cs.fontSize;
    link.style.fontFamily = cs.fontFamily;
    link.style.fontWeight = cs.fontWeight;
    link.style.lineHeight = cs.lineHeight;
  }
  link.href = BASE + 'settings';
  // 左键开纸片浮层，不跳页 —— 跳页会把全屏丢掉，一开设置就退出沉浸。
  // 中键/⌘ 点照旧走真链接，谁想单开一页都行。
  link.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button === 1) return;
    event.preventDefault();
    openSettingsOverlay(BASE + 'settings');
  });
  link.textContent = '开桌设置';
  nav.prepend(link);
}
if (typeof window !== 'undefined') {
  mountSettingsLink();
  document.addEventListener('DOMContentLoaded', mountSettingsLink, { once: true });
  setInterval(mountSettingsLink, 1200);
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', escClose);
  // J 开合日志，M 开合地图。输入文字和使用组合键时不抢。
  // 挂在 document 的捕获阶段：棋盘里只要有哪块区域 stopPropagation，冒泡到 window 就收不到，J/M 会凭空失效。
  document.addEventListener('keydown', event => {
    if (document.querySelector('#board > .wd-lobby,#games > .wd-lobby') && !latest?.root?.isConnected) return;
    const key = event.key?.toLowerCase();
    if (key !== 'j' && key !== 'm') return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.defaultPrevented) return;
    const target = event.target?.tagName ? event.target : document.activeElement;
    if (target?.matches('input, textarea, select') || target?.isContentEditable) return;
    if (key === 'm') {
      if (!mapDialog && (!latest?.root.isConnected || latest.preview)) return;
      event.preventDefault();
      if (!event.repeat) toggleMap();
      return;
    }
    if (mapDialog) return;
    event.preventDefault();
    if (journalMask) closeJournal();
    else openJournal();
  }, true);
}

export { makeDraggable };
