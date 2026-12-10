// preload：只暴露两个具体能力，不暴露 ipcRenderer 本身。
//
// 为什么不用 contextBridge 把 ipcRenderer 整包丢过去：
// 那等于把主进程的所有 IPC 通道都交给页面，页面上的任何一段代码（包括
// 以后从外部引进来的库）都能调任意通道。这里只给"选目录"和"开日志"两个动作，
// 通道名写死在这，页面只能做这两件事。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsh', {
  // 返回选中的目录路径；取消返回 null
  pickDir: () => ipcRenderer.invoke('pick-dir'),
  openLogs: () => ipcRenderer.invoke('open-logs'),
  // 让页面知道自己跑在壳里（浏览器模式下这个对象不存在）
  isDesktop: true,
});
