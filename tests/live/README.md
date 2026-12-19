# Live smoke tests

Real upstream requests are intentionally excluded from `npm test` and CI. Use `scripts/probe-live.mjs` manually and keep volume low (one tiny request per check):

```powershell
node scripts/probe-live.mjs marvis/deepseek-v4.1-flash-1214
node scripts/probe-live.mjs marvis/deepseek-v4.1-flash-1214 stream
```

Record results in `CHANGELOG.md` with date, request type, status, and the `usage.jsonl` `served` value.
