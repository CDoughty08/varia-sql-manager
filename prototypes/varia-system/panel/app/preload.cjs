const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('panel', {
  open: () => ipcRenderer.invoke('open'),
  save: saved => ipcRenderer.send('save', saved),
  ask: question => ipcRenderer.invoke('ask', question),
  cancel: id => ipcRenderer.send('cancel', id)
})
