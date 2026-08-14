/**
 * 应用菜单。
 *
 * ## 为什么这是 macOS 的硬性要求
 *
 * 在 Windows 和 Linux 上，`Ctrl+C` / `Ctrl+V` 由 Chromium 在输入框里原生处理，
 * 没有菜单也能用。**macOS 不是**——那里的编辑快捷键是由菜单项的 role 提供的，
 * 没有应用菜单就没有 `Cmd+C` / `Cmd+V` / `Cmd+Q` / `Cmd+W`。
 *
 * 也就是说：不装菜单的话，mac 版的批注输入框**没法复制粘贴**。这不是锦上添花，
 * 是能不能用的门槛。
 *
 * ## Windows / Linux 保持无菜单
 *
 * 这两个平台上菜单栏是可见的一条，会改变现有观感，而快捷键本来就能用。
 * 所以只在 macOS 装菜单，其余平台显式设为 null。
 */

import { app, Menu, shell, type BrowserWindow } from "electron";

/** 打开 AI 设置的请求。渲染进程收到后弹出设置页 */
export const MENU_OPEN_SETTINGS = "menu:open-settings";

export function installApplicationMenu(win: BrowserWindow): void {
  if (process.platform !== "darwin") {
    // Windows / Linux：保持现在的无菜单观感，快捷键由 Chromium 原生提供
    Menu.setApplicationMenu(null);
    return;
  }

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      role: "appMenu",
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: "AI 设置…",
          accelerator: "CmdOrCtrl+,",
          click: () => {
            if (!win.isDestroyed()) win.webContents.send(MENU_OPEN_SETTINGS);
          },
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    // ⚠ 这一项是 mac 上复制粘贴的**唯一**来源，不能省
    { role: "editMenu" },
    {
      role: "viewMenu",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        {
          label: "项目主页",
          click: () => {
            // 走 shell.openExternal 而不是 window.open——与 setWindowOpenHandler
            // 的 deny 策略一致，外链只用系统浏览器打开
            void shell.openExternal("https://github.com/").catch(() => {});
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  // Dock 图标点击后没有窗口时重新开一个，是 mac 的惯例
  app.on("activate", () => {
    if (!win.isDestroyed()) win.show();
  });
}
