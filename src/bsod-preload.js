const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bsod', {
  done: () => ipcRenderer.send('bsod-done'),
  armShutdown: () => ipcRenderer.send('bsod-arm-shutdown'),
  shutdown: () => ipcRenderer.send('bsod-shutdown')
});
