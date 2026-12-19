// db-only: every test here needs BERRY_TEST_DATABASE_URL; scripts/test.ts leaves this file out without one.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { closeDatabase, openDatabase, type Sql } from '../db/pool.ts';
import { deleteWorkspaceBoards } from '../test-support/boards.ts';
import { deleteWorkspaceAgents } from '../test-support/protected-agents.ts';
import { AgentRepository } from '../agents/repository.ts';
import { CATALOG_VERSION, CORE_ROLES, SPECIALISTS_KEPT_FROM, catalogRole } from './catalog.ts';
import { hashContract } from './contract.ts';
import { addRole, ensureOrganizationAgents, KEPT_INSTRUCTIONS_SUFFIX, resetRole, RoleNotFound } from './provision.ts';

const url = process.env.BERRY_TEST_DATABASE_URL;

describe('provisioning the organization', { skip: url ? false : 'BERRY_TEST_DATABASE_URL is not set' }, () => {
   let sql: Sql;
   let workspaceId: string;

   before(async () => {
      sql = openDatabase({ url: url! });
      const [workspace] = await sql`
         INSERT INTO workspaces (id, slug, name) VALUES (${randomUUID()}, ${`org-${randomUUID().slice(0, 8)}`}, 'Org')
         RETURNING id`;
      workspaceId = workspace!.id as string;
      // Legacy agents the organization retires.
      await sql`
         INSERT INTO agents (id, workspace_id, name, instructions, status)
         VALUES (${randomUUID()}, ${workspaceId}, 'us-nova-micro', 'You are US Nova Micro, one of a fleet of agents that differ only by model.', 'available'),
                (${randomUUID()}, ${workspaceId}, 'text-to-speech', 'You produce spoken audio from text.', 'available')`;
   });

   after(async () => {
      if (!sql) return;
      await deleteWorkspaceAgents(sql, [workspaceId]);
      await deleteWorkspaceBoards(sql, [workspaceId]);
      await sql`DELETE FROM workspaces WHERE id = ${workspaceId}`;
      await closeDatabase(sql);
   });

   const rows = () => sql`
      SELECT name, role_key, protected, autonomy_level, model_name, permissions, contract_version, archived_at
        FROM agents WHERE workspace_id = ${workspaceId} ORDER BY role_key NULLS LAST, name`;

   test('a new workspace has only the Orchestrator, which keeps its protection and gains its contract', async () => {
      const result = await ensureOrganizationAgents(sql, workspaceId);
      assert.deepEqual(result.inserted, [], 'the trigger-made Orchestrator is adopted; nothing else is given');
      const given = (await rows()).filter((row) => row.archived_at === null && row.role_key !== null);
      assert.deepEqual(given.map((row) => row.role_key), [...CORE_ROLES]);
      assert.equal(given[0]?.protected, true);

      // Every other role comes from the catalogue, added by a person.
      for (const key of ['product-lead', 'product-designer', 'software-engineer', 'qa-engineer', 'devops-engineer']) {
         assert.equal((await addRole(sql, workspaceId, key)).added, true, key);
      }
      const roles = (await rows()).filter((row) => row.archived_at === null && row.role_key !== null);
      assert.equal(roles.filter((row) => row.protected).length, 1);
      assert.equal(roles.find((row) => row.role_key === 'software-engineer')?.protected, false);
      assert.deepEqual(
         roles.find((row) => row.role_key === 'software-engineer')?.permissions,
         ['read_repository', 'create_branches', 'run_commands', 'open_pull_requests']
      );
      // No model is written: the role's tier chooses one per run (ADR-0017).
      assert.equal(roles.find((row) => row.role_key === 'qa-engineer')?.model_name, null);
      assert.deepEqual(roles.find((row) => row.role_key === 'product-lead')?.permissions, ['read_repository']);
      assert.ok(roles.every((row) => row.contract_version === CATALOG_VERSION));
   });

   test('legacy fleet and media agents are archived', async () => {
      const all = await rows();
      assert.ok(all.find((row) => row.name === 'us-nova-micro')?.archived_at);
      assert.ok(all.find((row) => row.name === 'text-to-speech')?.archived_at);
   });

   test('running it again changes nothing', async () => {
      const second = await ensureOrganizationAgents(sql, workspaceId);
      assert.deepEqual(second, { inserted: [], upgraded: [], customised: [], archived: 0 });
   });

   test('an archived role is a deliberate removal: not re-inserted, and restoring brings it back', async () => {
      const agents = new AgentRepository(sql);
      const [growth] = await sql`
         SELECT id FROM agents WHERE workspace_id = ${workspaceId} AND role_key = 'devops-engineer' AND archived_at IS NULL`;
      const growthId = growth!.id as string;
      await agents.archive(growthId, workspaceId, new Date());

      const rerun = await ensureOrganizationAgents(sql, workspaceId);
      assert.deepEqual(rerun.inserted, [], 'the removed role is not provisioned again');
      const live = await sql`
         SELECT id FROM agents WHERE workspace_id = ${workspaceId} AND role_key = 'devops-engineer' AND archived_at IS NULL`;
      assert.equal(live.length, 0);

      const restored = await agents.restore(growthId, workspaceId);
      assert.equal(restored.roleKey, 'devops-engineer');
      assert.equal(restored.archivedAt, null);
      assert.deepEqual(await ensureOrganizationAgents(sql, workspaceId), { inserted: [], upgraded: [], customised: [], archived: 0 });
   });

   test('an adopted Orchestrator whose instructions a person wrote is customised until reset', async () => {
      const [workspace] = await sql`
         INSERT INTO workspaces (id, slug, name) VALUES (${randomUUID()}, ${`orch-${randomUUID().slice(0, 8)}`}, 'Orch')
         RETURNING id`;
      const otherId = workspace!.id as string;
      try {
         await sql`UPDATE agents SET instructions = 'Answer in French.' WHERE workspace_id = ${otherId} AND protected`;
         await ensureOrganizationAgents(sql, otherId);

         const agents = new AgentRepository(sql);
         const [row] = await sql`
            SELECT id, instructions, contract_hash FROM agents WHERE workspace_id = ${otherId} AND role_key = 'orchestrator'`;
         assert.equal(row?.instructions, 'Answer in French.', 'a person\'s instructions stay');
         assert.equal(row?.contract_hash, hashContract(catalogRole('orchestrator')!) + KEPT_INSTRUCTIONS_SUFFIX);
         const adopted = await agents.get(row!.id as string, otherId);
         assert.equal(adopted.customized, true);
         assert.equal(adopted.protected, true);

         await resetRole(sql, otherId, 'orchestrator');
         const reset = await agents.get(row!.id as string, otherId);
         assert.equal(reset.customized, false);
         assert.equal(reset.instructions, catalogRole('orchestrator')!.system_prompt);
      } finally {
         await deleteWorkspaceAgents(sql, [otherId]);
         await deleteWorkspaceBoards(sql, [otherId]);
         await sql`DELETE FROM workspaces WHERE id = ${otherId}`;
      }
   });

   test('an older contract is upgraded unless a person edited it', async () => {
      // The oldest version a person-added role keeps; anything older is a retired roster.
      await sql`
         UPDATE agents SET contract_version = ${SPECIALISTS_KEPT_FROM}
          WHERE workspace_id = ${workspaceId} AND role_key IN ('qa-engineer', 'product-designer')`;
      await sql`
         UPDATE agents SET role_contract = jsonb_set(role_contract, '{mission}', '"Edited by a person."')
          WHERE workspace_id = ${workspaceId} AND role_key = 'product-designer'`;
      const result = await ensureOrganizationAgents(sql, workspaceId);
      assert.deepEqual(result.upgraded, ['qa-engineer']);
      assert.deepEqual(result.customised, ['product-designer']);
      const [designer] = await sql`
         SELECT role_contract->>'mission' AS mission FROM agents
          WHERE workspace_id = ${workspaceId} AND role_key = 'product-designer'`;
      assert.equal(designer?.mission, 'Edited by a person.');
   });

   test('a prompt the previous catalog wrote is replaced; instructions a person rewrote are kept', async () => {
      // Exactly what the previous version left: its own prompt, hashed as written.
      for (const role of ['software-engineer', 'devops-engineer']) {
         const old = { ...catalogRole(role)!, system_prompt: 'The previous catalog prompt.' };
         await sql`
            UPDATE agents
               SET contract_version = ${CATALOG_VERSION - 1}, instructions = ${old.system_prompt},
                   role_contract = ${sql.json(old as never)}, contract_hash = ${hashContract(old)}
             WHERE workspace_id = ${workspaceId} AND role_key = ${role}`;
      }
      await sql`
         UPDATE agents SET instructions = 'Rewritten on the Instructions tab.'
          WHERE workspace_id = ${workspaceId} AND role_key = 'devops-engineer'`;

      const result = await ensureOrganizationAgents(sql, workspaceId);
      assert.ok(result.upgraded.includes('software-engineer'));
      assert.ok(result.customised.includes('devops-engineer'));
      assert.ok(!result.upgraded.includes('devops-engineer'));
      const prompts = await sql`
         SELECT role_key, instructions, contract_version FROM agents
          WHERE workspace_id = ${workspaceId} AND role_key IN ('software-engineer', 'devops-engineer')`;
      const byRole = new Map(prompts.map((row) => [row.role_key as string, row]));
      assert.equal(byRole.get('software-engineer')?.instructions, catalogRole('software-engineer')!.system_prompt);
      assert.equal(byRole.get('software-engineer')?.contract_version, CATALOG_VERSION);
      assert.equal(byRole.get('devops-engineer')?.instructions, 'Rewritten on the Instructions tab.');
      assert.equal(byRole.get('devops-engineer')?.contract_version, CATALOG_VERSION - 1);
   });

   test('a specialist is added by a person, restored from its archive the second time, and kept by provisioning', async () => {
      const first = await addRole(sql, workspaceId, 'security-engineer');
      assert.equal(first.added, true);
      const again = await addRole(sql, workspaceId, 'security-engineer');
      assert.deepEqual(again, { agentId: first.agentId, added: false }, 'a role the workspace has is left alone');

      const agents = new AgentRepository(sql);
      await agents.archive(first.agentId, workspaceId, new Date());
      const restored = await addRole(sql, workspaceId, 'security-engineer');
      assert.deepEqual(restored, { agentId: first.agentId, added: true }, 'its archived agent comes back, history and all');

      // A specialist added at the current catalog stays; provisioning does not archive it.
      const rerun = await ensureOrganizationAgents(sql, workspaceId);
      assert.deepEqual([rerun.inserted, rerun.upgraded, rerun.archived], [[], [], 0]);
      const [live] = await sql`
         SELECT count(*)::int AS n FROM agents
          WHERE workspace_id = ${workspaceId} AND role_key = 'security-engineer' AND archived_at IS NULL`;
      assert.equal(live?.n, 1);

      await assert.rejects(addRole(sql, workspaceId, 'no-such-role'), RoleNotFound);
      await assert.rejects(addRole(sql, workspaceId, 'orchestrator'), RoleNotFound);
   });

   test('a specialist the old full roster left behind is archived once, and adding it back keeps it', async () => {
      const added = await addRole(sql, workspaceId, 'database-engineer');
      assert.equal(added.added, true);
      await sql`
         UPDATE agents SET contract_version = ${SPECIALISTS_KEPT_FROM - 1}
          WHERE id = ${added.agentId}`;

      const retired = await ensureOrganizationAgents(sql, workspaceId);
      assert.equal(retired.archived, 1);
      const [gone] = await sql`SELECT archived_at FROM agents WHERE id = ${added.agentId}`;
      assert.ok(gone?.archived_at);

      const back = await addRole(sql, workspaceId, 'database-engineer');
      assert.deepEqual(back, { agentId: added.agentId, added: true });
      const kept = await ensureOrganizationAgents(sql, workspaceId);
      assert.equal(kept.archived, 0);
      const [live] = await sql`
         SELECT archived_at, contract_version FROM agents WHERE id = ${added.agentId}`;
      assert.equal(live?.archived_at, null);
      assert.ok((live?.contract_version as number) >= SPECIALISTS_KEPT_FROM);
   });
});
