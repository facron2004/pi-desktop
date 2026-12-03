import { createRoot } from 'react-dom/client'
import { RemoteApp } from './RemoteApp'
import { registerServiceWorker } from './lib/pwa'
import './styles/index.css'

const root = document.getElementById('root')
if (root) createRoot(root).render(<RemoteApp />)

// Deliberately not awaited: the app is usable without a worker, and on the
// usual LAN HTTP origin there will not be one.
void registerServiceWorker()
