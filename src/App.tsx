import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Bar,
  BusyIndicator,
  Button,
  Card,
  CardHeader,
  Dialog,
  Icon,
  IllustratedMessage,
  Input,
  MessageStrip,
  Panel,
  ShellBar,
  ShellBarItem,
  Tab,
  TabContainer,
  Tag,
  Text,
  TextArea,
  Title
} from '@ui5/webcomponents-react';

interface Citation {
  url: string;
  title: string;
  host: string;
  kind: string;
}

interface SliceStats {
  rawBytes?: number;
  outlineBytes?: number;
  sliceBytes?: number;
  reductionPercent?: number;
}

interface CodingSpec {
  apiName: string | null;
  title: string | null;
  protocol: string | null;
  version: string | null;
  baseUrls: string[];
  sandboxUrl: string | null;
  authentication: {
    methods: string[];
    csrfRequired: boolean;
    requiredHeaders: string[];
    communicationScenarios: string[];
  };
  operations: Array<Record<string, unknown>>;
  entities: Array<Record<string, unknown>>;
  samplePayloads: string[];
  sources: string[];
  completeness: {
    status: 'complete' | 'partial';
    requiresApiHubKey: boolean;
    depthReached: number;
    missingParts: string[];
    unfollowedChildLinksCount: number;
  };
}

interface WirepackFieldContract {
  kind: string;
  sapType: string;
  preserve_leading_zeros: boolean;
  max_length: number | null;
  numeric_type: string | null;
  scale: number | null;
  int64_protected: boolean;
  required: boolean;
  isKey: boolean;
  sapLabel: string | null;
  reason: string;
}

interface WirepackContract {
  targetName: string;
  entityType: string | null;
  protocol: string;
  stripOdata: boolean;
  completeness: 'complete' | 'partial';
  requiresApiHubKey: boolean;
  fieldCount: number;
  keyFields: string[];
  focusFields: string[];
  fieldContracts: Record<string, WirepackFieldContract>;
  outputKeyMapPreview: Record<string, string>;
  decisionSpec: {
    actions: string[];
    requiredEvidence: string[];
  };
  pythonSnippet: string;
}

interface ToolTraceItem {
  id: string;
  stepNumber: number;
  phase: 'Search' | 'Outline' | 'Precision Slice';
  toolName: string;
  args: Record<string, unknown>;
  durationMs: number;
  cacheHit: boolean;
  status: 'ok' | 'error' | 'skipped-duplicate';
  summary: string;
  stats: SliceStats | null;
  sliceData: Record<string, unknown>;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  model?: string;
  toolTrace?: ToolTraceItem[];
  citations?: Citation[];
  codingSpec?: CodingSpec | null;
  wirepackContract?: WirepackContract | null;
  suggestedQueries?: string[];
}

interface HealthState {
  status: string;
  model: string;
  groqConfigured: boolean;
  sapApiHubKeyConfigured: boolean;
  zeroRag: boolean;
  allowedHosts: string[];
  cacheStats: {
    activeEntries: number;
    ttlMs: number;
    hits: number;
    misses: number;
  };
}

const SAMPLE_PROMPTS = [
  'Find the SAP S/4HANA Business Partner (A2X) API details, communication scenarios, and Help Portal docs.',
  'Outline https://api.sap.com/odata/1.0/catalog.svc/$metadata and precision-slice the APIContent.API entity.',
  'Search SAP Help Portal for Sales Order OData API setup and slice the key overview section.'
];

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderInlineMarkdown(text: string): Array<string | ReactNode> {
  const parts: Array<string | ReactNode> = [];
  const tokenRegex = /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|(https?:\/\/[^\s<>()]+))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyCounter = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }

    if (match[2] && match[3]) {
      parts.push(
        <a key={`lnk-${keyCounter++}`} href={match[3]} target="_blank" rel="noopener noreferrer">
          {match[2]}
        </a>
      );
    } else if (match[4]) {
      parts.push(<code key={`code-${keyCounter++}`}>{match[4]}</code>);
    } else if (match[5]) {
      parts.push(<strong key={`b-${keyCounter++}`}>{match[5]}</strong>);
    } else if (match[6]) {
      parts.push(
        <a key={`url-${keyCounter++}`} href={match[6]} target="_blank" rel="noopener noreferrer">
          {match[6]}
        </a>
      );
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function MarkdownView({ content }: { content: string }) {
  const blocks = useMemo(() => {
    const lines = content.split('\n');
    const out: ReactNode[] = [];
    let i = 0;
    let key = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (line.trim().startsWith('```')) {
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          codeLines.push(lines[i]);
          i += 1;
        }
        i += 1;
        out.push(
          <pre key={`pre-${key++}`}>
            <code>{codeLines.join('\n')}</code>
          </pre>
        );
        continue;
      }

      const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const text = headingMatch[2];
        if (level === 1) out.push(<h1 key={`h-${key++}`}>{renderInlineMarkdown(text)}</h1>);
        else if (level === 2) out.push(<h2 key={`h-${key++}`}>{renderInlineMarkdown(text)}</h2>);
        else if (level === 3) out.push(<h3 key={`h-${key++}`}>{renderInlineMarkdown(text)}</h3>);
        else out.push(<h4 key={`h-${key++}`}>{renderInlineMarkdown(text)}</h4>);
        i += 1;
        continue;
      }

      if (line.trim().startsWith('- ') || line.trim().startsWith('* ')) {
        const items: string[] = [];
        while (i < lines.length && (lines[i].trim().startsWith('- ') || lines[i].trim().startsWith('* '))) {
          items.push(lines[i].trim().slice(2));
          i += 1;
        }
        out.push(
          <ul key={`ul-${key++}`}>
            {items.map((item, idx) => (
              <li key={`li-${idx}`}>{renderInlineMarkdown(item)}</li>
            ))}
          </ul>
        );
        continue;
      }

      if (line.trim().startsWith('|')) {
        const rows: string[][] = [];
        while (i < lines.length && lines[i].trim().startsWith('|')) {
          const rawRow = lines[i].trim();
          if (!/^\|[\s:-|]+\|$/.test(rawRow)) {
            rows.push(
              rawRow
                .slice(1, -1)
                .split('|')
                .map((c) => c.trim())
            );
          }
          i += 1;
        }
        if (rows.length > 0) {
          const [header, ...body] = rows;
          out.push(
            <table key={`tbl-${key++}`} className="slice-table" style={{ margin: '0.5rem 0' }}>
              <thead>
                <tr>
                  {header.map((cell, idx) => (
                    <th key={`th-${idx}`}>{renderInlineMarkdown(cell)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {body.map((r, rIdx) => (
                  <tr key={`tr-${rIdx}`}>
                    {r.map((cell, cIdx) => (
                      <td key={`td-${cIdx}`}>{renderInlineMarkdown(cell)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          );
        }
        continue;
      }

      if (!line.trim()) {
        i += 1;
        continue;
      }

      out.push(<p key={`p-${key++}`}>{renderInlineMarkdown(line)}</p>);
      i += 1;
    }

    return out;
  }, [content]);

  return <div className="md-body">{blocks}</div>;
}

function StructuredSliceView({
  trace,
  onRunQuickTool
}: {
  trace: ToolTraceItem;
  onRunQuickTool: (toolName: string, args: Record<string, unknown>) => void;
}) {
  const data = trace.sliceData as Record<string, any>;
  if (!data) return null;

  if (data.requiresAuth) {
    return (
      <MessageStrip design="Critical" hideCloseButton>
        {String(data.message || 'Authentication required for raw /$value download.')}{' '}
        {data.suggestedFallback ? String(data.suggestedFallback) : ''}
      </MessageStrip>
    );
  }

  if (data.error) {
    return (
      <MessageStrip design="Negative" hideCloseButton>
        {String(data.error)}
      </MessageStrip>
    );
  }

  // 1. Search SAP APIs
  if (trace.toolName === 'search_sap_apis' && Array.isArray(data.results)) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
        <Text style={{ fontSize: '0.82rem', color: 'var(--sap-muted)' }}>
          Scanned {data.totalCatalogScanned} live entries from api.sap.com for "{data.query}" ({data.resultCount} matches).
        </Text>
        {data.results.length === 0 ? (
          <MessageStrip design="Information" hideCloseButton>
            No matching SAP APIs found for "{data.query}".
          </MessageStrip>
        ) : (
          <div className="slice-table-wrap">
            <table className="slice-table">
              <thead>
                <tr>
                  <th>API Name &amp; Title</th>
                  <th>Type</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {data.results.map((item: any) => (
                  <tr key={item.name}>
                    <td>
                      <strong>{item.title || item.name}</strong>
                      <div style={{ fontSize: '0.75rem', color: 'var(--sap-muted)' }}>
                        <code>{item.name}</code> {item.version ? `v${item.version}` : ''}
                      </div>
                      {item.shortText && (
                        <div style={{ fontSize: '0.76rem', marginTop: '0.2rem' }}>{item.shortText}</div>
                      )}
                      {item.officialUrl && (
                        <div style={{ marginTop: '0.2rem' }}>
                          <a href={item.officialUrl} target="_blank" rel="noopener noreferrer" style={{ fontSize: '0.74rem' }}>
                            Open on api.sap.com
                          </a>
                        </div>
                      )}
                    </td>
                    <td>
                      <Tag design="Information" hideStateIcon size="S">
                        {item.serviceCode || 'API'}
                      </Tag>
                    </td>
                    <td>
                      <Button
                        design="Transparent"
                        onClick={() => onRunQuickTool('get_sap_api_details', { apiName: item.name })}
                      >
                        Outline
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  // 2. Get SAP API Details
  if (trace.toolName === 'get_sap_api_details' && data.found) {
    const labels = data.documentationLabels || {};
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <Card header={<CardHeader titleText={data.title} subtitleText={`${data.name} • ${data.serviceCode} v${data.version}`} />}>
          <div style={{ padding: '0.75rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            <Text>{data.description || data.shortText}</Text>
            {data.rawSpecAccessNote && (
              <MessageStrip design="Information" hideCloseButton>
                {String(data.rawSpecAccessNote)}
              </MessageStrip>
            )}
            {data.officialUrls && (
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                {data.officialUrls.openApiSpec && (
                  <Button
                    design="Transparent"
                    onClick={() =>
                      onRunQuickTool('outline_sap_spec', { url: data.officialUrls.openApiSpec, specFormat: 'openapi' })
                    }
                  >
                    Outline OpenAPI
                  </Button>
                )}
                {data.officialUrls.edmxMetadata && (
                  <Button
                    design="Transparent"
                    onClick={() =>
                      onRunQuickTool('outline_sap_spec', { url: data.officialUrls.edmxMetadata, specFormat: 'edmx' })
                    }
                  >
                    Outline EDMX
                  </Button>
                )}
              </div>
            )}
            {Array.isArray(data.servers) && data.servers.length > 0 && (
              <div>
                <strong style={{ fontSize: '0.8rem' }}>Servers:</strong>
                <ul style={{ margin: '0.25rem 0', paddingLeft: '1.1rem', fontSize: '0.78rem' }}>
                  {data.servers.map((srv: string) => (
                    <li key={srv}>
                      <code>{srv}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {Object.keys(labels).length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                {Object.entries(labels).map(([k, vals]: [string, any]) => (
                  <div key={k} style={{ fontSize: '0.8rem' }}>
                    <strong>{k}:</strong> {(vals || []).slice(0, 4).join(', ')}
                  </div>
                ))}
              </div>
            )}
            {Array.isArray(data.externalDocs) && data.externalDocs.length > 0 && (
              <div className="citations-strip">
                {data.externalDocs.map((doc: any) => (
                  <a
                    key={doc.url}
                    href={doc.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="citation-pill"
                  >
                    {doc.description || 'SAP Help Docs'}
                  </a>
                ))}
              </div>
            )}
          </div>
        </Card>
      </div>
    );
  }

  // 3. EDMX Outline
  if (data.specType === 'edmx') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <Text style={{ fontSize: '0.82rem', color: 'var(--sap-muted)' }}>
          {data.entitySetCount} EntitySets • {data.entityTypeCount} EntityTypes • {data.complexTypeCount} ComplexTypes •{' '}
          {data.actionOrFunctionCount || 0} Actions/Functions
        </Text>

        {Array.isArray(data.entityTypes) && data.entityTypes.length > 0 && (
          <div className="slice-table-wrap">
            <table className="slice-table">
              <thead>
                <tr>
                  <th>EntityType</th>
                  <th>Keys</th>
                  <th>Props / Navs</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {data.entityTypes.map((et: any) => (
                  <tr key={et.fullName || et.name}>
                    <td>
                      <strong>{et.name}</strong>
                      {et.label && <div style={{ fontSize: '0.75rem' }}>{et.label}</div>}
                      <div style={{ fontSize: '0.74rem', color: 'var(--sap-muted)' }}>{et.namespace || et.fullName}</div>
                    </td>
                    <td>
                      <code>{(et.keys || []).join(', ') || '—'}</code>
                    </td>
                    <td>
                      {et.propertyCount} / {et.navigationPropertyCount}
                    </td>
                    <td>
                      <Button
                        design="Transparent"
                        onClick={() =>
                          onRunQuickTool('slice_edmx_entity', {
                            url: data.sourceUrl,
                            entityName: et.name
                          })
                        }
                      >
                        Slice
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {Array.isArray(data.entitySets) && data.entitySets.length > 0 && (
          <Panel headerText={`EntitySets (${data.entitySets.length}${data.entitySetCount > data.entitySets.length ? ` of ${data.entitySetCount}` : ''})`} collapsed>
            <div className="slice-table-wrap">
              <table className="slice-table">
                <thead>
                  <tr>
                    <th>EntitySet</th>
                    <th>EntityType</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.entitySets.map((es: any) => (
                    <tr key={es.name}>
                      <td>
                        <code>{es.name}</code>
                        {es.label && <div style={{ fontSize: '0.74rem', color: 'var(--sap-muted)' }}>{es.label}</div>}
                      </td>
                      <td>
                        <code style={{ fontSize: '0.75rem' }}>{es.entityType}</code>
                      </td>
                      <td>
                        <Button
                          design="Transparent"
                          onClick={() =>
                            onRunQuickTool('slice_edmx_entity', {
                              url: data.sourceUrl,
                              entityName: es.name
                            })
                          }
                        >
                          Slice
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}

        {Array.isArray(data.complexTypes) && data.complexTypes.length > 0 && (
          <Panel headerText={`ComplexTypes (${data.complexTypes.length})`} collapsed>
            <div className="citations-strip">
              {data.complexTypes.map((ct: any) => (
                <Button
                  key={ct.name}
                  design="Transparent"
                  onClick={() =>
                    onRunQuickTool('slice_edmx_entity', {
                      url: data.sourceUrl,
                      entityName: ct.name
                    })
                  }
                >
                  {ct.name} ({ct.propertyCount})
                </Button>
              ))}
            </div>
          </Panel>
        )}

        {Array.isArray(data.actionsAndFunctions) && data.actionsAndFunctions.length > 0 && (
          <Panel headerText={`Actions & Functions (${data.actionsAndFunctions.length})`} collapsed>
            <div className="slice-table-wrap">
              <table className="slice-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Kind</th>
                    <th>Return Type</th>
                  </tr>
                </thead>
                <tbody>
                  {data.actionsAndFunctions.map((af: any) => (
                    <tr key={`${af.kind}-${af.name}`}>
                      <td>
                        <code>{af.name}</code>
                      </td>
                      <td>{af.httpMethod ? `${af.kind} (${af.httpMethod})` : af.kind}</td>
                      <td>
                        <code style={{ fontSize: '0.75rem' }}>{af.returnType || '—'}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}
      </div>
    );
  }

  // 4. EDMX Entity / ComplexType / Action / Miss Slice
  if (data.specType === 'edmx-entity-slice') {
    if (data.found === false) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <MessageStrip design="Critical" hideCloseButton>
            {String(data.message || `No match found for "${data.requestedEntity || ''}".`)}
          </MessageStrip>
          {Array.isArray(data.candidateMatches) && data.candidateMatches.length > 0 && (
            <Panel headerText={`Available Candidates (${data.candidateMatches.length})`} collapsed={false}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                {data.candidateMatches.map((cand: any) => {
                  const candName = typeof cand === 'string' ? cand : cand.name;
                  const candLabel = typeof cand === 'string' ? '' : cand.label ? ` [${cand.label}]` : '';
                  return (
                    <Button
                      key={candName}
                      design="Transparent"
                      onClick={() =>
                        onRunQuickTool('slice_edmx_entity', { url: data.sourceUrl, entityName: candName })
                      }
                    >
                      Slice {candName}
                      {candLabel}
                    </Button>
                  );
                })}
              </div>
            </Panel>
          )}
        </div>
      );
    }

    const targetObj = data.entityType || data.complexType;
    if (targetObj) {
      const props = targetObj.properties || [];
      const keys: string[] = targetObj.keys || [];
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {data.fuzzyMatched && (
            <MessageStrip design="Information" hideCloseButton>
              {String(data.matchReason || `Matched plain-English query "${data.requestedEntity || ''}".`)}
            </MessageStrip>
          )}

          {Array.isArray(data.matchedProperties) && data.matchedProperties.length > 0 && (
            <div className="citations-strip">
              <strong style={{ fontSize: '0.78rem', alignSelf: 'center' }}>Query-Matched Fields:</strong>
              {data.matchedProperties.map((mp: string) => (
                <Tag key={mp} design="Positive" hideStateIcon size="S">
                  {mp}
                </Tag>
              ))}
            </div>
          )}

          <Card
            header={
              <CardHeader
                titleText={`${targetObj.name}${targetObj.label ? ` — ${targetObj.label}` : ''}`}
                subtitleText={`${targetObj.fullName || targetObj.name}${
                  data.entitySet?.name ? ` • EntitySet: ${data.entitySet.name}` : ''
                } • Keys: ${keys.join(', ') || 'None'} • ${props.length} properties`}
              />
            }
          >
            <div style={{ padding: '0.5rem 0.75rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
              {(targetObj.documentation || targetObj.quickInfo) && (
                <Text style={{ fontSize: '0.8rem', color: 'var(--sap-muted)' }}>
                  {targetObj.documentation || targetObj.quickInfo}
                </Text>
              )}

              <div className="slice-table-wrap">
                <table className="slice-table">
                  <thead>
                    <tr>
                      <th>Property</th>
                      <th>Edm Type</th>
                      <th>Nullable</th>
                      <th>SAP Label / Docs</th>
                    </tr>
                  </thead>
                  <tbody>
                    {props.map((p: any) => (
                      <tr key={p.name}>
                        <td>
                          <code>{p.name}</code>
                          {keys.includes(p.name) && (
                            <Tag design="Positive" hideStateIcon size="S" style={{ marginLeft: '0.35rem' }}>
                              KEY
                            </Tag>
                          )}
                        </td>
                        <td>
                          <code>
                            {p.type}
                            {p.maxLength ? `(${p.maxLength})` : p.precision ? `(${p.precision}${p.scale ? `,${p.scale}` : ''})` : ''}
                          </code>
                        </td>
                        <td>{p.nullable ? 'Yes' : 'No'}</td>
                        <td>
                          <div>{p.label || p.heading || '—'}</div>
                          {(p.quickInfo || p.documentation) && (
                            <div style={{ fontSize: '0.74rem', color: 'var(--sap-muted)' }}>
                              {p.quickInfo || p.documentation}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {Array.isArray(targetObj.navigationProperties) && targetObj.navigationProperties.length > 0 && (
                <div>
                  <strong style={{ fontSize: '0.82rem' }}>
                    Navigation Properties ({targetObj.navigationProperties.length}):
                  </strong>
                  <div className="citations-strip">
                    {targetObj.navigationProperties.map((nav: any) => (
                      <Tag key={nav.name} design="Information" hideStateIcon size="S">
                        {nav.name}
                        {nav.label ? ` (${nav.label})` : ''}
                      </Tag>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </Card>

          {data.secondaryMatch?.compactSchema && (
            <Panel
              headerText={`Runner-Up Semantic Match: ${data.secondaryMatch.compactSchema.name} (Score ${data.secondaryMatch.score})`}
              collapsed
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                  <Text style={{ fontSize: '0.8rem' }}>
                    {(data.secondaryMatch.matchedProperties || []).join(', ')}
                  </Text>
                  <Button
                    design="Transparent"
                    onClick={() =>
                      onRunQuickTool('slice_edmx_entity', {
                        url: data.sourceUrl,
                        entityName: data.secondaryMatch.compactSchema.name
                      })
                    }
                  >
                    Inspect Full Entity
                  </Button>
                </div>
                <pre className="json-viewer">
                  {JSON.stringify(data.secondaryMatch.compactSchema, null, 2)}
                </pre>
              </div>
            </Panel>
          )}

          {Array.isArray(data.referencedComplexTypes) && data.referencedComplexTypes.length > 0 && (
            <Panel headerText={`Referenced ComplexTypes (${data.referencedComplexTypes.length})`} collapsed>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                {data.referencedComplexTypes.map((ct: any) => (
                  <div key={ct.name}>
                    <strong style={{ fontSize: '0.82rem' }}>{ct.name}</strong>
                    <div className="slice-table-wrap" style={{ marginTop: '0.25rem' }}>
                      <table className="slice-table">
                        <thead>
                          <tr>
                            <th>Property</th>
                            <th>Type</th>
                            <th>SAP Label</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(ct.properties || []).map((cp: any) => (
                            <tr key={cp.name}>
                              <td>
                                <code>{cp.name}</code>
                              </td>
                              <td>
                                <code>{cp.type}</code>
                              </td>
                              <td>{cp.label || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          )}

          {Array.isArray(data.candidateMatches) && data.candidateMatches.length > 1 && (
            <Panel headerText={`Other Ranked Candidate Entities (${data.candidateMatches.length})`} collapsed>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                {data.candidateMatches.map((cand: any) => (
                  <Button
                    key={`${cand.kind}-${cand.name}`}
                    design="Transparent"
                    onClick={() =>
                      onRunQuickTool('slice_edmx_entity', { url: data.sourceUrl, entityName: cand.name })
                    }
                  >
                    {cand.name} ({cand.score})
                  </Button>
                ))}
              </div>
            </Panel>
          )}
        </div>
      );
    }

    if (data.actionOrFunction) {
      const af = data.actionOrFunction;
      return (
        <Card header={<CardHeader titleText={af.name} subtitleText={`${af.kind}${af.httpMethod ? ` • ${af.httpMethod}` : ''}`} />}>
          <div style={{ padding: '0.75rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <Text>Return Type: {af.returnType || 'Void'}</Text>
            {Array.isArray(af.parameters) && af.parameters.length > 0 && (
              <div className="slice-table-wrap">
                <table className="slice-table">
                  <thead>
                    <tr>
                      <th>Parameter</th>
                      <th>Type</th>
                      <th>Mode / Nullable</th>
                    </tr>
                  </thead>
                  <tbody>
                    {af.parameters.map((pm: any) => (
                      <tr key={pm.name}>
                        <td>
                          <code>{pm.name}</code>
                        </td>
                        <td>
                          <code>{pm.type}</code>
                        </td>
                        <td>{pm.mode || (pm.nullable === false ? 'Required' : 'Optional')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Card>
      );
    }
  }

  // 5. OpenAPI Outline
  if (data.specType === 'openapi') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <Text style={{ fontSize: '0.82rem', color: 'var(--sap-muted)' }}>
          {data.info?.title} (OpenAPI {data.openApiVersion}) • {data.endpointCount} endpoints • {data.schemaCount} schemas
        </Text>
        <div className="slice-table-wrap">
          <table className="slice-table">
            <thead>
              <tr>
                <th>Method</th>
                <th>Path</th>
                <th>Summary</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {(data.endpoints || []).map((ep: any, idx: number) => (
                <tr key={`${ep.method}-${ep.path}-${idx}`}>
                  <td>
                    <Tag design="Information" hideStateIcon size="S">
                      {ep.method}
                    </Tag>
                  </td>
                  <td>
                    <code>{ep.path}</code>
                  </td>
                  <td>{ep.summary || '—'}</td>
                  <td>
                    <Button
                      design="Transparent"
                      onClick={() =>
                        onRunQuickTool('slice_openapi_endpoint', {
                          url: data.sourceUrl,
                          path: ep.path,
                          method: ep.method
                        })
                      }
                    >
                      Slice
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {Array.isArray(data.schemaNames) && data.schemaNames.length > 0 && (
          <Panel headerText={`Schemas (${data.schemaNames.length}${data.schemasTruncated ? ` of ${data.schemaCount}` : ''})`} collapsed>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
              {data.schemaNames.map((name: string) => (
                <Button
                  key={name}
                  design="Transparent"
                  onClick={() =>
                    onRunQuickTool('slice_openapi_schema', { url: data.sourceUrl, schemaName: name })
                  }
                >
                  {name}
                </Button>
              ))}
            </div>
          </Panel>
        )}
      </div>
    );
  }

  // 5b. OpenAPI Endpoint Slice
  if (data.specType === 'openapi-endpoint-slice') {
    if (data.found === false) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <MessageStrip design="Critical" hideCloseButton>
            {String(data.message || `Endpoint "${data.requestedPath || ''}" not found.`)}
          </MessageStrip>
          {Array.isArray(data.candidatePaths) && data.candidatePaths.length > 0 && (
            <Panel headerText={`Candidate Endpoints (${data.candidatePaths.length})`} collapsed={false}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                {data.candidatePaths.map((cand: any, idx: number) => {
                  const candPath = typeof cand === 'string' ? cand : cand.path;
                  const candMethod = typeof cand === 'string' ? data.requestedMethod || 'GET' : cand.method;
                  return (
                    <Button
                      key={`${candMethod}-${candPath}-${idx}`}
                      design="Transparent"
                      onClick={() =>
                        onRunQuickTool('slice_openapi_endpoint', {
                          url: data.sourceUrl,
                          path: candPath,
                          method: candMethod
                        })
                      }
                    >
                      {candMethod} {candPath}
                    </Button>
                  );
                })}
              </div>
            </Panel>
          )}
        </div>
      );
    }

    const op = data.operation || {};
    const params = [...(op.pathParameters || []), ...(op.parameters || [])];
    const responseEntries = Object.entries(op.responses || {});
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        {data.fuzzyMatched && (
          <MessageStrip design="Information" hideCloseButton>
            {String(data.matchReason || `Matched endpoint semantically for "${data.requestedPath || ''}".`)}
          </MessageStrip>
        )}

        <Card
          header={
            <CardHeader
              titleText={`${data.method} ${data.path}`}
              subtitleText={`${data.apiTitle || 'OpenAPI'} ${data.apiVersion ? `v${data.apiVersion}` : ''}${
                op.operationId ? ` • ${op.operationId}` : ''
              }`}
            />
          }
        >
          <div style={{ padding: '0.75rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            {(op.summary || op.description) && <Text>{op.summary || op.description}</Text>}

            {params.length > 0 && (
              <div>
                <strong style={{ fontSize: '0.82rem' }}>Parameters ({params.length}):</strong>
                <div className="slice-table-wrap" style={{ marginTop: '0.35rem' }}>
                  <table className="slice-table">
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>In</th>
                        <th>Required</th>
                        <th>Type</th>
                        <th>Description</th>
                      </tr>
                    </thead>
                    <tbody>
                      {params.map((p: any, idx: number) => (
                        <tr key={`${p.name}-${idx}`}>
                          <td>
                            <code>{p.name}</code>
                          </td>
                          <td>{p.in || 'query'}</td>
                          <td>{p.required ? 'Yes' : 'No'}</td>
                          <td>
                            <code>{p.schema?.type || p.type || 'string'}</code>
                          </td>
                          <td>{p.description || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {responseEntries.length > 0 && (
              <div>
                <strong style={{ fontSize: '0.82rem' }}>Responses:</strong>
                <div className="citations-strip" style={{ marginTop: '0.25rem' }}>
                  {responseEntries.map(([code, resp]: [string, any]) => (
                    <Tag key={code} design={code.startsWith('2') ? 'Positive' : 'Neutral'} hideStateIcon size="S">
                      {code}: {resp?.description ? String(resp.description).slice(0, 60) : 'Response'}
                    </Tag>
                  ))}
                </div>
              </div>
            )}

            {op.requestBody && (
              <Panel headerText="Request Body" collapsed>
                <pre className="json-viewer">{JSON.stringify(op.requestBody, null, 2)}</pre>
              </Panel>
            )}

            {data.resolvedSchemas && Object.keys(data.resolvedSchemas).length > 0 && (
              <Panel headerText={`Resolved $ref Schemas (${Object.keys(data.resolvedSchemas).length})`} collapsed={false}>
                <pre className="json-viewer">{JSON.stringify(data.resolvedSchemas, null, 2)}</pre>
              </Panel>
            )}
          </div>
        </Card>
      </div>
    );
  }

  // 5c. OpenAPI Schema Slice
  if (data.specType === 'openapi-schema-slice' && data.found) {
    const schemaProps = Object.entries(data.schema?.properties || {});
    const reqSet = new Set<string>(Array.isArray(data.schema?.required) ? data.schema.required : []);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <Card header={<CardHeader titleText={data.schemaName} subtitleText={`OpenAPI Schema • ${schemaProps.length} properties`} />}>
          <div style={{ padding: '0.75rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            {data.schema?.description && <Text>{data.schema.description}</Text>}
            {schemaProps.length > 0 ? (
              <div className="slice-table-wrap">
                <table className="slice-table">
                  <thead>
                    <tr>
                      <th>Property</th>
                      <th>Type / Format</th>
                      <th>Required</th>
                      <th>Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    {schemaProps.map(([propName, propDef]: [string, any]) => (
                      <tr key={propName}>
                        <td>
                          <code>{propName}</code>
                        </td>
                        <td>
                          <code>
                            {propDef?.type || 'object'}
                            {propDef?.format ? ` (${propDef.format})` : ''}
                            {propDef?.maxLength ? `[${propDef.maxLength}]` : ''}
                          </code>
                        </td>
                        <td>{reqSet.has(propName) ? 'Yes' : 'No'}</td>
                        <td>{propDef?.description || propDef?.title || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <pre className="json-viewer">{JSON.stringify(data.schema || {}, null, 2)}</pre>
            )}
          </div>
        </Card>
      </div>
    );
  }

  // 6. Help Portal Search
  if (trace.toolName === 'search_sap_help' && Array.isArray(data.results)) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
        {data.results.length === 0 ? (
          <MessageStrip design="Information" hideCloseButton>
            No Help Portal topics matched "{data.query}".
          </MessageStrip>
        ) : (
          data.results.map((item: any) => (
            <Card
              key={item.url}
              header={<CardHeader titleText={item.title} subtitleText={`${item.product || 'SAP'} • ${item.version || ''}`} />}
            >
              <div style={{ padding: '0.65rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                <Text style={{ fontSize: '0.82rem' }}>{item.description || item.snippet}</Text>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <a href={item.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: '0.78rem' }}>
                    Open on help.sap.com
                  </a>
                  <Button
                    design="Emphasized"
                    onClick={() => onRunQuickTool('read_sap_help_page', { url: item.url, depth: 2, maxChars: 3000 })}
                  >
                    Slice Page
                  </Button>
                </div>
              </div>
            </Card>
          ))
        )}
      </div>
    );
  }

  // 7. Help Portal Page Slice
  if (data.specType === 'help-portal-slice') {
    if (data.isSpaShell) {
      return (
        <MessageStrip design="Information" hideCloseButton>
          {String(data.message || 'Client-rendered Help Portal shell. Use Search Help to resolve a /docs/... URL.')}
        </MessageStrip>
      );
    }

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
        {Array.isArray(data.traversedPages) && data.traversedPages.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center' }}>
            <Tag design="Information" hideStateIcon size="S">
              Depth {data.depthReached || 1}
            </Tag>
            {data.traversedPages.map((tp: any) => (
              <a
                key={tp.url}
                href={tp.url}
                target="_blank"
                rel="noopener noreferrer"
                className="citation-pill"
              >
                D{tp.depth}: {tp.title}
              </a>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
          {(data.outline || []).map((sec: any, idx: number) => (
            <Button
              key={`${sec.heading}-${idx}`}
              design="Transparent"
              onClick={() =>
                onRunQuickTool('read_sap_help_page', {
                  url: data.sourceUrl,
                  sectionQuery: sec.heading,
                  depth: 2,
                  maxChars: 3000
                })
              }
            >
              {sec.heading}
            </Button>
          ))}
        </div>
        <MarkdownView content={String(data.content || '')} />

        {Array.isArray(data.tables) && data.tables.length > 0 && (
          <Panel headerText={`Extracted Tables (${data.tables.length})`} collapsed={false}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
              {data.tables.map((tbl: any, tIdx: number) => (
                <div key={`help-tbl-${tIdx}`}>
                  {tbl.pageTitle && (
                    <Text style={{ fontSize: '0.78rem', fontWeight: 700, marginBottom: '0.25rem', display: 'block' }}>
                      {tbl.pageTitle}
                    </Text>
                  )}
                  <div className="slice-table-wrap">
                    <table className="slice-table">
                      <thead>
                        <tr>
                          {(tbl.headers || []).map((h: string, hIdx: number) => (
                            <th key={`hth-${hIdx}`}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {(tbl.rows || []).map((row: string[], rIdx: number) => (
                          <tr key={`htr-${rIdx}`}>
                            {row.map((cell: string, cIdx: number) => (
                              <td key={`htd-${cIdx}`}>{cell}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}
            </div>
          </Panel>
        )}

        {Array.isArray(data.codeBlocks) && data.codeBlocks.length > 0 && (
          <Panel headerText={`Extracted Code & Payload Blocks (${data.codeBlocks.length})`} collapsed={false}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {data.codeBlocks.map((cb: string, cIdx: number) => (
                <pre key={`cb-${cIdx}`} className="json-viewer">
                  {cb}
                </pre>
              ))}
            </div>
          </Panel>
        )}

        {Array.isArray(data.childLinks) && data.childLinks.length > 0 && (
          <Panel headerText={`Nested Child Links (${data.childLinks.length})`} collapsed>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
              {data.childLinks.map((lnk: any) => (
                <div
                  key={lnk.url}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}
                >
                  <a href={lnk.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: '0.78rem' }}>
                    {lnk.title}
                  </a>
                  <Button
                    design="Transparent"
                    onClick={() => onRunQuickTool('read_sap_help_page', { url: lnk.url, depth: 2, maxChars: 3000 })}
                  >
                    Slice Child
                  </Button>
                </div>
              ))}
            </div>
          </Panel>
        )}
      </div>
    );
  }

  // Fallback structured JSON
  return <pre className="json-viewer">{JSON.stringify(data, null, 2)}</pre>;
}

export default function App() {
  const [health, setHealth] = useState<HealthState | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [directLoading, setDirectLoading] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [activeSlice, setActiveSlice] = useState<ToolTraceItem | null>(null);
  const [activeCodingSpec, setActiveCodingSpec] = useState<CodingSpec | null>(null);
  const [activeWirepackContract, setActiveWirepackContract] = useState<WirepackContract | null>(null);
  const [copiedSpec, setCopiedSpec] = useState(false);
  const [copiedWirepack, setCopiedWirepack] = useState(false);
  const [quickQuery, setQuickQuery] = useState('Business Partner');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sessionGroqKey, setSessionGroqKey] = useState('');

  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const refreshHealth = async () => {
    try {
      const res = await fetch('/api/health');
      if (res.ok) {
        const data = (await res.json()) as HealthState;
        setHealth(data);
      }
    } catch {
      setHealth(null);
    }
  };

  useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then((res) => (res.ok ? (res.json() as Promise<HealthState>) : null))
      .then((data) => {
        if (active && data) setHealth(data);
      })
      .catch(() => {
        if (active) setHealth(null);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  const sendMessage = async (promptText?: string) => {
    const content = (promptText ?? input).trim();
    if (!content || loading) return;

    setErrorBanner(null);
    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content,
      timestamp: new Date().toLocaleTimeString()
    };

    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    if (!promptText) setInput('');
    setLoading(true);

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          groqApiKey: sessionGroqKey.trim() || undefined
        })
      });

      const data = await res.json();
      if (!res.ok) {
        setErrorBanner(data.error || `Server error (${res.status})`);
        if (data.code === 'MISSING_API_KEY') {
          setSettingsOpen(true);
        }
        return;
      }

      const assistantMsg: ChatMessage = {
        id: `assistant-${Date.now()}`,
        role: 'assistant',
        content: data.reply,
        timestamp: new Date().toLocaleTimeString(),
        model: data.model,
        toolTrace: data.toolTrace || [],
        citations: data.citations || [],
        codingSpec: data.codingSpec || null,
        wirepackContract: data.wirepackContract || null,
        suggestedQueries: Array.isArray(data.suggestedQueries) ? data.suggestedQueries : []
      };

      setMessages((prev) => [...prev, assistantMsg]);
      if (data.codingSpec) {
        setActiveCodingSpec(data.codingSpec);
      }
      if (data.wirepackContract) {
        setActiveWirepackContract(data.wirepackContract);
      }
      if (data.activeSlice) {
        setActiveSlice(data.activeSlice);
      } else if (data.toolTrace?.length) {
        setActiveSlice(data.toolTrace[data.toolTrace.length - 1]);
      }
      await refreshHealth();
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to contact backend API service.');
    } finally {
      setLoading(false);
    }
  };

  const runQuickTool = async (toolName: string, args: Record<string, unknown>) => {
    setDirectLoading(true);
    setErrorBanner(null);
    try {
      const res = await fetch('/api/tool', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolName, args })
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorBanner(data.error || `Direct tool error (${res.status})`);
        return;
      }
      const traceItem: ToolTraceItem = {
        id: `direct-${Date.now()}`,
        stepNumber: 1,
        phase: data.phase,
        toolName: data.toolName,
        args,
        durationMs: data.durationMs,
        cacheHit: data.cacheHit,
        status: 'ok',
        summary: data.summary,
        stats: data.data?.stats || null,
        sliceData: data.data
      };
      setActiveSlice(traceItem);
      if (data.wirepackContract) {
        setActiveWirepackContract(data.wirepackContract);
      }
      await refreshHealth();
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to run direct live slicer tool.');
    } finally {
      setDirectLoading(false);
    }
  };

  const handleClearCache = async () => {
    await fetch('/api/cache/clear', { method: 'POST' });
    await refreshHealth();
  };

  const groqReady = Boolean(health?.groqConfigured || sessionGroqKey.trim());

  return (
    <div className="fiori-app-shell">
      <ShellBar
        primaryTitle="SAP Official Live Spec Assistant"
        secondaryTitle="Zero-RAG • Host-Locked: api.sap.com & help.sap.com"
      >
        <ShellBarItem icon="refresh" text="Clear TTL Cache" onClick={handleClearCache} />
        <ShellBarItem icon="key" text="Groq Key Settings" onClick={() => setSettingsOpen(true)} />
      </ShellBar>

      <div className="fiori-subbar">
        <div className="fiori-subbar-group">
          <Tag design="Positive" size="S">
            Strict Zero-RAG
          </Tag>
          <Tag design="Information" size="S">
            Host Lock: api.sap.com &amp; help.sap.com
          </Tag>
          <Tag design="Neutral" hideStateIcon size="S">
            Pipeline: Search → Outline → Precision Slice
          </Tag>
        </div>

        <div className="fiori-subbar-group">
          {health ? (
            <>
              <Tag design={groqReady ? 'Positive' : 'Critical'} size="S">
                {groqReady ? `Groq Ready (${health.model})` : 'GROQ_API_KEY Missing'}
              </Tag>
              <Tag design="Neutral" hideStateIcon size="S">
                Cache: {health.cacheStats.activeEntries} items ({health.cacheStats.hits} hits)
              </Tag>
            </>
          ) : (
            <Tag design="Negative" size="S">
              Backend Offline (:4000)
            </Tag>
          )}
        </div>
      </div>

      {errorBanner && (
        <div style={{ padding: '0.5rem 0.75rem 0' }}>
          <MessageStrip design="Negative" onClose={() => setErrorBanner(null)}>
            {errorBanner}
          </MessageStrip>
        </div>
      )}

      <main className="fiori-workspace">
        {/* LEFT PANE: CHAT + CITATIONS + TOOL TRACE */}
        <section className="fiori-pane" aria-label="Chat and Tool Trace">
          <div className="fiori-pane-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <Icon name="discussion-2" />
              <Title level="H5">Live Spec Conversation &amp; Citations</Title>
            </div>
            {messages.length > 0 && (
              <Button design="Transparent" icon="delete" onClick={() => setMessages([])}>
                Clear
              </Button>
            )}
          </div>

          <div className="fiori-scroll-body">
            {messages.length === 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                <IllustratedMessage
                  name="SearchEarth"
                  titleText="Ask any SAP API or Help Portal question"
                  subtitleText="Answers are fetched live on demand from api.sap.com and help.sap.com using Search → Outline → Precision Slice."
                />
                <div className="quick-prompts">
                  {SAMPLE_PROMPTS.map((sample) => (
                    <Button key={sample} design="Default" icon="lightbulb" onClick={() => sendMessage(sample)}>
                      {sample}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg, msgIdx) => {
              const isLatestAssistant = msg.role === 'assistant' && msgIdx === messages.length - 1;
              return (
              <div
                key={msg.id}
                className={`chat-msg ${msg.role === 'user' ? 'chat-msg-user' : 'chat-msg-assistant'}`}
              >
                <div className="chat-msg-meta">
                  <strong>{msg.role === 'user' ? 'You' : `Assistant (${msg.model || 'Groq'})`}</strong>
                  <span>{msg.timestamp}</span>
                </div>

                {msg.role === 'user' ? (
                  <Text>{msg.content}</Text>
                ) : (
                  <MarkdownView content={msg.content} />
                )}

                {msg.toolTrace && msg.toolTrace.length > 0 && (
                  <Panel headerText={`Tool Trace (${msg.toolTrace.length} live steps)`} collapsed={false}>
                    <div className="trace-list">
                      {msg.toolTrace.map((t) => {
                        const isSelected = activeSlice?.id === t.id;
                        return (
                          <div
                            key={t.id}
                            className={`trace-item ${isSelected ? 'trace-item-active' : ''}`}
                            onClick={() => {
                              setActiveSlice(t);
                              if (msg.codingSpec) setActiveCodingSpec(msg.codingSpec);
                              if (msg.wirepackContract) setActiveWirepackContract(msg.wirepackContract);
                            }}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                setActiveSlice(t);
                                if (msg.codingSpec) setActiveCodingSpec(msg.codingSpec);
                                if (msg.wirepackContract) setActiveWirepackContract(msg.wirepackContract);
                              }
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                              <Tag design="Information" hideStateIcon size="S">
                                {t.stepNumber}. {t.phase}
                              </Tag>
                              <code style={{ fontSize: '0.78rem' }}>{t.toolName}</code>
                              <Text style={{ fontSize: '0.78rem', color: 'var(--sap-muted)' }}>{t.summary}</Text>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                              {t.stats?.reductionPercent !== undefined && t.stats.reductionPercent > 0 && (
                                <Tag design="Positive" hideStateIcon size="S">
                                  -{t.stats.reductionPercent}%
                                </Tag>
                              )}
                              <Tag design={t.cacheHit ? 'Neutral' : 'Information'} hideStateIcon size="S">
                                {t.cacheHit ? 'CACHE' : `${t.durationMs}ms`}
                              </Tag>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </Panel>
                )}

                {msg.citations && msg.citations.length > 0 && (
                  <div className="citations-strip">
                    {msg.citations.map((cit) => (
                      <a
                        key={cit.url}
                        href={cit.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="citation-pill"
                        title={cit.url}
                      >
                        <Icon name="chain-link" style={{ width: '0.75rem', height: '0.75rem' }} />
                        <span>
                          [{cit.host}] {cit.title}
                        </span>
                      </a>
                    ))}
                  </div>
                )}

                {isLatestAssistant && msg.suggestedQueries && msg.suggestedQueries.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', paddingTop: '0.35rem' }}>
                    <Text style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--sap-muted)' }}>
                      Suggested Follow-Up Queries:
                    </Text>
                    <div className="quick-prompts">
                      {msg.suggestedQueries.map((sq) => (
                        <Button
                          key={sq}
                          design="Default"
                          icon="lightbulb"
                          disabled={loading}
                          onClick={() => sendMessage(sq)}
                        >
                          {sq}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              );
            })}

            {loading && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', padding: '0.5rem' }}>
                <BusyIndicator active size="M" />
                <Text style={{ color: 'var(--sap-muted)' }}>
                  Executing live Search → Outline → Precision Slice against official SAP hosts...
                </Text>
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          <div className="fiori-composer">
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-end' }}>
              <TextArea
                style={{ flex: 1 }}
                rows={2}
                value={input}
                placeholder="Ask about an SAP API, OData entity, OpenAPI endpoint, or SAP Help topic..."
                onInput={(e: any) => setInput(e.target.value)}
                onKeyDown={(e: any) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    sendMessage();
                  }
                }}
              />
              <Button
                design="Emphasized"
                icon="paper-plane"
                disabled={loading || !input.trim()}
                onClick={() => sendMessage()}
              >
                Send
              </Button>
            </div>
          </div>
        </section>

        {/* RIGHT PANE: LIVE SPEC SLICE INSPECTOR */}
        <section className="fiori-pane" aria-label="Live Spec Slice">
          <div className="fiori-pane-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <Icon name="syntax" />
              <Title level="H5">Live Spec Slice Inspector</Title>
            </div>
            {activeSlice && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                <Tag design="Information" hideStateIcon size="S">
                  {activeSlice.toolName}
                </Tag>
                {activeSlice.stats?.rawBytes ? (
                  <Tag design="Positive" hideStateIcon size="S">
                    {formatBytes(activeSlice.stats.rawBytes)} →{' '}
                    {formatBytes(activeSlice.stats.sliceBytes || activeSlice.stats.outlineBytes)} (
                    {activeSlice.stats.reductionPercent}% saved)
                  </Tag>
                ) : null}
                <Tag design={activeSlice.cacheHit ? 'Neutral' : 'Positive'} hideStateIcon size="S">
                  {activeSlice.cacheHit ? 'TTL CACHE' : 'LIVE FETCH'}
                </Tag>
              </div>
            )}
          </div>

          {/* Direct Live Slicer Explorer Bar (works even without Groq API Key) */}
          <div className="direct-bar">
            <Input
              style={{ flex: 1, minWidth: '150px' }}
              value={quickQuery}
              placeholder="Keyword (e.g. Business Partner)"
              onInput={(e: any) => setQuickQuery(e.target.value)}
            />
            <Button
              design="Default"
              disabled={directLoading || !quickQuery.trim()}
              onClick={() => runQuickTool('search_sap_apis', { query: quickQuery.trim(), limit: 8 })}
            >
              Search APIs
            </Button>
            <Button
              design="Default"
              disabled={directLoading || !quickQuery.trim()}
              onClick={() => runQuickTool('search_sap_help', { query: quickQuery.trim(), limit: 6 })}
            >
              Search Help
            </Button>
            <Button
              design="Emphasized"
              disabled={directLoading}
              onClick={() =>
                runQuickTool('outline_sap_spec', {
                  url: 'https://api.sap.com/odata/1.0/catalog.svc/$metadata'
                })
              }
            >
              Outline Catalog EDMX
            </Button>
          </div>

          <div className="fiori-inspector-body">
            {directLoading && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', padding: '0.5rem 0.25rem' }}>
                <BusyIndicator active size="M" />
                <Text>Fetching and slicing live SAP payload...</Text>
              </div>
            )}

            {!activeSlice && !activeCodingSpec && !activeWirepackContract && !directLoading && (
              <div className="fiori-scroll-body">
                <IllustratedMessage
                  name="NoData"
                  titleText="No Live Spec Slice Selected"
                  subtitleText="Run a chat prompt or use the direct explorer buttons above (Search APIs, Search Help, or Outline Catalog EDMX) to inspect a live sliced payload."
                />
              </div>
            )}

            {(activeSlice || activeCodingSpec || activeWirepackContract) && (
              <TabContainer className="inspector-tabs">
                <Tab text="Structured View" selected>
                  <div className="tab-panel-scroll">
                    {activeSlice ? (
                      <StructuredSliceView trace={activeSlice} onRunQuickTool={runQuickTool} />
                    ) : (
                      <Text>Select a Tool Trace step to view its structured slice.</Text>
                    )}
                  </div>
                </Tab>
                <Tab text="Coding Spec (JSON)">
                  <div className="tab-panel-scroll">
                    {activeCodingSpec ? (
                      <>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                            <Tag
                              design={activeCodingSpec.completeness.status === 'complete' ? 'Positive' : 'Critical'}
                              size="S"
                            >
                              {activeCodingSpec.completeness.status === 'complete'
                                ? 'Completeness: Complete'
                                : 'Completeness: Partial'}
                            </Tag>
                            <Tag design="Information" hideStateIcon size="S">
                              Max Depth: {activeCodingSpec.completeness.depthReached}
                            </Tag>
                            <Tag design="Neutral" hideStateIcon size="S">
                              {activeCodingSpec.operations.length} ops • {activeCodingSpec.entities.length} entities
                            </Tag>
                          </div>
                          <Button
                            design="Transparent"
                            icon="copy"
                            onClick={() => {
                              navigator.clipboard?.writeText(JSON.stringify(activeCodingSpec, null, 2));
                              setCopiedSpec(true);
                              setTimeout(() => setCopiedSpec(false), 1800);
                            }}
                          >
                            {copiedSpec ? 'Copied!' : 'Copy JSON'}
                          </Button>
                        </div>

                        {activeCodingSpec.completeness.missingParts.length > 0 && (
                          <MessageStrip design="Information" hideCloseButton>
                            Missing/Auth-gated: {activeCodingSpec.completeness.missingParts.join(' • ')}
                          </MessageStrip>
                        )}

                        <pre className="json-viewer">{JSON.stringify(activeCodingSpec, null, 2)}</pre>
                      </>
                    ) : (
                      <Text>Run a chat query to generate an aggregated Coding Spec contract.</Text>
                    )}
                  </div>
                </Tab>
                <Tab text="Raw JSON Slice">
                  <div className="tab-panel-scroll">
                    <pre className="json-viewer">{JSON.stringify(activeSlice?.sliceData || {}, null, 2)}</pre>
                  </div>
                </Tab>
                <Tab text="wirepack Contract">
                  <div className="tab-panel-scroll">
                    {activeWirepackContract ? (
                      <>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                            <Tag design="Information" hideStateIcon size="S">
                              Target: {activeWirepackContract.targetName}
                            </Tag>
                            <Tag design="Neutral" hideStateIcon size="S">
                              strip_odata: {activeWirepackContract.stripOdata ? 'True' : 'False'}
                            </Tag>
                            <Tag design="Neutral" hideStateIcon size="S">
                              {activeWirepackContract.fieldCount} FieldContracts
                            </Tag>
                            <Tag
                              design={activeWirepackContract.completeness === 'complete' ? 'Positive' : 'Critical'}
                              size="S"
                            >
                              {activeWirepackContract.completeness === 'complete' ? 'Complete' : 'Partial'}
                            </Tag>
                          </div>
                          <Button
                            design="Transparent"
                            icon="copy"
                            onClick={() => {
                              navigator.clipboard?.writeText(activeWirepackContract.pythonSnippet);
                              setCopiedWirepack(true);
                              setTimeout(() => setCopiedWirepack(false), 1800);
                            }}
                          >
                            {copiedWirepack ? 'Copied!' : 'Copy Python'}
                          </Button>
                        </div>

                        {activeWirepackContract.completeness === 'partial' && activeWirepackContract.requiresApiHubKey && (
                          <MessageStrip design="Information" hideCloseButton>
                            Partial spec: configure SAP_API_HUB_KEY to unlock full /$value EDMX/OpenAPI property types.
                          </MessageStrip>
                        )}

                        <pre className="json-viewer">{activeWirepackContract.pythonSnippet}</pre>
                      </>
                    ) : (
                      <Text>Run a chat query or slice tool to generate a ready-to-paste wirepack Python contract.</Text>
                    )}
                  </div>
                </Tab>
              </TabContainer>
            )}
          </div>
        </section>
      </main>

      <Dialog
        open={settingsOpen}
        headerText="Session Settings (Groq API Key)"
        onClose={() => setSettingsOpen(false)}
        footer={
          <Bar
            endContent={
              <Button design="Emphasized" onClick={() => setSettingsOpen(false)}>
                Done
              </Button>
            }
          />
        }
      >
        <div style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem', maxWidth: '460px' }}>
          <MessageStrip design={health?.groqConfigured ? 'Positive' : 'Information'} hideCloseButton>
            {health?.groqConfigured
              ? 'GROQ_API_KEY is configured in server/.env. You can optionally override it for this browser session below.'
              : 'GROQ_API_KEY in server/.env is currently a placeholder. Paste a session key below or update server/.env and restart the server.'}
          </MessageStrip>
          <Input
            type="Password"
            style={{ width: '100%' }}
            value={sessionGroqKey}
            placeholder="gsk_... (optional session-only override)"
            onInput={(e: any) => setSessionGroqKey(e.target.value)}
          />
        </div>
      </Dialog>
    </div>
  );
}
