/** Full-text, groups, notes and comparison reuse the result cards' visual language. */
export const WORKSPACE_TABS_CSS = `
.ls-root .ls-work-tab { display: flex; flex-direction: column; gap: 10px !important; padding-top: 4px !important; min-width: 0; }
.ls-work-tab, .ls-work-tab * { box-sizing: border-box; }
.ls-root .ls-work-card {
  padding: 12px !important; border: 1px solid var(--ls-line) !important;
  border-radius: 10px; background: var(--ls-surface); box-shadow: none; min-width: 0;
}
.ls-root .ls-work-card[data-selected='true'] { background: var(--ls-accent-soft); border-color: var(--ls-accent) !important; }
.ls-root .ls-work-toolbar {
  padding: 10px; border: 1px solid var(--ls-line); border-radius: 10px;
  background: var(--ls-surface-2); min-width: 0;
}
.ls-work-heading { font-size: 15px !important; font-weight: 600; color: var(--ls-ink-1) !important; }
.ls-root .ls-work-empty {
  padding: 20px 12px; border: 1px dashed var(--ls-line-strong); border-radius: 10px;
  background: var(--ls-surface-2); text-align: center; color: var(--ls-ink-2);
}
.ls-root .ls-ledger-summary { flex-wrap: wrap; gap: 8px !important; align-items: center !important; }
.ls-ledger-summary > span { flex: 1 1 260px; color: var(--ls-ink-2) !important; }
.ls-root .ls-ledger-summary > button { white-space: normal !important; text-align: left; line-height: 1.6; }
.ls-root .ls-ledger-statuses { gap: 8px !important; padding-top: 10px; margin-top: 10px; border-top: 1px solid var(--ls-line); }
.ls-root .ls-ledger-statuses > button { padding: 6px 6px !important; border-radius: 6px !important; min-height: 32px; font-size: 12px; line-height: 1.5; }
.ls-root .ls-ledger-head { margin: 0 !important; padding-bottom: 8px; border-bottom: 1px solid var(--ls-line); gap: 8px !important; }
.ls-root .ls-ledger-head button { min-height: 30px; }
.ls-root .ls-ledger-list { display: grid; gap: 8px; }
.ls-root .ls-ledger-card { gap: 8px !important; }
.ls-ledger-card > input { width: 16px; height: 16px; margin-top: 4px; }
.ls-ledger-card > div { gap: 8px !important; }
.ls-ledger-card > div > :is(a, span):first-child { font-size: 15px !important; line-height: 1.6 !important; }
.ls-ledger-card > div > span { color: var(--ls-ink-2); line-height: 1.6; }
.ls-root .ls-ledger-actions { gap: 6px !important; padding-top: 6px; margin-top: 2px !important; border-top: 1px solid var(--ls-line); }
.ls-root .ls-ledger-actions :is(button, a) {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  min-height: 30px; padding: 4px 8px !important; border-radius: 6px; text-decoration: none;
  color: var(--ls-ink-2); font-size: 12px; line-height: 1.6;
}
.ls-ledger-actions :is(button, a):hover:not(:disabled) { background: var(--ls-surface-2) !important; color: var(--ls-accent-ink); }
.ls-root .ls-ledger-bulk { gap: 8px !important; padding: 10px 10px !important; border-radius: 10px !important; }
.ls-root .ls-groups-head { align-items: center !important; flex-wrap: wrap; gap: 8px; }
.ls-groups-head .ls-page-title { font-size: 15px !important; margin-top: 6px !important; }
.ls-groups-tab > .ls-sub { color: var(--ls-ink-2); line-height: 1.7; }
.ls-root .ls-group-row { grid-template-columns: 28px minmax(0, 1fr) auto !important; align-items: start !important; gap: 8px !important; }
.ls-group-index { display: flex; align-items: center; justify-content: center; height: 28px; border-radius: 6px; background: var(--ls-surface-2); color: var(--ls-ink-2) !important; }
.ls-group-row .ls-inline-input { padding: 5px 8px !important; font-size: 15px; line-height: 1.6; border-radius: 6px; }
.ls-group-row .ls-inline-sub { margin-top: 6px; font-size: 13px !important; color: var(--ls-ink-2); }
.ls-root .ls-group-actions { gap: 6px !important; }
.ls-group-actions .ls-icon-btn { width: 30px !important; height: 30px !important; }
.ls-root .ls-work-save-status { padding: 6px 0; border-top: 1px solid var(--ls-line); gap: 8px !important; }
.ls-notes-card > h4 { margin: 0 0 10px !important; }
.ls-root .ls-notes-editor { min-height: 240px; padding: 10px !important; font-size: 14px !important; line-height: 1.7 !important; border-color: var(--ls-line-strong); background: var(--ls-surface-2); }
.ls-root .ls-notes-actions { justify-content: flex-end; padding-top: 10px; margin-top: 10px !important; border-top: 1px solid var(--ls-line); }
.ls-root .ls-compare-picker { gap: 8px !important; }
.ls-compare-picker label { gap: 8px !important; color: var(--ls-ink-2); }
.ls-root .ls-compare-picker select { width: 100%; min-height: 30px; padding: 4px 8px !important; border-radius: 8px !important; background: var(--ls-surface) !important; font-size: 13px !important; color: var(--ls-ink-1); }
.ls-root .ls-compare-summary { padding: 10px 10px; border: 1px solid var(--ls-accent-line); border-radius: 8px; background: var(--ls-accent-soft); color: var(--ls-accent-ink) !important; font-size: 13px; line-height: 1.8; }
.ls-root .ls-compare-section-head { flex-wrap: wrap; gap: 8px !important; padding-bottom: 8px; margin-bottom: 8px; border-bottom: 1px solid var(--ls-line); }
.ls-compare-section-head h4 { margin: 0 !important; }
.ls-root .ls-compare-list { gap: 8px; }
.ls-root .ls-compare-paper { gap: 8px !important; }
.ls-root .ls-compare-paper-title { font-size: 15px !important; font-weight: 600; line-height: 1.6 !important; }
.ls-compare-paper > a { align-self: flex-start; padding: 4px 8px; border-radius: 6px; background: var(--ls-surface-2); font-size: 12px; }
.ls-root .ls-compare-modes { gap: 8px !important; padding-bottom: 10px; border-bottom: 1px solid var(--ls-line); margin-bottom: 4px; }
.ls-compare-modes > .ls-btn { min-height: 30px; padding: 6px 8px; }
.ls-root .ls-submission-compare { font-size: 13px; line-height: 1.7; }
.ls-submission-baseline { gap: 8px !important; color: var(--ls-ink-2); }
.ls-submission-compare select { width: 100%; min-height: 30px; padding: 4px 8px !important; border-radius: 8px !important; background: var(--ls-surface); font-size: 13px !important; }
.ls-submission-compare .ls-submission-rounds { gap: 10px !important; padding: 10px !important; }
.ls-submission-compare .ls-submission-rounds li { padding: 8px !important; }
.ls-submission-compare .ls-submission-rounds label { gap: 8px !important; color: var(--ls-ink-2); }
.ls-root .ls-submission-run { align-self: flex-start; min-height: 30px; padding: 7px 10px; }
.ls-submission-strategy details { padding: 6px 8px; border: 1px solid var(--ls-line); border-radius: 8px; background: var(--ls-surface); }
.ls-submission-strategy summary { cursor: pointer; font-weight: 600; }
.ls-submission-strategy details[open] > summary { margin-bottom: 8px; }
.ls-submission-diff { gap: 8px !important; overflow-wrap: anywhere; }
.ls-submission-diff > :is(strong, button):first-child { font-size: 15px !important; font-weight: 600; line-height: 1.6 !important; color: var(--ls-ink-1); }
@container (max-width: 540px) {
  .ls-root .ls-group-row { grid-template-columns: 28px minmax(0, 1fr) !important; }
  .ls-group-actions { grid-column: 2; flex-wrap: wrap; padding-top: 6px; border-top: 1px solid var(--ls-line); }
  .ls-root .ls-work-card { padding: 10px !important; }
  .ls-root .ls-work-toolbar { padding: 10px; }
  .ls-root .ls-notes-editor { min-height: 220px; }
  .ls-root .ls-ledger-head > div { max-width: 100%; }
}
`
