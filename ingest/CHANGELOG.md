# Changelog

## 0.1.0

1. **First release** — the OTLP JSON to ClickHouse rows code of the Strada collector, shared with the local `strada dev` server:

   ```ts
   import { buildTableWrites, readOtlpJson, remapNdjson } from "@strada.sh/ingest"

   const writes = buildTableWrites({
     payload: await readOtlpJson(request),
     projectId,
     includeUsers: true,
   })
   for (const write of writes) {
     // write.table, write.signal, write.ndjson (snake_case rows)
     insert(write.table, remapNdjson(write.ndjson, write.signal)) // ClickHouse column names
   }
   ```

   Includes trace, log and metric transforms, error extraction with fingerprints, and the ClickHouse schema as `@strada.sh/ingest/clickhouse.sql`.
