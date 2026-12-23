type: patch

### Fixed
- **Saving a connection to a large ClickHouse server** – the privilege check no longer reads `system.parts_columns`, which could time out after 10 seconds on a server with many parts and columns and stop the connection from being saved. The same grants are still checked (#452).
