import type { Act } from '../skills/stageshow/kit'
import { FACTS } from '../shared/facts'
import { Film } from '../shared/Film'
import { Calls } from './Calls'
import { ROUTES, SwarmMap } from './Map'
import { CALLS, CAPTIONS, ENV } from './story'
import './p2p.css'

// swarm-mcp's P2P side in one loop, the sibling of the boards film: the swarm
// on the left, the call a session makes and the server's answer on the right,
// the recipient's terminal in front. A system story with no cursor. Seven
// beats, each one fact:
//
//   find     a plain session finds a workstream's orchestrator by name
//   dm       it messages that session by ID, and the DM lands in one hop
//   read     what the recipient reads: the DM header, then the body
//   inside   it can see that workstream's agent, and that it cannot message it
//   wall     so a DM to the agent stops at the workstream's wall
//   sibling  inside a workstream, an agent reaches its sibling
//   task     a task subagent reaches nobody
//
// The loop meter in the footer fills a segment per beat. When it is full it
// drains and the scene returns to the first call: that is the seam.

export type Name = keyof typeof CALLS
type Flags = Record<Name, boolean>

export type S = {
  /** The beat: which caption shows, and how many meter segments are on */
  caption: number
  /** The call the pane shows. Its caller is the one lit on the map */
  call: Name
  /** The call on its way to an answer */
  flying: keyof typeof ROUTES | ''
  /** The calls answered so far, as the map draws them and as the pane's cards
   * show them. Two sets, so a card can reset while it is hidden */
  map: Flags
  card: Flags
  /** The recipient's terminal is forward */
  term: boolean
}

const flags = (on: boolean) => Object.fromEntries(Object.keys(CALLS).map((name) => [name, on])) as Flags
const NONE = flags(false)

const START: S = { caption: 0, call: 'find', flying: '', map: NONE, card: NONE, term: false }

// The frame that tells it alone: the DM delivered and on the recipient's
// screen, the agent seen and the DM to it stopped at the wall, the sibling
// reached, the task refused
const POSTER: S = { ...START, caption: 7, call: 'task', map: flags(true), card: flags(true) }

/** How long a call's card is up before the call leaves, and how long each beat then holds, in ms. */
const LEAD = 420
const HOLD = { find: 1200, dm: 1250, read: 1800, inside: 1150, wall: 1500, sibling: 1100, task: 800, poster: 800 }

/** The waits between each beat's mark and the next, in ms. The last leaves
 * out the poster's hold, so the meter is full for the whole of it. */
const BEAT_MS = [
  LEAD + ROUTES.find.ms + HOLD.find,
  LEAD + ROUTES.dm.ms + HOLD.dm,
  HOLD.read,
  LEAD + ROUTES.inside.ms + HOLD.inside,
  LEAD + ROUTES.wall.ms + HOLD.wall,
  LEAD + ROUTES.sibling.ms + HOLD.sibling,
  LEAD + HOLD.task,
]

async function script(a: Act<S>) {
  /** The call travels its route, then the server answers: the map and the card show it together. */
  const make = async (call: keyof typeof ROUTES) => {
    a.put({ flying: call })
    await a.wait(ROUTES[call].ms)
    a.put((s) => ({ flying: '', map: { ...s.map, [call]: true }, card: { ...s.card, [call]: true } }))
  }

  a.mark('open')
  await a.wait(400)

  // 1. discover by name. The card is already up: the look goes out along
  // the line it leaves behind, and the answer lists one peer
  a.mark('find')
  a.put({ caption: 1 })
  await a.wait(LEAD)
  await make('find')
  await a.wait(HOLD.find)

  // 2. send_message to that session ID. The spark takes the same line in one
  // hop; where it lands the line turns solid and the DM is on the
  // recipient's screen
  a.mark('dm')
  a.put({ caption: 2, call: 'dm' })
  await a.wait(LEAD)
  await make('dm')
  await a.wait(HOLD.dm)

  // 3. What the recipient reads. Its terminal comes forward
  a.mark('read')
  a.put({ caption: 3, term: true })
  await a.wait(HOLD.read)

  // 4. discover inside that workstream. The look passes the wall
  a.mark('inside')
  a.put({ caption: 4, call: 'inside', term: false })
  await a.wait(LEAD)
  await make('inside')
  await a.wait(HOLD.inside)

  // 5. A DM down the same line stops at the wall
  a.mark('wall')
  a.put({ caption: 5, call: 'wall' })
  await a.wait(LEAD)
  await make('wall')
  await a.wait(HOLD.wall)

  // 6. Inside the other workstream, one agent to its sibling
  a.mark('sibling')
  a.put({ caption: 6, call: 'sibling' })
  await a.wait(LEAD)
  await make('sibling')
  await a.wait(HOLD.sibling)

  // 7. A task subagent. Nothing leaves it
  a.mark('task')
  a.put({ caption: 7, call: 'task' })
  await a.wait(LEAD)
  a.put((s) => ({ map: { ...s.map, task: true }, card: { ...s.card, task: true } }))
  await a.wait(HOLD.task)
  a.mark('poster')
  await a.wait(HOLD.poster)

  // The seam. The meter is full: it drains, the pane goes back to the first
  // call (its answer put away while it was hidden), the map loses what the
  // loop added in one fade and the DM leaves the terminal. The other cards
  // reset once they are hidden
  a.mark('seam')
  await a.snap((s) => ({ card: { ...s.card, find: false } }), 'call-find')
  a.put({ caption: 0, call: 'find', map: NONE })
  await a.wait(520)
  await a.snap({ card: NONE })
  await a.wait(100)
}

export default function SwarmP2P() {
  return (
    <Film<S> name="p2p" className="pp" facts={[...FACTS, ENV]} captions={CAPTIONS} beats={BEAT_MS} initial={START} poster={POSTER} script={script}>
      {(s) => (
        <>
          <SwarmMap s={s} />
          <Calls s={s} />
        </>
      )}
    </Film>
  )
}
