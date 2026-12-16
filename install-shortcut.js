'use strict';
// 在桌面创建“桌面收纳坞”快捷方式（Electron 自带 shell.writeShortcutLink，无需 COM）
// 目标指向 启动收纳坞.vbs，这样显卡异常时能自动降级，且不会弹黑框
const { app, shell } = require('electron');
const path = require('path');
const fs = require('fs');

app.whenReady().then(() => {
  const appDir = path.join(__dirname, '..');
  const vbs = path.join(appDir, '启动收纳坞.vbs');
  const icon = path.join(appDir, 'icon.ico');
  const desktop = app.getPath('desktop');
  const lnk = path.join(desktop, '桌面收纳坞.lnk');
  const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');

  if (!fs.existsSync(vbs)) {
    console.log('ERROR: 启动收纳坞.vbs 不存在');
    app.exit(1);
    return;
  }

  const ok = shell.writeShortcutLink(lnk, 'create', {
    target: wscript,
    args: '"' + vbs + '"',
    cwd: appDir,
    icon: icon,
    iconIndex: 0,
    description: '桌面收纳坞：底部悬浮横框收纳桌面快捷方式',
    appUserModelId: 'com.local.desktopdock'
  });

  console.log('SHORTCUT=' + lnk, 'ok=' + ok, 'exists=' + fs.existsSync(lnk));
  app.quit();
});
