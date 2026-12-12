# SAP Official Live Spec Assistant (`sap-live-spec-demo`)

Zero-RAG, host-locked SAP API & Documentation Assistant built as a single Vite + Vercel Serverless (`/api`) application.

## Core Architectural Principles
- **Strict Zero-RAG:** No vector databases, embeddings, or pre-indexed local stores. All answers come from live on-demand HTTPS requests at query time.
- **Official SAP Host Lock (`assertOfficialSapUrl`):** Permits `https:` requests **only** to `api.sap.com` and `help.sap.com`.
- **Parallel Fetch-and-Slice Pipeline:** Executes **Search → Outline → Precision Slice** concurrently via `Promise.all` waves + parallel depth-by-depth SAP Help Portal traversal (`depth` 1–3).
- **Dual-Model TPM Split:** Uses `GROQ_TOOL_MODEL` (`openai/gpt-oss-20b`) and `GROQ_MODEL` (`openai/gpt-oss-120b`) across separate TPM buckets with automatic failover.

## Project Structure
```text
├── api/
│   ├── _app.js           # Express API & parallel Groq orchestrator
│   └── index.js          # Vercel Serverless Function entrypoint
├── slicer/
│   ├── package.json      # Zero-dependency live fetcher, TTL cache, OpenAPI/EDMX/Help slicer
│   └── sapTools.js
├── src/                  # React + TypeScript + @ui5/webcomponents-react Fiori UI
├── index.html
├── vite.config.ts
├── dev-server.js         # Local Express dev server
├── package.json
└── vercel.json
```

## Deploy on Vercel (Single Project)
1. Import **`h3lium4u/Compass.check`** in Vercel (detected as **1 single Vite project**).
2. Add Environment Variables in Vercel Project Settings:
   - `GROQ_API_KEY` *(required)*
   - `GROQ_MODEL` = `openai/gpt-oss-120b` *(optional, default)*
   - `GROQ_TOOL_MODEL` = `openai/gpt-oss-20b` *(optional, default)*
   - `SAP_API_HUB_KEY` *(optional, for authenticated `api.sap.com` `/$value` downloads)*
3. Click **Deploy**.

## Local Development
1. Copy `.env.example` to `.env` and set `GROQ_API_KEY`.
2. Start backend and frontend from repo root:
   ```bash
   npm install
   npm run dev:server
   npm run dev:client
   ```
