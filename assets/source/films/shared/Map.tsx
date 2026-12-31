import type { ReactNode } from 'react'

// What both maps are drawn with, in stage pixels. Every 1px line sits on a
// whole pixel and every dot is an odd size centered on it, so the 900px GIF
// is as sharp as the 1800px video.

export type Point = { x: number; y: number }
export type Box = Point & { w: number; h: number }
/** Where a session's name goes: beside its dot or under it. */
export type Side = 'left' | 'right' | 'below'

/** The middle of the pixel column or row at x. */
export const mid = (x: number) => x + 0.5

/** A workstream's wall, as the attributes of an SVG rect. */
export const wall = (b: Box) => ({ x: mid(b.x), y: mid(b.y), width: b.w - 1, height: b.h - 1, rx: 12 })

/** The map's line layer: a dashed wall per workstream, then whatever lines a film draws under its sessions. */
export function Walls({ boxes, children }: { boxes: readonly Box[]; children?: ReactNode }) {
  return (
    <svg className="fm-walls" width="463" height="409" viewBox="13 51 463 409" aria-hidden>
      {boxes.map((b) => (
        <rect key={b.x} {...wall(b)} />
      ))}
      {children}
    </svg>
  )
}

/** A session: its dot centered on `at`, its name and role beside or under it. */
export function Session({ name, role, at: { x, y }, side, lit }: { name: string; role: string; at: Point; side: Side; lit?: boolean }) {
  const place = side === 'right' ? { left: x + 15, top: y - 9 } : side === 'left' ? { right: 900 - x + 15, top: y - 9 } : { left: mid(x), top: y + 11 }
  return (
    <>
      <i className="fm-node" data-role={role} data-lit={lit || undefined} style={{ left: x - 5, top: y - 5 }} />
      <span className="fm-who" data-side={side} style={place}>
        <span className="fm-who__name">{name}</span>
        <span className="fm-who__role">{role}</span>
      </span>
    </>
  )
}

/** What travels: a dot run once along the SVG path `d`. Key it to send another. */
export function Spark({ d, ms, tone }: { d: string; ms: number; tone: string }) {
  return <i className="fm-spark" data-tone={tone} style={{ offsetPath: `path("${d}")`, animationDuration: `${ms}ms` }} />
}

/** A soft ring where something arrives, `delay` ms from now. */
export function Ping({ x, y, delay = 0 }: Point & { delay?: number }) {
  return <i className="fm-ping" style={{ left: mid(x), top: y, animationDelay: `${delay}ms` }} />
}
