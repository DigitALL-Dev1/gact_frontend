import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import '@fontsource-variable/inter'
import './styles.css'
import './styles/shell.css'
import { StoreProvider } from './state/store'
import App from './App'

// This kind of router can hold a page change back, which LeaveGuard needs. The pages themselves are in App.
const router = createBrowserRouter([{ path: '*', element: <StoreProvider><App /></StoreProvider> }])

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)
