import './assets/main.css'
import '@fontsource-variable/dm-sans'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { AppErrorBoundary } from './components/AppErrorBoundary'
import { initGlobalOverlayScrollbars } from './lib/overlayScrollbar'
import { observeWindowFirstFrame } from './lib/windowStartup'

initGlobalOverlayScrollbars()

const root = document.getElementById('root')!
observeWindowFirstFrame(root)
createRoot(root).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>
)
