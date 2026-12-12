import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash, webcrypto } from 'node:crypto'
import { validateLittleNavmapSource } from '../shared/littleNavmapSource.js'
import { extractLittleNavmap } from '../src/StaffNavdataAdmin'
import { extractThailand } from '../src/staffThailandNavdataImporterRuntime'

afterEach(() => {
  delete (window as any).initSqlJs
  vi.unstubAllGlobals()
})

function sqliteFixture(source: string) {
  const bytes = new TextEncoder().encode(`original SQLite bytes: ${source}`)
  const close = vi.fn()
  const query = (sql: string): Record<string, unknown>[] => {
    if (sql.includes('sqlite_master')) return ['metadata', 'airport', 'approach', 'approach_leg', 'transition', 'transition_leg'].map(name => ({ name }))
    if (sql.includes('FROM metadata')) return [{ airac_cycle: '2612', data_source: source, db_version_major: 14, db_version_minor: 29 }]
    if (sql.includes('SELECT * FROM airport')) return [{ airport_id: 1, name: 'Airport', laty: 18, lonx: 99, altitude: 1000 }]
    if (sql.includes('FROM runway_end')) return [{ name: '36', laty: 18, lonx: 99, altitude: 1000, heading: 360, offset_threshold: 0 }]
    if (sql.includes('FROM approach_leg')) return [{ approach_leg_id: 1, approach_id: 1, type: 'TF', fix_ident: 'FIX', fix_laty: 18, fix_lonx: 99 }]
    if (sql.includes('FROM approach')) return [{ approach_id: 1, airport_code: 'VTCC', type: 'GPS', suffix: 'A', fix_ident: 'STAR1A', runway_name: '36' }]
    return []
  }
  ;(window as any).initSqlJs = async () => ({ Database: class {
    exec(sql: string) {
      const rows = query(sql)
      if (!rows.length) return []
      const columns = Object.keys(rows[0])
      return [{ columns, values: rows.map(row => columns.map(column => row[column])) }]
    }
    close = close
  } })
  vi.stubGlobal('crypto', webcrypto)
  const file = { name: 'little_navmap_navigraph.sqlite', size: bytes.length, arrayBuffer: async () => bytes.buffer } as File
  return { file, bytes, close }
}

describe('Little Navmap provider compatibility', () => {
  it.each(['NG', 'NAVIGRAPH', 'JEPPESEN'])('accepts %s without relabeling its metadata', source => {
    expect(validateLittleNavmapSource(source)).toBe(source)
  })
  it.each(['', 'OTHER', 'JEPPESEN_OTHER', null])('rejects unsupported source %s', source => {
    expect(() => validateLittleNavmapSource(source)).toThrow('Unexpected navdata source')
  })
  describe.each([
    ['staff component', extractLittleNavmap],
    ['all Thailand runtime', extractThailand],
  ] as const)('%s extraction', (_name, extract) => {
    it.each(['NG', 'NAVIGRAPH', 'JEPPESEN'])('preserves %s and the original file SHA-256', async source => {
      const { file, bytes, close } = sqliteFixture(source)
      const before = bytes.slice()
      const result = await extract(file, () => {})
      expect(result.meta.dataSource).toBe(source)
      expect(result.meta.sourceSha256).toBe(createHash('sha256').update(bytes).digest('hex'))
      expect(result.meta.cycle).toBe('2612')
      expect(bytes).toEqual(before)
      expect(close).toHaveBeenCalledOnce()
    })
    it('rejects unsupported metadata and closes SQLite', async () => {
      const { file, close } = sqliteFixture('OTHER')
      await expect(extract(file, () => {})).rejects.toThrow('Unexpected navdata source OTHER')
      expect(close).toHaveBeenCalledOnce()
    })
  })
})
