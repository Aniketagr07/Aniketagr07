const username = process.env.GH_USERNAME || "Aniketagr07";
const token = process.env.GH_TOKEN;

if (!token) throw new Error("GH_TOKEN is required.");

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
    repositories(ownerAffiliations: OWNER, first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) {
      totalCount
    }
  }
}`;

const response = await fetch("https://api.github.com/graphql", {
  method: "POST",
  headers: {
    "Authorization": `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": "github-profile-dashboard"
  },
  body: JSON.stringify({ query, variables: { login: username } })
});

if (!response.ok) throw new Error(`GitHub API returned ${response.status}: ${await response.text()}`);
const payload = await response.json();
if (payload.errors?.length) throw new Error(payload.errors.map(e => e.message).join("; "));

const user = payload.data?.user;
if (!user) throw new Error(`GitHub user ${username} was not found.`);

const calendar = user.contributionsCollection.contributionCalendar;
const days = calendar.weeks.flatMap(w => w.contributionDays);
const total = calendar.totalContributions;

// Calculate current streak from the most recent contribution day.
let streak = 0;
for (let i = days.length - 1; i >= 0; i--) {
  if (days[i].contributionCount > 0) streak++;
  else if (i === days.length - 1) continue; // today may not have a contribution yet
  else break;
}
const activeWeeks = calendar.weeks.filter(w => w.contributionDays.some(d => d.contributionCount > 0)).length;
const level = Math.max(1, Math.floor(total / 50) + 1);
const xp = total % 50;
const nextLevel = 50 - xp;
const petMood = streak >= 7 ? "ON FIRE!" : streak >= 3 ? "GROWING STRONG" : total > 0 ? "HAPPY TO CODE" : "READY TO CODE";
const safe = s => String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&apos;" }[c]));

const width = 1000, height = 510;
const cell = 13, gap = 4, startX = 58, startY = 365;
const recent = days.slice(-91);
const grid = recent.map((d, i) => {
  const x = startX + (i % 13) * (cell + gap);
  const y = startY + Math.floor(i / 13) * (cell + gap);
  const n = d.contributionCount;
  const fill = n === 0 ? "#172638" : n < 3 ? "#155E75" : n < 6 ? "#0E7490" : n < 10 ? "#0EA5E9" : "#7DD3FC";
  return `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="3" fill="${fill}"><title>${safe(d.date)}: ${n} contributions</title></rect>`;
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
<g fill="#BAE6FD" opacity=".7">
  <circle cx="210" cy="112" r="3"/><circle cx="760" cy="105" r="3"/><circle cx="835" cy="180" r="2"/>
  <circle cx="160" cy="235" r="2"/><circle cx="710" cy="255" r="3"/><circle cx="300" cy="290" r="2"/>
</g>

<!-- animated pet -->
<ellipse cx="500" cy="295" rx="78" ry="13" fill="#020617" opacity=".65"/>
<g filter="url(#glow)">
  <circle cx="500" cy="218" r="65" fill="url(#orb)" stroke="#7DD3FC" stroke-width="2">
    <animate attributeName="cy" values="218;207;218" dur="3s" repeatCount="indefinite"/>
  </circle>
</g>
<g>
  <ellipse cx="478" cy="207" rx="9" ry="12" fill="#082F49"><animate attributeName="ry" values="12;1;12" keyTimes="0;0.08;0.16" dur="4s" repeatCount="indefinite"/></ellipse>
  <ellipse cx="522" cy="207" rx="9" ry="12" fill="#082F49"><animate attributeName="ry" values="12;1;12" keyTimes="0;0.08;0.16" dur="4s" repeatCount="indefinite"/></ellipse>
  <circle cx="481" cy="204" r="3" fill="white"/><circle cx="525" cy="204" r="3" fill="white"/>
  <path d="M486 238 Q500 250 514 238" fill="none" stroke="#082F49" stroke-width="4" stroke-linecap="round"/>
  <circle cx="458" cy="230" r="7" fill="#F9A8D4" opacity=".75"/><circle cx="542" cy="230" r="7" fill="#F9A8D4" opacity=".75"/>
  <path d="M472 153 L485 135 L500 151 L515 135 L528 153" fill="#FDE68A" stroke="#FCD34D" stroke-width="2"/>
  <circle cx="452" cy="188" r="5" fill="#FDE68A"/><circle cx="548" cy="188" r="5" fill="#FDE68A"/>
</g>
<text x="500" y="326" text-anchor="middle" fill="#BAE6FD" font-family="monospace" font-size="14" letter-spacing="2">${petMood}</text>

<text x="55" y="355" fill="#E2E8F0" font-family="Arial,sans-serif" font-size="20" font-weight="bold">RECENT CONTRIBUTIONS</text>
${grid}
<text x="55" y="468" fill="#94A3B8" font-family="monospace" font-size="13">LAST 91 DAYS · HOVER OVER A TILE FOR DETAILS</text>

<g transform="translate(650 350)">
  <text x="0" y="0" fill="#94A3B8" font-family="monospace" font-size="13">ANNUAL CONTRIBUTIONS</text>
  <text x="0" y="48" fill="#F8FAFC" font-family="Arial,sans-serif" font-size="42" font-weight="bold">${total.toLocaleString("en-US")}</text>
  <text x="0" y="78" fill="#94A3B8" font-family="Arial,sans-serif" font-size="15">${activeWeeks} active weeks · ${user.repositories.totalCount} public & owned repositories</text>
  <text x="0" y="122" fill="#94A3B8" font-family="monospace" font-size="13">LEVEL ${level} · ${xp}/50 XP</text>
  <rect x="0" y="139" width="270" height="13" rx="7" fill="#1E293B"/>
  <rect x="0" y="139" width="${270 * xp / 50}" height="13" rx="7" fill="#38BDF8">
    <animate attributeName="width" from="0" to="${270 * xp / 50}" dur="1.4s" fill="freeze"/>
  </rect>
  <text x="0" y="180" fill="#7DD3FC" font-family="Arial,sans-serif" font-size="14">${nextLevel} XP TO NEXT LEVEL</text>
</g>
</svg>`;

await import("node:fs/promises").then(fs => fs.mkdir("dist", { recursive: true }));
await import("node:fs/promises").then(fs => fs.writeFile("dist/dashboard.svg", svg));
console.log(`Generated dashboard: ${total} contributions, ${streak} day streak, level ${level}`);
