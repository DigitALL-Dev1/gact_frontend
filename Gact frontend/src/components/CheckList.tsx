import { Link } from 'react-router-dom'
import type { ReleaseCheck } from '../api/expressRelease'
import '../styles/build.css'

/** The release checks. Soft ones are good to know, but do not stop the release. */
export function CheckList({ checks, soft = false, links = true }: { checks: ReleaseCheck[]; soft?: boolean; links?: boolean }) {
  return (
    <ul className="rr-checks">
      {checks.map((c) => (
        <li key={c.id}>
          <span className={`tc-mark ${c.ok ? 'pass' : soft ? 'retest' : 'fail'}`} aria-label={c.ok ? 'Ready' : 'Not ready'}>{c.ok ? '✓' : soft ? '!' : '✕'}</span>
          <span><strong>{c.name}</strong><small>{c.detail}{links && !c.ok && c.path && <> <Link to={c.path}>Open the page</Link></>}</small></span>
        </li>
      ))}
    </ul>
  )
}
