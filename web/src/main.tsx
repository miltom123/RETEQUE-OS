// RF-01 Explorar catálogo web: punto de entrada que monta toda la web (catálogo, carrito y pedido).
import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './app/App';
import './styles/globals.css';

// Monta la app en el div #root.
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
