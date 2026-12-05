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

/** Shorter secrets, or forms of them, would collide with ordinary text when redacted. */
const MIN_SECRET_LENGTH = 12;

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
        (s) => s.trim().length >= MIN_SECRET_LENGTH,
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
      .regex(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[ \t\r]*\n/,
        "A PEM private key with real line breaks (not \\n escapes or spaces)",
      )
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
 * A decoded copy of some text. Each UTF-16 unit of `text` keeps the span
 * [start, end) of the original text it was decoded from, so a match found here
 * redacts the original.
 */
interface View {
  text: string;
  start: Int32Array;
  end: Int32Array;
}

/** Decodes the escape at text[i]: its length and what it stands for, or null. */
type Rule = (text: string, i: number) => [number, string] | null;

interface Decoder {
  /** The characters an escape starts with. */
  starts: string;
  rules: Rule[];
}

const sticky =
  (re: RegExp, toText: (m: RegExpExecArray) => string | null): Rule =>
  (text, i) => {
    re.lastIndex = i;
    const m = re.exec(text);
    const decoded = m && m[0].length > 0 ? toText(m) : null;
    return m && decoded !== null ? [m[0].length, decoded] : null;
  };

const fromCodePoint = (n: number) => {
  try {
    return String.fromCodePoint(n);
  } catch {
    return null;
  }
};
const hexCodePoint = (m: RegExpExecArray) => fromCodePoint(parseInt(m[1], 16));

const HEX_PAIR = /[0-9a-fA-F]{2}/y;
// ignoreBOM keeps a U+FEFF: each character is decoded as a stream of its own.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The byte a %XX at text[i] stands for, or -1. */
function percentByte(text: string, i: number): number {
  if (text[i] !== "%") return -1;
  HEX_PAIR.lastIndex = i + 1;
  return HEX_PAIR.test(text) ? parseInt(text.slice(i + 1, i + 3), 16) : -1;
}

/**
 * One character's %XX escapes: a UTF-8 sequence, or a single byte read as
 * Latin-1 when they aren't valid UTF-8. One character at a time, so a match
 * maps back to its own escapes rather than the whole encoded run.
 */
const percentChar: Rule = (text, i) => {
  const lead = percentByte(text, i);
  if (lead < 0) return null;
  const size = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const bytes = [lead];
  while (bytes.length < size) {
    const next = percentByte(text, i + 3 * bytes.length);
    if (next < 0x80 || next > 0xbf) break;
    bytes.push(next);
  }
  if (size > 1 && bytes.length === size) {
    try {
      return [3 * size, UTF8.decode(Uint8Array.from(bytes))];
    } catch {
      // Not UTF-8 after all: fall through to Latin-1.
    }
  }
  return [3, String.fromCharCode(lead)];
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
const NAMED_ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

const percentU = sticky(/%u([0-9a-fA-F]{4})/y, hexCodePoint); // JS escape()

const PERCENT: Decoder = { starts: "%", rules: [percentChar, percentU] };

/**
 * The escapes an echo can carry a secret in. Backslash covers JSON (any \u
 * case), JS string literals, util.inspect, Python's \U and libpq conninfo
 * quoting; percent covers encodeURIComponent, encodeURI, WHATWG URLs and
 * escape(), raw and encoded characters mixed; form adds + for a space.
 * Byte-level escapes of non-ASCII text (Python bytes repr, octal) are not
 * decoded: nothing between GrowthBook and Postgres writes them.
 */
const DECODERS: Decoder[] = [
  {
    starts: "\\",
    rules: [
      sticky(/\\u\{([0-9a-fA-F]{1,6})\}/y, hexCodePoint),
      sticky(/\\u([0-9a-fA-F]{4})/y, hexCodePoint),
      sticky(/\\U([0-9a-fA-F]{8})/y, hexCodePoint),
      sticky(/\\x([0-9a-fA-F]{2})/y, hexCodePoint),
      sticky(/\\([nrtbfv0])/y, (m) => CONTROL[m[1]]),
      sticky(/\\([^\n])/y, (m) => m[1]),
    ],
  },
  PERCENT,
  {
    starts: "%+",
    rules: [
      percentChar,
      percentU,
      (text, i) => (text[i] === "+" ? [1, " "] : null),
    ],
  },
  {
    starts: "&",
    rules: [
      sticky(/&#(\d{1,7});/y, (m) => fromCodePoint(Number(m[1]))),
      sticky(/&#[xX]([0-9a-fA-F]{1,6});/y, hexCodePoint),
      sticky(
        /&([a-zA-Z]+);/y,
        (m) => NAMED_ENTITIES.get(m[1].toLowerCase()) ?? null,
      ),
    ],
  },
];

function rawView(text: string): View {
  const start = new Int32Array(text.length);
  const end = new Int32Array(text.length);
  for (let i = 0; i < text.length; i++) [start[i], end[i]] = [i, i + 1];
  return { text, start, end };
}

/** Every escape decodes to fewer UTF-16 units than it spans, so the output fits. */
function decode(view: View, { starts, rules }: Decoder): View {
  const { text } = view;
  const start = new Int32Array(text.length);
  const end = new Int32Array(text.length);
  const pieces: string[] = [];
  let written = 0;
  let copied = 0; // text before this index is already in `pieces`
  const copyUpTo = (to: number) => {
    pieces.push(text.slice(copied, to));
    start.set(view.start.subarray(copied, to), written);
    end.set(view.end.subarray(copied, to), written);
    written += to - copied;
  };
  for (let i = 0; i < text.length; i++) {
    if (!starts.includes(text[i])) continue;
    for (const rule of rules) {
      const hit = rule(text, i);
      if (!hit) continue;
      const [length, decoded] = hit;
      copyUpTo(i);
      pieces.push(decoded);
      start.fill(view.start[i], written, written + decoded.length);
      end.fill(view.end[i + length - 1], written, written + decoded.length);
      written += decoded.length;
      copied = i + length;
      i = copied - 1;
      break;
    }
  }
  copyUpTo(text.length);
  return {
    text: pieces.join(""),
    start: start.subarray(0, written),
    end: end.subarray(0, written),
  };
}

/**
 * The text as is, then decoded by each decoder and by each pair of them. One
 * at a time, so at most three copies of the text are held.
 */
function* views(text: string): Generator<View> {
  const raw = rawView(text);
  yield raw;
  for (const first of DECODERS) {
    const once = decode(raw, first);
    if (once.text === text) continue;
    yield once;
    for (const second of DECODERS) {
      const twice = decode(once, second);
      if (twice.text !== once.text) yield twice;
    }
  }
}

/**
 * The stretches of the original text to redact, kept as how many matches cover
 * each position: one number per character, however many matches there are.
 */
class Redactions {
  private readonly delta: Int32Array;
  private empty = true;
  constructor(length: number) {
    this.delta = new Int32Array(length + 1);
  }
  add(from: number, to: number) {
    this.delta[from]++;
    this.delta[to]--;
    this.empty = false;
  }
  /** The text with each covered stretch (overlapping or touching matches merged) as one "[redacted]". */
  applyTo(text: string): string {
    if (this.empty) return text;
    let out = "";
    let cursor = 0;
    let depth = 0;
    for (let i = 0; i <= text.length; i++) {
      const before = depth;
      depth += this.delta[i];
      if (before === 0 && depth > 0)
        out += `${text.slice(cursor, i)}[redacted]`;
      else if (before > 0 && depth === 0) cursor = i;
    }
    return out + text.slice(cursor);
  }
}

/** A PEM key's base64 body; any run this long of it is redacted wherever it appears. */
const KEY_FRAGMENT = 16;

/**
 * The base64 body of each PEM block in a secret, however its lines are broken:
 * real or escaped (\n) newlines, spaces, or none at all.
 */
function pemBodies(secret: string): string[] {
  const text = secret.replace(/\\r\\n|\\[nr]/g, "\n");
  const block =
    /-----BEGIN [^-\r\n]*-----([\s\S]*?)(?:-----END [^-\r\n]*-----|$)/g;
  const bodies: string[] = [];
  for (const [, inside] of text.matchAll(block)) {
    const body = inside
      .split(/\r\n|\r|\n/)
      .filter((line) => !/^\s*[A-Za-z-]+:/.test(line)) // Proc-Type:, DEK-Info:
      .join("")
      .replace(/[^A-Za-z0-9+/=]/g, "");
    if (body.length >= KEY_FRAGMENT) bodies.push(body);
  }
  return bodies;
}

const isBase64 = (c: number) =>
  (c >= 65 && c <= 90) || // A-Z
  (c >= 97 && c <= 122) || // a-z
  (c >= 48 && c <= 57) || // 0-9
  c === 43 || // +
  c === 47 || // /
  c === 61; // =
const isSpace = (c: number) =>
  c === 32 ||
  (c >= 9 && c <= 13) ||
  (c > 127 && /\s/.test(String.fromCharCode(c)));

/** What else can join a wrapped key's lines: <br> tags, and util.inspect's ' + '. */
const LINE_JOIN = /<br\s*\/?>|['"]\s*\+\s*['"]/iy;

/** The length of a LINE_JOIN at text[i], or 0. */
function lineJoinAt(text: string, i: number): number {
  const c = text[i];
  if (c !== "<" && c !== "'" && c !== '"') return 0;
  LINE_JOIN.lastIndex = i;
  return LINE_JOIN.test(text) ? LINE_JOIN.lastIndex - i : 0;
}

/**
 * Marks each KEY_FRAGMENT-long piece of a key body in `view`, however
 * re-wrapped: base64 runs are read across whitespace and LINE_JOINs.
 */
function addKeyFragments(
  view: View,
  fragments: Set<string>,
  redactions: Redactions,
) {
  const { text } = view;
  let run: number[] = [];
  const flush = () => {
    const s = run.map((i) => text[i]).join("");
    for (let j = 0; j + KEY_FRAGMENT <= s.length; j++)
      if (fragments.has(s.slice(j, j + KEY_FRAGMENT)))
        redactions.add(view.start[run[j]], view.end[run[j + KEY_FRAGMENT - 1]]);
    run = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (isBase64(c)) run.push(i);
    else if (!isSpace(c)) {
      const join = lineJoinAt(text, i);
      if (join) i += join - 1;
      else flush();
    }
  }
  flush();
}

/**
 * The secret as a WHATWG URL password. The percent views can't always read it
 * back: a password ending in "%4" next to a "4" in the text decodes as "%44".
 */
function asUrlPassword(secret: string): string {
  const url = new URL("postgres://h");
  url.password = secret;
  return url.password;
}

/**
 * The forms of a secret that the decoded views can't produce from an echo,
 * each with how many characters of the original text a match must span.
 */
function literalForms(secret: string): Array<[string, number]> {
  const lf = secret.replace(/\r\n/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");
  const swapQuote = (quote: string, by: string) => secret.split(quote).join(by);
  const forms: Array<[string, number]> = [
    ...[secret, lf, crlf].flatMap((s) => [s, s.trim()]),
    asUrlPassword(secret),
    escape(secret), // Latin-1 characters as %XX, which the percent views read as UTF-8
    swapQuote("'", "''"), // SQL literals, YAML single-quoted strings
    swapQuote('"', '""'), // CSV, SQL identifiers
    swapQuote("'", `'\\''`), // POSIX shell single quotes
    swapQuote("'", `'"'"'`),
  ].map((form) => [form, 0]);
  // Its own %XX, left raw by an encoder (WHATWG URLs do, anywhere in a URL), as
  // the percent views read it. Read this way, "%41%41%41%41" is just "AAAA":
  // when that's shorter than a secret may be, a match counts only if it spans
  // more of the original text than its own length, as a raw %XX in an echo does.
  const percentRead = decode(rawView(secret), PERCENT).text;
  const minLength = Math.min(MIN_SECRET_LENGTH, secret.trim().length);
  for (const form of [percentRead, percentRead.trim()])
    forms.push([form, form.trim().length < minLength ? form.length + 1 : 0]);
  return forms.filter(([form]) => form);
}

function redact(text: string, secrets: string[]): string {
  const literals = new Map<string, number>();
  for (const [form, minSpan] of secrets.flatMap(literalForms))
    literals.set(form, Math.min(minSpan, literals.get(form) ?? minSpan));
  const fragments = new Set<string>();
  for (const body of secrets.flatMap(pemBodies))
    for (let j = 0; j + KEY_FRAGMENT <= body.length; j++)
      fragments.add(body.slice(j, j + KEY_FRAGMENT));

  const redactions = new Redactions(text.length);
  for (const view of views(text)) {
    for (const [literal, minSpan] of literals)
      // Overlapping matches too: indexOf from the next unit, not past the match.
      for (
        let i = view.text.indexOf(literal);
        i !== -1;
        i = view.text.indexOf(literal, i + 1)
      ) {
        const [from, to] = [view.start[i], view.end[i + literal.length - 1]];
        if (to - from >= minSpan) redactions.add(from, to);
      }
    if (fragments.size) addKeyFragments(view, fragments, redactions);
  }
  return redactions.applyTo(text);
}

/** Longer text isn't checked: it's withheld. GrowthBook's answers are far shorter. */
const MAX_CHECKED_LENGTH = 1_000_000;
const WITHHELD =
  "[output withheld: it could not be checked for secrets. The data source may have been created: run get_data_sources before retrying]";

/**
 * Redacts each secret from text a tool returns, in any encoding an echo could
 * carry it in, mixed encodings included (see DECODERS), and any 16-character
 * piece of a PEM key's body. Overlapping matches merge into one "[redacted]".
 * Fails closed: if the text can't be checked, none of it is returned.
 * handleResNotOk copies the API's error body verbatim, hence the need.
 */
export function scrubSecrets(
  text: string,
  secrets: Array<string | undefined>,
): string {
  const present = secrets.filter((s): s is string => Boolean(s));
  if (present.length === 0) return text;
  if (text.length > MAX_CHECKED_LENGTH) return WITHHELD;
  try {
    return redact(text, present);
  } catch {
    return WITHHELD;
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
      `GrowthBook answered HTTP ${res.status} with a body that isn't JSON. ${
        verb === "created"
          ? "Run get_data_sources before retrying: the data source may already exist."
          : "Run get_data_sources with the datasourceId before retrying: the update may already be applied, and a query sent without an id would be added twice."
      }`,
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
