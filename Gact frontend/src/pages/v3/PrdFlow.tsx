import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Page, Panel, Sparkle } from '../../components/ui'
import { checkNext, useNewer } from '../../api/cache'
import { getSavedBrd, type BrdOutline, type ExpressIntake } from '../../api/expressBrd'
import { currentProject } from '../../api/project'
import { generatePrdOutline, getSavedPrd, savePrd, writePrd } from '../../api/expressPrd'
import { getScreens, type ScreenSet } from '../../api/expressScreens'
import { useStore } from '../../state/store'
import { useUnsaved } from '../../state/unsaved'
import { DocSheet, FlowSteps, OutlineReview, cleanOutline, errorText, timeText, useDocEditor } from './DocParts'
import { prdToHtml } from './prdHtml'
import { drawScreenFigures } from './screenFigure'

type Phase = 'loading' | 'blocked' | 'ask' | 'outlining' | 'outline' | 'writing' | 'document'
type Source = 'ai' | 'manual'

const FLOW = ['BRD and screens', 'Outline', 'PRD', 'Edit and save'] as const
const PHASE_STEP: Record<Phase, number> = { loading: 0, blocked: 0, ask: 0, outlining: 1, outline: 1, writing: 2, document: 3 }
const TITLE = 'Product Requirements Document'

/**
 * Express PRD (S07): saved BRD and screens -> AI outline -> review it -> AI writes the PRD, shown as it is written,
 * with a figure of every screen -> edit and save. A saved PRD is loaded on return.
 */
export default function PrdFlow() {
  const { log, toast, user, account } = useStore()
  const author = account?.title ? `${user.name}, ${account.title}` : user.name
  const navigate = useNavigate()
  const [phase, setPhase] = useState<Phase>('loading')
  const [intake, setIntake] = useState<ExpressIntake | null>(null)
  const [set, setSet] = useState<ScreenSet | null>(null)
  const [missing, setMissing] = useState<'intake' | 'brd' | 'screens' | null>(null)
  const [outline, setOutline] = useState<BrdOutline | null>(null)
  const [progress, setProgress] = useState<{ section: string; done: number; total: number } | null>(null)
  const [source, setSource] = useState<Source>('ai')
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [outdated, setOutdated] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  // What a newly written PRD was made from; sent with saves until one succeeds.
  const basis = useRef<string | undefined>(undefined)
  const intakeId = intake?.id ?? null
  const planned = set?.screens.filter((s) => !s.version_of) ?? []
  const drawn = planned.filter((s) => s.elements.length || set!.screens.some((x) => x.version_of === s.id && x.elements.length))
  const phoneOnly = drawn.filter((s) => s.device === 'phone' && !set!.screens.some((x) => x.version_of === s.id && x.elements.length))

  const editor = useDocEditor('PRD document', () => setDirty(true))

  const newer = useNewer(dirty || saving || !(phase === 'document' || phase === 'blocked' || (phase === 'ask' && !savedAt)))
  useUnsaved(phase === 'writing' ? 'The AI is still writing your PRD.'
    : dirty ? 'Your changes to the PRD are not saved.'
    : phase === 'outline' && 'The PRD is not written from this outline yet.')
  // The newest intake of this account, as on the BRD and screens pages; a saved PRD opens in the editor.
  useEffect(() => {
    if (!editor) return
    let cancelled = false
    ;(async () => {
      try {
        const first = await currentProject()
        if (cancelled) return
        if (!first) { setMissing('intake'); setPhase('blocked'); return }
        checkNext('prd', first.id) // the whole text is saved at once, so it must be the newest
        const [brd, screens, saved] = await Promise.all([getSavedBrd(first.id), getScreens(first.id), getSavedPrd(first.id)])
        if (cancelled) return
        setIntake(first)
        setSet(screens)
        const lacks = !brd ? 'brd' : !screens?.screens.some((s) => s.elements.length) ? 'screens' : null
        setMissing(lacks)
        if (saved) {
          if (saved.updated_at !== savedAt) editor.commands.setContent(saved.html, { emitUpdate: false })
          setSource(saved.source ?? 'manual')
          setSavedAt(saved.updated_at)
          setOutdated(saved.outdated)
          setPhase('document')
        } else {
          setPhase(lacks ? 'blocked' : 'ask')
        }
      } catch (e) {
        if (!cancelled) { setError(errorText(e)); setPhase('blocked') }
      }
    })()
    return () => { cancelled = true; abort.current?.abort() }
  }, [editor, newer]) // eslint-disable-line react-hooks/exhaustive-deps

  const save = useCallback(async (kind: Source, quiet = false) => {
    if (intakeId == null || !editor) return false
    if (!editor.getText().trim()) { setError('Write something in the PRD before saving.'); return false }
    setSaving(true); setError(null)
    try {
      const res = await savePrd(intakeId, editor.getHTML(), kind, basis.current)
      basis.current = undefined
      setSavedAt(res.updated_at)
      setOutdated(res.outdated)
      setDirty(false)
      if (!quiet) toast('PRD saved.', 'green')
      log('Saved PRD', `Intake ${intakeId}`)
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    } finally {
      setSaving(false)
    }
  }, [intakeId, editor, toast, log])

  // Ctrl+S / Cmd+S saves while the editor is open, instead of the browser's "save page".
  const saveRef = useRef(save)
  saveRef.current = save
  useEffect(() => {
    if (phase !== 'document') return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveRef.current(source) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, source])

  async function askOutline() {
    if (intakeId == null) return
    setPhase('outlining'); setError(null)
    try {
      setOutline((await generatePrdOutline(intakeId)).outline)
      setPhase('outline')
    } catch (e) {
      setError(errorText(e)); setPhase(outline ? 'outline' : 'ask')
    }
  }

  async function write() {
    if (!intake || !set || !outline || !editor) return
    const clean = cleanOutline(outline, TITLE)
    if (!clean.sections.length) { setError('Keep at least one section with a heading.'); return }
    const controller = new AbortController()
    abort.current = controller
    setPhase('writing'); setError(null)
    setProgress({ section: '', done: 0, total: clean.sections.length })
    editor.commands.clearContent(false)
    editor.setEditable(false, false)
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const images = drawScreenFigures(set)
      const show = (html: string) => editor.commands.setContent(html, { emitUpdate: false })
      const res = await writePrd(intake.id, clean, (doc, total) => {
        setProgress({ section: doc.sections[doc.sections.length - 1]?.heading ?? '', done: Math.max(doc.sections.length - 1, 0), total })
        // Blocks can arrive quickly; redraw the page at most twice a second.
        if (doc.sections.length) timer ??= setTimeout(() => { timer = null; show(prdToHtml(doc, { intake, set, author, model: set.model }, images)) }, 500)
      }, controller.signal)
      if (timer) clearTimeout(timer)
      show(prdToHtml(res.document, { intake, set, author, model: res.model }, images))
      basis.current = res.basis
      setSource('ai')
      setPhase('document')
      log('Generated PRD from reviewed outline', `Intake ${intake.id}`)
      // Keep the generated PRD even if the person leaves before pressing Save.
      const ok = await save('ai', true)
      toast(ok ? 'PRD written from the BRD and screens, and saved.' : 'PRD written. Press Save to keep it.', 'violet')
      if (!ok) setDirty(true)
    } catch (e) {
      if (timer) clearTimeout(timer)
      if (!controller.signal.aborted) setError(errorText(e))
      setPhase('outline')
    } finally {
      abort.current = null
      setProgress(null)
      if (!editor.isDestroyed) editor.setEditable(true, false)
    }
  }

  function writeMyself() {
    if (!editor) return
    editor.commands.setContent(`<h1>${TITLE}</h1><p></p>`, { emitUpdate: false })
    basis.current = undefined
    setSource('manual')
    setDirty(false)
    setError(null)
    setPhase('document')
    requestAnimationFrame(() => editor.commands.focus('end'))
  }

  function startAgainWithAi() {
    if (dirty && !window.confirm('You have unsaved changes. Start again with AI anyway? Your last saved PRD is kept until you save a new one.')) return
    setOutline(null); setError(null); setDirty(false)
    setPhase(missing ? 'blocked' : 'ask')
  }

  async function backToSaved() {
    if (!intakeId || !editor) return
    try {
      const saved = await getSavedPrd(intakeId)
      if (!saved) return
      editor.commands.setContent(saved.html, { emitUpdate: false })
      setSource(saved.source ?? 'manual')
      setDirty(false); setError(null); setPhase('document')
    } catch (e) { setError(errorText(e)) }
  }

  const saveStatus = saving ? 'Saving…' : dirty ? 'Unsaved changes' : savedAt ? `Saved ${timeText(savedAt)}` : 'Not saved yet'
  const back = savedAt && <button className="btn btn-secondary" onClick={backToSaved}>Back to my saved PRD</button>

  return (
    <Page
      code="S07"
      crumbs={[{ label: 'Prove and define', to: '/prove' }, { label: 'BRD', to: '/define/brd' }, { label: 'Screens', to: '/define/screens' }, { label: 'PRD' }]}
      title="Product requirements (PRD)"
      hideShare
    >
      <FlowSteps label="PRD steps" steps={FLOW} current={PHASE_STEP[phase]} skipped={source === 'manual' && phase === 'document' ? [1, 2] : []} />

      {set && drawn.length > 0 && (
        <p className="small muted" style={{ margin: '0 0 12px' }}>
          <strong>Written from:</strong> your saved BRD and {drawn.length} screens for {set.product}
          {phoneOnly.length > 0 && <> · {phoneOnly.length === drawn.length ? 'They have' : `${phoneOnly.length} have`} no desktop version, so the phone screen is shown. <Link to="/define/screens">Add desktop screens</Link></>}
        </p>
      )}

      {error && <p role="alert" className="studio-blocker" style={{ color: 'var(--red, #b42318)' }}>{error}</p>}
      {phase === 'loading' && <p className="muted late" role="status">Loading your PRD…</p>}

      {phase === 'blocked' && missing && (
        <Panel title={missing === 'screens' ? 'Generate the screens first' : missing === 'brd' ? 'Write the BRD first' : 'Start with an intake'} sub="The PRD is written from the BRD and its screens">
          <p>{missing === 'screens' ? 'Your BRD is saved, but its screens are not generated yet.' : missing === 'brd' ? 'There is no saved BRD for your intake yet.' : 'You have no intake yet. Describe the problem, then write the BRD and generate the screens.'}</p>
          <div className="row mt" style={{ gap: 8 }}>
            <Link className="btn btn-primary" to={missing === 'screens' ? '/define/screens' : missing === 'brd' ? '/define/brd' : '/prove/intake'}>{missing === 'screens' ? 'Go to the screens' : missing === 'brd' ? 'Go to the BRD' : 'Go to the intake'}</Link>
            {back}
          </div>
        </Panel>
      )}

      {phase === 'ask' && (
        <Panel title="Generate a PRD outline?" sub="The AI reads your saved BRD and screens and drafts the outline">
          <p>You review the outline first. The AI then writes the full PRD, with a figure of every screen.</p>
          <div className="row mt" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-primary" onClick={askOutline}>Yes, generate outline</button>
            <button className="btn btn-secondary" onClick={writeMyself}>No, write it myself</button>
            {back}
          </div>
        </Panel>
      )}

      {phase === 'outlining' && (
        <Panel title="Writing the outline"><p className="muted" role="status" aria-live="polite">The AI is reading your BRD and screens. This can take a minute.</p></Panel>
      )}

      {phase === 'outline' && outline && (
        <OutlineReview doc="PRD" outline={outline} onChange={setOutline}>
          <button className="btn btn-primary" onClick={write}>Generate PRD from outline</button>
          <button className="btn btn-secondary" onClick={askOutline}>Regenerate outline</button>
          <button className="btn btn-secondary" onClick={writeMyself}>Skip, write it myself</button>
          {back}
        </OutlineReview>
      )}

      {phase === 'writing' && progress && (
        <div className="gen-progress">
          <div className="row between">
            <span role="status" aria-live="polite"><Sparkle /> {progress.section ? <>Writing <strong>{progress.section}</strong>, section {progress.done + 1} of {progress.total}</> : 'Reading your BRD and screens…'}</span>
            <button className="btn btn-ghost btn-sm" onClick={() => abort.current?.abort()}>Stop</button>
          </div>
          <div className="ready-bar"><span style={{ width: `${(progress.done / progress.total) * 100}%` }} /></div>
        </div>
      )}

      {phase === 'document' && outdated && (
        <div className="desktop-offer"><span><strong>The BRD or screens changed after this PRD was written.</strong> Start again with AI to bring it up to date.</span></div>
      )}

      <DocSheet editor={editor} doc="PRD" author={author} status={saveStatus} shown={phase === 'document' || (phase === 'writing' && !!progress?.section)} readOnly={phase === 'writing'} className="prd-doc" />

      {phase === 'document' && (
        <div className="row mt" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-primary" onClick={() => save(source)} disabled={saving || (!dirty && !!savedAt)}>{saving ? 'Saving…' : dirty || !savedAt ? 'Save PRD' : 'Saved'}</button>
          <button className="btn btn-secondary" onClick={() => navigate('/architecture/ai')} disabled={saving || dirty || !savedAt}>Next: AI architect →</button>
          <button className="btn btn-secondary" onClick={startAgainWithAi} disabled={saving}>Start again with AI</button>
          {(dirty || !savedAt) && <span className="small muted">Save the PRD to continue.</span>}
        </div>
      )}
    </Page>
  )
}
