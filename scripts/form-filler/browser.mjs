// Browser side of the form filler: reads the fields of an application form,
// fills the ones planField() can answer, attaches files, and highlights the
// rest. It never presses a submit button, never types a password, and stops
// at any human-verification check.
import { planField, pickOption, looksClosed, looksLikeBotCheck } from './fields.mjs';

const BANNER_ID = 'aih-form-filler-banner';

// Runs inside the page. Tags every field with data-aih-id and describes it.
function scanInPage() {
  const visible = el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const text = el => (el?.innerText || el?.textContent || '').trim();
  const firstLine = value => String(value || '').split('\n').map(s => s.trim()).find(Boolean) || '';
  const byIds = ids => ids.split(/\s+/).map(id => text(document.getElementById(id))).filter(Boolean).join(' ');
  const GENERIC = /^(?:attach|upload|browse|choose (?:a )?file|select (?:a )?file|drop files? here|or)$/i;
  const fieldCount = box => Array.from(box.querySelectorAll('input, textarea, select')).filter(e => !['hidden', 'submit', 'button'].includes(e.type) && e.getAttribute('aria-hidden') !== 'true').length;
  function groupLabel(el) {
    const group = el.closest('fieldset, [role="group"], [role="radiogroup"]');
    if (!group) return '';
    const legend = group.querySelector('legend');
    if (text(legend)) return text(legend);
    if (group.getAttribute('aria-labelledby')) { const t = byIds(group.getAttribute('aria-labelledby')); if (t) return t; }
    return group.getAttribute('aria-label') || '';
  }
  function rawLabel(el) {
    // File inputs sit behind an "Attach" button whose label says nothing;
    // the group around them carries the real name ("Resume/CV").
    if (el.type === 'file') { const g = groupLabel(el); if (g && !GENERIC.test(firstLine(g))) return g; }
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) { const t = byIds(labelledby); if (t) return t; }
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (text(l) && !GENERIC.test(firstLine(text(l)))) return text(l);
    }
    const wrap = el.closest('label');
    if (wrap && el.type !== 'radio' && el.type !== 'checkbox' && text(wrap)) return text(wrap);
    if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
    if (el.type === 'radio') { const g = groupLabel(el); if (g) return g; }
    // A question wrapper names the field only when the field is its only one.
    const question = el.closest('.application-question, .field, .form-field, [class*="question"], [data-automation-id^="formField"]');
    if (question && fieldCount(question) === 1) {
      const l = question.querySelector('label, legend, .application-label, [class*="label"]');
      if (text(l)) return text(l);
    }
    return el.placeholder || '';
  }
  const fields = [];
  const radioGroups = new Map();
  let n = Number(document.documentElement.dataset.aihNext || 0);
  const tag = el => { if (!el.dataset.aihId) el.dataset.aihId = String(n++); return el.dataset.aihId; };
  const els = document.querySelectorAll('input, textarea, select');
  for (const el of els) {
    const type = (el.getAttribute('type') || el.tagName).toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'reset', 'search'].includes(type)) continue;
    if (el.disabled || el.readOnly && type !== 'file') continue;
    // Hidden helpers (e.g. react-select's "required" stand-in) are not fields.
    if (type !== 'file' && (el.getAttribute('aria-hidden') === 'true' || el.tabIndex === -1 && !['radio', 'checkbox'].includes(type))) continue;
    if (type !== 'file' && !visible(el)) continue;
    const raw = rawLabel(el);
    const required = el.required || el.getAttribute('aria-required') === 'true' || /[*✱]/.test(raw);
    const label = firstLine(raw.replace(/[*✱]/g, ''));
    if (type === 'radio') {
      const key = el.name || label;
      if (!radioGroups.has(key)) {
        const group = el.closest('fieldset, [role="radiogroup"], [role="group"]');
        let groupLabel = '';
        if (group) {
          groupLabel = text(group.querySelector('legend')) || (group.getAttribute('aria-labelledby') ? byIds(group.getAttribute('aria-labelledby')) : '') || group.getAttribute('aria-label') || '';
        }
        if (!groupLabel) {
          const q = el.closest('.application-question, .field, [class*="question"]');
          groupLabel = text(q?.querySelector('.application-label, legend, label')) || el.name;
        }
        radioGroups.set(key, { id: tag(el), kind: 'radio', inputType: 'radio', label: firstLine(groupLabel.replace(/[*✱]/g, '')), required: required || /[*✱]/.test(groupLabel), options: [], optionIds: [], hasValue: false });
        fields.push(radioGroups.get(key));
      }
      const g = radioGroups.get(key);
      const optLabel = (el.id && text(document.querySelector(`label[for="${CSS.escape(el.id)}"]`))) || text(el.closest('label')) || el.value;
      g.options.push(firstLine(optLabel));
      g.optionIds.push(tag(el));
      if (el.checked) g.hasValue = true;
      continue;
    }
    let kind = el.tagName === 'SELECT' ? 'select' : el.tagName === 'TEXTAREA' ? 'textarea' : type === 'file' ? 'file' : type === 'checkbox' ? 'checkbox' : 'text';
    if (kind === 'text' && el.getAttribute('role') === 'combobox') kind = 'combobox';
    let hasValue = false;
    if (kind === 'file') hasValue = el.files && el.files.length > 0;
    else if (kind === 'checkbox') hasValue = el.checked;
    else if (kind === 'select') hasValue = el.selectedIndex > 0 && Boolean(el.value);
    else if (kind === 'combobox') {
      const box = el.closest('[class*="control"]') || el.closest('[class*="container"]');
      hasValue = Boolean(el.value.trim()) || Boolean(box && box.querySelector('[class*="singleValue"], [class*="single-value"], [class*="multiValue"]'));
    } else hasValue = Boolean(el.value.trim());
    const hint = kind === 'file' ? `${el.id || ''} ${el.name || ''}`.replace(/[_-]+/g, ' ').trim() : '';
    fields.push({ id: tag(el), kind, inputType: type, label: label || hint, required, hasValue, accept: el.accept || '', options: kind === 'select' ? Array.from(el.options).map(o => o.text) : [] });
  }
  document.documentElement.dataset.aihNext = String(n);
  const passwords = Array.from(document.querySelectorAll('input[type="password"]')).some(visible);
  // Only a challenge you can actually see counts: Greenhouse and Lever keep
  // invisible reCAPTCHA/hCaptcha frames on every form.
  const shown = f => (f.checkVisibility ? f.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : visible(f)) && f.getBoundingClientRect().width > 50 && f.getBoundingClientRect().height > 50;
  const shownFrames = Array.from(document.querySelectorAll('iframe')).filter(shown).map(f => f.src || '');
  return { fields, passwords, shownFrames, text: (document.body?.innerText || '').slice(0, 20000), url: location.href };
}

function markInPage({ marks, banner }) {
  for (const { id, state, note } of marks) {
    const el = document.querySelector(`[data-aih-id="${id}"]`);
    if (!el) continue;
    const target = el.type === 'file' ? (el.closest('[role="group"], fieldset, .field, .application-question') || el.parentElement) : (el.getAttribute('role') === 'combobox' ? (el.closest('[class*="control"]') || el) : el);
    if (!target) continue;
    target.style.outline = state === 'filled' ? '2px solid #22c55e' : '3px solid #f59e0b';
    target.style.outlineOffset = '2px';
    if (note) target.title = note;
    if (state === 'ask' && !el.dataset.aihWatch) {
      el.dataset.aihWatch = '1';
      const label = el.dataset.aihLabel || '';
      const report = () => setTimeout(() => {
        let value = el.value;
        if (el.type === 'radio') value = el.checked ? (document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText || el.value) : '';
        if (el.tagName === 'SELECT') value = el.selectedIndex > 0 ? el.options[el.selectedIndex].text : '';
        if (el.getAttribute('role') === 'combobox') {
          const box = el.closest('[class*="control"]') || el.closest('[class*="container"]');
          value = box?.querySelector('[class*="singleValue"], [class*="single-value"]')?.innerText || el.value;
        }
        if (value && typeof window.aihRemember === 'function') window.aihRemember(label, String(value).trim());
      }, 300);
      el.addEventListener('change', report);
      el.addEventListener('focusout', report);
    }
  }
  if (banner && window.top === window && !document.getElementById('aih-form-filler-banner')) {
    const div = document.createElement('div');
    div.id = 'aih-form-filler-banner';
    div.setAttribute('role', 'status');
    div.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#4c1d95;color:#fff;font:14px/1.4 system-ui,sans-serif;padding:10px 44px 10px 16px;box-shadow:0 2px 8px rgba(0,0,0,.3)';
    div.textContent = banner;
    const close = document.createElement('button');
    close.textContent = '×';
    close.setAttribute('aria-label', 'Hide this message');
    close.style.cssText = 'position:absolute;right:10px;top:6px;background:none;border:0;color:#fff;font-size:22px;cursor:pointer';
    close.onclick = () => div.remove();
    div.appendChild(close);
    document.body.appendChild(div);
  }
}

function usableFrames(page) {
  return page.frames().filter(f => !/recaptcha|hcaptcha|challenges\.cloudflare|about:blank|googletagmanager|doubleclick/i.test(f.url()) || f === page.mainFrame());
}

export async function scanPage(page) {
  const results = [];
  for (const frame of usableFrames(page)) {
    try { results.push({ frame, ...(await frame.evaluate(scanInPage)) }); } catch { /* frame went away */ }
  }
  const frameUrls = results.flatMap(r => r.shownFrames ?? []);
  const main = results.find(r => r.frame === page.mainFrame()) ?? { text: '', url: page.url() };
  return {
    frames: results,
    fields: results.flatMap(r => r.fields.map(f => ({ ...f, frame: r.frame }))),
    passwords: results.some(r => r.passwords),
    botCheck: looksLikeBotCheck({ frameUrls, text: main.text }),
    closed: looksClosed(page.url(), main.text),
  };
}

// On a job page whose form is behind an "Apply" button, opens it. Only runs
// when the page has no form fields yet, so it can never send anything.
export async function openFormIfHidden(page) {
  const scan = await scanPage(page);
  if (scan.fields.some(f => f.kind !== 'checkbox')) return false;
  const apply = page.locator('a, button').filter({ hasText: /^\s*(?:apply|apply for this (?:job|position)|apply now|join us|postuler|i'?m interested|candidater)\s*$/i });
  const count = await apply.count();
  for (let i = 0; i < count; i++) {
    const el = apply.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    if ((await el.getAttribute('type')) === 'submit' && (await el.evaluate(e => Boolean(e.closest('form')?.querySelector('input:not([type=hidden]), textarea'))))) continue;
    await el.click();
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    await page.waitForTimeout(2500);
    return true;
  }
  return false;
}

async function fillCombobox(frame, locator, value) {
  await locator.click();
  await locator.fill('');
  await locator.pressSequentially(value.slice(0, 40), { delay: 30 });
  await frame.waitForTimeout(900);
  const options = frame.locator('[role="option"]:visible');
  const texts = await options.allInnerTexts().catch(() => []);
  const index = pickOption(texts, value);
  if (index == null) {
    await locator.press('Escape').catch(() => {});
    await locator.fill('').catch(() => {});
    return false;
  }
  await options.nth(index).click();
  return true;
}

async function applyField(field, plan) {
  const { frame } = field;
  const el = frame.locator(`[data-aih-id="${field.id}"]`);
  if (plan.action === 'upload') { await el.setInputFiles(plan.file); return true; }
  if (field.kind === 'text' || field.kind === 'textarea') { await el.fill(plan.value); return true; }
  if (field.kind === 'select') {
    const index = pickOption(field.options, plan.value);
    if (index == null) return false;
    await el.selectOption({ index });
    return true;
  }
  if (field.kind === 'combobox') return fillCombobox(frame, el, plan.value);
  if (field.kind === 'radio') {
    const index = pickOption(field.options, plan.value);
    if (index == null) return false;
    await frame.locator(`[data-aih-id="${field.optionIds[index]}"]`).check({ force: true });
    return true;
  }
  return false; // checkboxes are consents and choices: always yours
}

// Fills one pass over the current page. Files go first because some ATSs
// (Lever, Ashby) read the CV and pre-fill fields from it.
export async function fillPage(page, profile, files, { banner } = {}) {
  const report = { filled: [], uploaded: [], ask: [], skippedFilled: 0 };
  let scan = await scanPage(page);
  if (scan.botCheck) return { ...report, stop: 'bot_check' };
  if (scan.passwords) return { ...report, stop: 'sign_in' };
  const fileFields = scan.fields.filter(f => f.kind === 'file' && !f.hasValue);
  for (const field of fileFields) {
    const plan = planField(field, profile, files);
    if (plan.action !== 'upload') continue;
    try { await applyField(field, plan); report.uploaded.push(plan.which); } catch { /* left for you */ }
  }
  if (report.uploaded.length) { await page.waitForTimeout(3500); scan = await scanPage(page); }
  const marks = [];
  for (const field of scan.fields) {
    if (field.kind === 'file') {
      if (field.hasValue) { marks.push({ frame: field.frame, id: field.id, state: 'filled' }); continue; }
      if (field.required) { report.ask.push({ label: field.label, reason: 'file' }); marks.push({ frame: field.frame, id: field.id, state: 'ask', note: 'Attach this file yourself' }); }
      continue;
    }
    if (field.hasValue) { report.skippedFilled++; continue; }
    const plan = field.kind === 'checkbox' ? { action: 'ask', reason: 'checkbox' } : planField(field, profile, files);
    let done = false;
    if (plan.action === 'fill') { try { done = await applyField(field, plan); } catch { done = false; } }
    if (done) { report.filled.push({ label: field.label, source: plan.source }); marks.push({ frame: field.frame, id: field.id, state: 'filled' }); continue; }
    if (field.required || plan.action === 'fill' || field.kind === 'textarea') {
      report.ask.push({ label: field.label, required: field.required, reason: plan.reason ?? 'no_matching_option' });
      for (const id of field.optionIds ?? [field.id]) marks.push({ frame: field.frame, id, state: 'ask', label: field.label, note: 'Please answer this yourself' });
    }
  }
  for (const r of scan.frames) {
    const own = marks.filter(m => m.frame === r.frame);
    await r.frame.evaluate(({ labels }) => {
      for (const [id, label] of labels) { const el = document.querySelector(`[data-aih-id="${id}"]`); if (el) el.dataset.aihLabel = label; }
    }, { labels: own.filter(m => m.label).map(m => [m.id, m.label]) }).catch(() => {});
    await r.frame.evaluate(markInPage, { marks: own.map(({ id, state, note }) => ({ id, state, note })), banner: r.frame === page.mainFrame() ? banner : null }).catch(() => {});
  }
  return report;
}
