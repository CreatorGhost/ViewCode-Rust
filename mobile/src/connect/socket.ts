// The one WebSocket to the relay (viewer only, host=0); mirrors src-tauri/src/remote/socket.rs.
// The logic is src/connect/socket-core.ts; this wires it to React Native: its WebSocket (the
// relay reads the bearer token from the upgrade request's Authorization header, which React
// Native's WebSocket can set), the real clock and AppState.
import { AppState } from 'react-native';
import { RelaySocketCore, type SocketHandlers, type WebSocketLike } from './socket-core.ts';

export { CONNECT_MS } from './socket-core.ts';
export type { SocketHandlers } from './socket-core.ts';

// React Native's WebSocket takes headers as a third argument (the DOM typings don't know it).
const RNWebSocket = WebSocket as unknown as new (url: string, protocols: null, options: { headers: Record<string, string> }) => WebSocketLike;

export class RelaySocket extends RelaySocketCore {
  private readonly listener = AppState.addEventListener('change', state => this.appState(state));

  constructor(handlers: SocketHandlers) {
    super(handlers, {
      clock: { now: Date.now, setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: timer => clearTimeout(timer as ReturnType<typeof setTimeout>), random: Math.random },
      connect: (url, token) => new RNWebSocket(url, null, { headers: { Authorization: `Bearer ${token}` } }),
      background: () => AppState.currentState === 'background',
    });
  }

  dispose() {
    this.stop();
    this.listener.remove();
  }
}
