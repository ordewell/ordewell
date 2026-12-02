/**
 * The variables that choose where Ordewell's own `web_search` sends a query
 * (ADR-0027, Search backends): the backend, and a keyed backend's key and
 * endpoint. They are the user's alone: read from the environment Ordewell
 * started with or its saved `.env`, written by `/key-set brave` and `/key-set
 * searxng`, refused from a workspace's `.envrc` and `.ordewell/env`, and never
 * handed to a runner, so no planner or task chooses where search results come
 * from or reads the key. Kept free of imports, since the environment rules
 * that refuse them load early.
 */
export const WEB_SEARCH_ENV = 'ORDEWELL_WEB_SEARCH';
export const WEB_SEARCH_KEY_ENV = 'ORDEWELL_WEB_SEARCH_KEY';
export const WEB_SEARCH_URL_ENV = 'ORDEWELL_WEB_SEARCH_URL';

/** Every search-backend variable: refused from workspace files, settable by the user. */
export const WEB_SEARCH_SETTINGS_ENV: readonly string[] = [WEB_SEARCH_ENV, WEB_SEARCH_KEY_ENV, WEB_SEARCH_URL_ENV];

/** The ones that carry a credential, or an endpoint that may: no runner inherits them. */
export const WEB_SEARCH_CREDENTIAL_ENV: readonly string[] = [WEB_SEARCH_KEY_ENV, WEB_SEARCH_URL_ENV];
