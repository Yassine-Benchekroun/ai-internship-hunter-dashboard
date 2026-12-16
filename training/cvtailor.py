"""cvtailor: the CV form, prompt and fact guard shared by the Colab notebook
and the dashboard's CV Studio (dist/cv-core.js is a line-by-line port).

The design idea
---------------
* The master CV stays LaTeX. `parse_master(tex)` cuts it into a *form*: every
  section, entry, bullet and skills group becomes a field, and every piece of
  LaTeX between fields (preamble, header, \\resumeSubheading{...} calls, list
  wrappers, spacing) is kept as raw text. `render(form)` glues it back, so the
  layout can never change.
* The model never writes LaTeX. It receives a plain-text view of the form plus
  the job, and returns a small JSON *plan*: which entries to keep (by id),
  which bullets (by number) with optional rewording, a new summary, and the
  order of skills inside each group.
* `apply_plan` checks every claim against the master CV (numbers, tools,
  names). A rewrite that adds anything not in the master is replaced by the
  original bullet. Ids, bullet numbers and skills that do not exist are dropped.

Only the standard library is used, so this file runs everywhere.
"""
import copy
import json
import random
import re

FORM_VERSION = 1

# Macros that start an entry (one job, one project, one degree), with their
# number of brace arguments. Add yours if your template uses other names.
ENTRY_MACROS = {
    "resumeSubheading": 4, "resumeSubHeading": 4, "resumeSubSubheading": 2,
    "resumeProjectHeading": 2, "resumeEntry": 4, "resumeTrioHeading": 3,
    "resumeQuadHeading": 4, "cventry": 6, "cvevent": 4, "cvproject": 3,
    "projectheading": 2, "experienceheading": 4, "cvheading": 4,
}
# Macros that hold one bullet. The bullet text is the last argument.
ITEM_MACROS = {"resumeItem": 1, "resumeSubItem": 2, "cvitem": 1}
LIST_END_RE = re.compile(r"\\resumeItemListEnd|\\end\{itemize\}|\\end\{enumerate\}|\\resumeSubHeadingListEnd")
SECTION_RE = re.compile(r"\\(?:section|cvsection|sectionTitle)\*?\s*\{")
END_DOC_RE = re.compile(r"\\end\{document\}")

ROLE_PATTERNS = [
    ("summary", r"summary|profile|objective|^about|profil|r[ée]sum[ée]|^professional$"),
    ("skills", r"skill|technical|tools|competenc|comp[ée]tence|technolog|langages"),
    ("projects", r"project|projet"),
    ("experience", r"experience|exp[ée]rience|employment|work|internship|stage|research"),
    ("education", r"education|formation|[ée]tudes|academic"),
]
SELECT_ROLES = {"experience": 2, "projects": 2}
# Projects-only CVs (no experience section) keep a few more projects.
PROJECTS_ONLY_MAX = 3
# Skills groups that are never pruned or reordered.
KEEP_GROUP_RE = re.compile(r"soft skills|^interests?$|^centres d'int|^spoken languages?$", re.I)
LANG_LABEL_RE = re.compile(r"^languages?$|^langues?$", re.I)
SPOKEN_RE = re.compile(r"\b(english|french|arabic|spanish|german|italian|chinese|portuguese|dutch|anglais|fran[cç]ais|arabe|espagnol|allemand|native|fluent|natif|courant|bilingual)\b", re.I)


def keep_group(label, items):
    """Spoken languages, soft skills and interests are never pruned."""
    return bool(KEEP_GROUP_RE.search(label) or (LANG_LABEL_RE.search(label) and SPOKEN_RE.search(" ".join(items))))
STYLE_LEAD_RE = re.compile(r"\s*(?:\\(?:small|footnotesize|scriptsize|normalsize|large|Large|itshape|bfseries|rmfamily|sffamily)(?![A-Za-z])\s*)*")
PAGE_BREAK_RE = re.compile(r"\\(?:newpage|clearpage|pagebreak)(?![A-Za-z])")
DEFAULT_MAX_BULLETS = 2
# The model may propose a few more entries than fit; the page optimizer picks.
CANDIDATE_EXTRA = 2
CHARS_PER_LINE = 105
HEAD_LINES = 2


# --------------------------------------------------------------------------
# Low-level LaTeX scanning
# --------------------------------------------------------------------------

def comment_mask(s):
    """mask[i] is True when s[i] is inside a % comment."""
    mask = [False] * len(s)
    i = 0
    n = len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c == "%":
            j = s.find("\n", i)
            j = n if j < 0 else j
            for k in range(i, j):
                mask[k] = True
            i = j
            continue
        i += 1
    return mask


def read_group(s, i, open_c="{", close_c="}"):
    """s[i] == open_c. Returns the index just after the matching close."""
    depth = 0
    n = len(s)
    while i < n:
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c == "%":
            j = s.find("\n", i)
            i = n if j < 0 else j
            continue
        if c == open_c:
            depth += 1
        elif c == close_c:
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise ValueError("unbalanced braces near: " + s[max(0, i - 60):i][:60])


def skip_ws(s, i):
    while i < len(s) and s[i] in " \t\r\n":
        i += 1
    return i


def read_args(s, i, count):
    """Reads up to `count` {..} groups (optional [..] allowed) from s[i:].
    Returns (list of (start_inner, end_inner), end_index)."""
    spans = []
    end = i
    while len(spans) < count:
        j = skip_ws(s, end)
        if j < len(s) and s[j] == "[" and not spans:
            end = read_group(s, j, "[", "]")
            continue
        if j >= len(s) or s[j] != "{":
            break
        k = read_group(s, j)
        spans.append((j + 1, k - 1))
        end = k
    return spans, end


def find_macros(s, names, mask, start=0, end=None):
    """Yields (pos, name) of \\name not in comments, in [start, end)."""
    end = len(s) if end is None else end
    pattern = re.compile(r"\\(" + "|".join(sorted(map(re.escape, names), key=len, reverse=True)) + r")(?![A-Za-z])")
    for m in pattern.finditer(s, start, end):
        if not mask[m.start()]:
            yield m.start(), m.group(1)


def line_start(s, i):
    j = s.rfind("\n", 0, i)
    return 0 if j < 0 else j + 1


# --------------------------------------------------------------------------
# LaTeX <-> plain text
# --------------------------------------------------------------------------

_SIMPLE = [("\\&", "&"), ("\\%", "%"), ("\\$", "$"), ("\\#", "#"), ("\\_", "_"),
           ("\\{", "{"), ("\\}", "}"), ("~", " "), ("---", "—"), ("--", "–"),
           ("\\textasciitilde{}", "~"), ("\\textasciicircum{}", "^"), ("\\textbackslash{}", "\\")]


def latex_to_text(s):
    s = re.sub(r"(?<!\\)%[^\n]*", "", s)
    s = re.sub(r"\\href\s*\{[^{}]*\}\s*\{", "{", s)
    s = re.sub(r"\\\\(\[[^\]]*\])?", " ", s)
    for a, b in _SIMPLE:
        s = s.replace(a, b)
    s = re.sub(r"\\(?:begin|end)\s*\{[^{}]*\}(\[[^\]]*\])?", " ", s)
    s = re.sub(r"\\(?:vspace|hspace)\*?\s*\{[^{}]*\}", " ", s)
    s = re.sub(r"\\[A-Za-z]+\*?(\[[^\]]*\])?", " ", s)
    s = s.replace("{", "").replace("}", "").replace("$", "")
    return re.sub(r"\s+", " ", s).strip()


def text_to_latex(s):
    s = re.sub(r"\s+", " ", str(s)).strip()
    out = []
    for c in s:
        if c == "\\":
            out.append("\\textbackslash{}")
        elif c in "&%$#_{}":
            out.append("\\" + c)
        elif c == "~":
            out.append("\\textasciitilde{}")
        elif c == "^":
            out.append("\\textasciicircum{}")
        else:
            out.append(c)
    return "".join(out)


# --------------------------------------------------------------------------
# Parse the master CV into a form
# --------------------------------------------------------------------------

def detect_role(title):
    t = latex_to_text(title).lower()
    for role, pattern in ROLE_PATTERNS:
        if re.search(pattern, t):
            return role
    return "other"


def _parse_bullets(raw, mask, start, end):
    """Bullets inside raw[start:end]. Each bullet: prefix (raw from previous
    bullet end, or from its line start), text (raw content), suffix."""
    found = []
    for pos, name in find_macros(raw, list(ITEM_MACROS) + ["item"], mask, start, end):
        if name == "item":
            j = pos + len("\\item")
            if j < len(raw) and raw[j] == "[":
                j = read_group(raw, j, "[", "]")
            # `\item{ ... }` wraps the content in braces.
            k = skip_ws(raw, j)
            if k < len(raw) and raw[k] == "{":
                close = read_group(raw, k)
                found.append((pos, k + 1, close - 1, close))
            else:
                found.append((pos, j, None, None))
        else:
            spans, after = read_args(raw, pos + len(name) + 1, ITEM_MACROS[name])
            if len(spans) != ITEM_MACROS[name]:
                continue
            a, b = spans[-1]
            found.append((pos, a, b, after))
    # Skip bullets nested inside an earlier bullet's braces.
    flat = []
    for f in found:
        if flat and flat[-1][3] is not None and f[0] < flat[-1][3]:
            continue
        flat.append(f)
    bullets = []
    for idx, (pos, a, b, after) in enumerate(flat):
        if b is None:  # plain \item: content runs to the next bullet or list end
            limit = flat[idx + 1][0] if idx + 1 < len(flat) else end
            m = None
            for mm in LIST_END_RE.finditer(raw, a, limit):
                if not mask[mm.start()]:
                    m = mm
                    break
            stop = m.start() if m else limit
            b = a + len(raw[a:stop].rstrip())
            # leading spaces belong to the prefix
            while a < b and raw[a] in " \t\r\n":
                a += 1
            after = b
        bullets.append({"pos": pos, "a": a, "b": b, "after": after})
    return bullets


def _split_entry(raw, mask, start, end, is_last):
    """Turns raw[start:end] (one entry) into head/bullets/post. For the last
    entry, the part after its list closes is returned separately as tail."""
    bullets = _parse_bullets(raw, mask, start, end)
    entry_tail = ""
    if bullets:
        first = line_start(raw, bullets[0]["pos"])
        first = max(first, start)
        head = raw[start:first]
        out = []
        prev = first
        for b in bullets:
            stop = b["after"]
            nl = raw.find("\n", stop, end)
            if nl >= 0 and raw[stop:nl].strip() == "":
                stop = nl + 1  # the bullet owns the rest of its line
            out.append({"prefix": raw[prev:b["a"]], "text": raw[b["a"]:b["b"]], "suffix": raw[b["b"]:stop]})
            prev = stop
        post_end = end
        if is_last:
            m = None
            for mm in LIST_END_RE.finditer(raw, prev, end):
                if not mask[mm.start()]:
                    m = mm
                    break
            if m:
                nl = raw.find("\n", m.end(), end)
                post_end = end if nl < 0 else nl + 1
        post = raw[prev:post_end]
        entry_tail = raw[post_end:end]
        return head, out, post, entry_tail
    if is_last:
        # No bullets: the entry is its macro call (up to the end of the line).
        return raw[start:end], [], "", ""
    return raw[start:end], [], "", ""


def split_items(s):
    """Splits on commas that are not inside (), [] or {}."""
    items, depth, cur, i = [], 0, "", 0
    while i < len(s):
        c = s[i]
        if c == "\\" and i + 1 < len(s):
            cur += s[i:i + 2]
            i += 2
            continue
        if c in "({[":
            depth += 1
        elif c in ")}]":
            depth = max(0, depth - 1)
        if c == "," and depth == 0:
            items.append(cur.strip())
            cur = ""
        else:
            cur += c
        i += 1
    items.append(cur.strip())
    return [x for x in items if x]


def _parse_skills(body):
    """Skills groups as spans inside the section body.
    Matches `\\textbf{Label}{: a, b}`, `\\textbf{Label:} a, b \\\\` and
    `Label: a, b` lines."""
    groups = []
    mask = comment_mask(body)
    for m in re.finditer(r"\\textbf\s*\{", body):
        if mask[m.start()]:
            continue
        lab_end = read_group(body, m.end() - 1)
        label = latex_to_text(body[m.end():lab_end - 1]).rstrip(":").strip()
        j = lab_end
        k = skip_ws(body, j)
        if k < len(body) and body[k] == "{":  # {: a, b}
            close = read_group(body, k)
            inner_start = k + 1
            mm = re.match(r"\s*:?\s*", body[inner_start:close - 1])
            a = inner_start + mm.end()
            b = close - 1
        else:
            mm = re.match(r"\s*:?\s*", body[j:])
            a = j + mm.end()
            stop = len(body)
            for pat in (r"\\\\", r"\n", r"\}", r"\\item", r"\\textbf"):
                hit = re.search(pat, body[a:])
                if hit:
                    stop = min(stop, a + hit.start())
            b = a + len(body[a:stop].rstrip())
        if body[a:b].endswith("."):
            b -= 1  # a closing full stop stays after the list
        items = split_items(body[a:b])
        if label and items:
            groups.append({"label": label, "a": a, "b": b, "items": items})
    return groups


def _parse_text_fields(tex, mask, start, end, sec_id):
    """Summary text. If it is a list of `\\item {\\small\\textbf{Label:} text}`,
    each item's text is a field; otherwise the whole paragraph is one field."""
    fields = []
    prev = start
    for b in _parse_bullets(tex, mask, start, end):
        a = b["a"]
        lead = STYLE_LEAD_RE.match(tex, a)
        a = lead.end()
        label = ""
        m = re.compile(r"\\textbf\s*\{").match(tex, a)
        if m:
            close = read_group(tex, m.end() - 1)
            label = latex_to_text(tex[m.end():close - 1]).rstrip(":").strip()
            a = skip_ws(tex, close)
        fields.append({"id": f"{sec_id}-{len(fields) + 1}", "label": label, "before": tex[prev:a], "text": tex[a:b["b"]]})
        prev = b["b"]
    if not fields:
        body = tex[start:end]
        a = start + (len(body) - len(body.lstrip()))
        b = start + len(body.rstrip())
        fields.append({"id": f"{sec_id}-1", "label": "", "before": tex[start:a], "text": tex[a:b]})
        prev = b
    return {"fields": fields, "tail": tex[prev:end]}


def _absorb_wrappers(section):
    """Entries wrapped in an environment (\\begin{projectblock} ... \\end{projectblock})
    own their wrapper, so dropping or reordering entries keeps it balanced."""
    ents = section["entries"]
    m = re.search(r"\\begin\{([A-Za-z*]+)\}[^\n]*\n?[ \t]*$", section["head"])
    if not m:
        return
    env = m.group(1)
    begin_re = re.compile(r"\\begin\{" + re.escape(env) + r"\}")
    end_re = re.compile(r"^\s*\\end\{" + re.escape(env) + r"\}[^\n]*\n?")
    moves = []
    for e in ents[:-1]:
        hits = list(begin_re.finditer(e["post"]))
        if not hits:
            return
        moves.append(line_start(e["post"], hits[-1].start()))
    last_end = end_re.match(section["tail"])
    if not last_end:
        return
    cut = line_start(section["head"], m.start())
    ents[0]["head"] = section["head"][cut:] + ents[0]["head"]
    section["head"] = section["head"][:cut]
    for i, at in enumerate(moves):
        ents[i + 1]["head"] = ents[i]["post"][at:] + ents[i + 1]["head"]
        ents[i]["post"] = ents[i]["post"][:at]
    ents[-1]["post"] += section["tail"][:last_end.end()]
    section["tail"] = section["tail"][last_end.end():]


def parse_master(tex):
    """Parses master CV LaTeX into a form (a JSON-ready dict)."""
    tex = tex.replace("\r\n", "\n")
    mask = comment_mask(tex)
    begin_doc = next((m.end() for m in re.finditer(r"\\begin\{document\}", tex) if not mask[m.start()]), 0)
    starts = [m.start() for m in SECTION_RE.finditer(tex, begin_doc) if not mask[m.start()]]
    end_doc = next((m.start() for m in END_DOC_RE.finditer(tex) if not mask[m.start()]), len(tex))
    if not starts:
        raise ValueError("No \\section{...} found. Is this the full CV file?")
    form = {"version": FORM_VERSION, "preamble": tex[:starts[0]], "postamble": tex[end_doc:], "sections": []}
    counters = {}
    for si, s0 in enumerate(starts):
        s1 = starts[si + 1] if si + 1 < len(starts) else end_doc
        brace = tex.index("{", s0)
        title_end = read_group(tex, brace)
        title = latex_to_text(tex[brace + 1:title_end - 1])
        role = detect_role(title)
        counters[role] = counters.get(role, 0) + 1
        sec_id = role if counters[role] == 1 else f"{role}{counters[role]}"
        section = {"id": sec_id, "title": title, "role": role}
        entries = []
        for pos, name in find_macros(tex, ENTRY_MACROS.keys(), mask, title_end, s1):
            ls = line_start(tex, pos)
            entries.append((ls if ls >= title_end and tex[ls:pos].strip() == "" else pos, name, pos))
        if role == "summary":
            section.update(kind="text", tailor="rewrite", head=tex[s0:title_end],
                           **_parse_text_fields(tex, mask, title_end, s1, sec_id))
        elif role == "skills" and _parse_skills(tex[title_end:s1]):
            body = tex[title_end:s1]
            groups = _parse_skills(body)
            pieces, prev = [], 0
            out_groups = []
            for gi, g in enumerate(groups):
                pieces.append(body[prev:g["a"]])
                out_groups.append({"id": f"{sec_id}-{gi + 1}", "label": g["label"], "items": g["items"],
                                   "keep": keep_group(g["label"], g["items"]), "before": body[prev:g["a"]]})
                prev = g["b"]
            section.update(kind="skills", tailor="reorder", head=tex[s0:title_end], groups=out_groups, tail=body[prev:])
        elif entries:
            head = tex[s0:entries[0][0]]
            out_entries = []
            tail = ""
            for ei, (pos, name, mpos) in enumerate(entries):
                nxt = entries[ei + 1][0] if ei + 1 < len(entries) else s1
                spans, call_end = read_args(tex, mpos + len(name) + 1, ENTRY_MACROS[name])
                args = [latex_to_text(tex[a:b]) for a, b in spans]
                e_head, bullets, post, extra = _split_entry(tex, mask, pos, nxt, ei + 1 == len(entries))
                if ei + 1 == len(entries) and not bullets:
                    # Keep the macro call with the entry, the rest is section tail.
                    nl = tex.find("\n", call_end, nxt)
                    cut = nxt if nl < 0 else nl + 1
                    e_head, extra = tex[pos:cut], tex[cut:nxt]
                if ei + 1 == len(entries):
                    tail = extra
                out_entries.append({
                    "id": f"{sec_id}-{ei + 1}", "macro": name, "fields": args,
                    "head": e_head, "bullets": bullets, "post": post,
                })
            tailor = "select" if role in SELECT_ROLES else "keep"
            section.update(kind="entries", tailor=tailor, max_entries=SELECT_ROLES.get(role, len(out_entries)),
                           max_bullets=DEFAULT_MAX_BULLETS, head=head, entries=out_entries, tail=tail)
            _absorb_wrappers(section)
        else:
            section.update(kind="raw", tailor="keep", raw=tex[s0:s1])
        form["sections"].append(section)
    if not any(x["kind"] == "entries" and x["role"] == "experience" for x in form["sections"]):
        for x in form["sections"]:
            if x["kind"] == "entries" and x["role"] == "projects":
                x["max_entries"] = PROJECTS_ONLY_MAX
    return form


def render(form):
    """Form -> LaTeX. Pure concatenation of the kept raw pieces."""
    out = [form["preamble"]]
    for s in form["sections"]:
        if s.get("hidden"):
            continue
        kind = s["kind"]
        if kind == "raw":
            out.append(s["raw"])
        elif kind == "text":
            out.append(s["head"] + "".join(f["before"] + f["text"] for f in s["fields"]) + s["tail"])
        elif kind == "skills":
            out.append(s["head"])
            for g in s["groups"]:
                out.append(g["before"] + ", ".join(g["items"]))
            out.append(s["tail"])
        elif kind == "entries":
            if not s["entries"]:
                continue
            out.append(s["head"])
            for e in s["entries"]:
                out.append(e["head"])
                for b in e["bullets"]:
                    out.append(b["prefix"] + b["text"] + b["suffix"])
                out.append(e["post"])
            out.append(s["tail"])
    out.append(form["postamble"])
    return "".join(out)


# --------------------------------------------------------------------------
# What the model sees and must answer
# --------------------------------------------------------------------------

SYSTEM_PROMPT = """You tailor a student's CV to one job or research opportunity.
Rules:
1. Use only facts written in the MASTER CV. Never add a tool, skill, number, employer, title, date or result that the CV does not state for that entry.
2. For each section marked SELECT, list the entries relevant to the job (at most the candidate limit shown), most relevant first, each with a relevance score from 0 to 10.
3. For each listed entry, list its relevant bullets by number, most relevant first, each with a score from 0 to 10. You may reword a bullet so it uses the job's vocabulary, but it must say the same thing. Keep it short.
4. Rewrite each summary field in at most 2 sentences, using only facts from the CV, aimed at this job.
5. List only the skills groups that matter for this job (groups you leave out may be removed to fit the page). For each, list the group's items that matter most, most relevant first. Only use items already in that group.
6. The tailored CV must fit on ONE page. An optimizer keeps the highest-scoring entries and bullets that fit, so score honestly and keep skills lists short.
7. Write in the language of the MASTER CV. Answer with JSON only."""


def master_view(form):
    """Plain-text view of the master CV that goes into the prompt."""
    lines = []
    for s in form["sections"]:
        if s.get("hidden"):
            continue
        if s["kind"] == "text":
            lines.append("## SUMMARY (rewrite each field)")
            for f in s["fields"]:
                lines.append(f"[{f['id']}] " + (f"{f['label']}: " if f["label"] else "") + latex_to_text(f["text"]))
        elif s["kind"] == "skills":
            lines.append(f"## SKILLS: {s['title']} (reorder and pick)")
            for g in s["groups"]:
                if not g.get("keep"):
                    lines.append(f"[{g['id']}] {g['label']}: " + ", ".join(latex_to_text(x) for x in g["items"]))
        elif s["kind"] == "entries" and s["tailor"] == "select":
            lines.append(f"## SELECT {s['title']} (list at most {s['max_entries'] + CANDIDATE_EXTRA} candidates; the CV keeps at most {s['max_entries']} entries, {s['max_bullets']} bullets each)")
            for e in s["entries"]:
                head = " | ".join(f for f in e["fields"] if f)
                lines.append(f"[{e['id']}] {head}")
                for i, b in enumerate(e["bullets"]):
                    lines.append(f"  {i}. {latex_to_text(b['text'])}")
        elif s["kind"] == "entries":
            lines.append(f"## {s['title']} (kept as is, context only)")
            for e in s["entries"]:
                lines.append("- " + " | ".join(f for f in e["fields"] if f))
        else:
            body = s["raw"]
            brace = body.find("{")
            txt = latex_to_text(body[read_group(body, brace):]) if brace >= 0 else latex_to_text(body)
            lines.append(f"## {s['title']} (kept as is, context only)\n{txt[:600]}")
    return "\n".join(lines)


def job_text(opp, limit=3000):
    """The opportunity as the model sees it. Same function in the app."""
    parts = []
    for key, label in (("position", "Position"), ("organization", "Organization"),
                       ("research_area", "Research area"), ("opportunity_type", "Type")):
        if opp.get(key):
            parts.append(f"{label}: {opp[key]}")
    place = ", ".join(x for x in (opp.get("city"), opp.get("country")) if x)
    if place:
        parts.append(f"Location: {place}")
    req = opp.get("requirements")
    if isinstance(req, list) and req:
        parts.append("Requirements: " + " | ".join(str(x) for x in req)[:1500])
    elif isinstance(req, dict) and req:
        parts.append("Requirements: " + json.dumps(req, ensure_ascii=False)[:1500])
    if opp.get("description"):
        parts.append("Description: " + re.sub(r"\s+", " ", opp["description"])[:limit])
    return "\n".join(parts)


def build_messages(form, opp):
    user = "MASTER CV\n" + master_view(form) + "\n\nJOB\n" + job_text(opp) + "\n\nReturn the JSON plan."
    return [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user}]


# Caps keep a looping model from writing forever: the JSON grammar must close
# each string and list in time. Texts one character over the fact guard's
# limits are reverted to the original.
SUMMARY_MAX, BULLET_MAX, SKILL_MAX = 600, 400, 120


def plan_schema(form):
    """JSON schema for the plan, with ids limited to the real ones."""
    selects = [s for s in form["sections"] if s["kind"] == "entries" and s["tailor"] == "select"]
    entry_ids = [e["id"] for s in selects for e in s["entries"]]
    entry_cap = max(1, sum(s["max_entries"] + CANDIDATE_EXTRA for s in selects))
    bullet_cap = max([1] + [len(e["bullets"]) for s in selects for e in s["entries"]])
    groups = [g for s in form["sections"] if s["kind"] == "skills" for g in s["groups"] if not g.get("keep")]
    group_ids = [g["id"] for g in groups]
    item_cap = max([1] + [len(g["items"]) for g in groups])
    summary_ids = [f["id"] for s in form["sections"] if s["kind"] == "text" and not s.get("hidden") for f in s["fields"]]
    props = {
        "entries": {"type": "array", "maxItems": entry_cap, "items": {
            "type": "object", "additionalProperties": False, "required": ["id", "score", "bullets"],
            "properties": {
                "id": {"type": "string", "enum": entry_ids or ["none"]},
                "score": {"type": "integer", "minimum": 0, "maximum": 10},
                "bullets": {"type": "array", "maxItems": bullet_cap, "items": {
                    "type": "object", "additionalProperties": False, "required": ["n", "score", "text"],
                    "properties": {"n": {"type": "integer", "minimum": 0, "maximum": bullet_cap - 1},
                                   "score": {"type": "integer", "minimum": 0, "maximum": 10},
                                   "text": {"type": "string", "maxLength": BULLET_MAX + 1}}}}}}},
    }
    required = ["entries"]
    if group_ids:
        props["skills"] = {"type": "array", "maxItems": len(group_ids), "items": {
            "type": "object", "additionalProperties": False, "required": ["group", "items"],
            "properties": {"group": {"type": "string", "enum": group_ids},
                           "items": {"type": "array", "maxItems": item_cap, "items": {"type": "string", "maxLength": SKILL_MAX}}}}}
        required.append("skills")
    if summary_ids:
        props = {"summary": {"type": "object", "additionalProperties": False, "required": summary_ids,
                             "properties": {i: {"type": "string", "maxLength": SUMMARY_MAX + 1} for i in summary_ids}}, **props}
        required.insert(0, "summary")
    return {"type": "object", "additionalProperties": False, "required": required, "properties": props}


# --------------------------------------------------------------------------
# Fact guard and plan application
# --------------------------------------------------------------------------

_NUM_RE = re.compile(r"\d+(?:[.,]\d+)*")
_TOKEN_RE = re.compile(r"[A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9+#./-]*[A-Za-zÀ-ÿ0-9+#]|[A-Za-zÀ-ÿ]")


def _norm_num(x):
    return x.replace(",", "").replace(".", "")


def risky_terms(text):
    """Numbers and names in `text` that must be backed by the master CV."""
    terms = set(_norm_num(n) for n in _NUM_RE.findall(text))
    for m in _TOKEN_RE.finditer(text):
        tok = m.group(0).rstrip(".")
        if _NUM_RE.fullmatch(tok):
            continue  # plain numbers are checked above
        before = text[:m.start()].rstrip()
        sentence_start = not before or before[-1] in ".!?:;(•-–—"
        if (any(ch.isdigit() for ch in tok) or any(ch in "+#/" for ch in tok)
                or any(ch.isupper() for ch in tok[1:])
                or (tok[0].isupper() and not sentence_start)):
            terms.add(tok)
    return terms


def unsupported(text, allowed_text):
    """Terms in text that do not appear in allowed_text."""
    allowed = allowed_text.lower()
    allowed_nums = set(_norm_num(n) for n in _NUM_RE.findall(allowed_text))
    bad = []
    for t in sorted(risky_terms(text)):
        if t.isdigit():
            if t not in allowed_nums:
                bad.append(t)
        elif not re.search(r"(?<![A-Za-z0-9])" + re.escape(t.lower()) + r"(?![A-Za-z0-9])", allowed):
            bad.append(t)
    return bad


def form_text(form):
    """Everything the master CV says, as plain text."""
    return latex_to_text(render(form)[len(form["preamble"]):]) + " " + latex_to_text(form["preamble"])


def _score(value, rank):
    """A 0-10 relevance score; missing or invalid scores follow the order."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value or abs(value) == float("inf"):
        return max(0, 10 - rank)
    return int(min(10, max(0, round(value))))


def _lines(text):
    return -(-len(latex_to_text(text)) // CHARS_PER_LINE) or 1


def optimize(form, budget=None):
    """Operations-research step: a multiple-choice knapsack. For each candidate
    entry choose to leave it out or keep its k best bullets; maximise the
    relevance scores within the per-section limits and a line budget (None =
    no budget). Exact (exhaustive with pruning), so the same input always
    gives the same CV. Returns {"form", "cost", "value"} or None if the
    minimum content does not fit the budget."""
    out = copy.deepcopy(form)
    sections = [s for s in out["sections"] if s["kind"] == "entries" and s["tailor"] == "select" and not s.get("hidden")]
    minimum = 2 if len(sections) == 1 else 1
    items = []  # (section index, entry, options)
    for si, s in enumerate(sections):
        for e in s["entries"]:
            order = sorted(range(len(e["bullets"])), key=lambda i: (-e["bullets"][i].get("score", 0), i))
            opts = []
            ks = range(1, min(s["max_bullets"], len(order)) + 1) if order else [0]
            for k in ks:
                picks = order[:k]
                value = 3 * e.get("score", 0) + sum(e["bullets"][i].get("score", 0) for i in picks) + 1
                cost = HEAD_LINES + sum(_lines(e["bullets"][i]["text"]) for i in picks)
                opts.append((value, cost, picks))
            items.append((si, e, opts))
    limit = float("inf") if budget is None else budget
    best = {"value": -1, "cost": 0, "choice": None}
    counts = [0] * len(sections)
    need = [min(minimum, len(s["entries"])) for s in sections]
    remaining = [sum(1 for it in items if it[0] == si) for si in range(len(sections))]
    choice = []

    def dfs(i, value, cost):
        if i == len(items):
            if all(counts[k] >= need[k] for k in range(len(sections))):
                if value > best["value"] or (value == best["value"] and cost < best["cost"]):
                    best.update(value=value, cost=cost, choice=list(choice))
            return
        si, e, opts = items[i]
        remaining[si] -= 1
        for opt in opts:
            if counts[si] < sections[si]["max_entries"] and cost + opt[1] <= limit:
                counts[si] += 1
                choice.append(opt[2])
                dfs(i + 1, value + opt[0], cost + opt[1])
                choice.pop()
                counts[si] -= 1
        if counts[si] + remaining[si] >= need[si]:
            choice.append(None)
            dfs(i + 1, value, cost)
            choice.pop()
        remaining[si] += 1

    dfs(0, 0, 0)
    if best["choice"] is None:
        return None
    for si, s in enumerate(sections):
        kept = []
        for (sj, e, _), picks in zip(items, best["choice"]):
            if sj == si and picks is not None:
                ne = dict(e)
                ne["bullets"] = [e["bullets"][i] for i in picks]
                kept.append(ne)
        kept.sort(key=lambda e: -e.get("score", 0))
        s["entries"] = kept
    return {"form": out, "cost": best["cost"], "value": best["value"]}


def apply_plan(form, plan):
    """Returns (candidate_form, report). Never trusts the plan. Entries and
    bullets carry relevance scores; optimize() picks what goes on the page."""
    out = copy.deepcopy(form)
    report = {"dropped": [], "reverted": [], "fallbacks": []}
    plan = plan if isinstance(plan, dict) else {}
    all_text = form_text(form)

    # Summary fields
    summary = plan.get("summary") if isinstance(plan.get("summary"), dict) else {}
    for s in out["sections"]:
        if s["kind"] != "text":
            continue
        for f in s["fields"]:
            new = summary.get(f["id"])
            if not isinstance(new, str) or not new.strip():
                continue
            new = new.strip()
            bad = unsupported(new, all_text)
            if bad or len(new) > SUMMARY_MAX:
                report["reverted"].append({"field": f["id"], "unsupported": bad or ["too_long"]})
            elif re.sub(r"\s+", " ", new) != latex_to_text(f["text"]):
                f["text"] = restyle(f["text"], new)

    # Entries
    by_id = {}
    for s in out["sections"]:
        if s["kind"] == "entries" and s["tailor"] == "select":
            for e in s["entries"]:
                by_id[e["id"]] = (s, e)
    picked = {}
    for item in plan.get("entries") or []:
        if not isinstance(item, dict) or item.get("id") not in by_id:
            report["dropped"].append({"entry": item.get("id") if isinstance(item, dict) else None, "why": "unknown_id"})
            continue
        s, e = by_id[item["id"]]
        lst = picked.setdefault(s["id"], [])
        if any(x[0]["id"] == e["id"] for x in lst):
            continue
        if len(lst) >= s["max_entries"] + CANDIDATE_EXTRA:
            report["dropped"].append({"entry": e["id"], "why": "over_limit"})
            continue
        lst.append((e, item.get("bullets") or [], _score(item.get("score"), len(lst))))
    for s in out["sections"]:
        if not (s["kind"] == "entries" and s["tailor"] == "select"):
            continue
        chosen = picked.get(s["id"])
        if not chosen:
            report["fallbacks"].append({"section": s["id"], "why": "no_entries_picked"})
            chosen = [(e, None, _score(None, i)) for i, e in enumerate(s["entries"][: s["max_entries"]])]
        new_entries = []
        for e, bullets, escore in chosen:
            ne = dict(e)
            ne["score"] = escore
            allowed = latex_to_text(e["head"] + " ".join(b["text"] for b in e["bullets"])) + " " + " ".join(e["fields"])
            seen, kept = set(), []
            for b in bullets or []:
                n = b.get("n") if isinstance(b, dict) else None
                if not isinstance(n, int) or n < 0 or n >= len(e["bullets"]) or n in seen:
                    report["dropped"].append({"entry": e["id"], "bullet": n, "why": "unknown_bullet"})
                    continue
                seen.add(n)
                orig = e["bullets"][n]
                nb = dict(orig)
                nb["score"] = _score(b.get("score"), len(kept))
                new = (b.get("text") or "").strip()
                if new and re.sub(r"\s+", " ", new) != latex_to_text(orig["text"]):
                    bad = unsupported(new, allowed)
                    if bad or len(new) > BULLET_MAX:
                        report["reverted"].append({"entry": e["id"], "bullet": n, "unsupported": bad or ["too_long"]})
                    else:
                        nb["text"] = restyle(orig["text"], new)
                kept.append(nb)
            if not kept and e["bullets"]:
                if bullets is not None:
                    report["fallbacks"].append({"entry": e["id"], "why": "no_bullets_picked"})
                kept = [dict(x, score=_score(None, i)) for i, x in enumerate(e["bullets"][: s["max_bullets"]])]
            ne["bullets"] = kept
            new_entries.append(ne)
        s["entries"] = new_entries

    # Skills
    groups = {g["id"]: g for s in out["sections"] if s["kind"] == "skills" for g in s["groups"]}
    for item in plan.get("skills") or []:
        if not isinstance(item, dict) or item.get("group") not in groups or groups[item["group"]].get("keep"):
            continue
        g = groups[item["group"]]
        lookup = {latex_to_text(x).lower(): x for x in g["items"]}
        chosen = []
        for name in item.get("items") or []:
            raw = lookup.get(latex_to_text(str(name)).lower()) if isinstance(name, str) else None
            if raw is None:
                report["dropped"].append({"skill": name, "group": g["id"], "why": "not_in_master"})
            elif raw not in chosen:
                chosen.append(raw)
        if chosen:
            g["items"] = chosen
            g["picked"] = True
    strip_page_breaks(out)
    return out, report


def restyle(orig_raw, new_plain):
    """New text with the original's leading style commands (\\small ...)."""
    lead = STYLE_LEAD_RE.match(orig_raw).group(0)
    return lead + text_to_latex(new_plain)


def strip_page_breaks(form):
    """A tailored CV is shorter: forced page breaks between sections go."""
    def clean(x):
        return PAGE_BREAK_RE.sub("", x)
    for s in form["sections"]:
        for key in ("head", "tail", "raw"):
            if key in s:
                s[key] = clean(s[key])
        for e in s.get("entries", []):
            e["head"] = clean(e["head"])
            e["post"] = clean(e["post"])


def plan_is_clean(report):
    return not report["dropped"] and not report["reverted"] and not report["fallbacks"]


def repair_plan(form, plan):
    """A teacher plan with its fact-check problems removed, or None.

    Rewrites the fact guard would revert become "keep the original" (the
    original summary text, or an empty bullet text), unknown ids, bullets and
    skills are removed and extra candidates are cut. The result is a plan that
    applies cleanly, so the student learns to leave text alone rather than
    invent. Plans that pick nothing for a section cannot be repaired."""
    if not isinstance(plan, dict):
        return None
    plan = copy.deepcopy(plan)
    all_text = form_text(form)
    fields = {f["id"]: f for s in form["sections"] if s["kind"] == "text" for f in s["fields"]}
    summary = plan.get("summary") if isinstance(plan.get("summary"), dict) else None
    if summary is not None:
        for fid, new in list(summary.items()):
            if fid not in fields:
                del summary[fid]
            elif not isinstance(new, str) or not new.strip() or unsupported(new.strip(), all_text) or len(new.strip()) > SUMMARY_MAX:
                summary[fid] = latex_to_text(fields[fid]["text"])
    by_id = {e["id"]: (s, e) for s in form["sections"] if s["kind"] == "entries" and s["tailor"] == "select" for e in s["entries"]}
    counts, entries = {}, []
    for item in plan.get("entries") or []:
        if not isinstance(item, dict) or item.get("id") not in by_id or any(x["id"] == item["id"] for x in entries):
            continue
        s, e = by_id[item["id"]]
        if counts.get(s["id"], 0) >= s["max_entries"] + CANDIDATE_EXTRA:
            continue
        allowed = latex_to_text(e["head"] + " ".join(b["text"] for b in e["bullets"])) + " " + " ".join(e["fields"])
        seen, bullets = set(), []
        for b in item.get("bullets") or []:
            n = b.get("n") if isinstance(b, dict) else None
            if not isinstance(n, int) or isinstance(n, bool) or n < 0 or n >= len(e["bullets"]) or n in seen:
                continue
            seen.add(n)
            new = (b.get("text") or "").strip() if isinstance(b.get("text"), str) else ""
            if new and (unsupported(new, allowed) or len(new) > BULLET_MAX):
                new = ""
            bullets.append({"n": n, "score": b.get("score"), "text": new})
        if e["bullets"] and not bullets:
            continue
        counts[s["id"]] = counts.get(s["id"], 0) + 1
        entries.append({"id": item["id"], "score": item.get("score"), "bullets": bullets})
    plan["entries"] = entries
    groups = {g["id"]: g for s in form["sections"] if s["kind"] == "skills" for g in s["groups"]}
    skills = []
    for item in plan.get("skills") or []:
        if not isinstance(item, dict) or item.get("group") not in groups:
            continue
        g = groups[item["group"]]
        known = {latex_to_text(x).lower() for x in g["items"]}
        items = [x for x in (item.get("items") or []) if isinstance(x, str) and latex_to_text(x).lower() in known]
        if items or g.get("keep"):
            skills.append({"group": item["group"], "items": items})
    if "skills" in plan or skills:
        plan["skills"] = skills
    _, report = apply_plan(form, plan)
    return plan if plan_is_clean(report) else None


# --------------------------------------------------------------------------
# Training-data helpers
# --------------------------------------------------------------------------

def shuffled_variant(form, rng, drop=0.25):
    """Same CV with entries shuffled, some dropped and ids renumbered, so a
    model learns to read the ids instead of memorising one CV."""
    f = copy.deepcopy(form)
    for s in f["sections"]:
        if s["kind"] == "entries" and s["tailor"] == "select":
            ents = s["entries"][:]
            rng.shuffle(ents)
            keep = max(min(len(ents), s["max_entries"] + 1), int(round(len(ents) * (1 - drop))))
            ents = ents[:keep]
            for i, e in enumerate(ents):
                e["id"] = f"{s['id']}-{i + 1}"
                rng.shuffle(e["bullets"]) if rng.random() < 0.3 else None
            s["entries"] = ents
        if s["kind"] == "skills":
            for g in s["groups"]:
                if not g.get("keep"):
                    rng.shuffle(g["items"])
    return f


JAKE_PREAMBLE = r"""\documentclass[letterpaper,11pt]{article}
\usepackage[empty]{fullpage}
\usepackage{titlesec}
\usepackage[hidelinks]{hyperref}
\usepackage{enumitem}
\usepackage[usenames,dvipsnames]{color}
\addtolength{\oddsidemargin}{-0.5in}
\addtolength{\textwidth}{1in}
\addtolength{\topmargin}{-.5in}
\addtolength{\textheight}{1.0in}
\titleformat{\section}{\vspace{-4pt}\scshape\raggedright\large}{}{0em}{}[\color{black}\titlerule \vspace{-5pt}]
\newcommand{\resumeItem}[1]{\item\small{#1 \vspace{-2pt}}}
\newcommand{\resumeSubheading}[4]{\vspace{-2pt}\item
  \begin{tabular*}{0.97\textwidth}[t]{l@{\extracolsep{\fill}}r}
    \textbf{#1} & #2 \\ \textit{\small#3} & \textit{\small #4} \\
  \end{tabular*}\vspace{-7pt}}
\newcommand{\resumeProjectHeading}[2]{\item
  \begin{tabular*}{0.97\textwidth}{l@{\extracolsep{\fill}}r}
    \small#1 & #2 \\
  \end{tabular*}\vspace{-7pt}}
\renewcommand\labelitemii{$\vcenter{\hbox{\tiny$\bullet$}}$}
\newcommand{\resumeSubHeadingListStart}{\begin{itemize}[leftmargin=0.15in, label={}]}
\newcommand{\resumeSubHeadingListEnd}{\end{itemize}}
\newcommand{\resumeItemListStart}{\begin{itemize}}
\newcommand{\resumeItemListEnd}{\end{itemize}\vspace{-5pt}}
\begin{document}
"""


BLOCKS_PREAMBLE = r"""\documentclass[a4paper,11pt]{article}
\usepackage{fontspec}
\usepackage[left=0.65in,right=0.65in,top=0.45in,bottom=0.45in]{geometry}
\usepackage{xcolor}
\usepackage[hidelinks]{hyperref}
\definecolor{headblue}{RGB}{0, 102, 204}
\pagestyle{empty}
\newcommand{\cvsection}[1]{%
  \vspace{10pt}\noindent{\normalsize\bfseries\color{headblue}\MakeUppercase{#1}}\\[-2pt]
  {\color{headblue}\rule{\linewidth}{0.4pt}}\vspace{4pt}}
\newcommand{\projectheading}[2]{%
  \vspace{2pt}
  {\small\textbf{#1}}\\[-1pt]
  {\small\textit{#2}}\par
}
\newenvironment{projectblock}{\begin{samepage}}{\end{samepage}}
\begin{document}
"""


def tex_from_blocks(cv):
    """Same data in the \\cvsection / \\projectheading / projectblock style."""
    L = text_to_latex
    out = [BLOCKS_PREAMBLE, "\\begin{center}\n    \\textbf{\\Huge \\scshape " + L(cv.get("name", "Student")) + "} \\\\\n    " + L(cv.get("email", "student@example.com")) + "\n\\end{center}\n\n"]
    if cv.get("summary"):
        out.append("\\cvsection{Professional}\n\\begin{itemize}\n  \\item {\\small\\textbf{Profile:} " + L(cv["summary"]) + "}\n\\end{itemize}\n\n")
    out.append("\\cvsection{Education}\n\\begin{itemize}\n")
    for e in cv.get("education", []):
        out.append(f"  \\item {{\\small\\textbf{{{L(e.get('degree',''))}}} \\hfill {L(e.get('dates',''))} \\\\\n  {L(e.get('school',''))} \\hfill {L(e.get('location',''))}}}\n")
    out.append("\\end{itemize}\n\n")
    for title, key, head in (("Experience", "experience", lambda x: (f"{x.get('title','')} -- {x.get('org','')}", f"{x.get('dates','')}, {x.get('location','')}")),
                             ("Key Academic \\& Personal Projects", "projects", lambda x: (x.get("name", ""), x.get("stack", "")))):
        items = cv.get(key, [])
        if not items:
            continue
        out.append(f"\\cvsection{{{title}}}\n\n")
        for x in items:
            a, b = head(x)
            out.append(f"\\begin{{projectblock}}\n\\projectheading{{{L(a)}}}{{{L(b)}}}\n\\begin{{itemize}}\n")
            for bullet in x.get("bullets", []):
                out.append(f"  \\item {{\\small {L(bullet)}}}\n")
            out.append("\\end{itemize}\n\\end{projectblock}\n\n")
    out.append("\\cvsection{Technical Skills}\n\\begin{itemize}\n")
    for label, items in (cv.get("skills") or {}).items():
        out.append(f"  \\item {{\\small\\textbf{{{L(label)}:}} {', '.join(L(i) for i in items)}.}}\n")
    out.append("\\end{itemize}\n\n\\end{document}\n")
    return "".join(out)


def tex_from_simple(cv):
    """Builds a Jake-style LaTeX CV from a simple dict (used for synthetic
    training CVs): {name, email, summary, experience:[{title, org, dates,
    location, bullets}], projects:[{name, stack, dates, bullets}],
    education:[{school, degree, dates, location}], skills:{label:[items]}}."""
    L = text_to_latex
    out = [JAKE_PREAMBLE,
           "\\begin{center}\n  \\textbf{\\Huge " + L(cv.get("name", "Student")) + "} \\\\\n  \\small " + L(cv.get("email", "student@example.com")) + "\n\\end{center}\n\n"]
    if cv.get("summary"):
        out.append("\\section{Summary}\n" + L(cv["summary"]) + "\n\n")
    out.append("\\section{Education}\n  \\resumeSubHeadingListStart\n")
    for e in cv.get("education", []):
        out.append(f"    \\resumeSubheading\n      {{{L(e.get('school',''))}}}{{{L(e.get('location',''))}}}\n      {{{L(e.get('degree',''))}}}{{{L(e.get('dates',''))}}}\n")
    out.append("  \\resumeSubHeadingListEnd\n\n")
    out.append("\\section{Experience}\n  \\resumeSubHeadingListStart\n")
    for e in cv.get("experience", []):
        out.append(f"    \\resumeSubheading\n      {{{L(e.get('title',''))}}}{{{L(e.get('dates',''))}}}\n      {{{L(e.get('org',''))}}}{{{L(e.get('location',''))}}}\n      \\resumeItemListStart\n")
        for b in e.get("bullets", []):
            out.append(f"        \\resumeItem{{{L(b)}}}\n")
        out.append("      \\resumeItemListEnd\n")
    out.append("  \\resumeSubHeadingListEnd\n\n")
    out.append("\\section{Projects}\n  \\resumeSubHeadingListStart\n")
    for p in cv.get("projects", []):
        out.append(f"    \\resumeProjectHeading\n      {{\\textbf{{{L(p.get('name',''))}}} $|$ \\emph{{{L(p.get('stack',''))}}}}}{{{L(p.get('dates',''))}}}\n      \\resumeItemListStart\n")
        for b in p.get("bullets", []):
            out.append(f"        \\resumeItem{{{L(b)}}}\n")
        out.append("      \\resumeItemListEnd\n")
    out.append("  \\resumeSubHeadingListEnd\n\n")
    out.append("\\section{Technical Skills}\n \\begin{itemize}[leftmargin=0.15in, label={}]\n    \\small{\\item{\n")
    for label, items in (cv.get("skills") or {}).items():
        out.append(f"     \\textbf{{{L(label)}}}{{: {', '.join(L(i) for i in items)}}} \\\\\n")
    out.append("    }}\n \\end{itemize}\n\n\\end{document}\n")
    return "".join(out)


if __name__ == "__main__":
    import sys
    f = parse_master(open(sys.argv[1], encoding="utf-8").read())
    print(master_view(f))
