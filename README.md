# DreamTales — AI Story Creator

Scene-by-scene AI stories via OpenRouter. Scenes stream into the page as they are written.

## Setup
```bash
npm install
cp .env.example .env     # then set OPENROUTER_API_KEY
npm start                # http://localhost:5000
```
Node >= 18 required. Key: https://openrouter.ai/keys

## Config (.env)
| Var | Default | Note |
|---|---|---|
| `OPENROUTER_API_KEY` | — | required |
| `STORY_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b:free` | free list rotates; update if it 404s |
| `PORT` | `5000` | |
| `SITE_URL` | `http://localhost:PORT` | sent as HTTP-Referer |
| `RATE_MAX` | `6` | stories per IP per 10 min |
| `TRUST_PROXY` | — | set to `1` behind a reverse proxy so rate limiting sees real IPs |
| `ALLOWED_ORIGINS` | — | extra origins allowed to call the API (same-origin always allowed) |
| `MAX_RUNNING_JOBS` | `10` | stories generated at the same time |

## Structure
```
server.js              API (POST /api/story starts a job, GET /api/story/:id returns its scenes)
public/
  html/                index, story, account, about pages   (open /  → /html/index.html)
  css/style.css        shared styles
  js/                  script.js, story.js, account.js, common.js
  vendor/              jspdf.umd.min.js (PDF export, bundled locally)
(only the public/ folder is served)
```

## Notes
- Free models: limited daily requests, single host, may be slow/busy at peak.
- Behind a reverse proxy, set `TRUST_PROXY=1` in `.env`.
- Never commit or share `.env`. If a key was ever shared, rotate it at https://openrouter.ai/keys.

## History
- Stories are saved in the browser as they are written. If you leave the story page, the server keeps writing and the story is filled in again as soon as any page of the app is open (server keeps jobs for 3 hours; a server restart loses unfinished ones).
- The History page has a **Clear all** button.

## Security
- Same-origin API (no open CORS), strict CSP and security headers, no inline scripts.
- Form values are whitelisted server-side; hero name limited to letters, numbers, spaces and . ' -
- Per-IP limits on starting stories and on status polling; cap on concurrent jobs.
- Generic error messages to clients; details only in the server log.
- Saved history in the browser is validated before use.

## DEMO: local accounts (separate from the main project)
- One **Account** page (`public/html/account.html`): login / register / logout on top, story history below.
- Nav: Create · Story · Account · About.
- Username + password. Passwords hashed with scrypt; sessions are HttpOnly, SameSite=Strict cookies (7 days).
- Account data: `data/users.json`, `data/history.json`, `data/sessions.json` (created at runtime, git-ignored).
- Guest (not logged in): history in `sessionStorage`, kept only while the browser tab is open.
- Logged in: history saved to the server per user (max 200 stories). Logging in moves this tab's guest stories into the account.
- API: `/api/auth/{register,login,logout,me}`, `/api/history`.
- Demo only: no password reset, no email, no account delete; login/register limited to 15 attempts per IP per 10 min.

## Android app (APK)
- Put your file at `public/downloads/DreamTales.apk` (exact name).
- About page button "Download Android app (APK)" enables itself when the file exists; otherwise it shows "Android app coming soon".
