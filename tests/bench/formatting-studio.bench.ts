import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SqlFormatTrustStore } from '../../src/main/sql-format-trust'
import { loadVariaFormatConfigForScriptPath } from '../../src/main/varia-format-config'
import {
  buildAttributedDiff,
  defaultEnabledStyleClasses,
  defaultSqlFormatStyleOptions,
  VARIA_FORMAT_CONFIG_FILENAME,
  type FormatSqlResult,
  type SqlFormatStyleOptions
} from '../../src/shared/formatting'
import { defaultSettings } from '../../src/shared/settings/catalog'
import {
  computeMinimalTextEdits,
  mapSelectionsThroughTextEdits,
  type TextSelection
} from '../../src/renderer/src/editor/text-ops'
import { PREVIEW_MAX_LINES, readCappedModelSql } from '../../src/renderer/src/settings/SqlFormattingPreview'
import { SqlFormattingService } from '../../src/renderer/src/services/sql-formatting'
import type { QueryDocument } from '../../src/renderer/src/documents'
import { buildRealistic10kFixture, createMountedBenchEditor } from './fixtures/format-10k'
import { median, record } from './harness'

it('measures realistic 10,000-line Format on execute mounted-editor renderer pipeline latency', async () => {
  const doc: QueryDocument = { id: 'bench-10k', name: 'Bench10k.sql', dirty: false, savedVersionId: null, database: 'master' }
  const settings = {
    getSnapshot: () => ({
      revision: 1,
      loaded: true,
      values: { ...defaultSettings, 'textEditor.sqlFormatting.formatOnExecute': true }
    })
  }

  // Realistic 10,000-line casing-drift fixture (< 250K chars) applied through a mounted editor stub
  // (exercises computeMinimalTextEdits + executeEdits + mapSelectionsThroughTextEdits).
  const fixture = buildRealistic10kFixture()
  expect(fixture.lineCount).toBeGreaterThanOrEqual(10_000)
  expect(fixture.unformatted.length).toBeLessThan(250_000)

  const fakeResult: FormatSqlResult = {
    dialect: 'sqlserver',
    formattedSql: fixture.formatted,
    changed: true,
    wouldChange: true,
    aborted: false,
    report: {
      verified: true,
      idempotent: true,
      changed: true,
      wouldChange: true,
      lintOnly: false,
      aborted: false,
      linesOverWidth: 0,
      changedTokensByClass: { layout: 0, casing: 5000, normalize: 0, rewrite: 0 },
      inactiveRules: [],
      conflicts: [],
      skippedSpans: [],
      ambiguousColumns: [],
      directivesSeen: [],
      sentinelsMasked: 0
    }
  }
  const execSvc = new SqlFormattingService(
    { formatSql: async () => ({ ok: true as const, value: fakeResult }) },
    settings
  )
  await execSvc.ensureLoaded()
  const execSamples: number[] = []
  for (let i = 0; i < 8; i++) {
    const m = createMountedBenchEditor(fixture.unformatted)
    m.editor.setSelections([
      { selectionStartLineNumber: 5_000, selectionStartColumn: 5, positionLineNumber: 5_000, positionColumn: 5 }
    ])
    const t0 = performance.now()
    const status = await execSvc.maybeFormatOnExecute(doc, m.model, m.editor)
    const elapsed = performance.now() - t0
    expect(status).toBe('applied')
    expect(m.model.getValue()).toBe(fixture.formatted)
    if (i >= 2) execSamples.push(elapsed)
  }
  record({
    id: 'node.formatStudio.formatOnExecute10kLinesMs',
    value: median(execSamples),
    unit: 'ms',
    detail: `10,000-line realistic casing-drift fixture (${fixture.unformatted.length.toLocaleString('en-US')} chars, ~5,000 changed lines) via mounted editor stub (diff + executeEdits + selection mapping), median of 6 warm runs`
  })
})

it('measures 15,000-line preview latency per edit (past cap vs within cap)', () => {
  const lines15k = Array.from({ length: 15_000 }, (_, i) => `SELECT ${i + 1} AS col_${i + 1} FROM dbo.Orders;`)
  const m = createMountedBenchEditor(lines15k.join('\n'))
  const baseline = readCappedModelSql(m.model)
  expect(baseline.truncated).toBe(true)

  // 1. Edit past line 500 (line 14,990): readCappedModelSql reads only first 500 lines / 32 KB and detects identical slice
  const pastCapSamples: number[] = []
  for (let i = 0; i < 25; i++) {
    m.editLine(14_990, `SELECT ${i} AS edited_tail FROM dbo.Orders;`)
    const t0 = performance.now()
    const next = readCappedModelSql(m.model)
    const changed = next.text !== baseline.text
    const elapsed = performance.now() - t0
    expect(changed).toBe(false)
    if (i >= 5) pastCapSamples.push(elapsed)
  }
  record({
    id: 'node.formatStudio.previewEditPastCap15kMs',
    value: median(pastCapSamples),
    unit: 'ms',
    detail: '15,000-line Monaco PieceTree edit at line 14,990 (readCappedModelSql + slice equality check past 500-line/32 KB cap), median of 20 warm runs'
  })

  // 2. Edit within cap (line 10): readCappedModelSql + capped diff attribution + minimal edit
  const withinCapSamples: number[] = []
  for (let i = 0; i < 20; i++) {
    m.editLine(10, `select ${i} as edited_head from dbo.Orders;`)
    const t0 = performance.now()
    const next = readCappedModelSql(m.model)
    const formatted = next.text.replace(`select ${i} as edited_head from`, `SELECT ${i} AS edited_head FROM`)
    const diff = buildAttributedDiff(next.text, formatted, defaultSqlFormatStyleOptions, 'tsql', undefined, defaultEnabledStyleClasses, { maxRows: PREVIEW_MAX_LINES + 1 })
    const edits = computeMinimalTextEdits(next.text, formatted)
    const elapsed = performance.now() - t0
    expect(diff.length).toBeGreaterThan(0)
    expect(edits.length).toBe(1)
    if (i >= 5) withinCapSamples.push(elapsed)
  }
  record({
    id: 'node.formatStudio.previewEditWithinCap15kMs',
    value: median(withinCapSamples),
    unit: 'ms',
    detail: '15,000-line Monaco PieceTree edit at line 10 (capped read + capped diff attribution + minimal edit), median of 15 warm runs'
  })
})

it('measures diff attribution on a ~30K-char 1-line SELECT formatted to ~4K lines (MF2)', () => {
  const colCount = 4_200
  const cols = Array.from({ length: colCount }, (_, i) => `c${i}`)
  const oneLineSource = `select ${cols.join(', ')} from t;`
  expect(oneLineSource.length).toBeGreaterThan(28_000)
  const formattedMultiLine = `SELECT\n${cols.map((c, idx) => `    ${c}${idx < cols.length - 1 ? ',' : ''}`).join('\n')}\nFROM dbo.t;`
  const opts: SqlFormatStyleOptions = {
    ...defaultSqlFormatStyleOptions,
    qualifyDefaultSchema: 'connectionDefault'
  }
  const allClasses = { layout: true, casing: true, normalize: true, rewrite: true }

  // Warmup + measure full buildAttributedDiff (every row attributed linearly with cached deleted-line lexing)
  const samples: number[] = []
  for (let i = 0; i < 12; i++) {
    const t0 = performance.now()
    const diff = buildAttributedDiff(oneLineSource, formattedMultiLine, opts, 'tsql', undefined, allClasses)
    const elapsed = performance.now() - t0
    expect(diff.length).toBe(colCount + 3)
    expect(diff.at(-1)?.attributedRules).toContain('qualifyDefaultSchema')
    if (i >= 2) samples.push(elapsed)
  }
  record({
    id: 'node.formatStudio.attributeDiff30kOneLineMs',
    value: median(samples),
    unit: 'ms',
    detail: `~${Math.round(oneLineSource.length / 1000)}K-char 1-line SELECT formatted to ${colCount.toLocaleString('en-US')} lines (linear cached buildAttributedDiff), median of 10 warm runs`
  })
})

it('measures resolveFolderConfig cache hit vs cache miss (bypassCache)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'varia-fmt-folder-bench-'))
  try {
    const repo = join(root, 'repo')
    const nested = join(repo, 'src', 'queries', 'reporting')
    await mkdir(nested, { recursive: true })
    const scriptPath = join(nested, 'monthly.sql')
    await writeFile(scriptPath, 'SELECT 1;\n', 'utf8')
    await writeFile(join(repo, VARIA_FORMAT_CONFIG_FILENAME), JSON.stringify({ defaultProfile: 'river' }), 'utf8')
    const deps = { tmpdir: () => join(root, '__synthetic_tmp__'), homedir: () => join(root, '__synthetic_home__'), includeDefaultPosixTempRoots: false }
    const trust = new SqlFormatTrustStore(join(root, 'trust.json'), deps)
    await trust.trust(repo)

    // Warm cache
    const warm = await loadVariaFormatConfigForScriptPath(scriptPath, trust, deps)
    expect(warm.trusted).toBe(true)
    expect(warm.profileId).toBe('river')

    const hitSamples: number[] = []
    for (let i = 0; i < 45; i++) {
      const t0 = performance.now()
      const res = await loadVariaFormatConfigForScriptPath(scriptPath, trust, deps)
      const elapsed = performance.now() - t0
      expect(res.profileId).toBe('river')
      if (i >= 5) hitSamples.push(elapsed)
    }

    const missSamples: number[] = []
    for (let i = 0; i < 45; i++) {
      const t0 = performance.now()
      const res = await loadVariaFormatConfigForScriptPath(scriptPath, trust, { ...deps, bypassCache: true })
      const elapsed = performance.now() - t0
      expect(res.profileId).toBe('river')
      if (i >= 5) missSamples.push(elapsed)
    }

    const hitMedian = median(hitSamples)
    const missMedian = median(missSamples)
    expect(hitMedian).toBeLessThan(missMedian)

    record(
      {
        id: 'node.formatStudio.resolveFolderConfigHitMs',
        value: hitMedian,
        unit: 'ms',
        detail: '3-level nested project folder config cache hit (with real stat/symlink validation), median of 40 warm runs'
      },
      {
        id: 'node.formatStudio.resolveFolderConfigMissMs',
        value: missMedian,
        unit: 'ms',
        detail: '3-level nested project folder config cache miss (bypassCache: true), median of 40 warm runs'
      }
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('measures mapSelectionsThroughTextEdits with 1,000 cursors across realistic multi-hunk minimal edits', () => {
  const fixture = buildRealistic10kFixture()
  const edits = computeMinimalTextEdits(fixture.unformatted, fixture.formatted)
  expect(edits.length).toBeGreaterThanOrEqual(2_000)
  const cursors: TextSelection[] = Array.from({ length: 1000 }, (_, i) => {
    const ln = Math.min(fixture.lineCount, Math.max(1, Math.floor((i + 1) * (fixture.lineCount / 1000))))
    return { selectionStartLineNumber: ln, selectionStartColumn: 1, positionLineNumber: ln, positionColumn: 5 }
  })

  const samples: number[] = []
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now()
    const mapped = mapSelectionsThroughTextEdits(fixture.unformatted, fixture.formatted, edits, cursors)
    const elapsed = performance.now() - t0
    expect(mapped).toHaveLength(1000)
    expect(mapped[999]!.positionLineNumber).toBe(cursors[999]!.positionLineNumber)
    if (i >= 5) samples.push(elapsed)
  }
  record({
    id: 'node.formatStudio.mapSelections1kCursors10kLinesMs',
    value: median(samples),
    unit: 'ms',
    detail: `1,000 cursors through ${edits.length.toLocaleString('en-US')} minimal edits on 10,000-line realistic fixture (mapSelectionsThroughTextEdits), median of 15 warm runs`
  })
})
