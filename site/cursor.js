// Custom cursor. It is only decoration on top of the real pointer events, so nothing else on the page depends on it.
//   idle      a subtle glass ring (blend mode "exclusion" inverts whatever is under it, so it stays visible on black chrome and bright highlights alike)
//   draggable (whiteboard) the ring melts into a FigJam-style four-arrow "move" cross
//   clickable the ring shrinks away while a classic macOS arrow pops in, tip exactly on the pointer
//   - touch screens and forced-colors (high contrast) mode keep the normal cursor
//   - text areas and the code view keep the real I-beam, so selecting text stays precise
//   - with "reduce motion" the ring sticks to the pointer instead of trailing it
(() => {
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches || matchMedia('(forced-colors: active)').matches) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const ring = document.createElement('div');
  ring.id = 'cursor'; ring.setAttribute('aria-hidden', 'true');
  ring.innerHTML = '<svg class="cross" viewBox="0 0 32 32"><path d="M16 5v22M5 16h22M12 9l4-4 4 4M12 23l4 4 4-4M9 12l-4 4 4 4M23 12l4 4-4 4"/></svg>';

  // the macOS arrow: black with a white outline. It is a separate element because it must NOT be blended like the ring.
  const arrow = document.createElement('div');
  arrow.id = 'cursor-arrow'; arrow.setAttribute('aria-hidden', 'true');
  arrow.innerHTML = '<svg viewBox="0 0 20 28"><path d="M2 2v20.2l5-4.6 3.3 7.6 3.4-1.5-3.3-7.4 6.9-.2z"/></svg>';

  // a terminal-style block for code and text fields: it inverts the glyph underneath (like a real terminal's block cursor),
  // so it can never vanish into a dark panel the way the native black I-beam does
  const term = document.createElement('div');
  term.id = 'cursor-term'; term.setAttribute('aria-hidden', 'true');

  document.body.append(ring, arrow, term);
  document.body.classList.add('has-cursor');
  const both = fn => { fn(ring); fn(arrow); fn(term); };

  const NATIVE = 'textarea, input[type="text"], input[type="number"], #cvPre';                 // code and text: the terminal block shows here
  let moveTimer = 0;
  const HOT = 'a, button, [role="tab"], input[type="range"], label.sl, .snip-open';           // things you can press
  const GRAB = '#board, .node, .note, .title, .key';                                         // things you can drag
  let tx = 0, ty = 0, x = 0, y = 0, shown = false, running = false;

  // Position with the individual `translate` property, NOT `transform`: CSS applies `scale` and `rotate` outside `transform`,
  // so putting the position in `transform` would multiply it whenever the ring is scaled and push the ring off the pointer.
  function loop(){
    x += (tx - x) * (reduce ? 1 : .36); y += (ty - y) * (reduce ? 1 : .36);
    ring.style.translate = `${x}px ${y}px`;
    if (Math.abs(tx - x) > .15 || Math.abs(ty - y) > .15) requestAnimationFrame(loop); else running = false;
  }
  addEventListener('pointermove', e => {
    if (e.pointerType === 'touch') return;
    tx = e.clientX; ty = e.clientY;
    arrow.style.translate = term.style.translate = `${tx}px ${ty}px`;       // the arrow and the block never trail: they mark the exact point
    term.classList.add('moving'); clearTimeout(moveTimer); moveTimer = setTimeout(() => term.classList.remove('moving'), 450);   // solid while moving, blinks at rest
    if (!shown) { x = tx; y = ty; shown = true; both(n => n.classList.add('on')); }
    const t = e.target instanceof Element ? e.target : document.body;
    const state = t.closest(NATIVE) ? 'text' : t.closest(HOT) ? 'hot' : t.closest(GRAB) ? 'grab' : 'idle';
    both(n => { n.dataset.state = state; });
    if (!running) { running = true; requestAnimationFrame(loop); }
  }, { passive: true });
  addEventListener('pointerdown', e => { if (e.pointerType !== 'touch') both(n => n.classList.add('down')); });
  addEventListener('pointerup', () => both(n => n.classList.remove('down')));
  addEventListener('pointercancel', () => both(n => n.classList.remove('down')));
  document.documentElement.addEventListener('pointerleave', () => { shown = false; both(n => n.classList.remove('on', 'down')); });
})();
