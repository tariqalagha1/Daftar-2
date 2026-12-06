// Bridges the desktop shell to the page: the one thing the interface needs to
// know from Electron is where the Daftar auth API lives. It is passed in as a
// process argument from main.cjs (sandboxed preloads cannot read env vars), so
// a packaged build can point at a hosted API without a rebuild of the page.
//
// Nothing else is exposed: no Node, no filesystem, no ipcRenderer surface.

const { contextBridge } = require('electron');

const PREFIX = '--daftar2-api=';
const fromArgv = (process.argv || []).find((a) => a.startsWith(PREFIX));

contextBridge.exposeInMainWorld('daftar2Auth', {
  apiBase: fromArgv ? fromArgv.slice(PREFIX.length).replace(/\/+$/, '') : 'http://127.0.0.1:8787',
  desktop: true,
  platform: process.platform,
});
