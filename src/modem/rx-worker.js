// Runs the StreamReceiver in a background thread, so decoding never blocks the page
// (and never makes the page miss microphone audio).
import { StreamReceiver } from './stream-receiver.js';
import { PROFILES } from './profiles.js';

const rx = new StreamReceiver({
  onUpdate: (st) => postMessage({ type: 'status', st: slim(st) }),
  onMessage: (m) => postMessage({ type: 'message', m: { ...m, profile: m.profile.id } }, [m.audio.buffer]),
});

function slim(st) {
  return { ...st, profile: st.profile?.id ?? null };
}

onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'push') rx.push(msg.d, msg.rate);
  else if (msg.type === 'reset') rx.reset();
  else if (msg.type === 'recent') {
    const x = rx.rate ? rx.recent(msg.sec) : new Float32Array(0);
    postMessage({ type: 'recent', id: msg.id, x }, [x.buffer]);
  }
};
void PROFILES;
