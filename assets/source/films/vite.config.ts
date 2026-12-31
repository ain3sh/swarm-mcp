import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  build: { target: 'es2022' },
  // The fonts are shared with the diagrams, one folder up
  server: { host: '127.0.0.1', fs: { allow: ['..'] } },
  resolve: { dedupe: ['react', 'react-dom'] },
})
