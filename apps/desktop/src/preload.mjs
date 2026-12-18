/**
 * Electron preload for Becetti Internet.
 * Exposes a minimal, context-isolated bridge on `window.becetti`.
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('becetti', {
  info: () => ipcRenderer.invoke('becetti:info'),
  config: () => ipcRenderer.invoke('becetti:config'),
  saveConfig: (partial) => ipcRenderer.invoke('becetti:save-config', partial),
  platform: process.platform,
  isDesktop: true,
});
