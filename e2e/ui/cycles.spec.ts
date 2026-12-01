import fs from "node:fs";
import path from "node:path";
import { expect, request as pwRequest, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { env } from "../utils/env";
import { backdate, workspaceDays } from "../utils/due-dates";
import { literal, scalar } from "../utils/psql";

const ctx = JSON.parse(fs.readFileSync(path.join(__dirname, "../.auth/context.json"), "utf-8"));
const STATE_PATH = path.join(__dirname, "../.auth/state.json");

/**
 * Creates a run, adds one Approved test case per entry in `statuses`, and sets each execution to
 * the requested status (an "Untested" entry is left alone since that is already the default on
 * creation). Cycles are created in "Planning" by default (migrations/V9_cycle_status.sql).
 */
async function seedRunWithStatuses(api: APIRequestContext, namePrefix: string, statuses: string[]) {
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const cycle = await (
    await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `${namePrefix} ${stamp}` } })
  ).json();

  let testcaseIds: string[] = [];
  if (statuses.length > 0) {
    const created = await (
      await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: {
          testcases: statuses.map((_, i) => ({ title: `${namePrefix} Case ${stamp}-${i}`, status: "Approved" })),
        },
      })
    ).json();
    testcaseIds = created.created.map((c: { id: string }) => c.id);
    await api.post(`/api/cycles/${cycle.id}/testcases`, { data: { testcaseIds } });

    const executions = await (await api.get(`/api/cycles/${cycle.id}/executions`)).json();
    for (let i = 0; i < statuses.length; i++) {
      if (statuses[i] === "Untested") continue;
      await api.patch(`/api/cycles/${cycle.id}/executions/${executions[i].id}`, { data: { status: statuses[i] } });
    }
  }

  return { cycleId: cycle.id as string, testcaseIds };
}

async function cleanUpRun(api: APIRequestContext, cycleId: string, testcaseIds: string[]) {
  await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
  if (testcaseIds.length > 0) {
    await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
      data: { testcaseIds },
      failOnStatusCode: false,
    });
  }
}

/** The Test Runs list card for one run, found by the link to its details page. */
function runCard(page: Page, cycleId: string): Locator {
  return page.locator(`a[href$="/cycles/${cycleId}"]`).locator("xpath=ancestor::div[contains(@class,'p-0')]").first();
}

/** The value of a summary StatTile ("Total Runs", "Pass Rate", "Open Failures", ...) by its label. */
function statTileValue(page: Page, label: string): Locator {
  return page.getByText(label, { exact: true }).locator("xpath=following-sibling::div[1]");
}

/** The value span of a StatPill on the Test Run Details page, by its label. */
function statPillValue(page: Page, label: string): Locator {
  return page
    .locator("section", { hasText: "Skipped" })
    .first()
    .getByText(label, { exact: true })
    .locator("xpath=following-sibling::span[1]");
}

/**
 * The Execution Progress / Pass Rate value on the Test Run Details page, by its label. The two are
 * rendered as separate rows (label span, value span as its sibling) since the fix for "[Test Runs]
 * Pass Rate is Inconsistent Between Test Run Summary and Details" split what used to be one
 * conflated "X% pass rate" line into these two distinct metrics.
 */
function runMetricValue(page: Page, label: "Execution Progress" | "Pass Rate"): Locator {
  return page.getByText(label, { exact: true }).locator("xpath=following-sibling::span[1]");
}

test.describe("Test Runs — Pass Rate and Skipped consistency", () => {
  test("the Run Details page reports Pass Rate and Execution Progress as two distinct numbers", { tag: '@tesbo.testId("TES-TC-1329")' }, async ({
    page,
  }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    /*
     * Reproduces "[Test Runs] Pass Rate is Inconsistent Between Test Run Summary and Details":
     * this run's Test Run Details page used to read Passed/Total = 5/25 = 20%, while a Test Plan
     * built on the same run read Passed/(Passed+Failed+Blocked) = 5/15 = 33%. Pass Rate is now
     * always the second formula everywhere, and Execution Progress — (Passed+Failed+Blocked+
     * Skipped)/Total = 20/25 = 80% — is its own, separately labelled number rather than being
     * folded into "pass rate".
     */
    const statuses = [
      ...Array(5).fill("Passed"),
      ...Array(5).fill("Failed"),
      ...Array(5).fill("Blocked"),
      ...Array(5).fill("Skipped"),
      ...Array(5).fill("Untested"),
    ];
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E PassRate Mixed", statuses);

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles`);
      const card = runCard(page, cycleId);
      await expect(card).toBeVisible();
      await expect(card).toContainText("5 passed");
      await expect(card).toContainText("5 failed");
      await expect(card).toContainText("5 blocked");
      await expect(card).toContainText("5 skipped");
      await expect(card).toContainText("5 untested");
      await expect(card).toContainText("20 / 25 cases");

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await expect(statPillValue(page, "Total")).toHaveText("25");
      await expect(statPillValue(page, "Passed")).toHaveText("5");
      await expect(statPillValue(page, "Failed")).toHaveText("5");
      await expect(statPillValue(page, "Blocked")).toHaveText("5");
      await expect(statPillValue(page, "Skipped")).toHaveText("5");
      await expect(statPillValue(page, "Pending")).toHaveText("5");
      await expect(runMetricValue(page, "Execution Progress")).toHaveText("80% executed");
      await expect(runMetricValue(page, "Pass Rate")).toHaveText("33%");
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });

  test("a run where every case is Skipped shows no pass rate but full execution progress, never NaN", { tag: '@tesbo.testId("TES-TC-1330")' }, async ({
    page,
  }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const statuses = Array(5).fill("Skipped");
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E PassRate AllSkipped", statuses);

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles`);
      const card = runCard(page, cycleId);
      await expect(card).toContainText("0 passed");
      await expect(card).toContainText("5 skipped");
      await expect(card).toContainText("5 / 5 cases");

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      // Skipped is neither a pass nor a fail — nothing has settled, so Pass Rate reads "no cases
      // executed" (not 0%, which would claim every case was run and failed). Execution Progress is
      // a real 100%: every case in the run has an outcome, even though none of them settled.
      await expect(runMetricValue(page, "Execution Progress")).toHaveText("100% executed");
      await expect(page.getByText("No cases executed yet")).toBeVisible();
      await expect(statPillValue(page, "Skipped")).toHaveText("5");
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });

  test("a run with zero assigned cases renders with no breakdown row and does not break the list", { tag: '@tesbo.testId("TES-TC-1331")' }, async ({
    page,
  }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E PassRate ZeroCases", []);

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles`);
      const card = runCard(page, cycleId);
      await expect(card).toBeVisible();
      await expect(card).not.toContainText("cases");

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await expect(statPillValue(page, "Total")).toHaveText("0");
      await expect(page.getByText("No cases executed yet")).toBeVisible();
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });

  test("the summary Pass Rate tile is Passed over settled cases for the currently filtered runs, matching the Test Plan formula", { tag: '@tesbo.testId("TES-TC-1332")' }, async ({
    page,
  }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    // Freshly created cycles default to "Planning" — filtering to that status isolates this
    // fixture from any run another spec has already moved to In Progress or Completed.
    const statuses = [...Array(1).fill("Passed"), ...Array(3).fill("Untested")];
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E PassRate Scope", statuses);

    try {
      await page.goto(`/projects/${ctx.projectId}/cycles`);
      await page.getByRole("button", { name: "Planning" }).click();
      await expect(runCard(page, cycleId)).toBeVisible();

      // Computed from a live snapshot of exactly the runs the "Planning" filter shows, taken
      // right after the page's own data has settled, so the expected value tracks whatever else
      // is concurrently Planning in this shared project rather than assuming this fixture is the
      // only one — the point being tested is the formula (Passed / (Passed+Failed+Blocked), the
      // same one the Test Plan page uses), not a fixed number.
      const runs: Array<{ status: string; passed: number; failed: number; blocked: number }> = await (
        await api.get(`/api/projects/${ctx.projectId}/cycles`)
      ).json();
      const planningRuns = runs.filter((r) => r.status === "Planning");
      const totalPassed = planningRuns.reduce((sum, r) => sum + r.passed, 0);
      const totalFailed = planningRuns.reduce((sum, r) => sum + r.failed, 0);
      const totalBlocked = planningRuns.reduce((sum, r) => sum + r.blocked, 0);
      const settled = totalPassed + totalFailed + totalBlocked;
      const expectedPassRate = settled > 0 ? Math.round((totalPassed / settled) * 100) : null;

      await expect(statTileValue(page, "Total Runs")).toHaveText(String(planningRuns.length));
      await expect(statTileValue(page, "Pass Rate")).toHaveText(
        expectedPassRate !== null ? `${expectedPassRate}%` : "—",
      );
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });
});

/*
 * "[Test Run] Priority, Type, and Assignee filters are not available": the run's own test-case
 * table previously exposed only a Status filter. The new filters are applied entirely client-side
 * (app/(app)/projects/[id]/cycles/[cycleId]/page.tsx) against the executions this page already
 * holds in memory — the same mechanism the existing Status tabs and search box already use — so
 * there is no new API surface to cover in e2e/api/; GET /api/cycles/:cycleId/executions is
 * unchanged and its cross-tenant authorization is already covered by api/authorization.spec.ts.
 *
 * Type has no DB-level enum (VARCHAR, free text) and the "Add Test Cases" picker's own canonical
 * Type list doesn't even match the Test Cases page's list, so the run's Type filter options are
 * derived from the data actually on the run rather than a hardcoded list — TC-07/08 below pin that
 * a value outside any "canonical" list is still filterable rather than silently dropped.
 */
test.describe("Test Run — Priority/Type/Assignee filters", () => {
  let api: APIRequestContext;
  let cycleId: string;
  let testcaseIds: string[] = [];
  let executionIds: string[] = [];
  let memberId: string;
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const LEGACY_TYPE = `LegacyImportedType${stamp}`;
  const LEGACY_PRIORITY = `P9Legacy${stamp}`;
  const titles = Array.from({ length: 6 }, (_, i) => `E2E RunFilters ${stamp}-${i}`);

  test.beforeAll(async () => {
    api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const cycle = await (
      await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E RunFilters ${stamp}` } })
    ).json();
    cycleId = cycle.id;

    const members: { userId: string; name: string; email: string }[] = await (
      await api.get(`/api/projects/${ctx.projectId}/members`)
    ).json();
    memberId = members[0].userId;

    // [0] P0/Security, assigned      [1] P1/Functional, assigned    [2] P1/Functional, unassigned
    // [3] P2/Regression, unassigned  [4] legacy priority string     [5] legacy type string
    const created = await (
      await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: {
          testcases: [
            { title: titles[0], priority: "P0", type: "Security", status: "Approved" },
            { title: titles[1], priority: "P1", type: "Functional", status: "Approved" },
            { title: titles[2], priority: "P1", type: "Functional", status: "Approved" },
            { title: titles[3], priority: "P2", type: "Regression", status: "Approved" },
            { title: titles[4], priority: LEGACY_PRIORITY, type: "Functional", status: "Approved" },
            { title: titles[5], priority: "P2", type: LEGACY_TYPE, status: "Approved" },
          ],
        },
      })
    ).json();
    testcaseIds = created.created.map((c: { id: string }) => c.id);
    await api.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });

    const executions: { id: string }[] = await (await api.get(`/api/cycles/${cycleId}/executions`)).json();
    executionIds = executions.map((e) => e.id);
    await api.patch(`/api/cycles/${cycleId}/executions/${executionIds[0]}`, { data: { assigneeId: memberId } });
    await api.patch(`/api/cycles/${cycleId}/executions/${executionIds[1]}`, { data: { assigneeId: memberId } });
  });

  test.afterAll(async () => {
    if (api) {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
    await expect(page.getByTestId("run-filter-priority")).toBeVisible();
  });

  test("filtering by Priority alone narrows the table to matching rows", { tag: '@tesbo.testId("TES-TC-2001")' }, async ({ page }) => {
    await page.getByTestId("run-filter-priority").selectOption("P1");
    await expect(page.getByText(titles[1], { exact: true })).toBeVisible();
    await expect(page.getByText(titles[2], { exact: true })).toBeVisible();
    await expect(page.getByText(titles[0], { exact: true })).toHaveCount(0);
    await expect(page.getByText(titles[3], { exact: true })).toHaveCount(0);
  });

  test("filtering by Type alone narrows the table to matching rows", { tag: '@tesbo.testId("TES-TC-2002")' }, async ({ page }) => {
    await page.getByTestId("run-filter-type").selectOption("Security");
    await expect(page.getByText(titles[0], { exact: true })).toBeVisible();
    for (const i of [1, 2, 3, 4, 5]) {
      await expect(page.getByText(titles[i], { exact: true })).toHaveCount(0);
    }
  });

  test("filtering by Assignee narrows the table, including the Unassigned bucket", { tag: '@tesbo.testId("TES-TC-2003")' }, async ({ page }) => {
    await page.getByTestId("run-filter-assignee").selectOption(memberId);
    await expect(page.getByText(titles[0], { exact: true })).toBeVisible();
    await expect(page.getByText(titles[1], { exact: true })).toBeVisible();
    await expect(page.getByText(titles[2], { exact: true })).toHaveCount(0);

    await page.getByTestId("run-filter-assignee").selectOption("__unassigned__");
    await expect(page.getByText(titles[2], { exact: true })).toBeVisible();
    await expect(page.getByText(titles[3], { exact: true })).toBeVisible();
    await expect(page.getByText(titles[0], { exact: true })).toHaveCount(0);
    await expect(page.getByText(titles[1], { exact: true })).toHaveCount(0);
  });

  test("Priority, Type and Assignee combine with AND logic, and with the Status tab and search box", { tag: '@tesbo.testId("TES-TC-2004")' }, async ({ page }) => {
    // Only [1] is P1 + Functional + assigned to the member — [2] is P1/Functional but unassigned,
    // so this pins that the three filters intersect rather than union.
    await page.getByTestId("run-filter-priority").selectOption("P1");
    await page.getByTestId("run-filter-type").selectOption("Functional");
    await page.getByTestId("run-filter-assignee").selectOption(memberId);
    await expect(page.getByText(titles[1], { exact: true })).toBeVisible();
    await expect(page.getByText(titles[2], { exact: true })).toHaveCount(0);

    // Layer the pre-existing Status tab on top: [1]'s execution is still Untested, so the
    // "Failed" tab must hide it even though the three new filters still match it.
    await page.getByRole("button", { name: "Failed", exact: false }).click();
    await expect(page.getByText(titles[1], { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "All", exact: true }).click();

    // And the pre-existing search box on top of that.
    await page.getByPlaceholder("Search test cases…").fill("no-such-case-title");
    await expect(page.getByText(titles[1], { exact: true })).toHaveCount(0);
    await expect(page.getByText("No test cases match")).toBeVisible();
  });

  test("a filter combination with zero matches shows the empty state, not a broken table", { tag: '@tesbo.testId("TES-TC-2005")' }, async ({ page }) => {
    // No seeded case is both P0 and Regression.
    await page.getByTestId("run-filter-priority").selectOption("P0");
    await page.getByTestId("run-filter-type").selectOption("Regression");
    await expect(page.getByText("No test cases match")).toBeVisible();
    await expect(page.getByText("Try adjusting the filter or search query.")).toBeVisible();
    for (const title of titles) {
      await expect(page.getByText(title, { exact: true })).toHaveCount(0);
    }
  });

  test("Clear filters resets all three selects and the affordance disappears", { tag: '@tesbo.testId("TES-TC-2006")' }, async ({ page }) => {
    await page.getByTestId("run-filter-priority").selectOption("P0");
    await page.getByTestId("run-filter-type").selectOption("Security");
    await page.getByTestId("run-filter-assignee").selectOption(memberId);
    const clearButton = page.getByTestId("run-filter-clear");
    await expect(clearButton).toContainText("3");

    await clearButton.click();
    await expect(clearButton).toHaveCount(0);
    await expect(page.getByTestId("run-filter-priority")).toHaveValue("");
    await expect(page.getByTestId("run-filter-type")).toHaveValue("");
    await expect(page.getByTestId("run-filter-assignee")).toHaveValue("");
    for (const title of titles) {
      await expect(page.getByText(title, { exact: true })).toBeVisible();
    }
  });

  test("a Type value outside any canonical list is offered and filterable, not hidden", { tag: '@tesbo.testId("TES-TC-2007")' }, async ({ page }) => {
    const typeSelect = page.getByTestId("run-filter-type");
    await expect(typeSelect.locator("option", { hasText: LEGACY_TYPE })).toHaveCount(1);
    await typeSelect.selectOption(LEGACY_TYPE);
    await expect(page.getByText(titles[5], { exact: true })).toBeVisible();
    for (const i of [0, 1, 2, 3, 4]) {
      await expect(page.getByText(titles[i], { exact: true })).toHaveCount(0);
    }
  });

  test("a Priority value outside P0-P3 is offered and filterable, not hidden", { tag: '@tesbo.testId("TES-TC-2008")' }, async ({ page }) => {
    const prioritySelect = page.getByTestId("run-filter-priority");
    await expect(prioritySelect.locator("option", { hasText: LEGACY_PRIORITY })).toHaveCount(1);
    await prioritySelect.selectOption(LEGACY_PRIORITY);
    await expect(page.getByText(titles[4], { exact: true })).toBeVisible();
    for (const i of [0, 1, 2, 3, 5]) {
      await expect(page.getByText(titles[i], { exact: true })).toHaveCount(0);
    }
  });

  test("filters set on the run table do not leak into the Add Test Cases picker's own filters", { tag: '@tesbo.testId("TES-TC-2009")' }, async ({ page }) => {
    await page.getByTestId("run-filter-priority").selectOption("P0");
    await page.getByRole("button", { name: "Add Test Cases" }).click();
    await expect(page.getByText("Add Test Cases to Run")).toBeVisible();
    // The picker's own Priority select is a separate, un-testid'd <select> distinguished by its
    // own option copy ("P0 - Critical" vs. the run filter's bare "P0") — see filterPriority/
    // runFilterPriority in the page component. It must still read its own default, unaffected by
    // the run-table filter set moments earlier.
    const pickerPrioritySelect = page.locator("select:has(option:text-is('P0 - Critical'))");
    await expect(pickerPrioritySelect).toHaveValue("");
  });

  /*
   * Rapid, effectively-simultaneous filter changes: fired together via Promise.all rather than
   * awaited one at a time, so their change events can interleave at the React-state level. The
   * product code has no debounce/lock around these selects, so the only guarantee worth pinning is
   * that the UI settles on a state consistent with the LAST value of each control — never a stuck
   * or half-applied combination — and stays responsive to further input afterward.
   */
  test("rapid, interleaved filter changes settle to the final selection with no stale intermediate state", { tag: '@tesbo.testId("TES-TC-2010")' }, async ({ page }) => {
    await Promise.all([
      page.getByTestId("run-filter-priority").selectOption("P1"),
      page.getByTestId("run-filter-type").selectOption("Functional"),
      page.getByTestId("run-filter-assignee").selectOption(memberId),
    ]);

    await expect(page.getByTestId("run-filter-priority")).toHaveValue("P1");
    await expect(page.getByTestId("run-filter-type")).toHaveValue("Functional");
    await expect(page.getByTestId("run-filter-assignee")).toHaveValue(memberId);
    // Only [1] satisfies all three at once.
    await expect(page.getByText(titles[1], { exact: true })).toBeVisible();
    await expect(page.getByText(titles[2], { exact: true })).toHaveCount(0);

    // The UI is still responsive — not deadlocked — after the burst: one more change is picked up.
    await page.getByTestId("run-filter-priority").selectOption("");
    await expect(page.getByTestId("run-filter-priority")).toHaveValue("");
    // Type still matches [2] (Functional) but Assignee is still set to the member, and [2] is
    // unassigned — so it stays excluded until Assignee is cleared too, below.
    await expect(page.getByText(titles[2], { exact: true })).toHaveCount(0);

    await page.getByTestId("run-filter-assignee").selectOption("");
    await expect(page.getByText(titles[2], { exact: true })).toBeVisible();
  });
});

/*
 * Feature: sorting controls on the run table's ID, Priority and Test Case columns
 * (app/(app)/projects/[id]/cycles/[cycleId]/page.tsx's SortableColumnHeader / runSort /
 * compareExternalId / comparePriority / compareTestCaseTitle). Sorting is entirely client-side
 * over the run's full, already-loaded execution list — applied in the same `filteredExecutions`
 * memo that also drives pagination, so it covers the whole dataset and composes with the existing
 * tab/filter/search, not just the current page.
 */
test.describe("Test Run table — ID/Priority/Test Case column sort", () => {
  let api: APIRequestContext;
  let cycleId: string;
  let testcaseIds: string[] = [];
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  // The trailing digits are the numeric sort key — mirrors the ticket's own "PRO-TC-9 before
  // PRO-TC-10" example. Embedding the stamp before "-TC-<n>" keeps those trailing digits as the
  // LAST run of digits in the string, which is what compareExternalId keys off.
  const idNine = `E2E${stamp}-TC-9`;
  const idTen = `E2E${stamp}-TC-10`;
  const titleNine = `E2E Sort ID Nine ${stamp}`;
  const titleTen = `E2E Sort ID Ten ${stamp}`;
  const prioTitle = {
    P0: `E2E Sort Prio P0 ${stamp}`,
    P1: `E2E Sort Prio P1 ${stamp}`,
    P2: `E2E Sort Prio P2 ${stamp}`,
    P3: `E2E Sort Prio P3 ${stamp}`,
  };
  // Mixed case, chosen so a raw (case-sensitive, ASCII) sort gives a DIFFERENT order than the
  // required case-insensitive one: every uppercase letter sorts below every lowercase letter in
  // plain string comparison, so a naive sort would read "Mango, Zebra, apple" — only a genuinely
  // case-insensitive comparator produces the correct alphabetical "apple, Mango, Zebra".
  const tcTitle = {
    a: `apple Sort TC ${stamp}`,
    m: `Mango Sort TC ${stamp}`,
    z: `Zebra Sort TC ${stamp}`,
  };

  /** Titles from `candidates` that appear in the run table, in the DOM (i.e. on-screen row) order. */
  async function orderedTitles(page: Page, candidates: string[]): Promise<string[]> {
    const rows = await page.locator("tbody tr").all();
    const order: string[] = [];
    for (const row of rows) {
      const text = await row.innerText();
      const match = candidates.find((c) => text.includes(c));
      if (match) order.push(match);
    }
    return order;
  }

  test.beforeAll(async () => {
    api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const cycle = await (
      await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Sort ${stamp}` } })
    ).json();
    cycleId = cycle.id;

    // Bulk-create's RETURNING order is not guaranteed to match the request payload's order (see the
    // comment on bulkCreateTestCases in legacy.service.ts), so the cycle's own item order below is
    // built by looking each id up by its (unique) title rather than assuming array index alignment.
    const rows = [
      { title: titleTen, status: "Approved", externalId: idTen },
      { title: titleNine, status: "Approved", externalId: idNine },
      // Deliberately scrambled — not already in P0..P3 order — so a passing test can't be
      // accidentally explained by "existing order happens to match".
      { title: prioTitle.P2, status: "Approved", priority: "P2" },
      { title: prioTitle.P0, status: "Approved", priority: "P0" },
      { title: prioTitle.P3, status: "Approved", priority: "P3" },
      { title: prioTitle.P1, status: "Approved", priority: "P1" },
      // Deliberately not in alphabetical (or ASCII) order either, for the same reason as above.
      { title: tcTitle.z, status: "Approved" },
      { title: tcTitle.a, status: "Approved" },
      { title: tcTitle.m, status: "Approved" },
    ];
    const created: { created: { id: string; title: string }[] } = await (
      await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, { data: { testcases: rows } })
    ).json();
    testcaseIds = created.created.map((c) => c.id);
    const idByTitle = new Map(created.created.map((c) => [c.title, c.id]));
    // Added in this exact order, which is what "the existing order" (no sort selected) means below.
    const orderedIds = rows.map((r) => idByTitle.get(r.title)!);
    await api.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds: orderedIds } });
  });

  test.afterAll(async () => {
    if (api) {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
    await expect(page.getByRole("button", { name: "Sort by ID" })).toBeVisible();
  });

  test("no sort selected keeps the existing (item) order", async ({ page }) => {
    // Added as TC-10 then TC-9 (see beforeAll) — a numeric ID sort would show them the other way
    // around, so this pins that neither column is sorted by default.
    await expect.poll(() => orderedTitles(page, [titleTen, titleNine])).toEqual([titleTen, titleNine]);
  });

  test("ID sorts by the numeric portion of the external id, not string order, and toggles direction", { tag: '@tesbo.testId("TES-TC-3010")' }, async ({ page }) => {
    await page.getByRole("button", { name: "Sort by ID" }).click();
    // Ascending, numeric: TC-9 before TC-10 — a plain string sort would put "TC-10" first.
    await expect.poll(() => orderedTitles(page, [titleNine, titleTen])).toEqual([titleNine, titleTen]);
    await expect(page.getByRole("button", { name: "Sort by ID, currently ascending" })).toBeVisible();

    await page.getByRole("button", { name: "Sort by ID, currently ascending" }).click();
    await expect.poll(() => orderedTitles(page, [titleNine, titleTen])).toEqual([titleTen, titleNine]);
    await expect(page.getByRole("button", { name: "Sort by ID, currently descending" })).toBeVisible();
  });

  test("Priority sorts P0 -> P3 (the app's existing convention), and toggles direction", { tag: '@tesbo.testId("TES-TC-3011")' }, async ({ page }) => {
    const ascending = [prioTitle.P0, prioTitle.P1, prioTitle.P2, prioTitle.P3];
    await page.getByRole("button", { name: "Sort by Priority" }).click();
    await expect.poll(() => orderedTitles(page, ascending)).toEqual(ascending);

    await page.getByRole("button", { name: "Sort by Priority, currently ascending" }).click();
    await expect.poll(() => orderedTitles(page, ascending)).toEqual([...ascending].reverse());
  });

  test("Test Case sorts alphabetically by title, case-insensitively, and toggles direction", { tag: '@tesbo.testId("TES-TC-3014")' }, async ({ page }) => {
    const ascending = [tcTitle.a, tcTitle.m, tcTitle.z];
    await page.getByRole("button", { name: "Sort by Test Case" }).click();
    // "apple, Mango, Zebra" — not "Mango, Zebra, apple", which is what a case-sensitive/raw
    // comparison would produce (every uppercase letter sorts below every lowercase one otherwise).
    await expect.poll(() => orderedTitles(page, ascending)).toEqual(ascending);
    await expect(page.getByRole("button", { name: "Sort by Test Case, currently ascending" })).toBeVisible();

    await page.getByRole("button", { name: "Sort by Test Case, currently ascending" }).click();
    await expect.poll(() => orderedTitles(page, ascending)).toEqual([...ascending].reverse());
    await expect(page.getByRole("button", { name: "Sort by Test Case, currently descending" })).toBeVisible();
  });

  test("only one column sorts at a time — selecting another column replaces it", { tag: '@tesbo.testId("TES-TC-3012")' }, async ({ page }) => {
    const idSort = page.getByRole("button", { name: "Sort by ID" });
    await idSort.click();
    await expect(page.getByRole("button", { name: "Sort by ID, currently ascending" })).toBeVisible();

    // Switching to Priority drops the ID sort rather than combining with it — ID's control reads
    // as un-sorted again, and the row order now reflects Priority alone.
    await page.getByRole("button", { name: "Sort by Priority" }).click();
    await expect(page.getByRole("button", { name: "Sort by ID" })).toBeVisible();
    const prioAscending = [prioTitle.P0, prioTitle.P1, prioTitle.P2, prioTitle.P3];
    await expect.poll(() => orderedTitles(page, prioAscending)).toEqual(prioAscending);

    // And switching from Priority to Test Case behaves the same way: Priority's control reads as
    // un-sorted again, and the row order now reflects Test Case alone.
    await page.getByRole("button", { name: "Sort by Test Case" }).click();
    await expect(page.getByRole("button", { name: "Sort by Priority" })).toBeVisible();
    const tcAscending = [tcTitle.a, tcTitle.m, tcTitle.z];
    await expect.poll(() => orderedTitles(page, tcAscending)).toEqual(tcAscending);
  });

  test("the sort order is preserved after the table is narrowed by a search term", { tag: '@tesbo.testId("TES-TC-3013")' }, async ({ page }) => {
    await page.getByRole("button", { name: "Sort by Priority" }).click();
    await page.getByPlaceholder("Search test cases…").fill("E2E Sort Prio");

    const ascending = [prioTitle.P0, prioTitle.P1, prioTitle.P2, prioTitle.P3];
    await expect.poll(() => orderedTitles(page, ascending)).toEqual(ascending);
    // And the ID-only cases are correctly filtered out, not merely re-ordered to the bottom.
    await expect(page.getByText(titleNine, { exact: true })).toHaveCount(0);
    await expect(page.getByText(titleTen, { exact: true })).toHaveCount(0);
  });

  test("Test Case sort composes with a search term the same way Priority's does", { tag: '@tesbo.testId("TES-TC-3015")' }, async ({ page }) => {
    await page.getByRole("button", { name: "Sort by Test Case" }).click();
    await page.getByPlaceholder("Search test cases…").fill("Sort TC");

    const ascending = [tcTitle.a, tcTitle.m, tcTitle.z];
    await expect.poll(() => orderedTitles(page, ascending)).toEqual(ascending);
    // The ID/Priority-only cases are filtered out, not merely re-ordered to the bottom.
    await expect(page.getByText(titleNine, { exact: true })).toHaveCount(0);
    await expect(page.getByText(prioTitle.P0, { exact: true })).toHaveCount(0);
  });
});

/*
 * "Test Run shows fewer test cases than Test Case Repository": the repository screen treats a
 * selected suite as itself plus every suite nested under it (includeDescendants, see
 * loadSelectedSuiteCases in app/(app)/projects/[id]/testcases/page.tsx), but the Add Test Cases
 * picker's own suite filter matched only `tc.suiteId === filterSuiteId` — an approved case filed
 * under a CHILD suite of the one selected was silently excluded, so a suite the repository reported
 * as (for example) 170 approved cases offered only 165 in the picker. Fixed by having the picker
 * walk the already-loaded flat suite list to build the same subtree the repository's
 * includeDescendants produces server-side.
 */
test.describe("Add Test Cases picker — suite filter", () => {
  test("selecting a parent suite also offers Approved cases filed under its child suite", { tag: '@tesbo.testId("TES-TC-2013")' }, async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let cycleId = "";
    let parentSuiteId = "";
    let childSuiteId = "";
    let testcaseIds: string[] = [];
    try {
      const parentSuiteName = `E2E Picker Parent ${stamp}`;
      const parentSuite = await (
        await api.post(`/api/projects/${ctx.projectId}/suites`, { data: { name: parentSuiteName } })
      ).json();
      parentSuiteId = parentSuite.id;
      const childSuite = await (
        await api.post(`/api/projects/${ctx.projectId}/suites`, {
          data: { name: `E2E Picker Child ${stamp}`, parentId: parentSuiteId },
        })
      ).json();
      childSuiteId = childSuite.id;

      const parentCaseTitle = `E2E Picker Parent Case ${stamp}`;
      const childCaseTitle = `E2E Picker Child Case ${stamp}`;
      const created = await (
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
          data: {
            testcases: [
              { title: parentCaseTitle, status: "Approved", suiteId: parentSuiteId },
              { title: childCaseTitle, status: "Approved", suiteId: childSuiteId },
            ],
          },
        })
      ).json();
      testcaseIds = created.created.map((c: { id: string }) => c.id);

      const cycle = await (
        await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Picker Suite Filter ${stamp}` } })
      ).json();
      cycleId = cycle.id;

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await page.getByRole("button", { name: "Add Test Cases" }).click();
      await expect(page.getByText("Add Test Cases to Run")).toBeVisible();

      const suiteSelect = page.locator("select:has(option:text-is('All Suites'))");
      await suiteSelect.selectOption({ label: parentSuiteName });

      // The regression: filtering to the PARENT suite must also surface the approved case filed
      // directly under its CHILD suite, not just the parent's own case.
      await expect(page.getByText(parentCaseTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(childCaseTitle, { exact: true })).toBeVisible();
      await expect(page.getByText("0 of 2 selected", { exact: true })).toBeVisible();
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      if (testcaseIds.length > 0) {
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
          data: { testcaseIds },
          failOnStatusCode: false,
        });
      }
      if (childSuiteId) await api.delete(`/api/suites/${childSuiteId}`, { failOnStatusCode: false });
      if (parentSuiteId) await api.delete(`/api/suites/${parentSuiteId}`, { failOnStatusCode: false });
      await api.dispose();
    }
  });

  test("lists cases in ascending ID order regardless of creation order (2 before 9 before 10)", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let cycleId = "";
    let testcaseIds: string[] = [];
    try {
      const prefix = `E2E PickerOrder ${stamp}`;
      // Created out of order, and "10" < "9" lexically, so a plain string sort would also fail.
      const created = await (
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
          data: {
            testcases: [
              { title: `${prefix} ten`, status: "Approved", externalId: `ZZPO${stamp}-10` },
              { title: `${prefix} two`, status: "Approved", externalId: `ZZPO${stamp}-2` },
              { title: `${prefix} nine`, status: "Approved", externalId: `ZZPO${stamp}-9` },
            ],
          },
        })
      ).json();
      testcaseIds = created.created.map((c: { id: string }) => c.id);

      const cycle = await (
        await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Picker Order ${stamp}` } })
      ).json();
      cycleId = cycle.id;

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await page.getByRole("button", { name: "Add Test Cases" }).click();
      await expect(page.getByText("Add Test Cases to Run")).toBeVisible();
      await page.getByPlaceholder("Search by title or ID…").fill(prefix);

      await expect(page.locator("tbody tr")).toHaveCount(3);
      const titles = await page.locator("tbody tr td:nth-child(3)").allTextContents();
      expect(titles.map((t) => t.trim())).toEqual([`${prefix} two`, `${prefix} nine`, `${prefix} ten`]);
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      if (testcaseIds.length > 0) {
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
          data: { testcaseIds },
          failOnStatusCode: false,
        });
      }
      await api.dispose();
    }
  });

  test("lists only Approved cases — Draft and In Review cases are hidden, not shown disabled", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let cycleId = "";
    let testcaseIds: string[] = [];
    try {
      const approvedTitle = `E2E PickerOnlyApproved Approved ${stamp}`;
      const draftTitle = `E2E PickerOnlyApproved Draft ${stamp}`;
      const reviewTitle = `E2E PickerOnlyApproved Review ${stamp}`;
      const created = await (
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
          data: {
            testcases: [
              { title: approvedTitle, status: "Approved" },
              { title: draftTitle, status: "Draft" },
              { title: reviewTitle, status: "In Review" },
            ],
          },
        })
      ).json();
      testcaseIds = created.created.map((c: { id: string }) => c.id);

      const cycle = await (
        await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Picker Approved Only ${stamp}` } })
      ).json();
      cycleId = cycle.id;

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await page.getByRole("button", { name: "Add Test Cases" }).click();
      await expect(page.getByText("Add Test Cases to Run")).toBeVisible();

      await page.getByPlaceholder("Search by title or ID…").fill(`E2E PickerOnlyApproved`);
      await expect(page.getByText(approvedTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(draftTitle, { exact: true })).toHaveCount(0);
      await expect(page.getByText(reviewTitle, { exact: true })).toHaveCount(0);
      // The Status filter is gone — every listed case is Approved, so it would only mislead.
      await expect(page.locator("select:has(option:text-is('All Statuses'))")).toHaveCount(0);
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      if (testcaseIds.length > 0) {
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, {
          data: { testcaseIds },
          failOnStatusCode: false,
        });
      }
      await api.dispose();
    }
  });
});

test.describe("Test Run filters — concurrent updates, pagination boundary, and zero-case runs", () => {
  test("an execution reassigned by a concurrent caller is reflected correctly under the Assignee filter after reload", { tag: '@tesbo.testId("TES-TC-2011")' }, async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E RunFiltersRace", ["Untested"]);
    try {
      const members: { userId: string }[] = await (
        await api.get(`/api/projects/${ctx.projectId}/members`)
      ).json();
      const memberId = members[0].userId;
      const executionsBefore: { id: string; title: string }[] = await (
        await api.get(`/api/cycles/${cycleId}/executions`)
      ).json();
      const title = executionsBefore[0].title;

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await page.getByTestId("run-filter-assignee").selectOption("__unassigned__");
      await expect(page.getByText(title, { exact: true })).toBeVisible();

      // Simulated second tab / concurrent caller reassigning the same execution while this one
      // is filtered to "Unassigned" — the page took a single snapshot on load and does not poll.
      const executions: { id: string }[] = await (await api.get(`/api/cycles/${cycleId}/executions`)).json();
      await api.patch(`/api/cycles/${cycleId}/executions/${executions[0].id}`, { data: { assigneeId: memberId } });

      await page.reload();
      await page.getByTestId("run-filter-assignee").selectOption("__unassigned__");
      await expect(page.getByText("No test cases match")).toBeVisible();

      await page.getByTestId("run-filter-assignee").selectOption(memberId);
      await expect(page.getByText("No test cases match")).toHaveCount(0);
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });

  test("applying a filter that leaves fewer results than the current page resets to page 1", { tag: '@tesbo.testId("TES-TC-2012")' }, async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const cycle = await (
      await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E RunFiltersPage ${stamp}` } })
    ).json();
    const cycleId = cycle.id as string;
    // 11 cases at P2 (page size is 10, so this run spans two pages) plus one P1 case that lands
    // last, i.e. alone on page 2 in the default unfiltered order.
    const rows = [
      ...Array.from({ length: 11 }, (_, i) => ({ title: `E2E RunFiltersPage ${stamp}-${i}`, priority: "P2", status: "Approved" })),
      { title: `E2E RunFiltersPage ${stamp}-lone-p1`, priority: "P1", status: "Approved" },
    ];
    const created = await (
      await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, { data: { testcases: rows } })
    ).json();
    const testcaseIds: string[] = created.created.map((c: { id: string }) => c.id);
    try {
      await api.post(`/api/cycles/${cycleId}/testcases`, { data: { testcaseIds } });

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await expect(page.getByText("Page 1 of 2")).toBeVisible();
      await page.getByRole("button", { name: "Next page" }).click();
      await expect(page.getByText("Page 2 of 2")).toBeVisible();
      await expect(page.getByText(`${stamp}-lone-p1`)).toBeVisible();

      // Filtering to P1 leaves exactly one match — the page must not stay stuck on the now
      // out-of-range page 2, which would render nothing despite a real match existing.
      await page.getByTestId("run-filter-priority").selectOption("P1");
      await expect(page.getByText(`${stamp}-lone-p1`)).toBeVisible();
      await expect(page.getByText(/Page \d+ of \d+/)).toHaveCount(0); // pageCount is 1: pager hides
      await expect(page.getByText(/Showing 1.1 of 1 cases/)).toBeVisible();
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });

  test("the filter controls render without error on a run with zero test cases", { tag: '@tesbo.testId("TES-TC-2013")' }, async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E RunFiltersEmpty", []);
    try {
      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await expect(page.getByText(/No test cases added yet/)).toBeVisible();
      // The Type option list is derived from the (empty) executions array — this run has no test
      // cases, so it must render as just its "All types" default with no crash. Assignee's list is
      // the project's member roster (loaded independently of the run), so only its two fixed
      // entries are pinned, not an exact total.
      await expect(page.getByTestId("run-filter-type").locator("option")).toHaveCount(1);
      await expect(page.getByTestId("run-filter-assignee").locator("option", { hasText: "All assignees" })).toHaveCount(1);
      await expect(page.getByTestId("run-filter-assignee").locator("option", { hasText: "Unassigned" })).toHaveCount(1);
      await page.getByTestId("run-filter-priority").selectOption("P0");
      await expect(page.getByText(/No test cases added yet/)).toBeVisible();
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });
});

/*
 * Schedule Run — "Run At" must reject a past date/time and accept a future one.
 *
 * Scheduled runs themselves are not implemented server-side (see execution-ops.spec.ts's
 * EXO-A-07/08b) — the create route always answers 501 regardless of a valid body. This section is
 * scoped to what IS real today: the "Run At" field's own validation, both client-side (the form
 * must never even send a past instant) and server-side (LegacyController.validateScheduleRunAt,
 * which runs before the 501 so it cannot be bypassed by a caller skipping the form).
 */
test.describe("Schedule Run — Run At validation", () => {
  let cycleId: string;
  let cycleName: string;

  test.beforeAll(async () => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      cycleName = `E2E ScheduleRunAt ${Date.now()}`;
      const cycle = await (
        await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: cycleName } })
      ).json();
      cycleId = cycle.id;
    } finally {
      await api.dispose();
    }
  });

  test.afterAll(async () => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    try {
      await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
    } finally {
      await api.dispose();
    }
  });

  // Temporarily hidden (SHOW_SCHEDULE_BUTTON in the runs page): scheduled runs are not implemented.
  // The /cycles/schedule page itself stays reachable by URL, which the tests below rely on.
  test("the Test Runs header does not offer a Schedule link, but still offers Create Test Run", async ({ page }) => {
    await page.goto(`/projects/${ctx.projectId}/cycles`);
    await expect(page.getByRole("button", { name: "Create Test Run" }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Schedule", exact: true })).toHaveCount(0);
    await expect(page.locator(`a[href$="/cycles/schedule"]`)).toHaveCount(0);
  });

  /** The "Test Run" select isn't tied to its label via for/id, so this walks the DOM structure. */
  const testRunSelect = (page: Page) =>
    page.locator('xpath=//label[normalize-space(text())="Test Run"]/following-sibling::select');

  test("a past Run At is blocked client-side with an inline error, before any request is sent", { tag: '@tesbo.testId("TES-TC-2203")' }, async ({ page }) => {
    let scheduleRequestSent = false;
    await page.route("**/api/projects/*/cycles/schedules", async (route) => {
      if (route.request().method() === "POST") scheduleRequestSent = true;
      await route.continue();
    });

    await page.goto(`/projects/${ctx.projectId}/cycles/schedule`);
    await page.getByPlaceholder("Nightly Smoke").fill(`E2E Past Run At ${Date.now()}`);
    await testRunSelect(page).selectOption({ label: cycleName });
    // A clearly past datetime-local value — not merely a different day, to also cover "today with
    // an earlier time" would need the current clock; a full year in the past is unambiguous either way.
    await page.locator('input[type="datetime-local"]').fill("2020-01-01T00:00");
    await page.getByRole("button", { name: "Create Schedule" }).click();

    await expect(page.getByText("Date and time must be in future")).toBeVisible();
    expect(scheduleRequestSent, "a past Run At must never reach the server").toBe(false);
  });

  test("a future Run At passes client validation and reaches the server (which then 501s)", { tag: '@tesbo.testId("TES-TC-2204")' }, async ({ page }) => {
    await page.goto(`/projects/${ctx.projectId}/cycles/schedule`);
    await page.getByPlaceholder("Nightly Smoke").fill(`E2E Future Run At ${Date.now()}`);
    await testRunSelect(page).selectOption({ label: cycleName });
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const futureValue = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(future.getHours())}:${pad(future.getMinutes())}`;
    await page.locator('input[type="datetime-local"]').fill(futureValue);
    await page.getByRole("button", { name: "Create Schedule" }).click();

    // Client-side validation passes; the still-unimplemented backend is what answers, honestly.
    await expect(page.getByText("Scheduled runs are not available yet")).toBeVisible();
    await expect(page.getByText("Date and time must be in future")).toBeHidden();
  });

  test("a past Run At shows the inline error as soon as it's picked, before Create Schedule is clicked", { tag: '@tesbo.testId("TES-TC-2205")' }, async ({ page }) => {
    let scheduleRequestSent = false;
    await page.route("**/api/projects/*/cycles/schedules", async (route) => {
      if (route.request().method() === "POST") scheduleRequestSent = true;
      await route.continue();
    });

    await page.goto(`/projects/${ctx.projectId}/cycles/schedule`);
    await page.getByPlaceholder("Nightly Smoke").fill(`E2E Inline Past Run At ${Date.now()}`);
    await testRunSelect(page).selectOption({ label: cycleName });
    await page.locator('input[type="datetime-local"]').fill("2020-01-01T00:00");

    // No submit click here — the error must appear from the field's own onChange.
    await expect(page.getByText("Date and time must be in future")).toBeVisible();
    expect(scheduleRequestSent, "a past Run At must never reach the server").toBe(false);

    // Correcting to a future value clears the inline error immediately too, still without submitting.
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const futureValue = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(future.getHours())}:${pad(future.getMinutes())}`;
    await page.locator('input[type="datetime-local"]').fill(futureValue);
    await expect(page.getByText("Date and time must be in future")).toBeHidden();
    expect(scheduleRequestSent, "still no request from correcting the field alone").toBe(false);
  });
});

/*
 * Hard-delete remediation, Phase 1 ("Zyra Workflow Agents/hard-delete-remediation-progress-log.md")
 * — deleting a run through the UI drives the exact same DELETE /api/cycles/:id the API-level test
 * in api/cycles.spec.ts exercises directly, and that behavior is unchanged by this phase (design
 * point 7 of the phase-gate inspection: deleting a run must keep looking instant and identical to
 * today from the UI's point of view). This is the product-surface half of that same fix: a person
 * clicking Delete still sees the run vanish from the list, while the row underneath now survives,
 * soft-deleted, instead of being destroyed outright.
 */
test.describe("deleting a run from the UI (hard-delete remediation Phase 1)", () => {
  test("deleting a run through the runs list removes its card, and the row survives soft-deleted underneath", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const name = `E2E UI Delete Run ${Date.now()}`;
    let cycleId = "";
    try {
      const cycle = await (await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name } })).json();
      cycleId = cycle.id;

      await page.goto(`/projects/${ctx.projectId}/cycles`);
      await expect(page.getByText(name, { exact: true })).toBeVisible();

      await runCard(page, cycleId).getByTitle("Delete run").click();
      await expect(page.getByText("Delete Test Run")).toBeVisible();
      await page.getByRole("button", { name: "Delete", exact: true }).click();

      // Gone from the list — the same observable behavior as before this fix.
      await expect(page.getByText(name, { exact: true })).not.toBeVisible();

      // Database-visible: the row survived, soft-deleted, rather than vanishing outright.
      expect(
        scalar(`SELECT deleted_at IS NOT NULL FROM cycles WHERE id = ${literal(cycleId)};`),
        "the run must survive soft-deleted, not be hard-deleted",
      ).toBe("t");
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      await api.dispose();
    }
  });
});

/*
 * "Test Environment dropdown shows no options": project settings -> Test Environments saves into
 * projects.settings.testRunEnvironments, and GET /api/projects/:id hands `settings` back in whichever
 * jsonb shape it was stored in: a parsed OBJECT (written by a PATCH with an object, or by any jsonb_set
 * such as the Zyra agent config) or a JSON STRING (what the settings screen itself PATCHes). The Test
 * Runs and Test Plan create-run dropdowns only understood the string form, so every project whose
 * settings were stored as an object showed a dropdown with just "Select environment" and could never
 * create a run. Both shapes are seeded here, each in its own disposable project so the shared project's
 * settings (read by other specs) are never touched.
 */
test.describe("Test Environment dropdown: runs list and test plan", () => {
  const ENVS = [
    { name: "Staging", url: "https://staging.example.com" },
    { name: "Production", url: "https://prod.example.com" },
  ];
  let api: APIRequestContext;
  const projectIds: string[] = [];

  test.beforeAll(async () => {
    api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
  });
  test.afterAll(async () => {
    for (const id of projectIds) await api.delete(`/api/projects/${id}`, { failOnStatusCode: false });
    await api.dispose();
  });

  /** A fresh project whose settings are PATCHed as `settings` (object => stored as a jsonb object, string => jsonb string). */
  async function seedProject(settings: unknown): Promise<string> {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const created = await (await api.post("/api/projects", { data: { name: `E2E EnvDropdown ${stamp}` } })).json();
    projectIds.push(created.id);
    if (settings !== undefined) {
      const res = await api.patch(`/api/projects/${created.id}`, { data: { settings } });
      expect(res.ok()).toBeTruthy();
    }
    return created.id;
  }

  /** The create/edit run modals render without role="dialog", so find the select by its placeholder option. */
  const envSelect = (page: Page) =>
    page.locator("select").filter({ has: page.locator("option", { hasText: "Select environment" }) });
  const optionNames = async (page: Page) => (await envSelect(page).locator("option").allTextContents()).map((t) => t.trim());

  const SHAPES: Array<[string, () => unknown]> = [
    ["an object", () => ({ testRunEnvironments: ENVS })],
    ["a JSON string (as the settings screen saves it)", () => JSON.stringify({ testRunEnvironments: ENVS })],
  ];
  for (const [shape, settings] of SHAPES) {
    test(`Create Test Run lists the configured environments and persists the choice (settings stored as ${shape})`, async ({ page }) => {
      const projectId = await seedProject(settings());
      await page.goto(`/projects/${projectId}/cycles?create=1`);
      await expect(envSelect(page)).toBeVisible();
      await expect.poll(() => optionNames(page)).toEqual(["Select environment", "Staging", "Production"]);

      const runName = `E2E EnvRun ${Date.now()}`;
      await page.locator('form input[type="text"]').first().fill(runName);
      // Nothing chosen yet: the form must not be submittable.
      await expect(page.getByRole("button", { name: "Create Test Run", exact: true })).toBeDisabled();
      await envSelect(page).selectOption("Production");
      await expect(page.getByText("URL: https://prod.example.com")).toBeVisible();
      await page.getByRole("button", { name: "Create Test Run", exact: true }).click();
      await expect(page.getByText(runName, { exact: true })).toBeVisible();

      const runs: { name: string; environment: string }[] = await (await api.get(`/api/projects/${projectId}/cycles`)).json();
      expect(runs.find((r) => r.name === runName)?.environment).toBe("Production");
    });
  }

  test("with no environments configured the dropdown is empty, Create is disabled, and the hint links to the Test Environments tab", async ({ page }) => {
    const projectId = await seedProject(undefined);
    await page.goto(`/projects/${projectId}/cycles?create=1`);
    await expect.poll(() => optionNames(page)).toEqual(["Select environment"]);
    await page.locator('form input[type="text"]').first().fill("E2E EnvRun none");
    await expect(page.getByRole("button", { name: "Create Test Run", exact: true })).toBeDisabled();
    await expect(page.getByRole("link", { name: "Project settings" })).toHaveAttribute("href", /settings\?tab=testRuns/);
  });

  test("entries without a name or URL, and repeated names, are not offered", async ({ page }) => {
    const projectId = await seedProject({
      testRunEnvironments: [
        { name: "Good", url: "https://good.example.com" },
        { name: "NoUrl", url: "   " },
        { name: "  ", url: "https://blank-name.example.com" },
        { name: "Good", url: "https://dup.example.com" },
        null,
      ],
    });
    await page.goto(`/projects/${projectId}/cycles?create=1`);
    await expect.poll(() => optionNames(page)).toEqual(["Select environment", "Good"]);
  });

  test("a project whose settings carry unrelated keys (icon, zyraAgent) still lists its environments", async ({ page }) => {
    const projectId = await seedProject({ testRunEnvironments: ENVS, zyraAgent: { testcaseCount: 3 }, testcaseIdPrefix: "ENV" });
    await api.patch(`/api/projects/${projectId}`, { data: { icon: { color: "#7C5FCC", glyph: "E" } } });
    await page.goto(`/projects/${projectId}/cycles?create=1`);
    await expect.poll(() => optionNames(page)).toEqual(["Select environment", "Staging", "Production"]);
  });

  test("Edit Test Run keeps a since-removed environment selectable as (legacy) next to the current ones", async ({ page }) => {
    const projectId = await seedProject({ testRunEnvironments: ENVS });
    const name = `E2E EnvLegacy ${Date.now()}`;
    const run = await (
      await api.post(`/api/projects/${projectId}/cycles`, { data: { name, environment: "Retired" } })
    ).json();
    await page.goto(`/projects/${projectId}/cycles`);
    await runCard(page, run.id).getByTitle("Edit run").click();
    await expect.poll(() => optionNames(page)).toEqual(["Select environment", "Retired (legacy)", "Staging", "Production"]);
    await expect(envSelect(page)).toHaveValue("Retired");
    await envSelect(page).selectOption("Staging");
    await page.getByRole("button", { name: "Save Changes" }).click();
    await expect(runCard(page, run.id)).toContainText("Staging");
    const runs: { id: string; environment: string }[] = await (await api.get(`/api/projects/${projectId}/cycles`)).json();
    expect(runs.find((r) => r.id === run.id)?.environment).toBe("Staging");
  });

  test("an environment added in project settings appears in the dropdown on the next visit", async ({ page }) => {
    const projectId = await seedProject({ testRunEnvironments: [ENVS[0]] });
    await page.goto(`/projects/${projectId}/cycles?create=1`);
    await expect.poll(() => optionNames(page)).toEqual(["Select environment", "Staging"]);
    await api.patch(`/api/projects/${projectId}`, { data: { settings: { testRunEnvironments: ENVS } } });
    await page.reload();
    await expect.poll(() => optionNames(page)).toEqual(["Select environment", "Staging", "Production"]);
  });

  test("Test Plan -> Create test run offers the same environments and persists the choice", async ({ page }) => {
    const projectId = await seedProject({ testRunEnvironments: ENVS });
    const plan = await (await api.post(`/api/projects/${projectId}/plans`, { data: { name: `E2E EnvPlan ${Date.now()}` } })).json();
    await page.goto(`/projects/${projectId}/plans/${plan.id}`);
    await page.getByRole("button", { name: "Create test run" }).click();
    await expect.poll(() => optionNames(page)).toEqual(["Select environment", "Staging", "Production"]);
    // The plan form pre-selects the first environment; the user can still switch.
    await envSelect(page).selectOption("Production");
    const runName = `E2E EnvPlanRun ${Date.now()}`;
    await page.locator('form input[type="text"]').first().fill(runName);
    await page.getByRole("button", { name: "Create Test Run", exact: true }).click();
    await expect(page.getByText(runName, { exact: true })).toBeVisible();
    const runs: { name: string; environment: string }[] = await (await api.get(`/api/projects/${projectId}/cycles`)).json();
    expect(runs.find((r) => r.name === runName)?.environment).toBe("Production");
  });

  test("Test Plan -> Create test run with no environments configured shows the hint and cannot submit", async ({ page }) => {
    const projectId = await seedProject(undefined);
    const plan = await (await api.post(`/api/projects/${projectId}/plans`, { data: { name: `E2E EnvPlanNone ${Date.now()}` } })).json();
    await page.goto(`/projects/${projectId}/plans/${plan.id}`);
    await page.getByRole("button", { name: "Create test run" }).click();
    await expect(page.getByText("No environments configured in project settings.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Create Test Run", exact: true })).toBeDisabled();
  });
});

/*
 * Test Runs list: the whole run card opens the run, not just the name and the arrow icon. The name
 * link is stretched over the card (::after), with the edit/delete controls lifted above it.
 */
test.describe("run card is one click target", () => {
  test("clicking blank space or the results row opens the run, while Edit still opens its own dialog", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E Card Click", ["Passed", "Failed", "Untested"]);
    try {
      const runUrl = new RegExp(`/projects/${ctx.projectId}/cycles/${cycleId}$`);
      const listUrl = `/projects/${ctx.projectId}/cycles`;
      await page.goto(listUrl);
      const card = runCard(page, cycleId);
      await expect(card).toContainText("1 passed");
      const box = (await card.boundingBox())!;

      // Bottom-left of the card is the progress / counts strip: nothing there was a link before.
      await card.click({ position: { x: 40, y: box.height - 12 } });
      await expect(page).toHaveURL(runUrl);

      // Right of the header row, clear of the action icons and the name.
      await page.goto(listUrl);
      await runCard(page, cycleId).click({ position: { x: (box.width * 2) / 3, y: 20 } });
      await expect(page).toHaveURL(runUrl);

      // The pencil is above the stretched link: it opens the edit form and does not navigate.
      await page.goto(listUrl);
      await runCard(page, cycleId).getByTitle("Edit run").click();
      await expect(page).toHaveURL(new RegExp(`${listUrl}$`));
      await expect(page.getByRole("button", { name: /Save/i }).first()).toBeVisible();
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });
});

// A run carried over from another tool keeps its time spent and tags, and each result keeps its step
// outcomes, earlier results and stack trace. A plain manual result must look exactly as it did.
test.describe("imported run history in the UI", () => {
  test("the runs list and the run header show time spent and tags", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E UI History", ["Passed"]);
    try {
      const tag = `ui-tag-${Date.now()}`;
      const res = await api.post(`/api/cycles/${cycleId}/history-import`, {
        data: { run: { timeSpentMs: 2 * 86_400_000 + 3 * 3_600_000, tags: [tag, "second tag"] } },
      });
      expect(res.ok(), await res.text()).toBeTruthy();

      await page.goto(`/projects/${ctx.projectId}/cycles`);
      const card = runCard(page, cycleId);
      await expect(card.getByTestId("run-time-spent")).toContainText("2d 3h");
      await expect(card.getByTestId("run-tags")).toContainText(tag);
      await expect(card.getByTestId("run-tags")).toContainText("second tag");

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await expect(page.getByTestId("run-time-spent")).toContainText("2d 3h");
      await expect(page.getByTestId("run-tags")).toContainText(tag);
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });

  test("a result's drawer shows step results, earlier results and the stack trace; a plain result shows none of it", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const { cycleId, testcaseIds } = await seedRunWithStatuses(api, "E2E UI History Drawer", ["Passed", "Passed"]);
    try {
      const rows = await (await api.get(`/api/cycles/${cycleId}/executions`)).json();
      const imported = rows.find((r: { testcaseId: string }) => r.testcaseId === testcaseIds[0]);
      const plain = rows.find((r: { testcaseId: string }) => r.testcaseId === testcaseIds[1]);
      const res = await api.post(`/api/cycles/${cycleId}/history-import`, {
        data: {
          results: [
            {
              testcaseId: testcaseIds[0],
              status: "Failed",
              executedAt: "2024-03-08T09:30:00Z",
              durationMs: 2100,
              errorStack: "TypeError: x is undefined\n    at checkout (cart.js:42:7)",
              stepResults: [
                { position: 1, status: "Passed" },
                { position: 2, status: "Failed", comment: "button missing from the page" },
              ],
              history: [{ status: "Retest", executedAt: "2024-03-08T09:00:00Z", comment: "first attempt note" }],
            },
          ],
        },
      });
      expect(res.ok(), await res.text()).toBeTruthy();

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await page.getByText(imported.title).first().click();
      const meta = page.getByTestId("result-meta");
      await expect(meta).toBeVisible();
      await expect(meta.getByText("2.1s")).toBeVisible();
      await expect(meta.getByText(/Executed 08 Mar 2024/)).toBeVisible();

      const steps = meta.getByTestId("result-step-results");
      await expect(steps).toContainText("Step 1");
      await expect(steps).toContainText("Step 2");
      await expect(steps).toContainText("button missing from the page");

      // Collapsed until asked for.
      await expect(meta.getByTestId("result-stack")).toBeHidden();
      await meta.getByText("Stack trace").click();
      await expect(meta.getByTestId("result-stack")).toContainText("at checkout (cart.js:42:7)");

      await meta.getByText(/Earlier results \(1\)/).click();
      await expect(meta.getByTestId("result-history")).toContainText("first attempt note");

      // Close the drawer, open the plain result: nothing extra.
      await page.keyboard.press("Escape");
      await page.getByText(plain.title).first().click();
      await expect(page.getByText(plain.title).first()).toBeVisible();
      await expect(page.getByTestId("result-meta")).toHaveCount(0);
    } finally {
      await cleanUpRun(api, cycleId, testcaseIds);
      await api.dispose();
    }
  });
});

/*
 * Start Date / optional Due Date on the Test Runs screen: the create and edit modals, the run card
 * and the run detail header. Each test builds its own project (with one configured environment, which
 * the create modal requires) so the list is exactly what it seeded.
 */
test.describe("Test Runs — start and due dates", () => {
  let api: APIRequestContext;
  const projectIds: string[] = [];

  test.beforeAll(async () => {
    api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
  });
  test.afterAll(async () => {
    for (const id of projectIds) await api.delete(`/api/projects/${id}`, { failOnStatusCode: false });
    await api.dispose();
  });

  async function seedProject(): Promise<string> {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const created = await (await api.post("/api/projects", { data: { name: `E2E RunDates ${stamp}` } })).json();
    projectIds.push(created.id);
    const res = await api.patch(`/api/projects/${created.id}`, {
      data: { settings: { testRunEnvironments: [{ name: "Staging", url: "https://staging.example.com" }] } },
    });
    expect(res.ok()).toBeTruthy();
    return created.id;
  }

  async function runByName(projectId: string, name: string): Promise<any | undefined> {
    return (await (await api.get(`/api/projects/${projectId}/cycles`)).json()).find((r: any) => r.name === name);
  }

  /** The create modal renders without role="dialog", so the controls are found by the ids DateRangeFields gives them. */
  const startInput = (page: Page, prefix: string) => page.locator(`#${prefix}-start-date`);
  const dueInput = (page: Page, prefix: string) => page.locator(`#${prefix}-due-date`);
  const createButton = (page: Page) => page.getByRole("button", { name: "Create Test Run", exact: true });
  const fillBasics = async (page: Page, name: string) => {
    await page.locator('form input[type="text"]').first().fill(name);
    await page.locator("select").filter({ has: page.locator("option", { hasText: "Select environment" }) }).selectOption("Staging");
  };

  test("RUN-D-U-01 the create form starts with today's date, lets a run be created with no due date, and the card says so", async ({ page }) => {
    const d = await workspaceDays(api);
    const projectId = await seedProject();
    const name = `E2E Run NoDue ${Date.now()}`;
    await page.goto(`/projects/${projectId}/cycles?create=1`);
    await expect(startInput(page, "new-run")).toHaveValue(d.today);
    await expect(dueInput(page, "new-run")).toHaveValue("");
    await fillBasics(page, name);
    await expect(createButton(page)).toBeEnabled();
    await createButton(page).click();

    const card = page.locator("div.p-0").filter({ hasText: name }).first();
    await expect(card).toBeVisible();
    await expect(card.getByTestId("due-date-value")).toHaveText("Due: No due date");
    // Persisted state, not just the toast: the API row has a start day and no due day.
    const saved = await runByName(projectId, name);
    expect({ startDate: saved.startDate, dueDate: saved.dueDate }).toEqual({ startDate: d.today, dueDate: null });
  });

  test("RUN-D-U-02 a due date before the start date shows an error, blocks Create, and clears once fixed", async ({ page }) => {
    const d = await workspaceDays(api);
    const projectId = await seedProject();
    const name = `E2E Run Inverted ${Date.now()}`;
    await page.goto(`/projects/${projectId}/cycles?create=1`);
    await fillBasics(page, name);
    await startInput(page, "new-run").fill(d.today);
    await dueInput(page, "new-run").fill(d.yesterday);
    await expect(page.getByTestId("new-run-date-error")).toHaveText(/earlier than the start date/i);
    await expect(createButton(page)).toBeDisabled();
    expect(await runByName(projectId, name), "nothing may be saved while the range is inverted").toBeUndefined();

    await dueInput(page, "new-run").fill(d.inDays(3));
    await expect(page.getByTestId("new-run-date-error")).toHaveCount(0);
    await expect(createButton(page)).toBeEnabled();
    await createButton(page).click();
    await expect.poll(async () => (await runByName(projectId, name))?.dueDate).toBe(d.inDays(3));
  });

  test("RUN-D-U-03 the Start Date is required: with it emptied Create stays disabled", async ({ page }) => {
    const projectId = await seedProject();
    await page.goto(`/projects/${projectId}/cycles?create=1`);
    await fillBasics(page, `E2E Run NoStart ${Date.now()}`);
    await startInput(page, "new-run").fill("");
    await expect(createButton(page)).toBeDisabled();
  });

  test("RUN-D-U-04 an overdue run is marked Overdue; extending its due date in the edit form removes the mark, and Clear removes the date", async ({ page }) => {
    const d = await workspaceDays(api);
    const projectId = await seedProject();
    const name = `E2E Run Overdue ${Date.now()}`;
    const run = await (await api.post(`/api/projects/${projectId}/cycles`, { data: { name, environment: "Staging", startDate: d.today } })).json();
    // The API refuses a past start, so the already-started, past-due run is seeded directly.
    backdate("cycles", run.id, d.inDays(-6), d.yesterday);
    await page.goto(`/projects/${projectId}/cycles`);
    const card = runCard(page, run.id);
    await expect(card.getByTestId("overdue-badge")).toHaveText("Overdue");
    await expect(card.getByTestId("due-date-value")).toHaveText(/Due: \d{2} \w{3} \d{4}/);

    await card.getByTitle("Edit run").click();
    await expect(dueInput(page, "edit-run")).toHaveValue(d.yesterday);
    await expect(startInput(page, "edit-run")).toHaveValue(d.inDays(-6));
    // The stored start is in the past and is not being changed: the form must not flag it or block Save.
    await expect(page.getByTestId("edit-run-start-date-error")).toHaveCount(0);
    await dueInput(page, "edit-run").fill(d.inDays(10));
    await page.getByRole("button", { name: "Save Changes" }).click();

    await expect(runCard(page, run.id).getByTestId("overdue-badge")).toHaveCount(0);
    expect((await runByName(projectId, name)).dueDate).toBe(d.inDays(10));
    expect((await runByName(projectId, name)).isOverdue).toBe(false);

    // Back to "no due date": the Clear button empties the field and the save persists the removal.
    await runCard(page, run.id).getByTitle("Edit run").click();
    await page.getByTestId("edit-run-clear-due-date").click();
    await expect(dueInput(page, "edit-run")).toHaveValue("");
    await page.getByRole("button", { name: "Save Changes" }).click();
    await expect(runCard(page, run.id).getByTestId("due-date-value")).toHaveText("Due: No due date");
    expect((await runByName(projectId, name)).dueDate).toBeNull();
  });

  test("RUN-D-U-05 the edit form refuses a due date earlier than the start date and saves nothing", async ({ page }) => {
    const d = await workspaceDays(api);
    const projectId = await seedProject();
    const name = `E2E Run EditInverted ${Date.now()}`;
    const run = await (
      await api.post(`/api/projects/${projectId}/cycles`, { data: { name, environment: "Staging", startDate: d.today, dueDate: d.inDays(5) } })
    ).json();
    await page.goto(`/projects/${projectId}/cycles`);
    await runCard(page, run.id).getByTitle("Edit run").click();
    await dueInput(page, "edit-run").fill(d.yesterday);
    await expect(page.getByTestId("edit-run-date-error")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeDisabled();
    expect((await runByName(projectId, name)).dueDate).toBe(d.inDays(5));
  });

  test("RUN-D-U-06 the run detail header shows the start date, due date and Overdue mark", async ({ page }) => {
    const d = await workspaceDays(api);
    const projectId = await seedProject();
    const run = await (
      await api.post(`/api/projects/${projectId}/cycles`, { data: { name: `E2E Run Detail ${Date.now()}`, environment: "Staging", startDate: d.today } })
    ).json();
    backdate("cycles", run.id, d.inDays(-4), d.yesterday);
    await page.goto(`/projects/${projectId}/cycles/${run.id}`);
    await expect(page.getByTestId("start-date-value")).toHaveText(/Start: \d{2} \w{3} \d{4}/);
    await expect(page.getByTestId("due-date-value")).toHaveText(/Due: \d{2} \w{3} \d{4}/);
    await expect(page.getByTestId("overdue-badge")).toBeVisible();
  });

  test("RUN-D-U-07 a start date before today is flagged, blocks Create, saves nothing, and clears once moved to today", async ({ page }) => {
    const d = await workspaceDays(api);
    const projectId = await seedProject();
    const name = `E2E Run PastStart ${Date.now()}`;
    await page.goto(`/projects/${projectId}/cycles?create=1`);
    await fillBasics(page, name);
    // The picker itself greys out earlier days; typing one in must still be caught.
    await expect(startInput(page, "new-run")).toHaveAttribute("min", d.today);
    await startInput(page, "new-run").fill(d.yesterday);
    await expect(page.getByTestId("new-run-start-date-error")).toHaveText(/start date cannot be earlier than today/i);
    await expect(createButton(page)).toBeDisabled();
    expect(await runByName(projectId, name), "nothing may be saved with a past start date").toBeUndefined();

    await startInput(page, "new-run").fill(d.today);
    await expect(page.getByTestId("new-run-start-date-error")).toHaveCount(0);
    await expect(createButton(page)).toBeEnabled();
    await createButton(page).click();
    await expect.poll(async () => (await runByName(projectId, name))?.startDate).toBe(d.today);
  });

  test("RUN-D-U-08 the edit form refuses moving a run's start to a past day and saves nothing; a future day saves", async ({ page }) => {
    const d = await workspaceDays(api);
    const projectId = await seedProject();
    const name = `E2E Run EditPastStart ${Date.now()}`;
    const run = await (await api.post(`/api/projects/${projectId}/cycles`, { data: { name, environment: "Staging", startDate: d.today } })).json();
    await page.goto(`/projects/${projectId}/cycles`);
    await runCard(page, run.id).getByTitle("Edit run").click();
    await startInput(page, "edit-run").fill(d.yesterday);
    await expect(page.getByTestId("edit-run-start-date-error")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeDisabled();
    expect((await runByName(projectId, name)).startDate).toBe(d.today);

    await startInput(page, "edit-run").fill(d.tomorrow);
    await expect(page.getByTestId("edit-run-start-date-error")).toHaveCount(0);
    await page.getByRole("button", { name: "Save Changes" }).click();
    await expect.poll(async () => (await runByName(projectId, name)).startDate).toBe(d.tomorrow);
  });
});

/*
 * Regression for the picker showing only ~75 of 421 approved cases (see api/cycles.spec.ts
 * "run picker: available test cases"): an Approved case OLDER than the newest 500 cases must still
 * be listed, and a failed load must say so with a Retry instead of "no matching test cases".
 */
test.describe("Add Test Cases picker — completeness", () => {
  test("lists an Approved case that is older than the newest 500 cases, and none of the Drafts", { tag: '@tesbo.testId("TES-TC-3031")' }, async ({ page }) => {
    test.setTimeout(240_000);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let cycleId = "";
    const testcaseIds: string[] = [];
    try {
      const oldApproved = `E2E Picker Old Approved ${stamp}`;
      const old = await (
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, { data: { testcases: [{ title: oldApproved, status: "Approved" }] } })
      ).json();
      testcaseIds.push(...old.created.map((c: { id: string }) => c.id));
      // 520 newer Drafts push the approved case out of the newest-500 window the old picker read.
      for (let batch = 0; batch < 2; batch++) {
        const drafts = await (
          await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
            data: { testcases: Array.from({ length: 260 }, (_, i) => ({ title: `E2E Picker Draft ${stamp}-${batch}-${i}`, status: "Draft" })) },
          })
        ).json();
        testcaseIds.push(...drafts.created.map((c: { id: string }) => c.id));
      }
      const cycle = await (await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Picker Complete ${stamp}` } })).json();
      cycleId = cycle.id;

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await page.getByRole("button", { name: "Add Test Cases" }).click();
      await expect(page.getByText("Add Test Cases to Run")).toBeVisible();

      await page.getByPlaceholder("Search by title or ID…").fill(oldApproved);
      await expect(page.getByText(oldApproved, { exact: true })).toBeVisible();
      await page.getByPlaceholder("Search by title or ID…").fill(`E2E Picker Draft ${stamp}`);
      await expect(page.getByText("No test cases match the current filters.")).toBeVisible();
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      if (testcaseIds.length > 0) {
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, { data: { testcaseIds }, failOnStatusCode: false });
      }
      await api.dispose();
    }
  });

  test("a failed load shows the error and a working Retry, not an empty 'all added' list", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let cycleId = "";
    let testcaseIds: string[] = [];
    try {
      const title = `E2E Picker Retry ${stamp}`;
      const created = await (
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, { data: { testcases: [{ title, status: "Approved" }] } })
      ).json();
      testcaseIds = created.created.map((c: { id: string }) => c.id);
      const cycle = await (await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Picker Retry ${stamp}` } })).json();
      cycleId = cycle.id;

      // Fail the first candidates request only; Retry must reach the real API.
      let failures = 1;
      await page.route(`**/api/cycles/${cycleId}/available-testcases`, (route) => {
        if (failures-- > 0) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
        return route.continue();
      });

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await page.getByRole("button", { name: "Add Test Cases" }).click();
      await expect(page.getByText("boom")).toBeVisible();
      await expect(page.getByText("No test cases match the current filters.")).toHaveCount(0);

      await page.getByRole("button", { name: "Retry" }).click();
      await page.getByPlaceholder("Search by title or ID…").fill(title);
      await expect(page.getByText(title, { exact: true })).toBeVisible();
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      if (testcaseIds.length > 0) {
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, { data: { testcaseIds }, failOnStatusCode: false });
      }
      await api.dispose();
    }
  });
});

/*
 * The picker pages its (complete, in-memory) candidate set with the same useListPagination /
 * ListPagination the Runs list uses. Selection must survive paging, and the header checkbox is
 * per-page while "Select all N" covers every match.
 */
test.describe("Add Test Cases picker — pagination", () => {
  const TOTAL = 60;

  async function seed(api: APIRequestContext, prefix: string): Promise<string[]> {
    const created = await (
      await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, {
        data: { testcases: Array.from({ length: TOTAL }, (_, i) => ({ title: `${prefix} ${String(i).padStart(3, "0")}`, status: "Approved" })) },
      })
    ).json();
    return created.created.map((c: { id: string }) => c.id);
  }

  async function openFiltered(page: Page, cycleId: string, prefix: string) {
    await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
    await page.getByRole("button", { name: "Add Test Cases" }).click();
    await expect(page.getByText("Add Test Cases to Run")).toBeVisible();
    await page.getByPlaceholder("Search by title or ID…").fill(prefix);
    await expect(page.getByTestId("picker-pagination-range")).toContainText(`of ${TOTAL} test cases`);
  }

  test("pages 25 at a time, honours page size, and resets to page 1 when the filter changes", { tag: '@tesbo.testId("TES-TC-3032")' }, async ({ page }) => {
    test.setTimeout(120_000);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const prefix = `E2E PickerPage ${stamp}`;
    let cycleId = "";
    let testcaseIds: string[] = [];
    try {
      testcaseIds = await seed(api, prefix);
      cycleId = (await (await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Picker Paging ${stamp}` } })).json()).id;
      await openFiltered(page, cycleId, prefix);

      const range = page.getByTestId("picker-pagination-range");
      await expect(page.locator("tbody tr")).toHaveCount(25);
      await expect(range).toContainText("1–25");
      await expect(page.getByTestId("picker-pagination-prev")).toBeDisabled();
      await expect(page.getByText(`${prefix} 000`, { exact: true })).toBeVisible();

      await page.getByTestId("picker-pagination-next").click();
      await expect(range).toContainText("26–50");
      await expect(page.getByText(`${prefix} 025`, { exact: true })).toBeVisible();
      await expect(page.getByText(`${prefix} 000`, { exact: true })).toHaveCount(0);

      // Last page holds the remainder (60 = 25 + 25 + 10) and Next is disabled there.
      await page.getByTestId("picker-pagination-next").click();
      await expect(range).toContainText("51–60");
      await expect(page.locator("tbody tr")).toHaveCount(10);
      await expect(page.getByTestId("picker-pagination-next")).toBeDisabled();

      // A bigger page size snaps back to page 1.
      await page.getByTestId("picker-pagination-size").selectOption("50");
      await expect(range).toContainText("1–50");
      await expect(page.locator("tbody tr")).toHaveCount(50);

      // Narrowing the filter while on a later page lands on page 1 of the smaller set, not an empty page.
      await page.getByTestId("picker-pagination-size").selectOption("25");
      await page.getByTestId("picker-pagination-next").click();
      await page.getByPlaceholder("Search by title or ID…").fill(`${prefix} 00`);
      await expect(range).toContainText("1–10 of 10");
      await expect(page.locator("tbody tr")).toHaveCount(10);
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      if (testcaseIds.length > 0) {
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, { data: { testcaseIds }, failOnStatusCode: false });
      }
      await api.dispose();
    }
  });

  test("selection survives paging; the header box is per-page and Select all covers every match; all 60 land in the run", { tag: '@tesbo.testId("TES-TC-3033")' }, async ({ page }) => {
    test.setTimeout(120_000);
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const prefix = `E2E PickerSel ${stamp}`;
    let cycleId = "";
    let testcaseIds: string[] = [];
    try {
      testcaseIds = await seed(api, prefix);
      cycleId = (await (await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Picker Select ${stamp}` } })).json()).id;
      await openFiltered(page, cycleId, prefix);

      // Header checkbox = this page only (25), and it persists after moving on.
      await page.getByLabel("Select all on this page").check();
      await expect(page.getByRole("button", { name: "Add 25 Cases" })).toBeVisible();
      await page.getByTestId("picker-pagination-next").click();
      await expect(page.getByLabel("Select all on this page")).not.toBeChecked();
      await expect(page.getByRole("button", { name: "Add 25 Cases" })).toBeVisible();
      await page.getByTestId("picker-pagination-prev").click();
      await expect(page.getByLabel("Select all on this page")).toBeChecked();

      // Select all matching crosses pages; toggling again clears them.
      await page.getByTestId("picker-select-all-matching").click();
      await expect(page.getByRole("button", { name: `Add ${TOTAL} Cases` })).toBeVisible();
      await page.getByTestId("picker-select-all-matching").click();
      await expect(page.getByRole("button", { name: "Add 0 Cases" })).toBeVisible();

      await page.getByTestId("picker-select-all-matching").click();
      await page.getByRole("button", { name: `Add ${TOTAL} Cases` }).click();
      await expect(page.getByText("Add Test Cases to Run")).toBeHidden();

      // Persisted: every one of the 60 is now an execution, and none is offered again.
      const executions = await (await api.get(`/api/cycles/${cycleId}/executions`)).json();
      expect(executions).toHaveLength(TOTAL);
      await page.getByRole("button", { name: "Add Test Cases" }).click();
      await page.getByPlaceholder("Search by title or ID…").fill(prefix);
      await expect(page.getByText("Every approved test case is already in this run", { exact: false }).or(page.getByText("No test cases match the current filters."))).toBeVisible();
      await expect(page.getByTestId("picker-pagination")).toHaveCount(0);
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      if (testcaseIds.length > 0) {
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, { data: { testcaseIds }, failOnStatusCode: false });
      }
      await api.dispose();
    }
  });

  test("a single page of results shows no Next/Previous trouble, and an empty result hides the footer", async ({ page }) => {
    const api = await pwRequest.newContext({ baseURL: env.apiBaseUrl, storageState: STATE_PATH });
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let cycleId = "";
    let testcaseIds: string[] = [];
    try {
      const title = `E2E PickerSingle ${stamp}`;
      const created = await (
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-create`, { data: { testcases: [{ title, status: "Approved" }] } })
      ).json();
      testcaseIds = created.created.map((c: { id: string }) => c.id);
      cycleId = (await (await api.post(`/api/projects/${ctx.projectId}/cycles`, { data: { name: `E2E Picker Single ${stamp}` } })).json()).id;

      await page.goto(`/projects/${ctx.projectId}/cycles/${cycleId}`);
      await page.getByRole("button", { name: "Add Test Cases" }).click();
      await page.getByPlaceholder("Search by title or ID…").fill(title);
      await expect(page.getByTestId("picker-pagination-range")).toContainText("1–1 of 1 test cases");
      await expect(page.getByTestId("picker-pagination-next")).toBeDisabled();
      await expect(page.getByTestId("picker-pagination-prev")).toBeDisabled();
      // Only one page: the cross-page "Select all" control is not offered.
      await expect(page.getByTestId("picker-select-all-matching")).toHaveCount(0);

      await page.getByPlaceholder("Search by title or ID…").fill(`${title} no-such-case`);
      await expect(page.getByText("No test cases match the current filters.")).toBeVisible();
      await expect(page.getByTestId("picker-pagination")).toHaveCount(0);
    } finally {
      if (cycleId) await api.delete(`/api/cycles/${cycleId}`, { failOnStatusCode: false });
      if (testcaseIds.length > 0) {
        await api.post(`/api/projects/${ctx.projectId}/testcases/bulk-delete`, { data: { testcaseIds }, failOnStatusCode: false });
      }
      await api.dispose();
    }
  });
});
