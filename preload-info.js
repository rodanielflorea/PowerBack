const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('info', {
  close: () => ipcRenderer.invoke('info-close'),
  refresh: () => ipcRenderer.invoke('info-refresh'),
  ready: () => ipcRenderer.invoke('info-ready'),
  onData: (cb) => ipcRenderer.on('info-data', (_e, v) => cb(v)),
});

window.addEventListener('dragstart', (e) => e.preventDefault(), true);
