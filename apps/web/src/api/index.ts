import { HarnessClient, sessionTokenStore, type TokenStore } from './client';

/**
 * One client for the app. The token store is module-level so every view and store shares
 * the same credential, and so there is exactly one place it can be set or cleared.
 */
export const tokenStore: TokenStore = sessionTokenStore();
export const client = new HarnessClient({ baseUrl: '/api', tokenStore });

export * from './client';
export * from './sse';
