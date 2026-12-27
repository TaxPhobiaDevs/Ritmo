/** The parts of the Supabase client social.ts uses. A channel joins at once and keeps its handlers. */
export function fakeRealtime() {
  const open = new Map();
  return {
    open,
    rpc: async () => ({ data: [], error: null }),
    channel(topic) {
      const handlers = new Map();
      let onStatus = () => {};
      const ch = {
        topic,
        on(_type, filter, cb) { handlers.set(filter.event, cb); return ch; },
        subscribe(cb) { onStatus = cb; queueMicrotask(() => cb("SUBSCRIBED")); return ch; },
        emit: (event, payload) => handlers.get(event)?.({ payload }),
        close: () => onStatus("CLOSED"),
      };
      open.set(topic, ch);
      return ch;
    },
    async removeChannel(ch) { open.delete(ch.topic); ch.close(); return "ok"; },
    realtime: { setAuth: async () => undefined },
  };
}

/** Holds the next logout until released; `reached` settles when it has been asked for. */
export function logoutGate() {
  let reached, release;
  const gate = { reached: new Promise((r) => { reached = r; }), released: new Promise((r) => { release = r; }) };
  return { ...gate, arrive: () => reached(), release: () => release() };
}
