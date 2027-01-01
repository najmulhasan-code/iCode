import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { createBridge, fromVsCode } from './bridge';
import { keepReadable } from './display/contrast';
import { ChatStore } from './store';
import './styles.css';

const bridge = createBridge();
const store = new ChatStore(bridge.post);

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (fromVsCode(event)) {
    store.receive(event.data);
  }
});

// Before anything is drawn, so that no text is seen in a colour it does not keep.
keepReadable();

const root = document.getElementById('root');
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <App store={store} />
    </StrictMode>,
  );
}

// The page says when its script is running. Until then it cannot receive anything.
bridge.post({ type: 'ready' });
