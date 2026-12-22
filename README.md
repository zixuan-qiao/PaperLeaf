<p align="center">
  <img src="static/icon-192.png" alt="PaperLeaf Logo" width="108" height="108" />
</p>

<h1 align="center">PaperLeaf 🌿</h1>

<p align="center">
  <strong>Overleaf 的免费本地离线替代方案 · 左侧代码右侧实时编译 · 开箱即用</strong><br>
  <em>A free, offline, local alternative to Overleaf with instant preview and zero configuration.</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License" />
  <img src="https://img.shields.io/badge/platform-Windows-0078D6.svg?logo=windows" alt="Platform" />
  <img src="https://img.shields.io/badge/engine-Tectonic%20%2B%20pdfLaTeX-brightgreen.svg" alt="Engine" />
  <img src="https://img.shields.io/badge/editor-CodeMirror-orange.svg" alt="Editor" />
  <img src="https://img.shields.io/badge/viewer-PDF.js-red.svg" alt="Viewer" />
</p>

<p align="center">
  <img src="docs/images/paperleaf_features.png" alt="PaperLeaf Architecture & Features" width="940" style="border-radius: 8px; box-shadow: 0 8px 30px rgba(0,0,0,0.15);" />
</p>

---

## 🌟 为什么选择 PaperLeaf？(Why PaperLeaf?)

传统的 LaTeX 本地环境配置繁琐、动辄占用系统 **C 盘 7~8 GB** 空间；而云端 Overleaf 免费版编译时间受限、网络时有波动，高级版订阅昂贵。

**PaperLeaf** 为学术科研人员量身打造：
- 🚀 **智能双引擎架构（免配 Tectonic + 可选便携 pdfLaTeX）**：
  - **内置免配置 Tectonic (XeTeX)**：仅在首次使用宏包时自动按需下载并缓存，告别数小时的冗长安装与庞大环境。
  - **一键便携 TinyTeX (pdfLaTeX) 与自动补包自愈**：针对使用 `microtype` 或严格限制页数的顶会/期刊（如 `IEEEtran`、`acmart`、`elsarticle`、`llncs`），支持一键安装便携版 TinyTeX（可随时彻底卸载）；内置丰富的 `.sty`/`.bst` 包映射与 `tlmgr` 自愈机制（自动同步包索引、自动补装 `cm-super` 修复 `microtype` 位图字体报错、自动下载缺失 `.bst` 文献样式并联动 BibTeX 多轮交叉引用彻底消除 `[?]`），实现 **Overleaf 页数 1:1 精准对齐**。
  - **排版与字体智能诊断**：自动识别字体降级（如 Times 降级宽体、STIX/Charis 缺失等）与引擎需求，给出弹窗级一键修复建议。

<p align="center">
  <img src="docs/images/paperleaf_engine.png" alt="Dual-Engine Management" width="760" style="border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,0.12);" />
</p>
- 🛡️ **0 污染 C 盘空间**：程序代码、编译核心、可选引擎、宏包缓存与项目文件**全部锁定在便携目录下**，坚决不占系统盘与注册表空间。
- ⚡ **左侧代码，右侧毫秒级编译**：输入停止即触发自动防抖编译，也可通过 `Ctrl + S` 瞬间触发，支持多文档独立编译与精准锚点定位。
- 🎯 **1:1 对齐 Overleaf 双向跳转（SyncTeX）与内链漫游**：
  - **正向跳转**：双击左侧源码（或点击中缝 `➔` 箭头 / `Ctrl + J`），右侧 PDF 平滑滚动并将目标行居中，呈现呼吸微光脉冲高亮圈。
  - **逆向跳转（含插图包围盒精准定位）**：双击右侧 PDF 段落、公式或大幅 `\includegraphics` 插图，左侧代码精准定位至所在文件与行号，并闪烁高亮。
  - **PDF 内链与图表点击跳转**：完整支持目录、参考文献、`\ref` 超链接及纯文本 `Fig. X` 点击跳转，跳转后右上角自动浮现 **`↩ 返回原位置`** 快捷按钮（独立双屏视窗同步支持）。
- 📚 **智能文献引用、自定义宏与代码补全 (Smart Autocomplete)**：
  - 📖 **`\cite{...}` 文献自动填充**：实时感知项目内所有的 `.bib` 文献库，输入 `\cite{` 瞬间弹出文献 Key 候选列表，清晰预览论文标题与第一作者，回车直接补齐；
  - 🏷️ **`\ref{...}` / `\eqref{...}` 智能匹配**：自动解析工程内所有 `\label{fig:...}`、`\label{tab:...}` 和 `\label{eq:...}`，敲入 `\ref{` 快速模糊匹配目标图表公式，无需手动翻找；
  - 🧩 **全工程自定义宏与插图路径补全**：自动扫描 `.tex`/`.sty`/`.cls` 中的 `\newcommand`、`\NewDocumentCommand`、`\DeclareMathOperator` 等自定义命令并实时提示；输入 `\includegraphics{` 自动联想工程内插图路径；
  - ⚡ **学术级代码片段（Snippets）与可视化公式面板**：内置 `equation`、`figure`、`table`、`itemize` 等高频环境；**「∑ 数学公式」可视化下拉弹窗**支持一键插入常见数学符号、希腊字母、`\mathit` / `\textit` 等字体样式与公式骨架，并配备快捷撤销/重做工具栏按钮；
  - 🔒 **成对符号智能自闭合**：输入 `{`、`[`、`(`、`$` 自动成对补齐，配合 Backspace 智能联退，大幅提升学术输入效率；
  - 📂 **LaTeX 代码结构折叠 (Code Folding)**：行号旁原生支持 `\begin{...}` 环境块、章节与括号代码折叠展开，长篇大作排版一目了然。
- 📐 **数学公式光标实时预览（KaTeX）**：当光标移至 `$ ... $` 或 `equation` 环境内，上方自动浮现印刷级矢量公式卡片与语法提示，右上角支持一键临时关闭（`×`）以免遮挡源码，切换公式时自动恢复。
- 🏛️ **预置 6 大主流学术模板库 (Templates Gallery)**：
  - ⚡ **IEEE 会议论文 (IEEEtran)**：计算机/电气顶会标配双栏规范，内置公式、图表、关键词与作者栏；
  - 🏛️ **ACM 学术会议 (acmart)**：ACM SIGCONF 官方双栏标准会议规范（适合 SIGMOD, KDD, CHI 等）；
  - 🇨🇳 **中文学术论文 (CTeX)**：基于 `ctexart` 与 Fandol 开源字体的标准中文排版；
  - 🇬🇧 **英文常规论文 (Article)**：标准国际期刊常规单栏论文；
  - 📊 **学术汇报幻灯片 (Beamer 16:9)**：现代宽屏学术答辩与组会演讲 PPT；
  - 🎓 **毕业设计学位论文 (Thesis)**：标准本硕博毕业设计大纲（封面、中英文摘要、目录、各章节与致谢）。

<p align="center">
  <img src="docs/images/paperleaf_templates.png" alt="Academic Templates Gallery" width="760" style="border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,0.1);" />
</p>

- 👁️ **PDF 护眼多色滤镜系统 (Eye-Care Multi-Tone Filter)**：
  - ☀️ **默认原色 (Normal)**：真实打印效果；
  - 🌙 **极夜深色 (Dark Invert)**：白底黑字秒变深灰底浅色字，深夜赶 DDL 护眼神器；
  - 🍵 **护眼豆沙绿 (Eye-care Green)**：舒缓淡绿滤蓝光，减轻长时间校对视疲劳；
  - 📜 **羊皮纸暖黄 (Sepia Warm)**：纸质书温润暖色调。
- 🕰️ **项目版本时光机 (Snapshot & Restore)**：支持手动/自动创建版本快照、星标收藏重要里程碑、快照内容对比与一键版本回滚。
- 🖍️ **学术大修标注与版本自动对比 (Major Revision Diff)**：
  - **双版本 / 历史快照一键自动对比**：灵活选取原版与修改版（支持跨当前文件与任意历史快照），智能保护公式、表格与算法块结构，自动剥离旧标注外壳仅比对实质改动；
  - **自定义高亮与删除线样式**：支持多种新增高亮颜色与 `\sout` / `\xout` / `\uwave` 删除线样式，仅生成 100% 兼容 Overleaf 的标准 `xcolor` / `ulem` 源码，并可导出独立 `*_marked.tex` 或直接编译预览标注 PDF；
  - **一键开关宏 & `changes` 指引**：支持一键向导言区注入 `\rev{...}` 开关宏，导出标注版与 Clean 干净版秒级切换。

<p align="center">
  <img src="docs/images/paperleaf_revision.png" alt="Major Revision Diff Showcase" width="760" style="border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,0.12);" />
</p>
- 🖥️ **独立双屏分离渲染器 (Dual-Screen Detached Viewer)**：一键弹出独立 PDF 视窗，支持在第二显示器上全屏实时联动预览（含内链跳转与护眼滤镜）。
- 🔤 **离线中文字体套件 (Fandol Fonts)**：内置开源 Fandol 字族与 CTeX 字体映射定义，开箱即用免安装系统字体。
- 📁 **现代学术 IDE 工作流**：
  - **多标签页（Multi-Tabs）**：支持打开多个 `.tex`、`.bib`、`.cls` 及插图文件，支持滚轮横向切换与快捷关闭。
  - **多级文件树拖拽整理与路径快捷操作**：支持直接拖拽移动文件/文件夹、自定义重命名/覆盖冲突处理弹窗、自动同步主文档路径；右键菜单支持一键 **复制相对路径 / 复制绝对路径**，且删除正在编辑文件时精准清理定时器杜绝竞态回写。
  - **章节大纲树全部展开/收起与边栏折叠**：大纲支持一键展开/收起并记住折叠状态；左侧目录与右侧 PDF 分栏条均配有 Overleaf 风格快捷折叠耳标（一键进入纯代码/沉浸视图）。
  - **智能半屏贴边自适应（Responsive Snap）**：窗口半屏贴边时项目抽屉自动折叠，空间完全留给双栏写作；拉大时自动恢复。
  - **矢量插图平移漫游与无级缩放**：图片和矢量 PDF 均支持小手抓取拖拽（`cursor: grab`）与 `Ctrl + 滚轮` 平滑锚点缩放。
  - **项目列表快捷管理与深浅色模式**：支持项目右键菜单直接导出 ZIP 或删除清理，以及深色/浅色模式无缝切换。

---

## 🖥️ 快速开始 (Quick Start)

### 运行环境要求
- **操作系统**：Windows 10 / Windows 11
- **Python 环境**：Python 3.8+（建议 Anaconda 或官方 Python）
- **Web 视图**：系统自带的 Microsoft Edge

### 一键安装与使用 (Zero-Config Setup)
1. **克隆或下载本仓库**到本地任意目录（例如 `D:\PaperLeaf` 或 `E:\PaperLeaf`）：
   ```bash
   git clone https://github.com/zixuan-qiao/PaperLeaf.git
   ```
2. **首次一键初始化**：
   - 双击运行根目录下的 **`install.bat`**（或 `setup.bat`）；
   - 脚本将全自动识别 Python 环境、安装必要依赖、准备离线 Tectonic 编译核心，并**自动在桌面生成专属 PaperLeaf 绿色快捷方式**！
3. **日常使用**：
   - 随时双击桌面的 **【PaperLeaf】** 快捷方式即可直接秒开；
   - 也可以双击目录内的 **`run.bat`** 或 **`launch.vbs`** 启动。

---

## 🛠️ 技术架构 (Architecture)

- **Backend**：Python / Flask（轻量本地调度服务，集成双引擎调度 `engine_manager`、大修对比 `revision_diff`、版本快照与 SyncTeX 坐标解析）
- **Engine**：[Tectonic](https://tectonic-typesetting.github.io/)（单文件现代 XeTeX 编译引擎） + 可选便携版 [TinyTeX](https://yihui.org/tinytex/) (`pdfLaTeX` / `tlmgr`)
- **Editor**：[CodeMirror](https://codemirror.net/)（内嵌 LaTeX 语法高亮、自动括号补全、快捷键绑定）
- **PDF Viewer**：[PDF.js](https://mozilla.github.io/pdf.js/)（HTML5 Canvas + TextLayer 高精度多页渲染与文本划选）
- **Formula Preview**：[KaTeX](https://katex.org/)（毫秒级离线数学公式解析引擎）

---

## 📜 开源协议 (License)

本项目采用 [MIT 许可证](LICENSE) 开源。您可以免费用于学术科研与个人创作。

---

## ⚠️ 免责声明 (Disclaimer)

*PaperLeaf 是一个独立的开源项目，灵感来源于学术界优秀的在线协作工具 Overleaf。本项目与 Overleaf Ltd. 或 Digital Science 之间无任何商业隶属、官方合作或背书关系。*