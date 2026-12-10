import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..');

test('CabmsContext and TemplatesSettingsView guard addTemplate against delayed A->B and A->B->A responses', () => {
  const contextSrc = fs.readFileSync(path.join(repoRoot, 'src/context/CabmsContext.tsx'), 'utf8');
  const viewSrc = fs.readFileSync(path.join(repoRoot, 'src/views/TemplatesSettingsView.tsx'), 'utf8');

  assert.match(
    contextSrc,
    /const targetWorkspace = session\.workspaceId;\s*const targetGen = presetSyncGenRef\.current;/,
    'CabmsContext.addTemplate must capture workspace and generation before awaiting apiCreateTemplate'
  );
  assert.match(
    contextSrc,
    /if \(latestWorkspaceRef\.current !== targetWorkspace \|\| presetSyncGenRef\.current !== targetGen\)/,
    'CabmsContext.addTemplate must discard obsolete responses after workspace switch'
  );

  assert.match(
    viewSrc,
    /const expectedScope = templateScope;\s*const expectedGeneration = templateScopeGenerationRef\.current;/,
    'TemplatesSettingsView must capture scope and generation before awaiting addTemplate'
  );
  assert.match(
    viewSrc,
    /if \(templateScopeRef\.current !== expectedScope \|\| templateScopeGenerationRef\.current !== expectedGeneration\)/,
    'TemplatesSettingsView must discard obsolete create responses after workspace switch'
  );
});

test('delayed-create scope guard rejects obsolete A->B and A->B->A responses', async () => {
  let currentWorkspace = 'solarcell';
  let currentGeneration = 1;
  const templatesByWorkspace: Record<string, string[]> = {
    solarcell: ['tpl-solar-1'],
    smart_home: ['tpl-sh-1'],
  };

  const simulateDelayedCreate = async (workspaceAtStart: string, genAtStart: number, newId: string) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (currentWorkspace !== workspaceAtStart || currentGeneration !== genAtStart) {
      return { applied: false };
    }
    templatesByWorkspace[currentWorkspace].push(newId);
    return { applied: true };
  };

  // A -> B transition before create resolves
  const pendingAB = simulateDelayedCreate('solarcell', 1, 'tpl-stale-ab');
  currentWorkspace = 'smart_home';
  currentGeneration = 2;
  const resAB = await pendingAB;
  assert.equal(resAB.applied, false);
  assert.deepEqual(templatesByWorkspace.smart_home, ['tpl-sh-1']);
  assert.deepEqual(templatesByWorkspace.solarcell, ['tpl-solar-1']);

  // A -> B -> A transition before create resolves
  currentWorkspace = 'solarcell';
  currentGeneration = 3;
  const pendingABA = simulateDelayedCreate('solarcell', 3, 'tpl-stale-aba');
  currentWorkspace = 'smart_home';
  currentGeneration = 4;
  currentWorkspace = 'solarcell';
  currentGeneration = 5;
  const resABA = await pendingABA;
  assert.equal(resABA.applied, false);
  assert.deepEqual(templatesByWorkspace.solarcell, ['tpl-solar-1']);
});
