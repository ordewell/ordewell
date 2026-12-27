import { setUiLanguage } from '@ordewell/core/plan-utils';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import '../styles.css';

setUiLanguage(document.documentElement.lang);
const root = ReactDOM.createRoot(document.getElementById('root')!);
root.render(<App />);
