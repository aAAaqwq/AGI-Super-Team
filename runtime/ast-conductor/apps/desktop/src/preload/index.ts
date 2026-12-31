import { contextBridge, ipcRenderer } from 'electron'

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('astSetup', {
    settings: () => ipcRenderer.invoke('settings'),
    save: (change: unknown) => ipcRenderer.invoke('manage', change),
    discover: (provider: unknown) => ipcRenderer.invoke('discover', provider),
    done: () => ipcRenderer.invoke('done'),
  })
} else if (location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  contextBridge.exposeInMainWorld('astDesktop', {
    connect: () => ipcRenderer.invoke('connect'),
    linkBrowser: () => ipcRenderer.invoke('pair'),
    revokeWeb: () => ipcRenderer.invoke('revoke'),
    settings: (add = false) => ipcRenderer.invoke('show-settings', add),
  })
}
