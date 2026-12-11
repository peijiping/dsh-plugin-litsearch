/** Scoped to the overview; container queries follow the panel, not the window. */
export const OVERVIEW_CSS = `
.ls-overview { container: ls-overview / inline-size; }
.ls-overview-intro { display:flex; align-items:center; justify-content:space-between; gap:16px; flex-wrap:wrap; }
.ls-overview-eyebrow { font-size:11px; font-weight:600; color:var(--ls-accent-ink); letter-spacing:.08em; }
.ls-overview-intro h3 { margin:4px 0 0; font-size:21px !important; line-height:1.4; font-weight:650; letter-spacing:-.02em; }
.ls-overview-scope { font-size:11px; color:var(--ls-ink-2); background:var(--ls-surface-2); padding:5px 10px; border:1px solid var(--ls-line); border-radius:8px; }
.ls-overview-kpis { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); border:1px solid var(--ls-line); border-radius:14px; overflow:hidden; background:var(--ls-surface-2); }
.ls-overview-kpis > div { padding:18px 20px; border-right:1px solid var(--ls-line); }
.ls-overview-kpis > div:last-child { border-right:0; }
.ls-overview-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:16px; align-items:stretch; }
.ls-overview-secondary { padding:0 4px 4px; }
.ls-overview-quality { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:16px; }
.ls-overview-with-base { grid-template-columns:repeat(4,minmax(0,1fr)); }
.ls-overview-quality .ls-overview-kpi { padding-left:16px; border-left:2px solid var(--ls-line); }
.ls-overview-quality .ls-overview-kpi b { font-size:20px; }
.ls-overview-progress { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; color:var(--ls-ink-2); font-size:12px; margin-bottom:16px; }
.ls-overview-progress strong { font-size:28px; color:var(--ls-success); font-variant-numeric:tabular-nums; line-height:1.2; }
.ls-overview button { transition:background .15s ease; border-radius:6px; }
.ls-overview button:hover { background-color:var(--ls-accent-soft) !important; }
.ls-overview button:focus-visible, .ls-overview [role=button]:focus-visible { outline:2px solid var(--ls-accent); outline-offset:3px; }
.ls-overview [role=button]:focus-visible { fill:var(--ls-accent-soft); }
@container ls-overview (min-width:1000px) {
  .ls-overview-section { padding:24px !important; }
}
@container ls-overview (max-width:680px) {
  .ls-overview-grid { grid-template-columns:minmax(0,1fr); gap:12px; }
  .ls-overview-kpis { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .ls-overview-kpis > div { padding:14px 16px; }
  .ls-overview-kpis > div:nth-child(2) { border-right:0; }
  .ls-overview-kpis > div:nth-child(-n+2) { border-bottom:1px solid var(--ls-line); }
  .ls-overview-section { padding:16px !important; }
  .ls-overview-with-base { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .ls-overview-quality .ls-overview-kpi { margin-left:0; }
  .ls-overview-intro h3 { font-size:19px !important; }
}
@media (prefers-reduced-motion:reduce) { .ls-overview button { transition:none; } }
`
