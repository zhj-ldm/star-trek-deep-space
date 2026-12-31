// 预加载：只暴露飞船文件夹相关的桌面能力（文件读写/导入/打开编辑器）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shipAPI', {
  listShips: () => ipcRenderer.invoke('ships:list'),
  listClasses: () => ipcRenderer.invoke('ships:list-classes'),
  readClass: (classId) => ipcRenderer.invoke('ships:read-class', classId),
  saveClass: (payload) => ipcRenderer.invoke('ships:save-class', payload),
  saveInstance: (instance) => ipcRenderer.invoke('ships:save-instance', instance),
  deleteClass: (classId) => ipcRenderer.invoke('ships:delete-class', classId),
  deleteInstance: (id) => ipcRenderer.invoke('ships:delete-instance', id),
  pickFile: (options) => ipcRenderer.invoke('dialog:pick-file', options || {}),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  openEditor: (classId) => ipcRenderer.invoke('editor:open', classId || null),
  openSceneEditor: () => ipcRenderer.invoke('scene:open-editor'),
  loadScene: () => ipcRenderer.invoke('scene:load'),
  saveScene: (payload) => ipcRenderer.invoke('scene:save', payload),
  worldsList: () => ipcRenderer.invoke('worlds:list'),
  worldsCreate: (payload) => ipcRenderer.invoke('worlds:create', payload || {}),
  worldsActivate: (id) => ipcRenderer.invoke('worlds:activate', id),
  worldsRename: (payload) => ipcRenderer.invoke('worlds:rename', payload || {}),
  worldsSnapshot: () => ipcRenderer.invoke('worlds:snapshot'),
  worldsSaveScene: (payload) => ipcRenderer.invoke('worlds:save-scene', payload || {}),
  campaignsList: () => ipcRenderer.invoke('campaigns:list'),
  readCampaign: (id) => ipcRenderer.invoke('campaigns:read', id),
  deleteShip: (payload) => ipcRenderer.invoke('ships:delete-ship', payload || {}),
  openShipsFolder: () => ipcRenderer.invoke('ships:open-folder'),
  getShipsDir: () => ipcRenderer.invoke('ships:dir'),
  exportLog: (text) => ipcRenderer.invoke('log:export', text),
  exportFrame: (meta) => ipcRenderer.invoke('frame:export', meta || {}),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  setFullscreen: (on) => ipcRenderer.invoke('window:fullscreen', !!on),
  focusWindow: () => ipcRenderer.invoke('window:focus'),
});

// 星系注册表：主进程启动时已扫好 assets/galaxies，渲染进程同步取一次即可
contextBridge.exposeInMainWorld('galaxyAPI', {
  registrySync: () => ipcRenderer.sendSync('galaxy:registry'),
});

// 背景音乐文件夹：扫描曲目 / 打开文件夹 / 获取路径
contextBridge.exposeInMainWorld('musicAPI', {
  list: () => ipcRenderer.invoke('music:list'),
  openFolder: () => ipcRenderer.invoke('music:open-folder'),
  dir: () => ipcRenderer.invoke('music:dir'),
});
