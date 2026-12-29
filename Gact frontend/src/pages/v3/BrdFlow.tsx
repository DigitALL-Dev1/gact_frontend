import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Page, Panel } from '../../components/ui'
import {
  generateBrdDocument, generateBrdOutline, getSavedBrd, saveBrd,
  type BrdOutline, type ExpressIntake,
} from '../../api/expressBrd'
import { checkNext, useNewer } from '../../api/cache'
import { currentProject } from '../../api/project'
import { useStore } from '../../state/store'
import { useUnsaved } from '../../state/unsaved'
import { brdToHtml } from './brdHtml'
import { drawBrdFlows } from './brdDiagram'
import { DocSheet, FlowSteps, OutlineReview, cleanOutline, errorText, timeText, useDocEditor } from './DocParts'

type Phase = 'loading' | 'ask' | 'outlining' | 'outline' | 'writing' | 'document'
type Source = 'ai' | 'manual'

/** The BRD flow in order: ask for an outline, review it, write the BRD, then edit and save it. */
const FLOW = ['Intake', 'Outline', 'BRD', 'Edit and save'] as const
const PHASE_STEP: Record<Phase, number> = { loading: 0, ask: 0, outlining: 1, outline: 1, writing: 2, document: 3 }

const BLANK_BRD = '<h1>Business Requirements Document</h1><p></p>'

/**
 * Express BRD (S07): intake -> ask for an outline -> review and edit it -> AI writes the BRD -> edit and save.
 * "No, write it myself" skips the outline and AI steps and goes straight to the editor.
 * A saved BRD is loaded on return, so the person carries on where they left off.
 */
export default function BrdFlow() {
  const { log, toast, user, account } = useStore()
  const author = account?.title ? `${user.name}, ${account.title}` : user.name
  const navigate = useNavigate()
  const [phase, setPhase] = useState<Phase>('loading')
  const [intake, setIntake] = useState<ExpressIntake | null>(null)
  const [outline, setOutline] = useState<BrdOutline | null>(null)
  const [source, setSource] = useState<Source | null>(null)
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const intakeId = intake?.id ?? null
  const current = PHASE_STEP[phase]
  const skipped = source === 'manual'

  const editor = useDocEditor('BRD document', () => setDirty(true))

  const newer = useNewer(dirty || saving || !(phase === 'document' || (phase === 'ask' && !savedAt)))
  useUnsaved(phase === 'writing' ? 'The AI is still writing your BRD.'
    : dirty ? 'Your changes to the BRD are not saved.'
    : phase === 'outline' && 'The BRD is not written from this outline yet.')
  // The newest intake of this account is the one the BRD is written from; a saved BRD opens in the editor.
  useEffect(() => {
    if (!editor) return
    let cancelled = false
    ;(async () => {
      try {
        const first = await currentProject()
        if (cancelled) return
        setIntake(first)
        if (!first) { setError('Describe the problem in an intake first, then come back here.'); setPhase('ask'); return }
        checkNext('brd', first.id) // the whole text is saved at once, so it must be the newest
        const saved = await getSavedBrd(first.id)
        if (cancelled) return
        if (saved) {
          if (saved.updated_at !== savedAt) editor.commands.setContent(saved.html, { emitUpdate: false })
          setSource(saved.source ?? 'manual')
          setSavedAt(saved.updated_at)
          setDirty(false)
          setPhase('document')
        } else {
          setPhase('ask')
        }
      } catch (e) {
        if (!cancelled) { setError(errorText(e)); setPhase('ask') }
      }
    })()
    return () => { cancelled = true }
  }, [editor, newer]) // eslint-disable-line react-hooks/exhaustive-deps

  const save = useCallback(async (kind: Source, quiet = false) => {
    if (intakeId == null || !editor) return false
    if (!editor.getText().trim()) { setError('Write something in the BRD before saving.'); return false }
    setSaving(true); setError(null)
    try {
      const res = await saveBrd(intakeId, editor.getHTML(), kind)
      setSavedAt(res.updated_at)
      setDirty(false)
      if (!quiet) toast('BRD saved.', 'green')
      log('Saved BRD', `Intake ${intakeId}`)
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
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void saveRef.current(source ?? 'manual')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, source])

  async function askOutline() {
    if (intakeId == null) return
    setPhase('outlining'); setError(null)
    try {
      const res = await generateBrdOutline(intakeId)
      setOutline(res.outline)
      setPhase('outline')
    } catch (e) {
      setError(errorText(e)); setPhase(outline ? 'outline' : 'ask')
    }
  }

  async function writeBrd() {
    if (intakeId == null || !outline || !editor) return
    const clean = cleanOutline(outline, 'Business Requirements Document')
    if (!clean.sections.length) { setError('Keep at least one section with a heading.'); return }
    setPhase('writing'); setError(null)
    try {
      const res = await generateBrdDocument(intakeId, clean)
      if (!intake) return
      const diagrams = await drawBrdFlows(res.document)
      editor.commands.setContent(brdToHtml(res.document, { intake, author, model: res.model }, diagrams), { emitUpdate: false })
      setSource('ai')
      setPhase('document')
      log('Generated BRD from approved outline', `Intake ${intakeId}`)
      // Keep the generated BRD even if the person leaves before pressing Save.
      const ok = await save('ai', true)
      toast(ok ? 'BRD written from the outline and saved.' : 'BRD written. Press Save to keep it.', 'violet')
      if (!ok) setDirty(true)
    } catch (e) {
      setError(errorText(e)); setPhase('outline')
    }
  }

  function writeMyself() {
    if (!editor) return
    editor.commands.setContent(BLANK_BRD, { emitUpdate: false })
    setSource('manual')
    setDirty(false)
    setError(null)
    setPhase('document')
    // Wait for the editor to be shown before placing the cursor.
    requestAnimationFrame(() => editor.commands.focus('end'))
  }

  /** Back to the start of the flow; the saved BRD stays until a new one is saved. */
  function startAgainWithAi() {
    if (dirty && !window.confirm('You have unsaved changes. Start again with AI anyway? Your last saved BRD is kept until you save a new one.')) return
    setOutline(null)
    setError(null)
    setPhase('ask')
  }

  function backToSaved() {
    setPhase('document')
    setError(null)
  }

  const saveStatus = saving ? 'Saving…'
    : dirty ? 'Unsaved changes'
    : savedAt ? `Saved ${timeText(savedAt)}`
    : 'Not saved yet'

  const busy = phase === 'outlining' || phase === 'writing'

  return (
    <Page
      code="S07"
      crumbs={[{ label: 'Prove and define', to: '/prove' }, { label: 'BRD' }]}
      title="BRD and PRD studio"
      hideShare
    >
      <FlowSteps label="BRD steps" steps={FLOW} current={current} skipped={skipped && phase === 'document' ? [1, 2] : []} />

      {intake && (
        <p className="small muted" style={{ margin: '0 0 12px' }}>
          <strong>Intake:</strong> {intake.problem || 'No problem statement yet'}
          {intake.business_owner && <> · <strong>Owner:</strong> {intake.business_owner}</>}
          {intake.status === 'draft' && <> · Draft intake</>}
        </p>
      )}

      {error && <p role="alert" className="studio-blocker" style={{ color: 'var(--red, #b42318)' }}>{error}</p>}

      {phase === 'loading' && <p className="muted late">Loading your BRD…</p>}

      {phase === 'ask' && (
        <Panel title="Generate a BRD outline?" sub="The AI reads your intake and drafts the outline">
          <p>Do you want to generate a BRD outline from your intake?</p>
          <div className="row mt" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-primary" onClick={askOutline} disabled={intakeId == null}>Yes, generate outline</button>
            <button className="btn btn-secondary" onClick={writeMyself} disabled={intakeId == null}>No, write it myself</button>
            {savedAt && <button className="btn btn-secondary" onClick={backToSaved}>Back to my saved BRD</button>}
          </div>
        </Panel>
      )}

      {busy && (
        <Panel title={phase === 'outlining' ? 'Writing the outline' : 'Writing the BRD'}>
          <p className="muted" role="status" aria-live="polite">
            The AI is working from your intake. This can take a minute.
          </p>
        </Panel>
      )}

      {phase === 'outline' && outline && (
        <OutlineReview doc="BRD" outline={outline} onChange={setOutline}>
          <button className="btn btn-primary" onClick={writeBrd}>Generate BRD from outline</button>
          <button className="btn btn-secondary" onClick={askOutline}>Regenerate outline</button>
          <button className="btn btn-secondary" onClick={writeMyself}>Skip, write it myself</button>
        </OutlineReview>
      )}

      <DocSheet editor={editor} doc="BRD" author={author} status={saveStatus} shown={phase === 'document'} />

      {phase === 'document' && (
        <div className="row mt" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-primary" onClick={() => save(source ?? 'manual')} disabled={saving || (!dirty && !!savedAt)}>
            {saving ? 'Saving…' : dirty || !savedAt ? 'Save BRD' : 'Saved'}
          </button>
          <button
            className="btn btn-secondary"
            onClick={() => navigate('/define/screens')}
            disabled={saving || dirty || !savedAt}
          >
            Next: Generate screens →
          </button>
          <button className="btn btn-secondary" onClick={startAgainWithAi} disabled={saving}>Start again with AI</button>
          {(dirty || !savedAt) && <span className="small muted">Save the BRD to continue.</span>}
        </div>
      )}
    </Page>
  )
}
