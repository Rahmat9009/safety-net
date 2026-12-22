import { createPrivateKey } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createGitBranchPublisher, GitHubClient, githubAppToken, RemoteError, SonarClient } from '@safety-net/integrations';
import { gatekeeperPolicy, type PublicationControllerOptions } from '@safety-net/orchestration';
import { CliError, type Settings } from './options.js';

export const DATE_FNS_REPO = 'Rahmat9009/safety-net-date-fns';
export const DATE_FNS_PROJECT = 'Rahmat9009_safety-net-date-fns';
const destination = { repo: DATE_FNS_REPO, allowlist: [DATE_FNS_REPO], upstream: ['date-fns/date-fns'] };
const actions = { appId: 15368, slug: 'github-actions' };

function appId(raw: string | undefined) {
  const id = Number(raw);
  if (!raw || !/^\d+$/u.test(raw) || !Number.isSafeInteger(id) || id < 1) throw new CliError(3, 'DATE_FNS_GITHUB_APP_REQUIRED');
  return id;
}

async function readPrivateKey(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 16_384 || (stat.mode & 0o077) !== 0) throw new Error();
      const key = createPrivateKey(await file.readFile());
      if (key.asymmetricKeyType !== 'rsa') throw new Error();
      return key;
    } finally { await file.close(); }
  } catch { throw new CliError(3, 'DATE_FNS_GITHUB_APP_KEY_REQUIRED'); }
}

export function createDateFnsRemotes(env: NodeJS.ProcessEnv, transport: typeof fetch) {
  const sonar = () => {
    const token = env['SONAR_TOKEN']?.trim();
    if (!token) throw new CliError(3, 'DATE_FNS_SONAR_TOKEN_REQUIRED');
    return new SonarClient({ projectKey: DATE_FNS_PROJECT, token, fetch: transport });
  };
  function configuration(settings: Settings) {
    const source = settings.dateFns;
    if (settings.target !== 'date-fns' || settings.mode !== 'live' || !source?.publication?.enabled) {
      throw new CliError(3, 'LIVE_DATE_FNS_PUBLICATION_DISABLED');
    }
    const workflowId = source.publication.workflowId;
    if (workflowId === undefined) throw new CliError(3, 'DATE_FNS_WORKFLOW_ID_REQUIRED');
    const id = appId(env['SAFETY_NET_GITHUB_APP_ID']);
    const installationId = appId(env['SAFETY_NET_GITHUB_INSTALLATION_ID']);
    const path = env['SAFETY_NET_GITHUB_PRIVATE_KEY_PATH'] ?? join(homedir(), '.config/safety-net/github-app.pem');
    const privateKey = () => readPrivateKey(path);
    const policy = gatekeeperPolicy.parse({ repo: DATE_FNS_REPO, project: DATE_FNS_PROJECT, workflowId,
      workflowPath: '.github/workflows/ci.yml', ownerId: 191385924,
      verificationApp: { appId: id, slug: 'safety-net-controller' },
      sonarCheck: { name: 'SonarCloud Code Analysis', appId: 12526, slug: 'sonarqubecloud' },
      requiredChecks: [{ name: 'verify', ...actions }, { name: 'sonar-scan', ...actions }],
    });
    return { directory: source.repoDir, id, installationId, privateKey, policy };
  }
  return {
    sonar,
    async checkPublication(settings: Settings) { await configuration(settings).privateKey(); },
    publication({ settings, dbPath }: { settings: Settings; dbPath: string; caseId?: string }): PublicationControllerOptions {
      const { directory, id, installationId, privateKey, policy } = configuration(settings);
      const token = githubAppToken({ ...destination, appId: id, installationId, fetch: transport, privateKey: async () => {
        try { return await privateKey(); }
        catch { throw new RemoteError('AUTHENTICATION'); }
      } });
      const github = new GitHubClient({ ...destination, token, fetch: transport, push: async (repo, update) => {
        const push = createGitBranchPublisher({ ...destination, directory, token: await token() });
        await push(repo, update);
      } });
      // Gatekeeper binds the approved Actions attempt to its scanner artifact and calls pollSonar on this client.
      return { dbPath, directory, github, sonar: sonar(), policy };
    },
  };
}
