import { Fragment } from 'react'
import { Bar, Collapse } from '../skills/stageshow/kit'
import type { Point } from '../shared/Map'
import { Feed, Pane, Terminal } from '../shared/Pane'
import type { Name, S } from './index'
import { CALLS, CAST, RECEIVED, type Call, type Peer } from './story'

// What a call says, as its caller sees it: the tool, the arguments as typed,
// and under a rule the server's answer, which is a placeholder line per word
// until it is in. One call at a time; the tabs are the callers. In front of
// it, the terminal of the session the first DM went to.

const NAMES = Object.keys(CALLS) as Name[]
const CALLERS = [...new Set(NAMES.map((name) => CALLS[name].caller))]

/** The DM as its recipient reads it, cut at the sender's session ID and at the blank line before the body. */
const [BEFORE, AFTER] = RECEIVED.split(CAST[CALLS.dm.caller].id)
const BODY = AFTER.indexOf('\n\n')

/** Earlier lines on the recipient's screen, as placeholder widths. */
const SCROLLBACK = [[84], [36, 140], [120, 44, 60], [92, 58], [164], [46, 118, 72]]

/** How many characters of its 10px face a card holds on one line. */
const CARD_CHARS = 59

/** A refusal as lines that break at spaces only, so a session ID stays whole. */
const wrap = (text: string) =>
  text.split(' ').reduce<string[]>((lines, word) => {
    const last = lines.at(-1)
    if (last !== undefined && last.length + 1 + word.length <= CARD_CHARS) lines[lines.length - 1] = `${last} ${word}`
    else lines.push(word)
    return lines
  }, [])

/** An object as the call carries it: one line per field, its name then its value. */
function Fields({ of }: { of: Record<string, string> }) {
  return (
    <div className="pp-fields">
      {Object.entries(of).map(([key, value]) => (
        <Fragment key={key}>
          <span className="pp-key">{key}</span>
          <span>{value}</span>
        </Fragment>
      ))}
    </div>
  )
}

const CAN: keyof Peer = 'canMessage'

/** What `discover` said about messaging a peer: the field and its value. `at` puts it on the map. */
export function Can({ peer, show = true, at }: { peer: Peer; show?: boolean; at?: Point }) {
  return (
    <span className={at ? 'fm-label pp-can' : 'fm-label'} data-tone={peer[CAN] ? 'ok' : 'no'} data-show={show || undefined} style={at && { left: at.x, top: at.y }}>
      {CAN}: {String(peer[CAN])}
    </span>
  )
}

function PeerRow({ peer }: { peer: Peer }) {
  return (
    <div className="pp-peer">
      <div className="pp-peer__line">
        <span className="fm-kind">{peer.kind}</span>
        <span className="pp-peer__title">{peer.title}</span>
        <span className="pp-peer__status">{peer.status}</span>
        <Can peer={peer} />
      </div>
      <div className="pp-peer__line">
        <span className="pp-peer__id">{peer.sessionId}</span>
        <span className="pp-peer__rel">{peer.relationship}</span>
      </div>
    </div>
  )
}

function CallCard({ call, answered }: { call: Call; answered: boolean }) {
  return (
    <div className="fm-card pp-call" data-answer={answered ? ('refused' in call ? 'no' : 'ok') : undefined}>
      <div className="pp-call__head">
        <i className="pp-call__dot" />
        {call.tool}
      </div>
      <Fields of={call.args} />
      <div className="pp-answer">
        {'peers' in call && call.peers.map((peer) => <PeerRow key={peer.sessionId} peer={peer} />)}
        {'sent' in call && <Fields of={call.sent} />}
        {'refused' in call && (
          <div className="pp-refused">
            {wrap(call.refused).map((line) => (
              <span key={line}>{line}</span>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export function Calls({ s }: { s: S }) {
  const caller = CALLS[s.call].caller
  return (
    <>
      <Pane tab={CALLERS.indexOf(caller)} tabs={CALLERS.map((who) => CAST[who].title)} scope={CAST[caller].kind}>
        {NAMES.map((name) => (
          <Feed key={name} on={s.call === name} name={`call-${name}`}>
            <CallCard call={CALLS[name]} answered={s.card[name]} />
          </Feed>
        ))}
      </Pane>

      <Terminal title={CALLS.dm.sent.recipientTitle} className="pp-term" fwd={s.term}>
        {SCROLLBACK.map((line) => (
          <div key={line.join()} className="fm-term__out">
            {line.map((w) => (
              <Bar key={w} w={w} h={5} tone={3} />
            ))}
          </div>
        ))}
        {/* The DM lands at the foot and the lines above it scroll up */}
        <Collapse open={s.map.dm} reveal="drop" from="below">
          <div className="pp-dm">
            <span className="pp-dm__header">
              {BEFORE}
              <span className="pp-dm__sender">{CAST[CALLS.dm.caller].id}</span>
              {AFTER.slice(0, BODY)}
            </span>
            {AFTER.slice(BODY)}
          </div>
        </Collapse>
      </Terminal>
    </>
  )
}
