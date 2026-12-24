import type { PoolConfig } from 'pg';

/**
 * Connection settings for a database URL. When a CA certificate is given, the connection is
 * encrypted and the server's certificate is checked (Supabase signs with its own CA, so the
 * certificate has to be supplied: Dashboard -> Database Settings -> SSL Configuration).
 */
export function connectionConfig(databaseUrl: string, caCert?: string): PoolConfig {
  if (!caCert) return { connectionString: databaseUrl };
  // pg lets sslmode/sslrootcert in the URL override the ssl option, which would drop the CA.
  const url = new URL(databaseUrl);
  for (const p of ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey']) url.searchParams.delete(p);
  // Hosting dashboards often store multi-line values with literal \n.
  return { connectionString: url.toString(), ssl: { ca: caCert.replace(/\\n/g, '\n'), rejectUnauthorized: true } };
}

/** True for hosts that must never be reached over an unencrypted connection. */
export function isSupabaseHost(databaseUrl: string): boolean {
  try {
    return /\.supabase\.(co|com)$/i.test(new URL(databaseUrl).hostname);
  } catch {
    return false;
  }
}
