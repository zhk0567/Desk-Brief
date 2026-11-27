'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 渲染进程唯一的对外通道。只暴露需要的东西，不开 nodeIntegration。
 */
contextBridge.exposeInMainWorld('brief', {
  init: () => ipcRenderer.invoke('brief:init'),
  nextDaily: () => ipcRenderer.invoke('brief:daily-next'),
  refresh: () => ipcRenderer.invoke('brief:refresh'),
  saveConfig: (patch) => ipcRenderer.invoke('brief:save-config', patch),
  saveWindow: (bounds) => ipcRenderer.invoke('brief:save-window', bounds),
  setPresetSize: (width, height) => ipcRenderer.invoke('brief:preset-size', width, height),
  resetPosition: () => ipcRenderer.invoke('brief:reset-position'),
  platform: process.platform,
  setLayer: (layer) => ipcRenderer.invoke('brief:set-layer', layer),
  hide: () => ipcRenderer.invoke('brief:hide'),
  quit: () => ipcRenderer.invoke('brief:quit'),
  open: (url) => ipcRenderer.invoke('brief:open', url),
  openDataDir: () => ipcRenderer.invoke('brief:open-data'),
  createDesktopShortcut: () => ipcRenderer.invoke('brief:desktop-shortcut'),
  discoverSources: (payload) => ipcRenderer.invoke('brief:discover-sources', payload),
  fetchGoldSeries: (quoteKey) => ipcRenderer.invoke('brief:gold-series', quoteKey),
  fetchGoldIntraday: (quoteKey) => ipcRenderer.invoke('brief:gold-intraday', quoteKey),
  fetchWeather: () => ipcRenderer.invoke('brief:weather'),
  searchWeatherCities: (query) => ipcRenderer.invoke('brief:weather-search', query),
  setWeatherCity: (query) => ipcRenderer.invoke('brief:weather-set-city', query),
  dragStart: (point) => ipcRenderer.send('brief:drag-start', point),
  dragMove: (point) => ipcRenderer.send('brief:drag-move', point),
  dragEnd: () => ipcRenderer.send('brief:drag-end'),

  onUpdate: (fn) => {
    const handler = (_e, payload) => fn(payload);
    ipcRenderer.on('brief:update', handler);
    return () => ipcRenderer.removeListener('brief:update', handler);
  },
  onStatus: (fn) => {
    const handler = (_e, payload) => fn(payload);
    ipcRenderer.on('brief:status', handler);
    return () => ipcRenderer.removeListener('brief:status', handler);
  },
  onCommand: (fn) => {
    const handler = (_e, payload) => fn(payload);
    ipcRenderer.on('brief:command', handler);
    return () => ipcRenderer.removeListener('brief:command', handler);
  },
  onLayer: (fn) => {
    const handler = (_e, payload) => fn(payload);
    ipcRenderer.on('brief:layer', handler);
    return () => ipcRenderer.removeListener('brief:layer', handler);
  },
});
