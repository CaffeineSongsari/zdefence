import type { ToolId } from '../game/types';

/**
 * Inline SVG icon set (no external assets, no network).
 * Every string is a static trusted constant — never interpolate user data here.
 */
export type IconName =
  | 'barricade'
  | 'pistol'
  | 'mg'
  | 'grenade'
  | 'base'
  | 'shield'
  | 'flare'
  | 'overdrive'
  | 'pause'
  | 'settings'
  | 'speed'
  | 'close'
  | 'lock'
  | 'scrap'
  | 'play'
  | 'restart'
  | 'arrow'
  | 'warning';

const OPEN =
  '<svg class="icon" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">';

const PATHS: Record<IconName, string> = {
  barricade:
    '<path d="M3 8.5h18v4H3z"/><path d="M3 12.5h18v4H3z" opacity=".55"/><path d="M6.5 5l1.8 3.5M10.5 5l1.8 3.5M14.5 5l1.8 3.5M18.5 5l1.8 3.5"/><path d="M5 16.5V20M19 16.5V20"/><path d="M3 20h18" opacity=".45"/>',
  pistol:
    '<path d="M5 20h9M8 20v-5"/><rect x="5" y="10" width="8.5" height="5" rx="1"/><path d="M13.5 12.5H21"/><path d="M9 10V6.8h3.2V10"/><circle cx="17.5" cy="9.2" r="1.2"/>',
  mg:
    '<path d="M4 20h8M8 20v-4.5"/><rect x="4" y="11" width="7" height="4.5" rx="1"/><path d="M11 12.4h9.5M11 14.4h8.5"/><path d="M6.5 11V7.5h4V11"/><path d="M5 11l1-2.4M10 11l-1-2.4"/>',
  grenade:
    '<circle cx="8.2" cy="16" r="3.3"/><path d="M8.2 12.7V10l2.2-2"/><path d="M13.2 7.2c2.1.6 3.6 2 4.2 4.1M13.8 3.8c3.4 1 6 3.6 6.9 7"/>',
  base:
    '<path d="M12 3l7 3v5c0 4.5-2.8 7.8-7 10-4.2-2.2-7-5.5-7-10V6l7-3z"/><path d="M9 12l2.1 2.1L15.2 10"/>',
  shield:
    '<path d="M12 3l7 3v5c0 4.5-2.8 7.8-7 10-4.2-2.2-7-5.5-7-10V6l7-3z"/>',
  flare:
    '<circle cx="12" cy="12" r="2.4"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"/>',
  overdrive:
    '<path d="M5 12.5l7-6 7 6"/><path d="M5 19l7-6 7 6"/>',
  pause:
    '<path d="M8.5 5v14M15.5 5v14" stroke-width="2.2"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8"/>',
  speed:
    '<path d="M4.5 6l6 6-6 6"/><path d="M12 6l6 6-6 6"/>',
  close:
    '<path d="M6 6l12 12M18 6L6 18"/>',
  lock:
    '<rect x="5" y="10.5" width="14" height="9.5" rx="1.5"/><path d="M8.2 10.5V7.5a3.8 3.8 0 017.6 0v3"/><path d="M12 14.4v2.2"/>',
  scrap:
    '<path d="M12 3l7.4 4.4v9.2L12 21l-7.4-4.4V7.4L12 3z"/><circle cx="12" cy="12" r="2.4"/>',
  play:
    '<path d="M8 5.2l10.5 6.8L8 18.8V5.2z"/>',
  restart:
    '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5V9h4.5"/>',
  arrow:
    '<path d="M5 12h14M13 6l6 6-6 6"/>',
  warning:
    '<path d="M12 4l9 16H3L12 4z"/><path d="M12 10v4.2M12 17.2v.4"/>',
};

/** Returns trusted SVG markup for the requested icon. */
export function icon(name: IconName, className?: string): string {
  const svg = `${OPEN}${PATHS[name]}</svg>`;
  if (!className) return svg;
  return svg.replace('class="icon"', `class="icon ${className}"`);
}

export function toolIconName(tool: ToolId): IconName {
  return tool;
}

export function toolIcon(tool: ToolId, className?: string): string {
  return icon(toolIconName(tool), className);
}
