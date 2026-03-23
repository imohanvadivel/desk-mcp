import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readdir } from "node:fs/promises";
import path from "node:path";

// --- Config from env ---
const ZOHO_DESK_DOMAIN = process.env.ZOHO_DESK_DOMAIN || "desk.zoho.com";
const ZOHO_OAUTH_TOKEN = process.env.ZOHO_OAUTH_TOKEN || "";
const ZOHO_ORG_ID = process.env.ZOHO_ORG_ID || "";

const OAS_DIR = path.join(import.meta.dir, "OAS");

// --- Types ---
export interface OASParam {
  name: string;
  in: "path" | "query" | "header";
  description?: string;
  required?: boolean;
  schema?: any;
}

export interface OASOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: (OASParam | { $ref: string })[];
  requestBody?: any;
  security?: any[];
  tags?: string[];
}

export interface OASSpec {
  paths: Record<string, Record<string, OASOperation>>;
  components?: {
    parameters?: Record<string, OASParam>;
    requestBodies?: Record<string, any>;
    schemas?: Record<string, any>;
  };
}

export interface ToolOperation {
  id: string;
  method: string;
  pathTemplate: string;
  op: OASOperation;
  spec: OASSpec;
  specFile: string;
  category: string;
}

// --- Spec loading ---
export const specCache = new Map<string, OASSpec>();

export async function loadSpec(filename: string, oasDir: string = OAS_DIR): Promise<OASSpec> {
  const cached = specCache.get(filename);
  if (cached) return cached;
  const file = Bun.file(path.join(oasDir, filename));
  const spec = (await file.json()) as OASSpec;
  specCache.set(filename, spec);
  return spec;
}

// Resolve a $ref string
export function resolveRef(ref: string, currentSpec: OASSpec, _currentFile: string): any {
  let targetSpec = currentSpec;
  let jsonPointer = ref;

  if (ref.startsWith("./")) {
    const [filePart, pointerPart] = ref.split("#");
    const filename = filePart.replace("./", "");
    targetSpec = specCache.get(filename)!;
    if (!targetSpec) return null;
    jsonPointer = "#" + pointerPart;
  }

  if (!jsonPointer.startsWith("#/")) return null;

  const parts = jsonPointer.replace("#/", "").split("/");
  let current: any = targetSpec;
  for (const part of parts) {
    current = current?.[part];
    if (current === undefined) return null;
  }
  return current;
}

export function oasTypeToZodDescription(schema: any): string {
  if (!schema) return "string";
  const types = Array.isArray(schema.type) ? schema.type.filter((t: string) => t !== "null") : [schema.type || "string"];
  return types[0] || "string";
}

// Resolve parameters for an operation into a flat list of OASParam
export function resolveParams(op: OASOperation, spec: OASSpec, specFile: string): OASParam[] {
  const result: OASParam[] = [];
  for (const rawParam of op.parameters || []) {
    if ("$ref" in rawParam) {
      const resolved = resolveRef((rawParam as any).$ref, spec, specFile);
      if (resolved) result.push(resolved);
    } else {
      result.push(rawParam as OASParam);
    }
  }
  return result;
}

// Check if operation has a request body
export function hasRequestBody(op: OASOperation, spec: OASSpec, specFile: string): boolean {
  if (!op.requestBody) return false;
  let body = op.requestBody;
  if (body.$ref) {
    body = resolveRef(body.$ref, spec, specFile);
  }
  return !!body;
}

// Collect all operations from loaded specs
export function collectOperations(): ToolOperation[] {
  const operations: ToolOperation[] = [];
  const seenIds = new Set<string>();

  for (const [specFile, spec] of specCache) {
    const category = specFile.replace(".json", "");
    for (const [pathTemplate, methods] of Object.entries(spec.paths || {})) {
      for (const [method, op] of Object.entries(methods)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        const operation = op as OASOperation;
        let opId = operation.operationId;
        if (!opId) {
          opId = `${method}_${pathTemplate.replace(/[^a-zA-Z0-9]/g, "_")}`;
        }
        if (seenIds.has(opId)) {
          opId = `${opId}_${category}`;
        }
        seenIds.add(opId);
        operations.push({ id: opId, method, pathTemplate, op: operation, spec, specFile, category });
      }
    }
  }

  return operations;
}

// Build the URL and request options for a tool call
export function buildRequest(
  toolOp: ToolOperation,
  params: Record<string, any>,
  config: { domain: string; oauthToken: string; orgId: string }
): { url: string; fetchOpts: RequestInit } {
  const { method, pathTemplate, op, spec, specFile } = toolOp;
  let urlPath = pathTemplate;
  const queryParams = new URLSearchParams();

  if (config.orgId) {
    queryParams.set("orgId", config.orgId);
  }

  const headers: Record<string, string> = {
    Authorization: `Zoho-oauthtoken ${config.oauthToken}`,
    "Content-Type": "application/json",
  };

  const resolvedParams = resolveParams(op, spec, specFile);
  for (const param of resolvedParams) {
    if (param.name === "orgId") continue;
    const value = params[param.name];
    if (value === undefined || value === null) continue;

    if (param.in === "path") {
      urlPath = urlPath.replace(`{${param.name}}`, encodeURIComponent(String(value)));
    } else if (param.in === "query") {
      if (Array.isArray(value)) {
        queryParams.set(param.name, value.join(","));
      } else {
        queryParams.set(param.name, String(value));
      }
    } else if (param.in === "header") {
      headers[param.name] = String(value);
    }
  }

  const qs = queryParams.toString();
  const url = `https://${config.domain}${urlPath}${qs ? "?" + qs : ""}`;

  const fetchOpts: RequestInit = { method: method.toUpperCase(), headers };

  if (hasRequestBody(op, spec, specFile) && params.body) {
    fetchOpts.body = JSON.stringify(params.body);
  }

  return { url, fetchOpts };
}

// Get a compact description of a tool operation for search results
export function getToolDescription(toolOp: ToolOperation): {
  operationId: string;
  method: string;
  path: string;
  category: string;
  summary: string;
  description: string;
  parameters: { name: string; in: string; required: boolean; description: string }[];
  hasBody: boolean;
} {
  const params = resolveParams(toolOp.op, toolOp.spec, toolOp.specFile);
  return {
    operationId: toolOp.id,
    method: toolOp.method.toUpperCase(),
    path: toolOp.pathTemplate,
    category: toolOp.category,
    summary: toolOp.op.summary || "",
    description: (toolOp.op.description || "").replace(/@/g, ""),
    parameters: params
      .filter((p) => p.name !== "orgId")
      .map((p) => ({
        name: p.name,
        in: p.in,
        required: !!p.required,
        description: (p.description || "").replace(/@/g, ""),
      })),
    hasBody: hasRequestBody(toolOp.op, toolOp.spec, toolOp.specFile),
  };
}

// Search operations by keyword across id, summary, description, path, category, tags
export function searchOperations(operations: ToolOperation[], query: string, category?: string): ToolOperation[] {
  let filtered = operations;

  if (category) {
    const cat = category.toLowerCase();
    filtered = filtered.filter((o) => o.category.toLowerCase() === cat);
  }

  if (!query) return filtered;

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return filtered.filter((o) => {
    const searchText = [
      o.id,
      o.op.summary || "",
      o.op.description || "",
      o.pathTemplate,
      o.category,
      ...(o.op.tags || []),
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => searchText.includes(term));
  });
}

// Get unique categories with endpoint counts
export function getCategories(operations: ToolOperation[]): { name: string; endpoints: number }[] {
  const counts = new Map<string, number>();
  for (const op of operations) {
    counts.set(op.category, (counts.get(op.category) || 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([name, endpoints]) => ({ name, endpoints }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// --- Build and start the MCP server ---
async function main() {
  const files = (await readdir(OAS_DIR)).filter((f) => f.endsWith(".json"));
  for (const f of files) {
    await loadSpec(f);
  }

  const operations = collectOperations();
  const operationIndex = new Map<string, ToolOperation>();
  for (const op of operations) {
    operationIndex.set(op.id, op);
  }

  const server = new McpServer({
    name: "zoho-desk",
    version: "1.0.0",
  });

  // Tool 1: list_categories
  server.tool(
    "list_categories",
    "List all Zoho Desk API categories with endpoint counts. Use this first to discover what areas of the API are available.",
    {},
    async () => {
      const categories = getCategories(operations);
      const text = categories.map((c) => `${c.name} (${c.endpoints} endpoints)`).join("\n");
      return {
        content: [
          {
            type: "text" as const,
            text: `${categories.length} categories, ${operations.length} total endpoints:\n\n${text}`,
          },
        ],
      };
    }
  );

  // Tool 2: search_endpoints
  server.tool(
    "search_endpoints",
    "Search Zoho Desk API endpoints by keyword and/or category. Returns matching operations with their operationId, method, path, summary, parameters, and whether they accept a request body. Use the operationId with call_api to execute.",
    {
      query: z.string().optional().describe("Search keywords (e.g. 'create ticket', 'list agents', 'update contact'). Matches against operationId, summary, description, path, and tags."),
      category: z.string().optional().describe("Filter by category name (e.g. 'Ticket', 'Agent', 'Contact'). Use list_categories to see available categories."),
      limit: z.number().optional().describe("Max results to return (default 20)"),
    },
    async (params) => {
      const results = searchOperations(operations, params.query || "", params.category);
      const limit = params.limit || 20;
      const sliced = results.slice(0, limit);
      const descriptions = sliced.map((o) => getToolDescription(o));

      return {
        content: [
          {
            type: "text" as const,
            text:
              results.length === 0
                ? "No endpoints found matching your query."
                : `Found ${results.length} endpoints${results.length > limit ? ` (showing first ${limit})` : ""}:\n\n${JSON.stringify(descriptions, null, 2)}`,
          },
        ],
      };
    }
  );

  // Tool 3: call_api
  server.tool(
    "call_api",
    "Execute a Zoho Desk API endpoint by operationId. Use search_endpoints first to find the right operationId and see required parameters.",
    {
      operationId: z.string().describe("The operationId of the endpoint to call (from search_endpoints results)"),
      params: z.any().optional().describe("Object with parameter values. Keys are parameter names from the endpoint definition. Path, query, and header params are placed by name. For endpoints with a request body, include a 'body' key with the JSON payload."),
    },
    async (args) => {
      const toolOp = operationIndex.get(args.operationId);
      if (!toolOp) {
        return {
          content: [{ type: "text" as const, text: `Unknown operationId: "${args.operationId}". Use search_endpoints to find valid operationIds.` }],
          isError: true,
        };
      }

      const callParams = (args.params as Record<string, any>) || {};
      const config = { domain: ZOHO_DESK_DOMAIN, oauthToken: ZOHO_OAUTH_TOKEN, orgId: ZOHO_ORG_ID };
      const { url, fetchOpts } = buildRequest(toolOp, callParams, config);

      try {
        const resp = await fetch(url, fetchOpts);
        const contentType = resp.headers.get("content-type") || "";

        if (resp.status === 204) {
          return { content: [{ type: "text" as const, text: "Success (204 No Content)" }] };
        }

        if (contentType.includes("application/json")) {
          const json = await resp.json();
          return {
            content: [{ type: "text" as const, text: JSON.stringify(json, null, 2) }],
            isError: !resp.ok,
          };
        }

        const text = await resp.text();
        return {
          content: [{ type: "text" as const, text: text || `Response: ${resp.status} ${resp.statusText}` }],
          isError: !resp.ok,
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `Error: ${err.message}` }],
          isError: true,
        };
      }
    }
  );

  console.error(`Zoho Desk MCP server ready: 3 tools, ${operations.length} endpoints across ${getCategories(operations).length} categories`);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
