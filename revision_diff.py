import os
import re
import difflib


SAFE_COLOR_NAMES = {
    "red", "blue", "teal", "cyan", "magenta", "violet",
    "orange", "green", "purple", "brown", "darkgray", "olive",
}

ALLOWED_DIFF_COLORS = SAFE_COLOR_NAMES | {"gray", "black"}
ALLOWED_DEL_STYLES = {"none", "sout", "xout", "uwave"}

STRUCTURAL_ENVS = {
    "equation", "equation*", "align", "align*", "gather", "gather*",
    "multline", "multline*", "eqnarray", "eqnarray*", "split",
    "tabular", "tabular*", "tabularx", "longtable", "array",
    "table", "table*", "figure", "figure*", "algorithm", "algorithm2e",
    "algorithmic", "tikzpicture", "pgfpicture", "lstlisting", "verbatim",
}


def _find_matching_brace(text, open_idx):
    """Return index of matching '}' for '{' at open_idx, or -1 if unbalanced."""
    if open_idx < 0 or open_idx >= len(text) or text[open_idx] != "{":
        return -1
    depth = 0
    i = open_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _find_matching_bracket(text, open_idx):
    """Return index of matching ']' for '[' at open_idx, or -1."""
    if open_idx < 0 or open_idx >= len(text) or text[open_idx] != "[":
        return -1
    depth = 0
    i = open_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def unwrap_manual_revision_markup(tex_text):
    """
    Strip manual revision wrapper commands (such as \\rev{...}, \\added{...},
    \\deleted{...}, \\replaced{new}{old}, and review \\textcolor{red}{...})
    using balanced-brace parsing so diffing compares actual content rather than markup syntax.
    """
    if not tex_text:
        return tex_text

    # Unwrap recursively up to 4 passes for nested macros
    text = tex_text
    for _ in range(4):
        out = []
        i = 0
        n = len(text)
        changed = False
        while i < n:
            if text[i] != "\\":
                out.append(text[i])
                i += 1
                continue

            # Match macro name
            m = re.match(r"^\\([A-Za-z@]+)", text[i:])
            if not m:
                out.append(text[i])
                i += 1
                continue

            cmd = m.group(1)
            j = i + len(m.group(0))

            if cmd in ("rev", "revtext", "added", "highlight", "hl"):
                # Skip whitespace and optional [...]
                k = j
                while k < n and text[k] in " \t":
                    k += 1
                if k < n and text[k] == "[":
                    end_br = _find_matching_bracket(text, k)
                    if end_br != -1:
                        k = end_br + 1
                while k < n and text[k] in " \t":
                    k += 1
                if k < n and text[k] == "{":
                    end_brace = _find_matching_brace(text, k)
                    if end_brace != -1:
                        out.append(text[k + 1:end_brace])
                        i = end_brace + 1
                        changed = True
                        continue

            elif cmd == "deleted":
                k = j
                while k < n and text[k] in " \t":
                    k += 1
                if k < n and text[k] == "[":
                    end_br = _find_matching_bracket(text, k)
                    if end_br != -1:
                        k = end_br + 1
                while k < n and text[k] in " \t":
                    k += 1
                if k < n and text[k] == "{":
                    end_brace = _find_matching_brace(text, k)
                    if end_brace != -1:
                        i = end_brace + 1
                        changed = True
                        continue

            elif cmd == "replaced":
                k = j
                while k < n and text[k] in " \t":
                    k += 1
                if k < n and text[k] == "[":
                    end_br = _find_matching_bracket(text, k)
                    if end_br != -1:
                        k = end_br + 1
                while k < n and text[k] in " \t":
                    k += 1
                if k < n and text[k] == "{":
                    end1 = _find_matching_brace(text, k)
                    if end1 != -1:
                        k2 = end1 + 1
                        while k2 < n and text[k2] in " \t":
                            k2 += 1
                        if k2 < n and text[k2] == "{":
                            end2 = _find_matching_brace(text, k2)
                            if end2 != -1:
                                out.append(text[k + 1:end1])
                                i = end2 + 1
                                changed = True
                                continue

            elif cmd == "textcolor":
                k = j
                while k < n and text[k] in " \t":
                    k += 1
                if k < n and text[k] == "{":
                    end_col = _find_matching_brace(text, k)
                    if end_col != -1:
                        color_name = text[k + 1:end_col].strip().lower()
                        k2 = end_col + 1
                        while k2 < n and text[k2] in " \t":
                            k2 += 1
                        if color_name in SAFE_COLOR_NAMES and k2 < n and text[k2] == "{":
                            end_body = _find_matching_brace(text, k2)
                            if end_body != -1:
                                out.append(text[k2 + 1:end_body])
                                i = end_body + 1
                                changed = True
                                continue

            out.append(m.group(0))
            i = j

        text = "".join(out)
        if not changed:
            break

    return text


def _split_doc(tex_text):
    """Split LaTeX file into (preamble, body, postamble)."""
    m_begin = re.search(r"\\begin\{document\}", tex_text)
    if not m_begin:
        return "", tex_text, ""
    m_end = re.search(r"\\end\{document\}", tex_text[m_begin.end():])
    preamble = tex_text[:m_begin.end()]
    if m_end:
        end_pos = m_begin.end() + m_end.start()
        body = tex_text[m_begin.end():end_pos]
        postamble = tex_text[end_pos:]
    else:
        body = tex_text[m_begin.end():]
        postamble = ""
    return preamble, body, postamble


def _ensure_standard_diff_packages(preamble, include_ulem=False):
    """Ensure standard xcolor (and optional [normalem]{ulem}) are present in preamble."""
    if not preamble:
        return preamble

    m_begin = re.search(r"(\\begin\{document\})", preamble)
    if not m_begin:
        return preamble

    # Only inspect non-comment lines for already-loaded packages
    active_preamble = "\n".join(
        ln for ln in preamble.splitlines() if not ln.lstrip().startswith("%")
    )
    injections = []
    if not re.search(r"\\(usepackage|RequirePackage)(\[[^\]]*\])?\{[^}]*\bxcolor\b[^}]*\}", active_preamble):
        injections.append(r"\usepackage{xcolor}")
    if include_ulem and not re.search(r"\\(usepackage|RequirePackage)(\[[^\]]*\])?\{[^}]*\bulem\b[^}]*\}", active_preamble):
        injections.append(r"\usepackage[normalem]{ulem}")

    if not injections:
        return preamble

    ins_text = "\n".join(injections) + "\n"
    idx = m_begin.start()
    return preamble[:idx] + ins_text + preamble[idx:]


def _tokenize_latex_prose(text):
    """
    Tokenize prose into atomic LaTeX-safe tokens so diffing never splits inside
    \\cite{...}, \\ref{...}, \\command[...]{...}, inline $...$ math, or words.
    """
    tokens = []
    i = 0
    n = len(text)
    atomic_cmds = {
        "cite", "citep", "citet", "citeauthor", "citeyear", "parencite", "textcite",
        "ref", "eqref", "pageref", "autoref", "cref", "figref", "tabref", "algref", "eqrefcol",
        "label", "url", "href", "includegraphics",
    }

    while i < n:
        ch = text[i]

        # Whitespace run (keep spaces attached cleanly)
        if ch in " \t\r\n":
            j = i + 1
            while j < n and text[j] in " \t\r\n":
                j += 1
            tokens.append(text[i:j])
            i = j
            continue

        # Comment to end of line
        if ch == "%":
            j = text.find("\n", i)
            if j == -1:
                j = n
            tokens.append(text[i:j])
            i = j
            continue

        # Inline math $...$ or $$...$$
        if ch == "$":
            if i + 1 < n and text[i + 1] == "$":
                end_m = text.find("$$", i + 2)
                if end_m != -1:
                    tokens.append(text[i:end_m + 2])
                    i = end_m + 2
                    continue
            else:
                j = i + 1
                found = -1
                while j < n:
                    if text[j] == "\\" and j + 1 < n:
                        j += 2
                        continue
                    if text[j] == "\n" and j + 1 < n and text[j + 1] == "\n":
                        break
                    if text[j] == "$":
                        found = j
                        break
                    j += 1
                if found != -1:
                    tokens.append(text[i:found + 1])
                    i = found + 1
                    continue

        # LaTeX command
        if ch == "\\":
            if i + 1 < n and not text[i + 1].isalpha():
                tokens.append(text[i:i + 2])
                i += 2
                continue
            m = re.match(r"^\\([A-Za-z@]+\*?)", text[i:])
            if m:
                cmd = m.group(1).rstrip("*")
                j = i + len(m.group(0))
                if cmd in atomic_cmds:
                    k = j
                    # consume optional [...] and {...}
                    while k < n:
                        while k < n and text[k] in " \t":
                            k += 1
                        if k < n and text[k] == "[":
                            eb = _find_matching_bracket(text, k)
                            if eb != -1:
                                k = eb + 1
                                continue
                        break
                    while k < n:
                        while k < n and text[k] in " \t":
                            k += 1
                        if k < n and text[k] == "{":
                            eb = _find_matching_brace(text, k)
                            if eb != -1:
                                k = eb + 1
                                continue
                        break
                    tokens.append(text[i:k])
                    i = k
                    continue
                tokens.append(m.group(0))
                i = j
                continue

        # Word (ASCII letters/digits/hyphens/apostrophe) or single CJK / punctuation
        m_word = re.match(r"^[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*", text[i:])
        if m_word:
            tokens.append(m_word.group(0))
            i += len(m_word.group(0))
            continue

        tokens.append(ch)
        i += 1

    return tokens


def _has_unsafe_highlight_tokens(chunk):
    """Return True if chunk contains structural LaTeX commands unsafe inside \\textcolor or \\sout."""
    if not chunk:
        return True
    if "\n\n" in chunk or "\\par" in chunk:
        return True
    unsafe_patterns = [
        r"\\begin\{",
        r"\\end\{",
        r"\\section\b",
        r"\\subsection\b",
        r"\\subsubsection\b",
        r"\\paragraph\b",
        r"\\item\b",
        r"\\State\b",
        r"\\Require\b",
        r"\\Ensure\b",
        r"\\For\b",
        r"\\EndFor\b",
        r"\\If\b",
        r"\\ElsIf\b",
        r"\\Else\b",
        r"\\EndIf\b",
        r"\\While\b",
        r"\\EndWhile\b",
        r"\\Repeat\b",
        r"\\Until\b",
        r"\\Return\b",
        r"\\Function\b",
        r"\\EndFunction\b",
        r"\\Procedure\b",
        r"\\EndProcedure\b",
        r"\\caption\b",
        r"\\label\b",
        r"\\hline\b",
        r"\\toprule\b",
        r"\\midrule\b",
        r"\\bottomrule\b",
        r"\\cline\b",
        r"\\cmidrule\b",
        r"\\specialrule\b",
        r"\\noalign\b",
        r"\\multicolumn\b",
        r"\\multirow\b",
        r"\\addlinespace\b",
        r"\\parbox\b",
        r"\\vspace\b",
        r"\\hspace\b",
        r"\\centering\b",
        r"\\raggedright\b",
        r"\\arraybackslash\b",
        r"\\newline\b",
        r"\\\\",
        r"(?<!\\)&",
    ]
    for pat in unsafe_patterns:
        if re.search(pat, chunk):
            return True
    # Also ensure balanced braces in the chunk
    depth = 0
    i = 0
    while i < len(chunk):
        if chunk[i] == "\\" and i + 1 < len(chunk):
            i += 2
            continue
        if chunk[i] == "{":
            depth += 1
        elif chunk[i] == "}":
            depth -= 1
            if depth < 0:
                return True
        i += 1
    return depth != 0


def _wrap_added_text(chunk, color="red"):
    """Wrap added/modified LaTeX text safely using standard xcolor \\textcolor or {\\color{...}}."""
    if not chunk or not chunk.strip():
        return chunk
    # Preserve leading and trailing whitespace outside highlight
    m = re.match(r"^(\s*)([\s\S]*?)(\s*)$", chunk)
    lead, core, trail = m.group(1), m.group(2), m.group(3)
    if not core:
        return chunk
    if _has_unsafe_highlight_tokens(core):
        return f"{lead}{{\\color{{{color}}}{core}}}{trail}"
    return f"{lead}\\textcolor{{{color}}}{{{core}}}{trail}"


def _wrap_deleted_text(chunk, del_style="sout", del_color="red"):
    """Wrap deleted prose safely using standard ulem commands (only when safe prose)."""
    if del_style == "none" or del_style not in ALLOWED_DEL_STYLES:
        return ""
    if not chunk or not chunk.strip():
        return ""
    m = re.match(r"^(\s*)([\s\S]*?)(\s*)$", chunk)
    lead, core, trail = m.group(1), m.group(2), m.group(3)
    if not core:
        return ""
    # Do not wrap structural commands, math, citations, or LaTeX macros in \sout as ulem breaks on macros
    if _has_unsafe_highlight_tokens(core) or "$" in core or "\\" in core or "{" in core or "}" in core:
        return ""
    safe_col = del_color if del_color in ALLOWED_DIFF_COLORS else "red"
    return f"{lead}{{\\color{{{safe_col}}}\\{del_style}{{{core}}}}}{trail}"


def _is_plain_prose_line(line):
    s = line.strip()
    if not s or s.startswith("%"):
        return False
    structural_prefixes = (
        "\\begin{", "\\end{", "\\section", "\\subsection", "\\subsubsection",
        "\\paragraph", "\\title", "\\author", "\\affiliation", "\\credit",
        "\\cortext", "\\ead", "\\shorttitle", "\\shortauthors",
        "\\maketitle", "\\bibliography", "\\bibliographystyle",
        "\\toprule", "\\midrule", "\\bottomrule", "\\hline", "\\cline",
        "\\caption", "\\label", "\\centering", "\\includegraphics",
        "\\item", "\\State", "\\Require", "\\Ensure", "\\For", "\\EndFor",
        "\\If", "\\ElsIf", "\\Else", "\\EndIf", "\\While", "\\EndWhile",
        "\\Repeat", "\\Until", "\\Return", "\\Function", "\\EndFunction",
        "\\Procedure", "\\EndProcedure", "\\Comment", "\\[", "\\]", "$$",
    )
    if s.startswith(structural_prefixes):
        return False
    if re.search(r"(?<!\\)&|\\\\\s*$", s):
        return False
    return True


def _diff_inline_prose(old_text, new_text, add_color="red", del_style="none", del_color="red"):
    """Perform token-level diff on prose paragraphs/sentences."""
    old_tokens = _tokenize_latex_prose(old_text)
    new_tokens = _tokenize_latex_prose(new_text)

    sm = difflib.SequenceMatcher(None, old_tokens, new_tokens, autojunk=False)
    show_del = (del_style != "none" and del_style in ALLOWED_DEL_STYLES)
    parts = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            parts.append("".join(new_tokens[j1:j2]))
        elif tag == "insert":
            ins = "".join(new_tokens[j1:j2])
            parts.append(_wrap_added_text(ins, color=add_color))
        elif tag == "delete":
            if show_del:
                deleted = "".join(old_tokens[i1:i2])
                parts.append(_wrap_deleted_text(deleted, del_style=del_style, del_color=del_color))
        elif tag == "replace":
            deleted = "".join(old_tokens[i1:i2])
            ins = "".join(new_tokens[j1:j2])
            if show_del:
                del_wrapped = _wrap_deleted_text(deleted, del_style=del_style, del_color=del_color)
                if del_wrapped:
                    parts.append(del_wrapped)
                    if not del_wrapped.endswith(" ") and not ins.startswith(" "):
                        parts.append(" ")
            parts.append(_wrap_added_text(ins, color=add_color))
    return "".join(parts)


def _line_brace_delta(line):
    """Return net brace delta ('{' minus '}') outside escapes and LaTeX % comments."""
    delta = 0
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "%":
            break
        if ch == "{":
            delta += 1
        elif ch == "}":
            delta -= 1
        i += 1
    return delta


def _highlight_structural_lines_safely(lines, color="red"):
    """Highlight a sequence of structural lines while preserving multi-line tabular colspecs and brace balance."""
    out = []
    brace_depth = 0
    in_tabular_colspec = False

    for line in lines:
        s = line.strip()
        delta = _line_brace_delta(line)

        if in_tabular_colspec:
            out.append(line)
            brace_depth += delta
            if brace_depth <= 0:
                brace_depth = 0
                in_tabular_colspec = False
            continue

        m_tab = re.match(r"^\s*\\begin\{(?:tabular\*?|tabularx|longtable|array)\}", s)
        if m_tab:
            out.append(line)
            if delta > 0:
                in_tabular_colspec = True
                brace_depth = delta
            continue

        # Never inject color braces around lines with unbalanced braces (e.g. multi-line \parbox{...}{...})
        if delta != 0:
            out.append(line)
            brace_depth = max(0, brace_depth + delta)
            continue

        out.append(_highlight_structural_line(line, color=color))

    return out


def _highlight_structural_line(line, color="red"):
    """Safely apply color to changed heading/item/caption lines without breaking TeX syntax."""
    s = line.strip()
    if not s or s.startswith("%"):
        return line

    # Do not wrap partial/unbalanced lines or table column spec fragments
    if _line_brace_delta(line) != 0 or re.match(r"^[>@!]\{", s):
        return line

    # \section{Title} / \subsection{Title} / \caption{Text}
    m_cmd = re.match(r"^(\s*\\(?:section|subsection|subsubsection|paragraph|caption)\*?(?:\[[^\]]*\])?\s*)\{([\s\S]*)\}(\s*(?:\\label\{[^}]*\})?\s*)$", line)
    if m_cmd:
        return f"{m_cmd.group(1)}{{\\textcolor{{{color}}}{{{m_cmd.group(2)}}}}}{m_cmd.group(3)}"

    # \item text...
    m_item = re.match(r"^(\s*\\item(?:\[[^\]]*\])?\s+)([\s\S]+)$", line)
    if m_item:
        return f"{m_item.group(1)}{_wrap_added_text(m_item.group(2), color=color)}"

    # Algorithmic statement lines: color only the content after \State / \Require / \Ensure / \Return
    m_alg_stmt = re.match(r"^(\s*\\(?:State|Statex|Require|Ensure|Return)\s+)([\s\S]+)$", line)
    if m_alg_stmt:
        return f"{m_alg_stmt.group(1)}{_wrap_added_text(m_alg_stmt.group(2), color=color)}"

    # Skip pure control/layout/algorithmic block lines
    if re.match(r"^\s*\\(?:begin|end|toprule|midrule|bottomrule|hline|cline|cmidrule|specialrule|noalign|centering|raggedright|raggedleft|label|maketitle|bibliographystyle|bibliography|addlinespace|vspace|hspace|par\b|parbox|footnotesize|small|scriptsize|normalsize|setlength|renewcommand|providecommand|includegraphics|For|EndFor|ForAll|If|ElsIf|Else|EndIf|While|EndWhile|Repeat|Until|Function|EndFunction|Procedure|EndProcedure|Loop|EndLoop|Comment)\b", s):
        return line

    # Table row lines with &: color each non-empty cell safely while preserving trailing \\ and \addlinespace
    if "&" in line and not line.lstrip().startswith("%"):
        m_end = re.match(r"^([\s\S]*?)(\\\\(?:\\addlinespace(?:\[[^\]]*\])?|\[[^\]]*\])?\s*(?:%[^\n]*)?\r?\n?)$", line)
        if m_end:
            row_body = m_end.group(1)
            row_tail = m_end.group(2) or ""
        else:
            row_body = line
            row_tail = ""
        cells = re.split(r"(?<!\\)&", row_body)
        colored_cells = []
        for c in cells:
            if c.strip() and not re.match(r"^\s*\\(?:multicolumn|multirow|cline|addlinespace)\b", c.strip()):
                colored_cells.append(_wrap_added_text(c, color=color))
            else:
                colored_cells.append(c)
        return "&".join(colored_cells) + row_tail

    return _wrap_added_text(line, color=color)


def _split_body_blocks(body_text):
    """
    Split LaTeX document body into blocks so that math/table/figure/code environments
    remain intact while normal prose splits cleanly by paragraph.
    """
    lines = body_text.splitlines(keepends=True)
    blocks = []
    buf = []
    env_stack = []

    def flush_buf():
        if buf:
            blocks.append(("".join(buf), bool(env_stack)))
            buf.clear()

    for line in lines:
        s = line.strip()
        # Track structural environments
        m_b = re.match(r"^\\begin\{([^\}]+)\}", s)
        m_e = re.match(r"^\\end\{([^\}]+)\}", s)

        if m_b and m_b.group(1) in STRUCTURAL_ENVS:
            if not env_stack:
                flush_buf()
            env_stack.append(m_b.group(1))
            buf.append(line)
            continue

        if m_e and env_stack and m_e.group(1) == env_stack[-1]:
            buf.append(line)
            env_stack.pop()
            if not env_stack:
                blocks.append(("".join(buf), True))
                buf.clear()
            continue

        if env_stack:
            buf.append(line)
            continue

        # Blank line separates prose paragraphs
        if s == "":
            if buf:
                blocks.append(("".join(buf), False))
                buf.clear()
            blocks.append((line, False))
        else:
            buf.append(line)

    if buf:
        blocks.append(("".join(buf), bool(env_stack)))
    return blocks


def generate_marked_latex(
    old_tex,
    new_tex,
    add_color="red",
    del_style="none",
    del_color="red",
    strip_manual_markup=True,
    mode=None,
):
    """
    Compare `old_tex` and `new_tex` and produce a standard, Overleaf-compatible
    marked-up LaTeX source plus change summary statistics.

    Supports flexible customization of `add_color` (red/blue/teal/violet/orange/magenta...),
    `del_style` ('none' | 'sout' | 'xout' | 'uwave'), and `del_color` ('red' | 'gray' | 'blue'...).
    """
    if mode == "red_only":
        add_color, del_style, del_color = "red", "none", "red"
    elif mode == "blue_add_red_del":
        add_color, del_style, del_color = "blue", "sout", "red"

    if add_color not in ALLOWED_DIFF_COLORS:
        add_color = "red"
    if del_style not in ALLOWED_DEL_STYLES:
        del_style = "none"
    if del_color not in ALLOWED_DIFF_COLORS:
        del_color = "red"

    show_del = (del_style != "none")

    old_clean = unwrap_manual_revision_markup(old_tex) if strip_manual_markup else old_tex
    new_clean = unwrap_manual_revision_markup(new_tex) if strip_manual_markup else new_tex

    _, old_body, _ = _split_doc(old_clean)
    new_preamble, new_body, new_postamble = _split_doc(new_clean)

    marked_preamble = _ensure_standard_diff_packages(new_preamble, include_ulem=show_del)

    old_blocks = [b for b, _ in _split_body_blocks(old_body)]
    new_blocks_info = _split_body_blocks(new_body)
    new_blocks = [b for b, _ in new_blocks_info]
    new_is_struct = [flag for _, flag in new_blocks_info]

    sm = difflib.SequenceMatcher(None, old_blocks, new_blocks, autojunk=False)
    out_parts = []
    stats = {"added_blocks": 0, "modified_blocks": 0, "deleted_blocks": 0}

    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            out_parts.extend(new_blocks[j1:j2])

        elif tag == "insert":
            for idx in range(j1, j2):
                blk = new_blocks[idx]
                if not blk.strip():
                    out_parts.append(blk)
                    continue
                stats["added_blocks"] += 1
                lines = blk.splitlines(keepends=True)
                out_parts.extend(_highlight_structural_lines_safely(lines, color=add_color))

        elif tag == "delete":
            for idx in range(i1, i2):
                blk = old_blocks[idx]
                if blk.strip():
                    stats["deleted_blocks"] += 1
                    if show_del and not _has_unsafe_highlight_tokens(blk.strip()):
                        del_txt = _wrap_deleted_text(blk.strip(), del_style=del_style, del_color=del_color)
                        if del_txt:
                            out_parts.append(del_txt + "\n\n")

        elif tag == "replace":
            old_sub = old_blocks[i1:i2]
            new_sub = new_blocks[j1:j2]
            old_nonempty = [b for b in old_sub if b.strip()]
            new_nonempty = [b for b in new_sub if b.strip()]

            if (
                len(old_nonempty) == 1
                and len(new_nonempty) == 1
                and not any(new_is_struct[k] for k in range(j1, j2))
                and all(_is_plain_prose_line(ln) for ln in old_nonempty[0].splitlines() if ln.strip())
                and all(_is_plain_prose_line(ln) for ln in new_nonempty[0].splitlines() if ln.strip())
            ):
                stats["modified_blocks"] += 1
                diffed = _diff_inline_prose(
                    old_nonempty[0], new_nonempty[0],
                    add_color=add_color, del_style=del_style, del_color=del_color
                )
                for b in new_sub:
                    if not b.strip():
                        out_parts.append(b)
                    else:
                        out_parts.append(diffed)
            else:
                old_lines = "".join(old_sub).splitlines(keepends=True)
                new_lines = "".join(new_sub).splitlines(keepends=True)
                lsm = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
                stats["modified_blocks"] += 1
                for ltag, li1, li2, lj1, lj2 in lsm.get_opcodes():
                    if ltag == "equal":
                        out_parts.extend(new_lines[lj1:lj2])
                    elif ltag == "insert":
                        out_parts.extend(_highlight_structural_lines_safely(new_lines[lj1:lj2], color=add_color))
                    elif ltag == "delete":
                        if show_del:
                            for ln in old_lines[li1:li2]:
                                if _is_plain_prose_line(ln):
                                    dw = _wrap_deleted_text(ln.rstrip("\r\n"), del_style=del_style, del_color=del_color)
                                    if dw:
                                        out_parts.append(dw + "\n")
                    elif ltag == "replace":
                        ol_chunk = old_lines[li1:li2]
                        nl_chunk = new_lines[lj1:lj2]
                        if (
                            all(_is_plain_prose_line(x) for x in ol_chunk if x.strip())
                            and all(_is_plain_prose_line(x) for x in nl_chunk if x.strip())
                        ):
                            out_parts.append(_diff_inline_prose(
                                "".join(ol_chunk), "".join(nl_chunk),
                                add_color=add_color, del_style=del_style, del_color=del_color
                            ))
                        else:
                            if show_del:
                                for ln in ol_chunk:
                                    if _is_plain_prose_line(ln):
                                        dw = _wrap_deleted_text(ln.rstrip("\r\n"), del_style=del_style, del_color=del_color)
                                        if dw:
                                            out_parts.append(dw + "\n")
                            for ln_out in _highlight_structural_lines_safely(nl_chunk, color=add_color):
                                out_parts.append(ln_out)

    result_tex = marked_preamble + "".join(out_parts) + new_postamble
    return result_tex, stats
