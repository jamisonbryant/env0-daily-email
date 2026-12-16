import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  Env0Error,
  IncompleteDataError,
  collectSnapshot,
  listEnvironments,
  mapLimit,
  runEnv0,
  runEnv0Api,
} from '../src/collect.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/fake-env0.mjs', import.meta.url));

function withMode(mode, fn) {
  const prev = process.env.FAKE_ENV0_MODE;
  process.env.FAKE_ENV0_MODE = mode;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.FAKE_ENV0_MODE;
    else process.env.FAKE_ENV0_MODE = prev;
  });
}

test('runEnv0 parses the success envelope and passes arguments without a shell', () =>
  withMode('ok', async () => {
    const res = await runEnv0(['deployment', 'get', 'dep-1; echo injected', '-o', 'compact'], { bin: FAKE });
    assert.deepEqual(res.data.args, ['deployment', 'get', 'dep-1; echo injected', '-o', 'compact']);
  }));

test('runEnv0 maps an auth failure to an auth Env0Error', () =>
  withMode('auth', async () => {
    await assert.rejects(runEnv0(['deployment', 'get', 'x'], { bin: FAKE }), (e) => {
      assert.ok(e instanceof Env0Error);
      assert.equal(e.exitCode, 3);
      assert.equal(e.isAuth, true);
      assert.match(e.message, /missing credentials/);
      return true;
    });
  }));

test('runEnv0 reports non-envelope output and plain failures', async () => {
  await withMode('garbage', () => assert.rejects(runEnv0(['template', 'get', 'x'], { bin: FAKE }), /not a JSON envelope/));
  await withMode('fail', () => assert.rejects(runEnv0(['template', 'get', 'x'], { bin: FAKE }), /plain failure text/));
});

test('runEnv0 refuses anything outside the read-only allowlist', async () => {
  for (const args of [['environment', 'deploy', 'x'], ['deployment', 'approve', 'x'], ['environment', 'destroy', 'x', '--yes'], ['api-key', 'create']]) {
    await assert.rejects(runEnv0(args, { bin: FAKE }), /read-only allowlist/);
  }
});

test('runEnv0Api parses a bare JSON array for an allowed read path', () =>
  withMode('api-array', async () => {
    const res = await runEnv0Api('/environments?organizationId=org&limit=100&offset=0', { bin: FAKE });
    assert.ok(Array.isArray(res));
    assert.equal(res[0].id, 'raw-1');
  }));

test('runEnv0Api refuses any path outside the read-only endpoint allowlist', async () => {
  for (const path of ['/deployments?organizationId=org', '/organizations', '/environments-import', 'environments?x=1', '/']) {
    await assert.rejects(runEnv0Api(path, { bin: FAKE }), /read-only/);
  }
});

test('mapLimit respects the concurrency limit and keeps order', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16]);
  assert.ok(peak <= 3);
});

// Raw `/environments` records carry `latestDeploymentLogId`, not the CLI's
//   `latestDeployment: { id, status }`. listEnvironments maps them to the canonical
//   shape so the rest of the pipeline is unchanged by the switch of endpoint.
const RAW_ENVS = [
  { id: 'env-1', name: 'a', projectId: 'p', status: 'ACTIVE', isArchived: false, latestDeploymentLogId: 'dep-1', extra: 'ignored' },
  { id: 'env-2', name: 'b', projectId: 'p', status: 'ACTIVE', isArchived: false, latestDeploymentLogId: 'dep-2' },
  { id: 'env-3', name: 'c', projectId: 'p', status: 'ACTIVE', isArchived: true, latestDeploymentLogId: 'dep-3' },
  { id: 'env-4', name: 'd', projectId: 'p', status: 'ACTIVE', isArchived: false, latestDeploymentLogId: null },
];

function fakeRunApi(records, { calls = [] } = {}) {
  return async (path) => {
    calls.push(path);
    const query = new URLSearchParams(path.slice(path.indexOf('?') + 1));
    const offset = Number(query.get('offset') ?? 0);
    const limit = Number(query.get('limit') ?? 100);
    return records.slice(offset, offset + limit);
  };
}

test('listEnvironments maps latestDeploymentLogId to latestDeployment.id and projects canonical fields', async () => {
  const envs = await listEnvironments('org', { runApi: fakeRunApi(RAW_ENVS) });
  assert.deepEqual(envs[0], {
    id: 'env-1',
    name: 'a',
    projectId: 'p',
    status: 'ACTIVE',
    isArchived: false,
    latestDeployment: { id: 'dep-1' },
  });
  assert.equal(envs[3].latestDeployment, null, 'a missing deployment id becomes a null latestDeployment');
  assert.ok(!('extra' in envs[0]), 'raw fields the report does not use are dropped');
});

test('listEnvironments requests excludeFields and pages until a short page, concatenating all pages', async () => {
  const calls = [];
  const envs = await listEnvironments('org', { runApi: fakeRunApi(RAW_ENVS, { calls }), pageSize: 3 });
  assert.deepEqual(envs.map((e) => e.id), ['env-1', 'env-2', 'env-3', 'env-4']);
  assert.deepEqual(
    calls,
    [
      '/environments?organizationId=org&limit=3&offset=0&excludeFields=latestDeploymentLog',
      '/environments?organizationId=org&limit=3&offset=3&excludeFields=latestDeploymentLog',
    ],
    'stops after the first page shorter than the page size',
  );
});

test('listEnvironments makes one trailing empty request when the total is an exact multiple of the page size', async () => {
  const calls = [];
  const envs = await listEnvironments('org', { runApi: fakeRunApi(RAW_ENVS, { calls }), pageSize: 2 });
  assert.deepEqual(envs.map((e) => e.id), ['env-1', 'env-2', 'env-3', 'env-4']);
  assert.equal(calls.length, 3, 'full pages at offset 0 and 2, then an empty page at offset 4 to terminate');
});

test('listEnvironments returns an empty array when the org has no environments', async () => {
  const envs = await listEnvironments('org', { runApi: fakeRunApi([]) });
  assert.deepEqual(envs, []);
});

test('listEnvironments treats a non-array page as incomplete data', async () => {
  await assert.rejects(listEnvironments('org', { runApi: async () => ({ not: 'an array' }) }), IncompleteDataError);
});

test('listEnvironments refuses to loop forever and reports incomplete data', async () => {
  const runApi = async () => [{ id: 'x', latestDeploymentLogId: null }, { id: 'y', latestDeploymentLogId: null }];
  await assert.rejects(listEnvironments('org', { runApi, pageSize: 2, maxPages: 3 }), IncompleteDataError);
});

function fakeRun(responses, calls = []) {
  return async (args) => {
    calls.push(args.join(' '));
    const key = args.slice(0, 3).join(' ');
    const r = responses[key] ?? responses[args.slice(0, 2).join(' ')];
    if (r instanceof Error) throw r;
    if (!r) throw new Error(`unexpected call ${key}`);
    return r;
  };
}

test('collectSnapshot only looks up active environments and only fetches templates when needed', async () => {
  const calls = [];
  const run = fakeRun(
    {
      'project list': new Env0Error(3, 'auth', 'forbidden'),
      'deployment get dep-1': { data: { id: 'dep-1', blueprintId: 'tpl-a', blueprintRevision: 'main' } },
      'deployment get dep-2': { data: { id: 'dep-2', blueprintId: 'tpl-b' } },
      'template get tpl-b': new Env0Error(4, 'not_found', 'gone'),
    },
    calls,
  );
  const snap = await collectSnapshot({ organizationId: 'org', run, runApi: fakeRunApi(RAW_ENVS) });
  assert.equal(snap.projects, null);
  assert.deepEqual(Object.keys(snap.deployments).sort(), ['dep-1', 'dep-2']);
  assert.ok(!calls.some((c) => c.includes('dep-3')), 'archived environment not queried');
  assert.ok(!calls.some((c) => c.includes('tpl-a')), 'template not needed when revision is set');
  assert.deepEqual(Object.keys(snap.failures.templates), ['tpl-b']);
  assert.ok(calls.every((c) => /^(project list|deployment get|template get)/.test(c)));
});

test('collectSnapshot drops archived and inactive environments from the snapshot', async () => {
  const raw = [
    { id: 'env-a', name: 'a', projectId: 'p', status: 'ACTIVE', isArchived: false, latestDeploymentLogId: 'dep-a' },
    { id: 'env-b', name: 'b', projectId: 'p', status: 'ACTIVE', isArchived: true, latestDeploymentLogId: 'dep-b' },
    { id: 'env-c', name: 'c', projectId: 'p', status: 'INACTIVE', isArchived: false, latestDeploymentLogId: 'dep-c' },
  ];
  const run = fakeRun({
    'project list': { data: [] },
    'deployment get dep-a': { data: { id: 'dep-a', blueprintRevision: 'main' } },
  });
  const snap = await collectSnapshot({ organizationId: 'org', run, runApi: fakeRunApi(raw) });
  assert.deepEqual(
    snap.environments.map((e) => e.id),
    ['env-a'],
    'archived and inactive environments must not be in the snapshot',
  );
});

test('collectSnapshot records failed deployment lookups instead of aborting', async () => {
  const run = fakeRun({
    'project list': { data: [] },
    'deployment get dep-1': new Env0Error(1, 'unknown', 'decode error'),
    'deployment get dep-2': { data: { id: 'dep-2', blueprintRevision: 'main' } },
  });
  const snap = await collectSnapshot({ organizationId: 'org', run, runApi: fakeRunApi(RAW_ENVS) });
  assert.match(snap.failures.deployments['dep-1'], /decode error/);
  assert.ok(snap.deployments['dep-2']);
});

test('collectSnapshot surfaces an auth failure on the environment list', async () => {
  const runApi = async () => {
    throw new Env0Error(3, 'auth', 'bad key');
  };
  await assert.rejects(collectSnapshot({ organizationId: 'org', run: fakeRun({}), runApi }), (e) => e.isAuth);
});
