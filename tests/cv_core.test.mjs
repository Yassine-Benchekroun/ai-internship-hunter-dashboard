import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import '../dist/cv-core.js';

const cv = globalThis.AIH_cvCore;
const here = path.dirname(fileURLToPath(import.meta.url));
const sample = readFileSync(path.join(here, 'fixtures/sample_master_cv.tex'), 'utf8').replace(/\r\n/g, '\n');

function runPython(args, opts = {}) {
  for (const bin of ['python3', 'python']) {
    const res = spawnSync(bin, ['-X', 'utf8', ...args], opts);
    if (!res.error && res.status !== 9009) return res;
  }
  return { error: new Error('python not available'), status: 1, stdout: '', stderr: '' };
}

const french = String.raw`\documentclass{article}
\begin{document}
\section{Profil}
Étudiante en IA \& data, 100\% motivée.
\section{Expérience}
\begin{itemize}
  \resumeSubheading{Stagiaire R\&D}{2024}{Société\_Y}{Lyon}
  \begin{itemize}
    \item Réduit la latence de 30\% avec C++ \& CUDA
    \item Écrit des tests unitaires
  \end{itemize}
  \resumeSubheading{Vendeuse}{2022}{Magasin}{Paris}
\end{itemize}
\section{Projets}
\begin{itemize}
  \resumeProjectHeading{\textbf{Chatbot} $|$ \emph{Python, LangChain}}{2023}
  \begin{itemize}
    \item Construit un RAG sur 1,200 documents
  \end{itemize}
\end{itemize}
\section{Compétences}
\textbf{Langages:} Python, C++, C\# \\
\textbf{Outils:} Docker, Git
\section{Langues}
Français, anglais
\end{document}
`;

const blocks = String.raw`\documentclass{article}
\newcommand{\cvsection}[1]{\section*{#1}}
\newcommand{\projectheading}[2]{\textbf{#1} \textit{#2}}
\newenvironment{projectblock}{\begin{samepage}}{\end{samepage}}
\begin{document}
\cvsection{Professional}
\begin{itemize}
  \item {\small\textbf{Profile:} AI engineering student focused on Machine Learning.}
  \item {\small\textbf{Professional focus:} Connecting models with backend systems.}
\end{itemize}

\cvsection{Key Projects}

\begin{projectblock}
\projectheading{Portfolio}{HTML, Three.js}
\begin{itemize}
  \item {\small Built a bilingual portfolio with Three.js.}
\end{itemize}
\end{projectblock}

\newpage
\begin{projectblock}
\projectheading{DentaVision}{Python, PyTorch}
\begin{itemize}
  \item {\small Localized 19 landmarks from 400 radiographs.}
  \item {\small Reached a peak SDR of 80.28\%.}
\end{itemize}
\end{projectblock}

\begin{projectblock}
\projectheading{Sudoku}{C++, SFML}
\begin{itemize}
  \item {\small Developed a Sudoku game.}
\end{itemize}
\end{projectblock}

% skills
\newpage
\cvsection{Technical Skills}
\begin{itemize}
  \item {\small\textbf{Programming Languages:} Python, C/C++, Arduino C.}
  \item {\small\textbf{Software Engineering:} OOP, UML modeling (Class, Sequence), Agile.}
  \item {\small\textbf{Languages:} Arabic (Native), English (Fluent).}
\end{itemize}
\end{document}
`;

const job = { position: 'ML Intern', organization: 'Lab', city: 'Paris', country: 'France', requirements: ['PyTorch', 'CUDA'], description: 'Computer   vision\n research with PyTorch.' };

const plans = [
  {
    summary: { 'summary-1': 'AI engineering student focused on computer vision with PyTorch and deep learning.' },
    entries: [
      { id: 'projects-1', bullets: [{ n: 1, text: 'Achieved 1.2 mm mean radial error' }, { n: 0, text: 'Detected 19 landmarks using a U-Net heatmap model in TensorFlow' }] },
      { id: 'experience-1', bullets: [{ n: 0, text: 'Trained a PyTorch 3D CNN reaching 92% accuracy on CT scans' }, { n: 7, text: 'x' }] },
      { id: 'bogus', bullets: [] }
    ],
    skills: [{ group: 'skills-1', items: ['Python', 'C++', 'Rust'] }]
  },
  { summary: { 'summary-1': 'Student who led a team of 40 at Google.' }, entries: [], skills: [] },
  { entries: [{ id: 'experience-2', bullets: [{ n: 1, text: 'Set up CI pipelines with GitHub Actions' }] }, { id: 'experience-1', bullets: [{ n: 2, text: '' }] }] },
  { entries: [{ id: 'projects-2', score: 9.5, bullets: [{ n: 0, score: 6.5, text: '' }] }, { id: 'projects-1', score: 'x', bullets: [{ n: 1, score: 12, text: '' }, { n: 0, score: -3, text: '' }] }, { id: 'experience-1', score: 3, bullets: [{ n: 2, score: 9, text: '' }, { n: 0, score: 4, text: '' }, { n: 1, score: 8, text: '' }] }] },
  'not an object'
];

test('round trip keeps the LaTeX byte for byte', () => {
  for (const tex of [sample, french, blocks]) assert.equal(cv.render(cv.parseMaster(tex)), tex);
});

test('sections, entries and bullets become fields', () => {
  const form = cv.parseMaster(sample);
  assert.deepEqual(form.sections.map((s) => [s.id, s.kind, s.tailor]), [
    ['summary', 'text', 'rewrite'], ['education', 'entries', 'keep'], ['experience', 'entries', 'select'],
    ['projects', 'entries', 'select'], ['skills', 'skills', 'reorder'], ['other', 'raw', 'keep']
  ]);
  const exp = form.sections[2];
  assert.equal(exp.entries.length, 2);
  assert.deepEqual(exp.entries[0].fields, ['ML Intern', 'June 2025 – Aug 2025', 'Acme Labs', 'Rabat, Morocco']);
  assert.equal(exp.entries[0].bullets.length, 3);
  assert.deepEqual(form.sections[4].groups.map((g) => g.items), [['Python', 'Java', 'C++', 'SQL'], ['PyTorch', 'React', 'OpenCV', 'FastAPI']]);
});

test('fact guard drops unknown ids and reverts invented facts', () => {
  const form = cv.parseMaster(sample);
  const { form: out, report } = cv.applyPlan(form, plans[0]);
  assert.deepEqual(report.reverted, [{ entry: 'projects-1', bullet: 0, unsupported: ['TensorFlow'] }]);
  assert.ok(report.dropped.some((d) => d.entry === 'bogus'));
  assert.ok(report.dropped.some((d) => d.skill === 'Rust'));
  const tex = cv.render(out);
  assert.match(tex, /Trained a PyTorch 3D CNN reaching 92\\% accuracy/);
  assert.doesNotMatch(tex, /TensorFlow|Rust|Calculator|Web Developer/);
  assert.match(tex, /\\textbf\{Languages\}\{: Python, C\+\+\}/);
  // The layout outside the fields is untouched.
  assert.ok(tex.startsWith(form.preamble));
  const invented = cv.applyPlan(form, plans[1]).report;
  assert.equal(invented.reverted[0].field, 'summary-1');
  assert.deepEqual(invented.reverted[0].unsupported.sort(), ['40', 'Google'].sort());
});

test('labelled summary items, wrapped project blocks and kept skill groups', () => {
  const form = cv.parseMaster(blocks);
  const summary = form.sections[0];
  assert.deepEqual(summary.fields.map((f) => [f.id, f.label]), [['summary-1', 'Profile'], ['summary-2', 'Professional focus']]);
  const projects = form.sections[1];
  assert.equal(projects.max_entries, 3); // projects-only CV
  assert.ok(projects.entries.every((e) => /\\begin\{projectblock\}/.test(e.head) && /\\end\{projectblock\}/.test(e.post)));
  const skills = form.sections[2];
  assert.deepEqual(skills.groups.map((g) => [g.items, g.keep]), [
    [['Python', 'C/C++', 'Arduino C'], false], [['OOP', 'UML modeling (Class, Sequence)', 'Agile'], false], [['Arabic (Native)', 'English (Fluent)'], true]
  ]);
  const { form: out, report } = cv.applyPlan(form, {
    summary: { 'summary-1': 'AI engineering student focused on Machine Learning and PyTorch.', 'summary-2': 'Connecting models with backend systems.' },
    entries: [{ id: 'projects-2', bullets: [{ n: 1, text: 'Reached a peak SDR of 80.28% on landmarks' }] }, { id: 'projects-3', bullets: [{ n: 0, text: '' }] }],
    skills: [{ group: 'skills-1', items: ['Arduino C', 'Python'] }, { group: 'skills-3', items: ['English (Fluent)'] }]
  });
  assert.equal(cv.planIsClean(report), true);
  const tex = cv.render(out);
  assert.equal((tex.match(/\\begin\{projectblock\}/g) || []).length, 2);
  assert.equal((tex.match(/\\end\{projectblock\}/g) || []).length, 2);
  assert.doesNotMatch(tex, /\\newpage|Portfolio/);
  assert.match(tex, /\\item \{\\small Reached a peak SDR of 80\.28\\% on landmarks\}/);
  assert.match(tex, /\\textbf\{Profile:\} AI engineering student focused on Machine Learning and PyTorch\.\}/);
  assert.match(tex, /Arduino C, Python\.\}/);
  assert.match(tex, /Arabic \(Native\), English \(Fluent\)\./);
});

test('the schema only allows ids from the master CV', () => {
  const schema = cv.planSchema(cv.parseMaster(sample));
  assert.deepEqual(schema.properties.entries.items.properties.id.enum, ['experience-1', 'experience-2', 'projects-1', 'projects-2']);
  assert.deepEqual(schema.properties.skills.items.properties.group.enum, ['skills-1', 'skills-2']);
});

test('same results as the Python module used for training', (t) => {
  const py = runPython(['-I', path.join(here, 'fixtures/cv_parity.py'), path.join(here, '../training')], {
    input: JSON.stringify([sample, french, blocks].map((tex) => ({ tex, job, plans }))), encoding: 'utf8'
  });
  if (py.error || py.status !== 0) { t.skip('python not available'); return; }
  const expected = JSON.parse(py.stdout);
  [sample, french, blocks].forEach((tex, i) => {
    const form = cv.parseMaster(tex);
    assert.deepEqual(form, expected[i].form);
    assert.equal(cv.masterView(form), expected[i].view);
    assert.deepEqual(cv.planSchema(form), expected[i].schema);
    assert.deepEqual(cv.buildMessages(form, job), expected[i].messages);
    plans.forEach((plan, j) => {
      const res = cv.applyPlan(form, plan);
      assert.equal(cv.render(res.form), expected[i].plans[j].tex);
      assert.deepEqual(res.report, expected[i].plans[j].report);
      [null, 12, 8, 5].forEach((b, k) => {
        const o = cv.optimize(res.form, b);
        const e = expected[i].plans[j].opt[k];
        if (e === null) assert.equal(o, null);
        else { assert.equal(cv.render(o.form), e.tex); assert.equal(o.cost, e.cost); assert.equal(o.value, e.value); }
      });
    });
  });
});

test('teacher plans with fact-check problems are repaired, not thrown away', (t) => {
  const py = runPython(['-I', path.join(here, 'fixtures/repair_check.py'), path.join(here, '../training'), path.join(here, 'fixtures/sample_master_cv.tex')], { encoding: 'utf8' });
  if (py.error) { t.skip('python not available'); return; }
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout.trim(), 'ok');
});

test('training job postings are normalised, varied and reproducible', (t) => {
  const py = runPython(['-I', path.join(here, 'fixtures/jobsources_check.py'), path.join(here, '../training')], { encoding: 'utf8' });
  if (py.error) { t.skip('python not available'); return; }
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout.trim(), 'ok');
});

test('the optimizer keeps the most relevant content that fits the line budget', () => {
  const form = cv.parseMaster(sample);
  const { form: cand } = cv.applyPlan(form, {
    entries: [
      { id: 'projects-1', score: 10, bullets: [{ n: 0, score: 9, text: '' }, { n: 1, score: 4, text: '' }] },
      { id: 'projects-2', score: 2, bullets: [{ n: 0, score: 2, text: '' }] },
      { id: 'experience-1', score: 8, bullets: [{ n: 1, score: 3, text: '' }, { n: 0, score: 9, text: '' }] },
      { id: 'experience-2', score: 1, bullets: [{ n: 0, score: 1, text: '' }] }
    ]
  });
  const all = cv.optimize(cand, null);
  const ids = (o) => o.form.sections.filter((s) => s.tailor === 'select').map((s) => s.entries.map((e) => e.id + ':' + e.bullets.length));
  assert.deepEqual(ids(all), [['experience-1:2', 'experience-2:1'], ['projects-1:2', 'projects-2:1']]);
  const tight = cv.optimize(cand, 6);
  assert.ok(tight.cost <= 6);
  assert.deepEqual(ids(tight), [['experience-1:1'], ['projects-1:1']]);
  // The best bullet (score 9) is the one kept for experience-1.
  assert.match(cv.render(tight.form), /Trained a 3D CNN/);
  assert.equal(cv.optimize(cand, 3), null, 'one entry per section does not fit 3 lines');
});

test('job match: an entry the model skipped comes back when it shows what the job asks for', () => {
  const form = cv.parseMaster(sample);
  // The model listed only the Java calculator; the job wants PyTorch and a data pipeline.
  const plan = { entries: [{ id: 'projects-2', score: 8, bullets: [{ n: 0, score: 8, text: '' }] }], skills: [] };
  const opp = { position: 'Stagiaire Data & IA', description: 'Développement de modèles PyTorch, pipelines de données en Python.' };
  const w = cv.weighPlan(form, plan, opp);
  const ids = w.plan.entries.map((e) => e.id);
  assert.ok(ids.includes('projects-1'), 'Landmark Detection (PyTorch) is brought back');
  assert.ok(ids.includes('experience-1'), 'the ML internship (PyTorch, Python pipeline) is brought back');
  assert.ok(!ids.includes('experience-2'), 'the web job shows nothing the job asks for');
  assert.deepEqual(w.report.added.sort(), ['experience-1', 'projects-1']);
  const p1 = w.plan.entries.find((e) => e.id === 'projects-1'), p2 = w.plan.entries.find((e) => e.id === 'projects-2');
  assert.ok(p1.score > p2.score, 'the matching project outranks the one the model liked');
  // The pipeline bullet of the internship ranks above "Wrote documentation".
  const e1 = w.plan.entries.find((e) => e.id === 'experience-1');
  assert.ok(e1.bullets.find((b) => b.n === 1).score > e1.bullets.find((b) => b.n === 2).score);
  // Applied as usual: the CV keeps only master content.
  const applied = cv.applyPlan(form, w.plan);
  assert.deepEqual(applied.report.reverted, []);
  assert.ok(cv.optimize(applied.form, null).form.sections.find((s) => s.id === 'projects').entries.some((e) => e.id === 'projects-1'));
});

test('job match: matched skills go first, in English or French, with odd hyphens', () => {
  const form = cv.parseMaster(sample);
  const opp = { position: 'Data intern', description: 'Maîtrise de Python et scikit\u2011learn, bases de données SQL, vision par ordinateur (OpenCV).' };
  const w = cv.weighPlan(form, { entries: [], skills: [{ group: 'skills-2', items: ['React', 'FastAPI'] }] }, opp);
  const byGroup = Object.fromEntries(w.plan.skills.map((s) => [s.group, s.items]));
  assert.deepEqual(byGroup['skills-1'].slice(0, 2), ['Python', 'SQL']);
  assert.equal(byGroup['skills-2'][0], 'OpenCV');
  assert.ok(byGroup['skills-2'].includes('React'), "the model's own picks stay after the matches");
  const applied = cv.applyPlan(form, w.plan);
  assert.deepEqual(applied.report.dropped, []);
});

test('job match: nothing changes when the job names nothing from the CV, and SQL injection is not SQL', () => {
  const form = cv.parseMaster(sample);
  const plan = { entries: [{ id: 'projects-1', score: 9, bullets: [] }], skills: [] };
  const w = cv.weighPlan(form, plan, { position: 'Barista', description: 'Coffee and customer service.' });
  assert.equal(w.report.terms, 0);
  assert.deepEqual(w.plan, plan);
  const sec = cv.parseMaster(sample.replace('Python, Java, C++, SQL', 'Python, Java, C++, SQL injection awareness'));
  const s = cv.weighPlan(sec, { entries: [], skills: [] }, { position: 'Data analyst', description: 'SQL and Excel.' });
  assert.ok(!s.plan.skills.some((g) => g.items[0] === 'SQL injection awareness'));
});
