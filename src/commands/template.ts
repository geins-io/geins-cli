import { request } from '../api/client.ts';
import { ApiError } from '../api/errors.ts';

// ── Provisioning template documents via the v2 Account API ─────────────────────
// SuperAdmin-only and not scoped to one account, so no x-account-key is sent.
// `environment` picks the account environment's template store, not the API's own environment.

export const TEMPLATE_DOCUMENTS = ['store', 'schema', 'cms-json-template'] as const;
export type TemplateDocumentName = (typeof TEMPLATE_DOCUMENTS)[number];

export const TEMPLATE_ENVIRONMENTS = ['dev', 'qa', 'demo', 'prod'] as const;
export type TemplateEnvironment = (typeof TEMPLATE_ENVIRONMENTS)[number];

export const HOSTING_TYPES = ['SelfHosted', 'Sonora', 'ServerLess'] as const;

export const DEFAULT_TEMPLATE = 'sales-portal';

// Must match TemplateDocumentContent.ItemProperties in the Account API.
export const COSMOS_ITEM_PROPERTIES = ['id', 'PartitionKey', '_rid', '_self', '_etag', '_attachments', '_ts', 'ttl'] as const;

// Above the gateway's ~230 s cut, so the gateway's answer arrives before ours gives up.
export const UPGRADE_TIMEOUT_MS = 300_000;

export interface TemplateDocumentVersion {
  template: string;
  document: string;
  environment: string;
  version: number;
  uploadedBy: string;
  uploadedAt: string;
  rolledBackFrom?: number | null;
}

export interface TemplateDocument extends TemplateDocumentVersion {
  content: unknown;
}

export interface ChannelTemplateUpgrade {
  channelId: number;
  schema: 'unchanged' | 'replaced' | 'created' | 'skipped';
  store?: 'unchanged' | 'merged' | 'missing' | 'skipped' | 'failed' | null;
  storeAddedPaths?: string[] | null;
  storeConflictPaths?: string[] | null;
}

export interface AccountTemplateUpgrade {
  account: string;
  status: 'succeeded' | 'failed';
  error?: string | null;
  cmsJsonTemplate?: 'unchanged' | 'replaced' | null;
  channels: ChannelTemplateUpgrade[];
}

export interface TemplateUpgradeReport {
  template: string;
  environment: string;
  hostingType: string;
  dryRun: boolean;
  schemaVersion: number;
  cmsJsonTemplateVersion: number;
  storeVersion?: number | null;
  accounts: AccountTemplateUpgrade[];
}

export interface TemplateUpgradeBody {
  dryRun: boolean;
  hostingType?: string;
  accounts?: string[];
  mergeStore?: boolean;
}

// ── Argument parsing ───────────────────────────────────────────────────────────

export class TemplateUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateUsageError';
  }
}

export type TemplateSubcommand = 'get' | 'versions' | 'put' | 'rollback' | 'upgrade';

export interface TemplateArgs {
  sub: TemplateSubcommand;
  template: string;
  environment: TemplateEnvironment;
  document?: TemplateDocumentName;
  version?: number;
  file?: string;
  save?: string;
  hostingType?: string;
  accounts?: string[];
  mergeStore: boolean;
  apply: boolean;
  json: boolean;
}

const VALUE_FLAGS = ['--env', '--template', '--version', '--file', '--save', '--hosting', '--accounts'] as const;
const BOOLEAN_FLAGS = ['--merge-store', '--apply', '--json'] as const;

const FLAGS_BY_SUB: Record<TemplateSubcommand, readonly string[]> = {
  get: ['--env', '--template', '--version', '--save', '--json'],
  versions: ['--env', '--template', '--json'],
  put: ['--env', '--template', '--file', '--json'],
  rollback: ['--env', '--template', '--version', '--json'],
  upgrade: ['--env', '--template', '--hosting', '--accounts', '--merge-store', '--apply', '--json'],
};

export const TEMPLATE_USAGE: Record<TemplateSubcommand, string> = {
  get: 'geins template get <document> --env <env> [--version <n>] [--save <file>] [--json]',
  versions: 'geins template versions <document> --env <env> [--json]',
  put: 'geins template put <document> --env <env> --file <file> [--json]',
  rollback: 'geins template rollback <document> --env <env> --version <n> [--json]',
  upgrade: 'geins template upgrade --env <env> [--hosting <type>] [--accounts a,b] [--merge-store] [--apply] [--json]',
};

function isSubcommand(value: string): value is TemplateSubcommand {
  return value in FLAGS_BY_SUB;
}

/** Throws TemplateUsageError on bad input. */
export function parseTemplateArgs(args: string[]): TemplateArgs {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if ((BOOLEAN_FLAGS as readonly string[]).includes(arg)) {
      booleans.add(arg);
      continue;
    }
    if ((VALUE_FLAGS as readonly string[]).includes(arg)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) throw new TemplateUsageError(`${arg} needs a value.`);
      values.set(arg, value);
      i++;
      continue;
    }
    throw new TemplateUsageError(`Unknown flag: ${arg}`);
  }

  const subName = positional.shift()?.toLowerCase();
  if (!subName || !isSubcommand(subName)) {
    throw new TemplateUsageError(subName ? `Unknown subcommand: template ${subName}` : 'Missing subcommand.');
  }
  const sub = subName;
  const usage = `Usage: ${TEMPLATE_USAGE[sub]}`;

  for (const flag of [...values.keys(), ...booleans]) {
    if (!FLAGS_BY_SUB[sub].includes(flag)) throw new TemplateUsageError(`${flag} does not apply to template ${sub}.\n${usage}`);
  }

  let document: TemplateDocumentName | undefined;
  if (sub === 'upgrade') {
    if (positional.length > 0) throw new TemplateUsageError(`Unexpected argument: ${positional[0]}\n${usage}`);
  } else {
    const name = positional.shift()?.toLowerCase();
    if (!name) throw new TemplateUsageError(`Missing <document>: ${TEMPLATE_DOCUMENTS.join(', ')}.\n${usage}`);
    if (!(TEMPLATE_DOCUMENTS as readonly string[]).includes(name)) {
      throw new TemplateUsageError(`Unknown document '${name}'. Allowed: ${TEMPLATE_DOCUMENTS.join(', ')}.`);
    }
    if (positional.length > 0) throw new TemplateUsageError(`Unexpected argument: ${positional[0]}\n${usage}`);
    document = name as TemplateDocumentName;
  }

  const envValue = values.get('--env')?.trim().toLowerCase();
  if (!envValue) throw new TemplateUsageError(`--env is required: ${TEMPLATE_ENVIRONMENTS.join(', ')}.\n${usage}`);
  if (!(TEMPLATE_ENVIRONMENTS as readonly string[]).includes(envValue)) {
    throw new TemplateUsageError(`Unknown environment '${envValue}'. Allowed: ${TEMPLATE_ENVIRONMENTS.join(', ')}.`);
  }

  const versionValue = values.get('--version');
  let version: number | undefined;
  if (versionValue !== undefined) {
    if (!/^\d+$/.test(versionValue) || Number(versionValue) < 1) {
      throw new TemplateUsageError(`--version must be a positive whole number, not '${versionValue}'.`);
    }
    version = Number(versionValue);
  }
  if (sub === 'rollback' && version === undefined) throw new TemplateUsageError(`--version is required.\n${usage}`);

  const file = values.get('--file');
  if (sub === 'put' && !file) throw new TemplateUsageError(`--file is required.\n${usage}`);

  let hostingType: string | undefined;
  const hostingValue = values.get('--hosting');
  if (hostingValue !== undefined) {
    hostingType = HOSTING_TYPES.find((h) => h.toLowerCase() === hostingValue.trim().toLowerCase());
    if (!hostingType) throw new TemplateUsageError(`Unknown hosting type '${hostingValue}'. Allowed: ${HOSTING_TYPES.join(', ')}.`);
  }

  let accounts: string[] | undefined;
  const accountsValue = values.get('--accounts');
  if (accountsValue !== undefined) {
    accounts = accountsValue.split(',').map((a) => a.trim()).filter(Boolean);
    if (accounts.length === 0) throw new TemplateUsageError('--accounts needs at least one account name. Leave it out to upgrade every selected account.');
  }

  return {
    sub,
    template: values.get('--template')?.trim() || DEFAULT_TEMPLATE,
    environment: envValue as TemplateEnvironment,
    document,
    version,
    file,
    save: values.get('--save'),
    hostingType,
    accounts,
    mergeStore: booleans.has('--merge-store'),
    apply: booleans.has('--apply'),
    json: booleans.has('--json'),
  };
}

export function modelDrivenWriteRefusal(args: TemplateArgs): string | null {
  const write = args.sub === 'put' || args.sub === 'rollback' || (args.sub === 'upgrade' && args.apply);
  if (!write) return null;
  const command = args.sub === 'upgrade' ? 'template upgrade --apply' : `template ${args.sub}`;
  return `The copilot cannot run geins ${command}. A person must run it in a terminal. Reads and dry runs are allowed.`;
}

/** True for a `geins api` call that would write through the template routes. Mirrors how request() builds the URL. */
export function isTemplateApiWrite(method: string, path: string): boolean {
  if (method.toUpperCase() === 'GET') return false;
  const relative = path.startsWith('/') ? path : `/${path}`;
  const encoded = new URL(`http://gateway/v2${relative}`).pathname;
  let pathname = encoded;
  try {
    pathname = decodeURIComponent(encoded);
  } catch {
    pathname = encoded;
  }
  return /^\/v2\/(v2\/)?account\/provisioning-templates(\/|$)/i.test(pathname.replace(/\/{2,}/g, '/'));
}

/** For a global account flag given to `template`, whose routes ignore all of them. */
export function globalAccountFlagError(flag: string): string {
  switch (flag) {
    case '--account':
      return 'template takes no --account. Did you mean --accounts?';
    case '--account-name':
      return 'template takes no --account-name: the template routes are not scoped to one account. To narrow an upgrade, use --accounts.';
    default:
      return `template takes no ${flag}: the template routes use your login session, not an api-key profile.`;
  }
}

/** Always sends dryRun, so the request states what it does rather than leaning on the server default. */
export function buildUpgradeBody(opts: { apply: boolean; hostingType?: string; accounts?: string[]; mergeStore: boolean }): TemplateUpgradeBody {
  const body: TemplateUpgradeBody = { dryRun: !opts.apply };
  if (opts.hostingType) body.hostingType = opts.hostingType;
  if (opts.accounts && opts.accounts.length > 0) body.accounts = opts.accounts;
  if (opts.mergeStore) body.mergeStore = true;
  return body;
}

// ── Local content check ────────────────────────────────────────────────────────

const BYTE_ORDER_MARK = 0xfeff;

/** Editors on Windows can save a byte order mark, which JSON.parse refuses. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text;
}

/** Mirrors TemplateDocumentContent.Validate in the Account API, so a bad file fails before a permanent upload. */
export function checkDocumentContent(document: TemplateDocumentName, raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return [`The file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return ['The file must hold a JSON object.'];
  }

  const problems: string[] = [];
  if (document !== 'cms-json-template') {
    const found = COSMOS_ITEM_PROPERTIES.filter((p) => Object.hasOwn(parsed as object, p));
    if (found.length > 0) {
      problems.push(`Remove the Cosmos item properties ${found.join(', ')}. The content is the document body only.`);
    }
  }
  const duplicates = findDuplicateKeys(raw);
  if (duplicates.length > 0) {
    problems.push(`Remove the duplicate keys ${duplicates.join(', ')}. Each key may appear once per object.`);
  }
  return problems;
}

/** JSON.parse silently keeps the last of two equal keys, so this walks the text. Expects text JSON.parse accepts. */
export function findDuplicateKeys(raw: string): string[] {
  const duplicates: string[] = [];
  let i = 0;

  const skipWhitespace = () => {
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
  };
  const readString = (): string => {
    const start = i;
    i++;
    while (raw[i] !== '"') i += raw[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(raw.slice(start, i)) as string;
  };
  const childPath = (path: string, name: string) =>
    /^[\p{L}\p{N}_$@-]+$/u.test(name) ? (path ? `${path}.${name}` : name) : `${path}[${JSON.stringify(name)}]`;

  const readValue = (path: string): void => {
    skipWhitespace();
    const c = raw[i];
    if (c === '{') {
      i++;
      const names = new Set<string>();
      skipWhitespace();
      if (raw[i] === '}') { i++; return; }
      for (;;) {
        skipWhitespace();
        const name = readString();
        const propertyPath = childPath(path, name);
        if (names.has(name)) duplicates.push(propertyPath);
        names.add(name);
        skipWhitespace();
        i++; // ':'
        readValue(propertyPath);
        skipWhitespace();
        if (raw[i++] === '}') return;
      }
    }
    if (c === '[') {
      i++;
      skipWhitespace();
      if (raw[i] === ']') { i++; return; }
      for (let index = 0; ; index++) {
        readValue(`${path}[${index}]`);
        skipWhitespace();
        if (raw[i++] === ']') return;
      }
    }
    if (c === '"') { readString(); return; }
    while (i < raw.length && !/[\s,\]}]/.test(raw[i]!)) i++;
  };

  readValue('');
  return [...new Set(duplicates)];
}

// ── API calls ──────────────────────────────────────────────────────────────────

function documentPath(template: string, document: string): string {
  return `/account/provisioning-templates/${encodeURIComponent(template)}/documents/${encodeURIComponent(document)}`;
}

/** GET a document version with its content: the current one, or `version`. */
export async function getTemplateDocument(template: string, document: string, environment: string, version?: number): Promise<TemplateDocument> {
  const query: Record<string, string> = { environment };
  if (version !== undefined) query['version'] = String(version);
  return request<TemplateDocument>(documentPath(template, document), { query, omitAccountKey: true });
}

/** GET every stored version of a document, newest first, without content. */
export async function listTemplateDocumentVersions(template: string, document: string, environment: string): Promise<TemplateDocumentVersion[]> {
  return request<TemplateDocumentVersion[]>(`${documentPath(template, document)}/versions`, { query: { environment }, omitAccountKey: true });
}

/** PUT the raw file text as the next version, so the API sees exactly the bytes on disk. */
export async function putTemplateDocument(template: string, document: string, environment: string, raw: string): Promise<TemplateDocumentVersion> {
  return request<TemplateDocumentVersion>(documentPath(template, document), {
    method: 'PUT',
    query: { environment },
    body: JSON.parse(raw),
    rawBody: raw,
    omitAccountKey: true,
  });
}

/** POST a rollback: the content of `version` becomes the next version. */
export async function rollbackTemplateDocument(template: string, document: string, environment: string, version: number): Promise<TemplateDocumentVersion> {
  return request<TemplateDocumentVersion>(`${documentPath(template, document)}/rollback`, {
    method: 'POST',
    query: { environment },
    body: { version },
    omitAccountKey: true,
  });
}

/** POST an upgrade of the selected accounts to the template's current versions. */
export async function upgradeTemplate(template: string, environment: string, body: TemplateUpgradeBody): Promise<TemplateUpgradeReport> {
  return request<TemplateUpgradeReport>(`/account/provisioning-templates/${encodeURIComponent(template)}/upgrade`, {
    method: 'POST',
    query: { environment },
    body,
    omitAccountKey: true,
    timeoutMs: UPGRADE_TIMEOUT_MS,
  });
}

// ── Output ─────────────────────────────────────────────────────────────────────

export function formatVersionLine(v: TemplateDocumentVersion): string {
  const rolledBack = v.rolledBackFrom != null ? `  (rollback of v${v.rolledBackFrom})` : '';
  return `v${v.version}  ${v.uploadedAt}  ${v.uploadedBy || '(unknown)'}${rolledBack}`;
}

function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, col) => Math.max(...rows.map((r) => (r[col] ?? '').length)));
  return rows.map((r) => r.map((cell, col) => cell.padEnd(widths[col]!)).join('  ').trimEnd());
}

export function formatUpgradeReport(report: TemplateUpgradeReport): string[] {
  const lines: string[] = [];
  const mode = report.dryRun ? 'Dry run, nothing was written' : 'Applied';
  lines.push(`${report.template} upgrade in ${report.environment} (hosting ${report.hostingType}). ${mode}.`);
  const versions = [`schema v${report.schemaVersion}`, `cms-json-template v${report.cmsJsonTemplateVersion}`];
  if (report.storeVersion != null) versions.push(`store v${report.storeVersion}`);
  lines.push(`Template versions: ${versions.join(', ')}`);
  lines.push('');

  if (report.accounts.length === 0) {
    lines.push('No account matches the template, hosting type and environment.');
    return lines;
  }

  const showStore = report.storeVersion != null;
  const header = ['ACCOUNT', 'STATUS', 'CMS JSON', 'CHANNEL', 'SCHEMA'];
  if (showStore) header.push('STORE', 'ADDED', 'CONFLICTS');
  const rows: string[][] = [header];
  const notes: string[] = [];

  for (const a of report.accounts) {
    if (a.status === 'failed') {
      rows.push([a.account, 'failed', '', '', '']);
      notes.push(`${a.account}: ${a.error ?? 'failed'}`);
      continue;
    }
    if (a.channels.length === 0) {
      rows.push([a.account, a.status, a.cmsJsonTemplate ?? '', '', '']);
      continue;
    }
    a.channels.forEach((c, index) => {
      const row = index === 0 ? [a.account, a.status, a.cmsJsonTemplate ?? ''] : ['', '', ''];
      row.push(String(c.channelId), c.schema);
      if (showStore) {
        row.push(c.store ?? '', c.storeAddedPaths?.length ? String(c.storeAddedPaths.length) : '', c.storeConflictPaths?.length ? String(c.storeConflictPaths.length) : '');
      }
      rows.push(row);
      for (const p of c.storeAddedPaths ?? []) notes.push(`${a.account} channel ${c.channelId}: + ${p}`);
      for (const p of c.storeConflictPaths ?? []) notes.push(`${a.account} channel ${c.channelId}: ! ${p} (the channel's value is kept)`);
    });
  }

  lines.push(...table(rows));
  if (notes.length > 0) {
    lines.push('');
    lines.push(...notes);
  }

  const failed = report.accounts.filter((a) => a.status === 'failed').length;
  lines.push('');
  lines.push(`${report.accounts.length} account${report.accounts.length === 1 ? '' : 's'}, ${failed} failed.`);
  if (report.dryRun) lines.push('Run again with --apply to write.');
  return lines;
}

// ── Errors ─────────────────────────────────────────────────────────────────────

interface ProblemDetails {
  title?: string;
  detail?: string;
}

function problemDetails(body: string): ProblemDetails | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === 'object' && ('title' in parsed || 'detail' in parsed)) return parsed as ProblemDetails;
  } catch {
    return null;
  }
  return null;
}

function isTimeout(err: unknown): boolean {
  if (err instanceof ApiError) return [408, 502, 503, 504].includes(err.status) || (err.status === 500 && !problemDetails(err.body));
  if (!err || typeof err !== 'object') return false;
  const { name, code } = err as { name?: unknown; code?: unknown };
  return name === 'TimeoutError' || name === 'AbortError' || code === 'ECONNRESET' || code === 'ConnectionClosed';
}

/** Null falls back to the generic error output. */
export function describeTemplateError(err: unknown, upgrade?: { dryRunCommand: string }): string | null {
  if (upgrade && isTimeout(err)) {
    return [
      'The upgrade request ended before the report came back. The gateway cuts requests after about 230 seconds.',
      'The run may still have finished on the server. Run the dry run again to see the current state:',
      `  ${upgrade.dryRunCommand}`,
    ].join('\n');
  }
  if (!(err instanceof ApiError)) return null;
  if (err.status === 403) return 'This command needs the SuperAdmin role. Your user does not have it.';
  if ([400, 404, 409, 422].includes(err.status)) {
    const problem = problemDetails(err.body);
    if (!problem) return null;
    return [problem.title, problem.detail].filter(Boolean).join('\n');
  }
  return null;
}

export function dryRunCommand(args: TemplateArgs): string {
  const parts = ['geins template upgrade', `--env ${args.environment}`];
  if (args.template !== DEFAULT_TEMPLATE) parts.push(`--template ${args.template}`);
  if (args.hostingType) parts.push(`--hosting ${args.hostingType}`);
  if (args.accounts) parts.push(`--accounts ${args.accounts.join(',')}`);
  if (args.mergeStore) parts.push('--merge-store');
  return parts.join(' ');
}
