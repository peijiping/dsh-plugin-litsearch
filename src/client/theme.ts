import { WORKSPACE_TABS_CSS } from './WorkspaceTabs.styles'

/**
 * 右栏视觉令牌与运行期样式层。
 *
 * 宿主只加载 `client/client.js` 一个文件，没有 CSS 构建管线，所以样式只能以
 * 字符串形式随模块走、在 apply 期注入 <style>。这一层负责三件事：
 *
 * 1. `--ls-*` 令牌：浅色 / 深色（`[data-ds-dark-theme]`）两套，其他文件一律引用它；
 * 2. `.ls-*` 工具类：卡片、分段标签条、胶囊、按钮、输入、图标按钮等，只在 `.ls-root` 下生效；
 * 3. `installTheme()`：幂等注入并返回清理函数。
 *
 * 注意：本文件是 `as const` 字符串拼装，不要在这里写 JSX 或访问 window。
 */

/** 常用令牌的 TS 侧引用，避免各处手写 `var(--ls-*)` 拼错。 */
export const LS = {
  accent: 'var(--ls-accent)',
  accent2: 'var(--ls-accent-2)',
  accentInk: 'var(--ls-accent-ink)',
  accentSoft: 'var(--ls-accent-soft)',
  accentSoft2: 'var(--ls-accent-soft-2)',
  accentLine: 'var(--ls-accent-line)',
  accentLineStrong: 'var(--ls-accent-line-strong)',
  ink1: 'var(--ls-ink-1)',
  ink2: 'var(--ls-ink-2)',
  ink3: 'var(--ls-ink-3)',
  surface: 'var(--ls-surface)',
  surface2: 'var(--ls-surface-2)',
  line: 'var(--ls-line)',
  lineStrong: 'var(--ls-line-strong)',
  success: 'var(--ls-success)',
  warn: 'var(--ls-warn)',
  error: 'var(--ls-error)',
  info: 'var(--ls-info)',
  shadow2: 'var(--ls-shadow-2)',
} as const

/** 插件样式表的 `<style>` 节点标记，卸载时按它清理。 */
const STYLE_MARK = 'dsh-plugin-litsearch'

export const THEME_CSS = `
:root {
  --ls-canvas: #f5f6f9;
  --ls-surface: #ffffff;
  --ls-surface-2: #f8f9fc;
  --ls-ink-1: #202535;
  --ls-ink-2: #606a7d;
  --ls-ink-3: #606a7d;
  --ls-placeholder: #687286;
  --ls-line: #e2e5ee;
  --ls-line-strong: #c6ccdb;
  --ls-accent: #5058d6;
  --ls-accent-hover: #4149bd;
  --ls-accent-on: #ffffff;
  --ls-accent-2: #4149bd;
  --ls-accent-ink: #454dc4;
  --ls-accent-soft: #eff0ff;
  --ls-accent-soft-2: #e3e5ff;
  --ls-accent-line: #bfc3f5;
  --ls-accent-line-strong: #8a92e8;
  --ls-success: #187450;
  --ls-success-soft: #eaf6ef;
  --ls-warn: #935d13;
  --ls-warn-soft: #fff5df;
  --ls-error: #bb3b4a;
  --ls-error-soft: #fff0f2;
  --ls-info: #0e7c86;
  --ls-info-soft: #e2f4f5;
  --ls-shadow-1: 0 1px 2px rgba(16, 24, 40, 0.04);
  --ls-shadow-2: 0 1px 2px rgba(16, 24, 40, 0.04), 0 10px 24px -18px rgba(16, 24, 40, 0.22);
  --ls-line-inverse: rgba(255, 255, 255, 0.16);
  --ls-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", sans-serif);
  --ls-r-6: 6px;
  --ls-r-8: 8px;
  --ls-r-12: 10px;
  --ls-r-16: 14px;
  --ls-chart-1: #5058d6;
  --ls-chart-2: #0e7c86;
  --ls-chart-3: #8a63e8;
  --ls-chart-4: #d9862e;
  --ls-chart-5: #2f9e68;
  --ls-chart-6: #d2588a;
  --ls-chart-7: #8793a8;
}

[data-ds-dark-theme] {
  --ls-canvas: #11141b;
  --ls-surface: #191d27;
  --ls-surface-2: #202532;
  --ls-ink-1: #e9ecf5;
  --ls-ink-2: #a3adc3;
  --ls-ink-3: #a3adc3;
  --ls-placeholder: #a3adc3;
  --ls-line: #313849;
  --ls-line-strong: #515d74;
  --ls-accent: #858cff;
  --ls-accent-hover: #979dff;
  --ls-accent-on: #11152a;
  --ls-accent-2: #979dff;
  --ls-accent-ink: #b0b5ff;
  --ls-accent-soft: rgba(124, 124, 255, 0.16);
  --ls-accent-soft-2: rgba(124, 124, 255, 0.26);
  --ls-accent-line: rgba(124, 124, 255, 0.38);
  --ls-accent-line-strong: rgba(124, 124, 255, 0.62);
  --ls-success: #7bd6a6;
  --ls-success-soft: rgba(79, 209, 165, 0.14);
  --ls-warn: #ebc37c;
  --ls-warn-soft: rgba(240, 179, 87, 0.14);
  --ls-error: #ffa3ae;
  --ls-error-soft: rgba(242, 119, 122, 0.14);
  --ls-info: #4fb3b8;
  --ls-info-soft: rgba(79, 179, 184, 0.14);
  --ls-shadow-1: none;
  --ls-shadow-2: none;
  --ls-line-inverse: rgba(0, 0, 0, 0.3);
  --ls-chart-1: #8a8aff;
  --ls-chart-2: #4fb3b8;
  --ls-chart-3: #a98bf0;
  --ls-chart-4: #e3a45c;
  --ls-chart-5: #56c48c;
  --ls-chart-6: #e4809f;
  --ls-chart-7: #9aa6bd;
}

/* ---- 作用域与宿主兜底 -------------------------------------------------- */

.ls-root {
  font-family: var(--ls-font);
  font-size: 13px;
  line-height: 1.5;
  color: var(--ls-ink-1);
}

.ls-root button,
.ls-root [role='button'],
.ls-root a {
  font-family: inherit;
  text-decoration: none;
}

/* 宿主会给 button / tab 加下划线与深色描边，这里统一压掉。 */
.ls-root button {
  border: none;
  box-shadow: none;
}

.ls-root input,
.ls-root textarea,
.ls-root select {
  font-family: inherit;
}

/**
 * 自绘复选框：原生控件在深色主题下会渲染成白方块（accent-color 只管选中态），
 * 所以统一走 appearance:none，未选是描边空框，已选是靛蓝底 + 白色对勾。
 */
.ls-root input[type='checkbox'] {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
  margin: 0;
  border: 1px solid var(--ls-line-strong);
  border-radius: 4px;
  background: var(--ls-surface);
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.ls-root input[type='checkbox']:hover {
  border-color: var(--ls-accent-line);
}

.ls-root input[type='checkbox']:checked {
  border-color: var(--ls-accent);
  background: var(--ls-accent);
}

.ls-root input[type='checkbox']:checked::after {
  content: '';
  position: absolute;
  left: 4.5px;
  top: 3px;
  width: 4px;
  height: 7px;
  border: solid #ffffff;
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(45deg);
}

.ls-root input[type='checkbox']:focus-visible {
  outline: 2px solid var(--ls-accent-line);
  outline-offset: 1px;
}

.ls-root ::placeholder {
  color: var(--ls-placeholder);
  opacity: 1;
}

/* ---- 文字层级 ---------------------------------------------------------- */

.ls-eyebrow {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--ls-accent-ink);
}

.ls-page-title {
  font-size: 21px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -0.01em;
  color: var(--ls-ink-1);
}

.ls-section-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--ls-ink-1);
}

.ls-card-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--ls-ink-1);
}

.ls-body {
  font-size: 13px;
  line-height: 1.65;
  color: var(--ls-ink-2);
}

.ls-sub {
  font-size: 12px;
  line-height: 1.6;
  color: var(--ls-ink-3);
}

.ls-micro {
  font-size: 12px;
  line-height: 1.5;
  color: var(--ls-ink-3);
}

.ls-num {
  font-variant-numeric: tabular-nums;
}

/* ---- 标题层级：共享尺度，保留各组件的语义与结构 -------------------------- */
.ls-root :is(h1, h2, h3, h4, h5, h6) {
  font-weight: 600 !important;
  line-height: 1.5;
  color: var(--ls-ink-1);
  overflow-wrap: anywhere;
}
.ls-root h1 { font-size: 21px !important; }
.ls-root h2 { font-size: 17px !important; }
.ls-root :is(h3, h4) { font-size: 15px !important; }
.ls-root :is(h5, h6) { font-size: 14px !important; }
.ls-root summary {
  font-size: 13px;
  font-weight: 500;
  line-height: 1.6;
  cursor: pointer;
  color: var(--ls-ink-1);
}

/* ---- 卡片 -------------------------------------------------------------- */

.ls-card {
  background: var(--ls-surface);
  border: 1px solid var(--ls-line);
  border-radius: var(--ls-r-12);
  padding: 10px;
}

.ls-card-quiet {
  background: var(--ls-surface-2);
  border: 1px solid transparent;
  border-radius: var(--ls-r-12);
  padding: 10px;
}

.ls-card-hover {
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.ls-card-hover:hover {
  border-color: var(--ls-line-strong);
  box-shadow: var(--ls-shadow-1);
}

.ls-empty {
  border: 1px dashed var(--ls-line-strong);
  border-radius: var(--ls-r-12);
  padding: 12px 10px;
  text-align: center;
  font-size: 12px;
  line-height: 1.7;
  color: var(--ls-ink-3);
}

/* ---- 分段标签条 -------------------------------------------------------- */

.ls-seg {
  display: flex;
  flex-wrap: nowrap;
  gap: 3px;
  padding: 3px;
  border-radius: 10px;
  background: var(--ls-surface-2);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.ls-seg::-webkit-scrollbar {
  display: none;
}

.ls-seg-item {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  color: var(--ls-ink-2);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition: color 0.15s ease, background 0.15s ease, border-color 0.15s ease;
}

.ls-seg-item:hover {
  color: var(--ls-ink-1);
  border-color: var(--ls-line-strong);
}

.ls-seg-item[aria-current='page'] {
  background: var(--ls-accent-soft);
  border-color: var(--ls-accent-line);
  color: var(--ls-accent-ink);
}

.ls-seg-item:focus-visible {
  outline: 2px solid var(--ls-accent-line);
  outline-offset: 1px;
}

/* 激活项在 JSX 里带内联色，深色主题必须用 !important 才盖得住。 */
[data-ds-dark-theme] .ls-root .ls-seg-item[aria-current='page'] {
  background: var(--ls-accent-soft) !important;
  border-color: var(--ls-accent-line) !important;
  color: var(--ls-accent-ink) !important;
}

/* ---- 胶囊 / 徽章 ------------------------------------------------------- */

.ls-root .ls-pill-source {
  border-radius: 6px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  color: var(--ls-ink-2);
  font-size: 12px;
  line-height: 1.4;
  padding: 3px 9px;
}

.ls-root .ls-pill-source[aria-pressed='true'] {
  background: var(--ls-accent-soft) !important;
  border-color: var(--ls-accent-line) !important;
  color: var(--ls-accent-ink) !important;
  font-weight: 500;
}

.ls-count-pill {
  display: inline-flex;
  align-items: center;
  border-radius: 6px;
  padding: 1px 7px;
  font-size: 12px;
  line-height: 1.55;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  background: var(--ls-accent-soft);
  color: var(--ls-accent-ink);
}

.ls-count-pill[data-zero='true'] {
  background: var(--ls-surface-2);
  color: var(--ls-ink-3);
}

/* ---- 按钮 -------------------------------------------------------------- */

.ls-root .ls-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 30px;
  box-sizing: border-box;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.4;
  padding: 4px 8px;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.ls-root .ls-btn.ls-btn-primary {
  background: var(--ls-accent);
  border: 1px solid var(--ls-accent);
  color: var(--ls-accent-on);
  box-shadow: none;
}

.ls-root .ls-btn.ls-btn-primary:hover:not(:disabled) {
  background: var(--ls-accent-hover);
  border-color: var(--ls-accent-hover);
}

.ls-root .ls-btn.ls-btn-primary:disabled {
  filter: saturate(0.4);
  opacity: 0.55;
  cursor: default;
}

.ls-root .ls-btn.ls-btn-ghost {
  background: var(--ls-surface);
  border: 1px solid var(--ls-line);
  color: var(--ls-ink-2);
}

.ls-root .ls-btn.ls-btn-ghost:hover:not(:disabled) {
  border-color: var(--ls-line-strong);
  color: var(--ls-ink-1);
}

/** 头部与弹窗等紧凑区域用的按钮。 */
.ls-root .ls-btn.ls-btn-compact {
  min-height: 30px;
  padding: 4px 9px;
  font-size: 12px;
}

.ls-root .ls-btn.ls-btn-text {
  background: transparent;
  border: none;
  color: var(--ls-accent-ink);
  min-height: 30px;
  padding: 4px 0;
  font-size: 12px;
}

.ls-root .ls-btn.ls-btn-text:hover:not(:disabled) {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.ls-root .ls-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  min-height: 24px;
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: var(--ls-r-6);
  background: var(--ls-surface-2);
  color: var(--ls-ink-2);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.ls-root .ls-icon-btn:hover:not(:disabled) {
  background: var(--ls-accent-soft);
  color: var(--ls-accent-ink);
}

.ls-root .ls-icon-btn[data-active='true'] {
  background: var(--ls-accent-soft);
  color: var(--ls-accent-ink);
}

.ls-root .ls-icon-btn[data-quiet='true'] {
  background: transparent;
}

.ls-root .ls-icon-btn[data-quiet='true']:hover:not(:disabled) {
  background: var(--ls-surface-2);
  color: var(--ls-ink-1);
}

.ls-root .ls-icon-btn:disabled {
  opacity: 0.35;
  cursor: default;
  background: var(--ls-surface-2);
  color: var(--ls-ink-3);
}

.ls-root .ls-icon-btn:focus-visible {
  outline: 2px solid var(--ls-accent-line);
  outline-offset: 1px;
}

/* ---- 输入 -------------------------------------------------------------- */

.ls-source-details-panel span {
  white-space: normal !important;
  overflow-wrap: anywhere;
}

.ls-root .ls-result-supplement {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  margin: 0;
}

.ls-root .ls-result-supplement .ls-input {
  width: 220px;
  max-width: 100%;
  min-width: 0;
  border-color: var(--ls-line);
}

/* 任务顶部仅保留条件摘要和状态；检索证据通过宿主居中弹窗查看。 */
.ls-task-condition-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
  font-size: 12px;
  color: var(--ls-ink-2);
}
.ls-task-condition-line > span { overflow-wrap: anywhere; }
.ls-task-collection-mode {
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--ls-accent-soft);
  color: var(--ls-accent-ink);
  white-space: nowrap;
}
.ls-search-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--ls-line);
  border-radius: 8px;
  background: var(--ls-surface-2);
  min-width: 0;
}
.ls-search-status-copy {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  flex: 1 1 180px;
  min-width: 0;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.ls-search-status-copy strong { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; }
.ls-search-status-note { flex-basis: 100%; color: var(--ls-warn); font-size: 11.5px; overflow-wrap: anywhere; }
.ls-task-error { color: var(--ls-error); font-size: 12px; overflow-wrap: anywhere; }
.ls-root.ls-search-details-modal {
  width: min(760px, calc(100vw - 32px));
  max-width: calc(100vw - 32px);
  max-height: calc(100dvh - 32px);
  box-sizing: border-box;
  border: 1px solid var(--ls-line);
  border-radius: var(--ls-r-16);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font-family: var(--ls-font);
}
.ls-search-details-body {
  max-height: calc(100dvh - 210px);
  overflow-y: auto;
  min-width: 0;
}
.ls-search-detail-flow { display: grid; gap: 10px; font-size: 12px; min-width: 0; }
.ls-search-detail-flow h3 { margin: 0; font-size: 13px; font-weight: 500; }
.ls-search-detail-flow p { margin: 6px 0; overflow-wrap: anywhere; }
.ls-search-detail-flow details { border-top: 1px solid var(--ls-line); padding-top: 6px; min-width: 0; }
.ls-search-detail-flow summary { cursor: pointer; margin-bottom: 8px; font-weight: 500; }
.ls-search-counts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.ls-search-counts span { color: var(--ls-ink-2); }
.ls-search-counts strong { display: block; font-size: 23px; font-weight: 500; margin-top: 4px; }
.ls-search-source { display: grid; gap: 5px; padding: 8px 0; border-bottom: 1px solid var(--ls-line); overflow-wrap: anywhere; }
.ls-search-source strong { font-weight: 500; }
.ls-search-detail-actions, .ls-search-modal-footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ls-search-modal-footer { justify-content: flex-end; }
.ls-search-detail-meta { color: var(--ls-ink-2); font-size: 12px; }
.ls-search-report { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; margin: 0 0 10px; }
.ls-results-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-left: auto; min-width: 0; }
.ls-draft-tools { display: flex; justify-content: flex-end; padding: 8px 0; }
.ls-search-details-modal .ls-result-supplement { border-left: 0; padding: 0; }
.ls-search-details-modal .ls-result-supplement .ls-input { flex: 1 1 220px; width: auto; }

.ls-root .ls-input {
  width: 100%;
  box-sizing: border-box;
  font-size: 13px;
  line-height: 1.6;
  min-height: 30px;
  padding: 4px 8px;
  border-radius: var(--ls-r-8);
  border: 1px solid var(--ls-line-strong);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  transition: border-color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;
}

.ls-root .ls-input:focus {
  outline: none;
  background: var(--ls-surface);
  border-color: var(--ls-accent);
  box-shadow: 0 0 0 3px var(--ls-accent-soft);
}

.ls-root .ls-input:disabled {
  opacity: 0.5;
}

.ls-root .ls-inline-input {
  width: 100%;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.4;
  padding: 2px 0;
  border: none;
  border-bottom: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--ls-ink-1);
}

.ls-root .ls-inline-input:hover {
  border-bottom-color: var(--ls-line);
}

.ls-root .ls-inline-input:focus {
  outline: none;
  border-bottom-color: var(--ls-accent);
}

.ls-root .ls-inline-sub {
  font-size: 12px;
  font-weight: 400;
  color: var(--ls-ink-3);
}

.ls-root .ls-inline-sub:focus {
  color: var(--ls-ink-1);
}

/* ---- 状态与浮层 -------------------------------------------------------- */

.ls-root .ls-status-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  flex: 0 0 auto;
  background: var(--ls-success);
}

.ls-root .ls-status-dot[data-tone='saving'] {
  background: var(--ls-warn);
}

.ls-root .ls-status-dot[data-tone='error'] {
  background: var(--ls-error);
}

.ls-root .ls-menu {
  background: var(--ls-surface);
  border: 1px solid var(--ls-line);
  border-radius: 10px;
  box-shadow: var(--ls-shadow-2);
  color: var(--ls-ink-1);
}

.ls-root .ls-menu-item {
  color: var(--ls-ink-1);
}

.ls-root .ls-menu-item:hover {
  background: var(--ls-surface-2);
}

/* ---- 原型布局：标题与内容优先，工具栏与卡片操作降噪 ----------------------- */
.ls-root .ls-btn.ls-btn-quiet {
  background: transparent;
  border: 1px solid transparent;
  color: var(--ls-ink-2);
}
.ls-root .ls-btn.ls-btn-quiet:hover:not(:disabled) {
  background: var(--ls-surface-2);
  border-color: var(--ls-line);
  color: var(--ls-ink-1);
}
.ls-root .ls-task-switch { width: 30px; padding: 0; }
.ls-task-head { padding-bottom: 4px; }
.ls-task-actions { row-gap: 8px; }
.ls-task-actions .ls-btn { min-height: 30px; line-height: 1.4; white-space: nowrap; }
.ls-task-condition-line .ls-btn-text { min-height: 26px; }
.ls-root .ls-search-status { padding: 8px 10px; }
.ls-results-toolbar-row { min-height: 30px; }
.ls-root .ls-paper-card {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  column-gap: 8px;
  row-gap: 6px;
  min-width: 0;
  padding: 12px;
  border-radius: 10px;
  box-shadow: none;
}
.ls-root .ls-paper-card[data-selected='true'] {
  border-color: var(--ls-accent);
  background: var(--ls-accent-soft);
}
.ls-paper-card > * { grid-column: 2; min-width: 0; }
.ls-paper-heading { display: contents; }
.ls-paper-heading > input[type='checkbox'] {
  grid-column: 1;
  grid-row: 1;
  width: 16px;
  height: 16px;
  margin-top: 4px;
}
.ls-paper-heading > :is(a, span) { grid-column: 2; grid-row: 1; }
.ls-paper-heading > a:hover { color: var(--ls-accent-ink) !important; }
.ls-paper-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.ls-paper-abstract { margin-top: 2px; }
.ls-paper-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding-top: 8px;
  margin-top: 2px;
  border-top: 1px solid var(--ls-line);
}
.ls-paper-state, .ls-paper-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ls-paper-state select { max-width: 135px; }
.ls-paper-actions { margin-left: auto; gap: 4px; }
.ls-paper-actions button:hover:not(:disabled) { background: var(--ls-surface-2) !important; color: var(--ls-ink-1); }
.ls-paper-actions :is(button, a) { white-space: nowrap; }
.ls-paper-alternatives {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--ls-line);
}
.ls-root.ls-search-home { container-type: inline-size; }
.ls-root .ls-new-search-form { padding: 0; border: 0; background: transparent; }
.ls-search-home .ls-home-sources > :first-child { flex-basis: 100%; margin-bottom: 4px; }
.ls-root .ls-pill-source { min-height: 28px; padding: 3px 8px; border-radius: 6px; }
.ls-root .ls-input { min-height: 30px; padding: 4px 8px; }
.ls-query-editor { display: grid; gap: 8px; }
.ls-research-modes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.ls-root .ls-query-text { min-height: 36px; font-size: 14px; }
.ls-home-history { padding-top: 8px; border-top: 1px solid var(--ls-line); }
.ls-root .ls-history-row { border: 0; border-bottom: 1px solid var(--ls-line); border-radius: 0; padding: 10px 0; }
.ls-root input[type='file']::file-selector-button {
  min-height: 30px;
  padding: 6px 8px;
  margin-right: 6px;
  border: 1px solid var(--ls-line-strong);
  border-radius: 8px;
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font: inherit;
  cursor: pointer;
}
@container (max-width: 500px) {
  .ls-root .ls-paper-card { padding: 10px; column-gap: 6px; }
  .ls-research-modes { grid-template-columns: minmax(0, 1fr); }
  .ls-paper-footer { grid-column: 1 / -1; }
  .ls-paper-actions { margin-left: 0; }
  .ls-paper-state select { max-width: 125px; }
}

/* Forms inside condition, download, sync and settings panels share the same surface.
 * Do not target checkbox/radio/switch controls or change field widths. */
.ls-root :is(select, textarea, input[type='text'], input[type='number'], input[type='password'], input[type='url']):not(.ls-input):not(.ls-inline-input) {
  box-sizing: border-box;
  min-height: 30px;
  border: 1px solid var(--ls-line-strong);
  border-radius: var(--ls-r-8);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font-size: 13px;
  line-height: 1.6;
  padding: 5px 8px;
}
.ls-root :is(button, a, [role='tab'], summary, input, textarea, select):focus-visible {
  outline: 2px solid var(--ls-accent) !important;
  outline-offset: 2px;
}
.ls-root :is(button, [role='tab']) { touch-action: manipulation; }
.ls-root button:disabled { opacity: 0.5; cursor: default; }
.ls-root .ls-btn:active:not(:disabled) { filter: brightness(0.94); }
/* Keep native Switch behavior and ARIA state; align only its track and thumb. */
.ls-root button[role='switch'] {
  position: relative;
  flex: 0 0 auto;
  width: 36px;
  height: 22px;
  min-height: 22px;
  padding: 0;
  border: 1px solid var(--ls-line-strong);
  border-radius: 999px;
  background: var(--ls-surface-2);
}
.ls-root button[role='switch'] > span {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--ls-ink-2);
  transform: translateX(0);
  transition: transform 0.15s ease;
}
.ls-root button[role='switch'][aria-checked='true'] {
  background: var(--ls-accent);
  border-color: var(--ls-accent);
}
.ls-root button[role='switch'][aria-checked='true'] > span {
  background: var(--ls-accent-on);
  transform: translateX(14px);
}

.ls-root .ls-btn.ls-btn-ghost { border-color: var(--ls-line-strong); }
.ls-root .ls-btn.ls-btn-ghost:hover:not(:disabled) { background: var(--ls-surface-2); }
.ls-root :is([role='menu'], .ls-menu) { font-size: 13px; }
.ls-root.ls-modal {
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  border: 1px solid var(--ls-line);
  border-radius: var(--ls-r-16);
  box-shadow: var(--ls-shadow-2);
}
.ls-root.ls-task-panel { container-type: inline-size; }
.ls-root .ls-task-tabs {
  gap: 12px;
  padding: 0;
  border-radius: 0;
  border-bottom: 1px solid var(--ls-line);
  background: transparent;
}
.ls-root .ls-task-tabs .ls-seg-item {
  position: relative;
  min-height: 30px;
  padding: 4px 0 6px;
  border: none;
  border-radius: 0;
  background: transparent;
  font-size: 13px;
  color: var(--ls-ink-2);
}
.ls-root .ls-task-tabs .ls-seg-item[aria-current='page'] {
  background: transparent !important;
  border: none !important;
  color: var(--ls-accent-ink) !important;
  font-weight: 600;
}
.ls-task-tabs .ls-seg-item[aria-current='page']::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  border-radius: 2px;
  background: var(--ls-accent);
}
@container (max-width: 500px) {
  .ls-task-panel .ls-page-title { font-size: 19px; }
  .ls-task-panel .ls-task-tabs { gap: 10px; }
}
@media (max-width: 500px) {
  .ls-research-modes { grid-template-columns: minmax(0, 1fr); }
}
@media (pointer: coarse) {
  .ls-root :is(.ls-btn, .ls-icon-btn, .ls-pill-source, .ls-seg-item) { min-height: 36px; }
  .ls-root .ls-icon-btn { min-width: 36px; }
}
@media (prefers-reduced-motion: reduce) {
  .ls-root * {
    transition: none !important;
  }
}
.ls-root.ls-modal, .ls-modal *, .ls-modal *::before, .ls-modal *::after { box-sizing: border-box; }
/* Dialog surfaces share the approved workspace's spacing and typography. */
.ls-root.ls-modal {
  padding: 0;
  gap: 0;
  max-width: calc(100vw - 32px);
  max-height: calc(100dvh - 32px);
  font-size: 13px;
  line-height: 1.65;
  overflow: hidden;
}
/* Modal 的 CSS Module 类名为 xxx_body / xxx_footer（末尾无下划线），不能写成 '_body_'。 */
.ls-modal > [class*='_content'] { width: 100%; padding: 0; min-height: 0; overflow-y: auto; }
.ls-modal [class*='_header'] { padding: 16px 16px 10px; gap: 10px; margin: 0; }
.ls-modal [class*='_body'] { padding: 0 16px 16px; min-width: 0; margin-top: 4px; }
.ls-modal [class*='_body']:first-child { padding-top: 16px; }
.ls-modal [class*='_description'] { font-size: 13px; color: var(--ls-ink-2); line-height: 1.75; margin: 0 0 12px; padding: 0 16px; }
.ls-modal > [class*='_footer'] {
  padding: 12px 16px; border-top: 1px solid var(--ls-line);
  background: var(--ls-surface-2); flex-shrink: 0;
}
.ls-modal > [class*='_footer'] .ls-btn { min-height: 30px; padding: 4px 8px; font-size: 13px; }
.ls-dialog-disclosure { padding: 8px; border: 1px solid var(--ls-line); border-radius: 8px; background: var(--ls-surface-2); }
.ls-dialog-disclosure summary { cursor: pointer; font-weight: 600; overflow-wrap: anywhere; }
.ls-dialog-disclosure[open] > summary { margin-bottom: 6px; }
.ls-dialog-footer { flex-wrap: wrap; gap: 8px !important; }
.ls-dialog-footer > span:first-child { margin-right: auto; }
.ls-root .ls-dialog-action {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 30px; padding: 4px 6px !important; border: 1px solid var(--ls-line-strong) !important;
  border-radius: 6px; background: var(--ls-surface) !important;
  color: var(--ls-ink-2) !important; font: inherit; font-size: 12px !important;
  cursor: pointer; text-decoration: none;
}
.ls-root .ls-dialog-action:hover:not(:disabled) { color: var(--ls-accent-ink) !important; border-color: var(--ls-accent-line-strong) !important; background: var(--ls-accent-soft) !important; }
.ls-root .ls-dialog-danger { color: var(--ls-error) !important; }
.ls-root .ls-dialog-action:disabled { opacity: .5; cursor: not-allowed; }
.ls-root.ls-task-list-modal { width: min(660px, calc(100vw - 32px)); }
.ls-task-list { display: grid; gap: 8px; }
.ls-task-list .ls-task-list-card {
  padding: 10px !important; gap: 6px !important; border: 1px solid var(--ls-line) !important;
  border-radius: 10px; background: var(--ls-surface);
}
.ls-task-list-card[data-current='true'] { border-color: var(--ls-accent-line-strong) !important; background: var(--ls-accent-soft); }
.ls-task-list-card .ls-task-list-title { font-size: 14px !important; line-height: 1.6; flex-wrap: wrap; white-space: normal !important; overflow-wrap: anywhere; }
.ls-task-current { background: var(--ls-surface); padding: 2px 7px !important; border-radius: 5px !important; font-weight: 500; }
.ls-task-list-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin: 0 !important; font-variant-numeric: tabular-nums; }
.ls-task-list-meta > span + span { padding-left: 8px; border-left: 1px solid var(--ls-line-strong); }
.ls-task-list-actions { margin: 0 !important; flex-wrap: wrap; gap: 8px !important; }
.ls-condition-body { gap: 12px !important; padding-right: 4px; }
.ls-condition-queries { gap: 8px !important; }
.ls-root .ls-query-editor { background: var(--ls-surface-2); padding: 10px !important; }
.ls-query-editor .ls-query-head {
  display: grid !important; grid-template-columns: 28px 28px auto minmax(100px, 1fr); gap: 8px !important;
}
.ls-query-number { display: flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 6px; background: var(--ls-accent-soft); color: var(--ls-accent-ink); font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
.ls-query-editor .ls-query-enable { width: 28px; height: 28px; border: 1px solid var(--ls-line-strong) !important; border-radius: 6px; background: var(--ls-surface) !important; }
.ls-query-editor .ls-query-name { background: var(--ls-surface); font-size: 13px !important; min-height: 30px; }
.ls-query-override { grid-column: 1 / 4; grid-row: 2; justify-self: start; }
.ls-query-editor .ls-query-remove { grid-column: 4; grid-row: 2; justify-self: end; }
.ls-root .ls-query-text { background: var(--ls-surface); font-size: 13px; line-height: 1.65; min-height: 36px; }
.ls-root .ls-query-add { align-self: stretch; border-style: dashed !important; min-height: 30px; color: var(--ls-accent-ink) !important; }
.ls-condition-sources { padding: 10px; border: 1px solid var(--ls-line); border-radius: 10px; gap: 8px !important; }
.ls-condition-sources > span:first-child { width: 100%; font-size: 13px !important; margin-bottom: 4px; }
.ls-condition-fields { padding: 10px; border-radius: 10px; background: var(--ls-surface-2); gap: 8px 10px !important; }
.ls-condition-fields > label { flex: 1 1 140px; flex-direction: column; align-items: stretch !important; gap: 6px !important; }
.ls-condition-fields > label:has(input[type='checkbox']) { flex-direction: row; align-items: center !important; }
.ls-condition-fields label > span { font-size: 12px !important; font-weight: 500 !important; color: var(--ls-ink-2); }
.ls-condition-fields input:not([type='checkbox']), .ls-condition-fields select { width: 100% !important; box-sizing: border-box; }
.ls-search-detail-flow { gap: 8px; font-size: 13px; }
.ls-coverage-state { justify-self: start; padding: 5px 6px; border: 1px solid var(--ls-line); background: var(--ls-surface-2); border-radius: 6px; font-size: 12px; font-weight: 600; }
.ls-search-counts { gap: 6px; }
.ls-search-counts > div { padding: 10px; border: 1px solid var(--ls-line); border-radius: 10px; background: var(--ls-surface-2); }
.ls-search-counts span { font-size: 12px; }
.ls-search-counts strong { font-size: 26px; line-height: 1.3; font-variant-numeric: tabular-nums; margin-top: 8px; }
.ls-search-detail-flow details { padding: 0 10px; border: 1px solid var(--ls-line); border-radius: 8px; background: var(--ls-surface); }
.ls-search-detail-flow summary { padding: 8px 0; margin: 0; font-size: 13px; font-weight: 600; }
.ls-search-detail-flow details[open] { padding-bottom: 8px; }
.ls-search-detail-flow details[open] > summary { border-bottom: 1px solid var(--ls-line); margin-bottom: 8px; }
.ls-search-source { background: var(--ls-surface-2); border: 1px solid var(--ls-line); border-radius: 6px; padding: 8px; margin-top: 8px; font-size: 12px; }
.ls-search-detail-meta { padding: 10px; border: 1px solid var(--ls-line); border-radius: 8px; background: var(--ls-surface-2); line-height: 1.8; }
.ls-search-detail-meta > div { padding: 3px 0; }
.ls-search-report { background: var(--ls-surface-2); padding: 8px; border-radius: 6px; max-height: 320px; overflow: auto; }
@media (max-width: 520px) {
  .ls-round-columns { grid-template-columns: minmax(0, 1fr) !important; }
  .ls-modal [class*='_header'] { padding: 12px 12px 10px; }
  .ls-modal [class*='_description'] { padding: 0 12px; }
  .ls-modal [class*='_body'] { padding: 0 12px 12px; }
  .ls-modal > [class*='_footer'] { padding: 8px 12px; }
  .ls-search-counts { gap: 6px; }
  .ls-search-counts > div { padding: 6px; }
  .ls-search-counts strong { font-size: 23px; }
  .ls-query-editor .ls-query-head { grid-template-columns: 28px 28px auto minmax(0, 1fr); }
  .ls-query-name-label { grid-column: 3; }
  .ls-query-editor .ls-query-name { grid-column: 1 / -1; grid-row: 2; }
  .ls-query-override { grid-column: 1 / 4; grid-row: 3; }
  .ls-query-editor .ls-query-remove { grid-column: 4; grid-row: 3; }
}

${WORKSPACE_TABS_CSS}

/* ---- 新建 / 编辑检索方案页 ------------------------------------------------ */

.ls-plan-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: 2px;
}
.ls-plan-head { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.ls-plan-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ls-plan-title { font-size: 18px; font-weight: 650; line-height: 1.35; letter-spacing: -0.01em; color: var(--ls-ink-1); }
.ls-plan-sub { font-size: 12px; line-height: 1.5; color: var(--ls-ink-2); }
.ls-plan-head-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-left: auto; }

/* 按钮：显式描边与底色，避免宿主压平 button 样式后看不出可点击 */
.ls-root .ls-plan-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--ls-line-strong);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font: inherit;
  font-size: 13px;
  font-weight: 550;
  line-height: 1.35;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: var(--ls-shadow-1);
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease,
    box-shadow 0.15s ease, transform 0.08s ease;
}
.ls-root .ls-plan-btn:hover:not(:disabled) {
  border-color: var(--ls-accent-line-strong);
  background: var(--ls-surface-2);
  color: var(--ls-ink-1);
}
.ls-root .ls-plan-btn:active:not(:disabled) { transform: translateY(1px); }
.ls-root .ls-plan-btn:disabled { opacity: 0.5; cursor: not-allowed; box-shadow: none; }
.ls-root .ls-plan-btn--sm { min-height: 28px; padding: 3px 9px; font-size: 12px; }
.ls-root .ls-plan-btn--primary {
  border-color: var(--ls-accent);
  background: var(--ls-accent);
  color: var(--ls-accent-on);
  font-weight: 600;
}
.ls-root .ls-plan-btn--primary:hover:not(:disabled) {
  border-color: var(--ls-accent-hover);
  background: var(--ls-accent-hover);
  color: var(--ls-accent-on);
}
.ls-root .ls-plan-btn--outline {
  border-color: var(--ls-accent-line-strong);
  background: var(--ls-surface);
  color: var(--ls-accent-ink);
  font-weight: 600;
}
.ls-root .ls-plan-btn--outline:hover:not(:disabled) {
  border-color: var(--ls-accent);
  background: var(--ls-accent-soft);
  color: var(--ls-accent-ink);
}
.ls-root .ls-plan-btn--ghost {
  border-color: var(--ls-line);
  background: transparent;
  color: var(--ls-ink-2);
  box-shadow: none;
}
.ls-root .ls-plan-btn--ghost:hover:not(:disabled) {
  border-color: var(--ls-line-strong);
  background: var(--ls-surface-2);
  color: var(--ls-ink-1);
}
.ls-root .ls-plan-btn--danger {
  border-color: var(--ls-line);
  background: transparent;
  color: var(--ls-error);
  box-shadow: none;
}
.ls-root .ls-plan-btn--danger:hover:not(:disabled) {
  border-color: var(--ls-error);
  background: var(--ls-error-soft);
  color: var(--ls-error);
}

/* 手工模式提示条 */
.ls-plan-modebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--ls-accent-line);
  background: linear-gradient(180deg, var(--ls-accent-soft), var(--ls-surface) 180%);
}
.ls-plan-modebar-info { display: inline-flex; align-items: center; gap: 7px; min-width: 0; }
.ls-plan-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ls-accent); flex: 0 0 auto; }
.ls-plan-modebar-label { font-size: 12px; font-weight: 600; color: var(--ls-accent-ink); }
.ls-plan-modebar-note { font-size: 12px; color: var(--ls-ink-2); }

/* 步骤条 */
.ls-plan-stepper {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--ls-line);
  border-radius: 10px;
  background: var(--ls-surface-2);
}
.ls-root .ls-plan-step {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 4px 8px 4px 5px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ls-ink-2);
  font: inherit;
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.ls-root .ls-plan-step:hover { background: var(--ls-surface); color: var(--ls-ink-1); }
.ls-root .ls-plan-step[aria-current='step'] {
  border-color: var(--ls-accent-line);
  background: var(--ls-surface);
  color: var(--ls-accent-ink);
  font-weight: 600;
  box-shadow: var(--ls-shadow-1);
}
.ls-plan-step-no {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  flex: 0 0 auto;
  border-radius: 50%;
  border: 1px solid var(--ls-line-strong);
  background: var(--ls-surface);
  color: var(--ls-ink-2);
  font-size: 10.5px;
  font-weight: 650;
}
.ls-plan-step[aria-current='step'] .ls-plan-step-no {
  border-color: var(--ls-accent);
  background: var(--ls-accent);
  color: var(--ls-accent-on);
}
.ls-plan-step[data-done='true'] .ls-plan-step-no {
  border-color: var(--ls-accent-line-strong);
  background: var(--ls-accent-soft);
  color: var(--ls-accent-ink);
}

/* 卡片与文字层级 */
.ls-plan-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 12px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  box-shadow: var(--ls-shadow-1);
}
.ls-plan-section-title {
  margin: 6px 0 0;
  font-size: 12px;
  font-weight: 650;
  letter-spacing: 0.02em;
  color: var(--ls-ink-1);
}
.ls-plan-card > .ls-plan-section-title:first-child { margin-top: 0; }
.ls-plan-section { display: flex; flex-direction: column; gap: 6px; }
.ls-plan-spacer { flex: 1 1 auto; }
.ls-plan-row > .ls-plan-input { flex: 1 1 140px; width: auto; min-width: 0; }
.ls-plan-hint { margin: 0; font-size: 12px; line-height: 1.55; color: var(--ls-ink-2); }
.ls-plan-hint--warn { color: var(--ls-warn); }
.ls-plan-faint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--ls-ink-3); padding: 2px 0; }
.ls-plan-error {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--ls-error);
  background: var(--ls-error-soft);
  color: var(--ls-error);
  font-size: 12px;
  line-height: 1.5;
}
.ls-plan-warn { margin: 0; font-size: 12px; line-height: 1.5; color: var(--ls-warn); }

/* 入口 */
.ls-plan-entry {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--ls-accent-line);
  background: linear-gradient(180deg, var(--ls-accent-soft), var(--ls-surface) 60%);
  box-shadow: var(--ls-shadow-1);
}
.ls-plan-entry-title { font-size: 15px; font-weight: 650; color: var(--ls-ink-1); }
.ls-plan-textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  min-height: 92px !important;
  padding: 9px 11px !important;
  border-radius: 9px !important;
  border: 1px solid var(--ls-line-strong);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font: inherit;
  font-size: 13px;
  line-height: 1.6;
}
.ls-plan-textarea--sm { min-height: 64px !important; }
.ls-plan-textarea:focus { border-color: var(--ls-accent-line-strong); }
.ls-plan-entry-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 2px; }
.ls-plan-entry-note { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ls-ink-2); }

/* 入口下方的历史任务列表 */
.ls-plan-history {
  display: flex;
  flex-direction: column;
  flex: 1 1 0;
  min-height: 140px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  box-shadow: var(--ls-shadow-1);
}
.ls-plan-history .ls-task-list-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1 1 0;
  min-height: 0;
}
.ls-plan-history-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ls-plan-history-head .ls-plan-section-title { margin: 0; font-size: 13px; }
.ls-plan-history-count { font-size: 12px; color: var(--ls-ink-3); font-variant-numeric: tabular-nums; }
.ls-plan-history-scroll { flex: 1 1 0; min-height: 0; overflow-y: auto; overflow-x: hidden; padding-right: 2px; }
.ls-task-list-footer { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--ls-line); }

/* 输入与行内操作 */
.ls-plan-input {
  width: 100%;
  box-sizing: border-box;
  min-height: 34px !important;
  padding: 6px 10px !important;
  border-radius: 8px !important;
  border: 1px solid var(--ls-line-strong);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
}
.ls-plan-input:focus { border-color: var(--ls-accent-line-strong); }
.ls-plan-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.ls-plan-row--grow > * { flex: 1 1 160px; min-width: 0; }
.ls-plan-row-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }

/* 步骤 1：需求拆解 */
.ls-plan-request {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface-2);
}
.ls-plan-request-text { flex: 1; min-width: 0; font-size: 13px; line-height: 1.6; color: var(--ls-ink-1); white-space: pre-wrap; overflow-wrap: anywhere; }
.ls-plan-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
}
.ls-plan-item + .ls-plan-item { margin-top: 6px; }
.ls-plan-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.ls-plan-item-value { font-size: 13px; line-height: 1.55; color: var(--ls-ink-1); overflow-wrap: anywhere; }
.ls-plan-item-actions { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.ls-plan-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface-2);
  color: var(--ls-ink-2);
  font-size: 10.5px;
  line-height: 1.5;
  white-space: nowrap;
}
.ls-plan-badge--accent { border-color: var(--ls-accent-line); background: var(--ls-accent-soft); color: var(--ls-accent-ink); }
.ls-plan-badge--warn { border-color: var(--ls-warn); background: var(--ls-warn-soft); color: var(--ls-warn); }
.ls-plan-badge--ok { border-color: var(--ls-line); background: var(--ls-surface-2); color: var(--ls-ink-2); }
.ls-plan-origin { font-size: 10.5px; color: var(--ls-accent-ink); }
.ls-plan-add {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 30px;
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px dashed var(--ls-line-strong);
  background: transparent;
  color: var(--ls-accent-ink);
  font: inherit;
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.ls-root .ls-plan-add:hover { border-color: var(--ls-accent-line-strong); background: var(--ls-accent-soft); }
.ls-plan-removed { display: flex; align-items: center; gap: 6px; padding: 4px 0; }
.ls-plan-removed-text { flex: 1; min-width: 0; font-size: 12px; color: var(--ls-ink-2); text-decoration: line-through; overflow-wrap: anywhere; }
.ls-plan-question {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface-2);
}
.ls-plan-question + .ls-plan-question { margin-top: 6px; }

/* 选项芯片（词条 / 策略 / 来源范围） */
.ls-plan-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ls-root .ls-plan-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--ls-line-strong);
  background: var(--ls-surface);
  color: var(--ls-ink-2);
  font: inherit;
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
}
.ls-root .ls-plan-chip:hover { border-color: var(--ls-accent-line-strong); color: var(--ls-ink-1); }
.ls-root .ls-plan-chip[aria-pressed='true'] {
  border-color: var(--ls-accent-line-strong);
  background: var(--ls-accent-soft);
  color: var(--ls-accent-ink);
  font-weight: 600;
}
.ls-plan-term { display: inline-flex; align-items: center; gap: 2px; }
.ls-root .ls-plan-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border-radius: 50%;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ls-ink-3);
  font: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.ls-root .ls-plan-x:hover { border-color: var(--ls-line-strong); background: var(--ls-surface-2); color: var(--ls-ink-1); }

/* 步骤 2：概念与词表 */
.ls-plan-concept {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-radius: 10px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  overflow: hidden;
}
.ls-plan-concept-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--ls-line);
  background: var(--ls-surface-2);
}
.ls-plan-concept-body { display: flex; flex-direction: column; gap: 8px; padding: 10px; }
.ls-plan-concept-name { font-size: 13px; font-weight: 650; color: var(--ls-ink-1); }
.ls-plan-expr {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-radius: 9px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface-2);
}
.ls-plan-expr-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ls-plan-code {
  display: block;
  margin: 0;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
}
.ls-plan-conflict {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--ls-warn);
  background: var(--ls-warn-soft);
}

/* 步骤 3：策略、数据源、检索块与预览 */
.ls-plan-strategy-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.ls-root .ls-plan-strategy {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 9px 10px;
  border-radius: 10px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;
}
.ls-root .ls-plan-strategy:hover { border-color: var(--ls-accent-line-strong); }
.ls-root .ls-plan-strategy[aria-pressed='true'] {
  border-color: var(--ls-accent-line-strong);
  background: var(--ls-accent-soft);
  box-shadow: inset 0 0 0 1px var(--ls-accent-line);
}
.ls-plan-strategy-name { font-size: 12.5px; font-weight: 650; }
.ls-plan-strategy-desc { font-size: 11px; line-height: 1.45; color: var(--ls-ink-2); }
.ls-plan-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.ls-plan-section-head .ls-plan-section-title { margin: 0; }
.ls-plan-sources { display: flex; flex-direction: column; gap: 6px; }
.ls-root .ls-plan-source {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  width: 100%;
  padding: 9px 10px;
  border-radius: 10px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.ls-root .ls-plan-source:hover { border-color: var(--ls-accent-line-strong); background: var(--ls-surface-2); }
.ls-root .ls-plan-source[aria-pressed='true'] {
  border-color: var(--ls-accent);
  background: var(--ls-accent-soft);
}
.ls-plan-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  flex: 0 0 auto;
  margin-top: 1px;
  border-radius: 5px;
  border: 1px solid var(--ls-line-strong);
  background: var(--ls-surface);
  color: transparent;
  font-size: 11px;
  font-weight: 700;
}
.ls-plan-source[aria-pressed='true'] .ls-plan-check {
  border-color: var(--ls-accent);
  background: var(--ls-accent);
  color: var(--ls-accent-on);
}
.ls-plan-source-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
.ls-plan-source-name { font-size: 13px; font-weight: 650; color: var(--ls-ink-1); }
.ls-plan-caps { display: flex; flex-wrap: wrap; gap: 4px; }
.ls-plan-cap {
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface-2);
  color: var(--ls-ink-2);
  font-size: 10.5px;
  line-height: 1.4;
  white-space: nowrap;
}
.ls-plan-source[aria-pressed='true'] .ls-plan-cap { background: var(--ls-surface); }
.ls-plan-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px;
  border-radius: 10px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
}
.ls-plan-block[data-disabled='true'] { opacity: 0.68; }
.ls-plan-block-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.ls-plan-block-name { font-size: 13px; font-weight: 650; color: var(--ls-ink-1); }
.ls-plan-preview {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface-2);
}
.ls-plan-preview-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.ls-plan-preview-source { font-size: 12px; font-weight: 650; color: var(--ls-ink-1); }
.ls-plan-issues { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; }
.ls-plan-issues li { font-size: 11.5px; line-height: 1.5; color: var(--ls-warn); }

/* 步骤 4：确认 */
.ls-plan-summary-row {
  display: flex;
  gap: 10px;
  padding: 6px 0;
  border-bottom: 1px solid var(--ls-line);
}
.ls-plan-summary-row:last-of-type { border-bottom: none; }
.ls-plan-summary-label { width: 82px; flex: 0 0 auto; font-size: 12px; color: var(--ls-ink-2); }
.ls-plan-summary-value { flex: 1; min-width: 0; font-size: 12.5px; line-height: 1.55; color: var(--ls-ink-1); overflow-wrap: anywhere; }
.ls-plan-summary-exprs {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 9px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface-2);
}
.ls-plan-summary-block { display: flex; flex-direction: column; gap: 4px; }

/* 底部操作条 */
.ls-plan-footer {
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  box-shadow: var(--ls-shadow-2);
}
.ls-plan-footer-group { display: flex; align-items: center;
  flex-wrap: wrap; gap: 6px; }
.ls-plan-footer-group--end { margin-left: auto; }

/* 保存成功态 */
.ls-plan-saved {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 26px 16px;
  border-radius: 12px;
  border: 1px solid var(--ls-line);
  background: var(--ls-surface);
  box-shadow: var(--ls-shadow-1);
  text-align: center;
}
.ls-plan-saved-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  background: var(--ls-success-soft);
  border: 1px solid var(--ls-success);
  color: var(--ls-success);
  font-size: 18px;
  font-weight: 700;
}
.ls-plan-saved-title { font-size: 15px; font-weight: 650; color: var(--ls-ink-1); }
.ls-plan-saved-name { font-size: 12.5px; color: var(--ls-ink-2); overflow-wrap: anywhere; }

/* C01 覆盖能力 / B01-B04 排序推荐理由样式 */
.ls-plan-capability, .ls-coverage-advice { border: 1px solid var(--ls-line); border-radius: 8px; padding: 8px 10px; margin: 8px 0; background: var(--ls-surface); }
.ls-plan-capability-head { font-weight: 600; margin-bottom: 6px; }
.ls-plan-capability-list { display: flex; flex-wrap: wrap; gap: 6px; }
.ls-plan-capacity { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; padding: 3px 7px; border-radius: 999px; border: 1px solid var(--ls-line); color: var(--ls-ink-2); }
.ls-plan-capacity--limited { border-color: var(--ls-warn); color: var(--ls-warn); }
.ls-coverage-advice { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; margin: 6px 0; }
.ls-rank-badge { display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; border-radius: 999px; font-size: 11px; border: 1px solid var(--ls-accent); color: var(--ls-accent-ink); background: var(--ls-accent-soft); }
.ls-rank-badge--warn { border-color: var(--ls-warn); color: var(--ls-warn); background: transparent; }
.ls-rank-badge--ok { border-color: var(--ls-success); color: var(--ls-success); background: transparent; }
.ls-rank-badge--score { border-color: var(--ls-accent); }
.ls-rank-reason-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px; margin: 2px 0 8px; font-size: 12.5px; line-height: 1.65; }
.ls-rank-reason-label { flex-shrink: 0; font-weight: 600; color: var(--ls-ink-1); }
.ls-rank-reason-text { color: var(--ls-ink-2); overflow-wrap: anywhere; }
.ls-rank-reason-empty { color: var(--ls-ink-3); }
.ls-paper-rank-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 6px 0; font-size: 12px; }
.ls-rec-feedback { display: inline-flex; align-items: center; gap: 4px; padding-left: 8px; border-left: 1px dashed var(--ls-line); }
.ls-rec-feedback-label { color: var(--ls-ink-3); }
.ls-rec-chip { border: 1px solid var(--ls-line); background: transparent; color: var(--ls-ink-2); border-radius: 999px; padding: 2px 8px; font-size: 11.5px; cursor: pointer; }
.ls-rec-chip--active { border-color: var(--ls-success); color: var(--ls-success); background: var(--ls-success-soft); }
.ls-rec-chip--off { border-color: var(--ls-warn); color: var(--ls-warn); background: transparent; }
.ls-rank-banner { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border: 1px solid var(--ls-accent); border-radius: 10px; background: var(--ls-accent-soft); margin: 8px 0; }
.ls-rank-banner-main { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ls-rank-banner-main strong { font-size: 12.5px; color: var(--ls-ink-1); overflow-wrap: anywhere; }
.ls-rank-banner-counts { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: var(--ls-ink-2); }
.ls-rank-banner-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ls-rank-picker, .ls-rank-topn .ls-input { max-width: 220px; }
.ls-rank-topn { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; }
.ls-rank-topn .ls-input { width: 70px; }
.ls-root.ls-rank-modal { width: min(560px, calc(100vw - 32px)); }
.ls-root.ls-rank-modal [class*='_body'] { padding-bottom: 20px; }
.ls-root.ls-rank-modal > [class*='_footer'] { padding: 14px 16px; }
.ls-rank-dialog-body { display: flex; flex-direction: column; gap: 12px; width: 100%; min-width: 0; }
.ls-rank-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; font-size: 12.5px; }
.ls-rank-field > span { font-weight: 500; color: var(--ls-ink-2); }
.ls-rank-label { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; }
.ls-rank-label > em { font-style: normal; font-weight: 400; font-size: 11.5px; color: var(--ls-ink-3); }
.ls-rank-row { display: grid; grid-template-columns: minmax(0, 1fr) 150px; gap: 12px; align-items: end; }
.ls-rank-count .ls-input { width: 100%; }
.ls-rank-question { width: 100%; max-width: 100%; box-sizing: border-box; resize: vertical; min-height: 84px; line-height: 1.6; }
.ls-rank-progress { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border: 1px solid var(--ls-line); border-radius: 8px; font-size: 12px; min-width: 0; overflow-wrap: anywhere; }
.ls-rank-progress > div { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-width: 0; }
.ls-rank-history { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.ls-rank-history-list { display: flex; flex-direction: column; gap: 6px; max-height: 260px; overflow-y: auto; }
.ls-rank-history-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid var(--ls-line); border-radius: 8px; background: var(--ls-surface); font-size: 12px; }
.ls-rank-history-info { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; }
.ls-rank-history-goal { margin: 0; font-size: 12.5px; font-weight: 500; color: var(--ls-ink-1); line-height: 1.5; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ls-rank-history-meta { font-size: 11.5px; color: var(--ls-ink-3); font-variant-numeric: tabular-nums; }
.ls-rank-history-row > .ls-btn { flex-shrink: 0; white-space: nowrap; }
@media (max-width: 480px) {
  .ls-rank-row { grid-template-columns: minmax(0, 1fr); }
}
.ls-rank-preflight-list { max-height: 240px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; margin: 0; padding-left: 22px; }
.ls-reason-body { display: flex; flex-direction: column; gap: 8px; min-width: min(760px, 84vw); }
.ls-reason-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ls-reason-columns { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; max-height: 55vh; overflow: auto; }
.ls-reason-columns h4 { margin: 0 0 6px; font-size: 12.5px; }
.ls-reason-entry { border: 1px solid var(--ls-line); border-radius: 8px; padding: 8px; margin-bottom: 8px; background: var(--ls-surface); }
.ls-reason-entry-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12.5px; }
.ls-reason-explanation { font-size: 12px; color: var(--ls-ink-2); margin: 4px 0; }
.ls-reason-evidence { font-size: 12px; color: var(--ls-ink-2); background: var(--ls-surface-2); border-radius: 6px; padding: 5px 7px; }
.ls-reason-evidence mark { background: var(--ls-accent-soft); color: var(--ls-ink-1); padding: 0 1px; }

@container (max-width: 360px) {
  .ls-plan-strategy-grid { grid-template-columns: minmax(0, 1fr); }
  .ls-reason-columns { grid-template-columns: minmax(0, 1fr); }
  .ls-plan-card, .ls-plan-entry { padding: 12px; }
  .ls-plan-summary-label { width: 70px; }
}

`

/**
 * 注入令牌与工具类样式表。返回清理函数，交给 `ctx.effect` 管理生命周期。
 * 重复调用（HMR / 多次 apply）会先移除旧节点，避免样式叠加。
 */
export function installTheme(): () => void {
  if (typeof document === 'undefined') return () => undefined
  for (const node of document.querySelectorAll(
    `style[data-plugin="${STYLE_MARK}"][data-plugin-css]`,
  )) {
    node.remove()
  }
  const style = document.createElement('style')
  style.dataset.plugin = STYLE_MARK
  style.dataset.pluginCss = ''
  style.textContent = THEME_CSS
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}
