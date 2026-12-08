// Invalidation hints only. Never transmit identity, credentials, tokens or drafts.
// The receiving auth store must verify the shared cookie through /me.
export function openSessionNotifications(onChange) {
  let channel;
  try {
    if (typeof window === 'undefined' || typeof window.BroadcastChannel !== 'function') return null;
    channel = new window.BroadcastChannel('vento-session-v1');
  } catch {
    return null;
  }
  channel.onmessage = ({ data }) => {
    if (!data || Object.keys(data).length !== 2 || data.version !== 1
        || !['changing', 'changed'].includes(data.phase)) return;
    onChange(data.phase);
  };
  return {
    send(phase) {
      try { channel.postMessage({ version: 1, phase }); } catch { /* Closed/unavailable channel: server checks still apply. */ }
    },
    close() {
      channel.onmessage = null;
      channel.close();
    },
  };
}
