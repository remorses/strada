---
'strada': patch
---

Make `strada dev` ingest fast when many processes export at once. The local server now buffers telemetry and inserts it per table every 100 ms, instead of one chDB insert per request. One insert into `otel_traces` takes about 10 ms because of its materialized views, so a program whose worker processes each export at exit used to wait on hundreds of inserts in a row: `stone check --profile` with 168 solver workers went from 2 to 4 s back to about 0.5 s, the same as without profiling. Rows become queryable at most 100 ms after the exporter gets its response.
