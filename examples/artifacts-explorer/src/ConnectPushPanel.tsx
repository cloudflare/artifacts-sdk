import { useEffect, useState } from 'react';
import { Button, LayerCard, Tabs } from '@cloudflare/kumo';
import { CheckIcon, CopyIcon } from '@phosphor-icons/react';
import { DemoNotice } from './shared';

/*
 * Matches the Cloudflare dashboard's empty-repository card for Artifacts.
 * Keep the commands in step with it.
 *
 * The commands never contain a token. Each push mints a short-lived write
 * token with `cf` into a shell variable, so it is never on screen, in the
 * clipboard, in shell history, in the remote URL or in `.git/config`.
 */

type Scenario = 'new-project' | 'existing-folder' | 'existing-repository';

interface PushTarget {
  remote: string;
  namespace: string;
  repoName: string;
  defaultBranch: string;
}

const SCENARIOS: ReadonlyArray<{ value: Scenario; label: string }> = [
  { value: 'new-project', label: 'New project' },
  { value: 'existing-folder', label: 'Existing folder' },
  { value: 'existing-repository', label: 'Existing Git repository' },
];

const REMOTE_NAME = 'cloudflare';
const TOKEN_TTL_SECONDS = 3600;
const COPIED_RESET_MS = 2000;

const shellQuote = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`);

/** `cf init` names the Worker after its folder, and Worker names are lowercase letters, digits and dashes. */
function projectDirectory(repoName: string): string {
  const dir = repoName
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 58)
    .replace(/-+$/, '');
  return dir || 'worker';
}

function mintTokenLines({ namespace, repoName }: PushTarget): [string, string] {
  return [
    `ARTIFACTS_TOKEN=$(cf artifacts namespaces tokens create ${shellQuote(namespace)} --repo ${shellQuote(repoName)} --scope write --ttl ${TOKEN_TTL_SECONDS} \\`,
    `  | node -pe 'JSON.parse(require("fs").readFileSync(0)).plaintext' 2>/dev/null)`,
  ];
}

const withToken = (args: string) => `git -c "http.extraHeader=Authorization: Bearer $ARTIFACTS_TOKEN" ${args}`;
const pushCommand = (branch: string) => withToken(`push -u ${REMOTE_NAME} HEAD:${shellQuote(branch)}`);

/**
 * Shell lines; a line that starts with spaces continues the one before it.
 * The push only runs once `git rev-parse` finds a commit, and the remote is
 * added or re-pointed, so Existing folder and Existing Git repository can be
 * pasted again after a failed `cf` call or push.
 */
function pushCommands(scenario: Scenario, target: PushTarget): Array<string> {
  const remote = shellQuote(target.remote);
  const branch = shellQuote(target.defaultBranch);
  const addRemote = `git remote add ${REMOTE_NAME} ${remote} 2>/dev/null || git remote set-url ${REMOTE_NAME} ${remote}`;
  const [mint, read] = mintTokenLines(target);
  // Braces keep `||` inside, so a failed `cf` call never falls through to the push.
  const connectAndPush = [
    'git rev-parse --verify HEAD && \\',
    `  ${mint}`,
    `  ${read} && \\`,
    `  { ${addRemote}; } && \\`,
    `  ${pushCommand(target.defaultBranch)}`,
  ];
  const [, ...afterCheck] = connectAndPush;
  switch (scenario) {
    case 'new-project': {
      const dir = shellQuote(projectDirectory(target.repoName));
      return [
        `cf init ${dir} && \\`,
        `  cd ${dir} && \\`,
        `  git init -b ${branch} && \\`,
        '  git add -A && \\',
        "  git commit -m 'Initial commit' && \\",
        ...afterCheck,
      ];
    }
    case 'existing-folder':
      return [
        `git init -b ${branch} && \\`,
        '  git add -A && \\',
        "  { git commit -m 'Initial commit' || true; } && \\",
        `  ${connectAndPush[0]}`,
        ...afterCheck,
      ];
    case 'existing-repository':
      return connectAndPush;
  }
}

/** One prompt that covers all three paths; the agent mints its own token. Agents read English, so it is not translated. */
function agentPrompt(target: PushTarget): string {
  const { remote, namespace, repoName, defaultBranch } = target;
  const branch = shellQuote(defaultBranch);
  const dir = projectDirectory(repoName);
  return `Connect a project to my Cloudflare Artifacts Git repository "${repoName}" and push it.

Remote URL: ${remote}
Namespace: ${namespace}
Default branch: ${defaultBranch}

Use the Cloudflare CLI (cf) for every Cloudflare step. If "cf --version" fails, install it with "npm install --global cf". If a cf command says I'm not signed in, ask me to run "cf auth login" and wait for me.

You will mint a short-lived write token with cf and keep it in the shell variable ARTIFACTS_TOKEN. Never print it, and never put it in the remote URL, .git/config, a file in the project, a commit, or your output. Use it only as a one-off header on the git commands below, in the same shell command that sets it.

First check, and change nothing yet:
- Which folder to push. If I haven't said and the current folder isn't clearly it, ask me.
- Whether that folder is empty, has files but no Git repository, or is a Git repository.
- Whether "git config user.name" and "git config user.email" are set. If not, ask me for them. Never make up an identity.
- In a Git repository: whether there are uncommitted changes, and whether a "${REMOTE_NAME}" remote already exists.
Tell me what you found and which path you will take. If you're unsure what I want, ask.

Then follow one path:

A. New project (empty folder, or I want a fresh start):
   cf init ${dir}
   cd ${dir}
   git init -b ${branch}
   git add -A
   git commit -m "Initial commit"

B. Existing folder without Git:
   git init -b ${branch}
   Check "git status" so that secrets, .env files, node_modules, and build output aren't committed (add a .gitignore if needed), then:
   git add -A
   git commit -m "Initial commit"

C. Existing Git repository:
   Ask me before committing uncommitted changes. Don't rewrite history. This pushes the current branch.

Then, on every path:
1. Make sure a commit exists: "git rev-parse --verify HEAD".
2. Add the remote without credentials: git remote add ${REMOTE_NAME} ${shellQuote(remote)}
   If a "${REMOTE_NAME}" remote already exists, point it here instead: git remote set-url ${REMOTE_NAME} ${shellQuote(remote)}
3. Mint a write token (it lasts 1 hour) and push, in one shell command so the variable is not lost:
   ${mintTokenLines(target).join('\n   ')} && \\
   ${pushCommand(defaultBranch)}
   If the push is rejected because the repository already has commits, stop and tell me. Never force-push.

Finally, tell me that the code is on "${defaultBranch}" in "${repoName}".`;
}

function useCopied(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {return;}
    const id = setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return () => clearTimeout(id);
  }, [copied]);
  return [copied, (text) => void navigator.clipboard.writeText(text).then(() => setCopied(true))];
}

/** Tabs of shell commands with one Copy button. The `$` prompt is drawn, never copied; long lines wrap under their own text. */
function CodeTabs({ target }: { target: PushTarget }) {
  const [value, setValue] = useState<Scenario>('new-project');
  const [copied, copy] = useCopied();
  const lines = pushCommands(value, target);
  const active = SCENARIOS.find((s) => s.value === value) ?? SCENARIOS[0];
  return (
    <LayerCard className="min-w-0">
      <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2 pt-3 pr-1 pb-3.25 pl-0.75">
        <Tabs
          variant="segmented"
          size="sm"
          // No Tabs prop drops the segmented track's outline or fill.
          className="ring-0 [&>div]:bg-transparent"
          value={value}
          onValueChange={(next) => {
            const match = SCENARIOS.find((s) => s.value === next);
            if (match) {setValue(match.value);}
          }}
          tabs={SCENARIOS.map(({ value: v, label }) => ({ value: v, label }))}
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          shape="square"
          aria-label={copied ? 'Copied' : 'Copy'}
          className={copied ? undefined : 'text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default'}
          icon={copied ? <CheckIcon size={16} weight="bold" /> : <CopyIcon size={16} />}
          onClick={() => copy(lines.join('\n'))}
        />
      </LayerCard.Secondary>
      <LayerCard.Primary className="p-0" role="tabpanel" aria-label={active?.label}>
        <pre className="m-0 max-h-72 min-w-0 overflow-auto p-3 font-mono text-xs leading-6 whitespace-pre-wrap wrap-break-word text-kumo-default">
          {lines.map((line) => {
            const indent = line.length - line.trimStart().length;
            return indent > 0 ? (
              <div key={line} style={{ paddingLeft: `calc(2ch + ${indent}ch)`, textIndent: '-2ch' }}>
                {line.trimStart()}
              </div>
            ) : (
              <div key={line} style={{ paddingLeft: '2ch', textIndent: '-2ch' }}>
                <span aria-hidden="true" className="text-kumo-subtle select-none">
                  ${' '}
                </span>
                {line}
              </div>
            );
          })}
        </pre>
      </LayerCard.Primary>
    </LayerCard>
  );
}

/** "Set up repository": copy a prompt for a coding agent, or run the steps by hand. */
export function ConnectPushPanel(target: PushTarget) {
  const [copied, copy] = useCopied();
  return (
    <div className="grid w-full max-w-2xl min-w-0 content-start gap-4">
      <div className="grid gap-1">
        <h2 className="m-0 text-lg font-semibold text-kumo-default">Set up repository</h2>
        <p className="m-0 text-sm text-kumo-subtle">
          Push your code to “{target.repoName}” with a coding agent or from the command line.
        </p>
      </div>
      <Button
        type="button"
        variant="secondary"
        className="justify-self-start"
        icon={copied ? <CheckIcon size={14} weight="bold" /> : <CopyIcon size={14} />}
        onClick={() => copy(agentPrompt(target))}
      >
        Copy prompt for your agent
      </Button>
      <div className="grid min-w-0 gap-2">
        <h3 className="m-0 text-sm font-semibold text-kumo-default">Or push it yourself</h3>
        {/* The commands mint a token with `cf artifacts namespaces tokens create`; the app itself never does. */}
        <DemoNotice />
        <CodeTabs target={target} />
      </div>
    </div>
  );
}
