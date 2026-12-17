import os
import re
import sys
import glob
import json
import stat
import time
import shutil
import threading
import subprocess
import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
ENGINES_DIR = os.path.join(DATA_DIR, "engines")
TINYTEX_DIR = os.path.join(ENGINES_DIR, "TinyTeX")
SETTINGS_FILE = os.path.join(DATA_DIR, "settings.json")
BIN_DIR = os.path.join(BASE_DIR, "bin")
TECTONIC_EXE = os.path.join(BIN_DIR, "tectonic.exe")

CREATION_FLAGS = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0

_INSTALL_LOCK = threading.Lock()
_INSTALL_STATE = {
    "status": "idle",   # idle | fetching_url | downloading | extracting | verifying | done | error
    "percent": 0,
    "downloaded_mb": 0.0,
    "total_mb": 0.0,
    "message": "",
    "error": None,
    "auto_switch": False,
    "updated_at": 0.0,
}

_VERSION_CACHE = {}

COMMON_LATEX_FILE_TO_PKG = {
    "stix.sty": "stix",
    "microtype.sty": "microtype",
    "natbib.sty": "natbib",
    "algorithm.sty": "algorithms",
    "algorithmic.sty": "algorithms",
    "algpseudocode.sty": "algorithmicx",
    "algorithm2e.sty": "algorithm2e",
    "booktabs.sty": "booktabs",
    "multirow.sty": "multirow",
    "makecell.sty": "makecell",
    "balance.sty": "balance",
    "hyperref.sty": "hyperref",
    "url.sty": "url",
    "xcolor.sty": "xcolor",
    "graphicx.sty": "graphics",
    "amsmath.sty": "amsmath",
    "amssymb.sty": "amsfonts",
    "amsfonts.sty": "amsfonts",
    "bm.sty": "tools",
    "wrapfig.sty": "wrapfig",
    "moreverb.sty": "moreverb",
    "rerunfilecheck.sty": "rerunfilecheck",
    "csquotes.sty": "csquotes",
    "biblatex.sty": "biblatex",
    "siunitx.sty": "siunitx",
    "subcaption.sty": "caption",
    "caption.sty": "caption",
    "enumitem.sty": "enumitem",
    "geometry.sty": "geometry",
    "fancyhdr.sty": "fancyhdr",
    "titlesec.sty": "titlesec",
    "tcolorbox.sty": "tcolorbox",
    "tikz.sty": "pgf",
    "pgfplots.sty": "pgfplots",
    "IEEEtran.cls": "ieeetran",
    "acmart.cls": "acmart",
    "elsarticle.cls": "elsarticle",
    "llncs.cls": "llncs",
}


def _is_safe_subpath(parent, child):
    try:
        parent_abs = os.path.abspath(parent)
        child_abs = os.path.abspath(child)
        return os.path.commonpath([parent_abs, child_abs]) == parent_abs
    except Exception:
        return False


def load_global_settings():
    os.makedirs(DATA_DIR, exist_ok=True)
    defaults = {"engine": "tectonic"}
    if os.path.exists(SETTINGS_FILE):
        try:
            with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                defaults.update(data)
        except Exception:
            pass
    return defaults


def save_global_settings(updates):
    os.makedirs(DATA_DIR, exist_ok=True)
    current = load_global_settings()
    current.update(updates)
    with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
        json.dump(current, f, ensure_ascii=False, indent=2)
    return current


def find_portable_pdflatex():
    for sub in ("windows", "win32", "x86_64-linux", "universal-darwin"):
        exe_name = "pdflatex.exe" if sys.platform == "win32" else "pdflatex"
        cand = os.path.join(TINYTEX_DIR, "bin", sub, exe_name)
        if os.path.exists(cand):
            return cand
    return None


def find_system_pdflatex():
    which_path = shutil.which("pdflatex")
    if which_path and os.path.exists(which_path):
        if not _is_safe_subpath(TINYTEX_DIR, which_path):
            return which_path

    if sys.platform == "win32":
        patterns = [
            r"C:\texlive\*\bin\windows\pdflatex.exe",
            r"D:\texlive\*\bin\windows\pdflatex.exe",
            r"E:\texlive\*\bin\windows\pdflatex.exe",
            os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Programs\MiKTeX\miktex\bin\x64\pdflatex.exe"),
            r"C:\Program Files\MiKTeX\miktex\bin\x64\pdflatex.exe",
            r"C:\Program Files\MiKTeX 2.9\miktex\bin\x64\pdflatex.exe",
        ]
        for pat in patterns:
            if not pat:
                continue
            matches = sorted(glob.glob(pat), reverse=True)
            for m in matches:
                if os.path.exists(m) and not _is_safe_subpath(TINYTEX_DIR, m):
                    return m
    return None


def _get_exe_version(exe_path):
    if not exe_path or not os.path.exists(exe_path):
        return None
    if exe_path in _VERSION_CACHE:
        return _VERSION_CACHE[exe_path]
    try:
        res = subprocess.run(
            [exe_path, "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            creationflags=CREATION_FLAGS,
        )
        first_line = (res.stdout or res.stderr or "").strip().splitlines()[0].strip()
        if first_line:
            _VERSION_CACHE[exe_path] = first_line
            return first_line
    except Exception:
        pass
    return None


def get_dir_size_mb(target_dir):
    if not target_dir or not os.path.exists(target_dir):
        return 0.0
    total = 0
    for root, _, files in os.walk(target_dir):
        for fn in files:
            try:
                total += os.path.getsize(os.path.join(root, fn))
            except OSError:
                pass
    return round(total / 1024 / 1024, 2)


def get_pdflatex_info(include_size=False):
    portable_exe = find_portable_pdflatex()
    if portable_exe:
        bin_dir = os.path.dirname(portable_exe)
        bibtex_exe = os.path.join(bin_dir, "bibtex.exe" if sys.platform == "win32" else "bibtex")
        tlmgr_bat = os.path.join(bin_dir, "tlmgr.bat" if sys.platform == "win32" else "tlmgr")
        return {
            "installed": True,
            "source": "portable",
            "source_label": "TinyTeX 便携版 (PaperLeaf 托管)",
            "pdflatex_path": portable_exe,
            "bibtex_path": bibtex_exe if os.path.exists(bibtex_exe) else None,
            "tlmgr_path": tlmgr_bat if os.path.exists(tlmgr_bat) else None,
            "install_dir": TINYTEX_DIR,
            "version": _get_exe_version(portable_exe) or "pdfTeX (TinyTeX)",
            "disk_size_mb": get_dir_size_mb(TINYTEX_DIR) if include_size else None,
            "can_uninstall": True,
        }

    sys_exe = find_system_pdflatex()
    if sys_exe:
        bin_dir = os.path.dirname(sys_exe)
        bibtex_exe = os.path.join(bin_dir, "bibtex.exe" if sys.platform == "win32" else "bibtex")
        tlmgr_bat = os.path.join(bin_dir, "tlmgr.bat" if sys.platform == "win32" else "tlmgr")
        return {
            "installed": True,
            "source": "system",
            "source_label": "本机系统外部 TeX 环境",
            "pdflatex_path": sys_exe,
            "bibtex_path": bibtex_exe if os.path.exists(bibtex_exe) else shutil.which("bibtex"),
            "tlmgr_path": tlmgr_bat if os.path.exists(tlmgr_bat) else shutil.which("tlmgr"),
            "install_dir": os.path.dirname(os.path.dirname(bin_dir)),
            "version": _get_exe_version(sys_exe) or "pdfTeX (System)",
            "disk_size_mb": None,
            "can_uninstall": False,
        }

    return {
        "installed": False,
        "source": None,
        "source_label": "未安装",
        "pdflatex_path": None,
        "bibtex_path": None,
        "tlmgr_path": None,
        "install_dir": TINYTEX_DIR,
        "version": None,
        "disk_size_mb": 0.0 if include_size else None,
        "can_uninstall": False,
    }


def get_tectonic_info():
    ver = _get_exe_version(TECTONIC_EXE) or "Tectonic 0.15.0 (XeTeX)"
    return {
        "installed": os.path.exists(TECTONIC_EXE),
        "path": TECTONIC_EXE,
        "version": ver,
        "label": "Tectonic (内置免配置 · XeTeX)",
    }


def get_effective_engine(project_dir=None):
    chosen = load_global_settings().get("engine", "tectonic")
    if project_dir:
        meta_file = os.path.join(project_dir, "meta.json")
        if os.path.exists(meta_file):
            try:
                with open(meta_file, "r", encoding="utf-8") as f:
                    meta = json.load(f)
                proj_eng = meta.get("engine")
                if proj_eng in ("tectonic", "pdflatex"):
                    chosen = proj_eng
            except Exception:
                pass
    if chosen == "pdflatex":
        if not get_pdflatex_info(include_size=False)["installed"]:
            return "tectonic"
    if chosen not in ("tectonic", "pdflatex"):
        return "tectonic"
    return chosen


def set_active_engine(engine, project_dir=None):
    if engine not in ("tectonic", "pdflatex"):
        return False, "不支持的编译引擎类型"
    if engine == "pdflatex":
        info = get_pdflatex_info(include_size=False)
        if not info["installed"]:
            return False, "pdfLaTeX 引擎尚未安装，请先点击下载安装"
    save_global_settings({"engine": engine})
    if project_dir:
        meta_file = os.path.join(project_dir, "meta.json")
        if os.path.exists(meta_file):
            try:
                with open(meta_file, "r", encoding="utf-8") as f:
                    meta = json.load(f)
                meta["engine"] = engine
                with open(meta_file, "w", encoding="utf-8") as f:
                    json.dump(meta, f, ensure_ascii=False, indent=2)
            except Exception:
                pass
    return True, "ok"


def get_engine_overview(project_dir=None, include_size=False):
    pdflatex_info = get_pdflatex_info(include_size=include_size)
    tectonic_info = get_tectonic_info()
    active_engine = get_effective_engine(project_dir)
    install_state = get_install_state()
    return {
        "active_engine": active_engine,
        "active_engine_label": (
            f"pdfLaTeX ({pdflatex_info['source_label']})"
            if active_engine == "pdflatex"
            else "Tectonic (内置 XeTeX 引擎)"
        ),
        "default_engine": load_global_settings().get("engine", "tectonic"),
        "tectonic": tectonic_info,
        "pdflatex": pdflatex_info,
        "install_state": install_state,
    }


def _update_install_state(**kwargs):
    with _INSTALL_LOCK:
        _INSTALL_STATE.update(kwargs)
        _INSTALL_STATE["updated_at"] = time.time()


def get_install_state():
    with _INSTALL_LOCK:
        return dict(_INSTALL_STATE)


def _resolve_tinytex_download_urls():
    urls = []
    try:
        req = urllib.request.Request(
            "https://api.github.com/repos/rstudio/tinytex-releases/releases/latest",
            headers={"User-Agent": "PaperLeaf"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        for asset in data.get("assets", []):
            name = asset.get("name", "")
            if name.startswith("TinyTeX-1-windows") and name.endswith(".exe"):
                urls.append((asset["browser_download_url"], asset.get("size", 0)))
                break
    except Exception:
        pass

    daily_url = "https://github.com/rstudio/tinytex-releases/releases/download/daily/TinyTeX-1-windows.exe"
    if not any(u == daily_url for u, _ in urls):
        urls.append((daily_url, 73 * 1024 * 1024))

    # Add GitHub acceleration mirror fallbacks in case direct GitHub is slow/unreachable
    expanded = []
    for u, sz in urls:
        expanded.append((u, sz))
    for u, sz in urls:
        expanded.append((f"https://ghfast.top/{u}", sz))
    return expanded


def _install_worker(project_dir=None, auto_switch=True):
    os.makedirs(ENGINES_DIR, exist_ok=True)
    tmp_installer = os.path.join(ENGINES_DIR, "_tinytex_installer.exe")
    try:
        _update_install_state(
            status="fetching_url",
            percent=3,
            downloaded_mb=0.0,
            total_mb=0.0,
            message="正在获取 TinyTeX (pdfLaTeX) 最新便携版下载地址...",
            error=None,
        )
        candidates = _resolve_tinytex_download_urls()
        downloaded_ok = False
        last_err = None

        for url, est_size in candidates:
            try:
                _update_install_state(
                    status="downloading",
                    percent=5,
                    message="正在连接下载节点获取 TinyTeX-1 (~70 MB)...",
                )
                req = urllib.request.Request(url, headers={"User-Agent": "PaperLeaf"})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    total_bytes = int(resp.headers.get("Content-Length") or est_size or 0)
                    total_mb = round(total_bytes / 1024 / 1024, 1) if total_bytes else 70.0
                    read_bytes = 0
                    with open(tmp_installer, "wb") as out_f:
                        while True:
                            chunk = resp.read(65536)
                            if not chunk:
                                break
                            out_f.write(chunk)
                            read_bytes += len(chunk)
                            dl_mb = round(read_bytes / 1024 / 1024, 1)
                            pct = 5 + int((read_bytes / total_bytes) * 70) if total_bytes > 0 else 40
                            pct = max(5, min(75, pct))
                            _update_install_state(
                                status="downloading",
                                percent=pct,
                                downloaded_mb=dl_mb,
                                total_mb=total_mb,
                                message=f"正在下载 TinyTeX 便携版 ({dl_mb} / {total_mb} MB)...",
                            )
                if os.path.exists(tmp_installer) and os.path.getsize(tmp_installer) > 10 * 1024 * 1024:
                    downloaded_ok = True
                    break
            except Exception as dl_err:
                last_err = str(dl_err)
                if os.path.exists(tmp_installer):
                    try:
                        os.remove(tmp_installer)
                    except OSError:
                        pass

        if not downloaded_ok:
            raise RuntimeError(f"下载 TinyTeX 失败，请检查网络连接 ({last_err or '无法连接 GitHub'})")

        _update_install_state(
            status="extracting",
            percent=80,
            message="下载完成，正在静默解压至本地便携目录 (data/engines/TinyTeX)...",
        )

        if os.path.exists(TINYTEX_DIR):
            _force_rmtree(TINYTEX_DIR)

        extract_res = subprocess.run(
            [tmp_installer, "-y"],
            cwd=ENGINES_DIR,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            creationflags=CREATION_FLAGS,
        )
        if extract_res.returncode != 0:
            raise RuntimeError(f"解压安装包失败 (exit={extract_res.returncode}): {extract_res.stderr or extract_res.stdout}")

        dot_dir = os.path.join(ENGINES_DIR, ".TinyTeX")
        if not os.path.exists(TINYTEX_DIR) and os.path.exists(dot_dir):
            shutil.move(dot_dir, TINYTEX_DIR)

        _update_install_state(
            status="verifying",
            percent=92,
            message="正在校验 pdflatex / bibtex / tlmgr 可用性...",
        )

        pdflatex_exe = find_portable_pdflatex()
        if not pdflatex_exe:
            raise RuntimeError("解压已完成，但未找到 pdflatex.exe，请重试安装")

        _VERSION_CACHE.pop(pdflatex_exe, None)
        ver = _get_exe_version(pdflatex_exe)

        if os.path.exists(tmp_installer):
            try:
                os.remove(tmp_installer)
            except OSError:
                pass

        if auto_switch:
            set_active_engine("pdflatex", project_dir=project_dir)

        _update_install_state(
            status="done",
            percent=100,
            message=f"pdfLaTeX 安装完成！({ver or 'TinyTeX 便携版'})",
            error=None,
        )
    except Exception as e:
        if os.path.exists(tmp_installer):
            try:
                os.remove(tmp_installer)
            except OSError:
                pass
        _update_install_state(
            status="error",
            percent=0,
            message=f"安装失败: {e}",
            error=str(e),
        )


def start_install_pdflatex(project_dir=None, auto_switch=True):
    with _INSTALL_LOCK:
        cur = _INSTALL_STATE.get("status")
        if cur in ("fetching_url", "downloading", "extracting", "verifying"):
            return False, "pdfLaTeX 正在下载或安装中，请稍候"
        _INSTALL_STATE.update({
            "status": "fetching_url",
            "percent": 1,
            "downloaded_mb": 0.0,
            "total_mb": 0.0,
            "message": "正在准备安装 pdfLaTeX (TinyTeX)...",
            "error": None,
            "auto_switch": bool(auto_switch),
            "updated_at": time.time(),
        })
    t = threading.Thread(target=_install_worker, args=(project_dir, auto_switch), daemon=True)
    t.start()
    return True, "started"


def _handle_remove_readonly(func, path, exc):
    try:
        os.chmod(path, stat.S_IWRITE)
        func(path)
    except Exception:
        pass


def _force_rmtree(path):
    if os.path.exists(path):
        shutil.rmtree(path, onerror=_handle_remove_readonly)


def uninstall_pdflatex(projects_dir=None):
    with _INSTALL_LOCK:
        cur = _INSTALL_STATE.get("status")
        if cur in ("fetching_url", "downloading", "extracting", "verifying"):
            return False, "正在安装中，请等待当前任务完成后再卸载", 0.0

    if not os.path.exists(TINYTEX_DIR):
        return False, "当前未安装 PaperLeaf 便携版 pdfLaTeX", 0.0

    if not _is_safe_subpath(ENGINES_DIR, TINYTEX_DIR):
        return False, "引擎目录路径校验失败，已取消卸载", 0.0

    freed_mb = get_dir_size_mb(TINYTEX_DIR)
    portable_exe = find_portable_pdflatex()
    if portable_exe:
        _VERSION_CACHE.pop(portable_exe, None)

    _force_rmtree(TINYTEX_DIR)
    tmp_installer = os.path.join(ENGINES_DIR, "_tinytex_installer.exe")
    if os.path.exists(tmp_installer):
        try:
            os.remove(tmp_installer)
        except OSError:
            pass

    if os.path.exists(TINYTEX_DIR):
        return False, "部分文件正在被占用，无法完全删除，请稍后重试", 0.0

    save_global_settings({"engine": "tectonic"})
    if projects_dir and os.path.exists(projects_dir):
        for pid in os.listdir(projects_dir):
            meta_file = os.path.join(projects_dir, pid, "meta.json")
            if os.path.exists(meta_file):
                try:
                    with open(meta_file, "r", encoding="utf-8") as f:
                        meta = json.load(f)
                    if meta.get("engine") == "pdflatex":
                        meta["engine"] = "tectonic"
                        with open(meta_file, "w", encoding="utf-8") as f:
                            json.dump(meta, f, ensure_ascii=False, indent=2)
                except Exception:
                    pass

    _update_install_state(
        status="idle",
        percent=0,
        downloaded_mb=0.0,
        total_mb=0.0,
        message="",
        error=None,
    )
    return True, f"已彻底卸载 TinyTeX (pdfLaTeX)，释放 {freed_mb} MB 空间，已切换回内置 Tectonic", freed_mb


def parse_pdflatex_errors(log_text):
    errors = []
    if not log_text:
        return errors
    seen = set()
    lines = log_text.splitlines()
    for i, line in enumerate(lines):
        m_fle = re.match(r"^(?:[A-Za-z]:)?[^:\r\n]+\.(?:tex|cls|sty|bbl):(\d+):\s*(.+)$", line.strip())
        if m_fle:
            lno = int(m_fle.group(1))
            msg = m_fle.group(2).strip()
            key = (lno, msg)
            if key not in seen:
                seen.add(key)
                errors.append({"line": lno, "message": msg})
            continue
        if line.startswith("! "):
            msg = line[2:].strip()
            lno = 1
            for j in range(i + 1, min(i + 6, len(lines))):
                ml = re.match(r"^l\.(\d+)", lines[j].strip())
                if ml:
                    lno = int(ml.group(1))
                    break
            key = (lno, msg)
            if key not in seen:
                seen.add(key)
                errors.append({"line": lno, "message": msg})
    if not errors and ("Fatal error occurred" in log_text or "Emergency stop" in log_text):
        errors.append({"line": 1, "message": "pdfLaTeX 编译遇到致命错误，请展开底部编译日志查看详细输出。"})
    return errors


def _extract_missing_tlmgr_target(log_text):
    m = re.search(r"! LaTeX Error: File `([^']+)' not found\.", log_text)
    if m:
        return m.group(1).strip()
    m_font = re.search(r"! Font [^=]+=([a-zA-Z0-9_-]+) at [^\r\n]+ not loadable: Metric \(TFM\) file not found", log_text)
    if m_font:
        return f"{m_font.group(1).strip()}.tfm"
    # Catch silent \file_if_exist fallback in Elsevier cas-dc / cas-sc templates
    if "Stix and Charis fonts are not available" in log_text:
        return "stix.sty"
    return None


def _auto_install_missing_package(tlmgr_path, missing_file, env):
    if not tlmgr_path or not os.path.exists(tlmgr_path):
        return False, None
    pkg_name = COMMON_LATEX_FILE_TO_PKG.get(missing_file) or COMMON_LATEX_FILE_TO_PKG.get(os.path.basename(missing_file))
    if not pkg_name:
        try:
            search_res = subprocess.run(
                [tlmgr_path, "search", "--global", "--file", f"/{os.path.basename(missing_file)}"],
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=35,
                creationflags=CREATION_FLAGS,
            )
            for line in (search_res.stdout or "").splitlines():
                m_pkg = re.match(r"^([a-zA-Z0-9_-]+):\s*$", line.strip())
                if m_pkg:
                    pkg_name = m_pkg.group(1)
                    break
        except Exception:
            pass
    if not pkg_name:
        stem = os.path.splitext(os.path.basename(missing_file))[0].lower()
        if stem:
            pkg_name = stem
    if not pkg_name:
        return False, None
    try:
        inst_res = subprocess.run(
            [tlmgr_path, "install", pkg_name],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=90,
            creationflags=CREATION_FLAGS,
        )
        return inst_res.returncode == 0, pkg_name
    except Exception:
        return False, pkg_name


def compile_with_pdflatex(p_dir, tex_path, build_dir, timeout=120):
    info = get_pdflatex_info(include_size=False)
    pdflatex_exe = info.get("pdflatex_path")
    if not pdflatex_exe or not os.path.exists(pdflatex_exe):
        return 1, "", "未找到可用的 pdfLaTeX 可执行文件，请在设置中安装 TinyTeX 或切换回 Tectonic。"

    bin_dir = os.path.dirname(pdflatex_exe)
    env = os.environ.copy()
    env["PATH"] = bin_dir + os.pathsep + env.get("PATH", "")
    env["BIBINPUTS"] = p_dir + os.pathsep + env.get("BIBINPUTS", "")
    env["BSTINPUTS"] = p_dir + os.pathsep + env.get("BSTINPUTS", "")
    env["TEXINPUTS"] = p_dir + os.pathsep + env.get("TEXINPUTS", "")

    rel_tex = os.path.relpath(tex_path, p_dir).replace("\\", "/")
    doc_stem = os.path.splitext(os.path.basename(tex_path))[0]
    tlmgr_path = info.get("tlmgr_path")
    bibtex_exe = info.get("bibtex_path")

    logs = []
    attempted_pkgs = set()

    def run_pdflatex_pass():
        cmd = [
            pdflatex_exe,
            "-interaction=nonstopmode",
            "-file-line-error",
            "-synctex=1",
            f"-output-directory={build_dir}",
            rel_tex,
        ]
        res = subprocess.run(
            cmd,
            env=env,
            cwd=p_dir,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=CREATION_FLAGS,
        )
        combined = (res.stdout or "") + "\n" + (res.stderr or "")
        return res.returncode, combined

    rc = 1
    out = ""
    for _ in range(8):
        rc, out = run_pdflatex_pass()
        logs.append(out)
        missing_file = _extract_missing_tlmgr_target(out)
        if missing_file and missing_file not in attempted_pkgs and tlmgr_path and info.get("source") == "portable":
            attempted_pkgs.add(missing_file)
            ok, pkg_name = _auto_install_missing_package(tlmgr_path, missing_file, env)
            if ok:
                logs.append(f"[PaperLeaf/tlmgr] Auto-installed missing package '{pkg_name}' for '{missing_file}'\n")
                continue
        break

    aux_path = os.path.join(build_dir, f"{doc_stem}.aux")
    need_second_pass = False
    if os.path.exists(aux_path) and bibtex_exe and os.path.exists(bibtex_exe):
        try:
            with open(aux_path, "r", encoding="utf-8", errors="ignore") as af:
                aux_txt = af.read()
            if ("\\bibdata" in aux_txt or "\\citation" in aux_txt) and "\\bibstyle" in aux_txt:
                bib_res = subprocess.run(
                    [bibtex_exe, doc_stem],
                    env=env,
                    cwd=build_dir,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=60,
                    creationflags=CREATION_FLAGS,
                )
                logs.append("\n--- BibTeX Pass ---\n" + (bib_res.stdout or "") + (bib_res.stderr or ""))
                need_second_pass = True
        except Exception as be:
            logs.append(f"\n[BibTeX Warning] {be}\n")

    if need_second_pass or any(k in out for k in ("Rerun to get", "may have changed", "Package rerunfilecheck Warning")):
        rc, out = run_pdflatex_pass()
        logs.append("\n--- pdfLaTeX Pass 2 ---\n" + out)
        if any(k in out for k in ("Rerun to get", "may have changed", "Package rerunfilecheck Warning")):
            rc, out = run_pdflatex_pass()
            logs.append("\n--- pdfLaTeX Pass 3 ---\n" + out)

    pdf_path = os.path.join(build_dir, f"{doc_stem}.pdf")
    full_log = "\n".join(logs)
    if rc != 0 and os.path.exists(pdf_path) and not parse_pdflatex_errors(out):
        rc = 0
    return rc, out, full_log


def detect_pdflatex_need(p_dir, tex_path, tex_content=None, log_text="", current_engine="tectonic"):
    """Detect whether the current TeX document or project template benefits from or requires pdfLaTeX."""
    if current_engine == "pdflatex":
        return None

    if tex_content is None and tex_path and os.path.exists(tex_path):
        try:
            with open(tex_path, "r", encoding="utf-8", errors="ignore") as f:
                tex_content = f.read()
        except Exception:
            tex_content = ""
    tex_content = tex_content or ""

    active_lines = []
    magic_lines = []
    for line in tex_content.splitlines():
        s = line.strip()
        if s.startswith("%"):
            if "program" in s.lower() or "ts-program" in s.lower():
                magic_lines.append(s)
        else:
            active_lines.append(s)
    active_text = "\n".join(active_lines)
    magic_text = "\n".join(magic_lines)

    if re.search(r"\\(usepackage|RequirePackage)(\[[^\]]*\])?\{(fontspec|xeCJK|ctex)\}|\\documentclass(\[[^\]]*\])?\{ctex(art|rep|book)\}", active_text):
        return None

    reasons = []
    strong = False

    if re.search(r"!\s*TeX\s+(?:TS-)?program\s*=\s*pdflatex", magic_text, re.IGNORECASE):
        reasons.append("源码首行声明了 `% !TeX program = pdflatex`")
        strong = True

    if re.search(r"\\pdfoutput\s*=\s*1", active_text):
        reasons.append("代码包含 `\\pdfoutput=1`（pdfTeX 专属输出控制指令）")
        strong = True

    if re.search(r"\\(usepackage|documentclass)\[[^\]]*\bpdftex\b[^\]]*\]", active_text):
        reasons.append("代码显式指定了 `[pdftex]` 驱动选项")
        strong = True

    if log_text and re.search(r"(\\pdfminorversion|\\pdfobjcompresslevel|\\pdfpageattr|\\pdfcatalog|Package pdftex\.def Error)", log_text):
        reasons.append("编译日志检测到 pdfTeX 底层命令在 XeTeX/Tectonic 下不兼容")
        strong = True

    has_microtype = bool(re.search(r"\\usepackage(\[[^\]]*\])?\{microtype\}", active_text)) and not bool(
        re.search(r"\\usepackage\[[^\]]*expansion\s*=\s*false[^\]]*\]\{microtype\}", active_text)
    )
    if has_microtype:
        reasons.append("检测到 `\\usepackage{microtype}`（与 Overleaf 默认 pdfLaTeX 页数对齐需字体微缩放）")

    cls_match = re.search(r"\\documentclass(?:\[[^\]]*\])?\{([^\}]+)\}", active_text)
    cls_name = cls_match.group(1).strip() if cls_match else ""
    journal_classes = {"cas-dc", "cas-sc", "elsarticle", "IEEEtran", "acmart", "llncs", "svjour3", "revtex4-1", "revtex4-2", "sn-jnl"}
    if cls_name in journal_classes and (has_microtype or strong):
        reasons.append(f"当前使用国际期刊/会议模板 `{cls_name}`")

    if p_dir and os.path.exists(p_dir) and not strong:
        try:
            for fn in os.listdir(p_dir):
                if fn.lower().endswith((".cls", ".sty")):
                    fp = os.path.join(p_dir, fn)
                    if os.path.getsize(fp) < 512 * 1024:
                        with open(fp, "r", encoding="utf-8", errors="ignore") as cf:
                            head = cf.read(16000)
                        if re.search(r"RequirePackage\[[^\]]*\bpdftex\b", head) or "Package `pdftex`" in head:
                            reasons.append(f"模板文件 `{fn}` 包含 pdfTeX 专属配置")
                            strong = True
                            break
        except Exception:
            pass

    if not reasons:
        return None

    pdflatex_info = get_pdflatex_info(include_size=False)
    reason_summary = "；".join(reasons)

    if not pdflatex_info["installed"]:
        return {
            "id": "suggest_install_pdflatex",
            "type": "warning" if strong else "info",
            "icon": "📘",
            "title": "检测到当前模板/代码建议使用 pdfLaTeX" if not strong else "检测到代码依赖 pdfLaTeX 编译引擎",
            "description": f"{reason_summary}。可一键安装轻量便携版 TinyTeX (~70 MB) 与 Overleaf 1:1 对齐，用完可在设置中随时卸载。",
            "action": "install_pdflatex",
            "action_label": "📥 安装 pdfLaTeX",
            "ignore_label": "继续用 Tectonic",
        }
    elif strong:
        return {
            "id": "suggest_switch_pdflatex",
            "type": "info",
            "icon": "⚡",
            "title": "检测到代码依赖 pdfLaTeX 引擎（本机已安装）",
            "description": f"{reason_summary}。本机已安装 {pdflatex_info['source_label']}，建议立即切换为 pdfLaTeX 引擎重新编译。",
            "action": "switch_to_pdflatex",
            "action_label": "⚡ 切换为 pdfLaTeX 编译",
            "ignore_label": "继续用 Tectonic",
        }
    return None
