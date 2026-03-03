import { html, nothing } from "lit";
import type { LogEntry, LogLevel } from "../types.ts";

const LEVELS: LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];
const ALIEN_SIGNATURE_PREFIX = "[AlienID-SIG]";
const ALIEN_OPERATION_KINDS = new Set(["TOOL_PRE", "TOOL_POST", "MSG_SEND", "MSG_SENT"]);

type AlienSignatureEvent = {
  kind: string;
  fields: Record<string, string>;
  time: string | null;
};

export type LogsProps = {
  loading: boolean;
  error: string | null;
  file: string | null;
  entries: LogEntry[];
  filterText: string;
  levelFilters: Record<LogLevel, boolean>;
  autoFollow: boolean;
  truncated: boolean;
  onFilterTextChange: (next: string) => void;
  onLevelToggle: (level: LogLevel, enabled: boolean) => void;
  onToggleAutoFollow: (next: boolean) => void;
  onRefresh: () => void;
  onExport: (lines: string[], label: string) => void;
  onScroll: (event: Event) => void;
};

function formatTime(value?: string | null) {
  if (!value) {
    return "";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleTimeString();
}

function matchesFilter(entry: LogEntry, needle: string) {
  if (!needle) {
    return true;
  }
  const haystack = [entry.message, entry.subsystem, entry.raw]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

function parseAlienSignatureEvent(entry: LogEntry): AlienSignatureEvent | null {
  const message = (entry.message ?? entry.raw ?? "").trim();
  const marker = message.indexOf(ALIEN_SIGNATURE_PREFIX);
  if (marker < 0) {
    return null;
  }

  const tail = message.slice(marker + ALIEN_SIGNATURE_PREFIX.length).trim();
  if (!tail) {
    return null;
  }

  const tokens = tail.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return null;
  }

  let kind = "event";
  let cursor = 0;
  if (!tokens[0].includes("=")) {
    kind = tokens[0];
    cursor = 1;
  }

  const fields: Record<string, string> = {};
  for (; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    const separator = token.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const key = token.slice(0, separator);
    const value = token.slice(separator + 1);
    if (!key || !value) {
      continue;
    }
    fields[key] = value;
  }

  return {
    kind,
    fields,
    time: entry.time ?? null,
  };
}

function latestField(
  events: AlienSignatureEvent[],
  key: string,
  opts?: { kinds?: ReadonlySet<string> },
): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (opts?.kinds && !opts.kinds.has(event.kind)) {
      continue;
    }
    const value = event.fields[key];
    if (value) {
      return value;
    }
  }
  return null;
}

function buildAlienTrustSummary(events: AlienSignatureEvent[]) {
  const agents = new Set<string>();
  for (const event of events) {
    if (event.fields.agent) {
      agents.add(event.fields.agent);
    }
    if (event.kind === "subagent_detected" && event.fields.id) {
      agents.add(event.fields.id);
    }
  }

  const orderedAgents = [...agents];
  const subagents = orderedAgents.filter((agentId) => agentId !== "main");
  const operations = events.filter((event) => ALIEN_OPERATION_KINDS.has(event.kind));

  return {
    owner: latestField(events, "owner", { kinds: new Set(["session_start"]) }),
    profile: latestField(events, "profile", { kinds: new Set(["session_start"]) }),
    issuer: latestField(events, "issuer"),
    provider: latestField(events, "provider"),
    stateDir: latestField(events, "state_dir"),
    agents: orderedAgents,
    subagents,
    operations,
  };
}

function renderAlienOperation(event: AlienSignatureEvent) {
  const target = event.fields.tool
    ? `tool=${event.fields.tool}`
    : event.fields.to
      ? `to=${event.fields.to}`
      : null;
  const status = event.fields.status ? `status=${event.fields.status}` : null;
  return html`
    <div class="alien-sig-op">
      <span class="alien-sig-op__kind">${event.kind}</span>
      <span class="mono">${event.fields.agent ? `agent=${event.fields.agent}` : "agent=unknown"}</span>
      ${event.fields.seq ? html`<span class="mono">seq=${event.fields.seq}</span>` : nothing}
      ${event.fields.sig ? html`<span class="mono">sig=${event.fields.sig}</span>` : nothing}
      ${target ? html`<span class="mono">${target}</span>` : nothing}
      ${status ? html`<span class="mono">${status}</span>` : nothing}
      ${event.time ? html`<span class="alien-sig-op__time mono">${formatTime(event.time)}</span>` : nothing}
    </div>
  `;
}

function renderAlienTrustChain(events: AlienSignatureEvent[]) {
  if (events.length === 0) {
    return nothing;
  }

  const summary = buildAlienTrustSummary(events);
  const recentOperations = summary.operations.slice(-10).toReversed();
  const providerAndIssuer =
    summary.provider && summary.issuer
      ? `${summary.provider} · ${summary.issuer}`
      : (summary.provider ?? summary.issuer);

  return html`
    <section class="alien-sig-chain" style="margin-top: 12px;">
      <div class="row" style="justify-content: space-between; align-items: flex-start; gap: 12px;">
        <div>
          <div class="card-title">AlienID Trust Chain</div>
          <div class="card-sub">Owner -> OpenClaw main agent -> delegated subagents -> signed actions.</div>
        </div>
        <div class="chip-row">
          <span class="chip chip-ok">events ${events.length}</span>
          <span class="chip ${summary.operations.length > 0 ? "chip-ok" : "chip-warn"}">
            signed ops ${summary.operations.length}
          </span>
          <span class="chip ${summary.subagents.length > 0 ? "chip-ok" : ""}">
            subagents ${summary.subagents.length}
          </span>
        </div>
      </div>

      <div class="alien-sig-chain__nodes">
        <div class="alien-sig-node">
          <div class="alien-sig-node__label">Owner (Alien ID)</div>
          <div class="alien-sig-node__value mono">${summary.owner ?? "not seen in current logs"}</div>
          ${summary.profile ? html`<div class="alien-sig-node__hint mono">${summary.profile}</div>` : nothing}
        </div>
        <div class="alien-sig-node">
          <div class="alien-sig-node__label">OpenClaw instance</div>
          <div class="alien-sig-node__value mono">agent=main</div>
          ${summary.stateDir ? html`<div class="alien-sig-node__hint mono">${summary.stateDir}</div>` : nothing}
        </div>
        <div class="alien-sig-node">
          <div class="alien-sig-node__label">Delegated subagents</div>
          <div class="alien-sig-node__value mono">
            ${summary.subagents.length > 0 ? summary.subagents.join(", ") : "none seen"}
          </div>
          ${providerAndIssuer ? html`<div class="alien-sig-node__hint mono">${providerAndIssuer}</div>` : nothing}
        </div>
      </div>

      ${
        recentOperations.length === 0
          ? html`
              <div class="callout info" style="margin-top: 10px">
                No signed actions/messages in the current filtered log window.
              </div>
            `
          : html`
              <div class="alien-sig-chain__ops">
                ${recentOperations.map(renderAlienOperation)}
              </div>
            `
      }
    </section>
  `;
}

export function renderLogs(props: LogsProps) {
  const needle = props.filterText.trim().toLowerCase();
  const levelFiltered = LEVELS.some((level) => !props.levelFilters[level]);
  const filtered = props.entries.filter((entry) => {
    if (entry.level && !props.levelFilters[entry.level]) {
      return false;
    }
    return matchesFilter(entry, needle);
  });
  const filteredRows = filtered.map((entry) => ({
    entry,
    alienEvent: parseAlienSignatureEvent(entry),
  }));
  const alienEvents = filteredRows.flatMap(({ alienEvent }) => (alienEvent ? [alienEvent] : []));
  const exportLabel = needle || levelFiltered ? "filtered" : "visible";

  return html`
    <section class="card">
      <div class="row" style="justify-content: space-between;">
        <div>
          <div class="card-title">Logs</div>
          <div class="card-sub">Gateway file logs (JSONL).</div>
        </div>
        <div class="row" style="gap: 8px;">
          <button class="btn" ?disabled=${props.loading} @click=${props.onRefresh}>
            ${props.loading ? "Loading…" : "Refresh"}
          </button>
          <button
            class="btn"
            ?disabled=${filtered.length === 0}
            @click=${() =>
              props.onExport(
                filtered.map((entry) => entry.raw),
                exportLabel,
              )}
          >
            Export ${exportLabel}
          </button>
        </div>
      </div>

      <div class="filters" style="margin-top: 14px;">
        <label class="field" style="min-width: 220px;">
          <span>Filter</span>
          <input
            .value=${props.filterText}
            @input=${(e: Event) => props.onFilterTextChange((e.target as HTMLInputElement).value)}
            placeholder="Search logs"
          />
        </label>
        <label class="field checkbox">
          <span>Auto-follow</span>
          <input
            type="checkbox"
            .checked=${props.autoFollow}
            @change=${(e: Event) =>
              props.onToggleAutoFollow((e.target as HTMLInputElement).checked)}
          />
        </label>
      </div>

      <div class="chip-row" style="margin-top: 12px;">
        ${LEVELS.map(
          (level) => html`
            <label class="chip log-chip ${level}">
              <input
                type="checkbox"
                .checked=${props.levelFilters[level]}
                @change=${(e: Event) =>
                  props.onLevelToggle(level, (e.target as HTMLInputElement).checked)}
              />
              <span>${level}</span>
            </label>
          `,
        )}
      </div>

      ${
        props.file
          ? html`<div class="muted" style="margin-top: 10px;">File: ${props.file}</div>`
          : nothing
      }
      ${
        props.truncated
          ? html`
              <div class="callout" style="margin-top: 10px">Log output truncated; showing latest chunk.</div>
            `
          : nothing
      }
      ${
        props.error
          ? html`<div class="callout danger" style="margin-top: 10px;">${props.error}</div>`
          : nothing
      }
      ${renderAlienTrustChain(alienEvents)}

      <div class="log-stream" style="margin-top: 12px;" @scroll=${props.onScroll}>
        ${
          filteredRows.length === 0
            ? html`
                <div class="muted" style="padding: 12px">No log entries.</div>
              `
            : filteredRows.map(
                ({ entry, alienEvent }) => html`
                <div class="log-row ${alienEvent ? "log-row--alien" : ""}">
                  <div class="log-time mono">${formatTime(entry.time)}</div>
                  <div class="log-level ${entry.level ?? ""}">${entry.level ?? ""}</div>
                  <div class="log-subsystem mono">${entry.subsystem ?? ""}</div>
                  <div class="log-message mono">${entry.message ?? entry.raw}</div>
                </div>
              `,
              )
        }
      </div>
    </section>
  `;
}
