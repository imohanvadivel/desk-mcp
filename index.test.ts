import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import {
  resolveRef,
  oasTypeToZodDescription,
  resolveParams,
  hasRequestBody,
  collectOperations,
  buildRequest,
  getToolDescription,
  searchOperations,
  getCategories,
  loadSpec,
  specCache,
  type OASSpec,
  type OASOperation,
  type OASParam,
  type ToolOperation,
} from "./index.ts";
import { readdir } from "node:fs/promises";
import path from "node:path";

const OAS_DIR = path.join(import.meta.dir, "OAS");

// ─── Helpers ───

function makeSpec(overrides: Partial<OASSpec> = {}): OASSpec {
  return {
    paths: {},
    components: { parameters: {}, requestBodies: {}, schemas: {} },
    ...overrides,
  };
}

function makeParam(overrides: Partial<OASParam> = {}): OASParam {
  return {
    name: "testParam",
    in: "query",
    description: "A test param",
    required: false,
    schema: { type: "string" },
    ...overrides,
  };
}

function makeToolOp(overrides: Partial<ToolOperation> = {}): ToolOperation {
  const spec = makeSpec();
  return {
    id: "testOp",
    method: "get",
    pathTemplate: "/api/v1/test",
    op: { operationId: "testOp" },
    spec,
    specFile: "Test.json",
    category: "Test",
    ...overrides,
  };
}

// ─── resolveRef ───

describe("resolveRef", () => {
  beforeEach(() => specCache.clear());

  test("resolves local ref within same spec", () => {
    const spec = makeSpec({
      components: {
        parameters: {
          ticketId: makeParam({ name: "ticketId", in: "path", required: true }),
        },
      },
    });
    specCache.set("Ticket.json", spec);

    const result = resolveRef("#/components/parameters/ticketId", spec, "Ticket.json");
    expect(result).toEqual(spec.components!.parameters!.ticketId);
  });

  test("resolves cross-file ref", () => {
    const commonSpec = makeSpec({
      components: {
        parameters: {
          orgId: makeParam({ name: "orgId", in: "query", required: true }),
        },
      },
    });
    const ticketSpec = makeSpec();
    specCache.set("Common.json", commonSpec);
    specCache.set("Ticket.json", ticketSpec);

    const result = resolveRef("./Common.json#/components/parameters/orgId", ticketSpec, "Ticket.json");
    expect(result).toEqual(commonSpec.components!.parameters!.orgId);
  });

  test("returns null for missing cross-file spec", () => {
    const spec = makeSpec();
    specCache.set("Ticket.json", spec);
    expect(resolveRef("./Missing.json#/components/parameters/orgId", spec, "Ticket.json")).toBeNull();
  });

  test("returns null for missing path in spec", () => {
    const spec = makeSpec();
    specCache.set("Ticket.json", spec);
    expect(resolveRef("#/components/parameters/nonExistent", spec, "Ticket.json")).toBeNull();
  });

  test("returns null for ref without #/ prefix", () => {
    expect(resolveRef("invalid-ref", makeSpec(), "Ticket.json")).toBeNull();
  });

  test("resolves deeply nested ref path", () => {
    const spec: any = {
      paths: {},
      components: {
        responses: {
          ticketResponse: { description: "Ticket response" },
        },
      },
    };
    specCache.set("Ticket.json", spec);
    expect(resolveRef("#/components/responses/ticketResponse", spec, "Ticket.json").description).toBe("Ticket response");
  });
});

// ─── oasTypeToZodDescription ───

describe("oasTypeToZodDescription", () => {
  test("returns 'string' for null/undefined schema", () => {
    expect(oasTypeToZodDescription(null)).toBe("string");
    expect(oasTypeToZodDescription(undefined)).toBe("string");
  });

  test("returns simple type", () => {
    expect(oasTypeToZodDescription({ type: "integer" })).toBe("integer");
    expect(oasTypeToZodDescription({ type: "boolean" })).toBe("boolean");
  });

  test("filters null from type array", () => {
    expect(oasTypeToZodDescription({ type: ["null", "string"] })).toBe("string");
    expect(oasTypeToZodDescription({ type: ["null", "integer"] })).toBe("integer");
  });

  test("returns first non-null type from array", () => {
    expect(oasTypeToZodDescription({ type: ["null", "string", "integer"] })).toBe("string");
  });

  test("returns 'string' for empty type array after filtering", () => {
    expect(oasTypeToZodDescription({ type: ["null"] })).toBe("string");
  });

  test("returns 'string' for schema with no type field", () => {
    expect(oasTypeToZodDescription({})).toBe("string");
  });

  test("handles array type", () => {
    expect(oasTypeToZodDescription({ type: "array", items: { type: "string" } })).toBe("array");
  });
});

// ─── resolveParams ───

describe("resolveParams", () => {
  beforeEach(() => specCache.clear());

  test("returns inline params as-is", () => {
    const spec = makeSpec();
    const op: OASOperation = {
      parameters: [
        makeParam({ name: "a", in: "query" }),
        makeParam({ name: "b", in: "path" }),
      ],
    };
    const result = resolveParams(op, spec, "Test.json");
    expect(result).toHaveLength(2);
    expect(result[0].name).toBe("a");
    expect(result[1].name).toBe("b");
  });

  test("resolves $ref params", () => {
    const spec = makeSpec({
      components: {
        parameters: {
          ticketId: makeParam({ name: "ticketId", in: "path", required: true }),
        },
      },
    });
    specCache.set("Test.json", spec);

    const op: OASOperation = {
      parameters: [{ $ref: "#/components/parameters/ticketId" }],
    };
    const result = resolveParams(op, spec, "Test.json");
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("ticketId");
  });

  test("skips unresolvable $ref params", () => {
    const spec = makeSpec();
    specCache.set("Test.json", spec);

    const op: OASOperation = {
      parameters: [{ $ref: "#/components/parameters/nope" }],
    };
    expect(resolveParams(op, spec, "Test.json")).toHaveLength(0);
  });

  test("returns empty array for operation with no parameters", () => {
    expect(resolveParams({}, makeSpec(), "Test.json")).toHaveLength(0);
  });

  test("mixes inline and $ref params", () => {
    const spec = makeSpec({
      components: {
        parameters: {
          limit: makeParam({ name: "limit", in: "query" }),
        },
      },
    });
    specCache.set("Test.json", spec);

    const op: OASOperation = {
      parameters: [
        makeParam({ name: "id", in: "path" }),
        { $ref: "#/components/parameters/limit" },
      ],
    };
    const result = resolveParams(op, spec, "Test.json");
    expect(result).toHaveLength(2);
    expect(result.map((p) => p.name)).toEqual(["id", "limit"]);
  });
});

// ─── hasRequestBody ───

describe("hasRequestBody", () => {
  beforeEach(() => specCache.clear());

  test("returns false when no requestBody", () => {
    expect(hasRequestBody({}, makeSpec(), "Test.json")).toBe(false);
  });

  test("returns true for inline requestBody", () => {
    const op: OASOperation = {
      requestBody: { content: { "application/json": { schema: { type: "object" } } } },
    };
    expect(hasRequestBody(op, makeSpec(), "Test.json")).toBe(true);
  });

  test("returns true for $ref requestBody that resolves", () => {
    const spec = makeSpec({
      components: {
        requestBodies: {
          ticketBody: { content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    });
    specCache.set("Test.json", spec);

    const op: OASOperation = {
      requestBody: { $ref: "#/components/requestBodies/ticketBody" },
    };
    expect(hasRequestBody(op, spec, "Test.json")).toBe(true);
  });

  test("returns false for $ref requestBody that doesn't resolve", () => {
    const spec = makeSpec();
    specCache.set("Test.json", spec);

    const op: OASOperation = {
      requestBody: { $ref: "#/components/requestBodies/missing" },
    };
    expect(hasRequestBody(op, spec, "Test.json")).toBe(false);
  });
});

// ─── collectOperations ───

describe("collectOperations", () => {
  beforeEach(() => specCache.clear());

  test("collects operations from loaded specs", () => {
    const spec = makeSpec({
      paths: {
        "/api/v1/tickets": {
          get: { operationId: "getTickets" },
          post: { operationId: "createTicket" },
        },
        "/api/v1/tickets/{id}": {
          get: { operationId: "getTicket" },
          patch: { operationId: "updateTicket" },
          delete: { operationId: "deleteTicket" },
        },
      },
    });
    specCache.set("Ticket.json", spec);

    const ops = collectOperations();
    expect(ops).toHaveLength(5);
    expect(ops.map((o) => o.id)).toEqual(["getTickets", "createTicket", "getTicket", "updateTicket", "deleteTicket"]);
  });

  test("assigns category from spec filename without .json", () => {
    specCache.set("Ticket.json", makeSpec({ paths: { "/t": { get: { operationId: "a" } } } }));
    specCache.set("Contact.json", makeSpec({ paths: { "/c": { get: { operationId: "b" } } } }));

    const ops = collectOperations();
    expect(ops.find((o) => o.id === "a")!.category).toBe("Ticket");
    expect(ops.find((o) => o.id === "b")!.category).toBe("Contact");
  });

  test("generates id from path when operationId is missing", () => {
    specCache.set("Ticket.json", makeSpec({ paths: { "/api/v1/tickets": { get: { summary: "List" } } } }));
    expect(collectOperations()[0].id).toBe("get__api_v1_tickets");
  });

  test("deduplicates operation ids by appending category", () => {
    specCache.set("Ticket.json", makeSpec({ paths: { "/a": { get: { operationId: "getAll" } } } }));
    specCache.set("Contact.json", makeSpec({ paths: { "/b": { get: { operationId: "getAll" } } } }));

    const ids = collectOperations().map((o) => o.id);
    expect(ids).toContain("getAll");
    expect(ids).toContain("getAll_Contact");
  });

  test("ignores non-HTTP methods", () => {
    const spec: any = {
      paths: { "/t": { get: { operationId: "a" }, parameters: [{ name: "x" }] } },
    };
    specCache.set("T.json", spec);
    expect(collectOperations()).toHaveLength(1);
  });

  test("skips specs with no paths", () => {
    specCache.set("Common.json", makeSpec());
    expect(collectOperations()).toHaveLength(0);
  });
});

// ─── buildRequest ───

describe("buildRequest", () => {
  beforeEach(() => specCache.clear());

  const config = { domain: "desk.zoho.com", oauthToken: "test-token", orgId: "12345" };

  test("substitutes path params in URL", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      pathTemplate: "/api/v1/tickets/{ticketId}",
      op: { parameters: [makeParam({ name: "ticketId", in: "path", required: true })] },
      specFile: "T.json",
    });

    const { url } = buildRequest(toolOp, { ticketId: "999" }, config);
    expect(url).toContain("/api/v1/tickets/999");
    expect(url).toContain("orgId=12345");
  });

  test("adds query params", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      op: { parameters: [makeParam({ name: "limit", in: "query" }), makeParam({ name: "from", in: "query" })] },
      specFile: "T.json",
    });

    const { url } = buildRequest(toolOp, { limit: "10", from: "0" }, config);
    const parsed = new URL(url);
    expect(parsed.searchParams.get("limit")).toBe("10");
    expect(parsed.searchParams.get("from")).toBe("0");
  });

  test("joins array query params with commas", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      op: { parameters: [makeParam({ name: "include", in: "query" })] },
      specFile: "T.json",
    });

    const { url } = buildRequest(toolOp, { include: ["contacts", "products"] }, config);
    expect(url).toContain("include=contacts%2Cproducts");
  });

  test("sets auth header", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);
    const toolOp = makeToolOp({ specFile: "T.json" });

    const { fetchOpts } = buildRequest(toolOp, {}, config);
    const headers = fetchOpts.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Zoho-oauthtoken test-token");
  });

  test("adds custom header params", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      op: { parameters: [makeParam({ name: "X-Custom", in: "header" })] },
      specFile: "T.json",
    });

    const headers = buildRequest(toolOp, { "X-Custom": "val" }, config).fetchOpts.headers as Record<string, string>;
    expect(headers["X-Custom"]).toBe("val");
  });

  test("includes JSON body for POST with requestBody", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      method: "post",
      op: { requestBody: { content: { "application/json": { schema: { type: "object" } } } } },
      specFile: "T.json",
    });

    const body = { subject: "Test" };
    const { fetchOpts } = buildRequest(toolOp, { body }, config);
    expect(fetchOpts.method).toBe("POST");
    expect(fetchOpts.body).toBe(JSON.stringify(body));
  });

  test("omits body when no requestBody in op", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);
    const toolOp = makeToolOp({ specFile: "T.json" });

    const { fetchOpts } = buildRequest(toolOp, { body: { foo: "bar" } }, config);
    expect(fetchOpts.body).toBeUndefined();
  });

  test("omits orgId when config.orgId is empty", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);
    const toolOp = makeToolOp({ specFile: "T.json" });

    const { url } = buildRequest(toolOp, {}, { ...config, orgId: "" });
    expect(url).not.toContain("orgId");
  });

  test("encodes special characters in path params", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      pathTemplate: "/api/v1/tickets/{ticketId}",
      op: { parameters: [makeParam({ name: "ticketId", in: "path" })] },
      specFile: "T.json",
    });

    const { url } = buildRequest(toolOp, { ticketId: "hello world/test" }, config);
    expect(url).toContain("hello%20world%2Ftest");
  });

  test("skips undefined and null param values", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      op: { parameters: [makeParam({ name: "limit", in: "query" }), makeParam({ name: "from", in: "query" })] },
      specFile: "T.json",
    });

    const parsed = new URL(buildRequest(toolOp, { limit: undefined, from: null }, config).url);
    expect(parsed.searchParams.has("limit")).toBe(false);
    expect(parsed.searchParams.has("from")).toBe(false);
  });
});

// ─── getToolDescription ───

describe("getToolDescription", () => {
  beforeEach(() => specCache.clear());

  test("returns structured description for an operation", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      id: "getTicket",
      method: "get",
      pathTemplate: "/api/v1/tickets/{ticketId}",
      category: "Ticket",
      op: {
        operationId: "getTicket",
        summary: "Get ticket details",
        description: "Fetches details of a @ticket@",
        parameters: [
          makeParam({ name: "ticketId", in: "path", required: true, description: "The @ticketId@" }),
          makeParam({ name: "orgId", in: "query", required: true }),
        ],
      },
      specFile: "T.json",
    });

    const desc = getToolDescription(toolOp);
    expect(desc.operationId).toBe("getTicket");
    expect(desc.method).toBe("GET");
    expect(desc.path).toBe("/api/v1/tickets/{ticketId}");
    expect(desc.category).toBe("Ticket");
    expect(desc.summary).toBe("Get ticket details");
    expect(desc.description).not.toContain("@");
    expect(desc.hasBody).toBe(false);
    // orgId should be filtered out
    expect(desc.parameters).toHaveLength(1);
    expect(desc.parameters[0].name).toBe("ticketId");
    expect(desc.parameters[0].description).not.toContain("@");
  });

  test("reports hasBody correctly", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({
      op: { requestBody: { content: {} } },
      specFile: "T.json",
    });

    expect(getToolDescription(toolOp).hasBody).toBe(true);
  });

  test("handles operation with no params or body", () => {
    const spec = makeSpec();
    specCache.set("T.json", spec);

    const toolOp = makeToolOp({ op: {}, specFile: "T.json" });
    const desc = getToolDescription(toolOp);
    expect(desc.parameters).toHaveLength(0);
    expect(desc.hasBody).toBe(false);
    expect(desc.summary).toBe("");
  });
});

// ─── searchOperations ───

describe("searchOperations", () => {
  const ops: ToolOperation[] = [
    makeToolOp({ id: "getTickets", category: "Ticket", op: { summary: "List all tickets", tags: ["Ticket"] } }),
    makeToolOp({ id: "createTicket", category: "Ticket", op: { summary: "Create a new ticket", description: "Creates a support ticket" } }),
    makeToolOp({ id: "getAgents", category: "Agent", op: { summary: "List agents", tags: ["Agent"] } }),
    makeToolOp({ id: "getContacts", category: "Contact", op: { summary: "List contacts" }, pathTemplate: "/api/v1/contacts" }),
    makeToolOp({ id: "deleteAgent", category: "Agent", op: { summary: "Delete an agent" } }),
  ];

  test("returns all operations when query and category are empty", () => {
    expect(searchOperations(ops, "")).toHaveLength(5);
  });

  test("filters by single keyword", () => {
    const results = searchOperations(ops, "ticket");
    expect(results.map((o) => o.id)).toEqual(["getTickets", "createTicket"]);
  });

  test("filters by multiple keywords (AND logic)", () => {
    const results = searchOperations(ops, "create ticket");
    expect(results.map((o) => o.id)).toEqual(["createTicket"]);
  });

  test("filters by category only", () => {
    const results = searchOperations(ops, "", "Agent");
    expect(results.map((o) => o.id)).toEqual(["getAgents", "deleteAgent"]);
  });

  test("filters by category + query", () => {
    const results = searchOperations(ops, "delete", "Agent");
    expect(results.map((o) => o.id)).toEqual(["deleteAgent"]);
  });

  test("category filter is case-insensitive", () => {
    expect(searchOperations(ops, "", "agent")).toHaveLength(2);
    expect(searchOperations(ops, "", "AGENT")).toHaveLength(2);
  });

  test("keyword search is case-insensitive", () => {
    expect(searchOperations(ops, "LIST")).toHaveLength(3);
  });

  test("matches against path", () => {
    const results = searchOperations(ops, "contacts");
    expect(results.some((o) => o.id === "getContacts")).toBe(true);
  });

  test("matches against description", () => {
    const results = searchOperations(ops, "support");
    expect(results.map((o) => o.id)).toEqual(["createTicket"]);
  });

  test("matches against tags", () => {
    const results = searchOperations(ops, "Agent");
    expect(results.some((o) => o.id === "getAgents")).toBe(true);
  });

  test("returns empty for non-matching query", () => {
    expect(searchOperations(ops, "xyznonexistent")).toHaveLength(0);
  });

  test("returns empty for non-matching category", () => {
    expect(searchOperations(ops, "", "NonExistent")).toHaveLength(0);
  });
});

// ─── getCategories ───

describe("getCategories", () => {
  test("returns sorted categories with counts", () => {
    const ops = [
      makeToolOp({ category: "Ticket" }),
      makeToolOp({ category: "Ticket" }),
      makeToolOp({ category: "Agent" }),
      makeToolOp({ category: "Contact" }),
      makeToolOp({ category: "Contact" }),
      makeToolOp({ category: "Contact" }),
    ];

    const cats = getCategories(ops);
    expect(cats).toEqual([
      { name: "Agent", endpoints: 1 },
      { name: "Contact", endpoints: 3 },
      { name: "Ticket", endpoints: 2 },
    ]);
  });

  test("returns empty for no operations", () => {
    expect(getCategories([])).toHaveLength(0);
  });

  test("handles single category", () => {
    const ops = [makeToolOp({ category: "Ticket" }), makeToolOp({ category: "Ticket" })];
    const cats = getCategories(ops);
    expect(cats).toEqual([{ name: "Ticket", endpoints: 2 }]);
  });
});

// ─── Integration: real OAS files ───

describe("integration: real OAS files", () => {
  beforeEach(async () => {
    specCache.clear();
    const files = (await readdir(OAS_DIR)).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      await loadSpec(f, OAS_DIR);
    }
  });

  afterEach(() => specCache.clear());

  test("loads all OAS spec files", () => {
    expect(specCache.size).toBeGreaterThan(100);
  });

  test("collects 706 operations from all specs", () => {
    expect(collectOperations().length).toBe(706);
  });

  test("every operation has a unique id", () => {
    const ops = collectOperations();
    expect(new Set(ops.map((o) => o.id)).size).toBe(ops.length);
  });

  test("every operation has a valid HTTP method", () => {
    const valid = new Set(["get", "post", "put", "patch", "delete"]);
    for (const op of collectOperations()) {
      expect(valid.has(op.method)).toBe(true);
    }
  });

  test("every operation has a path starting with /", () => {
    for (const op of collectOperations()) {
      expect(op.pathTemplate.startsWith("/")).toBe(true);
    }
  });

  test("every operation has a non-empty category", () => {
    for (const op of collectOperations()) {
      expect(op.category.length).toBeGreaterThan(0);
    }
  });

  test("categories cover known Zoho Desk modules", () => {
    const ops = collectOperations();
    const catNames = getCategories(ops).map((c) => c.name);
    expect(catNames).toContain("Ticket");
    expect(catNames).toContain("Agent");
    expect(catNames).toContain("Contact");
    expect(catNames).toContain("Account");
    expect(catNames).toContain("Department");
  });

  test("Common.json has no operations", () => {
    expect(collectOperations().filter((o) => o.specFile === "Common.json")).toHaveLength(0);
  });

  test("buildRequest succeeds for every operation", () => {
    const cfg = { domain: "desk.zoho.com", oauthToken: "tok", orgId: "111" };
    for (const toolOp of collectOperations()) {
      expect(() => buildRequest(toolOp, {}, cfg)).not.toThrow();
    }
  });

  test("every URL starts with https://desk.zoho.com/", () => {
    const cfg = { domain: "desk.zoho.com", oauthToken: "tok", orgId: "111" };
    for (const toolOp of collectOperations()) {
      expect(buildRequest(toolOp, {}, cfg).url.startsWith("https://desk.zoho.com/")).toBe(true);
    }
  });

  test("getToolDescription succeeds for every operation", () => {
    for (const toolOp of collectOperations()) {
      const desc = getToolDescription(toolOp);
      expect(desc.operationId).toBeTruthy();
      expect(desc.method).toMatch(/^(GET|POST|PUT|PATCH|DELETE)$/);
    }
  });

  test("search finds Ticket operations by keyword", () => {
    const ops = collectOperations();
    const results = searchOperations(ops, "ticket resolution");
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((o) => o.id === "getTicketResolution")).toBe(true);
  });

  test("search filters by Ticket category", () => {
    const ops = collectOperations();
    const results = searchOperations(ops, "", "Ticket");
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) {
      expect(r.category).toBe("Ticket");
    }
  });

  test("category counts sum to total operations", () => {
    const ops = collectOperations();
    const cats = getCategories(ops);
    const sum = cats.reduce((acc, c) => acc + c.endpoints, 0);
    expect(sum).toBe(ops.length);
  });
});
