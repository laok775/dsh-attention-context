#!/usr/bin/env node
/**
 * Summarise the plugin's local metrics files.
 *
 *   npm run metrics                       # this machine: $DSH_HOME/attention-context/metrics*.jsonl
 *   npm run metrics -- a.jsonl dir/ ...   # collected files or directories
 *   npm run metrics -- --json ...         # one JSON object per session
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const json = args.includes('--json')
const targets = args.filter(a => !a.startsWith('--'))
if (targets.length === 0) targets.push(join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'attention-context'))
const files = targets.flatMap((t) => {
  if (!existsSync(t)) return []
  return statSync(t).isDirectory() ? readdirSync(t).filter(f => f.endsWith('.jsonl')).sort().map(f => join(t, f)) : [t]
})
if (files.length === 0) {
  console.error(`no metrics files under ${targets.join(', ')}`)
  process.exit(1)
}

const sessions = new Map()
let bad = 0
for (const file of files) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line === '') continue
    let e
    try { e = JSON.parse(line) } catch { bad += 1; continue }
    if (!sessions.has(e.s)) {
      sessions.set(e.s, {
        session: e.s, plugin: undefined, model: undefined, steps: 0, peak: 0, requests: 0, uncached: 0, cached: 0, output: 0,
        tidies: 0, tidyFailed: 0, tidyUncached: 0, tidyCached: 0, tidyOutput: 0,
        proposed: 0, landed: 0, invalid: 0, openJob: 0, objected: 0, noShrink: 0, failed: 0, saved: 0,
        quotes: 0, quotesDropped: 0, recalls: 0, looks: 0, rereads: 0, rereadAges: [],
        compactions: [], reorganize: { requested: 0, failure: 0, looks: 0 }, userFolds: 0,
      })
    }
    const s = sessions.get(e.s)
    s.steps = Math.max(s.steps, e.step ?? 0)
    switch (e.e) {
      case 'session': s.plugin = e.plugin; break
      case 'request':
        s.model = e.model ?? s.model
        s.requests += 1; s.uncached += e.uncached; s.cached += e.cached; s.output += e.output
        s.peak = Math.max(s.peak, e.uncached + e.cached)
        break
      case 'step':
        s.looks += e.looks; s.rereads += e.rereads
        if (e.rereadAge !== undefined) s.rereadAges.push(e.rereadAge)
        break
      case 'tidy':
        s.tidies += 1; if (!e.ok) s.tidyFailed += 1
        s.tidyUncached += e.uncached ?? 0; s.tidyCached += e.cached ?? 0; s.tidyOutput += e.output ?? 0
        break
      case 'harvest':
        for (const k of ['proposed', 'landed', 'invalid', 'openJob', 'objected', 'noShrink', 'failed']) s[k] += e[k] ?? 0
        s.saved += (e.shadowed ?? 0) - (e.placeholder ?? 0)
        break
      case 'quotes': s.quotes += e.resolved; s.quotesDropped += e.dropped; break
      case 'recall': if (e.byModel) s.recalls += e.blocks; break
      case 'compact': s.compactions.push({ mode: e.mode, before: e.before, after: e.after, ok: e.ok, modelBlocks: e.modelBlocks, fallbackBlocks: e.fallbackBlocks, ms: e.ms }); break
      case 'reorganize': if (e.reason in s.reorganize) s.reorganize[e.reason] += 1; break
      case 'user-fold': s.userFolds += 1; break
    }
  }
}

if (json) {
  for (const s of sessions.values()) console.log(JSON.stringify(s))
  process.exit(0)
}
const k = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(Math.round(n)))
const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)}%` : '–')
const median = (xs) => { const v = [...xs].sort((a, b) => a - b); return v.length === 0 ? undefined : v[v.length >> 1] }
for (const s of sessions.values()) {
  const age = median(s.rereadAges)
  console.log([
    `${s.session}  v${s.plugin ?? '?'}  ${s.model ?? '?'}  ${s.steps} steps  peak ${k(s.peak)}`,
    `  main     ${s.requests} requests · uncached ${k(s.uncached)} · cached ${k(s.cached)} · output ${k(s.output)}`,
    `  tidy     ${s.tidies} calls (${s.tidyFailed} failed) · uncached ${k(s.tidyUncached)} · cached ${k(s.tidyCached)} · output ${k(s.tidyOutput)}`,
    `  folds    ${s.landed}/${s.proposed} landed · dropped: invalid ${s.invalid}, changed since ${s.objected}, job running ${s.openJob}, no gain ${s.noShrink}, error ${s.failed} · removed ${k(s.saved)}`,
    `  re-reads ${s.rereads}/${s.looks} looks (${pct(s.rereads, s.looks)})${age === undefined ? '' : ` · median ${age} steps after the fold`} · recalls ${s.recalls} · excerpts ${s.quotes} (${s.quotesDropped} dropped)`,
    ...s.compactions.map(c => `  compact  ${c.mode} ${k(c.before)} → ${k(c.after)}${c.ok ? '' : ' (nothing folded)'} · blocks: ${c.modelBlocks} model, ${c.fallbackBlocks} fallback · ${Math.round(c.ms / 1000)}s`),
    `  early    requested ${s.reorganize.requested} · failure signal ${s.reorganize.failure} · look signal ${s.reorganize.looks}`,
  ].join('\n'))
}
const all = [...sessions.values()]
const sum = key => all.reduce((n, s) => n + s[key], 0)
console.log(`\n${all.length} session(s) · re-reads ${pct(sum('rereads'), sum('looks'))} of looks · folds landed ${pct(sum('landed'), sum('proposed'))}${bad > 0 ? ` · ${bad} unreadable line(s) skipped` : ''}`)
