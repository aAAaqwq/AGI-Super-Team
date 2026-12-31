import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router'
import '../styles/base.css'
import { Studio } from './Studio'

createRoot(document.getElementById('root')!).render(<HashRouter><Studio /></HashRouter>)
