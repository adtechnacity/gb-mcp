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
      .min(1)
      .describe("Stored encrypted by GrowthBook and never returned"),
    defaultSchema: z.string().optional(),
    ssl: z
      .boolean()
      .optional()
      .describe("Set true for hosted Postgres (Neon, RDS, Supabase, ...)"),
    caCert: z.string().optional(),
    clientCert: z.string().optional(),
    clientKey: z.string().optional(),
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

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Redacts each secret, and the forms an error body could carry it in (JSON-escaped
 * once or twice, URL-encoded), in one pass, longest first, so a replacement is
 * never scanned again. handleResNotOk copies the API's error body verbatim.
 */
export function scrubSecrets(
  text: string,
  secrets: Array<string | undefined>,
): string {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    const once = JSON.stringify(secret).slice(1, -1);
    for (const form of [
      secret,
      once,
      JSON.stringify(once).slice(1, -1),
      encodeURIComponent(secret),
    ])
      forms.add(form);
  }
  if (forms.size === 0) return text;
  const pattern = [...forms]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  return text.replace(new RegExp(pattern, "g"), "[redacted]");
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
  const data = (await res.json()) as WriteDataSourceResponse;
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
