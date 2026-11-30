type: patch

### Fixed
- **Explorer opens tables in databases whose names need quoting** — opening a table in a database such as `my-db` (or a table named with a space, `-` or `.`) failed with `Invalid SQL identifier` on the **Data sample**, **Details** and **Schema** tabs, although ClickHouse accepts the name when it is quoted. The server now accepts any existing name (rejecting only empty, over-long or control-character names) and backtick-quotes it or binds it as a query parameter, the Schema tab quotes it, and the browser URL-encodes it in the request path.
