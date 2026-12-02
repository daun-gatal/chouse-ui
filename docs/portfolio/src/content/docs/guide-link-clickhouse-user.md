# Link an account to a ClickHouse user

Example: Ann has the ClickHouse user `alice`. On the [personal connection](/docs/personal-connections/) *Production*, her statements should run as `alice`. You need to be a super admin in CHouse UI, and you need someone who can run a `GRANT` in ClickHouse.

## 1. Create the link

**Admin › Connections**, **Edit** on *Production*, then the **Who can query** tab:

1. Search for Ann's account and select it.
2. Search and choose `alice` from the ClickHouse users breakdown list on the connection.
3. Press **Add link**.

![Adding a link on the Who can query tab](/docs/img/app/admin-connection-links.jpg "The links of a connection, and the Add link form below them")

CHouse UI looks the user up in ClickHouse and stores its id, so a different user created later under the same name is not taken for this one. The link starts as **Waiting for the grant**.

Users that cannot be linked (`default`, a connection's login, a remediation login, an unsupported name, or a user already linked to another account) are shown disabled with the reason. If the connection's system role cannot read `system.users` yet, the form shows the `GRANT` statement to run.

## 2. Hand over the grant

The panel shows the statement to run:

```sql
GRANT IMPERSONATE ON alice TO chouse_impersonate;  -- ann
```

Send it to your ClickHouse administrator. CHouse UI cannot run it.

![The grant to hand over](/docs/img/app/admin-connection-links-grants.jpg "One GRANT per waiting link, ready to copy")

## 3. Check again

Press **Check again** on the link, or wait for the next check (every five minutes). The link becomes **Active** when ClickHouse lets the connection act as `alice`.

If it becomes **Disabled** instead, `alice` or one of her roles holds a privilege a linked user may not hold: managing users, a grant she can pass on, or acting as another user. The reason is shown on the link.

## 4. What Ann sees

In the connection switcher: **As alice (your ClickHouse user)**. In **Preferences › ClickHouse user** she sees the link and its state, and can press **Check again** herself.

![The ClickHouse user card in Preferences](/docs/img/app/preferences-clickhouse-user.jpg "Ann's Preferences: on Production her statements run as alice")

A table outside `alice`'s grants is refused by ClickHouse, and the message names the grant that is missing.

## When a link is suspended

If someone else resets Ann's password or changes her email, or a sign-in identity is added to or removed from her account, the link is **Suspended** and her statements are refused. Check that the account is still Ann's, then press **Confirm** on the link.

## From the command line

A super admin can do steps 1 to 3 with the [CLI](/docs/cli/#connection-kinds-and-linked-clickhouse-users), with a token that has no scopes:

```bash
chouse connection links add Production --account ann.lee --user alice --yes
chouse connection links grants Production     # hand this to the ClickHouse administrator
chouse connection links check Production ann.lee
```

Ann can check from her side with `chouse connection runs-as Production`.

## When Ann leaves

Remove the link. Then run the `REVOKE` the panel shows under **ClickHouse users without a link**, so the connection can no longer act as `alice`.

## Related

- [Personal connections](/docs/personal-connections/)
- [Connection kinds and the role ceiling](/docs/connection-identity/)
