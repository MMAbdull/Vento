import { transport } from './request';

export function createAuthApi(client) {
  return {
    me: () => client.request('/api/auth/me', { protected: true }),
    activity: () => client.request('/api/auth/activity', { method: 'POST', body: {}, csrf: true, protected: true, timeoutMs: 15000 }),
    login: body => client.request('/api/auth/login', { method: 'POST', body, csrf: true }),
    register: body => client.request('/api/auth/register', { method: 'POST', body, csrf: true }),
    logout: () => client.request('/api/auth/logout', { method: 'POST', csrf: true, protected: true }),
  };
}
export const authApi = createAuthApi(transport);
