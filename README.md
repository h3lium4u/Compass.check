# SAP Official Live Spec Assistant (`sap-live-spec-demo`)

Zero-RAG, host-locked SAP API & Documentation Assistant built with three modular layers (`slicer/`, `server/`, `client/`) and unified into a single Vite + Vercel Serverless (`/api`) deployment.

## Core Architectural Principles
- **Strict Zero-RAG:** No vector databases, embeddings, or pre-indexed local stores. All answers come from live on-demand HTTPS requests at query time.
- **Official SAP Host Lock (`assertOfficialSapUrl`):** Permits `https:` requests **only** to `api.sap.com` and `help.sap.com`.
- **Parallel Fetch-and-Slice Pipeline:** Executes **Search → Outline → Precision Slice** concurrently via `Promise.all` waves + parallel depth-by-depth SAP Help Portal traversal (`depth` 1–3).
- **Dual-Model TPM Split:** Uses `GROQ_TOOL_MODEL` (`openai/gpt-oss-20b`) and `GROQ_MODEL` (`openai/gpt-oss-120b`) across separate TPM buckets with automatic failover.

## Project Structure
```text
├── api/
│   └── index.js          # Vercel Serverless Function entrypoint wrapping server/index.js
├── slicer/
│   ├── package.json      # Zero-dependency live fetcher, TTL cache, OpenAPI/EDMX/Help slicer
│   └── sapTools.js
├── server/
│   ├── .env.example      # Environment variable template
│   └── index.js          # Express API & parallel Groq orchestrator
├── client/               # React + TypeScript + @ui5/webcomponents-react Fiori UI
├── vite.config.ts        # Single-project Vite config building client/ into dist/
├── package.json          # Unified single-project manifest
└── vercel.json           # Single Vercel deployment (framework: vite + /api serverless)
```

## Deploy on Vercel (Single Project)
1. Import **`h3lium4u/Compass.check`** in Vercel (auto-detected as **1 single Vite project** at root `.`).
2. Add Environment Variables in Vercel Project Settings:
   - `GROQ_API_KEY` *(required)*
   - `GROQ_MODEL` = `openai/gpt-oss-120b` *(optional, default)*
   - `GROQ_TOOL_MODEL` = `openai/gpt-oss-20b` *(optional, default)*
   - `SAP_API_HUB_KEY` *(optional, for authenticated `api.sap.com` `/$value` downloads)*
3. Click **Deploy** — `vite build` outputs `dist/` and `/api/*` routes to `api/index.js` (`maxDuration: 60`).

## Local Development
1. Copy `server/.env.example` to `server/.env` and set `GROQ_API_KEY`.
2. From the repo root, install once and start backend + frontend:
   ```bash
   npm install
   npm run dev:server
   npm run dev:client
   ```
