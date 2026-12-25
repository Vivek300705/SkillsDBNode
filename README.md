# skillsdb-node

An **unofficial sample**: a typed Node client for the [SkillsDB REST API](https://help.skillsdb.com/api-docs/rest/getting-started). Node 18 or newer, no dependencies.

```ts
import { SkillsDB } from "skillsdb-node";

const skillsdb = new SkillsDB({ apiKey: process.env.SKILLSDB_API_KEY! });

// Your HR list, every night. Give each run its own name.
const report = await skillsdb.syncPeople(
  [
    { email: "ada@example.com", firstName: "Ada", lastName: "Lovelace", managerEmail: "dana@example.com" },
    { email: "dana@example.com", firstName: "Dana", lastName: "Reviewer", accessLevel: "manager" },
  ],
  { runId: "hr-2027-01-04" },
);
for (const { person, error } of report.failed) console.error(person.email, error);

// Whose certifications end in the next 60 days, or ended already?
for await (const row of skillsdb.expiringCertifications(60)) {
  console.log(row.person.name, row.certification.name, row.expiresAt);
}
```

- **A sync answers 200 even when people were refused.** `report.failed` names them and says why.
- **Managers go first**, because a manager has to exist before the people who report to them. Long lists are sent 500 at a time.
- **Nothing is done twice.** Every write carries an `Idempotency-Key`. After a crash, run the sync again with the same `runId` and people within 24 hours.
- **A list is never cut short in silence.** SkillsDB gives no rows after 10,000, so a longer list ends in an error that asks for a filter.

`list(path)` and `request(method, path)` reach the rest of the API with the same retries:

```ts
import { SkillsDB } from "skillsdb-node";

const skillsdb = new SkillsDB({ apiKey: process.env.SKILLSDB_API_KEY!, baseUrl: "https://demo.api.skillsdb.com/api/v1" });

for await (const career of skillsdb.list<{ id: string; name: string }>("/careers", { filter: { name: { like: "%engineer%" } } })) {
  console.log(career.id, career.name);
}
```

## Not tested

- It has not run with a real key.
- Whether a new manager counts when they are in the same call of 500 as their team. If not, the team is in `report.failed`, and a second run with a new `runId` adds them.

`npm test` runs against a local stand-in server. MIT licence. Not affiliated with SkillsDB.
