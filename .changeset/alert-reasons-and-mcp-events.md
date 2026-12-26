---
'strada': minor
---

Error alerts work like Sentry's. A rule alerts once when an issue is new (`first_seen`), when it has far more errors than usual (`spike`), and when it comes back after you resolved it (`regression`). Choose with `--trigger`, and add a fixed limit with `--threshold`, which is now off by default:

```bash
strada alerts create --name 'All errors' --channel email --to ops@example.com
strada alerts create --name 'Frontend' --project frontend --trigger spike --trigger regression
strada alerts update <id> --threshold 0
```

`strada issues list` shows the fingerprint of each issue, ready for `strada issues view`.
