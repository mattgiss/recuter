// ============================================================
// recuter — import
//
// Batch-parse your own past résumés into your master profile.
// Give it the plain text of one or more résumés and it:
//   1. extracts skills, SEO/ATS keywords, and certifications with Claude
//      (processed in small batches so 30 résumés don't blow the context),
//   2. dedupes everything against your current profile,
//   3. returns a PREVIEW of only what's NEW — nothing is written yet.
//
// Call again with { commit: true, ... } and the selected items to merge
// them into the profile: skills + seo_keywords on the singleton row, and
// new rows in `certifications`. Only adds — never deletes or overwrites
// your curated experience.
//
// Secrets (set with `supabase secrets set`):
//   ANTHROPIC_API_KEY   — your Anthropic API key
// Provided automatically by the platform:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// ============================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') ?? ''
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

const EXTRACT_MODEL = 'claude-haiku-4-5-20251001'
const BATCH_SIZE = 6 // résumés per Claude extraction call
const MAX_RESUMES = 60
const MAX_CHARS_PER_RESUME = 20000

// Canonical skill buckets — must match the labels the generator knows about.
const CATEGORIES = [
  'geospatial',
  'remoteSensing',
  'uasOperations',
  'programManagement',
  'technical',
  'tools',
  'other',
] as const
type Category = (typeof CATEGORIES)[number]

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  })

// ── Anthropic Messages API (REST, no SDK) ──────────────────
async function claude(opts: {
  model: string
  system?: string
  prompt: string
  maxTokens: number
}): Promise<string> {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: opts.model,
      max_tokens: opts.maxTokens,
      ...(opts.system ? { system: opts.system } : {}),
      messages: [{ role: 'user', content: opts.prompt }],
    }),
  })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(`Anthropic ${res.status}: ${detail}`)
  }
  const data = await res.json()
  return (data.content ?? [])
    .filter((b: { type: string }) => b.type === 'text')
    .map((b: { text: string }) => b.text)
    .join('')
    .trim()
}

// Parse a JSON object out of a model reply, tolerating ```json fences.
function parseJson(raw: string): any {
  const cleaned = raw.replace(/```json/gi, '').replace(/```/g, '').trim()
  try {
    return JSON.parse(cleaned)
  } catch {
    // Last resort: grab the outermost {...} span.
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1))
    throw new Error('Could not parse model JSON')
  }
}

// Normalize a skill/keyword for dedupe: lowercase, collapse whitespace,
// drop trailing parentheticals like "Python (in progress)".
const norm = (s: string) =>
  String(s)
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9+/#.\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

// ── Extraction ─────────────────────────────────────────────
const EXTRACT_SYSTEM = `You extract structured career data from résumés. You return ONLY valid JSON.
You never invent skills, keywords, or certifications that are not clearly supported by the text.`

function extractPrompt(resumes: { name: string; text: string }[]) {
  const docs = resumes
    .map(
      (r, i) =>
        `----- RÉSUMÉ ${i + 1}${r.name ? ` (${r.name})` : ''} -----\n${r.text.slice(
          0,
          MAX_CHARS_PER_RESUME,
        )}`,
    )
    .join('\n\n')

  return `Extract skills, ATS/SEO keywords, and certifications from the résumé(s) below.

Return ONLY compact JSON with this exact shape:
{
  "skills": {
    "geospatial": [],        // GIS, mapping, spatial analysis, ArcGIS, cartography
    "remoteSensing": [],     // photogrammetry, sensors, GPS/GNSS, aerial data
    "uasOperations": [],     // drones/UAS, flight ops, Part 107, field data collection
    "programManagement": [], // agile/scrum, PM, stakeholder, delivery, leadership, process
    "technical": [],         // languages, databases, cloud, data engineering, QA
    "tools": [],             // named software/platforms (Jira, VS Code, ArcGIS Pro, Adobe…)
    "other": []              // real skills that fit none of the above
  },
  "seo_keywords": [],        // concise ATS keyword phrases a recruiter/ATS would scan for
  "certifications": [ { "name": "", "issuer": "", "year": "" } ]
}

Rules:
- Put every skill in the single best-fitting bucket; use "other" only when nothing fits.
- Prefer canonical, résumé-ready names (e.g. "ArcGIS Pro", not "arcgis").
- Deduplicate within your own output.
- seo_keywords are short noun phrases (2-4 words), not sentences.
- Only include certifications explicitly stated. Omit year/issuer if unknown (empty string).
- Do not include soft-skill filler ("hard worker", "team player").

RÉSUMÉ(S):
${docs}

Return only the JSON object. Nothing else.`
}

type Extracted = {
  skills: Record<Category, string[]>
  seo_keywords: string[]
  certifications: { name: string; issuer: string; year: string }[]
}

function emptyExtract(): Extracted {
  return {
    skills: Object.fromEntries(CATEGORIES.map((c) => [c, []])) as Record<
      Category,
      string[]
    >,
    seo_keywords: [],
    certifications: [],
  }
}

// Merge a raw model result into an accumulator, deduping as we go.
function fold(acc: Extracted, raw: any) {
  const seenSkill = new Map<string, true>()
  for (const cat of CATEGORIES)
    for (const s of acc.skills[cat]) seenSkill.set(norm(s), true)

  const skillsIn = (raw?.skills ?? {}) as Record<string, unknown>
  for (const cat of CATEGORIES) {
    const list = Array.isArray(skillsIn[cat]) ? (skillsIn[cat] as unknown[]) : []
    for (const item of list) {
      const val = String(item ?? '').trim()
      if (!val) continue
      const key = norm(val)
      if (!key || seenSkill.has(key)) continue
      seenSkill.set(key, true)
      acc.skills[cat].push(val)
    }
  }

  const seenKw = new Set(acc.seo_keywords.map(norm))
  for (const kw of Array.isArray(raw?.seo_keywords) ? raw.seo_keywords : []) {
    const val = String(kw ?? '').trim()
    const key = norm(val)
    if (!val || !key || seenKw.has(key)) continue
    seenKw.add(key)
    acc.seo_keywords.push(val)
  }

  const seenCert = new Set(acc.certifications.map((c) => norm(c.name)))
  for (const c of Array.isArray(raw?.certifications) ? raw.certifications : []) {
    const name = String(c?.name ?? '').trim()
    const key = norm(name)
    if (!name || !key || seenCert.has(key)) continue
    seenCert.add(key)
    acc.certifications.push({
      name,
      issuer: String(c?.issuer ?? '').trim(),
      year: String(c?.year ?? '').trim(),
    })
  }
}

// ── Profile loading ────────────────────────────────────────
async function loadProfile(db: ReturnType<typeof createClient>) {
  const [profile, certs] = await Promise.all([
    db.from('profile').select('*').eq('id', 1).single(),
    db.from('certifications').select('*').order('sort_order'),
  ])
  if (profile.error) throw new Error(`profile: ${profile.error.message}`)
  return { p: profile.data as any, certifications: (certs.data ?? []) as any[] }
}

// Everything the profile already has, as normalized lookup sets.
function existingIndex(prof: Awaited<ReturnType<typeof loadProfile>>) {
  const skills = new Set<string>()
  for (const list of Object.values((prof.p.skills ?? {}) as Record<string, string[]>))
    for (const s of list ?? []) skills.add(norm(s))
  const keywords = new Set((prof.p.seo_keywords ?? []).map(norm))
  const certs = new Set(prof.certifications.map((c) => norm(c.name)))
  return { skills, keywords, certs }
}

// ── Handler ────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)
  if (!ANTHROPIC_API_KEY) return json({ error: 'ANTHROPIC_API_KEY not set' }, 500)

  let payload: any
  try {
    payload = await req.json()
  } catch {
    return json({ error: 'invalid JSON body' }, 400)
  }

  const db = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false },
  })

  try {
    // ── COMMIT: merge the selected items into the profile ──
    if (payload?.commit) {
      const prof = await loadProfile(db)
      const idx = existingIndex(prof)

      // Skills: add selected, keeping existing, deduped per category.
      const merged: Record<string, string[]> = {
        ...((prof.p.skills ?? {}) as Record<string, string[]>),
      }
      let addedSkills = 0
      const inSkills = (payload.skills ?? {}) as Record<string, unknown>
      for (const cat of Object.keys(inSkills)) {
        const list = Array.isArray(inSkills[cat]) ? (inSkills[cat] as unknown[]) : []
        const target = (merged[cat] = merged[cat] ?? [])
        const seen = new Set(target.map(norm))
        for (const item of list) {
          const val = String(item ?? '').trim()
          const key = norm(val)
          if (!val || !key || seen.has(key) || idx.skills.has(key)) continue
          seen.add(key)
          target.push(val)
          addedSkills++
        }
      }

      // SEO keywords: append + dedupe.
      const keywords = [...((prof.p.seo_keywords ?? []) as string[])]
      const seenKw = new Set(keywords.map(norm))
      let addedKeywords = 0
      for (const kw of Array.isArray(payload.seo_keywords) ? payload.seo_keywords : []) {
        const val = String(kw ?? '').trim()
        const key = norm(val)
        if (!val || !key || seenKw.has(key)) continue
        seenKw.add(key)
        keywords.push(val)
        addedKeywords++
      }

      const upd = await db
        .from('profile')
        .update({ skills: merged, seo_keywords: keywords, updated_at: new Date().toISOString() })
        .eq('id', 1)
      if (upd.error) throw new Error(`profile update: ${upd.error.message}`)

      // Certifications: insert new rows (deduped by name).
      let addedCerts = 0
      const wantCerts = Array.isArray(payload.certifications)
        ? payload.certifications
        : []
      const nextOrder =
        prof.certifications.reduce((m, c) => Math.max(m, c.sort_order ?? 0), 0) + 1
      const rows = wantCerts
        .map((c: any) => ({
          name: String(c?.name ?? '').trim(),
          issuer: String(c?.issuer ?? '').trim() || null,
          year: String(c?.year ?? '').trim() || null,
        }))
        .filter((c: any) => c.name && !idx.certs.has(norm(c.name)))
        .map((c: any, i: number) => ({ ...c, sort_order: nextOrder + i, current: true }))
      if (rows.length) {
        const ins = await db.from('certifications').insert(rows)
        if (ins.error) throw new Error(`certifications insert: ${ins.error.message}`)
        addedCerts = rows.length
      }

      return json({
        committed: true,
        added: { skills: addedSkills, seo_keywords: addedKeywords, certifications: addedCerts },
      })
    }

    // ── PREVIEW: extract + dedupe, write nothing ──
    const rawResumes = Array.isArray(payload?.resumes) ? payload.resumes : []
    const resumes = rawResumes
      .map((r: any) => ({
        name: String(r?.name ?? '').trim(),
        text: String(r?.text ?? '').trim(),
      }))
      .filter((r: any) => r.text.length >= 40)
      .slice(0, MAX_RESUMES)

    if (!resumes.length)
      return json(
        { error: 'No usable résumé text. Add at least one résumé with readable text.' },
        400,
      )

    const acc = emptyExtract()
    const failures: string[] = []
    for (let i = 0; i < resumes.length; i += BATCH_SIZE) {
      const batch = resumes.slice(i, i + BATCH_SIZE)
      try {
        const raw = await claude({
          model: EXTRACT_MODEL,
          system: EXTRACT_SYSTEM,
          maxTokens: 2048,
          prompt: extractPrompt(batch),
        })
        fold(acc, parseJson(raw))
      } catch (e) {
        failures.push(
          `résumés ${i + 1}-${i + batch.length}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        )
      }
    }

    // Keep only what's genuinely new vs the current profile.
    const prof = await loadProfile(db)
    const idx = existingIndex(prof)

    const newSkills: Record<string, string[]> = {}
    let newSkillCount = 0
    for (const cat of CATEGORIES) {
      const fresh = acc.skills[cat].filter((s) => !idx.skills.has(norm(s)))
      if (fresh.length) {
        newSkills[cat] = fresh
        newSkillCount += fresh.length
      }
    }
    const newKeywords = acc.seo_keywords.filter((k) => !idx.keywords.has(norm(k)))
    const newCerts = acc.certifications.filter((c) => !idx.certs.has(norm(c.name)))

    return json({
      preview: true,
      counts: {
        resumes: resumes.length,
        newSkills: newSkillCount,
        newKeywords: newKeywords.length,
        newCertifications: newCerts.length,
      },
      proposed: { skills: newSkills, seo_keywords: newKeywords, certifications: newCerts },
      failures,
    })
  } catch (err) {
    return json({ error: String(err instanceof Error ? err.message : err) }, 500)
  }
})
