import Link from 'next/link';
import { ArrowLeftIcon, CheckIcon } from '@/components/icons';
import { Card, Cell, Row, ScrollX, Table } from '@/components/ui';
import { Segmented, SegmentedLink } from '@/components/ui/Segmented';
import { getConfig } from '@/lib/config';
import { INSTALL_AGENTS } from '@/lib/install-agents';

export const metadata = { title: 'Install' };

const DELIVERY_MODES = [
  {
    command: 'aiot install',
    mode: 'Resident (default)',
    runs: 'Two background services (a flusher and a shipper) send data within seconds.',
  },
  {
    command: 'aiot install --mode on-demand',
    mode: 'On-demand',
    runs: 'No service. After agent activity a short-lived drainer starts, delivers, and exits.',
  },
];

const REPO_URL = 'https://github.com/yorch/ai-agents-observability';

export default async function InstallPage({
  searchParams,
}: {
  searchParams: Promise<{ agent?: string }>;
}) {
  const { agent: selectedFlag } = await searchParams;
  const webUrl = getConfig().appBaseUrl?.replace(/\/+$/, '') ?? 'https://observability.example.com';
  const fallback = INSTALL_AGENTS[0];
  const selected = INSTALL_AGENTS.find((a) => a.flag === selectedFlag) ?? fallback;
  if (!selected) {
    return null;
  }

  const targets = [
    {
      launcher: 'aiot-darwin-arm64',
      os: 'macOS (Apple Silicon)',
      runtime: 'aiot-runtime-darwin-arm64',
    },
    { launcher: 'aiot-darwin-x64', os: 'macOS (Intel)', runtime: 'aiot-runtime-darwin-x64' },
    { launcher: 'aiot-linux-arm64', os: 'Linux (ARM64)', runtime: 'aiot-runtime-linux-arm64' },
    { launcher: 'aiot-linux-x64', os: 'Linux (x86-64)', runtime: 'aiot-runtime-linux-x64' },
  ];

  return (
    <div className="mx-auto max-w-2xl px-4 py-12 space-y-10">
      <div>
        <Link
          href="/me"
          className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
        >
          <ArrowLeftIcon /> Back
        </Link>
      </div>

      <div className="space-y-2">
        <h1 className="font-display text-2xl font-semibold tracking-tight text-text">
          Install the telemetry hook
        </h1>
        <p className="text-sm text-text-2">
          The hook is a lightweight CLI that runs on your machine alongside your AI coding agent,
          capturing session events and shipping them to this dashboard. It supports{' '}
          {INSTALL_AGENTS.map((a, i) => (
            <span key={a.flag}>
              {i > 0 && ', '}
              {a.label}
            </span>
          ))}
          .
        </p>
      </div>

      {/* Step 1 — Download */}
      <section className="space-y-4">
        <div className="flex items-center gap-3">
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent border border-accent-line">
            1
          </span>
          <h2 className="text-base font-medium">Download the binary</h2>
        </div>

        <p className="text-sm text-text-2">
          Pick the binary for your platform from the{' '}
          <a
            href={`${REPO_URL}/releases/latest`}
            className="text-accent underline underline-offset-2 hover:no-underline"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub releases page
          </a>
          , or use the installer script:
        </p>

        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-surface-2 px-4 py-3 text-sm font-mono text-text overflow-x-auto">
          {`curl -fsSL ${REPO_URL}/raw/main/scripts/install.sh | bash`}
        </pre>

        <Card flush>
          <Table columns={[{ label: 'Platform' }, { label: 'Launcher' }, { label: 'Runtime' }]}>
            {targets.map((t) => (
              <Row key={t.launcher}>
                <Cell className="text-text-2">{t.os}</Cell>
                <Cell className="text-xs text-text-2">{t.launcher}</Cell>
                <Cell className="text-xs text-text-2">{t.runtime}</Cell>
              </Row>
            ))}
          </Table>
        </Card>

        <p className="text-sm text-text-2">
          Then make both executable and install them to the same directory:
        </p>
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-surface-2 px-4 py-3 text-sm font-mono text-text overflow-x-auto">
          {`chmod +x aiot-<os>-<arch> aiot-runtime-<os>-<arch>
mkdir -p ~/.local/bin
mv aiot-<os>-<arch> ~/.local/bin/aiot
mv aiot-runtime-<os>-<arch> ~/.local/bin/aiot-runtime`}
        </pre>
      </section>

      {/* Step 2 — Configure & authenticate */}
      <section className="space-y-4">
        <div className="flex items-center gap-3">
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent border border-accent-line">
            2
          </span>
          <h2 className="text-base font-medium">Configure and authenticate</h2>
        </div>

        <p className="text-sm text-text-2">
          If the server is not on localhost, point the hook at it, then log in:
        </p>
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-surface-2 px-4 py-3 text-sm font-mono text-text overflow-x-auto">
          {`aiot config set web-url ${webUrl}
aiot config set ingest-url https://ingest.example.com
aiot login`}
        </pre>
        <p className="text-sm text-text-2">
          Replace the ingest address with your server&apos;s. Your administrator knows it.
        </p>
        <p className="text-sm text-text-2">
          If you sign in here with email and password instead of GitHub, run{' '}
          <code className="font-mono text-xs">aiot login --password</code>.
        </p>
        <p className="text-xs text-text-3">
          <code className="font-mono">aiot login</code> prints a URL and a short device code — open
          the URL in your browser and enter the code to authorize. It also sends this machine&apos;s
          hostname, so you can tell your tokens apart under{' '}
          <Link
            href="/me/settings/tokens"
            className="text-accent underline underline-offset-2 hover:no-underline"
          >
            Tokens
          </Link>
          . Your auth token is stored locally in{' '}
          <code className="font-mono">~/.aiot/identity.json</code>.
        </p>
      </section>

      {/* Step 3 — Install hooks for your agent */}
      <section className="space-y-4">
        <div className="flex items-center gap-3">
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent border border-accent-line">
            3
          </span>
          <h2 className="text-base font-medium">Install hooks for your agent</h2>
        </div>

        <p className="text-sm text-text-2">
          Select your agent to see the install command. It auto-detects and auto-wires supported
          agent harnesses it finds on your machine, and names the ones it did not find.
        </p>

        <ScrollX label="Agents">
          <Segmented label="Agent">
            {INSTALL_AGENTS.map((a) => (
              <SegmentedLink
                key={a.flag}
                href={`/install?agent=${a.flag}`}
                selected={a.flag === selected.flag}
              >
                {a.label}
              </SegmentedLink>
            ))}
          </Segmented>
        </ScrollX>

        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-surface-2 px-4 py-3 text-sm font-mono text-text overflow-x-auto">
          {selected.flag === 'claude-code'
            ? 'aiot install'
            : `aiot install --agent ${selected.flag}`}
        </pre>

        <p className="text-sm text-text-2">
          Choose how delivery runs. Both modes redact, enrich and ship the same data.
        </p>
        <Card>
          <Table columns={[{ label: 'Mode' }, { label: 'Command' }, { label: 'What runs' }]}>
            {DELIVERY_MODES.map((m) => (
              <Row key={m.mode}>
                <Cell className="text-text">{m.mode}</Cell>
                <Cell className="whitespace-nowrap text-text-2">
                  <code className="font-mono text-xs">{m.command}</code>
                </Cell>
                <Cell className="text-text-2">{m.runs}</Cell>
              </Row>
            ))}
          </Table>
        </Card>
        <p className="text-xs text-text-3">
          In the default mode, macOS may ask you to approve a Login Item. On-demand mode registers
          no service. Its drainer can stay alive for up to 120 s after the last hook, and data that
          could not be delivered (offline) waits for your next agent session. Append{' '}
          <code className="font-mono">--mode on-demand</code> to the command above for any agent.
          Details:{' '}
          <a
            href={`${REPO_URL}/blob/main/docs/getting-started.md#choose-how-delivery-runs`}
            className="text-accent underline underline-offset-2 hover:no-underline"
            target="_blank"
            rel="noopener noreferrer"
          >
            Choose how delivery runs
          </a>
          .
        </p>

        <p className="text-sm text-text-2">
          Hooks are wired into <code className="font-mono text-xs">{selected.configPath}</code>
          {selected.pathNote && ` (${selected.pathNote})`}. To paste the config yourself, print it
          with{' '}
          <code className="font-mono text-xs">
            aiot install --no-auto --dry-run --agent {selected.flag}
          </code>
          . More detail is in the{' '}
          <a
            href={`${REPO_URL}/blob/main/docs/getting-started.md`}
            className="text-accent underline underline-offset-2 hover:no-underline"
            target="_blank"
            rel="noopener noreferrer"
          >
            Getting Started guide
          </a>
          .
        </p>
      </section>

      {/* Step 4 — Import existing data (only for agents that support it) */}
      {selected.importable && (
        <section className="space-y-4">
          <div className="flex items-center gap-3">
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent border border-accent-line">
              4
            </span>
            <h2 className="text-base font-medium">Import existing sessions (optional)</h2>
          </div>

          <p className="text-sm text-text-2">
            If you have historical sessions from before the hook was installed, backfill them:
          </p>
          <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-surface-2 px-4 py-3 text-sm font-mono text-text overflow-x-auto">
            {`aiot import --agent ${selected.flag} --dry-run
aiot import --agent ${selected.flag} --since 2026-01-01`}
          </pre>
          <p className="text-xs text-text-3">
            Imports are safe to re-run — the server deduplicates by event ID. Import is not
            available for all agents; see the Getting Started guide for details.
          </p>
        </section>
      )}

      {/* Verify */}
      <section className="space-y-4">
        <div className="flex items-center gap-3">
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-surface text-text-3 border border-border">
            <CheckIcon size={12} />
          </span>
          <h2 className="text-base font-medium text-text-2">Verify</h2>
        </div>
        <p className="text-sm text-text-2">
          Run <code className="font-mono text-xs">aiot status</code> to check everything is healthy.
          Then start a session in your agent. After it ends, refresh your{' '}
          <Link href="/me" className="text-accent underline underline-offset-2 hover:no-underline">
            My agents
          </Link>{' '}
          page — you should see the session appear within a few seconds (in on-demand mode, once the
          drainer started by the session&apos;s last hook has run).
        </p>
      </section>

      {/* Pause / uninstall */}
      <Card title="Other commands" contentClassName="space-y-3">
        <div className="space-y-2 text-sm">
          <div>
            <code className="font-mono text-xs text-text-2">aiot pause</code>
            <span className="ml-3 text-text-3">— temporarily stop sending telemetry</span>
          </div>
          <div>
            <code className="font-mono text-xs text-text-2">aiot resume</code>
            <span className="ml-3 text-text-3">— re-enable telemetry</span>
          </div>
          <div>
            <code className="font-mono text-xs text-text-2">aiot uninstall</code>
            <span className="ml-3 text-text-3">— remove hooks and any background services</span>
          </div>
        </div>
        <p className="text-xs text-text-3">
          You can also manage privacy settings from the{' '}
          <Link
            href="/me/settings/privacy"
            className="text-accent underline underline-offset-2 hover:no-underline"
          >
            Privacy
          </Link>{' '}
          page.
        </p>
      </Card>
    </div>
  );
}
