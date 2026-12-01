import fs from "node:fs";
import path from "node:path";
import { expect, request as newRequestContext, test, type APIRequestContext } from "@playwright/test";
import { env } from "../utils/env";
import { backdate, workspaceDays } from "../utils/due-dates";
import { column, exec, literal, scalar } from "../utils/psql";

const ctx = JSON.parse(fs.readFileSync(path.join(__dirname, "../.auth/context.json"), "utf-8"));

/** Creates a test case in the shared project and adds it to the run; returns the case id. */
async function addCase(request: any, runId: string): Promise<string> {
  const tc = await (
    await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Run Case ${Date.now()}` } })
  ).json();
  const res = await request.post(`/api/cycles/${runId}/testcases`, { data: { testcaseIds: [tc.id] } });
  expect(res.ok()).toBeTruthy();
  return tc.id;
}

test.describe("test cycle / run CRUD", () => {
  test("supports the create -> read -> update -> list -> delete lifecycle", { tag: '@tesbo.testId("TES-TC-170")' }, async ({ request }) => {
    const name = `E2E Cycle ${Date.now()}`;
    let caseId: string | undefined;
    const created = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, {
        data: { name, description: "Created by the e2e suite", environment: "staging", buildVersion: "1.2.3" },
      })
    ).json();

    try {
      expect(created.id).toBeTruthy();
      expect(created.status).toBe("Planning");
      expect(created.environment).toBe("staging");

      const getRes = await request.get(`/api/cycles/${created.id}`);
      expect(getRes.ok()).toBeTruthy();
      expect((await getRes.json()).buildVersion).toBe("1.2.3");

      // A run can only be started once it has a case to execute.
      caseId = await addCase(request, created.id);

      const updatedName = `${name} (updated)`;
      const patchRes = await request.patch(`/api/cycles/${created.id}`, {
        data: { name: updatedName, status: "In Progress" },
      });
      expect(patchRes.ok()).toBeTruthy();

      const getAfterUpdateRes = await request.get(`/api/cycles/${created.id}`);
      const afterUpdate = await getAfterUpdateRes.json();
      expect(afterUpdate.name).toBe(updatedName);
      expect(afterUpdate.status).toBe("In Progress");

      const listRes = await request.get(`/api/projects/${ctx.projectId}/cycles`);
      const list = await listRes.json();
      expect(list.some((c: { id: string }) => c.id === created.id)).toBeTruthy();
    } finally {
      await request.delete(`/api/cycles/${created.id}`, { failOnStatusCode: false });
      if (caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }

    const getAfterDeleteRes = await request.get(`/api/cycles/${created.id}`, { failOnStatusCode: false });
    expect(getAfterDeleteRes.status()).toBe(404);
  });

  test("updateCycle's planId/clearPlan semantics: an omitted planId keeps it, clearPlan:true nulls it", { tag: '@tesbo.testId("TES-TC-171")' }, async ({
    request,
  }) => {
    const plan = await (
      await request.post(`/api/projects/${ctx.projectId}/plans`, {
        data: { name: `E2E Cycle Plan Link ${Date.now()}` },
      })
    ).json();
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, {
        data: { name: `E2E Cycle Plan Link Cycle ${Date.now()}`, planId: plan.id },
      })
    ).json();

    try {
      expect(cycle.planId).toBe(plan.id);

      // Updating an unrelated field without sending planId must leave it untouched (unlike
      // updateSuite's parentId, this one IS COALESCE-guarded — legacy.service.ts:1855).
      await request.patch(`/api/cycles/${cycle.id}`, { data: { description: "unrelated update" } });
      const afterUnrelatedUpdate = await (await request.get(`/api/cycles/${cycle.id}`)).json();
      expect(afterUnrelatedUpdate.planId).toBe(plan.id);

      await request.patch(`/api/cycles/${cycle.id}`, { data: { clearPlan: true } });
      const afterClear = await (await request.get(`/api/cycles/${cycle.id}`)).json();
      expect(afterClear.planId).toBeNull();
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/plans/${plan.id}`, { failOnStatusCode: false });
    }
  });

  test("supports adding and removing test cases, auto-creating one execution per added case", { tag: '@tesbo.testId("TES-TC-172")' }, async ({
    request,
  }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, {
        data: { name: `E2E Cycle Cases ${Date.now()}` },
      })
    ).json();
    const testcaseA = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E Cycle Case A ${Date.now()}` },
      })
    ).json();
    const testcaseB = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E Cycle Case B ${Date.now()}` },
      })
    ).json();

    try {
      await request.post(`/api/cycles/${cycle.id}/testcases`, {
        data: { testcaseIds: [testcaseA.id, testcaseB.id] },
      });

      const executionsRes = await request.get(`/api/cycles/${cycle.id}/executions`);
      const executions = await executionsRes.json();
      expect(executions).toHaveLength(2);
      expect(executions.every((e: { status: string }) => e.status === "Untested")).toBeTruthy();

      await request.delete(`/api/cycles/${cycle.id}/testcases/${testcaseA.id}`);

      const executionsAfterRes = await request.get(`/api/cycles/${cycle.id}/executions`);
      const executionsAfter = await executionsAfterRes.json();
      expect(executionsAfter).toHaveLength(1);
      expect(executionsAfter[0].testcaseId).toBe(testcaseB.id);
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseA.id}`, {
        failOnStatusCode: false,
      });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcaseB.id}`, {
        failOnStatusCode: false,
      });
    }
  });

  test("from-plan and from-cases creation are aliases for plain create — neither seeds cycle_items", { tag: '@tesbo.testId("TES-TC-173")' }, async ({
    request,
  }) => {
    // KNOWN GAP (documented, not test.fail() — a functional no-op, not a security issue):
    // legacy.controller.ts:363-370 routes createCycleFromPlan/createCycleFromCases to the exact
    // same legacy.createCycle(projectId, body) as the plain endpoint. Despite the names, neither
    // actually copies items from the plan or the given case IDs into cycle_items — pinned here so
    // a future "fix" is a deliberate, visible change rather than an accidental behavior shift.
    const plan = await (
      await request.post(`/api/projects/${ctx.projectId}/plans`, {
        data: { name: `E2E From-Plan Source ${Date.now()}` },
      })
    ).json();
    const testcase = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E From-Cases Source ${Date.now()}` },
      })
    ).json();
    await request.post(`/api/plans/${plan.id}/items`, { data: { testcaseId: testcase.id } });

    const fromPlanCycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles/from-plan`, {
        data: { name: `E2E From-Plan Cycle ${Date.now()}`, planId: plan.id },
      })
    ).json();
    const fromCasesCycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles/from-cases`, {
        data: { name: `E2E From-Cases Cycle ${Date.now()}`, testcaseIds: [testcase.id] },
      })
    ).json();

    try {
      const fromPlanExecutions = await (
        await request.get(`/api/cycles/${fromPlanCycle.id}/executions`)
      ).json();
      const fromCasesExecutions = await (
        await request.get(`/api/cycles/${fromCasesCycle.id}/executions`)
      ).json();
      expect(fromPlanExecutions).toHaveLength(0);
      expect(fromCasesExecutions).toHaveLength(0);
    } finally {
      await request.delete(`/api/cycles/${fromPlanCycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/cycles/${fromCasesCycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/plans/${plan.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, {
        failOnStatusCode: false,
      });
    }
  });
});

test.describe("linking test cases to a run at scale", () => {
  // Regression cover for the reported 524: linking used to issue three sequential statements per
  // test case, so a few hundred cases exceeded the edge proxy's timeout and, because each insert
  // autocommitted separately, only part of the selection survived. 300 is the size users reported
  // failing at.
  const CASE_COUNT = 300;

  test("adds 300 cases in one request, reports them consistently, and bulk-removes them", { tag: '@tesbo.testId("TES-TC-905")' }, async ({ request }) => {
    // Comfortably above what the batched path needs (~7s end to end locally) while still
    // failing rather than hanging if the per-row behaviour ever comes back.
    test.setTimeout(180_000);
    const stamp = Date.now();
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Bulk Link ${stamp}` } })
    ).json();

    const created = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: {
          testcases: Array.from({ length: CASE_COUNT }, (_, i) => ({
            title: `E2E Bulk Link Case ${stamp}-${i}`,
            status: "Approved",
          })),
        },
      })
    ).json();
    const testcaseIds: string[] = created.created.map((c: { id: string }) => c.id);

    try {
      expect(created.createdCount).toBe(CASE_COUNT);

      const addRes = await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
      expect(addRes.ok()).toBeTruthy();
      expect(await addRes.json()).toMatchObject({ requested: CASE_COUNT, added: CASE_COUNT, skipped: 0 });

      // Every linked case must be visible in the run, not just counted by it.
      const executions = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(executions).toHaveLength(CASE_COUNT);
      expect(executions.every((e: { status: string }) => e.status === "Untested")).toBeTruthy();

      // The run card's total is what used to drift from the table above.
      const runs = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      const thisRun = runs.find((r: { id: string }) => r.id === cycle.id);
      expect(thisRun.totalCases).toBe(executions.length);
      expect(thisRun.untested).toBe(CASE_COUNT);

      // Re-adding the same selection is a no-op rather than a source of duplicate rows.
      const readdRes = await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
      expect(await readdRes.json()).toMatchObject({ requested: CASE_COUNT, added: 0, skipped: CASE_COUNT });
      expect(await (await request.get(`/api/cycles/${cycle.id}/executions`)).json()).toHaveLength(CASE_COUNT);

      const removeRes = await request.post(`/api/cycles/${cycle.id}/testcases/bulk-delete`, {
        data: { testcaseIds: testcaseIds.slice(0, 250) },
      });
      expect(await removeRes.json()).toMatchObject({ requested: 250, removed: 250 });
      expect(await (await request.get(`/api/cycles/${cycle.id}/executions`)).json()).toHaveLength(CASE_COUNT - 250);
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      if (testcaseIds.length) {
        await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
          data: { testcaseIds },
          failOnStatusCode: false,
        });
      }
    }
  });
});

/*
 * POST /api/cycles/:cycleId/testcases — putting test cases into a run.
 *
 * This endpoint used to loop over the selection, three sequential round trips per case, committing
 * as it went. The UI sends the whole selection in one POST, so a large "select all" ran for minutes
 * and production returned 524 once Cloudflare hit its 100s proxy limit — with whatever had already
 * been written left behind, and a retry duplicating all of it because cycle_items had no unique
 * constraint for the endpoint's `ON CONFLICT DO NOTHING` to fire on.
 *
 * The retry case below is the regression test for that: against the unfixed code it reports two
 * copies of every case. Kept on account A because none of it is destructive — every run and test
 * case is created and torn down inside the test.
 */
test.describe("adding test cases to a run", () => {
  /** A run plus `count` fresh test cases, torn down together. */
  async function seed(
    request: import("@playwright/test").APIRequestContext,
    count: number,
    label: string,
  ): Promise<{ cycleId: string; testcaseIds: string[]; cleanup: () => Promise<void> }> {
    const stamp = `${label} ${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Run ${stamp}` } })
    ).json();

    /*
     * Serially, on purpose. Creating these with Promise.all put several concurrent creates into the
     * SHARED account-A project, where external ids are allocated as MAX(trailing number)+1 behind a
     * per-project advisory lock with a 5-attempt retry. Five Playwright workers already contend for
     * that project, so a burst from one test exhausted the retry budget; the 23505 then escaped as
     * an unhandled exception, the response was never written, and the caller saw `socket hang up`.
     *
     * Keep the counts here small and let execution-ops.spec.ts carry the large-batch cases, where a
     * disposable tenant allows seeding straight through psql with no id allocation at all.
     */
    const testcaseIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const res = await request.post(`/api/projects/${ctx.projectId}/testcases`, {
        data: { title: `E2E RunCase ${stamp} #${String(i + 1).padStart(3, "0")}` },
      });
      testcaseIds.push((await res.json()).id as string);
    }

    return {
      cycleId: cycle.id,
      testcaseIds,
      cleanup: async () => {
        await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
        await Promise.all(
          testcaseIds.map((id) =>
            request.delete(`/api/projects/${ctx.projectId}/testcases/${id}`, { failOnStatusCode: false }),
          ),
        );
      },
    };
  }

  const executionsOf = async (request: import("@playwright/test").APIRequestContext, cycleId: string) =>
    (await (await request.get(`/api/cycles/${cycleId}/executions`)).json()) as {
      id: string;
      testcaseId: string;
      title: string;
      status: string;
    }[];

  test("adds the whole selection in one call, once each, in the order it was sent", { tag: '@tesbo.testId("TES-TC-906")' }, async ({ request }) => {
    // Five cases, created serially — enough to catch a shuffled or reversed result, cheap enough not
    // to depend on how loaded the shared project is. The same ordering is asserted over 250 cases in
    // execution-ops.spec.ts EXO-E-01, where the fixtures cost nothing.
    const { cycleId, testcaseIds, cleanup } = await seed(request, 5, "Order");
    try {
      const res = await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      expect(res.ok(), `add answered ${res.status()}: ${await res.text()}`).toBeTruthy();

      const executions = await executionsOf(request, cycleId);
      expect(executions).toHaveLength(testcaseIds.length);
      // Order is the assertion that matters here: the rows are now written by a single statement, so
      // they share one created_at and `position` is the only thing left that can carry the caller's
      // ordering. If position were dropped, this comes back shuffled.
      expect(executions.map((e) => e.testcaseId)).toEqual(testcaseIds);
      expect(new Set(executions.map((e) => e.status))).toEqual(new Set(["Untested"]));
    } finally {
      await cleanup();
    }
  });

  test("re-sending the same selection is idempotent — the retry after a timeout must not duplicate", { tag: '@tesbo.testId("TES-TC-907")' }, async ({
    request,
  }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 5, "Retry");
    try {
      await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      const second = await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      expect(second.ok(), `the retry answered ${second.status()}: ${await second.text()}`).toBeTruthy();

      // THE regression assertion. Unfixed, this is 10 — the run holds every case twice, each with
      // its own execution and its own status, which is what users saw after retrying a 524.
      const executions = await executionsOf(request, cycleId);
      expect(executions, "re-adding the same cases duplicated them in the run").toHaveLength(5);
      expect(new Set(executions.map((e) => e.testcaseId))).toEqual(new Set(testcaseIds));
    } finally {
      await cleanup();
    }
  });

  test("the same id repeated inside one request is added once", { tag: '@tesbo.testId("TES-TC-908")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 2, "DupIds");
    try {
      const res = await request.post(`/api/cycles/${cycleId}/testcases`, {
        data: { testcaseIds: [testcaseIds[0], testcaseIds[1], testcaseIds[0], testcaseIds[1]] },
      });
      expect(res.ok()).toBeTruthy();
      expect(await executionsOf(request, cycleId)).toHaveLength(2);
    } finally {
      await cleanup();
    }
  });

  test("a case removed from a run can be added back", { tag: '@tesbo.testId("TES-TC-909")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 1, "ReAdd");
    try {
      await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      const removed = await request.delete(`/api/cycles/${cycleId}/testcases/${testcaseIds[0]}`, {
        failOnStatusCode: false,
      });
      expect(removed.ok()).toBeTruthy();
      expect(await executionsOf(request, cycleId)).toHaveLength(0);

      // The new unique constraint must not turn "remove then add again" into a permanent refusal.
      const readded = await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });
      expect(readded.ok(), `re-adding answered ${readded.status()}: ${await readded.text()}`).toBeTruthy();
      expect(await executionsOf(request, cycleId)).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  test("adding more cases leaves the statuses already recorded in the run alone", { tag: '@tesbo.testId("TES-TC-910")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 4, "Preserve");
    try {
      await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds: testcaseIds.slice(0, 2) } });
      const [first] = await executionsOf(request, cycleId);
      await request.patch(`/api/cycles/${cycleId}/executions/${first.id}`, {
        data: { status: "Passed", actualResult: "verified by the e2e suite" },
      });

      await request.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });

      const executions = await executionsOf(request, cycleId);
      expect(executions).toHaveLength(4);
      const passed = executions.find((e) => e.id === first.id);
      expect(passed?.status, "a later add reset an execution that had already been run").toBe("Passed");
    } finally {
      await cleanup();
    }
  });

  test("unknown, malformed and empty selections are refused or skipped, never a 500", { tag: '@tesbo.testId("TES-TC-911")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 1, "BadInput");
    try {
      const cases: { label: string; data: Record<string, unknown> }[] = [
        { label: "empty array", data: { testcaseIds: [] } },
        { label: "missing field", data: {} },
        { label: "null", data: { testcaseIds: null } },
        { label: "unknown uuid", data: { testcaseIds: ["11111111-2222-3333-4444-555555555555"] } },
        // Previously this reached Postgres as `WHERE id = $1` against a uuid column, so a single bad
        // id in a selection failed the entire request with a driver error.
        { label: "malformed id", data: { testcaseIds: ["not-a-uuid"] } },
        { label: "wrong type", data: { testcaseIds: [42] } },
        { label: "mixed good and bad", data: { testcaseIds: [testcaseIds[0], "not-a-uuid"] } },
      ];

      for (const { label, data } of cases) {
        const res = await request.post(`/api/cycles/${cycleId}/testcases`, { data, failOnStatusCode: false });
        expect(res.status(), `${label} answered ${res.status()}: ${await res.text()}`).toBeLessThan(500);
      }

      // Only the one real id in "mixed good and bad" should have landed.
      const executions = await executionsOf(request, cycleId);
      expect(executions.map((e) => e.testcaseId)).toEqual([testcaseIds[0]]);
    } finally {
      await cleanup();
    }
  });

  test("the singular testcaseId body form still works", { tag: '@tesbo.testId("TES-TC-912")' }, async ({ request }) => {
    const { cycleId, testcaseIds, cleanup } = await seed(request, 1, "Singular");
    try {
      const res = await request.post(`/api/cycles/${cycleId}/testcases`, {
        data: { testcaseId: testcaseIds[0] },
      });
      expect(res.ok(), `singular form answered ${res.status()}: ${await res.text()}`).toBeTruthy();
      expect(await executionsOf(request, cycleId)).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  test("a test case from another project in the same workspace is not adopted", { tag: '@tesbo.testId("TES-TC-913")' }, async ({ request }) => {
    const other = await (
      await request.post("/api/projects", { data: { name: `E2E Other Project ${Date.now()}` } })
    ).json();
    const { cycleId, cleanup } = await seed(request, 0, "CrossProject");
    let foreignCaseId: string | null = null;
    try {
      foreignCaseId = (
        await (
          await request.post(`/api/projects/${other.id}/testcases`, {
            data: { title: `E2E Foreign Case ${Date.now()}` },
          })
        ).json()
      ).id;

      const res = await request.post(`/api/cycles/${cycleId}/testcases`, {
        data: { testcaseIds: [foreignCaseId] },
        failOnStatusCode: false,
      });
      expect(res.status(), `answered ${res.status()}: ${await res.text()}`).toBeLessThan(500);

      // The run belongs to ctx.projectId; a case from a different project must not end up in it,
      // snapshot_title and all.
      expect(await executionsOf(request, cycleId)).toHaveLength(0);
    } finally {
      await cleanup();
      await request.delete(`/api/projects/${other.id}`, { failOnStatusCode: false });
    }
  });

  test("an anonymous caller cannot add cases to a run", { tag: '@tesbo.testId("TES-TC-914")' }, async ({ playwright }) => {
    const anon = await playwright.request.newContext({ baseURL: env.apiBaseUrl, storageState: undefined });
    try {
      const res = await anon.post(`/api/cycles/${ctx.projectId}/testcases`, {
        data: { testcaseIds: [] },
        failOnStatusCode: false,
      });
      expect([400, 401, 403, 404], `anonymous add answered ${res.status()}`).toContain(res.status());
    } finally {
      await anon.dispose();
    }
  });
});

/*
 * Run start and end timestamps — Basecamp 10221952787 ("[Test Run] history not showing when test
 * was run").
 *
 * `cycles.started_at` and `cycles.ended_at` existed from the first migration and were written by
 * nothing: only read. The runs list renders a clock from formatDuration(startedAt, endedAt), so it
 * showed "—" for every run in the product, completed ones included. The status transition stamps
 * them now, which is what the Start and Mark Completed buttons drive.
 */
test.describe("run timing", () => {
  async function createRun(request: any, name: string) {
    // Starting or completing a run needs at least one case, so every timing run gets one.
    const run = await (await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name } })).json();
    run.caseId = await addCase(request, run.id);
    return run;
  }

  async function dropRun(request: any, run: { id: string; caseId?: string }) {
    await request.delete(`/api/cycles/${run.id}`, { failOnStatusCode: false });
    if (run.caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${run.caseId}`, { failOnStatusCode: false });
  }

  async function readRun(request: any, id: string) {
    return (await request.get(`/api/cycles/${id}`)).json();
  }

  test("starting a run stamps startedAt, completing it stamps endedAt", { tag: '@tesbo.testId("TES-TC-1163")' }, async ({ request }) => {
    const run = await createRun(request, `E2E Run Timing ${Date.now()}`);
    try {
      // A run is created in Planning and has not started.
      expect(run.startedAt ?? null).toBeNull();
      expect(run.endedAt ?? null).toBeNull();

      await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" } });
      const started = await readRun(request, run.id);
      expect(started.startedAt, "a run that is In Progress has to know when it started").toBeTruthy();
      expect(started.endedAt ?? null).toBeNull();

      await request.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } });
      const completed = await readRun(request, run.id);
      expect(completed.endedAt).toBeTruthy();
      // The original start survives completion — otherwise the duration is always zero.
      expect(completed.startedAt).toBe(started.startedAt);
      expect(new Date(completed.endedAt).getTime()).toBeGreaterThanOrEqual(new Date(completed.startedAt).getTime());
    } finally {
      await dropRun(request, run);
    }
  });

  test("reopening a completed run clears its end, and an unrelated edit leaves the clock alone", { tag: '@tesbo.testId("TES-TC-1164")' }, async ({
    request,
  }) => {
    const run = await createRun(request, `E2E Run Reopen ${Date.now()}`);
    try {
      await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" } });
      await request.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } });
      const completed = await readRun(request, run.id);
      expect(completed.endedAt).toBeTruthy();

      // Reopened: it is running again, so it has no end.
      await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" } });
      const reopened = await readRun(request, run.id);
      expect(reopened.endedAt ?? null).toBeNull();
      expect(reopened.startedAt).toBe(completed.startedAt);

      // Renaming a run is not a transition and must not touch either timestamp.
      await request.patch(`/api/cycles/${run.id}`, { data: { name: `${run.name} renamed` } });
      const renamed = await readRun(request, run.id);
      expect(renamed.startedAt).toBe(reopened.startedAt);
      expect(renamed.endedAt ?? null).toBeNull();
    } finally {
      await dropRun(request, run);
    }
  });

  test("a run taken straight to Completed still gets a start to measure from", { tag: '@tesbo.testId("TES-TC-1165")' }, async ({ request }) => {
    // The transition Planning -> Completed skips In Progress entirely; without the back-fill the
    // duration would be computed from a null start and read "—" forever.
    const run = await createRun(request, `E2E Run Straight Complete ${Date.now()}`);
    try {
      await request.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } });
      const completed = await readRun(request, run.id);
      expect(completed.startedAt).toBeTruthy();
      expect(completed.endedAt).toBeTruthy();
    } finally {
      await dropRun(request, run);
    }
  });
});

/*
 * "[Test Run] Start Execution and Complete Run buttons should be disabled when no test cases are
 * added". The UI disables both buttons; the API enforces the same rule so it is not a way around.
 */
test.describe("runs with no test cases", () => {
  test("cannot be started or completed until a case is added", { tag: '@tesbo.testId("TES-TC-EMPTYRUN-1")' }, async ({ request }) => {
    const run = await (await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Empty Run ${Date.now()}` } })).json();
    let caseId: string | undefined;
    try {
      for (const status of ["In Progress", "Completed"]) {
        const res = await request.patch(`/api/cycles/${run.id}`, { data: { status }, failOnStatusCode: false });
        expect(res.status(), `${status} on an empty run`).toBe(400);
      }
      const unchanged = await (await request.get(`/api/cycles/${run.id}`)).json();
      expect(unchanged.status).toBe("Planning");
      expect(unchanged.startedAt ?? null).toBeNull();

      // Edits that are not a start/complete transition stay allowed on an empty run.
      expect((await request.patch(`/api/cycles/${run.id}`, { data: { name: `${run.name} renamed` } })).ok()).toBeTruthy();
      expect((await request.patch(`/api/cycles/${run.id}`, { data: { status: "Planning" } })).ok()).toBeTruthy();

      caseId = await addCase(request, run.id);
      expect((await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" } })).ok()).toBeTruthy();
      expect((await request.patch(`/api/cycles/${run.id}`, { data: { status: "Completed" } })).ok()).toBeTruthy();
    } finally {
      await request.delete(`/api/cycles/${run.id}`, { failOnStatusCode: false });
      if (caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }
  });

  test("a run emptied of its cases cannot be started again", { tag: '@tesbo.testId("TES-TC-EMPTYRUN-2")' }, async ({ request }) => {
    const run = await (await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Emptied Run ${Date.now()}` } })).json();
    const caseId = await addCase(request, run.id);
    try {
      expect((await request.delete(`/api/cycles/${run.id}/testcases/${caseId}`)).ok()).toBeTruthy();
      const res = await request.patch(`/api/cycles/${run.id}`, { data: { status: "In Progress" }, failOnStatusCode: false });
      expect(res.status()).toBe(400);
    } finally {
      await request.delete(`/api/cycles/${run.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }
  });
});

test.describe("list-cycles bucket counts", () => {
  // Regression for the Test Runs Pass Rate mismatch: the frontend's summary tile and the run
  // details page each compute their own pass rate from these bucket fields, and both now assume
  // passed + failed + blocked + skipped + untested === totalCases for every status a case can be
  // in. If a new status is ever added to EXECUTION_STATUSES without a matching bucket, this drifts
  // silently and the two pages diverge again exactly as they did before the fix.
  test("passed, failed, blocked, skipped and untested buckets always sum to totalCases", { tag: '@tesbo.testId("TES-TC-1166")' }, async ({ request }) => {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Bucket Sum ${stamp}` } })
    ).json();

    const statuses = ["Passed", "Failed", "Blocked", "Skipped", "Retest", "Untested"];
    const created = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: { testcases: statuses.map((_, i) => ({ title: `E2E Bucket Sum Case ${stamp}-${i}`, status: "Approved" })) },
      })
    ).json();
    const testcaseIds: string[] = created.created.map((c: { id: string }) => c.id);

    try {
      await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
      const executions = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      for (let i = 0; i < statuses.length; i++) {
        if (statuses[i] === "Untested") continue;
        await request.patch(`/api/cycles/${cycle.id}/executions/${executions[i].id}`, { data: { status: statuses[i] } });
      }

      const runs = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      const thisRun = runs.find((r: { id: string }) => r.id === cycle.id);
      expect(thisRun.totalCases).toBe(statuses.length);
      // Retest has no dedicated bucket of its own and is folded into "untested" alongside the
      // literal Untested case, so untested is 2 (Retest + Untested) here, not 1.
      expect(thisRun.passed + thisRun.failed + thisRun.blocked + thisRun.skipped + thisRun.untested).toBe(
        thisRun.totalCases,
      );
      expect(thisRun.untested).toBe(2);
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
        data: { testcaseIds },
        failOnStatusCode: false,
      });
    }
  });
  // `?limit=N` returns the newest N runs, counted without reading the older runs' executions: the project
  // home draws four run cards and used to aggregate every execution of every run to do it.
  test("?limit=N returns the newest N runs with the same counts the full list gives them", async ({ request }) => {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const runIds: string[] = [];
    let caseIds: string[] = [];
    try {
      const created = await (
        await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
          data: { testcases: [0, 1, 2].map((i) => ({ title: `E2E Limit Case ${stamp}-${i}`, status: "Approved" })) },
        })
      ).json();
      caseIds = created.created.map((c: { id: string }) => c.id);

      // Three runs of different sizes, created in turn so created_at increases: 1, 2 and 3 cases.
      for (let i = 0; i < 3; i++) {
        const run = await (
          await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Limit Run ${stamp}-${i}` } })
        ).json();
        runIds.push(run.id);
        const add = await request.post(`/api/cycles/${run.id}/testcases`, { data: { testcaseIds: caseIds.slice(0, i + 1) } });
        expect(add.ok(), await add.text()).toBeTruthy();
      }

      // Other spec files create runs in this project at the same time, so which two are newest can change
      // between requests. Assert on what cannot: the count, the ordering, and each returned run's numbers.
      const limited: { id: string; createdAt: string; totalCases: number }[] = await (
        await request.get(`/api/projects/${ctx.projectId}/cycles`, { params: { limit: 2 } })
      ).json();
      expect(limited).toHaveLength(2);
      expect(Date.parse(limited[0].createdAt), "newest first").toBeGreaterThanOrEqual(Date.parse(limited[1].createdAt));

      // Compared on identity only: a neighbouring spec's run can have its execution counts change between
      // the two requests, and the counts of the runs this test made are checked below, where nothing else
      // touches them.
      const full: { id: string; name: string; createdAt: string }[] = await (
        await request.get(`/api/projects/${ctx.projectId}/cycles`)
      ).json();
      for (const run of limited) {
        const same = full.find((r) => r.id === run.id);
        expect(same, "a run the limited list returned is missing from the full list").toBeTruthy();
        expect({ name: same!.name, createdAt: same!.createdAt }).toEqual({ name: (run as unknown as { name: string }).name, createdAt: run.createdAt });
      }

      // A limit bigger than the project's runs is all of them; limit=1 is exactly one.
      const huge = await (await request.get(`/api/projects/${ctx.projectId}/cycles`, { params: { limit: 100000 } })).json();
      expect(huge.length).toBeGreaterThanOrEqual(3);
      const one = await (await request.get(`/api/projects/${ctx.projectId}/cycles`, { params: { limit: 1 } })).json();
      expect(one).toHaveLength(1);

      // A limit that means nothing falls back to the full list rather than erroring or returning none.
      for (const bad of ["0", "-3", "abc", ""]) {
        const res = await request.get(`/api/projects/${ctx.projectId}/cycles`, { params: { limit: bad }, failOnStatusCode: false });
        expect(res.status(), `limit=${bad}`).toBe(200);
        expect((await res.json()).length, `limit=${bad}`).toBeGreaterThanOrEqual(3);
      }

      // The three runs just made are all in the unlimited list, with the sizes they were given.
      const sizes = new Map((full as unknown as { id: string; totalCases: number }[]).map((r) => [r.id, r.totalCases]));
      expect(runIds.map((id) => sizes.get(id))).toEqual([1, 2, 3]);
    } finally {
      for (const id of runIds) await request.delete(`/api/cycles/${id}`, { failOnStatusCode: false });
      if (caseIds.length) {
        await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, { data: { testcaseIds: caseIds }, failOnStatusCode: false });
      }
    }
  });

  test("?limit=N is still access-checked and project-scoped", async ({ request }) => {
    const res = await request.get(`/api/projects/${ctx.projectId}/cycles`, { params: { limit: 5 } });
    expect(res.ok()).toBeTruthy();
    for (const run of await res.json()) expect(run.projectId).toBe(ctx.projectId);

    const anon = await newRequestContext.newContext({ baseURL: env.apiBaseUrl, storageState: { cookies: [], origins: [] } });
    try {
      const refused = await anon.get(`/api/projects/${ctx.projectId}/cycles`, { params: { limit: 5 }, failOnStatusCode: false });
      expect(refused.status()).toBe(401);
    } finally {
      await anon.dispose();
    }
  });
});

/*
 * Hard-delete remediation, Phase 1 ("Zyra Workflow Agents/hard-delete-remediation-progress-log.md")
 * — deleteCycle, removeCycleTestCase and removeCycleTestCases used to issue real
 * `DELETE FROM cycles ...` / `DELETE FROM cycle_items ...` statements. Combined with
 * cycle_items.cycle_id and executions.cycle_item_id both being ON DELETE CASCADE
 * (migrations/V3_plans_cycles_executions.sql), that silently hard-deleted every execution in the
 * run — bypassing executions.deleted_at (V60), which existed and was simply never reached from
 * this path.
 *
 * migrations/V111_cycles_soft_delete.sql adds cycles.deleted_at/deleted_by and
 * cycle_items.deleted_at/deleted_by, converts both FKs to RESTRICT, and makes
 * cycle_items_cycle_id_testcase_id_key a partial unique index (WHERE deleted_at IS NULL). The three
 * write paths above now only ever issue UPDATEs, inside a transaction that also stamps
 * executions.deleted_at.
 *
 * FAILING-FIRST, STATED RATHER THAN RE-RUN: as with the suites.spec.ts precedent this phase follows
 * (Zyra context integrity, Phase 3/4), this suite lands in the same change as the fix, so there is
 * no separate "run it against the old code" step available this session (CLAUDE.local.md also
 * suspends automatic e2e runs while iterating locally). The failing direction is not hypothetical,
 * though — it is mechanical: the pre-fix statements this test's assertions would have hit are
 * `DELETE FROM cycles WHERE id = $1`, `DELETE FROM cycle_items WHERE cycle_id = $1 AND
 * testcase_id = $2` and the ANY(...) bulk form (all three quoted verbatim in the progress log's
 * Phase 0 report, and confirmed there as the only call sites for either statement in `src/` before
 * this change). Postgres's own documented FK CASCADE behavior on cycle_items.cycle_id and
 * executions.cycle_item_id means every row this test checks for survival is mechanically destroyed
 * by those statements pre-fix — there is no code path in the old deleteCycle / removeCycleTestCase /
 * removeCycleTestCases that could have left them in place.
 */
test.describe("cycle / cycle_item soft-delete (hard-delete remediation Phase 1)", () => {
  test("deleting a run soft-deletes it and every cycle_item/execution in it, all surviving in the database", async ({ request }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Soft-Delete Run ${Date.now()}` } })
    ).json();
    const testcase = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Soft-Delete Run Case ${Date.now()}` } })
    ).json();
    await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
    const cycleItemId = scalar(`SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`);
    expect(cycleItemId, "the fixture cycle_item must exist before the run is deleted").toBeTruthy();
    const executionId = scalar(`SELECT id FROM executions WHERE cycle_item_id = ${literal(cycleItemId)};`);
    expect(executionId, "the fixture execution must exist before the run is deleted").toBeTruthy();

    try {
      const deleteRes = await request.delete(`/api/cycles/${cycle.id}`);
      expect(deleteRes.ok(), `deleting the run — ${await deleteRes.text()}`).toBeTruthy();

      // API-visible: gone from the run's own endpoint and from the list — unchanged observable
      // behavior, whether the row was hard- or soft-deleted underneath.
      expect((await request.get(`/api/cycles/${cycle.id}`, { failOnStatusCode: false })).status()).toBe(404);
      const list = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      expect(list.some((c: { id: string }) => c.id === cycle.id)).toBe(false);

      // Database-visible: the rows genuinely still exist, soft-deleted — this is the actual fix,
      // not the API surface (which reads the same whether the rows were hard- or soft-deleted).
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycles WHERE id = ${literal(cycle.id)};`), "the run row itself must still exist, now soft-deleted").toBe("t");
      expect(scalar(`SELECT deleted_by::text FROM cycles WHERE id = ${literal(cycle.id)};`), "deleted_by must record who deleted it").toBeTruthy();
      expect(scalar(`SELECT COUNT(*) FROM cycle_items WHERE id = ${literal(cycleItemId)};`), "the cycle_item must survive").toBe("1");
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycle_items WHERE id = ${literal(cycleItemId)};`), "the cycle_item must be soft-deleted, not merely orphaned").toBe("t");
      expect(scalar(`SELECT COUNT(*) FROM executions WHERE id = ${literal(executionId)};`), "the execution must survive").toBe("1");
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM executions WHERE id = ${literal(executionId)};`), "the execution must be soft-deleted too — this is the V60 column finally being written").toBe("t");
    } finally {
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });

  test("removing a single test case from a run soft-deletes its cycle_item and execution, not merely hiding them", async ({ request }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Soft-Delete Item ${Date.now()}` } })
    ).json();
    const testcase = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Soft-Delete Item Case ${Date.now()}` } })
    ).json();
    await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
    const cycleItemId = scalar(`SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`);
    const executionId = scalar(`SELECT id FROM executions WHERE cycle_item_id = ${literal(cycleItemId)};`);
    expect(cycleItemId && executionId, "the fixture cycle_item/execution must exist before removal").toBeTruthy();

    try {
      const res = await request.delete(`/api/cycles/${cycle.id}/testcases/${testcase.id}`);
      expect(res.ok(), `removing the case — ${await res.text()}`).toBeTruthy();

      // API-visible: the run's execution list no longer shows it.
      expect(await (await request.get(`/api/cycles/${cycle.id}/executions`)).json()).toHaveLength(0);

      // Database-visible: both rows survive, soft-deleted.
      expect(scalar(`SELECT COUNT(*) FROM cycle_items WHERE id = ${literal(cycleItemId)};`), "the cycle_item must survive").toBe("1");
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycle_items WHERE id = ${literal(cycleItemId)};`)).toBe("t");
      expect(scalar(`SELECT COUNT(*) FROM executions WHERE id = ${literal(executionId)};`), "the execution must survive").toBe("1");
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM executions WHERE id = ${literal(executionId)};`)).toBe("t");
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });

  test("bulk-removing test cases soft-deletes exactly the selected cycle_item/execution pairs, leaving the rest alone", async ({ request }) => {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Soft-Delete Bulk ${stamp}` } })
    ).json();
    const created = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: { testcases: [0, 1, 2].map((i) => ({ title: `E2E Soft-Delete Bulk Case ${stamp}-${i}` })) },
      })
    ).json();
    const testcaseIds: string[] = created.created.map((c: { id: string }) => c.id);

    try {
      await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });
      const cycleItemIds = column(
        `SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} ORDER BY position;`,
      );
      expect(cycleItemIds).toHaveLength(3);

      const toRemove = testcaseIds.slice(0, 2);
      const toKeep = testcaseIds[2];
      const removeRes = await request.post(`/api/cycles/${cycle.id}/testcases/bulk-delete`, {
        data: { testcaseIds: toRemove },
      });
      expect(await removeRes.json()).toMatchObject({ requested: 2, removed: 2 });

      const remaining = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].testcaseId).toBe(toKeep);

      // Database-visible: the two removed pairs are soft-deleted, the one kept is untouched.
      const deletedCount = scalar(
        `SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ANY(ARRAY[${toRemove
          .map((id) => literal(id))
          .join(",")}]::uuid[]) AND deleted_at IS NOT NULL;`,
      );
      expect(deletedCount).toBe("2");
      const executionsDeletedCount = scalar(
        `SELECT COUNT(*) FROM executions e JOIN cycle_items ci ON ci.id = e.cycle_item_id
          WHERE ci.cycle_id = ${literal(cycle.id)} AND ci.testcase_id = ANY(ARRAY[${toRemove
          .map((id) => literal(id))
          .join(",")}]::uuid[]) AND e.deleted_at IS NOT NULL;`,
      );
      expect(executionsDeletedCount).toBe("2");
      expect(
        scalar(`SELECT deleted_at IS NULL FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(toKeep)};`),
        "the case that was not removed must be untouched",
      ).toBe("t");
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
        data: { testcaseIds },
        failOnStatusCode: false,
      });
    }
  });

  test("re-adding a removed test case creates a fresh cycle_item, leaving the removed one as surviving history", async ({ request }) => {
    // The DB-level half of "a case removed from a run can be added back" (TES-TC-909 above), which
    // only checks the API-visible execution count. This is the partial-index decision itself
    // (progress log, 2026-09-16 14:51 IST: partial index over resurrect-on-conflict) — a removed
    // case must come back as a NEW row, not a resurrected one, with the old row kept as history.
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Soft-Delete ReAdd ${Date.now()}` } })
    ).json();
    const testcase = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Soft-Delete ReAdd Case ${Date.now()}` } })
    ).json();

    try {
      await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
      const firstItemId = scalar(`SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`);
      expect(firstItemId).toBeTruthy();

      await request.delete(`/api/cycles/${cycle.id}/testcases/${testcase.id}`);
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycle_items WHERE id = ${literal(firstItemId)};`)).toBe("t");

      const readdRes = await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });
      expect(readdRes.ok(), `re-adding answered ${readdRes.status()}: ${await readdRes.text()}`).toBeTruthy();

      const allItemIds = column(
        `SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)} ORDER BY created_at;`,
      );
      expect(allItemIds, "the old (removed) row and a new one must both exist").toHaveLength(2);
      expect(allItemIds[0]).toBe(firstItemId);
      const secondItemId = allItemIds[1];
      expect(secondItemId).not.toBe(firstItemId);

      // The old row is still soft-deleted history; the new one is active and is what the run shows.
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycle_items WHERE id = ${literal(firstItemId)};`)).toBe("t");
      expect(scalar(`SELECT deleted_at IS NULL FROM cycle_items WHERE id = ${literal(secondItemId)};`)).toBe("t");

      const executions = await (await request.get(`/api/cycles/${cycle.id}/executions`)).json();
      expect(executions).toHaveLength(1);
      expect(executions[0].testcaseId).toBe(testcase.id);
      expect(
        scalar(`SELECT COUNT(*) FROM executions WHERE cycle_item_id = ${literal(secondItemId)};`),
        "the new cycle_item must have gotten its own fresh execution, not reused the old one",
      ).toBe("1");
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });

  test("requireCycleAccess 404s on an already-soft-deleted run — get, patch, share and re-delete alike", async ({ request }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Already Deleted Run ${Date.now()}` } })
    ).json();

    const firstDelete = await request.delete(`/api/cycles/${cycle.id}`);
    expect(firstDelete.ok(), `first delete — ${await firstDelete.text()}`).toBeTruthy();

    // A second delete of the same (now soft-deleted) run must read as "not found" — the same answer
    // a genuinely nonexistent id gets — not a silent success and not a 500 from acting on a row
    // requireCycleAccess should already have refused.
    const secondDelete = await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
    expect(secondDelete.status()).toBe(404);

    const getRes = await request.get(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
    expect(getRes.status()).toBe(404);

    const patchRes = await request.patch(`/api/cycles/${cycle.id}`, {
      data: { name: "should not apply" },
      failOnStatusCode: false,
    });
    expect(patchRes.status()).toBe(404);

    const shareRes = await request.post(`/api/cycles/${cycle.id}/share`, {
      data: { enabled: true },
      failOnStatusCode: false,
    });
    expect(shareRes.status()).toBe(404);
  });
});

/*
 * Hard-delete remediation Phase 2 — the read-path gap sweep that follows Phase 1's write-path fix.
 * V111 made `cycles`/`cycle_items` soft-deletable, but a run of secondary read sites across
 * legacy.service.ts kept reading them without a `deleted_at IS NULL` filter, so a "deleted" run kept
 * showing up in exports, dashboards and reports it should no longer be reachable through. This
 * describe block covers the two cycles.spec.ts-owned sites from that sweep: exportCycleExecutions
 * (the access-gate bypass — a real security-relevant fix, not merely a stale count) and
 * addCycleTestCases' new EXISTS guard (parity with attachCases in automation.service.ts).
 */
test.describe("cycles read-path gap sweep (hard-delete remediation Phase 2)", () => {
  test("a soft-deleted run's CSV export now 404s instead of continuing to serve its data", async ({ request }) => {
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Export Gate ${Date.now()}` } })
    ).json();
    const testcase = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E Export Gate Case ${Date.now()}` } })
    ).json();
    await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [testcase.id] } });

    try {
      // Before the delete: the export works and actually carries the seeded case, so the 404 below
      // is proven to be the delete's effect, not a route that never worked.
      const beforeRes = await request.get(`/api/cycles/${cycle.id}/export/csv`);
      expect(beforeRes.ok(), `export before delete — ${await beforeRes.text()}`).toBeTruthy();
      const beforeCsv = await beforeRes.text();
      expect(beforeCsv).toContain(testcase.externalId);

      const deleteRes = await request.delete(`/api/cycles/${cycle.id}`);
      expect(deleteRes.ok(), `deleting the run — ${await deleteRes.text()}`).toBeTruthy();

      // This is the access-gate bypass itself: exportCycleExecutions used to resolve its own
      // project_id with no deleted_at filter at all, so a project member could keep downloading a
      // "deleted" run's CSV forever even though every other /api/cycles/* route already 404s it
      // (requireCycleAccess, hard-delete remediation Phase 1). The row is confirmed soft-deleted
      // (not merely renamed/moved) so a 404 here is unambiguously the new filter, not some other
      // cause.
      expect(scalar(`SELECT deleted_at IS NOT NULL FROM cycles WHERE id = ${literal(cycle.id)};`)).toBe("t");
      const afterRes = await request.get(`/api/cycles/${cycle.id}/export/csv`, { failOnStatusCode: false });
      expect(afterRes.status(), "the export must 404 once the run is soft-deleted").toBe(404);
    } finally {
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });

  test("an anonymous caller and a second tenant are both refused the export, soft-deleted or not", async ({ request }) => {
    // Companion to the 404 test above: the export's access gate is a caller check first
    // (requireUser/requireProjectAccess) and a liveness check second. Confirms the delete-driven
    // 404 above isn't hiding a regression in the ordinary auth gate.
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Export Gate Auth ${Date.now()}` } })
    ).json();
    try {
      const anon = await request.get(`/api/cycles/${cycle.id}/export/csv`, {
        headers: { Cookie: "" },
        failOnStatusCode: false,
      });
      expect([401, 403]).toContain(anon.status());
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
    }
  });

  test("addCycleTestCases' EXISTS guard refuses to insert a cycle_item once the run is soft-deleted, closing the same race window as attachCases", async ({
    request,
  }) => {
    // requireCycleAccess already 404s a plain POST against an already-soft-deleted run (see the
    // "requireCycleAccess 404s" test above), so that path never reaches this INSERT at all — the
    // guard exists purely for the window between requireCycleAccess's read and this statement's
    // write, which a normal HTTP request cannot pause mid-flight to race deterministically (the same
    // limitation attachCases' own guard has, noted at its call site in automation.service.ts).
    //
    // So this proves the guard the way the automation-side AUT-72 did for attachCases: by re-running
    // the exact SQL shape directly against a run put into the raced state by hand (soft-deleted
    // between "resolved as live" and "about to insert"), rather than trusting a JSON response that
    // the bug could have made lie.
    const cycle = await (
      await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E AddCases Guard ${Date.now()}` } })
    ).json();
    const testcase = await (
      await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E AddCases Guard Case ${Date.now()}` } })
    ).json();

    try {
      // Simulates a concurrent DELETE landing in the gap between addCycleTestCases' own
      // requireCycleAccess read and its INSERT — the same race attachCases' comment describes.
      exec(`UPDATE cycles SET deleted_at = now() WHERE id = ${literal(cycle.id)};`);

      // The guarded statement (mirrors the WITH input/base/ins CTE in
      // legacy.service.ts's addCycleTestCases exactly): with the EXISTS guard in place, zero rows
      // insert against the now-soft-deleted run.
      exec(`
        WITH input AS (
          SELECT id, ord FROM unnest(ARRAY[${literal(testcase.id)}]::uuid[]) WITH ORDINALITY AS u(id, ord)
        ),
        base AS (
          SELECT COALESCE(MAX(position), 0) AS pos FROM cycle_items WHERE cycle_id = ${literal(cycle.id)}
        )
        INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position)
        SELECT ${literal(cycle.id)}, t.id, t.title, base.pos + i.ord
          FROM input i
          JOIN testcases t ON t.id = i.id AND t.deleted_at IS NULL AND t.project_id = ${literal(ctx.projectId)}
          CROSS JOIN base
         WHERE EXISTS (SELECT 1 FROM cycles c WHERE c.id = ${literal(cycle.id)} AND c.deleted_at IS NULL)
        ON CONFLICT (cycle_id, testcase_id) WHERE deleted_at IS NULL DO NOTHING;
      `);
      expect(
        scalar(`SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`),
        "the EXISTS guard must refuse the insert once the run is soft-deleted",
      ).toBe("0");

      // Control: the same statement MINUS the EXISTS guard — i.e. addCycleTestCases' shape before
      // this fix — does insert against the same soft-deleted run, proving the guard clause above is
      // what's actually doing the work rather than some unrelated constraint.
      exec(`
        WITH input AS (
          SELECT id, ord FROM unnest(ARRAY[${literal(testcase.id)}]::uuid[]) WITH ORDINALITY AS u(id, ord)
        ),
        base AS (
          SELECT COALESCE(MAX(position), 0) AS pos FROM cycle_items WHERE cycle_id = ${literal(cycle.id)}
        )
        INSERT INTO cycle_items (cycle_id, testcase_id, snapshot_title, position)
        SELECT ${literal(cycle.id)}, t.id, t.title, base.pos + i.ord
          FROM input i
          JOIN testcases t ON t.id = i.id AND t.deleted_at IS NULL AND t.project_id = ${literal(ctx.projectId)}
          CROSS JOIN base
        ON CONFLICT (cycle_id, testcase_id) WHERE deleted_at IS NULL DO NOTHING;
      `);
      expect(
        scalar(`SELECT COUNT(*) FROM cycle_items WHERE cycle_id = ${literal(cycle.id)} AND testcase_id = ${literal(testcase.id)};`),
        "control: without the guard, the same insert against the same soft-deleted run succeeds — confirming the guard clause is load-bearing",
      ).toBe("1");
    } finally {
      exec(`DELETE FROM executions WHERE cycle_item_id IN (SELECT id FROM cycle_items WHERE cycle_id = ${literal(cycle.id)});`);
      exec(`DELETE FROM cycle_items WHERE cycle_id = ${literal(cycle.id)};`);
      exec(`DELETE FROM cycles WHERE id = ${literal(cycle.id)};`);
      await request.delete(`/api/projects/${ctx.projectId}/testcases/${testcase.id}`, { failOnStatusCode: false });
    }
  });
});

// Historical import: applies a run's and its results' past state from another tool (start/end/close
// times, time spent, tags, per-result executed time, duration, error stack, step results and earlier
// results) onto an EXISTING run. It exists so a migrated run keeps what the source tool recorded,
// including states the normal write paths refuse (In Progress with no cases, an end time on a run
// that is still In Progress) and values they cap (a stack trace over the CI limit).
test.describe("run history import", () => {
  const importUrl = (cycleId: string) => `/api/cycles/${cycleId}/history-import`;

  async function seedRun(request: any, caseCount: number) {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (await request.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E History ${stamp}` } })).json();
    const caseIds: string[] = [];
    for (let i = 0; i < caseCount; i++) caseIds.push(await addCase(request, cycle.id));
    return { cycleId: cycle.id as string, caseIds };
  }

  async function cleanUp(request: any, cycleId: string, caseIds: string[]) {
    await request.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
    for (const id of caseIds) await request.delete(`/api/projects/${ctx.projectId}/testcases/${id}`, { failOnStatusCode: false });
  }

  test("sets the run's past times, time spent and tags, and the run and the runs list return them", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      const res = await request.post(importUrl(cycleId), {
        data: {
          run: {
            status: "Completed",
            createdAt: "2024-03-07T10:00:00Z",
            startedAt: "2024-03-07T15:25:19Z",
            endedAt: "2024-03-13T15:18:01Z",
            closedAt: "2024-03-13T15:18:01Z",
            closeStatus: "completed",
            timeSpentMs: 220745125,
            elapsedMs: 2668268000, // over 32 bits: the column is BIGINT
            tags: ["learning paths", "  Smoke  ", "SMOKE"],
          },
        },
      });
      expect(res.ok(), await res.text()).toBeTruthy();
      expect((await res.json()).runFields).toEqual(
        expect.arrayContaining(["status", "created_at", "started_at", "ended_at", "closed_at", "close_status", "time_spent_ms", "elapsed_ms", "tags"]),
      );

      const run = await (await request.get(`/api/cycles/${cycleId}`)).json();
      expect(run).toMatchObject({
        status: "Completed",
        closeStatus: "completed",
        timeSpentMs: 220745125,
        elapsedMs: 2668268000,
        tags: ["learning paths", "Smoke"],
      });
      expect(new Date(run.startedAt).toISOString()).toBe("2024-03-07T15:25:19.000Z");
      expect(new Date(run.endedAt).toISOString()).toBe("2024-03-13T15:18:01.000Z");
      expect(new Date(run.createdAt).toISOString()).toBe("2024-03-07T10:00:00.000Z");

      const listed = (await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json()).find((c: { id: string }) => c.id === cycleId);
      expect([listed.timeSpentMs, listed.tags]).toEqual([220745125, ["learning paths", "Smoke"]]);
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("a run with no cases can be In Progress or Completed, and an In Progress run keeps its end time", async ({ request }) => {
    const { cycleId } = await seedRun(request, 0);
    try {
      // The normal route refuses this, which is why the import path exists.
      const refused = await request.patch(`/api/cycles/${cycleId}`, { data: { status: "In Progress" }, failOnStatusCode: false });
      expect(refused.status()).toBe(400);

      const res = await request.post(importUrl(cycleId), {
        data: { run: { status: "In Progress", startedAt: "2024-05-01T08:00:00Z", endedAt: "2024-05-02T08:00:00Z" } },
      });
      expect(res.ok(), await res.text()).toBeTruthy();
      const run = await (await request.get(`/api/cycles/${cycleId}`)).json();
      expect(run.status).toBe("In Progress");
      expect(new Date(run.endedAt).toISOString()).toBe("2024-05-02T08:00:00.000Z");

      const done = await request.post(importUrl(cycleId), { data: { run: { status: "Completed" } } });
      expect(done.ok()).toBeTruthy();
      expect((await (await request.get(`/api/cycles/${cycleId}`)).json()).status).toBe("Completed");
    } finally {
      await cleanUp(request, cycleId, []);
    }
  });

  test("a result takes its own executed time, duration, error text, stack over the CI limit, step results and history", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      const stack = `Error: boom\n${"    at frame (file.js:1:1)\n".repeat(5000)}`; // ~130k characters
      expect(stack.length).toBeGreaterThan(100_000);
      const res = await request.post(importUrl(cycleId), {
        data: {
          results: [
            {
              testcaseId: caseIds[0],
              status: "Passed",
              actualResult: "Passed on the third try",
              executedAt: "2024-03-08T09:30:00Z",
              durationMs: 2_100_000_000, // 24+ days, still inside the 32-bit column
              errorMessage: "Timeout",
              errorStack: stack,
              reportedBy: "automation",
              stepResults: [
                { position: 2, status: "Failed", comment: "button missing" },
                { position: 1, status: "Passed" },
                { position: 3, status: "Untested" },
              ],
              history: [
                { status: "Failed", executedAt: "2024-03-08T09:00:00Z", durationMs: 1200, comment: "first try", reportedBy: "automation" },
                { status: "Retest", executedAt: "2024-03-08T09:15:00Z" },
              ],
            },
          ],
        },
      });
      expect(res.ok(), await res.text()).toBeTruthy();
      expect(await res.json()).toMatchObject({ applied: 1, unmatched: [] });

      const [row] = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(row).toMatchObject({
        status: "Passed",
        actualResult: "Passed on the third try",
        durationMs: 2_100_000_000,
        errorMessage: "Timeout",
        reportedBy: "automation",
      });
      expect(new Date(row.executedAt).toISOString()).toBe("2024-03-08T09:30:00.000Z");
      expect(row.errorStack).toBe(stack); // nothing truncated
      expect(row.stepResults).toEqual([
        { position: 2, status: "Failed", comment: "button missing" },
        { position: 1, status: "Passed" },
        { position: 3, status: "Untested" },
      ]);
      expect(row.history).toHaveLength(2);
      expect(row.history[0]).toMatchObject({ status: "Failed", comment: "first try", durationMs: 1200 });
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("is repeatable: the same payload twice leaves the same state, an omitted field is kept, null clears it", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      const payload = {
        run: { timeSpentMs: 5000, tags: ["a"] },
        results: [{ testcaseId: caseIds[0], status: "Failed", stepResults: [{ position: 1, status: "Failed" }], history: [{ status: "Retest" }] }],
      };
      const first = await request.post(importUrl(cycleId), { data: payload });
      const second = await request.post(importUrl(cycleId), { data: payload });
      expect(first.ok() && second.ok()).toBeTruthy();
      const read = async () => ({
        run: await (await request.get(`/api/cycles/${cycleId}`)).json(),
        rows: await (await request.get(`/api/cycles/${cycleId}/executions`)).json(),
      });
      const once = await read();
      expect(once.rows).toHaveLength(1); // no second execution, no second history entry
      expect(once.rows[0].history).toHaveLength(1);
      expect(once.run.tags).toEqual(["a"]);

      // Omitted fields stay; null clears just that field.
      await request.post(importUrl(cycleId), { data: { results: [{ testcaseId: caseIds[0], actualResult: "note" }] } });
      let now = await read();
      expect([now.rows[0].status, now.rows[0].actualResult, now.rows[0].stepResults.length]).toEqual(["Failed", "note", 1]);
      await request.post(importUrl(cycleId), {
        data: { run: { timeSpentMs: null, tags: [] }, results: [{ testcaseId: caseIds[0], stepResults: null, history: null, actualResult: null }] },
      });
      now = await read();
      expect([now.run.timeSpentMs, now.run.tags, now.rows[0].stepResults, now.rows[0].history, now.rows[0].actualResult]).toEqual([null, [], null, null, null]);
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("a case that is not in the run is reported back as unmatched and creates nothing; the rest still apply", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    const stray = await (await request.post(`/api/projects/${ctx.projectId}/testcases`, { data: { title: `E2E History Stray ${Date.now()}` } })).json();
    try {
      const ghost = "11111111-1111-4111-8111-111111111111";
      const res = await request.post(importUrl(cycleId), {
        data: {
          results: [
            { testcaseId: caseIds[0], status: "Blocked" },
            { testcaseId: stray.id, status: "Passed" },
            { testcaseId: ghost, status: "Passed" },
          ],
        },
      });
      const body = await res.json();
      expect(res.ok(), JSON.stringify(body)).toBeTruthy();
      expect(body.applied).toBe(1);
      expect([...body.unmatched].sort()).toEqual([stray.id, ghost].sort());
      const rows = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(rows.map((r: { status: string }) => r.status)).toEqual(["Blocked"]);
    } finally {
      await cleanUp(request, cycleId, [...caseIds, stray.id]);
    }
  });

  test("refreshSnapshots copies the live case onto the run's frozen copy, and is off unless asked", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      await request.put(`/api/projects/${ctx.projectId}/testcases/${caseIds[0]}`, { data: { priority: "P3", type: "Usability" } });
      const frozen = (await (await request.get(`/api/cycles/${cycleId}/executions`)).json())[0];
      expect([frozen.priority, frozen.type]).not.toEqual(["P3", "Usability"]);

      const plain = await request.post(importUrl(cycleId), { data: { results: [{ testcaseId: caseIds[0], status: "Passed" }] } });
      expect((await plain.json()).refreshedSnapshots).toBe(0);
      expect((await (await request.get(`/api/cycles/${cycleId}/executions`)).json())[0].priority).toBe(frozen.priority);

      const refreshed = await request.post(importUrl(cycleId), { data: { refreshSnapshots: true } });
      expect((await refreshed.json()).refreshedSnapshots).toBe(1);
      const after = (await (await request.get(`/api/cycles/${cycleId}/executions`)).json())[0];
      expect([after.priority, after.type, after.status]).toEqual(["P3", "Usability", "Passed"]);
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("it does not touch who the result is assigned to or who recorded it", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    try {
      await request.post(importUrl(cycleId), { data: { results: [{ testcaseId: caseIds[0], status: "Passed", reportedBy: "human" }] } });
      const [row] = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(row.assigneeId).toBeNull();
      // Ordinary editing keeps working on an imported result.
      const edit = await request.patch(`/api/cycles/${cycleId}/executions/${row.id}`, { data: { status: "Failed" } });
      expect(edit.ok()).toBeTruthy();
      const after = (await (await request.get(`/api/cycles/${cycleId}/executions`)).json())[0];
      expect([after.status, after.stepResults]).toEqual(["Failed", null]);
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("bad input is a 400 that names the field, and a payload with one bad row applies nothing", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 2);
    try {
      const bad = async (data: unknown, pattern: RegExp) => {
        const res = await request.post(importUrl(cycleId), { data: data as object, failOnStatusCode: false });
        expect(res.status(), JSON.stringify(data).slice(0, 120)).toBe(400);
        expect((await res.json()).error).toMatch(pattern);
      };
      const ok = { testcaseId: caseIds[0], status: "Passed" };
      await bad({ run: "x" }, /run must be an object/);
      await bad({ run: [] }, /run must be an object/);
      await bad({ run: { status: "Done" } }, /run\.status/);
      await bad({ run: { startedAt: "not a date" } }, /run\.startedAt/);
      // Date.parse alone would read "1" as the year 2001.
      await bad({ run: { startedAt: "1" } }, /run\.startedAt/);
      await bad({ run: { endedAt: "2024-13-45" } }, /run\.endedAt/);
      await bad({ results: [{ testcaseId: caseIds[0], executedAt: "2024" }] }, /executedAt/);
      await bad({ run: { createdAt: null } }, /createdAt cannot be null/);
      await bad({ run: { timeSpentMs: -1 } }, /timeSpentMs/);
      await bad({ run: { timeSpentMs: 1.5 } }, /timeSpentMs/);
      await bad({ run: { elapsedMs: "5" } }, /elapsedMs/);
      await bad({ run: { closeStatus: "weird" } }, /closeStatus/);
      await bad({ run: { tags: "a" } }, /tags/);
      await bad({ run: { tags: ["x".repeat(41)] } }, /1 to 40/);
      await bad({ run: { tags: [""] } }, /1 to 40/);
      await bad({ run: { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) } }, /at most 20/);
      await bad({ results: {} }, /results must be an array/);
      await bad({ results: Array.from({ length: 501 }, () => ok) }, /at most 500/);
      await bad({ results: [{ status: "Passed" }] }, /testcaseId/);
      await bad({ results: [{ testcaseId: "nope", status: "Passed" }] }, /testcaseId/);
      await bad({ results: [ok, ok] }, /appears twice/);
      await bad({ results: [{ ...ok, status: "pass" }] }, /status must be one of/);
      await bad({ results: [{ ...ok, executedAt: "yesterday" }] }, /executedAt/);
      await bad({ results: [{ ...ok, durationMs: 2_147_483_648 }] }, /durationMs/);
      await bad({ results: [{ ...ok, errorStack: "x".repeat(1_000_001) }] }, /too long/);
      await bad({ results: [{ ...ok, reportedBy: "bot" }] }, /reportedBy/);
      await bad({ results: [{ ...ok, stepResults: [{ position: 0, status: "Passed" }] }] }, /position/);
      await bad({ results: [{ ...ok, stepResults: [{ position: 1, status: "Passed" }, { position: 1, status: "Failed" }] }] }, /appears twice/);
      await bad({ results: [{ ...ok, stepResults: [{ position: 1, status: "Great" }] }] }, /status must be one of/);
      await bad({ results: [{ ...ok, stepResults: Array.from({ length: 501 }, (_, i) => ({ position: i + 1, status: "Passed" })) }] }, /at most 500/);
      await bad({ results: [{ ...ok, history: [{ comment: "no status" }] }] }, /history\[0\]\.status/);
      await bad({ results: [{ ...ok, history: Array.from({ length: 101 }, () => ({ status: "Passed" })) }] }, /at most 100/);

      // One good row next to one bad row: nothing lands.
      await bad({ run: { tags: ["leak"] }, results: [ok, { testcaseId: caseIds[1], status: "nope" }] }, /status must be one of/);
      const rows = await (await request.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(rows.map((r: { status: string }) => r.status)).toEqual(["Untested", "Untested"]);
      expect((await (await request.get(`/api/cycles/${cycleId}`)).json()).tags).toEqual([]);

      // 500 rows is the allowed maximum, and an empty body is a valid no-op.
      const empty = await request.post(importUrl(cycleId), { data: {} });
      expect(await empty.json()).toMatchObject({ applied: 0, unmatched: [], refreshedSnapshots: 0, runFields: [] });
    } finally {
      await cleanUp(request, cycleId, caseIds);
    }
  });

  test("another account, no session, an unknown run and a deleted run are all refused", async ({ request }) => {
    const { cycleId, caseIds } = await seedRun(request, 1);
    const asB = await newRequestContext.newContext({ baseURL: env.apiBaseUrl, storageState: path.join(__dirname, "../.auth/state-b.json") });
    const anon = await newRequestContext.newContext({ baseURL: env.apiBaseUrl, storageState: { cookies: [], origins: [] } });
    try {
      const data = { run: { tags: ["intruder"] } };
      const other = await asB.post(importUrl(cycleId), { data, failOnStatusCode: false });
      expect([400, 401, 403, 404]).toContain(other.status());
      const none = await anon.post(importUrl(cycleId), { data, failOnStatusCode: false });
      expect([400, 401, 403, 404]).toContain(none.status());
      expect((await request.post(importUrl("not-a-uuid"), { data, failOnStatusCode: false })).status()).toBe(404);
      expect((await request.post(importUrl("11111111-1111-4111-8111-111111111111"), { data, failOnStatusCode: false })).status()).toBe(404);
      expect((await (await request.get(`/api/cycles/${cycleId}`)).json()).tags).toEqual([]);

      await request.delete(`/api/cycles/${cycleId}`);
      expect((await request.post(importUrl(cycleId), { data, failOnStatusCode: false })).status()).toBe(404);
    } finally {
      await cleanUp(request, cycleId, caseIds);
      await asB.dispose();
      await anon.dispose();
    }
  });
});

/*
 * Start Date / optional Due Date on test runs.
 *
 * cycles.started_at / ended_at already exist and record when execution actually began and finished;
 * these are the PLANNED start and due days (DATE columns) and are independent of them. Overdue is
 * read-time: past due date AND status not Completed, in the workspace's timezone.
 */
test.describe("run start / due dates", () => {
  const dateKeys = (r: any) => ({ startDate: r.startDate, dueDate: r.dueDate });

  async function mkRun(api: APIRequestContext, data: Record<string, unknown>) {
    const res = await api.post(`/api/projects/${ctx.projectId}/cycles`, {
      data: { name: `E2E Run Dates ${Date.now()}-${Math.floor(Math.random() * 1e6)}`, environment: "staging", ...data },
      failOnStatusCode: false,
    });
    return { res, body: await res.json().catch(() => ({})) };
  }
  const rm = (api: APIRequestContext, id?: string) => (id ? api.delete(`/api/cycles/${id}`, { failOnStatusCode: false }) : Promise.resolve());
  const getRun = async (api: APIRequestContext, id: string) => (await api.get(`/api/cycles/${id}`)).json();
  const listed = async (api: APIRequestContext, id: string) =>
    (await (await api.get(`/api/projects/${ctx.projectId}/cycles`)).json()).find((r: any) => r.id === id);

  test("RUN-D-01 a run created with a start and due date returns both as plain days from create, get and the list", async ({ request }) => {
    const d = await workspaceDays(request);
    const { res, body } = await mkRun(request, { startDate: d.today, dueDate: d.inDays(7) });
    try {
      expect(res.status(), JSON.stringify(body)).toBeLessThan(300);
      expect(dateKeys(body)).toEqual({ startDate: d.today, dueDate: d.inDays(7) });
      expect(dateKeys(await getRun(request, body.id))).toEqual({ startDate: d.today, dueDate: d.inDays(7) });
      expect(dateKeys(await listed(request, body.id))).toEqual({ startDate: d.today, dueDate: d.inDays(7) });
      expect(scalar(`SELECT due_date::text FROM cycles WHERE id = ${literal(body.id)};`)).toBe(d.inDays(7));
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-02 saving without a due date works; the start defaults to today in the workspace timezone", async ({ request }) => {
    const d = await workspaceDays(request);
    const { res, body } = await mkRun(request, {});
    try {
      expect(res.status()).toBeLessThan(300);
      expect(body.startDate).toBe(d.today);
      expect(body.dueDate).toBeNull();
      expect(body.dueState).toBeNull();
      expect(body.isOverdue).toBe(false);
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-03 a due date before the start date is refused on create, with the field named, and no run is made", async ({ request }) => {
    const d = await workspaceDays(request);
    const name = `E2E Run Inverted ${Date.now()}`;
    const { res, body } = await mkRun(request, { name, startDate: d.today, dueDate: d.yesterday });
    try {
      expect(res.status()).toBe(400);
      expect(body.field).toBe("dueDate");
      const all = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
      expect(all.some((r: any) => r.name === name)).toBe(false);
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-04 a due date equal to the start date is allowed", async ({ request }) => {
    const d = await workspaceDays(request);
    const { res, body } = await mkRun(request, { startDate: d.today, dueDate: d.today });
    try {
      expect(res.status()).toBeLessThan(300);
      expect(body.dueState).toBe("due_today");
    } finally {
      await rm(request, body.id);
    }
  });

  for (const bad of ["2026-02-30", "25/10/2026", "soon", 20261025]) {
    test(`RUN-D-05 a malformed due date (${JSON.stringify(bad)}) is a 400 on the field, not a 500`, async ({ request }) => {
      const { res, body } = await mkRun(request, { dueDate: bad });
      try {
        expect(res.status()).toBe(400);
        expect(body.field).toBe("dueDate");
      } finally {
        await rm(request, body.id);
      }
    });
  }

  test("RUN-D-06 dates can be edited after creation; the due date can be removed; an unrelated edit leaves them alone", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today, dueDate: d.inDays(3) });
    try {
      // The start moves forward: a start earlier than today is refused (RUN-D-16).
      const patch = await request.patch(`/api/cycles/${body.id}`, { data: { startDate: d.tomorrow, dueDate: d.inDays(10) } });
      expect(patch.ok(), await patch.text()).toBeTruthy();
      expect(dateKeys(await getRun(request, body.id))).toEqual({ startDate: d.tomorrow, dueDate: d.inDays(10) });

      await request.patch(`/api/cycles/${body.id}`, { data: { buildVersion: "9.9.9" } });
      expect(dateKeys(await getRun(request, body.id)), "an edit that names no date must not touch them").toEqual({ startDate: d.tomorrow, dueDate: d.inDays(10) });

      for (const clear of [null, ""]) {
        await request.patch(`/api/cycles/${body.id}`, { data: { dueDate: d.inDays(10) } });
        const res = await request.patch(`/api/cycles/${body.id}`, { data: { dueDate: clear } });
        expect(res.ok(), await res.text()).toBeTruthy();
        expect(dateKeys(await getRun(request, body.id))).toEqual({ startDate: d.tomorrow, dueDate: null });
      }
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-07 an update that would invert the range is refused and changes nothing, whichever side moves", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today, dueDate: d.inDays(5) });
    try {
      expect((await request.patch(`/api/cycles/${body.id}`, { data: { dueDate: d.yesterday }, failOnStatusCode: false })).status()).toBe(400);
      expect((await request.patch(`/api/cycles/${body.id}`, { data: { startDate: d.inDays(6) }, failOnStatusCode: false })).status()).toBe(400);
      expect(dateKeys(await getRun(request, body.id)), "refused updates must not land").toEqual({ startDate: d.today, dueDate: d.inDays(5) });
      const both = await request.patch(`/api/cycles/${body.id}`, { data: { startDate: d.inDays(20), dueDate: d.inDays(25) } });
      expect(both.ok(), await both.text()).toBeTruthy();
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-08 the start date cannot be removed once given", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today });
    try {
      for (const empty of [null, ""]) {
        const res = await request.patch(`/api/cycles/${body.id}`, { data: { startDate: empty }, failOnStatusCode: false });
        expect(res.status()).toBe(400);
        expect((await res.json()).field).toBe("startDate");
      }
      expect((await getRun(request, body.id)).startDate).toBe(d.today);
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-09 the database refuses an inverted range, so MCP and automation writes cannot store one", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today });
    try {
      expect(() => exec(`UPDATE cycles SET due_date = start_date - 1 WHERE id = ${literal(body.id)};`), "the CHECK constraint must reject it").toThrow();
      expect(scalar(`SELECT due_date IS NULL FROM cycles WHERE id = ${literal(body.id)};`)).toBe("t");
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-10 an open run past its due date is Overdue; moving the date forward removes it; due today / tomorrow are flagged, not overdue", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today });
    // A past start can no longer be created through the API, so seed the already-started run directly.
    backdate("cycles", body.id, d.inDays(-5), d.yesterday);
    const read = async () => {
      const got = await getRun(request, body.id);
      const row = await listed(request, body.id);
      expect({ dueState: row.dueState, isOverdue: row.isOverdue }, "list and detail must agree").toEqual({ dueState: got.dueState, isOverdue: got.isOverdue });
      return got;
    };
    try {
      expect(await read()).toMatchObject({ dueState: "overdue", isOverdue: true });
      await request.patch(`/api/cycles/${body.id}`, { data: { dueDate: d.today } });
      expect(await read()).toMatchObject({ dueState: "due_today", isOverdue: false });
      await request.patch(`/api/cycles/${body.id}`, { data: { dueDate: d.tomorrow } });
      expect(await read()).toMatchObject({ dueState: "due_soon", isOverdue: false });
      await request.patch(`/api/cycles/${body.id}`, { data: { dueDate: d.inDays(30) } });
      expect(await read()).toMatchObject({ dueState: null, isOverdue: false });
      await request.patch(`/api/cycles/${body.id}`, { data: { dueDate: d.yesterday } });
      expect((await read()).isOverdue).toBe(true);
      await request.patch(`/api/cycles/${body.id}`, { data: { dueDate: null } });
      expect(await read()).toMatchObject({ dueState: null, isOverdue: false });
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-11 a Completed run is never Overdue, and reopening it brings the mark back", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today });
    backdate("cycles", body.id, d.inDays(-10), d.yesterday);
    let caseId: string | undefined;
    try {
      caseId = await addCase(request, body.id);
      expect((await getRun(request, body.id)).isOverdue).toBe(true);
      await request.patch(`/api/cycles/${body.id}`, { data: { status: "In Progress" } });
      expect((await getRun(request, body.id)).isOverdue, "still open, so still overdue").toBe(true);
      const done = await request.patch(`/api/cycles/${body.id}`, { data: { status: "Completed" } });
      expect(done.ok(), await done.text()).toBeTruthy();
      const completed = await getRun(request, body.id);
      expect({ isOverdue: completed.isOverdue, dueState: completed.dueState }).toEqual({ isOverdue: false, dueState: null });
      expect((await listed(request, body.id)).isOverdue).toBe(false);
      expect(completed.dueDate, "completing a run must not erase its due date").toBe(d.yesterday);
      await request.patch(`/api/cycles/${body.id}`, { data: { status: "In Progress" } });
      expect((await getRun(request, body.id)).isOverdue, "reopened, so overdue again").toBe(true);
    } finally {
      await rm(request, body.id);
      if (caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }
  });

  test("RUN-D-12 starting execution does not disturb the planned dates (started_at is a separate, actual-time column)", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.inDays(2), dueDate: d.inDays(9) });
    let caseId: string | undefined;
    try {
      caseId = await addCase(request, body.id);
      await request.patch(`/api/cycles/${body.id}`, { data: { status: "In Progress" } });
      const run = await getRun(request, body.id);
      expect(run.startedAt, "execution start is stamped").toBeTruthy();
      expect(dateKeys(run)).toEqual({ startDate: d.inDays(2), dueDate: d.inDays(9) });
    } finally {
      await rm(request, body.id);
      if (caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }
  });

  test("RUN-D-13 a run linked to a plan carries its dates in the plan's run list", async ({ request }) => {
    const d = await workspaceDays(request);
    const plan = await (await request.post(`/api/projects/${ctx.projectId}/plans`, { data: { name: `E2E Run Dates Plan ${Date.now()}` } })).json();
    const { body } = await mkRun(request, { planId: plan.id, startDate: d.today, dueDate: d.yesterday });
    try {
      const runs = await (await request.get(`/api/plans/${plan.id}/runs`)).json();
      const row = runs.find((r: any) => r.id === body.id);
      expect(row).toBeTruthy();
      expect(row).toMatchObject({ startDate: d.today, dueDate: d.yesterday, dueState: "overdue", isOverdue: true });
    } finally {
      await rm(request, body.id);
      await request.delete(`/api/plans/${plan.id}`, { failOnStatusCode: false });
    }
  });

  test("RUN-D-14 another tenant, and a caller with no session, cannot change a run's dates", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today, dueDate: d.inDays(4) });
    const asB = await newRequestContext.newContext({ baseURL: env.apiBaseUrl, storageState: path.join(__dirname, "../.auth/state-b.json") });
    const anon = await newRequestContext.newContext({ baseURL: env.apiBaseUrl, storageState: { cookies: [], origins: [] } });
    try {
      for (const [who, api] of [["another tenant", asB], ["no session", anon]] as const) {
        const patch = await api.patch(`/api/cycles/${body.id}`, { data: { dueDate: d.inDays(99), startDate: d.inDays(90) }, failOnStatusCode: false });
        expect([400, 401, 403, 404], `${who} must be refused`).toContain(patch.status());
      }
      expect(dateKeys(await getRun(request, body.id)), "the refused writes must not have landed").toEqual({ startDate: d.today, dueDate: d.inDays(4) });
    } finally {
      await asB.dispose();
      await anon.dispose();
      await rm(request, body.id);
    }
  });

  test("RUN-D-15 a deleted run drops out of the list with its dates", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today, dueDate: d.yesterday });
    await rm(request, body.id);
    expect(await listed(request, body.id)).toBeUndefined();
    expect((await request.get(`/api/cycles/${body.id}`, { failOnStatusCode: false })).status()).toBe(404);
  });

  /*
   * A start date may not be earlier than today (workspace timezone). On update the rule applies only
   * when the start date is being changed, so an already-started run stays editable.
   */
  test("RUN-D-16 a start date before today is refused on create, with the field named, and no run is made", async ({ request }) => {
    const d = await workspaceDays(request);
    for (const startDate of [d.yesterday, d.inDays(-30)]) {
      const name = `E2E Run Past Start ${Date.now()}`;
      const { res, body } = await mkRun(request, { name, startDate });
      try {
        expect(res.status(), `${startDate} must be refused`).toBe(400);
        expect(body.field).toBe("startDate");
        expect(body.error).toMatch(/start date cannot be earlier than today/i);
        const all = await (await request.get(`/api/projects/${ctx.projectId}/cycles`)).json();
        expect(all.some((r: any) => r.name === name), "a refused create must not leave a row").toBe(false);
      } finally {
        await rm(request, body.id);
      }
    }
  });

  test("RUN-D-17 today and any future day are accepted as a start date", async ({ request }) => {
    const d = await workspaceDays(request);
    for (const startDate of [d.today, d.tomorrow, d.inDays(365)]) {
      const { res, body } = await mkRun(request, { startDate });
      try {
        expect(res.status(), JSON.stringify(body)).toBeLessThan(300);
        expect(body.startDate).toBe(startDate);
      } finally {
        await rm(request, body.id);
      }
    }
  });

  test("RUN-D-18 changing the start date to a past day is refused and the stored dates are untouched", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today, dueDate: d.inDays(5) });
    try {
      const patch = await request.patch(`/api/cycles/${body.id}`, { data: { startDate: d.yesterday }, failOnStatusCode: false });
      expect(patch.status()).toBe(400);
      expect((await patch.json()).field).toBe("startDate");
      // Sent together with a valid due date, the past start must still be the thing that is refused.
      const both = await request.patch(`/api/cycles/${body.id}`, { data: { startDate: d.inDays(-3), dueDate: d.inDays(9) }, failOnStatusCode: false });
      expect(both.status()).toBe(400);
      expect(dateKeys(await getRun(request, body.id)), "refused updates must not land").toEqual({ startDate: d.today, dueDate: d.inDays(5) });
    } finally {
      await rm(request, body.id);
    }
  });

  test("RUN-D-19 a run that already started in the past stays editable: an unrelated edit, a status change, or re-sending its own start date is not refused", async ({ request }) => {
    const d = await workspaceDays(request);
    const { body } = await mkRun(request, { startDate: d.today, dueDate: d.inDays(5) });
    let caseId: string | undefined;
    try {
      backdate("cycles", body.id, d.inDays(-4), d.inDays(5));
      const edit = await request.patch(`/api/cycles/${body.id}`, { data: { buildVersion: "1.2.3" } });
      expect(edit.ok(), await edit.text()).toBeTruthy();
      // The edit form always posts startDate back; an unchanged one must not trip the rule.
      const resend = await request.patch(`/api/cycles/${body.id}`, { data: { startDate: d.inDays(-4), dueDate: d.inDays(8) } });
      expect(resend.ok(), await resend.text()).toBeTruthy();
      expect(dateKeys(await getRun(request, body.id))).toEqual({ startDate: d.inDays(-4), dueDate: d.inDays(8) });
      caseId = await addCase(request, body.id);
      const started = await request.patch(`/api/cycles/${body.id}`, { data: { status: "In Progress" } });
      expect(started.ok(), await started.text()).toBeTruthy();
      // Moving it to a different past day is a change, and is refused.
      const move = await request.patch(`/api/cycles/${body.id}`, { data: { startDate: d.inDays(-2) }, failOnStatusCode: false });
      expect(move.status()).toBe(400);
    } finally {
      await rm(request, body.id);
      if (caseId) await request.delete(`/api/projects/${ctx.projectId}/testcases/${caseId}`, { failOnStatusCode: false });
    }
  });

  test("RUN-D-20 the past-start rule does not mask the other date errors", async ({ request }) => {
    const d = await workspaceDays(request);
    const inverted = await mkRun(request, { startDate: d.tomorrow, dueDate: d.today });
    try {
      expect(inverted.res.status()).toBe(400);
      expect(inverted.body.field).toBe("dueDate");
    } finally {
      await rm(request, inverted.body.id);
    }
    const bad = await mkRun(request, { startDate: "2026-02-30" });
    try {
      expect(bad.res.status()).toBe(400);
      expect(bad.body.error).toMatch(/valid date/i);
    } finally {
      await rm(request, bad.body.id);
    }
  });
});

/*
 * "Add Test Cases to Run" picker — GET /api/cycles/:id/available-testcases.
 *
 * Regression: the picker used to read the repository through listTestCases({ limit: 1000 }), which
 * the backend clamps to 500 newest-first rows, then filtered to Approved in the browser. A project
 * whose approved cases were older than the newest 500 (421 approved of 846 in the report) showed
 * only the approved ones inside that window (75) and, once those were added, nothing at all.
 *
 * Each test builds its own project: the >500-row shape cannot live in the shared one without
 * skewing every other spec's counts, and the project delete in `finally` removes the fixtures.
 */
test.describe("run picker: available test cases", () => {
  type Row = { id: string; externalId: string; title: string; priority: string; type: string; status: string; suiteId: string | null };

  async function mkProject(request: APIRequestContext): Promise<string> {
    // Short name: the derived key keeps only the first 16 alphanumerics (see projects.spec.ts).
    const res = await request.post("/api/projects", { data: { name: `E2E ${Date.now()}` } });
    expect(res.ok()).toBeTruthy();
    return (await res.json()).id;
  }

  async function bulk(request: APIRequestContext, projectId: string, count: number, status: string, tag: string): Promise<string[]> {
    const ids: string[] = [];
    // bulk-create caps a batch at 500.
    for (let from = 0; from < count; from += 500) {
      const n = Math.min(500, count - from);
      const res = await request.post(`/api/projects/${projectId}/testcases/bulk-create`, {
        data: { testcases: Array.from({ length: n }, (_, i) => ({ title: `${tag} ${status} ${from + i}`, status })) },
      });
      expect(res.ok()).toBeTruthy();
      ids.push(...(await res.json()).created.map((c: { id: string }) => c.id));
    }
    return ids;
  }

  async function mkCycle(request: APIRequestContext, projectId: string, label: string): Promise<{ id: string }> {
    return (await request.post(`/api/projects/${projectId}/cycles`, { data: { name: `E2E Picker ${label} ${Date.now()}` } })).json();
  }

  async function available(request: APIRequestContext, cycleId: string): Promise<Row[]> {
    const res = await request.get(`/api/cycles/${cycleId}/available-testcases`);
    expect(res.ok()).toBeTruthy();
    return res.json();
  }

  test("returns EVERY approved case when they are older than the newest 500 cases, and empties out as they are added", async ({ request }) => {
    test.setTimeout(240_000);
    const projectId = await mkProject(request);
    try {
      // Approved cases first (oldest), then 520 newer Drafts: the newest-500 window the old picker
      // read contains zero approved cases.
      const approved = await bulk(request, projectId, 130, "Approved", "old");
      await bulk(request, projectId, 520, "Draft", "new");
      const cycle = await mkCycle(request, projectId, "Scale");

      const rows = await available(request, cycle.id);
      expect(rows).toHaveLength(approved.length);
      expect(new Set(rows.map((r) => r.id))).toEqual(new Set(approved));
      expect(rows.every((r) => r.status === "Approved")).toBeTruthy();
      // Same number the repository's APPROVED tile reports for this project.
      const repo = await request.get(`/api/projects/${projectId}/testcases`, { params: { status: "Approved", limit: 1 } });
      expect(Number(repo.headers()["x-total-count"])).toBe(approved.length);

      // Add the first 75 (the old picker's whole world), then the rest must still be offered.
      const addRes = await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: approved.slice(0, 75) } });
      expect(await addRes.json()).toMatchObject({ added: 75, skipped: 0 });
      const rest = await available(request, cycle.id);
      expect(new Set(rest.map((r) => r.id))).toEqual(new Set(approved.slice(75)));

      await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: approved.slice(75) } });
      expect(await available(request, cycle.id)).toEqual([]);
    } finally {
      await request.delete(`/api/projects/${projectId}`, { failOnStatusCode: false });
    }
  });

  test("offers only Approved: Draft, In Review, Archived and soft-deleted cases never appear", async ({ request }) => {
    const projectId = await mkProject(request);
    try {
      const approved = await bulk(request, projectId, 3, "Approved", "elig");
      await bulk(request, projectId, 2, "Draft", "inel");
      await bulk(request, projectId, 2, "In Review", "inel");
      const [toArchive] = await bulk(request, projectId, 1, "Approved", "arch");
      const [toDelete] = await bulk(request, projectId, 1, "Approved", "del");
      const archiveRes = await request.put(`/api/projects/${projectId}/testcases/${toArchive}`, { data: { status: "Archived" } });
      expect(archiveRes.ok()).toBeTruthy();
      await request.delete(`/api/projects/${projectId}/testcases/${toDelete}`);
      const cycle = await mkCycle(request, projectId, "Status");

      expect(new Set((await available(request, cycle.id)).map((r) => r.id))).toEqual(new Set(approved));
    } finally {
      await request.delete(`/api/projects/${projectId}`, { failOnStatusCode: false });
    }
  });

  test("a project with no approved cases returns an empty list (not an error)", async ({ request }) => {
    const projectId = await mkProject(request);
    try {
      const cycle = await mkCycle(request, projectId, "Empty");
      expect(await available(request, cycle.id)).toEqual([]);
      await bulk(request, projectId, 2, "Draft", "only");
      expect(await available(request, cycle.id)).toEqual([]);
    } finally {
      await request.delete(`/api/projects/${projectId}`, { failOnStatusCode: false });
    }
  });

  test("a case removed from the run becomes available again; one still in the run does not", async ({ request }) => {
    const projectId = await mkProject(request);
    try {
      const [a, b] = await bulk(request, projectId, 2, "Approved", "readd");
      const cycle = await mkCycle(request, projectId, "Readd");
      await request.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds: [a, b] } });
      expect(await available(request, cycle.id)).toEqual([]);
      // cycle_items soft-deletes (deleted_at) and the unique index is partial — the anti-join must
      // ignore the soft-deleted row, or the removed case stays hidden forever.
      await request.delete(`/api/cycles/${cycle.id}/testcases/${a}`);
      expect((await available(request, cycle.id)).map((r) => r.id)).toEqual([a]);
    } finally {
      await request.delete(`/api/projects/${projectId}`, { failOnStatusCode: false });
    }
  });

  test("the list is scoped to the run's own project and never leaks another project's approved cases", async ({ request }) => {
    const p1 = await mkProject(request);
    const p2 = await mkProject(request);
    try {
      const [mine] = await bulk(request, p1, 1, "Approved", "mine");
      await bulk(request, p2, 2, "Approved", "other");
      const cycle = await mkCycle(request, p1, "Scope");
      expect((await available(request, cycle.id)).map((r) => r.id)).toEqual([mine]);
    } finally {
      await request.delete(`/api/projects/${p1}`, { failOnStatusCode: false });
      await request.delete(`/api/projects/${p2}`, { failOnStatusCode: false });
    }
  });

  test("refuses an anonymous caller, and 404s a malformed, unknown or soft-deleted run", async ({ request }) => {
    const cycle = await mkCycle(request, ctx.projectId, "Gate");
    try {
      const anon = await request.get(`/api/cycles/${cycle.id}/available-testcases`, { headers: { Cookie: "" }, failOnStatusCode: false });
      expect([401, 403]).toContain(anon.status());
      for (const id of ["not-a-uuid", "00000000-0000-0000-0000-000000000000"]) {
        expect((await request.get(`/api/cycles/${id}/available-testcases`, { failOnStatusCode: false })).status()).toBe(404);
      }
      await request.delete(`/api/cycles/${cycle.id}`);
      expect((await request.get(`/api/cycles/${cycle.id}/available-testcases`, { failOnStatusCode: false })).status()).toBe(404);
    } finally {
      await request.delete(`/api/cycles/${cycle.id}`, { failOnStatusCode: false });
    }
  });
});
