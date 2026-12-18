const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('note', {
  get: () => ipcRenderer.invoke('note-get'),
  fit: (size) => ipcRenderer.invoke('note-fit', size),
  drag: (phase) => ipcRenderer.send('note-drag', phase),
  close: () => ipcRenderer.invoke('note-close'),
  copy: (text) => ipcRenderer.invoke('copy-text', text),
});

window.addEventListener('dragstart', (e) => e.preventDefault(), true);
