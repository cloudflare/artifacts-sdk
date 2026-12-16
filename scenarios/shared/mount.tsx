import '@fontsource-variable/inter';
import './styles.css';
import { StrictMode } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

export function mount(node: ReactNode) {
  const rootElement = document.getElementById('root');
  if (rootElement) {
    createRoot(rootElement).render(<StrictMode>{node}</StrictMode>);
  }
}
