import '@kb.ui/react/styles.css';
import '@xyflow/react/dist/style.css';
import './styles/waveboard.css';
import { CSPProvider } from '@base-ui/react/csp-provider';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

const root = document.getElementById('root');
if (!root) throw new Error('Missing Waveboard root');

const nonce = document.querySelector<HTMLScriptElement>('script[type="module"][nonce]')?.nonce;

createRoot(root).render(
  <StrictMode>
    <CSPProvider nonce={nonce}>
      <App />
    </CSPProvider>
  </StrictMode>,
);
