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
  else if (i === days.length - 1) continue; // today may not have a contribution yet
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
const xpBarWidth = Math.max(0, Math.min(270, (270 * xp) / 50));

const petMood =
  streak >= 7 ? "ON FIRE!" :
  streak >= 3 ? "GROWING STRONG" :
  total > 0 ? "HAPPY TO CODE" :
  "READY TO CODE";

const petMouthPath =
  streak >= 7 ? "M483 236 Q500 256 517 236 Z" :
  streak >= 3 ? "M484 237 Q500 252 516 237" :
  total > 0 ? "M486 238 Q500 250 514 238" :
  "M488 241 Q500 245 512 241";

const petMouthFill = streak >= 7 ? "#082F49" : "none";
const safe = s => String(s).replace(/[&<>"']/g, c => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;"
}[c]));

const width = 1000, height = 510;
const cell = 13, gap = 4, startX = 58, startY = 365;
const recent = days.slice(-91);
const grid = recent.map((d, i) => {
  const x = startX + (i % 13) * (cell + gap);
  const y = startY + Math.floor(i / 13) * (cell + gap);
  const n = Number(d?.contributionCount ?? 0);
  const dateLabel = safe(d?.date ?? "unknown");
  const fill = n === 0 ? "#172638" : n < 3 ? "#155E75" : n < 6 ? "#0E7490" : n < 10 ? "#0EA5E9" : "#7DD3FC";
  return `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="3" fill="${fill}"><title>${dateLabel}: ${n} contribution${n === 1 ? "" : "s"}</title></rect>`;
}).join("");

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc">
<title id="title">${safe(username)} developer dashboard</title>
<desc id="desc">A Code Pet dashboard showing ${total} contributions, a ${streak} day streak, level ${level}, and contribution activity.</desc>
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#07111F"/><stop offset="1" stop-color="#102B45"/></linearGradient>
  <linearGradient id="orb" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#BAE6FD"/><stop offset="1" stop-color="#0EA5E9"/></linearGradient>
  <filter id="glow"><feGaussianBlur stdDeviation="12" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
</defs>
<rect width="1000" height="510" rx="28" fill="#050B13"/>
<rect x="18" y="18" width="964" height="474" rx="23" fill="url(#bg)" stroke="#1E4967"/>
<text x="48" y="58" fill="#A5F3FC" font-family="monospace" font-size="17" letter-spacing="3">CODE PET · @${safe(username.toUpperCase())}</text>
<rect x="805" y="34" width="145" height="38" rx="19" fill="#064E3B"/>
<text x="877" y="59" text-anchor="middle" fill="#A7F3D0" font-family="monospace" font-size="14">STREAK ${streak}D</text>

<!-- floating stars -->
<g fill="#BAE6FD">
  <circle cx="210" cy="112" r="3" opacity="0.7"><animate attributeName="opacity" values="0.3;0.9;0.3" dur="3.4s" repeatCount="indefinite"/></circle>
  <circle cx="760" cy="105" r="3" opacity="0.7"><animate attributeName="opacity" values="0.8;0.2;0.8" dur="4.1s" repeatCount="indefinite"/></circle>
  <circle cx="835" cy="180" r="2" opacity="0.6"><animate attributeName="opacity" values="0.2;0.8;0.2" dur="2.9s" repeatCount="indefinite"/></circle>
  <circle cx="160" cy="235" r="2" opacity="0.6"><animate attributeName="opacity" values="0.7;0.2;0.7" dur="3.7s" repeatCount="indefinite"/></circle>
  <circle cx="710" cy="255" r="3" opacity="0.7"><animate attributeName="opacity" values="0.3;0.85;0.3" dur="4.5s" repeatCount="indefinite"/></circle>
  <circle cx="300" cy="290" r="2" opacity="0.5"><animate attributeName="opacity" values="0.6;0.2;0.6" dur="3.2s" repeatCount="indefinite"/></circle>
</g>

<!-- animated pet -->
<ellipse cx="500" cy="295" rx="78" ry="13" fill="#020617" opacity="0.65">
  <animate attributeName="rx" values="78;66;78" dur="3s" repeatCount="indefinite"/>
  <animate attributeName="opacity" values="0.65;0.42;0.65" dur="3s" repeatCount="indefinite"/>
</ellipse>
<g>
  <animateTransform attributeName="transform" type="translate" values="0 0; 0 -10; 0 0" dur="3s" repeatCount="indefinite"/>
  <g filter="url(#glow)">
    <circle cx="500" cy="218" r="65" fill="url(#orb)" stroke="#7DD3FC" stroke-width="2"/>
  </g>
  <ellipse cx="478" cy="207" rx="9" ry="12" fill="#082F49">
    <animate attributeName="ry" values="12;12;1;12;12" keyTimes="0;0.90;0.94;0.98;1" dur="4s" repeatCount="indefinite"/>
  </ellipse>
  <ellipse cx="522" cy="207" rx="9" ry="12" fill="#082F49">
    <animate attributeName="ry" values="12;12;1;12;12" keyTimes="0;0.90;0.94;0.98;1" dur="4s" repeatCount="indefinite"/>
  </ellipse>
  <circle cx="481" cy="204" r="3" fill="white"/>
  <circle cx="525" cy="204" r="3" fill="white"/>
  <path d="${petMouthPath}" fill="${petMouthFill}" stroke="#082F49" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="458" cy="230" r="7" fill="#F9A8D4" opacity="0.75"/>
  <circle cx="542" cy="230" r="7" fill="#F9A8D4" opacity="0.75"/>
  <path d="M472 153 L485 135 L500 151 L515 135 L528 153" fill="#FDE68A" stroke="#FCD34D" stroke-width="2"/>
  <circle cx="452" cy="188" r="5" fill="#FDE68A"/>
  <circle cx="548" cy="188" r="5" fill="#FDE68A"/>
</g>
<text x="500" y="326" text-anchor="middle" fill="#BAE6FD" font-family="monospace" font-size="14" letter-spacing="2">${safe(petMood)}</text>

<text x="55" y="355" fill="#E2E8F0" font-family="Arial,sans-serif" font-size="20" font-weight="bold">RECENT CONTRIBUTIONS</text>
${grid}
<text x="55" y="468" fill="#94A3B8" font-family="monospace" font-size="13">LAST ${recent.length} DAYS · HOVER OVER A TILE FOR DETAILS</text>

<g transform="translate(650 350)">
  <text x="0" y="0" fill="#94A3B8" font-family="monospace" font-size="13">ANNUAL CONTRIBUTIONS</text>
  <text x="0" y="48" fill="#F8FAFC" font-family="Arial,sans-serif" font-size="42" font-weight="bold">${total.toLocaleString("en-US")}</text>
  <text x="0" y="78" fill="#94A3B8" font-family="Arial,sans-serif" font-size="15">${activeWeeks} active weeks · ${repoCount} public repositories</text>
  <text x="0" y="122" fill="#94A3B8" font-family="monospace" font-size="13">LEVEL ${level} · ${xp}/50 XP</text>
  <rect x="0" y="139" width="270" height="13" rx="7" fill="#1E293B"/>
  <rect x="0" y="139" width="${xpBarWidth}" height="13" rx="7" fill="#38BDF8">
    <animate attributeName="width" from="0" to="${xpBarWidth}" dur="1.4s" fill="freeze"/>
  </rect>
  <text x="0" y="180" fill="#7DD3FC" font-family="Arial,sans-serif" font-size="14">${nextLevel} XP TO NEXT LEVEL</text>
</g>
</svg>`;

await mkdir("dist", { recursive: true });
await writeFile("dist/dashboard.svg", svg, "utf8");
console.log(`Generated dashboard (${source}): ${total} contributions, ${streak} day streak, level ${level}`);
