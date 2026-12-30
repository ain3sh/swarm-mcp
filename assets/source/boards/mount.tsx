import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import SwarmBoards from './scene'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SwarmBoards />
  </StrictMode>,
)
