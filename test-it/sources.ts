import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { getSourceInfo, chooseStrategy, sinceFrom, readSourceFull, readSourceIncremental, revisionsRetentionMs, revisionsCover, countSourceLines } from '../lib/sources.ts'
import { sourceKeys } from '../lib/types.ts'
import { fakeAxios, noopLog, recordingLog } from './utils.ts'

const schema = sourceKeys.map(key => ({ key }))
const dataset = (over: Record<string, unknown> = {}) => ({ id: 's', title: 'Source', isRest: true, schema, rest: { history: true }, primaryKey: ['siret', 'code_qualification'], dataUpdatedAt: '2026-09-21T10:00:00.000Z', finalizedAt: '2026-09-21T10:00:00.000Z', ...over })
const info = (over: Partial<ReturnType<typeof baseInfo>> = {}) => ({ ...baseInfo(), ...over })
const baseInfo = () => ({ id: 's', title: 'Source', isRest: true, restHistory: true, hasHistory: true, retentionMs: Infinity, dataUpdatedAt: '2026-09-21T10:00:00.000Z', keys: [...sourceKeys] })

describe('sources', () => {
  it('reads the source info and checks its columns', async () => {
    const res = await getSourceInfo(fakeAxios({ 'GET /api/v1/datasets/s': () => dataset() }), { id: 's', title: 'Source' }, noopLog)
    assert.deepEqual(res, baseInfo())
    await assert.rejects(getSourceInfo(fakeAxios({ 'GET /api/v1/datasets/s': () => dataset({ schema: schema.filter(p => p.key !== 'lien_date_fin') }) }), { id: 's', title: 'Source' }, noopLog), /missing column "lien_date_fin"/)
    const file = await getSourceInfo(fakeAxios({ 'GET /api/v1/datasets/s': () => dataset({ isRest: undefined, rest: undefined, file: { name: 'x.csv' } }) }), { id: 's', title: 'Source' }, noopLog)
    assert.equal(file.isRest, false)
    assert.equal(file.restHistory, false)
    assert.equal(file.hasHistory, false)
  })

  it('tolerates the optional columns a file upload drops when they are empty', async () => {
    // data-fair removes a column from a file dataset when a new upload leaves it entirely empty
    const { log, messages } = recordingLog()
    const res = await getSourceInfo(fakeAxios({ 'GET /api/v1/datasets/s': () => dataset({ schema: schema.filter(p => !['email', 'site_internet'].includes(p.key)) }) }), { id: 's', title: 'Source' }, log)
    assert.deepEqual(res.keys, sourceKeys.filter(k => !['email', 'site_internet'].includes(k)))
    assert.ok(messages.some(m => m.level === 'warning' && m.msg.includes('email, site_internet')))
    const calls: string[] = []
    const axios = fakeAxios({ 'GET /api/v1/datasets/s/lines': () => ({ total: 0, results: [] }) }, calls)
    await readSourceFull(axios, res, noopLog, () => false)
    assert.ok(!calls[0].includes('email'), 'absent columns are not selected')
  })

  it('requires a primary key on siret and code_qualification to use the line history', async () => {
    for (const primaryKey of [undefined, ['siret'], ['siret', 'nom_qualification']]) {
      const { log, messages } = recordingLog()
      const res = await getSourceInfo(fakeAxios({ 'GET /api/v1/datasets/s': () => dataset({ primaryKey }) }), { id: 's', title: 'Source' }, log)
      assert.equal(res.restHistory, true)
      assert.equal(res.hasHistory, false, `primaryKey ${JSON.stringify(primaryKey)}`)
      assert.ok(messages.some(m => m.level === 'warning' && m.msg.includes('primary key')), `primaryKey ${JSON.stringify(primaryKey)}`)
    }
    const { log, messages } = recordingLog()
    const res = await getSourceInfo(fakeAxios({ 'GET /api/v1/datasets/s': () => dataset({ primaryKey: ['code_qualification', 'siret', 'organisme'] }) }), { id: 's', title: 'Source' }, log)
    assert.equal(res.hasHistory, true)
    assert.equal(messages.filter(m => m.level === 'warning').length, 0)
  })

  it('chooses the strategy from the mode, the source kind and the cursor', () => {
    assert.equal(chooseStrategy('auto', info({ isRest: false, restHistory: false, hasHistory: false })), 'full')
    assert.equal(chooseStrategy('auto', info({ restHistory: false, hasHistory: false }), '2026-09-21T09:00:00.000Z'), 'full')
    assert.equal(chooseStrategy('auto', info()), 'full')
    assert.equal(chooseStrategy('auto', info(), '2026-09-21T09:00:00.000Z'), 'incremental')
    assert.equal(chooseStrategy('full', info(), '2026-09-21T09:00:00.000Z'), 'full')
    assert.equal(chooseStrategy('incremental', info(), '2026-09-21T09:00:00.000Z'), 'incremental')
    assert.equal(chooseStrategy('incremental', info()), 'full')
    assert.throws(() => chooseStrategy('incremental', info({ isRest: false, restHistory: false, hasHistory: false }), '2026-09-21T09:00:00.000Z'), /not an editable dataset/)
    assert.throws(() => chooseStrategy('incremental', info({ restHistory: false, hasHistory: false }), '2026-09-21T09:00:00.000Z'), /line history/)
    assert.throws(() => chooseStrategy('incremental', info({ hasHistory: false }), '2026-09-21T09:00:00.000Z'), /has no primary key on siret and code_qualification/)
    assert.equal(chooseStrategy('auto', info({ hasHistory: false }), '2026-09-21T09:00:00.000Z'), 'full')
  })

  it('subtracts the overlap from the cursor', () => {
    assert.equal(sinceFrom('2026-09-21T10:00:00.000Z'), '2026-09-21T09:45:00.000Z')
  })

  it('reads every line in full mode with the source columns only', async () => {
    const calls: string[] = []
    const axios = fakeAxios({ 'GET /api/v1/datasets/s/lines': () => ({ total: 1, results: [{ siret: '1', code_qualification: 'c' }] }) }, calls)
    const lines = await readSourceFull(axios, info(), noopLog, () => false)
    assert.equal(lines.length, 1)
    assert.ok(calls[0].includes(`select=${encodeURIComponent(sourceKeys.join(','))}`) || calls[0].includes(`select=${sourceKeys.join('%2C')}`))
    assert.ok(calls[0].includes('size=10000'))
  })

  it('reads modified lines since a date and the deletions in incremental mode', async () => {
    const calls: string[] = []
    const axios = fakeAxios({
      'GET /api/v1/datasets/s/lines': (q) => { assert.equal(q.get('_updatedAt_gte'), '2026-09-21T09:45:00.000Z'); return { total: 1, results: [{ siret: '1', code_qualification: 'c', _updatedAt: '2026-09-21T09:50:00.000Z' }] } },
      'GET /api/v1/datasets/s/revisions': () => ({ total: 2, results: [{ _id: 'x', _updatedAt: '2026-09-21T09:55:00.000Z', _deleted: true, siret: '2', code_qualification: 'c' }, { _id: 'y', _updatedAt: '2026-09-21T09:00:00.000Z', siret: '3', code_qualification: 'c' }] })
    }, calls)
    const res = await readSourceIncremental(axios, info(), '2026-09-21T09:45:00.000Z', noopLog, () => false)
    assert.equal(res.modified.length, 1)
    assert.deepEqual([...res.deletedKeys], ['2|c'])
  })

  it('reads the retention of the revisions from the history TTL', () => {
    const day = 86400_000
    assert.equal(revisionsRetentionMs({ history: true }), Infinity)
    assert.equal(revisionsRetentionMs({ history: true, historyTTL: { active: false, delay: { value: 15, unit: 'days' } } }), Infinity)
    assert.equal(revisionsRetentionMs({ history: true, historyTTL: { active: true, delay: { value: 15, unit: 'days' } } }), 15 * day)
    assert.equal(revisionsRetentionMs({ history: true, historyTTL: { active: true, delay: { value: 15 } } }), 15 * day)
    assert.equal(revisionsRetentionMs({ history: true, historyTTL: { active: true, delay: { value: 12, unit: 'hours' } } }), day / 2)
    assert.equal(revisionsRetentionMs({ history: true, historyTTL: { active: true, delay: { value: 2, unit: 'weeks' } } }), 14 * day)
    assert.equal(revisionsRetentionMs({ history: true, historyTTL: { active: true, delay: { value: 1, unit: 'months' } } }), 30 * day)
    assert.equal(revisionsRetentionMs({ history: true, historyTTL: { active: true, delay: { value: 1, unit: 'years' } } }), 0)
  })

  it('trusts the revisions for a period younger than their retention minus one day, whatever their content', () => {
    const now = Date.parse('2026-10-07T12:00:00.000Z')
    const ttl15 = info({ retentionMs: 15 * 86400_000 })
    assert.equal(revisionsCover(ttl15, '2026-09-23T12:00:01.000Z', now), true)
    assert.equal(revisionsCover(ttl15, '2026-09-23T11:59:59.000Z', now), false)
    assert.equal(revisionsCover(ttl15, '2026-09-01T00:00:00.000Z', now), false)
    assert.equal(revisionsCover(info(), '2020-01-01T00:00:00.000Z', now), true, 'no TTL, nothing is purged')
    assert.equal(revisionsCover(info({ retentionMs: 86400_000 / 2 }), '2026-10-07T11:59:00.000Z', now), false, 'a retention below the margin never covers')
    assert.equal(revisionsCover(info({ retentionMs: 0 }), '2026-10-07T11:59:00.000Z', now), false)
  })

  it('counts the lines of a source', async () => {
    const axios = fakeAxios({ 'GET /api/v1/datasets/s/lines': (q) => { assert.equal(q.get('size'), '0'); return { total: 42, results: [] } } })
    assert.equal(await countSourceLines(axios, info()), 42)
  })
})
