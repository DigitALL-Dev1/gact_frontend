import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Field, Modal } from '../../components/ui'
import { useStore } from '../../state/store'

type Route = 'HCM staff' | 'Client' | 'Developer'
const ROUTE_USER: Record<Route, string> = { 'HCM staff': 'zi', Client: 'nm', Developer: 'ex' }
const LOCK_KEY = 'gact.signin.lock'
const FAIL_KEY = 'gact.signin.fails'
const TRUST_KEY = 'gact.trustedUntil'
const SAME_MESSAGE = 'That ID and password do not match. Check them and try again.'

/** S01 Sign in (FR-AUT-01 to 04). Prototype: no real identity provider is connected. */
export default function SignIn() {
  const { signIn, log, toast, track, display, setDisplay } = useStore()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const next = params.get('next')
  const [route, setRoute] = useState<Route>('HCM staff')
  const [id, setId] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [lockedUntil, setLockedUntil] = useState(() => Number(localStorage.getItem(LOCK_KEY) ?? 0))
  const [step, setStep] = useState<null | { userId: string; via: string }>(null)
  const [code, setCode] = useState('')
  const [codeError, setCodeError] = useState('')
  const [trust, setTrust] = useState(false)
  const [breakGlass, setBreakGlass] = useState(false)
  const [kh, setKh] = useState({ a: '', b: '' })
  const [now, setNow] = useState(Date.now())
  const locked = lockedUntil > now

  useEffect(() => { document.title = 'Sign in, GACT' ; const t = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(t) }, [])

  function finish(userId: string, via: string) {
    const trusted = Number(localStorage.getItem(TRUST_KEY) ?? 0) > Date.now()
    if (!trusted) toast('New device: email and Ping alerts sent to you.', 'blue')
    signIn(userId)
    localStorage.removeItem(FAIL_KEY)
    log('Signed in', via, userId === 'bg' ? 'Bernard George' : undefined)
    navigate(track && next ? next : `/track${next ? `?next=${encodeURIComponent(next)}` : ''}`)
  }

  function startSecondFactor(userId: string, via: string) {
    // A trusted device skips the second factor at sign-in, never at approval.
    if (Number(localStorage.getItem(TRUST_KEY) ?? 0) > Date.now()) { finish(userId, `${via}, trusted device`); return }
    setStep({ userId, via })
  }

  function passwordSignIn(e: React.FormEvent) {
    e.preventDefault()
    if (locked) return
    // Prototype rule: any ID with a password of 8 or more characters is accepted.
    if (!id.trim() || password.length < 8) {
      const fails = Number(localStorage.getItem(FAIL_KEY) ?? 0) + 1
      localStorage.setItem(FAIL_KEY, String(fails))
      if (fails >= 5) {
        const until = Date.now() + 15 * 60 * 1000
        localStorage.setItem(LOCK_KEY, String(until))
        setLockedUntil(until)
        setError('This account is locked for 15 minutes. The owner has been alerted.')
        log('Account locked after 5 failed attempts', id.trim() || 'unknown', 'Sign-in guard')
      } else setError(SAME_MESSAGE)
      return
    }
    setError('')
    startSecondFactor(ROUTE_USER[route], `${route} password`)
  }

  function verify(e: React.FormEvent) {
    e.preventDefault()
    if (!/^\d{6}$/.test(code)) { setCodeError('Enter the 6-digit code.'); return }
    if (trust) localStorage.setItem(TRUST_KEY, String(Date.now() + 30 * 24 * 3600 * 1000))
    finish(step!.userId, step!.via)
  }

  const minutesLeft = Math.ceil((lockedUntil - now) / 60000)

  return (
    <div className="signin">
      <section className="signin-hero" aria-label="About GACT">
        <img src="/green-digitall-logo.png" alt="GREEN DigitALL" className="signin-logo" />
        <h1 className="hero-title">Build what matters.<br /><span>Prove that it works.</span></h1>
        <p className="hero-sub">GACT takes every GREEN build from a business problem to proven value: case, design, code, tests, release and results in one governed flow.</p>
        <svg className="gates" viewBox="0 0 800 130" role="img" aria-label="Gates G0 to G9, current gate G5">
          <polyline points="20,40 110,60 195,75 280,78 365,70 450,53" fill="none" stroke="#22a94e" strokeWidth="3" />
          <polyline points="450,53 535,32 620,13 705,3 790,3" fill="none" stroke="#cfd5d2" strokeWidth="3" />
          {[[20, 40], [110, 60], [195, 75], [280, 78], [365, 70], [450, 53], [535, 32], [620, 13], [705, 3], [790, 3]].map(([x, y], i) => (
            <g key={i}>
              {i === 5 && <circle cx={x} cy={y + 10} r="20" fill="#22a94e" opacity="0.18" />}
              <circle cx={x} cy={y + 10} r="12" fill={i <= 5 ? '#22a94e' : '#fff'} stroke={i <= 5 ? '#22a94e' : '#cfd5d2'} strokeWidth="2" />
              <text x={x} y={y + 14} textAnchor="middle" fontSize="10" fontWeight="700" fill={i <= 5 ? '#fff' : '#6b7280'}>G{i}</text>
            </g>
          ))}
          {[['Prove', 20], ['Define', 195], ['Build', 365], ['Verify', 535], ['Run', 705]].map(([l, x]) => (
            <text key={l} x={Number(x)} y="125" fontSize="13" fill="#56625d" fontWeight="600">{l}</text>
          ))}
        </svg>
        <div className="hero-cards">
          <div className="hero-card"><strong>GACT 2.0, G5 Build</strong><span className="badge badge-green">On track</span><p>Release 2.0.0-rc2, 82% ready</p></div>
          <div className="hero-card"><strong>Plan options, G3</strong><span className="badge badge-green">Approved</span><p>Scenario A, P80 USD 1,300</p></div>
          <div className="hero-card"><strong>AI, for today</strong><span className="badge badge-violet">AI</span><p>2 tips, 1 decision waiting</p></div>
        </div>
        <p className="status"><span className="dot" style={{ background: '#22a94e' }} /> <strong>All systems normal</strong> <span className="muted">Maintenance Sat 20 Dec, 22:00 to 23:00 PNG time; Ping stays up</span></p>
        <p className="muted small">GREEN Limited, Port Moresby. Synthetic data shown.</p>
      </section>

      <section className="signin-form" aria-label="Sign in">
        <p className="brand-line"><span className="brand-name">GACT</span> <span className="muted">GREEN Acumen Concept to Transformation</span></p>
        {!step ? (
          <>
            <h2 className="welcome">Welcome back</h2>
            <p className="muted">Sign in to continue. A second factor is always required.</p>
            <button className="btn btn-secondary btn-block google" onClick={() => startSecondFactor('bg', 'Google Workspace')}>
              <span className="g">G</span> Continue with Google Workspace
            </button>
            <p className="muted small center">Recommended for GREEN staff</p>
            <div className="or"><span>or use another account</span></div>
            <div className="seg static route-tabs" role="tablist" aria-label="Account type">
              {(Object.keys(ROUTE_USER) as Route[]).map((r) => (
                <button key={r} role="tab" aria-selected={route === r} className={route === r ? 'on' : ''} onClick={() => { setRoute(r); setError('') }}>{r}</button>
              ))}
            </div>
            <form className="stack" onSubmit={passwordSignIn} noValidate>
              <Field label={route === 'HCM staff' ? 'HCM staff ID or email' : route === 'Client' ? 'Client email' : 'Developer email'} htmlFor="si-id">
                <input id="si-id" className="input" autoComplete="username" placeholder={route === 'HCM staff' ? 'e.g. GL-0142' : 'name@company.com'} value={id} onChange={(e) => setId(e.target.value)} disabled={locked} />
              </Field>
              <div className="field">
                <div className="row between"><label htmlFor="si-pw">Password</label><button type="button" className="link-btn" onClick={() => toast('A reset link is sent to the address on record, if the account exists.', 'blue')}>Forgot password</button></div>
                <input id="si-pw" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} disabled={locked} />
              </div>
              {(error || locked) && <p className="field-error" role="alert">{locked ? `This account is locked. Try again in ${minutesLeft} minutes.` : error}</p>}
              <button className="btn btn-primary btn-block" type="submit" disabled={locked}>Sign in</button>
              <button type="button" className="btn btn-secondary btn-block" disabled={locked} onClick={() => finish(ROUTE_USER[route], `${route} passkey`)}>Sign in with a passkey</button>
              <p className="muted small">Clients and developers join by the link in their invitation, which expires. Prototype: any ID with a password of 8 or more characters works.</p>
            </form>
          </>
        ) : (
          <form className="stack" onSubmit={verify}>
            <h2 className="welcome">Confirm it is you</h2>
            <p className="muted">{step.via === 'Google Workspace' ? 'Approve the prompt on your phone, or enter the code from your authenticator app.' : 'Enter the code from your authenticator app.'}</p>
            <div className="card new-device"><strong>New device</strong><p className="small">Windows, Port Moresby. If this is not you, do not continue: your security contact is alerted.</p></div>
            <Field label="Authenticator code" htmlFor="si-code" error={codeError}>
              <input id="si-code" className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />
            </Field>
            <label className="row small"><input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} /> Trust this device for 30 days. Approvals always ask again.</label>
            <button className="btn btn-primary btn-block" type="submit">Verify</button>
            <button type="button" className="btn btn-ghost" onClick={() => { setStep(null); setCode('') }}>Back</button>
            <p className="muted small">Prototype: any 6 digits are accepted.</p>
          </form>
        )}
        <div className="signin-links">
          <button className="link-btn" onClick={() => toast('Help: call the GREEN service desk or ask in GCOM Ping.', 'blue')}>Help</button>
          <button className="link-btn" onClick={() => toast('Privacy and acceptable use: your activity is audited; personal data stays in PNG.', 'blue')}>Privacy and acceptable use</button>
          <button className="link-btn danger" onClick={() => setBreakGlass(true)}>Emergency access</button>
        </div>
        <div className="row a11y-row">
          <button className="btn btn-secondary btn-sm" aria-label="Smaller text" onClick={() => setDisplay({ textSize: Math.max(80, display.textSize - 10) })}>A-</button>
          <button className="btn btn-secondary btn-sm" aria-label="Larger text" onClick={() => setDisplay({ textSize: Math.min(140, display.textSize + 10) })}>A+</button>
          <button className="btn btn-secondary btn-sm" aria-pressed={display.theme === 'high-contrast'} onClick={() => setDisplay({ theme: display.theme === 'high-contrast' ? 'green-light' : 'high-contrast' })}>High contrast</button>
          <span className="muted small grow" style={{ textAlign: 'right' }}>English</span>
        </div>
        <p className="muted small">S01 Sign in | Serves BR-AUT-001 to 006, FR-AUT-01 to 04 | GX1X shell V3</p>
      </section>

      <Modal open={breakGlass} title="Emergency access" onClose={() => setBreakGlass(false)}>
        <form className="stack" onSubmit={(e) => {
          e.preventDefault()
          if (!/^\d{6}$/.test(kh.a) || !/^\d{6}$/.test(kh.b)) return
          log('Emergency access opened by both key holders', 'Break-glass, credentials marked for rotation', 'Janet James')
          toast('Emergency access opened. The CEO is alerted and every action is audited.', 'red')
          setBreakGlass(false)
          finish('jj', 'Emergency access')
        }}>
          <p>Works only when Google sign-in is down. Both key holders must authenticate. The CEO is alerted at once, every action is audited, and the credentials must be rotated before they can be used again.</p>
          <p className="small"><span className="badge badge-amber">Prototype</span> Google sign-in is shown as unavailable for this demo.</p>
          <Field label="Key holder 1, Janet James: code" htmlFor="kh-a"><input id="kh-a" className="input" inputMode="numeric" maxLength={6} value={kh.a} onChange={(e) => setKh({ ...kh, a: e.target.value.replace(/\D/g, '') })} /></Field>
          <Field label="Key holder 2, XASSIO: code" htmlFor="kh-b"><input id="kh-b" className="input" inputMode="numeric" maxLength={6} value={kh.b} onChange={(e) => setKh({ ...kh, b: e.target.value.replace(/\D/g, '') })} /></Field>
          <button className="btn btn-danger" type="submit" disabled={kh.a.length !== 6 || kh.b.length !== 6}>Open emergency access</button>
        </form>
      </Modal>
    </div>
  )
}
