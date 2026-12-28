/**
 * Local usage metrics: one JSON line per event in `$DSH_HOME/attention-context/metrics.jsonl`, so that
 * real sessions can be analysed later (`npm run metrics`). Nothing is ever sent anywhere.
 *
 * Only numbers, booleans and short fixed labels are written. Prompts, answers, summaries, block titles,
 * commands, file paths and error texts never are: `clean` drops every string outside {@link LABEL_KEYS}.
 *
 * @module dsh-attention-context/metrics
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AttentionContextState } from './projection.ts'
import { pathMatches } from './validate.ts'

/** Bump when the meaning of a field changes. */
export const METRICS_VERSION = 1
/** The file is renamed to `metrics.1.jsonl` (replacing the previous one) once it is this large. */
export const MAX_METRICS_BYTES = 10 * 1024 * 1024

/** Fields allowed to hold a string, and only when it looks like a label. */
const LABEL_KEYS: ReadonlySet<string> = new Set(['plugin', 'model', 'trigger', 'mode', 'level', 'reason'])
const LABEL = /^[\w.:-]{1,64}$/u

export type MetricFields = Record<string, unknown>

/** Metrics file of this DSH home. */
export function metricsPath(): string {
  const home = process.env['DSH_HOME']?.trim()
  return join(home !== undefined && home.length > 0 ? home : join(homedir(), '.dsh'), 'attention-context', 'metrics.jsonl')
}

/** Keep numbers, booleans and whitelisted labels; drop everything else. */
export function clean(fields: MetricFields): Record<string, number | boolean | string> {
  const out: Record<string, number | boolean | string> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'boolean') out[key] = value
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = Math.round(value * 1000) / 1000
    else if (typeof value === 'string' && LABEL_KEYS.has(key) && LABEL.test(value)) out[key] = value
  }
  return out
}

/** Append-only writer. Failures are swallowed: metrics must never disturb a session. */
export class MetricsLog {
  private pending: Promise<void> = Promise.resolve()
  readonly path: string

  constructor(readonly enabled: boolean, path = metricsPath()) {
    this.path = path
  }

  write(sessionId: string, event: string, fields: MetricFields): void {
    if (!this.enabled) return
    const session = createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
    const line = `${JSON.stringify({ v: METRICS_VERSION, t: Date.now(), s: session, e: event, ...clean(fields) })}\n`
    this.pending = this.pending.then(async () => {
      try {
        await mkdir(dirname(this.path), { recursive: true })
        const size = await stat(this.path).then(info => info.size, () => 0)
        if (size >= MAX_METRICS_BYTES) await rename(this.path, this.path.replace(/\.jsonl$/u, '.1.jsonl'))
        await appendFile(this.path, line, { mode: 0o600 })
      } catch {
        // Read-only home, full disk, …: drop the line.
      }
    })
  }

  /** Wait until everything written so far is on disk. */
  flush(): Promise<void> {
    return this.pending
  }
}

const PATHS = /(?:[\w.-]+\/)+[\w.-]+|\b[\w-]+\.[A-Za-z][A-Za-z0-9]{0,5}\b/gu

/** What one finished step did, as counts. */
export interface StepMetrics {
  readonly calls: number
  readonly failed: number
  /** Calls that name a file without changing it. */
  readonly looks: number
  /** Looks at a file whose last appearance is inside a folded block: the fold did not keep what was needed. */
  readonly rereads: number
  /** Steps between the most recent of those folds and this step (absent without rereads). */
  readonly rereadAge?: number
}

export function stepMetrics(state: AttentionContextState, step: number): StepMetrics {
  const calls = state.steps[step - 1]?.calls ?? []
  const folded = state.order.map(id => state.blocks[id]!).filter(b => b.status === 'folded' && b.auto !== 'recall')
  let failed = 0
  let looks = 0
  let rereads = 0
  let age: number | undefined
  for (const call of calls) {
    if (call.failed !== undefined) failed += 1
    if (call.name.startsWith('context_') || (call.effects ?? []).some(effect => effect.kind === 'file')) continue
    const files = [...new Set([...call.brief.matchAll(PATHS)].map(match => match[0]))].filter(file => file.length >= 4)
    if (files.length === 0) continue
    looks += 1
    const block = files.map(file => lastSeen(state, file, step)).map(seen => folded.find(b => seen >= b.from && seen <= b.to)).find(b => b !== undefined)
    if (block === undefined) continue
    rereads += 1
    const since = step - (block.folded?.step ?? step)
    age = age === undefined ? since : Math.min(age, since)
  }
  return { calls: calls.length, failed, looks, rereads, ...age === undefined ? {} : { rereadAge: age } }
}

/** Last step before `step` that named `file`, or 0. */
function lastSeen(state: AttentionContextState, file: string, step: number): number {
  for (let s = step - 1; s >= 1; s -= 1) {
    for (const call of state.steps[s - 1]!.calls) {
      if (call.name.startsWith('context_')) continue
      if (pathMatches(file, call.brief) || (call.effects ?? []).some(effect => pathMatches(file, effect.what))) return s
    }
  }
  return 0
}
