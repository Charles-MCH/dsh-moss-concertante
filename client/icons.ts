/**
 * Inline SVG icons (currentColor, no icon-sprite dependency).
 *
 * DSH's product icons live in a theme-owned sprite that a third-party bundle
 * may not be able to resolve, so this client ships its own small set.
 */
import { h, type ReactElement } from './react';

export type IconName =
  | 'mic'
  | 'micOff'
  | 'wave'
  | 'pause'
  | 'spinner'
  | 'offline'
  | 'error'
  | 'close'
  | 'check'
  | 'copy'
  | 'trash'
  | 'refresh'
  | 'plus'
  | 'shield'
  | 'key';

type Shape = readonly [tag: 'path' | 'rect' | 'circle', attrs: Record<string, string | number>];

const SHAPES: Readonly<Record<IconName, readonly Shape[]>> = {
  mic: [
    ['rect', { x: 6, y: 1.5, width: 4, height: 8, rx: 2 }],
    ['path', { d: 'M3.5 7.5a4.5 4.5 0 0 0 9 0' }],
    ['path', { d: 'M8 12v2.5' }],
  ],
  micOff: [
    ['rect', { x: 6, y: 1.5, width: 4, height: 8, rx: 2 }],
    ['path', { d: 'M3.5 7.5a4.5 4.5 0 0 0 9 0' }],
    ['path', { d: 'M8 12v2.5' }],
    ['path', { d: 'M2 2l12 12' }],
  ],
  wave: [
    ['path', { d: 'M3 6.5v3' }],
    ['path', { d: 'M6.3 4v8' }],
    ['path', { d: 'M9.7 5.5v5' }],
    ['path', { d: 'M13 6.5v3' }],
  ],
  pause: [
    ['path', { d: 'M5.5 3.5v9', strokeWidth: 2 }],
    ['path', { d: 'M10.5 3.5v9', strokeWidth: 2 }],
  ],
  spinner: [['path', { d: 'M8 2a6 6 0 1 0 6 6' }]],
  offline: [
    ['circle', { cx: 8, cy: 8, r: 5.5 }],
    ['path', { d: 'M4.2 11.8l7.6-7.6' }],
  ],
  error: [
    ['path', { d: 'M8 2.2l6 10.8H2z' }],
    ['path', { d: 'M8 6.5v3.2' }],
    ['path', { d: 'M8 11.3v.2' }],
  ],
  close: [
    ['path', { d: 'M3.5 3.5l9 9' }],
    ['path', { d: 'M12.5 3.5l-9 9' }],
  ],
  check: [['path', { d: 'M3 8.5l3.2 3.2L13 4.8' }]],
  copy: [
    ['rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 }],
    ['path', { d: 'M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5' }],
  ],
  trash: [
    ['path', { d: 'M2.5 4.5h11' }],
    ['path', { d: 'M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5' }],
    ['path', { d: 'M4 4.5l.7 8a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8' }],
  ],
  refresh: [
    ['path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9' }],
    ['path', { d: 'M13.5 2.5v3h-3' }],
  ],
  plus: [
    ['path', { d: 'M8 3v10' }],
    ['path', { d: 'M3 8h10' }],
  ],
  shield: [['path', { d: 'M8 1.8l5 1.9v3.6c0 3-2 5-5 5.9-3-.9-5-2.9-5-5.9V3.7z' }]],
  key: [
    ['circle', { cx: 5, cy: 8, r: 2.5 }],
    ['path', { d: 'M7.5 8H14' }],
    ['path', { d: 'M11.5 8v2.2' }],
    ['path', { d: 'M13.5 8v1.6' }],
  ],
};

export function icon(name: IconName, size = 16, className?: string): ReactElement {
  const shapes = SHAPES[name];
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
      ...(className === undefined ? {} : { className }),
    },
    ...shapes.map(([tag, attrs]) => h(tag, attrs)),
  );
}
