---
'strada-website': minor
---

Agents can subscribe to Strada alerts. The remote MCP server at `https://strada.sh/mcp` has two event types, `issue.alert` and `health_check.changed`, so a client with MCP Events support like OpenCode starts an agent when an error is new, spikes, regresses, or a URL goes down.

Alerts have a reason and are sent once per reason instead of once per cooldown. Muted and ignored issues no longer alert, a regression always alerts, a failed destination is retried for about 1 hour, and one project sends at most 10 issue alerts per hour.

**Webhook payloads changed.** Every alert is now `{ id, type, timestamp, data }`, with type `issue.alert` or `health_check.changed`. Slack messages have the same content as before.

Existing rules keep their threshold if it was above 1. Rules with threshold 1 alert on new issues, spikes, and regressions instead of on every error.
