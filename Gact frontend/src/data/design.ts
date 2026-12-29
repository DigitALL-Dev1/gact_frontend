// Synthetic data for PRD V3.0 screens S18 (Screen designer), S19 (Screen history) and S55 (Lessons).
import type { Tone } from './mock'

/* ---------------------------------------------------------------- S18 and S19 */

export const DESIGN_APPROVER = 'Bernard George'
export const DESIGN_SCREEN = { code: 'S45', name: 'Project dashboard', product: 'GACT 2.0', version: 'V2.7', refs: 'BR-PMO-001 to 008, FR-PMO-01 to 08', figure: 'Figure 4.45' }
export const REVISIONS_KEY = 'gact.screenRevisions'
export const DESIGN_AUDIT_KEY = 'gact.screenAudit'

/** Describes the mock screen a revision renders: every field is one visible design choice. */
export interface MockLayout {
  kpiTiles: boolean
  chartFull: boolean
  planLabel: 'none' | 'last' | 'all'
  kfRight: boolean
  panelGap: 12 | 20
  tipsPanel: boolean
}

export interface NoteReply { who: string; text: string; time: string; ai?: boolean }
export type NoteState = 'Open' | 'Answered' | 'Resolved'
export interface DesignNote {
  id: string
  n: number
  kind: 'pin' | 'area' | 'arrow' | 'text'
  /** Position in per cent of the canvas. Areas and arrows also carry x2 and y2. */
  x: number
  y: number
  x2?: number
  y2?: number
  text: string
  author: string
  time: string
  ai?: boolean
  voice?: boolean
  state: NoteState
  assignee?: string
  replies: NoteReply[]
  /** Set when the note is answered by a later revision. */
  answeredIn?: string
  /** An AI proposal a person has accepted, so Generate applies it. */
  accepted?: boolean
}

export interface DesignCheck { name: string; passed: boolean }
export interface DesignChange { note: number | null; change: string }

export type RevisionStatus = 'Draft' | 'In review' | 'Ready to approve' | 'Changes asked' | 'Superseded' | 'Approved' | 'Kept'

export interface ScreenRevision {
  id: string
  screen: string
  label: string
  version: string
  author: string
  time: string
  status: RevisionStatus
  baseline?: boolean
  prompt: string
  layout: MockLayout
  screenshot?: string
  screenshotName?: string
  notes: DesignNote[]
  changes: DesignChange[]
  tokenCost: number
  from?: string
  cr?: string
  contributors?: string[]
}

export interface DesignAuditRow { id: string; time: string; who: string; action: string; revision: string; detail: string }

export const PEOPLE_ON_SCREEN = [
  { initials: 'JH', name: 'Jahir Hussain', color: '#6440f5' },
  { initials: 'ZI', name: 'Zain Israr', color: '#c2410c' },
  { initials: 'JJ', name: 'Janet James', color: '#1d4ed8' },
  { initials: 'BG', name: 'Bernard George', color: '#15763a' },
]
export const MENTIONABLE = ['Janet James', 'Zain Israr', 'Jahir Hussain', 'Bernard George']

/** GX1X, accessibility, width and route checks run on every revision (FR-DEF-07). */
export function runChecks(l: MockLayout): DesignCheck[] {
  return [
    { name: 'Built from GX1 atlas components only', passed: true },
    { name: 'One primary action', passed: true },
    { name: 'AI shown in violet only', passed: true },
    { name: 'Labels above fields', passed: true },
    { name: 'Contrast WCAG 2.2 AA', passed: true },
    { name: 'Focus order and keyboard reach', passed: true },
    { name: 'Renders at 390 px', passed: true },
    { name: 'Renders at 1920 px', passed: true },
    { name: 'Route check, no dead ends', passed: true },
    { name: '20 px between panels', passed: l.panelGap === 20 },
    { name: 'Key figures in a narrow right column', passed: l.kfRight },
    { name: 'Plan or limit line labelled', passed: l.planLabel !== 'none' },
  ]
}

/** Regions of the 400 x 250 desktop mock, used to outline differences between revisions. */
export const LAYOUT_REGIONS: Record<keyof MockLayout, { x: number; y: number; w: number; h: number; label: string }> = {
  kpiTiles: { x: 27, y: 31, w: 300, h: 26, label: 'Summary tiles under the title' },
  chartFull: { x: 27, y: 33, w: 300, h: 118, label: 'Chart width' },
  planLabel: { x: 150, y: 33, w: 120, h: 50, label: 'Plan line labels' },
  kfRight: { x: 330, y: 30, w: 66, h: 120, label: 'Key figures column' },
  panelGap: { x: 26, y: 148, w: 304, h: 98, label: 'Spacing between panels' },
  tipsPanel: { x: 214, y: 33, w: 116, h: 118, label: 'AI tips panel' },
}

export function describeDiff(key: keyof MockLayout, a: MockLayout, b: MockLayout): string {
  switch (key) {
    case 'kpiTiles': return b.kpiTiles ? 'Summary tiles added under the title' : 'Summary tiles removed; figures moved to the key figures column'
    case 'chartFull': return b.chartFull ? 'Chart made full width' : 'Chart shares its row with the AI tips panel'
    case 'planLabel': return `Plan line labels changed from ${labelName(a.planLabel)} to ${labelName(b.planLabel)}`
    case 'kfRight': return b.kfRight ? 'Key figures moved to a narrow right column' : 'Key figures column removed'
    case 'panelGap': return `Space between panels changed from ${a.panelGap} px to ${b.panelGap} px`
    case 'tipsPanel': return b.tipsPanel ? 'AI tips panel added beside the chart' : 'AI tips panel removed'
  }
}
function labelName(p: MockLayout['planLabel']) { return p === 'none' ? 'no labels' : p === 'last' ? 'last point only' : 'every point' }

export function diffLayouts(a: MockLayout, b: MockLayout): (keyof MockLayout)[] {
  return (Object.keys(LAYOUT_REGIONS) as (keyof MockLayout)[]).filter((k) => a[k] !== b[k])
}

/** Reads a note or prompt and returns the layout change it asks for, with a plain description. */
export function interpret(text: string, l: MockLayout): { patch: Partial<MockLayout>; change: string } | null {
  const t = text.toLowerCase()
  if (/key figure|right column|narrow column/.test(t)) return l.kfRight ? null : { patch: { kfRight: true, kpiTiles: false }, change: 'Moved key figures to a narrow right column and removed the summary tiles' }
  if (/label/.test(t)) {
    const want: MockLayout['planLabel'] = /every|all point|each point/.test(t) ? 'all' : 'last'
    return l.planLabel === want ? null : { patch: { planLabel: want }, change: want === 'last' ? 'Labelled only the last point of the plan line' : 'Labelled every point of the plan line' }
  }
  if (/space|spacing|gap|20 ?px|padding/.test(t)) return l.panelGap === 20 ? null : { patch: { panelGap: 20 }, change: 'Set 20 px between panels' }
  if (/full width|wider chart|chart wider/.test(t)) return l.chartFull ? null : { patch: { chartFull: true, tipsPanel: false }, change: 'Made the chart full width' }
  if (/tile|summary/.test(t)) return { patch: { kpiTiles: !l.kpiTiles }, change: l.kpiTiles ? 'Removed the summary tiles' : 'Added summary tiles under the title' }
  if (/tips|ai panel/.test(t)) return { patch: { tipsPanel: !l.tipsPanel, chartFull: l.tipsPanel }, change: l.tipsPanel ? 'Removed the AI tips panel' : 'Added the AI tips panel beside the chart' }
  return null
}

const L = (p: Partial<MockLayout>): MockLayout => ({ kpiTiles: false, chartFull: false, planLabel: 'none', kfRight: false, panelGap: 12, tipsPanel: true, ...p })

const R4_NOTES: DesignNote[] = [
  { id: 'n1', n: 1, kind: 'area', x: 84, y: 26, x2: 92, y2: 86, text: 'Key figures in a narrow right column, 3 to 5 figures only.', author: 'Bernard George', time: '02:04', state: 'Open', replies: [] },
  { id: 'n2', n: 2, kind: 'pin', x: 42, y: 32, text: 'The plan line needs labels; without them people misread actual against plan.', author: 'Zain Israr', time: '02:10', state: 'Open', replies: [
    { who: 'Janet James', text: 'Agree. Label only the last point so it stays clean.', time: '02:12' },
    { who: 'Jahir Hussain', text: 'OK with that. @Zain Israr please confirm.', time: '02:14' },
  ] },
  { id: 'n3', n: 3, kind: 'pin', x: 6, y: 82, text: '20 px between panels, as GX1X.', author: 'Jahir Hussain', time: '01:58', state: 'Resolved', replies: [{ who: 'Zain Israr', text: 'Done in R4.', time: '02:01' }] },
  { id: 'n4', n: 4, kind: 'pin', x: 63, y: 58, text: 'AI proposal: give the tips list a title so screen readers announce it.', author: 'AI, designer agent', time: '02:12', ai: true, state: 'Open', replies: [] },
]

export const SEED_REVISIONS: ScreenRevision[] = [
  ...[1, 2, 3, 4, 5].map((n): ScreenRevision => ({
    id: `S45-V25-R${n}`, screen: 'S45', label: `R${n}`, version: 'V2.5', author: n % 2 ? 'Janet James' : 'Zain Israr', time: `${10 + n} Dec 1${n}:00`,
    status: 'Kept', prompt: 'V2.5 round', layout: L({ kpiTiles: true, chartFull: n > 3, tipsPanel: n <= 3 }), notes: [], changes: [{ note: null, change: `V2.5 round ${n}` }], tokenCost: 0.18, contributors: ['Janet James', 'Zain Israr'],
  })),
  { id: 'S45-V25-R6', screen: 'S45', label: 'R6', version: 'V2.5', author: 'Janet James', time: '16 Dec 09:10', status: 'Approved', baseline: true, prompt: 'V2.5 approved design', layout: L({ kpiTiles: true, chartFull: true, tipsPanel: false }), notes: [], changes: [{ note: null, change: 'Approved as the V2.5 baseline' }], tokenCost: 0.16 },
  { id: 'S45-R1', screen: 'S45', label: 'R1', version: 'V2.7', author: 'AI, for Jahir Hussain', time: '16 Dec 21:05', status: 'Superseded', prompt: 'Generate S45 from PRD FR-PMO-01 to 08', layout: L({ kpiTiles: true }), notes: [], changes: [{ note: null, change: 'Generated from PRD FR-PMO-01 to 08' }], tokenCost: 0.22, from: 'S45-V25-R6' },
  { id: 'S45-R2', screen: 'S45', label: 'R2', version: 'V2.7', author: 'Zain Israr', time: '16 Dec 22:40', status: 'Superseded', prompt: 'Merge my variant: chart labels', layout: L({ kpiTiles: true, planLabel: 'all' }), notes: [], changes: [{ note: null, change: 'Merged Zain Israr variant, labels on every chart point' }], tokenCost: 0.19, from: 'S45-R1', contributors: ['Zain Israr', 'Jahir Hussain'] },
  { id: 'S45-R3', screen: 'S45', label: 'R3', version: 'V2.7', author: 'AI, for Zain Israr', time: '17 Dec 01:20', status: 'Changes asked', prompt: 'Remove chart labels, they crowd the chart', layout: L({ kpiTiles: true }), notes: [{ id: 'r3n1', n: 1, kind: 'pin', x: 50, y: 20, text: 'Key figures belong in the right column, CR-0007.', author: 'Bernard George', time: '01:55', state: 'Resolved', replies: [] }], changes: [{ note: null, change: 'Removed chart labels' }], tokenCost: 0.21, from: 'S45-R2' },
  { id: 'S45-R4', screen: 'S45', label: 'R4', version: 'V2.7', author: 'AI, for Zain Israr', time: '17 Dec 02:12', status: 'In review', prompt: 'Apply note 1 from R3 and CR-0007; 20 px between panels.', layout: L({ kfRight: true, panelGap: 20, planLabel: 'none' }), screenshotName: 'screenshot-02.png', notes: R4_NOTES, changes: [{ note: 1, change: 'Moved key figures to a narrow right column' }, { note: 3, change: 'Set 20 px between panels' }], tokenCost: 0.22, from: 'S45-R3', cr: 'CR-0007' },
]

export const SEED_AUDIT: DesignAuditRow[] = [
  { id: 'a6', time: '17 Dec 02:12', who: 'AI, for Zain Israr', action: 'Generated', revision: 'R4', detail: 'Notes 1 and 3, CR-0007' },
  { id: 'a5', time: '17 Dec 01:55', who: 'Bernard George', action: 'Asked changes', revision: 'R3', detail: 'Note 1, CR-0007' },
  { id: 'a4', time: '17 Dec 01:20', who: 'AI, for Zain Israr', action: 'Generated', revision: 'R3', detail: 'Chart labels removed' },
  { id: 'a3', time: '16 Dec 22:40', who: 'Zain Israr', action: 'Merged variant', revision: 'R2', detail: 'Chart labels, credits Jahir Hussain' },
  { id: 'a2', time: '16 Dec 21:05', who: 'AI, for Jahir Hussain', action: 'Generated from PRD', revision: 'R1', detail: 'FR-PMO-01 to 08' },
  { id: 'a1', time: '16 Dec 09:10', who: 'Janet James', action: 'Approved, second factor', revision: 'V2.5 R6', detail: 'Baseline V2.5' },
]

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

/** Seeds merged with every revision saved by S18; a saved copy replaces its seed. Nothing is ever removed. */
export function loadRevisions(): ScreenRevision[] {
  const saved = readJson<ScreenRevision[]>(REVISIONS_KEY, [])
  const byId = new Map<string, ScreenRevision>()
  SEED_REVISIONS.forEach((r) => byId.set(r.id, r))
  saved.forEach((r) => byId.set(r.id, r))
  return [...byId.values()]
}

/** Saves revisions; returns false when the browser store is full (the screenshot is then dropped from storage). */
export function saveRevisions(list: ScreenRevision[]): boolean {
  try {
    localStorage.setItem(REVISIONS_KEY, JSON.stringify(list))
    return true
  } catch {
    try { localStorage.setItem(REVISIONS_KEY, JSON.stringify(list.map((r) => ({ ...r, screenshot: undefined })))) } catch { /* storage unavailable */ }
    return false
  }
}

export function loadDesignAudit(): DesignAuditRow[] {
  const saved = readJson<DesignAuditRow[]>(DESIGN_AUDIT_KEY, [])
  return [...saved, ...SEED_AUDIT]
}
export function appendDesignAudit(row: Omit<DesignAuditRow, 'id' | 'time'>): DesignAuditRow {
  const saved = readJson<DesignAuditRow[]>(DESIGN_AUDIT_KEY, [])
  const full = { ...row, id: `a${Date.now()}`, time: stamp() }
  try { localStorage.setItem(DESIGN_AUDIT_KEY, JSON.stringify([full, ...saved])) } catch { /* storage unavailable */ }
  return full
}

export function stamp(d = new Date()) {
  return `${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
}
export function clock() { return new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) }

export function nextLabel(list: ScreenRevision[], version = 'V2.7') {
  const n = Math.max(0, ...list.filter((r) => r.version === version).map((r) => Number(r.label.slice(1)) || 0))
  return `R${n + 1}`
}

export function revisionTone(s: RevisionStatus): Tone {
  switch (s) {
    case 'Approved': return 'green'
    case 'Ready to approve': return 'green'
    case 'In review': return 'blue'
    case 'Changes asked': return 'amber'
    case 'Draft': return 'violet'
    default: return 'grey'
  }
}

/* ---------------------------------------------------------------- S55 Lessons */

export type ScopeLevel = 'programme' | 'project' | 'build'
export interface Scoped { project: string; build: string }

export interface Lesson extends Scoped { id: string; lesson: string; from: string; action: string; owner: string; state: 'Confirmed' | 'To confirm'; pattern: string }
export interface Solution extends Scoped { id: string; problem: string; solution: string; evidence: string; builds: string; reused: number }
export interface RcaIssue extends Scoped { id: string; title: string; detail: string; kind: 'RCA' | 'Issue'; state: 'Open' | 'Closing' | 'Closed'; owner: string }

export const SCOPES = {
  programme: 'Programme, GREEN DigitALL',
  project: 'Project, GACT 2.0',
  build: 'Build, 2.0.0-rc2',
}
export const CURRENT = { project: 'GACT 2.0', build: '2.0.0-rc2' }

export const SEED_LESSONS: Lesson[] = [
  { id: 'L-017', lesson: 'One packet must do one job', from: 'RCA-0014, P-0220', action: 'Split packets by layer', owner: 'Zain Israr', state: 'Confirmed', project: 'GACT 2.0', build: '2.0.0-rc2', pattern: 'packet timeout' },
  { id: 'L-016', lesson: 'Prune images nightly on VPS2', from: 'RCA-0013', action: 'Add to foundation checklist', owner: 'Janet James', state: 'Confirmed', project: 'GACT 2.0', build: '2.0.0-rc2', pattern: 'disk full' },
  { id: 'L-015', lesson: 'Set hourly rates before G3', from: 'G3 review', action: 'Rates required at G3', owner: 'Bernard George', state: 'To confirm', project: 'GACT 2.0', build: '2.0.0-rc2', pattern: 'placeholder rate' },
  { id: 'L-014', lesson: 'Test on empty data sets', from: 'Contract failure', action: 'Add empty-run fixtures', owner: 'Zain Israr', state: 'To confirm', project: 'GACT 2.0', build: '2.0.0-rc2', pattern: 'empty data' },
  { id: 'L-012', lesson: 'Run migrations in release order', from: 'RCA-001', action: 'Sequence check in pipeline', owner: 'Janet James', state: 'Confirmed', project: 'GACT 2.0', build: '2.0.0-rc1', pattern: 'migration order' },
  { id: 'L-009', lesson: 'Probe every leave flow after release', from: 'RCA-002', action: 'Synthetic probe per flow', owner: 'Janet James', state: 'Confirmed', project: "H'FORCE", build: '1.4.2', pattern: 'database timeout' },
  { id: 'L-007', lesson: 'Mirror check before tagging', from: 'I-005', action: 'Mirror drift alert', owner: 'Janet James', state: 'Confirmed', project: 'Ples SMS', build: '0.9.0', pattern: 'mirror drift' },
]

export const SEED_SOLUTIONS: Solution[] = [
  { id: 'SOL-042', problem: 'Pipeline timeout in expand()', solution: 'Concurrent expand, semaphore 10', evidence: 'Trace 24 s to 2 s', builds: "GACT, H'FORCE", reused: 3, project: 'GACT 2.0', build: '2.0.0-rc2' },
  { id: 'SOL-041', problem: 'Runner disk full', solution: 'Nightly image prune', evidence: 'Disk under 60 per cent', builds: 'GACT', reused: 2, project: 'GACT 2.0', build: '2.0.0-rc2' },
  { id: 'SOL-040', problem: 'IMAP IDLE drops', solution: 'Reconnect with ready event', evidence: '0 drops in 7 days', builds: 'GACT', reused: 1, project: 'GACT 2.0', build: '2.0.0-rc1' },
  { id: 'SOL-039', problem: 'Cloudflare 429', solution: 'Drift check every 10 min', evidence: '0 errors in 24 h', builds: 'GACT', reused: 1, project: 'GACT 2.0', build: '2.0.0-rc1' },
  { id: 'SOL-031', problem: 'Database timeout after release', solution: 'Add missing index, enforce release sequence', evidence: 'p95 under 300 ms for 7 days', builds: "H'FORCE", reused: 2, project: "H'FORCE", build: '1.4.2' },
  { id: 'SOL-027', problem: 'Mirror drift GitHub to Gitea', solution: 'Push mirror on every merge', evidence: '0 drift in 30 days', builds: 'Ples SMS, GACT', reused: 4, project: 'Ples SMS', build: '0.9.0' },
]

export const SEED_RCA_ISSUES: RcaIssue[] = [
  { id: 'RCA-0014', title: 'P-0220 timeouts', detail: 'Solution applied, lesson to confirm', kind: 'RCA', state: 'Closing', owner: 'Zain Israr', project: 'GACT 2.0', build: '2.0.0-rc2' },
  { id: 'RCA-0013', title: 'Disk full', detail: 'Closed with proof', kind: 'RCA', state: 'Closed', owner: 'Janet James', project: 'GACT 2.0', build: '2.0.0-rc2' },
  { id: 'ISS-0019', title: 'Meet recording edition', detail: 'Owner Janet James, 18 Dec', kind: 'Issue', state: 'Open', owner: 'Janet James', project: 'GACT 2.0', build: '2.0.0-rc2' },
  { id: 'ISS-0018', title: 'Rates not set', detail: 'Owner Bernard George, 17 Dec', kind: 'Issue', state: 'Open', owner: 'Bernard George', project: 'GACT 2.0', build: '2.0.0-rc2' },
  { id: 'RCA-001', title: 'Failed release GACT-R-0000', detail: 'Closed with proof', kind: 'RCA', state: 'Closed', owner: 'Janet James', project: 'GACT 2.0', build: '2.0.0-rc1' },
  { id: 'ISS-0012', title: 'git.greendigitall.com down', detail: 'Owner Janet James, 16 Dec', kind: 'Issue', state: 'Open', owner: 'Janet James', project: 'GACT 2.0', build: '2.0.0-rc1' },
  { id: 'RCA-002', title: 'S2 incident T-0142', detail: 'Awaiting proof', kind: 'RCA', state: 'Closing', owner: 'Janet James', project: "H'FORCE", build: '1.4.2' },
  { id: 'ISS-0007', title: 'Mirror drift on tag', detail: 'Closed with solution SOL-027', kind: 'Issue', state: 'Closed', owner: 'Janet James', project: 'Ples SMS', build: '0.9.0' },
]

/** AI drafts lessons from gates passed, RCAs closed, releases and close-outs (FR-REG-04). */
export const AI_LESSON_DRAFTS: Omit<Lesson, 'id' | 'state'>[] = [
  { lesson: 'Check the semaphore limit when expanding packets', from: 'RCA-0014 closing', action: 'Add semaphore check to the build template', owner: 'Zain Israr', project: 'GACT 2.0', build: '2.0.0-rc2', pattern: 'packet timeout' },
  { lesson: 'Record the meeting edition before booking', from: 'ISS-0019', action: 'Edition check in GCOM setup', owner: 'Janet James', project: 'GACT 2.0', build: '2.0.0-rc2', pattern: 'meeting recording' },
  { lesson: 'Confirm the design approver at G2', from: 'S18 round 4', action: 'Named approver required at G2', owner: 'Bernard George', project: 'GACT 2.0', build: '2.0.0-rc2', pattern: 'design rounds' },
]

export function inScope<T extends Scoped>(rows: T[], level: ScopeLevel): T[] {
  if (level === 'programme') return rows
  if (level === 'project') return rows.filter((r) => r.project === CURRENT.project)
  return rows.filter((r) => r.project === CURRENT.project && r.build === CURRENT.build)
}
