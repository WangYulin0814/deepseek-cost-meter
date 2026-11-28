/**
 * Offline check of the cost fold: price tiers, official rates, per-model grouping,
 * retry handling, and the resulting wire value. Run with plain node.
 */
import { internals } from '../index.js'

const options = internals.resolveOptions({
  prices: {
    default: { peak: {}, offPeak: {} },
    models: {
      'deepseek-flash': {
        peak: { cacheHitInput: 0.04, cacheMissInput: 2, cacheWriteInput: 2, output: 8 },
        offPeak: { cacheHitInput: 0.02, cacheMissInput: 1, cacheWriteInput: 1, output: 4 },
      },
      'deepseek-v4-pro': {
        peak: { cacheHitInput: 0.3, cacheMissInput: 9, cacheWriteInput: 9, output: 27 },
        offPeak: { cacheHitInput: 0.15, cacheMissInput: 4.5, cacheWriteInput: 4.5, output: 13.5 },
      },
    },
  },
})

const failures = []
const check = (label, actual, expected) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  if (!same) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  console.log(`${same ? 'ok  ' : 'FAIL'} ${label} = ${JSON.stringify(actual)}`)
}

/** Beijing wall clock to epoch ms, so the fixtures do not depend on the test machine. */
const beijing = (iso) => Date.parse(`${iso}+08:00`)

// 2026-11-18 is a Wednesday.
check('weekday 10:00 is peak', internals.tierOf(beijing('2026-11-18T10:00:00'), options), 'peak')
check('weekday 12:00 is off-peak (window ends)', internals.tierOf(beijing('2026-11-18T12:00:00'), options), 'offPeak')
check('weekday 13:00 is off-peak', internals.tierOf(beijing('2026-11-18T13:00:00'), options), 'offPeak')
check('weekday 14:00 is peak', internals.tierOf(beijing('2026-11-18T14:00:00'), options), 'peak')
check('weekday 17:59 is peak', internals.tierOf(beijing('2026-11-18T17:59:00'), options), 'peak')
check('weekday 18:00 is off-peak', internals.tierOf(beijing('2026-11-18T18:00:00'), options), 'offPeak')
check('Saturday 10:00 is off-peak', internals.tierOf(beijing('2026-11-21T10:00:00'), options), 'offPeak')
check(
  'configured holiday is off-peak',
  internals.tierOf(beijing('2026-11-18T10:00:00'), internals.resolveOptions({ holidays: ['2026-11-18'] })),
  'offPeak',
)

/** Build one durable event. */
const event = (type, data, time) => ({ type, data, time, seq: 1 })
const header = (provider, model, time) => event('request/header', { header: { config: { provider, model } } }, time)
const message = (turn, step, usage, time) => event('assistant/message', { turn, step, usage }, time)

const usage = (input, cacheRead, output) => ({ inputTokens: input, cacheReadTokens: cacheRead, outputTokens: output })

const run = (events) => {
  let state = { provider: null, model: null, routeAt: null, byModel: {}, otherTotals: { cacheHit: 0, cacheMiss: 0, cacheWrite: 0, output: 0 }, last: null }
  for (const item of events) state = internals.fold(state, item, options)
  return internals.viewOf(state, options)
}

// 1M cache-hit + 1M missed input + 1M output on flash during peak:
// 1M*0.04 + 1M*2 + 1M*8 = 10.04 over the million-token unit -> 10.04 currency units.
const peakRun = run([
  header('deepseek-official', 'deepseek-flash', beijing('2026-11-18T10:00:00')),
  message(1, 1, usage(1_000_000, 1_000_000, 1_000_000), beijing('2026-11-18T10:01:00')),
])
check('peak flash cost', peakRun.cost, 10.04)

const offPeakRun = run([
  header('deepseek-official', 'deepseek-flash', beijing('2026-11-18T22:00:00')),
  message(1, 1, usage(1_000_000, 1_000_000, 1_000_000), beijing('2026-11-18T22:01:00')),
])
check('off-peak flash cost', offPeakRun.cost, 5.02)

// The tier comes from the request time, not the settlement time.
const crossingRun = run([
  header('deepseek-official', 'deepseek-flash', beijing('2026-11-18T11:59:00')),
  message(1, 1, usage(0, 0, 1_000_000), beijing('2026-11-18T12:05:00')),
])
check('tier follows request time', crossingRun.cost, 8)

const proRun = run([
  header('deepseek-official', 'deepseek-v4-pro', beijing('2026-11-18T10:00:00')),
  message(1, 1, usage(0, 0, 1_000_000), beijing('2026-11-18T10:01:00')),
])
check('peak v4-pro output', proRun.cost, 27)

// Two models in one session price independently.
const mixedRun = run([
  header('deepseek-official', 'deepseek-flash', beijing('2026-11-18T10:00:00')),
  message(1, 1, usage(0, 0, 1_000_000), beijing('2026-11-18T10:01:00')),
  header('deepseek-official', 'deepseek-v4-pro', beijing('2026-11-18T10:10:00')),
  message(1, 2, usage(0, 0, 1_000_000), beijing('2026-11-18T10:11:00')),
])
check('mixed models cost', mixedRun.cost, 35)
check('mixed models list', mixedRun.models, ['deepseek-flash', 'deepseek-v4-pro'])

// A retried step bills each attempt.
const retryRun = run([
  header('deepseek-official', 'deepseek-flash', beijing('2026-11-18T10:00:00')),
  message(1, 1, usage(0, 0, 1_000_000), beijing('2026-11-18T10:01:00')),
  event('llm/retry-started', { turn: 1, step: 1 }, beijing('2026-11-18T10:02:00')),
  message(1, 1, usage(0, 0, 1_000_000), beijing('2026-11-18T10:03:00')),
])
check('retry bills both attempts', retryRun.cost, 16)

// A repeated settlement for the same attempt replaces, not adds.
const replaceRun = run([
  header('deepseek-official', 'deepseek-flash', beijing('2026-11-18T10:00:00')),
  message(1, 1, usage(0, 0, 1_000_000), beijing('2026-11-18T10:01:00')),
  message(1, 1, usage(0, 0, 500_000), beijing('2026-11-18T10:01:00')),
])
check('same attempt replaces', replaceRun.cost, 4)

// Another provider adds nothing to the amount but is counted separately.
const foreignRun = run([
  header('bailian-tpp', 'qwen4-max-preview', beijing('2026-11-18T10:00:00')),
  message(1, 1, usage(1_000_000, 0, 1_000_000), beijing('2026-11-18T10:01:00')),
])
check('foreign route cost', foreignRun.cost, 0)
check('foreign route tokens', foreignRun.otherRouteTokens, 2_000_000)
check('foreign route hides cell', foreignRun.deepseek, false)

if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s)`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exitCode = 1
} else {
  console.log('\nall checks passed')
}
