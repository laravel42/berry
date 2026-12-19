import type { Queryable } from '../db/pool.ts';
import { CATALOG, isCoreRole } from '../organization/catalog.ts';
import { addRole, ensureOrganizationAgents } from '../organization/provision.ts';

/**
 * A workspace with every catalogue role: the core a workspace is given, and
 * each specialist added the way a person adds one (ADR-0018). For tests of
 * delegation, reviews and escalation between specialists, which a workspace
 * has only once someone added them.
 */
export async function provisionFullOrganization(q: Queryable, workspaceId: string): Promise<void> {
   await ensureOrganizationAgents(q, workspaceId);
   // Eight at a time: each role is its own rows, and one by one this took
   // about two seconds per workspace, the bulk of several suites.
   const specialists = CATALOG.filter((role) => !isCoreRole(role.id));
   for (let start = 0; start < specialists.length; start += 8) {
      await Promise.all(specialists.slice(start, start + 8).map((role) => addRole(q, workspaceId, role.id)));
   }
}
