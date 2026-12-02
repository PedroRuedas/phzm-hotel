import { toNextJsHandler } from 'better-auth/next-js';

import { getAuth } from '@/server/auth/auth';
import { isAllowedAuthPath } from '@/server/auth/http-allowlist';

// Allowlist: só os caminhos de AUTH_HTTP_ALLOWLIST chegam ao Better Auth.
export const { GET, POST } = toNextJsHandler((request: Request) => {
  if (!isAllowedAuthPath(new URL(request.url).pathname)) {
    return Promise.resolve(new Response('Not Found', { status: 404 }));
  }
  return getAuth().handler(request);
});
