// S20 Plan and Go: turns the estimated tasks and the settings into a forecast of cost and time. It runs in the browser,
// so the numbers follow the sliders at once. There is no history of past builds yet: the figures in ASSUMED are stated
// assumptions, shown on the page, to be replaced by measured ones as builds finish.
import type { PlanParams, Task } from '../api/expressPlan'

export const SCOPES = ['Must only', 'Must and Should', 'Everything'] as const

/** Upwork's own figures for full-stack developers, read on 25 December 2026. */
export const UPWORK = { median: 25, low: 16, high: 35, url: 'https://www.upwork.com/hire/full-stack-developers/cost/' }

export const ASSUMED = {
  /** Share of a task an AI agent can take on, by how well it fits. */
  fit: { high: 0.8, medium: 0.5, low: 0.1 },
  /** People's time to brief an agent and check its work, for each hour of work it takes over. */
  supervise: 0.25,
  /** AI usage for each hour of developer work an agent takes over, USD. */
  agentUsd: 3,
  /** Extra time for each review round, as a share of the task. */
  review: 0.06,
  /** Part of a working day that goes into the tasks. */
  focus: 0.8,
  /** Lost time for each person after the first, for keeping in step. */
  coordination: 0.04,
  /** Servers and backups while building, USD a month of 21 working days. */
  hostingMonth: 60,
}

export const PARAMS: { key: Exclude<keyof PlanParams, 'otherCosts'>; label: string; min: number; max: number; step: number; hint: string; fmt: (v: number) => string }[] = [
  { key: 'scope', label: 'What to build', min: 0, max: 2, step: 1, hint: 'Leave out what can wait', fmt: (v) => SCOPES[v] },
  { key: 'builders', label: 'Builders', min: 1, max: 6, step: 1, hint: 'People working on it', fmt: (v) => `${v} ${v === 1 ? 'person' : 'people'}` },
  { key: 'hoursPerDay', label: 'Hours per day', min: 2, max: 10, step: 1, hint: 'For each person', fmt: (v) => `${v} h` },
  { key: 'automation', label: 'Work given to AI agents', min: 0, max: 100, step: 5, hint: 'Of the work agents can do; people check it', fmt: (v) => `${v}%` },
  { key: 'reviewRounds', label: 'Review rounds', min: 1, max: 4, step: 1, hint: 'More rounds, fewer mistakes', fmt: (v) => `${v}` },
  { key: 'contingency', label: 'Safety margin', min: 0, max: 30, step: 5, hint: 'Added for surprises', fmt: (v) => `${v}%` },
  { key: 'hourlyRate', label: 'Hourly rate', min: 5, max: 100, step: 1, hint: '', fmt: (v) => `USD ${v}` },
]

const STANDARD: PlanParams = { scope: 1, builders: 2, hoursPerDay: 6, automation: 70, reviewRounds: 2, contingency: 10, hourlyRate: UPWORK.median, otherCosts: 0 }
export const DEFAULT_PARAMS = STANDARD
/** The three plans. The hourly rate and other costs come from the person's settings. */
export const PLANS: { name: string; note: string; change: Partial<PlanParams> }[] = [
  { name: 'Small', note: 'Only the must-haves, 1 builder, 1 review round. Cheapest, with more risk of mistakes.', change: { scope: 0, builders: 1, reviewRounds: 1, automation: 80, contingency: 10 } },
  { name: 'Normal', note: 'Must and should, 2 builders, 2 review rounds. A balance of cost, time and quality.', change: { scope: 1, builders: 2, reviewRounds: 2, automation: 70, contingency: 10 } },
  { name: 'Fast', note: 'Everything, 4 builders for 8 hours a day, 2 review rounds. Quickest, with more people to pay and keep in step.', change: { scope: 2, builders: 4, hoursPerDay: 8, reviewRounds: 2, automation: 70, contingency: 15 } },
]
export const RECOMMENDED = 'Normal'
export const planParams = (change: Partial<PlanParams>, from: PlanParams): PlanParams => ({ ...STANDARD, ...change, hourlyRate: from.hourlyRate, otherCosts: from.otherCosts })

export interface Forecast {
  runs: number
  costs: number[]
  p20: number; p50: number; p80: number
  days20: number; days50: number; days80: number
  /** Averages over the runs. */
  hours: number; people: number; ai: number; hosting: number
  hours80: number
  tasks: number
  chance: (target: number) => number
}

/** Mulberry32: a small seeded generator, so the same settings always give the same forecast. */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const normal = (r: () => number) => Math.sqrt(-2 * Math.log(Math.max(r(), 1e-9))) * Math.cos(2 * Math.PI * r())
/** A random value between low and high that falls most often near likely. */
function triangle(u: number, low: number, likely: number, high: number) {
  if (high <= low) return likely
  const cut = (likely - low) / (high - low)
  return u < cut ? low + Math.sqrt(u * (high - low) * (likely - low)) : high - Math.sqrt((1 - u) * (high - low) * (high - likely))
}
const at = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0

/** The tasks a scope includes. */
export const inScope = (tasks: Task[], scope: number) => tasks.filter((t) => t.priority === 'M' || (scope > 0 && t.priority === 'S') || scope > 1)

/** Tasks in an order where each comes after the ones it waits for; the API makes sure there are no circles. */
function ordered(tasks: Task[]): { task: Task; after: number[] }[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const place = new Map<string, number>()
  const out: { task: Task; after: number[] }[] = []
  const visit = (t: Task, path: Set<string>) => {
    if (place.has(t.id) || path.has(t.id)) return
    path.add(t.id)
    const waits = t.depends_on.map((d) => byId.get(d)).filter((d): d is Task => !!d)
    waits.forEach((d) => visit(d, path))
    place.set(t.id, out.length)
    out.push({ task: t, after: waits.map((d) => place.get(d.id)!).filter((i) => i !== undefined) })
  }
  tasks.forEach((t) => visit(t, new Set()))
  return out
}

/**
 * Plays the build through many times. In each run every task takes a random time within its estimate, the whole estimate
 * can be a little low or high, and work that fails review is partly done again. P50 is the middle of all runs; four in
 * five runs stay under P80.
 */
export function simulate(all: Task[], p: PlanParams, runs = 1000, seed = 20261225): Forecast {
  const A = ASSUMED
  const list = ordered(inScope(all, p.scope))
  const r = rng(seed)
  const reworkChance = Math.max(0.05, 0.35 - 0.08 * p.reviewRounds)
  const day = p.hoursPerDay * A.focus
  const together = 1 + A.coordination * (p.builders - 1)
  const costs: number[] = [], days: number[] = [], hours: number[] = []
  let people = 0, ai = 0, hosting = 0
  const ends = new Array<number>(list.length)
  for (let run = 0; run < runs; run++) {
    const bias = Math.exp(0.18 * normal(r))
    let h = 0, usd = 0, last = 0
    for (let i = 0; i < list.length; i++) {
      const { task, after } = list[i]
      const work = triangle(r(), task.low, task.likely, task.high) * bias
      const agent = (p.automation / 100) * A.fit[task.agent_fit]
      const again = r() < reworkChance ? 1.1 + 0.2 * r() : 1
      const mine = work * (1 - agent + agent * A.supervise) * (1 + A.review * p.reviewRounds) * again * together
      h += mine
      usd += work * agent * A.agentUsd * again
      let start = 0
      for (const j of after) if (ends[j] > start) start = ends[j]
      ends[i] = start + mine / day
      if (ends[i] > last) last = ends[i]
    }
    // The build cannot be shorter than its longest chain of tasks, nor than the work shared between the builders.
    const d = Math.max(h / (p.builders * day), last)
    const host = (d / 21) * A.hostingMonth
    const cost = (h * p.hourlyRate + usd + host + p.otherCosts) * (1 + p.contingency / 100)
    costs.push(cost); days.push(d); hours.push(h)
    people += h * p.hourlyRate; ai += usd; hosting += host
  }
  const c = [...costs].sort((a, b) => a - b), d = [...days].sort((a, b) => a - b), hs = [...hours].sort((a, b) => a - b)
  return {
    runs, costs, p20: at(c, 0.2), p50: at(c, 0.5), p80: at(c, 0.8), days20: at(d, 0.2), days50: at(d, 0.5), days80: at(d, 0.8),
    hours: hours.reduce((a, b) => a + b, 0) / runs, people: people / runs, ai: ai / runs, hosting: hosting / runs, hours80: at(hs, 0.8), tasks: list.length,
    chance: (target) => costs.filter((x) => x <= target).length / runs,
  }
}

export interface Way { params: PlanParams; changes: { label: string; from: string; to: string }[]; forecast: Forecast }

/** Up to three different ways to keep the safe cost within a budget, with the fewest and smallest changes first. */
export function waysToMeet(tasks: Task[], base: PlanParams, target: number): { ways: Way[]; closest: number } {
  const near = (v: number, steps: number[], min: number, max: number) => [...new Set(steps.map((s) => v + s).filter((x) => x >= min && x <= max))]
  const weight = { scope: 3, reviewRounds: 1.5, automation: 0.05, builders: 1, contingency: 0.12 }
  const keys = Object.keys(weight) as (keyof typeof weight)[]
  const found: { params: PlanParams; p80: number; score: number }[] = []
  let closest = Infinity
  for (const scope of near(base.scope, [0, -1, -2], 0, 2))
    for (const reviewRounds of near(base.reviewRounds, [0, -1], 1, 4))
      for (const automation of near(base.automation, [0, 10, 20, 30], 0, 100))
        for (const builders of near(base.builders, [0, -1], 1, 6))
          for (const contingency of near(base.contingency, [0, -5], 5, 30)) {
            const params = { ...base, scope, reviewRounds, automation, builders, contingency }
            const score = keys.reduce((s, k) => s + Math.abs(params[k] - base[k]) * weight[k], 0)
            const { p80 } = simulate(tasks, params, 150)
            closest = Math.min(closest, p80)
            if (score > 0 && p80 <= target) found.push({ params, p80, score })
          }
  const ways: Way[] = []
  const seen = new Set<string>()
  for (const f of found.sort((a, b) => a.score - b.score)) {
    const changed = keys.filter((k) => f.params[k] !== base[k])
    const kind = changed.join()
    if (seen.has(kind)) continue
    const forecast = simulate(tasks, f.params)
    if (forecast.p80 > target) continue // the quick check was slightly off
    seen.add(kind)
    ways.push({ params: f.params, forecast, changes: changed.map((k) => { const d = PARAMS.find((x) => x.key === k)!; return { label: d.label, from: d.fmt(base[k]), to: d.fmt(f.params[k]) } }) })
    if (ways.length === 3) break
  }
  return { ways, closest }
}
