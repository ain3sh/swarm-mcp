import type { ReactNode } from 'react'
import { Swap, Tabs, Window } from '../skills/stageshow/kit'

// The right side of a film, and the terminal in front of it.

/** The pane: tabs, a word about the open one against the right edge, and one feed per thing it can show. */
export function Pane({ tabs, tab, scope, children }: { tabs: ReactNode[]; tab: number; scope: string; children: ReactNode }) {
  return (
    <section className="fm-pane">
      <div className="fm-pane__head">
        <Tabs className="fm-tabs" value={tab} items={tabs.map((label, i) => <span key={i} className="fm-tab">{label}</span>)} />
        <Swap id={scope} className="fm-scope" duration={320} style={{ width: 120 }}>
          {scope}
        </Swap>
      </div>
      <div className="fm-feeds">{children}</div>
    </section>
  )
}

/** One body of the pane. They share a place and crossfade; `name` is its target, so a script can reset it while it is hidden. */
export function Feed({ on, name, children }: { on: boolean; name: string; children: ReactNode }) {
  return (
    <div className="fm-feed" data-on={on || undefined} data-target={name} data-snap={!on || undefined}>
      {children}
    </div>
  )
}

/** A session's terminal, titled with whose it is. `fwd` brings it forward; `className` places it. */
export function Terminal({ title, fwd, className, children, ...data }: { title: string; fwd: boolean; className: string; children: ReactNode } & Record<`data-${string}`, unknown>) {
  return (
    <Window {...data} chrome="terminal" lights="grey" title={title} className={`fm-term ${className}`} data-fwd={fwd || undefined}>
      {children}
    </Window>
  )
}
