import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './app/App';
import { loadBusinessConfig } from './lib/businessConfig';
import './styles/globals.css';

void loadBusinessConfig();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
