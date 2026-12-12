import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import Groq from 'groq-sdk';
import {
  ALLOWED_SAP_HOSTS,
  SAP_TOOL_DEFINITIONS,
  executeSapTool,
  getCacheStats,
  clearSapCache,
  assertOfficialSapUrl
} from '../slicer/sapTools.js';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 4000;
const TOOL_MODEL = process.env.GROQ_TOOL_MODEL || 'openai/gpt-oss-20b';
const SYNTHESIS_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const MAX_TOOL_ROUNDS = 8;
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
   - Call search_sap_apis (and/or search_sap_help) ONCE to locate the target API or Help Portal topic.
   - Call get_sap_api_details or outline_sap_spec ONCE to inspect available metadata, paths, or entity sets.
   - Call precision-slice tools (slice_openapi_endpoint, slice_openapi_schema, slice_edmx_entity, or read_sap_help_page) for AT MOST 1-2 primary entities, endpoints, or documentation pages directly relevant to the user's question.
   - Do NOT slice every entity set sequentially.
   - Do NOT repeat any tool call with identical arguments.
   - As soon as you have enough live evidence, STOP calling tools immediately and compose a clear, structured, cited answer using exact officialUrl values.
3. AUTHENTICATION TRANSPARENCY: If get_sap_api_details indicates rawSpecDownloadRequiresApiKey: true (or a tool returns requiresAuth: true on /$value), do NOT retry /$value?type=json or /$value?type=edmx. Immediately use search_sap_help + read_sap_help_page (or https://api.sap.com/odata/1.0/catalog.svc/$metadata for catalog EDMX queries) and state clearly what was retrieved live without inventing unverified fields.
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

  // Pass 1: Compact older role:"tool" messages (all except the newest tool message) down to 600 chars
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

  // Pass 2: If still over budget, trim the newest role:"tool" message proportionally (minimum 800 chars)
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

async function callGroqSafely(groq, { model, messages, tools, maxCompletionTokens }) {
  let budget = SAFE_INPUT_TOKEN_BUDGET;
  let currentMaxOut = maxCompletionTokens;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const boundedMessages = compactMessagesToBudget(messages, tools, budget);

    try {
      const { data, response } = await groq.chat.completions
        .create({
          model,
          temperature: 0,
          max_completion_tokens: currentMaxOut,
          messages: boundedMessages,
          ...(tools ? { tools, tool_choice: 'auto' } : {})
        })
        .withResponse();

      const remainingHeader = response?.headers?.get?.('x-ratelimit-remaining-tokens');
      if (remainingHeader !== null && remainingHeader !== undefined) {
        const remainingTokens = Number(remainingHeader);
        if (Number.isFinite(remainingTokens) && remainingTokens < 2500) {
          await sleep(3000);
        }
      }

      return data;
    } catch (err) {
      const status = err?.status || err?.statusCode;
      const errMsg = String(err?.message || '');

      // HTTP 413: single request too large -> immediately shrink budget & output cap without sleeping
      if (status === 413 || errMsg.includes('413') || /request too large/i.test(errMsg)) {
        budget = Math.floor(budget * 0.65);
        currentMaxOut = Math.max(400, Math.floor(currentMaxOut * 0.75));
        if (attempt < 3) continue;
      }

      // HTTP 429: rolling TPM window limit -> honor retry-after unless daily quota exhausted (> 65s)
      if (status === 429 || errMsg.includes('429') || /rate_limit_exceeded/i.test(errMsg)) {
        const retryAfterSec = parseRetryAfterSeconds(err);
        if (retryAfterSec > 65) {
          throw new Error(
            `Groq daily token quota (TPD) exhausted for ${model} (retry-after: ${retryAfterSec}s). Please wait or check Groq console limits.`
          );
        }
        if (attempt < 3) {
          await sleep((retryAfterSec + 1) * 1000);
          continue;
        }
      }

      throw err;
    }
  }

  throw new Error(`Groq call to ${model} exhausted retry attempts.`);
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
  if (toolName === 'slice_openapi_endpoint') return result.found ? `${result.method} ${result.path} sliced` : 'Endpoint not found';
  if (toolName === 'slice_openapi_schema') return result.found ? `Schema ${result.schemaName} sliced` : 'Schema not found';
  if (toolName === 'slice_edmx_entity') return result.found ? `Entity ${result.entityType?.name || result.entitySet?.name} sliced` : 'Entity not found';
  if (toolName === 'read_sap_help_page') return `Help page sliced: ${result.title}`;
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
      sourceUrl: payload.sourceUrl,
      entitySet: payload.entitySet?.name || null,
      compactSchema: payload.compactSchema
    };
  }

  if (toolName === 'read_sap_help_page' && payload.ok) {
    return {
      ok: true,
      title: payload.title,
      officialUrl: payload.officialUrl || payload.sourceUrl,
      outline: (payload.outline || []).slice(0, 12),
      content: (payload.content || '').slice(0, 2800),
      truncated: payload.truncated
    };
  }

  return payload;
}

async function synthesizeAnswerFromEvidence(groq, userQuestion, toolEvidence) {
  const evidenceJson = JSON.stringify(toolEvidence, null, 2).slice(0, 11000);
  const synthesis = await callGroqSafely(groq, {
    model: SYNTHESIS_MODEL,
    maxCompletionTokens: 1200,
    messages: [
      {
        role: 'system',
        content:
          'You are the SAP Official Live Spec Assistant. Synthesize a clear, accurate, well-structured Markdown answer using ONLY the provided live SAP tool outputs. Cite exact https://api.sap.com/... and https://help.sap.com/... URLs as normal Markdown links (never use 【...】 brackets). Never invent endpoints, entity sets, fields, or URLs. If a raw /$value spec required authentication (requiresAuth: true), note that clearly and base your answer on the live metadata and Help Portal slices retrieved.'
      },
      {
        role: 'user',
        content: `User Question:\n${userQuestion}\n\nLive SAP Tool Evidence (JSON):\n${evidenceJson}`
      }
    ]
  });

  return (
    synthesis.choices?.[0]?.message?.content?.trim() ||
    'Live SAP data was retrieved (see Tool Trace and Live Spec Slice), but synthesis returned empty text.'
  );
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
    return res.json({
      ok: true,
      toolName,
      phase: classifyToolPhase(toolName),
      durationMs: Date.now() - startedAt,
      cacheHit: Boolean(data?.cacheHit),
      summary: summarizeToolResult(toolName, data),
      data,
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
  const conversation = [{ role: 'system', content: SYSTEM_PROMPT }, ...sanitizedMessages];
  const toolTrace = [];
  const toolEvidence = [];
  const seenCalls = new Set();
  const citationsMap = new Map();

  try {
    let finalAssistantText = '';
    let answeringModel = TOOL_MODEL;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const completion = await callGroqSafely(groq, {
        model: TOOL_MODEL,
        messages: conversation,
        tools: GROQ_TOOLS,
        maxCompletionTokens: 750
      });

      const choice = completion.choices?.[0];
      const assistantMsg = choice?.message;
      if (!assistantMsg) {
        throw new Error('Groq returned an empty response choice.');
      }

      if (Array.isArray(assistantMsg.tool_calls) && assistantMsg.tool_calls.length > 0) {
        conversation.push(assistantMsg);

        for (const tc of assistantMsg.tool_calls) {
          const fnName = tc.function?.name || 'unknown_tool';
          let parsedArgs = {};
          try {
            parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            parsedArgs = {};
          }

          const callKey = `${fnName}:${JSON.stringify(canonicalizeArgs(parsedArgs))}`;
          if (seenCalls.has(callKey)) {
            toolTrace.push({
              id: tc.id || `step-${toolTrace.length + 1}`,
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

            conversation.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: fnName,
              content: JSON.stringify({
                notice:
                  'Duplicate tool call blocked. You already retrieved this exact data earlier. Stop calling tools and write your final grounded answer now.'
              })
            });
            continue;
          }
          seenCalls.add(callKey);

          const stepStarted = Date.now();
          let resultPayload;
          let status = 'ok';

          try {
            resultPayload = await executeSapTool(fnName, parsedArgs, {
              apiKey: process.env.SAP_API_HUB_KEY || undefined
            });
            extractCitationsFromResult(resultPayload, citationsMap);
          } catch (toolErr) {
            status = 'error';
            resultPayload = { ok: false, error: toolErr.message || 'Tool execution failed.' };
          }

          const traceItem = {
            id: tc.id || `step-${toolTrace.length + 1}`,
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

          const serialized = JSON.stringify(compactForLlm).slice(0, 3000);

          conversation.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: fnName,
            content: serialized
          });
        }
        continue;
      }

      finalAssistantText = assistantMsg.content || '';
      break;
    }

    if (!finalAssistantText.trim() && toolEvidence.length > 0) {
      const latestUserQuestion =
        [...sanitizedMessages].reverse().find((m) => m.role === 'user')?.content || '';
      answeringModel = SYNTHESIS_MODEL;
      finalAssistantText = await synthesizeAnswerFromEvidence(groq, latestUserQuestion, toolEvidence);
    } else if (!finalAssistantText.trim()) {
      finalAssistantText = 'No live SAP tool output or model answer was generated for this request.';
    }

    const activeSlice = pickBestActiveSlice(toolTrace);
    const citationsList = Array.from(citationsMap.values());

    return res.json({
      reply: finalAssistantText,
      answer: finalAssistantText,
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

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`SAP Official Live Spec Server listening on http://localhost:${PORT}`);
    console.log(`Tool model: ${TOOL_MODEL} | Synthesis model: ${SYNTHESIS_MODEL}`);
    console.log(`Allowed hosts: ${Array.from(ALLOWED_SAP_HOSTS).join(', ')}`);
  });
}

export default app;
