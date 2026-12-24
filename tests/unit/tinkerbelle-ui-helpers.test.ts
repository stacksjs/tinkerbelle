import { describe, expect, test } from 'bun:test'
import { shortcutKeys } from '../../resources/functions/desktop-bridge'
import { fuzzyFilter, fuzzyScore } from '../../resources/functions/fuzzy'
import { trimHover } from '../../resources/functions/hover-text'
import {
  computeLineDiff,
  exportResultAs,
  extractTemplateVarSpecs,
  normalizeSqlFingerprint,
  substituteTemplateVars,
  tinkerValueToPlain,
} from '../../resources/functions/power-tools'
import { neighbourhood } from '../../resources/functions/relation-graph'
import { gridOf, tableOf, viewRows } from '../../resources/functions/tinker-table'
import { renderTinkerValue } from '../../resources/functions/tinker-value'

describe('UI helper edge-case regressions', () => {
  test('power-tools prevents __proto__ pollution, supports BigInt SQL, backtick SQL reports, $1/negative N+1, Int32Array diff, and {{var=default}}', () => {
    const polluted = tinkerValueToPlain({
      t: 'object',
      entries: [
        ['__proto__', { t: 'object', entries: [['polluted', { t: 'boolean', v: true }]] }],
        ['name', { t: 'string', v: 'safe' }],
      ],
    }) as Record<string, unknown>
    expect(({} as any).polluted).toBeUndefined()
    expect(polluted.name).toBe('safe')

    const sql = exportResultAs('sql', { rows: [{ id: 9007199254740993n, name: 'Ada' }], tableName: 'users' })
    expect(sql).toContain('VALUES (9007199254740993, \'Ada\')')

    const report = exportResultAs('report', {
      queries: [{ sql: 'SELECT `id` FROM `users` WHERE id = $1 AND delta = -5', durationMs: 1.5 }],
    })
    expect(report).toContain('``SELECT `id` FROM `users` WHERE id = $1 AND delta = -5``')

    expect(normalizeSqlFingerprint('SELECT * FROM users WHERE id = $1 AND offset = -42')).toBe(
      normalizeSqlFingerprint('SELECT * FROM users WHERE id = $2 AND offset = 99'),
    )

    const diff = computeLineDiff('a\nb\nc\nd\ne', 'a\nb\nx\nd\ne')
    expect(diff.added).toBe(1)
    expect(diff.removed).toBe(1)
    expect(diff.unchanged).toBe(4)

    const template = 'User.where("role", "{{role = admin}}").limit({{limit=25}})'
    expect(extractTemplateVarSpecs(template)).toEqual([
      { name: 'role', defaultValue: 'admin' },
      { name: 'limit', defaultValue: '25' },
    ])
    expect(substituteTemplateVars(template, { role: '' })).toBe('User.where("role", "admin").limit(25)')
    expect(substituteTemplateVars(template, { role: 'owner', limit: '5' })).toBe('User.where("role", "owner").limit(5)')
  })

  test('tinker-table rejects empty [{}] and handles malformed/non-finite numeric sort cleanly', () => {
    expect(tableOf({ t: 'array', items: [{ t: 'object', entries: [] }] })).toBeNull()
    expect(gridOf({ t: 'array', items: [{ t: 'object', entries: [] }] })).toBeNull()
    expect(tableOf({ t: 'array', items: [null as any] })).toBeNull()

    const rows = viewRows(
      { columns: ['label', 'score'], rows: [['a', 'Infinity'], ['b', '2'], ['c', '10']], more: 0 },
      '',
      { column: 1, descending: false },
    )
    // Because 'Infinity' is not finite, column falls back to lexicographic sort instead of NaN/Infinity chaos
    expect(rows.map(r => r[1])).toEqual(['10', '2', 'Infinity'])
  })

  test('tinker-value bounds deep recursion and renders truncated Map and empty Model cleanly', () => {
    let deep: any = { t: 'number', v: 1 }
    for (let i = 0; i < 40; i++)
      deep = { t: 'array', items: [deep] }
    expect(renderTinkerValue(deep)).toContain('[array]')
    expect(renderTinkerValue({ t: 'map', size: 10, entries: [], more: 10 })).toContain('... 10 more')
    expect(renderTinkerValue({ t: 'model', model: 'User', attributes: [] })).toBe('User {}')
    expect(renderTinkerValue(null)).toBe('null')
  })

  test('relation-graph preserves relation.name, deduplicates edges, and keeps expanded nodes closed', () => {
    const models = [
      {
        name: 'Post',
        relations: [
          { kind: 'belongsTo', model: 'User', name: 'author' },
          { kind: 'belongsTo', model: 'User', name: 'reviewer' },
          { kind: 'belongsTo', model: 'User', name: 'author' },
        ],
      },
      { name: 'User', relations: [{ kind: 'hasMany', model: 'Post' }] },
    ]
    const graph = neighbourhood(models, ['Post', 'User'])
    expect(graph.edges.filter(e => e.source === 'Post' && e.target === 'User').map(e => e.label)).toEqual([
      'belongsTo (author)',
      'belongsTo (reviewer)',
    ])
    expect(graph.nodes.find(n => n.id === 'User')?.expandable).toBe(false)
  })

  test('fuzzy ranks camelCase boundaries and multi-word queries accurately', () => {
    expect(fuzzyScore('gu', 'getUser')).toBeGreaterThan(fuzzyScore('gu', 'debug_output'))
    expect(fuzzyFilter('user count', ['Order.list()', 'User.count()', 'User.first()'], x => x)[0]).toBe('User.count()')
  })

  test('hover-text handles CRLF, tilde/4-backtick fences, and maxLines <= 0', () => {
    expect(trimHover('a\r\nb\r\nc', 0)).toBe('a\n\n2 more lines')
    const fenced = '````ts\nconst a = 1\nconst b = 2\n````'
    const trimmed = trimHover(fenced, 2)
    expect(trimmed).toContain('````\n\n2 more lines')
    const tilde = '~~~ts\nconst a = 1\nconst b = 2\n~~~'
    expect(trimHover(tilde, 2)).toContain('~~~\n\n2 more lines')
  })

  test('desktop-bridge formats Backspace per platform', () => {
    expect(shortcutKeys(['mod', 'shift', 'backspace'], 'MacIntel')).toEqual(['\u2318', '\u21E7', '\u232B'])
    expect(shortcutKeys(['mod', 'shift', 'backspace'], 'Win32')).toEqual(['Ctrl', 'Shift', 'Backspace'])
  })
})
