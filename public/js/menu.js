// A small menu that opens under a button (the ⋯ of a folder, a project or a chat in the sidebar). One at a time; it closes on
// a choice, a click elsewhere, Escape or Tab, and the arrow keys move between its items.
import { esc, icon } from './util.js';

let open = null; // { el, anchor, close }

/**
 * Opens a menu at `anchor`. `items`: { label, icon?, danger?, run() }, or { heading } for a line of text above the
 * items it names. Opening it again while it is open closes it. `onClose` is called once it is closed (before the
 * chosen item runs; closed by a press elsewhere, once that press is over).
 */
export function openMenu(anchor, items, { onClose = () => {}, align = 'right', above = false } = {}) {
  const again = open?.anchor === anchor;
  open?.close(false);
  if (again) return;

  const el = document.createElement('div');
  el.className = 'menu';
  el.setAttribute('role', 'menu');
  el.setAttribute('aria-label', anchor.getAttribute('aria-label') || anchor.textContent.trim());
  el.innerHTML = items
    .map((item, i) =>
      item.heading
        ? `<div class="menu-heading" role="presentation">${esc(item.heading)}</div>`
        : `<button type="button" role="menuitem" class="menu-item ${item.danger ? 'danger' : ''}" data-i="${i}">${item.icon ? icon(item.icon, 15) : ''}<span>${esc(item.label)}</span></button>`
    )
    .join('');
  const container = anchor.closest('[aria-modal="true"]') ?? document.body;
  container.append(el);
  place(el, anchor, { align, above });
  const buttons = [...el.querySelectorAll('.menu-item')];

  /** `afterPointer`: closed by a press elsewhere, `onClose` waits until that press is over (see outside). */
  const close = (focusAnchor = true, afterPointer = false) => {
    if (open?.el !== el) return;
    open = null;
    el.remove();
    // Focused first: a button shown only while its menu is open (or while it has focus) could not take focus after.
    if (focusAnchor && anchor.isConnected) anchor.focus({ preventScroll: true });
    anchor.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('scroll', onScroll, true);
    if (!afterPointer) {
      onClose();
      return;
    }
    const later = () => {
      window.removeEventListener('pointerup', later, true);
      window.removeEventListener('pointercancel', later, true);
      setTimeout(onClose, 0);
    };
    window.addEventListener('pointerup', later, true);
    window.addEventListener('pointercancel', later, true);
  };
  // A press elsewhere closes the menu. What closing it does (the sidebar drawn anew with data that came meanwhile)
  // waits until the press is over: else what was pressed would be replaced before its click (or drag) reaches it.
  const outside = (e) => {
    if (!el.contains(e.target) && !anchor.contains(e.target)) close(false, true);
  };
  const onResize = () => close(false);
  // What it was opened from scrolled (the sidebar, say): it would no longer be at its button. Other parts of the page
  // (a chat that grows as the agent writes) may scroll meanwhile.
  const onScroll = (e) => (e.target === document || e.target.contains?.(anchor)) && close(false);
  open = { el, anchor, close };
  anchor.setAttribute('aria-haspopup', 'menu');
  anchor.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('resize', onResize);
  document.addEventListener('scroll', onScroll, true);

  el.addEventListener('click', (e) => {
    const b = e.target.closest('.menu-item');
    if (!b) return;
    close();
    items[Number(b.dataset.i)].run();
  });
  el.addEventListener('keydown', (e) => {
    const at = buttons.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      // Back on its button first: Tab then goes on from there, not from the top of the page.
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      buttons[(at + step + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      buttons[e.key === 'Home' ? 0 : buttons.length - 1]?.focus();
    }
  });
  buttons[0]?.focus({ preventScroll: true });
}

/** Under its button, aligned to its right edge; above it when there is no room below; always on the screen. */
function place(el, anchor, { align, above }) {
  const a = anchor.getBoundingClientRect();
  const m = el.getBoundingClientRect();
  const gap = 4;
  const spaceAbove = a.top - gap - 8;
  const spaceBelow = window.innerHeight - a.bottom - gap - 8;
  const placeAbove = above || (m.height > spaceBelow && spaceAbove > spaceBelow);
  const maxHeight = Math.max(0, placeAbove ? spaceAbove : spaceBelow);
  el.style.maxHeight = `${maxHeight}px`;
  const top = placeAbove ? a.top - gap - Math.min(m.height, maxHeight) : a.bottom + gap;
  const left = Math.max(8, Math.min(align === 'left' ? a.left : a.right - m.width, window.innerWidth - m.width - 8));
  el.style.top = `${Math.max(8, top)}px`;
  el.style.left = `${left}px`;
}

/** Closes the menu that is open, if any. */
export function closeMenu() {
  open?.close(false);
}

/** Whether a menu is open: what it was opened for is not drawn anew under it meanwhile. */
export const menuOpen = (within) => Boolean(open && (!within || within.contains(open.anchor)));
