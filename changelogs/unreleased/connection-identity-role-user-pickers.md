type: patch

### Changed
- **Role ceiling & Personal mapping pickers** — replaced free-text ClickHouse role and ClickHouse user inputs on the connection's Who can query tab with searchable breakdown lists populated from the connection's existing ClickHouse roles and users, and made reading `system.roles` (Role ceiling) and `system.users` (Personal) mandatory in the connection privilege check when creating or switching connections.
