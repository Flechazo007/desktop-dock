'use strict';

const api = window.dock;

const CW = 104;
const CH = 96;

const cardEl = document.getElementById('card');
const gridEl = document.getElementById('grid');
const pageEl = document.getElementById('page');
const hintEl = document.getElementById('hint');
const dropEl = document.getElementById('drop');
const prevBtn = document.getElementById('prev');
const nextBtn = document.getElementById('next');
const countEl = document.getElementById('count');
const searchEl = document.getElementById('search');
const clearBtn = document.getElementById('clear');
const addBtn = document.getElementById('addBtn');
const toastEl = document.getElementById('toast');
const ghostEl = document.getElementById('ghost');

// 落点高亮：一个跟着鼠标的虚线方格，指明「会放到哪一格」
const cellHint = document.createElement('div');
cellHint.className = 'cell-hint';
gridEl.appendChild(cellHint);

let state = { items: [], favorites: [] };
let pages = [[]];
let page = 0;
let query = '';
let drag = null;
let wheelLock = 0;
let toastTimer = null;

const pinned = () => new Set((state.favorites || []).map((x) => x.id));

/* ------------------------------------------------------------------ 工具 */

// 解析不出真实图标的条目：用不透明的实心色块 + 首字，颜色由名字固定推导
function fallbackIcon(name) {
  const raw = (name || '?').trim();
  const ch = raw.charAt(0).toUpperCase();
  let seed = 0;
  for (let i = 0; i < raw.length; i++) seed = (seed * 31 + raw.charCodeAt(i)) % 360;
  const hue = seed;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="hsl(${hue},52%,54%)"/>
        <stop offset="1" stop-color="hsl(${hue},56%,36%)"/>
      </linearGradient>
    </defs>
    <rect x="0" y="0" width="64" height="64" rx="14" fill="url(#g)"/>
    <rect x="0" y="0" width="64" height="30" rx="14" fill="#fff" opacity="0.10"/>
    <text x="32" y="42" font-family="Microsoft YaHei,Segoe UI,sans-serif" font-size="30" font-weight="600" fill="#ffffff" text-anchor="middle">${ch}</text>
  </svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function toast(text) {
  clearTimeout(toastTimer);
  toastEl.textContent = text;
  toastEl.classList.add('on');
  toastTimer = setTimeout(() => toastEl.classList.remove('on'), 1500);
}

function startIndexOfPage(p) {
  const t = pages[p];
  return t && t.length ? t[0].index : 0;
}

function endIndexOfPage(p) {
  const t = pages[p];
  if (t && t.length) return t[t.length - 1].index + 1;
  return 0;
}

// 某一页里第一个放得下 span×span 的空格子
function firstFreeCell(p, span) {
  const m = newMat();
  for (const t of pages[p] || []) markAt(m, t.col, t.row, t.span);
  for (let r = 0; r + span <= ROWS; r++) {
    for (let c = 0; c + span <= COLS; c++) {
      if (fitsAt(m, c, r, span)) return { p, c, r };
    }
  }
  return null;
}

// 把当前所有格子的位置拍下来交给主进程落盘（之后布局就固定，不再随手重排）
function layoutSnapshot() {
  const out = [];
  (pages || []).forEach((tiles, p) => {
    for (const t of tiles) out.push({ id: t.item.id, p, c: t.col, r: t.row });
  });
  return out;
}

/* ------------------------------------------------------------------ 渲染 */

function place(el, t) {
  el.style.left = t.col * CW + 'px';
  el.style.top = t.row * CH + 'px';
  el.style.width = t.span * CW + 'px';
  el.style.height = t.span * CH + 'px';
}

function makeIcon(item) {
  const img = document.createElement('img');
  img.src = item.icon || fallbackIcon(item.name);
  img.draggable = false;
  img.alt = '';
  return img;
}

function appTile(t, parentId) {
  const el = document.createElement('div');
  el.className = 'tile app';
  el.dataset.id = t.item.id;
  place(el, t);

  const inner = document.createElement('div');
  inner.className = 'app-in';
  inner.appendChild(makeIcon(t.item));
  const nm = document.createElement('div');
  nm.className = 'nm';
  nm.textContent = t.item.name || '';
  nm.title = t.item.name || '';
  inner.appendChild(nm);

  if (!query && pinned().has(t.item.id)) {
    const dot = document.createElement('div');
    dot.className = 'pin';
    el.appendChild(dot);
  }

  el.appendChild(inner);
  el.addEventListener('pointerdown', (e) => beginDrag(e, t.item, parentId, el, t));
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (drag) return;
    api.itemMenu({ id: t.item.id, from: 'panel' });
  });
  return el;
}

function groupTile(t) {
  const g = t.item;
  const size = g.size === 3 ? 3 : 2;
  const el = document.createElement('div');
  el.className = 'tile group';
  el.dataset.id = g.id;
  place(el, t);

  const box = document.createElement('div');
  box.className = 'grp';

  const grid = document.createElement('div');
  grid.className = 'grp-grid';
  const cell = size === 2 ? 78 : 80;
  grid.style.gridTemplateColumns = `repeat(${size}, ${cell}px)`;
  grid.dataset.size = String(size);

  const kids = g.children || [];
  for (let i = 0; i < size * size; i++) {
    const child = kids[i];
    const cellEl = document.createElement('div');
    if (!child) {
      cellEl.className = 'mini empty';
      cellEl.style.height = (size === 2 ? 78 : 80) + 'px';
      grid.appendChild(cellEl);
      continue;
    }
    cellEl.className = 'mini';
    cellEl.style.height = (size === 2 ? 78 : 80) + 'px';
    cellEl.dataset.id = child.id;
    cellEl.appendChild(makeIcon(child));
    const label = document.createElement('span');
    label.className = 'mini-name';
    label.textContent = child.name || '';
    label.title = child.name || '';
    cellEl.appendChild(label);
    cellEl.addEventListener('pointerdown', (e) => beginDrag(e, child, g.id, cellEl, { item: child, index: i }));
    cellEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (drag) return;
      api.itemMenu({ id: child.id, from: 'panel' });
    });
    grid.appendChild(cellEl);
  }

  box.appendChild(grid);
  const name = document.createElement('div');
  name.className = 'grp-name';
  name.textContent = g.name || '收纳框';
  name.title = '双击重命名收纳框';
  name.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    startRename(g.id);
  });
  box.appendChild(name);
  el.appendChild(box);

  el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.mini')) return;
    beginDrag(e, g, null, el, t);
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (drag) return;
    api.itemMenu({ id: g.id, from: 'panel' });
  });
  return el;
}

function render() {
  const results = query ? searchList(query) : null;
  const list = results || state.items;
  pages = buildPages(list, !results);
  if (page > pages.length - 1) page = pages.length - 1;
  if (page < 0) page = 0;

  pageEl.textContent = '';
  const tiles = pages[page] || [];
  for (const t of tiles) {
    pageEl.appendChild(t.item.type === 'group' && !results ? groupTile(t) : appTile(t, null));
  }

  if (results && !results.length) {
    hintEl.textContent = '没有找到匹配的应用';
    hintEl.classList.remove('hide');
  } else {
    hintEl.textContent = '列表是空的，点右上角「添加」或把快捷方式拖进来';
    hintEl.classList.toggle('hide', !!results || list.length > 0);
  }
  countEl.textContent = `${page + 1} / ${pages.length}`;
  prevBtn.disabled = page <= 0;
  nextBtn.disabled = page >= pages.length - 1;
}

function searchList(q) {
  const key = q.toLowerCase();
  const out = [];
  const push = (it) => {
    if ((it.name || '').toLowerCase().includes(key)) out.push(it);
  };
  for (const it of state.items) {
    if (it.type === 'group') (it.children || []).forEach(push);
    else push(it);
  }
  return out;
}

function goTo(p) {
  const np = Math.max(0, Math.min(p, pages.length - 1));
  if (np === page) return;
  page = np;
  render();
}

/* ------------------------------------------------------------------ 拖动 */

function cellFromPoint(x, y) {
  const r = pageEl.getBoundingClientRect();
  const col = Math.floor((x - r.left) / CW);
  const row = Math.floor((y - r.top) / CH);
  if (col < 0 || col >= COLS || row < 0 || row >= ROWS) return null;
  return { col, row };
}

function tileAt(col, row) {
  for (const t of pages[page] || []) {
    if (col >= t.col && col < t.col + t.span && row >= t.row && row < t.row + t.span) return t;
  }
  return null;
}

function inRect(x, y, el) {
  const r = el.getBoundingClientRect();
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

// 落点在收纳框里第几个小格（含空格，用来决定插入位置）
function miniIndexAt(tile, x, y) {
  const el = pageEl.querySelector(`.tile[data-id="${CSS.escape(tile.item.id)}"]`);
  if (!el) return -1;
  const mins = [...el.querySelectorAll('.mini')];
  for (let i = 0; i < mins.length; i++) {
    const r = mins[i].getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return i;
  }
  return -1;
}

/* 落点解析：格子是「精确位置」，不再有"插到谁前面/后面"这种顺序语义 */
function computeDrop(x, y) {
  if (!drag || !drag.moved) return null;
  if (query) return null;

  const c = cellFromPoint(x, y);
  if (!c) {
    // 拖到网格外面、但已经翻页 → 放到那一页第一个空格
    if (drag.crossPageIndex != null) {
      const cell = firstFreeCell(page, spanOf(drag.item));
      return cell ? { cell, tile: null, into: null } : null;
    }
    return null;
  }

  const t = tileAt(c.col, c.row);
  if (t && t.item.id === drag.id) return { cell: null, tile: t, self: true };
  if (t && drag.kind === 'mini' && t.item.id === drag.parentId) return null;

  // 拖到收纳框上：应用放进去，同尺寸收纳框互换位置，尺寸不同则不许
  if (t && t.item.type === 'group') {
    if (drag.item.type === 'group') {
      const a = t.item.size === 3 ? 3 : 2;
      const b = drag.item.size === 3 ? 3 : 2;
      if (a !== b) return { cell: null, tile: t, blocked: true };
      return { cell: { p: page, c: t.col, r: t.row }, tile: t };
    }
    return { cell: null, tile: t, into: t.item.id, intoIndex: miniIndexAt(t, x, y) };
  }

  // 收纳框要占一整块：整块都得是空的（自己原来的位置算空）
  if (drag.item.type === 'group') {
    const span = spanOf(drag.item);
    if (!blockFree(page, c.col, c.row, span, drag.id)) {
      return { cell: null, tile: t || null, blocked: true };
    }
  }

  // 普通格子：空 → 精确落位；有人 → 互换
  return { cell: { p: page, c: c.col, r: c.row }, tile: t || null };
}

// 指定位置放得下 span×span 的收纳框吗（忽略它自己现在占的格子）
function blockFree(p, col, row, span, selfId) {
  if (col + span > COLS || row + span > ROWS) return false;
  for (const t of pages[p] || []) {
    if (t.item.id === selfId) continue;
    const hit = !(t.col + t.span <= col || t.col >= col + span || t.row + t.span <= row || t.row >= row + span);
    if (hit) return false;
  }
  return true;
}

function paintDrop(drop) {
  for (const el of pageEl.children) {
    el.classList.remove('drop-into');
  }
  cellHint.className = 'cell-hint';
  if (!drop || !drop.cell) {
    if (drop && drop.into) {
      const el = pageEl.querySelector(`.tile.group[data-id="${CSS.escape(drop.into)}"]`);
      if (el) el.classList.add('drop-into');
    }
    return;
  }
  if (drop.self) return;
  cellHint.style.left = drop.cell.c * CW + 'px';
  cellHint.style.top = drop.cell.r * CH + 'px';
  cellHint.style.width = spanOf(drag.item) * CW + 'px';
  cellHint.style.height = spanOf(drag.item) * CH + 'px';
  cellHint.className = 'cell-hint on';
}

function armSwitch(dir) {
  if (!drag) return;
  if (drag.armDir === dir) return;
  clearTimeout(drag.armTimer);
  drag.armDir = dir;
  prevBtn.classList.remove('armed');
  nextBtn.classList.remove('armed');
  drag.armTimer = null;
  if (!dir) return;
  (dir > 0 ? nextBtn : prevBtn).classList.add('armed');
  drag.armTimer = setTimeout(() => {
    if (!drag) return;
    drag.armTimer = null;
    const np = page + dir;
    if (np < 0 || np > pages.length - 1) return;
    page = np;
    drag.crossPageIndex = startIndexOfPage(page);
    render();
  }, 520);
}

function beginDrag(e, item, parentId, el, tile) {
  if (e.button !== 0) return;
  if (drag) return;
  drag = {
    id: item.id,
    item,
    parentId: parentId || null,
    el,
    kind: item.type === 'group' ? 'group' : (parentId ? 'mini' : 'app'),
    tile,
    x0: e.clientX,
    y0: e.clientY,
    moved: false,
    crossPageIndex: null,
    armDir: 0,
    armTimer: null,
    drop: null
  };
  el.classList.add('pressing');
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('blur', cancelDrag);
}

function onMove(e) {
  if (!drag) return;
  if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > 7) {
    drag.moved = true;
    drag.el.classList.remove('pressing');
    drag.el.classList.add('dragging');
    if (drag.item.type === 'group') {
      ghostEl.innerHTML = `<img src="${drag.item.icon || fallbackIcon('收')}" alt="">`;
    } else {
      ghostEl.innerHTML = `<img src="${drag.item.icon || fallbackIcon(drag.item.name)}" alt="">`;
    }
    ghostEl.classList.add('on');
    dropEl.classList.add('on');
  }
  if (!drag.moved) return;

  ghostEl.style.transform = `translate(${e.clientX - 28}px, ${e.clientY - 28}px)`;

  const overLeft = inRect(e.clientX, e.clientY, prevBtn) || e.clientX < 54;
  const overRight = inRect(e.clientX, e.clientY, nextBtn) || e.clientX > window.innerWidth - 54;
  if (overLeft && page > 0) armSwitch(-1);
  else if (overRight && page < pages.length - 1) armSwitch(1);
  else armSwitch(0);

  drag.drop = computeDrop(e.clientX, e.clientY);
  paintDrop(drag.drop);
}

function onUp(e) {
  if (!drag) return;
  const d = drag;
  const moved = d.moved;
  const live = moved ? computeDrop(e.clientX, e.clientY) : null;
  drag = null;
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('blur', cancelDrag);
  cleanup();

  if (!moved) {
    if (d.item.type === 'app') {
      const c = cellFromPoint(e.clientX, e.clientY);
      const t = c ? tileAt(c.col, c.row) : null;
      if (d.kind === 'app' ? (t && t.item.id === d.item.id) : true) api.launch(d.item.path);
    }
    return;
  }
  if (query) { render(); return; }

  const drop = live || d.drop;
  if (!drop) { render(); return; }
  if (drop.blocked) { toast('收纳框大小不一样，放不到这里'); return; }
  if (drop.self) { render(); return; }

  if (drop.into) {
    const g = state.items.find((x) => x.id === drop.into);
    const cap = g ? g.size * g.size : 4;
    if (g && g.children.length >= cap) { toast('收纳框已满'); return; }
    const idx = Number.isInteger(drop.intoIndex) && drop.intoIndex >= 0
      ? Math.min(drop.intoIndex, g ? g.children.length : 0)
      : (g ? g.children.length : 0);
    api.move(d.id, drop.into, idx);
    return;
  }

  if (drop.cell) {
    const payload = { id: d.id, cell: drop.cell, layout: layoutSnapshot() };
    const from = d.tile && Number.isInteger(d.tile.col) && Number.isInteger(d.tile.row)
      ? { p: d.tile.page, c: d.tile.col, r: d.tile.row }
      : null;

    if (drop.tile && drop.tile.item.id !== d.id) {
      // 目标格子有人：交换位置；从收纳框里拖出来的小图标，则把被顶掉的放到它原来的小格里
      payload.swap = { id: drop.tile.item.id, cell: from };
      if (d.kind === 'mini' && d.parentId) {
        payload.into = { parentId: d.parentId, index: Number.isInteger(d.tile.index) ? d.tile.index : -1 };
      }
    }
    api.place(payload);
    return;
  }

  render();
}

function cleanup() {
  for (const el of pageEl.querySelectorAll('.pressing, .dragging')) {
    el.classList.remove('pressing', 'dragging');
  }
  prevBtn.classList.remove('armed');
  nextBtn.classList.remove('armed');
  paintDrop(null);
  ghostEl.classList.remove('on');
  ghostEl.innerHTML = '';
  dropEl.classList.remove('on');
}

function cancelDrag() {
  if (!drag) return;
  drag = null;
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('blur', cancelDrag);
  cleanup();
}

/* ------------------------------------------------------------------ 交互 */

prevBtn.addEventListener('click', () => goTo(page - 1));
nextBtn.addEventListener('click', () => goTo(page + 1));

gridEl.addEventListener('wheel', (e) => {
  if (drag) return;
  e.preventDefault();
  const now = Date.now();
  if (now < wheelLock) return;
  if (Math.abs(e.deltaY) < 3) return;
  wheelLock = now + 220;
  goTo(page + (e.deltaY > 0 ? 1 : -1));
}, { passive: false });

searchEl.addEventListener('input', () => {
  query = searchEl.value.trim();
  clearBtn.classList.toggle('on', !!query);
  page = 0;
  render();
});

clearBtn.addEventListener('click', () => {
  searchEl.value = '';
  query = '';
  clearBtn.classList.remove('on');
  render();
  searchEl.focus();
});

searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (searchEl.value) {
      e.stopPropagation();
      searchEl.value = '';
      query = '';
      clearBtn.classList.remove('on');
      render();
    } else {
      api.closePanel();
    }
    return;
  }
  if (e.key === 'Enter') {
    const list = searchList(query);
    const first = list.find((x) => x.type === 'app');
    if (first) api.launch(first.path);
  }
});

addBtn.addEventListener('click', () => api.addMenu(endIndexOfPage(page)));

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.activeElement !== searchEl) api.closePanel();
});

window.addEventListener('dragover', (e) => {
  if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
    e.preventDefault();
    dropEl.classList.add('on');
  }
});

window.addEventListener('dragleave', (e) => {
  if (e.clientX === 0 && e.clientY === 0) dropEl.classList.remove('on');
});

window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropEl.classList.remove('on');
  const files = Array.from(e.dataTransfer.files || []);
  const paths = files.map((f) => api.pathForFile(f)).filter(Boolean);
  if (!paths.length) return;
  const n = await api.addPaths(paths, null);
  toast(n ? `已添加 ${n} 个快捷方式` : '这些都已经在列表里了');
});

/* ------------------------------------------------------------------ 重命名 */

let renameEl = null;

api.onRename(({ id }) => startRename(id));

function startRename(id) {
  endRename();
  const host = pageEl.querySelector(`.tile[data-id="${id}"]`);
  if (!host) return;
  const item = state.items.find((x) => x.id === id);
  const input = document.createElement('input');
  input.className = 'rename';
  input.value = (item && item.name) || '';
  input.maxLength = 24;
  host.appendChild(input);
  renameEl = input;
  input.focus();
  input.select();

  const commit = () => {
    const v = input.value.trim();
    if (v && item && v !== item.name) api.renameGroup(id, v);
    endRename();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); endRename(); }
  });
  input.addEventListener('blur', commit);
}

function endRename() {
  if (renameEl) {
    const el = renameEl;
    renameEl = null;
    el.remove();
  }
}

/* ------------------------------------------------------------------ 启动 */

api.onState((st) => {
  if (!st) return;
  state = st;
  setPanelTheme(st.panel && st.panel.theme);
  render();
});

api.onPanelTheme((theme) => setPanelTheme(theme));

function setPanelTheme(theme) {
  cardEl.classList.toggle('theme-jelly', theme === 'jelly');
  cardEl.classList.toggle('theme-glass', theme !== 'jelly');
}

api.onOpened(() => {
  page = 0;
  query = '';
  searchEl.value = '';
  clearBtn.classList.remove('on');
  render();
  searchEl.focus();
});

api.onAdd(() => api.addMenu(endIndexOfPage(page)));

(async () => {
  const st = await api.getState();
  if (st) { state = st; render(); }
})();

/* ----------------------------------------------------------------- 自检钩子 */

window.__panelState = () => ({
  page,
  pages: pages.length,
  items: state.items.length,
  groups: state.items.filter((x) => x.type === 'group').length,
  favorites: state.favorites.length
});
window.__page = () => page;
window.__pages = () => pages.length;
window.__search = (q) => {
  searchEl.value = q;
  query = (q || '').trim();
  clearBtn.classList.toggle('on', !!query);
  page = 0;
  render();
  return true;
};
window.__names = () => [...pageEl.querySelectorAll('.tile.app .nm')].map((n) => n.textContent);
// 当前这一页每个格子的实际位置（用来验证"精确落位 / 不自动回填"）
window.__layout = () => [...pageEl.querySelectorAll('.tile')].map((el) => ({
  id: el.dataset.id,
  name: (el.querySelector('.nm') || el.querySelector('.grp-name') || {}).textContent || '',
  c: Math.round(parseFloat(el.style.left) / CW),
  r: Math.round(parseFloat(el.style.top) / CH),
  span: Math.round(parseFloat(el.style.width) / CW)
}));
window.__firstFree = () => firstFreeCell(page, 1);
// 所有页里每个格子的位置（自检用）
window.__posAll = () => {
  const out = [];
  pages.forEach((tiles, p) => {
    for (const t of tiles) out.push({ id: t.item.id, name: t.item.name, p, c: t.col, r: t.row });
  });
  return out;
};
window.__removeByName = async (name) => {
  const it = state.items.find((x) => x.name === name);
  if (!it) return 'none';
  await api.remove(it.id);
  return 'ok';
};
window.__dragCell = async (tileIdx, col, row) => {
  const tiles = [...pageEl.querySelectorAll('.tile')];
  const src = tiles[tileIdx];
  if (!src) return 'no-tile';
  const a = src.getBoundingClientRect();
  const pr = pageEl.getBoundingClientRect();
  const tx = pr.left + col * CW + CW / 2;
  const ty = pr.top + row * CH + CH / 2;
  const o = (x, y) => ({ bubbles: true, button: 0, pointerId: 21, clientX: x, clientY: y });
  src.dispatchEvent(new PointerEvent('pointerdown', o(a.left + a.width / 2, a.top + a.height / 2)));
  window.dispatchEvent(new PointerEvent('pointermove', o(a.left + 16, a.top + 16)));
  window.dispatchEvent(new PointerEvent('pointermove', o(tx, ty)));
  await new Promise((r) => setTimeout(r, 140));
  window.dispatchEvent(new PointerEvent('pointerup', o(tx, ty)));
  await new Promise((r) => setTimeout(r, 420));
  return 'ok';
};
window.__dragToNextPage = async (tileIdx) => {
  const tiles = [...pageEl.querySelectorAll('.tile')];
  const src = tiles[tileIdx];
  if (!src) return 'no-tile';
  const a = src.getBoundingClientRect();
  const n = nextBtn.getBoundingClientRect();
  const opts = (x, y) => ({ bubbles: true, button: 0, pointerId: 12, clientX: x, clientY: y });
  src.dispatchEvent(new PointerEvent('pointerdown', opts(a.left + a.width / 2, a.top + a.height / 2)));
  window.dispatchEvent(new PointerEvent('pointermove', opts(a.left + 20, a.top + 20)));
  window.dispatchEvent(new PointerEvent('pointermove', opts(n.left + n.width / 2, n.top + n.height / 2)));
  await new Promise((r) => setTimeout(r, 760));
  const onPage = page;
  window.dispatchEvent(new PointerEvent('pointerup', opts(n.left + n.width / 2, n.top + n.height / 2)));
  await new Promise((r) => setTimeout(r, 260));
  return onPage;
};
window.__demoGroup = async (size, count) => {
  const id = await api.createGroup(size, 0);
  const apps = state.items.filter((x) => x.type === 'app').slice(0, count);
  for (const a of apps) await api.move(a.id, id, 99);
  page = 0;
  render();
  return id;
};
