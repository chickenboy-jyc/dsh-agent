const video = document.getElementById('intro');
const bgm = new Audio('./bgm.mp3');
export function start() {
  video.play().catch(() => {});
  bgm.play().catch(() => {});
  fetch('/api/progress').then(r => r.json()).then(d => {
    document.getElementById('bar').style.width = '100%';
  }).catch(() => {});
}
