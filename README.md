# SAP Official Live Spec Assistant (`sap-live-spec-demo`)

Zero-RAG, host-locked SAP API & Documentation Assistant built with three modular layers (`slicer/`, `server/`, `client/`) plus a thin Vercel serverless entrypoint (`api/`).

## Core Architectural Principles
- **Strict Zero-RAG:** No vector databases, embeddings, or pre-indexed local stores. All answers come from live on-demand HTTPS requests at query time.
- **Official SAP Host Lock (`assertOfficialSapUrl`):** Permits `https:` requests **only** to `api.sap.com` and `help.sap.com`.
- **Fetch-and-Slice Pipeline:** **Search → Outline → Precision Slice** so multi-megabyte OpenAPI JSON, OData EDMX (`$metadata`), and Help Portal pages are never dumped raw into LLM context.
- **Dual-Model TPM Split:** Uses `GROQ_TOOL_MODEL` (`openai/gpt-oss-20b`) for tool-routing turns and `GROQ_MODEL` (`openai/gpt-oss-120b`) for tool-free final synthesis.

## Project Structure
```text
├── api/
│   └── index.js          # Vercel Serverless Function entrypoint wrapping server/index.js
├── slicer/
│   ├── package.json      # Zero-dependency live fetcher, TTL cache, OpenAPI/EDMX/Help slicer
│   └── sapTools.js
├── server/
│   ├── .env.example      # Environment variable template
│   ├── package.json
│   └── index.js          # Express API & Groq orchestrator
├── client/               # Vite + React + TypeScript + @ui5/webcomponents-react
├── package.json
└── vercel.json
```

## Deploy on Vercel
1. Import this GitHub repository into Vercel (`Framework Preset: Other` or auto-detected via `vercel.json`).
2. Add Environment Variables in Vercel Project Settings:
   - `GROQ_API_KEY` *(required)*
   - `GROQ_MODEL` = `openai/gpt-oss-120b` *(optional, default)*
   - `GROQ_TOOL_MODEL` = `openai/gpt-oss-20b` *(optional, default)*
   - `SAP_API_HUB_KEY` *(optional, for authenticated `api.sap.com` `/$value` spec downloads)*
3. Deploy — `vercel.json` builds `client/dist` as static assets and routes `/api/*` to `api/index.js` (`maxDuration: 60`).

## Local Development
1. Copy `server/.env.example` to `server/.env` and set `GROQ_API_KEY`.
2. Install & run backend and frontend:
   ```bash
   cd server && npm install && npm start
   ```
   ```bash
   cd client && npm install && npm run dev
   ```
