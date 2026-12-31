import type { ReactNode } from 'react'
import { Stage, Swap, type Script } from '../skills/stageshow/kit'
import './film.css'

// The frame every film plays in: the stage, the panel, the header with its
// chips, and the footer with the caption and the loop meter. A film brings
// its scene state, its script and what it draws between the two.

/** A caption line: backticked words are set as code. */
function Caption({ text }: { text: string }) {
  return (
    <>
      {text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}
    </>
  )
}

export function Film<S extends { caption: number }>({ name, className, facts, captions, beats, initial, poster, script, children }: {
  /** Set after the brand in the header */
  name: string
  /** The scene's root class, beside the films' own */
  className: string
  /** Header chips */
  facts: readonly string[]
  /** One line per beat, after the line the loop opens and closes on. `S.caption` picks the line */
  captions: readonly string[]
  /**
   * How long each meter segment takes to fill, in ms: the waits between its
   * beat's mark and the next. The meter is full while `S.caption` is on the
   * last beat, and drains when it returns to 0: that is the seam.
   */
  beats: readonly number[]
  initial: S
  /** The frame that tells the story alone */
  poster: S
  script: Script<S>
  children: (s: S) => ReactNode
}) {
  return (
    <Stage<S> width={900} height={506} theme="dark" initial={initial} poster={poster} script={script} className={`fm ${className}`}>
      {(s) => (
        <div className="fm-panel">
          <div className="fm-geo">
            <div className="fm-mapbg" />
            <header className="fm-head">
              <span className="fm-brand">
                <i className="fm-brand__dot" />
                swarm-mcp
                <span className="fm-brand__sub">{name}</span>
              </span>
              <span className="fm-facts">
                {facts.map((f) => (
                  <span key={f} className="fm-fact">{f}</span>
                ))}
              </span>
            </header>
            {children(s)}
            <footer className="fm-foot">
              <Swap id={s.caption} className="fm-caption" duration={380} style={{ width: 600 }}>
                <Caption text={captions[s.caption]} />
              </Swap>
              <span className="fm-meter" aria-hidden>
                {beats.map((ms, i) => (
                  <span key={i} className="fm-seg" data-on={i < s.caption || undefined} data-now={i === s.caption - 1 || undefined} style={{ ['--d' as string]: `${ms}ms`, ['--i' as string]: i, ['--n' as string]: beats.length }}>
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
