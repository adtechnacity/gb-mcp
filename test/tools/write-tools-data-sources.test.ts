import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type RegisteredTool = {
  name: string;
  config: any;
  handler: (args: any, extra?: any) => Promise<any>;
};

function makeServerCapture() {
  const tools: RegisteredTool[] = [];
  const server = {
    registerTool: (
      name: string,
      config: any,
      handler: (args: any, extra?: any) => Promise<any>,
    ) => {
      tools.push({ name, config, handler });
    },
    server: { notification: vi.fn(async () => {}) },
  };
  return { server: server as any, tools };
}

function makeResponse(opts: {
  ok: boolean;
  status: number;
  json: any;
  headers?: Record<string, string>;
}) {
  return {
    ok: opts.ok,
    status: opts.status,
    statusText: "",
    headers: new Headers(opts.headers ?? {}),
    json: async () => opts.json,
    text: async () => JSON.stringify(opts.json),
  } as any as Response;
}

const PASSWORD = "s3cret-pw-should-never-leak";

const createdDataSource = {
  dataSource: {
    id: "ds_new123",
    dateCreated: "2026-12-04T00:00:00Z",
    dateUpdated: "2026-12-04T00:00:00Z",
    type: "postgres",
    name: "CSG Postgres (Neon)",
    description: "",
    projectIds: ["prj_csg"],
    eventTracker: "custom",
    identifierTypes: [{ id: "user_id", description: "Visitor cookie" }],
    assignmentQueries: [
      {
        id: "user_id",
        name: "Visitors",
        description: "",
        identifierType: "user_id",
        sql: "SELECT visitor_id AS user_id FROM experiment_exposures",
        includesNameColumns: false,
        dimensionColumns: [],
      },
    ],
    identifierJoinQueries: [],
  },
};

const createArgs = {
  name: "CSG Postgres (Neon)",
  projectIds: ["prj_csg"],
  eventTracker: "custom",
  connection: {
    type: "postgres",
    host: "db.example.com",
    port: 5432,
    database: "neondb",
    user: "growthbook_reader",
    password: PASSWORD,
    ssl: true,
  },
  identifierTypes: [{ id: "user_id", description: "Visitor cookie" }],
  assignmentQueries: [
    {
      name: "Visitors",
      identifierTypes: ["user_id"],
      sql: "SELECT visitor_id AS user_id FROM experiment_exposures",
    },
  ],
};

async function registerWith(fetchSpy: any) {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchSpy);
  const { server, tools } = makeServerCapture();
  const { registerDataSourceTools } =
    await import("../../src/tools/data-sources.js");
  registerDataSourceTools({
    server,
    baseApiUrl: "https://api.example.com",
    apiKey: "key",
  });
  return tools;
}

describe("create_data_source", () => {
  it("is a non-destructive write tool", async () => {
    const tools = await registerWith(vi.fn());
    const tool = tools.find((t) => t.name === "create_data_source");
    expect(tool?.config.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
  });

  it("POSTs the connection and queries, and never echoes the password", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const tools = await registerWith(
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method, body: init?.body as string });
        return makeResponse({ ok: true, status: 200, json: createdDataSource });
      }),
    );
    const tool = tools.find((t) => t.name === "create_data_source")!;

    const p = tool.handler(createArgs);
    await vi.runAllTimersAsync();
    const res = await p;

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.com/api/v1/data-sources");
    expect(calls[0].method).toBe("POST");
    const body = JSON.parse(calls[0].body!);
    expect(body.connection).toEqual(createArgs.connection);
    expect(body.assignmentQueries).toEqual(createArgs.assignmentQueries);
    expect(body.projectIds).toEqual(["prj_csg"]);

    const text = res.content[0].text as string;
    expect(text).toContain("ds_new123");
    expect(text).not.toContain(PASSWORD);
  });

  it("reports a 202 ConfirmationHeld as pending approval, without re-posting", async () => {
    const fetchSpy = vi.fn(async () =>
      makeResponse({
        ok: true,
        status: 202,
        headers: {
          Location: "/api/v1/confirmations/cnf_abc",
          "Retry-After": "30",
        },
        json: {
          confirmation: { id: "cnf_abc", status: "pending" },
          message: "Waiting for an admin to approve this change.",
        },
      }),
    );
    const tools = await registerWith(fetchSpy);
    const tool = tools.find((t) => t.name === "create_data_source")!;

    const p = tool.handler(createArgs);
    await vi.runAllTimersAsync();
    const res = await p;

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const text = res.content[0].text as string;
    expect(text).toContain("cnf_abc");
    expect(text).toContain("pending");
    expect(text).toContain("Waiting for an admin to approve this change.");
    expect(text).toContain("/api/v1/confirmations/cnf_abc");
    expect(text).not.toContain(PASSWORD);
  });

  it("scrubs the password from an API error", async () => {
    const tools = await registerWith(
      vi.fn(async () =>
        makeResponse({
          ok: false,
          status: 400,
          json: {
            message: `password authentication failed for "${PASSWORD}"`,
          },
        }),
      ),
    );
    const tool = tools.find((t) => t.name === "create_data_source")!;

    const p = tool.handler(createArgs).catch((e: any) => e);
    await vi.runAllTimersAsync();
    const err = await p;

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("password authentication failed");
    expect(err.message).not.toContain(PASSWORD);
  });

  it("accepts only Postgres connections", async () => {
    const tools = await registerWith(vi.fn());
    const tool = tools.find((t) => t.name === "create_data_source")!;
    const parsed = tool.config.inputSchema.safeParse({
      ...createArgs,
      connection: { ...createArgs.connection, type: "snowflake" },
    });
    expect(parsed.success).toBe(false);
  });
});

describe("update_data_source", () => {
  it("is flagged destructive, since its lists replace the stored ones", async () => {
    const tools = await registerWith(vi.fn());
    const tool = tools.find((t) => t.name === "update_data_source");
    // Not idempotent: a query sent without an id gets a new id on every call.
    expect(tool?.config.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
  });

  it("POSTs only the given fields to the encoded id, with no connection", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const tools = await registerWith(
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method, body: init?.body as string });
        return makeResponse({ ok: true, status: 200, json: createdDataSource });
      }),
    );
    const tool = tools.find((t) => t.name === "update_data_source")!;

    const p = tool.handler({
      dataSourceId: "ds new/1",
      description: "Reads CSG Neon",
    });
    await vi.runAllTimersAsync();
    const res = await p;

    expect(calls[0].url).toBe(
      "https://api.example.com/api/v1/data-sources/ds%20new%2F1",
    );
    expect(calls[0].method).toBe("POST");
    expect(JSON.parse(calls[0].body!)).toEqual({
      description: "Reads CSG Neon",
    });
    expect(res.content[0].text).toContain("ds_new123");
  });

  it("rejects a connection field", async () => {
    const tools = await registerWith(vi.fn());
    const tool = tools.find((t) => t.name === "update_data_source")!;
    const parsed = tool.config.inputSchema.safeParse({
      dataSourceId: "ds_1",
      connection: createArgs.connection,
    });
    expect(parsed.success).toBe(false);
  });
});

describe("create_data_source input schema", () => {
  async function createSchema() {
    const tools = await registerWith(vi.fn());
    return tools.find((t) => t.name === "create_data_source")!.config
      .inputSchema;
  }

  it("defaults the port to 5432", async () => {
    const { port: _port, ...connection } = createArgs.connection;
    const parsed = (await createSchema()).safeParse({
      ...createArgs,
      connection,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data.connection.port).toBe(5432);
  });

  it("rejects unknown connection keys", async () => {
    const parsed = (await createSchema()).safeParse({
      ...createArgs,
      connection: { ...createArgs.connection, pass: "x" },
    });
    expect(parsed.success).toBe(false);
  });

  it("requires at least one identifier type per assignment query", async () => {
    const parsed = (await createSchema()).safeParse({
      ...createArgs,
      assignmentQueries: [
        { ...createArgs.assignmentQueries[0], identifierTypes: [] },
      ],
    });
    expect(parsed.success).toBe(false);
  });
});

describe("create_data_source results", () => {
  it("leads with the failed assignment queries, scrubbed, and points create_fact_table at `datasource`", async () => {
    const withError = structuredClone(createdDataSource);
    (withError.dataSource.assignmentQueries[0] as any).error =
      `relation "experiment_exposures" does not exist (connected with ${PASSWORD})`;
    const tools = await registerWith(
      vi.fn(async () =>
        makeResponse({ ok: true, status: 200, json: withError }),
      ),
    );
    const tool = tools.find((t) => t.name === "create_data_source")!;

    const p = tool.handler(createArgs);
    await vi.runAllTimersAsync();
    const text = (await p).content[0].text as string;

    expect(text.split("\n")[0]).toContain(
      "1 assignment query failed validation",
    );
    expect(text).toContain('relation "experiment_exposures" does not exist');
    expect(text).not.toContain(PASSWORD);
    expect(text).toContain("create_fact_table (datasource `ds_new123`)");
  });

  it("reports a 202 with an unreadable body as held, without re-posting", async () => {
    const fetchSpy = vi.fn(
      async () =>
        ({
          ok: true,
          status: 202,
          statusText: "",
          headers: new Headers({ Location: "/api/v1/confirmations/cnf_x" }),
          json: async () => {
            throw new SyntaxError("Unexpected end of JSON input");
          },
          text: async () => "",
        }) as any as Response,
    );
    const tools = await registerWith(fetchSpy);
    const tool = tools.find((t) => t.name === "create_data_source")!;

    const p = tool.handler(createArgs);
    await vi.runAllTimersAsync();
    const text = (await p).content[0].text as string;

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(text).toContain("Held for approval");
    expect(text).toContain("/api/v1/confirmations/cnf_x");
  });
});

describe("scrubSecrets", () => {
  it("redacts the raw, JSON-escaped, double-escaped and URL-encoded forms of every secret", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const secret = 'p"w\\d/x';
    const once = JSON.stringify(secret).slice(1, -1);
    const twice = JSON.stringify(once).slice(1, -1);
    const text = [
      secret,
      once,
      twice,
      encodeURIComponent(secret),
      "KEY-PEM",
    ].join(" | ");

    expect(scrubSecrets(text, [secret, "KEY-PEM"])).toBe(
      Array(5).fill("[redacted]").join(" | "),
    );
  });

  it("does not mangle its own placeholder when a secret is short", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    expect(scrubSecrets("bad d here", ["d"])).toBe(
      "ba[redacted] [redacted] here",
    );
    expect(scrubSecrets("no secrets", [undefined, ""])).toBe("no secrets");
  });
});

describe("update_data_source behaviour", () => {
  async function updateTool(fetchSpy: any = vi.fn()) {
    const tools = await registerWith(fetchSpy);
    return tools.find((t) => t.name === "update_data_source")!;
  }

  it("sends nothing when no field changes", async () => {
    const fetchSpy = vi.fn();
    const tool = await updateTool(fetchSpy);
    const res = await tool.handler({ dataSourceId: "ds_1" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.content[0].text).toContain("Nothing to update");
  });

  it("requires identifierTypes on a new query (no id), not on a kept one", async () => {
    const schema = (await updateTool()).config.inputSchema;
    const base = { dataSourceId: "ds_1" };
    expect(
      schema.safeParse({
        ...base,
        assignmentQueries: [{ name: "New", sql: "SELECT 1" }],
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        ...base,
        assignmentQueries: [{ id: "exq_1", name: "Kept", sql: "SELECT 1" }],
      }).success,
    ).toBe(true);
  });

  it("rejects dot-segment ids that would resolve to another path", async () => {
    const schema = (await updateTool()).config.inputSchema;
    expect(schema.safeParse({ dataSourceId: "..", name: "x" }).success).toBe(
      false,
    );
    expect(schema.safeParse({ dataSourceId: ".", name: "x" }).success).toBe(
      false,
    );
  });

  it("surfaces eventForwarderWarning", async () => {
    const tool = await updateTool(
      vi.fn(async () =>
        makeResponse({
          ok: true,
          status: 200,
          json: {
            ...createdDataSource,
            eventForwarderWarning: "Forwarder sync failed",
          },
        }),
      ),
    );
    const p = tool.handler({ dataSourceId: "ds_new123", name: "Renamed" });
    await vi.runAllTimersAsync();
    expect((await p).content[0].text).toContain(
      "Warning: Forwarder sync failed",
    );
  });
});
