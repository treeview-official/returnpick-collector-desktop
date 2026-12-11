const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('collector', {
  state: () => ipcRenderer.invoke('collector:state'),
  queueLatest: () => ipcRenderer.invoke('collector:queueLatest'),
  settings: value => ipcRenderer.invoke('collector:settings', value),
  setPartnerKeys: keys => ipcRenderer.invoke('collector:partnerKeys', keys),
  dbLinks: (action,ids) => ipcRenderer.invoke('collector:dbLinks',action,ids),
  openLegacy: () => ipcRenderer.invoke('collector:openLegacy'),
  start: resume => ipcRenderer.invoke('collector:start', resume === true),
  stop: () => ipcRenderer.invoke('collector:stop'),
  checkRegistered: () => ipcRenderer.invoke('collector:checkRegistered'),
  selectFolder: () => ipcRenderer.invoke('collector:selectFolder'),
  openFolder: () => ipcRenderer.invoke('collector:openFolder'),
  showBrowser: () => ipcRenderer.invoke('collector:showBrowser'),
  flushOutbox: () => ipcRenderer.invoke('collector:flushOutbox'),
  testServer: () => ipcRenderer.invoke('collector:testServer'),
  onChange: callback => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('collector:change', handler);
    return () => ipcRenderer.removeListener('collector:change', handler);
  }
});
