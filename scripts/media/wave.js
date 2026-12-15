// Draws the sea: ink water under a wave whose crest is the logo's tile colour. h: the sea's height in px.
function sea(el, w, h) {
  const y = 34, p = `M0 ${y} C ${w * 0.14} ${y - 26}, ${w * 0.26} ${y - 22}, ${w * 0.4} ${y + 4} S ${w * 0.62} ${y + 26}, ${w * 0.76} ${y + 2} S ${w * 0.93} ${y - 22}, ${w} ${y - 6}`;
  el.innerHTML = `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><path d="${p} V ${h} H 0 Z" fill="#12121d"/><path d="${p}" fill="none" stroke="#5b4fd6" stroke-width="18"/></svg>`;
}
// Puts the panel in its frame at a real sidebar width, scaled up to the frame's size.
function panel(frame, hash, width, open) {
  const f = frame.querySelector('iframe');
  const scale = frame.clientWidth / width;
  f.style.width = width + 'px';
  f.style.height = Math.ceil(frame.clientHeight / scale) + 'px';
  f.style.transform = `scale(${scale})`;
  if (open === 'claude-limits') f.addEventListener('load', () => {
    setTimeout(() => {
      const summary = f.contentDocument.querySelector('details[data-disclosure="agent:claude:limits"] > summary');
      if (summary) {
        summary.click();
        f.contentWindow.scrollBy(0, 80);
      }
    }, 500);
  }, { once: true });
  f.src = '../../panel/index.html#' + hash;
  if (/(^|,)dark(,|$)/.test(hash)) frame.classList.add('dark');
}
