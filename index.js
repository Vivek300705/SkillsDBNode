import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const BATCH = 500; // people in one sync call
const MAX_OFFSET = 10_000;
const MAX_WAIT_MS = 60_000;

export class SkillsDBError extends Error {
  constructor(message, { status, type, errors, requestId, idempotencyKey, retryAfter, cause } = {}) {
    super(message, { cause });
    this.name = "SkillsDBError";
    this.status = status; // undefined when there was no answer
    this.type = type; // such as "insufficient-scope"
    this.errors = errors; // one entry for each refused field
    this.requestId = requestId; // for SkillsDB support
    this.idempotencyKey = idempotencyKey; // send it again with the same body to finish a write safely
    this.retryAfter = retryAfter; // seconds
  }
}

/** Refused here, because fetch would print the whole value in its error. */
const usable = (name, value, max = Infinity) => {
  if (typeof value !== "string" || value.length > max || !/^[\x21-\x7e]+$/.test(value)) throw new TypeError(`The ${name} is missing or too long, or has a space, line break or other character that cannot be sent`);
  return value;
};

const segment = (value) => {
  const text = String(value ?? "");
  if (!text || text === "." || text === "..") throw new TypeError("An id or email address is missing");
  return encodeURIComponent(text);
};

/** A manager has to exist before the people who report to them. */
const managersFirst = (people) => {
  const byEmail = new Map(people.map((person) => [person.email.toLowerCase(), person]));
  const ordered = new Set();
  for (const person of people) {
    const chain = new Set();
    for (let next = person; next && !ordered.has(next) && !chain.has(next); next = byEmail.get(next.managerEmail?.toLowerCase())) chain.add(next);
    for (const next of [...chain].reverse()) ordered.add(next);
  }
  return [...ordered];
};

export class SkillsDB {
  #headers;
  #options;

  constructor({ apiKey, ...options } = {}) {
    this.#headers = { authorization: `Bearer ${usable("apiKey", apiKey)}`, accept: "application/json" };
    this.#options = { baseUrl: "https://api.skillsdb.com/api/v1", timeout: 60_000, maxRetries: 4, ...options };
  }

  /** Works with every key, whatever its scopes. */
  ping() {
    return this.request("GET", "/ping");
  }

  /** Every row of a list, page after page, such as list("/people", { activeOnly: true }). */
  async *list(path, { filter = {}, ...query } = {}) {
    for (const [field, rule] of Object.entries(filter)) {
      const operators = rule !== null && typeof rule === "object" && !Array.isArray(rule) ? rule : { [Array.isArray(rule) ? "in" : "eq"]: rule };
      for (const [operator, value] of Object.entries(operators)) query[`filter[${field}][${operator}]`] = value;
    }
    for (let offset = 0; ; ) {
      const { data, meta } = await this.#send("GET", path, { query: { limit: 200, ...query, offset } });
      if (!Array.isArray(data) || !meta) throw new SkillsDBError(`${path} is not a list`);
      yield* data;
      offset += data.length;
      if (!data.length || offset >= meta.total) return;
      // Better an error than a list that looks complete.
      if (offset > MAX_OFFSET) throw new SkillsDBError(`SkillsDB gives no rows after ${MAX_OFFSET}, and this list has ${meta.total}. Use a filter to make it shorter`);
    }
  }

  person(idOrEmail) {
    return this.request("GET", `/people/${segment(idOrEmail)}`);
  }

  /**
   * Creates and updates people by their email address, 500 in a call and managers first.
   * SkillsDB answers 200 even when it refused some of them: those are in `failed`.
   * After an error, call it again with the same runId and people: what was done is not done twice.
   */
  async syncPeople(people, { runId = randomUUID() } = {}) {
    usable("runId", runId, 190);
    const seen = new Set();
    for (const { email } of people) {
      const key = typeof email === "string" ? email.trim().toLowerCase() : "";
      if (!key || seen.has(key)) throw new TypeError(key ? `${email} is in the list twice` : "A person has no email address");
      seen.add(key);
    }
    const ordered = managersFirst(people);
    const report = { runId, created: 0, updated: 0, deactivated: 0, failed: [] };
    for (let start = 0; start < ordered.length; start += BATCH) {
      const batch = ordered.slice(start, start + BATCH);
      try {
        const { results } = await this.request("POST", "/bulk/people", { json: { people: batch }, idempotencyKey: `${runId}:${start / BATCH}` });
        for (const { index, status, error } of results) {
          if (status === "failed") report.failed.push({ person: batch[index], error });
          else report[status]++;
        }
      } catch (error) {
        error.report = report; // what the earlier calls did
        throw error;
      }
    }
    return report;
  }

  /** Certifications that have expired, or will within so many days. */
  expiringCertifications(days = 30, { filter, ...query } = {}) {
    return this.list("/people-certifications", { ...query, expiringWithinDays: days, filter: { ...filter, expiry: ["expiring", "expired"] } });
  }

  /** Gives somebody a certification: only the id assigns it, with dates and a result it is recorded. */
  recordCertification(person, certification, options) {
    return this.request("POST", `/people/${segment(person)}/certifications`, { ...options, json: certification });
  }

  /** Any other address of the API, with the same retries. */
  async request(method, path, options) {
    return (await this.#send(method, path, options))?.data;
  }

  async #send(method, path, { query = {}, json, idempotencyKey } = {}) {
    if (!path.startsWith("/")) throw new TypeError("The path starts with /");
    const url = new URL(this.#options.baseUrl + path);
    for (const [name, value] of Object.entries(query)) if (value != null) url.searchParams.set(name, value);
    const headers = { ...this.#headers };
    if (method !== "GET") headers["idempotency-key"] = idempotencyKey = usable("idempotencyKey", idempotencyKey ?? randomUUID(), 200);
    if (json !== undefined) headers["content-type"] = "application/json";
    const init = { method, headers, body: json === undefined ? undefined : JSON.stringify(json), redirect: "error" };
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(url, init);
      } catch (error) {
        error.idempotencyKey = idempotencyKey;
        // The key makes a repeated write safe. A 409 is not repeated: most of them mean that the record is there already.
        const again = !error.status || error.status === 429 || error.status >= 500;
        const wait = Math.max(Math.min(30_000, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2), (error.retryAfter ?? 0) * 1000);
        if (!again || attempt >= this.#options.maxRetries || wait > MAX_WAIT_MS) throw error;
        await sleep(wait);
      }
    }
  }

  async #once(url, init) {
    let response, text;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(this.#options.timeout) });
      text = await response.text(); // read here, so an answer that breaks off counts as lost
    } catch (cause) {
      throw new SkillsDBError(`No answer from SkillsDB: ${cause.message}`, { cause });
    }
    const { status, headers } = response;
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch (cause) {
      if (response.ok) throw new SkillsDBError("SkillsDB answered with something that is not JSON", { status, cause });
    }
    if (response.ok) return body;
    throw new SkillsDBError(body?.detail ?? body?.title ?? `SkillsDB answered ${status}`, {
      status,
      type: body?.type?.split("/").pop(),
      errors: body?.errors,
      requestId: body?.requestId ?? headers.get("x-request-id") ?? undefined,
      retryAfter: Number(headers.get("retry-after")) || undefined,
    });
  }
}
