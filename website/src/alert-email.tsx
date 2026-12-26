// Email templates for alerts.
// Uses React JSX rendered to static HTML with inline styles for reliable
// rendering across Gmail, Outlook, Apple Mail.
// Untrusted fields are auto-escaped by React's JSX.

import { renderToStaticMarkup } from 'spiceflow/federation'
import type { AlertDetails } from 'db/src/schema.ts'
import { alertTitle, investigateCommand, type Alert } from './alert-core.ts'

const mono = "Consolas, 'Courier New', Monaco, Menlo, monospace"
const sans = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"

function trimStacktrace(s: string, maxLines = 20): string {
  if (!s) return ''
  const lines = s.split('\n')
  if (lines.length <= maxLines) return s
  return lines.slice(0, maxLines).join('\n') + `\n... ${lines.length - maxLines} more lines`
}

function formatTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

// ── Shared components ──────────────────────────────────────────
// Dark mode strategy:
// - Inline code (<code>) has NO background color. Monospace font is enough
//   distinction, and any background becomes a white block in dark-mode
//   clients like Spark that darken the body but leave inline styles alone.
// - Stacktrace <pre> has no inline background either. The dark mode <style>
//   block adds a dark background for clients that support media queries.
// - <style> block adds @media (prefers-color-scheme: dark) overrides
//   with !important for Apple Mail and some Outlook versions.
// - Gmail ignores media queries but does its own color inversion.
// - Spark ignores both media queries and color inversion; no-background
//   inline styles are the only safe option.
// - color-scheme meta tag signals dark mode support to Apple Mail.

const darkModeStyles = `
  @media (prefers-color-scheme: dark) {
    .strada-pre { background-color: #1e1e1e !important; }
    .strada-pre pre { color: #e0e0e0 !important; }
    .strada-hr { border-top-color: #444 !important; }
  }
`

function Hr() {
  return <hr className="strada-hr" style={{ border: 'none', borderTop: '1px solid #e0e0e0', margin: '24px 0' }} />
}

function Code({ children }: { children: string }) {
  return (
    <code className="strada-code" style={{
      fontFamily: mono,
      fontSize: 13,
    }}>
      {children}
    </code>
  )
}

function Pre({ children }: { children: string }) {
  return (
    <div className="strada-pre" style={{ overflowX: 'auto', borderRadius: 8 }}>
      <pre style={{
        fontFamily: mono,
        fontSize: 13,
        lineHeight: 1.5,
        padding: 16,
        margin: 0,
        whiteSpace: 'pre',
      }}>
        {children}
      </pre>
    </div>
  )
}

function Footer({ orgName }: { orgName: string }) {
  return <p style={{ fontSize: 12, opacity: 0.5, marginTop: 32 }}>Strada · {orgName}</p>
}

function EmailShell({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
        <style dangerouslySetInnerHTML={{ __html: darkModeStyles }} />
      </head>
      <body style={{
        fontFamily: sans,
        lineHeight: 1.5,
        maxWidth: 600,
        margin: '0 auto',
        padding: '32px 24px',
        WebkitTextSizeAdjust: '100%',
      }}>
        {children}
      </body>
    </html>
  )
}

// ── Alert email ────────────────────────────────────────────────

function AlertEmail({ alert }: { alert: Alert }) {
  const { details } = alert
  return (
    <EmailShell>
      <h2 style={{ fontWeight: 600, margin: '0 0 8px 0' }}>{alertTitle(alert)}</h2>
      {details.type === 'issue' && <p style={{ margin: '12px 0' }}>{details.exceptionMessage || '(no message)'}</p>}
      {details.type === 'health_check' && (
        <p style={{ margin: '12px 0' }}>
          <Code>{details.method}</Code> <Code>{details.url}</Code>
        </p>
      )}
      {details.type === 'many_issues' && (
        <p style={{ margin: '12px 0' }}>This project raised many alerts in the last hour, so these issues were not sent one by one.</p>
      )}

      <Hr />

      <ul style={{ margin: '8px 0', paddingLeft: 20, lineHeight: 1.8 }}>
        {alertFields(details).map(([label, value]) => (
          <li key={label}><strong>{label}:</strong> {value}</li>
        ))}
        <li><strong>Project:</strong> {alert.projectSlug}</li>
        {alert.fingerprintHash && <li><strong>Fingerprint:</strong> <Code>{alert.fingerprintHash}</Code></li>}
      </ul>

      {details.type === 'issue' && details.exceptionStacktrace && (
        <>
          <Hr />
          <p style={{ margin: '12px 0' }}><strong>Stacktrace</strong></p>
          <Pre>{trimStacktrace(details.exceptionStacktrace)}</Pre>
        </>
      )}

      <Hr />

      <p style={{ margin: '12px 0' }}>Investigate:</p>
      <p style={{ margin: '8px 0' }}><Code>{investigateCommand(alert)}</Code></p>

      <Footer orgName={alert.orgName} />
    </EmailShell>
  )
}

function alertFields(details: AlertDetails): Array<[label: string, value: string]> {
  if (details.type === 'many_issues') return []
  if (details.type === 'health_check') {
    return [
      ['Status code', details.statusCode ? String(details.statusCode) : 'N/A'],
      ['Latency', `${details.latencyMs}ms`],
      ...(details.errorMessage ? [['Error', details.errorMessage] satisfies [string, string]] : []),
      ...(details.downSince ? [['Down since', formatTime(details.downSince)] satisfies [string, string]] : []),
    ]
  }
  return [
    ['Errors', `${details.count} in the last ${details.windowMinutes} minutes`],
    ['Usual', `${details.usualPerHour} per hour`],
    ...(details.usersImpacted > 0 ? [['Users impacted', String(details.usersImpacted)] satisfies [string, string]] : []),
    ...(details.service ? [['Service', details.service] satisfies [string, string]] : []),
    ['First seen', formatTime(details.firstSeenAt)],
  ]
}

function TestAlertEmail({ orgName }: { orgName: string }) {
  return (
    <EmailShell>
      <h2 style={{ fontWeight: 600, margin: '0 0 8px 0' }}>Test alert</h2>
      <p style={{ margin: '12px 0' }}>This is a test alert from Strada to verify your notification setup works.</p>
      <p style={{ margin: '12px 0' }}>If you received this, your alert configuration is working correctly.</p>
      <Hr />
      <Footer orgName={orgName} />
    </EmailShell>
  )
}

// ── Public API ─────────────────────────────────────────────────

export async function buildAlertEmailHtml(alert: Alert): Promise<string> {
  return '<!DOCTYPE html>' + await renderToStaticMarkup(<AlertEmail alert={alert} />)
}

export async function buildTestAlertEmailHtml(orgName: string): Promise<string> {
  return '<!DOCTYPE html>' + await renderToStaticMarkup(<TestAlertEmail orgName={orgName} />)
}
