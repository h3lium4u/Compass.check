import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import app, { TOOL_MODEL, SYNTHESIS_MODEL } from './api/_app.js';
import { ALLOWED_SAP_HOSTS } from './slicer/sapTools.js';

dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)) });

const PORT = Number(process.env.PORT) || 4000;

app.listen(PORT, () => {
  console.log(`SAP Official Live Spec Server listening on http://localhost:${PORT}`);
  console.log(`Tool model: ${TOOL_MODEL} | Synthesis model: ${SYNTHESIS_MODEL}`);
  console.log(`Allowed hosts: ${Array.from(ALLOWED_SAP_HOSTS).join(', ')}`);
});
