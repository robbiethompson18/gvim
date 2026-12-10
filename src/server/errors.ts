// A problem to show the user as it is (HTTP 400), not a bug in the server.
export class UserError extends Error {}

// The tab is no longer in its doc: deleted, or moved to another doc.
export class TabGoneError extends UserError {}
