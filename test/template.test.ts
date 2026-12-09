import { afterAll, describe, expect, test } from 'bun:test';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ApiError } from '../src/api/errors.ts';
import {
  parseTemplateArgs,
  TemplateUsageError,
  buildUpgradeBody,
  checkDocumentContent,
  findDuplicateKeys,
  stripBom,
  describeTemplateError,
  dryRunCommand,
  formatUpgradeReport,
  modelDrivenWriteRefusal,
  isTemplateApiWrite,
  globalAccountFlagError,
  type TemplateUpgradeReport,
} from '../src/commands/template.ts';

function usageError(args: string[]): string {
  try {
    parseTemplateArgs(args);
  } catch (err) {
    expect(err).toBeInstanceOf(TemplateUsageError);
    return (err as Error).message;
  }
  throw new Error(`expected a usage error for: ${args.join(' ')}`);
}

describe('parseTemplateArgs', () => {
  test('get takes the document, the environment and the default template', () => {
    const t = parseTemplateArgs(['get', 'store', '--env', 'dev']);
    expect(t.sub).toBe('get');
    expect(t.document).toBe('store');
    expect(t.environment).toBe('dev');
    expect(t.template).toBe('sales-portal');
    expect(t.version).toBeUndefined();
  });

  test('get reads --version, --save and --template', () => {
    const t = parseTemplateArgs(['get', 'cms-json-template', '--env', 'prod', '--version', '4', '--save', 'out.json', '--template', 'other']);
    expect(t.version).toBe(4);
    expect(t.save).toBe('out.json');
    expect(t.template).toBe('other');
  });

  test('normalizes the case of the subcommand, document and environment', () => {
    const t = parseTemplateArgs(['GET', 'Schema', '--env', 'QA']);
    expect(t.sub).toBe('get');
    expect(t.document).toBe('schema');
    expect(t.environment).toBe('qa');
  });

  test('--env is required, with no default', () => {
    expect(usageError(['get', 'store'])).toContain('--env is required');
    expect(usageError(['upgrade'])).toContain('--env is required');
  });

  test('rejects an unknown environment', () => {
    expect(usageError(['versions', 'store', '--env', 'staging'])).toContain("Unknown environment 'staging'");
  });

  test('rejects a missing or unknown document', () => {
    expect(usageError(['get', '--env', 'dev'])).toContain('Missing <document>');
    expect(usageError(['get', 'settings', '--env', 'dev'])).toContain("Unknown document 'settings'");
  });

  test('rejects an unknown subcommand and an unknown flag', () => {
    expect(usageError(['delete', 'store', '--env', 'dev'])).toContain('Unknown subcommand: template delete');
    expect(usageError(['get', 'store', '--env', 'dev', '--force'])).toContain('Unknown flag: --force');
  });

  test('rejects a flag that does not apply to the subcommand', () => {
    expect(usageError(['get', 'store', '--env', 'dev', '--apply'])).toContain('--apply does not apply to template get');
    expect(usageError(['put', 'store', '--env', 'dev', '--file', 'a.json', '--version', '2'])).toContain('--version does not apply to template put');
  });

  test('a value flag needs a value', () => {
    expect(usageError(['get', 'store', '--env'])).toContain('--env needs a value');
    expect(usageError(['get', 'store', '--env', '--json'])).toContain('--env needs a value');
  });

  test('--version must be a positive whole number', () => {
    expect(usageError(['get', 'store', '--env', 'dev', '--version', '0'])).toContain('positive whole number');
    expect(usageError(['get', 'store', '--env', 'dev', '--version', '1.5'])).toContain('positive whole number');
    expect(usageError(['get', 'store', '--env', 'dev', '--version', 'latest'])).toContain('positive whole number');
  });

  test('put requires --file and rollback requires --version', () => {
    expect(usageError(['put', 'store', '--env', 'dev'])).toContain('--file is required');
    expect(usageError(['rollback', 'schema', '--env', 'dev'])).toContain('--version is required');
    expect(parseTemplateArgs(['rollback', 'schema', '--env', 'dev', '--version', '3']).version).toBe(3);
  });

  test('upgrade takes no document', () => {
    expect(usageError(['upgrade', 'store', '--env', 'dev'])).toContain('Unexpected argument: store');
  });

  test('upgrade is a dry run unless --apply is given', () => {
    expect(parseTemplateArgs(['upgrade', '--env', 'dev']).apply).toBe(false);
    expect(parseTemplateArgs(['upgrade', '--env', 'dev', '--apply']).apply).toBe(true);
  });

  test('upgrade normalizes the hosting type and rejects an unknown one', () => {
    expect(parseTemplateArgs(['upgrade', '--env', 'dev', '--hosting', 'selfhosted']).hostingType).toBe('SelfHosted');
    expect(usageError(['upgrade', '--env', 'dev', '--hosting', 'cloud'])).toContain("Unknown hosting type 'cloud'");
  });

  test('upgrade splits --accounts on commas and refuses an empty list', () => {
    expect(parseTemplateArgs(['upgrade', '--env', 'dev', '--accounts', 'acme, nordtrade,']).accounts).toEqual(['acme', 'nordtrade']);
    expect(usageError(['upgrade', '--env', 'dev', '--accounts', ' , '])).toContain('--accounts needs at least one account name');
  });
});

describe('buildUpgradeBody', () => {
  test('sends dryRun true explicitly when --apply is absent', () => {
    expect(buildUpgradeBody(parseTemplateArgs(['upgrade', '--env', 'dev']))).toEqual({ dryRun: true });
  });

  test('sends dryRun false only with --apply', () => {
    expect(buildUpgradeBody(parseTemplateArgs(['upgrade', '--env', 'dev', '--apply']))).toEqual({ dryRun: false });
  });

  test('omits accounts when --accounts is absent, and sends every given option', () => {
    const body = buildUpgradeBody(parseTemplateArgs(['upgrade', '--env', 'prod', '--hosting', 'sonora', '--accounts', 'acme', '--merge-store']));
    expect(body).toEqual({ dryRun: true, hostingType: 'Sonora', accounts: ['acme'], mergeStore: true });
    expect('accounts' in buildUpgradeBody({ apply: false, mergeStore: false })).toBe(false);
  });
});

describe('checkDocumentContent', () => {
  test('accepts a JSON object', () => {
    expect(checkDocumentContent('store', '{"features":{"quotes":true}}')).toEqual([]);
  });

  test('refuses text that does not parse', () => {
    const problems = checkDocumentContent('store', '{"a":1,}');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('not valid JSON');
  });

  test('refuses JSON that is not an object', () => {
    for (const raw of ['[]', 'null', '"text"', '42']) {
      expect(checkDocumentContent('schema', raw)).toEqual(['The file must hold a JSON object.']);
    }
  });

  test('refuses Cosmos item properties in store and schema', () => {
    const raw = '{"id":"store","PartitionKey":"x","_etag":"e","ttl":1,"name":"ok"}';
    for (const doc of ['store', 'schema'] as const) {
      const problems = checkDocumentContent(doc, raw);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('id, PartitionKey, _etag, ttl');
    }
  });

  test('allows those properties in cms-json-template, and nested anywhere', () => {
    expect(checkDocumentContent('cms-json-template', '{"id":"widget","_ts":1}')).toEqual([]);
    expect(checkDocumentContent('store', '{"menu":{"id":3}}')).toEqual([]);
  });

  test('refuses duplicate keys, which JSON.parse would drop', () => {
    const problems = checkDocumentContent('store', '{"a":1,"b":{"c":1,"c":2},"a":3}');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('b.c, a');
  });

  test('reports every problem at once', () => {
    expect(checkDocumentContent('schema', '{"id":"x","a":1,"a":2}')).toHaveLength(2);
  });
});

describe('findDuplicateKeys', () => {
  test('finds none in a clean document', () => {
    expect(findDuplicateKeys('{"a":[{"b":1},{"b":2}],"c":"}{,\\"","d":null,"e":[true,false,-1.5e3]}')).toEqual([]);
  });

  test('names keys inside arrays by index', () => {
    expect(findDuplicateKeys('{"rows":[{"x":1},{"x":1,"x":2}]}')).toEqual(['rows[1].x']);
  });

  test('compares names after unescaping', () => {
    expect(findDuplicateKeys('{"a":1,"\\u0061":2}')).toEqual(['a']);
  });

  test('quotes a name that is not a plain identifier', () => {
    expect(findDuplicateKeys('{"top":{"a b":1,"a b":2}}')).toEqual(['top["a b"]']);
  });

  test('handles whitespace, empty containers and a root array', () => {
    expect(findDuplicateKeys(' [ {} , [ ] , { "k" : 1 , "k" : 2 } ] ')).toEqual(['[2].k']);
  });
});

describe('stripBom', () => {
  test('drops a leading byte order mark only', () => {
    const bom = String.fromCharCode(0xfeff);
    expect(stripBom(`${bom}{}`)).toBe('{}');
    expect(stripBom('{}')).toBe('{}');
  });
});

describe('describeTemplateError', () => {
  const problem = (title: string, detail?: string) => JSON.stringify({ type: 'about:blank', title, status: 400, detail });

  test('says plainly that a 403 needs SuperAdmin', () => {
    expect(describeTemplateError(new ApiError(403, 'GET', '/x', ''))).toContain('needs the SuperAdmin role');
  });

  test('prints the title and detail of a problem for 400, 404, 409 and 422', () => {
    for (const status of [400, 404, 409, 422]) {
      const message = describeTemplateError(new ApiError(status, 'PUT', '/x', problem('Invalid payload', 'Remove the duplicate keys a.')));
      expect(message).toBe('Invalid payload\nRemove the duplicate keys a.');
    }
    expect(describeTemplateError(new ApiError(404, 'GET', '/x', problem('Document not found')))).toBe('Document not found');
  });

  test('falls back to the generic output for anything else', () => {
    expect(describeTemplateError(new ApiError(400, 'GET', '/x', 'not json'))).toBeNull();
    expect(describeTemplateError(new ApiError(500, 'GET', '/x', problem('Failed')))).toBeNull();
    expect(describeTemplateError(new ApiError(504, 'GET', '/x', ''))).toBeNull();
    expect(describeTemplateError(new Error('boom'))).toBeNull();
  });

  test('an upgrade cut off at the gateway or by the client timeout says the run may have finished', () => {
    const upgrade = { dryRunCommand: 'geins template upgrade --env dev' };
    const cutOff = [
      new ApiError(504, 'POST', '/x', ''),
      new ApiError(500, 'POST', '/x', 'The request timed out.'),
      new DOMException('The operation timed out.', 'TimeoutError'),
    ];
    for (const err of cutOff) {
      const message = describeTemplateError(err, upgrade);
      expect(message).toContain('may still have finished');
      expect(message).toContain('geins template upgrade --env dev');
    }
    expect(describeTemplateError(new ApiError(500, 'POST', '/x', problem('Upgrade failed')), upgrade)).toBeNull();
  });
});

describe('modelDrivenWriteRefusal', () => {
  test('refuses put, rollback and upgrade --apply', () => {
    for (const args of [
      ['put', 'store', '--env', 'dev', '--file', 'a.json'],
      ['rollback', 'schema', '--env', 'dev', '--version', '2'],
      ['upgrade', '--env', 'dev', '--apply'],
    ]) {
      expect(modelDrivenWriteRefusal(parseTemplateArgs(args))).toContain('A person must run it in a terminal');
    }
  });

  test('allows reads and dry runs', () => {
    for (const args of [
      ['get', 'store', '--env', 'prod'],
      ['versions', 'store', '--env', 'prod'],
      ['upgrade', '--env', 'prod', '--merge-store'],
    ]) {
      expect(modelDrivenWriteRefusal(parseTemplateArgs(args))).toBeNull();
    }
  });
});

describe('isTemplateApiWrite', () => {
  test('matches a write to the template routes however the path is spelled', () => {
    for (const path of [
      '/account/provisioning-templates/sales-portal/upgrade?environment=prod',
      'account/provisioning-templates/sales-portal/documents/store',
      '/v2/account/provisioning-templates/sales-portal/upgrade',
      '/ACCOUNT/Provisioning-Templates/sales-portal/upgrade',
      '//account//provisioning-templates/sales-portal/upgrade',
      '/channel/../account/provisioning-templates/sales-portal/upgrade',
      '/account/provisioning-%74emplates/sales-portal/upgrade',
      '/account/provisioning-templates',
    ]) {
      expect(isTemplateApiWrite('POST', path)).toBe(true);
    }
    expect(isTemplateApiWrite('put', '/account/provisioning-templates/sales-portal/documents/store')).toBe(true);
  });

  test('leaves reads and other routes alone', () => {
    expect(isTemplateApiWrite('GET', '/account/provisioning-templates/sales-portal/documents/store?environment=prod')).toBe(false);
    expect(isTemplateApiWrite('POST', '/account/provisioning-template/list')).toBe(false);
    expect(isTemplateApiWrite('POST', '/account/provisioning-templatesx')).toBe(false);
    expect(isTemplateApiWrite('POST', '/workflow/abc/run')).toBe(false);
  });
});

describe('globalAccountFlagError', () => {
  test('words the refusal for each global account flag', () => {
    expect(globalAccountFlagError('--account')).toBe('template takes no --account. Did you mean --accounts?');
    expect(globalAccountFlagError('--account-name')).toContain('use --accounts');
    expect(globalAccountFlagError('--profile')).toContain('not an api-key profile');
    expect(globalAccountFlagError('--apikey')).toContain('template takes no --apikey');
  });
});

describe('dryRunCommand', () => {
  test('repeats the selection without --apply', () => {
    const t = parseTemplateArgs(['upgrade', '--env', 'prod', '--accounts', 'acme,nordtrade', '--merge-store', '--apply']);
    expect(dryRunCommand(t)).toBe('geins template upgrade --env prod --accounts acme,nordtrade --merge-store');
  });
});

describe('formatUpgradeReport', () => {
  // The example from ProvisioningTemplateUpgradeReportExample in the Account API.
  const report: TemplateUpgradeReport = {
    template: 'sales-portal',
    environment: 'prod',
    hostingType: 'Sonora',
    dryRun: true,
    schemaVersion: 5,
    cmsJsonTemplateVersion: 3,
    storeVersion: 2,
    accounts: [
      {
        account: 'acme',
        status: 'succeeded',
        cmsJsonTemplate: 'replaced',
        channels: [
          { channelId: 1, schema: 'replaced', store: 'merged', storeAddedPaths: ['features.quotes.quoteRequests', 'seo'], storeConflictPaths: ['features.newsletterSignup'] },
          { channelId: 2, schema: 'skipped', store: 'skipped' },
        ],
      },
      { account: 'nordtrade', status: 'failed', error: 'Merchant account not found.', channels: [] },
    ],
  };

  test('prints a row per account and channel with the store columns', () => {
    const text = formatUpgradeReport(report).join('\n');
    expect(text).toContain('Dry run, nothing was written');
    expect(text).toContain('schema v5, cms-json-template v3, store v2');
    expect(text).toMatch(/ACCOUNT\s+STATUS\s+CMS JSON\s+CHANNEL\s+SCHEMA\s+STORE\s+ADDED\s+CONFLICTS/);
    expect(text).toMatch(/acme\s+succeeded\s+replaced\s+1\s+replaced\s+merged\s+2\s+1/);
    expect(text).toMatch(/\n\s+2\s+skipped\s+skipped/);
    expect(text).toContain('acme channel 1: + features.quotes.quoteRequests');
    expect(text).toContain("acme channel 1: ! features.newsletterSignup (the channel's value is kept)");
    expect(text).toContain('nordtrade: Merchant account not found.');
    expect(text).toContain('2 accounts, 1 failed.');
    expect(text).toContain('Run again with --apply to write.');
  });

  test('leaves out the store columns without mergeStore, and the hint after a real run', () => {
    const text = formatUpgradeReport({
      ...report,
      dryRun: false,
      storeVersion: null,
      accounts: [{ account: 'acme', status: 'succeeded', cmsJsonTemplate: 'unchanged', channels: [{ channelId: 1, schema: 'unchanged', store: null }] }],
    }).join('\n');
    expect(text).toContain('Applied.');
    expect(text).not.toContain('STORE');
    expect(text).not.toContain('--apply');
  });

  test('says so when no account matches', () => {
    expect(formatUpgradeReport({ ...report, accounts: [] }).join('\n')).toContain('No account matches');
  });
});

describe('geins template (direct CLI)', () => {
  const BIN = resolve(import.meta.dir, '../src/bin.ts');

  // No session and an unreachable gateway, so a regression fails here instead of reaching an environment.
  const home = mkdtempSync(join(tmpdir(), 'geins-template-test-'));
  const isolated = { NO_COLOR: '1', HOME: home, USERPROFILE: home, GEINS_API_URL: 'http://127.0.0.1:9/v2' };
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  async function run(...args: string[]) {
    return runWith({}, ...args);
  }

  async function runWith(env: Record<string, string>, ...args: string[]) {
    const base: Record<string, string | undefined> = { ...process.env };
    for (const name of ['GEINS_ACCOUNT', 'GEINS_ACCOUNT_NAME', 'GEINS_MODEL_DRIVEN']) delete base[name];
    const proc = Bun.spawn(['bun', 'run', BIN, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...base, ...isolated, ...env } });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { stdout, stderr, exitCode: await proc.exited };
  }

  test('template help prints the group help', async () => {
    const { stdout, exitCode } = await run('template', 'help');
    expect(stdout).toContain('geins template');
    expect(stdout).toContain('upgrade --env <env>');
    expect(exitCode).toBe(0);
  });

  test('a usage error exits 1 before any request', async () => {
    const { stderr, exitCode } = await run('template', 'get', 'store');
    expect(stderr).toContain('--env is required');
    expect(exitCode).toBe(1);
  });

  test('a global account flag is refused before any request', async () => {
    const { stderr, exitCode } = await run('template', 'upgrade', '--env', 'prod', '--account', 'acme', '--apply');
    expect(stderr).toContain('template takes no --account. Did you mean --accounts?');
    expect(exitCode).toBe(1);

    const named = await run('template', 'upgrade', '--env', 'prod', '--account-name', 'acme');
    expect(named.stderr).toContain('template takes no --account-name');
    expect(named.exitCode).toBe(1);
  });

  test('a copilot-driven write is refused before any request', async () => {
    const file = join(home, 'store.json');
    writeFileSync(file, '{"a":1}');
    const marker = { GEINS_MODEL_DRIVEN: '1' };
    for (const args of [
      ['template', 'put', 'store', '--env', 'dev', '--file', file],
      ['template', 'rollback', 'schema', '--env', 'dev', '--version', '2'],
      ['template', 'upgrade', '--env', 'dev', '--apply'],
    ]) {
      const { stderr, exitCode } = await runWith(marker, ...args);
      expect(stderr).toContain('A person must run it in a terminal');
      expect(exitCode).toBe(1);
    }
  });

  test('a copilot-driven dry run is not refused', async () => {
    const { stderr, exitCode } = await runWith({ GEINS_MODEL_DRIVEN: '1' }, 'template', 'upgrade', '--env', 'dev');
    expect(stderr).toContain('Not logged in');
    expect(exitCode).toBe(2);
  });

  test('a copilot-driven api write to the template routes is refused before any request', async () => {
    const marker = { GEINS_MODEL_DRIVEN: '1' };
    const write = await runWith(marker, 'api', 'POST', '/account/provisioning-templates/sales-portal/upgrade?environment=prod', '--body', '{"dryRun":false}');
    expect(write.stderr).toContain('The copilot cannot send POST to the template routes');
    expect(write.exitCode).toBe(1);

    const read = await runWith(marker, 'api', 'GET', '/account/provisioning-templates/sales-portal/documents/store?environment=dev');
    expect(read.stderr).toContain('Not logged in');
    expect(read.exitCode).toBe(2);
  });
});
