import { mkdir, writeFile } from "node:fs/promises";

const username = process.env.GH_USERNAME || "Aniketagr07";
const displayName = process.env.GH_DISPLAY_NAME || "Aniket Agarwal";
const token = process.env.GH_TOKEN;

// Use a +1 day buffer (to cover IST / UTC+14 users) when querying GitHub contributions.
const nowUtc = new Date();
const toDateObj = new Date(nowUtc.getTime() + 24 * 60 * 60 * 1000);
const fromDateObj = new Date(toDateObj.getTime() - 365 * 24 * 60 * 60 * 1000);
const toIsoDateTime = toDateObj.toISOString();
const fromIsoDateTime = fromDateObj.toISOString();
const toDateStr = toIsoDateTime.slice(0, 10);
const fromDateStr = fromIsoDateTime.slice(0, 10);

const query = `
query($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    name
    avatarUrl(size: 240)
    followers { totalCount }
    contributionsCollection(from: $from, to: $to) {
      contributionCalendar {
        totalContributions
        weeks {
          contributionDays { contributionCount date }
        }
      }
    }
    repositories(ownerAffiliations: OWNER, privacy: PUBLIC, first: 100) {
      totalCount
      nodes { stargazerCount }
    }
  }
}`;

async function fetchAvatarDataUri(avatarUrl) {
  const candidates = [
    avatarUrl,
    `https://avatars.githubusercontent.com/${encodeURIComponent(username)}?s=240`,
    `https://github.com/${encodeURIComponent(username)}.png?size=240`
  ].filter(Boolean);
  for (const url of candidates) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "github-profile-dashboard" },
        redirect: "follow"
      });
      if (!res.ok) continue;
      const contentType = res.headers.get("content-type") || "image/png";
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 0) {
        return `data:${contentType.split(";")[0]};base64,${buf.toString("base64")}`;
      }
    } catch {
      // Try next avatar source
    }
  }
  return null;
}

async function fetchFromGraphQL() {
  if (!token) throw new Error("GH_TOKEN is not set.");
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "github-profile-dashboard"
    },
    body: JSON.stringify({ query, variables: { login: username, from: fromIsoDateTime, to: toIsoDateTime } })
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
  const followers = Number(user?.followers?.totalCount ?? 0);
  const stars = Array.isArray(user?.repositories?.nodes)
    ? user.repositories.nodes.reduce((sum, r) => sum + Number(r?.stargazerCount ?? 0), 0)
    : 0;

  return {
    name: user?.name || displayName,
    avatarUrl: user?.avatarUrl || null,
    days,
    weeks,
    total,
    repoCount,
    followers,
    stars,
    source: "graphql"
  };
}

async function fetchFromPublicContributions() {
  const res = await fetch(`https://github.com/users/${encodeURIComponent(username)}/contributions?from=${fromDateStr}&to=${toDateStr}`, {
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
  let followers = 0;
  let name = displayName;
  try {
    const headers = { "User-Agent": "github-profile-dashboard" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const uRes = await fetch(`https://api.github.com/users/${encodeURIComponent(username)}`, { headers });
    if (uRes.ok) {
      const uJson = await uRes.json();
      repoCount = Number(uJson?.public_repos ?? 0);
      followers = Number(uJson?.followers ?? 0);
      if (uJson?.name) name = uJson.name;
    }
  } catch {
    // Best-effort fallback below
  }

  if (followers === 0 || repoCount === 0) {
    try {
      const pRes = await fetch(`https://github.com/${encodeURIComponent(username)}`, {
        headers: { "User-Agent": "github-profile-dashboard" }
      });
      if (pRes.ok) {
        const pHtml = await pRes.text();
        const fMatch = pHtml.match(/(\d+)\s*<\/span>\s*follower/i);
        if (fMatch && followers === 0) followers = Number(fMatch[1]);
        const rMatch = pHtml.match(/Repositories\s*<span[^>]*>(\d+)<\/span>/i);
        if (rMatch && repoCount === 0) repoCount = Number(rMatch[1]);
      }
    } catch {
      // Keep safe numeric defaults
    }
  }

  return { name, days, weeks, total, repoCount, followers, stars: 0, source: "public-html" };
}

const getPetEvolution = (total, streak) => ({
  stage: total >= 450 ? "NEXUS" : total >= 250 ? "PULSE" : total >= 100 ? "SPARK" : "SEED",
  tier: total >= 450 ? 4 : total >= 250 ? 3 : total >= 100 ? 2 : 1,
  accent: total >= 450 ? "#A78BFA" : total >= 250 ? "#38BDF8" : total >= 100 ? "#22D3EE" : "#0EA5E9",
  nextAt: total >= 450 ? null : total >= 250 ? 450 : total >= 100 ? 250 : 100,
  remaining: total >= 450 ? 0 : total >= 250 ? 450 - total : total >= 100 ? 250 - total : 100 - total,
  mood: streak >= 7 ? "OVERCHARGED" : streak >= 3 ? "IN FLOW" : total > 0 ? "ACTIVE" : "STANDBY"
});

const computeLongestStreak = days => {
  let maxStreak = 0;
  let currentStreak = 0;
  for (let i = 0; i < days.length; i++) {
    if (Number(days[i]?.contributionCount ?? 0) > 0) {
      currentStreak++;
      maxStreak = Math.max(maxStreak, currentStreak);
    } else {
      currentStreak = 0;
    }
  }
  return maxStreak;
};

const getTrophyTier = (value, thresholds) => {
  const ranks = ["D", "C", "B", "A", "S"];
  const colors = ["#64748B", "#22D3EE", "#38BDF8", "#FBBF24", "#A78BFA"];
  const glows = ["#475569", "#06B6D4", "#0EA5E9", "#F59E0B", "#8B5CF6"];
  for (let i = thresholds.length - 1; i >= 0; i--) {
    if (value >= thresholds[i]) {
      return { rank: ranks[i + 1], color: colors[i + 1], glow: glows[i + 1] };
    }
  }
  return { rank: ranks[0], color: colors[0], glow: glows[0] };
};

const safe = s => String(s).replace(/[&<>"']/g, c => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;"
}[c]));

const FONT_SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif";
const FONT_MONO = "ui-monospace,SFMono-Regular,'JetBrains Mono',Menlo,monospace";

let stats;
try {
  stats = await fetchFromGraphQL();
} catch (err) {
  console.warn(`GraphQL fetch failed (${err.message}); falling back to public GitHub contributions page.`);
  stats = await fetchFromPublicContributions();
}

const avatarUri = await fetchAvatarDataUri(stats.avatarUrl);
const { name, days, weeks, total, repoCount, followers, stars, source } = stats;

// Trim trailing empty future days (from the +1 day timezone buffer) so streaks stay accurate.
while (days.length > 0 && Number(days[days.length - 1]?.contributionCount ?? 0) === 0 && days[days.length - 1]?.date > nowUtc.toISOString().slice(0, 10)) {
  days.pop();
}

// Current consecutive streak (allow today to have 0 so active streaks aren't prematurely broken).
let streak = 0;
let streakEndIdx = -1;
for (let i = days.length - 1; i >= 0; i--) {
  const count = Number(days[i]?.contributionCount ?? 0);
  if (count > 0) {
    if (streakEndIdx === -1) streakEndIdx = i;
    streak++;
  } else if (i === days.length - 1) {
    continue;
  } else {
    break;
  }
}
const streakStartIdx = streakEndIdx >= 0 ? streakEndIdx - streak + 1 : -1;

const longestStreak = computeLongestStreak(days);
const activeWeeks = weeks.filter(w =>
  (Array.isArray(w?.contributionDays) ? w.contributionDays : []).some(
    d => Number(d?.contributionCount ?? 0) > 0
  )
).length;

const level = Math.max(1, Math.floor(total / 50) + 1);
const xp = total % 50;
const nextLevel = 50 - xp;
const xpBarWidth = Math.max(0, Math.min(560, Math.round((560 * xp) / 50)));
const pet = getPetEvolution(total, streak);
const nextStageLabel = pet.nextAt
  ? `${pet.remaining} more to evolve to ${pet.tier === 1 ? "SPARK" : pet.tier === 2 ? "PULSE" : "NEXUS"}`
  : "MAX EVOLUTION REACHED";

const formatShortDate = iso => {
  if (!iso) return "";
  const dt = new Date(`${iso}T00:00:00Z`);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
};

const streakRange = streak > 0 && streakStartIdx >= 0
  ? `${formatShortDate(days[streakStartIdx]?.date)} – ${formatShortDate(days[streakEndIdx]?.date)}`
  : "No active streak";

const yearRange = days.length > 0
  ? `${formatShortDate(days[0]?.date)} – Present`
  : "Last 12 months";

const sharedDefs = `
  <linearGradient id="cardBg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0%" stop-color="#070B16"/>
    <stop offset="55%" stop-color="#0B1120"/>
    <stop offset="100%" stop-color="#0E1328"/>
  </linearGradient>
  <radialGradient id="glowCyan" cx="16%" cy="20%" r="55%">
    <stop offset="0%" stop-color="#22D3EE" stop-opacity="0.16"/>
    <stop offset="100%" stop-color="#22D3EE" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="glowAmber" cx="84%" cy="76%" r="48%">
    <stop offset="0%" stop-color="#F59E0B" stop-opacity="0.12"/>
    <stop offset="100%" stop-color="#F59E0B" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="glowViolet" cx="82%" cy="18%" r="45%">
    <stop offset="0%" stop-color="#8B5CF6" stop-opacity="0.14"/>
    <stop offset="100%" stop-color="#8B5CF6" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="accentGrad" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0%" stop-color="#22D3EE"/>
    <stop offset="50%" stop-color="#3B82F6"/>
    <stop offset="100%" stop-color="#A78BFA"/>
  </linearGradient>
  <linearGradient id="amberGrad" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0%" stop-color="#F59E0B"/>
    <stop offset="100%" stop-color="#FBBF24"/>
  </linearGradient>
  <filter id="softGlow" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="4.5" result="blur"/>
    <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="auraGlow" x="-50%" y="-50%" width="200%" height="200%">
    <feGaussianBlur stdDeviation="14" result="blur"/>
    <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
`;

/* ============================================================
   1. 01-hero.svg — Radial Visualizer Avatar + Terminal Bio
   ============================================================ */
const ringCx = 215, ringCy = 162, ringR = 96;
const numBars = 48;
const ringBars = Array.from({ length: numBars }, (_, i) => {
  const angle = (i / numBars) * Math.PI * 2;
  const barLen = 10 + Math.round(Math.abs(Math.sin(i * 1.45)) * 18 + Math.cos(i * 0.7) * 5);
  const pulseLen = Math.max(8, barLen + ((i % 3 === 0) ? 10 : -4));
  const x1 = (ringCx + Math.cos(angle) * (ringR + 8)).toFixed(1);
  const y1 = (ringCy + Math.sin(angle) * (ringR + 8)).toFixed(1);
  const x2 = (ringCx + Math.cos(angle) * (ringR + 8 + barLen)).toFixed(1);
  const y2 = (ringCy + Math.sin(angle) * (ringR + 8 + barLen)).toFixed(1);
  const px2 = (ringCx + Math.cos(angle) * (ringR + 8 + pulseLen)).toFixed(1);
  const py2 = (ringCy + Math.sin(angle) * (ringR + 8 + pulseLen)).toFixed(1);
  const color = i % 4 === 0 ? "#F59E0B" : i % 4 === 1 ? "#22D3EE" : i % 4 === 2 ? "#A3E635" : "#A78BFA";
  const dur = (2.2 + (i % 7) * 0.35).toFixed(2);
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="3.6" stroke-linecap="round" opacity="0.88">
    <animate attributeName="x2" values="${x2};${px2};${x2}" dur="${dur}s" repeatCount="indefinite"/>
    <animate attributeName="y2" values="${y2};${py2};${y2}" dur="${dur}s" repeatCount="indefinite"/>
  </line>`;
}).join("");

const orbNodes = [
  { angle: 0.4, r: 142, color: "#22D3EE", label: "PY" },
  { angle: 1.5, r: 146, color: "#F59E0B", label: "JS" },
  { angle: 2.7, r: 142, color: "#A78BFA", label: "AI" },
  { angle: 3.9, r: 146, color: "#38BDF8", label: "C++" },
  { angle: 5.1, r: 140, color: "#A3E635", label: "JV" }
].map(n => {
  const cx = (ringCx + Math.cos(n.angle) * n.r).toFixed(1);
  const cy = (ringCy + Math.sin(n.angle) * n.r).toFixed(1);
  return `<g>
    <circle cx="${cx}" cy="${cy}" r="13" fill="#0B1324" stroke="${n.color}" stroke-width="1.4" opacity="0.95"/>
    <text x="${cx}" y="${(Number(cy) + 3.5).toFixed(1)}" text-anchor="middle" fill="${n.color}" font-family="${FONT_MONO}" font-size="8.5" font-weight="700">${n.label}</text>
  </g>`;
}).join("");

const heroAvatarBlock = avatarUri
  ? `<image href="${avatarUri}" x="${ringCx - 82}" y="${ringCy - 82}" width="164" height="164" clip-path="url(#heroAvatarClip)" preserveAspectRatio="xMidYMid slice"/>`
  : `<circle cx="${ringCx}" cy="${ringCy}" r="82" fill="#0F172A"/>
     <text x="${ringCx}" y="${ringCy + 14}" text-anchor="middle" fill="#22D3EE" font-family="${FONT_SANS}" font-size="44" font-weight="700">AA</text>`;

const heroSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="324" viewBox="0 0 1000 324" role="img" aria-labelledby="t d">
<title id="t">${safe(name)} - AI and Full-Stack Developer</title>
<desc id="d">Animated profile hero for ${safe(name)} with ${followers} followers, ${stars} stars, ${repoCount} repositories, and ${total} contributions.</desc>
<defs>
  ${sharedDefs}
  <clipPath id="heroAvatarClip"><circle cx="${ringCx}" cy="${ringCy}" r="82"/></clipPath>
  <pattern id="dots" width="26" height="26" patternUnits="userSpaceOnUse">
    <circle cx="2" cy="2" r="1" fill="#1E293B" opacity="0.55"/>
  </pattern>
</defs>

<rect width="1000" height="324" rx="22" fill="url(#cardBg)" stroke="#1E293B" stroke-width="1"/>
<rect width="1000" height="324" rx="22" fill="url(#dots)"/>
<rect width="1000" height="324" rx="22" fill="url(#glowCyan)"/>
<rect width="1000" height="324" rx="22" fill="url(#glowAmber)"/>
<rect width="1000" height="324" rx="22" fill="url(#glowViolet)"/>

<!-- Left: Animated Radial Ring + Avatar -->
<g>
  <circle cx="${ringCx}" cy="${ringCy}" r="118" fill="#22D3EE" opacity="0.06" filter="url(#auraGlow)"/>
  <g>
    <animateTransform attributeName="transform" type="rotate" from="0 ${ringCx} ${ringCy}" to="360 ${ringCx} ${ringCy}" dur="48s" repeatCount="indefinite"/>
    ${ringBars}
  </g>
  <g>
    <animateTransform attributeName="transform" type="rotate" from="360 ${ringCx} ${ringCy}" to="0 ${ringCx} ${ringCy}" dur="36s" repeatCount="indefinite"/>
    <circle cx="${ringCx}" cy="${ringCy}" r="142" fill="none" stroke="#1E293B" stroke-width="1" stroke-dasharray="4 7"/>
    ${orbNodes}
  </g>
  <circle cx="${ringCx}" cy="${ringCy}" r="88" fill="none" stroke="url(#amberGrad)" stroke-width="2.4" filter="url(#softGlow)"/>
  ${heroAvatarBlock}
</g>

<!-- Right: Terminal Identity -->
<g transform="translate(430 58)">
  <text x="0" y="0" fill="#64748B" font-family="${FONT_MONO}" font-size="12.5" letter-spacing="1.2">~/github $ <tspan fill="#22D3EE">whoami</tspan></text>
  <text x="0" y="54" fill="#F8FAFC" font-family="${FONT_SANS}" font-size="46" font-weight="800" letter-spacing="-1">${safe(name)}</text>

  <text x="0" y="92" fill="#FBBF24" font-family="${FONT_MONO}" font-size="17" font-weight="600">Building AI-powered systems</text>
  <rect x="292" y="75" width="9" height="20" rx="1.5" fill="#F59E0B">
    <animate attributeName="opacity" values="1;1;0;0;1" keyTimes="0;0.45;0.5;0.95;1" dur="1.1s" repeatCount="indefinite"/>
  </rect>

  <!-- Subtle metadata lines -->
  <g font-family="${FONT_SANS}" font-size="14" fill="#CBD5E1">
    <circle cx="6" cy="127" r="3.5" fill="#22D3EE"/>
    <text x="20" y="132">AI &amp; Full-Stack Developer  ·  <tspan fill="#94A3B8">@${safe(username)}</tspan></text>
    <circle cx="6" cy="153" r="3.5" fill="#A78BFA"/>
    <text x="20" y="158">Exploring: <tspan fill="#E2E8F0">LLMs · AI Agents · Multi-Model Routing</tspan></text>
    <circle cx="6" cy="179" r="3.5" fill="#F59E0B"/>
    <text x="20" y="184">Stack: <tspan fill="#E2E8F0">C++ · Java · Python · React · FastAPI</tspan></text>
  </g>

  <!-- Divider -->
  <line x1="0" y1="202" x2="510" y2="202" stroke="#1E293B" stroke-width="1"/>

  <!-- 4 Inline Stats -->
  <g transform="translate(0 232)" font-family="${FONT_SANS}">
    <text x="0" y="0" fill="#F8FAFC" font-size="25" font-weight="700">${followers}</text>
    <text x="0" y="18" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5">followers</text>

    <text x="118" y="0" fill="#F8FAFC" font-size="25" font-weight="700">${stars}</text>
    <text x="118" y="18" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5">stars</text>

    <text x="220" y="0" fill="#F8FAFC" font-size="25" font-weight="700">${repoCount}</text>
    <text x="220" y="18" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5">repositories</text>

    <text x="358" y="0" fill="#22D3EE" font-size="25" font-weight="700">${total.toLocaleString("en-US")}</text>
    <text x="358" y="18" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5">contributions</text>
  </g>
</g>
</svg>`;

/* ============================================================
   2. 02-about.svg — Interactive Chat Intro Window
   ============================================================ */
const miniAvatarBlock = avatarUri
  ? `<image href="${avatarUri}" x="34" y="20" width="38" height="38" clip-path="url(#miniAvatarClip)" preserveAspectRatio="xMidYMid slice"/>`
  : `<circle cx="53" cy="39" r="19" fill="#0F172A" stroke="#22D3EE" stroke-width="1.2"/>
     <text x="53" y="44" text-anchor="middle" fill="#22D3EE" font-family="${FONT_SANS}" font-size="13" font-weight="700">AA</text>`;

const aboutSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="316" viewBox="0 0 1000 316" role="img" aria-labelledby="t d">
<title id="t">About ${safe(name)} - Interactive Chat Intro</title>
<desc id="d">Chat-style introduction covering what Aniket builds, explores, and collaborates on.</desc>
<defs>
  ${sharedDefs}
  <clipPath id="miniAvatarClip"><circle cx="53" cy="39" r="19"/></clipPath>
</defs>

<rect width="1000" height="316" rx="22" fill="url(#cardBg)" stroke="#1E293B" stroke-width="1"/>
<rect width="1000" height="316" rx="22" fill="url(#glowViolet)"/>

<!-- Chat Header -->
<rect x="0" y="0" width="1000" height="74" rx="22" fill="#090F1E"/>
<rect x="0" y="52" width="1000" height="22" fill="#090F1E"/>
<line x1="0" y1="74" x2="1000" y2="74" stroke="#1E293B" stroke-width="1"/>
${miniAvatarBlock}
<circle cx="67" cy="52" r="5.5" fill="#10B981" stroke="#090F1E" stroke-width="2">
  <animate attributeName="opacity" values="0.6;1;0.6" dur="2.2s" repeatCount="indefinite"/>
</circle>
<text x="86" y="37" fill="#F8FAFC" font-family="${FONT_SANS}" font-size="15" font-weight="700">${safe(name)}</text>
<text x="86" y="54" fill="#10B981" font-family="${FONT_MONO}" font-size="11">online <tspan fill="#64748B">· usually replies in a commit</tspan></text>
<rect x="862" y="25" width="104" height="26" rx="13" fill="#111A2E" stroke="#1E293B" stroke-width="1"/>
<text x="914" y="42" text-anchor="middle" fill="#94A3B8" font-family="${FONT_MONO}" font-size="10" letter-spacing="1.2">ABOUT.CHAT</text>

<!-- Chat Bubbles -->
<g font-family="${FONT_SANS}" font-size="13.5">
  <!-- Bubble 1 (Left) -->
  <g>
    <animate attributeName="opacity" values="0;0;1;1" keyTimes="0;0.04;0.14;1" dur="9s" repeatCount="indefinite"/>
    <rect x="34" y="96" width="194" height="38" rx="19" fill="#151E32" stroke="#26334D" stroke-width="1"/>
    <text x="54" y="120" fill="#E2E8F0">Hey! Quick intro?</text>
  </g>

  <!-- Bubble 2 (Right) -->
  <g>
    <animate attributeName="opacity" values="0;0;1;1" keyTimes="0;0.18;0.28;1" dur="9s" repeatCount="indefinite"/>
    <rect x="442" y="114" width="524" height="40" rx="20" fill="url(#amberGrad)"/>
    <text x="466" y="139" fill="#090D16" font-weight="600">Hi, I&apos;m Aniket — an AI &amp; full-stack developer building practical tools.</text>
  </g>

  <!-- Bubble 3 (Left) -->
  <g>
    <animate attributeName="opacity" values="0;0;1;1" keyTimes="0;0.34;0.44;1" dur="9s" repeatCount="indefinite"/>
    <rect x="34" y="166" width="218" height="38" rx="19" fill="#151E32" stroke="#26334D" stroke-width="1"/>
    <text x="54" y="190" fill="#E2E8F0">What are you building?</text>
  </g>

  <!-- Bubble 4 (Right) -->
  <g>
    <animate attributeName="opacity" values="0;0;1;1" keyTimes="0;0.48;0.58;1" dur="9s" repeatCount="indefinite"/>
    <rect x="410" y="186" width="556" height="40" rx="20" fill="#0E2A3F" stroke="#22D3EE" stroke-width="1.2"/>
    <text x="434" y="211" fill="#E0F2FE" font-weight="500">Multi-model AI apps, cloud coding platforms &amp; intelligent workflows.</text>
  </g>

  <!-- Bubble 5 (Left) -->
  <g>
    <animate attributeName="opacity" values="0;0;1;1" keyTimes="0;0.64;0.74;1" dur="9s" repeatCount="indefinite"/>
    <rect x="34" y="236" width="228" height="38" rx="19" fill="#151E32" stroke="#26334D" stroke-width="1"/>
    <text x="54" y="260" fill="#E2E8F0">Open to collaborating?</text>
  </g>

  <!-- Bubble 6 (Right) -->
  <g>
    <animate attributeName="opacity" values="0;0;1;1" keyTimes="0;0.76;0.86;1" dur="9s" repeatCount="indefinite"/>
    <rect x="520" y="254" width="446" height="40" rx="20" fill="#1B1938" stroke="#A78BFA" stroke-width="1.2"/>
    <text x="544" y="279" fill="#EDE9FE" font-weight="500">Always — let&apos;s build something ambitious that scales.</text>
  </g>
</g>
</svg>`;

/* ============================================================
   3. 03-dashboard.svg (and dashboard.svg) — Evolving Byte Pet
   ============================================================ */
const petMouth =
  streak >= 7 ? `<path d="M170 212 Q185 224 200 212" fill="none" stroke="${pet.accent}" stroke-width="3" stroke-linecap="round"/>` :
  streak >= 3 ? `<path d="M172 213 Q185 222 198 213" fill="none" stroke="${pet.accent}" stroke-width="2.6" stroke-linecap="round"/>` :
  total > 0 ? `<path d="M174 214 Q185 220 196 214" fill="none" stroke="${pet.accent}" stroke-width="2.4" stroke-linecap="round"/>` :
  `<line x1="176" y1="215" x2="194" y2="215" stroke="${pet.accent}" stroke-width="2.2" stroke-linecap="round"/>`;

const tierRings = `
  ${pet.tier >= 2 ? `<ellipse cx="185" cy="198" rx="76" ry="22" fill="none" stroke="${pet.accent}" stroke-width="1.5" stroke-opacity="0.6" transform="rotate(-16 185 198)">
    <animate attributeName="stroke-opacity" values="0.35;0.9;0.35" dur="3.6s" repeatCount="indefinite"/>
  </ellipse>` : ""}
  ${pet.tier >= 3 ? `<ellipse cx="185" cy="198" rx="84" ry="24" fill="none" stroke="#8B5CF6" stroke-width="1.3" stroke-opacity="0.55" transform="rotate(20 185 198)">
    <animate attributeName="stroke-opacity" values="0.25;0.8;0.25" dur="4.2s" repeatCount="indefinite"/>
  </ellipse>` : ""}
  ${pet.tier >= 4 ? `<circle cx="185" cy="198" r="88" fill="none" stroke="url(#accentGrad)" stroke-width="1.4" stroke-dasharray="6 8" stroke-opacity="0.75">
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
  ${pet.tier >= 4 ? `<path d="M162 140 L171 124 L185 135 L199 124 L208 140" fill="none" stroke="#FBBF24" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" filter="url(#softGlow)"/>` : ""}
`;

const dashboardSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="368" viewBox="0 0 1000 368" role="img" aria-labelledby="t d">
<title id="t">Byte Code Pet and Developer XP Dashboard</title>
<desc id="d">Companion Byte at stage ${pet.stage}, level ${level}, ${xp}/50 XP, ${total} annual contributions, ${streak} day streak.</desc>
<defs>
  ${sharedDefs}
  <linearGradient id="petShell" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0%" stop-color="#1E293B"/>
    <stop offset="100%" stop-color="#0B1324"/>
  </linearGradient>
</defs>

<rect width="1000" height="368" rx="22" fill="url(#cardBg)" stroke="#1E293B" stroke-width="1"/>
<rect width="1000" height="368" rx="22" fill="url(#glowCyan)"/>
<rect width="1000" height="368" rx="22" fill="url(#glowAmber)"/>

<!-- Header -->
<text x="42" y="42" fill="#94A3B8" font-family="${FONT_MONO}" font-size="11.5" letter-spacing="2">COMPANION // BYTE · XP &amp; LEVEL SYSTEM</text>
<rect x="814" y="22" width="144" height="28" rx="14" fill="#0B1628" stroke="#1E3A5F" stroke-width="1"/>
<circle cx="832" cy="36" r="4" fill="#22D3EE">
  <animate attributeName="opacity" values="0.4;1;0.4" dur="2.2s" repeatCount="indefinite"/>
</circle>
<text x="844" y="40" fill="#E2E8F0" font-family="${FONT_MONO}" font-size="10.5" letter-spacing="1.2">${safe(pet.mood)}</text>
<line x1="42" y1="60" x2="958" y2="60" stroke="#162238" stroke-width="1"/>

<!-- Left Card: Evolving Byte Pet -->
<rect x="42" y="78" width="286" height="260" rx="16" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
<text x="64" y="106" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5" letter-spacing="1.5">FORM STATUS</text>
<rect x="234" y="90" width="72" height="22" rx="11" fill="#0F1B33" stroke="${pet.accent}" stroke-width="0.9"/>
<text x="270" y="105" text-anchor="middle" fill="${pet.accent}" font-family="${FONT_MONO}" font-size="10" font-weight="700" letter-spacing="1">${safe(pet.stage)}</text>

<ellipse cx="185" cy="272" rx="48" ry="8" fill="#020617" opacity="0.8">
  <animate attributeName="rx" values="48;40;48" dur="3.4s" repeatCount="indefinite"/>
  <animate attributeName="opacity" values="0.8;0.45;0.8" dur="3.4s" repeatCount="indefinite"/>
</ellipse>

<g>
  <animateTransform attributeName="transform" type="translate" values="0 0; 0 -9; 0 0" dur="3.4s" repeatCount="indefinite"/>
  ${tierRings}
  <circle cx="185" cy="198" r="52" fill="${pet.accent}" opacity="0.12" filter="url(#auraGlow)"/>
  ${tierFeatures}
  <rect x="132" y="148" width="106" height="96" rx="34" fill="url(#petShell)" stroke="${pet.accent}" stroke-width="1.8"/>
  <rect x="146" y="170" width="78" height="52" rx="18" fill="#050811" stroke="#1E3A5F" stroke-width="1"/>
  <path d="M156 177 L176 177" stroke="#334155" stroke-width="2" stroke-linecap="round" opacity="0.7"/>
  <ellipse cx="168" cy="194" rx="6.5" ry="9" fill="${pet.accent}" filter="url(#softGlow)">
    <animate attributeName="ry" values="9;9;1;9;9" keyTimes="0;0.90;0.94;0.98;1" dur="4.4s" repeatCount="indefinite"/>
  </ellipse>
  <ellipse cx="202" cy="194" rx="6.5" ry="9" fill="${pet.accent}" filter="url(#softGlow)">
    <animate attributeName="ry" values="9;9;1;9;9" keyTimes="0;0.90;0.94;0.98;1" dur="4.4s" repeatCount="indefinite"/>
  </ellipse>
  ${petMouth}
  <circle cx="185" cy="233" r="3" fill="${pet.accent}" opacity="0.85"/>
</g>

<text x="185" y="303" text-anchor="middle" fill="#E2E8F0" font-family="${FONT_SANS}" font-size="13" font-weight="600">Tier ${pet.tier} / 4 · ${safe(pet.stage)} Form</text>
<text x="185" y="322" text-anchor="middle" fill="#FBBF24" font-family="${FONT_MONO}" font-size="10.5">${safe(nextStageLabel)}</text>

<!-- Right Top: 4 Balanced KPIs -->
<g font-family="${FONT_SANS}">
  <rect x="348" y="78" width="144" height="114" rx="14" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
  <text x="366" y="106" fill="#64748B" font-family="${FONT_MONO}" font-size="10" letter-spacing="1.4">CONTRIBUTIONS</text>
  <text x="366" y="154" fill="#F8FAFC" font-size="36" font-weight="700">${total.toLocaleString("en-US")}</text>
  <text x="366" y="175" fill="#38BDF8" font-size="11.5">Last 12 months</text>

  <rect x="506" y="78" width="144" height="114" rx="14" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
  <text x="524" y="106" fill="#64748B" font-family="${FONT_MONO}" font-size="10" letter-spacing="1.4">STREAK</text>
  <text x="524" y="154" fill="#F8FAFC" font-size="36" font-weight="700">${streak}<tspan font-size="18" fill="#64748B">d</tspan></text>
  <text x="524" y="175" fill="#FBBF24" font-size="11.5">Best: ${longestStreak}d</text>

  <rect x="664" y="78" width="144" height="114" rx="14" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
  <text x="682" y="106" fill="#64748B" font-family="${FONT_MONO}" font-size="10" letter-spacing="1.4">ACTIVE WEEKS</text>
  <text x="682" y="154" fill="#F8FAFC" font-size="36" font-weight="700">${activeWeeks}</text>
  <text x="682" y="175" fill="#A78BFA" font-size="11.5">Consistent output</text>

  <rect x="822" y="78" width="136" height="114" rx="14" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
  <text x="840" y="106" fill="#64748B" font-family="${FONT_MONO}" font-size="10" letter-spacing="1.4">PUBLIC REPOS</text>
  <text x="840" y="154" fill="#F8FAFC" font-size="36" font-weight="700">${repoCount}</text>
  <text x="840" y="175" fill="#22D3EE" font-size="11.5">GitHub owned</text>
</g>

<!-- Right Bottom: Level & XP Progression -->
<rect x="348" y="208" width="610" height="130" rx="16" fill="#0A1120" stroke="#1E293B" stroke-width="1"/>
<rect x="372" y="230" width="84" height="26" rx="13" fill="#0F1B33" stroke="#22D3EE" stroke-width="0.9"/>
<text x="414" y="247" text-anchor="middle" fill="#22D3EE" font-family="${FONT_MONO}" font-size="12" font-weight="700" letter-spacing="1">LEVEL ${level}</text>
<text x="472" y="248" fill="#F8FAFC" font-family="${FONT_SANS}" font-size="16" font-weight="600">Developer XP Progression</text>
<text x="932" y="247" text-anchor="end" fill="#E2E8F0" font-family="${FONT_MONO}" font-size="13">${xp} / 50 XP</text>

<rect x="372" y="272" width="560" height="14" rx="7" fill="#111A2C" stroke="#1E293B" stroke-width="0.8"/>
<rect x="372" y="272" width="${xpBarWidth}" height="14" rx="7" fill="url(#accentGrad)">
  <animate attributeName="width" from="0" to="${xpBarWidth}" dur="1.4s" fill="freeze"/>
</rect>

<text x="372" y="312" fill="#94A3B8" font-family="${FONT_MONO}" font-size="11.5">${nextLevel} XP TO LEVEL ${level + 1} · 1 CONTRIBUTION = 1 XP</text>
<text x="932" y="312" text-anchor="end" fill="#A78BFA" font-family="${FONT_MONO}" font-size="11.5">${pet.nextAt ? `EVOLVE @ ${pet.nextAt}` : "MAX TIER"}</text>
</svg>`;

/* ============================================================
   4. 04-stack.svg — Orbiting Tech Stack Constellation
   ============================================================ */
const lanes = [
  {
    title: "LANGUAGES &amp; FRONTEND",
    y: 108,
    color: "#F59E0B",
    dur: "38s",
    items: [
      { label: "C++", dot: "#38BDF8" },
      { label: "Java", dot: "#F97316" },
      { label: "Python", dot: "#FBBF24" },
      { label: "JavaScript", dot: "#FACC15" },
      { label: "TypeScript", dot: "#3B82F6" },
      { label: "HTML5", dot: "#FB7185" },
      { label: "CSS3", dot: "#22D3EE" },
      { label: "React", dot: "#67E8F9" }
    ]
  },
  {
    title: "BACKEND &amp; AI",
    y: 196,
    color: "#22D3EE",
    dur: "42s",
    items: [
      { label: "Node.js", dot: "#4ADE80" },
      { label: "Express", dot: "#CBD5E1" },
      { label: "FastAPI", dot: "#2DD4BF" },
      { label: "LLMs", dot: "#A78BFA" },
      { label: "AI Agents", dot: "#22D3EE" },
      { label: "Gemini API", dot: "#38BDF8" },
      { label: "Multi-Model", dot: "#FBBF24" }
    ]
  },
  {
    title: "CLOUD · INFRA &amp; TOOLS",
    y: 284,
    color: "#A78BFA",
    dur: "36s",
    items: [
      { label: "Docker", dot: "#38BDF8" },
      { label: "Cloudflare", dot: "#F97316" },
      { label: "Linux", dot: "#FACC15" },
      { label: "Git", dot: "#F43F5E" },
      { label: "GitHub", dot: "#E2E8F0" },
      { label: "VS Code", dot: "#3B82F6" }
    ]
  }
];

const renderLane = (lane, idx) => {
  const count = lane.items.length;
  const span = 880;
  const startX = 60;
  const step = span / count;
  const chips = lane.items.map((item, i) => {
    const cx = startX + step * i + step / 2;
    const w = Math.max(76, item.label.length * 8.2 + 34);
    const dy = (i % 2 === 0 ? -5 : 5);
    const floatDur = (3.2 + (i % 4) * 0.5).toFixed(1);
    return `<g transform="translate(${(cx - w / 2).toFixed(1)} ${(lane.y - 16).toFixed(1)})">
      <animateTransform attributeName="transform" type="translate" additive="sum" values="0 ${dy}; 0 ${-dy}; 0 ${dy}" dur="${floatDur}s" repeatCount="indefinite"/>
      <rect width="${w.toFixed(1)}" height="32" rx="16" fill="#0F172A" stroke="${item.dot}" stroke-opacity="0.55" stroke-width="1.2"/>
      <circle cx="15" cy="16" r="4.5" fill="${item.dot}" filter="url(#softGlow)"/>
      <text x="27" y="20.5" fill="#F1F5F9" font-family="${FONT_SANS}" font-size="12.5" font-weight="600">${safe(item.label)}</text>
    </g>`;
  }).join("");

  return `<g>
    <text x="500" y="${lane.y - 34}" text-anchor="middle" fill="${lane.color}" font-family="${FONT_MONO}" font-size="10.5" font-weight="700" letter-spacing="2">${lane.title}</text>
    <ellipse cx="500" cy="${lane.y}" rx="452" ry="20" fill="none" stroke="${lane.color}" stroke-opacity="0.24" stroke-width="1.2" stroke-dasharray="5 6"/>
    ${chips}
  </g>`;
};

const stackSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="344" viewBox="0 0 1000 344" role="img" aria-labelledby="t d">
<title id="t">Tech Stack Constellation</title>
<desc id="d">Animated orbital lanes displaying languages, frontend, backend, AI, cloud, and developer tools.</desc>
<defs>${sharedDefs}</defs>
<rect width="1000" height="344" rx="22" fill="url(#cardBg)" stroke="#1E293B" stroke-width="1"/>
<rect width="1000" height="344" rx="22" fill="url(#glowCyan)"/>
<rect width="1000" height="344" rx="22" fill="url(#glowViolet)"/>
<text x="42" y="38" fill="#F8FAFC" font-family="${FONT_SANS}" font-size="16" font-weight="700">Tech Stack</text>
<text x="958" y="38" text-anchor="end" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5" letter-spacing="1.6">21 TOOLS · ALWAYS SHIPPING</text>
${lanes.map(renderLane).join("")}
</svg>`;

/* ============================================================
   5. 05-contributions.svg — Full-Year Heatmap + Animated Crane
   ============================================================ */
const yearWeeks = weeks.slice(-52);
const hCell = 12.5;
const hGap = 4;
const hPitch = hCell + hGap;
const hGridW = yearWeeks.length * hPitch - hGap;
const hStartX = Math.round((1000 - hGridW) / 2);
const hStartY = 200;

const yearColor = n => {
  if (n <= 0) return "#161F30";
  if (n < 3) return "#0E4B63";
  if (n < 6) return "#0EA5E9";
  if (n < 10) return "#A3E635";
  return "#F59E0B";
};

const monthLabels = [];
let prevMonth = "";
yearWeeks.forEach((w, wi) => {
  const firstDay = w?.contributionDays?.[0];
  if (!firstDay?.date) return;
  const m = new Date(`${firstDay.date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
  if (m !== prevMonth) {
    prevMonth = m;
    monthLabels.push(`<text x="${(hStartX + wi * hPitch).toFixed(1)}" y="${hStartY - 12}" fill="#64748B" font-family="${FONT_MONO}" font-size="10">${m}</text>`);
  }
});

const heatCells = yearWeeks.map((w, wi) => {
  const wDays = Array.isArray(w?.contributionDays) ? w.contributionDays : [];
  return wDays.map((d, di) => {
    const dt = new Date(`${d.date}T00:00:00Z`);
    const row = dt.getUTCDay();
    const x = (hStartX + wi * hPitch).toFixed(1);
    const y = (hStartY + row * hPitch).toFixed(1);
    const n = Number(d?.contributionCount ?? 0);
    return `<rect x="${x}" y="${y}" width="${hCell}" height="${hCell}" rx="3" fill="${yearColor(n)}"><title>${safe(d.date)}: ${n} contribution${n === 1 ? "" : "s"}</title></rect>`;
  }).join("");
}).join("");

const scannerEndX = (hStartX + Math.max(0, hGridW - 6)).toFixed(1);

const contribSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="366" viewBox="0 0 1000 366" role="img" aria-labelledby="t d">
<title id="t">Annual GitHub Contributions</title>
<desc id="d">${total} total contributions, current streak ${streak} days, longest streak ${longestStreak} days.</desc>
<defs>
  ${sharedDefs}
  <linearGradient id="scanBeam" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0%" stop-color="#FBBF24" stop-opacity="0.75"/>
    <stop offset="50%" stop-color="#22D3EE" stop-opacity="0.35"/>
    <stop offset="100%" stop-color="#22D3EE" stop-opacity="0"/>
  </linearGradient>
</defs>

<rect width="1000" height="366" rx="22" fill="url(#cardBg)" stroke="#1E293B" stroke-width="1"/>
<rect width="1000" height="366" rx="22" fill="url(#glowAmber)"/>
<rect width="1000" height="366" rx="22" fill="url(#glowCyan)"/>

<!-- Top 3 KPI Strip -->
<g font-family="${FONT_SANS}">
  <!-- Total Contributions -->
  <text x="175" y="66" text-anchor="middle" fill="#F8FAFC" font-size="38" font-weight="800">${total.toLocaleString("en-US")}</text>
  <text x="175" y="88" text-anchor="middle" fill="#CBD5E1" font-size="13" font-weight="600">Total Contributions</text>
  <text x="175" y="106" text-anchor="middle" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5">${safe(yearRange)}</text>

  <!-- Center Streak Ring -->
  <circle cx="500" cy="60" r="38" fill="none" stroke="#1E293B" stroke-width="4.5"/>
  <circle cx="500" cy="60" r="38" fill="none" stroke="#F59E0B" stroke-width="4.5" stroke-dasharray="195 45" stroke-linecap="round" filter="url(#softGlow)">
    <animateTransform attributeName="transform" type="rotate" from="0 500 60" to="360 500 60" dur="14s" repeatCount="indefinite"/>
  </circle>
  <circle cx="500" cy="22" r="5" fill="#FBBF24" filter="url(#softGlow)"/>
  <text x="500" y="71" text-anchor="middle" fill="#F8FAFC" font-size="30" font-weight="800">${streak}</text>
  <text x="500" y="116" text-anchor="middle" fill="#FBBF24" font-size="13" font-weight="700">Current Streak</text>
  <text x="500" y="133" text-anchor="middle" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5">${safe(streakRange)}</text>

  <!-- Longest Streak -->
  <text x="825" y="66" text-anchor="middle" fill="#F8FAFC" font-size="38" font-weight="800">${longestStreak}</text>
  <text x="825" y="88" text-anchor="middle" fill="#CBD5E1" font-size="13" font-weight="600">Longest Streak</text>
  <text x="825" y="106" text-anchor="middle" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5">consecutive days</text>
</g>

<!-- Full Year Grid Panel -->
<rect x="34" y="150" width="932" height="194" rx="16" fill="#090F1E" stroke="#1E293B" stroke-width="1"/>
<text x="58" y="176" fill="#E2E8F0" font-family="${FONT_SANS}" font-size="14" font-weight="700">contributions in the last year</text>

<!-- Day Labels -->
<g fill="#475569" font-family="${FONT_MONO}" font-size="9.5">
  <text x="${hStartX - 28}" y="${hStartY + 1 * hPitch + 10}">Mon</text>
  <text x="${hStartX - 28}" y="${hStartY + 3 * hPitch + 10}">Wed</text>
  <text x="${hStartX - 28}" y="${hStartY + 5 * hPitch + 10}">Fri</text>
</g>

${monthLabels.join("")}
${heatCells}

<!-- Animated Crane / Scanner Sweeping the Year -->
<g>
  <animateTransform attributeName="transform" type="translate" values="0 0; ${(Number(scannerEndX) - hStartX).toFixed(1)} 0; 0 0" dur="12s" repeatCount="indefinite"/>
  <rect x="${hStartX}" y="${hStartY - 2}" width="12" height="${7 * hPitch}" rx="4" fill="url(#scanBeam)" opacity="0.45"/>
  <rect x="${hStartX - 4}" y="${hStartY - 12}" width="20" height="7" rx="3.5" fill="#FBBF24" filter="url(#softGlow)"/>
</g>

<!-- Legend -->
<g transform="translate(806 326)">
  <text x="0" y="9" fill="#64748B" font-family="${FONT_MONO}" font-size="10">Less</text>
  <rect x="32" y="0" width="11" height="11" rx="2" fill="#161F30"/>
  <rect x="47" y="0" width="11" height="11" rx="2" fill="#0E4B63"/>
  <rect x="62" y="0" width="11" height="11" rx="2" fill="#0EA5E9"/>
  <rect x="77" y="0" width="11" height="11" rx="2" fill="#A3E635"/>
  <rect x="92" y="0" width="11" height="11" rx="2" fill="#F59E0B"/>
  <text x="110" y="9" fill="#64748B" font-family="${FONT_MONO}" font-size="10">More</text>
</g>
</svg>`;

/* ============================================================
   6. 06-activity-trophies.svg — Interactive Area Chart + Trophy Cabinet
   ============================================================ */
const chartDays = days.slice(-60);
const maxDayCount = Math.max(1, ...chartDays.map(d => Number(d?.contributionCount ?? 0)));
const cLeft = 64, cRight = 936, cTop = 86, cBottom = 200;
const cW = cRight - cLeft;
const cH = cBottom - cTop;

let peakIdx = 0;
let peakVal = 0;
const pts = chartDays.map((d, i) => {
  const n = Number(d?.contributionCount ?? 0);
  if (n >= peakVal) { peakVal = n; peakIdx = i; }
  const x = cLeft + (chartDays.length > 1 ? (i / (chartDays.length - 1)) * cW : cW / 2);
  const y = cBottom - (n / maxDayCount) * cH;
  return { x, y, n, date: d?.date || "" };
});

const linePath = pts.length > 0
  ? pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")
  : `M${cLeft},${cBottom} L${cRight},${cBottom}`;
const areaPath = pts.length > 0
  ? `${linePath} L${cRight},${cBottom} L${cLeft},${cBottom} Z`
  : `M${cLeft},${cBottom} L${cRight},${cBottom} Z`;
const peakPt = pts[peakIdx] || { x: cLeft + cW / 2, y: cBottom, n: 0, date: "" };
const peakDateLabel = formatShortDate(peakPt.date) || "Peak";

// Build animated SMIL scanner path values (works inside GitHub README <img>!).
const scanDur = "18s";
const scanXValues = pts.map(p => p.x.toFixed(1)).join(";");
const scanYValues = pts.map(p => p.y.toFixed(1)).join(";");
const scanKeyTimes = pts.length > 1
  ? pts.map((_, i) => (i / (pts.length - 1)).toFixed(4)).join(";")
  : "0";

// Live changing readout synced to scanner (shows Date + Contribution count as needle sweeps!).
const readoutLayers = pts.map((p, i) => {
  const tStart = pts.length > 1 ? i / (pts.length - 1) : 0;
  const tEnd = pts.length > 1 ? (i + 1) / (pts.length - 1) : 1;
  const opVals = i === 0
    ? `1;1;0;0`
    : i === pts.length - 1
      ? `0;0;1;1`
      : `0;0;1;1;0;0`;
  const opTimes = i === 0
    ? `0;${Math.min(0.9999, tEnd).toFixed(4)};${Math.min(1, tEnd + 0.0001).toFixed(4)};1`
    : i === pts.length - 1
      ? `0;${Math.max(0, tStart - 0.0001).toFixed(4)};${tStart.toFixed(4)};1`
      : `0;${Math.max(0, tStart - 0.0001).toFixed(4)};${tStart.toFixed(4)};${Math.min(0.9998, tEnd - 0.0001).toFixed(4)};${Math.min(0.9999, tEnd).toFixed(4)};1`;
  const label = `${formatShortDate(p.date)} · ${p.n} contrib${p.n === 1 ? "" : "s"}`;
  return `<text x="724" y="42" text-anchor="middle" fill="#22D3EE" font-family="${FONT_MONO}" font-size="11" font-weight="700" opacity="0">
    ${safe(label)}
    <animate attributeName="opacity" calcMode="discrete" values="${opVals}" keyTimes="${opTimes}" dur="${scanDur}" repeatCount="indefinite"/>
  </text>`;
}).join("");

// Real CSS :hover interactive columns + <title> tooltips (active when opened directly in a browser tab).
const sliceW = chartDays.length > 0 ? cW / chartDays.length : cW;
const hoverSlices = pts.map(p => {
  const rx = (p.x - sliceW / 2).toFixed(1);
  const tipX = Math.min(cRight - 134, Math.max(cLeft, p.x - 67)).toFixed(1);
  const tipY = Math.max(cTop - 30, p.y - 42).toFixed(1);
  const label = `${formatShortDate(p.date)}: ${p.n}`;
  return `<g class="day-pt">
    <title>${safe(p.date)}: ${p.n} contribution${p.n === 1 ? "" : "s"}</title>
    <rect x="${rx}" y="${cTop - 8}" width="${sliceW.toFixed(1)}" height="${cH + 16}" fill="transparent"/>
    <line class="hl" x1="${p.x.toFixed(1)}" y1="${cTop}" x2="${p.x.toFixed(1)}" y2="${cBottom}" stroke="#FBBF24" stroke-width="1.2" stroke-dasharray="3 3"/>
    <circle class="hl" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="#FBBF24" stroke="#090E1A" stroke-width="1.5"/>
    <g class="hl">
      <rect x="${tipX}" y="${tipY}" width="134" height="24" rx="12" fill="#0F172A" stroke="#FBBF24" stroke-width="1.1"/>
      <text x="${(Number(tipX) + 67).toFixed(1)}" y="${(Number(tipY) + 15.5).toFixed(1)}" text-anchor="middle" fill="#F8FAFC" font-family="${FONT_MONO}" font-size="10.5" font-weight="700">${safe(label)}</text>
    </g>
  </g>`;
}).join("");

const trophies = [
  { label: "Commits", value: `${total}`, raw: total, th: [25, 100, 250, 500] },
  { label: "Best Streak", value: `${longestStreak}d`, raw: longestStreak, th: [3, 7, 14, 30] },
  { label: "Active Weeks", value: `${activeWeeks}w`, raw: activeWeeks, th: [4, 12, 24, 40] },
  { label: "Repositories", value: `${repoCount}`, raw: repoCount, th: [3, 8, 15, 30] },
  { label: "Dev Level", value: `Lv.${level}`, raw: level, th: [2, 5, 10, 20] },
  { label: "Pet Tier", value: pet.stage, raw: pet.tier, th: [1, 2, 3, 4] }
];

const trophyCards = trophies.map((t, i) => {
  const tier = getTrophyTier(t.raw, t.th);
  const cx = 114 + i * 154;
  return `<g transform="translate(${cx} 274)">
    <ellipse cx="0" cy="108" rx="44" ry="8" fill="${tier.glow}" opacity="0.22" filter="url(#softGlow)"/>
    <g>
      <path d="M-24,26 C-34,26 -34,44 -20,46" fill="none" stroke="${tier.color}" stroke-width="3" stroke-linecap="round"/>
      <path d="M24,26 C34,26 34,44 20,46" fill="none" stroke="${tier.color}" stroke-width="3" stroke-linecap="round"/>
      <path d="M-24,18 L24,18 L18,52 C14,66 -14,66 -18,52 Z" fill="${tier.color}" stroke="#FFFFFF" stroke-opacity="0.3" stroke-width="1"/>
      <rect x="-5" y="62" width="10" height="16" rx="2" fill="${tier.color}"/>
      <rect x="-19" y="78" width="38" height="9" rx="3" fill="${tier.color}" opacity="0.9"/>
      <text x="0" y="46" text-anchor="middle" fill="#090E1A" font-family="${FONT_MONO}" font-size="14" font-weight="800">${tier.rank}</text>
    </g>
    <text x="0" y="108" text-anchor="middle" fill="#F8FAFC" font-family="${FONT_SANS}" font-size="12.5" font-weight="700">${safe(t.value)}</text>
    <text x="0" y="124" text-anchor="middle" fill="#64748B" font-family="${FONT_MONO}" font-size="10">${safe(t.label)}</text>
  </g>`;
}).join("");

const activityTrophiesSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="436" viewBox="0 0 1000 436" role="img" aria-labelledby="t d">
<title id="t">Contribution Activity and Trophy Cabinet</title>
<desc id="d">Last 60 days contribution activity peaks (live scanner + hover tooltips) and real-data trophy cabinet.</desc>
<style>
  .day-pt .hl { opacity: 0; pointer-events: none; transition: opacity 0.12s ease; }
  .day-pt:hover .hl { opacity: 1; }
</style>
<defs>
  ${sharedDefs}
  <linearGradient id="peakArea" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0%" stop-color="#F59E0B" stop-opacity="0.88"/>
    <stop offset="55%" stop-color="#F97316" stop-opacity="0.38"/>
    <stop offset="100%" stop-color="#8B5CF6" stop-opacity="0.04"/>
  </linearGradient>
  <linearGradient id="peakStroke" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0%" stop-color="#22D3EE"/>
    <stop offset="50%" stop-color="#FBBF24"/>
    <stop offset="100%" stop-color="#A78BFA"/>
  </linearGradient>
</defs>

<rect width="1000" height="436" rx="22" fill="url(#cardBg)" stroke="#1E293B" stroke-width="1"/>
<rect width="1000" height="436" rx="22" fill="url(#glowAmber)"/>
<rect width="1000" height="436" rx="22" fill="url(#glowViolet)"/>

<!-- Top Header (Cleanly spaced — ZERO overlap with Peak badge!) -->
<text x="42" y="42" fill="#F8FAFC" font-family="${FONT_SANS}" font-size="16" font-weight="700">Contribution Activity</text>
<text x="220" y="41" fill="#64748B" font-family="${FONT_MONO}" font-size="10.5">LAST ${chartDays.length} DAYS · PEAK ${peakPt.n} (${safe(peakDateLabel)})</text>

<!-- Live Auto-Updating Readout Pill (works inside README <img>!) -->
<rect x="628" y="24" width="192" height="28" rx="14" fill="#0B1628" stroke="#22D3EE" stroke-opacity="0.65" stroke-width="1"/>
${readoutLayers}

<!-- Open Hover Mode Pill -->
<rect x="832" y="24" width="126" height="28" rx="14" fill="#151E32" stroke="#1E293B" stroke-width="1"/>
<text x="895" y="42" text-anchor="middle" fill="#94A3B8" font-family="${FONT_MONO}" font-size="10">HOVER MODE ↗</text>

<!-- Gridlines -->
<line x1="${cLeft}" y1="${cTop}" x2="${cRight}" y2="${cTop}" stroke="#1E293B" stroke-dasharray="3 5"/>
<line x1="${cLeft}" y1="${Math.round((cTop + cBottom) / 2)}" x2="${cRight}" y2="${Math.round((cTop + cBottom) / 2)}" stroke="#1E293B" stroke-dasharray="3 5"/>
<line x1="${cLeft}" y1="${cBottom}" x2="${cRight}" y2="${cBottom}" stroke="#334155" stroke-width="1.2"/>

<!-- Area & Stroke -->
<path d="${areaPath}" fill="url(#peakArea)"/>
<path d="${linePath}" fill="none" stroke="url(#peakStroke)" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round"/>

<!-- Peak Dot -->
<circle cx="${peakPt.x.toFixed(1)}" cy="${peakPt.y.toFixed(1)}" r="4.5" fill="#FBBF24" filter="url(#softGlow)">
  <animate attributeName="r" values="4;7;4" dur="2.4s" repeatCount="indefinite"/>
</circle>

<!-- Animated Live Scanner Needle + Dot synced with top readout pill -->
<line x1="${cLeft}" y1="${cTop}" x2="${cLeft}" y2="${cBottom}" stroke="#22D3EE" stroke-width="1.3" stroke-opacity="0.7" stroke-dasharray="3 3">
  <animate attributeName="x1" values="${scanXValues}" keyTimes="${scanKeyTimes}" dur="${scanDur}" repeatCount="indefinite"/>
  <animate attributeName="x2" values="${scanXValues}" keyTimes="${scanKeyTimes}" dur="${scanDur}" repeatCount="indefinite"/>
</line>
<circle cx="${cLeft}" cy="${cBottom}" r="5.5" fill="#22D3EE" stroke="#050811" stroke-width="1.8" filter="url(#softGlow)">
  <animate attributeName="cx" values="${scanXValues}" keyTimes="${scanKeyTimes}" dur="${scanDur}" repeatCount="indefinite"/>
  <animate attributeName="cy" values="${scanYValues}" keyTimes="${scanKeyTimes}" dur="${scanDur}" repeatCount="indefinite"/>
</circle>

<!-- Interactive Hover Slices (active when opened in a browser tab) -->
${hoverSlices}

<!-- Date axis ticks -->
<text x="${cLeft}" y="${cBottom + 18}" fill="#64748B" font-family="${FONT_MONO}" font-size="10">${safe(formatShortDate(chartDays[0]?.date))}</text>
<text x="${Math.round((cLeft + cRight) / 2)}" y="${cBottom + 18}" text-anchor="middle" fill="#64748B" font-family="${FONT_MONO}" font-size="10">${safe(formatShortDate(chartDays[Math.floor(chartDays.length / 2)]?.date))}</text>
<text x="${cRight}" y="${cBottom + 18}" text-anchor="end" fill="#64748B" font-family="${FONT_MONO}" font-size="10">${safe(formatShortDate(chartDays[chartDays.length - 1]?.date))}</text>

<!-- Bottom Half: Trophy Cabinet -->
<line x1="42" y1="238" x2="958" y2="238" stroke="#1E293B" stroke-width="1"/>
<text x="42" y="268" fill="#F8FAFC" font-family="${FONT_SANS}" font-size="15.5" font-weight="700">Trophy Cabinet</text>
<text x="958" y="268" text-anchor="end" fill="#64748B" font-family="${FONT_MONO}" font-size="10" letter-spacing="1.4">RANKED FROM LIVE DATA · D → S</text>
${trophyCards}
</svg>`;

/* ============================================================
   7. Clickable Animated Featured Project Cards (2 x 3 Grid)
   ============================================================ */
const renderProjectIcon = (type, accent, accent2) => {
  switch (type) {
    case "cortex":
      return `<rect x="0" y="0" width="44" height="44" rx="12" fill="#0B1628" stroke="${accent}" stroke-opacity="0.55" stroke-width="1.2"/>
        <path d="M16 15 L9 22 L16 29" fill="none" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M28 15 L35 22 L28 29" fill="none" stroke="${accent2}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        <line x1="24" y1="13" x2="20" y2="31" stroke="#E2E8F0" stroke-width="2" stroke-linecap="round">
          <animate attributeName="opacity" values="0.45;1;0.45" dur="2.2s" repeatCount="indefinite"/>
        </line>`;
    case "omniai":
      return `<rect x="0" y="0" width="44" height="44" rx="12" fill="#13102B" stroke="${accent}" stroke-opacity="0.55" stroke-width="1.2"/>
        <line x1="12" y1="14" x2="31" y2="22" stroke="${accent}" stroke-width="1.6" stroke-opacity="0.65"/>
        <line x1="12" y1="30" x2="31" y2="22" stroke="${accent2}" stroke-width="1.6" stroke-opacity="0.65"/>
        <circle cx="12" cy="14" r="4.2" fill="${accent}"><animate attributeName="r" values="3.6;5;3.6" dur="2.4s" repeatCount="indefinite"/></circle>
        <circle cx="12" cy="30" r="4.2" fill="${accent2}"><animate attributeName="r" values="5;3.6;5" dur="2.4s" repeatCount="indefinite"/></circle>
        <circle cx="31" cy="22" r="5" fill="#F8FAFC" filter="url(#softGlow)"><animate attributeName="opacity" values="0.7;1;0.7" dur="1.8s" repeatCount="indefinite"/></circle>`;
    case "docverify":
      return `<rect x="0" y="0" width="44" height="44" rx="12" fill="#16140A" stroke="${accent}" stroke-opacity="0.55" stroke-width="1.2"/>
        <rect x="12" y="9" width="20" height="26" rx="3.5" fill="none" stroke="${accent}" stroke-width="1.8"/>
        <line x1="16" y1="16" x2="28" y2="16" stroke="#CBD5E1" stroke-width="1.6" stroke-linecap="round"/>
        <line x1="16" y1="22" x2="25" y2="22" stroke="#CBD5E1" stroke-width="1.6" stroke-linecap="round"/>
        <line x1="16" y1="28" x2="22" y2="28" stroke="${accent2}" stroke-width="1.8" stroke-linecap="round"/>
        <line x1="10" y1="12" x2="34" y2="12" stroke="${accent2}" stroke-width="2" stroke-linecap="round" opacity="0.9">
          <animate attributeName="y1" values="12;32;12" dur="2.8s" repeatCount="indefinite"/>
          <animate attributeName="y2" values="12;32;12" dur="2.8s" repeatCount="indefinite"/>
        </line>`;
    case "portfolio":
      return `<rect x="0" y="0" width="44" height="44" rx="12" fill="#0B1628" stroke="${accent}" stroke-opacity="0.55" stroke-width="1.2"/>
        <rect x="8" y="11" width="28" height="22" rx="4" fill="none" stroke="${accent}" stroke-width="1.7"/>
        <line x1="8" y1="18" x2="36" y2="18" stroke="${accent}" stroke-width="1.2" stroke-opacity="0.6"/>
        <circle cx="13" cy="14.5" r="1.4" fill="#FB7185"/>
        <circle cx="17.5" cy="14.5" r="1.4" fill="#FBBF24"/>
        <circle cx="22" cy="14.5" r="1.4" fill="#34D399"/>
        <rect x="13" y="22" width="12" height="3" rx="1.5" fill="${accent2}">
          <animate attributeName="width" values="8;16;8" dur="2.8s" repeatCount="indefinite"/>
        </rect>
        <rect x="13" y="27.5" width="18" height="2.4" rx="1.2" fill="#475569"/>`;
    case "javadsa":
      return `<rect x="0" y="0" width="44" height="44" rx="12" fill="#18100C" stroke="${accent}" stroke-opacity="0.55" stroke-width="1.2"/>
        <line x1="22" y1="12" x2="13" y2="29" stroke="#64748B" stroke-width="1.6"/>
        <line x1="22" y1="12" x2="31" y2="29" stroke="#64748B" stroke-width="1.6"/>
        <circle cx="22" cy="12" r="4.5" fill="${accent}"><animate attributeName="opacity" values="0.65;1;0.65" dur="2.1s" repeatCount="indefinite"/></circle>
        <circle cx="13" cy="29" r="4" fill="${accent2}"><animate attributeName="opacity" values="1;0.55;1" dur="2.1s" repeatCount="indefinite"/></circle>
        <circle cx="31" cy="29" r="4" fill="#FBBF24"><animate attributeName="opacity" values="0.55;1;0.55" dur="2.1s" repeatCount="indefinite"/></circle>`;
    default:
      return `<rect x="0" y="0" width="44" height="44" rx="12" fill="#091916" stroke="${accent}" stroke-opacity="0.55" stroke-width="1.2"/>
        <polygon points="22,10 34,16 22,22 10,16" fill="none" stroke="${accent}" stroke-width="1.8" stroke-linejoin="round">
          <animate attributeName="stroke-opacity" values="0.4;1;0.4" dur="2.4s" repeatCount="indefinite"/>
        </polygon>
        <polyline points="10,22 22,28 34,22" fill="none" stroke="${accent2}" stroke-width="1.8" stroke-linejoin="round">
          <animate attributeName="stroke-opacity" values="0.8;0.35;0.8" dur="2.4s" repeatCount="indefinite"/>
        </polyline>
        <polyline points="10,28 22,34 34,28" fill="none" stroke="#94A3B8" stroke-width="1.8" stroke-linejoin="round"/>`;
  }
};

const renderProjectCard = (cfg, index) => {
  const id = `p${index}`;
  const pillsSvg = cfg.tags.reduce((acc, tag) => {
    const w = Math.max(58, tag.length * 7.2 + 22);
    const el = `<rect x="${acc.x}" y="0" width="${w.toFixed(1)}" height="24" rx="12" fill="#111A2E" stroke="${cfg.accent}" stroke-opacity="0.38" stroke-width="1"/>
      <text x="${(acc.x + w / 2).toFixed(1)}" y="15.5" text-anchor="middle" fill="#E2E8F0" font-family="${FONT_MONO}" font-size="10.2" font-weight="600">${safe(tag)}</text>`;
    return { x: acc.x + w + 8, html: acc.html + el };
  }, { x: 0, html: "" }).html;

  const descLines = cfg.lines.map((line, li) =>
    `<text x="26" y="${120 + li * 20}" fill="#CBD5E1" font-family="${FONT_SANS}" font-size="13.2">${safe(line)}</text>`
  ).join("");

  const dur = (4.6 + index * 0.5).toFixed(1);

  const ctaText = cfg.cta || "OPEN REPO ↗";
  const ctaW = ctaText.length > 12 ? 142 : 128;
  const ctaX = 466 - ctaW;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="490" height="224" viewBox="0 0 490 224" role="img" aria-labelledby="${id}t ${id}d">
<title id="${id}t">${safe(cfg.title)}</title>
<desc id="${id}d">${safe(cfg.lines.join(" "))}</desc>
<defs>
  <linearGradient id="${id}bg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0%" stop-color="#070C18"/>
    <stop offset="100%" stop-color="#0D1426"/>
  </linearGradient>
  <radialGradient id="${id}glow" cx="12%" cy="14%" r="65%">
    <stop offset="0%" stop-color="${cfg.accent}" stop-opacity="0.18"/>
    <stop offset="100%" stop-color="${cfg.accent}" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="${id}bar" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0%" stop-color="${cfg.accent}" stop-opacity="0"/>
    <stop offset="50%" stop-color="${cfg.accent}" stop-opacity="1"/>
    <stop offset="100%" stop-color="${cfg.accent2}" stop-opacity="0"/>
  </linearGradient>
  <filter id="softGlow" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="3.5" result="b"/>
    <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <clipPath id="${id}clip"><rect width="490" height="224" rx="18"/></clipPath>
</defs>

<g clip-path="url(#${id}clip)">
  <rect width="490" height="224" rx="18" fill="url(#${id}bg)" stroke="#1E293B" stroke-width="1.2"/>
  <rect width="490" height="224" rx="18" fill="url(#${id}glow)"/>

  <!-- Animated accent energy bar along top edge -->
  <rect x="-180" y="0" width="180" height="2.6" fill="url(#${id}bar)">
    <animate attributeName="x" values="-180;490" dur="${dur}s" repeatCount="indefinite"/>
  </rect>

  <!-- Corner header: Icon + Title + Category -->
  <g transform="translate(24 26)">
    ${renderProjectIcon(cfg.icon, cfg.accent, cfg.accent2)}
  </g>
  <text x="82" y="45" fill="#F8FAFC" font-family="${FONT_SANS}" font-size="17" font-weight="700" letter-spacing="-0.2">${safe(cfg.title)}</text>
  <circle cx="87" cy="61" r="3.2" fill="${cfg.accent}">
    <animate attributeName="opacity" values="0.35;1;0.35" dur="2.3s" repeatCount="indefinite"/>
  </circle>
  <text x="96" y="65" fill="${cfg.accent}" font-family="${FONT_MONO}" font-size="10" font-weight="600" letter-spacing="1.2">${safe(cfg.badge)}</text>

  <!-- Divider -->
  <line x1="24" y1="88" x2="466" y2="88" stroke="#18233A" stroke-width="1"/>

  <!-- Description lines -->
  ${descLines}

  <!-- Tech pills -->
  <g transform="translate(24 166)">
    ${pillsSvg}
  </g>

  <!-- Footer CTA pill -->
  <text x="26" y="206" fill="#64748B" font-family="${FONT_MONO}" font-size="${cfg.repoLabel.length > 42 ? "8.8" : "10"}">${safe(cfg.repoLabel)}</text>
  <g transform="translate(${ctaX} 190)">
    <rect width="${ctaW}" height="24" rx="12" fill="#0F1B33" stroke="${cfg.accent}" stroke-opacity="0.65" stroke-width="1"/>
    <text x="${ctaW / 2}" y="15.5" text-anchor="middle" fill="${cfg.accent}" font-family="${FONT_MONO}" font-size="10" font-weight="700">${safe(ctaText)}</text>
  </g>

  <!-- Subtle outer frame highlight -->
  <rect x="0.6" y="0.6" width="488.8" height="222.8" rx="17.5" fill="none" stroke="${cfg.accent}" stroke-opacity="0.22" stroke-width="1"/>
</g>
</svg>`;
};

const projectCards = [
  {
    file: "project-cortex.svg",
    icon: "cortex",
    title: "Cortex Code Platform",
    badge: "COLLABORATIVE · CLOUD SANDBOX",
    accent: "#22D3EE",
    accent2: "#F59E0B",
    lines: [
      "Universal cloud dev ecosystem with a 16-language sandbox,",
      "Gemini AI Auto-Fix, step-debugging & coding arena."
    ],
    tags: ["Cloud Sandbox", "Gemini AI", "16 Langs"],
    repoLabel: "cortex-code-platform-staging.cortexbuild1.workers.dev",
    cta: "OPEN WEBSITE ↗"
  },
  {
    file: "project-omniai.svg",
    icon: "omniai",
    title: "OmniAI",
    badge: "MULTI-MODEL AI AGENT",
    accent: "#A78BFA",
    accent2: "#22D3EE",
    lines: [
      "Unified multi-LLM chatbot with side-by-side model",
      "comparison and intelligent prompt routing."
    ],
    tags: ["React", "FastAPI", "Multi-LLM"],
    repoLabel: "omniai.aniket-agr2007.workers.dev",
    cta: "OPEN WEBSITE ↗"
  },
  {
    file: "project-docverify.svg",
    icon: "docverify",
    title: "AI Document Verification",
    badge: "AI AUTOMATION · PYTHON",
    accent: "#FBBF24",
    accent2: "#10B981",
    lines: [
      "Python-based automated verification pipeline applying",
      "AI workflows to streamline document checks."
    ],
    tags: ["Python", "AI Automation", "Pipeline"],
    repoLabel: "Aniketagr07/AI_Automated_Document-Verification"
  },
  {
    file: "project-portfolio.svg",
    icon: "portfolio",
    title: "Personal Portfolio",
    badge: "WEB ENGINEERING",
    accent: "#38BDF8",
    accent2: "#A78BFA",
    lines: [
      "Personal developer portfolio showcasing featured",
      "projects, core skills, and engineering background."
    ],
    tags: ["HTML", "CSS", "JavaScript"],
    repoLabel: "aniketagr07.github.io/Portfolio",
    cta: "OPEN WEBSITE ↗"
  },
  {
    file: "project-javadsa.svg",
    icon: "javadsa",
    title: "Java & DSA Journey",
    badge: "CORE CS · PROBLEM SOLVING",
    accent: "#F97316",
    accent2: "#22D3EE",
    lines: [
      "Structured Java, OOP, collections, multithreading,",
      "file handling, DSA & coding challenge log."
    ],
    tags: ["Java", "OOP", "DSA"],
    repoLabel: "Aniketagr07/Java-and-DSA-Journey"
  },
  {
    file: "project-fullstack.svg",
    icon: "fullstack",
    title: "Full-Stack Journey",
    badge: "ENGINEERING LOG · WEB & APIS",
    accent: "#10B981",
    accent2: "#22D3EE",
    lines: [
      "End-to-end web path across React, Node.js, Express,",
      "databases, APIs, auth & cloud deployment."
    ],
    tags: ["React", "Node.js", "Express"],
    repoLabel: "Aniketagr07/Full-Stack-Journey"
  }
];

await mkdir("dist", { recursive: true });
await Promise.all([
  writeFile("dist/01-hero.svg", heroSvg, "utf8"),
  writeFile("dist/02-about.svg", aboutSvg, "utf8"),
  writeFile("dist/03-dashboard.svg", dashboardSvg, "utf8"),
  writeFile("dist/04-stack.svg", stackSvg, "utf8"),
  writeFile("dist/05-contributions.svg", contribSvg, "utf8"),
  writeFile("dist/06-activity-trophies.svg", activityTrophiesSvg, "utf8"),
  writeFile("dist/dashboard.svg", dashboardSvg, "utf8"),
  writeFile("dist/hero.svg", heroSvg, "utf8"),
  ...projectCards.map((cfg, i) => writeFile(`dist/${cfg.file}`, renderProjectCard(cfg, i), "utf8"))
]);

console.log(`Generated full 6-card suite + 6 interactive project cards (${source}): ${total} contributions, ${streak}d streak (best ${longestStreak}d), ${followers} followers, ${repoCount} repos, avatar=${avatarUri ? "embedded" : "monogram"}, pet=${pet.stage}`);
