'use strict';

const COLS = 7;
const ROWS = 5;

function spanOf(item) {
  if (item.type !== 'group') return 1;
  return item.size === 3 ? 3 : 2;
}

/* ------------------------------------------------------------- 排版（分页） */

const PER_PAGE = COLS * ROWS;

function newMat() {
  return Array.from({ length: ROWS }, () => new Array(COLS).fill(false));
}

function fitsAt(m, c, r, span) {
  if (c < 0 || r < 0 || c + span > COLS || r + span > ROWS) return false;
  for (let y = r; y < r + span; y++) {
    for (let x = c; x < c + span; x++) if (m[y][x]) return false;
  }
  return true;
}

function markAt(m, c, r, span) {
  for (let y = r; y < r + span; y++) {
    for (let x = c; x < c + span; x++) m[y][x] = true;
  }
}

/* 排版规则：
   - 条目带 cell（用户亲自摆过）→ 一律按坐标固定在那一格，周围允许是空的
   - 其余条目 → 顺序追加到「已用的最后一个格子之后」，不会去填别人留下的空洞
   这样任何一个格子都能单独用，第二格空着也照样能把东西放到第三格。 */
function buildPages(list, useCells) {
  const mats = [];
  const getMat = (p) => {
    while (mats.length <= p) mats.push(newMat());
    return mats[p];
  };
  const pos = new Map();

  // 1) 显式坐标优先占位
  if (useCells) {
    for (const it of list) {
      const cell = it.cell;
      if (!cell || !Number.isInteger(cell.c) || !Number.isInteger(cell.r)) continue;
      const p = Math.max(0, cell.p | 0);
      const span = spanOf(it);
      const m = getMat(p);
      if (!fitsAt(m, cell.c, cell.r, span)) continue; // 冲突 → 退回自动排
      markAt(m, cell.c, cell.r, span);
      pos.set(it.id, { p, c: cell.c, r: cell.r, span });
    }
  }

  // 2) 没有坐标的按原顺序往后追加
  let cursor = 0;
  for (const v of pos.values()) cursor = Math.max(cursor, v.p * PER_PAGE + v.r * COLS + v.c);

  for (const it of list) {
    if (pos.has(it.id)) continue;
    const span = spanOf(it);
    let found = null;
    let p = Math.floor(cursor / PER_PAGE);
    let s = cursor % PER_PAGE;
    for (;;) {
      const m = getMat(p);
      for (let idx = s; idx < PER_PAGE; idx++) {
        const c = idx % COLS;
        const r = Math.floor(idx / COLS);
        if (fitsAt(m, c, r, span)) { found = { p, c, r }; break; }
      }
      if (found) break;
      if (p > 300) break;
      p += 1;
      s = 0;
    }
    if (!found) break;
    markAt(getMat(found.p), found.c, found.r, span);
    pos.set(it.id, { p: found.p, c: found.c, r: found.r, span });
    cursor = found.p * PER_PAGE + found.r * COLS + found.c + 1;
  }

  // 3) 组装成分页数组
  const out = mats.map(() => []);
  list.forEach((it, i) => {
    const v = pos.get(it.id);
    if (!v) return;
    out[v.p].push({ item: it, index: i, page: v.p, col: v.c, row: v.r, span: v.span });
  });
  while (out.length > 1 && !out[out.length - 1].length) out.pop();
  if (!out.length) out.push([]);
  return out;
}

if (typeof module !== 'undefined') {
  module.exports = { COLS, ROWS, PER_PAGE, buildPages };
}
