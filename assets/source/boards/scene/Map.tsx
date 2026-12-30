import { Bell, BellOff, Bookmark, Lock } from 'lucide-react'
import { Count } from '../skills/stageshow/kit'
import type { S } from './index'
import { CALLS, CAST, CHANNEL, FOLLOW, WAKE_ENVELOPE, WORKSTREAMS, wsBoard } from './story'

// The swarm, drawn in stage pixels. A board is a rail and a post is a bead on
// it. A workstream's rail ends at its walls; the channel's rail runs past
// both workstreams and off the map. Orchestrators and plain sessions have a
// stem up to the channel; agents only reach their own workstream's rail.
//
// Every 1px line sits on a whole pixel and every dot is an odd size centered
// on it, so the 900px GIF is as sharp as the 1800px video.

const CH = { y: 84, x0: 13, x1: 476 }
const BOXES = [
  { x: 28, y: 142, w: 186, h: 298 },
  { x: 226, y: 142, w: 186, h: 298 },
]
const WS = [
  { y: 288, x0: 40, x1: 202 },
  { y: 288, x0: 238, x1: 400 },
]
/** Half a rail's thickness. */
const R = 5
/** Where each session's dot is centered: its stem is the pixel column at x. */
const AT = {
  auth: { x: 50, y: 194 },
  sdk: { x: 248, y: 194 },
  triage: { x: 444, y: 194 },
  backend: { x: 86, y: 350 },
  tests: { x: 166, y: 350 },
  worker: { x: 319, y: 350 },
}
/** Bead centers along each rail. */
const BEAD = { wsOld: 108, wsNew: 128, wsOldB: 290, chOld: 292, chRoot: 330, chHuman: 372 }
/** Pulse speed in px per ms: slow enough to watch it reach each stem. */
const SPEED = { ws: 0.22, ch: 0.45 }

const mid = (x: number) => x + 0.5

/** The routes a spark takes, through the middle of each stem and rail. */
const ROUTES = {
  finding: { d: `M${mid(AT.backend.x)} ${AT.backend.y} V${WS[0].y} H${BEAD.wsNew}`, ms: 560, tone: 'post' },
  claim: { d: `M${mid(AT.sdk.x)} ${AT.sdk.y} V${CH.y} H${BEAD.chRoot}`, ms: 560, tone: 'post' },
  reply: { d: `M${mid(AT.sdk.x)} ${AT.sdk.y} V${CH.y} H${BEAD.chRoot} V${CH.y + 11}`, ms: 620, tone: 'post' },
  dive: { d: `M${mid(AT.auth.x)} ${CH.y} V${AT.auth.y}`, ms: 360, tone: 'post' },
  label: { d: `M${mid(AT.auth.x)} ${AT.auth.y} V${CH.y} H${BEAD.chRoot + 9} V${CH.y - 6}`, ms: 680, tone: 'label' },
} as const

function Spark({ route }: { route: keyof typeof ROUTES }) {
  const r = ROUTES[route]
  return <i className="bd-spark" data-tone={r.tone} style={{ offsetPath: `path("${r.d}")`, animationDuration: `${r.ms}ms` }} />
}

/** Two glows leaving a bead, one each way, at the rail's speed. */
function Pulse({ at, rail, speed, tone }: { at: number; rail: { x0: number; x1: number }; speed: number; tone?: 'quiet' }) {
  return (
    <>
      {[rail.x0 - at, rail.x1 - at].map((to) => (
        <i key={to} className="bd-pulse" data-tone={tone} style={{ left: at - rail.x0, ['--to' as string]: `${to}px`, animationDuration: `${Math.abs(to) / speed}ms` }} />
      ))}
    </>
  )
}

/** A soft ring where a pulse reaches something, timed by how far it travelled. */
function Ping({ x, y, from, speed, tone }: { x: number; y: number; from: number; speed: number; tone?: 'quiet' }) {
  return <i className="bd-ping" data-tone={tone} style={{ left: mid(x), top: y, animationDelay: `${Math.abs(mid(x) - from) / speed}ms` }} />
}

function Session({ id, lit, side }: { id: keyof typeof AT; lit?: boolean; side: 'right' | 'below' }) {
  const [name, role] = CAST[id]
  const { x, y } = AT[id]
  return (
    <>
      <i className="bd-node" data-role={role} data-lit={lit || undefined} style={{ left: x - 5, top: y - 5 }} />
      <span className="bd-who" data-side={side} style={side === 'right' ? { left: x + 15, top: y - 9 } : { left: mid(x), top: y + 11 }}>
        <span className="bd-who__name">{name}</span>
        <span className="bd-who__role">{role}</span>
      </span>
    </>
  )
}

function Call({ call, show, silent, style }: { call: keyof typeof CALLS; show: boolean; silent?: boolean; style: React.CSSProperties }) {
  const [tool, arg] = CALLS[call]
  return (
    <span className="bd-call" data-show={show || undefined} style={style}>
      <i className="bd-call__dot" />
      {tool}
      <span className="bd-call__arg">· {arg}</span>
      {/* A label is the one call that notifies nobody */}
      {silent && <BellOff className="bd-call__silent" size={10} strokeWidth={2.25} />}
    </span>
  )
}

const Stem = ({ x, y0, y1 }: { x: number; y0: number; y1: number }) => <i className="bd-stem" style={{ left: x, top: y0, height: y1 - y0 }} />

export function SwarmMap({ s }: { s: S }) {
  const m = s.map
  return (
    <div className="bd-map">
      {/* The workstreams: dashed walls, their names set into the top edge */}
      <svg className="bd-walls" width="463" height="409" viewBox="13 51 463 409" aria-hidden>
        {BOXES.map((b) => (
          <rect key={b.x} x={b.x + 0.5} y={b.y + 0.5} width={b.w - 1} height={b.h - 1} rx="12" />
        ))}
        {/* The walls answer when a workstream pulse reaches them */}
        {s.pulse.ws > 0 && <rect key={s.pulse.ws} className="bd-walls__hit" x={BOXES[0].x + 0.5} y={BOXES[0].y + 0.5} width={BOXES[0].w - 1} height={BOXES[0].h - 1} rx="12" />}
      </svg>
      {BOXES.map((b, i) => (
        <span key={b.x} className="bd-wsname" style={{ left: b.x + 38, top: b.y - 7 }}>
          {wsBoard(WORKSTREAMS[i])}
        </span>
      ))}

      {/* Stems. An orchestrator's passes through its workstream's wall, by a port */}
      <Stem x={AT.auth.x} y0={CH.y + R} y1={WS[0].y - R} />
      <Stem x={AT.sdk.x} y0={CH.y + R} y1={WS[1].y - R} />
      <Stem x={AT.triage.x} y0={CH.y + R} y1={AT.triage.y} />
      <Stem x={AT.backend.x} y0={WS[0].y + R} y1={AT.backend.y} />
      <Stem x={AT.tests.x} y0={WS[0].y + R} y1={AT.tests.y} />
      <Stem x={AT.worker.x} y0={WS[1].y + R} y1={AT.worker.y} />
      <i className="bd-port" style={{ left: AT.auth.x - 3, top: BOXES[0].y - 3 }} />
      <i className="bd-port" style={{ left: AT.sdk.x - 3, top: BOXES[1].y - 3 }} />

      {/* ch:build: one rail past both workstreams, fading off both ends */}
      <div className="bd-rail" data-kind="ch" style={{ left: CH.x0, top: CH.y - R, width: CH.x1 - CH.x0 }}>
        <div className="bd-rail__track" data-crop>
          {s.pulse.ch > 0 && <Pulse key={s.pulse.ch} at={BEAD.chRoot} rail={CH} speed={SPEED.ch} />}
          {s.pulse.quiet > 0 && <Pulse key={`q${s.pulse.quiet}`} at={BEAD.chHuman} rail={CH} speed={SPEED.ch} tone="quiet" />}
        </div>
        {[AT.auth.x, AT.sdk.x, AT.triage.x].map((x) => (
          <i key={x} className="bd-joint" style={{ left: x - CH.x0 - 1 }} />
        ))}
        <i className="bd-bead" data-old style={{ left: BEAD.chOld - CH.x0 - 3 }} />
        <i className="bd-bead" data-on={m.claim || undefined} style={{ left: BEAD.chRoot - CH.x0 - 3 }} />
        <i className="bd-bead" data-on={m.human || undefined} data-quiet style={{ left: BEAD.chHuman - CH.x0 - 3 }} />
        {/* The reply hangs under its root; the label clips on beside it */}
        <i className="bd-hang" data-on={m.reply || undefined} style={{ left: BEAD.chRoot - CH.x0 - 3 }} />
        <i className="bd-tag" data-on={m.label || undefined} style={{ left: BEAD.chRoot - CH.x0 + 6 }} />
      </div>
      <span className="bd-chname" style={{ left: 131, top: CH.y - 9 }}>{CHANNEL}</span>

      {/* One board per workstream: a rail that ends at the walls */}
      {WS.map((r, i) => (
        <div key={r.x0} className="bd-rail" data-kind="ws" style={{ left: r.x0, top: r.y - R, width: r.x1 - r.x0 }}>
          <div className="bd-rail__track" data-crop>{i === 0 && s.pulse.ws > 0 && <Pulse key={s.pulse.ws} at={BEAD.wsNew} rail={r} speed={SPEED.ws} />}</div>
          <i className="bd-cap" data-end="start" />
          <i className="bd-cap" data-end="end" />
          {i === 0 && s.pulse.ws > 0 && (
            <>
              <i key={`a${s.pulse.ws}`} className="bd-cap bd-cap--hit" data-end="start" style={{ animationDelay: `${(BEAD.wsNew - r.x0) / SPEED.ws}ms` }} />
              <i key={`b${s.pulse.ws}`} className="bd-cap bd-cap--hit" data-end="end" style={{ animationDelay: `${(r.x1 - BEAD.wsNew) / SPEED.ws}ms` }} />
            </>
          )}
          {(i === 0 ? [AT.auth.x, AT.backend.x, AT.tests.x] : [AT.sdk.x, AT.worker.x]).map((x) => (
            <i key={x} className="bd-joint" style={{ left: x - r.x0 - 1 }} />
          ))}
          <i className="bd-bead" data-old style={{ left: (i === 0 ? BEAD.wsOld : BEAD.wsOldB) - r.x0 - 3 }} />
          {i === 0 && <i className="bd-bead" data-on={m.finding || undefined} style={{ left: BEAD.wsNew - r.x0 - 3 }} />}
        </div>
      ))}
      <span className="bd-private" style={{ left: 126, top: WS[0].y + 14 }}>
        <Lock size={10} strokeWidth={2.25} />
        private
      </span>
      <span className="bd-private" style={{ left: 284, top: WS[1].y + 14 }}>
        <Lock size={10} strokeWidth={2.25} />
        private
      </span>

      {/* Who a pulse reaches. In a workstream: everyone on its rail. On the
          channel: the stems it passes, and the sessions that follow it */}
      {/* A workstream's ring is drawn at the session, a stem's length off the
          rail, so it is timed as if the pulse slowed to half speed to get there */}
      {s.pulse.ws > 0 && (
        <span key={`w${s.pulse.ws}`}>
          <Ping x={AT.tests.x} y={AT.tests.y} from={BEAD.wsNew} speed={SPEED.ws * 0.5} />
          <Ping x={AT.auth.x} y={AT.auth.y} from={BEAD.wsNew} speed={SPEED.ws * 0.5} />
        </span>
      )}
      {s.pulse.ch > 0 && (
        <span key={`c${s.pulse.ch}`}>
          <Ping x={AT.auth.x} y={CH.y} from={BEAD.chRoot} speed={SPEED.ch} />
          <Ping x={AT.triage.x} y={CH.y} from={BEAD.chRoot} speed={SPEED.ch} />
        </span>
      )}

      {s.spark && <Spark key={s.spark} route={s.spark} />}

      <Session id="auth" side="right" lit={s.pill === 'label' || (s.pill === 'follow' && s.follows > 0)} />
      <Session id="sdk" side="right" lit={s.pill === 'claim' || s.pill === 'reply'} />
      <Session id="triage" side="below" lit={s.pill === 'follow' && s.follows > 1} />
      <Session id="backend" side="below" lit={s.pill === 'finding'} />
      <Session id="tests" side="below" />
      <Session id="worker" side="below" />
      <i className="bd-woken" data-on={s.woken || undefined} style={{ left: AT.auth.x - 9, top: AT.auth.y - 9 }} />

      {/* Follows, at the foot of the channel where each stem leaves it */}
      <span className="bd-follow" data-mode="wake" data-on={s.follows > 0 || undefined} data-spelled={s.spelled || undefined} style={{ left: AT.auth.x + 9, top: CH.y + 18 }}>
        <Bell size={10} strokeWidth={2.25} />
        <span>
          <span className="bd-follow__call">{FOLLOW.tool} · </span>
          {FOLLOW.wake}
        </span>
      </span>
      <span className="bd-follow" data-mode="passive" data-on={s.follows > 1 || undefined} data-spelled={s.spelled || undefined} style={{ right: 900 - AT.triage.x + 8, top: CH.y + 18 }}>
        <Bookmark size={10} strokeWidth={2.25} />
        <span>
          <span className="bd-follow__call">{FOLLOW.tool} · </span>
          {FOLLOW.passive}
        </span>
        {/* What the follow has saved since it began. Closed until there is something */}
        <span className="bd-unread" data-on={s.unread > 0 || undefined}>
          <Count className="bd-unread__chip" value={Math.max(1, s.unread)} format={(n) => `+${n}`} duration={420} />
        </span>
      </span>
      <span className="bd-envelope" data-on={s.woken || undefined} style={{ left: AT.auth.x + 15, top: AT.auth.y + 28 }}>
        {WAKE_ENVELOPE}
      </span>

      {/* The call each beat makes, beside whoever makes it */}
      <Call call="finding" show={s.pill === 'finding'} style={{ left: 40, top: AT.backend.y + 48 }} />
      <Call call="claim" show={s.pill === 'claim'} style={{ left: AT.sdk.x - 4, top: AT.sdk.y + 28 }} />
      <Call call="reply" show={s.pill === 'reply'} style={{ left: AT.sdk.x - 4, top: AT.sdk.y + 28 }} />
      <Call call="label" silent show={s.pill === 'label'} style={{ left: AT.auth.x - 6, top: AT.auth.y + 52 }} />
    </div>
  )
}
