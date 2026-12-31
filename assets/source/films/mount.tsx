import { StrictMode, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'

// One folder per film: `?film=boards` plays ./boards/index.tsx. With no film
// named, the page lists them.
const scenes = import.meta.glob<{ default: ComponentType }>('./*/index.tsx')
const film = new URLSearchParams(location.search).get('film')
const load = film === null ? undefined : scenes[`./${film}/index.tsx`]
const root = createRoot(document.getElementById('root')!)

if (load) {
  const { default: Scene } = await load()
  root.render(
    <StrictMode>
      <Scene />
    </StrictMode>,
  )
} else {
  root.render(
    <ul style={{ color: '#ece8e3', font: '14px/2 system-ui' }}>
      {Object.keys(scenes).map((path) => {
        const name = path.split('/')[1]
        return (
          <li key={name}>
            <a href={`?film=${name}`} style={{ color: 'inherit' }}>{name}</a>
          </li>
        )
      })}
    </ul>,
  )
}
