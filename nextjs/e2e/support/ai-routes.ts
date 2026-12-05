/**
 * Matches the AI service's own routes (`/v1/...` at the root of its origin)
 * and nothing else. A bare `**\/v1/**` glob also catches Supabase's
 * `/auth/v1/user`, which makes the signed-in test user look un-onboarded: on the
 * kitchen home (where Ask Bubbles now opens, since `/chat` redirects there) the
 * first-run staples sheet then covers the page.
 */
export const isAiServiceRoute = (url: URL): boolean => url.pathname.startsWith('/v1/');
