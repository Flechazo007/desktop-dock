'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function on(channel, cb) {
  ipcRenderer.removeAllListeners(channel);
  ipcRenderer.on(channel, (_e, payload) => cb(payload));
}

contextBridge.exposeInMainWorld('dock', {
  /* 数据 */
  getState: () => ipcRenderer.invoke('state:get'),
  onState: (cb) => on('state:changed', cb),
  onPanelTheme: (cb) => on('panel:theme', cb),
  onRename: (cb) => on('rename:start', cb),
  onOpened: (cb) => on('panel:opened', cb),
  onAdd: (cb) => on('add:click', cb),

  /* 启动 / 面板 */
  launch: (p) => ipcRenderer.invoke('app:launch', p),
  openPanel: () => ipcRenderer.send('panel:open'),
  closePanel: () => ipcRenderer.send('panel:close'),
  togglePanel: () => ipcRenderer.send('panel:toggle'),
  barWidth: (w) => ipcRenderer.invoke('bar:width', w),

  /* 横框收藏 */
  pin: (id, on) => ipcRenderer.invoke('fav:pin', { id, on }),
  favOrder: (ids) => ipcRenderer.invoke('fav:order', ids),

  /* 列表 / 收纳框 */
  move: (id, toParentId, toIndex) => ipcRenderer.invoke('items:move', { id, toParentId, toIndex }),
  place: (payload) => ipcRenderer.invoke('items:place', payload),
  remove: (id) => ipcRenderer.invoke('items:remove', { id }),
  createGroup: (size, at) => ipcRenderer.invoke('group:create', { size, at }),
  renameGroup: (id, name) => ipcRenderer.invoke('group:rename', { id, name }),
  resizeGroup: (id, size) => ipcRenderer.invoke('group:size', { id, size }),
  dissolve: (id) => ipcRenderer.invoke('group:dissolve', { id }),
  addPaths: (paths, parentId) => ipcRenderer.invoke('items:addPaths', { paths, parentId }),
  addDialog: () => ipcRenderer.invoke('items:addDialog'),
  importDesktop: () => ipcRenderer.invoke('desktop:import'),

  /* 原生菜单 */
  itemMenu: (payload) => ipcRenderer.invoke('menu:item', payload),
  barMenu: () => ipcRenderer.invoke('menu:bar'),
  addMenu: (at) => ipcRenderer.invoke('menu:add', at),

  /* 拖入文件取真实路径（Electron 30+ 必须走 webUtils） */
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch (_) { return ''; }
  }
});
