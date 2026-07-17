/* recuter — résumé import
 * Drop in past résumés -> extract text in the browser -> Supabase `import`
 * function parses skills/keywords/certs -> review what's new -> merge into profile.
 */
'use strict';

const cfg = window.RECUTER_CONFIG || {};
const FN_URL = `${(cfg.SUPABASE_URL || '').replace(/\/$/, '')}/functions/v1/import`;

// pdf.js needs its worker; pin it to the same version loaded in import.html.
if (window.pdfjsLib) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

const CATEGORY_LABELS = {
  geospatial: 'Geospatial & GIS',
  remoteSensing: 'Remote Sensing',
  uasOperations: 'UAS / Drone Operations',
  programManagement: 'Program & Project Management',
  technical: 'Technical',
  tools: 'Tools & Platforms',
  other: 'Other',
};
const labelFor = (k) =>
  CATEGORY_LABELS[k] || k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());

const $ = (sel) => document.querySelector(sel);
const el = {
  drop: $('#drop'),
  files: $('#files'),
  browse: $('#browse'),
  fileList: $('#fileList'),
  pasteText: $('#pasteText'),
  addPaste: $('#addPaste'),
  clear: $('#clear'),
  parse: $('#parse'),
  status: $('#status'),
  review: $('#review'),
  reviewSummary: $('#reviewSummary'),
  proposed: $('#proposed'),
  checkAll: $('#checkAll'),
  checkNone: $('#checkNone'),
  commit: $('#commit'),
};

let batch = []; // { name, text } — résumés queued for parsing
let proposed = null; // last preview payload

function setStatus(kind, html) {
  el.status.className = `status ${kind}`;
  el.status.innerHTML = html;
}

// ── text extraction ────────────────────────────────────────
async function extractText(file) {
  const name = file.name || 'résumé';
  const lower = name.toLowerCase();

  if (lower.endsWith('.pdf')) {
    if (!window.pdfjsLib) throw new Error('PDF reader failed to load');
    const buf = await file.arrayBuffer();
    const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
    let out = '';
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      out += content.items.map((it) => it.str).join(' ') + '\n';
    }
    return out.trim();
  }

  if (lower.endsWith('.docx')) {
    if (!window.mammoth) throw new Error('DOCX reader failed to load');
    const buf = await file.arrayBuffer();
    const res = await window.mammoth.extractRawText({ arrayBuffer: buf });
    return (res.value || '').trim();
  }

  if (lower.endsWith('.txt') || lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return (await file.text()).trim();
  }

  // .doc (old Word) and anything else isn't reliably readable in-browser.
  throw new Error('unsupported type — save as PDF, DOCX, TXT, or paste the text');
}

function renderFileList() {
  el.fileList.innerHTML = '';
  batch.forEach((item, i) => {
    const li = document.createElement('li');
    const words = item.text ? item.text.split(/\s+/).length : 0;
    li.innerHTML =
      `<span class="fl-name">${item.name}</span>` +
      `<span class="fl-meta">${words ? words.toLocaleString() + ' words' : 'empty'}</span>` +
      `<button class="fl-x muted-link" data-i="${i}" type="button" title="Remove">×</button>`;
    el.fileList.appendChild(li);
  });
  el.parse.disabled = batch.length === 0;
}

async function addFiles(fileArr) {
  const files = [...fileArr];
  if (!files.length) return;
  setStatus('work', `<span class="spinner"></span>Reading ${files.length} file${files.length === 1 ? '' : 's'}…`);
  let ok = 0;
  const problems = [];
  for (const f of files) {
    try {
      const text = await extractText(f);
      if (text.length < 40) {
        problems.push(`${f.name}: little/no readable text (scanned image?)`);
        continue;
      }
      batch.push({ name: f.name, text });
      ok++;
    } catch (err) {
      problems.push(`${f.name}: ${err.message || err}`);
    }
  }
  renderFileList();
  if (problems.length && ok) {
    setStatus('warn', `Added ${ok}. Skipped: ${problems.join('; ')}`);
  } else if (problems.length) {
    setStatus('bad', `Couldn't read: ${problems.join('; ')}`);
  } else {
    setStatus('good', `${batch.length} résumé${batch.length === 1 ? '' : 's'} ready. Click Parse when you're set.`);
  }
}

// ── parse (preview) ────────────────────────────────────────
async function parse() {
  if (!batch.length) return;
  if (!cfg.SUPABASE_URL) {
    setStatus('bad', 'Missing Supabase config — set SUPABASE_URL in config.js.');
    return;
  }
  el.parse.disabled = true;
  el.review.hidden = true;
  setStatus('work', `<span class="spinner"></span>Parsing ${batch.length} résumé${batch.length === 1 ? '' : 's'} and comparing to your profile…`);

  try {
    const data = await callFn({ resumes: batch });
    proposed = data.proposed || { skills: {}, seo_keywords: [], certifications: [] };
    renderProposed(data);
  } catch (err) {
    setStatus('bad', `Parse failed: ${String(err.message || err)}`);
  } finally {
    el.parse.disabled = batch.length === 0;
  }
}

function checkbox(value, label, extra) {
  const id = 'c' + Math.random().toString(36).slice(2);
  const l = document.createElement('label');
  l.className = 'prop-item';
  l.innerHTML =
    `<input type="checkbox" id="${id}" checked />` +
    `<span>${label}${extra ? ` <span class="prop-extra">${extra}</span>` : ''}</span>`;
  l.querySelector('input').__value = value;
  return l;
}

function renderProposed(data) {
  const c = data.counts || {};
  const total = (c.newSkills || 0) + (c.newKeywords || 0) + (c.newCertifications || 0);
  el.proposed.innerHTML = '';

  if (!total) {
    el.reviewSummary.textContent = '';
    el.review.hidden = false;
    el.commit.disabled = true;
    setStatus('good', `Parsed ${c.resumes || batch.length}. Nothing new — your profile already covers everything found.`);
    warnFailures(data.failures);
    return;
  }
  el.commit.disabled = false;

  // Skills, grouped by category.
  const skills = proposed.skills || {};
  const cats = Object.keys(skills).filter((k) => (skills[k] || []).length);
  if (cats.length) {
    const grp = document.createElement('div');
    grp.className = 'prop-group';
    grp.innerHTML = `<h3>New skills (${c.newSkills})</h3>`;
    for (const cat of cats) {
      const sec = document.createElement('div');
      sec.className = 'prop-cat';
      sec.innerHTML = `<div class="prop-cat-label">${labelFor(cat)}</div>`;
      const items = document.createElement('div');
      items.className = 'prop-items';
      for (const s of skills[cat]) {
        const cb = checkbox({ kind: 'skill', cat, value: s }, s);
        items.appendChild(cb);
      }
      sec.appendChild(items);
      grp.appendChild(sec);
    }
    el.proposed.appendChild(grp);
  }

  // SEO keywords.
  if ((proposed.seo_keywords || []).length) {
    const grp = document.createElement('div');
    grp.className = 'prop-group';
    grp.innerHTML = `<h3>New SEO / ATS keywords (${c.newKeywords})</h3>`;
    const items = document.createElement('div');
    items.className = 'prop-items';
    for (const kw of proposed.seo_keywords) {
      items.appendChild(checkbox({ kind: 'keyword', value: kw }, kw));
    }
    grp.appendChild(items);
    el.proposed.appendChild(grp);
  }

  // Certifications.
  if ((proposed.certifications || []).length) {
    const grp = document.createElement('div');
    grp.className = 'prop-group';
    grp.innerHTML = `<h3>New certifications (${c.newCertifications})</h3>`;
    const items = document.createElement('div');
    items.className = 'prop-items';
    for (const cert of proposed.certifications) {
      const extra = [cert.issuer, cert.year].filter(Boolean).join(' · ');
      items.appendChild(checkbox({ kind: 'cert', value: cert }, cert.name, extra));
    }
    grp.appendChild(items);
    el.proposed.appendChild(grp);
  }

  el.reviewSummary.textContent = `${total} new item${total === 1 ? '' : 's'} from ${c.resumes || batch.length} résumé${(c.resumes || batch.length) === 1 ? '' : 's'}`;
  el.review.hidden = false;
  setStatus('good', 'Review below. Uncheck anything you don\'t want, then save.');
  warnFailures(data.failures);
  el.review.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function warnFailures(failures) {
  if (failures && failures.length) {
    setStatus('warn', `Note: some batches couldn't be parsed — ${failures.join('; ')}`);
  }
}

// ── commit ─────────────────────────────────────────────────
function collectSelection() {
  const skills = {};
  const seo_keywords = [];
  const certifications = [];
  el.proposed.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    if (!cb.checked) return;
    const v = cb.__value;
    if (!v) return;
    if (v.kind === 'skill') {
      (skills[v.cat] = skills[v.cat] || []).push(v.value);
    } else if (v.kind === 'keyword') {
      seo_keywords.push(v.value);
    } else if (v.kind === 'cert') {
      certifications.push(v.value);
    }
  });
  return { skills, seo_keywords, certifications };
}

async function commit() {
  const sel = collectSelection();
  const n =
    Object.values(sel.skills).reduce((a, l) => a + l.length, 0) +
    sel.seo_keywords.length +
    sel.certifications.length;
  if (!n) {
    setStatus('warn', 'Nothing selected — check at least one item.');
    return;
  }
  el.commit.disabled = true;
  setStatus('work', `<span class="spinner"></span>Saving ${n} item${n === 1 ? '' : 's'} to your profile…`);
  try {
    const data = await callFn({ commit: true, ...sel });
    const a = data.added || {};
    setStatus(
      'good',
      `Saved. Added ${a.skills || 0} skills, ${a.seo_keywords || 0} keywords, ${a.certifications || 0} certifications to your master profile.`,
    );
    el.review.hidden = true;
    proposed = null;
    // Clear the queue so a re-parse doesn't re-propose what we just saved.
    batch = [];
    renderFileList();
  } catch (err) {
    setStatus('bad', `Save failed: ${String(err.message || err)}`);
    el.commit.disabled = false;
  }
}

// ── backend call ───────────────────────────────────────────
async function callFn(body) {
  const res = await fetch(FN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: cfg.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${cfg.SUPABASE_ANON_KEY}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ── wire up ────────────────────────────────────────────────
el.browse.addEventListener('click', () => el.files.click());
el.files.addEventListener('change', (e) => {
  addFiles(e.target.files);
  el.files.value = '';
});

['dragenter', 'dragover'].forEach((ev) =>
  el.drop.addEventListener(ev, (e) => {
    e.preventDefault();
    el.drop.classList.add('dragging');
  }),
);
['dragleave', 'drop'].forEach((ev) =>
  el.drop.addEventListener(ev, (e) => {
    e.preventDefault();
    if (ev === 'dragleave' && el.drop.contains(e.relatedTarget)) return;
    el.drop.classList.remove('dragging');
  }),
);
el.drop.addEventListener('drop', (e) => {
  if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
});

el.fileList.addEventListener('click', (e) => {
  const btn = e.target.closest('.fl-x');
  if (!btn) return;
  batch.splice(Number(btn.dataset.i), 1);
  renderFileList();
});

el.addPaste.addEventListener('click', () => {
  const text = el.pasteText.value.trim();
  if (text.length < 40) {
    setStatus('warn', 'Paste a bit more text first.');
    return;
  }
  batch.push({ name: `Pasted résumé ${batch.length + 1}`, text });
  el.pasteText.value = '';
  renderFileList();
  setStatus('good', `Added. ${batch.length} in the batch.`);
});

el.clear.addEventListener('click', () => {
  batch = [];
  proposed = null;
  renderFileList();
  el.review.hidden = true;
  setStatus('info', 'Cleared. Add résumés to start again.');
});

el.parse.addEventListener('click', parse);
el.commit.addEventListener('click', commit);
el.checkAll.addEventListener('click', () =>
  el.proposed.querySelectorAll('input[type="checkbox"]').forEach((c) => (c.checked = true)),
);
el.checkNone.addEventListener('click', () =>
  el.proposed.querySelectorAll('input[type="checkbox"]').forEach((c) => (c.checked = false)),
);

renderFileList();
