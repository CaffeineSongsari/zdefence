/** Tiny DOM helpers that only touch the DOM when a value actually changed. */

export function must<T extends Element = HTMLElement>(
  root: ParentNode,
  selector: string,
): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`UI element not found: ${selector}`);
  return el;
}

export function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

export function setClass(el: Element, name: string, on: boolean): void {
  if (el.classList.contains(name) !== on) el.classList.toggle(name, on);
}

export function setAttr(el: Element, name: string, value: string | null): void {
  if (value === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

export function setHidden(el: HTMLElement, hidden: boolean): void {
  if (el.hidden !== hidden) el.hidden = hidden;
}

export function setDisabled(el: HTMLButtonElement | HTMLInputElement, disabled: boolean): void {
  if (el.disabled !== disabled) el.disabled = disabled;
}

/** Sets a bar/indicator element's width from a 0..1 ratio (clamped). */
export function setWidthPct(el: HTMLElement, ratio: number): void {
  const safe = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const value = `${(safe * 100).toFixed(1)}%`;
  if (el.style.width !== value) el.style.width = value;
}

export function setAriaNow(el: Element, value: number): void {
  const rounded = Math.round(Number.isFinite(value) ? value : 0);
  setAttr(el, 'aria-valuenow', String(rounded));
}

/** Toggles a row of pip elements (`is-on` for the first `count`). */
export function setPips(pips: Iterable<Element>, count: number): void {
  let i = 0;
  for (const pip of pips) {
    setClass(pip, 'is-on', i < count);
    i += 1;
  }
}
