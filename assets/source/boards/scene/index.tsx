import { Stage, Swap, type Act } from '../skills/stageshow/kit'
import { Board } from './Board'
import { SwarmMap } from './Map'
import { CAPTIONS, CLI, FACTS } from './story'
import './boards.css'

// swarm-mcp's message boards in one loop, as a sibling of the DM showcase:
// the swarm on the left, what a board holds on the right, a person's terminal
// in front. A system story with no cursor. Seven beats, each one fact:
//
//   ws      an agent posts to its workstream's board; the pulse stops at the walls
//   ch      an orchestrator posts to ch:build; the pulse runs past both workstreams
//   follow  one session follows as wake, another as passive
//   reply   a reply lands one level under the root post
//   wake    the wake follower is interrupted; the passive one only counts it
//   label   a label lands beside the post; nothing pulses, nobody wakes
//   cli     a person reads the channel and posts to it from a terminal
//
// The loop meter in the footer fills a segment per beat. When it is full it
// drains and the scene returns to the workstream board: that is the seam.

type Flags = { finding: boolean; claim: boolean; reply: boolean; label: boolean; human: boolean }

export type S = {
  caption: number
  meter: number
  /** 0 is the workstream board, 1 is ch:build */
  tab: number
  /** Which call is named beside its caller */
  pill: '' | 'finding' | 'claim' | 'follow' | 'reply' | 'label'
  /** What is travelling on the map */
  spark: '' | 'finding' | 'claim' | 'reply' | 'dive' | 'label'
  /** 1: the wake follow exists, 2: the passive one too */
  follows: number
  /** The follows still read as the call that made them */
  spelled: boolean
  woken: boolean
  unread: number
  /** Posts as the map shows them and as the board lists them. Two sets, so
   * the board's can reset while its tab is hidden */
  map: Flags
  feed: Flags
  /** Bumped to send a pulse along a rail */
  pulse: { ws: number; ch: number; quiet: number }
  term: boolean
  typing: boolean
  ran: boolean
  clear: boolean
  /** The post command as typed so far, one string per line */
  cmd2: string
  cmd3: string
}

const NONE: Flags = { finding: false, claim: false, reply: false, label: false, human: false }
const ALL: Flags = { finding: true, claim: true, reply: true, label: true, human: true }

const START: S = {
  caption: 0, meter: 0, tab: 0, pill: '', spark: '', follows: 0, spelled: true, woken: false, unread: 0,
  map: NONE, feed: NONE, pulse: { ws: 0, ch: 0, quiet: 0 },
  term: false, typing: false, ran: false, clear: false, cmd2: '', cmd3: '',
}

// The frame that tells it alone: both boards used, the thread with its reply
// and label, both follows with what they did, and the person's post
const POSTER: S = {
  ...START, caption: 7, meter: 7, tab: 1, follows: 2, spelled: false, woken: true, unread: 2, map: ALL, feed: ALL,
  term: true, ran: true, cmd2: CLI.post[0], cmd3: CLI.post[1],
}

/** How long each meter segment takes to fill, in ms: the waits between its
 * beat's mark and the next. The last fills early, so the meter is full for
 * the whole of the poster's hold. */
const BEAT_MS = [2060, 1880, 1460, 1400, 1930, 1960, 2400]

const TYPE = { interval: 12 }

async function script(a: Act<S>) {
  a.mark('open')
  await a.wait(400)

  // 1. A workstream board. The spark climbs the agent's stem to the rail;
  // the pulse it sets off runs to the workstream's walls and stops
  a.mark('ws')
  a.put({ caption: 1, meter: 1, pill: 'finding' })
  await a.wait(300)
  a.put({ spark: 'finding' })
  await a.wait(560)
  a.put((s) => ({ spark: '', map: { ...s.map, finding: true }, feed: { ...s.feed, finding: true }, pulse: { ...s.pulse, ws: 1 } }))
  await a.wait(750)
  a.put({ pill: '' })
  await a.wait(450)

  // 2. A topic channel. The board pane changes tab as the call is named
  a.mark('ch')
  a.put({ caption: 2, meter: 2, tab: 1, pill: 'claim' })
  await a.wait(320)
  a.put({ spark: 'claim' })
  await a.wait(560)
  a.put((s) => ({ spark: '', map: { ...s.map, claim: true }, feed: { ...s.feed, claim: true }, pulse: { ...s.pulse, ch: 1 } }))
  await a.wait(650)
  a.put({ pill: '' })
  await a.wait(350)

  // 3. Two follows, one of each kind
  a.mark('follow')
  a.put({ caption: 3, meter: 3, pill: 'follow', follows: 1 })
  await a.wait(260)
  a.put({ follows: 2 })
  await a.wait(1200)

  // 4. A reply, one level under the claim
  a.mark('reply')
  a.put({ caption: 4, meter: 4, pill: 'reply', spelled: false })
  await a.wait(280)
  a.put({ spark: 'reply' })
  await a.wait(620)
  a.put((s) => ({ spark: '', map: { ...s.map, reply: true }, feed: { ...s.feed, reply: true }, pulse: { ...s.pulse, ch: 2 } }))

  // 5. The same post reaches both followers. The pulse passes the passive
  // one first, which only counts it; at the wake one it turns down the stem
  await a.wait(250)
  a.put({ unread: 1 })
  await a.wait(250)
  a.mark('wake')
  a.put({ caption: 5, meter: 5, pill: '' })
  await a.wait(120)
  a.put({ spark: 'dive' })
  await a.wait(360)
  a.put({ spark: '', woken: true })
  await a.wait(1450)

  // 6. A label. It travels as the posts did, and then nothing pulses
  a.mark('label')
  a.put({ caption: 6, meter: 6, pill: 'label' })
  await a.wait(280)
  a.put({ spark: 'label' })
  await a.wait(680)
  a.put((s) => ({ spark: '', map: { ...s.map, label: true }, feed: { ...s.feed, label: true } }))
  await a.wait(650)
  a.put({ pill: '' })
  await a.wait(350)

  // 7. A person. The terminal has already read the channel; now it posts
  a.mark('cli')
  a.put({ caption: 7, meter: 7, term: true })
  await a.wait(300)
  a.put({ typing: true })
  await a.type('cmd2', CLI.post[0], TYPE)
  await a.type('cmd3', CLI.post[1], TYPE)
  a.put({ typing: false })
  await a.wait(180)
  a.put((s) => ({ ran: true, map: { ...s.map, human: true }, feed: { ...s.feed, human: true }, pulse: { ...s.pulse, quiet: 1 } }))
  await a.wait(280)
  a.put({ unread: 2 })
  await a.wait(900)
  a.mark('poster')
  await a.wait(900)

  // The seam. The meter is full: it drains, the pane goes back to the
  // workstream board (reset while it was hidden) and the map loses what the
  // loop added in one fade. ch:build resets once it is the hidden tab
  a.mark('seam')
  await a.snap((s) => ({ feed: { ...s.feed, finding: false } }), 'feed-ws')
  a.put({ caption: 0, meter: 0, tab: 0, term: false, clear: true, follows: 0, woken: false, map: NONE })
  await a.wait(520)
  await a.snap({ feed: NONE, spelled: true, unread: 0, pulse: { ws: 0, ch: 0, quiet: 0 }, ran: false, clear: false, cmd2: '', cmd3: '' })
  await a.wait(100)
}

/** A caption line: backticked words are set as code. */
function Caption({ text }: { text: string }) {
  return (
    <>
      {text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}
    </>
  )
}

export default function SwarmBoards() {
  return (
    <Stage<S>
      width={900}
      height={506}
      theme="dark"
      initial={START}
      poster={POSTER}
      script={script}
      className="bd"
    >
      {(s) => (
        <div className="bd-panel">
          <div className="bd-geo">
            <div className="bd-mapbg" />
            <header className="bd-head">
              <span className="bd-brand">
                <i className="bd-brand__dot" />
                swarm-mcp
                <span className="bd-brand__sub">boards</span>
              </span>
              <span className="bd-facts">
                {FACTS.map((f) => (
                  <span key={f} className="bd-fact">{f}</span>
                ))}
              </span>
            </header>
            <SwarmMap s={s} />
            <Board s={s} />
            <footer className="bd-foot">
              <Swap id={s.caption} className="bd-caption" duration={380} style={{ width: 440 }}>
                <Caption text={CAPTIONS[s.caption]} />
              </Swap>
              <span className="bd-meter" aria-hidden>
                {BEAT_MS.map((ms, i) => (
                  <span key={i} className="bd-seg" data-on={i < s.meter || undefined} data-now={i === s.meter - 1 || undefined} style={{ ['--d' as string]: `${ms}ms`, ['--i' as string]: i }}>
                    <i />
                  </span>
                ))}
              </span>
            </footer>
          </div>
        </div>
      )}
    </Stage>
  )
}
