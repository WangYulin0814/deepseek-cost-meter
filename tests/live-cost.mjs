/** Recompute the live session's cost from its projection row, using the official rates. */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const dir = 'C:/Users/Ephemeral/.dsh/storages/session_projcache/sessions'
const newest = readdirSync(dir)
  .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
  .sort((left, right) => right.at - left.at)[0].name
const raw = readFileSync(join(dir, newest), 'utf8')

const keyIndex = raw.indexOf('"deepseekCost"')
const start = raw.indexOf('{', keyIndex)
let depth = 0
let end = start
for (let index = start; index < raw.length; index += 1) {
  if (raw[index] === '{') depth += 1
  else if (raw[index] === '}') {
    depth -= 1
    if (depth === 0) { end = index; break }
  }
}
const row = JSON.parse(raw.slice(start, end + 1))
console.log('file', newest)
console.log('row ver', row.ver, '| provider', row.val.provider, '| model', row.val.model, '| deepseek', row.val.deepseek)

const RATES = {
  'deepseek-flash': { peak: { hit: 0.04, miss: 2, out: 8 }, offPeak: { hit: 0.02, miss: 1, out: 4 } },
  'deepseek-v4-pro': { peak: { hit: 0.3, miss: 9, out: 27 }, offPeak: { hit: 0.15, miss: 4.5, out: 13.5 } },
}

let total = 0
for (const [model, tiers] of Object.entries(row.val.byModel)) {
  const rates = RATES[model] ?? RATES['deepseek-flash']
  for (const tier of ['peak', 'offPeak']) {
    const buckets = tiers[tier]
    const rate = rates[tier]
    const cost = (
      buckets.cacheHit * rate.hit
      + buckets.cacheMiss * rate.miss
      + buckets.cacheWrite * rate.miss
      + buckets.output * rate.out
    ) / 1_000_000
    total += cost
    if (buckets.cacheHit + buckets.cacheMiss + buckets.output === 0) continue
    console.log(
      `${model} ${tier.padEnd(8)} hit ${buckets.cacheHit.toLocaleString()} x ${rate.hit}`
      + ` + miss ${buckets.cacheMiss.toLocaleString()} x ${rate.miss}`
      + ` + out ${buckets.output.toLocaleString()} x ${rate.out}`
      + ` = ${cost.toFixed(6)}`,
    )
  }
}
const display = total < 0.0001 ? '<0.0001' : total < 1 ? total.toFixed(4) : total.toFixed(2)
console.log(`TOTAL ${total.toFixed(6)}  =>  chip shows ¥${display}`)
