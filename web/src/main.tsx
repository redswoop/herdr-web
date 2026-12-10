import { createRoot } from 'react-dom/client';
import App from './App';
import { configureServers, type ServerConf } from '@herdr/shared/api';
import { initWebPlatform } from './platform.web';
import { applyTheme, loadTheme } from './theme';
import { initPrefs } from './prefs';
import './style.css';
import '@redswoop/cyberdos/web/cyber.css';
import './theme-cyber.css'; // herdr's adapter onto the skin: must follow the skin

applyTheme(loadTheme());
initWebPlatform();
initPrefs();

// Multi-host on the web: the primary may list peer servers (GET /api/peers);
// the shared hooks already fan out over whatever the registry holds.
async function loadPeers() {
  try {
    const r = await fetch('/api/peers', { credentials: 'same-origin' });
    if (!r.ok) return;
    const { peers } = (await r.json()) as { peers?: ServerConf[] };
    if (peers?.length) configureServers([{ id: '', name: '', baseUrl: '', token: null }, ...peers]);
  } catch {}
}
loadPeers().finally(() => createRoot(document.getElementById('root')!).render(<App />));
