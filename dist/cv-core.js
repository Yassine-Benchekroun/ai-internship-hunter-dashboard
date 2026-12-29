// CV Studio core: the CV form, prompt, JSON schema and fact guard.
// Line-by-line port of training/cvtailor.py (the Colab notebook uses that
// file), so the model sees exactly the same prompt in training and in use.
// Runs in the browser (window.AIH_cvCore) and in Node (globalThis.AIH_cvCore).
(function (root) {
  'use strict';

  var FORM_VERSION = 1;
  var ENTRY_MACROS = {
    resumeSubheading: 4, resumeSubHeading: 4, resumeSubSubheading: 2,
    resumeProjectHeading: 2, resumeEntry: 4, resumeTrioHeading: 3,
    resumeQuadHeading: 4, cventry: 6, cvevent: 4, cvproject: 3,
    projectheading: 2, experienceheading: 4, cvheading: 4
  };
  var ITEM_MACROS = { resumeItem: 1, resumeSubItem: 2, cvitem: 1 };
  var LIST_END_SRC = '\\\\resumeItemListEnd|\\\\end\\{itemize\\}|\\\\end\\{enumerate\\}|\\\\resumeSubHeadingListEnd';
  var SECTION_SRC = '\\\\(?:section|cvsection|sectionTitle)\\*?\\s*\\{';
  var ROLE_PATTERNS = [
    ['summary', /summary|profile|objective|^about|profil|r[ée]sum[ée]|^professional$/],
    ['skills', /skill|technical|tools|competenc|comp[ée]tence|technolog|langages/],
    ['projects', /project|projet/],
    ['experience', /experience|exp[ée]rience|employment|work|internship|stage|research/],
    ['education', /education|formation|[ée]tudes|academic/]
  ];
  var SELECT_ROLES = { experience: 2, projects: 2 };
  var DEFAULT_MAX_BULLETS = 2;
  var CANDIDATE_EXTRA = 2;
  var CHARS_PER_LINE = 105;
  var HEAD_LINES = 2;
  var PROJECTS_ONLY_MAX = 3;
  var KEEP_GROUP_RE = /soft skills|^interests?$|^centres d'int|^spoken languages?$/i;
  var LANG_LABEL_RE = /^languages?$|^langues?$/i;
  var SPOKEN_RE = /\b(english|french|arabic|spanish|german|italian|chinese|portuguese|dutch|anglais|fran[cç]ais|arabe|espagnol|allemand|native|fluent|natif|courant|bilingual)\b/i;

  function keepGroup(label, items) {
    return KEEP_GROUP_RE.test(label) || (LANG_LABEL_RE.test(label) && SPOKEN_RE.test(items.join(' ')));
  }
  var STYLE_LEAD_SRC = '\\s*(?:\\\\(?:small|footnotesize|scriptsize|normalsize|large|Large|itshape|bfseries|rmfamily|sffamily)(?![A-Za-z])\\s*)*';
  var PAGE_BREAK_RE = /\\(?:newpage|clearpage|pagebreak)(?![A-Za-z])/g;

  function matchAt(src, s, pos) {
    var re = new RegExp(src, 'y');
    re.lastIndex = pos;
    return re.exec(s);
  }

  // ------------------------------------------------------------------
  // Low-level LaTeX scanning
  // ------------------------------------------------------------------

  function commentMask(s) {
    var mask = new Uint8Array(s.length);
    var i = 0, n = s.length;
    while (i < n) {
      var c = s[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '%') {
        var j = s.indexOf('\n', i);
        j = j < 0 ? n : j;
        for (var k = i; k < j; k++) mask[k] = 1;
        i = j; continue;
      }
      i++;
    }
    return mask;
  }

  function readGroup(s, i, openC, closeC) {
    openC = openC || '{'; closeC = closeC || '}';
    var depth = 0, n = s.length;
    while (i < n) {
      var c = s[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '%') { var j = s.indexOf('\n', i); i = j < 0 ? n : j; continue; }
      if (c === openC) depth++;
      else if (c === closeC) { depth--; if (depth === 0) return i + 1; }
      i++;
    }
    throw new Error('unbalanced braces near: ' + s.slice(Math.max(0, i - 60), i).slice(0, 60));
  }

  function skipWs(s, i) {
    while (i < s.length && ' \t\r\n'.indexOf(s[i]) >= 0) i++;
    return i;
  }

  function readArgs(s, i, count) {
    var spans = [], end = i;
    while (spans.length < count) {
      var j = skipWs(s, end);
      if (j < s.length && s[j] === '[' && !spans.length) { end = readGroup(s, j, '[', ']'); continue; }
      if (j >= s.length || s[j] !== '{') break;
      var k = readGroup(s, j);
      spans.push([j + 1, k - 1]);
      end = k;
    }
    return { spans: spans, end: end };
  }

  function escapeRe(x) { return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function findMacros(s, names, mask, start, end) {
    end = end == null ? s.length : end;
    var sorted = names.slice().sort(function (a, b) { return b.length - a.length; });
    var re = new RegExp('\\\\(' + sorted.map(escapeRe).join('|') + ')(?![A-Za-z])', 'g');
    re.lastIndex = start || 0;
    var out = [], m;
    while ((m = re.exec(s)) && m.index < end) {
      if (m.index + m[0].length > end) break;
      if (!mask[m.index]) out.push([m.index, m[1]]);
    }
    return out;
  }

  function lineStart(s, i) {
    var j = s.lastIndexOf('\n', i - 1);
    return j < 0 ? 0 : j + 1;
  }

  function firstUnmasked(re, s, mask, start, end) {
    var g = new RegExp(re.source, 'g');
    g.lastIndex = start;
    var m;
    while ((m = g.exec(s)) && m.index < end) {
      if (m.index + m[0].length > end) return null;
      if (!mask[m.index]) return m;
    }
    return null;
  }

  // ------------------------------------------------------------------
  // LaTeX <-> plain text
  // ------------------------------------------------------------------

  var SIMPLE = [['\\&', '&'], ['\\%', '%'], ['\\$', '$'], ['\\#', '#'], ['\\_', '_'],
    ['\\{', '{'], ['\\}', '}'], ['~', ' '], ['---', '—'], ['--', '–'],
    ['\\textasciitilde{}', '~'], ['\\textasciicircum{}', '^'], ['\\textbackslash{}', '\\']];

  function latexToText(s) {
    s = String(s);
    s = s.replace(/(?<!\\)%[^\n]*/g, '');
    s = s.replace(/\\href\s*\{[^{}]*\}\s*\{/g, '{');
    s = s.replace(/\\\\(\[[^\]]*\])?/g, ' ');
    SIMPLE.forEach(function (p) { s = s.split(p[0]).join(p[1]); });
    s = s.replace(/\\(?:begin|end)\s*\{[^{}]*\}(\[[^\]]*\])?/g, ' ');
    s = s.replace(/\\(?:vspace|hspace)\*?\s*\{[^{}]*\}/g, ' ');
    s = s.replace(/\\[A-Za-z]+\*?(\[[^\]]*\])?/g, ' ');
    s = s.replace(/[{}$]/g, '');
    return s.replace(/\s+/g, ' ').trim();
  }

  function textToLatex(s) {
    s = String(s).replace(/\s+/g, ' ').trim();
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var c = s[i];
      if (c === '\\') out += '\\textbackslash{}';
      else if ('&%$#_{}'.indexOf(c) >= 0) out += '\\' + c;
      else if (c === '~') out += '\\textasciitilde{}';
      else if (c === '^') out += '\\textasciicircum{}';
      else out += c;
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Parse the master CV into a form
  // ------------------------------------------------------------------

  function detectRole(title) {
    var t = latexToText(title).toLowerCase();
    for (var i = 0; i < ROLE_PATTERNS.length; i++) if (ROLE_PATTERNS[i][1].test(t)) return ROLE_PATTERNS[i][0];
    return 'other';
  }

  function parseBullets(raw, mask, start, end) {
    var found = [];
    findMacros(raw, Object.keys(ITEM_MACROS).concat(['item']), mask, start, end).forEach(function (hit) {
      var pos = hit[0], name = hit[1];
      if (name === 'item') {
        var j = pos + 5;
        if (j < raw.length && raw[j] === '[') j = readGroup(raw, j, '[', ']');
        var k = skipWs(raw, j);
        if (k < raw.length && raw[k] === '{') {
          var close = readGroup(raw, k);
          found.push([pos, k + 1, close - 1, close]);
        } else {
          found.push([pos, j, null, null]);
        }
      } else {
        var r = readArgs(raw, pos + name.length + 1, ITEM_MACROS[name]);
        if (r.spans.length !== ITEM_MACROS[name]) return;
        var last = r.spans[r.spans.length - 1];
        found.push([pos, last[0], last[1], r.end]);
      }
    });
    var flat = [];
    found.forEach(function (f) {
      var prev = flat[flat.length - 1];
      if (prev && prev[3] !== null && f[0] < prev[3]) return;
      flat.push(f);
    });
    return flat.map(function (f, idx) {
      var pos = f[0], a = f[1], b = f[2], after = f[3];
      if (b === null) {
        var limit = idx + 1 < flat.length ? flat[idx + 1][0] : end;
        var m = firstUnmasked(new RegExp(LIST_END_SRC), raw, mask, a, limit);
        var stop = m ? m.index : limit;
        b = a + raw.slice(a, stop).replace(/\s+$/, '').length;
        while (a < b && ' \t\r\n'.indexOf(raw[a]) >= 0) a++;
        after = b;
      }
      return { pos: pos, a: a, b: b, after: after };
    });
  }

  function splitEntry(raw, mask, start, end, isLast) {
    var bullets = parseBullets(raw, mask, start, end);
    if (!bullets.length) return { head: raw.slice(start, end), bullets: [], post: '', tail: '' };
    var first = Math.max(lineStart(raw, bullets[0].pos), start);
    var out = [], prev = first;
    bullets.forEach(function (b) {
      var stop = b.after;
      var nl = raw.indexOf('\n', stop);
      if (nl >= 0 && nl < end && raw.slice(stop, nl).trim() === '') stop = nl + 1;
      out.push({ prefix: raw.slice(prev, b.a), text: raw.slice(b.a, b.b), suffix: raw.slice(b.b, stop) });
      prev = stop;
    });
    var postEnd = end;
    if (isLast) {
      var m = firstUnmasked(new RegExp(LIST_END_SRC), raw, mask, prev, end);
      if (m) {
        var nl2 = raw.indexOf('\n', m.index + m[0].length);
        postEnd = nl2 < 0 || nl2 >= end ? end : nl2 + 1;
      }
    }
    return { head: raw.slice(start, first), bullets: out, post: raw.slice(prev, postEnd), tail: raw.slice(postEnd, end) };
  }

  function splitItems(s) {
    var items = [], depth = 0, cur = '', i = 0;
    while (i < s.length) {
      var c = s[i];
      if (c === '\\' && i + 1 < s.length) { cur += s.slice(i, i + 2); i += 2; continue; }
      if ('({['.indexOf(c) >= 0) depth++;
      else if (')}]'.indexOf(c) >= 0) depth = Math.max(0, depth - 1);
      if (c === ',' && depth === 0) { items.push(cur.trim()); cur = ''; }
      else cur += c;
      i++;
    }
    items.push(cur.trim());
    return items.filter(Boolean);
  }

  function parseSkills(body) {
    var groups = [];
    var mask = commentMask(body);
    var re = /\\textbf\s*\{/g, m;
    while ((m = re.exec(body))) {
      if (mask[m.index]) continue;
      var labEnd = readGroup(body, m.index + m[0].length - 1);
      var label = latexToText(body.slice(m.index + m[0].length, labEnd - 1)).replace(/:+$/, '').trim();
      var j = labEnd, k = skipWs(body, j), a, b;
      if (k < body.length && body[k] === '{') {
        var close = readGroup(body, k);
        var lead = /^\s*:?\s*/.exec(body.slice(k + 1, close - 1));
        a = k + 1 + lead[0].length; b = close - 1;
      } else {
        var lead2 = /^\s*:?\s*/.exec(body.slice(j));
        a = j + lead2[0].length;
        var stop = body.length;
        [/\\\\/, /\n/, /\}/, /\\item/, /\\textbf/].forEach(function (p) {
          var hit = p.exec(body.slice(a));
          if (hit) stop = Math.min(stop, a + hit.index);
        });
        b = a + body.slice(a, stop).replace(/\s+$/, '').length;
      }
      if (body.slice(a, b).endsWith('.')) b -= 1;
      var items = splitItems(body.slice(a, b));
      if (label && items.length) groups.push({ label: label, a: a, b: b, items: items });
    }
    return groups;
  }

  function parseTextFields(tex, mask, start, end, secId) {
    var fields = [], prev = start;
    parseBullets(tex, mask, start, end).forEach(function (b) {
      var a = matchAt(STYLE_LEAD_SRC, tex, b.a);
      a = b.a + (a ? a[0].length : 0);
      var label = '';
      var m = matchAt('\\\\textbf\\s*\\{', tex, a);
      if (m) {
        var close = readGroup(tex, a + m[0].length - 1);
        label = latexToText(tex.slice(a + m[0].length, close - 1)).replace(/:+$/, '').trim();
        a = skipWs(tex, close);
      }
      fields.push({ id: secId + '-' + (fields.length + 1), label: label, before: tex.slice(prev, a), text: tex.slice(a, b.b) });
      prev = b.b;
    });
    if (!fields.length) {
      var body = tex.slice(start, end);
      var a2 = start + (body.length - body.replace(/^\s+/, '').length);
      var b2 = start + body.replace(/\s+$/, '').length;
      fields.push({ id: secId + '-1', label: '', before: tex.slice(start, a2), text: tex.slice(a2, b2) });
      prev = b2;
    }
    return { fields: fields, tail: tex.slice(prev, end) };
  }

  function absorbWrappers(section) {
    var ents = section.entries;
    var m = /\\begin\{([A-Za-z*]+)\}[^\n]*\n?[ \t]*$/.exec(section.head);
    if (!m) return;
    var env = escapeRe(m[1]);
    var beginRe = new RegExp('\\\\begin\\{' + env + '\\}', 'g');
    var endRe = new RegExp('^\\s*\\\\end\\{' + env + '\\}[^\\n]*\\n?');
    var moves = [];
    for (var i = 0; i < ents.length - 1; i++) {
      var hits = ents[i].post.match(beginRe);
      if (!hits) return;
      moves.push(lineStart(ents[i].post, ents[i].post.lastIndexOf(hits[hits.length - 1])));
    }
    var lastEnd = endRe.exec(section.tail);
    if (!lastEnd) return;
    var cut = lineStart(section.head, m.index);
    ents[0].head = section.head.slice(cut) + ents[0].head;
    section.head = section.head.slice(0, cut);
    moves.forEach(function (at, k) {
      ents[k + 1].head = ents[k].post.slice(at) + ents[k + 1].head;
      ents[k].post = ents[k].post.slice(0, at);
    });
    ents[ents.length - 1].post += section.tail.slice(0, lastEnd[0].length);
    section.tail = section.tail.slice(lastEnd[0].length);
  }

  function parseMaster(tex) {
    tex = String(tex).replace(/\r\n/g, '\n');
    var mask = commentMask(tex);
    var beginDoc = 0, bd = /\\begin\{document\}/g;
    while ((m = bd.exec(tex))) if (!mask[m.index]) { beginDoc = m.index + m[0].length; break; }
    var starts = [], m, re = new RegExp(SECTION_SRC, 'g');
    re.lastIndex = beginDoc;
    while ((m = re.exec(tex))) if (!mask[m.index]) starts.push(m.index);
    var endDoc = tex.length, re2 = /\\end\{document\}/g;
    while ((m = re2.exec(tex))) if (!mask[m.index]) { endDoc = m.index; break; }
    if (!starts.length) throw new Error('No \\section{...} found. Is this the full CV file?');
    var form = { version: FORM_VERSION, preamble: tex.slice(0, starts[0]), postamble: tex.slice(endDoc), sections: [] };
    var counters = {};
    starts.forEach(function (s0, si) {
      var s1 = si + 1 < starts.length ? starts[si + 1] : endDoc;
      var brace = tex.indexOf('{', s0);
      var titleEnd = readGroup(tex, brace);
      var title = latexToText(tex.slice(brace + 1, titleEnd - 1));
      var role = detectRole(title);
      counters[role] = (counters[role] || 0) + 1;
      var secId = counters[role] === 1 ? role : role + counters[role];
      var section = { id: secId, title: title, role: role };
      var entries = findMacros(tex, Object.keys(ENTRY_MACROS), mask, titleEnd, s1).map(function (hit) {
        var ls = lineStart(tex, hit[0]);
        return [ls >= titleEnd && tex.slice(ls, hit[0]).trim() === '' ? ls : hit[0], hit[1], hit[0]];
      });
      var body = tex.slice(titleEnd, s1);
      if (role === 'summary') {
        var tf = parseTextFields(tex, mask, titleEnd, s1, secId);
        Object.assign(section, { kind: 'text', tailor: 'rewrite', head: tex.slice(s0, titleEnd), fields: tf.fields, tail: tf.tail });
      } else if (role === 'skills' && parseSkills(body).length) {
        var groups = parseSkills(body), prev = 0, outGroups = [];
        groups.forEach(function (g, gi) {
          outGroups.push({ id: secId + '-' + (gi + 1), label: g.label, items: g.items, keep: keepGroup(g.label, g.items), before: body.slice(prev, g.a) });
          prev = g.b;
        });
        Object.assign(section, { kind: 'skills', tailor: 'reorder', head: tex.slice(s0, titleEnd), groups: outGroups, tail: body.slice(prev) });
      } else if (entries.length) {
        var head = tex.slice(s0, entries[0][0]), outEntries = [], tail = '';
        entries.forEach(function (en, ei) {
          var pos = en[0], name = en[1], mpos = en[2];
          var nxt = ei + 1 < entries.length ? entries[ei + 1][0] : s1;
          var ra = readArgs(tex, mpos + name.length + 1, ENTRY_MACROS[name]);
          var args = ra.spans.map(function (sp) { return latexToText(tex.slice(sp[0], sp[1])); });
          var isLast = ei + 1 === entries.length;
          var sp = splitEntry(tex, mask, pos, nxt, isLast);
          var extra = sp.tail;
          if (isLast && !sp.bullets.length) {
            var nl = tex.indexOf('\n', ra.end);
            var cut = nl < 0 || nl >= nxt ? nxt : nl + 1;
            sp.head = tex.slice(pos, cut); extra = tex.slice(cut, nxt);
          }
          if (isLast) tail = extra;
          outEntries.push({ id: secId + '-' + (ei + 1), macro: name, fields: args, head: sp.head, bullets: sp.bullets, post: sp.post });
        });
        Object.assign(section, {
          kind: 'entries', tailor: SELECT_ROLES[role] ? 'select' : 'keep',
          max_entries: SELECT_ROLES[role] || outEntries.length, max_bullets: DEFAULT_MAX_BULLETS,
          head: head, entries: outEntries, tail: tail
        });
        absorbWrappers(section);
      } else {
        Object.assign(section, { kind: 'raw', tailor: 'keep', raw: tex.slice(s0, s1) });
      }
      form.sections.push(section);
    });
    if (!form.sections.some(function (x) { return x.kind === 'entries' && x.role === 'experience'; })) {
      form.sections.forEach(function (x) { if (x.kind === 'entries' && x.role === 'projects') x.max_entries = PROJECTS_ONLY_MAX; });
    }
    return form;
  }

  function render(form) {
    var out = [form.preamble];
    form.sections.forEach(function (s) {
      if (s.hidden) return;
      if (s.kind === 'raw') out.push(s.raw);
      else if (s.kind === 'text') out.push(s.head + s.fields.map(function (f) { return f.before + f.text; }).join('') + s.tail);
      else if (s.kind === 'skills') {
        out.push(s.head);
        s.groups.forEach(function (g) { out.push(g.before + g.items.join(', ')); });
        out.push(s.tail);
      } else if (s.kind === 'entries') {
        if (!s.entries.length) return;
        out.push(s.head);
        s.entries.forEach(function (e) {
          out.push(e.head);
          e.bullets.forEach(function (b) { out.push(b.prefix + b.text + b.suffix); });
          out.push(e.post);
        });
        out.push(s.tail);
      }
    });
    out.push(form.postamble);
    return out.join('');
  }

  // ------------------------------------------------------------------
  // What the model sees and must answer
  // ------------------------------------------------------------------

  var SYSTEM_PROMPT = [
    "You tailor a student's CV to one job or research opportunity.",
    'Rules:',
    '1. Use only facts written in the MASTER CV. Never add a tool, skill, number, employer, title, date or result that the CV does not state for that entry.',
    '2. For each section marked SELECT, list the entries relevant to the job (at most the candidate limit shown), most relevant first, each with a relevance score from 0 to 10.',
    '3. For each listed entry, list its relevant bullets by number, most relevant first, each with a score from 0 to 10. You may reword a bullet so it uses the job\'s vocabulary, but it must say the same thing. Keep it short.',
    '4. Rewrite each summary field in at most 2 sentences, using only facts from the CV, aimed at this job.',
    '5. List only the skills groups that matter for this job (groups you leave out may be removed to fit the page). For each, list the group\'s items that matter most, most relevant first. Only use items already in that group.',
    '6. The tailored CV must fit on ONE page. An optimizer keeps the highest-scoring entries and bullets that fit, so score honestly and keep skills lists short.',
    '7. Write in the language of the MASTER CV. Answer with JSON only.'
  ].join('\n');

  function masterView(form) {
    var lines = [];
    form.sections.forEach(function (s) {
      if (s.hidden) return;
      if (s.kind === 'text') {
        lines.push('## SUMMARY (rewrite each field)');
        s.fields.forEach(function (f) { lines.push('[' + f.id + '] ' + (f.label ? f.label + ': ' : '') + latexToText(f.text)); });
      }
      else if (s.kind === 'skills') {
        lines.push('## SKILLS: ' + s.title + ' (reorder and pick)');
        s.groups.forEach(function (g) { if (!g.keep) lines.push('[' + g.id + '] ' + g.label + ': ' + g.items.map(latexToText).join(', ')); });
      } else if (s.kind === 'entries' && s.tailor === 'select') {
        lines.push('## SELECT ' + s.title + ' (list at most ' + (s.max_entries + CANDIDATE_EXTRA) + ' candidates; the CV keeps at most ' + s.max_entries + ' entries, ' + s.max_bullets + ' bullets each)');
        s.entries.forEach(function (e) {
          lines.push('[' + e.id + '] ' + e.fields.filter(Boolean).join(' | '));
          e.bullets.forEach(function (b, i) { lines.push('  ' + i + '. ' + latexToText(b.text)); });
        });
      } else if (s.kind === 'entries') {
        lines.push('## ' + s.title + ' (kept as is, context only)');
        s.entries.forEach(function (e) { lines.push('- ' + e.fields.filter(Boolean).join(' | ')); });
      } else {
        var body = s.raw, brace = body.indexOf('{');
        var txt = brace >= 0 ? latexToText(body.slice(readGroup(body, brace))) : latexToText(body);
        lines.push('## ' + s.title + ' (kept as is, context only)\n' + txt.slice(0, 600));
      }
    });
    return lines.join('\n');
  }

  function jobText(opp, limit) {
    limit = limit || 3000;
    var parts = [];
    [['position', 'Position'], ['organization', 'Organization'], ['research_area', 'Research area'], ['opportunity_type', 'Type']].forEach(function (p) {
      if (opp[p[0]]) parts.push(p[1] + ': ' + opp[p[0]]);
    });
    var place = [opp.city, opp.country].filter(Boolean).join(', ');
    if (place) parts.push('Location: ' + place);
    var req = opp.requirements;
    if (Array.isArray(req) && req.length) parts.push('Requirements: ' + req.map(String).join(' | ').slice(0, 1500));
    else if (req && typeof req === 'object' && !Array.isArray(req) && Object.keys(req).length) parts.push('Requirements: ' + pyJson(req).slice(0, 1500));
    if (opp.description) parts.push('Description: ' + String(opp.description).replace(/\s+/g, ' ').slice(0, limit));
    return parts.join('\n');
  }

  // json.dumps(ensure_ascii=False) spacing, for parity with the notebook.
  function pyJson(v) {
    if (Array.isArray(v)) return '[' + v.map(pyJson).join(', ') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).map(function (k) { return JSON.stringify(k) + ': ' + pyJson(v[k]); }).join(', ') + '}';
    return JSON.stringify(v);
  }

  function buildMessages(form, opp) {
    var user = 'MASTER CV\n' + masterView(form) + '\n\nJOB\n' + jobText(opp) + '\n\nReturn the JSON plan.';
    return [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: user }];
  }

  // Caps keep a looping model from writing forever: the JSON grammar must
  // close each string and list in time. Texts one character over the fact
  // guard's limits are reverted to the original.
  var SUMMARY_MAX = 600, BULLET_MAX = 400, SKILL_MAX = 120;

  function planSchema(form) {
    var entryIds = [], groupIds = [], summaryIds = [], entryCap = 0, bulletCap = 1, itemCap = 1;
    form.sections.forEach(function (s) {
      if (s.kind === 'entries' && s.tailor === 'select') {
        entryCap += s.max_entries + CANDIDATE_EXTRA;
        s.entries.forEach(function (e) { entryIds.push(e.id); bulletCap = Math.max(bulletCap, e.bullets.length); });
      }
      if (s.kind === 'skills') s.groups.forEach(function (g) { if (!g.keep) { groupIds.push(g.id); itemCap = Math.max(itemCap, g.items.length); } });
      if (s.kind === 'text' && !s.hidden) s.fields.forEach(function (f) { summaryIds.push(f.id); });
    });
    var props = {};
    if (summaryIds.length) {
      var sp = {};
      summaryIds.forEach(function (id) { sp[id] = { type: 'string', maxLength: SUMMARY_MAX + 1 }; });
      props.summary = { type: 'object', additionalProperties: false, required: summaryIds, properties: sp };
    }
    props.entries = { type: 'array', maxItems: Math.max(1, entryCap), items: {
      type: 'object', additionalProperties: false, required: ['id', 'score', 'bullets'],
      properties: {
        id: { type: 'string', enum: entryIds.length ? entryIds : ['none'] },
        score: { type: 'integer', minimum: 0, maximum: 10 },
        bullets: { type: 'array', maxItems: bulletCap, items: {
          type: 'object', additionalProperties: false, required: ['n', 'score', 'text'],
          properties: { n: { type: 'integer', minimum: 0, maximum: bulletCap - 1 }, score: { type: 'integer', minimum: 0, maximum: 10 },
            text: { type: 'string', maxLength: BULLET_MAX + 1 } } } } } } };
    var required = (summaryIds.length ? ['summary'] : []).concat(['entries']);
    if (groupIds.length) {
      props.skills = { type: 'array', maxItems: groupIds.length, items: {
        type: 'object', additionalProperties: false, required: ['group', 'items'],
        properties: { group: { type: 'string', enum: groupIds }, items: { type: 'array', maxItems: itemCap, items: { type: 'string', maxLength: SKILL_MAX } } } } };
      required.push('skills');
    }
    return { type: 'object', additionalProperties: false, required: required, properties: props };
  }

  // ------------------------------------------------------------------
  // Fact guard and plan application
  // ------------------------------------------------------------------

  var NUM_SRC = '\\d+(?:[.,]\\d+)*';
  var TOKEN_RE = /[A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9+#./-]*[A-Za-zÀ-ÿ0-9+#]|[A-Za-zÀ-ÿ]/g;

  function normNum(x) { return x.replace(/[.,]/g, ''); }
  function nums(text) { return (String(text).match(new RegExp(NUM_SRC, 'g')) || []).map(normNum); }
  function isUpper(ch) { return ch !== ch.toLowerCase() && ch === ch.toUpperCase(); }

  function riskyTerms(text) {
    var terms = new Set(nums(text));
    var m, re = new RegExp(TOKEN_RE.source, 'g');
    while ((m = re.exec(text))) {
      var tok = m[0].replace(/\.+$/, '');
      if (new RegExp('^' + NUM_SRC + '$').test(tok)) continue;
      var before = text.slice(0, m.index).replace(/\s+$/, '');
      var sentenceStart = !before || '.!?:;(•-–—'.indexOf(before[before.length - 1]) >= 0;
      var rest = tok.slice(1);
      if (/\d/.test(tok) || /[+#/]/.test(tok) || rest.split('').some(isUpper) || (isUpper(tok[0]) && !sentenceStart)) terms.add(tok);
    }
    return Array.from(terms).sort();
  }

  function unsupported(text, allowedText) {
    var allowed = allowedText.toLowerCase();
    var allowedNums = new Set(nums(allowedText));
    return riskyTerms(text).filter(function (t) {
      if (/^\d+$/.test(t)) return !allowedNums.has(t);
      return !new RegExp('(?<![A-Za-z0-9])' + escapeRe(t.toLowerCase()) + '(?![A-Za-z0-9])').test(allowed);
    });
  }

  function formText(form) {
    return latexToText(render(form).slice(form.preamble.length)) + ' ' + latexToText(form.preamble);
  }

  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  function squash(s) { return String(s).replace(/\s+/g, ' '); }

  // Python's round(): halves go to the even neighbour.
  function roundEven(x) {
    var r = Math.round(x);
    return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
  }

  function score(value, rank) {
    if (typeof value !== 'number' || !isFinite(value)) return Math.max(0, 10 - rank);
    return Math.min(10, Math.max(0, roundEven(value)));
  }

  function lineCount(text) { return Math.max(1, Math.ceil(latexToText(text).length / CHARS_PER_LINE)); }

  // Operations-research step: a multiple-choice knapsack. For each candidate
  // entry, leave it out or keep its k best bullets; maximise the relevance
  // scores within the per-section limits and a line budget (null = none).
  // Exact search, so the same input always gives the same CV.
  function optimize(form, budget) {
    var out = clone(form);
    var sections = out.sections.filter(function (s) { return s.kind === 'entries' && s.tailor === 'select' && !s.hidden; });
    var minimum = sections.length === 1 ? 2 : 1;
    var items = [];
    sections.forEach(function (s, si) {
      s.entries.forEach(function (e) {
        var order = e.bullets.map(function (_, i) { return i; }).sort(function (a, b) {
          return ((e.bullets[b].score || 0) - (e.bullets[a].score || 0)) || a - b;
        });
        var opts = [];
        var ks = [];
        if (order.length) for (var k = 1; k <= Math.min(s.max_bullets, order.length); k++) ks.push(k); else ks.push(0);
        ks.forEach(function (k) {
          var picks = order.slice(0, k);
          var value = 3 * (e.score || 0) + picks.reduce(function (t, i) { return t + (e.bullets[i].score || 0); }, 0) + 1;
          var cost = HEAD_LINES + picks.reduce(function (t, i) { return t + lineCount(e.bullets[i].text); }, 0);
          opts.push([value, cost, picks]);
        });
        items.push([si, e, opts]);
      });
    });
    var limit = budget == null ? Infinity : budget;
    var best = { value: -1, cost: 0, choice: null };
    var counts = sections.map(function () { return 0; });
    var need = sections.map(function (s) { return Math.min(minimum, s.entries.length); });
    var remaining = sections.map(function (_, si) { return items.filter(function (it) { return it[0] === si; }).length; });
    var choice = [];
    function dfs(i, value, cost) {
      if (i === items.length) {
        if (counts.every(function (c, k) { return c >= need[k]; }) &&
            (value > best.value || (value === best.value && cost < best.cost))) best = { value: value, cost: cost, choice: choice.slice() };
        return;
      }
      var si = items[i][0], opts = items[i][2];
      remaining[si]--;
      opts.forEach(function (opt) {
        if (counts[si] < sections[si].max_entries && cost + opt[1] <= limit) {
          counts[si]++; choice.push(opt[2]);
          dfs(i + 1, value + opt[0], cost + opt[1]);
          choice.pop(); counts[si]--;
        }
      });
      if (counts[si] + remaining[si] >= need[si]) { choice.push(null); dfs(i + 1, value, cost); choice.pop(); }
      remaining[si]++;
    }
    dfs(0, 0, 0);
    if (!best.choice) return null;
    sections.forEach(function (s, si) {
      var kept = [];
      items.forEach(function (it, idx) {
        var picks = best.choice[idx];
        if (it[0] === si && picks !== null) {
          var ne = Object.assign({}, it[1]);
          ne.bullets = picks.map(function (i) { return it[1].bullets[i]; });
          kept.push(ne);
        }
      });
      kept.sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
      s.entries = kept;
    });
    return { form: out, cost: best.cost, value: best.value };
  }

  function applyPlan(form, plan) {
    var out = clone(form);
    var report = { dropped: [], reverted: [], fallbacks: [] };
    plan = plan && typeof plan === 'object' && !Array.isArray(plan) ? plan : {};
    var allText = formText(form);

    var summary = plan.summary && typeof plan.summary === 'object' && !Array.isArray(plan.summary) ? plan.summary : {};
    out.sections.forEach(function (s) {
      if (s.kind !== 'text') return;
      s.fields.forEach(function (f) {
        var nw = Object.prototype.hasOwnProperty.call(summary, f.id) ? summary[f.id] : null;
        if (typeof nw !== 'string' || !nw.trim()) return;
        nw = nw.trim();
        var bad = unsupported(nw, allText);
        if (bad.length || nw.length > SUMMARY_MAX) report.reverted.push({ field: f.id, unsupported: bad.length ? bad : ['too_long'] });
        else if (squash(nw) !== latexToText(f.text)) f.text = restyle(f.text, nw);
      });
    });

    var byId = {};
    out.sections.forEach(function (s) {
      if (s.kind === 'entries' && s.tailor === 'select') s.entries.forEach(function (e) { byId[e.id] = [s, e]; });
    });
    var picked = {};
    (Array.isArray(plan.entries) ? plan.entries : []).forEach(function (item) {
      if (!item || typeof item !== 'object' || !byId[item.id]) {
        report.dropped.push({ entry: item && typeof item === 'object' ? (item.id === undefined ? null : item.id) : null, why: 'unknown_id' });
        return;
      }
      var s = byId[item.id][0], e = byId[item.id][1];
      var lst = picked[s.id] = picked[s.id] || [];
      if (lst.some(function (x) { return x[0].id === e.id; })) return;
      if (lst.length >= s.max_entries + CANDIDATE_EXTRA) { report.dropped.push({ entry: e.id, why: 'over_limit' }); return; }
      lst.push([e, Array.isArray(item.bullets) ? item.bullets : [], score(item.score, lst.length)]);
    });
    out.sections.forEach(function (s) {
      if (!(s.kind === 'entries' && s.tailor === 'select')) return;
      var chosen = picked[s.id];
      if (!chosen || !chosen.length) {
        report.fallbacks.push({ section: s.id, why: 'no_entries_picked' });
        chosen = s.entries.slice(0, s.max_entries).map(function (e, i) { return [e, null, score(null, i)]; });
      }
      s.entries = chosen.map(function (pair) {
        var e = pair[0], bullets = pair[1];
        var ne = Object.assign({}, e);
        ne.score = pair[2];
        var allowed = latexToText(e.head + e.bullets.map(function (b) { return b.text; }).join(' ')) + ' ' + e.fields.join(' ');
        var seen = new Set(), kept = [];
        for (var i = 0; bullets && i < bullets.length; i++) {
          var b = bullets[i];
          var n = b && typeof b === 'object' ? b.n : null;
          if (!Number.isInteger(n) || n < 0 || n >= e.bullets.length || seen.has(n)) {
            report.dropped.push({ entry: e.id, bullet: n === undefined ? null : n, why: 'unknown_bullet' });
            continue;
          }
          seen.add(n);
          var orig = e.bullets[n], nb = Object.assign({}, orig);
          nb.score = score(b.score, kept.length);
          var nw = String(b.text || '').trim();
          if (nw && squash(nw) !== latexToText(orig.text)) {
            var bad = unsupported(nw, allowed);
            if (bad.length || nw.length > BULLET_MAX) report.reverted.push({ entry: e.id, bullet: n, unsupported: bad.length ? bad : ['too_long'] });
            else nb.text = restyle(orig.text, nw);
          }
          kept.push(nb);
        }
        if (!kept.length && e.bullets.length) {
          if (bullets) report.fallbacks.push({ entry: e.id, why: 'no_bullets_picked' });
          kept = e.bullets.slice(0, s.max_bullets).map(function (x, i) { return Object.assign({}, x, { score: score(null, i) }); });
        }
        ne.bullets = kept;
        return ne;
      });
    });

    var groups = {};
    out.sections.forEach(function (s) { if (s.kind === 'skills') s.groups.forEach(function (g) { groups[g.id] = g; }); });
    (Array.isArray(plan.skills) ? plan.skills : []).forEach(function (item) {
      if (!item || typeof item !== 'object' || !groups[item.group] || groups[item.group].keep) return;
      var g = groups[item.group], lookup = {};
      g.items.forEach(function (x) { lookup[latexToText(x).toLowerCase()] = x; });
      var chosen = [];
      (Array.isArray(item.items) ? item.items : []).forEach(function (name) {
        var raw = typeof name === 'string' ? lookup[latexToText(name).toLowerCase()] : undefined;
        if (raw === undefined) report.dropped.push({ skill: name, group: g.id, why: 'not_in_master' });
        else if (chosen.indexOf(raw) < 0) chosen.push(raw);
      });
      if (chosen.length) { g.items = chosen; g.picked = true; }
    });
    stripPageBreaks(out);
    return { form: out, report: report };
  }

  // ------------------------------------------------------------------
  // Job match (used by the worker after the model, not part of the
  // training port): the model's relevance scores are blended with how many
  // of the job's exact tools and skills each entry, bullet and skill shows.
  // Entries the model left out can come back when they match the job well,
  // and matched skills go first so they survive the one-page cut. Only
  // master CV content is selected or reordered; nothing is written.
  // ------------------------------------------------------------------

  // Each concept: the words that mean it, in English and French, normalized
  // (lower case, no accents). A plural s, es or x is accepted.
  var CONCEPTS = [
    ['python', ['python']], ['pandas', ['pandas']], ['numpy', ['numpy']],
    ['scikit-learn', ['scikit-learn', 'scikit learn', 'sklearn']],
    ['pytorch', ['pytorch']], ['tensorflow', ['tensorflow', 'keras']],
    ['sql', ['sql', 'postgresql', 'postgres', 'mysql', 'sqlite', 'pl/sql', 'pl/pgsql', 't-sql']],
    ['nosql', ['nosql', 'mongodb']],
    ['databases', ['database', 'databases', 'base de donnees', 'bases de donnees', 'bdd']],
    ['machine learning', ['machine learning', 'apprentissage automatique', 'ml', 'supervised', 'unsupervised', 'classification', 'regression', 'logistic regression', 'svm', 'random forest', 'xgboost', 'clustering', 'roc-auc', 'f1-score', 'confusion matrix', 'confusion matrices']],
    ['deep learning', ['deep learning', 'apprentissage profond', 'neural network', 'reseau de neurones', 'reseaux de neurones', 'cnn', 'pytorch', 'tensorflow']],
    ['ai', ['ai', 'ia', 'intelligence artificielle', 'artificial intelligence', 'llm', 'llms', 'genai', 'generative ai', 'ia generative']],
    ['computer vision', ['computer vision', 'vision par ordinateur', 'image processing', 'traitement d\'images', 'opencv', 'object detection']],
    ['nlp', ['nlp', 'natural language processing', 'traitement automatique du langage', 'text mining']],
    ['statistics', ['statistic', 'statistics', 'statistique', 'statistiques', 'statistical', 'probability', 'probabilite', 'probabilites', 'hypothesis testing']],
    ['data analysis', ['data analysis', 'analyse de donnees', 'analyses de donnees', 'exploratory', 'exploratoire', 'eda', 'data analytics']],
    ['data visualization', ['visualization', 'visualisation', 'dataviz', 'data viz', 'matplotlib', 'seaborn', 'plotly']],
    ['dashboards', ['dashboard', 'tableau de bord', 'tableaux de bord', 'power bi', 'streamlit', 'grafana', 'kibana']],
    ['power bi', ['power bi']],
    ['pipelines', ['pipeline', 'etl', 'elt', 'airflow']],
    ['automation', ['automation', 'automate', 'automated', 'automating', 'automatisation', 'automatiser', 'automatise', 'automatisee', 'github actions', 'ci/cd', 'cron']],
    ['git', ['git', 'github', 'gitlab']], ['docker', ['docker', 'kubernetes', 'container']],
    ['cloud', ['cloud', 'aws', 'azure', 'gcp', 'google cloud']],
    ['apis', ['api', 'rest api', 'restful', 'rest/json', 'fastapi', 'flask', 'django']],
    ['javascript', ['javascript', 'js']], ['typescript', ['typescript']], ['react', ['react', 'react.js']],
    ['node.js', ['node.js', 'nodejs']], ['html/css', ['html', 'css']], ['java', ['java']], ['c++', ['c++', 'cpp']],
    ['flutter', ['flutter', 'dart']], ['android', ['android', 'kotlin']], ['matlab', ['matlab', 'simulink']],
    ['excel', ['excel']], ['big data', ['big data', 'spark', 'pyspark', 'hadoop']], ['linux', ['linux']],
    ['security', ['cybersecurity', 'cybersecurite', 'cyber security', 'securite informatique', 'information security', 'ethical hacking', 'pentest', 'sqli']],
    ['networks', ['network protocols', 'networking', 'networks & protocols', 'reseaux informatiques']],
    ['iot', ['iot', 'embedded', 'embarque', 'embarques', 'arduino', 'raspberry pi']],
    ['agile', ['agile', 'scrum']], ['uml', ['uml']],
    ['optimization', ['optimization', 'optimisation', 'operations research', 'recherche operationnelle']],
    ['mathematics', ['mathematics', 'mathematiques', 'linear algebra', 'algebre lineaire', 'calculus']]
  ];
  // Broad terms that many jobs and CVs mention count half.
  var BROAD = { ai: true, pipelines: true, automation: true, databases: true, cloud: true, apis: true, git: true, mathematics: true, optimization: true };
  var UNLISTED_SCORE = 4, SKILL_GROUPS_PICKED = 4, MODEL_SHARE = 0.3;

  function normText(s) {
    return String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s+/g, ' ');
  }

  function termRe(form) {
    return new RegExp('(?<![a-z0-9])' + escapeRe(form) + '(?:s|es|x)?(?![a-z0-9])');
  }

  // Built-in concepts plus each skill and project tool of the master CV, so
  // a job naming one of them (e.g. "OpenCV", "Supabase") is matched too.
  function vocabulary(form) {
    var known = {}, out = CONCEPTS.map(function (c) {
      c[1].forEach(function (f) { known[f] = true; });
      return { id: c[0], weight: BROAD[c[0]] ? 0.5 : 1, res: c[1].map(termRe) };
    });
    function add(term) {
      var t = normText(latexToText(term)).replace(/\([^)]*\)/g, '').trim();
      if (t.length < 2 || t.length > 40 || known[t] || /^(and|et|the|les?|la)$/.test(t)) return;
      known[t] = true;
      out.push({ id: t, weight: 1, res: [termRe(t)] });
    }
    form.sections.forEach(function (s) {
      if (s.kind === 'skills') s.groups.forEach(function (g) { if (!g.keep) g.items.forEach(add); });
      if (s.kind === 'entries') s.entries.forEach(function (e) {
        e.fields.forEach(function (f) { if (/,/.test(f)) latexToText(f).split(/,\s*/).forEach(add); });
      });
    });
    return out;
  }

  function weighPlan(form, plan, opp, explain) {
    var p = plan && typeof plan === 'object' && !Array.isArray(plan) ? clone(plan) : {};
    var job = normText(jobText(opp || {}, 8000));
    var wanted = vocabulary(form).filter(function (c) { return c.res.some(function (r) { return r.test(job); }); });
    var report = { terms: wanted.length, added: [] };
    if (!wanted.length) return { plan: p, report: report };
    // The job's terms found in a text, and their weight (broad terms count half).
    function found(text) {
      var t = normText(latexToText(text)).replace(/sql injection/g, 'sqli');
      return wanted.filter(function (c) { return c.res.some(function (r) { return r.test(t); }); });
    }
    function weight(list) { return list.reduce(function (t, c) { return t + c.weight; }, 0); }
    function clamp(x) { return Math.min(10, Math.max(0, Math.round(x))); }
    // Matching this much of the job counts as a full match.
    var need = Math.max(3, Math.min(8, Math.ceil(weight(wanted) / 2)));
    var modelEntries = {};
    (Array.isArray(p.entries) ? p.entries : []).forEach(function (m) {
      if (m && typeof m === 'object' && typeof m.id === 'string' && !modelEntries[m.id]) modelEntries[m.id] = m;
    });

    var entries = [];
    form.sections.forEach(function (s) {
      if (!(s.kind === 'entries' && s.tailor === 'select') || s.hidden) return;
      var cands = s.entries.map(function (e, idx) {
        var m = modelEntries[e.id];
        var text = e.head + ' ' + e.fields.join(' ') + ' ' + e.bullets.map(function (b) { return b.text; }).join(' ');
        var ms = m && typeof m.score === 'number' && isFinite(m.score) ? m.score : UNLISTED_SCORE;
        var mb = m && Array.isArray(m.bullets) ? m.bullets : [];
        var bullets = e.bullets.map(function (b, n) {
          var mbb = mb.filter(function (x) { return x && typeof x === 'object' && x.n === n; })[0];
          var bs = mbb && typeof mbb.score === 'number' && isFinite(mbb.score) ? mbb.score : UNLISTED_SCORE;
          return { n: n, score: clamp(MODEL_SHARE * bs + (1 - MODEL_SHARE) * Math.min(10, 2 + 3 * weight(found(b.text)))), text: mbb && typeof mbb.text === 'string' ? mbb.text : '' };
        }).sort(function (a, b) { return (b.score - a.score) || a.n - b.n; });
        var matches = found(text);
        if (explain) (report.why = report.why || {})[e.id] = matches.map(function (c) { return c.id; });
        // An entry the model left out comes back only if it shows something the job asks for.
        if (!m && !matches.length) return null;
        return { idx: idx, listed: Boolean(m), entry: { id: e.id, score: clamp(MODEL_SHARE * ms + (1 - MODEL_SHARE) * Math.min(10, 10 * weight(matches) / need)), bullets: bullets } };
      }).filter(Boolean);
      cands.sort(function (a, b) { return (b.entry.score - a.entry.score) || (Number(b.listed) - Number(a.listed)) || a.idx - b.idx; });
      cands.slice(0, s.max_entries + CANDIDATE_EXTRA).forEach(function (c) {
        entries.push(c.entry);
        if (!c.listed) report.added.push(c.entry.id);
      });
    });
    p.entries = entries;

    // Skills: the groups that together cover most of the job's terms are
    // picked (greedy cover), with their matching items first. The others
    // stay unpicked, so the one-page cut removes them first.
    var modelSkills = {};
    (Array.isArray(p.skills) ? p.skills : []).forEach(function (m) {
      if (m && typeof m === 'object' && typeof m.group === 'string' && Array.isArray(m.items) && !modelSkills[m.group]) modelSkills[m.group] = m;
    });
    var groups = [], unmatched = [];
    form.sections.forEach(function (s) {
      if (s.kind !== 'skills') return;
      s.groups.forEach(function (g) {
        if (g.keep) return;
        var m = modelSkills[g.id], terms = [];
        var good = g.items.filter(function (x) {
          var f = found(x);
          f.forEach(function (c) { if (terms.indexOf(c) < 0) terms.push(c); });
          return f.length > 0;
        }).map(latexToText);
        if (!terms.length) { if (m) unmatched.push(m); return; }
        var rest = (m ? m.items.filter(function (x) { return typeof x === 'string'; }) : g.items.map(latexToText))
          .filter(function (x) { return good.map(normText).indexOf(normText(x)) < 0; });
        groups.push({ terms: terms, label: found(g.label).length, order: groups.length, pick: { group: g.id, items: good.concat(rest) } });
      });
    });
    var covered = [], picked = [];
    while (picked.length < SKILL_GROUPS_PICKED) {
      var best = null, bestGain = 0;
      groups.forEach(function (x) {
        if (picked.indexOf(x) >= 0) return;
        var gain = weight(x.terms.filter(function (c) { return covered.indexOf(c) < 0; })) + x.label / 10;
        if (gain > bestGain) { best = x; bestGain = gain; }
      });
      if (!best || bestGain < 0.5) break;
      picked.push(best);
      best.terms.forEach(function (c) { if (covered.indexOf(c) < 0) covered.push(c); });
    }
    picked.sort(function (a, b) { return a.order - b.order; });
    p.skills = picked.map(function (x) { return x.pick; });
    if (p.skills.length < 3) p.skills = p.skills.concat(unmatched);
    return { plan: p, report: report };
  }

  function restyle(origRaw, newPlain) {
    var lead = matchAt(STYLE_LEAD_SRC, origRaw, 0);
    return (lead ? lead[0] : '') + textToLatex(newPlain);
  }

  function stripPageBreaks(form) {
    function clean(x) { return x.replace(PAGE_BREAK_RE, ''); }
    form.sections.forEach(function (s) {
      ['head', 'tail', 'raw'].forEach(function (k) { if (typeof s[k] === 'string') s[k] = clean(s[k]); });
      (s.entries || []).forEach(function (e) { e.head = clean(e.head); e.post = clean(e.post); });
    });
  }

  function planIsClean(report) {
    return !report.dropped.length && !report.reverted.length && !report.fallbacks.length;
  }

  // Lightweight check that a form object has the shape render() needs.
  function validForm(form) {
    return Boolean(form && form.version === FORM_VERSION && typeof form.preamble === 'string' &&
      typeof form.postamble === 'string' && Array.isArray(form.sections));
  }

  // ------------------------------------------------------------------
  // Cover letters: only when the posting asks for one (or the member
  // chose "always"). Same rules as the CV: the letter may only state facts
  // written in the master CV; the job may only lend its own names.
  // ------------------------------------------------------------------

  var LETTER_ASK_RE = /cover(?:ing)?[\s-]+letters?|motivation(?:al)?[\s-]+letters?|letters?\s+of\s+(?:motivation|interest|intent)|lettres?\s+de\s+motivation|lettre\s+d['’]intention|anschreiben|motivationsschreiben|carta\s+de\s+(?:presentaci[oó]n|motivaci[oó]n)|lettera\s+di\s+(?:presentazione|motivazione)|motivatiebrief|sollicitatiebrief/i;
  var LETTER_DECLINE_RE = /\b(?:no|without(?:\s+a)?|don['’]?t\s+need\s+a|do\s+not\s+need\s+a|not\s+(?:require|need)\s+a)\s+(?:cover(?:ing)?[\s-]+letters?|motivation(?:al)?[\s-]+letters?)|(?:cover(?:ing)?|motivation(?:al)?)[\s-]+letters?\s+(?:is|are)\s+not\s+(?:required|needed|necessary)|(?:pas|sans)\s+(?:de\s+)?lettre\s+de\s+motivation|kein(?:e|en)?\s+(?:anschreiben|motivationsschreiben)/i;
  var LETTER_MODES = { when_asked: 1, always: 1, never: 1 };

  function letterJobText(opp) {
    opp = opp || {};
    var req = Array.isArray(opp.requirements) ? opp.requirements.map(String).join(' \n ')
      : opp.requirements && typeof opp.requirements === 'object' ? JSON.stringify(opp.requirements) : String(opp.requirements || '');
    return String(opp.description || '') + ' \n ' + req;
  }

  // Does the posting ask for a cover letter? { asked, declined, phrase }
  function coverLetterRequest(opp) {
    var text = letterJobText(opp).replace(/\s+/g, ' ');
    var declined = LETTER_DECLINE_RE.test(text);
    var m = LETTER_ASK_RE.exec(text);
    return { asked: Boolean(m) && !declined, declined: declined, phrase: m ? m[0] : null };
  }

  // mode: when_asked (default) | always | never.
  // make: write a letter; required: the posting asked, so the email must not
  // go out without it.
  function coverLetterDecision(opp, mode) {
    mode = LETTER_MODES[mode] ? mode : 'when_asked';
    var r = coverLetterRequest(opp);
    if (mode === 'never') return { make: false, required: false, reason: 'off' };
    if (r.declined) return { make: false, required: false, reason: 'declined' };
    if (r.asked) return { make: true, required: true, reason: 'asked', phrase: r.phrase };
    if (mode === 'always') return { make: true, required: false, reason: 'always' };
    return { make: false, required: false, reason: 'not_asked' };
  }

  // French when the posting reads French, otherwise English.
  function letterLanguage(opp) {
    var t = ' ' + String((opp && opp.description) || '').toLowerCase().replace(/[^a-zà-ÿ']+/g, ' ') + ' ';
    var count = function (words) { return words.reduce(function (n, w) { return n + (t.split(' ' + w + ' ').length - 1); }, 0); };
    var fr = count(['le', 'la', 'les', 'des', 'et', 'pour', 'vous', 'nous', 'une', 'dans', 'avec', 'sur']);
    var en = count(['the', 'and', 'for', 'you', 'we', 'with', 'our', 'will', 'are', 'in', 'of', 'to']);
    return fr > en ? 'fr' : 'en';
  }

  var LETTER_TEXT = {
    en: {
      language: 'English',
      attentionPrefix: 'To the Attention of ',
      defaultRecipient: 'the Hiring Manager',
      greetingDefault: 'Dear Hiring Manager,',
      greetingNamed: function (who) { return 'Dear ' + String(who || '').replace(/^the\s+/i, '') + ','; },
      closing: 'Thank you for your time and consideration. Yours sincerely,',
      subjectPrefix: 'Subject: ',
      re: 'Application for',
      dateLocale: 'en-US'
    },
    fr: {
      language: 'French',
      attentionPrefix: '\u00c0 l\u2019attention de ',
      defaultRecipient: 'la Direction du Recrutement',
      greetingDefault: 'Madame, Monsieur,',
      greetingNamed: function (who) { return 'Bonjour ' + who + ','; },
      closing: 'Je vous remercie de l\u2019attention port\u00e9e \u00e0 ma candidature. Veuillez agr\u00e9er, Madame, Monsieur, l\u2019expression de mes salutations distingu\u00e9es.',
      subjectPrefix: 'Objet\u00a0: ',
      re: 'Candidature pour',
      dateLocale: 'fr-FR'
    }
  };

  var LETTER_PROMPT = [
    'You write a formal one-page cover letter for a student applying to one internship, job, or research opportunity.',
    'Rules:',
    '1. Use only facts written in the CANDIDATE CV. Never add a tool, skill, number, employer, title, date, grade or result that the CV does not state.',
    '2. You may name the organization and the position from the JOB and explain why the work aligns with the candidate, but never claim a skill or experience the CV does not show.',
    '3. Write exactly 4 concise, cohesive paragraphs, 220 to 320 words in total:',
    '   - Paragraph 1: state the candidate\'s current academic program/standing from the CV, express interest in the specific role and organization, and explain why it aligns with their goals.',
    '   - Paragraph 2: highlight the strongest relevant technical background and a flagship CV project or experience with concrete outcomes.',
    '   - Paragraph 3: connect complementary CV technical skills, tools, or architecture experience to how the candidate can contribute effectively within the team.',
    '   - Paragraph 4: summarize eagerness to contribute to the organization and state availability for further discussion or an interview.',
    '4. Do not write a header, address, date, subject line, greeting, "Thank you for your time and consideration", sign-off, signature, or placeholders such as [Name]; they are added separately.',
    '5. Answer with JSON only.'
  ].join('\n');

  var LETTER_PARAGRAPH_MAX = 900;

  function letterMessages(form, opp) {
    var lang = LETTER_TEXT[letterLanguage(opp)];
    var user = 'CANDIDATE CV\n' + masterView(form) + '\n\nJOB\n' + jobText(opp) + '\n\nWrite the letter in ' + lang.language + '. Return the JSON.';
    return [{ role: 'system', content: LETTER_PROMPT }, { role: 'user', content: user }];
  }

  function letterSchema() {
    return { type: 'object', additionalProperties: false, required: ['paragraphs'], properties: {
      paragraphs: { type: 'array', minItems: 2, maxItems: 5, items: { type: 'string', maxLength: LETTER_PARAGRAPH_MAX } } } };
  }

  // Words a letter may use without the CV stating them.
  var LETTER_SAFE = ' I Dear Sir Madam Madame Monsieur Mr Ms Mrs Dr Professor Prof Team Hiring HR ';

  function words(s) { return (String(s).match(/[A-Za-zÀ-ÿ0-9]+/g) || []).length; }

  // Fact guard for a letter: each sentence that names a number, tool or
  // name not found in the CV (or in the job's own names) is dropped.
  // Returns { ok, paragraphs, report }.
  function checkCoverLetter(form, opp, answer) {
    opp = opp || {};
    var context = [opp.organization, opp.position, opp.research_area, opp.opportunity_type, opp.city, opp.country].filter(Boolean).join(' ');
    // Fields side by side ({Acme Labs}{Rabat}) are read as separate words.
    var spaced = latexToText(render(form).replace(/\}/g, '} ')) + ' ' + latexToText(form.preamble.replace(/\}/g, '} '));
    var allowed = formText(form) + ' ' + spaced + ' ' + context + LETTER_SAFE;
    var report = { dropped_sentences: 0, terms: [], words: 0 };
    var list = answer && Array.isArray(answer.paragraphs) ? answer.paragraphs : [];
    var paragraphs = [];
    list.forEach(function (p) {
      if (typeof p !== 'string' || p.length > LETTER_PARAGRAPH_MAX) { report.dropped_sentences++; return; }
      var kept = squash(p).trim().split(/(?<=[.!?])\s+/).filter(function (sentence) {
        if (!sentence) return false;
        if (/[[\]{}<>]|\\/.test(sentence)) { report.dropped_sentences++; return false; }
        var bad = unsupported(sentence, allowed);
        if (bad.length) { report.dropped_sentences++; bad.forEach(function (t) { if (report.terms.indexOf(t) < 0) report.terms.push(t); }); return false; }
        return true;
      });
      if (kept.length) paragraphs.push(kept.join(' '));
    });
    report.words = words(paragraphs.join(' '));
    return { ok: paragraphs.length >= 2 && report.words >= 80, paragraphs: paragraphs, report: report };
  }

  // The candidate's name: the header's large text.
  function candidateName(form) {
    var doc = String(form.preamble || '').split('\\begin{document}').pop();
    var m = /\\(?:Huge|huge|LARGE|Large)\s*(?:\\scshape\s*|\\bfseries\s*)*([^{}\\]+)/.exec(doc);
    return m ? latexToText(m[1]).replace(/[^\p{L}\p{N} .'-]+/gu, '').trim() : '';
  }

  // Full candidate header details parsed from the CV header block:
  // { name, city, phone, email, linkedin, github }.
  function candidateDetails(form) {
    var doc = String((form && form.preamble) || '').split('\\begin{document}').pop() || '';
    var name = candidateName(form);

    // Extract clickable links (LinkedIn, GitHub, mailto) before stripping LaTeX.
    var hrefs = [];
    var hrefRe = /\\href\s*\{([^{}]*)\}\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g;
    var hm;
    while ((hm = hrefRe.exec(doc))) {
      hrefs.push({ url: hm[1].trim(), label: latexToText(hm[2]).trim() });
    }

    var withMailto = doc.replace(/\\href\s*\{mailto:([^{}]*)\}/g, ' $1 ');
    var text = latexToText(withMailto);
    var email = (text.match(/[^\s@|,;()]+@[^\s@|,;()]+\.[A-Za-z]{2,}/) || [''])[0];
    var phone = (text.match(/\+?\d[\d ().-]{7,}\d/) || [''])[0].trim();

    var linkedin = null, github = null;
    hrefs.forEach(function (h) {
      if (!linkedin && /linkedin\.com/i.test(h.url + ' ' + h.label)) {
        var liDisplay = h.label.replace(/^linkedin\s*:\s*/i, '').replace(/^https?:\/\/(?:www\.)?/i, '').trim()
          || h.url.replace(/^https?:\/\/(?:www\.)?/i, '').trim();
        linkedin = { url: /^https?:\/\//i.test(h.url) ? h.url : 'https://' + liDisplay, display: liDisplay };
      } else if (!github && /github\.com/i.test(h.url + ' ' + h.label)) {
        var ghDisplay = h.label.replace(/^github\s*:\s*/i, '').replace(/^https?:\/\/(?:www\.)?/i, '').trim()
          || h.url.replace(/^https?:\/\/(?:www\.)?/i, '').trim();
        github = { url: /^https?:\/\//i.test(h.url) ? h.url : 'https://' + ghDisplay, display: ghDisplay };
      }
    });
    if (!linkedin) {
      var liM = text.match(/(?:https?:\/\/)?(?:www\.)?(linkedin\.com\/in\/[^\s|,;()]+)/i);
      if (liM) linkedin = { url: 'https://' + liM[1], display: liM[1] };
    }
    if (!github) {
      var ghM = text.match(/(?:https?:\/\/)?(?:www\.)?(github\.com\/[^\s|,;()]+)/i);
      if (ghM) github = { url: 'https://' + ghM[1], display: ghM[1] };
    }

    // Extract city from the header line(s) after removing the name line.
    var bodyOnly = doc.replace(/\\textbf\s*\{\s*\\(?:Huge|huge|LARGE|Large)[\s\S]*?\}(?:\s*\\\\)?/, '')
      .replace(/\\(?:Huge|huge|LARGE|Large)\s*(?:\\scshape\s*|\\bfseries\s*)*[^{}\\]+/, '');
    var rawLines = bodyOnly.replace(/\\href\s*\{[^{}]*\}\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g, '$1')
      .replace(/\$\\?\s*\|\s*\$/g, '|')
      .split(/\\\\|\r?\n/);
    var city = '';
    for (var i = 0; i < rawLines.length && !city; i++) {
      var segs = rawLines[i].split('|');
      for (var j = 0; j < segs.length; j++) {
        var cand = latexToText(segs[j]).replace(/^[\s•·–—-]+|[\s•·–—-]+$/g, '').trim();
        if (!cand || cand.length < 2 || cand.length > 50) continue;
        if (name && cand.toLowerCase() === name.toLowerCase()) continue;
        if (/@|linkedin|github|http|www\.|\d{4,}/i.test(cand)) continue;
        if (/^[\p{L} .'-]+(?:,\s*[\p{L} .'-]+)?$/u.test(cand)) {
          city = cand.split(',')[0].trim();
          break;
        }
      }
    }

    return { name: name, city: city, phone: phone, email: email, linkedin: linkedin, github: github };
  }

  // Email and phone from the CV header, for email signatures and headers.
  function candidateContact(form) {
    var d = candidateDetails(form);
    return [d.email, d.phone].filter(Boolean);
  }

  function cleanRecipientPerson(opp) {
    var person = String((opp && opp.professor_researcher) || '').trim();
    if (!person || /^(?:unknown|n\/a|none|tbd|hiring team|hiring manager|-)$/i.test(person)) return '';
    return person;
  }

  function letterGreeting(opp, lang) {
    var person = cleanRecipientPerson(opp);
    return person ? lang.greetingNamed(person) : lang.greetingDefault;
  }

  function stripTrailingClosing(paragraphs) {
    var out = (paragraphs || []).slice();
    if (!out.length) return out;
    var last = String(out[out.length - 1] || '')
      .replace(/\s*Thank you for your time and consideration\.?\s*(?:Yours sincerely,?|Kind regards,?|Best regards,?)?\s*$/i, '')
      .replace(/\s*Je vous remercie de l['’]attention port[ée]e [àa] ma candidature\.?\s*$/i, '')
      .trim();
    if (last) out[out.length - 1] = last;
    else out.pop();
    return out;
  }

  var PLAIN_LETTER_PREAMBLE = '\\documentclass[11pt]{article}\n\\usepackage[margin=1in]{geometry}\n\\usepackage[hidelinks]{hyperref}\n\\begin{document}\n';

  // The letter as LaTeX, structured as a clean formal one-page business/academic
  // cover letter: left-aligned candidate header (Name, City, Phone | Email,
  // LinkedIn |, GitHub), City + Date, Recipient block ("To the Attention of ..."),
  // bold Subject line, Greeting, 4 body paragraphs, closing line, and bold signature.
  // preamble: 'cv' reuses the CV's own preamble; 'plain' is a safe fallback.
  function renderCoverLetter(form, opp, paragraphs, options) {
    options = options || {};
    opp = opp || {};
    var langCode = options.language || letterLanguage(opp);
    var lang = LETTER_TEXT[langCode] || LETTER_TEXT.en;
    var info = candidateDetails(form);
    var date = options.date || new Date();
    var dateText = typeof date === 'string'
      ? date
      : date.toLocaleDateString(lang.dateLocale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    var dateLine = info.city
      ? (langCode === 'fr' ? info.city + ', le ' + dateText : info.city + ', ' + dateText)
      : dateText;

    var head = PLAIN_LETTER_PREAMBLE;
    var cvHead = String((form && form.preamble) || '');
    var at = cvHead.indexOf('\\begin{document}');
    if (options.preamble !== 'plain' && at >= 0) head = cvHead.slice(0, at + '\\begin{document}'.length) + '\n';

    var lines = [
      head,
      '\\ifdefined\\newgeometry\\newgeometry{margin=1in}\\fi',
      '\\pagestyle{empty}\\sffamily\\setlength{\\parindent}{0pt}\\setlength{\\parskip}{0.85em}\\linespread{1.08}\\selectfont'
    ];

    // 1. Candidate header block (compact single-spaced left block)
    var headerRows = [];
    if (info.name) headerRows.push('{\\Large\\textbf{' + textToLatex(info.name) + '}}');
    if (info.city) headerRows.push(textToLatex(info.city));
    var contactLine = [info.phone, info.email].filter(Boolean).map(textToLatex).join(' \\textbar{} ');
    if (contactLine) headerRows.push(contactLine);
    if (info.linkedin && info.github) {
      headerRows.push('LinkedIn: ' + textToLatex(info.linkedin.display) + ' \\textbar{}');
      headerRows.push('GitHub: ' + textToLatex(info.github.display));
    } else if (info.linkedin) {
      headerRows.push('LinkedIn: ' + textToLatex(info.linkedin.display));
    } else if (info.github) {
      headerRows.push('GitHub: ' + textToLatex(info.github.display));
    }
    if (headerRows.length) {
      lines.push('{\\setlength{\\parskip}{0pt}' + headerRows.join('\\\\\n') + '\\par}');
    }

    // 2. City + Date
    lines.push('\\vspace{1.1em}', textToLatex(dateLine) + '\\par');

    // 3. Recipient block
    var person = cleanRecipientPerson(opp);
    var recipientRows = ['\\textbf{' + textToLatex(lang.attentionPrefix + (person || lang.defaultRecipient)) + '}'];
    if (opp.lab && opp.lab !== opp.organization && !/^unknown$/i.test(String(opp.lab))) {
      recipientRows.push(textToLatex(opp.lab));
    }
    if (opp.organization) recipientRows.push(textToLatex(opp.organization));
    var oppPlace = [opp.city, opp.country].filter(function (v) { return v && !/^unknown$/i.test(String(v)); }).join(', ');
    if (oppPlace) recipientRows.push(textToLatex(oppPlace));
    lines.push('\\vspace{0.9em}', '{\\setlength{\\parskip}{0pt}' + recipientRows.join('\\\\\n') + '\\par}');

    // 4. Bold Subject line
    if (opp.position) {
      lines.push('\\vspace{1.0em}', '\\textbf{' + textToLatex(lang.subjectPrefix + lang.re + ' ' + opp.position) + '}\\par');
    }

    // 5. Greeting + Body paragraphs
    var bodyParagraphs = stripTrailingClosing(paragraphs);
    lines.push('\\vspace{0.7em}', textToLatex(letterGreeting(opp, lang)) + '\\par');
    bodyParagraphs.forEach(function (p) { lines.push(textToLatex(p) + '\\par'); });

    // 6. Closing + Bold signature
    lines.push('\\vspace{0.4em}', textToLatex(lang.closing) + '\\par', '\\vspace{0.8em}');
    if (info.name) lines.push('\\textbf{' + textToLatex(info.name) + '}\\par');
    lines.push('\\end{document}', '');
    return lines.filter(function (l) { return l !== ''; }).join('\n') + '\n';
  }

  // The letter as plain text (shown in CV Studio).
  function coverLetterText(opp, paragraphs, name) {
    var lang = LETTER_TEXT[letterLanguage(opp)] || LETTER_TEXT.en;
    var bodyParagraphs = stripTrailingClosing(paragraphs);
    var subject = opp && opp.position ? lang.subjectPrefix + lang.re + ' ' + opp.position : '';
    return (subject ? [subject] : [])
      .concat([letterGreeting(opp, lang)], bodyParagraphs, [lang.closing], name ? [name] : [])
      .join('\n\n');
  }

  // ------------------------------------------------------------------
  // Application emails. The same open model writes a short email body from
  // the CV that is attached (so it never names a project the attached CV
  // left out), the same fact guard drops unsupported sentences, and the
  // code, not the model, writes the greeting, the sentence that names the
  // attachments, the closing and the signature, so they are always right.
  // ------------------------------------------------------------------

  var EMAIL_TEXT = {
    en: {
      greeting: 'Dear Hiring Team,', closing: 'Kind regards,', subject: 'Application for',
      attached: { cv: 'Please find my CV attached.', both: 'Please find my CV and cover letter attached.', none: '' },
      intro: function (opp) { return 'I am writing to apply for the ' + opp.position + (opp.organization ? ' position at ' + opp.organization : ' position') + '.'; },
      outro: 'I would welcome the opportunity to discuss how I could contribute to your team.'
    },
    fr: {
      greeting: 'Madame, Monsieur,', closing: 'Cordialement,', subject: 'Candidature\u00a0:',
      attached: { cv: 'Vous trouverez mon CV en pièce jointe.', both: 'Vous trouverez mon CV et ma lettre de motivation en pièces jointes.', none: '' },
      intro: function (opp) { return 'Je vous adresse ma candidature pour le poste de ' + opp.position + (opp.organization ? ' au sein de ' + opp.organization : '') + '.'; },
      outro: 'Je reste à votre disposition pour un entretien.'
    }
  };

  var EMAIL_PROMPT = [
    'You write the body of a short application email from a student to an employer or lab.',
    'Rules:',
    '1. Use only facts written in the CANDIDATE CV. Never add a tool, skill, number, employer, title, date, grade or result that the CV does not state.',
    '2. You may name the organization and the position from the JOB and say briefly why the work interests the candidate, but never claim a skill or experience the CV does not show.',
    '3. Write 2 short paragraphs, 70 to 140 words in total: first, the role applied for and why it fits; second, the one or two CV projects or experiences most relevant to the job and what they show.',
    '4. Plain, professional tone. No flattery, no exclamation marks, no buzzwords.',
    '5. Do not write a greeting, a closing, a signature, a subject line or placeholders such as [Name]. Do not mention attachments, the CV or a cover letter; that sentence is added separately.',
    '6. Answer with JSON only.'
  ].join('\n');

  var EMAIL_PARAGRAPH_MAX = 700;

  function emailMessages(form, opp) {
    var lang = LETTER_TEXT[letterLanguage(opp)];
    var user = 'CANDIDATE CV\n' + masterView(form) + '\n\nJOB\n' + jobText(opp, 2000) + '\n\nWrite the email body in ' + lang.language + '. Return the JSON.';
    return [{ role: 'system', content: EMAIL_PROMPT }, { role: 'user', content: user }];
  }

  function emailSchema() {
    return { type: 'object', additionalProperties: false, required: ['paragraphs'], properties: {
      paragraphs: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', maxLength: EMAIL_PARAGRAPH_MAX } } } };
  }

  // Sentences that talk about attachments or sign the email are the code's job.
  var EMAIL_OWN_RE = /\b(?:attach\w*|enclos\w*|cv|curriculum|r[ée]sum[ée]|cover letter|lettre de motivation|pi[èe]ces? jointes?|ci-joint\w*|regards|sincerely|cordialement)\b/i;

  // Fact guard for the email body: the letter's guard plus the rules above.
  // Returns { ok, paragraphs, report }.
  function checkEmail(form, opp, answer) {
    var list = answer && Array.isArray(answer.paragraphs) ? answer.paragraphs : [];
    var own = 0;
    var cleaned = list.map(function (p) {
      if (typeof p !== 'string') return p;
      return squash(p).trim().split(/(?<=[.!?])\s+/).filter(function (sentence) {
        if (/!/.test(sentence) || EMAIL_OWN_RE.test(sentence)) { own++; return false; }
        return true;
      }).join(' ');
    }).filter(function (p) { return typeof p !== 'string' || p.trim(); });
    var checked = checkCoverLetter(form, opp, { paragraphs: cleaned });
    checked.report.dropped_sentences += own;
    var words = checked.report.words;
    return { ok: checked.paragraphs.length >= 1 && words >= 40 && words <= 220, paragraphs: checked.paragraphs, report: checked.report };
  }

  function emailSubject(form, opp) {
    var lang = EMAIL_TEXT[letterLanguage(opp)] || EMAIL_TEXT.en;
    var name = candidateName(form);
    var subject = lang.subject + ' ' + (opp.position || '') + (name ? ' \u2013 ' + name : '');
    return squash(subject).trim().slice(0, 300);
  }

  // The whole email. attachments: { cv: boolean, cover_letter: boolean }.
  // paragraphs: the checked model paragraphs, or null for the plain version.
  function emailBody(form, opp, paragraphs, attachments) {
    opp = opp || {};
    attachments = attachments || {};
    var lang = EMAIL_TEXT[letterLanguage(opp)] || EMAIL_TEXT.en;
    var body = paragraphs && paragraphs.length ? paragraphs.slice() : [lang.intro(opp), lang.outro];
    var attached = attachments.cv && attachments.cover_letter ? lang.attached.both : attachments.cv ? lang.attached.cv : lang.attached.none;
    if (attached) body.push(attached);
    var name = candidateName(form);
    var contact = candidateContact(form);
    var signature = [name].concat(contact).filter(Boolean).join('\n');
    return [lang.greeting].concat(body, [lang.closing + (signature ? '\n' + signature : '')]).join('\n\n');
  }

  root.AIH_cvCore = {
    FORM_VERSION: FORM_VERSION, SYSTEM_PROMPT: SYSTEM_PROMPT,
    parseMaster: parseMaster, render: render, optimize: optimize, masterView: masterView, jobText: jobText,
    buildMessages: buildMessages, planSchema: planSchema, applyPlan: applyPlan, planIsClean: planIsClean,
    weighPlan: weighPlan,
    coverLetterRequest: coverLetterRequest, coverLetterDecision: coverLetterDecision, letterLanguage: letterLanguage,
    letterMessages: letterMessages, letterSchema: letterSchema, checkCoverLetter: checkCoverLetter, LETTER_PROMPT: LETTER_PROMPT,
    renderCoverLetter: renderCoverLetter, coverLetterText: coverLetterText, candidateName: candidateName, candidateContact: candidateContact, candidateDetails: candidateDetails,
    emailMessages: emailMessages, emailSchema: emailSchema, checkEmail: checkEmail, emailSubject: emailSubject, emailBody: emailBody, EMAIL_PROMPT: EMAIL_PROMPT,
    latexToText: latexToText, textToLatex: textToLatex, unsupported: unsupported, validForm: validForm
  };
})(typeof window !== 'undefined' ? window : globalThis);
