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
  expandSapQueryTerms,
  rankAndSliceHelpTable,
  sliceAtWordBoundary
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

export function compactToolPayloadForLlm(toolName, payload, queryHint = '') {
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
    const isTruncated = Boolean(payload.compactSchema?.propertiesTruncated);
    return {
      ok: true,
      found: true,
      fuzzyMatched: Boolean(payload.fuzzyMatched),
      ...(payload.matchReason ? { matchReason: payload.matchReason } : {}),
      ...(Array.isArray(payload.matchedProperties) ? { matchedProperties: payload.matchedProperties.slice(0, 8) } : {}),
      sourceUrl: payload.sourceUrl,
      entitySet: payload.entitySet?.name || null,
      compactSchema: payload.compactSchema,
      truncated: isTruncated,
      ...(isTruncated
        ? {
            truncationNote: `Entity ${payload.compactSchema.name} has ${payload.compactSchema.totalProperties} properties; compactSchema is capped at 60 prioritized fields.`
          }
        : {}),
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
    const rawSchemasJson = JSON.stringify(payload.resolvedSchemas || {});
    const resolvedPreview = rawSchemasJson.slice(0, 1400);
    const paramList = payload.operation?.parameters || [];
    const isTruncated = rawSchemasJson.length > 1400 || paramList.length > 10;
    return {
      ok: true,
      found: true,
      fuzzyMatched: Boolean(payload.fuzzyMatched),
      ...(payload.matchReason ? { matchReason: payload.matchReason } : {}),
      sourceUrl: payload.sourceUrl,
      method: payload.method,
      path: payload.path,
      summary: payload.operation?.summary || '',
      parameters: paramList.slice(0, 10).map((p) => ({
        name: p.name,
        in: p.in,
        required: Boolean(p.required),
        type: p.schema?.type || p.type || null
      })),
      responseCodes: Object.keys(payload.operation?.responses || {}),
      resolvedSchemasPreview: resolvedPreview,
      truncated: isTruncated,
      ...(isTruncated
        ? {
            truncationNote: `OpenAPI slice preview clipped (${rawSchemasJson.length} schema chars, ${paramList.length} params); inspect Raw JSON or slice individual schemas.`
          }
        : {}),
      ...(Array.isArray(payload.candidatePaths) ? { candidatePaths: payload.candidatePaths.slice(0, 5) } : {})
    };
  }

  if (toolName === 'slice_openapi_schema' && payload.ok && payload.found) {
    const rawSchemaJson = JSON.stringify(payload.schema || {});
    const isTruncated = rawSchemaJson.length > 1600;
    return {
      ok: true,
      found: true,
      fuzzyMatched: Boolean(payload.fuzzyMatched),
      sourceUrl: payload.sourceUrl,
      schemaName: payload.schemaName,
      schemaPreview: rawSchemaJson.slice(0, 1600),
      truncated: isTruncated,
      ...(isTruncated ? { truncationNote: `OpenAPI schema JSON clipped at 1600 of ${rawSchemaJson.length} chars.` } : {}),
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
    const MAX_COMPACT_TABLES = 4;
    const MAX_COMPACT_TABLE_ROWS = 40;
    const rawContent = payload.content || '';
    const rawTables = payload.tables || [];
    const rawCodeBlocks = payload.codeBlocks || [];
    const contentCut = sliceAtWordBoundary(rawContent, 1600);
    const contentClipped = contentCut.truncated;

    const compactedTables = rawTables.slice(0, MAX_COMPACT_TABLES).map((t) => {
      const ranked = rankAndSliceHelpTable(t, queryHint, MAX_COMPACT_TABLE_ROWS);
      return {
        ...ranked,
        rows: ranked.rows.map((row) =>
          row.map((cell) => {
            const c = sliceAtWordBoundary(cell, 115);
            return c.truncated ? `${c.text}...` : c.text;
          })
        )
      };
    });

    const tablesClipped = rawTables.length > MAX_COMPACT_TABLES || compactedTables.some((t) => t.rowsTruncated);
    const codeClipped = rawCodeBlocks.length > 2 || rawCodeBlocks.some((cb) => cb.length > 500);
    const upstreamTruncated = Boolean(payload.truncated || payload.truncationDetails?.contentTruncated);
    const isTruncated = upstreamTruncated || contentClipped || tablesClipped || codeClipped;

    const reasons = [];
    if (payload.truncationDetails?.reason) reasons.push(payload.truncationDetails.reason);
    if (contentClipped) reasons.push(`Help excerpt clipped cleanly at word boundary (${contentCut.text.length}/${rawContent.length} chars)`);
    for (const ct of compactedTables) {
      if (ct.rowsTruncated) {
        reasons.push(
          `Table "${ct.pageTitle || 'Help Table'}" shows ${ct.includedRows}/${ct.totalRows} rows; use followQuery or sectionQuery to narrow results`
        );
      }
    }
    if (rawTables.length > MAX_COMPACT_TABLES) {
      reasons.push(`Help HTML tables capped at ${MAX_COMPACT_TABLES} of ${rawTables.length} tables`);
    }
    if (codeClipped) reasons.push(`Help code blocks capped (<=2 blocks, <=500 chars each)`);

    const outlineHeadings = (payload.outline || [])
      .map((o) => o?.heading)
      .filter(Boolean)
      .slice(0, 10);

    return {
      ok: true,
      title: payload.title,
      officialUrl: payload.officialUrl || payload.sourceUrl,
      depthReached: payload.depthReached || 1,
      traversedPages: payload.traversedPages || [],
      ...(outlineHeadings.length > 0 ? { outlineHeadings } : {}),
      tables: compactedTables,
      codeBlocks: rawCodeBlocks.slice(0, 2).map((cb) => sliceAtWordBoundary(cb, 500).text),
      childLinks: (payload.childLinks || []).slice(0, 5).map((cl) => ({ title: cl.title, url: cl.url })),
      content: contentCut.text,
      truncated: isTruncated,
      ...(isTruncated ? { truncationNote: Array.from(new Set(reasons)).join('; ') } : {}),
      ...(payload.truncationDetails ? { truncationDetails: payload.truncationDetails } : {})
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

export function analyzeEvidenceGapsAndFollowUps(
  userQuestion,
  rawToolEvidence = [],
  codingSpec = null,
  compactedEvidence = []
) {
  const question = String(userQuestion || '');
  const qLower = question.toLowerCase();
  const evidenceCorpus = JSON.stringify({
    rawToolEvidence,
    codingSpec
  }).toLowerCase();

  const missingRequestedTargets = [];
  const truncationNoteSet = new Set(codingSpec?.completeness?.truncationNotes || []);
  const childLinkMap = new Map();

  for (const cl of codingSpec?.completeness?.unfollowedChildLinks || []) {
    if (cl?.url && cl?.title && !childLinkMap.has(cl.url)) {
      childLinkMap.set(cl.url, { title: cl.title, url: cl.url });
    }
  }

  for (const item of [...(compactedEvidence || []), ...(rawToolEvidence || [])]) {
    const out = item?.output || item?.sliceData;
    if (!out || typeof out !== 'object') continue;
    if (out.truncationNote) truncationNoteSet.add(out.truncationNote);
    else if (out.truncationDetails?.reason) truncationNoteSet.add(out.truncationDetails.reason);
    else if (out.truncated) truncationNoteSet.add(`${item.tool || 'Tool'} output was truncated to stay within budget.`);

    for (const tbl of out.tables || []) {
      if (tbl?.rowsTruncated) {
        truncationNoteSet.add(
          `Table "${tbl.pageTitle || 'Help Table'}" truncated (${tbl.includedRows}/${tbl.totalRows} rows shown); pass sectionQuery or followQuery to narrow rows.`
        );
      }
    }

    for (const cl of out.childLinks || []) {
      if (
        cl?.url &&
        cl?.title &&
        !/\/link-disclaimer\b|\.(?:xlsx?|pdf|zip|csv)(?:$|\?)/i.test(cl.url) &&
        !childLinkMap.has(cl.url)
      ) {
        childLinkMap.set(cl.url, { title: cl.title, url: cl.url });
      }
    }
  }

  // 1. Check requested communication scenarios (e.g., SAP_COM_0109)
  const comMatches = Array.from(new Set(question.match(/\bSAP_COM_\d+\b/gi) || [])).map((m) => m.toUpperCase());
  for (const comId of comMatches) {
    if (!evidenceCorpus.includes(comId.toLowerCase())) {
      missingRequestedTargets.push(`Communication scenario ${comId} was not found in the retrieved slices.`);
    }
  }
  if (
    comMatches.length === 0 &&
    /communication\s+scenario/i.test(question) &&
    (codingSpec?.authentication?.communicationScenarios?.length || 0) === 0 &&
    !/sap_com_\d+/i.test(evidenceCorpus)
  ) {
    missingRequestedTargets.push('Communication scenario ID (SAP_COM_*) was not returned in the retrieved slices.');
  }

  // 2. Check requested OData navigation paths / properties (e.g., /to_Item or to_BusinessPartnerAddress)
  const navMatches = Array.from(new Set(question.match(/(?:\/)?\bto_[A-Za-z0-9_]+\b/g) || []));
  for (const rawNav of navMatches) {
    const cleanNav = rawNav.replace(/^\//, '');
    const navFoundInEvidence = evidenceCorpus.includes(cleanNav.toLowerCase());
    const navOpOrTargetSliced =
      (codingSpec?.operations || []).some((op) => String(op.path || '').toLowerCase().includes(cleanNav.toLowerCase())) ||
      (codingSpec?.entities || []).some((ent) =>
        String(ent.entitySet || ent.entityType || '')
          .toLowerCase()
          .includes(cleanNav.replace(/^to_/, '').toLowerCase())
      );

    if (!navFoundInEvidence) {
      missingRequestedTargets.push(`Navigation path ${rawNav} did not appear in the retrieved slices.`);
    } else if (!navOpOrTargetSliced) {
      missingRequestedTargets.push(
        `Navigation property ${rawNav} appears in metadata, but its target child entity/operation payload was not sliced yet.`
      );
    }
  }

  // 3. Check explicit entity / API names mentioned in the question
  const explicitTechNames = Array.from(
    new Set(question.match(/\b(?:API|OP_API|CE)_[A-Z0-9_]+\b/gi) || [])
  ).map((s) => s.toUpperCase());
  for (const tech of explicitTechNames) {
    if (!evidenceCorpus.includes(tech.toLowerCase())) {
      missingRequestedTargets.push(`Technical API identifier ${tech} did not appear in retrieved outputs.`);
    }
  }

  // 4. Build up to 3 concrete, actionable follow-up queries
  const queries = [];
  const addQuery = (q) => {
    const trimmed = String(q || '').replace(/\s+/g, ' ').trim();
    if (trimmed && !queries.includes(trimmed) && queries.length < 3) {
      queries.push(trimmed);
    }
  };

  const apiLabel = codingSpec?.apiName || codingSpec?.title || 'this SAP API';
  const unfollowedChildren = Array.from(childLinkMap.values());

  for (const comId of comMatches) {
    if (!evidenceCorpus.includes(comId.toLowerCase())) {
      addQuery(`Search SAP Help Portal for communication scenario ${comId} setup and authentication for ${apiLabel}`);
    }
  }

  for (const rawNav of navMatches) {
    const cleanNav = rawNav.replace(/^\//, '');
    const suffix = cleanNav.replace(/^to_/, '');
    const navEntityUrl = (codingSpec?.entities || []).find((e) => e.sourceUrl && String(e.sourceUrl).includes('api.sap.com'))?.sourceUrl;
    if (navEntityUrl) {
      addQuery(`Slice ${suffix} fields and key properties from ${navEntityUrl}`);
    } else {
      addQuery(`Search SAP Help Portal for ${apiLabel} ${cleanNav} entity fields and sample payload`);
    }
  }

  // Score unfollowed Help child links by overlap with question/missing terms + coding relevance
  const scoredChildren = unfollowedChildren
    .map((cl) => {
      const tLower = cl.title.toLowerCase();
      let score = 0;
      if (/item|create|header|auth|communication|scenario|overview|operations|business partner|sales order/i.test(tLower)) {
        score += 10;
      }
      for (const tok of qLower.split(/[^a-z0-9_]+/).filter((w) => w.length >= 3)) {
        if (tLower.includes(tok)) score += 15;
      }
      return { ...cl, score };
    })
    .sort((a, b) => b.score - a.score);

  for (const child of scoredChildren) {
    if (queries.length >= 3) break;
    addQuery(`Read "${child.title}" at ${child.url}`);
  }

  if (queries.length < 3 && codingSpec?.completeness?.requiresApiHubKey) {
    addQuery(`Search SAP Help Portal for ${apiLabel} mandatory fields, headers, and sample payload`);
  }

  if (queries.length < 3 && truncationNoteSet.size > 0) {
    const topHelpUrl = (codingSpec?.sources || []).find((u) => u.includes('help.sap.com/docs/'));
    if (topHelpUrl) {
      addQuery(`Read ${topHelpUrl} focusing on authentication, communication scenarios, and item payload tables`);
    }
  }

  return {
    truncationNotes: Array.from(truncationNoteSet),
    missingRequestedTargets,
    unfollowedChildLinks: scoredChildren.slice(0, 5).map(({ title, url }) => ({ title, url })),
    suggestedQueries: queries
  };
}

async function synthesizeAnswerFromEvidence(
  groq,
  userQuestion,
  toolEvidence,
  codingSpec,
  evidenceGaps = null
) {
  const gaps = evidenceGaps || analyzeEvidenceGapsAndFollowUps(userQuestion, toolEvidence, codingSpec, toolEvidence);
  const conciseHighlights = toolEvidence
    .filter((e) => e.tool === 'read_sap_help_page' || e.tool === 'slice_edmx_entity' || e.tool === 'slice_openapi_endpoint')
    .map((e) => ({
      tool: e.tool,
      title: e.output?.title || e.output?.entitySet || (e.output?.path ? `${e.output.method} ${e.output.path}` : null),
      officialUrl: e.output?.officialUrl || e.output?.sourceUrl || null,
      ...(e.output?.fuzzyMatched ? { fuzzyMatched: true, matchReason: e.output.matchReason } : {}),
      ...(Array.isArray(e.output?.matchedProperties) ? { matchedProperties: e.output.matchedProperties } : {}),
      ...(e.output?.truncated ? { truncated: true, truncationNote: e.output.truncationNote || 'Slice content truncated.' } : {}),
      ...(Array.isArray(e.output?.outlineHeadings) && e.output.outlineHeadings.length > 0
        ? { outlineHeadings: e.output.outlineHeadings.slice(0, 8) }
        : {}),
      ...(Array.isArray(e.output?.tables) && e.output.tables.length > 0
        ? {
            tables: e.output.tables.slice(0, 4).map((t) => ({
              ...(t.pageTitle ? { pageTitle: t.pageTitle } : {}),
              headers: t.headers,
              totalRows: t.totalRows ?? (t.rows || []).length,
              includedRows: t.includedRows ?? (t.rows || []).length,
              rowsTruncated: Boolean(t.rowsTruncated),
              rows: (t.rows || []).map((r) => (Array.isArray(r) ? r.join(' | ') : String(r)))
            }))
          }
        : {}),
      excerpt: e.output?.content ? sliceAtWordBoundary(e.output.content, 1100).text : undefined,
      compactSchema: e.output?.compactSchema || undefined,
      ...(Array.isArray(e.output?.childLinks) && e.output.childLinks.length > 0
        ? { childLinks: e.output.childLinks.slice(0, 3) }
        : {}),
      ...(e.output?.resolvedSchemasPreview ? { resolvedSchemasPreview: e.output.resolvedSchemasPreview.slice(0, 800) } : {})
    }));

  const compactCodingSpec = codingSpec
    ? {
        ...codingSpec,
        entities: (codingSpec.entities || []).slice(0, 6).map((ent) => ({
          ...ent,
          mandatoryFields: (ent.mandatoryFields || []).slice(0, 15),
          optionalFields: (ent.optionalFields || []).slice(0, 8),
          ...(Array.isArray(ent.optionalFields) && ent.optionalFields.length > 8
            ? { totalOptionalFields: ent.optionalFields.length }
            : {}),
          properties: (ent.properties || []).slice(0, 18)
        }))
      }
    : null;

  const evidencePayload = {
    truncationNotes: gaps.truncationNotes,
    missingRequestedTargets: gaps.missingRequestedTargets,
    unfollowedChildLinks: gaps.unfollowedChildLinks,
    suggestedFollowUps: gaps.suggestedQueries,
    highlights: conciseHighlights,
    codingSpecSummary: compactCodingSpec
  };

  // Shrink prose excerpts cleanly before ever cutting extracted table rows under the token ceiling
  const MAX_SYNTH_EVIDENCE_CHARS = 9500;
  let evidenceJson = JSON.stringify(evidencePayload);
  if (evidenceJson.length > MAX_SYNTH_EVIDENCE_CHARS) {
    for (const h of evidencePayload.highlights) {
      if (h.excerpt) h.excerpt = sliceAtWordBoundary(h.excerpt, 350).text;
    }
    evidenceJson = JSON.stringify(evidencePayload);
  }
  if (evidenceJson.length > MAX_SYNTH_EVIDENCE_CHARS) {
    for (const h of evidencePayload.highlights) {
      if (h.excerpt) delete h.excerpt;
    }
    if (evidencePayload.codingSpecSummary?.samplePayloads) {
      evidencePayload.codingSpecSummary.samplePayloads = evidencePayload.codingSpecSummary.samplePayloads.slice(0, 1);
    }
    evidenceJson = JSON.stringify(evidencePayload).slice(0, MAX_SYNTH_EVIDENCE_CHARS);
  }

  const { data, usedModel } = await callGroqSafely(groq, {
    model: SYNTHESIS_MODEL,
    fallbackModels: [TOOL_MODEL, 'llama-3.3-70b-versatile'],
    maxCompletionTokens: 1800,
    messages: [
      {
        role: 'system',
        content:
          'You are the SAP Official Live Spec Assistant. Synthesize a clear, accurate, well-structured Markdown answer using ONLY the provided live SAP tool outputs and codingSpecSummary. Include: (1) API & base URLs, (2) Auth & required headers (including X-CSRF-Token if applicable), (3) Endpoints / Entity Sets / Keys / Mandatory fields / Extracted Table Items: when highlights[].tables contains rows (such as BAdIs, BAPIs, IMG entries, or fields), account for ALL rows present in those extracted tables for the queried topic without silently skipping or dropping individual rows (preserve exact technical identifiers like BADI_ICL_*), (4) Sample payload if present, and (5) Completeness & Truncation Disclosure: NEVER smooth over cut-off sentences, [truncated] markers, or clipped tables—explicitly report exact row counts when rowsTruncated: true (includedRows/totalRows) or content cutoffs (from truncated: true / truncationNotes), provide a ready-to-use sectionQuery or followQuery (referencing outlineHeadings when present), and state when any requested detail (from missingRequestedTargets, e.g. SAP_COM_* or /to_*) was absent. End with a "## Suggested Follow-Up Queries" section containing 2-3 concise natural-language chat prompts (based on suggestedFollowUps and unfollowedChildLinks; no raw curl/GET code blocks). Cite exact https://api.sap.com/... and https://help.sap.com/... URLs as normal Markdown links (never use 【...】 brackets). STRICT ZERO-HALLUCINATION RULE: Never invent endpoints, entity set names, BAdIs, fields, communication scenarios, or request skeletons.'
      },
      {
        role: 'user',
        content: `User Question:\n${userQuestion}\n\nLive SAP Tool Evidence (JSON):\n${evidenceJson}`
      }
    ]
  });

  const choice = data.choices?.[0];
  let text =
    choice?.message?.content?.trim() ||
    'Live SAP data was retrieved (see Tool Trace and Live Spec Slice), but synthesis returned empty text.';

  const hitLengthLimit = choice?.finish_reason === 'length';
  const hasFollowUpHeading = /Suggested\s+Follow[\u2010-\u2015-]Up/i.test(text);
  const hasTruncationHeading = /Completeness|Truncation/i.test(text);
  if (
    hitLengthLimit ||
    ((gaps.truncationNotes.length > 0 || gaps.missingRequestedTargets.length > 0 || gaps.suggestedQueries.length > 0) &&
      !hasFollowUpHeading)
  ) {
    const gapBullets = [
      ...(hitLengthLimit ? ['Model synthesis output hit maxCompletionTokens before completing all sections.'] : []),
      ...gaps.truncationNotes.map((n) => `Truncated slice: ${n}`),
      ...gaps.missingRequestedTargets.map((m) => `Missing in current slice: ${m}`)
    ];
    if (gapBullets.length > 0 && !hasTruncationHeading) {
      text += `\n\n### Completeness & Truncation Notes\n${gapBullets.map((b) => `- ${b}`).join('\n')}`;
    }
    if (gaps.suggestedQueries.length > 0 && !hasFollowUpHeading) {
      text += `\n\n## Suggested Follow-Up Queries\n${gaps.suggestedQueries.map((q) => `- ${q}`).join('\n')}`;
    }
  }

  return {
    text,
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

  const latestUserQuestion =
    [...sanitizedMessages].reverse().find((m) => m.role === 'user')?.content || '';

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

    const compactForLlm = compactToolPayloadForLlm(fnName, resultPayload, latestUserQuestion);
    toolEvidence.push({ tool: fnName, args: parsedArgs, output: compactForLlm });
    rawToolEvidence.push({ tool: fnName, args: parsedArgs, output: resultPayload });

    return { skipped: false, toolCallId, fnName, resultPayload, compact: compactForLlm };
  };

  try {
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
    const evidenceGaps = analyzeEvidenceGapsAndFollowUps(
      latestUserQuestion,
      rawToolEvidence,
      codingSpec,
      toolEvidence
    );

    if (!finalAssistantText.trim() && toolEvidence.length > 0) {
      const synth = await synthesizeAnswerFromEvidence(
        groq,
        latestUserQuestion,
        toolEvidence,
        codingSpec,
        evidenceGaps
      );
      finalAssistantText = synth.text;
      answeringModel = synth.usedModel;
    } else if (!finalAssistantText.trim()) {
      finalAssistantText = 'No live SAP tool output or model answer was generated for this request.';
    } else if (
      (evidenceGaps.missingRequestedTargets.length > 0 || evidenceGaps.truncationNotes.length > 0) &&
      !/Suggested\s+Follow[\u2010-\u2015-]Up/i.test(finalAssistantText)
    ) {
      const notes = [
        ...evidenceGaps.truncationNotes.map((n) => `- Truncation: ${n}`),
        ...evidenceGaps.missingRequestedTargets.map((m) => `- Missing in current slice: ${m}`)
      ];
      const followUps = evidenceGaps.suggestedQueries.map((q) => `- ${q}`);
      finalAssistantText += `\n\n### Slice Completeness & Truncation Notes\n${notes.join('\n')}${
        followUps.length > 0 ? `\n\n## Suggested Follow-Up Queries\n${followUps.join('\n')}` : ''
      }`;
    }

    const activeSlice = pickBestActiveSlice(toolTrace);
    const citationsList = Array.from(citationsMap.values());

    return res.json({
      reply: finalAssistantText,
      answer: finalAssistantText,
      codingSpec,
      wirepackContract,
      suggestedQueries: evidenceGaps.suggestedQueries,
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
