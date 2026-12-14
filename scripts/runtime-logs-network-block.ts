import { Socket } from 'node:net';

const originalConnect = Socket.prototype.connect;
const originalFetch = globalThis.fetch;

// Installed before application modules, including any external service client.
Socket.prototype.connect = () => {
  throw new Error('LOCAL_TEST_NETWORK_BLOCKED');
};
globalThis.fetch = () => Promise.reject(new Error('LOCAL_TEST_NETWORK_BLOCKED'));

export const restoreRuntimeLogsNetwork = () => {
  Socket.prototype.connect = originalConnect;
  globalThis.fetch = originalFetch;
};
