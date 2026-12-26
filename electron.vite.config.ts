import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { buildToolTypes } from './scripts/build-tool-types.mjs'

const shared = resolve(__dirname, 'src/shared')

export default defineConfig({
  main: {
    define: { __PI_TOOL_TYPES__: JSON.stringify(buildToolTypes(__dirname)) },
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': shared }
    },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': shared }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          setup: resolve(__dirname, 'src/preload/setup.ts'),
          browserMouse: resolve(__dirname, 'src/preload/browser-mouse.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: {
      alias: {
        '@shared': shared,
        '@renderer': resolve(__dirname, 'src/renderer/src')
      }
    },
    plugins: [react()],
    build: {
      minify: 'esbuild',
      cssMinify: true,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          tray: resolve(__dirname, 'src/renderer/tray.html')
        }
      }
    }
  }
})
