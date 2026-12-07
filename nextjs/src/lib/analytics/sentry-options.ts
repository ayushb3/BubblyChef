import type * as Sentry from '@sentry/nextjs'

// @sentry/core is only a transitive dependency, so take the type from init().
type DataCollection = NonNullable<Parameters<typeof Sentry.init>[0]['dataCollection']>

/**
 * What Sentry may collect, shared by the browser, Node and Edge setups.
 *
 * Sentry v11's defaults collect request and response bodies, headers, cookies,
 * query strings and AI inputs/outputs. Those carry pantry items, chat text and
 * recipe titles, so everything that is content is off: an error report keeps
 * its stack trace, the route and the user id we set ourselves (no email or
 * name), and nothing a user typed.
 */
export const sentryDataCollection: DataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
}

/** Share of transactions sampled for performance traces. */
export const SENTRY_TRACES_SAMPLE_RATE = 0.1
