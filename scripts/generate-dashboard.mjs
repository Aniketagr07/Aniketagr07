import { mkdir, writeFile } from "node:fs/promises";

const username = process.env.GH_USERNAME || "Aniketagr07";
const token = process.env.GH_TOKEN;

const query = `
query($login: String!) {
  user(login: $login) {
    contributionsCollection {
      contributionCalendar {
        totalContributions
        weeks {
          contributionDays { contributionCount date }
        }
      }
    }
    repositories(ownerAffiliations: OWNER, privacy: PUBLIC, first: 100) {
      totalCount
    }
  }
}`;

async function fetchFromGraphQL() {
  if (!token) throw new Error("GH_TOKEN is not set.");
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "github-profile-dashboard"
    },
    body: JSON.stringify({ query, variables: { login: username } })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`GitHub GraphQL API returned ${response.status}: ${errText.slice(0, 500)}`);
  }

  const payload = await response.json();
  if (payload.errors?.length) {
    throw new Error(payload.errors.map(e => e.message).join("; "));
  }

  const user = payload.data?.user;
  if (!user) throw new Error(`GitHub user ${username} was not found.`);

  const calendar = user?.contributionsCollection?.contributionCalendar;
  const weeks = Array.isArray(calendar?.weeks) ? calendar.weeks : [];
  const days = weeks.flatMap(w => (Array.isArray(w?.contributionDays) ? w.contributionDays : []));
  const total = Number(calendar?.totalContributions ?? 0);
  const repoCount = Number(user?.repositories?.totalCount ?? 0);

  return { days, weeks, total, repoCount, source: "graphql" };
}

async function fetchFromPublicContributions() {
  const res = await fetch(`https://github.com/users/${encodeURIComponent(username)}/contributions`, {
    headers: { "User-Agent": "github-profile-dashboard" }
  });
  if (!res.ok) {
    throw new Error(`Public contributions endpoint returned ${res.status}`);
  }
  const html = await res.text();

  const tooltipCounts = new Map();
  for (const m of html.matchAll(/<tool-tip[^>]*\bfor="([^"]+)"[^>]*>([^<]+)<\/tool-tip>/g)) {
    const id = m[1];
    const text = m[2].trim();
    const numMatch = text.match(/^(\d[\d,]*)\s+contributions?\b/i);
    tooltipCounts.set(id, numMatch ? Number(numMatch[1].replace(/,/g, "")) : 0);
  }

  const days = [];
  for (const m of html.matchAll(/<td\b([^>]*)>/g)) {
    const attrs = m[1];
    const dateMatch = attrs.match(/\bdata-date="(\d{4}-\d{2}-\d{2})"/);
    const idMatch = attrs.match(/\bid="([^"]+)"/);
    if (!dateMatch || !idMatch) continue;
    days.push({
      date: dateMatch[1],
      contributionCount: tooltipCounts.get(idMatch[1]) ?? 0
    });
  }

  days.sort((a, b) => a.date.localeCompare(b.date));
  if (days.length === 0) {
    throw new Error("Could not parse contribution days from public GitHub page.");
  }

  const totalMatch = html.match(/(\d[\d,]*)\s+contributions?\s+in\s+the\s+last\s+year/i);
  const total = totalMatch
    ? Number(totalMatch[1].replace(/,/g, ""))
    : days.reduce((sum, d) => sum + d.contributionCount, 0);

  const weeksMap = new Map();
  for (const d of days) {
    const dt = new Date(`${d.date}T00:00:00Z`);
    const sunday = new Date(dt);
    sunday.setUTCDate(dt.getUTCDate() - dt.getUTCDay());
    const key = sunday.toISOString().slice(0, 10);
    if (!weeksMap.has(key)) weeksMap.set(key, []);
    weeksMap.get(key).push(d);
  }
  const weeks = Array.from(weeksMap.values()).map(contributionDays => ({ contributionDays }));

  let repoCount = 0;
  try {
    const headers = { "User-Agent": "github-profile-dashboard" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const uRes = await fetch(`https://api.github.com/users/${encodeURIComponent(username)}`, { headers });
    if (uRes.ok) {
      const uJson = await uRes.json();
      repoCount = Number(uJson?.public_repos ?? 0);
    }
  } catch {
    repoCount = 0;
  }

  return { days, weeks, total, repoCount, source: "public-html" };
}

const getPetEvolution = (total, streak) => ({
  stage: total >= 450 ? "NEXUS" : total >= 250 ? "PULSE" : total >= 100 ? "SPARK" : "SEED",
  tier: total >= 450 ? 4 : total >= 250 ? 3 : total >= 100 ? 2 : 1,
  accent: total >= 450 ? "#A78BFA" : total >= 250 ? "#38BDF8" : total >= 100 ? "#22D3EE" : "#0EA5E9",
  nextAt: total >= 450 ? null : total >= 250 ? 450 : total >= 100 ? 250 : 100,
  remaining: total >= 450 ? 0 : total >= 250 ? 450 - total : total >= 100 ? 250 - total : 100 - total,
  mood: streak >= 7 ? "OVERCHARGED" : streak >= 3 ? "IN FLOW" : total > 0 ? "ACTIVE" : "STANDBY"
});

const safe = s => String(s).replace(/[&<>"']/g, c => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;"
}[c]));

let stats;
try {
  stats = await fetchFromGraphQL();
} catch (err) {
  console.warn(`GraphQL fetch failed (${err.message}); falling back to public GitHub contributions page.`);
  stats = await fetchFromPublicContributions();
}

const { days, weeks, total, repoCount, source } = stats;

// Calculate current consecutive streak from the most recent contribution day.
let streak = 0;
for (let i = days.length - 1; i >= 0; i--) {
  const count = Number(days[i]?.contributionCount ?? 0);
  if (count > 0) streak++;
  else if (i === days.length - 1) continue;
  else break;
}

const activeWeeks = weeks.filter(w =>
  (Array.isArray(w?.contributionDays) ? w.contributionDays : []).some(
    d => Number(d?.contributionCount ?? 0) > 0
  )
).length;

const level = Math.max(1, Math.floor(total / 50) + 1);
const xp = total % 50;
const nextLevel = 50 - xp;
const xpBarWidth = Math.max(0, Math.min(520, Math.round((520 * xp) / 50)));
const pet = getPetEvolution(total, streak);
const nextStageLabel = pet.nextAt
  ? `${pet.remaining} more to evolve to ${pet.tier === 1 ? "SPARK" : pet.tier === 2 ? "PULSE" : "NEXUS"}`
  : "MAX EVOLUTION REACHED";

// Build subtle 26-week x 7-day heatmap (last 182 days).
const recent = days.slice(-182);
const cellSize = 18;
const cellGap = 6;
const gridCols = Math.max(1, Math.ceil(recent.length / 7));
const gridWidth = gridCols * (cellSize + cellGap) - cellGap;
const gridStartX = Math.round((916 - gridWidth) / 2) + 42;
const gridStartY = 398;

const heatColor = n => {
  if (n <= 0) return "#111A2C";
  if (n < 3) return "#0E4B63";
  if (n < 6) return "#0B7A9E";
  if (n < 10) return "#22D3EE";
  return "#A78BFA";
};

const gridRects = recent.map((d, i) => {
  const col = Math.floor(i / 7);
  const row = i % 7;
  const x = gridStartX + col * (cellSize + cellGap);
  const y = gridStartY + row * (cellSize + cellGap);
  const n = Number(d?.contributionCount ?? 0);
  const dateLabel = safe(d?.date ?? "unknown");
  return `<rect x="${x}" y="${y}" width="${cellSize}" height="${cellSize}" rx="4" fill="${heatColor(n)}" stroke="#1B2842" stroke-width="0.6"><title>${dateLabel}: ${n} contribution${n === 1 ? "" : "s"}</title></rect>`;
}).join("");

// Build evolving Code Pet visual layers centered at (185, 198).
const petMouth =
  streak >= 7 ? `<path d="M170 212 Q185 224 200 212" fill="none" stroke="${pet.accent}" stroke-width="3" stroke-linecap="round"/>` :
  streak >= 3 ? `<path d="M172 213 Q185 222 198 213" fill="none" stroke="${pet.accent}" stroke-width="2.6" stroke-linecap="round"/>` :
  total > 0 ? `<path d="M174 214 Q185 220 196 214" fill="none" stroke="${pet.accent}" stroke-width="2.4" stroke-linecap="round"/>` :
  `<line x1="176" y1="215" x2="194" y2="215" stroke="${pet.accent}" stroke-width="2.2" stroke-linecap="round"/>`;

const tierRings = `
  ${pet.tier >= 2 ? `<ellipse cx="185" cy="198" rx="76" ry="22" fill="none" stroke="${pet.accent}" stroke-width="1.4" stroke-opacity="0.55" transform="rotate(-16 185 198)">
    <animate attributeName="stroke-opacity" values="0.35;0.85;0.35" dur="3.6s" repeatCount="indefinite"/>
  </ellipse>` : ""}
  ${pet.tier >= 3 ? `<ellipse cx="185" cy="198" rx="84" ry="24" fill="none" stroke="#8B5CF6" stroke-width="1.2" stroke-opacity="0.5" transform="rotate(20 185 198)">
    <animate attributeName="stroke-opacity" values="0.25;0.75;0.25" dur="4.2s" repeatCount="indefinite"/>
  </ellipse>` : ""}
  ${pet.tier >= 4 ? `<circle cx="185" cy="198" r="88" fill="none" stroke="url(#accentGrad)" stroke-width="1.2" stroke-dasharray="6 8" stroke-opacity="0.7">
    <animateTransform attributeName="transform" type="rotate" from="0 185 198" to="360 185 198" dur="18s" repeatCount="indefinite"/>
  </circle>` : ""}
`;

const tierFeatures = `
  ${pet.tier >= 2 ? `<line x1="185" y1="146" x2="185" y2="128" stroke="#64748B" stroke-width="3" stroke-linecap="round"/>
    <circle cx="185" cy="124" r="5" fill="${pet.accent}" filter="url(#softGlow)">
      <animate attributeName="opacity" values="0.65;1;0.65" dur="2.2s" repeatCount="indefinite"/>
    </circle>` : ""}
  ${pet.tier >= 3 ? `<polygon points="126,188 112,202 126,216" fill="#0F172A" stroke="${pet.accent}" stroke-width="1.5"/>
    <polygon points="244,188 258,202 244,216" fill="#0F172A" stroke="${pet.accent}" stroke-width="1.5"/>` : ""}
  ${pet.tier >= 4 ? `<path d="M162 140 L171 124 L185 135 L199 124 L208 140" fill="none" stroke="#A78BFA" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" filter="url(#softGlow)"/>` : ""}
`;

const dashboardSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="596" viewBox="0 0 1000 596" role="img" aria-labelledby="title desc">
<title id="title">${safe(username)} gamified developer dashboard</title>
<desc id="desc">Developer command center for ${safe(username)}: ${total} annual contributions, ${streak} day streak, ${activeWeeks} active weeks, level ${level}, Byte pet stage ${pet.stage}.</desc>
<defs>
  <linearGradient id="canvasBg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0%" stop-color="#050811"/>
    <stop offset="55%" stop-color="#070D1C"/>
    <stop offset="100%" stop-color="#0A1024"/>
  </linearGradient>
  <radialGradient id="cyanAura" cx="20%" cy="30%" r="45%">
    <stop offset="0%" stop-color="#22D3EE" stop-opacity="0.16"/>
    <stop offset="100%" stop-color="#22D3EE" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="violetAura" cx="85%" cy="20%" r="40%">
    <stop offset="0%" stop-color="#8B5CF6" stop-opacity="0.14"/>
    <stop offset="100%" stop-color="#8B5CF6" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="accentGrad" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0%" stop-color="#22D3EE"/>
    <stop offset="55%" stop-color="#3B82F6"/>
    <stop offset="100%" stop-color="#A78BFA"/>
  </linearGradient>
  <linearGradient id="petShell" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0%" stop-color="#1E293B"/>
    <stop offset="100%" stop-color="#0B1324"/>
  </linearGradient>
  <filter id="softGlow" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="5" result="blur"/>
    <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="auraGlow" x="-50%" y="-50%" width="200%" height="200%">
    <feGaussianBlur stdDeviation="16" result="blur"/>
    <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
</defs>

<!-- Outer shell -->
<rect width="1000" height="596" rx="22" fill="url(#canvasBg)" stroke="#1E293B" stroke-width="1"/>
<rect width="1000" height="596" rx="22" fill="url(#cyanAura)"/>
<rect width="1000" height="596" rx="22" fill="url(#violetAura)"/>

<!-- Header bar -->
<text x="42" y="44" fill="#94A3B8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="12" letter-spacing="2">DEVELOPER COMMAND CENTER // @${safe(username.toUpperCase())}</text>
<rect x="814" y="24" width="144" height="28" rx="14" fill="#0B1628" stroke="#1E3A5F" stroke-width="1"/>
<circle cx="832" cy="38" r="4" fill="#22D3EE">
  <animate attributeName="opacity" values="0.4;1;0.4" dur="2.4s" repeatCount="indefinite"/>
</circle>
<text x="844" y="42" fill="#E2E8F0" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11" letter-spacing="1.2">${safe(pet.mood)}</text>
<line x1="42" y1="62" x2="958" y2="62" stroke="#162238" stroke-width="1"/>

<!-- Left Card: Futuristic Evolving Code Pet -->
<rect x="42" y="80" width="286" height="260" rx="16" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
<text x="64" y="108" fill="#64748B" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11" letter-spacing="1.6">COMPANION · BYTE</text>
<rect x="234" y="92" width="72" height="22" rx="11" fill="#0F1B33" stroke="${pet.accent}" stroke-width="0.9"/>
<text x="270" y="107" text-anchor="middle" fill="${pet.accent}" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10" font-weight="600" letter-spacing="1">${safe(pet.stage)}</text>

<!-- Pet shadow -->
<ellipse cx="185" cy="274" rx="48" ry="8" fill="#020617" opacity="0.8">
  <animate attributeName="rx" values="48;40;48" dur="3.4s" repeatCount="indefinite"/>
  <animate attributeName="opacity" values="0.8;0.45;0.8" dur="3.4s" repeatCount="indefinite"/>
</ellipse>

<!-- Floating Code Pet group -->
<g>
  <animateTransform attributeName="transform" type="translate" values="0 0; 0 -9; 0 0" dur="3.4s" repeatCount="indefinite"/>
  ${tierRings}
  <circle cx="185" cy="198" r="52" fill="${pet.accent}" opacity="0.10" filter="url(#auraGlow)"/>
  ${tierFeatures}
  <!-- Bot chassis -->
  <rect x="132" y="148" width="106" height="96" rx="34" fill="url(#petShell)" stroke="${pet.accent}" stroke-width="1.8"/>
  <!-- Glass visor -->
  <rect x="146" y="170" width="78" height="52" rx="18" fill="#050811" stroke="#1E3A5F" stroke-width="1"/>
  <!-- Subtle visor reflection -->
  <path d="M156 177 L176 177" stroke="#334155" stroke-width="2" stroke-linecap="round" opacity="0.7"/>
  <!-- Blinking eyes -->
  <ellipse cx="168" cy="194" rx="6.5" ry="9" fill="${pet.accent}" filter="url(#softGlow)">
    <animate attributeName="ry" values="9;9;1;9;9" keyTimes="0;0.90;0.94;0.98;1" dur="4.4s" repeatCount="indefinite"/>
  </ellipse>
  <ellipse cx="202" cy="194" rx="6.5" ry="9" fill="${pet.accent}" filter="url(#softGlow)">
    <animate attributeName="ry" values="9;9;1;9;9" keyTimes="0;0.90;0.94;0.98;1" dur="4.4s" repeatCount="indefinite"/>
  </ellipse>
  <!-- Mood mouth -->
  ${petMouth}
  <!-- Core indicator -->
  <circle cx="185" cy="233" r="3" fill="${pet.accent}" opacity="0.85"/>
</g>

<!-- Pet footer status -->
<text x="185" y="305" text-anchor="middle" fill="#E2E8F0" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif" font-size="13" font-weight="600">Tier ${pet.tier} / 4 · ${safe(pet.stage)} Form</text>
<text x="185" y="324" text-anchor="middle" fill="#64748B" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10.5">${safe(nextStageLabel)}</text>

<!-- Right Top: 4 Balanced KPI Bento Cards -->
<g font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <!-- KPI 1: Annual Contributions -->
  <rect x="348" y="80" width="144" height="114" rx="14" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
  <text x="366" y="108" fill="#64748B" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10" letter-spacing="1.4">CONTRIBUTIONS</text>
  <text x="366" y="156" fill="#F8FAFC" font-size="38" font-weight="700">${total.toLocaleString("en-US")}</text>
  <text x="366" y="177" fill="#38BDF8" font-size="11.5">Last 12 months</text>

  <!-- KPI 2: Streak -->
  <rect x="506" y="80" width="144" height="114" rx="14" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
  <text x="524" y="108" fill="#64748B" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10" letter-spacing="1.4">CURRENT STREAK</text>
  <text x="524" y="156" fill="#F8FAFC" font-size="38" font-weight="700">${streak}<tspan font-size="18" fill="#64748B">d</tspan></text>
  <text x="524" y="177" fill="#22D3EE" font-size="11.5">${streak >= 3 ? "Momentum active" : "Keep shipping"}</text>

  <!-- KPI 3: Active Weeks -->
  <rect x="664" y="80" width="144" height="114" rx="14" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
  <text x="682" y="108" fill="#64748B" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10" letter-spacing="1.4">ACTIVE WEEKS</text>
  <text x="682" y="156" fill="#F8FAFC" font-size="38" font-weight="700">${activeWeeks}</text>
  <text x="682" y="177" fill="#A78BFA" font-size="11.5">Consistent output</text>

  <!-- KPI 4: Public Repos -->
  <rect x="822" y="80" width="136" height="114" rx="14" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
  <text x="840" y="108" fill="#64748B" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10" letter-spacing="1.4">PUBLIC REPOS</text>
  <text x="840" y="156" fill="#F8FAFC" font-size="38" font-weight="700">${repoCount}</text>
  <text x="840" y="177" fill="#94A3B8" font-size="11.5">GitHub owned</text>
</g>

<!-- Right Bottom: Level & XP Progression Card -->
<rect x="348" y="210" width="610" height="130" rx="16" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
<rect x="372" y="232" width="84" height="26" rx="13" fill="#0F1B33" stroke="#22D3EE" stroke-width="0.9"/>
<text x="414" y="249" text-anchor="middle" fill="#22D3EE" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="12" font-weight="600" letter-spacing="1">LEVEL ${level}</text>
<text x="472" y="250" fill="#F8FAFC" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif" font-size="16" font-weight="600">Developer XP Progression</text>
<text x="932" y="249" text-anchor="end" fill="#E2E8F0" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="13">${xp} / 50 XP</text>

<!-- XP Bar -->
<rect x="372" y="274" width="560" height="14" rx="7" fill="#111A2C" stroke="#1E293B" stroke-width="0.8"/>
<rect x="372" y="274" width="${Math.max(0, Math.min(560, Math.round((560 * xp) / 50)))}" height="14" rx="7" fill="url(#accentGrad)">
  <animate attributeName="width" from="0" to="${Math.max(0, Math.min(560, Math.round((560 * xp) / 50)))}" dur="1.4s" fill="freeze"/>
</rect>

<text x="372" y="314" fill="#94A3B8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11.5">${nextLevel} XP TO LEVEL ${level + 1} · 1 CONTRIBUTION = 1 XP</text>
<text x="932" y="314" text-anchor="end" fill="#A78BFA" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11.5">${pet.nextAt ? `EVOLVE @ ${pet.nextAt}` : "MAX TIER"}</text>

<!-- Bottom Card: 26-Week Contribution Activity Matrix -->
<rect x="42" y="358" width="916" height="214" rx="16" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
<text x="68" y="384" fill="#94A3B8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11" letter-spacing="1.6">CONTRIBUTION MATRIX · LAST ${recent.length} DAYS</text>
<g transform="translate(806 373)">
  <text x="0" y="9" fill="#64748B" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10">Less</text>
  <rect x="32" y="0" width="11" height="11" rx="2" fill="#111A2C" stroke="#1B2842" stroke-width="0.6"/>
  <rect x="47" y="0" width="11" height="11" rx="2" fill="#0E4B63"/>
  <rect x="62" y="0" width="11" height="11" rx="2" fill="#0B7A9E"/>
  <rect x="77" y="0" width="11" height="11" rx="2" fill="#22D3EE"/>
  <rect x="92" y="0" width="11" height="11" rx="2" fill="#A78BFA"/>
  <text x="110" y="9" fill="#64748B" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10">More</text>
</g>
${gridRects}
</svg>`;

const heroSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="240" viewBox="0 0 1000 240" role="img" aria-labelledby="heroTitle heroDesc">
<title id="heroTitle">Aniket Agarwal - AI and Full-Stack Developer</title>
<desc id="heroDesc">Hey, I'm Aniket Agarwal. Building intelligent systems. Engineering the future.</desc>
<defs>
  <linearGradient id="hBg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0%" stop-color="#050811"/>
    <stop offset="50%" stop-color="#081020"/>
    <stop offset="100%" stop-color="#0B1126"/>
  </linearGradient>
  <radialGradient id="hGlow1" cx="18%" cy="15%" r="55%">
    <stop offset="0%" stop-color="#22D3EE" stop-opacity="0.22"/>
    <stop offset="100%" stop-color="#22D3EE" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="hGlow2" cx="85%" cy="80%" r="50%">
    <stop offset="0%" stop-color="#8B5CF6" stop-opacity="0.20"/>
    <stop offset="100%" stop-color="#8B5CF6" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="hAccent" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0%" stop-color="#22D3EE"/>
    <stop offset="50%" stop-color="#3B82F6"/>
    <stop offset="100%" stop-color="#A78BFA"/>
  </linearGradient>
  <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
    <path d="M 40 0 L 0 0 0 40" fill="none" stroke="#1E293B" stroke-width="0.6" stroke-opacity="0.45"/>
  </pattern>
</defs>

<rect width="1000" height="240" rx="22" fill="url(#hBg)" stroke="#1E293B" stroke-width="1"/>
<rect width="1000" height="240" rx="22" fill="url(#grid)"/>
<rect width="1000" height="240" rx="22" fill="url(#hGlow1)"/>
<rect width="1000" height="240" rx="22" fill="url(#hGlow2)"/>

<!-- Minimal status pill -->
<rect x="420" y="38" width="160" height="26" rx="13" fill="#0A1324" stroke="#1E3A5F" stroke-width="1"/>
<circle cx="438" cy="51" r="3.5" fill="#22D3EE">
  <animate attributeName="opacity" values="0.35;1;0.35" dur="2.6s" repeatCount="indefinite"/>
</circle>
<text x="450" y="55" fill="#CBD5E1" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="10.5" letter-spacing="1.4">AI / FULL-STACK</text>

<!-- Main heading -->
<text x="500" y="128" text-anchor="middle" fill="#F8FAFC" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif" font-size="46" font-weight="700" letter-spacing="-1">Hey, I&apos;m Aniket Agarwal.</text>

<!-- Subtitle -->
<text x="500" y="168" text-anchor="middle" fill="#94A3B8" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif" font-size="18" font-weight="400">Building intelligent systems. Engineering the future.</text>

<!-- Subtle gradient accent bar -->
<rect x="380" y="198" width="240" height="3" rx="1.5" fill="url(#hAccent)">
  <animate attributeName="opacity" values="0.65;1;0.65" dur="3.8s" repeatCount="indefinite"/>
</rect>
</svg>`;

await mkdir("dist", { recursive: true });
await writeFile("dist/dashboard.svg", dashboardSvg, "utf8");
await writeFile("dist/hero.svg", heroSvg, "utf8");
console.log(`Generated hero.svg and dashboard.svg (${source}): ${total} contributions, ${streak} day streak, level ${level}, stage ${pet.stage}`);
