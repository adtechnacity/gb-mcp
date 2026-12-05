import { z } from "zod";
import {
  type BaseToolsInterface,
  paginationSchema,
  fetchWithPagination,
  fetchWithRateLimit,
  buildHeaders,
  handleResNotOk,
} from "../utils.js";
import type {
  ListDataSourcesResponse,
  GetDataSourceResponse,
  WriteDataSourceResponse,
  ConfirmationHeldResponse,
} from "../api-type-helpers.js";
import {
  formatDataSources,
  formatDataSourceDetail,
  formatDataSourceWritten,
  formatConfirmationHeld,
  formatApiError,
} from "../format-responses.js";

interface DataSourceTools extends BaseToolsInterface {}

// `eventForwarder` is left out: the API accepts it only when unchanged.
const EVENT_TRACKERS = [
  "segment",
  "snowplow",
  "jitsu",
  "freshpaint",
  "ga4",
  "fullstory",
  "matomo",
  "heap",
  "rudderstack",
  "amplitude",
  "mparticle",
  "mixpanel",
  "firebase",
  "keen",
  "clevertap",
  "langfuse",
  "phoenix",
  "custom",
] as const;

const postgresConnectionSchema = z
  .object({
    type: z.literal("postgres"),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535).default(5432),
    database: z.string().min(1),
    user: z
      .string()
      .min(1)
      .describe("A dedicated read-only database user for GrowthBook"),
    password: z
      .string()
      .max(1024)
      .refine(
        (s) => s.trim().length >= 12,
        "Use a generated password of at least 12 characters",
      )
      .describe(
        "At least 12 characters (results redact it, and a short one would collide with ordinary text). Stored encrypted by GrowthBook and never returned",
      ),
    defaultSchema: z.string().optional(),
    ssl: z
      .boolean()
      .optional()
      .describe("Set true for hosted Postgres (Neon, RDS, Supabase, ...)"),
    caCert: z.string().optional(),
    clientCert: z.string().optional(),
    clientKey: z
      .string()
      .max(65536)
      .regex(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, "A PEM private key")
      .optional(),
  })
  .strict();

const identifierTypesSchema = z
  .array(
    z
      .object({
        id: z.string().min(1).describe("e.g. 'user_id', 'anonymous_id'"),
        description: z.string().max(10000).optional(),
      })
      .strict(),
  )
  .describe("Identifier types (units experiments can randomize by)");

const assignmentQueryFields = {
  name: z.string().min(1),
  description: z.string().max(10000).optional(),
  sql: z
    .string()
    .min(1)
    .describe(
      "Exposure SQL returning one column per identifier type (named after it), plus experiment_id, variation_id and timestamp",
    ),
  includesNameColumns: z.boolean().optional(),
  dimensionColumns: z.array(z.string()).optional(),
  projects: z
    .array(z.string())
    .optional()
    .describe("Project IDs that can use this query; empty means all"),
};

const createAssignmentQuerySchema = z
  .object({
    ...assignmentQueryFields,
    identifierTypes: z.array(z.string().min(1)).min(1),
  })
  .strict();

const updateAssignmentQuerySchema = z
  .object({
    id: z
      .string()
      .min(1)
      .optional()
      .describe("Id of an existing query to keep; omit to add a new query"),
    ...assignmentQueryFields,
    identifierTypes: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Required for a new query"),
  })
  .strict();

const identifierJoinQueriesSchema = z
  .array(
    z
      .object({
        identifierTypes: z.array(z.string().min(1)).min(2),
        sql: z.string().min(1),
      })
      .strict(),
  )
  .describe("Queries mapping one identifier type to another");

/**
 * A decoded copy of some text. Each character keeps the span [start, end) of the
 * original text it was decoded from, so a match found here redacts the original.
 */
interface View {
  chars: string[];
  start: number[];
  end: number[];
}

type Rule = [RegExp, (m: RegExpExecArray) => string | null];

const fromCodePoint = (n: number) => {
  try {
    return String.fromCodePoint(n);
  } catch {
    return null;
  }
};

const percentBytes = (m: RegExpExecArray) => {
  try {
    return decodeURIComponent(m[0]);
  } catch {
    // Not UTF-8: read each byte as Latin-1.
    return m[0].replace(/%([0-9a-fA-F]{2})/g, (_, h) =>
      String.fromCharCode(parseInt(h, 16)),
    );
  }
};

const CONTROL: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
};
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * The escapes an echo can carry a secret in. Backslash covers JSON (any \u case),
 * JS string literals, util.inspect and libpq conninfo quoting; percent covers
 * encodeURIComponent, encodeURI and WHATWG URL userinfo alike, raw and encoded
 * characters mixed; form adds + for a space.
 */
const DECODERS: Rule[][] = [
  [
    [/\\u([0-9a-fA-F]{4})/y, (m) => String.fromCharCode(parseInt(m[1], 16))],
    [/\\x([0-9a-fA-F]{2})/y, (m) => String.fromCharCode(parseInt(m[1], 16))],
    [/\\([nrtbfv0])/y, (m) => CONTROL[m[1]]],
    [/\\([^\n])/y, (m) => m[1]],
  ],
  [[/(?:%[0-9a-fA-F]{2})+/y, percentBytes]],
  [
    [/(?:%[0-9a-fA-F]{2})+/y, percentBytes],
    [/\+/y, () => " "],
  ],
  [
    [/&#(\d{1,7});/y, (m) => fromCodePoint(Number(m[1]))],
    [/&#[xX]([0-9a-fA-F]{1,6});/y, (m) => fromCodePoint(parseInt(m[1], 16))],
    [/&([a-zA-Z]+);/y, (m) => NAMED_ENTITIES[m[1].toLowerCase()] ?? null],
  ],
];

function decode(view: View, rules: Rule[]): View {
  const out: View = { chars: [], start: [], end: [] };
  const text = view.chars.join("");
  // view.chars holds UTF-16 code units, so text indexes line up with it.
  next: for (let i = 0; i < text.length;) {
    for (const [re, toText] of rules) {
      re.lastIndex = i;
      const m = re.exec(text);
      const decoded = m && m[0].length > 0 ? toText(m) : null;
      if (m && decoded !== null) {
        const [from, to] = [view.start[i], view.end[i + m[0].length - 1]];
        for (const unit of decoded.split("")) {
          out.chars.push(unit);
          out.start.push(from);
          out.end.push(to);
        }
        i += m[0].length;
        continue next;
      }
    }
    out.chars.push(view.chars[i]);
    out.start.push(view.start[i]);
    out.end.push(view.end[i]);
    i++;
  }
  return out;
}

/** The text as is, and decoded by each decoder and by each pair of them. */
function views(text: string): View[] {
  const raw: View = {
    chars: text.split(""),
    start: [...Array(text.length).keys()],
    end: [...Array(text.length).keys()].map((i) => i + 1),
  };
  const found = [raw];
  for (const first of DECODERS) {
    const once = decode(raw, first);
    if (once.chars.join("") === text) continue;
    found.push(once);
    for (const second of DECODERS) found.push(decode(once, second));
  }
  return found;
}

/** A PEM key's base64 body; any run this long of it is redacted wherever it appears. */
const KEY_FRAGMENT = 16;
const BASE64_CHAR = /[A-Za-z0-9+/=]/;

function pemBody(secret: string): string | null {
  if (!/-----BEGIN [A-Z0-9 ]*-----/.test(secret)) return null;
  const body = secret
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("-----") && !/^[A-Za-z-]+:/.test(line))
    .join("");
  return body.length >= KEY_FRAGMENT ? body : null;
}

/** Spans of `view` holding a KEY_FRAGMENT-long piece of a key body, however re-wrapped. */
function keyFragmentSpans(view: View, fragments: Set<string>) {
  const spans: Array<[number, number]> = [];
  let run: number[] = [];
  const flush = () => {
    const s = run.map((i) => view.chars[i]).join("");
    for (let j = 0; j + KEY_FRAGMENT <= s.length; j++)
      if (fragments.has(s.slice(j, j + KEY_FRAGMENT)))
        spans.push([view.start[run[j]], view.end[run[j + KEY_FRAGMENT - 1]]]);
    run = [];
  };
  const text = view.chars.join("");
  for (let i = 0; i < text.length; i++) {
    const br = /^<br\s*\/?>/i.exec(text.slice(i, i + 8));
    if (BASE64_CHAR.test(text[i])) run.push(i);
    else if (br) i += br[0].length - 1;
    else if (!/\s/.test(text[i])) flush();
  }
  flush();
  return spans;
}

/** The secret, trimmed, and with its line endings swapped. */
/**
 * The secret as a WHATWG URL password: it leaves a literal %XX raw, which the
 * percent view would decode.
 */
function asUrlPassword(secret: string): string {
  const url = new URL("postgres://h");
  url.password = secret;
  return url.password;
}

function literalForms(secret: string): string[] {
  const lf = secret.replace(/\r\n/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");
  return [
    secret,
    lf,
    crlf,
    secret.trim(),
    lf.trim(),
    crlf.trim(),
    asUrlPassword(secret),
  ].filter(Boolean);
}

function redact(text: string, secrets: string[]): string {
  const literals = new Set(secrets.flatMap(literalForms));
  const fragments = new Set<string>();
  for (const body of secrets.map(pemBody))
    for (let j = 0; body && j + KEY_FRAGMENT <= body.length; j++)
      fragments.add(body.slice(j, j + KEY_FRAGMENT));

  const spans: Array<[number, number]> = [];
  for (const view of views(text)) {
    const decoded = view.chars.join("");
    for (const literal of literals)
      for (let i = decoded.indexOf(literal); i !== -1;) {
        spans.push([view.start[i], view.end[i + literal.length - 1]]);
        i = decoded.indexOf(literal, i + 1); // overlapping matches too
      }
    if (fragments.size) spans.push(...keyFragmentSpans(view, fragments));
  }
  if (spans.length === 0) return text;

  spans.sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  let [start, end] = spans[0];
  for (const [from, to] of spans.slice(1)) {
    if (from <= end) {
      end = Math.max(end, to);
      continue;
    }
    out += `${text.slice(cursor, start)}[redacted]`;
    cursor = end;
    [start, end] = [from, to];
  }
  return `${out}${text.slice(cursor, start)}[redacted]${text.slice(end)}`;
}

/**
 * Redacts each secret from text a tool returns, in any encoding an echo could
 * carry it in, mixed encodings included (see DECODERS), and any 16-character
 * piece of a PEM key's body. Overlapping matches merge into one "[redacted]".
 * Fails closed: if redaction itself fails, nothing of the text is returned.
 * handleResNotOk copies the API's error body verbatim, hence the need.
 */
export function scrubSecrets(
  text: string,
  secrets: Array<string | undefined>,
): string {
  const present = secrets.filter((s): s is string => Boolean(s));
  if (present.length === 0) return text;
  try {
    return redact(text, present);
  } catch {
    return "[output withheld: it could not be checked for secrets]";
  }
}

async function dataSourceWriteResult(
  res: Response,
  verb: "created" | "updated",
  what: string,
) {
  // 202 is a 2xx, so it must be handled before treating the body as a data source.
  // An unreadable 202 body is still a held change: resending would queue another.
  if (res.status === 202) {
    let held: ConfirmationHeldResponse | null = null;
    try {
      held = (await res.json()) as ConfirmationHeldResponse;
    } catch {
      held = null;
    }
    const text = formatConfirmationHeld(
      held,
      what,
      res.headers.get("Location"),
      res.headers.get("Retry-After"),
    );
    return { content: [{ type: "text" as const, text }] };
  }
  await handleResNotOk(res);
  let data: WriteDataSourceResponse;
  try {
    data = (await res.json()) as WriteDataSourceResponse;
  } catch {
    // The parser's message quotes the body: never forward it.
    throw new Error(
      `GrowthBook answered HTTP ${res.status} with a body that isn't JSON. Run get_data_sources before retrying: the data source may already exist.`,
    );
  }
  return {
    content: [
      { type: "text" as const, text: formatDataSourceWritten(data, verb) },
    ],
  };
}

/**
 * Tools: get_data_sources, create_data_source, update_data_source
 */
export function registerDataSourceTools({
  server,
  baseApiUrl,
  apiKey,
}: DataSourceTools) {
  server.registerTool(
    "get_data_sources",
    {
      title: "Get Data Sources",
      description:
        "Lists data sources (warehouses GrowthBook queries for experiment analysis) or fetches one by ID. Returns name, type, linked projects, identifier types, and — in single-ID mode — the full exposure/assignment query SQL. Use this to find the datasource ID needed by create_fact_table and create_dimension, or to audit how experiment exposure is queried. Note: connection settings (host, credentials) are write-only — create_data_source sets them once, the API never returns them, and changing them later is done in the GrowthBook UI (Settings → Data Sources).",
      inputSchema: z
        .object({
          datasourceId: z
            .string()
            .min(1)
            .optional()
            .describe(
              "Fetch a single data source by id (includes full assignment query SQL)",
            ),
          project: z
            .string()
            .describe("Project ID (use get_projects to find IDs).")
            .optional(),
          ...paginationSchema,
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ datasourceId, project, limit, offset, mostRecent }) => {
      // Fetch single data source
      if (datasourceId) {
        try {
          const res = await fetchWithRateLimit(
            `${baseApiUrl}/api/v1/data-sources/${encodeURIComponent(datasourceId)}`,
            {
              headers: buildHeaders(apiKey),
            },
          );

          await handleResNotOk(res);

          const data = (await res.json()) as GetDataSourceResponse;

          return {
            content: [{ type: "text", text: formatDataSourceDetail(data) }],
          };
        } catch (error) {
          throw new Error(
            formatApiError(error, `fetching data source '${datasourceId}'`, [
              "Check the data source id is correct.",
              "Use get_data_sources without a datasourceId to list all available data sources.",
            ]),
          );
        }
      }

      // Fetch multiple data sources
      try {
        const data = (await fetchWithPagination(
          baseApiUrl,
          apiKey,
          "/api/v1/data-sources",
          limit,
          offset,
          mostRecent,
          project ? { projectId: project } : undefined,
        )) as ListDataSourcesResponse;

        return {
          content: [{ type: "text", text: formatDataSources(data) }],
        };
      } catch (error) {
        throw new Error(
          formatApiError(error, "fetching data sources", [
            "Check that your GB_API_KEY has permission to read data sources.",
          ]),
        );
      }
    },
  );

  server.registerTool(
    "create_data_source",
    {
      title: "Create Data Source",
      description:
        "Creates a Postgres data source: the database GrowthBook queries to analyze experiments. GrowthBook tests the connection before saving, so the database must be reachable from GrowthBook. It also runs each assignment query, but saves a failing one with its error: the result then says which queries failed, to fix with update_data_source. Call get_data_sources first so you don't create a duplicate, and get_projects for project IDs. The password is stored encrypted and never returned, but it is part of this call's arguments, so use a dedicated read-only database user. Connection settings can't be changed through the API afterwards (GrowthBook UI only). Other warehouse types are set up in the GrowthBook UI. If the organization requires approval for data source changes, the result says it is held for approval and nothing exists until a person approves it.",
      inputSchema: z
        .object({
          name: z.string().min(1),
          description: z.string().max(10000).optional(),
          projectIds: z
            .array(z.string())
            .optional()
            .describe(
              "Projects that can use this data source (use get_projects); empty means all",
            ),
          connection: postgresConnectionSchema,
          eventTracker: z
            .enum(EVENT_TRACKERS)
            .optional()
            .describe("How exposures are logged; 'custom' for your own tables"),
          identifierTypes: identifierTypesSchema.optional(),
          assignmentQueries: z
            .array(createAssignmentQuerySchema)
            .optional()
            .describe("Experiment exposure queries"),
          identifierJoinQueries: identifierJoinQueriesSchema.optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (args) => {
      const secrets = [args.connection.password, args.connection.clientKey];
      try {
        const res = await fetchWithRateLimit(
          `${baseApiUrl}/api/v1/data-sources`,
          {
            method: "POST",
            headers: buildHeaders(apiKey),
            body: JSON.stringify(args),
          },
        );
        const result = await dataSourceWriteResult(
          res,
          "created",
          `Creating data source '${args.name}'`,
        );
        // A saved query's warehouse error text is shown too: scrub it as well.
        for (const c of result.content) c.text = scrubSecrets(c.text, secrets);
        return result;
      } catch (error) {
        throw new Error(
          scrubSecrets(
            formatApiError(error, `creating data source '${args.name}'`, [
              "GrowthBook connects from its own servers: the host must accept connections from GrowthBook (allow-list its IPs if the database is firewalled).",
              "Check the database user's credentials and whether the server requires SSL (ssl: true).",
              "If the request may have reached GrowthBook (a timeout or a network error), run get_data_sources before retrying: a retry would create a second data source.",
            ]),
            secrets,
          ),
        );
      }
    },
  );

  server.registerTool(
    "update_data_source",
    {
      title: "Update Data Source",
      description:
        "Given a data source ID (from get_data_sources), updates its name, description, projects, event tracker, identifier types or queries. Fields left out keep their values, but each list you send REPLACES the stored list: call get_data_sources with the datasourceId first and resend every entry to keep (assignment queries with their id). Don't retry a call blindly: a query sent without an id gets a new id each time. GrowthBook runs each assignment query and saves a failing one with its error, which the result shows. Connection settings (host, credentials) can't be changed through the API (GrowthBook UI only). If the organization requires approval for data source changes, the result says it is held for approval.",
      inputSchema: z
        .object({
          dataSourceId: z
            .string()
            .min(1)
            .refine((id) => id !== "." && id !== "..", {
              message: "Not a data source id",
            }),
          name: z.string().min(1).optional(),
          description: z.string().max(10000).optional(),
          projectIds: z.array(z.string()).optional(),
          eventTracker: z.enum(EVENT_TRACKERS).optional(),
          identifierTypes: identifierTypesSchema.optional(),
          assignmentQueries: z.array(updateAssignmentQuerySchema).optional(),
          identifierJoinQueries: identifierJoinQueriesSchema.optional(),
        })
        .strict()
        .superRefine((value, ctx) => {
          value.assignmentQueries?.forEach((q, i) => {
            if (!q.id && !q.identifierTypes?.length) {
              ctx.addIssue({
                code: "custom",
                path: ["assignmentQueries", i, "identifierTypes"],
                message: "A new assignment query (no id) needs identifierTypes",
              });
            }
          });
        }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        // A query sent without an id gets a fresh id on every call.
        idempotentHint: false,
      },
    },
    async ({ dataSourceId, ...changes }) => {
      if (Object.keys(changes).length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "Nothing to update: pass at least one field to change.",
            },
          ],
        };
      }
      try {
        const res = await fetchWithRateLimit(
          `${baseApiUrl}/api/v1/data-sources/${encodeURIComponent(dataSourceId)}`,
          {
            method: "POST",
            headers: buildHeaders(apiKey),
            body: JSON.stringify(changes),
          },
        );
        return await dataSourceWriteResult(
          res,
          "updated",
          `Updating data source '${dataSourceId}'`,
        );
      } catch (error) {
        throw new Error(
          formatApiError(error, `updating data source '${dataSourceId}'`, [
            "Use get_data_sources to check the id and see the current queries.",
          ]),
        );
      }
    },
  );
}
