import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import Groq from 'groq-sdk';
import {
  ALLOWED_SAP_HOSTS,
  SAP_TOOL_DEFINITIONS,
  executeSapTool,
  buildCodingSpecFromEvidence,
  buildWirepackContractFromEvidence,
  getCacheStats,
  clearSapCache,
  assertOfficialSapUrl,
  expandSapQueryTerms
} from '../slicer/sapTools.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });

const app = express();
const TOOL_MODEL = process.env.GROQ_TOOL_MODEL || 'openai/gpt-oss-20b';
const SYNTHESIS_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const MAX_TOOL_ROUNDS = 3;
const SAFE_INPUT_TOKEN_BUDGET = 5200;

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Static, byte-for-byte identical tools & system prompt for Groq automatic prompt caching
const GROQ_TOOLS = SAP_TOOL_DEFINITIONS.map((tool) => ({
  type: 'function',
  function: {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters
  }
}));

const SYSTEM_PROMPT = `You are the SAP Official Live Spec Assistant.

NON-NEGOTIABLE ARCHITECTURAL RULES:
1. STRICT ZERO-RAG: Never answer SAP API endpoints, OData entity fields, communication scenarios, or SAP documentation from memory. Every factual claim must come from live tool calls executed during this request against official SAP hosts (api.sap.com and help.sap.com).
2. EXPLICIT TOOL BUDGET (Search -> Outline -> Precision Slice):
   - Live SAP discovery results may already be provided in your context. Do NOT repeat calls already executed.
   - If additional slicing is needed (e.g. slice_edmx_entity or slice_openapi_endpoint), bundle independent tool calls in parallel in a single turn.
   - Do NOT repeat any tool call with identical arguments.
   - As soon as you have enough live evidence, STOP calling tools immediately and compose a clear, structured, cited answer covering endpoints, headers/auth, keys/mandatory fields, sample payloads (if retrieved), and exact officialUrl values.
3. AUTHENTICATION TRANSPARENCY: If get_sap_api_details indicates rawSpecDownloadRequiresApiKey: true (or a tool returns requiresAuth: true on /$value), do NOT retry /$value?type=json or /$value?type=edmx.
4. OFFICIAL CITATIONS: Always cite exact https://api.sap.com/... and https://help.sap.com/... officialUrl values observed in tool outputs.`;

function isConfiguredSecret(val) {
  return Boolean(val && val.trim() && val.trim() !== 'your_groq_api_key_here');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function estimateTokens(obj) {
  const str = typeof obj === 'string' ? obj : JSON.stringify(obj ?? '');
  return Math.ceil(str.length / 3);
}

function compactMessagesToBudget(messages, tools, maxInputTokens) {
  const working = messages.map((m) => ({ ...m }));
  const toolsTokens = tools ? estimateTokens(tools) : 0;
  const totalTokens = () => estimateTokens(working) + toolsTokens;

  if (totalTokens() <= maxInputTokens) {
    return working;
  }

  const toolIndices = [];
  for (let i = 0; i < working.length; i += 1) {
    if (working[i].role === 'tool') toolIndices.push(i);
  }

  if (toolIndices.length > 1) {
    const newestToolIdx = toolIndices[toolIndices.length - 1];
    for (const idx of toolIndices) {
      if (idx === newestToolIdx) continue;
      const content = String(working[idx].content || '');
      if (content.length > 600) {
        working[idx].content = `${content.slice(0, 600)}... [compacted earlier tool result]`;
      }
      if (totalTokens() <= maxInputTokens) return working;
    }
  }

  if (toolIndices.length > 0 && totalTokens() > maxInputTokens) {
    const newestIdx = toolIndices[toolIndices.length - 1];
    const newestContent = String(working[newestIdx].content || '');
    const excessTokens = totalTokens() - maxInputTokens;
    const excessChars = excessTokens * 3 + 120;
    const targetLen = Math.max(800, newestContent.length - excessChars);
    if (newestContent.length > targetLen) {
      working[newestIdx].content = `${newestContent.slice(0, targetLen)}... [trimmed to token budget]`;
    }
  }

  return working;
}

function parseRetryAfterSeconds(err) {
  const headerVal = err?.headers?.get?.('retry-after') ?? err?.headers?.['retry-after'];
  if (headerVal !== undefined && headerVal !== null) {
    const parsed = Number(headerVal);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const msg = String(err?.message || '');
  const match = msg.match(/try again in\s+([0-9]+(?:\.[0-9]+)?)s/i);
  if (match) {
    const sec = Number(match[1]);
    if (Number.isFinite(sec) && sec >= 0) return Math.ceil(sec);
  }
  return 5;
}

async function callGroqSafely(groq, { model, fallbackModels = [], messages, tools, maxCompletionTokens }) {
  const modelChain = [model, ...fallbackModels.filter((m) => m && m !== model)];
  let chainIdx = 0;
  let activeModel = modelChain[0];
  let budget = SAFE_INPUT_TOKEN_BUDGET;
  let currentMaxOut = maxCompletionTokens;

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const boundedMessages = compactMessagesToBudget(messages, tools, budget);

    try {
      const { data } = await groq.chat.completions
        .create({
          model: activeModel,
          temperature: 0,
          max_completion_tokens: currentMaxOut,
          messages: boundedMessages,
          ...(tools ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {})
        })
        .withResponse();

      return { data, usedModel: activeModel };
    } catch (err) {
      const status = err?.status || err?.statusCode;
      const errMsg = String(err?.message || '');

      if (status === 413 || errMsg.includes('413') || /request too large/i.test(errMsg)) {
        budget = Math.floor(budget * 0.65);
        currentMaxOut = Math.max(400, Math.floor(currentMaxOut * 0.75));
        if (attempt < 4) continue;
      }

      if (status === 429 || errMsg.includes('429') || /rate_limit_exceeded/i.test(errMsg)) {
        // Fast bucket failover: immediately switch to next separate-TPM fallback model instead of sleeping!
        if (chainIdx + 1 < modelChain.length) {
          chainIdx += 1;
          activeModel = modelChain[chainIdx];
          continue;
        }
        const retryAfterSec = parseRetryAfterSeconds(err);
        if (retryAfterSec > 65) {
          throw new Error(
            `Groq daily token quota (TPD) exhausted for ${activeModel} (retry-after: ${retryAfterSec}s). Please wait or check Groq console limits.`
          );
        }
        if (attempt < 4) {
          await sleep((retryAfterSec + 1) * 1000);
          continue;
        }
      }

      throw err;
    }
  }

  throw new Error(`Groq call to ${activeModel} exhausted retry attempts.`);
}

function classifyToolPhase(toolName) {
  if (toolName.startsWith('search_')) return 'Search';
  if (toolName.startsWith('get_') || toolName.startsWith('outline_')) return 'Outline';
  return 'Precision Slice';
}

function extractCitationsFromResult(result, bucket) {
  if (!result || typeof result !== 'object') return;

  const tryAdd = (rawUrl, title, kind) => {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    try {
      const canonical = assertOfficialSapUrl(rawUrl);
      const host = new URL(canonical).hostname.toLowerCase();
      if (!bucket.has(canonical)) {
        bucket.set(canonical, {
          url: canonical,
          title: title || canonical,
          host,
          kind: kind || (host === 'api.sap.com' ? 'API Hub' : 'Help Portal')
        });
      }
    } catch {
      // Skip non-official URLs
    }
  };

  if (result.sourceUrl) {
    tryAdd(result.sourceUrl, result.title || result.apiTitle || result.query || 'SAP Live Source');
  }
  if (result.officialUrls) {
    tryAdd(result.officialUrls.hubOverview, `${result.title || result.name} (API Hub Overview)`, 'API Hub');
    tryAdd(result.officialUrls.catalogApi, `${result.name} (Catalog Metadata)`, 'API Hub');
  }
  if (Array.isArray(result.externalDocs)) {
    for (const doc of result.externalDocs) {
      if (doc.officialHostLocked) {
        tryAdd(doc.url, doc.description || 'SAP Help Documentation', 'Help Portal');
      }
    }
  }
  if (Array.isArray(result.results)) {
    for (const r of result.results.slice(0, 5)) {
      if (r.hubUrl) tryAdd(r.hubUrl, `${r.title || r.name} (${r.serviceCode || 'API'})`, 'API Hub');
      if (r.url) tryAdd(r.url, r.title || 'SAP Help Topic', 'Help Portal');
    }
  }
  if (Array.isArray(result.traversedPages)) {
    for (const tp of result.traversedPages) {
      if (tp.url) tryAdd(tp.url, `${tp.title} (Depth ${tp.depth})`, 'Help Portal');
    }
  }
}

function summarizeToolResult(toolName, result) {
  if (!result || typeof result !== 'object') return 'Completed';
  if (result.requiresAuth) return 'Requires SAP_API_HUB_KEY for raw /$value download';
  if (result.error) return result.error;
  if (toolName === 'search_sap_apis') return `Found ${result.resultCount} APIs (scanned ${result.totalCatalogScanned})`;
  if (toolName === 'search_sap_help') return `Found ${result.resultCount} Help Portal topics`;
  if (toolName === 'get_sap_api_details') return result.found ? `${result.title} (${result.serviceCode} v${result.version})` : 'API not found';
  if (toolName === 'outline_sap_spec') {
    return result.specType === 'openapi'
      ? `OpenAPI outline: ${result.endpointCount} endpoints, ${result.schemaCount} schemas`
      : `EDMX outline: ${result.entitySetCount} EntitySets, ${result.entityTypeCount} EntityTypes`;
  }
  if (toolName === 'slice_openapi_endpoint') {
    if (!result.found) return 'Endpoint not found';
    const fuzzyTag = result.fuzzyMatched ? ' (semantic match)' : '';
    return `${result.method} ${result.path} sliced${fuzzyTag}`;
  }
  if (toolName === 'slice_openapi_schema') {
    if (!result.found) return 'Schema not found';
    return `Schema ${result.schemaName} sliced${result.fuzzyMatched ? ' (semantic match)' : ''}`;
  }
  if (toolName === 'slice_edmx_entity') {
    if (!result.found) return 'Entity not found';
    const label = result.entityType?.name || result.entitySet?.name || result.actionOrFunction?.name;
    return `Entity ${label} sliced${result.fuzzyMatched ? ' (label/synonym match)' : ''}`;
  }
  if (toolName === 'read_sap_help_page') {
    const depthLabel = result.depthReached > 1 ? ` (depth ${result.depthReached})` : '';
    return `Help page sliced${depthLabel}: ${result.title}`;
  }
  return 'Completed';
}

function pickBestActiveSlice(trace) {
  const priority = ['slice_openapi_endpoint', 'slice_edmx_entity', 'slice_openapi_schema', 'read_sap_help_page', 'outline_sap_spec', 'get_sap_api_details'];
  for (const preferred of priority) {
    const matches = trace.filter((t) => t.toolName === preferred && t.status === 'ok' && t.sliceData && !t.sliceData.requiresAuth);
    if (matches.length > 0) return matches[matches.length - 1];
  }
  const okTraces = trace.filter((t) => t.status === 'ok' && t.sliceData);
  return okTraces.length > 0 ? okTraces[okTraces.length - 1] : null;
}

function canonicalizeArgs(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeArgs);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeArgs(value[key]);
    }
    return sorted;
  }
  return value;
}

function compactToolPayloadForLlm(toolName, payload) {
  if (!payload || typeof payload !== 'object') return payload;

  if (toolName === 'search_sap_apis' && Array.isArray(payload.results)) {
    return {
      query: payload.query,
      resultCount: payload.resultCount,
      sourceUrl: payload.sourceUrl,
      results: payload.results.slice(0, 5).map((r) => ({
        name: r.name,
        title: r.title,
        serviceCode: r.serviceCode,
        version: r.version,
        shortText: (r.shortText || '').slice(0, 160),
        officialUrl: r.officialUrl || r.hubUrl
      }))
    };
  }

  if (toolName === 'search_sap_help' && Array.isArray(payload.results)) {
    return {
      query: payload.query,
      resultCount: payload.resultCount,
      results: payload.results.slice(0, 5).map((r) => ({
        title: r.title,
        product: r.product,
        version: r.version,
        officialUrl: r.officialUrl || r.url,
        snippet: (r.snippet || '').slice(0, 160)
      }))
    };
  }

  if (toolName === 'get_sap_api_details' && payload.found) {
    const compactLabels = {};
    for (const [k, vals] of Object.entries(payload.documentationLabels || {})) {
      if (Array.isArray(vals)) compactLabels[k] = vals.slice(0, 4);
    }
    return {
      found: true,
      name: payload.name,
      title: payload.title,
      serviceCode: payload.serviceCode,
      version: payload.version,
      shortText: payload.shortText,
      description: (payload.description || '').slice(0, 800),
      servers: (payload.servers || []).slice(0, 3),
      documentationLabels: compactLabels,
      officialUrl: payload.officialUrl,
      rawSpecDownloadRequiresApiKey: payload.rawSpecDownloadRequiresApiKey,
      rawSpecAccessNote: payload.rawSpecAccessNote || null
    };
  }

  if (toolName === 'slice_edmx_entity' && payload.ok && payload.compactSchema) {
    return {
      ok: true,
      found: true,
      fuzzyMatched: Boolean(payload.fuzzyMatched),
      ...(payload.matchReason ? { matchReason: payload.matchReason } : {}),
      ...(Array.isArray(payload.matchedProperties) ? { matchedProperties: payload.matchedProperties.slice(0, 8) } : {}),
      sourceUrl: payload.sourceUrl,
      entitySet: payload.entitySet?.name || null,
      compactSchema: payload.compactSchema,
      ...(Array.isArray(payload.candidateMatches)
        ? { candidateMatches: payload.candidateMatches.slice(0, 5) }
        : {}),
      ...(payload.secondaryMatch?.compactSchema
        ? {
            secondaryMatch: {
              entitySet: payload.secondaryMatch.entitySet,
              score: payload.secondaryMatch.score,
              matchedProperties: (payload.secondaryMatch.matchedProperties || []).slice(0, 4),
              compactSchema: {
                ...payload.secondaryMatch.compactSchema,
                properties: (payload.secondaryMatch.compactSchema.properties || []).slice(0, 20)
              }
            }
          }
        : {})
    };
  }

  if (toolName === 'slice_openapi_endpoint' && payload.ok && payload.found) {
    const resolvedPreview = JSON.stringify(payload.resolvedSchemas || {}).slice(0, 1400);
    return {
      ok: true,
      found: true,
      fuzzyMatched: Boolean(payload.fuzzyMatched),
      ...(payload.matchReason ? { matchReason: payload.matchReason } : {}),
      sourceUrl: payload.sourceUrl,
      method: payload.method,
      path: payload.path,
      summary: payload.operation?.summary || '',
      parameters: (payload.operation?.parameters || []).slice(0, 10).map((p) => ({
        name: p.name,
        in: p.in,
        required: Boolean(p.required),
        type: p.schema?.type || p.type || null
      })),
      responseCodes: Object.keys(payload.operation?.responses || {}),
      resolvedSchemasPreview: resolvedPreview,
      ...(Array.isArray(payload.candidatePaths) ? { candidatePaths: payload.candidatePaths.slice(0, 5) } : {})
    };
  }

  if (toolName === 'slice_openapi_schema' && payload.ok && payload.found) {
    return {
      ok: true,
      found: true,
      fuzzyMatched: Boolean(payload.fuzzyMatched),
      sourceUrl: payload.sourceUrl,
      schemaName: payload.schemaName,
      schemaPreview: JSON.stringify(payload.schema || {}).slice(0, 1600),
      ...(Array.isArray(payload.candidateSchemas) ? { candidateSchemas: payload.candidateSchemas.slice(0, 5) } : {})
    };
  }

  if (toolName === 'outline_sap_spec' && payload.ok) {
    return {
      ...payload,
      ...(payload.info ? { info: { ...payload.info, description: (payload.info.description || '').slice(0, 240) } } : {})
    };
  }

  if (toolName === 'read_sap_help_page' && payload.ok) {
    return {
      ok: true,
      title: payload.title,
      officialUrl: payload.officialUrl || payload.sourceUrl,
      depthReached: payload.depthReached || 1,
      traversedPages: payload.traversedPages || [],
      tables: (payload.tables || []).slice(0, 2).map((t) => ({
        pageTitle: t.pageTitle,
        headers: t.headers,
        rows: (t.rows || []).slice(0, 14)
      })),
      codeBlocks: (payload.codeBlocks || []).slice(0, 2).map((cb) => cb.slice(0, 500)),
      childLinks: (payload.childLinks || []).slice(0, 5),
      content: (payload.content || '').slice(0, 1500),
      truncated: payload.truncated
    };
  }

  return payload;
}

const QUESTION_FILLER = new Set([
  'find',
  'the',
  'official',
  'sap',
  's4hana',
  's/4hana',
  'how',
  'do',
  'i',
  'call',
  'configure',
  'what',
  'are',
  'is',
  'and',
  'list',
  'its',
  'main',
  'with',
  'for',
  'in',
  'to',
  'via',
  'about',
  'tell',
  'me',
  'show',
  'give',
  'explain',
  'details',
  'support',
  'does',
  'including'
]);

function extractSearchHints(question) {
  const raw = String(question || '');
  const urls = [...raw.matchAll(/https?:\/\/[^\s)>"']+/gi)].map((m) => m[0]);
  const apiUrls = [];
  const helpUrls = [];

  for (const u of urls) {
    try {
      const clean = assertOfficialSapUrl(u);
      const host = new URL(clean).hostname.toLowerCase();
      if (host === 'api.sap.com') apiUrls.push(clean);
      else if (host === 'help.sap.com') helpUrls.push(clean);
    } catch {
      // Ignore non-official URLs
    }
  }

  const techMatch = raw.match(/\b(?:API|OP_API|CE)_[A-Z0-9_]+\b/i);
  const explicitApiName = techMatch ? techMatch[0].toUpperCase() : null;

  const withoutUrls = raw.replace(/https?:\/\/\S+/g, ' ');
  const keywordTokens = withoutUrls
    .split(/[^a-zA-Z0-9_./-]+/)
    .filter((w) => w.length >= 2 && !QUESTION_FILLER.has(w.toLowerCase()));

  const baseKeywordQuery = keywordTokens.slice(0, 6).join(' ') || withoutUrls.trim().slice(0, 80);
  const expanded = expandSapQueryTerms(baseKeywordQuery);
  const semanticTerms = expanded.expandedTechnicalTerms.slice(0, 4);

  const searchQuery =
    explicitApiName ||
    [...keywordTokens.slice(0, 5), ...semanticTerms.slice(0, 2)].filter(Boolean).join(' ') ||
    withoutUrls.trim().slice(0, 80);
  const helpQuery = explicitApiName
    ? `${explicitApiName} ${keywordTokens.filter((w) => w.toUpperCase() !== explicitApiName).slice(0, 4).join(' ')}`.trim()
    : baseKeywordQuery || searchQuery;
  const semanticSliceQuery =
    keywordTokens.length > 0 ? keywordTokens.slice(0, 6).join(' ') : withoutUrls.trim().slice(0, 80);

  return {
    apiUrls,
    helpUrls,
    explicitApiName,
    searchQuery,
    helpQuery,
    semanticSliceQuery,
    semanticTerms
  };
}

function rankHelpResultForQuestion(item, questionLower) {
  const titleLower = (item.title || '').toLowerCase();
  const urlLower = (item.url || '').toLowerCase();
  let score = 0;
  if (urlLower.includes('/docs/')) score += 20;
  if (titleLower.includes('operations') || titleLower.includes('a2x')) score += 18;
  if (titleLower.includes('overview') || titleLower.includes('api')) score += 10;
  if (questionLower.includes('post') || questionLower.includes('create')) {
    if (titleLower.includes('create') || titleLower.includes('operations')) score += 20;
  }
  if (questionLower.includes('business partner') && titleLower.includes('business partner')) score += 12;
  if (questionLower.includes('sales order') && titleLower.includes('sales order')) score += 12;
  if ((item.productId || '').includes('S4HANA')) score += 12;
  return score;
}

async function synthesizeAnswerFromEvidence(groq, userQuestion, toolEvidence, codingSpec) {
  const conciseHighlights = toolEvidence
    .filter((e) => e.tool === 'read_sap_help_page' || e.tool === 'slice_edmx_entity' || e.tool === 'slice_openapi_endpoint')
    .map((e) => ({
      tool: e.tool,
      title: e.output?.title || e.output?.entitySet || (e.output?.path ? `${e.output.method} ${e.output.path}` : null),
      officialUrl: e.output?.officialUrl || e.output?.sourceUrl || null,
      ...(e.output?.fuzzyMatched ? { fuzzyMatched: true, matchReason: e.output.matchReason } : {}),
      ...(Array.isArray(e.output?.matchedProperties) ? { matchedProperties: e.output.matchedProperties } : {}),
      excerpt: e.output?.content ? e.output.content.slice(0, 1200) : undefined,
      compactSchema: e.output?.compactSchema || undefined,
      ...(e.output?.resolvedSchemasPreview ? { resolvedSchemasPreview: e.output.resolvedSchemasPreview.slice(0, 800) } : {})
    }));

  const evidencePayload = {
    codingSpecSummary: codingSpec,
    highlights: conciseHighlights
  };
  const evidenceJson = JSON.stringify(evidencePayload).slice(0, 5500);
  const { data, usedModel } = await callGroqSafely(groq, {
    model: SYNTHESIS_MODEL,
    fallbackModels: [TOOL_MODEL, 'llama-3.3-70b-versatile'],
    maxCompletionTokens: 1100,
    messages: [
      {
        role: 'system',
        content:
          'You are the SAP Official Live Spec Assistant. Synthesize a clear, accurate, well-structured Markdown answer using ONLY the provided live SAP tool outputs and codingSpecSummary. Include: (1) API & base URLs, (2) Auth & required headers (including X-CSRF-Token if applicable), (3) Endpoints / Entity Sets / Keys / Mandatory fields, (4) Sample payload if present, and (5) Completeness disclosure if raw /$value specs require SAP_API_HUB_KEY. Cite exact https://api.sap.com/... and https://help.sap.com/... URLs as normal Markdown links (never use 【...】 brackets). STRICT ZERO-HALLUCINATION RULE: Never invent endpoints, entity set names, fields, or request skeletons—if codingSpecSummary.operations or codingSpecSummary.entities is empty, explicitly state they were not extracted rather than guessing example names.'
      },
      {
        role: 'user',
        content: `User Question:\n${userQuestion}\n\nLive SAP Tool Evidence (JSON):\n${evidenceJson}`
      }
    ]
  });

  return {
    text:
      data.choices?.[0]?.message?.content?.trim() ||
      'Live SAP data was retrieved (see Tool Trace and Live Spec Slice), but synthesis returned empty text.',
    usedModel
  };
}

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'sap-live-spec-server',
    model: SYNTHESIS_MODEL,
    toolModel: TOOL_MODEL,
    synthesisModel: SYNTHESIS_MODEL,
    groqConfigured: isConfiguredSecret(process.env.GROQ_API_KEY),
    sapApiHubKeyConfigured: isConfiguredSecret(process.env.SAP_API_HUB_KEY),
    zeroRag: true,
    allowedHosts: Array.from(ALLOWED_SAP_HOSTS),
    cacheStats: getCacheStats()
  });
});

app.get('/api/tools', (_req, res) => {
  res.json({
    count: SAP_TOOL_DEFINITIONS.length,
    tools: SAP_TOOL_DEFINITIONS
  });
});

app.post('/api/cache/clear', (_req, res) => {
  clearSapCache();
  res.json({ ok: true, cacheStats: getCacheStats() });
});

app.post('/api/tool', async (req, res) => {
  const { toolName, args } = req.body || {};
  if (!toolName || typeof toolName !== 'string') {
    return res.status(400).json({ error: 'toolName is required.' });
  }

  const startedAt = Date.now();
  try {
    const data = await executeSapTool(toolName, args || {}, {
      apiKey: process.env.SAP_API_HUB_KEY || undefined
    });
    const citationsMap = new Map();
    extractCitationsFromResult(data, citationsMap);
    const shouldGenerateContract = [
      'get_sap_api_details',
      'outline_sap_spec',
      'slice_openapi_endpoint',
      'slice_openapi_schema',
      'slice_edmx_entity',
      'read_sap_help_page'
    ].includes(toolName);
    let wirepackContract = null;
    if (shouldGenerateContract && data && typeof data === 'object') {
      const singleEvidence = [{ tool: toolName, args: args || {}, output: data }];
      const toolCodingSpec = buildCodingSpecFromEvidence(singleEvidence);
      wirepackContract = buildWirepackContractFromEvidence(singleEvidence, toolCodingSpec);
    }
    return res.json({
      ok: true,
      toolName,
      phase: classifyToolPhase(toolName),
      durationMs: Date.now() - startedAt,
      cacheHit: Boolean(data?.cacheHit),
      summary: summarizeToolResult(toolName, data),
      data,
      wirepackContract,
      citations: Array.from(citationsMap.values()),
      cacheStats: getCacheStats()
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      toolName,
      error: err.message || 'Tool execution failed.'
    });
  }
});

app.post('/api/chat', async (req, res) => {
  const { messages, message, groqApiKey } = req.body || {};
  const rawMessages = Array.isArray(messages)
    ? messages
    : typeof message === 'string' && message.trim()
      ? [{ role: 'user', content: message }]
      : [];
  if (rawMessages.length === 0) {
    return res.status(400).json({ error: 'Request body must include a non-empty messages array or message string.' });
  }

  const activeGroqKey = isConfiguredSecret(groqApiKey)
    ? groqApiKey.trim()
    : isConfiguredSecret(process.env.GROQ_API_KEY)
      ? process.env.GROQ_API_KEY.trim()
      : null;

  if (!activeGroqKey) {
    return res.status(400).json({
      code: 'MISSING_API_KEY',
      error: 'GROQ_API_KEY is not configured in server/.env. Add a valid key to server/.env or provide a session key in the UI.'
    });
  }

  const sanitizedMessages = rawMessages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-16)
    .map((m) => ({ role: m.role, content: m.content }));

  if (sanitizedMessages.length === 0) {
    return res.status(400).json({ error: 'No valid user or assistant messages provided.' });
  }

  const groq = new Groq({ apiKey: activeGroqKey });
  const toolTrace = [];
  const toolEvidence = [];
  const rawToolEvidence = [];
  const seenCalls = new Set();
  const citationsMap = new Map();
  const slicerOptions = { apiKey: process.env.SAP_API_HUB_KEY || undefined };

  const runSingleTool = async (fnName, parsedArgs, toolCallId) => {
    const callKey = `${fnName}:${JSON.stringify(canonicalizeArgs(parsedArgs))}`;
    if (seenCalls.has(callKey)) {
      toolTrace.push({
        id: toolCallId || `step-${toolTrace.length + 1}`,
        stepNumber: toolTrace.length + 1,
        phase: classifyToolPhase(fnName),
        tool: fnName,
        toolName: fnName,
        args: parsedArgs,
        durationMs: 0,
        cacheHit: false,
        status: 'skipped-duplicate',
        summary: 'Duplicate tool call blocked',
        stats: null,
        sliceData: { skippedDuplicate: true }
      });
      return {
        skipped: true,
        toolCallId,
        fnName,
        compact: {
          notice: 'Duplicate tool call blocked. You already retrieved this exact data earlier.'
        }
      };
    }
    seenCalls.add(callKey);

    const stepStarted = Date.now();
    let resultPayload;
    let status = 'ok';
    try {
      resultPayload = await executeSapTool(fnName, parsedArgs, slicerOptions);
      extractCitationsFromResult(resultPayload, citationsMap);
    } catch (toolErr) {
      status = 'error';
      resultPayload = { ok: false, error: toolErr.message || 'Tool execution failed.' };
    }

    const traceItem = {
      id: toolCallId || `step-${toolTrace.length + 1}`,
      stepNumber: toolTrace.length + 1,
      phase: classifyToolPhase(fnName),
      tool: fnName,
      toolName: fnName,
      args: parsedArgs,
      durationMs: Date.now() - stepStarted,
      cacheHit: Boolean(resultPayload?.cacheHit),
      status,
      summary: summarizeToolResult(fnName, resultPayload),
      stats: resultPayload?.stats || null,
      sliceData: resultPayload
    };
    toolTrace.push(traceItem);

    const compactForLlm = compactToolPayloadForLlm(fnName, resultPayload);
    toolEvidence.push({ tool: fnName, args: parsedArgs, output: compactForLlm });
    rawToolEvidence.push({ tool: fnName, args: parsedArgs, output: resultPayload });

    return { skipped: false, toolCallId, fnName, resultPayload, compact: compactForLlm };
  };

  try {
    const latestUserQuestion =
      [...sanitizedMessages].reverse().find((m) => m.role === 'user')?.content || '';
    const hints = extractSearchHints(latestUserQuestion);
    const qLower = latestUserQuestion.toLowerCase();

    // -----------------------------------------------------------------------
    // FAST PARALLEL WAVE 1: Search API Hub + Search Help Portal + Explicit URLs
    // -----------------------------------------------------------------------
    const wave1Tasks = [];
    for (const apiUrl of hints.apiUrls.slice(0, 1)) {
      wave1Tasks.push(runSingleTool('outline_sap_spec', { url: apiUrl }, `pre-outline-${wave1Tasks.length + 1}`));
    }
    for (const helpUrl of hints.helpUrls.slice(0, 1)) {
      wave1Tasks.push(
        runSingleTool(
          'read_sap_help_page',
          { url: helpUrl, depth: 2, maxChildPages: 2, followQuery: latestUserQuestion, maxChars: 3000 },
          `pre-help-${wave1Tasks.length + 1}`
        )
      );
    }
    if (hints.searchQuery && hints.apiUrls.length === 0) {
      wave1Tasks.push(
        runSingleTool('search_sap_apis', { query: hints.searchQuery, limit: 5 }, `pre-apis-${wave1Tasks.length + 1}`)
      );
    }
    if (hints.helpQuery && hints.helpUrls.length === 0) {
      wave1Tasks.push(
        runSingleTool('search_sap_help', { query: hints.helpQuery, limit: 5 }, `pre-helpsearch-${wave1Tasks.length + 1}`)
      );
    }

    const wave1Results = await Promise.all(wave1Tasks);

    // -----------------------------------------------------------------------
    // FAST PARALLEL WAVE 2: API Details + Multi-Depth Help Slice (+ EDMX Slice)
    // -----------------------------------------------------------------------
    const wave2Tasks = [];
    const apiSearchRes = wave1Results.find((r) => r.fnName === 'search_sap_apis')?.resultPayload;
    const helpSearchRes = wave1Results.find((r) => r.fnName === 'search_sap_help')?.resultPayload;
    const outlineRes = wave1Results.find((r) => r.fnName === 'outline_sap_spec')?.resultPayload;

    const topApiName =
      hints.explicitApiName ||
      apiSearchRes?.results?.find((r) => r.score >= 45)?.name ||
      apiSearchRes?.results?.[0]?.name ||
      null;

    if (topApiName) {
      wave2Tasks.push(runSingleTool('get_sap_api_details', { apiName: topApiName }, 'pre-details-1'));
    }

    if (helpSearchRes?.results?.length > 0) {
      const rankedHelp = [...helpSearchRes.results]
        .map((item) => ({ item, score: rankHelpResultForQuestion(item, qLower) }))
        .sort((a, b) => b.score - a.score);

      const topHelp = rankedHelp[0]?.item;
      if (topHelp?.url) {
        wave2Tasks.push(
          runSingleTool(
            'read_sap_help_page',
            {
              url: topHelp.url,
              depth: 3,
              maxChildPages: 2,
              followQuery: latestUserQuestion,
              maxChars: 3000
            },
            'pre-readhelp-1'
          )
        );
      }
    }

    // If user pasted an explicit EDMX / OpenAPI URL, match entity/endpoint by literal name, sap:label, or semantic synonyms in parallel!
    if (outlineRes?.ok && outlineRes.specType === 'edmx') {
      const qExpanded = expandSapQueryTerms(latestUserQuestion);
      const literalMatch = (outlineRes.entityTypes || []).find(
        (et) =>
          qLower.includes(et.name.toLowerCase()) ||
          qLower.includes(et.fullName.toLowerCase()) ||
          (et.label && qLower.includes(et.label.toLowerCase()))
      );
      const synonymOutlineMatch = !literalMatch
        ? (outlineRes.entityTypes || []).find((et) =>
            qExpanded.expandedTechnicalTerms.some(
              (syn) => et.name.toLowerCase().includes(syn.toLowerCase()) || (et.label && et.label.toLowerCase().includes(syn.toLowerCase()))
            )
          )
        : null;
      const sliceTarget = literalMatch?.name || synonymOutlineMatch?.name || hints.semanticSliceQuery;
      if (sliceTarget) {
        wave2Tasks.push(
          runSingleTool(
            'slice_edmx_entity',
            { url: outlineRes.sourceUrl, entityName: sliceTarget },
            'pre-slicedmx-1'
          )
        );
      }
    }

    if (outlineRes?.ok && outlineRes.specType === 'openapi' && hints.semanticSliceQuery) {
      const preferredMethod = /\bpost|create\b/i.test(qLower)
        ? 'POST'
        : /\bpatch|update\b/i.test(qLower)
          ? 'PATCH'
          : /\bdelete|remove\b/i.test(qLower)
            ? 'DELETE'
            : 'GET';
      const literalEp = (outlineRes.endpoints || []).find((ep) => qLower.includes(ep.path.toLowerCase()));
      wave2Tasks.push(
        runSingleTool(
          'slice_openapi_endpoint',
          {
            url: outlineRes.sourceUrl,
            path: literalEp?.path || hints.semanticSliceQuery,
            method: literalEp?.method || preferredMethod
          },
          'pre-sliceopenapi-1'
        )
      );
    }

    if (wave2Tasks.length > 0) {
      await Promise.all(wave2Tasks);
    }

    // Check if an optional parallel refinement round is needed (only when explicit spec outline lacked a slice or no evidence was found)
    const needsRefinement =
      toolEvidence.length === 0 ||
      (outlineRes?.ok &&
        !rawToolEvidence.some(
          (e) => e.tool === 'slice_edmx_entity' || e.tool === 'slice_openapi_endpoint' || e.tool === 'slice_openapi_schema'
        ));

    let finalAssistantText = '';
    let answeringModel = SYNTHESIS_MODEL;

    if (needsRefinement) {
      const preFetchedContext =
        toolEvidence.length > 0
          ? `\n\nPre-fetched live SAP evidence (already executed in parallel):\n${JSON.stringify(toolEvidence).slice(0, 6000)}`
          : '';
      const conversation = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...sanitizedMessages.slice(0, -1),
        { role: 'user', content: `${latestUserQuestion}${preFetchedContext}` }
      ];

      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        const { data: completion, usedModel } = await callGroqSafely(groq, {
          model: TOOL_MODEL,
          fallbackModels: [SYNTHESIS_MODEL, 'llama-3.3-70b-versatile'],
          messages: conversation,
          tools: GROQ_TOOLS,
          maxCompletionTokens: 750
        });
        answeringModel = usedModel;

        const assistantMsg = completion.choices?.[0]?.message;
        if (!assistantMsg) break;

        if (Array.isArray(assistantMsg.tool_calls) && assistantMsg.tool_calls.length > 0) {
          conversation.push(assistantMsg);

          // Execute all requested tool calls concurrently via Promise.all
          const executedBatch = await Promise.all(
            assistantMsg.tool_calls.map(async (tc) => {
              const fnName = tc.function?.name || 'unknown_tool';
              let parsedArgs = {};
              try {
                parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
              } catch {
                parsedArgs = {};
              }
              return runSingleTool(fnName, parsedArgs, tc.id);
            })
          );

          for (const resItem of executedBatch) {
            conversation.push({
              role: 'tool',
              tool_call_id: resItem.toolCallId,
              name: resItem.fnName,
              content: JSON.stringify(resItem.compact).slice(0, 3000)
            });
          }
          continue;
        }

        finalAssistantText = assistantMsg.content || '';
        break;
      }
    }

    const codingSpec = buildCodingSpecFromEvidence(rawToolEvidence);
    const wirepackContract = buildWirepackContractFromEvidence(rawToolEvidence, codingSpec);

    if (!finalAssistantText.trim() && toolEvidence.length > 0) {
      const synth = await synthesizeAnswerFromEvidence(groq, latestUserQuestion, toolEvidence, codingSpec);
      finalAssistantText = synth.text;
      answeringModel = synth.usedModel;
    } else if (!finalAssistantText.trim()) {
      finalAssistantText = 'No live SAP tool output or model answer was generated for this request.';
    }

    const activeSlice = pickBestActiveSlice(toolTrace);
    const citationsList = Array.from(citationsMap.values());

    return res.json({
      reply: finalAssistantText,
      answer: finalAssistantText,
      codingSpec,
      wirepackContract,
      model: answeringModel,
      toolModel: TOOL_MODEL,
      synthesisModel: SYNTHESIS_MODEL,
      toolTrace,
      citations: citationsList,
      sources: citationsList,
      activeSlice,
      specSlice: activeSlice,
      cacheStats: getCacheStats()
    });
  } catch (err) {
    const statusCode = err?.status === 401 ? 401 : err?.status === 429 ? 429 : 500;
    return res.status(statusCode).json({
      error: err?.message || 'Groq orchestration failed.',
      toolTrace,
      citations: Array.from(citationsMap.values()),
      sources: Array.from(citationsMap.values())
    });
  }
});

export { TOOL_MODEL, SYNTHESIS_MODEL };
export default app;
