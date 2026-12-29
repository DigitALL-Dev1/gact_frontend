// The parts the Express BRD and PRD pages share: step bar, outline review, and the document in its GREEN page frame.
import type { ReactNode } from 'react'
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { TableKit } from '@tiptap/extension-table'
import Image from '@tiptap/extension-image'
import { CharacterCount, Placeholder } from '@tiptap/extensions'
import { Panel } from '../../components/ui'
import { DocToolbar } from '../../components/DocToolbar'
import type { BrdOutline, BrdSection } from '../../api/expressBrd'
import '../../styles/studio.css'

export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
export const timeText = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** The document editor. Diagrams and screens are kept in the document as SVG images. */
export function useDocEditor(label: string, onEdit: () => void): Editor | null {
  return useEditor({
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false } }),
      TableKit.configure({ table: { resizable: false } }),
      Image.configure({ inline: false, allowBase64: true }),
      Placeholder.configure({ placeholder: 'Start writing, or add a section heading from the toolbar' }),
      CharacterCount,
    ],
    content: '',
    editorProps: { attributes: { class: 'doc-body', 'aria-label': label } },
    onUpdate: onEdit,
  })
}

/** The steps of the flow; skipped ones are the AI steps passed over by "write it myself". */
export function FlowSteps({ label, steps, current, skipped = [] }: { label: string; steps: readonly string[]; current: number; skipped?: number[] }) {
  return (
    <ol className="stepper studio-stepper" aria-label={label}>
      {steps.map((s, i) => {
        const st = i === current ? 'current' : i < current ? (skipped.includes(i) ? 'skipped' : 'done') : ''
        return (
          <li key={s} style={{ display: 'contents' }}>
            <span className={`step ${st === 'done' ? 'done' : ''} ${st === 'current' ? 'current' : ''}`} aria-current={st === 'current' ? 'step' : undefined} style={st === 'skipped' ? { opacity: 0.55 } : undefined}>
              <span className="step-dot">{st === 'done' ? '✓' : st === 'skipped' ? '–' : ''}</span>
              {s}{st === 'skipped' && <span className="small muted">&nbsp;(skipped)</span>}
            </span>
            {i < steps.length - 1 && <span className="step-line" aria-hidden="true" />}
          </li>
        )
      })}
    </ol>
  )
}

/** The outline without blank sections, ready to send. */
export function cleanOutline(o: BrdOutline, fallbackTitle: string): BrdOutline {
  return {
    title: o.title.trim() || fallbackTitle,
    sections: o.sections.map((s) => ({ heading: s.heading.trim(), content: s.content.trim() })).filter((s) => s.heading),
  }
}

/** The outline, for a person to change before the AI writes the document. */
export function OutlineReview({ doc, outline, onChange, children }: { doc: 'BRD' | 'PRD'; outline: BrdOutline; onChange: (o: BrdOutline) => void; children: ReactNode }) {
  const { sections } = outline
  const setSections = (next: BrdSection[]) => onChange({ ...outline, sections: next })
  const patch = (i: number, p: Partial<BrdSection>) => setSections(sections.map((s, j) => (j === i ? { ...s, ...p } : s)))
  const move = (i: number, by: -1 | 1) => {
    const next = [...sections]
    ;[next[i], next[i + by]] = [next[i + by], next[i]]
    setSections(next)
  }
  return (
    <Panel title="Review the outline" sub={`Change, reorder, add or remove sections, then generate the ${doc}`}>
      <div className="field">
        <label htmlFor="doc-title">Document title</label>
        <input id="doc-title" className="input" value={outline.title} maxLength={200} onChange={(e) => onChange({ ...outline, title: e.target.value })} />
      </div>
      <ol className="list-plain">
        {sections.map((s, i) => (
          <li key={i} className="mt" style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <div className="row" style={{ gap: 8, alignItems: 'center' }}>
              <strong style={{ minWidth: 24 }}>{i + 1}.</strong>
              <input className="input" aria-label={`Section ${i + 1} heading`} placeholder="Section heading" value={s.heading} maxLength={200}
                onChange={(e) => patch(i, { heading: e.target.value })} style={{ flex: 1 }} />
              <button type="button" className="btn btn-secondary btn-sm" aria-label={`Move section ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
              <button type="button" className="btn btn-secondary btn-sm" aria-label={`Move section ${i + 1} down`} disabled={i === sections.length - 1} onClick={() => move(i, 1)}>↓</button>
              <button type="button" className="btn btn-secondary btn-sm" aria-label={`Remove section ${i + 1}`} disabled={sections.length === 1} onClick={() => setSections(sections.filter((_, j) => j !== i))}>Remove</button>
            </div>
            <textarea className="input mt" aria-label={`Section ${i + 1} notes`} placeholder="What this section should cover" rows={2} value={s.content} maxLength={8000}
              onChange={(e) => patch(i, { content: e.target.value })} style={{ width: '100%' }} />
          </li>
        ))}
      </ol>
      <button type="button" className="btn btn-secondary btn-sm mt" onClick={() => setSections([...sections, { heading: '', content: '' }])} disabled={sections.length >= 20}>+ Add section</button>
      <div className="row mt" style={{ gap: 8, flexWrap: 'wrap' }}>{children}</div>
    </Panel>
  )
}

/** Word count and save state under the page. */
function StatusBar({ editor, status }: { editor: Editor; status: string }) {
  const words = useEditorState({ editor, selector: ({ editor: e }) => (e.storage.characterCount?.words() as number | undefined) ?? 0 })
  return (
    <div className="status-bar">
      <span>{words} {words === 1 ? 'word' : 'words'}</span>
      <span role="status" aria-live="polite">{status}</span>
      <span>Ctrl+S to save</span>
    </div>
  )
}

/** The document as a GREEN page: logo and name at the top, author and classification at the bottom. */
export function DocSheet({ editor, doc, author, status, shown, readOnly = false, className = '' }: {
  editor: Editor | null; doc: 'BRD' | 'PRD'; author: string; status: string; shown: boolean; readOnly?: boolean; className?: string
}) {
  return (
    <section className="studio-editor" aria-label={`${doc} editor`} style={{ display: shown ? 'block' : 'none' }}>
      {editor && !readOnly && <DocToolbar editor={editor} readOnly={false} />}
      <div className="doc-canvas">
        <div className={`doc-page brd-doc ${className}`} style={{ minHeight: 520 }}>
          <header className="brd-doc-head">
            <span>GACT {doc === 'BRD' ? 'Business' : 'Product'} Requirements Document · Express track</span>
            <img src="/green-digitall-logo.png" alt="GREEN DigitALL" />
          </header>
          <EditorContent editor={editor} />
          <footer className="brd-doc-foot">
            <span>GACT {doc}, {author}</span>
            <span>{doc === 'BRD' ? 'Business' : 'Technical'}, D2 Internal</span>
          </footer>
        </div>
      </div>
      {editor && !readOnly && <StatusBar editor={editor} status={status} />}
    </section>
  )
}
