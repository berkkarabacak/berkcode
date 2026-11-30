// Drag to reorder, for the folders, the projects and the chats in the sidebar: with the mouse or a pen (press and
// move), with a long press on a touch screen, or with Alt+Up / Alt+Down on the focused item. The other items make room
// while the dragged one passes them, and it settles into its new place when it is let go. A list may also let its
// items be dropped elsewhere (a project into another folder): then the place under the pointer is marked instead.
// Plain pointer events, no library.

const START_PX = 5; // a press that moves less than this is a click
const HOLD_MS = 350; // touch: a press held this long picks the item up; moving sooner scrolls the list
const SWIPE_PX = 10; // touch: moving this far before that is a swipe
const EDGE_PX = 40; // dragged near the top or bottom of the scrolling list, it scrolls
const SETTLE_MS = 160;
const MARKS = ['drop-into', 'drop-before', 'drop-after'];

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * Lets the owner reorder lists inside the scrolling element `box`. `listFor(element)` says what a pressed or focused
 * element belongs to, or null:
 *   { item, items, done(from, to, how), dropAt?, drop?, start?, finish? }
 * `items` are the list's elements in order and `item` is one of them. `done` is called once the item was let go at
 * another place in its list (how: 'drag'), or moved with the keyboard (how: 'key').
 * A list whose items may go elsewhere too gives `dropAt(x, y)`: the place outside the list under the pointer, as
 * { el, kind: 'into' | 'before' | 'after', ... } (el is marked with the class drop-<kind>), or null within the list.
 * Let go there, `drop(target, rect)` is called instead of `done`, with where the item was on the screen (settleFrom).
 * `start` and `finish` are called when a drag begins and ends. `onIdle` is called after a drag that changed nothing.
 * Returns { busy() }: true while an item is dragged or settles, so that the list is not drawn anew under it.
 */
export function makeSortable(box, listFor, { onIdle = () => {} } = {}) {
  let s = null; // the press, and once it moved enough, the drag
  let settling = false;
  let swallowClick = false;

  // Links would otherwise start the browser's own dragging (of their address).
  box.addEventListener('dragstart', (e) => e.preventDefault());

  box.addEventListener('pointerdown', (e) => {
    // Ctrl, Cmd and Shift clicks keep their meaning (a new tab; choosing several, later).
    if (s || settling || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const list = listFor(e.target);
    if (!list || !list.items.includes(list.item) || (list.items.length < 2 && !list.dropAt)) return;
    s = { ...list, pointer: e.pointerId, touch: e.pointerType === 'touch', x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, dragging: false };
    if (s.touch) s.timer = setTimeout(() => s && !s.dragging && begin(), HOLD_MS);
  });

  window.addEventListener('pointermove', (e) => {
    if (!s || e.pointerId !== s.pointer) return;
    s.lastX = e.clientX;
    s.lastY = e.clientY;
    if (!s.dragging) {
      const moved = Math.hypot(e.clientX - s.x, e.clientY - s.y);
      if (s.touch) {
        if (moved > SWIPE_PX) release(); // a swipe: the list scrolls as usual
        return;
      }
      if (moved < START_PX) return;
      begin();
      if (!s) return;
    }
    follow();
  });
  window.addEventListener('pointerup', (e) => {
    if (s && e.pointerId === s.pointer) end(true);
  });
  window.addEventListener('pointercancel', (e) => {
    if (s && e.pointerId === s.pointer) end(false);
  });
  window.addEventListener('blur', () => s && end(false));
  window.addEventListener(
    'keydown',
    (e) => {
      if (s?.dragging && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        end(false);
      }
    },
    true
  );
  // While an item is dragged on a touch screen the list must not scroll, and the long press must not open the
  // browser's menu for the link.
  box.addEventListener('touchmove', (e) => s?.dragging && e.preventDefault(), { passive: false });
  box.addEventListener('contextmenu', (e) => s?.dragging && e.preventDefault());
  // The click that ends a drag does not open the dragged project or chat.
  window.addEventListener(
    'click',
    (e) => {
      if (!swallowClick) return;
      swallowClick = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );

  box.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || s || settling) return;
    const list = listFor(e.target);
    if (!list) return;
    const from = list.items.indexOf(list.item);
    const to = from + (e.key === 'ArrowUp' ? -1 : 1);
    e.preventDefault();
    if (from < 0 || to < 0 || to >= list.items.length) return;
    list.done(from, to, 'key');
  });

  function release() {
    clearTimeout(s?.timer);
    s = null;
  }

  function begin() {
    // The list was drawn anew since the press (new data came): what was pressed is no longer on the page, so this press
    // is over; the next one picks up the new items.
    if (!s.item.isConnected) {
      release();
      return;
    }
    const from = s.items.indexOf(s.item);
    const rects = s.items.map((el) => el.getBoundingClientRect());
    const style = getComputedStyle(s.item);
    Object.assign(s, {
      dragging: true,
      from,
      to: from,
      rects,
      // How far the others move to make room: the dragged item's height with its margins.
      slot: rects[from].height + parseFloat(style.marginTop) + parseFloat(style.marginBottom),
      scroll: box.scrollTop,
      dy: 0,
      target: null,
    });
    try {
      box.setPointerCapture(s.pointer);
    } catch {
      /* the pointer is gone already: pointerup or pointercancel follows */
    }
    s.item.classList.add('sort-dragging');
    box.classList.add('sorting');
    document.body.classList.add('sorting');
    if (s.touch) navigator.vibrate?.(8);
    s.start?.();
    // Free to leave its list, it still stays within the sidebar's content: moved past its end, it would make the
    // content longer, and the list would scroll on into empty space.
    const contentTop = box.getBoundingClientRect().top + box.clientTop - s.scroll;
    s.minDy = contentTop - rects[from].top;
    s.maxDy = contentTop + box.scrollHeight - rects[from].bottom;
    s.frame = requestAnimationFrame(autoScroll);
  }

  /** Moves the dragged item with the pointer, and the others out of its way (or marks where it would be dropped). */
  function follow() {
    const { rects, from, slot } = s;
    const own = rects[from];
    // How far it moved, counting how far the list scrolled meanwhile. Within its list only, unless it may go elsewhere.
    const moved = s.lastY - s.y + box.scrollTop - s.scroll;
    const [min, max] = s.dropAt ? [s.minDy, s.maxDy] : [rects[0].top - own.top, rects[rects.length - 1].bottom - own.bottom];
    const dy = Math.max(min, Math.min(max, moved));
    s.dy = dy;
    s.item.style.transform = `translateY(${dy}px)`;
    const target = s.dropAt?.(s.lastX, s.lastY) ?? null;
    mark(target);
    // Its leading edge (its top going up, its bottom going down) passing another item's middle takes that item's place.
    // So a tall item (an open project with its chats) passes a short one too, also where the list ends and it stops.
    // Over a place outside its list, the others go back to theirs.
    const top = own.top + dy;
    const bottom = own.bottom + dy;
    let to = from;
    if (!target) {
      for (let i = from + 1; i < rects.length && bottom >= rects[i].top + rects[i].height / 2; i++) to = i;
      for (let i = from - 1; i >= 0 && top <= rects[i].top + rects[i].height / 2; i--) to = i;
    }
    if (to === s.to) return;
    s.to = to;
    s.items.forEach((el, i) => {
      if (i === from) return;
      const shift = i > from && i <= to ? -slot : i < from && i >= to ? slot : 0;
      el.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  }

  /** Marks the place outside the list the item would be dropped on (none: null). */
  function mark(target) {
    const old = s.target;
    if (old?.el === target?.el && old?.kind === target?.kind) {
      s.target = target;
      return;
    }
    old?.el.classList.remove(...MARKS);
    target?.el.classList.add(`drop-${target.kind}`);
    // See-through while over another place, so that the marked place shows under it.
    s.item.classList.toggle('sort-away', Boolean(target));
    s.target = target;
  }

  function autoScroll() {
    if (!s?.dragging) return;
    const r = box.getBoundingClientRect();
    const y = s.lastY;
    const push = y < r.top + EDGE_PX ? y - (r.top + EDGE_PX) : y > r.bottom - EDGE_PX ? y - (r.bottom - EDGE_PX) : 0;
    if (push) {
      const before = box.scrollTop;
      box.scrollTop += Math.max(-16, Math.min(16, push / 2.5));
      if (box.scrollTop !== before) follow();
    }
    s.frame = requestAnimationFrame(autoScroll);
  }

  function clear(d) {
    for (const el of d.items) {
      el.style.transform = '';
      el.style.transition = '';
    }
    d.target?.el.classList.remove(...MARKS);
    d.item.classList.remove('sort-dragging', 'sort-away');
    box.classList.remove('sorting');
    document.body.classList.remove('sorting');
    d.finish?.();
  }

  function end(keep) {
    const d = s;
    release();
    if (!d?.dragging) return;
    cancelAnimationFrame(d.frame);
    // The click that follows the pointer's release (if any) belongs to the drag.
    swallowClick = true;
    setTimeout(() => (swallowClick = false), 0);
    // Let go on a place outside its list: it goes there (the page draws it there, coming from where it was let go).
    if (keep && d.target) {
      const rect = d.item.getBoundingClientRect();
      clear(d);
      d.drop(d.target, rect);
      return;
    }
    const moved = keep && d.to !== d.from;
    // It settles into its new place (or back into its old one); then the list is drawn anew in its order.
    const { rects, from, to } = d;
    const target = !moved ? 0 : to > from ? rects[to].bottom - rects[from].bottom : rects[to].top - rects[from].top;
    const quick = reducedMotion();
    settling = true;
    d.item.style.transition = quick ? 'none' : `transform ${SETTLE_MS}ms ease`;
    d.item.style.transform = `translateY(${target}px)`;
    if (!moved) d.items.forEach((el) => el !== d.item && (el.style.transform = ''));
    setTimeout(() => {
      clear(d);
      settling = false;
      if (moved) d.done(from, to, 'drag');
      else onIdle();
    }, quick ? 0 : SETTLE_MS);
  }

  return { busy: () => Boolean(s?.dragging) || settling };
}

/** An item that was let go at `rect` on the screen and is now drawn in its new place glides there from `rect`. */
export function settleFrom(el, rect) {
  if (!el || !rect || reducedMotion()) return;
  const now = el.getBoundingClientRect();
  const dy = rect.top - now.top;
  if (Math.abs(dy) < 1) return;
  el.style.transition = 'none';
  el.style.transform = `translateY(${dy}px)`;
  el.getBoundingClientRect(); // the browser takes the starting place before it glides
  el.style.transition = `transform ${SETTLE_MS}ms ease`;
  el.style.transform = '';
  setTimeout(() => (el.style.transition = ''), SETTLE_MS);
}
