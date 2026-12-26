'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('orbit', {
  getBootstrap: () => ipcRenderer.invoke('orbit:bootstrap'),
  recompute: () => ipcRenderer.invoke('orbit:recompute'),
  refreshTle: (force = true) => ipcRenderer.invoke('orbit:refreshTle', force),
  refreshAmsat: (force = true) => ipcRenderer.invoke('orbit:refreshAmsat', force),
  locate: () => ipcRenderer.invoke('orbit:locate'),
  gpsStart: () => ipcRenderer.invoke('orbit:gpsStart'),
  gpsPoll: (token) => ipcRenderer.invoke('orbit:gpsPoll', token),
  gpsCancel: (token) => ipcRenderer.invoke('orbit:gpsCancel', token),
  openExternal: (url) => ipcRenderer.invoke('orbit:openExternal', url),
  applySettings: (partial) => ipcRenderer.invoke('orbit:applySettings', partial),
  savePrefs: (prefs) => ipcRenderer.invoke('orbit:savePrefs', prefs),
  setOnTop: (flag) => ipcRenderer.invoke('orbit:setOnTop', flag),
  setCompact: (flag) => ipcRenderer.invoke('orbit:setCompact', flag),
  expandDock: () => ipcRenderer.invoke('orbit:expandDock'),
  setShellView: (view) => ipcRenderer.invoke('orbit:setShellView', view),
  onShell: (callback) => {
    const listener = (_event, shell) => callback(shell);
    ipcRenderer.on('orbit:shell', listener);
    return () => ipcRenderer.removeListener('orbit:shell', listener);
  },
  onAmsat: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('orbit:amsat', listener);
    return () => ipcRenderer.removeListener('orbit:amsat', listener);
  },
  quit: () => ipcRenderer.invoke('orbit:quit'),
});
