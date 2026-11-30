import type { RunFunction, ProcessingContext } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'
import type { CurrentState, PreviousState } from './types.ts'
import { lineKey } from './types.ts'
import { today as parisToday } from './dates.ts'
import { diff } from './diff.ts'
import { bulkLines } from './data-fair.ts'
import { checkHistoryDataset, countCurrentLines, readHistoryState } from './history.ts'
import { chooseStrategy, countSourceLines, getSourceInfo, readSourceFull, readSourceIncremental, revisionsCover, sinceFrom, type Mode, type SourceInfo, type Strategy } from './sources.ts'

let shouldBeStopped = false
export const isStopped = () => shouldBeStopped
export const stop = async () => { shouldBeStopped = true }

// above this share of the organism's current lines, reading the whole history state beats siret_in batches
const fullHistoryReadRatio = 0.01

type Plan = { info: SourceInfo, strategy: Strategy }

export const run: RunFunction<ProcessingConfig> = async (context) => {
  shouldBeStopped = false
  const { processingConfig: config, axios, log } = context
  const today = parisToday()
  const organisme = config.organisme
  const state = config.state ?? {}

  const history = await checkHistoryDataset(axios, config.dataset, log)

  const plans: Plan[] = []
  for (const ref of config.sourceDatasets) {
    const info = await getSourceInfo(axios, ref, log)
    const strategy = chooseStrategy(config.mode as Mode, info, state[info.id]?.cursor)
    await log.info(`${info.title}: ${strategy}`)
    plans.push({ info, strategy })
  }
  if (isStopped()) return

  // the history does not know which source a key comes from: one full source means a full run
  let strategy: Strategy = plans.every(p => p.strategy === 'incremental') ? 'incremental' : 'full'
  await log.step(`Loading the ${strategy} state of ${organisme}`)

  let current: CurrentState = new Map()
  let touchedKeys: Set<string> | undefined

  if (strategy === 'incremental') {
    touchedKeys = new Set()
    for (const { info } of plans) {
      const since = sinceFrom(state[info.id]!.cursor!)
      if (!revisionsCover(info, since)) {
        await log.warning(`the revisions of ${info.title} do not cover the period since ${since}, switching to a full run`)
        strategy = 'full'
        break
      }
      const res = await readSourceIncremental(axios, info, since, log, isStopped)
      if (isStopped()) return
      for (const line of res.modified) {
        const key = lineKey(line)
        if (current.has(key)) throw new Error(`duplicate key ${key} in the source datasets`)
        current.set(key, line)
        touchedKeys.add(key)
      }
      for (const key of res.deletedKeys) if (!current.has(key)) touchedKeys.add(key)
      await log.info(`${info.title}: ${res.modified.length} line(s) modified, ${res.deletedKeys.size} deleted since ${since}`)
    }
  }

  const readFull = async () => {
    const lines: CurrentState = new Map()
    for (const { info } of plans) {
      for (const line of await readSourceFull(axios, info, log, isStopped)) {
        const key = lineKey(line)
        if (lines.has(key)) throw new Error(`duplicate key ${key} in the source datasets`)
        lines.set(key, line)
      }
      if (isStopped()) break
    }
    await log.info(`${lines.size} line(s) in the source datasets`)
    return lines
  }

  if (strategy === 'full') {
    touchedKeys = undefined
    current = await readFull()
    if (isStopped()) return
  }

  let previous: PreviousState | undefined
  if (touchedKeys) {
    const total = await countCurrentLines(axios, history.id, organisme)
    const sirets = [...new Set([...touchedKeys].map(key => key.split('|')[0]))]
    const readAll = touchedKeys.size > total * fullHistoryReadRatio
    previous = await readHistoryState(axios, history.id, organisme, today, log, isStopped, readAll ? undefined : sirets)
    if (isStopped()) return
    // after a run, every source line has exactly one current history line: a deletion the revisions did not record
    // (all lines deleted at once, line history switched off and on...) shows as a difference of counts
    let expected = total
    for (const key of touchedKeys) expected += (current.has(key) ? 1 : 0) - (previous.get(key)?.current ? 1 : 0)
    let sourcesTotal = 0
    for (const { info } of plans) sourcesTotal += await countSourceLines(axios, info)
    if (expected !== sourcesTotal) {
      await log.warning(`the incremental read would leave ${expected} current line(s) in the history for ${sourcesTotal} line(s) in the source datasets, switching to a full run`)
      touchedKeys = undefined
      current = await readFull()
      if (isStopped()) return
    }
  }
  if (!touchedKeys) {
    previous = await readHistoryState(axios, history.id, organisme, today, log, isStopped)
    if (isStopped()) return
  }

  // an empty or misconfigured source would close every current line of the organism
  if (!touchedKeys && current.size === 0 && [...previous!.values()].some(entry => entry.current)) {
    throw new Error(`no line in the source datasets while the history has current lines for ${organisme}: refusing to close them all`)
  }

  await log.step('Computing the changes')
  const { ops, stats } = diff(previous!, current, organisme, today, touchedKeys)
  await log.info(`changes: created=${stats.created}, closed=${stats.closed}, updated=${stats.updated}, reopened=${stats.reopened}, deleted=${stats.deleted}, unchanged=${stats.unchanged}`)
  if (isStopped()) return

  if (ops.length) {
    await log.step(`Writing ${ops.length} operation(s) in the history`)
    const result = await bulkLines(axios, history.id, ops, log, isStopped)
    if (isStopped()) return
    await log.info(`written: ok=${result.nbOk}, not modified=${result.nbNotModified}, already handled=${result.nbMissing}`)
  }

  await saveCursors(context, plans)
}

// the cursor is the source dataUpdatedAt seen at the start of the run: anything written later is re-examined next time
const saveCursors = async (context: ProcessingContext<ProcessingConfig>, plans: Plan[]) => {
  const state = { ...(context.processingConfig.state ?? {}) }
  for (const { info } of plans) {
    if (info.dataUpdatedAt) state[info.id] = { cursor: info.dataUpdatedAt }
  }
  // patchConfig is typed for the datasetMode switch only, but patches any config property
  await context.patchConfig({ state } as any)
}
