# Bon Bon: Chico's First Rodeo — Deploy Guide

## Run Locally (right now)

```bash
cd server
node server.js
# Open http://localhost:3000/bonbon.html
```

---

## Deploy to Production (free, 5 minutes)

### Option A — Railway (recommended)

1. Push this folder to a GitHub repo
2. Go to https://railway.app → New Project → Deploy from GitHub
3. Select the repo, set **Root Directory** to `server`
4. Add environment variable:
   - `JWT_SECRET` = any long random string (e.g. run `openssl rand -hex 32`)
5. Railway auto-detects `package.json` and starts `node server.js`
6. Copy the Railway URL (e.g. `https://bonbon-xxx.up.railway.app`)
7. In `bonbon.html`, update the SERVER_URL line:
   ```js
   const SERVER_URL = 'https://bonbon-xxx.up.railway.app';
   ```
8. Host `bonbon.html` anywhere (GitHub Pages, Netlify, Vercel) — it connects to Railway

### Option B — Render.com

1. Push to GitHub
2. https://render.com → New Web Service → connect repo
3. Build command: `npm install --ignore-scripts`
4. Start command: `node server.js`
5. Root directory: `server`
6. Add env var: `JWT_SECRET`
7. Deploy

### Option C — VPS (DigitalOcean, Hetzner, etc.)

```bash
# On the server
git clone your-repo && cd server
npm install --ignore-scripts
# Create .env
echo "JWT_SECRET=$(openssl rand -hex 32)" > .env
echo "PORT=3000" >> .env
# Run with pm2 (keeps alive after reboot)
npm install -g pm2
pm2 start server.js --name bonbon
pm2 save && pm2 startup
# Nginx reverse proxy on port 80/443 (add SSL via certbot)
```

---

## Environment Variables

| Variable           | Default                    | Description                        |
|--------------------|----------------------------|------------------------------------|
| `JWT_SECRET`       | *(insecure default)*       | **CHANGE THIS** — random 32+ chars |
| `PORT`             | `3000`                     | HTTP port                          |
| `STARTING_BALANCE` | `100`                      | Starting credits for new accounts  |
| `NODE_ENV`         | `development`              | Set to `production` when live      |

---

## Data Storage

All data is stored in `server/data/` as NeDB flat files (plain JSON, no external DB needed):
- `users.db` — accounts + balances
- `matches.db` — game sessions + results  
- `bet_stats.db` — win rates per tier (drives house difficulty)
- `leaderboard.db` — high scores

**Back these up** — they are the source of truth for all player balances.

---

## API Reference

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/register` | — | Create account |
| POST | `/api/login` | — | Get JWT token |
| GET | `/api/me` | Bearer | Current user + balance |
| GET | `/api/leaderboard` | — | Top 50 players |
| GET | `/api/stats` | Bearer | Bet stats per tier |
| POST | `/api/match/start` | Bearer | Begin VS House match, deducts bet |
| POST | `/api/match/finish` | Bearer | Submit result, credits payout |
| GET | `/api/health` | — | Server status |

WebSocket: `ws://your-server` — handles real-time PvP matchmaking.

---

## Real-Money Note

This backend currently uses **virtual credits only**. To add real money:
1. Get a gambling/skill-game license for your target jurisdiction
2. Integrate a payment processor (Stripe with gaming approval, or a high-risk processor)
3. Add KYC/identity verification (e.g. Persona, Jumio)
4. Replace the virtual balance with real payment intents
5. Consult a lawyer who specializes in gaming law before going live
