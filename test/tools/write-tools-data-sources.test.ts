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

/** A PEM whose last body line is short, as real keys' usually is. */
const PEM =
  "-----BEGIN PRIVATE KEY-----\n" +
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj\n" +
  "MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu\n" +
  "q7Xk9Zw+8Pa=\n" +
  "-----END PRIVATE KEY-----\n";

/** The first 12-character piece of `body` left in `text`, ignoring whitespace; null if none. */
function leakedKeyFragment(text: string, body: string): string | null {
  const flat = text.replace(/\s+/g, "");
  for (let i = 0; i + 12 <= body.length; i++)
    if (flat.includes(body.slice(i, i + 12))) return body.slice(i, i + 12);
  return null;
}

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

  it("requires a password of at least 12 non-blank characters", async () => {
    const schema = await createSchema();
    const withPassword = (password: string) =>
      schema.safeParse({
        ...createArgs,
        connection: { ...createArgs.connection, password },
      });
    const short = withPassword("a".repeat(11));
    expect(short.success).toBe(false);
    expect(short.error.issues[0].path).toEqual(["connection", "password"]);
    expect(short.error.issues[0].message).toBe(
      "Use a generated password of at least 12 characters",
    );
    expect(withPassword("a".repeat(12)).success).toBe(true);
    expect(withPassword(`     x${" ".repeat(10)}`).success).toBe(false);
    expect(withPassword("a".repeat(1024)).success).toBe(true);
    expect(withPassword("a".repeat(1025)).success).toBe(false);
  });

  it("accepts only a PEM private key as clientKey", async () => {
    const schema = await createSchema();
    const withKey = (clientKey: string) =>
      schema.safeParse({
        ...createArgs,
        connection: { ...createArgs.connection, clientKey },
      });
    expect(withKey(PEM).success).toBe(true);
    expect(withKey(PEM.replace(/\n/g, "\r\n")).success).toBe(true);
    expect(withKey(PEM.replace("-----\n", "----- \t\r\n")).success).toBe(true);
    expect(withKey(" ").success).toBe(false);
    // TLS can't load a key without real line breaks, so say so up front.
    const escaped = withKey(PEM.replace(/\n/g, "\\n"));
    expect(escaped.success).toBe(false);
    expect(escaped.error.issues[0].message).toContain("line breaks");
    expect(withKey(PEM.replace(/\n/g, " ")).success).toBe(false);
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

  it("redacts a PEM echoed with other whitespace, wrapping or line endings, or only in part", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const { inspect } = await import("node:util");
    const lines = PEM.trimEnd().split("\n");
    const body = lines.slice(1, -1).join("");
    for (const echo of [
      PEM.trimEnd(),
      PEM.replace(/\n/g, "\r\n"),
      lines.join(" "),
      lines.join(""),
      lines.join("<br>"),
      JSON.stringify(PEM).slice(1, -1),
      body.replace(/(.{76})/g, "$1\n"), // re-wrapped at 76 columns
      `bad key line: ${lines[1]}`,
      `truncated: ${body.slice(20, 60)}`,
      inspect({ clientKey: PEM }), // 'line\n' + 'line\n' + ...
      body.replace(/(.{64})/g, "$1\u3000"), // re-wrapped with Unicode spaces
    ]) {
      const out = scrubSecrets(`error: ${echo} end`, [undefined, PEM]);
      expect(leakedKeyFragment(out, body), echo).toBeNull();
      expect(out.startsWith("error: ")).toBe(true);
      expect(out.endsWith(" end")).toBe(true);
    }
    expect(scrubSecrets(`error: ${PEM} end`, [PEM])).toBe(
      "error: [redacted] end",
    );
  });

  it("protects a key's body whatever line breaks the key was given with", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const lines = PEM.trimEnd().split("\n");
    const body = lines.slice(1, -1).join("");
    for (const key of [
      lines.join("\\n"), // escaped, as an env var holds it
      lines.join(" "),
      lines.join("\r"),
      `${lines[0]}${body}\n${lines.at(-1)}`, // body on the header line
    ])
      for (const echo of [PEM, body, `line 2: ${lines[2]}`]) {
        const out = scrubSecrets(`bad key: ${echo} end`, [key]);
        expect(leakedKeyFragment(out, body), `${key} / ${echo}`).toBeNull();
      }
  });

  it("redacts a large key echoed many times without withholding the output", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const { randomBytes } = await import("node:crypto");
    const body = randomBytes(47000).toString("base64");
    const key = `-----BEGIN PRIVATE KEY-----\n${body.replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
    const echoes = Array(8).fill(key).join(" | ");
    expect(scrubSecrets(`${echoes} id ds_1`, [PASSWORD, key])).toBe(
      `${Array(8).fill("[redacted]").join(" | ")} id ds_1`,
    );
  });

  it("redacts the other encodings an error body might use", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const cases: Array<[string, string]> = [
      ["a/b x", "a%2fb%20x"], // lowercase percent hex
      ["p w-long", "p+w-long"], // form encoding
      ["it's!(x)", "it%27s%21%28x%29"], // strict RFC 3986
      ["a&b<c>", "a\\u0026b\\u003cc\\u003e"], // \u-escaped JSON (Go style)
      ["a&b<c>", "a\\u0026b\\u003Cc\\u003E"], // \u-escaped, uppercase hex
      ["a&b<c>", "a&amp;b&lt;c&gt;"], // HTML entities
      ["it's-a-secret", "it&#39;s-a-secret"], // decimal entity
      ["it's-a-secret", "it&#x27;s-a-secret"], // hex entity
      ["tab\tsecret-pw", "tab\\x09secret-pw"], // \x escape
      ["contraseña-segura", "contrase%F1a-segura"], // Latin-1 percent byte
      ["emoji😀-password", "emoji\\u{1F600}-password"], // ES2015 \u{...}
      ["emoji😀-password", "emoji\\U0001f600-password"], // \U, 8 hex digits
      ["euro€-password", "euro%u20AC-password"], // JS escape()
      ["it's-a-secret", "it''s-a-secret"], // SQL literal, YAML single quotes
      ['Kx9"mQ2#vL7$pR4', 'Kx9""mQ2#vL7$pR4'], // CSV, SQL identifier
      ["it's-a-secret", "it'\\''s-a-secret"], // POSIX shell quoting
      ["  padded-secret  ", "padded-secret"], // echoed trimmed
      ["p+ss wo@rd-secret", "p+ss%20wo@rd-secret"], // encodeURI keeps the +
      ["Kx9mQ2\uFEFFvL7pR4z", "Kx9mQ2%EF%BB%BFvL7pR4z"], // U+FEFF, percent-encoded
      ["temp-°Ã©-2026x", "temp-%B0%C3%A9-2026x"], // escape(): Latin-1 bytes
    ];
    for (const [secret, echo] of cases)
      expect(scrubSecrets(`[${echo}]`, [secret]), echo).toBe("[[redacted]]");
    // Object.prototype names are not entities.
    expect(
      scrubSecrets("&constructor; pw: it&#39;s-a-secret-pw", [
        "it's-a-secret-pw",
      ]),
    ).toBe("&constructor; pw: [redacted]");
  });

  it("does not redact ordinary text that a %XX-heavy password decodes to", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const sql = "SELECT\n    user_id,\n    variation_id\nFROM exposures AAAA";
    for (const pw of ["%20%20%20%20", "%41%41%41%41"])
      expect(scrubSecrets(sql, [pw]), pw).toBe(sql);
    const pw = '%41%41%41%41"';
    expect(scrubSecrets(`connect failed: ${withUserinfo(pw)}`, [pw])).toBe(
      "connect failed: postgres://growthbook:[redacted]@db.example.com:5432/neondb",
    );
  });

  const withUserinfo = (password: string) => {
    const url = new URL("postgres://db.example.com:5432/neondb");
    url.username = "growthbook";
    url.password = password;
    return url.href;
  };

  it("redacts a password inside connection strings, form bodies and quoted config", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const { inspect } = await import("node:util");
    const pw = `Sup3r$ecret@2024 x~'"\\(1)`;
    for (const echo of [
      `connect failed: ${withUserinfo(pw)}`, // WHATWG userinfo: raw and encoded mixed
      encodeURI(`postgres://gb:${pw}@db.example.com/neondb`),
      `/connect?${new URLSearchParams({ password: pw })}`,
      `Invalid config ${inspect({ password: pw })}`,
      `password='${pw.replace(/(['\\])/g, "\\$1")}'`, // libpq conninfo
      JSON.stringify({
        message: `upstream: ${JSON.stringify({ password: pw })}`,
      }),
      // A truncated (so unparsed) body, escaped as Go's encoder does
      `{"message":"bad","password":"${pw
        .replace(/\\/g, "\\\\")
        .replace(
          /[<>&'"]/g,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
        )}"`,
    ]) {
      const out = scrubSecrets(echo, [pw]);
      expect(out, echo).toContain("[redacted]");
      expect(out, echo).not.toContain("Sup3r");
      expect(out, echo).not.toContain("ecret");
    }
  });

  it("redacts a URL password whose literal %XX WHATWG leaves raw", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    for (const pw of [
      "50%4aoff@Sale 2024 é",
      "%41%42%2F%e9%zz%%",
      'Kx9%2Fmq"L7<pR4@z',
      "Tr0ub%4d or/3", // reads as 11 characters
      "Kx9/mQ2%4f<vL",
      "Pässw%40rd/1",
    ]) {
      const out = scrubSecrets(`connect failed: ${withUserinfo(pw)}`, [pw]);
      expect(out, pw).toBe(
        "connect failed: postgres://growthbook:[redacted]@db.example.com:5432/neondb",
      );
      const base = "postgres://db.example.com/neondb";
      for (const url of [
        `${base}?sslmode=require&password=${pw}`,
        `${base}#${pw}`,
      ])
        expect(scrubSecrets(new URL(url).href, [pw]), url).toMatch(
          /^postgres:\/\/db\.example\.com\/neondb[?#].*\[redacted\]$/,
        );
      const path = new URL("https://h/");
      path.pathname = pw;
      expect(scrubSecrets(path.href, [pw]), pw).toBe("https://h/[redacted]");
    }
    // Ends in a partial escape that the next character completes.
    const partial = "%9%\r\n9F%\nx%4";
    const encoded = new URL("postgres://h");
    encoded.password = partial;
    expect(scrubSecrets(`msg ,${encoded.password}4 end`, [partial])).toBe(
      "msg ,[redacted]4 end",
    );
    // A URL parser strips the trailing space the password ends with.
    const spaced = "Pässw%C3%B6rd-2024 ";
    expect(
      scrubSecrets(new URL(`postgres://h/db?password=${spaced}`).href, [
        spaced,
      ]),
    ).toBe("postgres://h/db?password=[redacted]");
  });

  it("redacts only the escapes of the secret inside a percent-encoded message", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const pw = "#Kp9vL2mQx7Rt";
    const message = "ошибка: неверный пароль для «читатель»: ";
    expect(
      scrubSecrets(
        `/error?msg=${encodeURIComponent(message + pw)}&code=28P01`,
        [pw],
      ),
    ).toBe(`/error?msg=${encodeURIComponent(message)}[redacted]&code=28P01`);
  });

  it("withholds the output, with a retry warning, when it can't be checked", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    for (const out of [
      scrubSecrets("x", [42 as unknown as string]),
      scrubSecrets("x".repeat(1_000_001), [PASSWORD]),
    ]) {
      expect(out).toMatch(/^\[output withheld: /);
      expect(out).toContain("get_data_sources before retrying");
    }
  });

  it("redacts a secret too long to fit in a regular expression", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    const long = "k".repeat(40000) + "!";
    expect(scrubSecrets(`x ${long} y`, [long])).toBe("x [redacted] y");
  });

  it("merges overlapping matches of one secret and of two", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    expect(scrubSecrets("err: xyzxyzxyzxyzxyz end", ["xyzxyzxyzxyz"])).toBe(
      "err: [redacted] end",
    );
  });

  it("merges overlapping matches so no fragment of either secret survives", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    expect(scrubSecrets("x abcdef y", ["abc", "bcdef"])).toBe("x [redacted] y");
  });

  it("does not throw on a secret that has no URL encoding", async () => {
    const { scrubSecrets } = await import("../../src/tools/data-sources.js");
    expect(scrubSecrets("x\uD800y", ["\uD800"])).toBe("x[redacted]y");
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

  it("on a 2xx body that isn't JSON, warns that the update may be applied", async () => {
    const tool = await updateTool(
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: "",
        headers: new Headers(),
        json: async () => {
          throw new SyntaxError("Unexpected token <");
        },
      })),
    );
    const p = tool.handler({ dataSourceId: "ds_1", name: "Renamed" }).then(
      () => "",
      (e: any) => e.message as string,
    );
    await vi.runAllTimersAsync();
    const text = await p;
    expect(text).toContain("isn't JSON");
    expect(text).toContain("may already be applied");
    expect(text).not.toContain("may already exist");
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

describe("create_data_source never returns a secret", () => {
  const args = {
    ...createArgs,
    connection: { ...createArgs.connection, clientKey: PEM },
  };
  const body = PEM.trimEnd().split("\n").slice(1, -1).join("");

  async function run(response: any) {
    const tools = await registerWith(vi.fn(async () => response));
    const tool = tools.find((t) => t.name === "create_data_source")!;
    const p = tool.handler(args).then(
      (r: any) => r.content[0].text as string,
      (e: any) => e.message as string,
    );
    await vi.runAllTimersAsync();
    return p;
  }

  function expectClean(text: string) {
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(PASSWORD);
    expect(leakedKeyFragment(text, body)).toBeNull();
  }

  it("in an API error echoing the password and the key", async () => {
    expectClean(
      await run(
        makeResponse({
          ok: false,
          status: 400,
          json: { message: `bad key ${PEM} for ${PASSWORD}` },
        }),
      ),
    );
  });

  it("in a saved query's validation error", async () => {
    const withError = structuredClone(createdDataSource);
    (withError.dataSource.assignmentQueries[0] as any).error =
      `ssl key ${PEM} rejected; password ${PASSWORD}`;
    expectClean(
      await run(makeResponse({ ok: true, status: 200, json: withError })),
    );
  });

  it("in a 202 approval message and its poll location", async () => {
    const text = await run(
      makeResponse({
        ok: true,
        status: 202,
        json: {
          confirmation: { id: "cnf_1", status: "pending" },
          message: `held: ${PASSWORD} ${PEM}`,
        },
        headers: {
          Location: `/api/v1/confirmations/cnf_1?pw=${encodeURIComponent(PASSWORD)}`,
        },
      }),
    );
    expectClean(text);
    expect(text).toContain("cnf_1");
  });

  it("in a 2xx body that isn't JSON, which is reported without the body", async () => {
    const text = await run({
      ok: true,
      status: 200,
      statusText: "",
      headers: new Headers(),
      json: async () => {
        throw new SyntaxError(`Unexpected token in ${PASSWORD.slice(0, 10)}`);
      },
      text: async () => `<html>${PASSWORD}</html>`,
    });
    expect(text).toContain("isn't JSON");
    expect(text).toContain("get_data_sources");
    expect(text).not.toContain(PASSWORD.slice(0, 10));
  });
});
