export interface Reference {
  id: string;
  name: string;
}

export interface PersonSummary {
  id: string;
  /** Your own id. SkillsDB does not make sure that it is unique. */
  externalId: string | null;
  firstName: string;
  lastName: string;
  email: string | null;
  accessLevel: { slug: string; name: string; isAssignable: boolean } | null;
  manager: Reference | null;
  isActive: boolean;
}

export interface Person extends PersonSummary {
  jobTitle: Reference | null;
  /** Phone numbers, address, places in the company and dates. */
  [field: string]: unknown;
}

export interface SyncPerson {
  /** The person with this address is updated, or created when there is none. */
  email: string;
  /** Needed for a new person. */
  firstName?: string;
  /** Needed for a new person. */
  lastName?: string;
  externalId?: string;
  managerEmail?: string;
  /** false deactivates. The person and their history stay. */
  isActive?: boolean;
  accessLevel?: "basic" | "manager" | "admin" | "fullaccess";
}

export interface SyncReport {
  runId: string;
  created: number;
  updated: number;
  deactivated: number;
  failed: { person: SyncPerson; error: string | null }[];
}

export interface PersonCertification {
  person: Reference;
  certification: { id: string; name: string; type: string | null };
  status: "assigned" | "awaiting_approval" | "approved" | "denied" | null;
  certified: boolean | null;
  identifier: string | null;
  issuedAt: string | null;
  expiresAt: string | null;
  expiry: { state: "none" | "valid" | "expiring" | "expired"; daysUntil: number | null };
  issuingAuthority: string | null;
  scoreDescription: string | null;
  heldDirectly: boolean;
  careers: string[];
  attachmentCount: number;
}

export interface NewCertification {
  certificationId: string;
  issuedAt?: string;
  expiresAt?: string;
  identifier?: string;
  scoreDescription?: string;
  certified?: boolean;
  issuingAuthority?: string;
  link?: { url: string; label?: string };
  files?: { fileName: string; label?: string; fileSize: number; contentType: string }[];
}

type Value = string | number | boolean;
type Operator = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "nin" | "like" | "nlike" | "isnull";

export interface ListOptions {
  /** { status: "approved" }, { status: ["approved", "denied"] } or { name: { like: "%engineer%" } } */
  filter?: { [field: string]: Value | Value[] | { [operator in Operator]?: Value | Value[] } };
  /** Such as "lastName,-email". */
  sort?: string;
  activeOnly?: boolean;
  /** ISO 8601, in the activity lists. */
  from?: string;
  to?: string;
  [query: string]: unknown;
}

export interface WriteOptions {
  /** The same key and body within 24 hours give the first answer again, and nothing is done twice. */
  idempotencyKey?: string;
}

export interface Options {
  /** From Settings, API Credentials. */
  apiKey: string;
  /** For staging: https://demo.api.skillsdb.com/api/v1 */
  baseUrl?: string;
  /** Milliseconds for one try. Default 60000. */
  timeout?: number;
  /** Default 4. */
  maxRetries?: number;
}

export class SkillsDB {
  constructor(options: Options);
  /** Works with every key, whatever its scopes. */
  ping(): Promise<{ status: string; version: string; time: string }>;
  /** Every row of a list, page after page. */
  list(path: "/people", options?: ListOptions): AsyncGenerator<PersonSummary, void, undefined>;
  list(path: "/people-certifications", options?: ListOptions): AsyncGenerator<PersonCertification, void, undefined>;
  list<Row = { [field: string]: unknown }>(path: string, options?: ListOptions): AsyncGenerator<Row, void, undefined>;
  person(idOrEmail: string): Promise<Person>;
  /**
   * Creates and updates people by their email address, 500 in a call and managers first.
   * SkillsDB answers 200 even when it refused some of them: those are in `failed`.
   * After an error, call it again with the same runId and people: what was done is not done twice.
   */
  syncPeople(people: SyncPerson[], options?: { runId?: string }): Promise<SyncReport>;
  /** Certifications that have expired, or will within so many days (1 to 3650, default 30). */
  expiringCertifications(days?: number, options?: ListOptions): AsyncGenerator<PersonCertification, void, undefined>;
  /** Gives somebody a certification: only the id assigns it, with dates and a result it is recorded. */
  recordCertification(
    person: string,
    certification: NewCertification,
    options?: WriteOptions,
  ): Promise<{ certification: PersonCertification; uploads: { attachmentId: string | null; fileName: string; label: string | null; uploadUrl: string }[] }>;
  /** Any other address of the API, with the same retries. Gives the `data` of the answer. */
  request<Data = unknown>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, options?: WriteOptions & { query?: { [name: string]: unknown }; json?: object }): Promise<Data>;
}

export class SkillsDBError extends Error {
  /** Undefined when there was no answer. */
  status?: number;
  /** Such as "insufficient-scope": give the key that scope. */
  type?: string;
  /** One entry for each refused field. */
  errors?: { [field: string]: unknown }[];
  /** For SkillsDB support. */
  requestId?: string;
  /** Send it again with the same body to finish a write safely. */
  idempotencyKey?: string;
  /** Seconds. */
  retryAfter?: number;
  /** After a sync that stopped: what the earlier calls did. */
  report?: SyncReport;
}
