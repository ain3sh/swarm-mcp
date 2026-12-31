import { CornerDownRight, Lock } from 'lucide-react'
import { Bar, Caret, Collapse, Prompt } from '../skills/stageshow/kit'
import { Feed, Pane, Terminal } from '../shared/Pane'
import type { S } from './index'
import type { BoardLabel } from '../../../../src/core/types.js'
import { CHANNEL, CLI, LABEL, POSTS, WORKSTREAMS, wsBoard, type Post } from './story'

// What a board holds, as board_read lists it: posts oldest first, each with
// its kind and sender, replies one level under their root, labels beside the
// post they mark. In front of it, the terminal a person uses.

/** The labels that are a verdict take its color. */
const TONE: Partial<Record<BoardLabel, 'ok' | 'no'>> = { verified: 'ok', disproved: 'no' }

function PostLine({ post, label }: { post: Post; label?: { text: BoardLabel; show: boolean } }) {
  return (
    <div className="bd-post">
      <div className="bd-post__meta">
        <span className="fm-kind">{post.kind}</span>
        <span className="bd-sender">{post.sender}</span>
        {label && (
          <span className="fm-label" data-tone={TONE[label.text]} data-show={label.show || undefined}>
            {label.text}
          </span>
        )}
      </div>
      <div className="bd-post__body">{post.body}</div>
    </div>
  )
}

/** A post from before the film: one quiet line. */
function OldPost({ post }: { post: Post }) {
  return (
    <div className="bd-old">
      <span className="fm-kind">{post.kind}</span>
      <span className="bd-old__body">{post.body}</span>
      {post.label && (
        <span className="fm-label" data-tone={TONE[post.label]} data-show>
          {post.label}
        </span>
      )}
    </div>
  )
}

export function Board({ s }: { s: S }) {
  const f = s.feed
  const line = s.ran ? 0 : s.cmd3 ? 3 : 2
  return (
    <>
      <Pane
        tab={s.tab}
        tabs={[
          <>
            <Lock size={10} strokeWidth={2.25} />
            {wsBoard(WORKSTREAMS[0])}
          </>,
          CHANNEL,
        ]}
        scope={s.tab === 0 ? 'one workstream' : 'across workstreams'}
      >
        <Feed on={s.tab === 0} name="feed-ws">
          {POSTS.wsOld.map((p) => (
            <OldPost key={p.body} post={p} />
          ))}
          <Collapse open={f.finding} reveal="drop" from="below">
            <div className="fm-card">
              <PostLine post={POSTS.finding} />
            </div>
          </Collapse>
        </Feed>
        <Feed on={s.tab === 1} name="feed-ch">
          {POSTS.chOld.map((p) => (
            <OldPost key={p.body} post={p} />
          ))}
          <Collapse open={f.claim} reveal="drop" from="below">
            <div className="fm-card">
              <PostLine post={POSTS.claim} label={{ text: LABEL, show: f.label }} />
              <Collapse open={f.reply} reveal="clip">
                <div className="bd-reply">
                  <CornerDownRight className="bd-reply__elbow" size={12} strokeWidth={2} />
                  <PostLine post={POSTS.reply} />
                </div>
              </Collapse>
            </div>
          </Collapse>
          <Collapse open={f.human} reveal="drop" from="below">
            <div className="fm-card">
              <PostLine post={POSTS.human} />
            </div>
          </Collapse>
        </Feed>
      </Pane>

      <Terminal title="you — zsh" className="bd-term" fwd={s.term} data-clear={s.clear || undefined}>
        {/* Read earlier: the command, and its JSON as placeholder lines */}
        <Prompt path="~">{CLI.inspect}</Prompt>
        <div className="fm-term__out">
          <Bar w={46} h={5} tone={3} />
          <Bar w={118} h={5} tone={3} />
          <Bar w={72} h={5} tone={3} />
        </div>
        <Prompt path="~" data-typing>
          <span className="bd-term__typed">{s.cmd2}</span>
          {line === 2 && <Caret still={s.typing} />}
        </Prompt>
        <div className="bd-term__more" data-typing>
          <span className="bd-term__typed">{s.cmd3}</span>
          {line === 3 && <Caret still={s.typing} />}
        </div>
      </Terminal>
    </>
  )
}
