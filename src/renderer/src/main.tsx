import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { useAppStore } from './store/useAppStore'
import { ErrorBoundary } from './components/ErrorBoundary'
import './styles/base/controls.css'
import './styles/global.css'
import './styles/ui-polish.css'
import './styles/base/focus.css'
import './styles/active-bubble.css'

const container = document.getElementById('root')
if (!container) throw new Error('Root container is missing')

// The HTML splash is already visible. Mount once with the restored workspace
// instead of rendering a hidden default workspace first. Bootstrap records
// failures in the store, so its error screen uses this same mount.
const root = createRoot(container)
void useAppStore.getState().bootstrap().then(() => {
  root.render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>
  )
})
