import { contextBridge, ipcRenderer } from 'electron'

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('astSetup', {
    save: (provider: unknown) => ipcRenderer.invoke('setup', provider),
  })
} else if (location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  contextBridge.exposeInMainWorld('astDesktop', {
    connect: () => ipcRenderer.invoke('connect'),
    linkBrowser: () => ipcRenderer.invoke('pair'),
    revokeWeb: () => ipcRenderer.invoke('revoke'),
    settings: () => ipcRenderer.invoke('settings'),
  })
}
