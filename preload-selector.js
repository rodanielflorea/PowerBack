const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('selector', {
  done: (rect) => ipcRenderer.send('selector-done', rect),
  cancel: () => ipcRenderer.send('selector-cancel'),
  onShot: (cb) => ipcRenderer.on('selector-shot', (_e, url) => cb(url)),
  ready: () => ipcRenderer.send('selector-ready'),
});
