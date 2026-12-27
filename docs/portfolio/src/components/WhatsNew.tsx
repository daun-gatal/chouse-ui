import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { ArrowRight, type LucideIcon, Activity, BellRing, Download, FileText, GitMerge, KeyRound, Siren } from "lucide-react";
import { Section, Container, SectionHeader } from "./Section";
import { RELEASE, WHATS_NEW_PATH } from "../content/release";
import { withBase } from "../docs-site/lib";
import { cn } from "@/lib/utils";

/**
 * The current release, shown on real screens: one tab per headline feature,
 * each with a capture of the running app and the three steps to
 * try it. Keep it to the release's biggest additions — the rest live on the
 * What's new page.
 */

interface Showcase {
  icon: LucideIcon;
  label: string;
  title: string;
  pitch: string;
  steps: string[];
  /** A capture name in public/docs/img/app/, without .jpg. */
  shot: string;
  alt: string;
  docs: { label: string; href: string };
}

const SHOWCASES: Showcase[] = [
  {
    icon: Activity,
    label: "Parts pressure",
    title: "See both thresholds, insert sizes and who writes the table",
    pitch: "Parts pressure now compares new parts against parts merges remove, shows each table's delay and reject thresholds, and flags Delaying, Rejecting or when large parts mean the limit does not apply. Open a row for 24-hour insert sizes, who writes it from Data › Pipelines, and what the limit means in its own numbers.",
    steps: [
      "Open Monitoring › Metrics › Parts pressure",
      "Read each table's state and delay · reject thresholds",
      "Click a row for 24 h insert sizes and its writers",
    ],
    shot: "monitoring-metrics",
    alt: "Monitoring › Metrics: the server-health view with the Parts pressure tab in the tab bar",
    docs: { label: "Parts pressure", href: "/docs/monitoring-metrics/#parts-pressure" },
  },
  {
    icon: GitMerge,
    label: "Stuck mutations",
    title: "Tie failing mutations to one part, and kill with approval",
    pitch: "Mutations failing on the same part are grouped as Oldest of N and Behind <id>, and Failing stays lit only while the failure is current. Open the oldest to inspect the shared part and recent failed attempts, then click Propose kill to file a two-approver remediation.",
    steps: [
      "Open Monitoring › Cluster › Mutations",
      "Open the Oldest of N row to inspect the shared part and attempts",
      "Click Propose kill to submit a two-approver fix",
    ],
    shot: "monitoring-cluster",
    alt: "Monitoring › Cluster: the Mutations tab and blocked-task indicator strip",
    docs: { label: "Stuck mutations", href: "/docs/monitoring-cluster-activity/#mutations-stuck-behind-one-part" },
  },
  {
    icon: Siren,
    label: "Needs attention",
    title: "What to look at first across every connection, with no AI required",
    pitch: "A rule-based strip at the top of Fleet lists open incidents, failed scheduled queries, unreachable nodes, replication trouble and tables hitting parts pressure — filtered by your permissions and data access rules, with links to the page that owns each item. Chobi › Now shows the same list.",
    steps: [
      "Open Fleet (or Chobi › Now from any screen)",
      "Scan the Needs attention strip sorted worst-first",
      "Click Open to switch connection and jump to the owning page",
    ],
    shot: "fleet",
    alt: "Fleet view: connection cards with version status, replica lag and Parts limit ETA",
    docs: { label: "Needs attention on Fleet", href: "/docs/fleet/#needs-attention" },
  },
  {
    icon: BellRing,
    label: "Recommended alerts",
    title: "Turn template thresholds into panel alerts in one dialog",
    pitch: "Dashboards made from the ClickHouse overview, Replication and Merges and parts templates offer alerts for max replica delay, read-only replicas and most parts in one partition. Pick a channel to create them as ordinary panel alerts; new panel alerts also start at the panel's threshold.",
    steps: [
      "Open a dashboard made from ClickHouse overview, Replication or Merges and parts",
      "Click Set up alerts in the strip under the header",
      "Keep the presets you want, choose a channel and create",
    ],
    shot: "dashboards",
    alt: "Dashboards: the ClickHouse overview template showing Max replica delay and query panels",
    docs: { label: "Recommended alerts", href: "/docs/dashboards/#recommended-alerts" },
  },
  {
    icon: KeyRound,
    label: "Read-only logins",
    title: "Connect a ClickHouse user that can only read — even with readonly = 1",
    pitch: "Shared logins now need only reading privileges to save; Query control and Data editing warn instead of blocking, with a copyable Read-only role script and grant-named errors. Profiles with readonly = 1 work too: CHouse UI omits settings and keeps time, row and size caps itself.",
    steps: [
      "Admin › Connections › Add connection, press Test connection",
      "Copy the Read-only role script if needed and run it in ClickHouse",
      "Review any optional warnings and save",
    ],
    shot: "admin-connection-privileges",
    alt: "The ClickHouse privilege report in Admin › Connections showing required checks, optional warnings and copyable GRANT statements",
    docs: { label: "A login that can only read", href: "/docs/connections/#a-login-that-can-only-read" },
  },
  {
    icon: Download,
    label: "Whole-result export",
    title: "Stream up to 1,000,000 rows from a SELECT straight to disk",
    pitch: "The SQL editor's Export Data dialog adds a Whole result mode for SELECT statements: the server runs the query again through the same access check and streams CSV, TSV or JSON Lines (up to 1,000,000 rows, 500 MB or 10 minutes), neutralising spreadsheet formulas in CSV and TSV.",
    steps: [
      "Run a SELECT in the SQL editor and open Export Data",
      "Choose Whole result and pick CSV, TSV or JSON Lines",
      "Click Download (up to 2 concurrent per account, 8 per server)",
    ],
    shot: "explorer",
    alt: "The SQL editor workspace where queries run and results are exported",
    docs: { label: "Exports", href: "/docs/explorer-export/" },
  },
  {
    icon: FileText,
    label: "Audit on stdout",
    title: "Forward structured audit lines straight from container logs",
    pitch: "Set AUDIT_LOG_STDOUT=true (Helm audit.logStdout) to write every audit event as one JSON line marked \"audit\": true at info level while keeping the RBAC database as the record. Secret keys are redacted, SQL string literals become '?', and email and IP stay off unless AUDIT_LOG_STDOUT_PII=true.",
    steps: [
      "Set AUDIT_LOG_STDOUT=true (YAML audit.log_stdout, Helm audit.logStdout)",
      "Filter your log shipper on \"audit\": true",
      "Set AUDIT_LOG_STDOUT_PII=true only if your pipeline needs actorEmail and ip",
    ],
    shot: "admin-audit",
    alt: "Admin › Audit logs showing recorded user actions, status and client metadata",
    docs: { label: "Audit events on stdout", href: "/docs/audit-log/#audit-events-on-stdout" },
  },
];

const EASE = [0.16, 1, 0.3, 1] as const;

export default function WhatsNew() {
  const [active, setActive] = useState(0);
  const item = SHOWCASES[active] ?? SHOWCASES[0];

  return (
    <Section id="whats-new" aria-label={`What's new in ${RELEASE.version}`}>
      <Container>
        <SectionHeader
          eyebrow={`New in ${RELEASE.version}`}
          title="Diagnostics that explain why, and read-only logins that just connect."
          description={`What shipped in ${RELEASE.version} across monitoring, dashboards, exports, connections and audit logging.`}
          action={
            <a
              href={withBase(WHATS_NEW_PATH)}
              className="group inline-flex items-center gap-1.5 text-[13px] font-medium text-paper transition-colors hover:text-accent"
            >
              Everything in {RELEASE.version}
              <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden />
            </a>
          }
        />

        <div
          className="-mx-4 mt-12 flex gap-2 overflow-x-auto px-4 pb-2 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0"
          role="tablist"
          aria-label={`New in ${RELEASE.version}`}
        >
          {SHOWCASES.map((s, idx) => {
            const Icon = s.icon;
            const selected = idx === active;
            return (
              <button
                key={s.shot}
                id={`whats-new-tab-${idx}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="whats-new-panel"
                onClick={() => setActive(idx)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-2 rounded-xs border px-3 py-2 text-[13px] transition-colors",
                  selected
                    ? "border-accent/60 bg-accent/10 text-paper"
                    : "border-ink-500 bg-ink-100 text-paper-muted hover:border-ink-700 hover:text-paper"
                )}
              >
                <Icon className={cn("h-3.5 w-3.5", selected ? "text-accent" : "text-paper-faint")} aria-hidden />
                {s.label}
              </button>
            );
          })}
        </div>

        <div
          id="whats-new-panel"
          role="tabpanel"
          aria-labelledby={`whats-new-tab-${active}`}
          className="mt-6 grid grid-cols-12 gap-x-6 gap-y-8"
        >
          <AnimatePresence mode="wait">
            <motion.div
              key={item.shot}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.3, ease: EASE }}
              className="col-span-12 grid grid-cols-12 gap-x-6 gap-y-8"
            >
              <div className="col-span-12 flex flex-col gap-5 lg:col-span-4">
                <h3 className="text-2xl font-semibold leading-tight text-paper text-balance">{item.title}</h3>
                <p className="text-[15px] leading-relaxed text-paper-muted">{item.pitch}</p>
                <div>
                  <p className="label-mono mb-3">Try it</p>
                  <ol className="flex flex-col gap-2.5">
                    {item.steps.map((step, idx) => (
                      <li key={step} className="flex gap-3 text-[14px] leading-snug text-paper-dim">
                        <span className="mt-px grid h-5 w-5 shrink-0 place-items-center rounded-xs border border-ink-500 font-mono text-[10px] text-paper-faint">
                          {idx + 1}
                        </span>
                        {step}
                      </li>
                    ))}
                  </ol>
                </div>
                <a
                  href={withBase(item.docs.href)}
                  className="group inline-flex w-fit items-center gap-1.5 text-[13px] font-medium text-accent transition-colors hover:text-accent-soft"
                >
                  {item.docs.label}
                  <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden />
                </a>
              </div>
              <figure className="col-span-12 lg:col-span-8">
                <div className="overflow-hidden rounded-xs border border-ink-500 bg-ink-100">
                  <img
                    src={withBase(`/docs/img/app/${item.shot}.jpg`)}
                    alt={item.alt}
                    width={1440}
                    height={900}
                    loading="lazy"
                    decoding="async"
                    className="block h-auto w-full"
                  />
                </div>
              </figure>
            </motion.div>
          </AnimatePresence>
        </div>

        {/* The header's link is hidden below md. */}
        <a
          href={withBase(WHATS_NEW_PATH)}
          className="mt-8 inline-flex items-center gap-1.5 text-[13px] font-medium text-paper md:hidden"
        >
          Everything in {RELEASE.version}
          <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </a>
      </Container>
    </Section>
  );
}
