import crypto from 'crypto';
import { pool } from '../db/pool';

export function hashIp(ip?: string): string {
  return crypto.createHash('sha256').update(ip || 'unknown').digest('hex').slice(0, 16);
}

export async function writeAuditLog(params: {
  actorUserId?: string | null;
  actorName: string;
  actorRole: string;
  action: string;
  resourceType: string;
  resourceId: string;
  detail: string;
  ip?: string;
}): Promise<void> {
  await pool.query(
    `INSERT INTO audit_logs
      (actor_user_id, actor_name, actor_role, action, resource_type, resource_id, detail, ip_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      params.actorUserId || null,
      params.actorName,
      params.actorRole,
      params.action,
      params.resourceType,
      params.resourceId,
      params.detail,
      hashIp(params.ip),
    ]
  );
}
