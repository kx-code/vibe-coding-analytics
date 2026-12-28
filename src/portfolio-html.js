function escape(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const number = (n) => n.toLocaleString("en-US");
const rate = (n) => n === null ? "—" : (n * 100).toFixed(1) + "%";
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const labels = {
  validation: "Validation", tests: "Tests", workflow: "Workflow", ci: "CI check reference", safety: "Safety policy or tooling",
  fast: "Fast check", design: "Design", visual: "Visual checks", accessibility: "Accessibility",
  measurement: "Analytics or telemetry", performance: "Performance",
};

function funnelChart(f) {
  return '<section><h3>Ordered funnel · ' + rate(f.completion) + ' end to end</h3><p>' +
    escape(f.source) + ' · ' + f.from + ' – ' + f.to + '</p>' + f.steps.map((step, i) =>
      '<div class="step"><span>' + escape(step.name) + '</span><progress aria-label="' + escape(step.name) +
      '" max="' + (f.steps[0].users || 1) + '" value="' + step.users + '"></progress><b>' +
      number(step.users) + '</b><span>' + (i ? rate(step.rate) : "Start") + '</span></div>').join("") +
    '<p>Rates compare each step with the previous one.</p></section>';
}

function breakdown(u) {
  if (!u?.breakdownSessions) return "";
  const input = u.cacheReads + u.uncachedInput;
  return '<p>Breakdown available for ' + number(u.breakdownSessions) + ' of ' + number(u.sessions) +
    ' sessions · ' + number(u.uncachedInput) + ' uncached input · ' + number(u.cacheReads) +
    ' cache reads (' + rate(input ? u.cacheReads / input : null) + ' of input) · ' + number(u.outputTokens) + ' output</p>';
}

function project(p) {
  const { signals: s = {}, usage: u } = p;
  const flags = [p.unavailable && "Unavailable", p.partial && "Partial", p.funnel && "Funnel",
    u?.sessions && "Sessions", p.runs?.length && "Runs", !p.unavailable && !s.validation && "No validation marker"].filter(Boolean);
  const runs = p.runs?.length ? '<h3>Imported checks · historical results</h3>' + p.runs.map((r) =>
    '<p><strong>' + r.result.toUpperCase() + '</strong> · ' + r.date + ' · ' + escape(r.check) +
    '<br>' + escape(r.evidence) + '</p>').join("") : "";
  const hints = Object.entries(labels).filter(([key]) => s[key])
    .map(([key, title]) => '<dt>' + title + '</dt><dd>' + escape(s[key]) + '</dd>').join("");
  const usage = u?.sessions ? '<h3>Local usage</h3><p>' + number(u.sessions) + ' sessions · ' +
    number(u.totalTokens) + ' reported tokens · ' + number(u.toolCalls) + ' calls · ' + number(u.pollingCalls) +
    ' wait-like calls · ' + number(u.oversizedCalls) + ' outputs over 4 KiB (' + number(u.oversizedKB) +
    ' KiB) · ' + number(u.skippedRollouts) + ' skipped logs</p>' : "";
  return '<details data-group="' + escape(p.group ?? "") + '" data-flags="' + flags.join("|") + '"><summary><span><strong>' + escape(p.name) +
    '</strong><small>' + escape([p.group, p.kind, ...flags.slice(0, 3)].filter(Boolean).join(" · ")) +
    '</small></span><span class="hint">' + (p.unavailable ? "Unavailable" : escape(s.validation ?? "—")) +
    '</span><b class="tokens">' + (u?.sessions ? compact.format(u.totalTokens) : "—") +
    '</b></summary><div class="body">' + (p.goal ? '<h3>' + escape(p.goal) + '</h3>' : "") +
    (p.funnel ? funnelChart(p.funnel) : "") + runs + usage + breakdown(u) + '<div class="cols"><section><h3>Next checks</h3><ol>' +
    p.actions.map((a) => '<li>' + escape(a) + '</li>').join("") + '</ol></section><section><h3>Static evidence</h3>' +
    (p.unavailable ? "<p>Directory unavailable</p>" : '<dl>' + hints + '<dt>Root instruction files</dt><dd>' +
    number(p.instructionBytes) + ' bytes</dd></dl>') + '</section></div></div></details>';
}

const styles = `
:root{color-scheme:light dark;--ink:#192722;--soft:#56655d;--rule:#cbd4ce;--wash:#eef4ef;--accent:#12654b;--paper:#fbfcfa}
@media(prefers-color-scheme:dark){:root{--ink:#eef3ee;--soft:#b2c0b8;--rule:#43554d;--wash:#1e332b;--accent:#86dfba;--paper:#121b18}}
*{box-sizing:border-box}body{max-width:1000px;margin:auto;padding:32px 20px 64px;font:15px/1.55 system-ui,sans-serif;color:var(--ink);background:var(--paper);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
header,.tools,.step,summary,.cols,.head,dl{display:grid;align-items:center;gap:14px}
header{grid-template-columns:1fr auto;padding-bottom:14px;border-bottom:2px solid var(--ink);color:var(--accent);font-weight:650}
h1{font-size:clamp(28px,5vw,42px);line-height:1.16;letter-spacing:-.04em;margin:26px 0 12px}
p,small,.head,.hint,dt{color:var(--soft)}p{margin:6px 0 12px}small{display:block;font-size:13px}
h3{font-size:16px;margin:12px 0 6px}ol{padding-left:1.4em;margin-top:8px}li{margin-bottom:6px}
.tools{grid-template-columns:1fr auto auto;margin:26px 0 14px}
input,select{font:inherit;min-width:0;color:inherit;background:var(--paper);padding:9px;border:1px solid var(--soft);border-radius:6px}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
summary,.head{grid-template-columns:16px minmax(0,1fr) minmax(140px,32%) 88px;padding:13px 8px;list-style:none}
summary::-webkit-details-marker{display:none}summary{cursor:pointer}
summary::before{content:"+";color:var(--accent);font-size:20px}details[open]>summary::before{content:"−"}
details{border-bottom:1px solid var(--rule)}summary:hover,details[open]>summary,.head{background:var(--wash)}
.body{padding:8px 20px 18px 38px}.cols{grid-template-columns:1fr 1fr;align-items:start;gap:32px}
.head,.hint{font-size:13px}.tokens{text-align:right}.tokens,li::marker{color:var(--accent)}
dl{grid-template-columns:2fr 3fr;gap:6px 12px;font-size:14px;margin:8px 0}dd{margin:0}
.step{grid-template-columns:minmax(110px,1fr) 1fr 64px 72px;text-align:right;margin:8px 0}.step span:first-child{text-align:left}
progress{width:100%;min-width:0;height:14px;accent-color:var(--accent)}
@media(max-width:620px){body{padding:18px 12px}.cols{grid-template-columns:1fr;gap:2px}.hint{display:none}.head,summary{grid-template-columns:14px 1fr 68px;gap:7px}
.tools{grid-template-columns:1fr auto;gap:8px}input{grid-column:1/-1}.body{padding:4px 8px}.step{grid-template-columns:minmax(98px,2fr) 1fr 38px 52px;gap:6px;font-size:13px}header{font-size:13px}}
`;

const filters = `
const rows = [...document.querySelectorAll('details')];
const search = document.getElementById('search'), select = document.getElementById('filter');
function update() {
  let count = 0;
  for (const row of rows) {
    const match = select.value.startsWith('group:') ? row.dataset.group === select.value.slice(6)
      : !select.value || row.dataset.flags.split('|').includes(select.value);
    row.hidden = !match ||
      !row.textContent.toLowerCase().includes(search.value.trim().toLowerCase());
    if (!row.hidden) count++;
  }
  document.getElementById('count').textContent = count + ' / ' + rows.length;
}
search.addEventListener('input', update);
select.addEventListener('change', update);
update();
`;

export function renderPortfolio({ projects, summary: s, generatedAt, notes, telemetry }) {
  const groups = [...new Set(projects.map((p) => p.group).filter(Boolean))].sort();
  const available = s.projects - s.unavailable;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Project portfolio · VCA</title><style>${styles}</style></head><body>
<header><span>VCA / Project portfolio</span><time>${generatedAt.slice(0, 10)} UTC</time></header>
<h1>${available} projects inspected</h1>
<p>${s.withValidation} validation entries · ${s.withTests} test markers · ${s.withCI} of ${s.withWorkflow} workflow projects reference checks · ${s.withFunnel} imported funnels</p>
<p>Static hints only. No project commands ran. Missing markers and usage are unknown.
${s.partial} partial scans · ${s.unavailable} unavailable.</p>
${telemetry ? '<p>' + number(s.sessions) + ' matched sessions in ' + telemetry.days + ' days · ' + number(s.totalTokens) +
  ' reported tokens across selected sessions. Counts include cache usage where reported. No billing or time savings inferred.</p>' : ""}
${breakdown(s)}
${notes.map((n) => "<p>" + escape(n) + "</p>").join("")}
<div class="tools"><input id="search" type="search" placeholder="Find project, goal or evidence" aria-label="Search projects">
<select id="filter" aria-label="Show projects"><option value="">All projects</option><option>Sessions</option><option>Funnel</option><option>Runs</option><option>No validation marker</option><option>Partial</option><option>Unavailable</option>
${groups.length ? '<optgroup label="Groups">' + groups.map((g) => '<option value="group:' + escape(g) + '">' + escape(g) + '</option>').join("") + '</optgroup>' : ""}</select>
<output id="count" aria-live="polite"></output></div>
<div class="head"><span></span><span>Project / group</span><span class="hint">Validation marker</span><span class="tokens">Tokens</span></div>
${projects.map(project).join("\n")}
<script>${filters}</script></body></html>`;
}
