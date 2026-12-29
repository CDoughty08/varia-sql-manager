const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('panel', {
  open: () => ipcRenderer.invoke('open'),
  save: saved => ipcRenderer.invoke('save', saved),
  close: () => ipcRenderer.send('close'),
  ask: question => ipcRenderer.invoke('ask', question),
  cancel: id => ipcRenderer.send('cancel', id)
})
