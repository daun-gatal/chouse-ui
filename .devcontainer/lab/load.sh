#!/bin/sh
# Light, steady query load for the lab, so Monitoring, Fleet, query history and
# data freshness have something real to show. Runs in one `load-*` service of
# compose.yml per ClickHouse server, whose host is the first argument, and
# talks to it directly with clickhouse-client.
#
# One tick every 5 seconds:
#   - every tick: one cheap dashboard-style query
#   - every 30 s: a small batch of new orders (keeps tables fresh)
#   - every 2 min: one deliberately slow query to investigate (full scan on a
#     column that is not in the sort key, single-threaded)
#   - every 10 min: one query that fails (unknown column), for the error views
#
# Every query carries a log_comment starting with "lab:" so it is easy to find
# in system.query_log and in CHouse UI.
#
# With `delayed-inserts` as the second argument (the default server only), a
# second loop writes tiny batches to shop.page_events; see tiny_batch_writer.
set -u

# The server this loop feeds: a compose service name, set per load service.
CH_HOST="${1:-clickhouse-26-5}"
SCENARIO="${2:-}"

ch() {
  comment="$1"
  shift
  clickhouse-client --host "$CH_HOST" --user admin --password "$CLICKHOUSE_PASSWORD" \
    --log_comment="$comment" --max_execution_time=60 --query "$1" >/dev/null 2>&1
}

QUERIES_COUNT=4

cheap_query() {
  case "$1" in
    0) ch lab:load "SELECT country, count() AS orders, sum(amount) AS revenue FROM shop.orders_raw WHERE created_at >= now() - INTERVAL 1 DAY GROUP BY country ORDER BY revenue DESC" ;;
    1) ch lab:load "SELECT day, sum(orders) AS orders, sum(revenue) AS revenue FROM analytics.orders_daily WHERE day >= today() - 7 GROUP BY day ORDER BY day" ;;
    2) ch lab:load "SELECT toStartOfHour(created_at) AS hour, count() FROM shop.orders_raw WHERE created_at >= now() - INTERVAL 6 HOUR GROUP BY hour ORDER BY hour" ;;
    *) ch lab:load "SELECT c.country, uniqExact(o.customer_id) AS buyers FROM shop.orders_raw AS o INNER JOIN shop.customers AS c ON o.customer_id = c.customer_id WHERE o.created_at >= now() - INTERVAL 2 HOUR GROUP BY c.country" ;;
  esac
}

# Upkeep statements for shop.page_events, run as the lab admin.
housekeeping() {
  clickhouse-client --host "$CH_HOST" --user admin --password "$CLICKHOUSE_PASSWORD" \
    --log_comment="lab:housekeeping" --max_execution_time=60 --query "$1" 2>/dev/null
}

# One statement per line: drop partitions older than 15 minutes, and merge
# every closed partition (older than the last full minute) into one part.
UPKEEP_STATEMENTS="SELECT if(toUInt32OrZero(partition_id) < toUnixTimestamp(now()) - 900,
    concat('ALTER TABLE shop.page_events DROP PARTITION ID ''', partition_id, ''''),
    concat('OPTIMIZE TABLE shop.page_events PARTITION ID ''', partition_id, ''' FINAL'))
  FROM system.parts WHERE database = 'shop' AND table = 'page_events' AND active
  GROUP BY partition_id
  HAVING toUInt32OrZero(partition_id) < toUnixTimestamp(now()) - 900
    OR (count() > 1 AND toUInt32OrZero(partition_id) < toUnixTimestamp(toStartOfMinute(now())) - 60)
  FORMAT TSVRaw"

# The "delayed inserts" scenario (README.md). shop.page_events delays inserts
# above 40 parts in one partition and rejects them above 400, has one
# partition per minute, and never merges in the background. This loop writes
# one to seven rows about 90 times a minute as the ClickHouse user
# page_tracker, over HTTP with its own User-Agent, so the newest full minute
# always holds about 90 to 150 parts: above the delay threshold, far below
# the reject threshold.
#
# The reject threshold can't be reached: a partition takes one minute of
# writes, and with the pause below that is at most 150 inserts. Once a
# minute the loop merges closed partitions and drops old ones, so the table
# stays at a few hundred parts and a few thousand rows. If that upkeep ever
# fails, the writer stops until it works again.
tiny_batch_writer() {
  n=0
  last_minute=""
  while true; do
    minute="$(date +%M)"
    if [ "$minute" != "$last_minute" ]; then
      last_minute="$minute"
      housekeeping "$UPKEEP_STATEMENTS" | while IFS= read -r statement; do
        housekeeping "$statement" >/dev/null
      done
      parts="$(housekeeping "SELECT count() FROM system.parts WHERE database = 'shop' AND table = 'page_events' AND active")"
      # No answer, or parts piling up: the upkeep is not working, so stop writing.
      if [ -z "$parts" ] || [ "$parts" -gt 1500 ]; then
        last_minute=""
        sleep 30
        continue
      fi
    fi
    n=$((n + 1))
    wget -q -O /dev/null -T 10 -U "page-tracker/1.4" \
      --header "X-ClickHouse-User: page_tracker" --header "X-ClickHouse-Key: $CLICKHOUSE_PASSWORD" \
      --post-data "INSERT INTO shop.page_events SELECT now(), rand64(), ['/', '/cart', '/checkout', '/product'][rand() % 4 + 1], ['DE', 'FR', 'NL', 'US', 'ID', 'JP'][rand() % 6 + 1] FROM numbers($((n % 7 + 1)))" \
      "http://$CH_HOST:8123/?log_comment=lab:tiny-batches" 2>/dev/null
    sleep 0.4
  done
}

if [ "$SCENARIO" = "delayed-inserts" ]; then
  tiny_batch_writer &
fi

tick=0
while true; do
  cheap_query $((tick % QUERIES_COUNT))

  if [ $((tick % 6)) -eq 0 ]; then
    ch lab:ingest "INSERT INTO shop.orders_raw SELECT toUInt64(toUnixTimestamp64Milli(now64(3))) * 1000 + number, rand() % 50000, toDecimal64((rand() % 20000) / 100, 2), 'EUR', ['DE', 'FR', 'NL', 'US', 'ID', 'JP'][rand() % 6 + 1], now() FROM numbers(500)"
  fi

  if [ $((tick % 24)) -eq 0 ]; then
    ch lab:slow-query "SELECT customer_id, count() AS orders, sum(amount) AS spent FROM shop.orders_raw WHERE lower(currency) = 'eur' AND toString(customer_id) LIKE '%42%' GROUP BY customer_id ORDER BY spent DESC LIMIT 20 SETTINGS max_threads = 1"
  fi

  if [ $((tick % 120)) -eq 60 ]; then
    ch lab:broken-query "SELECT order_total FROM shop.orders_raw LIMIT 1"
  fi

  tick=$((tick + 1))
  sleep 5
done
