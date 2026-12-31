import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const web = import.meta.dirname

export default defineConfig({
  root: resolve(web, 'src/studio'),
  envDir: false,
  publicDir: false,
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    cors: false,
    // Don't expose the entire monorepo via Vite's default workspace root.
    fs: { allow: [
      resolve(web, 'src'), resolve(web, 'node_modules'),
      resolve(web, '../../node_modules/.pnpm'), resolve(web, '../../packages/contracts/src'),
    ] },
  },
})
