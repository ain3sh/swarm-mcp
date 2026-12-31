import { X } from 'lucide-react'
import { mid, Ping, Session, Spark, Walls, wall, type Point, type Side } from '../shared/Map'
import { Can } from './Calls'
import type { S } from './index'
import { CALLS, CAST, type Who } from './story'

// The swarm, drawn in stage pixels. A workstream is a walled box with one
// port, above its orchestrator. A plain session sits outside both. A line
// from it to an orchestrator passes the port; a line to an agent has to pass
// the wall, which a look does and a DM does not.

const BOXES = [
  { x: 28, y: 118, w: 162, h: 322 },
  { x: 250, y: 118, w: 162, h: 322 },
]
/** Where each session's dot is centered. */
const AT: Record<Who, Point> = {
  triage: { x: 220, y: 84 },
  auth: { x: 72, y: 160 },
  backend: { x: 72, y: 262 },
  tests: { x: 146, y: 262 },
  explore: { x: 72, y: 350 },
  sdk: { x: 278, y: 160 },
  worker: { x: 278, y: 340 },
}
const SIDE: Record<Who, Side> = { triage: 'left', auth: 'right', backend: 'below', tests: 'below', explore: 'right', sdk: 'right', worker: 'right' }

/** Whose session ID is whose. The map places every call by the IDs in it, never by a name written here. */
type Named = { [W in Who as (typeof CAST)[W]['id']]: W }
const WHO = Object.fromEntries((Object.keys(CAST) as Who[]).map((who) => [CAST[who].id, who])) as Named

const from = (p: Point) => `M${mid(p.x)} ${mid(p.y)}`
/** What is fixed: each port down to its orchestrator, and the agent's label down to its task. */
const TREE = [
  `M${mid(AT.auth.x)} ${BOXES[0].y + 4} V${AT.auth.y}`,
  `M${mid(AT.sdk.x)} ${BOXES[1].y + 4} V${AT.sdk.y}`,
  `M${mid(AT.backend.x)} ${AT.backend.y + 43} V${AT.explore.y}`,
].join(' ')

const pair = <A extends Who, B extends Who>(a: A, b: B) => `${a}>${b}` as const
/**
 * The lines the map has, each between two sessions: the plain session's go
 * through the port to the orchestrator and through the wall to the agent.
 * A call between two sessions with no line here does not compile.
 */
const LINE = {
  [pair('triage', 'sdk')]: `${from(AT.triage)} H${mid(AT.sdk.x)} V${AT.sdk.y}`,
  [pair('triage', 'worker')]: `${from(AT.triage)} V${mid(AT.worker.y)} H${AT.worker.x}`,
  [pair('backend', 'tests')]: `${from(AT.backend)} H${AT.tests.x}`,
}
/** The same line as far as a refused DM gets: the workstream's wall. */
const CUT = {
  [pair('triage', 'worker')]: `${from(AT.triage)} V${mid(AT.worker.y)} H${BOXES[1].x}`,
}

const { find, dm, inside, wall: refused, sibling } = CALLS
/** The peer each look is drawn to: the one it tells its caller about. */
const FOUND = { find: find.peers[0], inside: inside.peers[1] }

/** What each call sends, along the line from its caller to the session it names, and how long it takes to get there. A look is pale, a DM is hot. The task's call never leaves it. */
export const ROUTES = {
  find: { d: LINE[pair(find.caller, WHO[FOUND.find.sessionId])], ms: 480, tone: 'look' },
  dm: { d: LINE[pair(dm.caller, WHO[dm.args.to])], ms: 520, tone: 'post' },
  inside: { d: LINE[pair(inside.caller, WHO[FOUND.inside.sessionId])], ms: 700, tone: 'look' },
  wall: { d: CUT[pair(refused.caller, WHO[refused.args.to])], ms: 600, tone: 'post' },
  sibling: { d: LINE[pair(sibling.caller, WHO[sibling.args.to])], ms: 380, tone: 'post' },
} as const

/** Where a DM was refused. */
function Stop({ on, at }: { on: boolean; at: Point }) {
  return (
    <span className="pp-stop" data-on={on || undefined} style={{ left: at.x - 7, top: at.y - 7 }}>
      <X size={9} strokeWidth={2.75} />
    </span>
  )
}

export function SwarmMap({ s }: { s: S }) {
  const m = s.map
  const caller = s.caption > 0 ? CALLS[s.call].caller : undefined
  const found = { find: AT[WHO[FOUND.find.sessionId]], inside: AT[WHO[FOUND.inside.sessionId]] }
  return (
    <div className="fm-map">
      <Walls boxes={BOXES}>
        <path className="pp-tree" d={TREE} />
        {/* A look leaves a dashed line. A delivered DM makes it solid */}
        <path className="pp-sight" data-on={s.flying === 'find' || m.find || undefined} d={ROUTES.find.d} />
        <path className="pp-sight" data-on={s.flying === 'inside' || m.inside || undefined} d={ROUTES.inside.d} />
        <path className="pp-wire" data-on={m.dm || undefined} d={ROUTES.dm.d} />
        <path className="pp-wire" data-on={s.flying === 'sibling' || m.sibling || undefined} d={ROUTES.sibling.d} />
        {m.wall && <rect className="pp-walls__hit" {...wall(BOXES[1])} />}
      </Walls>
      {[AT.auth, AT.sdk].map(({ x }, i) => (
        <span key={x}>
          <i className="fm-port" style={{ left: x - 3, top: BOXES[i].y - 3 }} />
          <span className="fm-wsname" style={{ left: x + 13, top: BOXES[i].y - 7 }}>workstream</span>
        </span>
      ))}

      {/* Where each answer lands */}
      {m.find && <Ping {...found.find} />}
      {m.dm && <Ping {...AT[WHO[dm.args.to]]} />}
      {m.inside && <Ping {...found.inside} />}
      {m.sibling && <Ping {...AT[WHO[sibling.args.to]]} />}

      {s.flying && <Spark key={s.flying} {...ROUTES[s.flying]} />}

      {(Object.keys(AT) as Who[]).map((id) => (
        <Session key={id} name={CAST[id].title} role={CAST[id].kind} at={AT[id]} side={SIDE[id]} lit={caller === id} />
      ))}

      {/* What each look told its caller, beside the peer. It is that caller's answer, so it shows while that caller is the one calling */}
      <Can peer={FOUND.find} show={m.find && caller === find.caller} at={{ x: found.find.x + 15, y: found.find.y + 23 }} />
      <Can peer={FOUND.inside} show={m.inside && caller === inside.caller} at={{ x: found.inside.x - 16, y: found.inside.y + 23 }} />
      <Stop on={m.wall} at={{ x: BOXES[1].x, y: AT.worker.y }} />
      <Stop on={m.task} at={{ x: AT.explore.x, y: AT.explore.y - 24 }} />
    </div>
  )
}
