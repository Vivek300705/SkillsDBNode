import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { SkillsDB } from "./index.js";

let calls, answers, server, skillsdb;
before(async () => {
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, url: new URL(req.url, "http://x"), headers: req.headers, body: body && JSON.parse(body) });
    const next = answers.shift();
    if (next === "lost") return req.socket.destroy();
    const [status, answer, headers] = typeof next === "function" ? next(calls.at(-1).body) : next;
    res.writeHead(status, headers).end(answer && JSON.stringify(answer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  skillsdb = new SkillsDB({ apiKey: "sdb_live_1", baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, timeout: 2000 });
});
after(() => server.close());
beforeEach(() => (calls = []));

const page = (data, total) => [200, { data, meta: { total, limit: 200, offset: 0 } }];
const synced = ({ people }) => [200, { data: { results: people.map(({ email, bad }, index) => ({ index, email, status: bad ? "failed" : "created", id: null, error: bad ?? null })) } }];
const rows = async (list) => {
  const all = [];
  for await (const row of list) all.push(row);
  return all;
};

test("a list goes on until the total and writes filters the way SkillsDB reads them", async () => {
  answers = [page([{ id: "1" }, { id: "2" }], 3), page([{ id: "3" }], 3)];
  const filter = { email: "a@example.com", status: ["approved", "denied"], name: { like: "%eng%" } };
  assert.deepEqual(await rows(skillsdb.list("/people", { activeOnly: true, filter })), [{ id: "1" }, { id: "2" }, { id: "3" }]);
  assert.deepEqual(Object.fromEntries(calls[1].url.searchParams), {
    limit: "200", offset: "2", activeOnly: "true",
    "filter[email][eq]": "a@example.com", "filter[status][in]": "approved,denied", "filter[name][like]": "%eng%",
  });
  assert.equal(calls[0].headers.authorization, "Bearer sdb_live_1");
  assert.equal(calls[0].headers["idempotency-key"], undefined);
});

test("a list that is longer than SkillsDB gives ends in an error, not in silence", async () => {
  answers = Array.from({ length: 51 }, () => page(Array(200).fill({}), 20_000));
  await assert.rejects(rows(skillsdb.list("/people")), /no rows after 10000/);
  assert.equal(calls.length, 51);
  assert.equal(calls[50].url.searchParams.get("offset"), "10000");
});

test("a sync sends managers first, 500 at a time, and names the people who were refused", async () => {
  answers = [synced, synced];
  const people = Array.from({ length: 501 }, (_, i) => ({ email: `p${i}@example.com`, managerEmail: "Lead@example.com" }));
  people[500].bad = "firstName is required";
  people.push({ email: "lead@example.com", managerEmail: "boss@example.com" }, { email: "boss@example.com" });
  const report = await skillsdb.syncPeople(people, { runId: "hr-2027-01-04" });
  assert.deepEqual(report, { runId: "hr-2027-01-04", created: 502, updated: 0, deactivated: 0, failed: [{ person: people[500], error: "firstName is required" }] });
  assert.deepEqual(calls.map((c) => c.body.people.length), [500, 3]);
  assert.deepEqual(calls[0].body.people.slice(0, 3).map((p) => p.email), ["boss@example.com", "lead@example.com", "p0@example.com"]);
  assert.deepEqual(calls.map((c) => c.headers["idempotency-key"]), ["hr-2027-01-04:0", "hr-2027-01-04:1"]);
});

test("people who manage each other do not hang the sync", async () => {
  answers = [synced];
  const people = [{ email: "a@x.co", managerEmail: "b@x.co" }, { email: "b@x.co", managerEmail: "a@x.co" }, { email: "c@x.co", managerEmail: "c@x.co" }];
  assert.equal((await skillsdb.syncPeople(people)).created, 3);
});

test("a sync that stops says what was done, and a lost answer is asked for again with the same key", async () => {
  answers = ["lost", synced, [403, { type: "https://help.skillsdb.com/api-docs/errors/insufficient-scope", detail: "No people:write", requestId: "r1" }]];
  const people = Array.from({ length: 501 }, (_, i) => ({ email: `p${i}@example.com` }));
  await assert.rejects(skillsdb.syncPeople(people, { runId: "run" }), (error) => {
    assert.deepEqual([error.status, error.type, error.message, error.requestId, error.report.created], [403, "insufficient-scope", "No people:write", "r1", 500]);
    return true;
  });
  assert.deepEqual(calls.map((c) => c.headers["idempotency-key"]), ["run:0", "run:0", "run:1"]);
  assert.deepEqual(calls[0].body, calls[1].body);
});

test("certifications that end soon, and one that is there already", async () => {
  answers = [page([], 0), [409, { type: "https://help.skillsdb.com/api-docs/errors/conflict", detail: "Already held" }]];
  await rows(skillsdb.expiringCertifications(60, { filter: { email: "a@x.co" } }));
  assert.equal(calls[0].url.searchParams.get("filter[expiry][in]"), "expiring,expired");
  assert.equal(calls[0].url.searchParams.get("expiringWithinDays"), "60");
  await assert.rejects(skillsdb.recordCertification("dana+x@example.com", { certificationId: "7" }), { status: 409, type: "conflict" });
  assert.equal(calls[1].url.pathname, "/api/v1/people/dana%2Bx%40example.com/certifications");
  assert.equal(calls.length, 2);
});

test("a delete without an answer body works, a short limit is waited for, a long one is reported", async () => {
  answers = [[204], [429, { title: "Too many" }, { "retry-after": "1" }], [200, { data: { status: "ok" } }], [429, { title: "Too many" }, { "retry-after": "1800" }]];
  assert.equal(await skillsdb.request("DELETE", "/labels/1"), undefined);
  assert.deepEqual(await skillsdb.ping(), { status: "ok" });
  await assert.rejects(skillsdb.ping(), { status: 429, retryAfter: 1800 });
  assert.equal(calls.length, 4);
});

test("bad input sends nothing, and a key with a line break is not shown", async () => {
  for (const apiKey of ["topsecret\n", "top secret", undefined]) assert.throws(() => new SkillsDB({ apiKey }), (error) => error instanceof TypeError && !error.message.includes("secret"));
  await assert.rejects(skillsdb.syncPeople([{ email: "a@x.co" }, { email: "A@x.co" }]), /twice/);
  await assert.rejects(skillsdb.syncPeople([{ firstName: "Ada" }]), TypeError);
  assert.throws(() => skillsdb.person(""), TypeError);
  assert.throws(() => skillsdb.person(".."), TypeError);
  await assert.rejects(skillsdb.request("GET", "@evil.example"), TypeError);
  assert.equal(calls.length, 0);
});
