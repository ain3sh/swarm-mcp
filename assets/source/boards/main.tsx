import { installVirtualClock } from './skills/stageshow/kit/clock'

// `?record` is the route scripts/record.mjs films: time only moves when the
// recorder steps it. The clock has to be in place before React loads, since
// React keeps its own references to the page's timers, so the scene is
// imported after it. Without `?record` the scene plays live.
const params = new URLSearchParams(location.search)
if (params.has('record')) installVirtualClock({ fps: Number(params.get('fps') ?? 30), epoch: 0 })

void import('./mount')
