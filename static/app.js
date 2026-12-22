// PaperLeaf Core Client Logic - Polished & Optimized
let editor = null;
let currentProjectId = null;
let currentProjectMeta = null;
let isCompiling = false;
let autoCompileEnabled = true;
let compileDebounceTimer = null;
let saveDebounceTimer = null;
let currentViewMode = 'split'; // 'code', 'split', 'paper'
let splitRatio = 0.5; // Proportional split ratio between Code and PDF (Option A)
try {
  const savedRatio = parseFloat(localStorage.getItem('paperleaf_split_ratio') || localStorage.getItem('localoverleaf_split_ratio'));
  if (!isNaN(savedRatio) && savedRatio >= 0.15 && savedRatio <= 0.85) {
    splitRatio = savedRatio;
  }
} catch (e) {}

// Academic productivity cache & SyncTeX Broadcast Channel
let projectCitations = [];
let projectLabels = [];
let projectCustomCommands = [];
let projectFilesCache = [];
let currentProjectDiskDir = '';
let cachedProjectsRootDir = '';
let synctexBroadcastChannel = null;

async function fetchProjectCitations() {
  if (!currentProjectId) return;
  try {
    const res = await fetch(`/api/projects/${currentProjectId}/citations`);
    const data = await res.json();
    if (data.success && Array.isArray(data.citations)) {
      projectCitations = data.citations;
    }
  } catch (e) {
    console.warn('Failed to fetch citations:', e);
  }
}

async function fetchProjectLabels() {
  if (!currentProjectId) return;
  try {
    const res = await fetch(`/api/projects/${currentProjectId}/labels`);
    const data = await res.json();
    if (data.success && Array.isArray(data.labels)) {
      projectLabels = data.labels;
    }
  } catch (e) {
    console.warn('Failed to fetch labels:', e);
  }
}

async function fetchProjectCommands() {
  if (!currentProjectId) return;
  const reqProjectId = currentProjectId;
  try {
    const res = await fetch(`/api/projects/${reqProjectId}/commands`);
    const data = await res.json();
    if (currentProjectId !== reqProjectId) return;
    if (data.success && Array.isArray(data.commands)) {
      projectCustomCommands = data.commands;
    }
  } catch (e) {
    console.warn('Failed to fetch custom commands:', e);
  }
}

function initSynctexBroadcastChannel() {
  if (synctexBroadcastChannel) {
    try { synctexBroadcastChannel.close(); } catch(e){}
    synctexBroadcastChannel = null;
  }
  if (typeof BroadcastChannel !== 'undefined' && currentProjectId) {
    synctexBroadcastChannel = new BroadcastChannel('paperleaf_synctex_' + currentProjectId);
    synctexBroadcastChannel.onmessage = async (e) => {
      const msg = e.data || {};
      if (msg.type === 'synctex_backward') {
        if (currentViewMode === 'paper') {
          setViewMode('split');
        }
        if (msg.file && msg.file !== currentActiveFile) {
          await switchActiveFile(msg.file);
        }
        if (editor && typeof editor.setCursor === 'function') {
          const lineIdx = Math.max(0, (msg.line || 1) - 1);
          editor.setCursor({ line: lineIdx, ch: 0 });
          editor.scrollIntoView({ line: lineIdx, ch: 0 }, 140);
          editor.focus();
          const lineHandle = editor.addLineClass(lineIdx, 'background', 'cm-synctex-active-line');
          setTimeout(() => {
            editor.removeLineClass(lineHandle, 'background', 'cm-synctex-active-line');
          }, 1800);
          setCompileStatus('idle', `🎯 双屏同步：已跳转至 ${msg.file || 'main.tex'} 第 ${msg.line} 行`);
        }
      } else if (msg.type === 'popout_closing') {
        if (currentViewMode === 'code') {
          setViewMode('split');
        }
      }
    };
  }
}

function applySplitRatio() {
  if (currentViewMode === 'split') {
    const leftWeight = Math.max(0.15, Math.min(0.85, splitRatio));
    const rightWeight = 1 - leftWeight;
    editorPane.style.flex = `${leftWeight} 1 0px`;
    pdfPane.style.flex = `${rightWeight} 1 0px`;
  }
}

let _savedEditorScrollAnchor = null;
let _liveEditorAnchor = null;
let _lastAnchorEditorWidth = 0;
let _isRestoringEditorScroll = false;
let _anchorFreezeUntil = 0;

function getEditorViewportWidth() {
  const wrap = document.getElementById('editor-wrapper') || (editor && typeof editor.getWrapperElement === 'function' && editor.getWrapperElement());
  return wrap ? wrap.clientWidth : 0;
}

function captureEditorScrollAnchor() {
  if (!editor || typeof editor.getScrollInfo !== 'function' || typeof editor.lineAtHeight !== 'function') {
    return null;
  }
  const info = editor.getScrollInfo();
  if (!info || info.clientHeight <= 0) return null;
  const topLine = editor.lineAtHeight(info.top + 2, 'local');
  const lineTop = editor.heightAtLine(topLine, 'local');
  const nextLineTop = editor.heightAtLine(topLine + 1, 'local');
  const lineSpan = Math.max(1, nextLineTop - lineTop);
  const topFrac = Math.max(0, Math.min(1, (info.top - lineTop) / lineSpan));

  let cursorAnchor = null;
  if (typeof editor.getCursor === 'function') {
    const cur = editor.getCursor();
    const curCoords = editor.charCoords(cur, 'local');
    if (curCoords && curCoords.top >= info.top && curCoords.bottom <= info.top + info.clientHeight) {
      cursorAnchor = {
        line: cur.line,
        ch: cur.ch,
        offsetY: curCoords.top - info.top,
      };
    }
  }
  return { topLine, topFrac, cursorAnchor };
}

function recordLiveEditorAnchorIfStable() {
  if (_isRestoringEditorScroll || isSwitchingFile || isSwitchingProject || currentViewMode === 'paper') return;
  if (Date.now() < _anchorFreezeUntil) return;
  const curW = getEditorViewportWidth();
  if (curW <= 0) return;
  if (_lastAnchorEditorWidth > 0 && curW !== _lastAnchorEditorWidth) {
    // Viewport width just changed before resize/ResizeObserver settled; keep pre-resize anchor!
    return;
  }
  const anchor = captureEditorScrollAnchor();
  if (anchor) {
    _liveEditorAnchor = anchor;
    _lastAnchorEditorWidth = curW;
  }
}

function getBestPreChangeEditorAnchor() {
  if (currentViewMode === 'paper') return _savedEditorScrollAnchor;
  const curW = getEditorViewportWidth();
  if (_liveEditorAnchor && _lastAnchorEditorWidth > 0 && curW !== _lastAnchorEditorWidth) {
    return _liveEditorAnchor;
  }
  return captureEditorScrollAnchor() || _liveEditorAnchor || _savedEditorScrollAnchor;
}

function restoreEditorScrollAnchor(anchor) {
  if (!anchor || !editor || typeof editor.heightAtLine !== 'function') return;
  const info = editor.getScrollInfo();
  if (!info || info.clientHeight <= 0) return;

  _isRestoringEditorScroll = true;
  try {
    // Two passes let CodeMirror measure wrapped paragraphs at the new width cleanly
    for (let pass = 0; pass < 2; pass++) {
      if (anchor.cursorAnchor && typeof editor.charCoords === 'function') {
        const newCurCoords = editor.charCoords(
          { line: anchor.cursorAnchor.line, ch: anchor.cursorAnchor.ch },
          'local'
        );
        if (newCurCoords) {
          editor.scrollTo(null, Math.max(0, newCurCoords.top - anchor.cursorAnchor.offsetY));
          continue;
        }
      }

      const maxLine = Math.max(0, editor.lineCount() - 1);
      const targetLine = Math.min(maxLine, Math.max(0, anchor.topLine));
      const lineTop = editor.heightAtLine(targetLine, 'local');
      const nextLineTop = editor.heightAtLine(targetLine + 1, 'local');
      const lineSpan = Math.max(0, nextLineTop - lineTop);
      editor.scrollTo(null, Math.max(0, lineTop + anchor.topFrac * lineSpan));
    }
  } finally {
    const w = getEditorViewportWidth();
    if (w > 0) _lastAnchorEditorWidth = w;
    _liveEditorAnchor = anchor;
    _savedEditorScrollAnchor = anchor;
    requestAnimationFrame(() => {
      _isRestoringEditorScroll = false;
    });
  }
}

function refreshEditorPreservingScroll(anchor, delays = [0, 80]) {
  if (!editor || typeof editor.refresh !== 'function') return;
  const targetAnchor = anchor || getBestPreChangeEditorAnchor();
  if (targetAnchor) {
    _anchorFreezeUntil = Date.now() + 260;
    _liveEditorAnchor = targetAnchor;
    _savedEditorScrollAnchor = targetAnchor;
  }
  const apply = () => {
    editor.refresh();
    restoreEditorScrollAnchor(targetAnchor);
  };
  delays.forEach(ms => {
    if (ms === 0) apply();
    else setTimeout(apply, ms);
  });
}

function scrollEditorPosToUpperHalf(pos, ratio = 0.20) {
  if (!editor || !pos) return;
  if (typeof editor.charCoords !== 'function' || typeof editor.getScrollInfo !== 'function') {
    if (typeof editor.scrollIntoView === 'function') editor.scrollIntoView(pos, 80);
    return;
  }
  const apply = () => {
    const searchBar = document.getElementById('search-replace-bar');
    const minTopOffset = (searchBar && !searchBar.classList.contains('hidden'))
      ? (searchBar.offsetTop + searchBar.offsetHeight + 16)
      : 48;
    const info = editor.getScrollInfo();
    const desiredOffset = Math.min(
      Math.max(minTopOffset, Math.round(info.clientHeight * ratio)),
      Math.max(minTopOffset, Math.round(info.clientHeight * 0.42))
    );
    // Two passes ensure CodeMirror measures newly entered wrapped paragraphs before computing final scrollTop.
    for (let pass = 0; pass < 2; pass++) {
      const coords = editor.charCoords(pos, 'local');
      const curInfo = editor.getScrollInfo();
      const targetTop = Math.max(0, coords.top - desiredOffset);
      const targetLeft = (coords.left < curInfo.left || coords.right > curInfo.left + curInfo.clientWidth - 20)
        ? Math.max(0, coords.left - 40)
        : null;
      editor.scrollTo(targetLeft, targetTop);
    }
  };
  apply();
  requestAnimationFrame(apply);
}

// DOM Elements
const drawer = document.getElementById('drawer');
const drawerResizer = document.getElementById('drawer-resizer');
const splitResizer = document.getElementById('split-resizer');
const editorPane = document.getElementById('editor-pane');
const pdfPane = document.getElementById('pdf-pane');
const pdfContainer = document.getElementById('pdf-container');
const pdfPlaceholder = document.getElementById('pdf-placeholder');
const compileStatus = document.getElementById('compile-status');

// PDF.js State & Initialization
if (typeof pdfjsLib !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/static/vendor/pdfjs/pdf.worker.min.js';
}

function createPdfLoadingTask(targetUrl) {
  return pdfjsLib.getDocument({
    url: targetUrl,
    cMapUrl: '/static/vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/static/vendor/pdfjs/standard_fonts/',
  });
}
let currentPdfDoc = null;
let currentPdfUrl = null;

function getCurrentPdfDocName() {
  if (currentPdfUrl) {
    try {
      const urlObj = new URL(currentPdfUrl, window.location.origin);
      const doc = urlObj.searchParams.get('doc');
      if (doc) return doc;
    } catch (e) {}
  }
  return currentActiveFile || 'main.tex';
}

let pdfScale = 1.0;
let isFitWidth = true;
let isRenderingPdf = false;
let pdfRenderTasks = [];
const toggleAutoCompile = document.getElementById('toggle-autocompile');
const saveIndicator = document.getElementById('save-indicator');
let isSwitchingFile = false;
let isSwitchingProject = false;
const _editorHistoryCache = new Map();

function setSaveStatus(state, timeStr) {
  if (!saveIndicator) return;
  const now = timeStr || (new Date().toTimeString().split(' ')[0]);
  if (state === 'saving') {
    saveIndicator.textContent = '🟡 正在保存...';
    saveIndicator.style.color = '#f59e0b';
    saveIndicator.title = '正在保存至本地磁盘...';
  } else if (state === 'saved') {
    saveIndicator.textContent = '🟢 已保存';
    saveIndicator.style.color = '#10b981';
    saveIndicator.title = `所有更改已实时保存于 ${now}`;
  } else if (state === 'error') {
    saveIndicator.textContent = '❌ 保存异常';
    saveIndicator.style.color = '#ef4444';
    saveIndicator.title = '自动保存失败，请检查网络或后端状态';
  }
}
const errorPanel = document.getElementById('error-panel');
const errorList = document.getElementById('error-list');
const errorTitle = document.getElementById('error-title');
const projectsList = document.getElementById('projects-list');

// --- 1. Heartbeat to keep backend alive & auto-close backend when tab closes ---
function startHeartbeat() {
  const send = () => {
    fetch('/api/system/heartbeat', { method: 'POST' }).catch(() => {});
  };
  send();
  setInterval(send, 3000);
  window.addEventListener('focus', send);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) send();
  });
}

// Helper: Universal Safe HTML Escaper
function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/[&<>"']/g, m => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[m] || m));
}

// Helper: Check if a file path is safe for text editing/saving
function isEditableFile(filePath) {
  if (!filePath) return false;
  const parts = filePath.split('.');
  if (parts.length <= 1) return false;
  const ext = parts.pop().toLowerCase();
  const NON_EDITABLE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'pdf', 'eps', 'ps', 'ai', 'zip', 'tar', 'gz', '7z', 'rar', 'exe', 'dll', 'so', 'bin', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'ico'];
  if (NON_EDITABLE_EXTS.includes(ext)) return false;
  return ['tex', 'bib', 'cls', 'sty', 'txt', 'md', 'json', 'bbl', 'aux', 'log', 'cfg', 'def'].includes(ext);
}

// Flush save on window unload & notify backend
window.addEventListener('beforeunload', () => {
  if (currentProjectId && editor && isEditableFile(currentActiveFile)) {
    try {
      const content = editor.getValue();
      localStorage.setItem(`draft_${currentProjectId}_${currentActiveFile}`, content);
      const blob = new Blob([JSON.stringify({ content, path: currentActiveFile })], { type: 'application/json' });
      navigator.sendBeacon(`/api/projects/${currentProjectId}/content`, blob);
    } catch (e) {}
  }
  if (navigator.sendBeacon) {
    navigator.sendBeacon('/api/system/window_closing');
  }
});

// --- 2. LaTeX Smart Autocomplete Dictionary & Helper ---
const LATEX_COMPLETIONS = [
  // Sectioning
  { text: "\\section{}", displayText: "\\section{...}", desc: "章节", cursorOffset: 9 },
  { text: "\\subsection{}", displayText: "\\subsection{...}", desc: "子章节", cursorOffset: 12 },
  { text: "\\subsubsection{}", displayText: "\\subsubsection{...}", desc: "三级章节", cursorOffset: 15 },
  { text: "\\paragraph{}", displayText: "\\paragraph{...}", desc: "段落", cursorOffset: 11 },
  { text: "\\chapter{}", displayText: "\\chapter{...}", desc: "主章", cursorOffset: 9 },

  // Environments (generic custom \begin{...}...\end{...} prioritized at #1)
  {
    text: "\\begin{}\n  \n\\end{}",
    displayText: "\\begin{...} ... \\end{...}",
    desc: "自定义环境（输入名称同步）",
    cursorOffset: 7,
    customEnvSnippet: true
  },
  { 
    text: "\\begin{equation}\n  \n\\end{equation}", 
    displayText: "\\begin{equation} ... \\end{equation}", 
    desc: "单行编号公式",
    cursorOffset: 19
  },
  { 
    text: "\\begin{equation*}\n  \n\\end{equation*}", 
    displayText: "\\begin{equation*} ... \\end{equation*}", 
    desc: "无编号公式",
    cursorOffset: 20
  },
  { 
    text: "\\begin{align}\n  \n\\end{align}", 
    displayText: "\\begin{align} ... \\end{align}", 
    desc: "多行对齐公式",
    cursorOffset: 16
  },
  { 
    text: "\\begin{align*}\n  \n\\end{align*}", 
    displayText: "\\begin{align*} ... \\end{align*}", 
    desc: "无编号多行对齐公式",
    cursorOffset: 17
  },
  { 
    text: "\\begin{cases}\n  \n\\end{cases}", 
    displayText: "\\begin{cases} ... \\end{cases}", 
    desc: "分段函数/大括号",
    cursorOffset: 16
  },
  { 
    text: "\\begin{pmatrix}\n  \n\\end{pmatrix}", 
    displayText: "\\begin{pmatrix} ... \\end{pmatrix}", 
    desc: "圆括号矩阵",
    cursorOffset: 18
  },
  { 
    text: "\\begin{bmatrix}\n  \n\\end{bmatrix}", 
    displayText: "\\begin{bmatrix} ... \\end{bmatrix}", 
    desc: "方括号矩阵",
    cursorOffset: 18
  },
  { 
    text: "\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\textwidth]{}\n  \\caption{}\n  \\label{fig:}\n\\end{figure}", 
    displayText: "\\begin{figure} ... \\end{figure}", 
    desc: "标准插图",
    cursorOffset: 65
  },
  { 
    text: "\\begin{table}[htbp]\n  \\centering\n  \\caption{}\n  \\label{tab:}\n  \\begin{tabular}{|c|c|}\n    \\hline\n     &  \\\\\n    \\hline\n  \\end{tabular}\n\\end{table}", 
    displayText: "\\begin{table} ... \\end{table}", 
    desc: "标准表格",
    cursorOffset: 34
  },
  { 
    text: "\\begin{itemize}\n  \\item \n\\end{itemize}", 
    displayText: "\\begin{itemize} ... \\end{itemize}", 
    desc: "无序列表",
    cursorOffset: 26
  },
  { 
    text: "\\begin{enumerate}\n  \\item \n\\end{enumerate}", 
    displayText: "\\begin{enumerate} ... \\end{enumerate}", 
    desc: "有序列表",
    cursorOffset: 28
  },
  { 
    text: "\\begin{abstract}\n  \n\\end{abstract}", 
    displayText: "\\begin{abstract} ... \\end{abstract}", 
    desc: "摘要环境",
    cursorOffset: 19
  },
  { 
    text: "\\begin{proof}\n  \n\\end{proof}", 
    displayText: "\\begin{proof} ... \\end{proof}", 
    desc: "证明环境",
    cursorOffset: 16
  },

  // Common commands
  { text: "\\textbf{}", displayText: "\\textbf{...}", desc: "文本加粗", cursorOffset: 8 },
  { text: "\\textit{}", displayText: "\\textit{...}", desc: "文本斜体", cursorOffset: 8 },
  { text: "\\texttt{}", displayText: "\\texttt{...}", desc: "等宽字体", cursorOffset: 8 },
  { text: "\\textsc{}", displayText: "\\textsc{...}", desc: "小型大写字母", cursorOffset: 8 },
  { text: "\\underline{}", displayText: "\\underline{...}", desc: "下划线", cursorOffset: 11 },
  { text: "\\emph{}", displayText: "\\emph{...}", desc: "强调", cursorOffset: 6 },
  { text: "\\text{}", displayText: "\\text{...}", desc: "公式内正体文本", cursorOffset: 6 },
  { text: "\\mathbf{}", displayText: "\\mathbf{...}", desc: "数学正体加粗", cursorOffset: 8 },
  { text: "\\mathbb{}", displayText: "\\mathbb{...}", desc: "黑板粗体 (ℝ, ℕ, 𝔼)", cursorOffset: 8 },
  { text: "\\mathcal{}", displayText: "\\mathcal{...}", desc: "数学花体 (ℒ, ℋ)", cursorOffset: 9 },
  { text: "\\mathrm{}", displayText: "\\mathrm{...}", desc: "数学正体罗马体", cursorOffset: 8 },
  { text: "\\mathit{}", displayText: "\\mathit{...}", desc: "数学斜体", cursorOffset: 8 },
  { text: "\\mathsf{}", displayText: "\\mathsf{...}", desc: "数学无衬线体", cursorOffset: 8 },
  { text: "\\mathtt{}", displayText: "\\mathtt{...}", desc: "数学等宽体", cursorOffset: 8 },
  { text: "\\mathfrak{}", displayText: "\\mathfrak{...}", desc: "数学哥特体", cursorOffset: 10 },
  { text: "\\mathscr{}", displayText: "\\mathscr{...}", desc: "数学手写花体", cursorOffset: 9 },
  { text: "\\boldsymbol{}", displayText: "\\boldsymbol{...}", desc: "数学符号/希腊字母加粗", cursorOffset: 12 },
  { text: "\\bm{}", displayText: "\\bm{...}", desc: "粗体数学符号 (bm)", cursorOffset: 4 },
  { text: "\\operatorname{}", displayText: "\\operatorname{...}", desc: "自定义数学算子", cursorOffset: 14 },
  { text: "\\cite{}", displayText: "\\cite{...}", desc: "引用文献", cursorOffset: 6 },
  { text: "\\citep{}", displayText: "\\citep{...}", desc: "括号引用 (natbib)", cursorOffset: 7 },
  { text: "\\citet{}", displayText: "\\citet{...}", desc: "行内作者引用 (natbib)", cursorOffset: 7 },
  { text: "\\ref{}", displayText: "\\ref{...}", desc: "引用标签", cursorOffset: 5 },
  { text: "\\eqref{}", displayText: "\\eqref{...}", desc: "带括号公式引用", cursorOffset: 7 },
  { text: "\\pageref{}", displayText: "\\pageref{...}", desc: "页码交叉引用", cursorOffset: 9 },
  { text: "\\nameref{}", displayText: "\\nameref{...}", desc: "标题名称引用 (hyperref)", cursorOffset: 9 },
  { text: "\\autoref{}", displayText: "\\autoref{...}", desc: "自动带前缀引用", cursorOffset: 9 },
  { text: "\\cref{}", displayText: "\\cref{...}", desc: "智能引用 (cleveref)", cursorOffset: 6 },
  { text: "\\Cref{}", displayText: "\\Cref{...}", desc: "句首大写智能引用", cursorOffset: 6 },
  { text: "\\hyperref[]{}", displayText: "\\hyperref[label]{text}", desc: "自定义超链接跳转", cursorOffset: 10 },
  { text: "\\label{}", displayText: "\\label{...}", desc: "定义标签", cursorOffset: 7 },
  { text: "\\caption{}", displayText: "\\caption{...}", desc: "图表标题", cursorOffset: 9 },
  { text: "\\usepackage{}", displayText: "\\usepackage{...}", desc: "引入宏包", cursorOffset: 12 },
  { text: "\\documentclass{}", displayText: "\\documentclass{...}", desc: "文档类", cursorOffset: 15 },
  { text: "\\newcommand{}{}", displayText: "\\newcommand{\\cmd}{...}", desc: "自定义命令", cursorOffset: 12 },
  { text: "\\renewcommand{}{}", displayText: "\\renewcommand{\\cmd}{...}", desc: "重定义命令", cursorOffset: 14 },
  { text: "\\title{}", displayText: "\\title{...}", desc: "论文标题", cursorOffset: 7 },
  { text: "\\author{}", displayText: "\\author{...}", desc: "作者", cursorOffset: 8 },
  { text: "\\date{\\today}", displayText: "\\date{\\today}", desc: "当前日期" },
  { text: "\\maketitle", displayText: "\\maketitle", desc: "生成标题" },
  { text: "\\tableofcontents", displayText: "\\tableofcontents", desc: "生成目录" },
  { text: "\\newpage", displayText: "\\newpage", desc: "分页" },
  { text: "\\centering", displayText: "\\centering", desc: "居中对齐" },
  { text: "\\item ", displayText: "\\item ...", desc: "列表项", cursorOffset: 6 },
  { text: "\\hline", displayText: "\\hline", desc: "表格横线" },
  { text: "\\toprule", displayText: "\\toprule", desc: "三线表顶线 (booktabs)" },
  { text: "\\midrule", displayText: "\\midrule", desc: "三线表中线 (booktabs)" },
  { text: "\\bottomrule", displayText: "\\bottomrule", desc: "三线表底线 (booktabs)" },
  { text: "\\bibliography{}", displayText: "\\bibliography{...}", desc: "BibTeX 文献库", cursorOffset: 14 },
  { text: "\\bibliographystyle{}", displayText: "\\bibliographystyle{...}", desc: "文献样式", cursorOffset: 19 },
  { text: "\\includegraphics[width=0.8\\textwidth]{}", displayText: "\\includegraphics{...}", desc: "插入图片", cursorOffset: 38 },

  // Math symbols & operations
  { text: "\\frac{}{}", displayText: "\\frac{num}{den}", desc: "分数", cursorOffset: 6 },
  { text: "\\dfrac{}{}", displayText: "\\dfrac{num}{den}", desc: "行间大分数", cursorOffset: 7 },
  { text: "\\tfrac{}{}", displayText: "\\tfrac{num}{den}", desc: "行内小分数", cursorOffset: 7 },
  { text: "\\sqrt{}", displayText: "\\sqrt{...}", desc: "开根号", cursorOffset: 6 },
  { text: "\\sum_{}^{}", displayText: "\\sum_{i=1}^{n}", desc: "求和", cursorOffset: 6 },
  { text: "\\prod_{}^{}", displayText: "\\prod_{i=1}^{n}", desc: "连乘", cursorOffset: 7 },
  { text: "\\int_{}^{}", displayText: "\\int_{a}^{b}", desc: "积分", cursorOffset: 6 },
  { text: "\\lim_{}", displayText: "\\lim_{x \\to 0}", desc: "极限", cursorOffset: 6 },
  { text: "\\arg\\max_{}", displayText: "\\arg\\max_{...}", desc: "最大自变量", cursorOffset: 10 },
  { text: "\\arg\\min_{}", displayText: "\\arg\\min_{...}", desc: "最小自变量", cursorOffset: 10 },
  { text: "\\max", displayText: "\\max", desc: "最大值算子" },
  { text: "\\min", displayText: "\\min", desc: "最小值算子" },
  { text: "\\sup", displayText: "\\sup", desc: "上确界" },
  { text: "\\inf", displayText: "\\inf", desc: "下确界" },
  { text: "\\log", displayText: "\\log", desc: "对数" },
  { text: "\\exp", displayText: "\\exp", desc: "指数" },
  { text: "\\partial", displayText: "\\partial (∂)", desc: "偏导符号" },
  { text: "\\nabla", displayText: "\\nabla (∇)", desc: "梯度算子" },
  { text: "\\hat{}", displayText: "\\hat{...}", desc: "尖帽符号", cursorOffset: 5 },
  { text: "\\widehat{}", displayText: "\\widehat{...}", desc: "宽尖帽符号", cursorOffset: 9 },
  { text: "\\bar{}", displayText: "\\bar{...}", desc: "上横线", cursorOffset: 5 },
  { text: "\\overline{}", displayText: "\\overline{...}", desc: "宽上横线", cursorOffset: 10 },
  { text: "\\tilde{}", displayText: "\\tilde{...}", desc: "波浪线", cursorOffset: 7 },
  { text: "\\widetilde{}", displayText: "\\widetilde{...}", desc: "宽波浪线", cursorOffset: 11 },
  { text: "\\vec{}", displayText: "\\vec{...}", desc: "矢量箭头", cursorOffset: 5 },
  { text: "\\dot{}", displayText: "\\dot{...}", desc: "一阶时间导数点", cursorOffset: 5 },
  { text: "\\left(  \\right)", displayText: "\\left( ... \\right)", desc: "自适应圆括号", cursorOffset: 7 },
  { text: "\\left[  \\right]", displayText: "\\left[ ... \\right]", desc: "自适应方括号", cursorOffset: 7 },
  { text: "\\left\\{  \\right\\}", displayText: "\\left\\{ ... \\right\\}", desc: "自适应花括号", cursorOffset: 8 },
  { text: "\\left\\|  \\right\\|", displayText: "\\left\\| ... \\right\\|", desc: "自适应双竖线/范数", cursorOffset: 8 },
  { text: "\\quad", displayText: "\\quad", desc: "1em 间距" },
  { text: "\\qquad", displayText: "\\qquad", desc: "2em 间距" },

  // Lowercase Greek letters
  { text: "\\alpha", displayText: "\\alpha (α)", desc: "小写希腊字母" },
  { text: "\\beta", displayText: "\\beta (β)", desc: "小写希腊字母" },
  { text: "\\gamma", displayText: "\\gamma (γ)", desc: "小写希腊字母" },
  { text: "\\delta", displayText: "\\delta (δ)", desc: "小写希腊字母" },
  { text: "\\epsilon", displayText: "\\epsilon (ϵ)", desc: "小写希腊字母" },
  { text: "\\varepsilon", displayText: "\\varepsilon (ε)", desc: "小写希腊字母" },
  { text: "\\zeta", displayText: "\\zeta (ζ)", desc: "小写希腊字母" },
  { text: "\\eta", displayText: "\\eta (η)", desc: "小写希腊字母" },
  { text: "\\theta", displayText: "\\theta (θ)", desc: "小写希腊字母" },
  { text: "\\vartheta", displayText: "\\vartheta (ϑ)", desc: "小写希腊字母" },
  { text: "\\iota", displayText: "\\iota (ι)", desc: "小写希腊字母" },
  { text: "\\kappa", displayText: "\\kappa (κ)", desc: "小写希腊字母" },
  { text: "\\lambda", displayText: "\\lambda (λ)", desc: "小写希腊字母" },
  { text: "\\mu", displayText: "\\mu (μ)", desc: "小写希腊字母" },
  { text: "\\nu", displayText: "\\nu (ν)", desc: "小写希腊字母" },
  { text: "\\xi", displayText: "\\xi (ξ)", desc: "小写希腊字母" },
  { text: "\\pi", displayText: "\\pi (π)", desc: "小写希腊字母" },
  { text: "\\rho", displayText: "\\rho (ρ)", desc: "小写希腊字母" },
  { text: "\\sigma", displayText: "\\sigma (σ)", desc: "小写希腊字母" },
  { text: "\\tau", displayText: "\\tau (τ)", desc: "小写希腊字母" },
  { text: "\\upsilon", displayText: "\\upsilon (υ)", desc: "小写希腊字母" },
  { text: "\\phi", displayText: "\\phi (ϕ)", desc: "小写希腊字母" },
  { text: "\\varphi", displayText: "\\varphi (φ)", desc: "小写希腊字母" },
  { text: "\\chi", displayText: "\\chi (χ)", desc: "小写希腊字母" },
  { text: "\\psi", displayText: "\\psi (ψ)", desc: "小写希腊字母" },
  { text: "\\omega", displayText: "\\omega (ω)", desc: "小写希腊字母" },

  // Uppercase Greek letters
  { text: "\\Gamma", displayText: "\\Gamma (Γ)", desc: "大写希腊字母" },
  { text: "\\Delta", displayText: "\\Delta (Δ)", desc: "大写希腊字母" },
  { text: "\\Theta", displayText: "\\Theta (Θ)", desc: "大写希腊字母" },
  { text: "\\Lambda", displayText: "\\Lambda (Λ)", desc: "大写希腊字母" },
  { text: "\\Xi", displayText: "\\Xi (Ξ)", desc: "大写希腊字母" },
  { text: "\\Pi", displayText: "\\Pi (Π)", desc: "大写希腊字母" },
  { text: "\\Sigma", displayText: "\\Sigma (Σ)", desc: "大写希腊字母" },
  { text: "\\Upsilon", displayText: "\\Upsilon (Υ)", desc: "大写希腊字母" },
  { text: "\\Phi", displayText: "\\Phi (Φ)", desc: "大写希腊字母" },
  { text: "\\Psi", displayText: "\\Psi (Ψ)", desc: "大写希腊字母" },
  { text: "\\Omega", displayText: "\\Omega (Ω)", desc: "大写希腊字母" },

  // Relations, logic, sets & arrows
  { text: "\\infty", displayText: "\\infty (∞)", desc: "无穷大" },
  { text: "\\times", displayText: "\\times (×)", desc: "乘号" },
  { text: "\\cdot", displayText: "\\cdot (·)", desc: "点乘" },
  { text: "\\dots", displayText: "\\dots (…)", desc: "序列省略号 (n=1,\\dots,N)" },
  { text: "\\cdots", displayText: "\\cdots (⋯)", desc: "居中省略号" },
  { text: "\\ldots", displayText: "\\ldots (…)", desc: "底线省略号" },
  { text: "\\vdots", displayText: "\\vdots (⋮)", desc: "竖向省略号" },
  { text: "\\ddots", displayText: "\\ddots (⋱)", desc: "对角省略号" },
  { text: "\\top", displayText: "\\top (⊤)", desc: "转置符号" },
  { text: "\\mid", displayText: "\\mid (∣)", desc: "条件/分隔竖线" },
  { text: "\\pm", displayText: "\\pm (±)", desc: "正负号" },
  { text: "\\mp", displayText: "\\mp (∓)", desc: "负正号" },
  { text: "\\circ", displayText: "\\circ (∘)", desc: "复合算子" },
  { text: "\\otimes", displayText: "\\otimes (⊗)", desc: "张量积/克罗内克积" },
  { text: "\\oplus", displayText: "\\oplus (⊕)", desc: "直和" },
  { text: "\\leq", displayText: "\\leq (≤)", desc: "小于等于" },
  { text: "\\geq", displayText: "\\geq (≥)", desc: "大于等于" },
  { text: "\\neq", displayText: "\\neq (≠)", desc: "不等于" },
  { text: "\\approx", displayText: "\\approx (≈)", desc: "约等于" },
  { text: "\\equiv", displayText: "\\equiv (≡)", desc: "恒等于" },
  { text: "\\sim", displayText: "\\sim (∼)", desc: "服从分布/相似" },
  { text: "\\propto", displayText: "\\propto (∝)", desc: "正比于" },
  { text: "\\ll", displayText: "\\ll (≪)", desc: "远小于" },
  { text: "\\gg", displayText: "\\gg (≫)", desc: "远大于" },
  { text: "\\in", displayText: "\\in (∈)", desc: "属于" },
  { text: "\\notin", displayText: "\\notin (∉)", desc: "不属于" },
  { text: "\\subset", displayText: "\\subset (⊂)", desc: "真子集" },
  { text: "\\subseteq", displayText: "\\subseteq (⊆)", desc: "子集" },
  { text: "\\cup", displayText: "\\cup (∪)", desc: "并集" },
  { text: "\\cap", displayText: "\\cap (∩)", desc: "交集" },
  { text: "\\emptyset", displayText: "\\emptyset (∅)", desc: "空集" },
  { text: "\\forall", displayText: "\\forall (∀)", desc: "任意" },
  { text: "\\exists", displayText: "\\exists (∃)", desc: "存在" },
  { text: "\\to", displayText: "\\to (→)", desc: "趋于/映射箭头" },
  { text: "\\rightarrow", displayText: "\\rightarrow (→)", desc: "右箭头" },
  { text: "\\leftarrow", displayText: "\\leftarrow (←)", desc: "左箭头" },
  { text: "\\leftrightarrow", displayText: "\\leftrightarrow (↔)", desc: "双向箭头" },
  { text: "\\Rightarrow", displayText: "\\Rightarrow (⇒)", desc: "推出" },
  { text: "\\Leftarrow", displayText: "\\Leftarrow (⇐)", desc: "反推" },
  { text: "\\Leftrightarrow", displayText: "\\Leftrightarrow (⇔)", desc: "等价" },
  { text: "\\mapsto", displayText: "\\mapsto (↦)", desc: "元素映射" }
];

// Standard & Custom LaTeX Environment Names (triggered inside \begin{...})
const LATEX_ENVIRONMENTS = [
  { name: 'equation', desc: '单行编号公式' },
  { name: 'equation*', desc: '单行无编号公式' },
  { name: 'align', desc: '多行对齐公式' },
  { name: 'align*', desc: '多行无编号对齐公式' },
  { name: 'figure', desc: '单栏插图环境' },
  { name: 'figure*', desc: '双栏跨栏插图环境' },
  { name: 'table', desc: '单栏表格环境' },
  { name: 'table*', desc: '双栏跨栏表格环境' },
  { name: 'itemize', desc: '无序列表' },
  { name: 'enumerate', desc: '有序列表' },
  { name: 'cases', desc: '分段函数大括号' },
  { name: 'pmatrix', desc: '圆括号矩阵' },
  { name: 'bmatrix', desc: '方括号矩阵' },
  { name: 'split', desc: '跨行公式拆行' },
  { name: 'gather', desc: '多行居中公式' },
  { name: 'multline', desc: '超长折行公式' },
  { name: 'theorem', desc: '定理环境' },
  { name: 'lemma', desc: '引理环境' },
  { name: 'proposition', desc: '命题环境' },
  { name: 'corollary', desc: '推论环境' },
  { name: 'definition', desc: '定义环境' },
  { name: 'remark', desc: '注记/说明' },
  { name: 'example', desc: '示例环境' },
  { name: 'proof', desc: '证明环境' },
  { name: 'algorithm', desc: '算法浮动环境' },
  { name: 'algorithmic', desc: '伪代码环境' },
  { name: 'abstract', desc: '摘要环境' },
  { name: 'tabular', desc: '表格主体' },
  { name: 'subfigure', desc: '子图环境' },
  { name: 'minipage', desc: '微页排版块' },
  { name: 'center', desc: '居中环境' },
  { name: 'description', desc: '描述列表' },
  { name: 'quote', desc: '引用块' },
  { name: 'verbatim', desc: '原样代码文本' },
  { name: 'frame', desc: '幻灯片页面 (Beamer)' }
];

function collectDocumentEnvironments(cm, skipLine = -1) {
  const seen = new Set(LATEX_ENVIRONMENTS.map(e => e.name));
  const extra = [];
  if (cm && typeof cm.lineCount === 'function' && typeof cm.getLine === 'function') {
    const count = cm.lineCount();
    const re = /(?:\\begin|\\newtheorem)\{([a-zA-Z0-9*_-]+)\}/g;
    for (let i = 0; i < count; i++) {
      if (i === skipLine) continue;
      const lineStr = cm.getLine(i);
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(lineStr)) !== null) {
        const envName = m[1];
        if (envName && !seen.has(envName)) {
          seen.add(envName);
          extra.push({ name: envName, desc: '当前文档已有环境' });
        }
      }
    }
  }
  return LATEX_ENVIRONMENTS.concat(extra);
}

function buildCustomCmdDesc(name, nargs, sourceLabel = '') {
  const low = (name || '').toLowerCase();
  const knownHints = {
    figref: '图交叉引用',
    tabref: '表交叉引用',
    algref: '算法交叉引用',
    secref: '章节交叉引用',
    eqnref: '公式交叉引用',
    eqrefcol: '公式交叉引用',
    rev: '大修修订标注'
  };
  let base = knownHints[low];
  if (!base) {
    base = nargs > 0 ? `自定义命令 (${nargs} 参数)` : '自定义命令';
  }
  return sourceLabel ? `${base} · ${sourceLabel}` : base;
}

function collectDocumentCustomCommands(cm) {
  const customMap = new Map();
  const addEntry = (name, nargs, sourceLabel) => {
    if (!name || name.length < 2) return;
    const countArgs = Math.min(3, Math.max(0, parseInt(nargs, 10) || 0));
    const braces = countArgs > 0 ? '{}'.repeat(countArgs) : '';
    const displayBraces = countArgs > 0 ? '{...}'.repeat(countArgs) : '';
    customMap.set(`\\${name}`, {
      text: `\\${name}${braces}`,
      displayText: `\\${name}${displayBraces}`,
      desc: buildCustomCmdDesc(name, countArgs, sourceLabel),
      cursorOffset: countArgs > 0 ? name.length + 2 : undefined,
      isCustomDocCmd: true
    });
  };

  // 1. Project-wide scanned macros (.tex / .sty / .cls) scoped strictly to currentProjectId
  if (Array.isArray(projectCustomCommands)) {
    for (const c of projectCustomCommands) {
      if (c && c.name) {
        addEntry(c.name, c.nargs || 0, c.source ? `当前项目 (${c.source})` : '当前项目定义');
      }
    }
  }

  // 2. Live unsaved definitions in the active editor buffer override/augment project scan
  if (cm && typeof cm.lineCount === 'function' && typeof cm.getLine === 'function') {
    const count = cm.lineCount();
    const cmdRe = /\\(?:newcommand|renewcommand|providecommand)\*?\{\\([a-zA-Z]+)\}(?:\[(\d+)\])?/g;
    const opRe = /\\DeclareMathOperator\*?\{\\([a-zA-Z]+)\}/g;
    const defRe = /(?:^|[^a-zA-Z\\])\\(?:def|gdef|edef|xdef)\\([a-zA-Z]{2,})((?:#\d)*)/g;

    for (let i = 0; i < count; i++) {
      const rawLine = cm.getLine(i);
      if (!rawLine) continue;
      const lineStr = rawLine.replace(/(^|[^\\])%.*/, '$1');

      cmdRe.lastIndex = 0;
      let m;
      while ((m = cmdRe.exec(lineStr)) !== null) {
        addEntry(m[1], m[2] ? parseInt(m[2], 10) : 0, '本文档定义');
      }

      opRe.lastIndex = 0;
      while ((m = opRe.exec(lineStr)) !== null) {
        if (!customMap.has(`\\${m[1]}`)) addEntry(m[1], 0, '本文档数学算子');
      }

      defRe.lastIndex = 0;
      while ((m = defRe.exec(lineStr)) !== null) {
        const argCount = m[2] ? (m[2].match(/#\d/g) || []).length : 0;
        addEntry(m[1], argCount, '本文档 \\def 宏');
      }
    }
  }
  return Array.from(customMap.values());
}

function extractRefCommandContext(textBefore) {
  if (!textBefore) return null;
  const hyperMatch = textBefore.match(/\\hyperref\[([^\]]*)$/);
  if (hyperMatch) {
    return { cmd: 'hyperref', rawKeys: hyperMatch[1] };
  }
  const m = textBefore.match(/\\([a-zA-Z]+)\*?\{([^}]*)$/);
  if (!m) return null;
  const cmd = m[1];
  const lower = cmd.toLowerCase();
  if (lower === 'href' || lower === 'pdfref') return null;
  const isRefCmd = lower.endsWith('ref') || lower.endsWith('refcol') ||
    ['cref', 'fref', 'tref', 'sref', 'eref', 'aref'].includes(lower);
  if (!isRefCmd) return null;
  return { cmd, rawKeys: m[2] };
}

function extractLatexCommandPrefix(line, ch) {
  const before = (line || '').slice(0, ch);
  // Match a LaTeX \command immediately ending at cursor without crossing preceding '_' or letters (e.g. $R_\text -> \text)
  const cmdMatch = before.match(/(\\[a-zA-Z@]*[*]?)$/);
  if (cmdMatch) {
    const cmd = cmdMatch[1];
    return { prefix: cmd, start: ch - cmd.length };
  }
  let start = ch;
  while (start > 0 && /[a-zA-Z0-9@]/.test(line.charAt(start - 1))) {
    start--;
  }
  return { prefix: line.slice(start, ch), start };
}

let _suppressScrollCursorIntoViewUntil = 0;

/**
 * Preserves the editor viewport position across autocomplete selection when the edited
 * token is already visible, preventing CodeMirror's scrollIntoView/DOM-focus fallback
 * from jumping the line to the top row of the screen.
 */
function preserveScrollDuringHintPick(cm, anchorPos, editFn) {
  if (!cm || typeof cm.getScrollInfo !== 'function' || typeof cm.charCoords !== 'function') {
    editFn();
    return;
  }
  const beforeInfo = cm.getScrollInfo();
  const anchor = { line: anchorPos.line, ch: anchorPos.ch };
  const beforeCoords = cm.charCoords(anchor, 'local');
  const wasVisible = !!(
    beforeInfo &&
    beforeInfo.clientHeight > 0 &&
    beforeCoords &&
    beforeCoords.top >= beforeInfo.top - 2 &&
    beforeCoords.bottom <= beforeInfo.top + beforeInfo.clientHeight + 2
  );

  if (!wasVisible) {
    editFn();
    return;
  }

  const beforeRelY = Math.max(0, beforeCoords.top - beforeInfo.top);
  const beforeLeft = beforeInfo.left || 0;
  _suppressScrollCursorIntoViewUntil = Date.now() + 160;

  editFn();

  const restorePickedViewport = () => {
    const wrapper = typeof cm.getWrapperElement === 'function' ? cm.getWrapperElement() : null;
    if (wrapper && wrapper.scrollTop) {
      wrapper.scrollTop = 0;
    }
    const curInfo = cm.getScrollInfo();
    if (!curInfo || curInfo.clientHeight <= 0) return;

    const lineText = cm.getLine(anchor.line);
    const clampedCh = typeof lineText === 'string' ? Math.min(anchor.ch, lineText.length) : 0;
    const anchorCoords = cm.charCoords({ line: anchor.line, ch: clampedCh }, 'local');
    if (!anchorCoords) return;

    let targetTop = Math.max(0, anchorCoords.top - beforeRelY);
    const cur = cm.getCursor();
    const curCoords = cm.charCoords(cur, 'local');
    if (curCoords && curCoords.bottom > targetTop + curInfo.clientHeight - 8) {
      targetTop = Math.max(0, curCoords.bottom - curInfo.clientHeight + 12);
    }

    if (Math.abs(curInfo.top - targetTop) >= 1) {
      cm.scrollTo(beforeLeft, targetTop);
    }
    if (typeof editor !== 'undefined' && cm === editor && typeof recordLiveEditorAnchorIfStable === 'function') {
      recordLiveEditorAnchorIfStable();
    }
  };

  restorePickedViewport();
  setTimeout(restorePickedViewport, 0);
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(restorePickedViewport);
  }
}

const INCLUDE_GRAPHICS_EXT_RE = /\.(png|jpe?g|pdf|eps|svg|webp|bmp|tif{1,2})$/i;
const INCLUDE_GRAPHICS_CTX_RE = /\\(?:includegraphics|includesvg)(?:\s*\[[^\]]*\])?\s*\{([^}]*)$/;

function getGraphicsContext(textBefore) {
  if (typeof textBefore !== 'string') return null;
  const match = textBefore.match(INCLUDE_GRAPHICS_CTX_RE);
  if (!match) return null;
  const rawInput = match[1].replace(/^\s+/, '');
  const slashIdx = rawInput.lastIndexOf('/');
  const dirPrefix = slashIdx >= 0 ? rawInput.slice(0, slashIdx + 1) : '';
  const query = slashIdx >= 0 ? rawInput.slice(slashIdx + 1) : rawInput;
  return { rawInput, dirPrefix, query };
}

function getMatchingProjectImages(ctx) {
  if (!ctx || !Array.isArray(projectFilesCache) || projectFilesCache.length === 0) return [];
  const dirLower = ctx.dirPrefix.toLowerCase();
  const queryLower = ctx.query.toLowerCase();
  const matches = [];

  for (const f of projectFilesCache) {
    if (!f || f.is_dir || typeof f.path !== 'string') continue;
    if (!INCLUDE_GRAPHICS_EXT_RE.test(f.path)) continue;

    if (dirLower) {
      if (!f.path.toLowerCase().startsWith(dirLower)) continue;
      const rel = f.path.slice(ctx.dirPrefix.length);
      if (!rel) continue;
      if (queryLower && !rel.toLowerCase().includes(queryLower)) continue;
      matches.push({
        text: rel,
        displayText: rel,
        fullPath: f.path,
        desc: ctx.dirPrefix,
        isDirectChild: !rel.includes('/'),
        startsWithQuery: !queryLower || rel.toLowerCase().startsWith(queryLower)
      });
    } else {
      if (queryLower && !f.path.toLowerCase().includes(queryLower)) continue;
      const slashPos = f.path.lastIndexOf('/');
      const folderLabel = slashPos >= 0 ? f.path.slice(0, slashPos + 1) : '根目录';
      const baseName = slashPos >= 0 ? f.path.slice(slashPos + 1) : f.path;
      matches.push({
        text: f.path,
        displayText: f.path,
        fullPath: f.path,
        desc: folderLabel,
        isDirectChild: slashPos < 0,
        startsWithQuery: !queryLower || f.path.toLowerCase().startsWith(queryLower) || baseName.toLowerCase().startsWith(queryLower)
      });
    }
  }

  matches.sort((a, b) => {
    if (a.startsWithQuery !== b.startsWithQuery) return a.startsWithQuery ? -1 : 1;
    if (ctx.dirPrefix && a.isDirectChild !== b.isDirectChild) return a.isDirectChild ? -1 : 1;
    return a.displayText.localeCompare(b.displayText, undefined, { numeric: true, sensitivity: 'base' });
  });
  return matches;
}

function showGraphicsHint(cm) {
  if (!cm || typeof cm.showHint !== 'function') return;
  cm.showHint({
    hint: latexHint,
    completeSingle: false,
    closeCharacters: /[()\[\]{};:>,]/
  });
}

let _graphicsHintTimer = null;
function scheduleGraphicsHintIfInside(cm, delayMs = 20) {
  if (_graphicsHintTimer) clearTimeout(_graphicsHintTimer);
  _graphicsHintTimer = setTimeout(() => {
    _graphicsHintTimer = null;
    if (!cm || cm.state.completionActive || (typeof cm.somethingSelected === 'function' && cm.somethingSelected())) return;
    const cur = cm.getCursor();
    const line = cm.getLine(cur.line) || '';
    const textBefore = line.slice(0, cur.ch);
    const ctx = getGraphicsContext(textBefore);
    if (ctx && getMatchingProjectImages(ctx).length > 0) {
      showGraphicsHint(cm);
    }
  }, delayMs);
}

function withHintTooltipGuard(cm, result) {
  if (!result || typeof CodeMirror === 'undefined' || typeof CodeMirror.on !== 'function') return result;
  CodeMirror.on(result, 'shown', hideMathTooltip);
  CodeMirror.on(result, 'close', () => scheduleMathPreviewUpdate(cm));
  return result;
}

function latexHint(cm) {
  const cur = cm.getCursor();
  const line = cm.getLine(cur.line);
  const textBefore = line.slice(0, cur.ch);

  // 1. Dynamic \cite{...} Citation Autocomplete
  const citeMatch = textBefore.match(/(?:\\cite[a-zA-Z*]*|\\citep|\\citet|\\autocite)\{([^}]*)$/);
  if (citeMatch) {
    const rawKeys = citeMatch[1];
    const lastCommaIdx = rawKeys.lastIndexOf(',');
    const query = (lastCommaIdx >= 0 ? rawKeys.slice(lastCommaIdx + 1) : rawKeys).trimStart();
    const queryLower = query.toLowerCase();
    const fromCh = cur.ch - query.length;

    const matches = [];
    for (const c of projectCitations) {
      const kMatch = c.key && c.key.toLowerCase().includes(queryLower);
      const tMatch = c.title && c.title.toLowerCase().includes(queryLower);
      const aMatch = c.author && c.author.toLowerCase().includes(queryLower);
      if (!query || kMatch || tMatch || aMatch) {
        matches.push({
          text: c.key,
          displayText: c.key,
          citation: c,
          render: function(element, self, data) {
            const wrapper = document.createElement('div');
            wrapper.className = 'cm-hint-row cm-hint-cite';
            const iconSpan = document.createElement('span');
            iconSpan.className = 'cm-hint-icon';
            iconSpan.textContent = '📚';
            const keySpan = document.createElement('span');
            keySpan.className = 'cm-hint-cmd';
            keySpan.textContent = data.text;
            const descSpan = document.createElement('span');
            descSpan.className = 'cm-hint-desc';
            const yr = data.citation.year ? ` (${data.citation.year})` : '';
            const auth = data.citation.author ? data.citation.author.split(' and ')[0] + ' et al.' : '';
            const titleShort = data.citation.title ? (data.citation.title.length > 36 ? data.citation.title.slice(0, 33) + '...' : data.citation.title) : '';
            descSpan.textContent = [auth, yr, titleShort].filter(Boolean).join(' - ');
            wrapper.appendChild(iconSpan);
            wrapper.appendChild(keySpan);
            if (descSpan.textContent) wrapper.appendChild(descSpan);
            element.appendChild(wrapper);
          },
          hint: function(cm, self, data) {
            preserveScrollDuringHintPick(cm, self.from, () => {
              cm.replaceRange(data.text, self.from, self.to, 'complete');
            });
          }
        });
      }
    }
    if (matches.length > 0) {
      return withHintTooltipGuard(cm, {
        list: matches,
        from: CodeMirror.Pos(cur.line, fromCh),
        to: CodeMirror.Pos(cur.line, cur.ch)
      });
    }
  }

  // 2. Dynamic \ref / \figref / \tabref / *ref{...} Label Autocomplete
  const refCtx = extractRefCommandContext(textBefore);
  if (refCtx) {
    const rawKeys = refCtx.rawKeys;
    const cmdLower = refCtx.cmd.toLowerCase();
    const lastCommaIdx = rawKeys.lastIndexOf(',');
    const query = (lastCommaIdx >= 0 ? rawKeys.slice(lastCommaIdx + 1) : rawKeys).trimStart();
    const queryLower = query.toLowerCase();
    const fromCh = cur.ch - query.length;

    const affinityScore = (l) => {
      const key = (l.key || '').toLowerCase();
      const ltype = l.type || '';
      if (cmdLower.includes('fig')) return (ltype.includes('插图') || /^fig[:_-]/.test(key)) ? 0 : 1;
      if (cmdLower.includes('tab')) return (ltype.includes('表格') || /^tab[:_-]|^tbl[:_-]/.test(key)) ? 0 : 1;
      if (cmdLower.includes('eq')) return (ltype.includes('公式') || /^eq[:_-]/.test(key)) ? 0 : 1;
      if (cmdLower.includes('alg')) return /^alg[:_-]/.test(key) ? 0 : 1;
      if (cmdLower.includes('sec')) return (ltype.includes('章节') || /^sec[:_-]/.test(key)) ? 0 : 1;
      return 0;
    };

    const filteredLabels = projectLabels
      .filter(l => !query || l.key.toLowerCase().includes(queryLower))
      .sort((a, b) => affinityScore(a) - affinityScore(b));

    const matches = [];
    for (const l of filteredLabels) {
      matches.push({
        text: l.key,
        displayText: l.key,
        label: l,
        render: function(element, self, data) {
          const wrapper = document.createElement('div');
          wrapper.className = 'cm-hint-row cm-hint-ref';
          const iconSpan = document.createElement('span');
          iconSpan.className = 'cm-hint-icon';
          iconSpan.textContent = data.label.icon || '🏷️';
          const keySpan = document.createElement('span');
          keySpan.className = 'cm-hint-cmd';
          keySpan.textContent = data.text;
          const descSpan = document.createElement('span');
          descSpan.className = 'cm-hint-desc';
          descSpan.textContent = `[${data.label.type}] ${data.label.file}:${data.label.line}`;
          wrapper.appendChild(iconSpan);
          wrapper.appendChild(keySpan);
          wrapper.appendChild(descSpan);
          element.appendChild(wrapper);
        },
        hint: function(cm, self, data) {
          preserveScrollDuringHintPick(cm, self.from, () => {
            cm.replaceRange(data.text, self.from, self.to, 'complete');
          });
        }
      });
    }
    if (matches.length > 0) {
      return withHintTooltipGuard(cm, {
        list: matches,
        from: CodeMirror.Pos(cur.line, fromCh),
        to: CodeMirror.Pos(cur.line, cur.ch)
      });
    }
  }

  // 2.5 Dynamic \includegraphics[...]{...} Project Image Autocomplete
  const graphicsCtx = getGraphicsContext(textBefore);
  if (graphicsCtx) {
    const imgItems = getMatchingProjectImages(graphicsCtx);
    const fromCh = cur.ch - graphicsCtx.query.length;
    if (imgItems.length > 0) {
      const matches = imgItems.map(item => ({
        text: item.text,
        displayText: item.displayText,
        fullPath: item.fullPath,
        desc: item.desc,
        render: function(element, self, data) {
          const wrapper = document.createElement('div');
          wrapper.className = 'cm-hint-row cm-hint-img';
          wrapper.title = data.fullPath;
          const mainSpan = document.createElement('span');
          mainSpan.className = 'cm-hint-main';
          const iconSpan = document.createElement('span');
          iconSpan.className = 'cm-hint-icon';
          iconSpan.textContent = /\.(pdf|eps)$/i.test(data.fullPath) ? '📄' : '🖼️';
          const cmdSpan = document.createElement('span');
          cmdSpan.className = 'cm-hint-cmd';
          cmdSpan.textContent = data.displayText;
          mainSpan.appendChild(iconSpan);
          mainSpan.appendChild(cmdSpan);
          const descSpan = document.createElement('span');
          descSpan.className = 'cm-hint-desc';
          descSpan.textContent = data.desc;
          wrapper.appendChild(mainSpan);
          wrapper.appendChild(descSpan);
          element.appendChild(wrapper);
        },
        hint: function(cm, self, data) {
          preserveScrollDuringHintPick(cm, self.from, () => {
            cm.replaceRange(data.text, self.from, self.to, 'complete');
          });
        }
      }));
      return withHintTooltipGuard(cm, {
        list: matches,
        from: CodeMirror.Pos(cur.line, fromCh),
        to: CodeMirror.Pos(cur.line, cur.ch)
      });
    }
    // Keep completion quiet when user is inside a specific folder path (e.g. {figs/) with no matches
    if (graphicsCtx.dirPrefix) return null;
  }

  // 3. Dynamic \begin{...} Environment Name Autocomplete
  const beginEnvMatch = textBefore.match(/\\begin\{([a-zA-Z0-9*_-]*)$/);
  if (beginEnvMatch) {
    const query = beginEnvMatch[1];
    const queryLower = query.toLowerCase();
    const fromCh = cur.ch - query.length;
    const candidates = collectDocumentEnvironments(cm, cur.line);
    const exactEnvMatches = [];
    const ciEnvMatches = [];

    for (const env of candidates) {
      const isExact = !query || env.name.startsWith(query);
      const isCi = !query || env.name.toLowerCase().startsWith(queryLower);
      if (!isExact && !isCi) continue;
      const entry = {
        text: env.name,
        displayText: env.name,
        desc: env.desc,
        render: function(element, self, data) {
          const wrapper = document.createElement('div');
          wrapper.className = 'cm-hint-row';
          const iconSpan = document.createElement('span');
          iconSpan.className = 'cm-hint-icon';
          iconSpan.textContent = '📦';
          const keySpan = document.createElement('span');
          keySpan.className = 'cm-hint-cmd';
          keySpan.textContent = data.displayText;
          const descSpan = document.createElement('span');
          descSpan.className = 'cm-hint-desc';
          descSpan.textContent = data.desc || '';
          wrapper.appendChild(iconSpan);
          wrapper.appendChild(keySpan);
          if (data.desc) wrapper.appendChild(descSpan);
          element.appendChild(wrapper);
        },
        hint: function(cm, self, data) {
          preserveScrollDuringHintPick(cm, self.from, () => {
            const isMirroredBegin = !!(_activeEnvMirror && self.from.line === _activeEnvMirror.beginLine);
            cm.replaceRange(data.text, self.from, self.to, 'complete');
            if (isMirroredBegin && _activeEnvMirror) {
              const endLine = _activeEnvMirror.endLine;
              const eText = cm.getLine(endLine);
              const eMatch = typeof eText === 'string' ? eText.match(/^(\s*\\end\{)([^{}]*)(\})/) : null;
              if (eMatch && eMatch[2] !== data.text) {
                const startCh = eMatch[1].length;
                const endCh = startCh + eMatch[2].length;
                _activeEnvMirror.lastVal = data.text;
                cm.replaceRange(data.text, { line: endLine, ch: startCh }, { line: endLine, ch: endCh }, 'envMirror');
              }
              const bodyLine = _activeEnvMirror.beginLine + 1;
              const bodyText = cm.getLine(bodyLine);
              _activeEnvMirror = null;
              if (typeof bodyText === 'string') {
                cm.setCursor({ line: bodyLine, ch: bodyText.length }, null, { scroll: false });
                cm.focus();
              }
            }
          });
        }
      };
      if (isExact) exactEnvMatches.push(entry);
      else ciEnvMatches.push(entry);
    }

    const envMatches = exactEnvMatches.concat(ciEnvMatches);
    if (envMatches.length > 0) {
      return withHintTooltipGuard(cm, {
        list: envMatches,
        from: CodeMirror.Pos(cur.line, fromCh),
        to: CodeMirror.Pos(cur.line, cur.ch)
      });
    }
    return null;
  }

  // 4. Standard LaTeX Commands & Environments
  const { prefix, start } = extractLatexCommandPrefix(line, cur.ch);
  if (!prefix || prefix.length < 1) return null;

  const matches = [];
  const lowerPrefix = prefix.toLowerCase();

  const cleanPrefix = prefix.startsWith('\\') ? prefix.slice(1) : prefix;
  const lowerClean = cleanPrefix.toLowerCase();
  const hasUppercase = /[A-Z]/.test(cleanPrefix);

  const exactMatches = [];
  const ciMatches = [];

  const docCustomCommands = collectDocumentCustomCommands(cm);
  const cmdBaseName = (t) => (t || '').replace(/^\\/, '').replace(/[\[{].*$/, '');
  const customByBase = new Map();
  for (const dc of docCustomCommands) {
    customByBase.set(cmdBaseName(dc.text), dc);
  }
  const mergedCommands = [];
  const seenBase = new Set();
  for (const item of LATEX_COMPLETIONS) {
    const base = cmdBaseName(item.text);
    seenBase.add(base);
    if (customByBase.has(base)) {
      const dc = customByBase.get(base);
      mergedCommands.push({ ...item, desc: `${item.desc} · 已在本文件定义` });
    } else {
      mergedCommands.push(item);
    }
  }
  for (const dc of docCustomCommands) {
    const base = cmdBaseName(dc.text);
    if (!seenBase.has(base)) {
      seenBase.add(base);
      mergedCommands.push(dc);
    }
  }

  for (const item of mergedCommands) {
    const cmdName = item.text.startsWith('\\') ? item.text.slice(1) : item.text;
    const isExact = prefix.startsWith('\\')
      ? item.text.startsWith(prefix)
      : cmdName.startsWith(cleanPrefix);
    const isCaseInsensitive = prefix.startsWith('\\')
      ? item.text.toLowerCase().startsWith(lowerPrefix)
      : cmdName.toLowerCase().startsWith(lowerClean);

    if (!isExact && !isCaseInsensitive) continue;

    const hintEntry = {
      text: item.text,
      displayText: item.displayText,
      desc: item.desc,
      cursorOffset: item.cursorOffset,
      customEnvSnippet: !!item.customEnvSnippet,
      render: function(element, self, data) {
        const wrapper = document.createElement('div');
        wrapper.className = 'cm-hint-row';
        const cmdSpan = document.createElement('span');
        cmdSpan.className = 'cm-hint-cmd';
        cmdSpan.textContent = data.displayText || data.text;
        const descSpan = document.createElement('span');
        descSpan.className = 'cm-hint-desc';
        descSpan.textContent = data.desc || '';
        wrapper.appendChild(cmdSpan);
        if (data.desc) wrapper.appendChild(descSpan);
        element.appendChild(wrapper);
      },
      hint: function(cm, self, data) {
        preserveScrollDuringHintPick(cm, self.from, () => {
          let insertText = data.text;
          let offset = data.cursorOffset;
          const lineText = cm.getLine(self.from.line) || '';
          const beforeMatch = lineText.slice(0, self.from.ch);
          if (insertText.includes('\n') && /^\s*$/.test(beforeMatch) && beforeMatch.length > 0) {
            const lines = insertText.split('\n');
            insertText = lines.map((l, idx) => (idx === 0 ? l : beforeMatch + l)).join('\n');
          }
          cm.replaceRange(insertText, self.from, self.to, 'complete');
          if (offset) {
            const pre = data.text.slice(0, offset).split('\n');
            const targetLine = self.from.line + pre.length - 1;
            const extraIndent = (pre.length > 1 && /^\s*$/.test(beforeMatch)) ? beforeMatch.length : 0;
            const targetCh = pre.length === 1 ? self.from.ch + pre[0].length : extraIndent + pre[pre.length - 1].length;
            cm.setCursor({ line: targetLine, ch: targetCh }, null, { scroll: false });
          }
          if (data.customEnvSnippet) {
            _activeEnvMirror = {
              beginLine: self.from.line,
              endLine: self.from.line + 2,
              lastVal: ''
            };
            setTimeout(() => {
              if (cm && !cm.state.completionActive && typeof cm.showHint === 'function') {
                cm.showHint({ hint: latexHint, completeSingle: false });
              }
            }, 20);
          } else {
            scheduleGraphicsHintIfInside(cm, 20);
            const curAfter = cm.getCursor();
            const textAfter = (cm.getLine(curAfter.line) || '').slice(0, curAfter.ch);
            if (extractRefCommandContext(textAfter) || /(?:\\cite[a-zA-Z*]*|\\citep|\\citet|\\autocite)\{[^}]*$/.test(textAfter)) {
              setTimeout(() => {
                if (cm && !cm.state.completionActive && typeof cm.showHint === 'function') {
                  cm.showHint({ hint: latexHint, completeSingle: false });
                }
              }, 20);
            }
          }
        });
      }
    };

    if (isExact) exactMatches.push(hintEntry);
    else ciMatches.push(hintEntry);
  }

  // If user explicitly typed uppercase (e.g. \Delta, \Gamma, \Cref) and exact-case candidates exist,
  // do NOT offer lowercase \delta/\gamma/\cref that would overwrite the intended capitalization.
  const ordered = (hasUppercase && exactMatches.length > 0)
    ? exactMatches
    : exactMatches.concat(ciMatches);
  for (const m of ordered) matches.push(m);

  // Also include document words if not starting with \ and length >= 3
  if (!prefix.startsWith('\\') && prefix.length >= 3 && CodeMirror.hint && CodeMirror.hint.anyword) {
    const anywordResult = CodeMirror.hint.anyword(cm);
    if (anywordResult && anywordResult.list) {
      for (const w of anywordResult.list) {
        if (!matches.some(m => m.text === w)) {
          matches.push({
            text: w,
            displayText: w,
            hint: function(cm, self, data) {
              preserveScrollDuringHintPick(cm, self.from, () => {
                cm.replaceRange(data.text, self.from, self.to, 'complete');
              });
            }
          });
        }
      }
    }
  }

  if (matches.length === 0) return null;

  return withHintTooltipGuard(cm, {
    list: matches,
    from: CodeMirror.Pos(cur.line, start),
    to: CodeMirror.Pos(cur.line, cur.ch)
  });
}

// --- 2. Initialize Code Editor ---
function initEditor() {
  const textarea = document.getElementById('code-editor');
  if (typeof CodeMirror !== 'undefined') {
    editor = CodeMirror.fromTextArea(textarea, {
      mode: 'stex',
      lineNumbers: true,
      foldGutter: true,
      gutters: ["CodeMirror-linenumbers", "CodeMirror-foldgutter"],
      matchBrackets: true,
      autoCloseBrackets: true,
      theme: 'eclipse',
      lineWrapping: true,
      tabSize: 2,
      indentWithTabs: false,
      extraKeys: {
        'Ctrl-Z': function(cm) { cm.undo(); },
        'Cmd-Z': function(cm) { cm.undo(); },
        'Ctrl-Y': function(cm) { cm.redo(); },
        'Cmd-Y': function(cm) { cm.redo(); },
        'Shift-Ctrl-Z': function(cm) { cm.redo(); },
        'Shift-Cmd-Z': function(cm) { cm.redo(); },
        'Ctrl-Q': function(cm) { cm.foldCode(cm.getCursor()); },
        'Cmd-Q': function(cm) { cm.foldCode(cm.getCursor()); },
        'Ctrl-S': function() { triggerCompile(true); },
        'Cmd-S': function() { triggerCompile(true); },
        'Ctrl-Enter': function() { triggerCompile(true); },
        'Ctrl-Space': function(cm) { cm.showHint({ hint: latexHint, completeSingle: false }); },
        'Alt-/': function(cm) { cm.showHint({ hint: latexHint, completeSingle: false }); },
        'Ctrl-/': function(cm) { toggleComment(cm); },
        'Cmd-/': function(cm) { toggleComment(cm); },
        'Ctrl-B': function(cm) { formatBold(cm); },
        'Cmd-B': function(cm) { formatBold(cm); },
        'Ctrl-I': function(cm) { formatItalic(cm); },
        'Cmd-I': function(cm) { formatItalic(cm); },
        'Ctrl-U': function(cm) { formatUnderline(cm); },
        'Cmd-U': function(cm) { formatUnderline(cm); },
        'Shift-Ctrl-C': function(cm) { formatCode(cm); },
        'Shift-Cmd-C': function(cm) { formatCode(cm); },
        'Shift-Ctrl-M': function(cm) { formatInlineMath(cm); },
        'Shift-Cmd-M': function(cm) { formatInlineMath(cm); },
        'Shift-Ctrl-E': function(cm) { formatEquation(cm); },
        'Shift-Cmd-E': function(cm) { formatEquation(cm); },
        'Enter': function(cm) { handleSmartEnter(cm); },
        "'$'": function(cm) { if (!handleAutoSurround(cm, '$', '$')) return CodeMirror.Pass; },
        "'\"'": function(cm) { if (!handleAutoSurround(cm, "``", "''")) return CodeMirror.Pass; },
        "'{'": function(cm) { if (!handleAutoSurround(cm, '{', '}')) return CodeMirror.Pass; },
        "'('": function(cm) { if (!handleAutoSurround(cm, '(', ')')) return CodeMirror.Pass; },
        "'['": function(cm) { if (!handleAutoSurround(cm, '[', ']')) return CodeMirror.Pass; },
        'Ctrl-F': function(cm) { openSearchBar(false); },
        'Cmd-F': function(cm) { openSearchBar(false); },
        'Ctrl-H': function(cm) { openSearchBar(true); },
        'Cmd-H': function(cm) { openSearchBar(true); },
        'Ctrl-J': function(cm) { triggerSyncTeXForward(); },
        'Cmd-J': function(cm) { triggerSyncTeXForward(); },
        'Esc': function(cm) { closeSearchBar(); hideMathTooltip(); }
      }
    });

    const cmWrapper = editor.getWrapperElement();
    if (cmWrapper) {
      cmWrapper.setAttribute('data-ms-editor', 'false');
      cmWrapper.setAttribute('spellcheck', 'false');
      cmWrapper.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showEditorContextMenu(e);
      });
    }
    const cmInputField = editor.getInputField();
    if (cmInputField) {
      cmInputField.setAttribute('data-ms-editor', 'false');
      cmInputField.setAttribute('spellcheck', 'false');
    }

    editor.on('inputRead', (cm, change) => {
      // Trigger autocomplete when typing \ or letters, or inside \cite{ / \ref{
      if (change.origin === '+input') {
        const cur = cm.getCursor();
        const line = cm.getLine(cur.line);
        const textBefore = line.slice(0, cur.ch);

        // Immediate trigger inside \includegraphics{, \cite{, \ref{, or \begin{
        if (getGraphicsContext(textBefore)) {
          if (!cm.state.completionActive && typeof cm.showHint === 'function') {
            showGraphicsHint(cm);
            return;
          }
        }
        if (/(?:\\cite[a-zA-Z*]*|\\citep|\\citet|\\autocite)\{[^}]*$/.test(textBefore) ||
            extractRefCommandContext(textBefore) ||
            /\\begin\{[a-zA-Z0-9*_-]*$/.test(textBefore)) {
          if (!cm.state.completionActive && typeof cm.showHint === 'function') {
            cm.showHint({ hint: latexHint, completeSingle: false });
            return;
          }
        }

        const { prefix } = extractLatexCommandPrefix(line, cur.ch);
        if (prefix.startsWith('\\') && prefix.length >= 2) {
          if (!cm.state.completionActive && typeof cm.showHint === 'function') {
            cm.showHint({ hint: latexHint, completeSingle: false });
          }
        }
      }
    });

    editor.on('change', (cm, changeObj) => {
      setTimeout(updateUndoRedoButtons, 0);
      if (isSwitchingFile || (changeObj && changeObj.origin === 'setValue')) {
        return;
      }
      if (_activeEnvMirror && (!changeObj || changeObj.origin !== 'envMirror')) {
        const cur = cm.getCursor();
        if (cur.line === _activeEnvMirror.beginLine) {
          const bText = cm.getLine(_activeEnvMirror.beginLine) || '';
          const eText = cm.getLine(_activeEnvMirror.endLine);
          const bMatch = bText.match(/\\begin\{([^{}]*)\}/);
          const eMatch = typeof eText === 'string' ? eText.match(/^(\s*\\end\{)([^{}]*)(\})/) : null;
          if (bMatch && eMatch && eMatch[2] === _activeEnvMirror.lastVal && bMatch[1] !== _activeEnvMirror.lastVal) {
            const newName = bMatch[1];
            const startCh = eMatch[1].length;
            const endCh = startCh + eMatch[2].length;
            _activeEnvMirror.lastVal = newName;
            cm.replaceRange(newName, { line: _activeEnvMirror.endLine, ch: startCh }, { line: _activeEnvMirror.endLine, ch: endCh }, 'envMirror');
          } else if (!bMatch) {
            _activeEnvMirror = null;
          }
        }
      }
      onCodeChanged();
      scheduleMathPreviewUpdate(editor);
      recordLiveEditorAnchorIfStable();
      if (changeObj && (changeObj.origin === '+delete' || changeObj.origin === 'cut')) {
        scheduleGraphicsHintIfInside(cm, 20);
      }
    });

    editor.on('cursorActivity', (cm) => {
      if (_activeEnvMirror && cm.getCursor().line !== _activeEnvMirror.beginLine) {
        _activeEnvMirror = null;
      }
      scheduleMathPreviewUpdate(editor);
      recordLiveEditorAnchorIfStable();
    });

    editor.on('scroll', () => {
      positionMathTooltip(editor);
      recordLiveEditorAnchorIfStable();
    });

    editor.on('scrollCursorIntoView', (cm, e) => {
      if (Date.now() < _suppressScrollCursorIntoViewUntil && e && typeof e.preventDefault === 'function') {
        e.preventDefault();
      }
    });

    // Guard against browser-level width reflows (e.g. Windows Snap, window resize, banner wrap)
    const editorWrapForRo = document.getElementById('editor-wrapper') || cmWrapper;
    if (editorWrapForRo && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (!editor || currentViewMode === 'paper' || isSwitchingFile || isSwitchingProject) return;
        const w = editorWrapForRo.clientWidth;
        if (w <= 0) return;
        if (_lastAnchorEditorWidth > 0 && Math.abs(w - _lastAnchorEditorWidth) >= 2) {
          const anchor = _liveEditorAnchor || _savedEditorScrollAnchor;
          if (anchor) {
            refreshEditorPreservingScroll(anchor, [0, 80]);
          } else {
            _lastAnchorEditorWidth = w;
          }
        } else if (_lastAnchorEditorWidth === 0) {
          _lastAnchorEditorWidth = w;
          recordLiveEditorAnchorIfStable();
        }
      });
      ro.observe(editorWrapForRo);
    }

    // Overleaf-style Double Click in Source -> Jump to PDF and Pulse Highlight
    const onSourceDblClick = () => {
      setTimeout(() => {
        if (editor && typeof editor.getCursor === 'function') {
          const cur = editor.getCursor();
          triggerSyncTeXForward(cur.line + 1);
        }
      }, 30);
    };
    editor.getWrapperElement().addEventListener('dblclick', onSourceDblClick);
    window.editor = editor;
  } else {
    // Basic textarea fallback
    editor = {
      getValue: () => textarea.value,
      setValue: (v) => { textarea.value = v; },
      setCursor: () => {},
      focus: () => textarea.focus()
    };
    textarea.addEventListener('input', onCodeChanged);
    textarea.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        triggerCompile(true);
      }
    });
  }
}

let autoSnapshotTimer = null;
let lastSnapshotContent = '';
let lastSnapshotTimestamp = 0;
const AUTO_SNAPSHOT_IDLE_DELAY = 45000; // 45 seconds idle after typing
const AUTO_SNAPSHOT_MAX_INTERVAL = 180000; // 3 minutes maximum interval while continuously typing

function scheduleAutoEditSnapshot() {
  if (!currentProjectId || !editor || isSwitchingProject || isSwitchingFile || !isEditableFile(currentActiveFile)) return;
  const currentContent = editor.getValue();
  if (!currentContent || currentContent === lastSnapshotContent) return;

  const now = Date.now();
  // If user has been continuously editing for 3 minutes without pause
  if (lastSnapshotTimestamp && (now - lastSnapshotTimestamp >= AUTO_SNAPSHOT_MAX_INTERVAL)) {
    triggerAutoEditSnapshot();
    return;
  }

  // Debounce for 45s idle pause
  if (autoSnapshotTimer) clearTimeout(autoSnapshotTimer);
  autoSnapshotTimer = setTimeout(() => {
    triggerAutoEditSnapshot();
  }, AUTO_SNAPSHOT_IDLE_DELAY);
}

async function triggerAutoEditSnapshot() {
  if (!currentProjectId || !editor || isSwitchingProject || isSwitchingFile || !isEditableFile(currentActiveFile)) return;
  const currentContent = editor.getValue();
  if (!currentContent || currentContent === lastSnapshotContent) return;

  lastSnapshotContent = currentContent;
  lastSnapshotTimestamp = Date.now();

  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const fileName = currentActiveFile ? currentActiveFile.split('/').pop() : 'main.tex';

  try {
    const res = await fetch(`/api/projects/${currentProjectId}/history/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        comment: `📝 自动编辑工作底稿 (${fileName} ${timeStr})`,
        starred: false
      })
    });
    const data = await res.json();
    if (data.success) {
      const historyView = document.getElementById('view-history');
      if (historyView && !historyView.classList.contains('hidden')) {
        loadProjectHistory();
      }
    }
  } catch (err) {
    console.warn('Auto edit snapshot error:', err);
  }
}

function onCodeChanged() {
  setSaveStatus('saving');

  // Save to browser localStorage immediately (zero-loss safety net)
  if (currentProjectId && editor && isEditableFile(currentActiveFile)) {
    try {
      localStorage.setItem(`draft_${currentProjectId}_${currentActiveFile}`, editor.getValue());
    } catch (e) {}
  }

  // Debounced auto-save to local disk (300ms)
  if (isEditableFile(currentActiveFile)) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(saveContent, 300);
  }

  // Automatic edit timeline checkpoint (45s idle / 3min continuous)
  scheduleAutoEditSnapshot();

  // Debounced outline update (400ms)
  clearTimeout(window._outlineTimer);
  window._outlineTimer = setTimeout(updateOutline, 400);

  // Debounced engine requirement check (900ms) for .tex files
  if (currentActiveFile && currentActiveFile.toLowerCase().endsWith('.tex')) {
    clearTimeout(window._engineCheckTimer);
    window._engineCheckTimer = setTimeout(checkProjectEngineNeed, 900);
  }

  // Debounced auto-compile (2500ms - silky smooth typing)
  if (autoCompileEnabled) {
    clearTimeout(compileDebounceTimer);
    compileDebounceTimer = setTimeout(() => {
      triggerCompile(false);
    }, 2500);
  }
}

let allProjectsCache = [];

// --- 3. API Communication ---
async function loadProjects() {
  try {
    const res = await fetch('/api/projects');
    const data = await res.json();
    allProjectsCache = data.projects || [];
    renderProjects(allProjectsCache);
    
    const urlParams = new URLSearchParams(window.location.search);
    const targetProjId = urlParams.get('project');
    const targetProj = targetProjId ? allProjectsCache.find(p => p.id === targetProjId) : null;

    if (targetProj && !currentProjectId) {
      await selectProject(targetProj.id, targetProj);
    } else if (allProjectsCache.length > 0 && !currentProjectId) {
      await selectProject(allProjectsCache[0].id, allProjectsCache[0]);
    }
  } catch (err) {
    console.error('Failed to load projects:', err);
  }
}

function renderProjects(projects) {
  projectsList.innerHTML = '';
  projects.forEach(p => {
    const item = document.createElement('div');
    item.className = `project-item ${p.id === currentProjectId ? 'active' : ''}`;
    
    const isChinese = p.language === 'chinese';
    const flag = isChinese ? '🇨🇳' : '🇬🇧';
    const langLabel = isChinese ? '中文' : '英文';

    item.innerHTML = `
      <div class="project-meta">
        <span class="project-name">${flag} ${escapeHtml(p.name)}</span>
        <span class="project-sub">${langLabel} • ${p.updated_at || '刚刚'}</span>
      </div>
      <button class="btn-delete-proj" title="彻底删除该项目与缓存" data-id="${p.id}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
      </button>
    `;

    item.addEventListener('click', async (e) => {
      if (e.target.closest('.btn-delete-proj')) return;
      await selectProject(p.id, p);
    });

    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      showProjectContextMenu(e, p);
    });

    const deleteBtn = item.querySelector('.btn-delete-proj');
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      confirmDeleteProject(p.id, p.name);
    });

    projectsList.appendChild(item);
  });
}

// --- Global Custom Context Menus & Quick Toast ---
let activeContextProject = null;
let activeContextFile = null;

function positionContextMenu(menu, x, y, width = 200, height = 220) {
  if (x + width > window.innerWidth) x = window.innerWidth - width - 8;
  if (y + height > window.innerHeight) y = window.innerHeight - height - 8;
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
}

function hideAllCustomContextMenus() {
  const pMenu = document.getElementById('project-context-menu');
  if (pMenu) pMenu.classList.add('hidden');
  const fMenu = document.getElementById('filetree-context-menu');
  if (fMenu) fMenu.classList.add('hidden');
  const eMenu = document.getElementById('editor-context-menu');
  if (eMenu) eMenu.classList.add('hidden');
  activeContextProject = null;
  activeContextFile = null;
}

function showQuickToast(msg) {
  const toast = document.getElementById('quick-toast');
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.add('show');
  setTimeout(() => {
    toast.classList.remove('show');
  }, 2200);
}

// 1. Project Context Menu
function showProjectContextMenu(e, project) {
  hideAllCustomContextMenus();
  activeContextProject = project;
  const menu = document.getElementById('project-context-menu');
  if (!menu) return;
  menu.classList.remove('hidden');
  positionContextMenu(menu, e.clientX, e.clientY, 190, 205);
}

async function renameProjectInternal(projectId, newName) {
  if (!projectId || !newName) return;
  try {
    const res = await fetch(`/api/projects/${projectId}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newName })
    });
    const data = await res.json();
    if (data.success) {
      if (currentProjectMeta && currentProjectMeta.id === projectId) {
        currentProjectMeta.name = newName;
        const titleEl = document.getElementById('current-project-title');
        if (titleEl) {
          titleEl.textContent = newName;
          titleEl.style.display = '';
        }
        document.title = `${newName} - PaperLeaf 本地学术工作台`;
      }
      const proj = allProjectsCache.find(p => p.id === projectId);
      if (proj) proj.name = newName;
      renderProjects(allProjectsCache);
      showQuickToast(`✓ 项目已重命名: ${newName}`);
    } else {
      alert('重命名失败: ' + (data.error || '未知错误'));
      if (currentProjectMeta) {
        const titleEl = document.getElementById('current-project-title');
        if (titleEl) titleEl.style.display = '';
      }
    }
  } catch (err) {
    alert('重命名异常: ' + err);
  }
}

function initProjectContextMenu() {
  const ctxCopyName = document.getElementById('ctx-copy-name');
  if (ctxCopyName) {
    ctxCopyName.addEventListener('click', () => {
      if (activeContextProject && activeContextProject.name) {
        const textToCopy = activeContextProject.name;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(textToCopy).then(() => {
            showQuickToast(`✓ 已复制项目名称: ${textToCopy}`);
          }).catch(() => fallbackCopy(textToCopy));
        } else {
          fallbackCopy(textToCopy);
        }
      }
      hideAllCustomContextMenus();
    });
  }

  const ctxRenameProject = document.getElementById('ctx-rename-project');
  if (ctxRenameProject) {
    ctxRenameProject.addEventListener('click', async () => {
      if (activeContextProject) {
        const p = activeContextProject;
        hideAllCustomContextMenus();
        const newName = prompt('重命名项目：', p.name);
        if (newName && newName.trim() && newName.trim() !== p.name) {
          await renameProjectInternal(p.id, newName.trim());
        }
      }
    });
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showQuickToast(`✓ 已复制项目名称: ${text}`);
    } catch (e) {
      showQuickToast('复制失败，请手动选择复制');
    }
    document.body.removeChild(ta);
  }

  const ctxOpenProject = document.getElementById('ctx-open-project');
  if (ctxOpenProject) {
    ctxOpenProject.addEventListener('click', async () => {
      if (activeContextProject) {
        const p = activeContextProject;
        hideAllCustomContextMenus();
        await selectProject(p.id, p);
      }
    });
  }

  const ctxExportZip = document.getElementById('ctx-export-zip');
  if (ctxExportZip) {
    ctxExportZip.addEventListener('click', () => {
      if (activeContextProject) {
        const p = activeContextProject;
        hideAllCustomContextMenus();
        if (typeof window.openExportModal === 'function') {
          window.openExportModal(p.id);
        } else {
          window.location.href = `/api/projects/${p.id}/export_zip`;
        }
      }
    });
  }

  const ctxDeleteProject = document.getElementById('ctx-delete-project');
  if (ctxDeleteProject) {
    ctxDeleteProject.addEventListener('click', () => {
      if (activeContextProject) {
        const p = activeContextProject;
        hideAllCustomContextMenus();
        confirmDeleteProject(p.id, p.name);
      }
    });
  }
}

// 2. Project Title Left-Click Inline Rename
function initProjectTitleInlineRename() {
  const titleEl = document.getElementById('current-project-title');
  if (!titleEl) return;
  titleEl.title = '点击重命名当前项目';

  titleEl.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentProjectId) return;
    const currentName = (currentProjectMeta && currentProjectMeta.name) ? currentProjectMeta.name : titleEl.textContent.trim();
    if (titleEl.style.display === 'none') return;
    
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'project-title-input';
    input.value = currentName;
    input.spellcheck = false;

    let isFinished = false;
    const finishRename = async (save) => {
      if (isFinished) return;
      isFinished = true;
      const newName = input.value.trim();
      if (input.parentNode) input.parentNode.removeChild(input);
      titleEl.style.display = '';
      if (save && newName && newName !== currentName) {
        await renameProjectInternal(currentProjectId, newName);
      }
    };

    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        finishRename(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        finishRename(false);
      }
    });

    input.addEventListener('blur', () => {
      finishRename(true);
    });

    titleEl.style.display = 'none';
    titleEl.parentNode.insertBefore(input, titleEl.nextSibling);
    input.focus();
    input.select();
  });
}

// 3. File Tree Custom Context Menu
function showFileTreeContextMenu(e, fileItem) {
  hideAllCustomContextMenus();
  activeContextFile = fileItem;
  const menu = document.getElementById('filetree-context-menu');
  if (!menu) return;

  const isDir = Boolean(fileItem.is_dir);
  const isTex = !isDir && fileItem.path.toLowerCase().endsWith('.tex');

  const btnRename = document.getElementById('ctx-tree-rename');
  const btnDownload = document.getElementById('ctx-tree-download');
  const btnDownloadZip = document.getElementById('ctx-tree-download-zip');
  const btnSetRoot = document.getElementById('ctx-tree-set-root');
  const btnNewFile = document.getElementById('ctx-tree-new-file');
  const btnUpload = document.getElementById('ctx-tree-upload');
  const btnCopyPath = document.getElementById('ctx-tree-copy-path');
  const btnCopyAbsPath = document.getElementById('ctx-tree-copy-abs-path');
  const btnDelete = document.getElementById('ctx-tree-delete');

  if (btnRename) btnRename.style.display = 'flex';
  if (btnCopyPath) btnCopyPath.style.display = 'flex';
  if (btnCopyAbsPath) btnCopyAbsPath.style.display = 'flex';
  if (btnDelete) btnDelete.style.display = 'flex';

  if (isDir) {
    if (btnDownload) btnDownload.style.display = 'none';
    if (btnSetRoot) btnSetRoot.style.display = 'none';
    if (btnDownloadZip) btnDownloadZip.style.display = 'flex';
    if (btnNewFile) btnNewFile.style.display = 'flex';
    if (btnUpload) btnUpload.style.display = 'flex';
  } else {
    if (btnDownload) btnDownload.style.display = 'flex';
    if (btnSetRoot) btnSetRoot.style.display = isTex ? 'flex' : 'none';
    if (btnDownloadZip) btnDownloadZip.style.display = 'none';
    if (btnNewFile) btnNewFile.style.display = 'none';
    if (btnUpload) btnUpload.style.display = 'none';
  }

  menu.classList.remove('hidden');
  positionContextMenu(menu, e.clientX, e.clientY, 210, isDir ? 260 : 230);
}

function initFileTreeContextMenu() {
  const btnRename = document.getElementById('ctx-tree-rename');
  if (btnRename) {
    btnRename.addEventListener('click', async () => {
      if (!activeContextFile || !currentProjectId) return;
      const f = activeContextFile;
      hideAllCustomContextMenus();
      const newName = prompt(`重命名【${f.name}】：`, f.name);
      if (!newName || !newName.trim() || newName.trim() === f.name) return;
      try {
        const res = await fetch(`/api/projects/${currentProjectId}/rename_file`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ old_path: f.path, new_name: newName.trim() })
        });
        const data = await res.json();
        if (data.success) {
          if (currentActiveFile === f.path) {
            currentActiveFile = data.new_path;
            const fileNameHeader = document.querySelector('.pane-header .file-name');
            if (fileNameHeader) fileNameHeader.textContent = `📄 ${data.new_path}`;
          }
          openEditorTabs = openEditorTabs.map(p => p === f.path ? data.new_path : p);
          renderEditorTabs();
          await loadFileTree();
          showQuickToast(`✓ 已重命名为: ${newName.trim()}`);
        } else {
          alert('重命名失败: ' + (data.error || '未知错误'));
        }
      } catch (err) {
        alert('重命名异常: ' + err);
      }
    });
  }

  const btnDownload = document.getElementById('ctx-tree-download');
  if (btnDownload) {
    btnDownload.addEventListener('click', () => {
      if (activeContextFile && !activeContextFile.is_dir) {
        const p = activeContextFile.path;
        hideAllCustomContextMenus();
        downloadProjectFile(p);
      }
    });
  }

  const btnDownloadZip = document.getElementById('ctx-tree-download-zip');
  if (btnDownloadZip) {
    btnDownloadZip.addEventListener('click', () => {
      if (activeContextFile && activeContextFile.is_dir) {
        const p = activeContextFile.path;
        hideAllCustomContextMenus();
        downloadProjectFolder(p);
      }
    });
  }

  const btnSetRoot = document.getElementById('ctx-tree-set-root');
  if (btnSetRoot) {
    btnSetRoot.addEventListener('click', async () => {
      if (!activeContextFile || !currentProjectId) return;
      const targetRel = activeContextFile.path;
      hideAllCustomContextMenus();
      try {
        const res = await fetch(`/api/projects/${currentProjectId}/set_root_document`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ root_document: targetRel })
        });
        const data = await res.json();
        if (data.success) {
          if (currentProjectMeta) currentProjectMeta.root_document = targetRel;
          const cachedProj = allProjectsCache.find(p => p.id === currentProjectId);
          if (cachedProj) cachedProj.root_document = targetRel;
          await loadFileTree();
          triggerCompile(true);
          showQuickToast(`✓ 已设为主编译文档: ${targetRel}`);
        } else {
          alert('设置主文档失败: ' + (data.error || '未知错误'));
        }
      } catch (err) {
        alert('设置主文档异常: ' + err);
      }
    });
  }

  const btnNewFile = document.getElementById('ctx-tree-new-file');
  if (btnNewFile) {
    btnNewFile.addEventListener('click', async () => {
      if (!activeContextFile || !activeContextFile.is_dir) return;
      const folderPath = activeContextFile.path;
      hideAllCustomContextMenus();
      const fileName = prompt(`在文件夹【${folderPath}】中新建文件：`);
      if (!fileName || !fileName.trim()) return;
      const targetRel = `${folderPath}/${fileName.trim()}`;
      try {
        const res = await fetch(`/api/projects/${currentProjectId}/create_file`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: targetRel })
        });
        const data = await res.json();
        if (data.success) {
          if (collapsedFolders.has(folderPath)) {
            collapsedFolders.delete(folderPath);
            saveCollapsedFolders();
          }
          await loadFileTree();
          await switchActiveFile(targetRel);
        } else {
          alert('新建文件失败: ' + (data.error || '未知错误'));
        }
      } catch (err) {
        alert('新建文件异常: ' + err);
      }
    });
  }

  const btnUpload = document.getElementById('ctx-tree-upload');
  if (btnUpload) {
    btnUpload.addEventListener('click', () => {
      if (!activeContextFile || !activeContextFile.is_dir) return;
      const folderPath = activeContextFile.path;
      hideAllCustomContextMenus();
      if (collapsedFolders.has(folderPath)) {
        collapsedFolders.delete(folderPath);
        saveCollapsedFolders();
        updateFileTreeVisibility();
      }
      currentUploadTargetDir = folderPath;
      const inputUpload = document.getElementById('input-tree-upload');
      if (inputUpload) {
        inputUpload.value = '';
        inputUpload.click();
      }
    });
  }

  const btnCopyPath = document.getElementById('ctx-tree-copy-path');
  if (btnCopyPath) {
    btnCopyPath.addEventListener('click', () => {
      if (activeContextFile) {
        const p = activeContextFile.path;
        hideAllCustomContextMenus();
        navigator.clipboard.writeText(p).then(() => {
          showQuickToast(`✓ 已复制相对路径: ${p}`);
        }).catch(() => {
          showQuickToast(`✓ 路径: ${p}`);
        });
      }
    });
  }

  const copyPlainTextFallback = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) return true;
      } catch (_) {}
      return false;
    }
  };

  const resolveAbsoluteTreePath = async (fileItem) => {
    if (!fileItem || !fileItem.path) return '';
    if (fileItem.abs_path) return fileItem.abs_path;
    let baseDir = currentProjectDiskDir;
    if (!baseDir) {
      if (!cachedProjectsRootDir) {
        try {
          const res = await fetch('/api/system/info');
          const info = await res.json();
          if (info && info.projects_dir) cachedProjectsRootDir = info.projects_dir;
        } catch (e) {}
      }
      if (cachedProjectsRootDir && currentProjectId) {
        const sep = cachedProjectsRootDir.includes('\\') ? '\\' : '/';
        baseDir = `${cachedProjectsRootDir.replace(/[\\/]+$/, '')}${sep}${currentProjectId}`;
      }
    }
    if (!baseDir) return fileItem.path;
    const sep = baseDir.includes('\\') ? '\\' : '/';
    const relNative = fileItem.path.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep);
    return `${baseDir.replace(/[\\/]+$/, '')}${sep}${relNative}`;
  };

  const btnCopyAbsPath = document.getElementById('ctx-tree-copy-abs-path');
  if (btnCopyAbsPath) {
    btnCopyAbsPath.addEventListener('click', async () => {
      if (!activeContextFile) return;
      const f = activeContextFile;
      hideAllCustomContextMenus();
      const absPath = await resolveAbsoluteTreePath(f);
      const copied = await copyPlainTextFallback(absPath);
      if (copied) {
        showQuickToast(`✓ 已复制绝对路径: ${absPath}`);
      } else {
        prompt('请按 Ctrl+C 复制绝对路径：', absPath);
      }
    });
  }

  const btnDelete = document.getElementById('ctx-tree-delete');
  if (btnDelete) {
    btnDelete.addEventListener('click', async () => {
      if (!activeContextFile) return;
      const f = activeContextFile;
      hideAllCustomContextMenus();
      const typeLabel = f.is_dir ? '文件夹及其内部所有内容' : '文件';
      if (confirm(`确定要彻底删除该${typeLabel}【${f.name}】吗？不可撤销！`)) {
        await deleteProjectFile(f.path);
      }
    });
  }
}

// 4. Code Editor Custom Context Menu
function showEditorContextMenu(e) {
  hideAllCustomContextMenus();
  const menu = document.getElementById('editor-context-menu');
  if (!menu || !editor) return;

  const hasSelection = editor.somethingSelected();
  const btnBold = document.getElementById('ctx-edit-bold');
  const btnItalic = document.getElementById('ctx-edit-italic');
  const btnMath = document.getElementById('ctx-edit-math');
  const btnCut = document.getElementById('ctx-edit-cut');
  const btnCopy = document.getElementById('ctx-edit-copy');
  const btnPaste = document.getElementById('ctx-edit-paste');
  const divFormat = document.getElementById('ctx-edit-div-format');
  const btnCompile = document.getElementById('ctx-edit-compile');
  const btnSearch = document.getElementById('ctx-edit-search');
  const btnWordcount = document.getElementById('ctx-edit-wordcount');

  if (hasSelection) {
    if (btnBold) btnBold.style.display = 'flex';
    if (btnItalic) btnItalic.style.display = 'flex';
    if (btnMath) btnMath.style.display = 'flex';
    if (btnCut) btnCut.style.display = 'flex';
    if (btnCopy) btnCopy.style.display = 'flex';
    if (divFormat) divFormat.style.display = 'block';
    if (btnPaste) btnPaste.style.display = 'none';
    if (btnCompile) btnCompile.style.display = 'none';
    if (btnSearch) btnSearch.style.display = 'none';
    if (btnWordcount) btnWordcount.style.display = 'none';
  } else {
    if (btnBold) btnBold.style.display = 'none';
    if (btnItalic) btnItalic.style.display = 'none';
    if (btnMath) btnMath.style.display = 'none';
    if (btnCut) btnCut.style.display = 'none';
    if (btnCopy) btnCopy.style.display = 'none';
    if (divFormat) divFormat.style.display = 'none';
    if (btnPaste) btnPaste.style.display = 'flex';
    if (btnCompile) btnCompile.style.display = 'flex';
    if (btnSearch) btnSearch.style.display = 'flex';
    if (btnWordcount) btnWordcount.style.display = 'flex';
  }

  menu.classList.remove('hidden');
  positionContextMenu(menu, e.clientX, e.clientY, 210, hasSelection ? 240 : 250);
}

function initEditorContextMenu() {
  const btnSynctex = document.getElementById('ctx-edit-synctex');
  if (btnSynctex) {
    btnSynctex.addEventListener('click', () => {
      hideAllCustomContextMenus();
      triggerSyncTeXForward();
    });
  }

  const btnCopy = document.getElementById('ctx-edit-copy');
  if (btnCopy) {
    btnCopy.addEventListener('click', () => {
      hideAllCustomContextMenus();
      if (editor && editor.somethingSelected()) {
        const text = editor.getSelection();
        navigator.clipboard.writeText(text).then(() => {
          showQuickToast('✓ 已复制选中文本');
        }).catch(() => {});
      }
    });
  }

  const btnCut = document.getElementById('ctx-edit-cut');
  if (btnCut) {
    btnCut.addEventListener('click', () => {
      hideAllCustomContextMenus();
      if (editor && editor.somethingSelected()) {
        const text = editor.getSelection();
        navigator.clipboard.writeText(text).then(() => {
          editor.replaceSelection('');
          showQuickToast('✓ 已剪切选中文本');
        }).catch(() => {});
      }
    });
  }

  const btnPaste = document.getElementById('ctx-edit-paste');
  if (btnPaste) {
    btnPaste.addEventListener('click', () => {
      hideAllCustomContextMenus();
      if (editor && navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText().then(clipText => {
          if (clipText) {
            editor.replaceSelection(clipText);
            showQuickToast('✓ 已粘贴内容');
          }
        }).catch(() => {
          showQuickToast('请使用 Ctrl+V 快捷键粘贴');
        });
      }
    });
  }

  const btnBold = document.getElementById('ctx-edit-bold');
  if (btnBold) {
    btnBold.addEventListener('click', () => {
      hideAllCustomContextMenus();
      if (editor) formatBold(editor);
    });
  }

  const btnItalic = document.getElementById('ctx-edit-italic');
  if (btnItalic) {
    btnItalic.addEventListener('click', () => {
      hideAllCustomContextMenus();
      if (editor) formatItalic(editor);
    });
  }

  const btnMath = document.getElementById('ctx-edit-math');
  if (btnMath) {
    btnMath.addEventListener('click', () => {
      hideAllCustomContextMenus();
      if (editor) formatInlineMath(editor);
    });
  }

  const btnCompile = document.getElementById('ctx-edit-compile');
  if (btnCompile) {
    btnCompile.addEventListener('click', () => {
      hideAllCustomContextMenus();
      triggerCompile(true);
    });
  }

  const btnResetSplit = document.getElementById('ctx-edit-reset-split');
  if (btnResetSplit) {
    btnResetSplit.addEventListener('click', () => {
      hideAllCustomContextMenus();
      splitRatio = 0.5;
      localStorage.setItem('paperleaf_split_ratio', '0.5');
      applySplitRatio();
      showQuickToast('✓ 已重置代码与论文分界线居中 (50:50)');
    });
  }

  const btnSearch = document.getElementById('ctx-edit-search');
  if (btnSearch) {
    btnSearch.addEventListener('click', () => {
      hideAllCustomContextMenus();
      openSearchBar(false);
    });
  }

  const btnWordcount = document.getElementById('ctx-edit-wordcount');
  if (btnWordcount) {
    btnWordcount.addEventListener('click', () => {
      hideAllCustomContextMenus();
      openWordCountModal();
    });
  }
}

// Global dismiss for all context menus on click or Escape
document.addEventListener('click', hideAllCustomContextMenus);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideAllCustomContextMenus();
});
document.addEventListener('contextmenu', (e) => {
  if (!e.target.closest('.project-item') && !e.target.closest('.tree-item') && !e.target.closest('.CodeMirror')) {
    hideAllCustomContextMenus();
  }
});

let currentActiveFile = 'main.tex';

// --- File Tree Functions ---
async function loadFileTree(projectId = currentProjectId) {
  if (!projectId) return;
  try {
    const res = await fetch(`/api/projects/${projectId}/files`);
    const data = await res.json();
    if (data && data.project_dir) {
      currentProjectDiskDir = data.project_dir;
    }
    renderFileTree(data.files || []);
  } catch (err) {
    console.error('Failed to load file tree:', err);
  }
}

function downloadProjectFile(relPath) {
  if (!currentProjectId || !relPath) return;
  const fileName = relPath.split('/').pop();
  const url = `/api/projects/${currentProjectId}/raw/${encodeURIComponent(relPath)}?download=1`;
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

function downloadProjectFolder(folderRelPath) {
  if (!currentProjectId || !folderRelPath) return;
  const folderName = folderRelPath.split('/').pop() || 'folder';
  const url = `/api/projects/${currentProjectId}/export_zip?folder=${encodeURIComponent(folderRelPath)}`;
  const a = document.createElement('a');
  a.href = url;
  a.download = `${folderName}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

// Collapsed folders tracker (paths relative to project root)
let collapsedFolders = new Set();

function initProjectCollapsedFolders(projectId) {
  if (!projectId) return;
  try {
    const raw = localStorage.getItem(`paperleaf_collapsed_dirs_${projectId}`);
    collapsedFolders = new Set(raw ? JSON.parse(raw) : []);
  } catch (e) {
    collapsedFolders = new Set();
  }
}

function saveCollapsedFolders() {
  if (!currentProjectId) return;
  try {
    localStorage.setItem(`paperleaf_collapsed_dirs_${currentProjectId}`, JSON.stringify([...collapsedFolders]));
  } catch (e) {}
}

function toggleFolderCollapse(folderPath) {
  if (collapsedFolders.has(folderPath)) {
    collapsedFolders.delete(folderPath);
  } else {
    collapsedFolders.add(folderPath);
  }
  saveCollapsedFolders();
  updateFileTreeVisibility();
}

function updateFileTreeVisibility() {
  const treeList = document.getElementById('file-tree-list');
  if (!treeList) return;
  const items = treeList.querySelectorAll('.tree-item');
  items.forEach(el => {
    const p = el.dataset.path;
    if (!p) return;
    const isDir = el.dataset.isDir === 'true';

    if (isDir) {
      const isCollapsed = collapsedFolders.has(p);
      el.classList.toggle('collapsed', isCollapsed);
      const caret = el.querySelector('.tree-dir-caret');
      if (caret) caret.textContent = isCollapsed ? '▸' : '▾';
      const icon = el.querySelector('.tree-item-icon');
      if (icon) {
        icon.innerHTML = isCollapsed
          ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="#f59e0b" stroke="#d97706" stroke-width="1.5" style="vertical-align:-2px"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`
          : `<svg width="14" height="14" viewBox="0 0 24 24" fill="#f59e0b" stroke="#d97706" stroke-width="1.5" style="vertical-align:-2px"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polygon points="2 10 22 10 19 21 5 21 2 10" fill="#fbbf24"/></svg>`;
      }
    }

    // Check if hidden by any ancestor directory
    const parts = p.split('/');
    let isHiddenByAncestor = false;
    for (let i = 1; i < parts.length; i++) {
      const ancestorPath = parts.slice(0, i).join('/');
      if (collapsedFolders.has(ancestorPath)) {
        isHiddenByAncestor = true;
        break;
      }
    }

    if (isHiddenByAncestor) {
      el.classList.add('hidden');
    } else {
      el.classList.remove('hidden');
    }
  });
}

function getFileIcon(ext, isDir, isCollapsed = false) {
  if (isDir) {
    return isCollapsed
      ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="#f59e0b" stroke="#d97706" stroke-width="1.5" style="vertical-align:-2px"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`
      : `<svg width="14" height="14" viewBox="0 0 24 24" fill="#f59e0b" stroke="#d97706" stroke-width="1.5" style="vertical-align:-2px"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polygon points="2 10 22 10 19 21 5 21 2 10" fill="#fbbf24"/></svg>`;
  }
  switch (ext) {
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'svg':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
    case 'pdf':
    case 'eps':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M9 13h2a1.5 1.5 0 0 0 0-3H9v6"/></svg>`;
    case 'tex':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#0284c7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="12" y1="13" x2="12" y2="18"/></svg>`;
    case 'bib':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>`;
    case 'cls':
    case 'sty':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#a855f7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;
    default:
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>`;
  }
}

let _draggingTreeItem = null;
let _dropLeaveTimer = null;

function clearFileTreeDropHighlight() {
  if (_dropLeaveTimer) {
    clearTimeout(_dropLeaveTimer);
    _dropLeaveTimer = null;
  }
  const treeList = document.getElementById('file-tree-list');
  const banner = document.getElementById('filetree-drop-banner');
  if (treeList) {
    treeList.classList.remove('drop-target-root');
  }
  if (banner) {
    banner.classList.add('hidden');
    banner.classList.remove('invalid');
    banner.textContent = '';
  }
  document.querySelectorAll('#file-tree-list .tree-item').forEach(el => {
    el.classList.remove('drop-target-folder', 'drop-target-child', 'drop-target-invalid');
  });
}

function getTreeParentDir(relPath) {
  if (!relPath || !relPath.includes('/')) return '';
  return relPath.slice(0, relPath.lastIndexOf('/'));
}

function rewriteTreePathsAfterMove(oldPath, newPath, isDir) {
  if (!oldPath || !newPath || oldPath === newPath) return;
  const rewrite = (p) => {
    if (!p) return p;
    if (p === oldPath) return newPath;
    if (isDir && p.startsWith(oldPath + '/')) return newPath + p.slice(oldPath.length);
    return p;
  };

  if (currentActiveFile) {
    const nextActive = rewrite(currentActiveFile);
    if (nextActive !== currentActiveFile) {
      currentActiveFile = nextActive;
      const fileNameHeader = document.querySelector('.pane-header .file-name');
      if (fileNameHeader) fileNameHeader.textContent = `📄 ${nextActive}`;
    }
  }

  if (Array.isArray(openEditorTabs)) {
    openEditorTabs = openEditorTabs.map(rewrite);
    renderEditorTabs();
  }

  if (currentProjectMeta && currentProjectMeta.root_document) {
    currentProjectMeta.root_document = rewrite(currentProjectMeta.root_document);
  }
  const cachedProj = allProjectsCache.find(p => p.id === currentProjectId);
  if (cachedProj && cachedProj.root_document) {
    cachedProj.root_document = rewrite(cachedProj.root_document);
  }

  if (isDir && collapsedFolders && collapsedFolders.size > 0) {
    const nextCollapsed = new Set();
    collapsedFolders.forEach(k => nextCollapsed.add(rewrite(k)));
    collapsedFolders = nextCollapsed;
    saveCollapsedFolders();
  }

  if (currentProjectId && _editorHistoryCache) {
    const prefix = `${currentProjectId}::`;
    const updates = [];
    _editorHistoryCache.forEach((val, key) => {
      if (key.startsWith(prefix)) {
        const rel = key.slice(prefix.length);
        const nextRel = rewrite(rel);
        if (nextRel !== rel) {
          updates.push([key, `${prefix}${nextRel}`, val]);
        }
      }
    });
    updates.forEach(([oldK, newK, val]) => {
      _editorHistoryCache.delete(oldK);
      _editorHistoryCache.set(newK, val);
    });
  }
}

function getTreeConflictItem(itemName, targetDir = '') {
  if (!itemName || !Array.isArray(projectFilesCache)) return null;
  const targetLower = String(itemName).toLowerCase();
  const dirNorm = (targetDir || '').replace(/^\/+|\/+$/g, '');
  return projectFilesCache.find(f => {
    if (!f || typeof f.path !== 'string') return false;
    if (getTreeParentDir(f.path) !== dirNorm) return false;
    const base = f.path.split('/').pop() || '';
    return base.toLowerCase() === targetLower;
  }) || null;
}

function suggestNonConflictingName(baseName, targetDir = '') {
  if (!getTreeConflictItem(baseName, targetDir)) return baseName;
  const dotIdx = baseName.lastIndexOf('.');
  const hasExt = dotIdx > 0;
  const stem = hasExt ? baseName.slice(0, dotIdx) : baseName;
  const ext = hasExt ? baseName.slice(dotIdx) : '';
  let idx = 1;
  while (idx < 1000) {
    const candidate = `${stem} (${idx})${ext}`;
    if (!getTreeConflictItem(candidate, targetDir)) return candidate;
    idx++;
  }
  return `${stem}_${Date.now()}${ext}`;
}

function promptDropConflictModal({ targetDir = '', conflicts = [], allowOverwrite = true } = {}) {
  const modal = document.getElementById('modal-drop-conflict');
  const descEl = document.getElementById('drop-conflict-desc');
  const listEl = document.getElementById('drop-conflict-list');
  const renameGroup = document.getElementById('drop-conflict-rename-group');
  const newNameInput = document.getElementById('drop-conflict-new-name');
  const errEl = document.getElementById('drop-conflict-error');
  const multiNote = document.getElementById('drop-conflict-multi-note');
  const btnClose = document.getElementById('btn-close-drop-conflict');
  const btnCancel = document.getElementById('btn-conflict-cancel');
  const btnRename = document.getElementById('btn-conflict-rename');
  const btnOverwrite = document.getElementById('btn-conflict-overwrite');

  if (!modal || !conflicts || conflicts.length === 0) {
    return Promise.resolve({ action: 'overwrite' });
  }

  return new Promise((resolve) => {
    const destLabel = targetDir ? `「${targetDir}」` : '项目根目录';
    const isSingle = conflicts.length === 1;
    const hasDirConflict = conflicts.some(c => c.isDir || c.targetIsDir);
    const canOverwrite = allowOverwrite && !hasDirConflict;

    if (descEl) {
      descEl.textContent = isSingle
        ? `目标位置${destLabel}中已存在同名项，请选择覆盖或重命名：`
        : `目标位置${destLabel}中已存在 ${conflicts.length} 个同名文件，请选择处理方式：`;
    }
    if (listEl) {
      listEl.innerHTML = conflicts.map(c => {
        const icon = (c.isDir || c.targetIsDir) ? '📁' : '📄';
        return `<li>${icon} ${escapeHtml(c.name)}</li>`;
      }).join('');
    }
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }

    if (renameGroup && newNameInput) {
      if (isSingle) {
        renameGroup.classList.remove('hidden');
        newNameInput.value = suggestNonConflictingName(conflicts[0].name, targetDir);
      } else {
        renameGroup.classList.add('hidden');
      }
    }
    if (multiNote) {
      if (!isSingle) {
        multiNote.textContent = hasDirConflict
          ? '包含同名文件夹时仅支持自动重命名 (1)、(2) 后继续。'
          : '选择“全部重命名”时将自动为同名文件添加 (1)、(2) 后缀。';
        multiNote.classList.remove('hidden');
      } else {
        multiNote.classList.add('hidden');
      }
    }
    if (btnRename) {
      btnRename.textContent = isSingle ? '重命名' : '全部重命名';
    }
    if (btnOverwrite) {
      btnOverwrite.textContent = isSingle ? '覆盖原文件' : '全部覆盖';
      btnOverwrite.classList.toggle('hidden', !canOverwrite);
    }

    const cleanup = () => {
      modal.classList.add('hidden');
      if (btnClose) btnClose.removeEventListener('click', onCancel);
      if (btnCancel) btnCancel.removeEventListener('click', onCancel);
      if (btnRename) btnRename.removeEventListener('click', onRename);
      if (btnOverwrite) btnOverwrite.removeEventListener('click', onOverwrite);
      if (newNameInput) newNameInput.removeEventListener('keydown', onInputKeyDown);
      modal.removeEventListener('click', onBackdropClick);
      window.removeEventListener('keydown', onEscKeyDown);
    };

    const finish = (result) => {
      cleanup();
      resolve(result);
    };

    const onCancel = () => finish(null);
    const onOverwrite = () => {
      if (!canOverwrite) return;
      finish({ action: 'overwrite' });
    };
    const onRename = () => {
      if (!isSingle) {
        finish({ action: 'rename' });
        return;
      }
      const typed = (newNameInput ? newNameInput.value : '').trim();
      if (!typed) {
        if (errEl) {
          errEl.textContent = '新名称不能为空';
          errEl.classList.remove('hidden');
        }
        return;
      }
      if (/[\\/*?:"<>|]/.test(typed) || typed === '.' || typed === '..' || ['.history', 'build', 'meta.json'].includes(typed.toLowerCase())) {
        if (errEl) {
          errEl.textContent = '名称包含非法字符或为系统保留名';
          errEl.classList.remove('hidden');
        }
        return;
      }
      if (getTreeConflictItem(typed, targetDir)) {
        if (errEl) {
          errEl.textContent = `目标目录中已存在「${typed}」，请换一个名称`;
          errEl.classList.remove('hidden');
        }
        return;
      }
      finish({ action: 'rename', newName: typed });
    };

    const onInputKeyDown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        onRename();
      }
    };
    const onBackdropClick = (e) => {
      if (e.target === modal) onCancel();
    };
    const onEscKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };

    if (btnClose) btnClose.addEventListener('click', onCancel);
    if (btnCancel) btnCancel.addEventListener('click', onCancel);
    if (btnRename) btnRename.addEventListener('click', onRename);
    if (btnOverwrite) btnOverwrite.addEventListener('click', onOverwrite);
    if (newNameInput) newNameInput.addEventListener('keydown', onInputKeyDown);
    modal.addEventListener('click', onBackdropClick);
    window.addEventListener('keydown', onEscKeyDown);

    modal.classList.remove('hidden');
    if (isSingle && newNameInput) {
      setTimeout(() => {
        newNameInput.focus();
        const dotPos = newNameInput.value.lastIndexOf('.');
        newNameInput.setSelectionRange(0, dotPos > 0 ? dotPos : newNameInput.value.length);
      }, 20);
    }
  });
}

async function reloadActiveEditorFromDiskIfOpen(relPath) {
  if (!currentProjectId || !relPath || currentActiveFile !== relPath || !editor || !isEditableFile(relPath)) return;
  try {
    const res = await fetch(`/api/projects/${currentProjectId}/content?path=${encodeURIComponent(relPath)}`);
    const data = await res.json();
    if (data && typeof data.content === 'string') {
      isSwitchingFile = true;
      try {
        editor.setValue(data.content);
        if (typeof editor.clearHistory === 'function') editor.clearHistory();
      } finally {
        isSwitchingFile = false;
      }
      updateUndoRedoButtons();
      setSaveStatus('saved');
    }
  } catch (e) {}
}

async function moveProjectTreeItem(sourcePath, targetDir = '', conflictOpts = null) {
  if (!currentProjectId || !sourcePath) return;
  const curParent = getTreeParentDir(sourcePath);
  if (curParent === targetDir) return;

  const baseName = sourcePath.split('/').pop() || sourcePath;
  const sourceEntry = Array.isArray(projectFilesCache)
    ? projectFilesCache.find(f => f && f.path === sourcePath)
    : null;
  const sourceIsDir = Boolean(sourceEntry && sourceEntry.is_dir);

  let resolvedOpts = conflictOpts;
  if (!resolvedOpts) {
    const existing = getTreeConflictItem(baseName, targetDir);
    if (existing) {
      const choice = await promptDropConflictModal({
        targetDir,
        conflicts: [{ name: baseName, isDir: sourceIsDir, targetIsDir: Boolean(existing.is_dir) }],
        allowOverwrite: !sourceIsDir && !existing.is_dir
      });
      if (!choice) return;
      resolvedOpts = choice;
    }
  }

  if (currentActiveFile && (currentActiveFile === sourcePath || currentActiveFile.startsWith(sourcePath + '/'))) {
    if (isEditableFile(currentActiveFile)) {
      await saveContent();
    }
  }

  try {
    const payload = { source_path: sourcePath, target_dir: targetDir };
    if (resolvedOpts && resolvedOpts.action) {
      payload.conflict_action = resolvedOpts.action;
      if (resolvedOpts.newName) payload.new_name = resolvedOpts.newName;
    }

    const res = await fetch(`/api/projects/${currentProjectId}/move_file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!data.success) {
      if ((res.status === 409 || data.conflict) && !conflictOpts) {
        const choice = await promptDropConflictModal({
          targetDir,
          conflicts: [{
            name: data.item_name || baseName,
            isDir: Boolean(data.source_is_dir ?? sourceIsDir),
            targetIsDir: Boolean(data.target_is_dir)
          }],
          allowOverwrite: !(data.source_is_dir ?? sourceIsDir) && !data.target_is_dir
        });
        if (choice) {
          await moveProjectTreeItem(sourcePath, targetDir, choice);
        }
        return;
      }
      showQuickToast(`⚠️ ${data.error || '移动失败'}`);
      return;
    }
    if (data.unchanged) return;

    rewriteTreePathsAfterMove(data.old_path, data.new_path, Boolean(data.is_dir));
    if (targetDir && collapsedFolders.has(targetDir)) {
      collapsedFolders.delete(targetDir);
      saveCollapsedFolders();
    }
    await loadFileTree();
    if (data.overwritten) {
      await reloadActiveEditorFromDiskIfOpen(data.new_path);
    }
    if (currentActiveFile && currentActiveFile.endsWith('.tex')) {
      updateOutline();
    }
    const destName = targetDir ? `「${targetDir}」` : '根目录';
    const actionHint = data.overwritten ? '（已覆盖同名文件）' : '';
    showQuickToast(`✅ 已移动到${destName}${actionHint}`);
  } catch (err) {
    showQuickToast('❌ 移动异常: ' + err.message);
  }
}

function renderFileTree(files) {
  projectFilesCache = Array.isArray(files) ? files : [];
  const treeList = document.getElementById('file-tree-list');
  if (!treeList) return;
  treeList.innerHTML = '';

  if (files.length === 0) {
    treeList.innerHTML = '<div style="color:#64748b; font-size:12px; padding:12px; text-align:center;">暂无文件</div>';
    return;
  }

  files.forEach(f => {
    const item = document.createElement('div');
    const isCurrent = f.path === currentActiveFile;
    const isDir = Boolean(f.is_dir);
    const isCollapsed = isDir && collapsedFolders.has(f.path);
    item.className = `tree-item ${isDir ? 'tree-dir-item' : ''} ${isCollapsed ? 'collapsed' : ''} ${isCurrent ? 'active' : ''}`;
    item.dataset.path = f.path;
    item.dataset.isDir = isDir ? 'true' : 'false';
    item.draggable = true;

    item.addEventListener('dragstart', (e) => {
      if (e.target && e.target.closest && e.target.closest('.tree-btn')) {
        e.preventDefault();
        return;
      }
      _draggingTreeItem = { path: f.path, isDir };
      item.classList.add('is-dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try {
          e.dataTransfer.setData('application/x-paperleaf-tree-path', f.path);
          e.dataTransfer.setData('text/plain', f.path);
        } catch (err) {}
      }
    });

    item.addEventListener('dragend', () => {
      _draggingTreeItem = null;
      item.classList.remove('is-dragging');
      clearFileTreeDropHighlight();
    });

    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      showFileTreeContextMenu(e, f);
    });

    // Visual depth indentation based on directory slashes
    const depth = Math.max(0, f.path.split('/').length - 1);
    item.style.paddingLeft = `${8 + depth * 14}px`;

    // Check if hidden by any ancestor directory
    const parts = f.path.split('/');
    let isHiddenByAncestor = false;
    for (let i = 1; i < parts.length; i++) {
      const ancestorPath = parts.slice(0, i).join('/');
      if (collapsedFolders.has(ancestorPath)) {
        isHiddenByAncestor = true;
        break;
      }
    }
    if (isHiddenByAncestor) {
      item.classList.add('hidden');
    }

    const icon = getFileIcon(f.ext, isDir, isCollapsed);
    const isImageOrPdf = !isDir && ['png', 'jpg', 'jpeg', 'gif', 'svg', 'pdf', 'eps'].includes(f.ext);
    const isEditable = !isDir && (['tex', 'bib', 'cls', 'sty', 'txt'].includes(f.ext) || !isImageOrPdf);

    if (isDir) {
      item.innerHTML = `
        <div class="tree-item-left" title="点击折叠/展开文件夹: ${escapeHtml(f.path)}">
          <span class="tree-dir-caret">${isCollapsed ? '▸' : '▾'}</span>
          <span class="tree-item-icon">${icon}</span>
          <span class="tree-item-name">${escapeHtml(f.name)}</span>
        </div>
        <div class="tree-item-actions">
          <button class="tree-btn btn-folder-download" title="打包下载此文件夹【${escapeHtml(f.name)}】为 ZIP">⬇</button>
          <button class="tree-btn btn-folder-upload" title="上传文件到【${escapeHtml(f.name)}】">⬆</button>
          <button class="tree-btn btn-folder-new-file" title="在【${escapeHtml(f.name)}】中新建文件">+</button>
          <button class="tree-btn btn-delete-file" title="删除文件夹及其全部内容">✕</button>
        </div>
      `;

      // Folder click to toggle collapse
      item.addEventListener('click', (e) => {
        if (e.target.closest('.tree-btn')) return;
        toggleFolderCollapse(f.path);
      });

      // Folder download action
      const folderDlBtn = item.querySelector('.btn-folder-download');
      if (folderDlBtn) {
        folderDlBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          downloadProjectFolder(f.path);
        });
      }

      // Folder actions
      const uploadBtn = item.querySelector('.btn-folder-upload');
      if (uploadBtn) {
        uploadBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (collapsedFolders.has(f.path)) {
            collapsedFolders.delete(f.path);
            saveCollapsedFolders();
            updateFileTreeVisibility();
          }
          currentUploadTargetDir = f.path;
          const inputUpload = document.getElementById('input-tree-upload');
          if (inputUpload) {
            inputUpload.value = '';
            inputUpload.click();
          }
        });
      }

      const newFileBtn = item.querySelector('.btn-folder-new-file');
      if (newFileBtn) {
        newFileBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const fileName = prompt(`在文件夹【${f.path}】中新建文件（例如 sub.tex、sample.bib）：`);
          if (!fileName || !fileName.trim()) return;
          const targetRel = `${f.path}/${fileName.trim()}`;
          try {
            const res = await fetch(`/api/projects/${currentProjectId}/create_file`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: targetRel })
            });
            const data = await res.json();
            if (data.success) {
              if (collapsedFolders.has(f.path)) {
                collapsedFolders.delete(f.path);
                saveCollapsedFolders();
              }
              await loadFileTree();
              await switchActiveFile(targetRel);
            } else {
              alert('创建文件失败: ' + data.error);
            }
          } catch (err) {
            alert('创建异常: ' + err);
          }
        });
      }

      const delBtn = item.querySelector('.btn-delete-file');
      if (delBtn) {
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (confirm(`确定要删除文件夹【${f.name}】及其内部所有文件吗？此操作不可逆！`)) {
            await deleteProjectFile(f.path);
          }
        });
      }
    } else {
      item.dataset.path = f.path;
      item.dataset.isDir = 'false';
      const isRoot = Boolean(f.is_root);
      const isTex = (f.ext || '').toLowerCase() === 'tex';
      item.innerHTML = `
        <div class="tree-item-left" title="${escapeHtml(f.path)}">
          <span class="tree-item-icon">${icon}</span>
          <span class="tree-item-name">${escapeHtml(f.name)}</span>
          ${isRoot ? `<span class="badge-root-doc" title="主编译文档 (Root Document)">📌 主文档</span>` : ''}
        </div>
        <div class="tree-item-actions">
          ${isTex && !isRoot ? `<button class="tree-btn btn-set-root" title="设为主编译文档">📌</button>` : ''}
          ${isImageOrPdf ? `<button class="tree-btn btn-copy-figure" title="复制 LaTeX 插图代码">📋</button>` : ''}
          <button class="tree-btn btn-download-file" title="下载此文件【${escapeHtml(f.name)}】到本地">⬇</button>
          ${!isRoot ? `<button class="tree-btn btn-delete-file" title="删除文件">✕</button>` : ''}
        </div>
      `;

      // Set as root document
      const setRootBtn = item.querySelector('.btn-set-root');
      if (setRootBtn) {
        setRootBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            const res = await fetch(`/api/projects/${currentProjectId}/set_root_document`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ root_document: f.path })
            });
            const data = await res.json();
            if (data.success) {
              if (currentProjectMeta) {
                currentProjectMeta.root_document = f.path;
              }
              const cachedProj = allProjectsCache.find(p => p.id === currentProjectId);
              if (cachedProj) {
                cachedProj.root_document = f.path;
              }
              await loadFileTree();
              triggerCompile(true);
            } else {
              alert('设置主文档失败: ' + (data.error || '未知错误'));
            }
          } catch (err) {
            alert('设置主文档异常: ' + err);
          }
        });
      }

      // Click to view/edit
      item.addEventListener('click', async (e) => {
        if (e.target.closest('.tree-btn')) return;
        if (isEditable) {
          // Restore editor if media preview was open
          document.getElementById('media-preview-wrapper').classList.add('hidden');
          document.getElementById('editor-wrapper').style.display = 'block';
          await switchActiveFile(f.path);
        } else if (isImageOrPdf) {
          await previewMediaFile(f);
        }
      });

      // Copy figure code
      const copyBtn = item.querySelector('.btn-copy-figure');
      if (copyBtn) {
        copyBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          copyFigureCode(f.path);
        });
      }

      // Download file
      const dlBtn = item.querySelector('.btn-download-file');
      if (dlBtn) {
        dlBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          downloadProjectFile(f.path);
        });
      }

      // Delete file
      const delBtn = item.querySelector('.btn-delete-file');
      if (delBtn) {
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (confirm(`确定要删除文件【${f.name}】吗？`)) {
            await deleteProjectFile(f.path);
          }
        });
      }
    }

    treeList.appendChild(item);
  });
}

// Overleaf-Style Multi-Tab Management
let openEditorTabs = ['main.tex'];

function getActiveRootDocument() {
  return currentProjectMeta?.root_document || 'main.tex';
}

function renderEditorTabs() {
  const container = document.getElementById('editor-tabs-container');
  if (!container) return;
  container.innerHTML = '';

  const rootDoc = getActiveRootDocument();
  if (!openEditorTabs.includes(rootDoc)) {
    openEditorTabs.unshift(rootDoc);
  }

  openEditorTabs.forEach(filePath => {
    const tab = document.createElement('div');
    const isActive = (filePath === currentActiveFile);
    tab.className = `editor-tab ${isActive ? 'active' : ''}`;
    tab.dataset.path = filePath;
    tab.title = filePath;

    const ext = filePath.split('.').pop().toLowerCase();
    const isDir = false;
    const icon = getFileIcon(ext, isDir);
    const fileName = filePath.split('/').pop();
    const isRoot = (filePath === rootDoc);

    tab.innerHTML = `
      <span class="editor-tab-icon">${icon}</span>
      <span class="editor-tab-name">${escapeHtml(fileName)}</span>
      ${!isRoot ? `<span class="editor-tab-close" title="关闭标签页">×</span>` : ''}
    `;

    // Click tab to activate
    tab.addEventListener('click', async (e) => {
      if (e.target.closest('.editor-tab-close')) return;
      if (filePath === currentActiveFile) return;
      await activateTabByPath(filePath);
    });

    // Close tab
    const closeBtn = tab.querySelector('.editor-tab-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await closeEditorTab(filePath);
      });
    }

    container.appendChild(tab);
    if (isActive) {
      tab.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  });
}

function openEditorTab(filePath) {
  if (!openEditorTabs.includes(filePath)) {
    openEditorTabs.push(filePath);
  }
  renderEditorTabs();
}

async function closeEditorTab(filePath) {
  const rootDoc = getActiveRootDocument();
  if (filePath === rootDoc) return;
  const idx = openEditorTabs.indexOf(filePath);
  if (idx !== -1) {
    openEditorTabs.splice(idx, 1);
  }
  if (currentActiveFile === filePath) {
    const nextTab = openEditorTabs[Math.max(0, idx - 1)] || rootDoc;
    await activateTabByPath(nextTab);
  } else {
    renderEditorTabs();
  }
}

async function activateTabByPath(filePath) {
  const ext = filePath.split('.').pop().toLowerCase();
  const isImageOrPdf = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'pdf', 'eps', 'bmp', 'webp'].includes(ext);
  if (isImageOrPdf) {
    await previewMediaFile({ path: filePath, name: filePath.split('/').pop(), ext });
  } else {
    await switchActiveFile(filePath);
  }
}

// Media Preview & Interactive Zoom/Pan State
let mediaZoom = 1.0;
let isMediaPanning = false;
let panStartX = 0, panStartY = 0;
let scrollStartLeft = 0, scrollStartTop = 0;

let mediaPdfRerenderTimer = null;
let currentMediaPdfDoc = null;
let currentMediaPdfPageNum = 1;

function updateMediaZoomUI() {
  const label = document.getElementById('media-zoom-text');
  if (label) {
    label.textContent = `${Math.round(mediaZoom * 100)}%`;
  }
  const mediaContent = document.getElementById('media-preview-content');
  if (!mediaContent) return;
  const target = mediaContent.querySelector('img, canvas');
  if (!target) return;

  const isCanvas = (target.tagName === 'CANVAS');
  const baseW = isCanvas ? (target._baseWidth || target.width) : (target.naturalWidth || 600);
  const baseH = isCanvas ? (target._baseHeight || target.height) : (target.naturalHeight || 400);

  if (Math.abs(mediaZoom - 1.0) < 0.01) {
    target.style.maxWidth = '95%';
    target.style.maxHeight = '95%';
    if (isCanvas) {
      target.style.width = `${baseW}px`;
      target.style.height = `${baseH}px`;
    } else {
      target.style.width = '';
      target.style.height = '';
    }
  } else {
    target.style.maxWidth = 'none';
    target.style.maxHeight = 'none';
    const targetW = Math.round(baseW * mediaZoom);
    const targetH = Math.round(baseH * mediaZoom);
    target.style.width = `${targetW}px`;
    target.style.height = `${targetH}px`;
  }
}

async function rerenderMediaPdfAtCurrentZoom() {
  if (!currentMediaPdfDoc) return;
  const mediaContent = document.getElementById('media-preview-content');
  if (!mediaContent) return;
  const canvas = mediaContent.querySelector('canvas');
  if (!canvas) return;

  try {
    const page = await currentMediaPdfDoc.getPage(currentMediaPdfPageNum);
    const dpr = window.devicePixelRatio || 1;
    // Render up to 5x scale for razor-sharp vector curves and text
    const renderScale = Math.min(Math.max(dpr * mediaZoom, 1.5), 5.0);
    const viewport = page.getViewport({ scale: renderScale });

    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);

    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;
  } catch (e) {
    console.warn('Dynamic PDF re-render error:', e);
  }
}

function scheduleMediaPdfRerender() {
  if (!currentMediaPdfDoc) return;
  if (mediaPdfRerenderTimer) clearTimeout(mediaPdfRerenderTimer);
  mediaPdfRerenderTimer = setTimeout(() => {
    rerenderMediaPdfAtCurrentZoom();
  }, 180);
}

function applyMediaZoom(newZoom, originX, originY) {
  const mediaContent = document.getElementById('media-preview-content');
  const target = mediaContent ? mediaContent.querySelector('img, canvas') : null;
  const oldZoom = mediaZoom;
  const clampedZoom = Math.min(10.0, Math.max(0.2, newZoom));
  if (Math.abs(clampedZoom - oldZoom) < 0.001) return;

  if (mediaContent && target) {
    const rect = mediaContent.getBoundingClientRect();
    const ox = (originX !== undefined) ? originX : (rect.width / 2);
    const oy = (originY !== undefined) ? originY : (rect.height / 2);

    const scrollX = mediaContent.scrollLeft;
    const scrollY = mediaContent.scrollTop;

    const factor = clampedZoom / oldZoom;
    const contentX = scrollX + ox;
    const contentY = scrollY + oy;

    mediaZoom = clampedZoom;
    updateMediaZoomUI();

    mediaContent.scrollLeft = Math.max(0, contentX * factor - ox);
    mediaContent.scrollTop = Math.max(0, contentY * factor - oy);
  } else {
    mediaZoom = clampedZoom;
    updateMediaZoomUI();
  }

  scheduleMediaPdfRerender();
}

function resetMediaZoom() {
  mediaZoom = 1.0;
  updateMediaZoomUI();
  const mediaContent = document.getElementById('media-preview-content');
  if (mediaContent) {
    mediaContent.scrollLeft = 0;
    mediaContent.scrollTop = 0;
  }
  scheduleMediaPdfRerender();
}

function fitMediaWidth() {
  const mediaContent = document.getElementById('media-preview-content');
  if (!mediaContent) return;
  const target = mediaContent.querySelector('img, canvas');
  if (!target) return;
  const isCanvas = (target.tagName === 'CANVAS');
  const baseW = isCanvas ? (target._baseWidth || target.width) : (target.naturalWidth || 600);
  const containerW = mediaContent.clientWidth - 48;
  if (baseW > 0 && containerW > 0) {
    const fitZoom = Math.min(Math.max(containerW / baseW, 0.2), 3.0);
    applyMediaZoom(fitZoom);
    mediaContent.scrollLeft = 0;
    mediaContent.scrollTop = 0;
  } else {
    resetMediaZoom();
  }
}

// Media Preview Functions (Directly view Image or PDF)
async function previewMediaFile(file) {
  // Flush save previous editable file before opening media preview
  if (isEditableFile(currentActiveFile)) {
    await saveContent();
  }

  const mediaWrapper = document.getElementById('media-preview-wrapper');
  const editorWrapper = document.getElementById('editor-wrapper');
  const mediaTitle = document.getElementById('media-preview-title');
  const mediaContent = document.getElementById('media-preview-content');
  const editorTools = document.getElementById('editor-tools');
  const formatBar = document.getElementById('editor-format-bar');

  // Hide CodeMirror editor, formatting bar & text tools, show media preview
  editorWrapper.style.display = 'none';
  if (formatBar) {
    formatBar.classList.add('hidden');
    formatBar.style.display = 'none';
  }
  if (editorTools) {
    editorTools.classList.add('hidden');
    editorTools.style.display = 'none';
  }
  mediaWrapper.classList.remove('hidden');

  currentActiveFile = file.path;
  openEditorTab(file.path);
  const fileNameHeader = document.querySelector('.pane-header .file-name');
  if (fileNameHeader) fileNameHeader.textContent = `🖼️ ${file.name}`;
  if (mediaTitle) {
    mediaTitle.textContent = `${file.name} (${Math.round((file.size || 0) / 1024)} KB)`;
    mediaTitle.title = `${file.name} (${Math.round((file.size || 0) / 1024)} KB)`;
  }

  const fileUrl = `/api/projects/${currentProjectId}/raw/${encodeURIComponent(file.path)}?t=${Date.now()}`;
  const isPdf = file.ext === 'pdf';

  // Reset zoom & scroll state
  mediaZoom = 1.0;
  currentMediaPdfDoc = null;
  if (mediaContent) {
    mediaContent.scrollLeft = 0;
    mediaContent.scrollTop = 0;
  }

  if (isPdf) {
    mediaContent.innerHTML = '<div id="media-pdf-loading" style="color:#94a3b8; font-size:13px; display:flex; align-items:center; gap:8px;">⏳ 正在渲染矢量 PDF 图形...</div>';
    const zoomControls = document.getElementById('media-zoom-controls');
    if (zoomControls) zoomControls.style.display = 'flex';

    try {
      const loadingTask = createPdfLoadingTask(fileUrl);
      const pdfDoc = await loadingTask.promise;
      currentMediaPdfDoc = pdfDoc;
      currentMediaPdfPageNum = 1;
      const page = await pdfDoc.getPage(1);

      // Render at high resolution (2x DPR) for crisp vector graphics
      const dpr = Math.max(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: dpr });

      const canvas = document.createElement('canvas');
      canvas.className = 'media-preview-canvas';
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const displayW = Math.floor(viewport.width / dpr);
      const displayH = Math.floor(viewport.height / dpr);
      canvas.style.width = displayW + 'px';
      canvas.style.height = displayH + 'px';
      canvas._baseWidth = displayW;
      canvas._baseHeight = displayH;

      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;

      mediaContent.innerHTML = '';
      mediaContent.appendChild(canvas);
      updateMediaZoomUI();
    } catch (err) {
      console.warn('PDF.js render failed, fallback to iframe:', err);
      currentMediaPdfDoc = null;
      mediaContent.innerHTML = `<iframe src="${fileUrl}" frameborder="0" style="width:100%;height:100%;"></iframe>`;
      if (zoomControls) zoomControls.style.display = 'none';
    }
  } else {
    currentMediaPdfDoc = null;
    mediaContent.innerHTML = `<img src="${fileUrl}" alt="${escapeHtml(file.name)}">`;
    const zoomControls = document.getElementById('media-zoom-controls');
    if (zoomControls) zoomControls.style.display = 'flex';
    updateMediaZoomUI();
  }

  // Hide outline when previewing media
  document.getElementById('outline-resizer').style.display = 'none';
  document.getElementById('file-outline-container').style.display = 'none';

  // Highlight in file tree and update tabs
  document.querySelectorAll('.tree-item').forEach(el => {
    el.classList.toggle('active', el.querySelector('.tree-item-left')?.title === file.path);
  });
  renderEditorTabs();
}

function copyFigureCode(relPath) {
  const baseName = relPath.split('/').pop().replace(/\.[^/.]+$/, "");
  const cleanLabel = baseName.replace(/[^\w-]/g, '_');
  const code = `\\begin{figure}[htbp]
  \\centering
  \\includegraphics[width=0.85\\linewidth]{${relPath}}
  \\caption{这里输入图注说明}
  \\label{fig:${cleanLabel}}
\\end{figure}`;
  navigator.clipboard.writeText(code).then(() => {
    setCompileStatus('idle', `已复制 ${relPath} 插图代码！`);
    setTimeout(() => {
      setCompileStatus('idle', autoCompileEnabled ? '就绪' : '自动编译已暂停');
    }, 2500);
  }).catch(() => {
    alert(`LaTeX 插图代码：\n\n${code}`);
  });
}

// File Outline State & Helpers (numbering + persistent per-heading collapse)
const _collapsedOutlineKeys = new Set();
try {
  const savedCollapsed = JSON.parse(localStorage.getItem('paperleaf_outline_collapsed') || '[]');
  if (Array.isArray(savedCollapsed)) savedCollapsed.forEach(k => _collapsedOutlineKeys.add(k));
} catch (e) {}

function persistCollapsedOutlineKeys() {
  try {
    localStorage.setItem('paperleaf_outline_collapsed', JSON.stringify(Array.from(_collapsedOutlineKeys).slice(-400)));
  } catch (e) {}
}

function extractBalancedBracesContent(str, openBraceIdx) {
  if (!str || openBraceIdx < 0 || str[openBraceIdx] !== '{') return '';
  let depth = 0;
  for (let i = openBraceIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return str.slice(openBraceIdx + 1, i);
      }
    }
  }
  return str.slice(openBraceIdx + 1);
}

function cleanOutlineTitleText(raw) {
  return (raw || '')
    .replace(/\\(?:textbf|textit|emph|texttt|underline|textrm|mathrm|mathbf)\{([^{}]*)\}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

let _lastOutlineParentKeys = [];

function updateOutline() {
  const outlineList = document.getElementById('file-outline-list');
  const outlineResizer = document.getElementById('outline-resizer');
  const outlineContainer = document.getElementById('file-outline-container');
  if (!outlineList || !editor) return;

  // Only show outline for .tex files!
  if (!currentActiveFile || !currentActiveFile.toLowerCase().endsWith('.tex')) {
    if (outlineResizer) outlineResizer.style.display = 'none';
    if (outlineContainer) outlineContainer.style.display = 'none';
    return;
  } else {
    if (outlineResizer) outlineResizer.style.display = 'flex';
    if (outlineContainer) outlineContainer.style.display = 'flex';
  }

  const content = editor.getValue();
  const lines = content.split('\n');
  const items = [];
  const secRegex = /\\(section|subsection|subsubsection)(\*)?(?:\[[^\]]*\])?\{/;

  let c1 = 0;
  let c2 = 0;
  let c3 = 0;
  let inAppendix = false;

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('%')) return;

    if (/^\\appendix\b/.test(trimmed)) {
      inAppendix = true;
      c1 = 0;
      c2 = 0;
      c3 = 0;
    }

    const m = line.match(secRegex);
    if (m) {
      const type = m[1];
      const isStarred = m[2] === '*';
      const braceIdx = m.index + m[0].length - 1;
      const rawTitle = extractBalancedBracesContent(line, braceIdx);
      const title = cleanOutlineTitleText(rawTitle);
      if (!title) return;

      let level = 1;
      if (type === 'subsection') level = 2;
      else if (type === 'subsubsection') level = 3;

      let numStr = '';
      if (!isStarred) {
        if (level === 1) {
          c1 += 1;
          c2 = 0;
          c3 = 0;
          const l1Label = inAppendix ? String.fromCharCode(64 + Math.min(26, Math.max(1, c1))) : String(c1);
          numStr = `${l1Label}.`;
        } else if (level === 2) {
          if (c1 === 0) c1 = 1;
          c2 += 1;
          c3 = 0;
          const l1Label = inAppendix ? String.fromCharCode(64 + Math.min(26, Math.max(1, c1))) : String(c1);
          numStr = `${l1Label}.${c2}`;
        } else {
          if (c1 === 0) c1 = 1;
          if (c2 === 0) c2 = 1;
          c3 += 1;
          const l1Label = inAppendix ? String.fromCharCode(64 + Math.min(26, Math.max(1, c1))) : String(c1);
          numStr = `${l1Label}.${c2}.${c3}`;
        }
      }

      const key = `${currentProjectId || ''}::${currentActiveFile || ''}::L${level}::${numStr || 'star'}::${title}`;
      items.push({
        line: idx,
        title,
        level,
        numStr,
        key,
        parentIdx: -1,
        hasChildren: false,
        descendantCount: 0
      });
    }
  });

  // Build hierarchy relationships (parentIdx, hasChildren, descendantCount)
  for (let i = 0; i < items.length; i++) {
    for (let j = i - 1; j >= 0; j--) {
      if (items[j].level < items[i].level) {
        items[i].parentIdx = j;
        items[j].hasChildren = true;
        break;
      }
    }
  }
  for (let i = items.length - 1; i >= 0; i--) {
    let p = items[i].parentIdx;
    while (p !== -1) {
      items[p].descendantCount += 1;
      p = items[p].parentIdx;
    }
  }
  _lastOutlineParentKeys = items.filter(it => it.hasChildren).map(it => it.key);

  outlineList.innerHTML = '';
  if (items.length === 0) {
    outlineList.innerHTML = '<div style="color:#64748b; font-size:11px; padding:10px 12px;">暂无章节标记 (\\section)</div>';
    return;
  }

  items.forEach(it => {
    // Check if any ancestor is collapsed
    let hiddenByAncestor = false;
    let p = it.parentIdx;
    while (p !== -1) {
      if (_collapsedOutlineKeys.has(items[p].key)) {
        hiddenByAncestor = true;
        break;
      }
      p = items[p].parentIdx;
    }
    if (hiddenByAncestor) return;

    const isCollapsed = it.hasChildren && _collapsedOutlineKeys.has(it.key);
    const div = document.createElement('div');
    div.className = `outline-item outline-level-${it.level}${isCollapsed ? ' is-collapsed' : ''}`;
    const numPrefix = it.numStr ? `${it.numStr} ` : '';
    div.title = `跳转至第 ${it.line + 1} 行: ${numPrefix}${it.title}`;

    if (it.hasChildren) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `outline-toggle-btn${isCollapsed ? ' collapsed' : ''}`;
      toggleBtn.title = isCollapsed ? '展开子章节' : '收起子章节';
      toggleBtn.textContent = isCollapsed ? '▸' : '▾';
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (_collapsedOutlineKeys.has(it.key)) {
          _collapsedOutlineKeys.delete(it.key);
        } else {
          _collapsedOutlineKeys.add(it.key);
        }
        persistCollapsedOutlineKeys();
        updateOutline();
      });
      div.appendChild(toggleBtn);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'outline-toggle-spacer';
      div.appendChild(spacer);
    }

    if (it.numStr) {
      const numSpan = document.createElement('span');
      numSpan.className = 'outline-num';
      numSpan.textContent = it.numStr;
      div.appendChild(numSpan);
    }

    const labelSpan = document.createElement('span');
    labelSpan.className = 'outline-label';
    labelSpan.textContent = it.title;
    div.appendChild(labelSpan);

    if (isCollapsed && it.descendantCount > 0) {
      const countSpan = document.createElement('span');
      countSpan.className = 'outline-child-count';
      countSpan.textContent = String(it.descendantCount);
      countSpan.title = `已收起 ${it.descendantCount} 个子章节`;
      div.appendChild(countSpan);
    }

    div.addEventListener('click', () => {
      if (editor) {
        editor.setCursor({ line: it.line, ch: 0 }, null, { scroll: false });
        editor.focus();
        scrollEditorPosToUpperHalf({ line: it.line, ch: 0 }, 0.18);
      }
    });
    outlineList.appendChild(div);
  });
}

function initOutlineResizer() {
  const outlineResizer = document.getElementById('outline-resizer');
  const outlineContainer = document.getElementById('file-outline-container');
  if (!outlineResizer || !outlineContainer) return;

  let isDragging = false;
  let startY = 0;
  let startHeight = 0;
  let rafId = null;

  outlineResizer.addEventListener('mousedown', (e) => {
    isDragging = true;
    startY = e.clientY;
    startHeight = outlineContainer.offsetHeight;
    outlineResizer.classList.add('dragging');
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    pdfPane.style.pointerEvents = 'none';
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const currentY = e.clientY;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      const deltaY = startY - currentY;
      const newHeight = Math.min(Math.max(startHeight + deltaY, 32), 480);
      outlineContainer.style.height = `${newHeight}px`;
    });
  });

  window.addEventListener('mouseup', () => {
    if (isDragging) {
      isDragging = false;
      if (rafId) cancelAnimationFrame(rafId);
      outlineResizer.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      pdfPane.style.pointerEvents = '';
    }
  });

  // Expand / Collapse all sections buttons
  const btnExpandAll = document.getElementById('btn-outline-expand-all');
  const btnCollapseAll = document.getElementById('btn-outline-collapse-all');
  if (btnExpandAll) {
    btnExpandAll.addEventListener('click', (e) => {
      e.stopPropagation();
      _lastOutlineParentKeys.forEach(k => _collapsedOutlineKeys.delete(k));
      persistCollapsedOutlineKeys();
      updateOutline();
    });
  }
  if (btnCollapseAll) {
    btnCollapseAll.addEventListener('click', (e) => {
      e.stopPropagation();
      _lastOutlineParentKeys.forEach(k => _collapsedOutlineKeys.add(k));
      persistCollapsedOutlineKeys();
      updateOutline();
    });
  }

  // Toggle outline collapsed
  const toggleBtn = document.getElementById('outline-header-toggle');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', (e) => {
      if (e.target.closest('.outline-actions')) return;
      outlineContainer.classList.toggle('collapsed');
    });
  }

  // Gentle wheel scroll speed on the compact file-outline list so one wheel notch (~100-120px)
  // doesn't skip several section items at once.
  const outlineList = document.getElementById('file-outline-list');
  if (outlineList) {
    outlineList.addEventListener('wheel', (e) => {
      if (e.ctrlKey || outlineList.scrollHeight <= outlineList.clientHeight) return;
      e.preventDefault();
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 24;
      else if (e.deltaMode === 2) dy *= outlineList.clientHeight;
      const step = Math.abs(dy) >= 40
        ? Math.sign(dy) * Math.min(72, Math.max(24, Math.abs(dy) * 0.34))
        : dy * 0.65;
      outlineList.scrollTop += step;
    }, { passive: false });
  }
}

async function switchActiveFile(relPath, options = {}) {
  const skipSave = Boolean(options && options.skipSave);
  // If user requested a non-editable media/view-only file, route to previewMediaFile
  if (!isEditableFile(relPath)) {
    const ext = relPath.split('.').pop().toLowerCase();
    await previewMediaFile({ path: relPath, name: relPath.split('/').pop(), ext });
    return;
  }

  const mediaWrapper = document.getElementById('media-preview-wrapper');
  const editorWrapper = document.getElementById('editor-wrapper');
  const editorTools = document.getElementById('editor-tools');
  const formatBar = document.getElementById('editor-format-bar');

  if (currentActiveFile === relPath) {
    if (mediaWrapper && editorWrapper) {
      mediaWrapper.classList.add('hidden');
      editorWrapper.style.display = 'block';
    }
    if (formatBar) {
      formatBar.classList.remove('hidden');
      formatBar.style.display = '';
    }
    if (editorTools) {
      editorTools.classList.remove('hidden');
      editorTools.style.display = '';
    }
    renderEditorTabs();
    return;
  }

  // Cancel pending timers from previous file before switching
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  if (compileDebounceTimer) {
    clearTimeout(compileDebounceTimer);
    compileDebounceTimer = null;
  }

  // Save previous file's undo/redo history in memory before switching away
  if (!skipSave) {
    const prevFileKey = (currentProjectId && currentActiveFile && isEditableFile(currentActiveFile))
      ? `${currentProjectId}::${currentActiveFile}`
      : null;
    if (prevFileKey && editor && typeof editor.getHistory === 'function') {
      _editorHistoryCache.set(prevFileKey, {
        content: editor.getValue(),
        history: editor.getHistory()
      });
    }

    // Flush save previous file first only if it was an editable file
    if (isEditableFile(currentActiveFile)) {
      await saveContent();
    }
  }
  currentActiveFile = relPath;
  openEditorTab(relPath);

  if (mediaWrapper && editorWrapper) {
    mediaWrapper.classList.add('hidden');
    editorWrapper.style.display = 'block';
  }
  if (formatBar) {
    formatBar.classList.remove('hidden');
    formatBar.style.display = '';
  }
  if (editorTools) {
    editorTools.classList.remove('hidden');
    editorTools.style.display = '';
  }

  const fileNameHeader = document.querySelector('.pane-header .file-name');
  if (fileNameHeader) fileNameHeader.textContent = `📄 ${relPath}`;

  try {
    const res = await fetch(`/api/projects/${currentProjectId}/content?path=${encodeURIComponent(relPath)}`);
    const data = await res.json();
    if (data.content !== undefined) {
      isSwitchingFile = true;
      try {
        editor.setValue(data.content);
        const histKey = `${currentProjectId}::${relPath}`;
        const cachedHist = _editorHistoryCache.get(histKey);
        if (cachedHist && cachedHist.content === data.content && typeof editor.setHistory === 'function') {
          editor.setHistory(cachedHist.history);
        } else if (typeof editor.clearHistory === 'function') {
          editor.clearHistory();
        }
      } finally {
        isSwitchingFile = false;
      }
      updateUndoRedoButtons();
      _lastAnchorEditorWidth = getEditorViewportWidth();
      _liveEditorAnchor = captureEditorScrollAnchor();
      loadFileTree();
      updateOutline();
      renderEditorTabs();
      setSaveStatus('saved');

      if (data.active_engine) {
        updateTopbarEnginePill(data.active_engine);
      }
      if (data.engine_diagnostic) {
        showDiagnosticBanner({ ...data.engine_diagnostic, source: 'auto_detect' });
      } else if (_activeDiagnostic && _activeDiagnostic.source === 'auto_detect') {
        hideDiagnosticBanner();
      }

      // If switching to a standalone LaTeX document, check if its compiled PDF exists and show it
      if (relPath.toLowerCase().endsWith('.tex') && (data.content.includes('\\documentclass') || data.content.includes('\\begin{document}'))) {
        const testUrl = `/api/projects/${currentProjectId}/pdf?doc=${encodeURIComponent(relPath)}`;
        fetch(testUrl, { method: 'HEAD' }).then(headRes => {
          if (headRes.ok) {
            showPdf(`${testUrl}&t=${Date.now()}`);
          }
        }).catch(() => {});
      }
    }
  } catch (err) {
    console.error('Failed to switch file:', err);
  }
}

let currentUploadTargetDir = '';

async function deleteProjectFile(relPath) {
  const isActiveAffected = Boolean(
    currentActiveFile && (currentActiveFile === relPath || currentActiveFile.startsWith(relPath + '/'))
  );
  if (isActiveAffected) {
    if (saveDebounceTimer) {
      clearTimeout(saveDebounceTimer);
      saveDebounceTimer = null;
    }
    if (compileDebounceTimer) {
      clearTimeout(compileDebounceTimer);
      compileDebounceTimer = null;
    }
  }
  try {
    const res = await fetch(`/api/projects/${currentProjectId}/delete_file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: relPath })
    });
    const data = await res.json();
    if (data.success) {
      if (currentProjectId) {
        const prefix = `${currentProjectId}::`;
        for (const key of Array.from(_editorHistoryCache.keys())) {
          if (key === prefix + relPath || key.startsWith(prefix + relPath + '/')) {
            _editorHistoryCache.delete(key);
          }
        }
      }
      const rootDoc = getActiveRootDocument();
      openEditorTabs = openEditorTabs.filter(p => p !== relPath && !p.startsWith(relPath + '/'));
      if (!openEditorTabs.includes(rootDoc)) {
        openEditorTabs.unshift(rootDoc);
      }
      if (isActiveAffected) {
        if (saveDebounceTimer) {
          clearTimeout(saveDebounceTimer);
          saveDebounceTimer = null;
        }
        await switchActiveFile(rootDoc, { skipSave: true });
      } else {
        loadFileTree();
        renderEditorTabs();
      }
    } else {
      alert('删除失败: ' + data.error);
    }
  } catch (err) {
    alert('删除异常: ' + err);
  }
}

async function uploadFilesToProject(fileList, targetDir = '') {
  if (!currentProjectId || !fileList || fileList.length === 0) return;

  const files = Array.from(fileList);
  const conflicts = [];
  for (const f of files) {
    const baseName = (f.name || '').split(/[\\/]/).pop();
    if (!baseName) continue;
    const existing = getTreeConflictItem(baseName, targetDir);
    if (existing) {
      conflicts.push({ name: baseName, isDir: false, targetIsDir: Boolean(existing.is_dir) });
    }
  }

  let conflictMode = 'overwrite';
  const renameMap = {};
  if (conflicts.length > 0) {
    const choice = await promptDropConflictModal({
      targetDir,
      conflicts,
      allowOverwrite: !conflicts.some(c => c.targetIsDir)
    });
    if (!choice) return;
    conflictMode = choice.action === 'rename' ? 'rename' : 'overwrite';
    if (conflictMode === 'rename' && choice.newName && conflicts.length === 1) {
      renameMap[conflicts[0].name] = choice.newName;
    }
  }

  setCompileStatus('compiling', '正在上传文件/图片...');
  fetch('/api/system/heartbeat', { method: 'POST' }).catch(() => {});
  const formData = new FormData();
  if (targetDir) {
    formData.append('target_dir', targetDir);
  }
  formData.append('conflict_mode', conflictMode);
  if (Object.keys(renameMap).length > 0) {
    formData.append('rename_map', JSON.stringify(renameMap));
  }
  for (let i = 0; i < files.length; i++) {
    formData.append('files', files[i]);
  }

  try {
    const res = await fetch(`/api/projects/${currentProjectId}/upload_file`, {
      method: 'POST',
      body: formData
    });
    const data = await res.json();
    if (data.success) {
      if (targetDir && collapsedFolders.has(targetDir)) {
        collapsedFolders.delete(targetDir);
        saveCollapsedFolders();
      }
      const dirLabel = targetDir ? `到「${targetDir}」` : '到根目录';
      setCompileStatus('success', `成功上传 ${data.uploaded.length} 个文件${dirLabel}`);
      showQuickToast(`✅ 已上传 ${data.uploaded.length} 个文件${dirLabel}`);
      await loadFileTree();
      if (conflictMode === 'overwrite' && currentActiveFile) {
        const prefix = targetDir ? `${targetDir}/` : '';
        for (const uploadedName of (data.uploaded || [])) {
          if (`${prefix}${uploadedName}` === currentActiveFile) {
            await reloadActiveEditorFromDiskIfOpen(currentActiveFile);
            break;
          }
        }
      }
      triggerCompile(true);
    } else {
      setCompileStatus('error', '上传失败');
      alert('上传失败: ' + data.error);
    }
  } catch (err) {
    setCompileStatus('error', '上传异常');
    alert('上传异常: ' + err);
  }
}

async function selectProject(projectId, cachedMeta = null) {
  // Cancel pending timers from previous project before switching
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  if (compileDebounceTimer) {
    clearTimeout(compileDebounceTimer);
    compileDebounceTimer = null;
  }

  isSwitchingProject = true;
  isSwitchingFile = true;
  projectFilesCache = [];
  currentProjectDiskDir = '';
  projectCitations = [];
  projectLabels = [];
  projectCustomCommands = [];

  // Immediately clear editor content during transition so stale code from
  // the previous project cannot leak, be read, or be accidentally auto-saved into the new project!
  if (editor && typeof editor.setValue === 'function') {
    editor.setValue('');
    if (typeof editor.clearHistory === 'function') {
      editor.clearHistory();
    }
  }

  currentProjectId = projectId;
  initProjectCollapsedFolders(projectId);
  hideDiagnosticBanner();
  hideErrors();

  let targetRoot = 'main.tex';
  try {
    let meta = cachedMeta || allProjectsCache.find(p => p.id === projectId);
    if (!meta) {
      try {
        const projRes = await fetch('/api/projects');
        const pData = await projRes.json();
        allProjectsCache = pData.projects || [];
        meta = allProjectsCache.find(p => p.id === projectId);
      } catch (e) {}
    }
    if (meta) {
      currentProjectMeta = meta;
      targetRoot = meta.root_document || 'main.tex';
      document.getElementById('current-project-title').textContent = meta.name;
      const langText = document.getElementById('current-project-lang-text');
      if (langText) {
        langText.textContent = meta.language === 'chinese' ? '🇨🇳 中文 (CTeX)' : '🇬🇧 英文 (Standard)';
      }
      updateLangDropdownChecks(meta.language);
      
      if (meta.has_pdf) {
        const initDoc = meta.last_compiled_doc || targetRoot;
        showPdf(`/api/projects/${projectId}/pdf?doc=${encodeURIComponent(initDoc)}&t=${Date.now()}`);
      } else {
        showPdfPlaceholder();
      }
    }

    currentActiveFile = targetRoot;
    openEditorTabs = [targetRoot];

    const formatBar = document.getElementById('editor-format-bar');
    if (formatBar) {
      formatBar.classList.remove('hidden');
      formatBar.style.display = '';
    }
    const editorTools = document.getElementById('editor-tools');
    if (editorTools) {
      editorTools.classList.remove('hidden');
      editorTools.style.display = '';
    }
    const mediaWrapper = document.getElementById('media-preview-wrapper');
    const editorWrapper = document.getElementById('editor-wrapper');
    if (mediaWrapper && editorWrapper) {
      mediaWrapper.classList.add('hidden');
      editorWrapper.style.display = 'block';
    }
    renderEditorTabs();
    const fileNameHeader = document.querySelector('.pane-header .file-name');
    if (fileNameHeader) fileNameHeader.textContent = `📄 ${targetRoot}`;

    // Update active state in UI
    document.querySelectorAll('.project-item').forEach(el => {
      el.classList.toggle('active', el.querySelector(`[data-id="${projectId}"]`) !== null);
    });

    // Parallel fetch: Load document content AND file tree simultaneously
    const [contentRes, fileTreeRes] = await Promise.all([
      fetch(`/api/projects/${projectId}/content?path=${encodeURIComponent(targetRoot)}`),
      fetch(`/api/projects/${projectId}/files`)
    ]);
    const [contentData, fileTreeData] = await Promise.all([
      contentRes.json(),
      fileTreeRes.json()
    ]);
    
    // Always load the true authoritative content from local disk
    if (editor && typeof editor.setValue === 'function') {
      editor.setValue(contentData.content || '');
      if (typeof editor.clearHistory === 'function') {
        editor.clearHistory();
      }
    }
    updateUndoRedoButtons();
    _lastAnchorEditorWidth = getEditorViewportWidth();
    _liveEditorAnchor = captureEditorScrollAnchor();
    lastSnapshotContent = contentData.content || '';
    lastSnapshotTimestamp = Date.now();
    try {
      localStorage.removeItem(`draft_${projectId}_${targetRoot}`);
    } catch (e) {}

    setSaveStatus('saved');

    // Render file tree & outline
    if (fileTreeData && fileTreeData.project_dir) {
      currentProjectDiskDir = fileTreeData.project_dir;
    }
    renderFileTree(fileTreeData.files || []);
    updateOutline();
    initSynctexBroadcastChannel();

    if (contentData.active_engine) {
      updateTopbarEnginePill(contentData.active_engine);
    }
    if (contentData.engine_diagnostic) {
      showDiagnosticBanner({ ...contentData.engine_diagnostic, source: 'auto_detect' });
    } else if (_activeDiagnostic && (_activeDiagnostic.source === 'auto_detect' || _activeDiagnostic.source === 'compiler')) {
      hideDiagnosticBanner();
    }
    
    // Defer non-critical citations, labels & project macros to background
    setTimeout(() => {
      fetchProjectCitations();
      fetchProjectLabels();
      fetchProjectCommands();
    }, 50);

    if (document.getElementById('view-history') && document.getElementById('view-history').classList.contains('active')) {
      loadProjectHistory();
    }
  } catch (err) {
    console.error('Failed to load project content:', err);
  } finally {
    isSwitchingFile = false;
    isSwitchingProject = false;
  }
}

async function saveContent() {
  if (!currentProjectId || !editor || isSwitchingProject || isSwitchingFile) return;
  if (!isEditableFile(currentActiveFile)) return;
  const content = editor.getValue();
  if (isSwitchingProject || isSwitchingFile) return;
  try {
    const res = await fetch(`/api/projects/${currentProjectId}/content?path=${encodeURIComponent(currentActiveFile)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, path: currentActiveFile })
    });
    const data = await res.json();
    const timeStr = data.saved_at || (new Date().toTimeString().split(' ')[0]);
    setSaveStatus('saved', timeStr);
    fetchProjectCommands();
  } catch (err) {
    setSaveStatus('error');
  }
}

async function triggerCompile(isManual = false) {
  if (!currentProjectId || isCompiling || isSwitchingProject) return false;
  isCompiling = true;
  let compileSucceeded = false;
  setCompileStatus('compiling', '编译中...');

  const payload = {};
  if (editor && currentActiveFile && isEditableFile(currentActiveFile) && !isSwitchingProject && !isSwitchingFile) {
    payload.content = editor.getValue();
    payload.path = currentActiveFile;
  }
  if (currentActiveFile) {
    payload.compile_target = currentActiveFile;
  }
  try {
    const res = await fetch(`/api/projects/${currentProjectId}/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await res.json();

    if (result.engine) {
      updateTopbarEnginePill(result.engine);
    }

    if (result.diagnostics && result.diagnostics.length > 0) {
      showDiagnosticBanner({ ...result.diagnostics[0], source: 'compiler' });
    } else {
      // Only auto-dismiss compiler / auto_detect diagnostics.
      // NEVER auto-dismiss user-action prompts (e.g. language switch recommendations),
      // allow the user sufficient time to read and choose "一键注释" or "保留现状".
      if (_activeDiagnostic && (_activeDiagnostic.source === 'compiler' || _activeDiagnostic.source === 'auto_detect')) {
        hideDiagnosticBanner();
      }
    }

    if (result.success) {
      compileSucceeded = true;
      lastCompileTimestamp = Date.now();
      lastCompileDurationSec = result.duration;
      setCompileStatus('success', `成功 (${result.duration}s)`);
      showPdf(result.pdf_url);
      hideErrors();
      updateCompileStatusTooltip();
      setSaveStatus('saved');

      if (synctexBroadcastChannel) {
        synctexBroadcastChannel.postMessage({
          type: 'pdf_updated',
          url: result.pdf_url
        });
      }
      fetchProjectCitations();
      fetchProjectLabels();
      fetchProjectCommands();
      lastSnapshotContent = editor ? editor.getValue() : '';
      lastSnapshotTimestamp = Date.now();
      if (document.getElementById('view-history') && document.getElementById('view-history').classList.contains('active')) {
        loadProjectHistory();
      }
    } else {
      lastCompileTimestamp = Date.now();
      lastCompileDurationSec = null;
      setCompileStatus('error', '编译报错');
      displayErrors(result.errors || [], result.log);
      updateCompileStatusTooltip();
    }
  } catch (err) {
    lastCompileTimestamp = Date.now();
    lastCompileDurationSec = null;
    setCompileStatus('error', '服务异常');
    displayErrors([{ line: 1, message: String(err) }], String(err));
    updateCompileStatusTooltip();
  } finally {
    isCompiling = false;
  }
  return compileSucceeded;
}

// --- 3.5 Native PDF.js Rendering, Link Navigation & Double-Click Bidirectional SyncTeX ---
let _lastPdfScrollKey = null;
let pdfFigureTargetsCache = new Map();
let _pdfFigureScanComplete = false;
let _pdfJumpHistory = [];

function updatePdfJumpBackButton() {
  const btn = document.getElementById('btn-pdf-jump-back');
  if (!btn) return;
  btn.classList.toggle('hidden', _pdfJumpHistory.length === 0);
}

function recordPdfFigureCaptionsFromText(pageNum, textContent) {
  if (!textContent || !Array.isArray(textContent.items)) return;
  // Group text items into visual lines by Y coordinate (~3pt tolerance)
  const lines = [];
  for (const it of textContent.items) {
    if (!it || !it.str || !it.transform) continue;
    const x = it.transform[4];
    const y = it.transform[5];
    let line = lines.find(l => Math.abs(l.y - y) <= 3.5);
    if (!line) {
      line = { y, minX: x, parts: [] };
      lines.push(line);
    }
    line.minX = Math.min(line.minX, x);
    line.parts.push({ x, str: it.str });
  }
  for (const line of lines) {
    line.parts.sort((a, b) => a.x - b.x);
    const full = line.parts.map(p => p.str).join('').replace(/\s+/g, ' ').trim();
    const m = full.match(/^(?:Figure|Fig\.?|图)\s*(\d+(?:\.\d+)?)\s*(?:[:：.—\-]|(?:\.\s+[A-Z\u4e00-\u9fa5]))/i);
    if (m) {
      const figNum = m[1];
      if (!pdfFigureTargetsCache.has(figNum)) {
        pdfFigureTargetsCache.set(figNum, { pageNum, pdfX: line.minX, pdfY: line.y });
      }
    }
  }
}

async function ensureAllPdfFigureCaptionsScanned(pdfDoc) {
  if (!pdfDoc || _pdfFigureScanComplete) return;
  for (let p = 1; p <= pdfDoc.numPages; p++) {
    try {
      const page = await pdfDoc.getPage(p);
      const tc = await page.getTextContent();
      recordPdfFigureCaptionsFromText(p, tc);
    } catch (e) {}
  }
  _pdfFigureScanComplete = true;
}

function scrollPdfContainerToPagePoint(pageNum, pdfX, pdfY, recordHistory = true) {
  const pageDiv = document.getElementById(`pdf-page-${pageNum}`);
  if (!pageDiv || !pdfContainer) return false;
  if (recordHistory) {
    _pdfJumpHistory.push(pdfContainer.scrollTop);
    if (_pdfJumpHistory.length > 20) _pdfJumpHistory.shift();
    updatePdfJumpBackButton();
  }

  const effScale = parseFloat(pageDiv.dataset.scale) || pdfScale;
  const unscaledH = parseFloat(pageDiv.dataset.pdfHeight) || 792;
  const topYInPage = (typeof pdfY === 'number' && !isNaN(pdfY))
    ? Math.max(0, (unscaledH - pdfY) * effScale)
    : 0;
  const leftXInPage = (typeof pdfX === 'number' && !isNaN(pdfX))
    ? Math.max(0, pdfX * effScale)
    : 60;

  const containerRect = pdfContainer.getBoundingClientRect();
  const pageRect = pageDiv.getBoundingClientRect();
  const pageTopInScroll = (pageRect.top - containerRect.top) + pdfContainer.scrollTop;
  const targetScrollTop = Math.max(0, pageTopInScroll + topYInPage - 72);
  pdfContainer.scrollTo({ top: targetScrollTop, behavior: 'smooth' });

  const overlay = pageDiv.querySelector('.pdf-highlight-overlay');
  if (overlay) {
    document.querySelectorAll('.synctex-highlight-box').forEach(el => el.remove());
    const box = document.createElement('div');
    box.className = 'synctex-highlight-box';
    box.style.left = Math.max(0, leftXInPage - 8) + 'px';
    box.style.top = Math.max(0, topYInPage - 14) + 'px';
    box.style.width = Math.max(120, Math.round(140 * effScale)) + 'px';
    box.style.height = Math.max(18, Math.round(18 * effScale)) + 'px';
    overlay.appendChild(box);
    setTimeout(() => { if (box.parentNode) box.remove(); }, 2200);
  }
  return true;
}

async function scrollToPdfDestination(pdfDoc, dest) {
  if (!pdfDoc || !dest) return false;
  try {
    const destArr = typeof dest === 'string' ? await pdfDoc.getDestination(dest) : dest;
    if (!Array.isArray(destArr) || destArr.length === 0) return false;

    const pageIdx = typeof destArr[0] === 'number'
      ? destArr[0]
      : await pdfDoc.getPageIndex(destArr[0]);
    const targetPageNum = pageIdx + 1;
    const mode = destArr[1] && destArr[1].name ? destArr[1].name : '';
    let pdfX = 60;
    let pdfY = null;
    if (mode === 'XYZ') {
      if (typeof destArr[2] === 'number') pdfX = destArr[2];
      if (typeof destArr[3] === 'number') pdfY = destArr[3];
    } else if (mode === 'FitH' || mode === 'FitBH') {
      if (typeof destArr[2] === 'number') pdfY = destArr[2];
    } else if (mode === 'FitR') {
      if (typeof destArr[2] === 'number') pdfX = destArr[2];
      if (typeof destArr[5] === 'number') pdfY = destArr[5];
    }
    return scrollPdfContainerToPagePoint(targetPageNum, pdfX, pdfY, true);
  } catch (err) {
    console.warn('Failed to resolve PDF destination:', dest, err);
    return false;
  }
}

async function jumpToPlainTextFigureRef(pdfDoc, rawNum) {
  if (!pdfDoc || !rawNum) return false;
  const baseNum = String(rawNum).replace(/[a-zA-Z]+$/, '');
  const destCandidates = [`figure.${rawNum}`, `figure.${baseNum}`, `figure*.${baseNum}`, `fig:${baseNum}`];
  for (const name of destCandidates) {
    try {
      const d = await pdfDoc.getDestination(name);
      if (d && await scrollToPdfDestination(pdfDoc, d)) {
        return true;
      }
    } catch (e) {}
  }

  await ensureAllPdfFigureCaptionsScanned(pdfDoc);
  const cap = pdfFigureTargetsCache.get(rawNum) || pdfFigureTargetsCache.get(baseNum);
  if (cap) {
    return scrollPdfContainerToPagePoint(cap.pageNum, cap.pdfX, cap.pdfY + 14, true);
  }
  return false;
}

async function renderPdfPageAnnotations(pdfDoc, page, viewport, annotLayerDiv) {
  if (!pdfDoc || !page || !viewport || !annotLayerDiv || typeof page.getAnnotations !== 'function') return;
  try {
    const annots = await page.getAnnotations({ intent: 'display' });
    if (!Array.isArray(annots) || annots.length === 0) return;

    for (const annot of annots) {
      if (!annot || annot.subtype !== 'Link' || !annot.rect) continue;
      if (!annot.dest && !annot.url && !annot.unsafeUrl) continue;

      const normRect = pdfjsLib.Util.normalizeRect(viewport.convertToViewportRectangle(annot.rect));
      const width = Math.max(4, normRect[2] - normRect[0]);
      const height = Math.max(4, normRect[3] - normRect[1]);

      const a = document.createElement('a');
      a.className = 'pdf-link-annot';
      a.style.left = normRect[0] + 'px';
      a.style.top = normRect[1] + 'px';
      a.style.width = width + 'px';
      a.style.height = height + 'px';

      const extUrl = annot.url || annot.unsafeUrl;
      if (extUrl) {
        a.href = extUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.title = `打开外部链接: ${extUrl}`;
      } else {
        a.href = '#';
        a.title = typeof annot.dest === 'string' ? `点击跳转到 ${annot.dest}` : '点击跳转到目标位置';
        a.addEventListener('click', async (e) => {
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) return;
          e.preventDefault();
          e.stopPropagation();
          await scrollToPdfDestination(pdfDoc, annot.dest);
        });
      }
      annotLayerDiv.appendChild(a);
    }
  } catch (err) {
    console.warn('AnnotationLayer render warning:', err);
  }
}

function handleTextLayerPlainFigureClick(e, textLayerDiv, pdfDoc) {
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const span = e.target && e.target.closest ? e.target.closest('.textLayer span') : null;
  if (!span || !textLayerDiv.contains(span)) return;

  const spanRect = span.getBoundingClientRect();
  // Collect neighboring spans on the same visual line so split tokens like "Fig." + " 10" match seamlessly
  const neighbors = [span];
  let prev = span.previousElementSibling;
  for (let i = 0; i < 4 && prev && prev.tagName === 'SPAN'; i++) {
    const r = prev.getBoundingClientRect();
    if (Math.abs(r.top - spanRect.top) > 10) break;
    neighbors.unshift(prev);
    prev = prev.previousElementSibling;
  }
  let next = span.nextElementSibling;
  for (let i = 0; i < 4 && next && next.tagName === 'SPAN'; i++) {
    const r = next.getBoundingClientRect();
    if (Math.abs(r.top - spanRect.top) > 10) break;
    neighbors.push(next);
    next = next.nextElementSibling;
  }

  let full = '';
  let targetStart = 0;
  let targetEnd = 0;
  for (const el of neighbors) {
    const s = el.textContent || '';
    if (el === span) {
      targetStart = full.length;
      targetEnd = full.length + s.length;
    }
    full += s;
  }

  const figRe = /(?:Figure|Fig\.?|图)\s*(\d+(?:\.\d+)?[a-zA-Z]?)/gi;
  let m;
  while ((m = figRe.exec(full)) !== null) {
    const mStart = m.index;
    const mEnd = m.index + m[0].length;
    if (mEnd >= targetStart && mStart <= targetEnd) {
      const after = full.slice(mEnd).trimStart();
      // Do not trigger when clicking the caption definition itself (e.g. "Figure 9: ...")
      if (mStart <= 2 && /^[:：]/.test(after)) return;
      if (/^(?:Figure|图)\s*\d/i.test(m[0]) && /^[:：.]/.test(after)) return;
      jumpToPlainTextFigureRef(pdfDoc, m[1]);
      return;
    }
  }
}

async function showPdf(url) {
  if (!url) return;
  currentPdfUrl = url;
  if (pdfPlaceholder) pdfPlaceholder.style.display = 'none';
  if (pdfContainer) pdfContainer.style.display = 'flex';
  const dlBtn = document.getElementById('btn-download-pdf');
  if (dlBtn) {
    dlBtn.href = url;
    const pName = (currentProjectMeta && currentProjectMeta.name) ? currentProjectMeta.name : 'paper';
    dlBtn.download = `${pName}.pdf`;
  }

  if (typeof pdfjsLib === 'undefined') {
    pdfContainer.innerHTML = '<div style="color:#ef4444;padding:20px;">PDF.js 渲染引擎未就绪</div>';
    return;
  }

  // Only reset scroll position when switching to a different project/document
  let nextScrollKey = currentProjectId || '';
  try {
    const parsed = new URL(url, window.location.origin);
    nextScrollKey += ':' + (parsed.searchParams.get('doc') || '');
  } catch (e) {}
  if (_lastPdfScrollKey !== nextScrollKey) {
    _lastPdfScrollKey = nextScrollKey;
    if (pdfContainer) pdfContainer.scrollTop = 0;
  }
  pdfFigureTargetsCache = new Map();
  _pdfFigureScanComplete = false;
  _pdfJumpHistory = [];
  updatePdfJumpBackButton();

  try {
    // Cancel any active render tasks
    pdfRenderTasks.forEach(t => { try { t.cancel(); } catch(e){} });
    pdfRenderTasks = [];

    const loadingTask = createPdfLoadingTask(url);
    currentPdfDoc = await loadingTask.promise;
    
    await renderAllPdfPages();
  } catch (err) {
    if (err.name !== 'RenderingCancelledException') {
      console.error('Error loading PDF with PDF.js:', err);
    }
  }
}

function showPdfPlaceholder() {
  currentPdfDoc = null;
  currentPdfUrl = null;
  pdfContainer.style.display = 'none';
  pdfPlaceholder.style.display = 'flex';
  updatePageIndicator(0, 0);
}

function updatePageIndicator(cur, total) {
  const el = document.getElementById('pdf-page-indicator');
  if (el) {
    el.textContent = total > 0 ? `第 ${cur} / ${total} 页` : '第 1 / 1 页';
  }
}

let pendingPdfRender = false;
let pdfRenderDebounceTimer = null;
let _pendingPdfZoomAnchor = null;

function getEffectivePdfScale() {
  const firstPage = pdfContainer ? pdfContainer.querySelector('.pdf-page-wrapper') : null;
  const rendered = firstPage ? parseFloat(firstPage.dataset.scale) : NaN;
  return (!isNaN(rendered) && rendered > 0) ? rendered : pdfScale;
}

function capturePdfZoomAnchor(clientX = null, clientY = null) {
  if (!pdfContainer) return null;
  const pages = pdfContainer.querySelectorAll('.pdf-page-wrapper');
  if (!pages.length) return null;
  const cRect = pdfContainer.getBoundingClientRect();
  if (cRect.width <= 0 || cRect.height <= 0) return null;
  if (clientX === null || clientY === null) {
    clientX = cRect.left + pdfContainer.clientWidth / 2;
    clientY = cRect.top + pdfContainer.clientHeight / 2;
  }
  const viewX = clientX - cRect.left;
  const viewY = clientY - cRect.top;

  let chosen = pages[0];
  let bestDist = Infinity;
  for (const pEl of pages) {
    const pRect = pEl.getBoundingClientRect();
    if (pRect.top <= clientY && pRect.bottom >= clientY) {
      chosen = pEl;
      break;
    }
    const dist = Math.min(Math.abs(clientY - pRect.top), Math.abs(clientY - pRect.bottom));
    if (dist < bestDist) {
      bestDist = dist;
      chosen = pEl;
    }
  }

  const pRect = chosen.getBoundingClientRect();
  const pageNum = parseInt(chosen.dataset.page || '1', 10);
  const xFrac = (clientX - pRect.left) / Math.max(1, pRect.width);
  const yFrac = (clientY - pRect.top) / Math.max(1, pRect.height);
  return { pageNum, xFrac, yFrac, viewX, viewY };
}

function requestPdfRender(delay = 40) {
  if (pdfRenderDebounceTimer) {
    clearTimeout(pdfRenderDebounceTimer);
  }
  pdfRenderDebounceTimer = setTimeout(() => {
    renderAllPdfPages();
  }, delay);
}

async function renderAllPdfPages() {
  if (!currentPdfDoc || !pdfContainer) return;
  if (isRenderingPdf) {
    // If a render is already running, abort current render tasks immediately
    // and flag that a new render is pending with the latest target scale!
    pendingPdfRender = true;
    pdfRenderTasks.forEach(t => { try { t.cancel(); } catch(e){} });
    pdfRenderTasks = [];
    return;
  }
  isRenderingPdf = true;
  pendingPdfRender = false;

  // Cancel prior renders
  pdfRenderTasks.forEach(t => { try { t.cancel(); } catch(e){} });
  pdfRenderTasks = [];

  // 1. Capture exact visible page & fractional offset BEFORE modifying DOM
  const zoomAnchor = _pendingPdfZoomAnchor;
  const prevScrollTop = pdfContainer.scrollTop;
  const prevScrollLeft = pdfContainer.scrollLeft;
  const prevPages = pdfContainer.querySelectorAll('.pdf-page-wrapper');
  let anchorPage = zoomAnchor ? zoomAnchor.pageNum : 1;
  let anchorFrac = 0;
  let prevAnchorPageWidth = 0;
  if (!zoomAnchor && prevScrollTop > 0 && prevPages.length > 0) {
    for (const pEl of prevPages) {
      const pTop = pEl.offsetTop;
      const pH = Math.max(1, pEl.offsetHeight);
      if (pTop + pH >= prevScrollTop) {
        anchorPage = parseInt(pEl.dataset.page || '1', 10);
        anchorFrac = Math.max(0, Math.min(1, (prevScrollTop - pTop) / pH));
        prevAnchorPageWidth = pEl.offsetWidth || 0;
        break;
      }
    }
  } else if (!zoomAnchor && prevPages.length > 0) {
    prevAnchorPageWidth = prevPages[0].offsetWidth || 0;
  }

  const numPages = currentPdfDoc.numPages;
  anchorPage = Math.max(1, Math.min(numPages, anchorPage));
  const dpr = window.devicePixelRatio || 1;

  try {
    // 2. Pre-build ALL sized page placeholders cleanly so scrollHeight never collapses to 0!
    const frag = document.createDocumentFragment();
    const pageMeta = [];
    const availWidth = Math.max(300, pdfContainer.clientWidth - 48);

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      if (pendingPdfRender) break;
      const page = await currentPdfDoc.getPage(pageNum);
      const unscaledViewport = page.getViewport({ scale: 1.0 });
      let scale = pdfScale;
      if (isFitWidth) {
        scale = availWidth / unscaledViewport.width;
      }
      const viewport = page.getViewport({ scale });

      const pageWrapper = document.createElement('div');
      pageWrapper.className = 'pdf-page-wrapper';
      pageWrapper.id = `pdf-page-${pageNum}`;
      pageWrapper.dataset.page = pageNum;
      pageWrapper.dataset.scale = scale;
      pageWrapper.dataset.pdfWidth = unscaledViewport.width;
      pageWrapper.dataset.pdfHeight = unscaledViewport.height;
      pageWrapper.style.width = Math.floor(viewport.width) + 'px';
      pageWrapper.style.height = Math.floor(viewport.height) + 'px';

      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-canvas';
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = Math.floor(viewport.width) + 'px';
      canvas.style.height = Math.floor(viewport.height) + 'px';

      const ctx = canvas.getContext('2d');
      ctx.scale(dpr, dpr);

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'textLayer';
      textLayerDiv.style.width = Math.floor(viewport.width) + 'px';
      textLayerDiv.style.height = Math.floor(viewport.height) + 'px';

      const annotLayerDiv = document.createElement('div');
      annotLayerDiv.className = 'pdf-annotation-layer';
      annotLayerDiv.style.width = Math.floor(viewport.width) + 'px';
      annotLayerDiv.style.height = Math.floor(viewport.height) + 'px';

      const highlightOverlay = document.createElement('div');
      highlightOverlay.className = 'pdf-highlight-overlay';

      pageWrapper.appendChild(canvas);
      pageWrapper.appendChild(textLayerDiv);
      pageWrapper.appendChild(annotLayerDiv);
      pageWrapper.appendChild(highlightOverlay);
      frag.appendChild(pageWrapper);

      // Overleaf-style Double Click in PDF -> Jump to Source Line (Backward SyncTeX)
      pageWrapper.addEventListener('dblclick', (e) => {
        if (currentViewMode === 'paper') {
          setViewMode('split');
        }
        const rect = pageWrapper.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const clickY = e.clientY - rect.top;
        const effScale = parseFloat(pageWrapper.dataset.scale) || pdfScale;
        const ptX = clickX / effScale;
        const ptY = clickY / effScale;
        triggerSyncTeXBackward(pageNum, ptX, ptY);
      });

      pageMeta.push({ pageNum, page, viewport, ctx, textLayerDiv, annotLayerDiv });
    }

    if (!pendingPdfRender) {
      // Atomic DOM swap + synchronous scroll restoration -> ZERO jump to Page 1!
      pdfContainer.innerHTML = '';
      pdfContainer.appendChild(frag);

      const targetEl = document.getElementById(`pdf-page-${anchorPage}`);
      if (zoomAnchor && targetEl) {
        _pendingPdfZoomAnchor = null;
        const cRect = pdfContainer.getBoundingClientRect();
        const tRect = targetEl.getBoundingClientRect();
        const targetContentTop = (tRect.top - cRect.top) + pdfContainer.scrollTop;
        const targetContentLeft = (tRect.left - cRect.left) + pdfContainer.scrollLeft;
        pdfContainer.scrollTop = Math.max(0, targetContentTop + zoomAnchor.yFrac * tRect.height - zoomAnchor.viewY);
        pdfContainer.scrollLeft = Math.max(0, targetContentLeft + zoomAnchor.xFrac * tRect.width - zoomAnchor.viewX);
      } else {
        if (targetEl && prevScrollTop > 0) {
          pdfContainer.scrollTop = Math.max(0, targetEl.offsetTop + anchorFrac * targetEl.offsetHeight);
        } else {
          pdfContainer.scrollTop = 0;
        }
        if (prevScrollLeft > 0 && targetEl && prevAnchorPageWidth > 0) {
          pdfContainer.scrollLeft = Math.max(0, prevScrollLeft * (targetEl.offsetWidth / prevAnchorPageWidth));
        } else {
          pdfContainer.scrollLeft = 0;
        }
      }
      updatePageIndicator(anchorPage, numPages);

      // 3. Render visible anchor page & nearby pages FIRST for instant sharpness
      pageMeta.sort((a, b) => {
        const ra = a.pageNum === anchorPage ? 0 : (a.pageNum > anchorPage ? (a.pageNum - anchorPage) * 2 - 1 : (anchorPage - a.pageNum) * 2);
        const rb = b.pageNum === anchorPage ? 0 : (b.pageNum > anchorPage ? (b.pageNum - anchorPage) * 2 - 1 : (anchorPage - b.pageNum) * 2);
        return ra - rb;
      });

      for (const item of pageMeta) {
        if (pendingPdfRender) break;
        const renderTask = item.page.render({ canvasContext: item.ctx, viewport: item.viewport });
        pdfRenderTasks.push(renderTask);
        await renderTask.promise;

        // Render PDF.js TextLayer for native text selection, search & copying
        try {
          const textContent = await item.page.getTextContent();
          recordPdfFigureCaptionsFromText(item.pageNum, textContent);
          const textLayerRender = pdfjsLib.renderTextLayer({
            textContentSource: textContent,
            container: item.textLayerDiv,
            viewport: item.viewport,
            textDivs: []
          });
          await textLayerRender.promise;

          const endOfContent = document.createElement('div');
          endOfContent.className = 'endOfContent';
          item.textLayerDiv.appendChild(endOfContent);

          item.textLayerDiv.addEventListener('mousedown', () => {
            endOfContent.classList.add('active');
          });
          item.textLayerDiv.addEventListener('click', (e) => {
            handleTextLayerPlainFigureClick(e, item.textLayerDiv, currentPdfDoc);
          });
        } catch (tErr) {
          if (tErr.name !== 'RenderingCancelledException') {
            console.warn('TextLayer render warning:', tErr);
          }
        }

        await renderPdfPageAnnotations(currentPdfDoc, item.page, item.viewport, item.annotLayerDiv);

        // Yield to browser event loop between pages to maintain 60fps UI responsiveness
        await new Promise(r => setTimeout(r, 8));
      }
    }
  } catch (err) {
    if (err.name !== 'RenderingCancelledException') {
      console.warn('PDF render error:', err);
    }
  } finally {
    isRenderingPdf = false;
    if (pendingPdfRender) {
      pendingPdfRender = false;
      setTimeout(() => renderAllPdfPages(), 15);
    }
  }
}

function initPdfControls() {
  const btnZoomIn = document.getElementById('btn-pdf-zoom-in');
  const btnZoomOut = document.getElementById('btn-pdf-zoom-out');
  const btnFitWidth = document.getElementById('btn-pdf-fit-width');
  const zoomText = document.getElementById('pdf-zoom-text');
  const btnJumpBack = document.getElementById('btn-pdf-jump-back');

  if (btnJumpBack) {
    btnJumpBack.addEventListener('click', () => {
      if (_pdfJumpHistory.length === 0 || !pdfContainer) return;
      const prevTop = _pdfJumpHistory.pop();
      pdfContainer.scrollTo({ top: Math.max(0, prevTop), behavior: 'smooth' });
      updatePdfJumpBackButton();
    });
  }

  if (btnZoomIn) {
    btnZoomIn.addEventListener('click', () => {
      _pendingPdfZoomAnchor = capturePdfZoomAnchor();
      if (isFitWidth) {
        pdfScale = getEffectivePdfScale();
        isFitWidth = false;
      }
      pdfScale = Math.min(3.0, Math.round((pdfScale + 0.15) * 100) / 100);
      if (zoomText) zoomText.textContent = Math.round(pdfScale * 100) + '%';
      requestPdfRender(40);
    });
  }

  if (btnZoomOut) {
    btnZoomOut.addEventListener('click', () => {
      _pendingPdfZoomAnchor = capturePdfZoomAnchor();
      if (isFitWidth) {
        pdfScale = getEffectivePdfScale();
        isFitWidth = false;
      }
      pdfScale = Math.max(0.4, Math.round((pdfScale - 0.15) * 100) / 100);
      if (zoomText) zoomText.textContent = Math.round(pdfScale * 100) + '%';
      requestPdfRender(40);
    });
  }

  if (btnFitWidth) {
    btnFitWidth.addEventListener('click', () => {
      _pendingPdfZoomAnchor = null;
      isFitWidth = true;
      if (zoomText) zoomText.textContent = '适应';
      requestPdfRender(40);
    });
  }

  const btnPdfJumpToCode = document.getElementById('btn-pdf-jump-to-code');
  if (btnPdfJumpToCode) {
    btnPdfJumpToCode.addEventListener('click', () => {
      if (currentViewMode === 'paper') {
        setViewMode('split');
      }
      jumpFromPdfToCode();
    });
  }

  // Deactivate any active PDF textLayer endOfContent shields on mouseup
  window.addEventListener('mouseup', () => {
    document.querySelectorAll('.textLayer .endOfContent.active').forEach(el => el.classList.remove('active'));
  });

  // Ctrl + Wheel to zoom inside PDF (anchored to mouse cursor position!)
  if (pdfContainer) {
    pdfContainer.addEventListener('wheel', (e) => {
      if (e.ctrlKey) {
        e.preventDefault();
        _pendingPdfZoomAnchor = capturePdfZoomAnchor(e.clientX, e.clientY);
        if (isFitWidth) {
          pdfScale = getEffectivePdfScale();
          isFitWidth = false;
        }
        const factor = e.deltaY < 0 ? 1.12 : (1 / 1.12);
        pdfScale = Math.max(0.4, Math.min(3.0, Math.round(pdfScale * factor * 100) / 100));
        if (zoomText) zoomText.textContent = Math.round(pdfScale * 100) + '%';
        requestPdfRender(50);
      }
    }, { passive: false });

    // Track scroll position for page indicator
    pdfContainer.addEventListener('scroll', () => {
      if (!currentPdfDoc) return;
      const pages = pdfContainer.querySelectorAll('.pdf-page-wrapper');
      const containerTop = pdfContainer.scrollTop;
      for (let p of pages) {
        if (p.offsetTop + p.clientHeight / 2 >= containerTop) {
          const curP = p.dataset.page || 1;
          updatePageIndicator(curP, currentPdfDoc.numPages);
          break;
        }
      }
    });
  }

  // PDF Eye-Care Filter Selector
  const filterSelect = document.getElementById('pdf-filter-select');
  if (filterSelect && pdfContainer) {
    const savedFilter = localStorage.getItem('paperleaf_pdf_filter') || 'normal';
    filterSelect.value = savedFilter;
    applyPdfFilter(savedFilter);

    filterSelect.addEventListener('change', (e) => {
      const selected = e.target.value;
      applyPdfFilter(selected);
      localStorage.setItem('paperleaf_pdf_filter', selected);
    });
  }
}

function applyPdfFilter(filterName) {
  if (!pdfContainer) return;
  pdfContainer.classList.remove('pdf-filter-normal', 'pdf-filter-dark', 'pdf-filter-green', 'pdf-filter-sepia');
  pdfContainer.classList.add(`pdf-filter-${filterName}`);
}

let lastCompileTimestamp = null;
let lastCompileDurationSec = null;

function updateCompileStatusTooltip() {
  if (!compileStatus) return;
  const ts = lastCompileTimestamp || window.lastCompileTimestamp;
  const dur = (lastCompileDurationSec !== null && lastCompileDurationSec !== undefined) ? lastCompileDurationSec : window.lastCompileDurationSec;
  if (!ts) {
    compileStatus.title = '尚未进行编译 (点击“编译”按钮或按 Ctrl+S 开始)';
    return;
  }
  const now = Date.now();
  const elapsedSec = Math.floor((now - ts) / 1000);
  let timeAgo = '';
  if (elapsedSec < 3) {
    timeAgo = '刚刚';
  } else if (elapsedSec < 60) {
    timeAgo = `${elapsedSec} 秒前`;
  } else if (elapsedSec < 3600) {
    const m = Math.floor(elapsedSec / 60);
    const s = elapsedSec % 60;
    timeAgo = `${m} 分 ${s} 秒前`;
  } else {
    const h = Math.floor(elapsedSec / 3600);
    const m = Math.floor((elapsedSec % 3600) / 60);
    timeAgo = `${h} 小时 ${m} 分前`;
  }
  const timeStr = new Date(ts).toTimeString().split(' ')[0];
  let msg = `上次编译：${timeStr} (${timeAgo})`;
  if (dur !== null && dur !== undefined) {
    msg += `\n本次编译用时：${dur}s`;
  }
  compileStatus.title = msg;
}

function setCompileStatus(type, text) {
  compileStatus.className = `status-indicator ${type}`;
  compileStatus.querySelector('.status-text').textContent = text;
  updateCompileStatusTooltip();
}

function initMediaPreviewInteractions() {
  const mediaContent = document.getElementById('media-preview-content');
  if (mediaContent) {
    // Mouse pan/grab
    mediaContent.addEventListener('mousedown', (e) => {
      const target = mediaContent.querySelector('img, canvas');
      if (!target) return;
      isMediaPanning = true;
      mediaContent.classList.add('grabbing');
      target.classList.add('grabbing');
      panStartX = e.clientX;
      panStartY = e.clientY;
      scrollStartLeft = mediaContent.scrollLeft;
      scrollStartTop = mediaContent.scrollTop;
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!isMediaPanning) return;
      const dx = e.clientX - panStartX;
      const dy = e.clientY - panStartY;
      mediaContent.scrollLeft = scrollStartLeft - dx;
      mediaContent.scrollTop = scrollStartTop - dy;
    });

    window.addEventListener('mouseup', () => {
      if (isMediaPanning) {
        isMediaPanning = false;
        mediaContent.classList.remove('grabbing');
        const target = mediaContent.querySelector('img, canvas');
        if (target) target.classList.remove('grabbing');
      }
    });

    // Ctrl + Wheel zoom towards cursor
    mediaContent.addEventListener('wheel', (e) => {
      const target = mediaContent.querySelector('img, canvas');
      if (!target) return;
      if (e.ctrlKey) {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        const rect = mediaContent.getBoundingClientRect();
        applyMediaZoom(mediaZoom * factor, e.clientX - rect.left, e.clientY - rect.top);
      }
    }, { passive: false });

    // Double click to reset
    mediaContent.addEventListener('dblclick', (e) => {
      if (mediaContent.querySelector('img, canvas')) {
        resetMediaZoom();
      }
    });
  }

  // Toolbar zoom buttons
  const btnZoomIn = document.getElementById('btn-media-zoom-in');
  const btnZoomOut = document.getElementById('btn-media-zoom-out');
  const btnFit = document.getElementById('btn-media-fit-width');
  if (btnZoomIn) btnZoomIn.addEventListener('click', () => applyMediaZoom(mediaZoom * 1.2));
  if (btnZoomOut) btnZoomOut.addEventListener('click', () => applyMediaZoom(mediaZoom / 1.2));
  if (btnFit) btnFit.addEventListener('click', fitMediaWidth);

  // Horizontal wheel scroll on tabs
  const tabsContainer = document.getElementById('editor-tabs-container');
  if (tabsContainer) {
    tabsContainer.addEventListener('wheel', (e) => {
      if (e.deltaY !== 0) {
        e.preventDefault();
        tabsContainer.scrollLeft += e.deltaY;
      }
    }, { passive: false });
  }

  // Horizontal wheel scroll on media preview toolbar
  const mediaToolbar = document.getElementById('media-preview-toolbar');
  if (mediaToolbar) {
    mediaToolbar.addEventListener('wheel', (e) => {
      if (e.deltaY !== 0 && !e.ctrlKey) {
        e.preventDefault();
        mediaToolbar.scrollLeft += e.deltaY;
      }
    }, { passive: false });
  }

  // Hover on compileStatus
  if (compileStatus) {
    compileStatus.addEventListener('mouseenter', updateCompileStatusTooltip);
  }

  // Initial render of tabs
  renderEditorTabs();
}

// --- 4. Error Handling ---
function displayErrors(errors, fullLog) {
  if (!errorPanel) return;
  errorList.innerHTML = '';
  if (errors.length === 0 && fullLog) {
    errors = [{ line: 1, message: fullLog.slice(0, 300) }];
  }
  
  if (errorTitle) {
    errorTitle.textContent = `⚠️ 编译报错 (${errors.length})`;
  }

  errors.forEach(err => {
    const item = document.createElement('div');
    item.className = 'error-item';
    const fileLabel = err.file ? `${err.file}:` : '';
    const lineNo = err.line || 1;
    item.textContent = `[${fileLabel}${lineNo}] ${err.message}`;
    item.title = `点击跳转至 ${err.file || '当前文件'} 第 ${lineNo} 行并高亮`;
    item.addEventListener('click', async () => {
      const mediaWrapper = document.getElementById('media-preview-wrapper');
      const editorWrapper = document.getElementById('editor-wrapper');
      if (mediaWrapper && editorWrapper) {
        mediaWrapper.classList.add('hidden');
        editorWrapper.style.display = 'block';
      }
      if (err.file && err.file !== currentActiveFile) {
        await switchActiveFile(err.file);
      }
      if (editor && editor.setCursor) {
        const lineIdx = Math.max(0, lineNo - 1);
        editor.setCursor({ line: lineIdx, ch: 0 });
        editor.scrollIntoView({ line: lineIdx, ch: 0 }, 140);
        editor.focus();

        const lineHandle = editor.addLineClass(lineIdx, 'background', 'cm-error-active-line');
        setTimeout(() => {
          editor.removeLineClass(lineHandle, 'background', 'cm-error-active-line');
        }, 2200);
      }
    });
    errorList.appendChild(item);
  });

  errorPanel.classList.remove('hidden');
  errorPanel.classList.remove('collapsed');
  const toggleIcon = document.getElementById('error-toggle-icon');
  if (toggleIcon) toggleIcon.textContent = '▼';
}

function hideErrors() {
  if (!errorPanel) return;
  errorPanel.classList.add('hidden');
  errorPanel.classList.add('collapsed');
  if (errorList) errorList.innerHTML = '';
  if (errorTitle) errorTitle.textContent = '⚠️ 编译报错 (0)';
}

// --- 5. Silky Smooth Resizable Splitters (Delta-Based, Zero Offset) ---
function initSplitters() {
  // Drawer Resizer
  let isDraggingDrawer = false;
  let drawerStartX = 0;
  let drawerStartWidth = 0;

  drawerResizer.addEventListener('mousedown', (e) => {
    if (e.target.closest('#btn-toggle-drawer-collapse')) return;
    if (document.body.classList.contains('drawer-collapsed')) return;
    isDraggingDrawer = true;
    drawerStartX = e.clientX;
    drawerStartWidth = drawer.offsetWidth;
    drawerResizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    pdfPane.style.pointerEvents = 'none'; // CRITICAL: Stop iframe from capturing mouse
    e.preventDefault();
  });

  // Center Split Resizer (Code vs PDF)
  let isDraggingSplit = false;
  let splitStartX = 0;
  let splitStartLeftWidth = 0;

  splitResizer.addEventListener('mousedown', (e) => {
    if (e.target.closest('#split-synctex-nav') || e.target.closest('#btn-toggle-pdf-collapse')) return;
    if (currentViewMode === 'code') return;
    isDraggingSplit = true;
    splitStartX = e.clientX;
    splitStartLeftWidth = editorPane.offsetWidth;
    splitResizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    pdfPane.style.pointerEvents = 'none'; // CRITICAL: Stop iframe from capturing mouse
    e.preventDefault();
  });

  let splitRafId = null;

  window.addEventListener('mousemove', (e) => {
    if (!isDraggingDrawer && !isDraggingSplit) return;
    const clientX = e.clientX;

    if (splitRafId) cancelAnimationFrame(splitRafId);
    splitRafId = requestAnimationFrame(() => {
      if (isDraggingDrawer) {
        const deltaX = clientX - drawerStartX;
        const newWidth = Math.min(Math.max(drawerStartWidth + deltaX, 160), 450);
        drawer.style.width = `${newWidth}px`;
      } else if (isDraggingSplit) {
        const deltaX = clientX - splitStartX;
        const workspaceRect = document.getElementById('main-workspace').getBoundingClientRect();
        const drawerWidth = document.body.classList.contains('drawer-collapsed') ? 0 : drawer.offsetWidth;
        const totalAvailable = workspaceRect.width - drawerWidth - splitResizer.offsetWidth;
        
        if (totalAvailable > 360) {
          const anchor = captureEditorScrollAnchor();
          const newLeftWidth = Math.min(Math.max(splitStartLeftWidth + deltaX, 180), totalAvailable - 180);
          splitRatio = newLeftWidth / totalAvailable;
          applySplitRatio();
          refreshEditorPreservingScroll(anchor, [0]);
        }
      }
    });
  });

  window.addEventListener('mouseup', () => {
    if (splitRafId) cancelAnimationFrame(splitRafId);
    if (isDraggingDrawer) {
      const anchor = captureEditorScrollAnchor();
      isDraggingDrawer = false;
      drawerResizer.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      pdfPane.style.pointerEvents = '';
      refreshEditorPreservingScroll(anchor, [0]);
    }
    if (isDraggingSplit) {
      const anchor = captureEditorScrollAnchor();
      isDraggingSplit = false;
      splitResizer.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      pdfPane.style.pointerEvents = '';
      try {
        localStorage.setItem('paperleaf_split_ratio', splitRatio.toString());
      } catch (e) {}
      refreshEditorPreservingScroll(anchor, [0]);
    }
  });
}

// --- 6. View Mode Switching ---
function setViewMode(mode) {
  const prevMode = currentViewMode;
  if (prevMode !== 'paper') {
    const captured = getBestPreChangeEditorAnchor();
    if (captured) _savedEditorScrollAnchor = captured;
  }
  const anchorToRestore = _savedEditorScrollAnchor;

  currentViewMode = mode;
  document.body.classList.remove('mode-code', 'mode-paper');
  document.querySelectorAll('.btn-toggle').forEach(b => b.classList.remove('active'));

  const btnCollapse = document.getElementById('btn-toggle-pdf-collapse');
  if (btnCollapse) {
    btnCollapse.title = (mode === 'code')
      ? '展开右侧 PDF 预览 (恢复分栏对照)'
      : '折叠右侧 PDF 预览 (进入纯代码模式)';
  }

  if (mode === 'code') {
    document.body.classList.add('mode-code');
    document.getElementById('btn-view-code').classList.add('active');
  } else if (mode === 'paper') {
    document.body.classList.add('mode-paper');
    document.getElementById('btn-view-paper').classList.add('active');
    hideMathTooltip();
  } else {
    // split mode
    document.getElementById('btn-view-split').classList.add('active');
    applySplitRatio();
  }

  if (mode !== 'paper') {
    refreshEditorPreservingScroll(anchorToRestore, [0, 80]);
    setTimeout(() => scheduleMathPreviewUpdate(editor), 100);
  }
  if (mode !== 'code' && isFitWidth && currentPdfDoc) {
    requestPdfRender(80);
  }
}

// --- 7. Project Creation & Deletion ---
function initProjectModal() {
  const modal = document.getElementById('modal-new-project');
  const btnNew = document.getElementById('btn-new-project');
  const btnClose = document.getElementById('btn-close-modal');
  const btnCancel = document.getElementById('btn-cancel-modal');
  const btnConfirm = document.getElementById('btn-confirm-create');
  const inputName = document.getElementById('input-project-name');

  // Handle template card clicks
  const templateCards = document.querySelectorAll('.template-card');
  templateCards.forEach(card => {
    card.addEventListener('click', () => {
      templateCards.forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
      const radio = card.querySelector('input[type="radio"]');
      if (radio) radio.checked = true;
    });
  });

  btnNew.addEventListener('click', () => {
    inputName.value = '';
    modal.classList.remove('hidden');
    inputName.focus();
  });

  const closeModal = () => modal.classList.add('hidden');
  btnClose.addEventListener('click', closeModal);
  btnCancel.addEventListener('click', closeModal);

  if (new URLSearchParams(window.location.search).get('modal') === 'templates') {
    modal.classList.remove('hidden');
  }

  btnConfirm.addEventListener('click', async () => {
    const name = inputName.value.trim() || '未命名论文项目';
    const checkedRadio = document.querySelector('input[name="project-template"]:checked') || document.querySelector('input[name="project-lang"]:checked');
    const templateKey = checkedRadio ? checkedRadio.value : 'chinese';

    try {
      const res = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, template: templateKey, language: templateKey })
      });
      const data = await res.json();
      closeModal();
      await loadProjects();
      await selectProject(data.project.id);
      triggerCompile(true);
    } catch (err) {
      alert('创建项目失败: ' + err);
    }
  });
}

async function confirmDeleteProject(id, name) {
  const msg = `确定要删除项目【${name}】吗？\n\n` +
    `✓ 仅删除软件内部存储的源码及预览缓存（释放本地磁盘空间）。\n` +
    `✓ 请放心：绝不会影响你已经下载或导出到电脑其他位置的 PDF 文件！`;
  if (confirm(msg)) {
    try {
      await fetch(`/api/projects/${id}`, { method: 'DELETE' });
      if (currentProjectId === id) {
        currentProjectId = null;
      }
      await loadProjects();
    } catch (err) {
      alert('删除失败: ' + err);
    }
  }
}

// --- 8. ZIP Archive Upload & Export ---
function initZipFeatures() {
  const btnImport = document.getElementById('btn-import-zip');
  const inputZip = document.getElementById('input-zip-file');

  if (btnImport && inputZip) {
    btnImport.addEventListener('click', () => {
      inputZip.value = '';
      inputZip.click();
    });

    inputZip.addEventListener('change', async () => {
      const file = inputZip.files[0];
      if (!file) return;
      await uploadZipFile(file);
    });
  }

  // Drag and drop ZIP support
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
  });

  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const file = e.dataTransfer.files[0];
      if (file.name.toLowerCase().endsWith('.zip')) {
        if (confirm(`检测到拖入压缩包【${file.name}】，是否立即作为新项目导入？`)) {
          await uploadZipFile(file);
        }
      }
    }
  });
}

async function uploadZipFile(file) {
  setCompileStatus('compiling', '正在解压导入 ZIP...');
  // Send instant heartbeat to ensure backend is fully aware
  fetch('/api/system/heartbeat', { method: 'POST' }).catch(() => {});
  const formData = new FormData();
  formData.append('file', file);

  try {
    const res = await fetch('/api/projects/upload_zip', {
      method: 'POST',
      body: formData
    });
    const result = await res.json();
    if (result.success) {
      setCompileStatus('success', 'ZIP 导入成功');
      await loadProjects();
      await selectProject(result.project.id);
      triggerCompile(true);
    } else {
      setCompileStatus('error', '导入失败');
      alert('导入失败: ' + (result.error || '未知错误'));
    }
  } catch (err) {
    setCompileStatus('error', '上传异常');
    alert('上传异常: ' + err);
  }
}

// --- 9. Storage / Engine / Settings Modal ---
let _engineInstallPollTimer = null;
let _latestEngineInfo = null;

function updateTopbarEnginePill(activeEngine) {
  const pill = document.getElementById('engine-status-pill');
  const pillText = document.getElementById('engine-status-pill-text');
  if (!pill || !pillText) return;
  const isPdf = activeEngine === 'pdflatex';
  pill.classList.toggle('is-pdflatex', isPdf);
  pillText.textContent = isPdf ? '📘 pdfLaTeX' : '⚡ Tectonic';
  pill.title = isPdf
    ? '当前编译引擎：pdfLaTeX（点击打开设置可切换或卸载）'
    : '当前编译引擎：Tectonic 内置 XeTeX（点击可切换或安装 pdfLaTeX）';
}

function renderEngineState(info) {
  if (!info) return;
  _latestEngineInfo = info;
  const active = info.active_engine || 'tectonic';
  const pdfInfo = info.pdflatex || {};
  const inst = info.install_state || {};

  updateTopbarEnginePill(active);

  const badge = document.getElementById('engine-active-badge');
  if (badge) {
    badge.textContent = `当前引擎：${active === 'pdflatex' ? 'pdfLaTeX' : 'Tectonic'}`;
    badge.className = `font-badge ${active === 'pdflatex' ? 'badge-primary' : 'badge-success'}`;
  }

  const tecCard = document.getElementById('engine-card-tectonic');
  const pdfCard = document.getElementById('engine-card-pdflatex');
  const tecStateBadge = document.getElementById('tectonic-state-badge');
  const btnSelTec = document.getElementById('btn-select-tectonic');

  if (tecCard) tecCard.classList.toggle('active', active === 'tectonic');
  if (pdfCard) pdfCard.classList.toggle('active', active === 'pdflatex');

  if (tecStateBadge) {
    tecStateBadge.textContent = active === 'tectonic' ? '使用中' : '内置就绪';
    tecStateBadge.className = `font-badge ${active === 'tectonic' ? 'badge-primary' : 'badge-muted'}`;
  }
  if (btnSelTec) {
    if (active === 'tectonic') {
      btnSelTec.textContent = '✓ 当前使用中';
      btnSelTec.className = 'btn btn-xs btn-primary';
      btnSelTec.disabled = true;
    } else {
      btnSelTec.textContent = '🔄 切换使用';
      btnSelTec.className = 'btn btn-xs btn-subtle';
      btnSelTec.disabled = false;
    }
  }

  const pdfStateBadge = document.getElementById('pdflatex-state-badge');
  const pdfStatusText = document.getElementById('pdflatex-status-text');
  const pdfVerLine = document.getElementById('pdflatex-version-line');
  const infoPdfPath = document.getElementById('info-pdflatex-path');
  const btnInstall = document.getElementById('btn-install-pdflatex');
  const btnSelPdf = document.getElementById('btn-select-pdflatex');
  const btnUninstall = document.getElementById('btn-uninstall-pdflatex');
  const progWrap = document.getElementById('pdflatex-install-progress');
  const progMsg = document.getElementById('pdflatex-progress-msg');
  const progPct = document.getElementById('pdflatex-progress-pct');
  const progFill = document.getElementById('pdflatex-progress-fill');

  const isInstalling = ['fetching_url', 'downloading', 'extracting', 'verifying'].includes(inst.status);

  if (progWrap) {
    if (isInstalling || inst.status === 'error') {
      progWrap.classList.remove('hidden');
      if (progMsg) progMsg.textContent = inst.message || '处理中...';
      if (progPct) progPct.textContent = isInstalling ? `${inst.percent || 0}%` : '失败';
      if (progFill) {
        progFill.style.width = `${inst.percent || 0}%`;
        progFill.style.background = inst.status === 'error' ? '#ef4444' : '';
      }
    } else {
      progWrap.classList.add('hidden');
    }
  }

  if (pdfInfo.installed) {
    const sizeText = (pdfInfo.disk_size_mb !== null && pdfInfo.disk_size_mb !== undefined && pdfInfo.disk_size_mb > 0)
      ? ` · ${pdfInfo.disk_size_mb} MB`
      : '';
    if (pdfStateBadge) {
      if (active === 'pdflatex') {
        pdfStateBadge.textContent = '使用中';
        pdfStateBadge.className = 'font-badge badge-primary';
      } else {
        pdfStateBadge.textContent = pdfInfo.source === 'system' ? '系统已安装' : '已安装';
        pdfStateBadge.className = 'font-badge badge-success';
      }
    }
    if (pdfStatusText) {
      pdfStatusText.textContent = `${pdfInfo.source_label}${sizeText} · 支持 microtype 字体微缩放，1:1 对齐 Overleaf 默认排版`;
    }
    if (pdfVerLine) {
      pdfVerLine.textContent = `${pdfInfo.version || ''} (${pdfInfo.pdflatex_path || ''})`;
      pdfVerLine.classList.remove('hidden');
    }
    if (infoPdfPath) {
      infoPdfPath.textContent = `${pdfInfo.install_dir || 'data\\engines\\TinyTeX'} (${pdfInfo.source_label}${sizeText})`;
    }
    if (btnInstall) btnInstall.classList.add('hidden');
    if (btnSelPdf) {
      btnSelPdf.classList.remove('hidden');
      if (active === 'pdflatex') {
        btnSelPdf.textContent = '✓ 当前使用中';
        btnSelPdf.className = 'btn btn-xs btn-primary';
        btnSelPdf.disabled = true;
      } else {
        btnSelPdf.textContent = '🔄 切换使用';
        btnSelPdf.className = 'btn btn-xs btn-subtle';
        btnSelPdf.disabled = false;
      }
    }
    if (btnUninstall) {
      if (pdfInfo.can_uninstall && !isInstalling) {
        btnUninstall.classList.remove('hidden');
        btnUninstall.disabled = false;
      } else {
        btnUninstall.classList.add('hidden');
      }
    }
  } else {
    if (pdfStateBadge) {
      pdfStateBadge.textContent = isInstalling ? '安装中...' : '未安装';
      pdfStateBadge.className = `font-badge ${isInstalling ? 'badge-primary' : 'badge-muted'}`;
    }
    if (pdfStatusText) {
      pdfStatusText.textContent = '支持 microtype 字体微缩放与 pdftex 专属指令 · 1:1 复现 Overleaf 默认英文期刊/顶会页数（约 70 MB 便携版，可随时彻底卸载）';
    }
    if (pdfVerLine) pdfVerLine.classList.add('hidden');
    if (infoPdfPath) infoPdfPath.textContent = 'data\\engines\\TinyTeX (未安装时零占用)';
    if (btnInstall) {
      btnInstall.classList.remove('hidden');
      btnInstall.disabled = isInstalling;
      btnInstall.textContent = isInstalling ? '⏳ 安装中...' : '📥 安装 pdfLaTeX';
    }
    if (btnSelPdf) btnSelPdf.classList.add('hidden');
    if (btnUninstall) btnUninstall.classList.add('hidden');
  }
}

async function refreshEngineStatus(includeSize = false) {
  try {
    const qs = new URLSearchParams();
    if (includeSize) qs.set('include_size', '1');
    if (currentProjectId) qs.set('project_id', currentProjectId);
    const res = await fetch(`/api/system/engine/status?${qs.toString()}`);
    const data = await res.json();
    if (data && data.success) {
      renderEngineState(data);
    }
    return data;
  } catch (err) {
    console.error('Failed to refresh engine status:', err);
  }
}

function stopEngineInstallPolling() {
  if (_engineInstallPollTimer) {
    clearInterval(_engineInstallPollTimer);
    _engineInstallPollTimer = null;
  }
}

function startEngineInstallPolling(recompileAfter = false) {
  stopEngineInstallPolling();
  _engineInstallPollTimer = setInterval(async () => {
    const info = await refreshEngineStatus(false);
    if (!info || !info.install_state) return;
    const st = info.install_state.status;
    if (st === 'done') {
      stopEngineInstallPolling();
      await refreshEngineStatus(true);
      showQuickToast('✅ pdfLaTeX (TinyTeX) 安装完成！');
      if (recompileAfter && currentProjectId) {
        hideDiagnosticBanner();
        triggerCompile(true);
      }
    } else if (st === 'error') {
      stopEngineInstallPolling();
      showQuickToast('❌ pdfLaTeX 安装失败，请检查网络或重试');
    }
  }, 600);
}

async function installPdflatexEngine(autoSwitch = true, recompileAfter = false) {
  try {
    const res = await fetch('/api/system/engine/install_pdflatex', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: currentProjectId || '', auto_switch: autoSwitch })
    });
    const data = await res.json();
    renderEngineState(data);
    if (data.success) {
      startEngineInstallPolling(recompileAfter);
    } else if (data.error) {
      if (data.install_state && ['fetching_url', 'downloading', 'extracting', 'verifying'].includes(data.install_state.status)) {
        startEngineInstallPolling(recompileAfter);
      } else {
        alert(data.error);
      }
    }
  } catch (err) {
    console.error('Install pdfLaTeX error:', err);
    alert('启动 pdfLaTeX 安装失败: ' + err.message);
  }
}

async function selectCompileEngine(engine, recompileAfter = false) {
  try {
    const res = await fetch('/api/system/engine/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine, project_id: currentProjectId || '' })
    });
    const data = await res.json();
    if (!data.success) {
      alert(data.error || '切换引擎失败');
      return;
    }
    renderEngineState(data);
    showQuickToast(`✅ 已切换为 ${engine === 'pdflatex' ? 'pdfLaTeX' : 'Tectonic'} 编译引擎`);
    if (recompileAfter && currentProjectId) {
      hideDiagnosticBanner();
      triggerCompile(true);
    }
  } catch (err) {
    console.error('Select engine error:', err);
    alert('切换引擎失败: ' + err.message);
  }
}

async function uninstallPdflatexEngine() {
  if (!confirm('确认彻底卸载便携版 pdfLaTeX (TinyTeX) 吗？\n\n卸载后将删除本地 data/engines/TinyTeX 目录并释放全部磁盘空间，同时自动切回内置 Tectonic 引擎。')) {
    return;
  }
  const btnUninstall = document.getElementById('btn-uninstall-pdflatex');
  if (btnUninstall) {
    btnUninstall.disabled = true;
    btnUninstall.textContent = '⏳ 卸载中...';
  }
  try {
    const res = await fetch('/api/system/engine/uninstall_pdflatex', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: currentProjectId || '' })
    });
    const data = await res.json();
    if (!data.success) {
      alert(data.error || '卸载失败');
      await refreshEngineStatus(true);
      return;
    }
    renderEngineState(data);
    showQuickToast(`🗑️ ${data.message || 'pdfLaTeX 已卸载'}`);
  } catch (err) {
    console.error('Uninstall pdfLaTeX error:', err);
    alert('卸载异常: ' + err.message);
  } finally {
    if (btnUninstall) {
      btnUninstall.disabled = false;
      btnUninstall.textContent = '🗑️ 卸载';
    }
  }
}

async function checkProjectEngineNeed() {
  if (!currentProjectId || !editor || !currentActiveFile || !currentActiveFile.toLowerCase().endsWith('.tex')) return;
  try {
    const res = await fetch(`/api/projects/${currentProjectId}/check_engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: editor.getValue(),
        path: currentActiveFile
      })
    });
    const data = await res.json();
    if (data && data.active_engine) {
      updateTopbarEnginePill(data.active_engine);
    }
    if (data && data.diagnostic) {
      showDiagnosticBanner({ ...data.diagnostic, source: 'auto_detect' });
    } else if (_activeDiagnostic && _activeDiagnostic.source === 'auto_detect') {
      hideDiagnosticBanner();
    }
  } catch (e) {}
}

async function refreshSystemStorageInfo(includeSize = false) {
  try {
    const qs = new URLSearchParams();
    if (includeSize) qs.set('include_size', '1');
    if (currentProjectId) qs.set('project_id', currentProjectId);
    const url = `/api/system/info?${qs.toString()}`;
    const res = await fetch(url);
    const info = await res.json();
    const cacheDirEl = document.getElementById('info-cache-dir');
    if (cacheDirEl) cacheDirEl.textContent = info.cache_dir;
    const cacheSizeEl = document.getElementById('info-cache-size');
    if (cacheSizeEl) {
      if (info.cache_size_mb !== null && info.cache_size_mb !== undefined) {
        cacheSizeEl.textContent = `${info.cache_size_mb} MB`;
      } else {
        cacheSizeEl.textContent = `待计算`;
      }
    }
    const projectsDirEl = document.getElementById('info-projects-dir');
    if (projectsDirEl) projectsDirEl.textContent = info.projects_dir;
    const drawerProjectsDir = document.getElementById('drawer-projects-dir');
    if (drawerProjectsDir && info.projects_dir) {
      drawerProjectsDir.textContent = info.projects_dir;
      drawerProjectsDir.title = info.projects_dir;
    }
    if (info.engine_info) {
      renderEngineState(info.engine_info);
      const st = info.engine_info.install_state && info.engine_info.install_state.status;
      if (['fetching_url', 'downloading', 'extracting', 'verifying'].includes(st)) {
        startEngineInstallPolling(false);
      }
    }
    return info;
  } catch (err) {
    console.error('Failed to load system info:', err);
  }
}

function initStorageModal() {
  const modal = document.getElementById('modal-storage');
  const btnOpen = document.getElementById('btn-settings');
  const btnClose = document.getElementById('btn-close-storage');
  const btnOk = document.getElementById('btn-ok-storage');

  if (!modal) return;

  // 1. Subnav Tab Switching (Fonts vs Storage vs History vs Revision)
  const btnTabFonts = document.getElementById('btn-tab-fonts');
  const btnTabStorage = document.getElementById('btn-tab-storage');
  const btnTabHistory = document.getElementById('btn-tab-history');
  const btnTabRevision = document.getElementById('btn-tab-revision');
  const btnFooterGenerateDiff = document.getElementById('btn-footer-generate-revision-diff');
  const paneFonts = document.getElementById('settings-tab-fonts');
  const paneStorage = document.getElementById('settings-tab-storage');
  const paneHistory = document.getElementById('settings-tab-history');
  const paneRevision = document.getElementById('settings-tab-revision');

  const switchTab = (tab) => {
    [btnTabFonts, btnTabStorage, btnTabHistory, btnTabRevision].forEach(b => { if (b) b.classList.remove('active'); });
    [paneFonts, paneStorage, paneHistory, paneRevision].forEach(p => { if (p) { p.classList.add('hidden'); p.style.display = 'none'; } });
    if (btnFooterGenerateDiff) {
      btnFooterGenerateDiff.classList.toggle('hidden', tab !== 'revision');
    }

    if (tab === 'fonts') {
      if (btnTabFonts) btnTabFonts.classList.add('active');
      if (paneFonts) {
        paneFonts.classList.remove('hidden');
        paneFonts.style.display = 'block';
      }
    } else if (tab === 'storage') {
      if (btnTabStorage) btnTabStorage.classList.add('active');
      if (paneStorage) {
        paneStorage.classList.remove('hidden');
        paneStorage.style.display = 'block';
      }
      refreshSystemStorageInfo(true);
    } else if (tab === 'history') {
      if (btnTabHistory) btnTabHistory.classList.add('active');
      if (paneHistory) {
        paneHistory.classList.remove('hidden');
        paneHistory.style.display = 'block';
      }
      loadHistorySettingsUI();
    } else if (tab === 'revision') {
      if (btnTabRevision) btnTabRevision.classList.add('active');
      if (paneRevision) {
        paneRevision.classList.remove('hidden');
        paneRevision.style.display = 'block';
      }
      loadRevisionDiffUI();
    }
  };

  if (btnTabFonts) btnTabFonts.addEventListener('click', () => switchTab('fonts'));
  if (btnTabStorage) btnTabStorage.addEventListener('click', () => switchTab('storage'));
  if (btnTabHistory) btnTabHistory.addEventListener('click', () => switchTab('history'));
  if (btnTabRevision) btnTabRevision.addEventListener('click', () => switchTab('revision'));

  // 2. Scan Local Installed Fonts
  const btnScanFonts = document.getElementById('btn-scan-fonts');
  const scannedWrapper = document.getElementById('scanned-fonts-wrapper');
  const scannedCount = document.getElementById('scanned-fonts-count');
  const scannedList = document.getElementById('scanned-fonts-list');
  let hasScannedFonts = false;

  const doScanFonts = async () => {
    if (btnScanFonts) {
      btnScanFonts.disabled = true;
      btnScanFonts.innerHTML = '⏳ 正在扫描系统字体...';
    }
    try {
      const res = await fetch('/api/system/fonts');
      const data = await res.json();
      if (data && data.installed) {
        if (scannedCount) scannedCount.textContent = data.installed_count || data.installed.length;
        if (scannedWrapper) {
          scannedWrapper.classList.remove('hidden');
          scannedWrapper.style.display = 'block';
        }
        if (scannedList) {
          scannedList.innerHTML = '';
          data.installed.forEach(font => {
            const chip = document.createElement('button');
            chip.className = 'font-chip';
            chip.type = 'button';
            chip.title = `点击复制字体名称：${font.name}`;
            chip.innerHTML = `<span>${escapeHtml(font.name)}</span>${font.file ? `<span class="font-chip-file">${escapeHtml(font.file)}</span>` : ''}`;
            chip.addEventListener('click', async () => {
              try {
                await navigator.clipboard.writeText(font.name);
                chip.classList.add('copied');
                const origHtml = chip.innerHTML;
                chip.innerHTML = `<span>✓ 已复制 ${escapeHtml(font.name)}</span>`;
                setTimeout(() => {
                  chip.innerHTML = origHtml;
                  chip.classList.remove('copied');
                }, 1200);
              } catch (err) {
                prompt('请按 Ctrl+C 复制字体名：', font.name);
              }
            });
            scannedList.appendChild(chip);
          });
        }
        if (btnScanFonts) btnScanFonts.innerHTML = '🔄 刷新扫描';
        hasScannedFonts = true;
      }
    } catch (err) {
      console.error('Scan fonts error:', err);
      if (btnScanFonts) btnScanFonts.innerHTML = '❌ 扫描失败，点击重试';
    } finally {
      if (btnScanFonts) btnScanFonts.disabled = false;
    }
  };

  if (btnScanFonts) {
    btnScanFonts.addEventListener('click', doScanFonts);
  }

  const openModal = async (initialTab = 'fonts') => {
    modal.classList.remove('hidden');
    switchTab(initialTab);
    if (initialTab === 'storage') {
      await refreshSystemStorageInfo(true);
    }
    if (!hasScannedFonts && initialTab === 'fonts') {
      doScanFonts();
    }
  };

  window.openSettingsModal = (tab = 'fonts') => openModal(tab);

  const closeModal = () => {
    modal.classList.add('hidden');
  };

  if (btnOpen) btnOpen.addEventListener('click', () => openModal('fonts'));
  if (btnClose) btnClose.addEventListener('click', closeModal);
  if (btnOk) btnOk.addEventListener('click', closeModal);

  // Engine controls & topbar engine indicator pill
  const enginePill = document.getElementById('engine-status-pill');
  if (enginePill) {
    enginePill.addEventListener('click', () => openModal('storage'));
  }
  const btnSelectTectonic = document.getElementById('btn-select-tectonic');
  if (btnSelectTectonic) {
    btnSelectTectonic.addEventListener('click', () => selectCompileEngine('tectonic', true));
  }
  const btnSelectPdflatex = document.getElementById('btn-select-pdflatex');
  if (btnSelectPdflatex) {
    btnSelectPdflatex.addEventListener('click', () => selectCompileEngine('pdflatex', true));
  }
  const btnInstallPdflatex = document.getElementById('btn-install-pdflatex');
  if (btnInstallPdflatex) {
    btnInstallPdflatex.addEventListener('click', () => installPdflatexEngine(true, Boolean(currentProjectId)));
  }
  const btnUninstallPdflatex = document.getElementById('btn-uninstall-pdflatex');
  if (btnUninstallPdflatex) {
    btnUninstallPdflatex.addEventListener('click', uninstallPdflatexEngine);
  }

  // Revision Tab (Method 1 & Method 3 Flexible History/Multi-File Diff)
  let _revSnapshotsCache = [];
  let _revCurrentTexFiles = [];

  const getRevisionTargetTexPath = () => {
    if (currentActiveFile && currentActiveFile.toLowerCase().endsWith('.tex')) {
      return currentActiveFile.endsWith('_marked.tex')
        ? (currentProjectMeta && currentProjectMeta.root_document ? currentProjectMeta.root_document : 'main.tex')
        : currentActiveFile;
    }
    return (currentProjectMeta && currentProjectMeta.root_document) ? currentProjectMeta.root_document : 'main.tex';
  };

  const getTexFilesForSource = (sourceId) => {
    if (sourceId === '__current__') {
      return _revCurrentTexFiles.slice();
    }
    const snap = _revSnapshotsCache.find(s => s.id === sourceId);
    if (!snap || !Array.isArray(snap.files)) return [];
    return snap.files.filter(f => f.toLowerCase().endsWith('.tex'));
  };

  const populateRevisionFileSelect = (selectEl, sourceId, preferredFile = null, avoidFile = null) => {
    if (!selectEl) return;
    const files = getTexFilesForSource(sourceId);
    selectEl.innerHTML = '';
    if (files.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '（该版本下无 .tex 文件）';
      selectEl.appendChild(opt);
      return;
    }
    files.forEach(fp => {
      const opt = document.createElement('option');
      opt.value = fp;
      opt.textContent = fp;
      selectEl.appendChild(opt);
    });
    if (preferredFile && files.includes(preferredFile)) {
      selectEl.value = preferredFile;
    } else if (avoidFile && files.length > 1) {
      const alt = files.find(f => f !== avoidFile && !f.endsWith('_marked.tex')) || files[0];
      selectEl.value = alt;
    } else {
      selectEl.value = files[0];
    }
  };

  const updateRevisionStylePreview = () => {
    const addColor = document.getElementById('rev-add-color')?.value || 'red';
    const delStyle = document.getElementById('rev-del-style')?.value || 'none';
    const delColorSel = document.getElementById('rev-del-color');
    const delColor = delColorSel?.value || 'red';
    const previewEl = document.getElementById('rev-style-preview');
    if (delColorSel) {
      delColorSel.disabled = (delStyle === 'none');
    }
    if (!previewEl) return;

    const colorMap = {
      red: '#dc2626',
      blue: '#2563eb',
      teal: '#0d9488',
      violet: '#7c3aed',
      orange: '#ea580c',
      magenta: '#db2777',
      gray: '#64748b'
    };
    const addHex = colorMap[addColor] || '#dc2626';
    const delHex = colorMap[delColor] || '#dc2626';

    let delHtml = '';
    if (delStyle === 'sout') {
      delHtml = ` <span style="color:${delHex}; text-decoration: line-through;">删除的旧句子(\\sout)</span>`;
    } else if (delStyle === 'xout') {
      delHtml = ` <span style="color:${delHex}; text-decoration: line-through wavy;">交叉删除内容(\\xout)</span>`;
    } else if (delStyle === 'uwave') {
      delHtml = ` <span style="color:${delHex}; text-decoration: underline wavy;">波浪删除标注(\\uwave)</span>`;
    }

    previewEl.innerHTML = `效果预览：原有保留正文 <span style="color:${addHex}; font-weight:500;">新增或修改后的文字(${escapeHtml(addColor)})</span>${delHtml}`;
  };

  const loadRevisionDiffUI = async (preferredOldSource = null) => {
    const oldSrcSel = document.getElementById('rev-old-source');
    const newSrcSel = document.getElementById('rev-new-source');
    const oldFileSel = document.getElementById('rev-old-file');
    const newFileSel = document.getElementById('rev-new-file');
    const statusEl = document.getElementById('rev-diff-status');
    const progressBox = document.getElementById('rev-progress-box');
    const targetTex = getRevisionTargetTexPath();

    if (statusEl) {
      statusEl.classList.add('hidden');
      statusEl.classList.remove('is-error', 'is-warn');
      statusEl.textContent = '';
    }
    if (progressBox) {
      progressBox.classList.add('hidden');
    }
    updateRevisionStylePreview();

    if (!oldSrcSel || !newSrcSel) return;
    oldSrcSel.innerHTML = '';
    newSrcSel.innerHTML = '';

    if (!currentProjectId) {
      oldSrcSel.innerHTML = '<option value="">请先打开一个项目</option>';
      newSrcSel.innerHTML = '<option value="">请先打开一个项目</option>';
      if (oldFileSel) oldFileSel.innerHTML = '';
      if (newFileSel) newFileSel.innerHTML = '';
      return;
    }

    try {
      const [histRes, filesRes] = await Promise.all([
        fetch(`/api/projects/${currentProjectId}/history`),
        fetch(`/api/projects/${currentProjectId}/files`)
      ]);
      const histData = await histRes.json();
      const filesData = await filesRes.json();

      _revSnapshotsCache = (histData && histData.snapshots) ? histData.snapshots : [];
      _revCurrentTexFiles = ((filesData && filesData.files) ? filesData.files : [])
        .filter(f => !f.is_dir && f.path && f.path.toLowerCase().endsWith('.tex'))
        .map(f => f.path);

      // Build source dropdown options: current project + snapshot group
      const buildSourceOptions = (sel, currentLabel) => {
        const curOpt = document.createElement('option');
        curOpt.value = '__current__';
        curOpt.textContent = currentLabel;
        sel.appendChild(curOpt);

        if (_revSnapshotsCache.length > 0) {
          const grp = document.createElement('optgroup');
          grp.label = '🕒 历史快照版本';
          _revSnapshotsCache.forEach(s => {
            const prefix = s.starred ? '⭐ ' : '';
            const opt = document.createElement('option');
            opt.value = s.id;
            opt.textContent = `${prefix}${s.created_at || ''} · ${s.comment || '历史快照'}`;
            grp.appendChild(opt);
          });
          sel.appendChild(grp);
        }
      };

      buildSourceOptions(oldSrcSel, '📁 当前项目中的其他 .tex 文件');
      buildSourceOptions(newSrcSel, '📝 当前正在编辑的最新版本');

      newSrcSel.value = '__current__';
      populateRevisionFileSelect(newFileSel, '__current__', targetTex);

      if (preferredOldSource && (_revSnapshotsCache.some(s => s.id === preferredOldSource) || preferredOldSource === '__current__')) {
        oldSrcSel.value = preferredOldSource;
      } else if (_revSnapshotsCache.length > 0) {
        const starredList = _revSnapshotsCache.filter(s => s.starred);
        oldSrcSel.value = starredList.length > 0
          ? starredList[starredList.length - 1].id
          : _revSnapshotsCache[_revSnapshotsCache.length - 1].id;
      } else {
        oldSrcSel.value = '__current__';
      }

      if (oldSrcSel.value === '__current__') {
        populateRevisionFileSelect(oldFileSel, '__current__', null, targetTex);
      } else {
        populateRevisionFileSelect(oldFileSel, oldSrcSel.value, targetTex);
      }
    } catch (err) {
      console.error('Failed to load revision snapshots/files:', err);
      oldSrcSel.innerHTML = '<option value="">加载版本列表失败</option>';
    }
  };
  window.loadRevisionDiffUI = loadRevisionDiffUI;

  const oldSrcEl = document.getElementById('rev-old-source');
  const newSrcEl = document.getElementById('rev-new-source');
  const oldFileEl = document.getElementById('rev-old-file');
  const newFileEl = document.getElementById('rev-new-file');

  if (oldSrcEl) {
    oldSrcEl.addEventListener('change', () => {
      const sameCurrent = (oldSrcEl.value === '__current__' && newSrcEl && newSrcEl.value === '__current__');
      const avoid = sameCurrent ? (newFileEl?.value || null) : null;
      const pref = sameCurrent ? null : (newFileEl?.value || getRevisionTargetTexPath());
      populateRevisionFileSelect(oldFileEl, oldSrcEl.value, pref, avoid);
    });
  }
  if (newSrcEl) {
    newSrcEl.addEventListener('change', () => {
      populateRevisionFileSelect(newFileEl, newSrcEl.value, getRevisionTargetTexPath());
    });
  }

  ['rev-add-color', 'rev-del-style', 'rev-del-color'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', updateRevisionStylePreview);
  });

  document.querySelectorAll('input[name="rev-save-mode"]').forEach(r => {
    r.addEventListener('change', () => {
      const row = document.getElementById('rev-custom-dir-row');
      const checked = document.querySelector('input[name="rev-save-mode"]:checked')?.value;
      if (row) row.classList.toggle('hidden', checked !== 'custom_dir');
    });
  });

  const btnBrowseDir = document.getElementById('btn-rev-browse-dir');
  if (btnBrowseDir) {
    btnBrowseDir.addEventListener('click', async () => {
      btnBrowseDir.disabled = true;
      btnBrowseDir.textContent = '⏳ 打开中...';
      try {
        const res = await fetch('/api/system/pick_directory', { method: 'POST' });
        const data = await res.json();
        if (data && data.success && data.path) {
          const inp = document.getElementById('rev-custom-dir');
          if (inp) inp.value = data.path;
        } else if (data && !data.cancelled && data.error) {
          alert(data.error);
        }
      } catch (err) {
        alert('调用目录选择器失败，请手动输入路径');
      } finally {
        btnBrowseDir.disabled = false;
        btnBrowseDir.textContent = '📁 浏览目录';
      }
    });
  }

  const btnSaveBaseline = document.getElementById('btn-rev-save-baseline');
  if (btnSaveBaseline) {
    btnSaveBaseline.addEventListener('click', async () => {
      if (!currentProjectId) {
        alert('请先打开一个项目');
        return;
      }
      if (isEditableFile(currentActiveFile)) {
        await saveContent();
      }
      btnSaveBaseline.disabled = true;
      btnSaveBaseline.textContent = '⏳ 正在保存...';
      try {
        const res = await fetch(`/api/projects/${currentProjectId}/history/snapshot`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ comment: '大修基准原版 (Milestone)', starred: true })
        });
        const data = await res.json();
        if (data && data.success && data.snapshot) {
          showQuickToast('⭐ 已保存当前版本为带星标的基准原版快照！');
          await loadRevisionDiffUI(data.snapshot.id);
        }
      } catch (err) {
        alert('保存基准快照失败: ' + err.message);
      } finally {
        btnSaveBaseline.disabled = false;
        btnSaveBaseline.textContent = '⭐ 存当前版为基准快照';
      }
    });
  }

  const btnGenerateDiff = document.getElementById('btn-generate-revision-diff');
  const setRevButtonsState = (disabled, label = '🚀 一键生成标准标注版并编译预览 PDF') => {
    [btnGenerateDiff, btnFooterGenerateDiff].forEach(b => {
      if (!b) return;
      b.disabled = !!disabled;
      b.textContent = label;
    });
  };
  if (btnFooterGenerateDiff && btnGenerateDiff) {
    btnFooterGenerateDiff.addEventListener('click', () => {
      btnGenerateDiff.click();
    });
  }
  if (btnGenerateDiff) {
    btnGenerateDiff.addEventListener('click', async () => {
      if (btnGenerateDiff.disabled) return;
      if (!currentProjectId) {
        alert('请先打开一个项目');
        return;
      }
      const oldSource = document.getElementById('rev-old-source')?.value;
      const oldPath = document.getElementById('rev-old-file')?.value;
      const newSource = document.getElementById('rev-new-source')?.value || '__current__';
      const newPath = document.getElementById('rev-new-file')?.value || getRevisionTargetTexPath();
      const addColor = document.getElementById('rev-add-color')?.value || 'red';
      const delStyle = document.getElementById('rev-del-style')?.value || 'none';
      const delColor = document.getElementById('rev-del-color')?.value || 'red';
      const stripManual = document.getElementById('rev-strip-manual')?.checked ?? true;
      const saveMode = document.querySelector('input[name="rev-save-mode"]:checked')?.value || 'project_separate';
      const customDir = document.getElementById('rev-custom-dir')?.value?.trim() || '';
      const statusEl = document.getElementById('rev-diff-status');
      const progressBox = document.getElementById('rev-progress-box');
      const progressText = document.getElementById('rev-progress-text');
      const progressPct = document.getElementById('rev-progress-pct');
      const progressFill = document.getElementById('rev-progress-fill');

      const setRevProgress = (pct, msg) => {
        if (progressBox) progressBox.classList.remove('hidden');
        if (progressText && msg) progressText.textContent = msg;
        const clamped = Math.max(0, Math.min(100, Math.round(pct)));
        if (progressPct) progressPct.textContent = `${clamped}%`;
        if (progressFill) progressFill.style.width = `${clamped}%`;
      };

      const showRevBanner = (msg, kind = 'ok') => {
        if (!statusEl) return;
        statusEl.classList.remove('hidden', 'is-error', 'is-warn');
        if (kind === 'error') statusEl.classList.add('is-error');
        else if (kind === 'warn') statusEl.classList.add('is-warn');
        statusEl.textContent = msg;
        statusEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };

      if (!oldSource || !oldPath) {
        showRevBanner('⚠️ 请先选择「原版」版本来源和 .tex 文件。', 'warn');
        return;
      }
      if (!newPath) {
        showRevBanner('⚠️ 请先选择「修改版」的 .tex 文件。', 'warn');
        return;
      }
      if (oldSource === newSource && oldPath === newPath) {
        showRevBanner('⚠️ 「原版」和「修改版」指向了完全相同的版本与文件，请至少修改一侧（例如选一个历史快照，或选另一个 .tex 文件）。', 'warn');
        return;
      }
      if (saveMode === 'custom_dir' && !customDir) {
        showRevBanner('⚠️ 请先输入或点击“浏览目录”选择一个本机保存路径。', 'warn');
        return;
      }
      if (saveMode === 'project_overwrite') {
        if (!confirm(`确定要用标注版直接覆盖当前项目的 ${newPath} 并视为最新版本吗？\n\n（系统会在覆盖前自动为你备份一个历史快照。）`)) {
          return;
        }
      }

      setRevButtonsState(true, '⏳ 正在处理中...');
      if (statusEl) {
        statusEl.classList.add('hidden');
        statusEl.classList.remove('is-error', 'is-warn');
        statusEl.textContent = '';
      }

      const startMs = Date.now();
      let currentPct = 15;
      let progressTicker = null;
      const startTicker = (baseMsg, maxPct = 92, stepMs = 450) => {
        if (progressTicker) clearInterval(progressTicker);
        progressTicker = setInterval(() => {
          const sec = ((Date.now() - startMs) / 1000).toFixed(1);
          if (currentPct < maxPct) {
            currentPct = Math.min(maxPct, currentPct + (currentPct < 70 ? 4 : 2));
          }
          setRevProgress(currentPct, `${baseMsg} (${sec}s)`);
        }, stepMs);
      };
      const stopTicker = () => {
        if (progressTicker) {
          clearInterval(progressTicker);
          progressTicker = null;
        }
      };

      try {
        setRevProgress(15, `⏳ 1/3 正在比对「${oldPath}」与「${newPath}」...`);
        if (progressBox) {
          progressBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        startTicker(
          saveMode === 'custom_dir'
            ? `⏳ 正在比对差异并编译预览 PDF`
            : `⏳ 1/3 正在智能比对差异并生成标注源码`,
          saveMode === 'custom_dir' ? 92 : 42,
          350
        );

        const payload = {
          old_source: oldSource,
          old_path: oldPath,
          new_source: newSource,
          new_path: newPath,
          add_color: addColor,
          del_style: delStyle,
          del_color: delColor,
          strip_manual_markup: stripManual,
          save_mode: saveMode,
          custom_dir: customDir
        };
        if (editor) {
          if (newSource === '__current__' && currentActiveFile === newPath) {
            payload.current_content = editor.getValue();
          }
          if (oldSource === '__current__' && currentActiveFile === oldPath) {
            payload.old_current_content = editor.getValue();
          }
        }

        const res = await fetch(`/api/projects/${currentProjectId}/revision/generate_diff`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        stopTicker();

        if (!data.success) {
          if (progressBox) progressBox.classList.add('hidden');
          showRevBanner(`❌ ${data.error || '生成标注对比文档失败'}`, 'error');
          alert(data.error || '生成标注对比文档失败');
          return;
        }

        const st = data.stats || {};
        const summary = `新增块 ${st.added_blocks || 0} · 修改块 ${st.modified_blocks || 0} · 删除块 ${st.deleted_blocks || 0}`;

        if (saveMode === 'custom_dir') {
          setRevProgress(100, `✅ 完成！已保存至指定目录（${summary}）`);
          showRevBanner(`✅ ${data.message}（${summary}）`, data.compile_error ? 'warn' : 'ok');
          showQuickToast(`✅ 标注源码已保存至 ${data.saved_full_path}（${summary}）`);
          if (data.compile_success && data.pdf_url) {
            showPdf(data.pdf_url);
            setTimeout(() => closeModal(), 550);
          } else if (data.compile_error) {
            showRevBanner(`⚠️ 标注 .tex 已保存至 ${data.saved_full_path}，但预览 PDF 编译失败：${data.compile_error}`, 'warn');
          }
        } else {
          currentPct = 50;
          setRevProgress(50, `📝 2/3 已生成 ${data.marked_path || newPath}（${summary}），正在切换加载...`);
          await loadFileTree();
          if (data.marked_path) {
            if (saveMode === 'project_overwrite' && currentActiveFile === data.marked_path) {
              const contentRes = await fetch(`/api/projects/${currentProjectId}/content?path=${encodeURIComponent(data.marked_path)}`);
              const contentData = await contentRes.json();
              if (contentData.content !== undefined && editor) {
                isSwitchingFile = true;
                try {
                  editor.setValue(contentData.content);
                  if (typeof editor.clearHistory === 'function') {
                    editor.clearHistory();
                  }
                } finally {
                  isSwitchingFile = false;
                }
                updateUndoRedoButtons();
                _lastAnchorEditorWidth = getEditorViewportWidth();
                _liveEditorAnchor = captureEditorScrollAnchor();
              }
            } else {
              await switchActiveFile(data.marked_path);
            }
          }

          // Wait briefly if a background auto-compile is currently wrapping up
          for (let w = 0; w < 40 && isCompiling; w++) {
            setRevProgress(55, `⏳ 等待当前后台编译完成后开始编译 ${data.marked_path}...`);
            await new Promise(r => setTimeout(r, 250));
          }

          currentPct = 60;
          setRevProgress(60, `🔨 3/3 正在编译 ${data.marked_path} 预览 PDF...`);
          startTicker(`🔨 3/3 正在编译 ${data.marked_path} 预览 PDF`, 95, 450);
          const compileOk = await triggerCompile(true);
          stopTicker();

          const totalSec = ((Date.now() - startMs) / 1000).toFixed(1);
          if (compileOk) {
            setRevProgress(100, `✅ 全部完成 (${totalSec}s)！已刷新标注版 PDF 预览`);
            showRevBanner(`✅ ${data.message}（${summary}）`, 'ok');
            showQuickToast(`✅ ${data.message}（${summary}）`);
            setTimeout(() => closeModal(), 600);
          } else {
            setRevProgress(100, `⚠️ 源码已生成 (${totalSec}s)，但 PDF 编译存在错误`);
            showRevBanner(`⚠️ 已生成 ${data.marked_path}（${summary}），但 PDF 编译报错，请关闭窗口查看下方编译错误面板。`, 'warn');
            showQuickToast(`⚠️ ${data.marked_path} 已生成，但编译出错`);
          }
        }
      } catch (err) {
        stopTicker();
        console.error('Generate revision diff error:', err);
        if (progressBox) progressBox.classList.add('hidden');
        showRevBanner(`❌ 生成对比文档失败: ${err.message}`, 'error');
        alert('生成对比文档失败: ' + err.message);
      } finally {
        stopTicker();
        setRevButtonsState(false, '🚀 一键生成标准标注版并编译预览 PDF');
      }
    });
  }

  const btnInjectRev = document.getElementById('btn-inject-rev-macro');
  if (btnInjectRev) {
    btnInjectRev.addEventListener('click', () => {
      if (!currentProjectId || !editor) {
        alert('请先打开一个 LaTeX 文档');
        return;
      }
      const code = editor.getValue();
      if (/\\newcommand\{\\rev\}/.test(code)) {
        showQuickToast('💡 当前文档导言区已包含 \\rev 宏定义');
        return;
      }
      const hasXcolor = /\\(usepackage|RequirePackage)(\[[^\]]*\])?\{[^}]*\bxcolor\b[^}]*\}/.test(code);
      const snippet = (hasXcolor ? '' : '\\usepackage{xcolor}\n') +
        '% 导出红字标注版保留下两行；导出 Clean 版请注释 \\textcolor 行并启用 {#1} 行：\n' +
        '\\newcommand{\\rev}[1]{\\textcolor{red}{#1}}\n' +
        '% \\newcommand{\\rev}[1]{#1}\n';

      const beginIdx = code.search(/\\begin\{document\}/);
      if (beginIdx !== -1) {
        const cmPos = editor.posFromIndex(beginIdx);
        editor.replaceRange(snippet, cmPos);
      } else {
        editor.replaceRange(snippet, { line: 0, ch: 0 });
      }
      saveContent();
      showQuickToast('✅ 已将 \\rev{...} 开关宏注入导言区（兼容 Overleaf）');
    });
  }

  // Hook button in history drawer header
  const btnOpenClean = document.getElementById('btn-open-clean-history');
  if (btnOpenClean) {
    btnOpenClean.addEventListener('click', () => {
      openModal('history');
    });
  }

  // Hook retention policy execute button
  const btnCleanHistory = document.getElementById('btn-execute-clean-history');
  if (btnCleanHistory) {
    btnCleanHistory.addEventListener('click', async () => {
      if (!currentProjectId) {
        alert('请先选择一个项目以执行快照清理');
        return;
      }
      const selected = document.querySelector('input[name="clean-policy"]:checked');
      const policy = selected ? selected.value : 'older_than_days';
      const days = parseInt(document.getElementById('input-clean-days').value, 10) || 2;
      const count = parseInt(document.getElementById('input-clean-count').value, 10) || 10;

      let confirmMsg = '确定执行历史快照清理吗？';
      if (policy === 'older_than_days') {
        confirmMsg = `确定清理 ${days} 天以前的日常快照吗？（星标重要版本受永久保护，不会被删除）`;
      } else if (policy === 'keep_recent_count') {
        confirmMsg = `确定仅保留最近 ${count} 次快照记录，其余旧快照全部移除吗？（星标重要版本受永久保护，不会被删除）`;
      } else if (policy === 'clean_all_unstarred') {
        confirmMsg = `确定清空全部日常快照吗？（星标重要版本受永久保护，不会被删除）`;
      } else if (policy === 'clean_everything') {
        confirmMsg = `⚠️ 警告：该操作将彻底抹平当前项目的所有历史快照（包含星标版本），无法撤销！是否继续？`;
      }

      if (!confirm(confirmMsg)) return;

      btnCleanHistory.disabled = true;
      btnCleanHistory.textContent = '⏳ 清理中...';
      const statusSpan = document.getElementById('clean-history-status');
      if (statusSpan) statusSpan.textContent = '';

      try {
        const res = await fetch(`/api/projects/${currentProjectId}/history/clean`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ policy, days, count })
        });
        const data = await res.json();
        if (data.success) {
          if (statusSpan) {
            statusSpan.textContent = `✅ 成功清理 ${data.deleted_count} 个快照，当前保留 ${data.remaining_count} 个`;
          }
          if (typeof loadProjectHistory === 'function') {
            loadProjectHistory();
          }
        } else {
          if (statusSpan) statusSpan.textContent = `❌ 清理失败: ${data.error || '未知错误'}`;
        }
      } catch (e) {
        if (statusSpan) statusSpan.textContent = `❌ 清理异常: ${e.message}`;
      } finally {
        btnCleanHistory.disabled = false;
        btnCleanHistory.textContent = '🗑️ 立即按选中策略执行清理';
      }
    });
  }

  // Load and populate auto-clean history settings
  async function loadHistorySettingsUI() {
    if (!currentProjectId) return;
    try {
      const res = await fetch(`/api/projects/${currentProjectId}/history/settings`);
      const data = await res.json();
      if (data.success && data.settings) {
        const s = data.settings;
        const chk = document.getElementById('check-auto-clean-enabled');
        if (chk) chk.checked = !!s.auto_clean_enabled;
        const modeRadios = document.querySelectorAll('input[name="auto-clean-mode"]');
        modeRadios.forEach(r => {
          r.checked = (r.value === s.mode);
        });
        const daysInput = document.getElementById('input-auto-clean-days');
        if (daysInput && s.days) daysInput.value = s.days;
        const countInput = document.getElementById('input-auto-clean-count');
        if (countInput && s.count) countInput.value = s.count;

        const sizeEl = document.getElementById('info-history-size');
        if (sizeEl && data.total_size_kb !== undefined) sizeEl.textContent = `${data.total_size_kb} KB`;
        const countEl = document.getElementById('info-history-count');
        if (countEl && data.total_count !== undefined) countEl.textContent = data.total_count;
      }
    } catch (e) {
      console.error('Failed to load history settings:', e);
    }
  }

  // Hook save auto-clean settings button
  const btnSaveAutoClean = document.getElementById('btn-save-auto-clean-settings');
  if (btnSaveAutoClean) {
    btnSaveAutoClean.addEventListener('click', async () => {
      if (!currentProjectId) {
        alert('请先选择一个项目以保存清理配置');
        return;
      }
      const chk = document.getElementById('check-auto-clean-enabled');
      const auto_clean_enabled = chk ? chk.checked : true;
      const selMode = document.querySelector('input[name="auto-clean-mode"]:checked');
      const mode = selMode ? selMode.value : 'keep_recent_count';
      const days = parseInt(document.getElementById('input-auto-clean-days').value, 10) || 2;
      const count = parseInt(document.getElementById('input-auto-clean-count').value, 10) || 20;

      btnSaveAutoClean.disabled = true;
      btnSaveAutoClean.textContent = '⏳ 保存中...';

      try {
        const res = await fetch(`/api/projects/${currentProjectId}/history/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ auto_clean_enabled, mode, days, count })
        });
        const data = await res.json();
        if (data.success) {
          btnSaveAutoClean.textContent = '✓ 已保存';
          if (data.total_size_kb !== undefined) {
            const sizeEl = document.getElementById('info-history-size');
            if (sizeEl) sizeEl.textContent = `${data.total_size_kb} KB`;
            const countEl = document.getElementById('info-history-count');
            if (countEl && data.total_count !== undefined) countEl.textContent = data.total_count;
          }
          if (typeof loadProjectHistory === 'function') {
            loadProjectHistory();
          }
          setTimeout(() => {
            btnSaveAutoClean.textContent = '💾 保存自动清理配置';
            btnSaveAutoClean.disabled = false;
          }, 1200);
        } else {
          alert('保存失败: ' + (data.error || ''));
          btnSaveAutoClean.disabled = false;
          btnSaveAutoClean.textContent = '💾 保存自动清理配置';
        }
      } catch (err) {
        alert('保存异常: ' + err.message);
        btnSaveAutoClean.disabled = false;
        btnSaveAutoClean.textContent = '💾 保存自动清理配置';
      }
    });
  }

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  // 3. LaTeX Font Snippet Copy Buttons
  modal.querySelectorAll('.btn-copy-snippet').forEach(btn => {
    btn.addEventListener('click', async () => {
      const code = btn.getAttribute('data-code');
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        const origText = btn.innerHTML;
        btn.innerHTML = '✓ 已复制';
        setTimeout(() => { btn.innerHTML = origText; }, 1500);
      } catch (err) {
        prompt('请按 Ctrl+C 复制以下代码：', code);
      }
    });
  });

  // 4. LaTeX Font Snippet Apply Buttons (Smart Preamble Injection & Recompile)
  function applyFontSnippetToDocument(code) {
    if (!editor) return;
    const content = editor.getValue();
    let newContent = content;

    if (code.startsWith('\\documentclass')) {
      if (/\\documentclass(\[[^\]]*\])?\{[^}]+\}/.test(content)) {
        newContent = content.replace(/\\documentclass(\[[^\]]*\])?\{[^}]+\}/, code);
      } else {
        newContent = code + '\n' + content;
      }
    } else if (code.startsWith('\\setCJKmainfont')) {
      if (/\\setCJKmainfont\{[^}]+\}(\[[^\]]*\])?/.test(content)) {
        newContent = content.replace(/\\setCJKmainfont\{[^}]+\}(\[[^\]]*\])?/, code);
      } else {
        const match = content.match(/\\documentclass(\[[^\]]*\])?\{[^}]+\}/);
        if (match) {
          const idx = match.index + match[0].length;
          newContent = content.slice(0, idx) + '\n' + code + content.slice(idx);
        } else {
          newContent = code + '\n' + content;
        }
      }
    } else {
      const doc = editor.getDoc ? editor.getDoc() : editor;
      if (doc.replaceSelection) {
        doc.replaceSelection(code + '\n');
      }
      return;
    }

    editor.setValue(newContent);
    // Auto-save to local disk and compile immediately
    saveContent();
    setTimeout(() => {
      triggerCompile(true);
    }, 120);
  }

  modal.querySelectorAll('.btn-apply-snippet, .btn-insert-snippet').forEach(btn => {
    btn.addEventListener('click', () => {
      const code = btn.getAttribute('data-code');
      if (!code) return;
      applyFontSnippetToDocument(code);
      const origHtml = btn.innerHTML;
      btn.innerHTML = '✓ 已应用并编译!';
      btn.style.backgroundColor = '#10b981';
      btn.style.color = '#ffffff';
      setTimeout(() => {
        btn.innerHTML = origHtml;
        btn.style.backgroundColor = '';
        btn.style.color = '';
        closeModal();
      }, 700);
    });
  });

  // 5. Global Shortcuts: F2 or Ctrl+,
  window.addEventListener('keydown', (e) => {
    const isCtrl = e.ctrlKey || e.metaKey;
    if (e.key === 'F2' || (isCtrl && e.key === ',')) {
      e.preventDefault();
      if (modal.classList.contains('hidden')) {
        openModal();
      } else {
        closeModal();
      }
    } else if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeModal();
    }
  });
}

// --- 9.5 Shortcuts Cheat Sheet Modal ---
function initShortcutsModal() {
  const modal = document.getElementById('modal-shortcuts');
  const btnOpen = document.getElementById('btn-shortcuts');
  const btnClose = document.getElementById('btn-close-shortcuts');
  const btnOk = document.getElementById('btn-ok-shortcuts');

  if (!modal) return;
  const openModal = () => modal.classList.remove('hidden');
  const closeModal = () => modal.classList.add('hidden');

  if (btnOpen) btnOpen.addEventListener('click', openModal);
  if (btnClose) btnClose.addEventListener('click', closeModal);
  if (btnOk) btnOk.addEventListener('click', closeModal);

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'F1') {
      e.preventDefault();
      if (modal.classList.contains('hidden')) {
        openModal();
      } else {
        closeModal();
      }
    } else if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeModal();
    }
  });
}

// --- 9. Exit Application Modal ---
function initExitModal() {
  const modal = document.getElementById('modal-exit');
  const btnOpen = document.getElementById('btn-exit-app');
  const btnClose = document.getElementById('btn-close-exit');
  const btnCancel = document.getElementById('btn-cancel-exit');
  const btnConfirm = document.getElementById('btn-confirm-exit');

  btnOpen.addEventListener('click', () => {
    modal.classList.remove('hidden');
  });

  const closeModal = () => modal.classList.add('hidden');
  btnClose.addEventListener('click', closeModal);
  btnCancel.addEventListener('click', closeModal);

  btnConfirm.addEventListener('click', async () => {
    btnConfirm.disabled = true;
    btnConfirm.textContent = '正在保存并退出...';
    try {
      // Flush save first
      await saveContent();
      // Notify backend to cleanly shutdown and close Edge app window
      await fetch('/api/system/shutdown', { method: 'POST' });
    } catch (e) {}
    
    // Attempt browser window close
    window.close();

    // In case browser security policy prevents window.close(), display clean exit state
    setTimeout(() => {
      document.body.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;background-color:#0f172a;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;">
          <div style="font-size:52px;margin-bottom:18px;">👋</div>
          <h2 style="font-size:22px;font-weight:600;margin-bottom:8px;color:#38bdf8;">PaperLeaf 已安全退出</h2>
          <p style="color:#94a3b8;font-size:14px;margin-bottom:20px;">后台服务与进程已全部释放，所有代码均已完整保存至本地项目目录。</p>
          <div style="color:#64748b;font-size:12px;background:rgba(255,255,255,0.05);padding:6px 14px;border-radius:20px;">您可以安全关闭此窗口</div>
        </div>
      `;
    }, 250);
  });
}

// --- 10. File Tree Tab and Actions UI ---
function initFileTreeUI() {
  const tabFiletree = document.getElementById('tab-filetree');
  const tabProjects = document.getElementById('tab-projects');
  const tabHistory = document.getElementById('tab-history');
  const viewFiletree = document.getElementById('view-filetree');
  const viewProjects = document.getElementById('view-projects');
  const viewHistory = document.getElementById('view-history');

  const switchDrawerView = (view) => {
    [tabFiletree, tabProjects, tabHistory].forEach(t => { if (t) t.classList.remove('active'); });
    [viewFiletree, viewProjects, viewHistory].forEach(v => { if (v) v.classList.remove('active'); });

    if (view === 'filetree') {
      if (tabFiletree) tabFiletree.classList.add('active');
      if (viewFiletree) viewFiletree.classList.add('active');
      loadFileTree();
    } else if (view === 'projects') {
      if (tabProjects) tabProjects.classList.add('active');
      if (viewProjects) viewProjects.classList.add('active');
      loadProjects();
    } else if (view === 'history') {
      if (tabHistory) tabHistory.classList.add('active');
      if (viewHistory) viewHistory.classList.add('active');
      loadProjectHistory();
    }
  };

  if (tabFiletree) tabFiletree.addEventListener('click', () => switchDrawerView('filetree'));
  if (tabProjects) tabProjects.addEventListener('click', () => switchDrawerView('projects'));
  if (tabHistory) tabHistory.addEventListener('click', () => switchDrawerView('history'));

  // Upload file / image button
  const btnTreeUpload = document.getElementById('btn-tree-upload');
  const inputTreeUpload = document.getElementById('input-tree-upload');
  if (btnTreeUpload && inputTreeUpload) {
    btnTreeUpload.addEventListener('click', () => {
      currentUploadTargetDir = ''; // Upload to project root
      inputTreeUpload.value = '';
      inputTreeUpload.click();
    });

    inputTreeUpload.addEventListener('change', async () => {
      if (inputTreeUpload.files && inputTreeUpload.files.length > 0) {
        await uploadFilesToProject(inputTreeUpload.files, currentUploadTargetDir);
        currentUploadTargetDir = '';
      }
    });
  }

  // Open folder in Windows Explorer
  const btnOpenFolder = document.getElementById('btn-tree-open-folder');
  if (btnOpenFolder) {
    btnOpenFolder.addEventListener('click', async () => {
      if (!currentProjectId) return;
      try {
        await fetch(`/api/projects/${currentProjectId}/open_folder`, { method: 'POST' });
      } catch (e) {
        console.error(e);
      }
    });
  }

  // New folder in project
  const btnNewFolder = document.getElementById('btn-tree-new-folder');
  if (btnNewFolder) {
    btnNewFolder.addEventListener('click', async () => {
      if (!currentProjectId) return;
      const folderName = prompt('请输入新文件夹名称（例如：figures、images、sections 等）：');
      if (!folderName || !folderName.trim()) return;
      try {
        const res = await fetch(`/api/projects/${currentProjectId}/create_file`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: folderName.trim(), is_dir: true })
        });
        const data = await res.json();
        if (data.success) {
          await loadFileTree();
        } else {
          alert('创建文件夹失败: ' + data.error);
        }
      } catch (e) {
        alert('创建异常: ' + e);
      }
    });
  }

  // New file in project
  const btnNewFile = document.getElementById('btn-tree-new-file');
  if (btnNewFile) {
    btnNewFile.addEventListener('click', async () => {
      if (!currentProjectId) return;
      const fileName = prompt('请输入新文件名（例如：references.bib、chapter1.tex 等）：');
      if (!fileName || !fileName.trim()) return;
      try {
        const res = await fetch(`/api/projects/${currentProjectId}/create_file`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: fileName.trim() })
        });
        const data = await res.json();
        if (data.success) {
          await loadFileTree();
          await switchActiveFile(fileName.trim());
        } else {
          alert('创建文件失败: ' + data.error);
        }
      } catch (e) {
        alert('创建异常: ' + e);
      }
    });
  }

  // Drag and drop: both internal tree-item moving AND external OS file upload into target folder
  const treeDropZone = document.getElementById('view-filetree');
  if (treeDropZone) {
    const resolveDropTarget = (targetEl) => {
      const hoveredItem = targetEl && targetEl.closest ? targetEl.closest('#file-tree-list .tree-item') : null;
      if (!hoveredItem) return { targetDir: '', hoveredDirEl: null };
      const path = hoveredItem.dataset.path || '';
      const isDir = hoveredItem.dataset.isDir === 'true';
      if (isDir) {
        return { targetDir: path, hoveredDirEl: hoveredItem };
      }
      const parentDir = getTreeParentDir(path);
      if (parentDir) {
        const parentEl = Array.from(document.querySelectorAll('#file-tree-list .tree-dir-item'))
          .find(el => el.dataset.path === parentDir) || null;
        return { targetDir: parentDir, hoveredDirEl: parentEl };
      }
      return { targetDir: '', hoveredDirEl: null };
    };

    const applyDropHighlight = (targetDir, hoveredDirEl, isInternalMove, isValid) => {
      const treeList = document.getElementById('file-tree-list');
      const banner = document.getElementById('filetree-drop-banner');

      document.querySelectorAll('#file-tree-list .tree-item').forEach(el => {
        el.classList.remove('drop-target-folder', 'drop-target-child', 'drop-target-invalid');
      });
      if (treeList) treeList.classList.remove('drop-target-root');

      if (!isValid) {
        if (hoveredDirEl) hoveredDirEl.classList.add('drop-target-invalid');
        if (banner) {
          banner.classList.remove('hidden');
          banner.classList.add('invalid');
          banner.textContent = '⛔ 不能移动到自身或当前所在目录';
        }
        return;
      }

      if (targetDir) {
        const folderEl = hoveredDirEl || Array.from(document.querySelectorAll('#file-tree-list .tree-dir-item'))
          .find(el => el.dataset.path === targetDir);
        if (folderEl) folderEl.classList.add('drop-target-folder');
        document.querySelectorAll('#file-tree-list .tree-item').forEach(el => {
          const p = el.dataset.path || '';
          if (p.startsWith(targetDir + '/') && !el.classList.contains('hidden')) {
            el.classList.add('drop-target-child');
          }
        });
      } else if (treeList) {
        treeList.classList.add('drop-target-root');
      }

      if (banner) {
        banner.classList.remove('hidden', 'invalid');
        const destLabel = targetDir ? `文件夹「${targetDir}」` : '项目根目录';
        banner.textContent = isInternalMove
          ? `📁 释放以移动到${destLabel}`
          : `📤 释放以上传到${destLabel}`;
      }
    };

    treeDropZone.addEventListener('dragover', (e) => {
      const dt = e.dataTransfer;
      const isInternal = Boolean(_draggingTreeItem);
      const hasFiles = Boolean(dt && dt.types && Array.from(dt.types).includes('Files'));
      if (!isInternal && !hasFiles) return;

      e.preventDefault();
      if (_dropLeaveTimer) {
        clearTimeout(_dropLeaveTimer);
        _dropLeaveTimer = null;
      }

      const { targetDir, hoveredDirEl } = resolveDropTarget(e.target);
      if (isInternal && _draggingTreeItem) {
        const src = _draggingTreeItem.path;
        const srcParent = getTreeParentDir(src);
        const intoSelf = _draggingTreeItem.isDir && (targetDir === src || targetDir.startsWith(src + '/'));
        const sameParent = srcParent === targetDir;
        const isValid = !intoSelf && !sameParent;
        if (dt) dt.dropEffect = isValid ? 'move' : 'none';
        applyDropHighlight(targetDir, hoveredDirEl, true, isValid);
      } else {
        if (dt) dt.dropEffect = 'copy';
        applyDropHighlight(targetDir, hoveredDirEl, false, true);
      }
    });

    treeDropZone.addEventListener('dragleave', (e) => {
      if (!e.relatedTarget || !treeDropZone.contains(e.relatedTarget)) {
        if (_dropLeaveTimer) clearTimeout(_dropLeaveTimer);
        _dropLeaveTimer = setTimeout(clearFileTreeDropHighlight, 45);
      }
    });

    treeDropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      const { targetDir } = resolveDropTarget(e.target);
      const draggingItem = _draggingTreeItem;
      _draggingTreeItem = null;
      clearFileTreeDropHighlight();

      if (draggingItem) {
        const srcParent = getTreeParentDir(draggingItem.path);
        const intoSelf = draggingItem.isDir && (targetDir === draggingItem.path || targetDir.startsWith(draggingItem.path + '/'));
        if (!intoSelf && srcParent !== targetDir) {
          await moveProjectTreeItem(draggingItem.path, targetDir);
        }
        return;
      }

      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        const files = Array.from(e.dataTransfer.files);
        const isZip = files.length === 1 && files[0].name.toLowerCase().endsWith('.zip');
        if (isZip && !targetDir) {
          if (confirm(`检测到拖入 ZIP 压缩包【${files[0].name}】，是作为新工程导入(确定)，还是放入当前工程文件树(取消)？`)) {
            await uploadZipFile(files[0]);
            return;
          }
        }
        await uploadFilesToProject(files, targetDir);
      }
    });
  }
}

function initMediaToolbar() {
  const btnCopy = document.getElementById('btn-media-copy-latex');
  const btnBack = document.getElementById('btn-media-back-code');
  const btnDownload = document.getElementById('btn-media-download');

  if (btnDownload) {
    btnDownload.addEventListener('click', () => {
      if (currentActiveFile) {
        downloadProjectFile(currentActiveFile);
      }
    });
  }

  if (btnCopy) {
    btnCopy.addEventListener('click', () => {
      copyFigureCode(currentActiveFile);
    });
  }

  if (btnBack) {
    btnBack.addEventListener('click', () => {
      document.getElementById('media-preview-wrapper').classList.add('hidden');
      document.getElementById('editor-wrapper').style.display = 'block';
      const rootDoc = getActiveRootDocument();
      switchActiveFile(rootDoc);
      if (editor && editor.refresh) editor.refresh();
    });
  }
}

// --- 12. Productivity Suite (Formatting, Comment, Search, Word Count, SyncTeX, Theme, Font, Clean Export) ---

// 12.0 Academic Formatting Suite & Shortcuts (Ctrl+B, Ctrl+I, Ctrl+U, etc.)
function applyWrapCommand(cm, prefix, suffix, unwrapRegex) {
  if (!cm) return;
  const selection = cm.getSelection();

  if (selection.length > 0) {
    if (unwrapRegex && unwrapRegex.test(selection)) {
      const match = selection.match(unwrapRegex);
      cm.replaceSelection(match[1], 'around');
      cm.focus();
      return;
    }
    if (prefix && suffix && selection.startsWith(prefix) && selection.endsWith(suffix)) {
      const inner = selection.slice(prefix.length, selection.length - suffix.length);
      cm.replaceSelection(inner, 'around');
      cm.focus();
      return;
    }
    cm.replaceSelection(`${prefix}${selection}${suffix}`, 'around');
    cm.focus();
    return;
  }

  const cursor = cm.getCursor();
  cm.replaceRange(`${prefix}${suffix}`, cursor);
  cm.setCursor({ line: cursor.line, ch: cursor.ch + prefix.length });
  cm.focus();
}

function formatBold(cm) {
  applyWrapCommand(cm, '\\textbf{', '}', /^\\textbf\{([\s\S]*)\}$/);
}

function formatItalic(cm) {
  applyWrapCommand(cm, '\\textit{', '}', /^\\textit\{([\s\S]*)\}$/);
}

function formatUnderline(cm) {
  applyWrapCommand(cm, '\\underline{', '}', /^\\underline\{([\s\S]*)\}$/);
}

function formatCode(cm) {
  applyWrapCommand(cm, '\\texttt{', '}', /^\\texttt\{([\s\S]*)\}$/);
}

function formatInlineMath(cm) {
  applyWrapCommand(cm, '$', '$', /^\$([\s\S]*)\$$/);
}

function formatEquation(cm) {
  if (!cm) return;
  const sel = cm.getSelection();
  if (sel.length > 0) {
    cm.replaceSelection(`\\begin{equation}\n  ${sel.trim()}\n\\end{equation}`, 'around');
  } else {
    const cur = cm.getCursor();
    cm.replaceRange(`\\begin{equation}\n  \n\\end{equation}`, cur);
    cm.setCursor({ line: cur.line + 1, ch: 2 });
  }
  cm.focus();
}

function formatItemize(cm) {
  if (!cm) return;
  const sel = cm.getSelection();
  if (sel.length > 0) {
    const lines = sel.split('\n').filter(l => l.trim().length > 0);
    const items = lines.map(l => `  \\item ${l.trim()}`).join('\n');
    cm.replaceSelection(`\\begin{itemize}\n${items}\n\\end{itemize}`, 'around');
  } else {
    const cur = cm.getCursor();
    cm.replaceRange(`\\begin{itemize}\n  \\item \n\\end{itemize}`, cur);
    cm.setCursor({ line: cur.line + 1, ch: 8 });
  }
  cm.focus();
}

function formatEnumerate(cm) {
  if (!cm) return;
  const sel = cm.getSelection();
  if (sel.length > 0) {
    const lines = sel.split('\n').filter(l => l.trim().length > 0);
    const items = lines.map(l => `  \\item ${l.trim()}`).join('\n');
    cm.replaceSelection(`\\begin{enumerate}\n${items}\n\\end{enumerate}`, 'around');
  } else {
    const cur = cm.getCursor();
    cm.replaceRange(`\\begin{enumerate}\n  \\item \n\\end{enumerate}`, cur);
    cm.setCursor({ line: cur.line + 1, ch: 8 });
  }
  cm.focus();
}

function formatQuote(cm) {
  applyWrapCommand(cm, "``", "''", /^``([\s\S]*)''$/);
}

function formatBraces(cm) {
  applyWrapCommand(cm, '{', '}', /^\{([\s\S]*)\}$/);
}

function handleAutoSurround(cm, openChar, closeChar) {
  if (!cm) return false;
  const sel = cm.getSelection();
  if (sel && sel.length > 0) {
    cm.replaceSelection(`${openChar}${sel}${closeChar}`, 'around');
    return true;
  }
  return false;
}

let _activeEnvMirror = null;

function handleSmartEnter(cm) {
  if (!cm) return;
  const cur = cm.getCursor();
  if (_activeEnvMirror && cur.line === _activeEnvMirror.beginLine) {
    const bodyLine = cur.line + 1;
    const bodyText = cm.getLine(bodyLine);
    _activeEnvMirror = null;
    if (typeof bodyText === 'string') {
      cm.setCursor({ line: bodyLine, ch: bodyText.length });
      return;
    }
  }
  const lineText = cm.getLine(cur.line);
  const match = lineText.match(/^(\s*)\\item\s*(.*)$/);

  if (match) {
    const indent = match[1];
    const content = match[2].trim();

    // If item line is empty, pressing Enter clears \item to exit list
    if (content === '') {
      cm.replaceRange('', { line: cur.line, ch: 0 }, { line: cur.line, ch: lineText.length });
      return;
    }

    if (cur.ch >= lineText.indexOf('\\item') + 5) {
      cm.replaceSelection(`\n${indent}\\item `, 'end');
      return;
    }
  }

  cm.execCommand('newlineAndIndent');
}

function updateUndoRedoButtons() {
  const btnUndo = document.getElementById('fmt-undo');
  const btnRedo = document.getElementById('fmt-redo');
  if (!editor || typeof editor.historySize !== 'function') {
    if (btnUndo) btnUndo.disabled = true;
    if (btnRedo) btnRedo.disabled = true;
    return;
  }
  const size = editor.historySize();
  const undoCount = size ? (size.undo || 0) : 0;
  const redoCount = size ? (size.redo || 0) : 0;
  if (btnUndo) {
    btnUndo.disabled = undoCount === 0;
    btnUndo.title = undoCount > 0 ? `撤销 (Ctrl+Z) · 可撤销 ${undoCount} 步` : '撤销 (Ctrl+Z)';
  }
  if (btnRedo) {
    btnRedo.disabled = redoCount === 0;
    btnRedo.title = redoCount > 0 ? `重做 / 恢复撤销 (Ctrl+Y / Ctrl+Shift+Z) · 可恢复 ${redoCount} 步` : '重做 / 恢复撤销 (Ctrl+Y / Ctrl+Shift+Z)';
  }
}

function performEditorUndo() {
  if (!editor || typeof editor.undo !== 'function') return;
  editor.undo();
  editor.focus();
  updateUndoRedoButtons();
}

function performEditorRedo() {
  if (!editor || typeof editor.redo !== 'function') return;
  editor.redo();
  editor.focus();
  updateUndoRedoButtons();
}

const MATH_POPOVER_CATEGORIES = [
  {
    id: 'structures',
    label: '常用公式',
    sections: [
      {
        title: '公式结构与环境',
        gridClass: '',
        items: [
          { sym: 'a/b', cmd: '\\frac', tpl: '\\frac{$1}{}', title: '分式 \\frac{分子}{分母}' },
          { sym: '√x', cmd: '\\sqrt', tpl: '\\sqrt{$1}', title: '开根号 \\sqrt{...}' },
          { sym: 'ⁿ√x', cmd: '\\sqrt[n]', tpl: '\\sqrt[$1]{}', title: 'n次根号 \\sqrt[n]{...}' },
          { sym: 'xᵢⁿ', cmd: '_{}^{}', tpl: '_{$1}^{}', title: '上下标 _{...}^{...}' },
          { sym: '∑', cmd: '\\sum', tpl: '\\sum_{$1}^{}', title: '求和符号 \\sum_{}^{}' },
          { sym: '∏', cmd: '\\prod', tpl: '\\prod_{$1}^{}', title: '连乘符号 \\prod_{}^{}' },
          { sym: '∫', cmd: '\\int', tpl: '\\int_{$1}^{}', title: '定积分 \\int_{}^{}' },
          { sym: 'lim', cmd: '\\lim', tpl: '\\lim_{$1}', title: '极限 \\lim_{...}' },
          { sym: '$x$', cmd: '行内 $...$', tpl: '$$1$', title: '行内数学公式 $...$ (Ctrl+Shift+M)' },
          { sym: '∑ eq', cmd: 'equation', tpl: '\\begin{equation}\n  $1\n\\end{equation}', title: '编号独立公式环境 (Ctrl+Shift+E)' },
          { sym: '{cases', cmd: '分段函数', tpl: '\\begin{cases}\n  $1\n\\end{cases}', title: '分段函数大括号 cases' },
          { sym: '[A]', cmd: 'bmatrix', tpl: '\\begin{bmatrix}\n  $1\n\\end{bmatrix}', title: '方括号矩阵 bmatrix' },
          { sym: '( )', cmd: '\\left(\\right)', tpl: '\\left( $1 \\right)', title: '自适应圆括号' },
          { sym: '[ ]', cmd: '\\left[\\right]', tpl: '\\left[ $1 \\right]', title: '自适应方括号' },
          { sym: '‖x‖', cmd: '\\left\\|\\right\\|', tpl: '\\left\\| $1 \\right\\|', title: '范数双竖线' },
          { sym: 'argmax', cmd: '\\arg\\max', tpl: '\\arg\\max_{$1}', title: '最大自变量 argmax' }
        ]
      }
    ]
  },
  {
    id: 'accents',
    label: '修饰与字体',
    sections: [
      {
        title: '字母上下修饰',
        gridClass: '',
        items: [
          { sym: 'â', cmd: '\\hat', tpl: '\\hat{$1}', title: '尖帽估计值 \\hat{...}' },
          { sym: 'x̂', cmd: '\\widehat', tpl: '\\widehat{$1}', title: '宽尖帽 \\widehat{...}' },
          { sym: 'ā', cmd: '\\bar', tpl: '\\bar{$1}', title: '上横线/均值 \\bar{...}' },
          { sym: 'x̄', cmd: '\\overline', tpl: '\\overline{$1}', title: '宽上横线 \\overline{...}' },
          { sym: 'ã', cmd: '\\tilde', tpl: '\\tilde{$1}', title: '波浪线 \\tilde{...}' },
          { sym: 'x̃', cmd: '\\widetilde', tpl: '\\widetilde{$1}', title: '宽波浪线 \\widetilde{...}' },
          { sym: 'x⃗', cmd: '\\vec', tpl: '\\vec{$1}', title: '矢量箭头 \\vec{...}' },
          { sym: 'ẋ', cmd: '\\dot', tpl: '\\dot{$1}', title: '一阶导数点 \\dot{...}' },
          { sym: 'ẍ', cmd: '\\ddot', tpl: '\\ddot{$1}', title: '二阶导数点 \\ddot{...}' }
        ]
      },
      {
        title: '数学字体与加粗',
        gridClass: '',
        items: [
          { sym: '𝐱', cmd: '\\mathbf', tpl: '\\mathbf{$1}', title: '正体加粗（英文/数字）' },
          { sym: '𝜼', cmd: '\\boldsymbol', tpl: '\\boldsymbol{$1}', title: '粗斜体（希腊字母/符号）' },
          { sym: 'ℝ', cmd: '\\mathbb', tpl: '\\mathbb{$1}', title: '黑板粗体 ℝ, ℕ, 𝔼' },
          { sym: 'ℒ', cmd: '\\mathcal', tpl: '\\mathcal{$1}', title: '数学花体 ℒ, ℋ, 𝒪' },
          { sym: 'dx', cmd: '\\mathrm', tpl: '\\mathrm{$1}', title: '正体罗马体 \\mathrm{...}' },
          { sym: 'T', cmd: '\\text', tpl: '\\text{$1}', title: '公式内正体文本 \\text{...}' },
          { sym: 'it', symClass: 'is-italic', cmd: '\\mathit', tpl: '\\mathit{$1}', title: '紧凑数学斜体（多字母词/大写希腊字母） \\mathit{...}' },
          { sym: 'T', symClass: 'is-italic', cmd: '\\textit', tpl: '\\textit{$1}', title: '公式内斜体文本（保留空格） \\textit{...}' }
        ]
      }
    ]
  },
  {
    id: 'greek',
    label: '希腊字母',
    sections: [
      {
        title: '小写希腊字母',
        gridClass: 'greek-grid',
        items: [
          { sym: 'α', cmd: '\\alpha', tpl: '\\alpha', title: '\\alpha' },
          { sym: 'β', cmd: '\\beta', tpl: '\\beta', title: '\\beta' },
          { sym: 'γ', cmd: '\\gamma', tpl: '\\gamma', title: '\\gamma' },
          { sym: 'δ', cmd: '\\delta', tpl: '\\delta', title: '\\delta' },
          { sym: 'ε', cmd: '\\varepsilon', tpl: '\\varepsilon', title: '\\varepsilon' },
          { sym: 'ζ', cmd: '\\zeta', tpl: '\\zeta', title: '\\zeta' },
          { sym: 'η', cmd: '\\eta', tpl: '\\eta', title: '\\eta' },
          { sym: 'θ', cmd: '\\theta', tpl: '\\theta', title: '\\theta' },
          { sym: 'κ', cmd: '\\kappa', tpl: '\\kappa', title: '\\kappa' },
          { sym: 'λ', cmd: '\\lambda', tpl: '\\lambda', title: '\\lambda' },
          { sym: 'μ', cmd: '\\mu', tpl: '\\mu', title: '\\mu' },
          { sym: 'ν', cmd: '\\nu', tpl: '\\nu', title: '\\nu' },
          { sym: 'ξ', cmd: '\\xi', tpl: '\\xi', title: '\\xi' },
          { sym: 'π', cmd: '\\pi', tpl: '\\pi', title: '\\pi' },
          { sym: 'ρ', cmd: '\\rho', tpl: '\\rho', title: '\\rho' },
          { sym: 'σ', cmd: '\\sigma', tpl: '\\sigma', title: '\\sigma' },
          { sym: 'τ', cmd: '\\tau', tpl: '\\tau', title: '\\tau' },
          { sym: 'φ', cmd: '\\varphi', tpl: '\\varphi', title: '\\varphi' },
          { sym: 'χ', cmd: '\\chi', tpl: '\\chi', title: '\\chi' },
          { sym: 'ψ', cmd: '\\psi', tpl: '\\psi', title: '\\psi' },
          { sym: 'ω', cmd: '\\omega', tpl: '\\omega', title: '\\omega' }
        ]
      },
      {
        title: '大写希腊字母',
        gridClass: 'greek-grid',
        items: [
          { sym: 'Γ', cmd: '\\Gamma', tpl: '\\Gamma', title: '\\Gamma' },
          { sym: 'Δ', cmd: '\\Delta', tpl: '\\Delta', title: '\\Delta' },
          { sym: 'Θ', cmd: '\\Theta', tpl: '\\Theta', title: '\\Theta' },
          { sym: 'Λ', cmd: '\\Lambda', tpl: '\\Lambda', title: '\\Lambda' },
          { sym: 'Ξ', cmd: '\\Xi', tpl: '\\Xi', title: '\\Xi' },
          { sym: 'Π', cmd: '\\Pi', tpl: '\\Pi', title: '\\Pi' },
          { sym: 'Σ', cmd: '\\Sigma', tpl: '\\Sigma', title: '\\Sigma' },
          { sym: 'Φ', cmd: '\\Phi', tpl: '\\Phi', title: '\\Phi' },
          { sym: 'Ψ', cmd: '\\Psi', tpl: '\\Psi', title: '\\Psi' },
          { sym: 'Ω', cmd: '\\Omega', tpl: '\\Omega', title: '\\Omega' }
        ]
      }
    ]
  },
  {
    id: 'ops',
    label: '集合与算符',
    sections: [
      {
        title: '集合与逻辑符号',
        gridClass: 'greek-grid',
        items: [
          { sym: '∈', cmd: '\\in', tpl: '\\in', title: '属于 \\in' },
          { sym: '∉', cmd: '\\notin', tpl: '\\notin', title: '不属于 \\notin' },
          { sym: '⊂', cmd: '\\subset', tpl: '\\subset', title: '真子集 \\subset' },
          { sym: '⊆', cmd: '\\subseteq', tpl: '\\subseteq', title: '子集 \\subseteq' },
          { sym: '∪', cmd: '\\cup', tpl: '\\cup', title: '并集 \\cup' },
          { sym: '∩', cmd: '\\cap', tpl: '\\cap', title: '交集 \\cap' },
          { sym: '∅', cmd: '\\emptyset', tpl: '\\emptyset', title: '空集 \\emptyset' },
          { sym: '∀', cmd: '\\forall', tpl: '\\forall', title: '任意 \\forall' },
          { sym: '∃', cmd: '\\exists', tpl: '\\exists', title: '存在 \\exists' },
          { sym: '∞', cmd: '\\infty', tpl: '\\infty', title: '无穷大 \\infty' }
        ]
      },
      {
        title: '关系、运算与箭头',
        gridClass: 'greek-grid',
        items: [
          { sym: '≤', cmd: '\\leq', tpl: '\\leq', title: '小于等于 \\leq' },
          { sym: '≥', cmd: '\\geq', tpl: '\\geq', title: '大于等于 \\geq' },
          { sym: '≠', cmd: '\\neq', tpl: '\\neq', title: '不等于 \\neq' },
          { sym: '≈', cmd: '\\approx', tpl: '\\approx', title: '约等于 \\approx' },
          { sym: '≡', cmd: '\\equiv', tpl: '\\equiv', title: '恒等于 \\equiv' },
          { sym: '∼', cmd: '\\sim', tpl: '\\sim', title: '服从/相似 \\sim' },
          { sym: '∝', cmd: '\\propto', tpl: '\\propto', title: '正比于 \\propto' },
          { sym: '×', cmd: '\\times', tpl: '\\times', title: '叉乘 \\times' },
          { sym: '·', cmd: '\\cdot', tpl: '\\cdot', title: '点乘 \\cdot' },
          { sym: '±', cmd: '\\pm', tpl: '\\pm', title: '正负 \\pm' },
          { sym: '⊗', cmd: '\\otimes', tpl: '\\otimes', title: '张量积 \\otimes' },
          { sym: '⊕', cmd: '\\oplus', tpl: '\\oplus', title: '直和 \\oplus' },
          { sym: '∂', cmd: '\\partial', tpl: '\\partial', title: '偏导 \\partial' },
          { sym: '∇', cmd: '\\nabla', tpl: '\\nabla', title: '梯度 \\nabla' },
          { sym: '→', cmd: '\\to', tpl: '\\to', title: '箭头 \\to' },
          { sym: '⇒', cmd: '\\Rightarrow', tpl: '\\Rightarrow', title: '推出 \\Rightarrow' },
          { sym: '⇔', cmd: '\\Leftrightarrow', tpl: '\\Leftrightarrow', title: '等价 \\Leftrightarrow' },
          { sym: '…', cmd: '\\dots', tpl: '\\dots', title: '序列省略号 \\dots（如 n=1,\\dots,N）' },
          { sym: '…', cmd: '\\ldots', tpl: '\\ldots', title: '底线省略号 \\ldots（如 x_1,\\ldots,x_n）' },
          { sym: '⋯', cmd: '\\cdots', tpl: '\\cdots', title: '居中省略号 \\cdots（如 a+\\cdots+b）' },
          { sym: '⋮', cmd: '\\vdots', tpl: '\\vdots', title: '竖向省略号 \\vdots（矩阵用）' },
          { sym: '⋱', cmd: '\\ddots', tpl: '\\ddots', title: '对角省略号 \\ddots（矩阵用）' },
          { sym: '⊤', cmd: '\\top', tpl: '\\top', title: '转置 \\top（如 X^{\\top}）' },
          { sym: '|', cmd: '\\mid', tpl: '\\mid', title: '条件竖线 \\mid（如 P(A\\mid B)）' }
        ]
      }
    ]
  }
];

function insertMathTemplateAtCursor(tpl) {
  if (!editor || typeof editor.replaceSelection !== 'function') return;
  const sel = editor.getSelection();
  const placeholderIdx = tpl.indexOf('$1');

  if (placeholderIdx !== -1) {
    const before = tpl.slice(0, placeholderIdx);
    const after = tpl.slice(placeholderIdx + 2);
    const inserted = before + (sel || '') + after;
    const fromPos = editor.getCursor('from');
    editor.replaceSelection(inserted, 'around');
    if (!sel) {
      const prefixText = before;
      const lines = prefixText.split('\n');
      const targetLine = fromPos.line + lines.length - 1;
      const targetCh = lines.length === 1 ? fromPos.ch + lines[0].length : lines[lines.length - 1].length;
      editor.setCursor({ line: targetLine, ch: targetCh });
    }
  } else {
    editor.replaceSelection(tpl, 'end');
  }
  editor.focus();
}

function initMathInsertPopover() {
  const btn = document.getElementById('fmt-math-menu-btn');
  const popover = document.getElementById('math-insert-popover');
  if (!btn || !popover) return;

  let activeCatId = localStorage.getItem('paperleaf_math_popover_tab') || 'structures';
  if (!MATH_POPOVER_CATEGORIES.some(c => c.id === activeCatId)) {
    activeCatId = 'structures';
  }

  const renderPopover = () => {
    popover.innerHTML = '';

    const tabsBar = document.createElement('div');
    tabsBar.className = 'math-popover-tabs';
    MATH_POPOVER_CATEGORIES.forEach(cat => {
      const tabBtn = document.createElement('button');
      tabBtn.type = 'button';
      tabBtn.className = `math-pop-tab ${cat.id === activeCatId ? 'active' : ''}`;
      tabBtn.textContent = cat.label;
      tabBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        activeCatId = cat.id;
        try { localStorage.setItem('paperleaf_math_popover_tab', activeCatId); } catch (err) {}
        renderPopover();
      });
      tabsBar.appendChild(tabBtn);
    });
    popover.appendChild(tabsBar);

    const body = document.createElement('div');
    body.className = 'math-popover-body';
    const currentCat = MATH_POPOVER_CATEGORIES.find(c => c.id === activeCatId) || MATH_POPOVER_CATEGORIES[0];

    currentCat.sections.forEach(sec => {
      const secWrap = document.createElement('div');
      const secLabel = document.createElement('div');
      secLabel.className = 'math-pop-section-label';
      secLabel.textContent = sec.title;
      secWrap.appendChild(secLabel);

      const grid = document.createElement('div');
      grid.className = `math-pop-grid ${sec.gridClass || ''}`.trim();
      sec.items.forEach(item => {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'math-pop-tile';
        tile.title = item.title || item.cmd;
        const symCls = item.symClass ? `math-tile-sym ${item.symClass}` : 'math-tile-sym';
        tile.innerHTML = `<span class="${symCls}">${escapeHtml(item.sym)}</span><span class="math-tile-cmd">${escapeHtml(item.cmd)}</span>`;
        tile.addEventListener('mousedown', (e) => e.preventDefault());
        tile.addEventListener('click', (e) => {
          e.stopPropagation();
          insertMathTemplateAtCursor(item.tpl);
          closePopover();
        });
        grid.appendChild(tile);
      });
      secWrap.appendChild(grid);
      body.appendChild(secWrap);
    });
    popover.appendChild(body);
  };

  const positionPopover = () => {
    const r = btn.getBoundingClientRect();
    const popW = Math.min(396, window.innerWidth - 24);
    const left = Math.max(12, Math.min(r.left, window.innerWidth - popW - 12));
    const top = r.bottom + 4;
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
  };

  const closePopover = () => {
    popover.classList.add('hidden');
    btn.classList.remove('active');
    if (editor) scheduleMathPreviewUpdate(editor);
  };

  const openPopover = () => {
    hideMathTooltip();
    renderPopover();
    popover.classList.remove('hidden');
    btn.classList.add('active');
    positionPopover();
  };

  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (popover.classList.contains('hidden')) {
      openPopover();
    } else {
      closePopover();
    }
  });

  document.addEventListener('click', (e) => {
    if (!popover.classList.contains('hidden') && !popover.contains(e.target) && !btn.contains(e.target)) {
      closePopover();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !popover.classList.contains('hidden')) {
      closePopover();
    }
  });

  window.addEventListener('resize', () => {
    if (!popover.classList.contains('hidden')) positionPopover();
  });
}

function initFormatToolbar() {
  const binds = [
    { id: 'fmt-undo', fn: performEditorUndo },
    { id: 'fmt-redo', fn: performEditorRedo },
    { id: 'fmt-bold', fn: () => formatBold(editor) },
    { id: 'fmt-italic', fn: () => formatItalic(editor) },
    { id: 'fmt-underline', fn: () => formatUnderline(editor) },
    { id: 'fmt-code', fn: () => formatCode(editor) },
    { id: 'fmt-itemize', fn: () => formatItemize(editor) },
    { id: 'fmt-enumerate', fn: () => formatEnumerate(editor) }
  ];

  binds.forEach(b => {
    const el = document.getElementById(b.id);
    if (el) {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        b.fn();
      });
    }
  });

  initMathInsertPopover();
}

// --- 13. Real-Time Math Formula Preview (KaTeX Floating Tooltip) ---
let _mathPreviewTimer = null;
let _activeMathKey = null;
let _dismissedMathKey = null;

function sanitizeMathForKatex(rawMath, envName = null) {
  if (!rawMath) return '';
  let cleaned = rawMath
    .replace(/(^|[^\\])%.*$/gm, '$1')  // strip LaTeX comments
    .replace(/\\label\{[^}]*\}/g, '')  // strip \label{...}
    .replace(/\\nonumber/g, '')         // strip \nonumber
    .replace(/\\notag/g, '')            // strip \notag
    .trim();

  // If inside an alignment environment or contains alignment '&', wrap in aligned for KaTeX
  if ((envName && envName.startsWith('align')) || (cleaned.includes('&') && !cleaned.includes('\\begin{'))) {
    cleaned = '\\begin{aligned}\n' + cleaned + '\n\\end{aligned}';
  }
  return cleaned;
}

function detectMathAtCursor(cm) {
  if (!cm || typeof cm.getCursor !== 'function') return null;
  const cur = cm.getCursor();
  const lineIdx = cur.line;
  const ch = cur.ch;
  const curLine = cm.getLine(lineIdx);
  if (curLine === undefined) return null;

  // 1. Single-line / Multi-line environments (\begin{equation|align|...})
  const MATH_ENVS = ['equation', 'align', 'gather', 'multline', 'flalign', 'split', 'cases'];
  const startScan = Math.max(0, lineIdx - 40);
  let openEnv = null;
  let openLine = -1;
  let openCh = -1;

  for (let l = lineIdx; l >= startScan; l--) {
    const txt = cm.getLine(l);
    if (!txt) continue;
    let found = false;
    for (const env of MATH_ENVS) {
      const regBegin = new RegExp('\\\\begin\\{(' + env + '\\*?)\\}');
      const regEnd = new RegExp('\\\\end\\{(' + env + '\\*?)\\}');
      if (regEnd.test(txt) && l < lineIdx) {
        // Closed on a previous line before cursor
        found = true;
        break;
      }
      const mBegin = txt.match(regBegin);
      if (mBegin) {
        openEnv = mBegin[1];
        openLine = l;
        openCh = mBegin.index + mBegin[0].length;
        found = true;
        break;
      }
    }
    if (found) break;
  }

  if (openEnv) {
    if (lineIdx > openLine || (lineIdx === openLine && ch >= openCh - openEnv.length - 8)) {
      let closeLine = -1;
      let closeCh = -1;
      const endScan = Math.min(cm.lineCount(), lineIdx + 40);
      for (let l = lineIdx; l < endScan; l++) {
        const txt = cm.getLine(l);
        if (!txt) continue;
        const regEnd = new RegExp('\\\\end\\{' + openEnv.replace('*', '\\*') + '\\}');
        const mEnd = txt.match(regEnd);
        if (mEnd) {
          closeLine = l;
          closeCh = mEnd.index;
          break;
        }
      }

      const endL = closeLine !== -1 ? closeLine : lineIdx;
      if (closeLine === -1 || lineIdx < closeLine || (lineIdx === closeLine && ch <= closeCh + openEnv.length + 6)) {
        const parts = [];
        for (let l = openLine; l <= endL; l++) {
          let lineStr = cm.getLine(l) || '';
          if (l === openLine) {
            const idx = lineStr.indexOf('\\begin{' + openEnv + '}');
            if (idx !== -1) lineStr = lineStr.slice(idx + openEnv.length + 8);
          }
          if (l === closeLine) {
            const idx = lineStr.indexOf('\\end{' + openEnv + '}');
            if (idx !== -1) lineStr = lineStr.slice(0, idx);
          }
          parts.push(lineStr);
        }
        return {
          math: parts.join('\n').trim(),
          isDisplay: true,
          type: 'environment',
          envName: openEnv,
          key: 'env:' + openEnv + ':' + openLine
        };
      }
    }
  }

  // 2. Check for \[ ... \]
  if (curLine.includes('\\[')) {
    const idxB = curLine.indexOf('\\[');
    const idxE = curLine.indexOf('\\]', idxB + 2);
    if (idxE !== -1) {
      if (idxB <= ch && ch <= idxE + 2) {
        return {
          math: curLine.slice(idxB + 2, idxE).trim(),
          isDisplay: true,
          type: 'bracket',
          key: 'brk:' + lineIdx + ':' + idxB
        };
      }
    } else if (ch >= idxB) {
      return {
        math: curLine.slice(idxB + 2, ch).trim(),
        isDisplay: true,
        type: 'bracket',
        key: 'brk:' + lineIdx + ':' + idxB
      };
    }
  }

  // 3. Check for $...$ or $$...$$ on current line
  const dollars = [];
  for (let i = 0; i < curLine.length; i++) {
    if (curLine[i] === '$') {
      let k = i - 1;
      let bs = 0;
      while (k >= 0 && curLine[k] === '\\') {
        bs++;
        k--;
      }
      if (bs % 2 === 0) {
        dollars.push(i);
      }
    }
  }

  let idx = 0;
  while (idx < dollars.length) {
    const d1 = dollars[idx];
    const isDouble = (idx + 1 < dollars.length && dollars[idx + 1] === d1 + 1);
    const step1 = isDouble ? 2 : 1;

    let nextIdx = idx + step1;
    let foundClose = false;
    while (nextIdx < dollars.length) {
      const d2 = dollars[nextIdx];
      const isCloseDouble = (nextIdx + 1 < dollars.length && dollars[nextIdx + 1] === d2 + 1);
      const step2 = isCloseDouble ? 2 : 1;

      if (isDouble === isCloseDouble) {
        if (d1 <= ch && ch <= d2 + step2) {
          return {
            math: curLine.slice(d1 + step1, d2).trim(),
            isDisplay: isDouble,
            type: 'dollar',
            key: 'dol:' + lineIdx + ':' + d1
          };
        }
        foundClose = true;
        idx = nextIdx + step2;
        break;
      }
      nextIdx += step2;
    }

    if (!foundClose) {
      // Unclosed delimiter on current line
      if (ch >= d1) {
        return {
          math: curLine.slice(d1 + step1, ch).trim(),
          isDisplay: isDouble,
          type: 'dollar',
          key: 'dol:' + lineIdx + ':' + d1
        };
      }
      idx += step1;
    }
  }

  return null;
}

function renderKatexError(err, math, contentEl, statusEl) {
  const raw = err.rawMessage || err.message || '';
  const trimmed = math.trim();

  // 1. Incomplete \frac
  if (trimmed.includes('\\frac') && (raw.includes('Unexpected end of input') || raw.includes("expected '}'") || raw.includes('Expected group'))) {
    statusEl.className = 'math-preview-status pending';
    statusEl.textContent = '输入中...';
    contentEl.innerHTML = '<span class="math-preview-pending"><span class="pending-icon">⏳</span> 等待输入分子与分母：\\frac{分子}{分母}</span>';
    return;
  }

  // 2. Incomplete \sqrt
  if (trimmed.includes('\\sqrt') && (raw.includes('Expected group') || raw.includes('Unexpected end of input'))) {
    statusEl.className = 'math-preview-status pending';
    statusEl.textContent = '输入中...';
    contentEl.innerHTML = '<span class="math-preview-pending"><span class="pending-icon">⏳</span> 等待输入根式内容：\\sqrt{...}</span>';
    return;
  }

  // 3. User is actively typing a command name: ends with backslash or incomplete letters e.g. \al, \fr
  if (/\\[a-zA-Z]*$/.test(trimmed) && (raw.includes('Undefined control sequence') || raw.includes('Unexpected end of input'))) {
    const match = trimmed.match(/(\\[a-zA-Z]*)$/);
    const cmdPart = match ? match[1] : '\\';
    statusEl.className = 'math-preview-status pending';
    statusEl.textContent = '输入中...';
    contentEl.innerHTML = `<span class="math-preview-pending"><span class="pending-icon">⏳</span> 正在输入命令：<code>${escapeHtml(cmdPart)}</code></span>`;
    return;
  }

  // 4. Unclosed curly brace
  if (raw.includes("Expected '}', got 'EOF'") || raw.includes("expected '}'")) {
    statusEl.className = 'math-preview-status pending';
    statusEl.textContent = '输入中...';
    contentEl.innerHTML = '<span class="math-preview-pending"><span class="pending-icon">⏳</span> 公式未闭合：等待右花括号 \'}\'</span>';
    return;
  }

  // 5. Unclosed \left / \right
  if (raw.includes('\\right') || raw.includes('Expected \\right')) {
    statusEl.className = 'math-preview-status pending';
    statusEl.textContent = '输入中...';
    contentEl.innerHTML = '<span class="math-preview-pending"><span class="pending-icon">⏳</span> 括号未闭合：等待 \\right 闭合</span>';
    return;
  }

  // 6. Unknown command
  if (raw.includes('Undefined control sequence')) {
    const match = raw.match(/Undefined control sequence:\s*(\\[a-zA-Z]+)/);
    const cmd = match ? match[1] : '';
    statusEl.className = 'math-preview-status error';
    statusEl.textContent = '语法提示';
    contentEl.innerHTML = `<span class="math-preview-error">⚠️ 未知的 LaTeX 命令：<code>${escapeHtml(cmd || trimmed)}</code></span>`;
    return;
  }

  // 7. Generic KaTeX error
  let friendly = raw.replace(/^KaTeX parse error:\s*/i, '');
  if (friendly.indexOf(' at position') !== -1) {
    friendly = friendly.split(' at position')[0];
  }
  if (friendly.indexOf(' at end of input') !== -1) {
    friendly = friendly.split(' at end of input')[0];
  }
  statusEl.className = 'math-preview-status error';
  statusEl.textContent = '语法提示';
  contentEl.innerHTML = `<span class="math-preview-error">⚠️ ${escapeHtml(friendly)}</span>`;
}

function positionMathTooltip(cm) {
  const tooltip = document.getElementById('math-preview-tooltip');
  if (!tooltip || tooltip.classList.contains('hidden') || !cm || typeof cm.cursorCoords !== 'function') return;

  if (document.body.classList.contains('mode-paper')) {
    hideMathTooltip();
    return;
  }

  const coords = cm.cursorCoords(true, 'window');
  if (!coords || (coords.top === 0 && coords.left === 0)) return;

  const editorWrapper = cm.getWrapperElement().getBoundingClientRect();

  // If cursor is scrolled outside visible editor box (with 35px tolerance)
  if (coords.bottom < editorWrapper.top - 35 || coords.top > editorWrapper.bottom + 35 ||
      coords.right < editorWrapper.left - 50 || coords.left > editorWrapper.right + 50) {
    tooltip.classList.add('hidden');
    return;
  }

  const tooltipWidth = tooltip.offsetWidth || 220;
  const tooltipHeight = tooltip.offsetHeight || 65;

  let top = coords.top - tooltipHeight - 10;
  let isBelow = false;

  // If clipping near format bar or top of window, flip below cursor
  if (top < editorWrapper.top + 5 || top < 50) {
    top = coords.bottom + 10;
    isBelow = true;
  }

  let left = coords.left - 24;
  const maxLeft = window.innerWidth - tooltipWidth - 20;
  if (left < 10) left = 10;
  if (left > maxLeft) left = maxLeft;

  tooltip.style.top = `${Math.round(top)}px`;
  tooltip.style.left = `${Math.round(left)}px`;

  if (isBelow) {
    tooltip.classList.add('position-below');
  } else {
    tooltip.classList.remove('position-below');
  }

  const arrow = document.getElementById('math-preview-arrow');
  if (arrow) {
    const arrowLeft = Math.max(12, Math.min(tooltipWidth - 20, coords.left - left));
    arrow.style.left = `${Math.round(arrowLeft)}px`;
  }
}

function hideMathTooltip() {
  const tooltip = document.getElementById('math-preview-tooltip');
  if (tooltip) {
    tooltip.classList.add('hidden');
  }
}

function updateMathPreview(cm) {
  if (!cm || typeof cm.getCursor !== 'function' || typeof katex === 'undefined') return;
  const mathPopover = document.getElementById('math-insert-popover');
  const completionOpen = !!(cm.state && cm.state.completionActive) || !!document.querySelector('.CodeMirror-hints');
  if (document.body.classList.contains('mode-paper') ||
      completionOpen ||
      (mathPopover && !mathPopover.classList.contains('hidden'))) {
    hideMathTooltip();
    return;
  }

  const tooltip = document.getElementById('math-preview-tooltip');
  const contentEl = document.getElementById('math-preview-content');
  const statusEl = document.getElementById('math-preview-status');
  if (!tooltip || !contentEl || !statusEl) return;

  const mathInfo = detectMathAtCursor(cm);
  if (!mathInfo) {
    _activeMathKey = null;
    _dismissedMathKey = null;
    hideMathTooltip();
    return;
  }

  _activeMathKey = mathInfo.key || null;
  if (_dismissedMathKey && _activeMathKey === _dismissedMathKey) {
    hideMathTooltip();
    return;
  }
  if (_dismissedMathKey && _activeMathKey !== _dismissedMathKey) {
    _dismissedMathKey = null;
  }

  const { math, isDisplay, envName } = mathInfo;
  const cleanMath = sanitizeMathForKatex(math, envName);

  if (!cleanMath || cleanMath.length === 0) {
    statusEl.className = 'math-preview-status pending';
    statusEl.textContent = '待输入';
    contentEl.innerHTML = '<span class="math-preview-empty">输入 LaTeX 公式以实时预览...</span>';
  } else {
    try {
      const rendered = katex.renderToString(cleanMath, {
        throwOnError: true,
        displayMode: isDisplay
      });
      statusEl.className = 'math-preview-status ok';
      statusEl.textContent = '就绪';
      contentEl.innerHTML = rendered;
    } catch (err) {
      renderKatexError(err, cleanMath, contentEl, statusEl);
    }
  }

  tooltip.classList.remove('hidden');
  positionMathTooltip(cm);
}
window.updateMathPreview = updateMathPreview;

function scheduleMathPreviewUpdate(cm) {
  if (_mathPreviewTimer) clearTimeout(_mathPreviewTimer);
  _mathPreviewTimer = setTimeout(() => {
    updateMathPreview(cm);
  }, 40);
}

function initMathPreview(cm) {
  const closeBtn = document.getElementById('math-preview-close');
  if (closeBtn && !closeBtn.dataset.bound) {
    closeBtn.dataset.bound = '1';
    closeBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    closeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      _dismissedMathKey = _activeMathKey;
      hideMathTooltip();
    });
  }
  if (cm && typeof cm.getCursor === 'function') {
    scheduleMathPreviewUpdate(cm);
  }
}

// 12.1 Comment Toggle (Ctrl + /)
function toggleComment(cm) {
  if (!cm) return;
  const from = cm.getCursor('from');
  const to = cm.getCursor('to');
  const startLine = from.line;
  const endLine = to.line;
  
  let allCommented = true;
  let hasLines = false;
  for (let i = startLine; i <= endLine; i++) {
    const text = cm.getLine(i).trim();
    if (text.length > 0) {
      hasLines = true;
      if (!text.startsWith('%')) {
        allCommented = false;
        break;
      }
    }
  }
  if (!hasLines) allCommented = false;

  cm.operation(() => {
    for (let i = startLine; i <= endLine; i++) {
      const lineText = cm.getLine(i);
      if (allCommented) {
        const match = lineText.match(/^(\s*)%(?: )(.*)$/) || lineText.match(/^(\s*)%(.*)$/);
        if (match) {
          cm.replaceRange(match[1] + match[2], { line: i, ch: 0 }, { line: i, ch: lineText.length });
        }
      } else {
        cm.replaceRange('% ' + lineText, { line: i, ch: 0 }, { line: i, ch: lineText.length });
      }
    }
  });
}

// 12.2 Search & Replace (Ctrl + F, Ctrl + H)
let searchMarkers = [];
let searchMatches = [];
let currentMatchIdx = -1;
let isCaseSensitive = false;

function openSearchBar(showReplace = false) {
  const bar = document.getElementById('search-replace-bar');
  const replaceRow = document.getElementById('replace-row');
  const toggleBtn = document.getElementById('btn-toggle-replace');
  const searchInput = document.getElementById('search-input');
  
  if (!bar) return;

  const isAlreadyOpen = !bar.classList.contains('hidden');
  bar.classList.remove('hidden');

  if (showReplace) {
    if (replaceRow) replaceRow.classList.remove('hidden');
    if (toggleBtn) toggleBtn.classList.add('expanded');
  } else if (!isAlreadyOpen) {
    // If opening fresh via Ctrl+F, keep replace row hidden by default
    if (replaceRow) replaceRow.classList.add('hidden');
    if (toggleBtn) toggleBtn.classList.remove('expanded');
  }

  // If already open, or newly opened: check if editor has selection
  if (editor && typeof editor.getSelection === 'function') {
    const sel = editor.getSelection();
    if (sel && sel.length > 0 && sel.indexOf('\n') === -1 && searchInput) {
      searchInput.value = sel;
    }
  }

  if (searchInput) {
    searchInput.focus();
    searchInput.select();
  }
  performSearch();
}

function closeSearchBar() {
  const bar = document.getElementById('search-replace-bar');
  const replaceRow = document.getElementById('replace-row');
  const toggleBtn = document.getElementById('btn-toggle-replace');
  if (bar) bar.classList.add('hidden');
  if (replaceRow) replaceRow.classList.add('hidden');
  if (toggleBtn) toggleBtn.classList.remove('expanded');
  clearSearchMarkers();
  if (editor && typeof editor.focus === 'function') {
    editor.focus();
  }
}

function clearSearchMarkers() {
  searchMarkers.forEach(m => m.clear());
  searchMarkers = [];
  searchMatches = [];
  currentMatchIdx = -1;
  const countSpan = document.getElementById('search-match-count');
  if (countSpan) countSpan.textContent = '0 项';
}

function performSearch() {
  clearSearchMarkers();
  const searchInput = document.getElementById('search-input');
  const countSpan = document.getElementById('search-match-count');
  if (!searchInput || !editor || typeof editor.getValue !== 'function') return;

  const query = searchInput.value;
  if (!query) {
    if (countSpan) countSpan.textContent = '0 项';
    return;
  }

  const lineCount = editor.lineCount ? editor.lineCount() : 0;
  const queryLower = isCaseSensitive ? query : query.toLowerCase();

  for (let l = 0; l < lineCount; l++) {
    const lineText = editor.getLine(l);
    const textToSearch = isCaseSensitive ? lineText : lineText.toLowerCase();
    let idx = 0;
    while ((idx = textToSearch.indexOf(queryLower, idx)) !== -1) {
      const from = { line: l, ch: idx };
      const to = { line: l, ch: idx + query.length };
      const marker = editor.markText(from, to, { className: 'cm-searching' });
      searchMarkers.push(marker);
      searchMatches.push({ from, to });
      idx += query.length;
    }
  }

  if (searchMatches.length > 0) {
    currentMatchIdx = 0;
    highlightCurrentMatch();
  } else {
    if (countSpan) countSpan.textContent = '无匹配';
  }
}

function highlightCurrentMatch() {
  const countSpan = document.getElementById('search-match-count');
  if (currentMatchIdx < 0 || currentMatchIdx >= searchMatches.length) {
    if (countSpan) countSpan.textContent = '无匹配';
    return;
  }

  const match = searchMatches[currentMatchIdx];
  if (countSpan) {
    countSpan.textContent = (currentMatchIdx + 1) + ' / ' + searchMatches.length;
  }

  editor.setSelection(match.from, match.to, { scroll: false });
  scrollEditorPosToUpperHalf(match.from, 0.25);
}

function jumpMatch(delta) {
  if (searchMatches.length === 0) return;
  currentMatchIdx = (currentMatchIdx + delta + searchMatches.length) % searchMatches.length;
  highlightCurrentMatch();
}

function replaceCurrentMatch() {
  if (currentMatchIdx < 0 || currentMatchIdx >= searchMatches.length) return;
  const replaceInput = document.getElementById('replace-input');
  const replaceText = replaceInput ? replaceInput.value : '';
  const match = searchMatches[currentMatchIdx];

  editor.replaceRange(replaceText, match.from, match.to);
  performSearch();
}

function replaceAllMatches() {
  if (searchMatches.length === 0) return;
  const replaceInput = document.getElementById('replace-input');
  const replaceText = replaceInput ? replaceInput.value : '';
  const count = searchMatches.length;

  editor.operation(() => {
    for (let i = searchMatches.length - 1; i >= 0; i--) {
      const m = searchMatches[i];
      editor.replaceRange(replaceText, m.from, m.to);
    }
  });

  performSearch();
  setCompileStatus('idle', '已完成替换 ' + count + ' 处匹配项');
}

function initSearchAndReplace() {
  const btnOpen = document.getElementById('btn-open-search');
  const btnClose = document.getElementById('btn-search-close');
  const btnPrev = document.getElementById('btn-search-prev');
  const btnNext = document.getElementById('btn-search-next');
  const btnCase = document.getElementById('btn-search-case');
  const btnToggleReplace = document.getElementById('btn-toggle-replace');
  const btnReplaceOne = document.getElementById('btn-replace-one');
  const btnReplaceAll = document.getElementById('btn-replace-all');
  const searchInput = document.getElementById('search-input');
  const replaceInput = document.getElementById('replace-input');
  const replaceRow = document.getElementById('replace-row');

  if (btnOpen) btnOpen.addEventListener('click', () => openSearchBar(false));
  if (btnClose) btnClose.addEventListener('click', closeSearchBar);

  if (btnToggleReplace && replaceRow) {
    btnToggleReplace.addEventListener('click', () => {
      const isHidden = replaceRow.classList.toggle('hidden');
      btnToggleReplace.classList.toggle('expanded', !isHidden);
      if (!isHidden && replaceInput) replaceInput.focus();
    });
  }

  if (searchInput) {
    searchInput.addEventListener('input', () => performSearch());
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) jumpMatch(-1);
        else jumpMatch(1);
      } else if (e.key === 'Escape') {
        closeSearchBar();
      }
    });
  }

  if (replaceInput) {
    replaceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        replaceCurrentMatch();
      } else if (e.key === 'Escape') {
        closeSearchBar();
      }
    });
  }

  if (btnPrev) btnPrev.addEventListener('click', () => jumpMatch(-1));
  if (btnNext) btnNext.addEventListener('click', () => jumpMatch(1));

  if (btnCase) {
    btnCase.addEventListener('click', () => {
      isCaseSensitive = !isCaseSensitive;
      btnCase.classList.toggle('active', isCaseSensitive);
      performSearch();
    });
  }

  if (btnReplaceOne) btnReplaceOne.addEventListener('click', replaceCurrentMatch);
  if (btnReplaceAll) btnReplaceAll.addEventListener('click', replaceAllMatches);
}

// 12.3 Academic LaTeX Word & Element Count
function calculateWordCount() {
  if (!editor || typeof editor.getValue !== 'function') return;
  const content = editor.getValue();

  const totalLines = content.split('\n').length;
  const blockMath = (content.match(/\\begin\{(?:equation|align|gather|multline)\*?\}[\s\S]*?\\end\{(?:equation|align|gather|multline)\*?\}/g) || []).length;
  const doubleDollar = (content.match(/\$\$[\s\S]+?\$\$/g) || []).length;
  const inlineMath = (content.match(/\$[^$\n]+?\$/g) || []).length;
  const totalMath = blockMath + doubleDollar + inlineMath;

  const totalFloats = (content.match(/\\begin\{(?:figure|table)\*?\}/g) || []).length;

  let totalCites = 0;
  const citeMatches = content.match(/\\cite[a-zA-Z]*\{([^}]+)\}/g);
  if (citeMatches) {
    citeMatches.forEach(c => {
      const keys = c.replace(/^[^\{]+\{/, '').replace(/\}$/, '').split(',');
      totalCites += keys.filter(k => k.trim().length > 0).length;
    });
  }

  let text = content.replace(/%[^\n]*/g, '');
  text = text.replace(/\\begin\{(?:equation|align|gather|multline)\*?\}[\s\S]*?\\end\{(?:equation|align|gather|multline)\*?\}/g, ' ');
  text = text.replace(/\$\$[\s\S]*?\$\$/g, ' ');
  text = text.replace(/\$[^$\n]*?\$/g, ' ');
  text = text.replace(/\\[a-zA-Z]+(?:\*|\+)?(?:\[[^\]]*\])?(?:\{[^}]*\})?/g, ' ');
  text = text.replace(/[{}\/\\_\^~&]/g, ' ');

  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const wordsOnly = text.replace(/[\u4e00-\u9fa5]/g, ' ');
  const englishWords = (wordsOnly.match(/[a-zA-Z0-9_\-]+/g) || []).length;

  document.getElementById('stat-words').textContent = englishWords.toLocaleString();
  document.getElementById('stat-chars').textContent = chineseChars.toLocaleString();
  document.getElementById('stat-math').textContent = totalMath.toLocaleString();
  document.getElementById('stat-floats').textContent = totalFloats.toLocaleString();
  document.getElementById('stat-cites').textContent = totalCites.toLocaleString();
  document.getElementById('stat-lines').textContent = totalLines.toLocaleString();

  const modal = document.getElementById('modal-word-count');
  if (modal) modal.classList.remove('hidden');
}

function initWordCount() {
  const btnOpen = document.getElementById('btn-word-count');
  const modal = document.getElementById('modal-word-count');
  const btnClose = document.getElementById('btn-close-word-count');
  const btnOk = document.getElementById('btn-ok-word-count');

  if (btnOpen) btnOpen.addEventListener('click', calculateWordCount);
  if (btnClose) btnClose.addEventListener('click', () => modal.classList.add('hidden'));
  if (btnOk) btnOk.addEventListener('click', () => modal.classList.add('hidden'));
}

// 12.4 Overleaf-Grade Bidirectional SyncTeX
let _lastSyncForwardTime = 0;
async function triggerSyncTeXForward(targetLine = null) {
  const now = Date.now();
  if (now - _lastSyncForwardTime < 250) return;
  _lastSyncForwardTime = now;

  if (!currentProjectId || !editor) return;
  let lineNo = targetLine;
  if (lineNo === null || lineNo === undefined) {
    if (typeof editor.getCursor === 'function') {
      lineNo = (editor.somethingSelected && editor.somethingSelected())
        ? editor.getCursor('from').line + 1
        : editor.getCursor().line + 1;
    } else {
      lineNo = 1;
    }
  }
  const fileName = currentActiveFile || 'main.tex';
  const docName = getCurrentPdfDocName();

  setCompileStatus('idle', '🎯 正在同步定位第 ' + lineNo + ' 行...');

  try {
    const res = await fetch('/api/projects/' + currentProjectId + '/synctex/forward?file=' + encodeURIComponent(fileName) + '&line=' + lineNo + '&doc=' + encodeURIComponent(docName));
    const data = await res.json();
    if (data.success && data.page) {
      highlightPdfRegion(data.page, data.x, data.y, data.w, data.h);
      if (synctexBroadcastChannel) {
        synctexBroadcastChannel.postMessage({
          type: 'synctex_forward',
          page: data.page,
          x: data.x,
          y: data.y,
          w: data.w,
          h: data.h
        });
      }
      setCompileStatus('idle', '🎯 已精准定位至第 ' + data.page + ' 页 (源码第 ' + lineNo + ' 行)');
    } else {
      setCompileStatus('idle', '未找到对应定位点 (建议重新编译生成最新索引)');
    }
  } catch (err) {
    setCompileStatus('idle', '定位失败');
  }
}

function highlightPdfRegion(pageNo, x, y, w, h) {
  const pageDiv = document.getElementById('pdf-page-' + pageNo);
  if (!pageDiv || !pdfContainer) return;

  const effScale = parseFloat(pageDiv.dataset.scale) || pdfScale;

  // 1. Calculate exact vertical pixel position of target line within pdfContainer scroll space
  const containerRect = pdfContainer.getBoundingClientRect();
  const pageRect = pageDiv.getBoundingClientRect();
  const pageTopInScroll = (pageRect.top - containerRect.top) + pdfContainer.scrollTop;
  const targetYInPage = Math.max(0, y * effScale);
  const targetAbsoluteY = pageTopInScroll + targetYInPage;

  // Center the target line vertically in the visible PDF viewport (around 1/3 ~ 1/2 from top)
  const targetScrollTop = targetAbsoluteY - (containerRect.height / 3);
  pdfContainer.scrollTo({ top: Math.max(0, targetScrollTop), behavior: 'smooth' });

  // 2. Clear previous pulse highlights
  document.querySelectorAll('.synctex-highlight-box').forEach(el => el.remove());

  const overlay = pageDiv.querySelector('.pdf-highlight-overlay');
  if (!overlay) return;

  const box = document.createElement('div');
  box.className = 'synctex-highlight-box';

  const lineH = (h && h > 0) ? h : 14;
  const lineW = (w && w > 0) ? w : 120;

  // In SyncTeX, y is the baseline in pt. The bounding box top is at approx (y - lineH * 0.85).
  const boxTop = Math.max(0, (y - lineH * 0.85) * effScale);
  const boxLeft = Math.max(0, (x - 6) * effScale);
  const boxWidth = Math.max(80, (lineW + 12) * effScale);
  const boxHeight = Math.max(16, (lineH + 4) * effScale);

  box.style.left = boxLeft + 'px';
  box.style.top = boxTop + 'px';
  box.style.width = boxWidth + 'px';
  box.style.height = boxHeight + 'px';

  overlay.appendChild(box);

  setTimeout(() => {
    if (box.parentNode) box.remove();
  }, 2400);
}

let _lastSyncBackwardTime = 0;
async function triggerSyncTeXBackward(pageNo, ptX, ptY) {
  const now = Date.now();
  if (now - _lastSyncBackwardTime < 250) return;
  _lastSyncBackwardTime = now;

  if (!currentProjectId || !editor) return;

  if (currentViewMode === 'paper') {
    setViewMode('split');
  }

  const docName = getCurrentPdfDocName();

  try {
    const res = await fetch('/api/projects/' + currentProjectId + '/synctex/backward?page=' + pageNo + '&x=' + ptX.toFixed(1) + '&y=' + ptY.toFixed(1) + '&doc=' + encodeURIComponent(docName));
    const data = await res.json();
    if (data.success && data.line) {
      // If target file is different from currentActiveFile, switch to it
      if (data.file && data.file !== currentActiveFile) {
        await switchActiveFile(data.file);
      }

      const lineIdx = Math.max(0, data.line - 1);
      if (typeof editor.setCursor === 'function') {
        editor.setCursor({ line: lineIdx, ch: 0 });
        editor.scrollIntoView({ line: lineIdx, ch: 0 }, 140);
        editor.focus();

        // Flash highlight on the source line in CodeMirror
        editor.addLineClass(lineIdx, 'background', 'cm-synctex-active-line');
        setTimeout(() => {
          editor.removeLineClass(lineIdx, 'background', 'cm-synctex-active-line');
        }, 1800);
      }

      setCompileStatus('idle', '🎯 已跳转至源码 ' + (data.file || 'main.tex') + ' 第 ' + data.line + ' 行');
    }
  } catch (err) {
    console.error('Backward SyncTeX error:', err);
  }
}

function jumpFromPdfToCode() {
  if (!currentProjectId || !editor || !pdfContainer) return;

  if (currentViewMode === 'paper') {
    setViewMode('split');
  }

  // 1. Check if user selected text anywhere in PDF TextLayer
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    const selRect = range.getBoundingClientRect();
    if (selRect.width > 0 && selRect.height > 0) {
      let pageWrapper = null;
      if (range.commonAncestorContainer) {
        pageWrapper = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
          ? range.commonAncestorContainer.closest('.pdf-page-wrapper')
          : (range.commonAncestorContainer.parentElement ? range.commonAncestorContainer.parentElement.closest('.pdf-page-wrapper') : null);
      }

      if (!pageWrapper) {
        const pages = pdfContainer.querySelectorAll('.pdf-page-wrapper');
        for (const p of pages) {
          const pRect = p.getBoundingClientRect();
          if (selRect.top >= pRect.top - 10 && selRect.bottom <= pRect.bottom + 10) {
            pageWrapper = p;
            break;
          }
        }
      }

      if (pageWrapper) {
        const pRect = pageWrapper.getBoundingClientRect();
        const pageNum = parseInt(pageWrapper.dataset.page || '1', 10);
        const effScale = parseFloat(pageWrapper.dataset.scale) || pdfScale;
        const ptX = (selRect.left - pRect.left + selRect.width / 2) / effScale;
        const ptY = (selRect.top - pRect.top + selRect.height / 2) / effScale;
        triggerSyncTeXBackward(pageNum, ptX, ptY);
        return;
      }
    }
  }

  // 2. No selection: Jump from current visible viewport center in PDF
  const containerRect = pdfContainer.getBoundingClientRect();
  const centerY = containerRect.top + containerRect.height / 3;
  const pages = pdfContainer.querySelectorAll('.pdf-page-wrapper');
  for (const p of pages) {
    const pRect = p.getBoundingClientRect();
    if (pRect.top <= centerY && pRect.bottom >= centerY) {
      const pageNum = parseInt(p.dataset.page || '1', 10);
      const effScale = parseFloat(p.dataset.scale) || pdfScale;
      const ptX = 100;
      const ptY = Math.max(0, (centerY - pRect.top) / effScale);
      triggerSyncTeXBackward(pageNum, ptX, ptY);
      return;
    }
  }

  // Fallback to first page
  triggerSyncTeXBackward(1, 100, 100);
}

function initSyncTeX() {
  const btnSync = document.getElementById('btn-synctex-forward');
  if (btnSync) {
    btnSync.addEventListener('click', () => triggerSyncTeXForward());
  }

  const btnToPdf = document.getElementById('btn-synctex-to-pdf');
  const btnToCode = document.getElementById('btn-synctex-to-code');

  if (btnToPdf) {
    btnToPdf.addEventListener('mousedown', (e) => e.stopPropagation());
    btnToPdf.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      let targetLine = null;
      if (editor && typeof editor.getCursor === 'function') {
        targetLine = (editor.somethingSelected && editor.somethingSelected())
          ? editor.getCursor('from').line + 1
          : editor.getCursor().line + 1;
      }
      triggerSyncTeXForward(targetLine);
    });
  }

  if (btnToCode) {
    btnToCode.addEventListener('mousedown', (e) => e.stopPropagation());
    btnToCode.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      jumpFromPdfToCode();
    });
  }
}

// 12.5 Theme Management (Dark / Light Mode)
function initTheme() {
  const urlParams = new URLSearchParams(window.location.search);
  const themeParam = urlParams.get('theme');
  const savedTheme = (themeParam === 'dark' || themeParam === 'light') ? themeParam : (localStorage.getItem('paperleaf_theme') || localStorage.getItem('localoverleaf_theme') || 'light');
  applyTheme(savedTheme);

  const themeBtn = document.getElementById('btn-theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const next = current === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      localStorage.setItem('paperleaf_theme', next);
    });
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const themeIcon = document.getElementById('theme-icon');
  if (themeIcon) {
    themeIcon.textContent = theme === 'dark' ? '☀️' : '🌙';
  }
  if (editor && typeof editor.refresh === 'function') {
    editor.refresh();
  }
}

// 12.6 Font Sizing (A- / A+)
let currentFontSize = parseInt(localStorage.getItem('paperleaf_font_size') || localStorage.getItem('localoverleaf_font_size') || '14', 10);

function initFontSize() {
  applyFontSize(currentFontSize);

  const btnDec = document.getElementById('btn-font-dec');
  const btnInc = document.getElementById('btn-font-inc');

  if (btnDec) {
    btnDec.addEventListener('click', () => {
      if (currentFontSize > 11) {
        currentFontSize -= 1;
        applyFontSize(currentFontSize);
        localStorage.setItem('paperleaf_font_size', currentFontSize);
      }
    });
  }

  if (btnInc) {
    btnInc.addEventListener('click', () => {
      if (currentFontSize < 24) {
        currentFontSize += 1;
        applyFontSize(currentFontSize);
        localStorage.setItem('paperleaf_font_size', currentFontSize);
      }
    });
  }
}

function applyFontSize(size) {
  const anchor = (currentViewMode !== 'paper') ? captureEditorScrollAnchor() : null;
  document.documentElement.style.setProperty('--editor-font-size', size + 'px');
  const label = document.getElementById('font-size-label');
  if (label) {
    label.textContent = size + 'px';
  }
  if (anchor) {
    refreshEditorPreservingScroll(anchor, [0, 50]);
  } else if (editor && typeof editor.refresh === 'function') {
    editor.refresh();
  }
}

// 12.7 Clean Export Modal
function initExportModal() {
  const btnExport = document.getElementById('btn-export-zip');
  const modalExport = document.getElementById('modal-export');
  const btnClose = document.getElementById('btn-close-export');
  const btnCancel = document.getElementById('btn-cancel-export');
  const btnConfirm = document.getElementById('btn-confirm-export');
  const optClean = document.getElementById('opt-export-clean');
  const optFull = document.getElementById('opt-export-full');

  let exportType = 'clean';
  let exportTargetProjectId = null;

  const openExportModal = (projectId = null) => {
    const targetId = projectId || currentProjectId;
    if (!targetId) {
      alert('请先选择一个项目进行导出');
      return;
    }
    exportTargetProjectId = targetId;
    if (modalExport) modalExport.classList.remove('hidden');
  };
  window.openExportModal = openExportModal;

  if (btnExport && modalExport) {
    btnExport.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openExportModal(currentProjectId);
    });
  }

  if (btnClose) btnClose.addEventListener('click', () => modalExport.classList.add('hidden'));
  if (btnCancel) btnCancel.addEventListener('click', () => modalExport.classList.add('hidden'));
  if (modalExport) {
    modalExport.addEventListener('click', (e) => {
      if (e.target === modalExport) modalExport.classList.add('hidden');
    });
  }

  if (optClean && optFull) {
    optClean.addEventListener('click', () => {
      exportType = 'clean';
      optClean.classList.add('selected');
      optFull.classList.remove('selected');
    });
    optFull.addEventListener('click', () => {
      exportType = 'full';
      optFull.classList.add('selected');
      optClean.classList.remove('selected');
    });
  }

  if (btnConfirm) {
    btnConfirm.addEventListener('click', () => {
      const targetId = exportTargetProjectId || currentProjectId;
      modalExport.classList.add('hidden');
      if (!targetId) return;
      const cleanParam = exportType === 'clean' ? '?clean=true' : '';
      window.location.href = '/api/projects/' + targetId + '/export_zip' + cleanParam;
    });
  }
}

// --- 14. Smart Diagnostics & Quick Fix (Author Choice System) ---
const dismissedDiagnostics = new Set();
let _activeDiagnostic = null;

function showDiagnosticBanner(diag) {
  if (!diag) return;
  const key = `${currentProjectId}:${diag.id}`;
  if (dismissedDiagnostics.has(key)) {
    hideDiagnosticBanner();
    return;
  }
  _activeDiagnostic = { source: 'user', ...diag };
  const banner = document.getElementById('smart-diagnostic-banner');
  const titleEl = document.getElementById('diagnostic-banner-title');
  const descEl = document.getElementById('diagnostic-banner-desc');
  const applyBtn = document.getElementById('btn-diagnostic-apply');
  const ignoreBtn = document.getElementById('btn-diagnostic-ignore');
  const iconEl = document.getElementById('diagnostic-banner-icon');

  if (banner && titleEl && descEl && applyBtn) {
    if (iconEl) iconEl.textContent = diag.icon || '💡';
    titleEl.textContent = diag.title || '排版智能建议';
    descEl.textContent = diag.description || '';
    applyBtn.textContent = diag.action_label || '一键修复';
    if (ignoreBtn) {
      ignoreBtn.textContent = diag.ignore_label || '保留现状';
    }
    banner.classList.remove('hidden');
  }
}

function hideDiagnosticBanner() {
  _activeDiagnostic = null;
  const banner = document.getElementById('smart-diagnostic-banner');
  if (banner) {
    banner.classList.add('hidden');
  }
}

function applyDiagnosticAction() {
  const diag = _activeDiagnostic;
  if (!diag) return;

  if (diag.action === 'install_pdflatex') {
    hideDiagnosticBanner();
    if (typeof window.openSettingsModal === 'function') {
      window.openSettingsModal('storage');
    }
    installPdflatexEngine(true, true);
    return;
  }

  if (diag.action === 'switch_to_pdflatex') {
    hideDiagnosticBanner();
    selectCompileEngine('pdflatex', true);
    return;
  }

  if (diag.action === 'open_font_settings') {
    hideDiagnosticBanner();
    if (typeof window.openSettingsModal === 'function') {
      window.openSettingsModal('fonts');
    }
    return;
  }

  if (!editor) return;

  if (diag.action === 'comment_ctex') {
    editor.operation(() => {
      const lineCount = editor.lineCount();
      for (let i = 0; i < lineCount; i++) {
        const line = editor.getLine(i);
        const trimmed = line.trim();
        if (trimmed.startsWith('%')) continue;

        // 1. \usepackage[...]{ctex} -> % \usepackage[...]{ctex}
        if (/\\usepackage(\[[^\]]*\])?\{ctex\}/.test(line)) {
          editor.replaceRange('% ' + line, { line: i, ch: 0 }, { line: i, ch: line.length });
        }
        // 2. \documentclass[...]{ctexart|ctexrep|ctexbook} -> % \documentclass... \n \documentclass{article}
        else if (/\\documentclass(\[[^\]]*\])?\{ctex(art|rep|book)\}/.test(line)) {
          const match = line.match(/\\documentclass(?:\[[^\]]*\])?\{ctex(art|rep|book)\}/);
          const stdType = match[1] === 'art' ? 'article' : (match[1] === 'rep' ? 'report' : 'book');
          const newLine = `% ${line}\n\\documentclass{${stdType}}`;
          editor.replaceRange(newLine, { line: i, ch: 0 }, { line: i, ch: line.length });
        }
      }
    });
    editor.focus();
    hideDiagnosticBanner();
    triggerCompile(true);
    return;
  }

  if (diag.action === 'uncomment_ctex') {
    editor.operation(() => {
      const lineCount = editor.lineCount();
      for (let i = 0; i < lineCount; i++) {
        const line = editor.getLine(i);
        const trimmed = line.trim();
        if (trimmed.startsWith('%') && /\\usepackage(\[[^\]]*\])?\{ctex\}/.test(line)) {
          const uncomm = line.replace(/^\s*%\s*/, '');
          editor.replaceRange(uncomm, { line: i, ch: 0 }, { line: i, ch: line.length });
        } else if (trimmed.startsWith('%') && /\\documentclass(\[[^\]]*\])?\{ctex(art|rep|book)\}/.test(line)) {
          const uncomm = line.replace(/^\s*%\s*/, '');
          if (i + 1 < editor.lineCount()) {
            const nextLine = editor.getLine(i + 1).trim();
            if (/^\\documentclass\{(article|report|book)\}$/.test(nextLine)) {
              editor.replaceRange('', { line: i + 1, ch: 0 }, { line: i + 2, ch: 0 });
            }
          }
          editor.replaceRange(uncomm, { line: i, ch: 0 }, { line: i, ch: line.length });
        }
      }
    });
    editor.focus();
    hideDiagnosticBanner();
    triggerCompile(true);
    return;
  }

  if (diag.action === 'insert_package' && diag.package_code) {
    const code = editor.getValue();
    const pkg = diag.package_code;

    // Check if package is already in editor
    if (!code.includes(pkg) && !code.includes('fontenc')) {
      const match = code.match(/(\\documentclass(?:\[[^\]]*\])?\{[^\}]+\})/);
      if (match) {
        const idx = code.indexOf(match[0]);
        const endLineIdx = code.indexOf('\n', idx);
        const insertPos = endLineIdx !== -1 ? endLineIdx + 1 : idx + match[0].length;
        const cmPos = editor.posFromIndex(insertPos);
        editor.replaceRange(pkg + '\n', cmPos);
      } else {
        editor.replaceRange(pkg + '\n', { line: 0, ch: 0 });
      }
      editor.focus();
    }

    hideDiagnosticBanner();
    triggerCompile(true);
  }
}

function ignoreDiagnostic() {
  const diag = _activeDiagnostic;
  if (diag && diag.id) {
    dismissedDiagnostics.add(`${currentProjectId}:${diag.id}`);
  }
  hideDiagnosticBanner();
}

function initDiagnosticBanner() {
  const applyBtn = document.getElementById('btn-diagnostic-apply');
  const ignoreBtn = document.getElementById('btn-diagnostic-ignore');
  const closeBtn = document.getElementById('btn-diagnostic-close');

  if (applyBtn) applyBtn.addEventListener('click', applyDiagnosticAction);
  if (ignoreBtn) ignoreBtn.addEventListener('click', ignoreDiagnostic);
  if (closeBtn) closeBtn.addEventListener('click', ignoreDiagnostic);
}

// --- Project Language Switcher Dropdown ---
function updateLangDropdownChecks(currentLang) {
  const checkCn = document.getElementById('check-chinese');
  const checkEn = document.getElementById('check-english');
  const itemCn = document.getElementById('item-lang-chinese');
  const itemEn = document.getElementById('item-lang-english');
  const isCn = currentLang === 'chinese';

  if (checkCn) checkCn.classList.toggle('hidden', !isCn);
  if (checkEn) checkEn.classList.toggle('hidden', isCn);
  if (itemCn) itemCn.classList.toggle('active', isCn);
  if (itemEn) itemEn.classList.toggle('active', !isCn);
}

function initProjectLanguageSwitcher() {
  const dropdown = document.getElementById('project-lang-dropdown');
  const btnTrigger = document.getElementById('current-project-lang');
  const menu = document.getElementById('project-lang-menu');
  if (!dropdown || !btnTrigger || !menu) return;

  btnTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = menu.classList.contains('hidden');
    if (isHidden) {
      menu.classList.remove('hidden');
      dropdown.classList.add('open');
    } else {
      menu.classList.add('hidden');
      dropdown.classList.remove('open');
    }
  });

  document.addEventListener('click', (e) => {
    if (!dropdown.contains(e.target)) {
      menu.classList.add('hidden');
      dropdown.classList.remove('open');
    }
  });

  menu.querySelectorAll('.lang-menu-item').forEach(item => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      const targetLang = item.getAttribute('data-lang');
      menu.classList.add('hidden');
      dropdown.classList.remove('open');
      
      if (!currentProjectId || !currentProjectMeta) return;
      if (currentProjectMeta.language === targetLang) return;

      try {
        const res = await fetch(`/api/projects/${currentProjectId}/set_language`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ language: targetLang })
        });
        const data = await res.json();
        if (data.success) {
          currentProjectMeta.language = targetLang;
          const langText = document.getElementById('current-project-lang-text');
          const isCn = targetLang === 'chinese';
          if (langText) {
            langText.textContent = isCn ? '🇨🇳 中文 (CTeX)' : '🇬🇧 英文 (Standard)';
          }
          updateLangDropdownChecks(targetLang);

          // Smart diagnostic check: If switched to English and editor has active ctex
          if (targetLang === 'english' && editor) {
            dismissedDiagnostics.delete(`${currentProjectId}:suggest_comment_ctex`);
            const code = editor.getValue();
            const lines = code.split('\n');
            const hasActiveCtex = lines.some(l => {
              const t = l.trim();
              return !t.startsWith('%') && (/\\usepackage(\[[^\]]*\])?\{ctex\}/.test(l) || /\\documentclass(\[[^\]]*\])?\{ctex(art|rep|book)\}/.test(l));
            });

            if (hasActiveCtex) {
              showDiagnosticBanner({
                id: 'suggest_comment_ctex',
                source: 'user',
                icon: '🇬🇧',
                title: '国际学术期刊排版建议',
                description: '检测到当前工程已切换为英文，但代码中包含 CTeX 中文宏包。投递国外学术会议/期刊（如 IEEE/ACM/Nature）时可能因缺少中文字体而报错。',
                action: 'comment_ctex',
                action_label: '一键注释 CTeX 宏包',
                ignore_label: '保留现状'
              });
            } else {
              hideDiagnosticBanner();
            }
          }

          // Smart diagnostic check: If switched to Chinese but editor has no active ctex/CJK
          if (targetLang === 'chinese' && editor) {
            dismissedDiagnostics.delete(`${currentProjectId}:suggest_chinese_ctex`);
            const code = editor.getValue();
            const lines = code.split('\n');
            const hasActiveCtex = lines.some(l => {
              const t = l.trim();
              return !t.startsWith('%') && (/ctex/.test(l) || /xeCJK/.test(l));
            });

            if (!hasActiveCtex) {
              const hasCommentedCtex = lines.some(l => {
                const t = l.trim();
                return t.startsWith('%') && /ctex/.test(l);
              });

              if (hasCommentedCtex) {
                showDiagnosticBanner({
                  id: 'suggest_chinese_ctex',
                  source: 'user',
                  icon: '🇨🇳',
                  title: '中文排版建议：CTeX 宏包当前处于注释状态',
                  description: '检测到代码中存在已注释的 CTeX 宏包。若需在中文环境下正常排版，建议一键恢复启用。',
                  action: 'uncomment_ctex',
                  action_label: '一键取消注释 (启用 CTeX)',
                  ignore_label: '保留现状'
                });
              } else {
                showDiagnosticBanner({
                  id: 'suggest_chinese_ctex',
                  source: 'user',
                  icon: '🇨🇳',
                  title: '排版建议：当前工程已设为中文，尚未引入中文宏包',
                  description: '检测到主文档尚未引入 CTeX 宏包，中文可能无法正常渲染。建议在导言区引入 CTeX 宏包原生调用系统宋体/黑体。',
                  action: 'insert_package',
                  package_code: '\\usepackage{ctex}',
                  action_label: '一键添加中文支持 (CTeX)',
                  ignore_label: '保留现状'
                });
              }
            } else {
              hideDiagnosticBanner();
            }
          }
          
          triggerCompile(true);
        }
      } catch (err) {
        console.error('Failed to update project language:', err);
      }
    });
  });
}

// --- 10.5 Popout Dual-Monitor PDF Viewer ---
function initPopoutViewer() {
  const btnPopout = document.getElementById('btn-popout-viewer');
  if (btnPopout) {
    btnPopout.addEventListener('click', () => {
      if (!currentProjectId) {
        alert('请先选择一个项目以在独立新视窗中打开 PDF');
        return;
      }
      const pName = (currentProjectMeta && currentProjectMeta.name) ? currentProjectMeta.name : 'PDF';
      const curDoc = getCurrentPdfDocName();
      window.open(`/viewer?project_id=${encodeURIComponent(currentProjectId)}&project_name=${encodeURIComponent(pName)}&doc=${encodeURIComponent(curDoc)}`, '_blank', 'width=980,height=920,menubar=no,toolbar=no');
      // When opening independent popout viewer, switch main window to pure code view
      setViewMode('code');
    });
  }
}

// --- 10.6 Local History Timeline & Snapshot Manager ---
let currentProjectSnapshots = [];
let activeDiffSnapshotId = null;
let activeDiffHunks = [];
let currentDiffHunkIndex = -1;

function updateDiffSnapshotNavUI() {
  const btnPrev = document.getElementById('btn-snapshot-prev');
  const btnNext = document.getElementById('btn-snapshot-next');
  const indexSpan = document.getElementById('diff-snapshot-index');

  if (!currentProjectSnapshots || currentProjectSnapshots.length === 0) {
    if (indexSpan) indexSpan.textContent = '版本 1 / 1';
    if (btnPrev) btnPrev.disabled = true;
    if (btnNext) btnNext.disabled = true;
    return;
  }

  const total = currentProjectSnapshots.length;
  const currentIndex = currentProjectSnapshots.findIndex(s => s.id === activeDiffSnapshotId);

  if (currentIndex === -1) {
    if (indexSpan) indexSpan.textContent = `版本 1 / ${total}`;
    if (btnPrev) btnPrev.disabled = true;
    if (btnNext) btnNext.disabled = true;
    return;
  }

  if (indexSpan) {
    indexSpan.textContent = `版本 ${currentIndex + 1} / ${total}`;
    indexSpan.title = `当前第 ${currentIndex + 1} 个快照（共 ${total} 个）`;
  }

  // btnPrev: "◀ 上一版本" moves backward to currentIndex - 1 (e.g. 2/6 -> 1/6)
  if (btnPrev) {
    btnPrev.disabled = (currentIndex <= 0);
  }

  // btnNext: "下一版本 ▶" moves forward to currentIndex + 1 (e.g. 1/6 -> 2/6)
  if (btnNext) {
    btnNext.disabled = (currentIndex >= total - 1);
  }
}

function switchDiffSnapshot(direction) {
  if (!currentProjectSnapshots || currentProjectSnapshots.length <= 1) return;
  const currentIndex = currentProjectSnapshots.findIndex(s => s.id === activeDiffSnapshotId);
  if (currentIndex === -1) return;

  // direction === -1: 上一版本 (currentIndex - 1)
  // direction === 1:  下一版本 (currentIndex + 1)
  const targetIndex = currentIndex + direction;
  if (targetIndex >= 0 && targetIndex < currentProjectSnapshots.length) {
    openDiffModal(currentProjectSnapshots[targetIndex]);
  }
}

function updateDiffNavUI() {
  const prevBtn = document.getElementById('btn-diff-prev');
  const nextBtn = document.getElementById('btn-diff-next');
  const indexSpan = document.getElementById('diff-nav-index');

  const total = activeDiffHunks.length;
  if (total === 0) {
    if (indexSpan) indexSpan.textContent = '0 / 0';
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    return;
  }

  if (prevBtn) prevBtn.disabled = false;
  if (nextBtn) nextBtn.disabled = false;
  const currentDisplay = currentDiffHunkIndex >= 0 ? currentDiffHunkIndex + 1 : 0;
  if (indexSpan) indexSpan.textContent = `${currentDisplay} / ${total}`;
}

function jumpToDiffHunk(index) {
  if (!activeDiffHunks || activeDiffHunks.length === 0) return;
  if (index < 0) index = activeDiffHunks.length - 1;
  if (index >= activeDiffHunks.length) index = 0;

  // Clear previous active markers
  const prevActive = document.querySelectorAll('.diff-line.diff-hunk-active');
  prevActive.forEach(el => el.classList.remove('diff-hunk-active'));

  currentDiffHunkIndex = index;
  const hunk = activeDiffHunks[currentDiffHunkIndex];
  if (hunk && hunk.elements.length > 0) {
    hunk.elements.forEach(el => el.classList.add('diff-hunk-active'));
    hunk.elements[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  updateDiffNavUI();
}

function computeLineDiff(oldText, newText) {
  const oldLines = (oldText || '').split('\n');
  const newLines = (newText || '').split('\n');
  const m = oldLines.length;
  const n = newLines.length;

  if (m * n > 2500000) {
    const result = [];
    let i = 0, j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && oldLines[i] === newLines[j]) {
        result.push({ type: 'unchanged', text: oldLines[i], newLine: j + 1 });
        i++; j++;
      } else {
        if (i < m) {
          result.push({ type: 'removed', text: oldLines[i], oldLine: i + 1 });
          i++;
        }
        if (j < n) {
          result.push({ type: 'added', text: newLines[j], newLine: j + 1 });
          j++;
        }
      }
    }
    return result;
  }

  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < n; j++) {
      if (oldLines[i] === newLines[j]) {
        dp[i + 1][j + 1] = dp[i][j] + 1;
      } else {
        dp[i + 1][j + 1] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  let i = m, j = n;
  const result = [];
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.push({ type: 'unchanged', text: oldLines[i - 1], oldLine: i, newLine: j });
      i--; j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      result.push({ type: 'added', text: newLines[j - 1], newLine: j });
      j--;
    } else if (i > 0 && (j === 0 || dp[i][j - 1] < dp[i - 1][j])) {
      result.push({ type: 'removed', text: oldLines[i - 1], oldLine: i });
      i--;
    }
  }
  return result.reverse();
}

async function loadProjectHistory() {
  const historyList = document.getElementById('history-snapshots-list');
  if (!historyList || !currentProjectId) return;

  historyList.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-secondary);font-size:12px;">⏳ 加载历史版本中...</div>';

  try {
    const res = await fetch(`/api/projects/${currentProjectId}/history`);
    const data = await res.json();
    currentProjectSnapshots = (data && Array.isArray(data.snapshots)) ? data.snapshots : [];
    if (data.total_size_kb !== undefined) {
      const sizeEl = document.getElementById('info-history-size');
      if (sizeEl) sizeEl.textContent = `${data.total_size_kb} KB`;
      const countEl = document.getElementById('info-history-count');
      if (countEl) countEl.textContent = (data.snapshots || []).length;
    }

    if (!data.success || !Array.isArray(data.snapshots) || data.snapshots.length === 0) {
      historyList.innerHTML = '<div style="padding:24px 12px;text-align:center;color:var(--text-secondary);font-size:12px;line-height:1.6;">暂无历史版本记录<br><small style="opacity:0.75;">点击右上角“+ 快照”或编辑保存时会自动生成</small></div>';
      return;
    }

    historyList.innerHTML = '';
    data.snapshots.forEach(snap => {
      const item = document.createElement('div');
      item.className = 'history-item';
      item.dataset.id = snap.id;

      const fileCount = Array.isArray(snap.files) ? snap.files.length : 1;
      const comment = snap.comment || '快照版本';

      // Type icon
      let typeIcon = '📌';
      if (snap.starred) typeIcon = '⭐';
      else if (comment.includes('编译')) typeIcon = '⚡';
      else if (comment.includes('自动') || comment.includes('底稿')) typeIcon = '📝';
      else if (comment.includes('还原')) typeIcon = '↩️';

      // Clean date formatting
      const fullDateStr = snap.created_at || new Date(snap.timestamp * 1000).toLocaleString('zh-CN');
      let displayDateStr = fullDateStr;
      const currentYear = new Date().getFullYear().toString();
      if (displayDateStr.startsWith(currentYear + '-')) {
        displayDateStr = displayDateStr.slice(5); // e.g. "10-29 16:20:08"
      }

      item.innerHTML = `
        <div class="history-item-row history-item-top">
          <div class="history-item-title" title="${escapeHtml(comment)}">
            <span class="history-type-icon">${typeIcon}</span>
            <span class="history-title-text">${escapeHtml(comment)}</span>
          </div>
          <div class="history-item-top-actions">
            <button class="history-star-btn ${snap.starred ? 'starred' : ''}" title="${snap.starred ? '已保护为重要里程碑（清理时免删）' : '设为重要里程碑（星标保护）'}">${snap.starred ? '⭐' : '☆'}</button>
            <button class="history-del-btn btn-history-del" title="删除此快照">✕</button>
          </div>
        </div>
        <div class="history-item-row history-item-bottom">
          <div class="history-item-meta" title="${escapeHtml(fullDateStr)}">
            <span class="history-time">🕒 ${escapeHtml(displayDateStr)}</span>
            <span class="history-files">· ${fileCount} 文件</span>
          </div>
          <div class="history-item-btns">
            <button class="btn btn-xs btn-subtle btn-history-diff" title="与当前源码比对差异">对比</button>
            <button class="btn btn-xs btn-subtle btn-history-restore" title="恢复项目至此版本">恢复</button>
          </div>
        </div>
      `;

      // Clicking card body (except buttons) opens diff modal
      item.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        openDiffModal(snap);
      });

      // Star toggle
      const starBtn = item.querySelector('.history-star-btn');
      starBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const sRes = await fetch(`/api/projects/${currentProjectId}/history/${snap.id}/star`, { method: 'POST' });
          const sData = await sRes.json();
          if (sData.success) {
            snap.starred = sData.starred;
            starBtn.className = `history-star-btn ${snap.starred ? 'starred' : ''}`;
            starBtn.textContent = snap.starred ? '⭐' : '☆';
            starBtn.title = snap.starred ? '已保护为重要里程碑（清理时免删）' : '设为重要里程碑（星标保护）';
          }
        } catch (err) {
          console.error('Failed to toggle star:', err);
        }
      });

      // Diff
      const diffBtn = item.querySelector('.btn-history-diff');
      diffBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openDiffModal(snap);
      });

      // Restore
      const restoreBtn = item.querySelector('.btn-history-restore');
      restoreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        restoreSnapshot(snap);
      });

      // Delete
      const delBtn = item.querySelector('.history-del-btn');
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`确定删除快照 "${comment}" (${fullDateStr}) 吗？`)) return;
        try {
          const dRes = await fetch(`/api/projects/${currentProjectId}/history/${snap.id}/delete`, { method: 'POST' });
          const dData = await dRes.json();
          if (dData.success) {
            loadProjectHistory();
          }
        } catch (err) {
          console.error('Failed to delete snapshot:', err);
        }
      });

      historyList.appendChild(item);
    });
  } catch (err) {
    historyList.innerHTML = `<div style="padding:16px;text-align:center;color:#ef4444;font-size:12px;">加载失败: ${err.message}</div>`;
  }
}

async function restoreSnapshot(snap) {
  if (!currentProjectId) return;
  const dateStr = snap.created_at || (new Date(snap.timestamp * 1000).toLocaleString());
  if (!confirm(`确定将项目整体恢复至 [${dateStr}] 的快照版本吗？\n当前未保存的修改将自动创建一份安全快照以防万一。`)) {
    return;
  }
  try {
    const res = await fetch(`/api/projects/${currentProjectId}/history/${snap.id}/restore`, { method: 'POST' });
    const data = await res.json();
    if (data.success) {
      alert('✅ 项目已成功恢复至指定历史版本！');
      closeDiffModal();
      await selectProject(currentProjectId);
      await triggerCompile(true);
      loadProjectHistory();
    } else {
      alert(`❌ 恢复失败: ${data.error || '未知错误'}`);
    }
  } catch (err) {
    alert(`❌ 恢复异常: ${err.message}`);
  }
}

async function openDiffModal(snap) {
  const modal = document.getElementById('modal-history-diff');
  if (!modal || !currentProjectId) return;

  activeDiffSnapshotId = snap.id;
  activeDiffHunks = [];
  currentDiffHunkIndex = -1;
  updateDiffNavUI();

  if (!currentProjectSnapshots || currentProjectSnapshots.length === 0) {
    try {
      const hRes = await fetch(`/api/projects/${currentProjectId}/history`);
      const hData = await hRes.json();
      if (hData && Array.isArray(hData.snapshots)) {
        currentProjectSnapshots = hData.snapshots;
      }
    } catch (e) {}
  }
  updateDiffSnapshotNavUI();

  const fileToCompare = currentActiveFile || 'main.tex';
  const fileLabel = document.getElementById('diff-file-label');
  const timeLabel = document.getElementById('diff-time-label');
  const statsBadge = document.getElementById('diff-stats-badge');
  const container = document.getElementById('diff-content-scroll');

  const dateStr = snap.created_at || (new Date(snap.timestamp * 1000).toLocaleString());
  const commentStr = snap.comment ? ` (${snap.comment})` : '';
  if (fileLabel) fileLabel.textContent = `📄 对比文件: ${fileToCompare}`;
  if (timeLabel) {
    timeLabel.textContent = `🕒 快照时间: ${dateStr}${commentStr}`;
    timeLabel.title = `快照拍摄时间: ${dateStr}${commentStr}`;
  }
  if (statsBadge) {
    statsBadge.className = 'diff-stats-badge';
    statsBadge.textContent = '计算中...';
  }

  container.innerHTML = '<div style="padding:24px;text-align:center;color:var(--text-secondary);">⏳ 正在获取快照文档并计算差异...</div>';
  modal.classList.remove('hidden');

  try {
    const res = await fetch(`/api/projects/${currentProjectId}/history/${snap.id}/content?path=${encodeURIComponent(fileToCompare)}`);
    const data = await res.json();
    if (!data.success || data.exists === false || data.content === undefined) {
      if (statsBadge) {
        statsBadge.className = 'diff-stats-badge no-changes';
        statsBadge.textContent = '无历史备份';
      }
      activeDiffHunks = [];
      currentDiffHunkIndex = -1;
      updateDiffNavUI();
      container.innerHTML = `<div style="padding:24px;text-align:center;color:var(--text-secondary);">该快照未包含文件 <code>${escapeHtml(fileToCompare)}</code> 的备份。</div>`;
      return;
    }

    const currentText = editor ? editor.getValue() : '';
    const snapText = data.content;

    if (snapText === currentText) {
      if (statsBadge) {
        statsBadge.className = 'diff-stats-badge no-changes';
        statsBadge.textContent = '0 处修改';
      }
      activeDiffHunks = [];
      currentDiffHunkIndex = -1;
      updateDiffNavUI();
      container.innerHTML = `
        <div style="padding: 40px 16px; text-align: center;">
          <div style="font-size: 32px; margin-bottom: 12px;">✨</div>
          <div style="font-size: 15px; font-weight: 600; color: #10b981; margin-bottom: 6px;">当前文档与该快照版本完全一致</div>
          <div style="font-size: 13px; color: var(--text-secondary);">自此快照创建以来，该文件未发生任何内容变更 (0 处修改)</div>
        </div>
      `;
      return;
    }

    const diffLines = computeLineDiff(snapText, currentText);
    container.innerHTML = '';
    activeDiffHunks = [];
    currentDiffHunkIndex = -1;

    let currentHunk = null;
    let totalAdded = 0;
    let totalRemoved = 0;

    diffLines.forEach(d => {
      const lineDiv = document.createElement('div');
      lineDiv.className = `diff-line ${d.type}`;
      const noSpan = document.createElement('span');
      noSpan.className = 'diff-line-no';
      noSpan.textContent = d.type === 'added' ? `+${d.newLine}` : (d.type === 'removed' ? `-${d.oldLine}` : `${d.newLine}`);
      const textSpan = document.createElement('span');
      textSpan.className = 'diff-line-text';
      textSpan.textContent = (d.type === 'added' ? '+ ' : (d.type === 'removed' ? '- ' : '  ')) + d.text;
      lineDiv.appendChild(noSpan);
      lineDiv.appendChild(textSpan);
      container.appendChild(lineDiv);

      if (d.type === 'added') totalAdded++;
      if (d.type === 'removed') totalRemoved++;

      if (d.type === 'added' || d.type === 'removed') {
        if (!currentHunk) {
          currentHunk = { elements: [] };
          activeDiffHunks.push(currentHunk);
        }
        currentHunk.elements.push(lineDiv);
        const thisHunkIdx = activeDiffHunks.length - 1;
        lineDiv.style.cursor = 'pointer';
        lineDiv.title = '点击聚焦此修改处';
        lineDiv.addEventListener('click', () => {
          jumpToDiffHunk(thisHunkIdx);
        });
      } else {
        currentHunk = null;
      }
    });

    if (statsBadge) {
      if (activeDiffHunks.length === 0) {
        statsBadge.className = 'diff-stats-badge no-changes';
        statsBadge.textContent = '0 处修改';
      } else {
        statsBadge.className = 'diff-stats-badge';
        statsBadge.textContent = `${activeDiffHunks.length} 处修改 (+${totalAdded} / -${totalRemoved})`;
      }
    }

    if (activeDiffHunks.length > 0) {
      jumpToDiffHunk(0);
    } else {
      updateDiffNavUI();
    }
  } catch (err) {
    if (statsBadge) {
      statsBadge.className = 'diff-stats-badge';
      statsBadge.textContent = '计算失败';
    }
    container.innerHTML = `<div style="padding:24px;text-align:center;color:#ef4444;">差异计算异常: ${err.message}</div>`;
  }
}

function closeDiffModal() {
  const modal = document.getElementById('modal-history-diff');
  if (modal) modal.classList.add('hidden');
  activeDiffSnapshotId = null;
  activeDiffHunks = [];
  currentDiffHunkIndex = -1;
  const prevActive = document.querySelectorAll('.diff-line.diff-hunk-active');
  prevActive.forEach(el => el.classList.remove('diff-hunk-active'));
  updateDiffNavUI();
  updateDiffSnapshotNavUI();
}

function initHistoryUI() {
  // Top bar history button (Overleaf-style)
  const btnTopHistory = document.getElementById('btn-top-history');
  if (btnTopHistory) {
    btnTopHistory.addEventListener('click', () => {
      const isCollapsed = document.body.classList.contains('drawer-collapsed');
      const historyTab = document.getElementById('tab-history');
      const isHistoryActive = historyTab && historyTab.classList.contains('active');

      if (isCollapsed) {
        document.body.classList.remove('drawer-collapsed');
        if (historyTab) historyTab.click();
      } else if (isHistoryActive) {
        const filetreeTab = document.getElementById('tab-filetree');
        if (filetreeTab) filetreeTab.click();
      } else {
        if (historyTab) historyTab.click();
      }
      applySplitRatio();
    });
  }

  // Manual snapshot button in history drawer header
  const btnCreate = document.getElementById('btn-create-snapshot');
  if (btnCreate) {
    btnCreate.addEventListener('click', async () => {
      if (!currentProjectId) {
        alert('请先选择一个项目');
        return;
      }
      const comment = prompt('请输入快照备注（例如：修改完成引言与算法）：', '手动里程碑');
      if (comment === null) return;
      try {
        const res = await fetch(`/api/projects/${currentProjectId}/history/snapshot`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ comment: comment.trim() || '手动保存快照', starred: false })
        });
        const data = await res.json();
        if (data.success) {
          loadProjectHistory();
        } else {
          alert('创建快照失败: ' + (data.error || ''));
        }
      } catch (err) {
        alert('创建快照异常: ' + err.message);
      }
    });
  }

  // Diff modal close buttons
  const btnCloseDiff = document.getElementById('btn-close-diff');
  const btnCancelDiff = document.getElementById('btn-cancel-diff');
  if (btnCloseDiff) btnCloseDiff.addEventListener('click', closeDiffModal);
  if (btnCancelDiff) btnCancelDiff.addEventListener('click', closeDiffModal);

  // Snapshot version navigation buttons (Left / Right)
  const btnSnapshotPrev = document.getElementById('btn-snapshot-prev');
  const btnSnapshotNext = document.getElementById('btn-snapshot-next');
  if (btnSnapshotPrev) {
    btnSnapshotPrev.addEventListener('click', () => {
      switchDiffSnapshot(-1); // Older version
    });
  }
  if (btnSnapshotNext) {
    btnSnapshotNext.addEventListener('click', () => {
      switchDiffSnapshot(1); // Newer version
    });
  }

  // Diff hunk navigation buttons (Up / Down)
  const btnDiffPrev = document.getElementById('btn-diff-prev');
  const btnDiffNext = document.getElementById('btn-diff-next');
  if (btnDiffPrev) {
    btnDiffPrev.addEventListener('click', () => {
      jumpToDiffHunk(currentDiffHunkIndex - 1);
    });
  }
  if (btnDiffNext) {
    btnDiffNext.addEventListener('click', () => {
      jumpToDiffHunk(currentDiffHunkIndex + 1);
    });
  }

  // Keyboard navigation when diff modal is open
  window.addEventListener('keydown', (e) => {
    const diffModal = document.getElementById('modal-history-diff');
    if (!diffModal || diffModal.classList.contains('hidden')) return;

    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
      return;
    }

    if (e.key === 'ArrowLeft' || e.key === '[') {
      e.preventDefault();
      switchDiffSnapshot(-1);
    } else if (e.key === 'ArrowRight' || e.key === ']') {
      e.preventDefault();
      switchDiffSnapshot(1);
    } else if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      jumpToDiffHunk(currentDiffHunkIndex + 1);
    } else if (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'p' || e.key === 'P') {
      e.preventDefault();
      jumpToDiffHunk(currentDiffHunkIndex - 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeDiffModal();
    }
  });

  // Restore button in diff modal footer
  const btnRestoreDiff = document.getElementById('btn-restore-diff-snapshot');
  if (btnRestoreDiff) {
    btnRestoreDiff.addEventListener('click', () => {
      if (!activeDiffSnapshotId) return;
      restoreSnapshot({ id: activeDiffSnapshotId });
    });
  }
}

// --- 11. Event Bindings ---
window.addEventListener('DOMContentLoaded', () => {
  initTheme();
  initFontSize();
  initSearchAndReplace();
  initWordCount();
  initSyncTeX();
  initPdfControls();
  initExportModal();
  initFormatToolbar();
  initDiagnosticBanner();
  initProjectLanguageSwitcher();

  initEditor();
  initMathPreview(editor);
  initSplitters();
  applySplitRatio();
  initOutlineResizer();
  initMediaToolbar();
  initProjectModal();
  initStorageModal();
  initShortcutsModal();
  initExitModal();
  initZipFeatures();
  initFileTreeUI();
  initProjectContextMenu();
  initProjectTitleInlineRename();
  initFileTreeContextMenu();
  initEditorContextMenu();
  initPopoutViewer();
  initHistoryUI();
  startHeartbeat();

  // --- Responsive Drawer Snap & Window Resize Handling ---
  let autoCollapsedBySnap = false;
  let lastIsNarrow = null;
  let pdfResizeDebounceTimer = null;

  function checkResponsiveDrawerSnap(isInitial = false) {
    const availWidth = (window.screen && window.screen.availWidth) ? window.screen.availWidth : (window.innerWidth || 1920);
    const ratio = window.innerWidth / availWidth;

    // Half-screen snap is typically ratio ~ 0.50 (e.g. 960/1920 on 1080p, 1280/2560 on 2K).
    // Narrow/Snap condition: ratio <= 0.55 OR viewport width < 1020px
    const isNarrow = ratio <= 0.55 || window.innerWidth < 1020;
    // Wide condition: ratio >= 0.58 AND viewport width >= 1060px (deadband prevents chatter)
    const isWide = ratio >= 0.58 && window.innerWidth >= 1060;

    if (isInitial) {
      lastIsNarrow = isNarrow;
      if (isNarrow && !document.body.classList.contains('drawer-collapsed')) {
        document.body.classList.add('drawer-collapsed');
        autoCollapsedBySnap = true;
        applySplitRatio();
        if (editor && editor.refresh) {
          setTimeout(() => editor.refresh(), 50);
          setTimeout(() => editor.refresh(), 200);
        }
      }
      return;
    }

    if (isNarrow && !lastIsNarrow) {
      // Transitioned from Wide to Narrow (e.g. snapped to side or shrunk window)
      lastIsNarrow = true;
      if (!document.body.classList.contains('drawer-collapsed')) {
        const anchor = getBestPreChangeEditorAnchor();
        document.body.classList.add('drawer-collapsed');
        autoCollapsedBySnap = true;
        applySplitRatio();
        refreshEditorPreservingScroll(anchor, [0, 80, 200]);
        if (isFitWidth && currentPdfDoc) {
          requestPdfRender(120);
        }
      }
    } else if (isWide && lastIsNarrow) {
      // Transitioned from Narrow to Wide (e.g. un-snapped or maximized)
      lastIsNarrow = false;
      if (autoCollapsedBySnap && document.body.classList.contains('drawer-collapsed')) {
        const anchor = getBestPreChangeEditorAnchor();
        document.body.classList.remove('drawer-collapsed');
        autoCollapsedBySnap = false;
        applySplitRatio();
        refreshEditorPreservingScroll(anchor, [0, 80, 200]);
        if (isFitWidth && currentPdfDoc) {
          requestPdfRender(120);
        }
      }
    }
  }

  // Shared Drawer Toggle helper (used by topbar '☰' and left divider '<'/'>' button)
  const updateDrawerCollapseButton = () => {
    const btn = document.getElementById('btn-toggle-drawer-collapse');
    if (btn) {
      btn.title = document.body.classList.contains('drawer-collapsed')
        ? '展开左侧目录栏'
        : '折叠左侧目录栏';
    }
  };

  const toggleDrawerManual = () => {
    const anchor = getBestPreChangeEditorAnchor();
    document.body.classList.toggle('drawer-collapsed');
    updateDrawerCollapseButton();
    // When user manually clicks, clear autoCollapsedBySnap so their manual intent is preserved
    autoCollapsedBySnap = false;
    applySplitRatio();
    refreshEditorPreservingScroll(anchor, [0, 80, 200]);
    if (isFitWidth && currentPdfDoc) {
      requestPdfRender(80);
    }
  };

  // Drawer Toggle button: manual click always toggles and overrides auto-snap state
  const btnToggleDrawer = document.getElementById('btn-toggle-drawer');
  if (btnToggleDrawer) {
    btnToggleDrawer.addEventListener('click', toggleDrawerManual);
  }

  const btnToggleDrawerCollapse = document.getElementById('btn-toggle-drawer-collapse');
  if (btnToggleDrawerCollapse) {
    btnToggleDrawerCollapse.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleDrawerManual();
    });
  }
  if (drawerResizer) {
    drawerResizer.addEventListener('click', (e) => {
      if (document.body.classList.contains('drawer-collapsed') && !e.target.closest('#btn-toggle-drawer-collapse')) {
        toggleDrawerManual();
      }
    });
  }

  // Window Resize: keep proportions intact, detect snap boundary & refresh layout
  window.addEventListener('resize', () => {
    const anchor = getBestPreChangeEditorAnchor();
    if (anchor) {
      _anchorFreezeUntil = Date.now() + 260;
      _liveEditorAnchor = anchor;
      _savedEditorScrollAnchor = anchor;
    }
    applySplitRatio();
    checkResponsiveDrawerSnap(false);
    if (anchor && currentViewMode !== 'paper') {
      refreshEditorPreservingScroll(anchor, [0, 80, 200]);
    }

    if (isFitWidth && currentPdfDoc) {
      requestPdfRender(200);
    }
  });

  // Initial snap state detection
  checkResponsiveDrawerSnap(true);

  // Compile button
  document.getElementById('btn-compile').addEventListener('click', () => triggerCompile(true));
  document.getElementById('btn-initial-compile').addEventListener('click', () => triggerCompile(true));

  // Auto Compile Toggle
  toggleAutoCompile.addEventListener('change', (e) => {
    autoCompileEnabled = e.target.checked;
    setCompileStatus('idle', autoCompileEnabled ? '自动编译已开启' : '自动编译已暂停');
  });

  // View modes
  document.getElementById('btn-view-code').addEventListener('click', () => setViewMode('code'));
  document.getElementById('btn-view-split').addEventListener('click', () => setViewMode('split'));
  document.getElementById('btn-view-paper').addEventListener('click', () => setViewMode('paper'));

  // Center divider Overleaf-style PDF collapse/expand chevron button
  const btnTogglePdfCollapse = document.getElementById('btn-toggle-pdf-collapse');
  if (btnTogglePdfCollapse) {
    btnTogglePdfCollapse.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      setViewMode(currentViewMode === 'code' ? 'split' : 'code');
    });
  }
  const splitResizerEl = document.getElementById('split-resizer');
  if (splitResizerEl) {
    splitResizerEl.addEventListener('click', (e) => {
      if (currentViewMode === 'code' && !e.target.closest('#btn-toggle-pdf-collapse')) {
        setViewMode('split');
      }
    });
  }

  // Refresh PDF
  document.getElementById('btn-refresh-pdf').addEventListener('click', () => {
    if (currentProjectId) {
      const curDoc = getCurrentPdfDocName();
      showPdf(`/api/projects/${currentProjectId}/pdf?doc=${encodeURIComponent(curDoc)}&t=${Date.now()}`);
    }
  });

  // Error toggle & close handlers
  const errorToggle = document.getElementById('error-panel-toggle');
  const errorClose = document.getElementById('btn-error-close');
  const errorToggleIcon = document.getElementById('error-toggle-icon');

  if (errorToggle) {
    errorToggle.addEventListener('click', (e) => {
      if (e.target.closest('#btn-error-close')) return;
      errorPanel.classList.toggle('collapsed');
      const isCollapsed = errorPanel.classList.contains('collapsed');
      if (errorToggleIcon) {
        errorToggleIcon.textContent = isCollapsed ? '▲' : '▼';
      }
    });
  }

  if (errorClose) {
    errorClose.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideErrors();
    });
  }

  // Global shortcuts (when focus is outside CodeMirror, since CodeMirror extraKeys handles them there)
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (e.target && e.target.closest && e.target.closest('.CodeMirror')) return;

    const isCtrl = e.ctrlKey || e.metaKey;
    const isShift = e.shiftKey;
    const key = e.key ? e.key.toLowerCase() : '';
    const inFormField = !!(e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable));

    if (isCtrl && key === 'f' && !isShift) {
      e.preventDefault();
      openSearchBar(false);
    } else if (isCtrl && key === 'h' && !isShift) {
      e.preventDefault();
      openSearchBar(true);
    } else if (isCtrl && key === 'j' && !isShift) {
      e.preventDefault();
      triggerSyncTeXForward();
    } else if (!inFormField && isCtrl && key === 'b' && !isShift) {
      e.preventDefault();
      if (editor) formatBold(editor);
    } else if (!inFormField && isCtrl && key === 'i' && !isShift) {
      e.preventDefault();
      if (editor) formatItalic(editor);
    } else if (!inFormField && isCtrl && key === 'u' && !isShift) {
      e.preventDefault();
      if (editor) formatUnderline(editor);
    } else if (!inFormField && isCtrl && isShift && key === 'c') {
      e.preventDefault();
      if (editor) formatCode(editor);
    } else if (!inFormField && isCtrl && isShift && key === 'm') {
      e.preventDefault();
      if (editor) formatInlineMath(editor);
    } else if (!inFormField && isCtrl && isShift && key === 'e') {
      e.preventDefault();
      if (editor) formatEquation(editor);
    } else if (e.key === 'Escape') {
      closeSearchBar();
      hideMathTooltip();
    }
  });

  // Initialize media preview interactions (pan/zoom) and tab bar
  initMediaPreviewInteractions();

  // Load projects immediately
  loadProjects();

  // Defer drawer path update to idle so startup render is completely unblocked
  setTimeout(() => {
    refreshSystemStorageInfo(false);
  }, 500);
});
