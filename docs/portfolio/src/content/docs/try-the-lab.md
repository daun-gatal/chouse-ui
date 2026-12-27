# Try the lab

The lab is a private copy of CHouse UI that runs in **your own GitHub
Codespace**. It comes with four ClickHouse servers on different versions,
sample data and example content in every area, so you can try everything as admin before you install
anything.

[Open the lab in GitHub Codespaces](https://codespaces.new/daun-gatal/chouse-ui?devcontainer_path=.devcontainer%2Flab%2Fdevcontainer.json&quickstart=1)

## What you need, and what it costs

- **A GitHub account.** The codespace runs in your account. There is no hosted
  demo and no sign-up with us.
- **About 3 minutes** for the first start, while the codespace pulls the
  images and loads the data.
- **Some of your free Codespaces quota.** Personal GitHub accounts include
  free monthly compute and storage. The lab uses the 2-core machine, which
  spends 2 core-hours of that quota per hour it runs. GitHub doesn't charge
  you past your spending limit, which is $0 unless you raised it. See
  [GitHub's Codespaces billing page](https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-codespaces/about-billing-for-github-codespaces)
  for the current allowance.
- **Optionally, your own AI key.** It is needed only for the AI features (see
  below), and billed to you by your provider.

Only you can open your lab. Its forwarded address needs your GitHub sign-in,
and its admin password and secrets are generated for that one codespace.

## What's inside

Each codespace runs the published CHouse UI image, four ClickHouse servers
(26.5, 26.3, 25.8 and 23.8), a light query load on each and a one-off loader. Every
server gets the same sample data and its own connection. The loader fills:

| Area | What you'll find |
|---|---|
| **SQL workspace** | `shop` and `analytics` databases with 2 million orders, a materialized view, a small `finance` database, and four shared saved queries. |
| **Monitoring** | A steady query load, new orders every 30 seconds, one slow query every 2 minutes and one failing query every 10 minutes. |
| **Dashboards** | *Shop sales*, and the *ClickHouse overview*, *Query latency*, *Disk and tables*, *Merges and parts* and *Replication* templates. |
| **Data** | Two data-health promises. One holds; *Shop orders are in EUR* breaks on purpose, so there is an incident to investigate. |
| **Alerts and schedules** | A fleet threshold rule, a channel (*Lab alert sink*) that keeps what it receives inside the lab, and a daily report that has already run once. |
| **Access control** | Teammates `maya` (analyst), `devon` (developer) and `vic` (viewer), and a data access policy that limits analysts to the sample databases. |
| **Context** | Descriptions, owners and a `revenue` metric for the sample tables. |

## What to look at

The default connection, *Lab ClickHouse 26.5*, has two problems running on purpose, and the 26.3 server has a login that can only read. They are there so the screens that explain them have something real to show.

| Situation | Where to look | What you should see |
|---|---|---|
| **Inserts are being delayed.** A tracker writes a few rows at a time, about 100 times a minute, into `shop.page_events`. | [Monitoring › Metrics › Parts pressure](/docs/monitoring-metrics/#parts-pressure), **Data › Pipelines**, the *Merges and parts* dashboard, and the **Needs attention** strip on [Fleet](/docs/fleet/#needs-attention) | The table holds about 100 parts in one partition, past its delay threshold of 40 and below its reject threshold of 400, so it is **Delaying**. Open the row: nearly every insert is under 1,000 rows, and the writer is the ClickHouse user `page_tracker`, client `page-tracker/1.4`. |
| **Three mutations are stuck on one part.** | [Monitoring › Cluster › Mutations](/docs/monitoring-cluster-activity/#mutations-stuck-behind-one-part) | Three unfinished mutations on `shop.returns` with the same failed part and the same error. One is marked **Oldest of 3**, the others **Behind** it. Open the oldest for the evidence, and **Propose kill**. |
| **A login that can only read.** | **Admin › Connections**, add a connection and press **Test connection** | What a read-only ClickHouse login can and can't serve, and that it [can be saved](/docs/connections/#a-login-that-can-only-read). |
| **Alerts that stay in the lab.** | **Admin › Alerting**, then `SELECT * FROM lab.alert_sink` in the SQL workspace | Every notification sent to *Lab alert sink* is a row of that table. Use it as the channel when you set up the [recommended alerts](/docs/dashboards/#recommended-alerts) on the *Merges and parts* dashboard. |

Things to try:

1. **Fix the stuck mutations.** Open the oldest one and press **Propose kill** to see the fix it files. A kill needs two approvers other than the proposer and a remediation credential on the connection, which the lab does not set up. To finish it in the lab, run it in the SQL workspace as `admin`: `KILL MUTATION WHERE database = 'shop' AND table = 'returns' AND mutation_id = '<the oldest id>'`. The other two finish within seconds. The error names the cause: one row has `quantity_text = 'two'`.
2. **Find the tiny batches** in **Monitoring › Query logs**: filter on `lab:tiny-batches`.
3. **Test the read-only login**: host `clickhouse-26-3`, port `8123`, user `lab_readonly`, SSL off. The password is the lab's ClickHouse password: run `grep '^CLICKHOUSE_PASSWORD=' .devcontainer/lab/.env` in the terminal.

`shop.page_events` can't reach its reject threshold, and it cleans up after itself.

The lab runs the published CHouse UI image. What each screen shows depends on that image's version: the states and actions above are in CHouse UI 3.19 and newer. On 3.18 Parts pressure shows the table against its reject threshold only, the Mutations table lists the three rows without tying them together, and the read-only login can be tested but not saved.

## Four ClickHouse versions

The lab registers one connection per server, so you can see how CHouse UI
adapts to the version it talks to. Each server shows a different result. Switch between them with the connection
switcher. The 26.5 connection is the default and holds the example content.

| Connection | ClickHouse | Role ceiling | Personal connection |
|---|---|---|---|
| **Lab ClickHouse 26.5** (default) | 26.5 | Available | Offered, but **fails** the server self-test when you press **Check**: 26.5.7 runs `CREATE` under `EXECUTE AS` without checking grants. |
| **Lab ClickHouse 26.3** | 26.3.63 | Available | Offered, and **passes** the server self-test. |
| **Lab ClickHouse 25.8** | 25.8 LTS | Available | **Blocked up front**: 25.8 has no `EXECUTE AS` statement. |
| **Lab ClickHouse 23.8** | 23.8 LTS | **Blocked up front**: it needs 24.4 or newer. | **Blocked up front**: no `EXECUTE AS`. |

Open **Admin › Connections › ClickHouse login** on each connection to see
which kinds its server can run. Every server takes the account-tagged query ids
3.18 sends; 25.8 and newer also take its quota key, which 23.8 refuses.

The in-app **Getting Started** guide opens on first sign-in and walks through
every area. The codespace also opens a short guide, `WELCOME.md`, with things
to try.

## Sign in

When the lab is ready, the terminal prints the address and a password made
for that lab:

```text
CHouse UI lab is ready.
  Open:     https://<your-codespace>-5521.app.github.dev
  Sign in:  admin / Lab-…-Ch1!
            teammates maya (analyst), devon (developer) and vic (viewer) use the same password
  ClickHouse: four connections, one per version. Use the connection switcher:
            Lab ClickHouse 26.5 (default), 26.3, 25.8 and 23.8
```

The browser tab opens on its own. If a popup blocker stops it, open the
**Ports** panel and click the globe icon next to **CHouse UI (5521)**. The
sign-in is also saved in `.devcontainer/lab/.state/login.txt`.

## Turn on AI

The AI SRE, *Optimize with AI*, Chobi and chat need a model. The lab uses your
own key:

1. Add a Codespaces secret named `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in
   [your Codespaces settings](https://github.com/settings/codespaces), with
   access to `daun-gatal/chouse-ui`. If you already have one with that name,
   the lab finds it.
2. Create the codespace, or rebuild it (<kbd>F1</kbd> › **Codespaces: Rebuild
   Container**).

The lab registers the key as the default model: Claude Haiku for Anthropic,
or GPT-5 mini for OpenAI. Anthropic is used when both are set. You can change
the model under **Admin › AI models**.

## When you're done

A codespace stops after 30 minutes without activity. That is a setting in
your GitHub account, not part of the lab. A stopped codespace still counts
against your storage until it is deleted. Delete it at
[github.com/codespaces](https://github.com/codespaces), or let GitHub remove
it after your retention period (30 days by default). Deleting it removes
everything, including any key you added to the lab.

## Run the lab without Codespaces

The lab is a Docker Compose stack, so it also runs on any machine with
Docker:

```bash
git clone https://github.com/daun-gatal/chouse-ui.git
cd chouse-ui
bash .devcontainer/lab/up.sh
```

Open <http://localhost:5521>. If you open it from another machine, set
`LAB_URL` to the address your browser uses (for example
`LAB_URL=http://my-vm:5521 bash .devcontainer/lab/up.sh`). Remove it with
`docker compose -p chouse-lab down -v`.

The lab is for trying CHouse UI, not for running it. To install it for your
team, start with the [quick start](/docs/quick-start/).
