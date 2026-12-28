/** Local usage metrics, spans outside blocks, and refused manual folds. */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { clean } from '../src/metrics.ts'
import { applyEvent, initialState, PLUGIN_VERSION } from '../src/index.ts'
import { projectWireView, DEFAULT_WIRE_STRATEGY, wireViewSchema } from '../src/projection.ts'
import { run } from './fixture.ts'
import type { ScriptStep } from './fixture.ts'

const bash = (command: string): ScriptStep => ({ tool: 'bash', args: { command } })
const root = fileURLToPath(new URL('..', import.meta.url))

describe('local usage metrics', () => {
  it('keeps numbers and labels only', () => {
    expect(clean({ step: 3, ok: true, model: 'flash-1', title: 'secret', reason: 'a long sentence', trigger: '/etc/passwd', n: Number.NaN }))
      .toEqual({ step: 3, ok: true, model: 'flash-1' })
  })

  it('matches the package version', () => {
    expect(PLUGIN_VERSION).toBe((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version)
  })

  it('records requests, steps, folds and re-reads without any content, and the summary script reads them', async () => {
    const home = mkdtempSync(join(tmpdir(), 'attention-metrics-'))
    const previous = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home
    try {
      const { ctx, agent, service } = await run([
        bash('cat src/secret-name.ts'), bash('cat src/other.ts'),
        { tool: 'context_tidy', args: {} },
        bash('echo wait'), bash('cat src/secret-name.ts'), { text: 'done' },
      ], {
        outputChars: 1500,
        config: { metrics: true, backgroundTidy: true, tidyEveryTokens: 0, idleTidyTokens: 0 },
        tidyAnswer: '{"blocks":[{"from":1,"to":2,"title":"CONFIDENTIAL","decision":"fold","summary":"PRIVATE SUMMARY"}]}',
        setup: (c) => {
          c.on('agent/pre-step', async ({ agent: a }, next) => {
            await c.attentionContext.tidySettled(a.session)
            return next()
          }, { prepend: true })
        },
      })
      try {
        await service.metrics.flush()
        const file = join(home, 'attention-context', 'metrics.jsonl')
        const text = readFileSync(file, 'utf8')
        const lines = text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
        expect(lines[0]).toMatchObject({ e: 'session', plugin: PLUGIN_VERSION, tidyEveryTokens: 0 })
        expect(lines.filter(l => l['e'] === 'step').map(l => l['step'])).toEqual([1, 2, 3, 4, 5])
        expect(lines.find(l => l['e'] === 'harvest')).toMatchObject({ proposed: 1, landed: 1 })
        expect(lines.find(l => l['e'] === 'step' && l['step'] === 5)).toMatchObject({ looks: 1, rereads: 1 })
        for (const leak of ['secret-name', 'CONFIDENTIAL', 'PRIVATE', agent.session.id, 'please do the task']) expect(text).not.toContain(leak)
        const summary = execFileSync('node', [join(root, 'scripts/metrics-summary.mjs'), home + '/attention-context'], { encoding: 'utf8' })
        expect(summary).toContain('folds    1/1 landed')
        expect(summary).toContain('1 session(s)')
      } finally { await ctx.fiber.dispose() }
    } finally {
      if (previous === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = previous
    }
  })

  it('writes nothing when off', async () => {
    const home = mkdtempSync(join(tmpdir(), 'attention-metrics-'))
    const previous = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home
    try {
      const { ctx, service } = await run([bash('cat a'), { text: 'done' }])
      await service.metrics.flush()
      await ctx.fiber.dispose()
      expect(existsSync(join(home, 'attention-context'))).toBe(false)
    } finally {
      if (previous === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = previous
    }
  })
})

describe('steps outside blocks', () => {
  it('labels steps a block-less compaction replaced as a checkpoint, not as open steps', () => {
    let state = initialState()
    let seq = 0
    const push = (event: Record<string, unknown>) => {
      seq += 1
      state = applyEvent(state, { seq: SessionSeq(seq), time: seq, ...event } as unknown as SessionEvent)
      return seq
    }
    const seqs: number[] = []
    for (let i = 0; i < 4; i += 1) {
      push({ type: 'step/start', data: {} })
      seqs.push(push({ type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: 'x'.repeat(400) }], source: { kind: 'user' } } }))
    }
    push({
      type: 'user/message', surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs[2] }, sourceEventSeqs: seqs.slice(0, 3),
      data: { content: [{ type: 'text', text: 'summary of steps 1-3' }], source: { kind: 'compact-checkpoint', compactionId: 'c' } },
    })
    const view = projectWireView(state, DEFAULT_WIRE_STRATEGY)
    expect(view.spans.map(({ kind, from, to }) => ({ kind, from, to }))).toEqual([
      { kind: 'checkpoint', from: 1, to: 3 },
      { kind: 'open', from: 4, to: 4 },
    ])
    expect(view.totals.tailTokens).toBe(view.spans[1]!.tokens)
    expect(wireViewSchema.parse(view)).toEqual(view)
  })

  it('leaves steps open when a manual fold is refused', async () => {
    const { ctx, agent, service } = await run([bash('cat a'), bash('cat b'), { text: 'done' }], { outputChars: 10 })
    try {
      const before = service.state(agent.session).order.length
      expect(() => service.userFoldSteps(agent.session, 1, 1)).toThrow(/cannot be folded/u)
      expect(service.state(agent.session).order.length).toBe(before)
    } finally { await ctx.fiber.dispose() }
  })
})
