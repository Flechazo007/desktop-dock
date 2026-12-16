'use strict';

const api = window.dock;
const dockEl = document.getElementById('dock');
const allBtn = document.getElementById('allBtn');
const favsEl = document.getElementById('favs');
const sepEl = document.getElementById('sep');
const tipEl = document.getElementById('tip');
const ghostEl = document.getElementById('ghost');

let state = { favorites: [] };
let lastWidth = 0;
let drag = null;
let tipTimer = null;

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

function showTip(text, cell) {
  if (!text) return;
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => {
    const r = cell.getBoundingClientRect();
    const d = dockEl.getBoundingClientRect();
    tipEl.textContent = text;
    tipEl.style.left = Math.round(r.left + r.width / 2) + 'px';
    tipEl.style.top = Math.round(d.top - 30) + 'px';
    tipEl.classList.add('on');
  }, 380);
}

function hideTip() {
  clearTimeout(tipTimer);
  tipEl.classList.remove('on');
}

function measure() {
  requestAnimationFrame(() => {
    // 用 offsetWidth 而不是 getBoundingClientRect：入场动画带 scale()，rect 会被缩放值污染
    const w = Math.ceil(dockEl.offsetWidth);
    if (w > 0 && Math.abs(w - lastWidth) > 0.5) {
      lastWidth = w;
      api.barWidth(w);
    }
  });
}

// 图标陆续加载 / 文案变化都会改变宽度，用 ResizeObserver 兜住所有时机
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => measure()).observe(dockEl);
}

/* ------------------------------------------------------------------ 渲染 */

function render() {
  favsEl.textContent = '';
  const favs = state.favorites || [];
  sepEl.classList.toggle('hide', favs.length === 0);

  favs.forEach((f, i) => {
    const cell = document.createElement('div');
    cell.className = 'cell';
    cell.dataset.id = f.id;
    cell.dataset.index = String(i);

    const img = document.createElement('img');
    img.src = f.icon || fallbackIcon(f.name);
    img.alt = f.name || '';
    img.draggable = false;
    cell.appendChild(img);

    cell.addEventListener('pointerdown', (e) => onDown(e, cell, f));
    cell.addEventListener('pointerenter', () => showTip(f.name, cell));
    cell.addEventListener('pointerleave', hideTip);
    cell.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      hideTip();
      api.itemMenu({ id: f.id, from: 'bar' });
    });

    favsEl.appendChild(cell);
  });

  measure();
}

/* ------------------------------------------------- 单击 = 按下 + 抬起 才启动 */

function cellAt(clientX, clientY) {
  const list = [...favsEl.querySelectorAll('.cell')];
  let best = null;
  let bestD = Infinity;
  for (const el of list) {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const d = Math.abs(clientX - cx);
    if (d < r.width * 0.75 && Math.abs(clientY - cy) < r.height) {
      if (d < bestD) { bestD = d; best = el; }
    }
  }
  return best;
}

function onDown(e, cell, fav) {
  if (e.button !== 0) return;
  hideTip();
  try { cell.setPointerCapture(e.pointerId); } catch (_) {}

  drag = {
    id: fav.id,
    name: fav.name,
    icon: fav.icon || '',
    el: cell,
    pointerId: e.pointerId,
    x0: e.clientX,
    y0: e.clientY,
    moved: false,
    targetIndex: Number(cell.dataset.index) || 0
  };
  cell.classList.add('pressing');

  cell.addEventListener('pointermove', onMove);
  cell.addEventListener('pointerup', onUp);
  cell.addEventListener('pointercancel', cancelDrag);
}

function onMove(e) {
  if (!drag) return;
  const dx = e.clientX - drag.x0;
  const dy = e.clientY - drag.y0;
  if (!drag.moved && Math.hypot(dx, dy) > 8) {
    drag.moved = true;
    drag.el.classList.remove('pressing');
    drag.el.classList.add('dragging');
    ghostEl.innerHTML = `<img src="${drag.icon || fallbackIcon(drag.name)}" alt="">`;
    ghostEl.classList.add('on');
  }
  if (!drag.moved) return;

  ghostEl.style.transform = `translate(${e.clientX - 22}px, ${e.clientY - 22}px)`;
  const hit = cellAt(e.clientX, e.clientY);
  for (const el of favsEl.querySelectorAll('.cell')) {
    el.classList.toggle('slot', !!hit && el === hit && el !== drag.el);
  }
  if (hit && hit !== drag.el) drag.targetIndex = Number(hit.dataset.index);
}

function cleanupDrag() {
  if (!drag) return;
  const { el, pointerId } = drag;
  el.removeEventListener('pointermove', onMove);
  el.removeEventListener('pointerup', onUp);
  el.removeEventListener('pointercancel', cancelDrag);
  try { el.releasePointerCapture(pointerId); } catch (_) {}
  el.classList.remove('pressing', 'dragging');
  for (const n of favsEl.querySelectorAll('.cell')) n.classList.remove('slot');
  ghostEl.classList.remove('on');
  ghostEl.innerHTML = '';
}

function onUp(e) {
  if (!drag) return;
  const d = drag;
  const moved = d.moved;
  const target = d.targetIndex;
  cleanupDrag();
  drag = null;

  if (!moved) {
    // 真正的“点一下”：按下与抬起都落在同一个格子上才启动
    if (cellAt(e.clientX, e.clientY) === d.el) api.launch(pathOf(d.id));
    return;
  }

  const ids = state.favorites.map((x) => x.id);
  const from = ids.indexOf(d.id);
  if (from < 0 || target === from) return;
  ids.splice(from, 1);
  ids.splice(Math.max(0, Math.min(target, ids.length)), 0, d.id);
  api.favOrder(ids);
}

function cancelDrag() {
  cleanupDrag();
  drag = null;
}

function pathOf(id) {
  const f = (state.favorites || []).find((x) => x.id === id);
  return f ? f.path : '';
}

/* ------------------------------------------------------------------ 事件 */

allBtn.addEventListener('click', () => api.togglePanel());
allBtn.addEventListener('contextmenu', (e) => { e.preventDefault(); api.addMenu(); });

dockEl.addEventListener('contextmenu', (e) => {
  if (e.target.closest('.cell')) return;
  e.preventDefault();
  api.barMenu();
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideTip();
});

/* ------------------------------------------------------------------ 启动 */

api.onState((st) => {
  state = st || state;
  render();
});

(async () => {
  const st = await api.getState();
  if (st) { state = st; render(); }
})();
