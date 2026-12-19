/**
 * Static decorative pod-feed frame layers (pointer-events:none, aria-hidden).
 * `feed-fx` sits beneath HUD panels for vignette/scanline/noise; `feed-frame`
 * draws the rounded edge frame + top/bottom letterbox bars above the canvas.
 */
export function createFeedFx(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'feed-fx';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML =
    '<div class="feed-fx__vignette"></div>' +
    '<div class="feed-fx__scan"></div>' +
    '<div class="feed-fx__noise"></div>';
  return el;
}

export function createFeedFrame(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'feed-frame';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML =
    '<div class="feed-frame__bar feed-frame__bar--top"></div>' +
    '<div class="feed-frame__bar feed-frame__bar--bottom"></div>' +
    '<div class="feed-frame__border"></div>' +
    '<span class="feed-frame__corner feed-frame__corner--tl"></span>' +
    '<span class="feed-frame__corner feed-frame__corner--tr"></span>' +
    '<span class="feed-frame__corner feed-frame__corner--bl"></span>' +
    '<span class="feed-frame__corner feed-frame__corner--br"></span>';
  return el;
}
