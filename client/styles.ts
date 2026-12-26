/**
 * Component-local stylesheet.
 *
 * Every colour, radius, shadow, focus ring and font comes from DSH's shared
 * `--dsw-*` theme tokens (`ui-theme`'s `design-platform.css` declares them on
 * `body` for the light palette and on `body[data-ds-dark-theme]` for the dark
 * one), so this plugin never ships a palette of its own: light/dark, brand and
 * state colours follow the Host automatically. Each mapping keeps a fallback
 * for compositions that do not load the DSH theme stylesheet, and the
 * `--mlg-*` names stay the local indirection so the portaled modal (rendered
 * into `document.body`, outside `.mlg-root`) resolves the same variables.
 */
export const STYLES = `
/* Token map. --mlg-on-color is the label on a primary-filled control (it
   inverts with the primary fill); --mlg-on-accent is the label on a
   brand/state-filled control and stays light in both palettes. */
.mlg-root, .mlg-settings, .mlg-modal-mask {
  --mlg-tone-info: var(--dsw-alias-state-business-primary, #4176e6);
  --mlg-tone-success: var(--dsw-alias-state-success-primary, #22c55e);
  --mlg-tone-warn: var(--dsw-alias-state-warn-primary, #f59e0b);
  --mlg-tone-danger: var(--dsw-alias-state-error-primary, #ec1313);
  --mlg-bg: var(--dsw-alias-bg-layer-1, #ffffff);
  --mlg-bg-2: var(--dsw-alias-bg-layer-2, #ffffff);
  --mlg-bg-base: var(--dsw-alias-bg-base, #ffffff);
  --mlg-border: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  --mlg-border-soft: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.04));
  --mlg-border-strong: var(--dsw-alias-border-l4, rgba(0, 0, 0, 0.16));
  --mlg-text: var(--dsw-alias-label-primary, #0f1115);
  --mlg-text-2: var(--dsw-alias-label-secondary, #61656b);
  --mlg-text-3: var(--dsw-alias-label-tertiary, #81858c);
  --mlg-on-color: var(--dsw-alias-label-primary-foreground, #ffffff);
  --mlg-on-accent: var(--dsw-alias-label-on-color, #ffffff);
  --mlg-primary: var(--dsw-alias-button-primary-fill, #0f1115);
  --mlg-primary-hover: var(--dsw-alias-button-primary-hover, #2c2c2e);
  --mlg-accent: var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4176e6);
  --mlg-hover: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
  --mlg-hover-solid: var(--dsw-alias-interactive-bg-hover-solid, #f1f3f5);
  --mlg-hover-danger: var(--dsw-alias-interactive-bg-hover-danger, rgba(236, 19, 19, 0.05));
  --mlg-focus: var(--dsw-alias-state-business-primary, #5b8def);
  --mlg-link: var(--dsw-alias-link, #4176e6);
  --mlg-switch-thumb: var(--dsw-alias-switch-thumb, #ffffff);
  --mlg-input-bg: var(--dsw-specific-input-major, var(--mlg-bg-base));
  --mlg-shadow-float: var(--dsw-shadow-lv3, 0 12px 32px rgba(0, 0, 0, 0.18));
  --mlg-card-fill: var(--dsw-alias-settings-card-fill, var(--mlg-bg-2));
  --mlg-card-stroke: var(--dsw-alias-settings-card-stroke, var(--mlg-border-strong));
  --mlg-radius-sm: var(--dsw-radius-sm, 8px);
  --mlg-radius-md: var(--dsw-radius-md, 12px);
  --mlg-radius-lg: var(--dsw-radius-lg, 16px);
  --mlg-radius-xl: var(--dsw-radius-xl, 20px);
  color: var(--mlg-text);
  font-family: var(--dsw-font-family, system-ui, sans-serif);
  font-size: 13px;
  line-height: 1.45;
}
.mlg-root, .mlg-root *, .mlg-settings, .mlg-settings *, .mlg-modal-mask, .mlg-modal-mask * { box-sizing: border-box; }
.mlg-root button, .mlg-settings button, .mlg-modal-mask button,
.mlg-root input, .mlg-settings input, .mlg-modal-mask input,
.mlg-root select, .mlg-settings select, .mlg-modal-mask select,
.mlg-root textarea, .mlg-settings textarea, .mlg-modal-mask textarea { font: inherit; }

/* ---- overlay anchor: only the pill and the panel take pointer events ---- */
div.mlg-root {
  position: absolute;
  right: 16px;
  bottom: 16px;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  pointer-events: none;
}
div.mlg-root > * { pointer-events: auto; }

.mlg-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 14px 0 12px;
  border: 1px solid var(--mlg-border);
  border-radius: 999px;
  background: var(--mlg-bg);
  color: var(--mlg-text);
  box-shadow: var(--mlg-shadow-float);
  cursor: pointer;
  white-space: nowrap;
}
/* Solid hover fill: the layer-1 and layer-2 surfaces are the same colour in the
   light palette, so hovering through them would show nothing there. */
.mlg-pill:hover { background: var(--mlg-hover-solid); }
/* Focus rings read DSH's ring colour (so the pointer input modality can
   suppress them) and fall back to the local state colour without the theme. */
.mlg-pill:focus-visible, .mlg-btn:focus-visible, .mlg-switch:focus-visible,
.mlg-input:focus-visible, .mlg-select:focus-visible, .mlg-textarea:focus-visible,
.mlg-range:focus-visible, .mlg-collapse-toggle:focus-visible, .mlg-option:focus-within {
  outline: 2px solid var(--dsw-focus-ring-color, var(--mlg-focus));
  outline-offset: 1px;
}
/* Idle / offline has no state colour of its own: the DSH idle token is too
   close to the surface in both palettes (2.5:1 light, 2.1:1 dark), so the
   resting icon uses the secondary label colour, like the neutral Tag. */
.mlg-pill-icon { display: inline-flex; color: var(--mlg-text-2); }
.mlg-pill[data-tone="info"] .mlg-pill-icon { color: var(--mlg-tone-info); }
.mlg-pill[data-tone="success"] .mlg-pill-icon { color: var(--mlg-tone-success); }
.mlg-pill[data-tone="warn"] .mlg-pill-icon { color: var(--mlg-tone-warn); }
.mlg-pill[data-tone="danger"] .mlg-pill-icon { color: var(--mlg-tone-danger); }
.mlg-pill[data-live="true"] { border-color: var(--mlg-tone-success); }
.mlg-pill-label { font-weight: 600; }
.mlg-pill-flag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-left: 8px;
  border-left: 1px solid var(--mlg-border);
  color: var(--dsw-alias-state-warn-label, var(--mlg-tone-warn));
  font-size: 11px;
  font-weight: 600;
}
.mlg-badge {
  position: absolute;
  top: -6px;
  right: -4px;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--mlg-tone-danger);
  color: var(--mlg-on-accent);
  font-size: 11px;
  font-weight: 700;
  line-height: 18px;
  text-align: center;
}

.mlg-panel {
  display: flex;
  flex-direction: column;
  width: min(420px, calc(100vw - 32px));
  max-height: min(70vh, 640px);
  border: 1px solid var(--mlg-border);
  border-radius: var(--mlg-radius-lg);
  background: var(--dsw-alias-bg-overlay, var(--mlg-bg));
  box-shadow: var(--mlg-shadow-float);
  overflow: hidden;
}
.mlg-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--mlg-border-soft);
}
.mlg-panel-title { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; }
.mlg-panel-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 10px 12px 12px;
  overflow: auto;
}

.mlg-row { display: flex; align-items: center; gap: 8px; }
.mlg-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.mlg-wrap { flex-wrap: wrap; }
.mlg-grow { flex: 1 1 auto; min-width: 0; }
.mlg-truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mlg-small { font-size: 12px; }
.mlg-secondary { color: var(--mlg-text-2); }
.mlg-muted { color: var(--mlg-text-3); }
.mlg-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.mlg-error-text { color: var(--mlg-tone-danger); }
.mlg-warn-text { color: var(--dsw-alias-state-warn-label, var(--mlg-tone-warn)); }
.mlg-success-text { color: var(--mlg-tone-success); }
.mlg-section-title { font-size: 12px; font-weight: 600; color: var(--mlg-text-2); }
.mlg-empty { padding: 8px 0; color: var(--mlg-text-3); font-size: 12px; }

.mlg-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border: 1px solid var(--mlg-border);
  border-radius: 999px;
  color: var(--mlg-text-2);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
}
.mlg-tag[data-tone="info"] { border-color: var(--mlg-tone-info); color: var(--mlg-tone-info); }
.mlg-tag[data-tone="success"] { border-color: var(--mlg-tone-success); color: var(--mlg-tone-success); }
.mlg-tag[data-tone="warn"] { border-color: var(--mlg-tone-warn); color: var(--dsw-alias-state-warn-label, var(--mlg-tone-warn)); }
.mlg-tag[data-tone="danger"] { border-color: var(--mlg-tone-danger); color: var(--mlg-tone-danger); }

.mlg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--mlg-border);
  border-radius: var(--mlg-radius-sm);
  background: transparent;
  color: var(--mlg-text);
  cursor: pointer;
  white-space: nowrap;
}
.mlg-btn:hover:not(:disabled) { background: var(--mlg-hover); }
.mlg-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.mlg-btn-sm { height: 26px; padding: 0 8px; font-size: 12px; }
.mlg-btn-primary { border-color: transparent; background: var(--mlg-primary); color: var(--mlg-on-color); }
.mlg-btn-primary:hover:not(:disabled) { background: var(--mlg-primary-hover); }
.mlg-btn-accent { border-color: transparent; background: var(--mlg-accent); color: var(--mlg-on-accent); }
.mlg-btn-danger { border-color: var(--mlg-tone-danger); color: var(--mlg-tone-danger); }
.mlg-btn-danger:hover:not(:disabled) { background: var(--mlg-hover-danger); }
.mlg-btn-ghost { border-color: transparent; }

.mlg-controls { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
.mlg-controls .mlg-btn { padding: 0 6px; }

.mlg-status { display: flex; flex-direction: column; gap: 4px; }
.mlg-status-line { display: flex; align-items: baseline; gap: 6px; }
.mlg-status-key { flex: 0 0 auto; color: var(--mlg-text-2); font-size: 12px; }
.mlg-status-value { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
/* The audio error slot is always in the element tree (so sibling indices never
   shift and reminder/question drafts survive) but collapses when empty. */
.mlg-audio-slot:empty { display: none; }

.mlg-banner {
  padding: 8px 10px;
  border: 1px solid var(--mlg-border);
  border-radius: var(--mlg-radius-sm);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.mlg-banner[data-tone="info"] { border-color: var(--mlg-tone-info); background: color-mix(in srgb, var(--mlg-tone-info) 10%, transparent); }
.mlg-banner[data-tone="success"] { border-color: var(--mlg-tone-success); background: color-mix(in srgb, var(--mlg-tone-success) 10%, transparent); }
.mlg-banner[data-tone="warn"] { border-color: var(--mlg-tone-warn); background: color-mix(in srgb, var(--mlg-tone-warn) 12%, transparent); }
.mlg-banner[data-tone="danger"] { border-color: var(--mlg-tone-danger); background: color-mix(in srgb, var(--mlg-tone-danger) 10%, transparent); }

.mlg-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--mlg-border);
  border-radius: var(--mlg-radius-md);
  background: var(--mlg-bg);
}
.mlg-card-title { font-weight: 600; }
.mlg-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 4px 6px;
  border-radius: var(--mlg-radius-sm);
  cursor: pointer;
}
.mlg-option:hover { background: var(--mlg-hover); }
.mlg-option input { margin: 2px 0 0; flex: 0 0 auto; }
.mlg-option-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.mlg-option-desc { color: var(--mlg-text-3); font-size: 12px; }

.mlg-task {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  border: 1px solid var(--mlg-border-soft);
  border-radius: var(--mlg-radius-sm);
  background: var(--mlg-bg-2);
}
.mlg-task-objective { overflow-wrap: anywhere; }
.mlg-task-progress { color: var(--mlg-text-2); font-size: 12px; overflow-wrap: anywhere; }

.mlg-captions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 180px;
  overflow-y: auto;
  padding: 8px;
  border: 1px solid var(--mlg-border-soft);
  border-radius: var(--mlg-radius-sm);
  background: var(--mlg-bg-2);
}
.mlg-caption { display: flex; flex-direction: column; gap: 2px; }
.mlg-caption-meta { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.mlg-caption-role { font-size: 11px; font-weight: 600; color: var(--mlg-text-2); }
.mlg-caption[data-role="user"] .mlg-caption-role { color: var(--mlg-tone-info); }
.mlg-caption[data-role="assistant"] .mlg-caption-role { color: var(--mlg-tone-success); }
.mlg-caption-time { font-size: 11px; color: var(--mlg-text-3); }
.mlg-caption-text { overflow-wrap: anywhere; white-space: pre-wrap; }

.mlg-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--mlg-link);
  font-size: 12px;
  text-align: left;
  text-decoration: underline;
  cursor: pointer;
}
.mlg-link:hover { text-decoration: none; }

.mlg-pre {
  margin: 0;
  padding: 8px;
  max-height: 180px;
  overflow: auto;
  border: 1px solid var(--mlg-border-soft);
  border-radius: var(--mlg-radius-sm);
  background: var(--mlg-bg-base);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-all;
}
.mlg-details > summary { cursor: pointer; color: var(--mlg-text-2); font-size: 12px; }
.mlg-details[open] > summary { margin-bottom: 6px; }

.mlg-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.mlg-field-label { font-size: 12px; font-weight: 600; color: var(--mlg-text-2); }
.mlg-field-hint { font-size: 12px; color: var(--mlg-text-3); }
.mlg-field-error { font-size: 12px; color: var(--mlg-tone-danger); }
.mlg-input, .mlg-select, .mlg-textarea {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--mlg-border-strong);
  border-radius: var(--mlg-radius-sm);
  background: var(--mlg-input-bg);
  color: var(--mlg-text);
}
.mlg-input::placeholder, .mlg-textarea::placeholder { color: var(--mlg-text-3); opacity: 1; }
.mlg-textarea { min-height: 72px; resize: vertical; }
.mlg-input:disabled, .mlg-select:disabled, .mlg-textarea:disabled { opacity: 0.6; cursor: not-allowed; }
.mlg-count { font-size: 11px; color: var(--mlg-text-3); }
.mlg-count[data-over="true"] { color: var(--mlg-tone-danger); font-weight: 600; }
/* Live-call media parameters: slider + its value read-out. */
.mlg-range { flex: 1 1 auto; min-width: 0; margin: 0; accent-color: var(--dsw-alias-brand-primary, var(--mlg-primary)); cursor: pointer; }
.mlg-param-value {
  flex: 0 0 auto;
  min-width: 64px;
  color: var(--mlg-text);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.mlg-switch {
  position: relative;
  flex: 0 0 auto;
  width: 34px;
  height: 20px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, var(--mlg-border-strong));
  cursor: pointer;
}
.mlg-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary, var(--mlg-primary)); border-color: transparent; }
.mlg-switch:disabled { opacity: 0.5; cursor: not-allowed; }
.mlg-switch-thumb {
  position: absolute;
  top: 1px;
  left: 1px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--mlg-switch-thumb);
  transition: transform 120ms ease;
}
.mlg-switch[aria-checked="true"] .mlg-switch-thumb { background: var(--mlg-on-color); transform: translateX(14px); }

.mlg-settings { display: flex; flex-direction: column; gap: 16px; max-width: 780px; padding: 4px 0 24px; }
.mlg-settings-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--mlg-card-stroke);
  border-radius: var(--mlg-radius-xl);
  background: var(--mlg-card-fill);
}
.mlg-settings-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.mlg-settings-title { margin: 0; font-size: 14px; font-weight: 600; }
.mlg-settings-desc { margin: 2px 0 0; color: var(--mlg-text-2); font-size: 12px; }
.mlg-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.mlg-list { display: flex; flex-direction: column; gap: 6px; }
.mlg-collapse-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 3px 9px;
  border: 1px solid var(--mlg-border-soft);
  border-radius: 999px;
  background: transparent;
  color: var(--mlg-text-2);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
}
.mlg-collapse-toggle:hover { background: var(--mlg-hover); color: var(--mlg-text); }
.mlg-collapse-toggle[aria-expanded="true"] { border-color: var(--mlg-border); color: var(--mlg-text); }
.mlg-collapse-arrow { flex: 0 0 auto; font-size: 10px; line-height: 1; }
/* Long lists stay bounded once expanded: collapse first, scroll the remainder. */
.mlg-scroll {
  max-height: 320px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding-right: 2px;
}
.mlg-scroll-tasks { max-height: 240px; }
.mlg-list-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px;
  border: 1px solid var(--mlg-border-soft);
  border-radius: var(--mlg-radius-sm);
  background: var(--mlg-bg-base);
}
.mlg-list-row-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.mlg-list-row-actions { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.mlg-check-row { display: flex; align-items: flex-start; gap: 8px; padding: 6px 8px; border: 1px solid var(--mlg-border-soft); border-radius: var(--mlg-radius-sm); background: var(--mlg-bg-base); cursor: pointer; }
.mlg-check-row input { margin: 2px 0 0; flex: 0 0 auto; }
.mlg-token { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
.mlg-qr-wrap { display: flex; flex-direction: column; align-items: center; gap: 8px; }
/* The QR quiet zone must stay white in both palettes (the SVG paints its own
   #ffffff / #000000 modules), so this fill is deliberately not themed. */
.mlg-qr {
  display: inline-flex;
  padding: 6px;
  border: 1px solid var(--mlg-border-soft);
  border-radius: var(--mlg-radius-sm);
  background: #ffffff;
}
.mlg-qr svg { display: block; width: min(260px, 64vw); height: auto; image-rendering: pixelated; }
.mlg-address-list { display: flex; flex-direction: column; gap: 4px; }
.mlg-address-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.mlg-address-url { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; }

/* Voice direct tools (settings card): source groups, per-tool rows, hints. */
.mlg-direct-tools { display: flex; flex-direction: column; gap: 12px; }
.mlg-direct-master { gap: 8px; }
.mlg-direct-body { display: flex; flex-direction: column; gap: 12px; }
.mlg-direct-body[data-disabled="true"] { opacity: 0.55; }
.mlg-direct-summary { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.mlg-direct-unsupported { display: flex; flex-direction: column; gap: 8px; }
.mlg-direct-catalog { display: flex; flex-direction: column; gap: 10px; }
.mlg-direct-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--mlg-border-soft);
  border-radius: var(--mlg-radius-sm);
  background: var(--mlg-bg-base);
}
.mlg-direct-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.mlg-direct-group-title { font-size: 13px; font-weight: 600; color: var(--mlg-text); }
.mlg-direct-group-toggle { flex: 1 1 auto; justify-content: space-between; font-size: 13px; }
.mlg-direct-group-toggle-text { min-width: 0; overflow-wrap: anywhere; }
.mlg-direct-group-body { display: flex; flex-direction: column; gap: 6px; }
.mlg-direct-group-body[hidden] { display: none; }
.mlg-direct-group-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.mlg-direct-more { align-self: flex-start; }
.mlg-direct-row { align-items: flex-start; cursor: pointer; }
.mlg-direct-row[data-disabled="true"] { cursor: not-allowed; opacity: 0.75; }
.mlg-direct-row-main { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1 1 auto; }
.mlg-direct-row-name { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.mlg-direct-name { font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.mlg-direct-badges { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.mlg-direct-desc { font-size: 12px; color: var(--mlg-text-2); overflow-wrap: anywhere; }
.mlg-direct-reason { font-size: 12px; color: var(--mlg-text-3); overflow-wrap: anywhere; }

.mlg-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--dsw-alias-bg-mask-2, rgba(0, 0, 0, 0.12));
}
.mlg-modal {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(460px, 100%);
  padding: 16px;
  border: 1px solid var(--mlg-border);
  border-radius: var(--mlg-radius-lg);
  background: var(--mlg-bg);
  box-shadow: var(--mlg-shadow-float);
}
.mlg-modal-title { margin: 0; font-size: 14px; font-weight: 600; }
.mlg-modal-body { color: var(--mlg-text-2); overflow-wrap: anywhere; }
.mlg-modal-actions { display: flex; justify-content: flex-end; gap: 8px; }

.mlg-spin { animation: mlg-spin 900ms linear infinite; }
.mlg-pulse { animation: mlg-pulse 1.6s ease-in-out infinite; }
@keyframes mlg-spin { to { transform: rotate(360deg); } }
@keyframes mlg-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }

@media (max-width: 640px) {
  div.mlg-root { left: 8px; right: 8px; bottom: 8px; }
  .mlg-panel { width: 100%; max-height: 72vh; }
  .mlg-controls { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .mlg-grid-2 { grid-template-columns: minmax(0, 1fr); }
  .mlg-list-row { flex-direction: column; align-items: stretch; }
  .mlg-list-row-actions { justify-content: flex-end; }
}
@media (prefers-reduced-motion: reduce) {
  .mlg-spin, .mlg-pulse { animation: none; }
  .mlg-switch-thumb { transition: none; }
}
`;
