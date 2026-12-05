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
    expect(tool?.config.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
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
    expect(tool?.config.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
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
