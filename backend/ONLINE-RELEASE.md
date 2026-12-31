# Online API releases

Run from the backend directory in a trusted checkout with the locked dependencies installed and BOING_INFRA_DIR pointing to the private operator checkout. Use Node 24 and Python 3.12.

1. Run npm ci --ignore-scripts and npm test.
2. Run npm run release:online for a dry build and disposable runtime rehearsal. Check the reviewed commit, database backup and rehearsal results.
3. Run npm run release:online -- --publish from the tested revision. Only the operator publisher changes live state. Direct Wrangler deploy and Drizzle push target different environments and must stay out of this procedure.

The online host holds incoming API requests during a short switch, lets previous requests finish and checks both workers before resuming. A failed readiness check reloads the previous bundle. A switch can add latency. Queue capacity and client timeouts still apply.

## Compatible migrations

The operator initializes version 1 of finance_schema_history. Append new entries to online-schema.json in order, starting with version 2. Use a new table or a nullable column. For example, a two-step plan could contain

    [
      {"table":"example","columns":{"id":"INTEGER"}},
      {"table":"example","add":"label","type":"TEXT"}
    ]

Keep earlier entries unchanged, including column order. Test both revisions against the expanded schema and use explicit INSERT columns. The previous code must continue to work with nulls. Roll back application code while keeping the expanded schema and its history. Keep historical migrations separate. Renames, drops, constraints, indexes, data rewrites and engine upgrades need their own reviewed plan. They are outside the online publisher.
