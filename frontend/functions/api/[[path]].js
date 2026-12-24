// Cloudflare Pages Function: forwards /api/* to the portal's API on Supabase, so the browser only
// ever talks to the portal's own address and the sign-in cookie stays first-party.
// Settings (Pages project, Settings, Variables and Secrets): API_URL, PROXY_SECRET, API_REGION (optional).
const MAX_BODY_BYTES = 1024 * 1024;
const tooLarge = () => Response.json({ error: 'Request is too large' }, { status: 413 });

export async function onRequest({ request, env }) {
  if (!env.API_URL || !env.PROXY_SECRET) return Response.json({ error: 'The portal is not configured yet' }, { status: 503 });

  const { pathname, search } = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (name.startsWith('cf-') || name === 'host' || name === 'x-forwarded-for' || name === 'x-real-ip') headers.delete(name);
  }
  headers.set('x-proxy-secret', env.PROXY_SECRET);
  headers.set('x-visitor-ip', request.headers.get('cf-connecting-ip') || '');
  // Run next to the database: one page view makes several database queries.
  if (env.API_REGION) headers.set('x-region', env.API_REGION);

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return tooLarge();
  const body = hasBody ? await request.arrayBuffer() : undefined;
  if (body && body.byteLength > MAX_BODY_BYTES) return tooLarge();

  let upstream;
  try {
    upstream = await fetch(env.API_URL.replace(/\/$/, '') + pathname + search, {
      method: request.method, headers, body, redirect: 'manual',
    });
  } catch {
    return Response.json({ error: 'The portal is temporarily unavailable. Please try again.' }, { status: 502 });
  }

  const out = new Headers(upstream.headers);
  // fetch() has already unpacked the body; Cloudflare compresses it again for browsers that accept it.
  out.delete('content-encoding');
  out.delete('content-length');
  // Keep only the portal's own cookie, not any set by the hosting gateway.
  const cookies = upstream.headers.getSetCookie().filter((c) => c.startsWith('tms_session='));
  out.delete('set-cookie');
  for (const c of cookies) out.append('set-cookie', c);
  out.set('cache-control', 'no-store');
  out.set('x-frame-options', 'DENY');
  out.set('strict-transport-security', 'max-age=31536000');
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
