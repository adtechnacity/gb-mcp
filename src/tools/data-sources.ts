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

// handleResNotOk copies the API's error body verbatim; strip the password
// in case the warehouse error echoed it.
function scrubSecret(text: string, secret: string): string {
  const escaped = JSON.stringify(secret).slice(1, -1);
  return [secret, escaped].reduce(
    (out, s) => out.split(s).join("[redacted]"),
    text,
  );
}

async function dataSourceWriteResult(
  res: Response,
  verb: "created" | "updated",
  what: string,
) {
  // 202 is a 2xx, so it must be handled before treating the body as a data source.
  if (res.status === 202) {
    const held = (await res.json()) as ConfirmationHeldResponse;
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
        "Creates a Postgres data source: the database GrowthBook queries to analyze experiments. GrowthBook tests the connection and runs each assignment query before saving, so the database must be reachable from GrowthBook and the SQL valid. Call get_data_sources first so you don't create a duplicate, and get_projects for project IDs. The password is stored encrypted and never returned, but it is part of this call's arguments, so use a dedicated read-only database user. Connection settings can't be changed through the API afterwards (GrowthBook UI only). Other warehouse types are set up in the GrowthBook UI. If the organization requires approval for data source changes, the result says it is held for approval and nothing exists until a person approves it.",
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
      try {
        const res = await fetchWithRateLimit(
          `${baseApiUrl}/api/v1/data-sources`,
          {
            method: "POST",
            headers: buildHeaders(apiKey),
            body: JSON.stringify(args),
          },
        );
        return await dataSourceWriteResult(
          res,
          "created",
          `Creating data source '${args.name}'`,
        );
      } catch (error) {
        throw new Error(
          scrubSecret(
            formatApiError(error, `creating data source '${args.name}'`, [
              "GrowthBook connects from its own servers: the host must accept connections from GrowthBook (allow-list its IPs if the database is firewalled).",
              "Check the database user's credentials and whether the server requires SSL (ssl: true).",
              "Each assignment query is run before saving: check the SQL and that the user can read its tables.",
            ]),
            args.connection.password,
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
        "Given a data source ID (from get_data_sources), updates its name, description, projects, event tracker, identifier types or queries. Fields left out keep their values, but each list you send REPLACES the stored list: call get_data_sources with the datasourceId first and resend every entry to keep (assignment queries with their id). GrowthBook runs each assignment query before saving. Connection settings (host, credentials) can't be changed through the API (GrowthBook UI only). If the organization requires approval for data source changes, the result says it is held for approval.",
      inputSchema: z
        .object({
          dataSourceId: z.string().min(1),
          name: z.string().min(1).optional(),
          description: z.string().max(10000).optional(),
          projectIds: z.array(z.string()).optional(),
          eventTracker: z.enum(EVENT_TRACKERS).optional(),
          identifierTypes: identifierTypesSchema.optional(),
          assignmentQueries: z.array(updateAssignmentQuerySchema).optional(),
          identifierJoinQueries: identifierJoinQueriesSchema.optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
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
            "Each assignment query is run before saving: check the SQL.",
          ]),
        );
      }
    },
  );
}
