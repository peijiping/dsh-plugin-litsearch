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
  line-height: 1.6;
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
  padding: 16px;
}

.ls-card-quiet {
  background: var(--ls-surface-2);
  border: 1px solid transparent;
  border-radius: var(--ls-r-12);
  padding: 14px;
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
  padding: 18px 14px;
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
  min-height: 36px;
  box-sizing: border-box;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.4;
  padding: 7px 12px;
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
  gap: 6px 12px;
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
  gap: 6px 10px;
  padding: 11px 13px;
  border: 1px solid var(--ls-line);
  border-radius: 8px;
  background: var(--ls-surface-2);
  min-width: 0;
}
.ls-search-status-copy {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
  flex: 1 1 180px;
  min-width: 0;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.ls-search-status-copy strong { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; }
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
.ls-search-detail-flow { display: grid; gap: 16px; font-size: 12px; min-width: 0; }
.ls-search-detail-flow h3 { margin: 0; font-size: 13px; font-weight: 500; }
.ls-search-detail-flow p { margin: 6px 0; overflow-wrap: anywhere; }
.ls-search-detail-flow details { border-top: 1px solid var(--ls-line); padding-top: 10px; min-width: 0; }
.ls-search-detail-flow summary { cursor: pointer; margin-bottom: 8px; font-weight: 500; }
.ls-search-counts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.ls-search-counts span { color: var(--ls-ink-2); }
.ls-search-counts strong { display: block; font-size: 23px; font-weight: 500; margin-top: 4px; }
.ls-search-source { display: grid; gap: 5px; padding: 12px 0; border-bottom: 1px solid var(--ls-line); overflow-wrap: anywhere; }
.ls-search-source strong { font-weight: 500; }
.ls-search-detail-actions, .ls-search-modal-footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ls-search-modal-footer { justify-content: flex-end; }
.ls-search-detail-meta { color: var(--ls-ink-2); font-size: 12px; }
.ls-search-report { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; margin: 0 0 16px; }
.ls-results-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-left: auto; min-width: 0; }
.ls-draft-tools { display: flex; justify-content: flex-end; padding: 8px 0; }
.ls-search-details-modal .ls-result-supplement { border-left: 0; padding: 0; }
.ls-search-details-modal .ls-result-supplement .ls-input { flex: 1 1 220px; width: auto; }

.ls-root .ls-input {
  width: 100%;
  box-sizing: border-box;
  font-size: 13px;
  line-height: 1.6;
  min-height: 36px;
  padding: 7px 10px;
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
.ls-root .ls-task-switch { width: 36px; padding: 0; }
.ls-task-head { padding-bottom: 4px; }
.ls-task-actions { row-gap: 8px; }
.ls-task-actions .ls-btn { min-height: 38px; line-height: 1.6; white-space: nowrap; }
.ls-task-condition-line .ls-btn-text { min-height: 26px; }
.ls-root .ls-search-status { padding: 11px 13px; }
.ls-results-toolbar-row { min-height: 36px; }
.ls-root .ls-paper-card {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  column-gap: 12px;
  row-gap: 10px;
  min-width: 0;
  padding: 18px;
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
  gap: 10px 12px;
  padding-top: 12px;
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
  padding-top: 10px;
  border-top: 1px solid var(--ls-line);
}
.ls-root.ls-search-home { container-type: inline-size; }
.ls-root .ls-new-search-form { padding: 0; border: 0; background: transparent; }
.ls-search-home .ls-home-sources > :first-child { flex-basis: 100%; margin-bottom: 4px; }
.ls-root .ls-pill-source { min-height: 32px; padding: 6px 10px; border-radius: 6px; }
.ls-root .ls-input { min-height: 38px; padding: 8px 11px; }
.ls-query-editor { display: grid; gap: 12px; }
.ls-research-modes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.ls-root .ls-query-text { min-height: 48px; font-size: 14px; }
.ls-home-history { padding-top: 8px; border-top: 1px solid var(--ls-line); }
.ls-root .ls-history-row { border: 0; border-bottom: 1px solid var(--ls-line); border-radius: 0; padding: 16px 0; }
.ls-root input[type='file']::file-selector-button {
  min-height: 34px;
  padding: 6px 12px;
  margin-right: 10px;
  border: 1px solid var(--ls-line-strong);
  border-radius: 8px;
  background: var(--ls-surface);
  color: var(--ls-ink-1);
  font: inherit;
  cursor: pointer;
}
@container (max-width: 500px) {
  .ls-root .ls-paper-card { padding: 14px; column-gap: 10px; }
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
  gap: 20px;
  padding: 0;
  border-radius: 0;
  border-bottom: 1px solid var(--ls-line);
  background: transparent;
}
.ls-root .ls-task-tabs .ls-seg-item {
  position: relative;
  min-height: 38px;
  padding: 6px 0 12px;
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
  .ls-task-panel .ls-task-tabs { gap: 16px; }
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
  max-width: calc(100vw - 32px);
  max-height: calc(100dvh - 32px);
  font-size: 13px;
  line-height: 1.65;
  overflow: hidden;
}
.ls-modal > [class*='_content_'] { width: 100%; padding: 0; min-height: 0; overflow-y: auto; }
.ls-modal [class*='_header_'] { padding: 24px 24px 16px; gap: 16px; margin: 0; }
.ls-modal [class*='_body_'] { padding: 0 24px 24px; min-width: 0; }
.ls-modal [class*='_body_']:first-child { padding-top: 24px; }
.ls-modal [class*='_description_'] { font-size: 13px; color: var(--ls-ink-2); line-height: 1.75; margin: 0 0 20px; padding: 0 24px; }
.ls-modal > [class*='_footer_'] {
  padding: 16px 24px; border-top: 1px solid var(--ls-line);
  background: var(--ls-surface-2); flex-shrink: 0;
}
.ls-modal > [class*='_footer_'] .ls-btn { min-height: 36px; padding: 7px 12px; font-size: 13px; }
.ls-dialog-disclosure { padding: 12px; border: 1px solid var(--ls-line); border-radius: 8px; background: var(--ls-surface-2); }
.ls-dialog-disclosure summary { cursor: pointer; font-weight: 600; overflow-wrap: anywhere; }
.ls-dialog-disclosure[open] > summary { margin-bottom: 10px; }
.ls-dialog-footer { flex-wrap: wrap; gap: 8px 12px !important; }
.ls-dialog-footer > span:first-child { margin-right: auto; }
.ls-root .ls-dialog-action {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 30px; padding: 4px 10px !important; border: 1px solid var(--ls-line-strong) !important;
  border-radius: 6px; background: var(--ls-surface) !important;
  color: var(--ls-ink-2) !important; font: inherit; font-size: 12px !important;
  cursor: pointer; text-decoration: none;
}
.ls-root .ls-dialog-action:hover:not(:disabled) { color: var(--ls-accent-ink) !important; border-color: var(--ls-accent-line-strong) !important; background: var(--ls-accent-soft) !important; }
.ls-root .ls-dialog-danger { color: var(--ls-error) !important; }
.ls-root .ls-dialog-action:disabled { opacity: .5; cursor: not-allowed; }
.ls-root.ls-task-list-modal { width: min(660px, calc(100vw - 32px)); }
.ls-task-list { display: grid; gap: 12px; }
.ls-task-list .ls-task-list-card {
  padding: 16px !important; gap: 10px !important; border: 1px solid var(--ls-line) !important;
  border-radius: 10px; background: var(--ls-surface);
}
.ls-task-list-card[data-current='true'] { border-color: var(--ls-accent-line-strong) !important; background: var(--ls-accent-soft); }
.ls-task-list-card .ls-task-list-title { font-size: 14px !important; line-height: 1.6; flex-wrap: wrap; white-space: normal !important; overflow-wrap: anywhere; }
.ls-task-current { background: var(--ls-surface); padding: 2px 7px !important; border-radius: 5px !important; font-weight: 500; }
.ls-task-list-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin: 0 !important; font-variant-numeric: tabular-nums; }
.ls-task-list-meta > span + span { padding-left: 12px; border-left: 1px solid var(--ls-line-strong); }
.ls-task-list-actions { margin: 0 !important; flex-wrap: wrap; gap: 8px !important; }
.ls-condition-body { gap: 20px !important; padding-right: 4px; }
.ls-condition-queries { gap: 12px !important; }
.ls-root .ls-query-editor { background: var(--ls-surface-2); padding: 16px !important; }
.ls-query-editor .ls-query-head {
  display: grid !important; grid-template-columns: 28px 28px auto minmax(100px, 1fr); gap: 8px !important;
}
.ls-query-number { display: flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 6px; background: var(--ls-accent-soft); color: var(--ls-accent-ink); font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
.ls-query-editor .ls-query-enable { width: 28px; height: 28px; border: 1px solid var(--ls-line-strong) !important; border-radius: 6px; background: var(--ls-surface) !important; }
.ls-query-editor .ls-query-name { background: var(--ls-surface); font-size: 13px !important; min-height: 36px; }
.ls-query-override { grid-column: 1 / 4; grid-row: 2; justify-self: start; }
.ls-query-editor .ls-query-remove { grid-column: 4; grid-row: 2; justify-self: end; }
.ls-root .ls-query-text { background: var(--ls-surface); font-size: 13px; line-height: 1.65; min-height: 44px; }
.ls-root .ls-query-add { align-self: stretch; border-style: dashed !important; min-height: 36px; color: var(--ls-accent-ink) !important; }
.ls-condition-sources { padding: 16px; border: 1px solid var(--ls-line); border-radius: 10px; gap: 8px !important; }
.ls-condition-sources > span:first-child { width: 100%; font-size: 13px !important; margin-bottom: 4px; }
.ls-condition-fields { padding: 16px; border-radius: 10px; background: var(--ls-surface-2); gap: 12px 16px !important; }
.ls-condition-fields > label { flex: 1 1 140px; flex-direction: column; align-items: stretch !important; gap: 6px !important; }
.ls-condition-fields > label:has(input[type='checkbox']) { flex-direction: row; align-items: center !important; }
.ls-condition-fields label > span { font-size: 12px !important; font-weight: 500 !important; color: var(--ls-ink-2); }
.ls-condition-fields input:not([type='checkbox']), .ls-condition-fields select { width: 100% !important; box-sizing: border-box; }
.ls-search-detail-flow { gap: 12px; font-size: 13px; }
.ls-coverage-state { justify-self: start; padding: 5px 10px; border: 1px solid var(--ls-line); background: var(--ls-surface-2); border-radius: 6px; font-size: 12px; font-weight: 600; }
.ls-search-counts { gap: 10px; }
.ls-search-counts > div { padding: 14px 16px; border: 1px solid var(--ls-line); border-radius: 10px; background: var(--ls-surface-2); }
.ls-search-counts span { font-size: 12px; }
.ls-search-counts strong { font-size: 26px; line-height: 1.3; font-variant-numeric: tabular-nums; margin-top: 8px; }
.ls-search-detail-flow details { padding: 0 14px; border: 1px solid var(--ls-line); border-radius: 8px; background: var(--ls-surface); }
.ls-search-detail-flow summary { padding: 12px 0; margin: 0; font-size: 13px; font-weight: 600; }
.ls-search-detail-flow details[open] { padding-bottom: 12px; }
.ls-search-detail-flow details[open] > summary { border-bottom: 1px solid var(--ls-line); margin-bottom: 12px; }
.ls-search-source { background: var(--ls-surface-2); border: 1px solid var(--ls-line); border-radius: 6px; padding: 12px; margin-top: 8px; font-size: 12px; }
.ls-search-detail-meta { padding: 14px 16px; border: 1px solid var(--ls-line); border-radius: 8px; background: var(--ls-surface-2); line-height: 1.8; }
.ls-search-detail-meta > div { padding: 3px 0; }
.ls-search-report { background: var(--ls-surface-2); padding: 12px; border-radius: 6px; max-height: 320px; overflow: auto; }
@media (max-width: 520px) {
  .ls-round-columns { grid-template-columns: minmax(0, 1fr) !important; }
  .ls-modal [class*='_header_'] { padding: 18px 18px 14px; }
  .ls-modal [class*='_description_'] { padding: 0 18px; }
  .ls-modal [class*='_body_'] { padding: 0 18px 18px; }
  .ls-modal > [class*='_footer_'] { padding: 12px 18px; }
  .ls-search-counts { gap: 6px; }
  .ls-search-counts > div { padding: 10px; }
  .ls-search-counts strong { font-size: 23px; }
  .ls-query-editor .ls-query-head { grid-template-columns: 28px 28px auto minmax(0, 1fr); }
  .ls-query-name-label { grid-column: 3; }
  .ls-query-editor .ls-query-name { grid-column: 1 / -1; grid-row: 2; }
  .ls-query-override { grid-column: 1 / 4; grid-row: 3; }
  .ls-query-editor .ls-query-remove { grid-column: 4; grid-row: 3; }
}

${WORKSPACE_TABS_CSS}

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
