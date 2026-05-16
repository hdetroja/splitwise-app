# Splitwise Clone (Web + Android + iOS)

Full-stack Splitwise-style app with:
- React + TypeScript web frontend (`apps/web`)
- Express + TypeScript API (`apps/server`)
- Prisma + SQLite persistence
- Expo mobile wrapper for Android/iOS (`apps/mobile`)

## Project Structure
- `apps/web`: Vite React frontend
- `apps/server`: Express API + Prisma
- `apps/mobile`: Expo mobile app (WebView wrapper of deployed web app)

## Quick Start (Local)
1. Install dependencies
   - `npm install`
2. Set up backend environment
   - `cp apps/server/.env.example apps/server/.env`
3. Push schema and seed data
   - `npm --workspace apps/server run db:push`
   - `npm --workspace apps/server run db:seed`
4. Run server + web
   - `npm run dev`

Frontend: `http://localhost:5173`  
Backend: `http://localhost:4000`

## Remote Hosting (Free)

### 1) Host Backend (Render Free)
This repo includes `apps/server/render.yaml`.

Steps:
1. Push this repo to GitHub.
2. In Render, create a new Web Service from this repo.
3. Use `apps/server/render.yaml` values:
   - Root Dir: `apps/server`
   - Build: `npm install && npm run build && npm run db:push`
   - Start: `npm run start`
4. After deploy, copy your backend URL, e.g.:
   - `https://splitwise-backend.onrender.com`

Notes:
- `/api/health` is available for health checks.
- Current setup uses SQLite; on free plans, local disk may be ephemeral. For durable production data, migrate to hosted Postgres.

### 2) Host Frontend (Vercel/Netlify Free)
Set `apps/web/.env` (or project env in Vercel/Netlify):
- `VITE_API_BASE_URL=https://your-backend-url.onrender.com`

Then deploy `apps/web` as a static/Vite app.

## Android + iOS App (Expo)

The mobile app is in `apps/mobile` and loads your deployed web app.

### Configure mobile URL
1. Copy env file:
   - `cp apps/mobile/.env.example apps/mobile/.env`
2. Set:
   - `EXPO_PUBLIC_WEB_URL=https://your-frontend-url.vercel.app`

### Run locally
- `npm run mobile:start`

### Build uploadable binaries (EAS)
1. Install EAS CLI:
   - `npm i -g eas-cli`
2. Login:
   - `eas login`
3. Configure app identifiers in `apps/mobile/app.json`:
   - `ios.bundleIdentifier`
   - `android.package`
4. Build Android:
   - `cd apps/mobile && eas build -p android --profile production`
5. Build iOS:
   - `cd apps/mobile && eas build -p ios --profile production`

EAS gives you downloadable artifacts that you can upload to Play Console / App Store Connect.

## Upload to GitHub
From repo root:
1. `git init` (if needed)
2. `git add .`
3. `git commit -m "Initial splitwise web+mobile setup"`
4. `git branch -M main`
5. `git remote add origin <your-repo-url>`
6. `git push -u origin main`

## Key API Endpoints
- `GET /api/health`
- `GET /api/currencies`
- `GET /api/users`
- `POST /api/users`
- `GET /api/groups`
- `POST /api/groups`
- `POST /api/groups/:groupId/expenses`
- `GET /api/groups/:groupId/expenses`
- `GET /api/groups/:groupId/balances`
- `POST /api/expenses` (users-only/direct)
- `GET /api/expenses`
- `GET /api/expenses/balances`
