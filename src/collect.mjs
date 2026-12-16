// Reads env0 data through the env0 CLI (2.x). Read-only: this module only ever runs
// `project list`, `deployment get`, and `template get`, plus read-only GET requests to
// the `/environments` endpoint through `env0 api` (see listEnvironments).
//
// Commands are spawned with argument arrays, never through a shell. Error output is
// reduced to the CLI's error type and message; environment variables are never logged.
//
// Each env0 read the report needs has its own function (listEnvironments, listProjects,
// getDeployment, getTemplate), returning data in the shape classify.mjs expects. The
// orchestration in collectSnapshot calls those functions and never has to know which CLI
// command or API endpoint produced the data, so swapping an endpoint (as the environment
// list did, away from `environment list --all`, which overflows env0's 6 MB response cap
// in some environments) changes only the matching function.

import { spawn } from 'node:child_process';
import { isActiveEnvironment, normalizeRevision } from './classify.mjs';

/** A non-zero exit from the env0 CLI. `exitCode` follows the CLI's documented codes. */
export class Env0Error extends Error {
  constructor(exitCode, type, message) {
    super(message);
    this.name = 'Env0Error';
    this.exitCode = exitCode;
    this.type = type;
  }

  get isAuth() {
    return this.exitCode === 3 || this.type === 'auth';
  }

  get isTransient() {
    return this.exitCode === 75 || this.type === 'transient';
  }
}

/** The data could not be collected completely (e.g. a truncated list). */
export class IncompleteDataError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IncompleteDataError';
  }
}

const READ_ONLY_COMMANDS = new Set(['project list', 'deployment get', 'template get']);

// `env0 api` is a raw passthrough that could issue writes; this module only ever uses it
//   for read-only GETs to the environment endpoints, so runEnv0Api refuses any other path.
const READ_ONLY_API_PREFIXES = ['/environments?', '/environments/'];

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function oneLine(text, max = 300) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Spawns one env0 invocation and resolves to its stdout, or rejects with an Env0Error that
 * carries the CLI's exit code and error type. No parsing of stdout happens here.
 * @param {string[]} args
 * @param {{bin?: string, timeoutMs?: number}} [options]
 */
function execEnv0(args, { bin = process.env.ENV0_BIN || 'env0', timeoutMs = 120_000 } = {}) {
  const label = args.slice(0, 2).join(' ');
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ENV0_CLIENT: 'env0-daily-email' } });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? `env0 CLI not found (looked for "${bin}" on PATH)` : `could not start env0 CLI: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Env0Error(75, 'transient', `env0 ${label} timed out after ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        const error = parseJson(stderr)?.error;
        const message = error?.message ? oneLine(error.message) : oneLine(stderr) || 'no error message';
        reject(new Env0Error(code, error?.type ?? 'unknown', `env0 ${label} failed (exit ${code}, ${error?.type ?? 'unknown'}): ${message}`));
        return;
      }
      resolve(stdout);
    });
  });
}

/**
 * Runs one allow-listed env0 CLI command and returns the parsed envelope ({apiVersion, data, page?}).
 * @param {string[]} args
 * @param {{bin?: string, timeoutMs?: number}} [options]
 */
export async function runEnv0(args, options = {}) {
  const command = args.slice(0, 2).join(' ');
  if (!READ_ONLY_COMMANDS.has(command)) {
    throw new Error(`Refusing to run env0 command "${command}": not on the read-only allowlist`);
  }
  const stdout = await execEnv0(args, options);
  const envelope = parseJson(stdout);
  if (!envelope || !('data' in envelope)) {
    throw new Error(`env0 ${command} returned output that is not a JSON envelope`);
  }
  return envelope;
}

/**
 * Runs one read-only `env0 api` GET and returns the parsed JSON body (the endpoints this
 * module uses return a bare array, not the CLI's envelope). Refuses any path that is not an
 * allow-listed read endpoint, and never passes a method flag, so it can only ever GET.
 * @param {string} path e.g. `/environments?organizationId=…&limit=100&offset=0`
 * @param {{bin?: string, timeoutMs?: number}} [options]
 */
export async function runEnv0Api(path, options = {}) {
  if (typeof path !== 'string' || !READ_ONLY_API_PREFIXES.some((p) => path.startsWith(p))) {
    throw new Error(`Refusing env0 api path "${path}": not a read-only endpoint on the allowlist`);
  }
  const stdout = await execEnv0(['api', path], options);
  const body = parseJson(stdout);
  if (body === null) {
    throw new Error('env0 api returned output that is not JSON');
  }
  return body;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs a thunk, retrying once if the CLI reports a transient failure. */
async function withTransientRetry(thunk, { retryDelayMs = 2000 } = {}) {
  try {
    return await thunk();
  } catch (e) {
    if (e instanceof Env0Error && e.isTransient) {
      await sleep(retryDelayMs);
      return thunk();
    }
    throw e;
  }
}

const runWithRetry = (args, options) => withTransientRetry(() => runEnv0(args, options), options);
const runApiWithRetry = (path, options) => withTransientRetry(() => runEnv0Api(path, options), options);

/** Maps over items with at most `limit` calls in flight. */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Projects a raw `/environments` record onto the fields the report uses. */
function toEnvironmentRecord(raw) {
  return {
    id: raw.id,
    name: raw.name,
    projectId: raw.projectId,
    status: raw.status,
    isArchived: raw.isArchived,
    // The raw record names the latest deployment `latestDeploymentLogId`; it is the same id
    //   the CLI exposed as `latestDeployment.id` and the one `deployment get` takes. There is
    //   no deployment status on the slim record, so the real status comes from getDeployment.
    latestDeployment: raw.latestDeploymentLogId ? { id: raw.latestDeploymentLogId } : null,
  };
}

/**
 * Lists the organization's environments in the canonical record shape.
 *
 * Fetches `/environments` through `env0 api`, excluding the fat `latestDeploymentLog` field
 * and paging explicitly with limit/offset. This replaces `environment list --all`, whose
 * paginated response overflows env0's 6 MB per-response cap in some environments; a per-page
 * request stays well under it. Pages until a page returns fewer than `pageSize` rows, and
 * refuses to report partial data (a non-array page, or a run that never terminates).
 */
export async function listEnvironments(organizationId, { runApi = runApiWithRetry, pageSize = 100, maxPages = 1000 } = {}) {
  if (!organizationId) throw new Error('ENV0_ORGANIZATION_ID is not set');
  const environments = [];
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    const path = `/environments?organizationId=${encodeURIComponent(organizationId)}&limit=${pageSize}&offset=${offset}&excludeFields=latestDeploymentLog`;
    const batch = await runApi(path);
    if (!Array.isArray(batch)) {
      throw new IncompleteDataError('env0 /environments returned a page that is not an array; refusing to report on partial data');
    }
    for (const raw of batch) environments.push(toEnvironmentRecord(raw));
    if (batch.length < pageSize) return environments;
  }
  throw new IncompleteDataError(`env0 /environments did not finish paging within ${maxPages} pages; refusing to report on partial data`);
}

/** Lists the organization's projects, or null if they could not be read (classify warns and falls back to IDs). */
export async function listProjects(organizationId, { run = runWithRetry } = {}) {
  try {
    const res = await run(['project', 'list', '--organization', organizationId, '-o', 'compact']);
    return Array.isArray(res.data) ? res.data : null;
  } catch {
    return null;
  }
}

/** Gets one deployment record. */
export async function getDeployment(id, { run = runWithRetry } = {}) {
  return (await run(['deployment', 'get', id, '-o', 'compact'])).data;
}

/** Gets one template record. */
export async function getTemplate(id, { run = runWithRetry } = {}) {
  return (await run(['template', 'get', id, '-o', 'compact'])).data;
}

/**
 * Collects everything the report needs into a snapshot (see classify.mjs).
 * Throws Env0Error for CLI failures on the environment list, and IncompleteDataError
 * if the list could not be fetched completely. Per-environment lookups that fail are
 * recorded in `failures` instead of aborting the run.
 */
export async function collectSnapshot({ organizationId, concurrency = 5, run = runWithRetry, runApi = runApiWithRetry } = {}) {
  if (!organizationId) throw new Error('ENV0_ORGANIZATION_ID is not set');

  // Archived and inactive environments are listed but never appear in the report, so drop
  //   them here: the snapshot carries only the active environments the report uses.
  const environments = (await listEnvironments(organizationId, { runApi })).filter(isActiveEnvironment);

  const projects = await listProjects(organizationId, { run });

  const failures = { deployments: {}, templates: {} };

  const deploymentIds = [...new Set(environments.map((e) => e.latestDeployment?.id).filter(Boolean))];
  const deployments = {};
  await mapLimit(deploymentIds, concurrency, async (id) => {
    try {
      deployments[id] = await getDeployment(id, { run });
    } catch (e) {
      failures.deployments[id] = e.message;
    }
  });

  // Templates are only needed where a deployment has no revision of its own.
  const templateIds = [
    ...new Set(
      Object.values(deployments)
        .filter((d) => d && !normalizeRevision(d.blueprintRevision) && d.blueprintId)
        .map((d) => d.blueprintId),
    ),
  ];
  const templates = {};
  await mapLimit(templateIds, concurrency, async (id) => {
    try {
      templates[id] = await getTemplate(id, { run });
    } catch (e) {
      failures.templates[id] = e.message;
    }
  });

  return { environments, projects, deployments, templates, failures };
}
