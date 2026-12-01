"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useParams } from "@/lib/routeParams";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  IconChevronDown,
  IconChevronRight,
  IconDownload,
  IconFileText,
  IconArchive,
  IconFolderOff,
  IconFolders,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconLoader2,
  IconPencil,
  IconPlus,
  IconSearch,
  IconTrash,
  IconUpload,
  IconX,
} from "@tabler/icons-react";
import {
  listTestCases,
  listSuites,
  createSuite,
  updateSuite,
  deleteSuite,
  getTestCase,
  createTestCase,
  updateTestCase,
  deleteTestCase,
  bulkUpdateTestCases,
  bulkDeleteTestCases,
  getExportUrl,
  getTemplateUrl,
  getRepositorySummary,
  listCustomFieldDefinitions,
  getCustomFieldValues,
  buildCustomFieldFiltersQueryParam,
  listBugs,
  listCustomTags,
  getTestCaseTags,
  UNASSIGNED_SUITE_ID,
  type TestCaseListItem,
  type SuiteNode,
  type RepositorySummary,
  type CustomFieldDefinition,
  type CustomFieldValue,
  type CustomFieldFilterCondition,
  type BugItem,
  type CustomTag,
  type ZyraSourceRef,
  notionPageKey,
} from "@/lib/api";
import { ZyraContextDrawer } from "@/components/agents/ZyraContextDrawer";

// Same 5-entry map as ZyraCitationsList/ZyraCitationsBadge — kept local rather than importing from
// either, which don't export it (each of those components already keeps its own local copy too).
const CONTEXT_TYPE_LABEL: Record<ContextEntry["type"], string> = {
  knowledge_document: "Knowledge base",
  knowledge_file: "Knowledge base",
  jira_ticket: "Jira",
  linear_ticket: "Linear",
  notion_page: "Notion",
  testcase: "Test case",
  bug: "Bug",
};

import { buildContextEntries, isLinkedOnlyContext, type ContextEntry } from "@/lib/testcase-context";
import { RepositoryTestCaseTable, type RepoTcSort, type RepoTcSortColumn } from "@/components/testcases/RepositoryTestCaseTable";
import { useTopBarSlots } from "@/components/TopBarSlots";
import { Breadcrumbs } from "@/components/workflows";
import {
  Button,
  CopyButton,
  Input,
  Select,
  Textarea,
  Modal,
  EmptyStateBlock,
  PageLoader,
  StatusChip,
  SeverityBadge,
  Field,
  FieldLabel,
  FieldError,
  FieldHint,
} from "@/components/ui";
import { useAppData } from "@/components/app/AppDataProvider";
import { useProjectData } from "@/components/project/ProjectDataProvider";
// Dynamically imported: a 978-line modal only ~1% of visits ever open, previously bundled into
// every load of this route regardless. Deferring it to the first "Import" click keeps it out of
// the page-switch chunk without changing when or how it renders once opened (`open` still gates
// its own visibility exactly as before; ssr:false is safe since it never renders anything at
// open=false, so there's no hydration mismatch to worry about).
const ImportTestCasesModal = dynamic(() => import("@/components/ImportTestCasesModal"), { ssr: false });
import CustomFieldsSection from "@/components/customFields/CustomFieldsSection";
import CustomTagsMultiSelect from "@/components/customTags/CustomTagsMultiSelect";
import CustomTagsFilterPopover from "@/components/customTags/CustomTagsFilterPopover";
import CustomFieldFilterPopover from "@/components/customFields/CustomFieldFilterPopover";
import { getConfiguredDefaultValue, validateCustomFieldValues } from "@/components/customFields/customFieldTypes";
import { readStoredValue, writeStoredValue } from "@/lib/storage";
import { toTsv } from "@/lib/tsv";
import { SUITE_NAME_MAX_LENGTH, validateSuiteName } from "@/lib/validation";
import { getPageCache, setPageCache } from "@/lib/pageDataCache";
import { formatDate } from "@/lib/date";

// 500 is the server's per-request ceiling (listTestCases clamps `limit`), so it is the largest
// page we can offer. Paired with "select all matching" below, a 500-case suite no longer has to
// be bulk-edited in five separate passes.
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100, 250, 500] as const;
const MAX_PAGE_SIZE = 500;
/* The bulk-edit selects' "don't touch this field" value. Empty so the API reads it as omitted. */
const BULK_NO_CHANGE = "";
const DEFAULT_PAGE_SIZE = 25;
const TESTCASE_STATUSES = ["Draft", "In Review", "Approved", "Deprecated", "Archived"];
// "Not set" is a real stored value (a case nobody has prioritised yet, e.g. one migrated from a tool
// whose priority was blank). It is last so it never reads as a rank, and sorts after P3.
const TESTCASE_PRIORITIES = ["P0", "P1", "P2", "P3", "Not set"];
const TESTCASE_TYPES = [
  "Functional", "Regression", "Smoke", "Sanity", "Integration",
  "API", "UI", "Performance", "Security",
  "Acceptance", "Usability", "Compatibility", "Exploratory", "Other",
];
const TESTCASE_AUTOMATION_TYPES = ["Automated", "Not Automated", "To Be Automated", "Can't Automate"];
/* Matches SUITE_TEXT_MAX_LENGTH in legacy.service.ts: the most a suite description / preconditions may hold. */
const SUITE_TEXT_MAX_LENGTH = 20000;
/* Create-form-only sentinel for an unselected Suite: "" is already the real "No suite" value
 * (see `suiteId || undefined` in handlePanelSubmit), so an unpicked suite needs a distinct value
 * to render as an unselected "Select" placeholder rather than pre-selecting "No suite". */
const UNSELECTED_SUITE_ID = "__unselected_suite__";
// Same vocabulary as bugs.severity (BUG_SEVERITIES in legacy.service.ts) for consistency, though the
// testcases.severity column has no CHECK constraint enforcing it — free text is stored either way.
const TESTCASE_SEVERITIES = ["Critical", "High", "Medium", "Low"];

type Step = { stepNumber?: number; action?: string; expectedResult?: string };
type PanelMode = "closed" | "edit" | "create";
type PanelTab = "overview" | "steps" | "customFields" | "bugs" | "context";
type BulkAction = "" | "delete" | "update" | "archive" | "move";

const EMPTY_STEP: Step = { stepNumber: 1, action: "", expectedResult: "" };

// The subset of state that `loadData` (the effect gating the whole page behind `loading`)
// populates — the suite-cases list, panel state, filters, and every mutation-handler field are
// deliberately excluded, since this cache exists only to make a bare revisit render instantly.
interface TestCasesPageData {
  suites: SuiteNode[];
  repoSummary: RepositorySummary | null;
  customFieldDefinitions: CustomFieldDefinition[];
  customTags: CustomTag[];
}

function normalizeTestcaseIdPrefix(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 3);
}

function parseProjectSettings(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * +delta to one suite's own testCaseCount+recursiveTestCaseCount, and to every ANCESTOR's
 * recursiveTestCaseCount only (testCaseCount is direct-children-only, per SuiteNode's own doc
 * comment — an ancestor never gains a "direct" case just because a descendant did). Mirrors
 * suiteNameMap's own visited-set cycle guard, since suites.parentId carries no write-time cycle
 * guard either.
 */
function adjustSuiteCounts(allSuites: SuiteNode[], suiteId: string, delta: number): SuiteNode[] {
  const byId = new Map(allSuites.map((s) => [s.id, s]));
  if (!byId.has(suiteId)) return allSuites;
  const ancestorIds = new Set<string>();
  const visited = new Set<string>();
  let current = byId.get(suiteId);
  current = current?.parentId ? byId.get(current.parentId) : undefined;
  while (current && !visited.has(current.id)) {
    ancestorIds.add(current.id);
    visited.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return allSuites.map((s) => {
    if (s.id === suiteId) {
      return { ...s, testCaseCount: s.testCaseCount + delta, recursiveTestCaseCount: s.recursiveTestCaseCount + delta };
    }
    if (ancestorIds.has(s.id)) {
      return { ...s, recursiveTestCaseCount: s.recursiveTestCaseCount + delta };
    }
    return s;
  });
}

/** +delta (creating the bucket at `delta` if it didn't exist and delta is positive) to one named bucket. */
function bumpBucket(
  buckets: { name: string; count: number }[],
  name: string,
  delta: number
): { name: string; count: number }[] {
  const idx = buckets.findIndex((b) => b.name === name);
  if (idx < 0) return delta > 0 ? [...buckets, { name, count: delta }] : buckets;
  return buckets.map((b, i) => (i === idx ? { ...b, count: Math.max(0, b.count + delta) } : b));
}

/**
 * The suite/repository-wide effect of one test case appearing or disappearing (delta +1/-1): the
 * created/deleted suite's own + every ancestor's rollup count, and repoSummary's total/byStatus/
 * bySuite buckets. bySuite groups on the suite's own bare `name` (COALESCE(s.name, 'Unassigned') on
 * the backend) — NOT suiteNameMap's "Parent / Child" path — so a same-named bucket is matched here
 * the identical way the backend already computes it.
 *
 * An Archived case is in none of those counts (the backend's countedTestcase rule: live and not
 * Archived), only in repoSummary.archivedTestCases — so that is all it moves.
 */
function applySingleCaseDelta(
  currentSuites: SuiteNode[],
  currentSummary: RepositorySummary | null,
  status: string,
  suiteIdForCase: string | null,
  delta: 1 | -1
): { suites: SuiteNode[]; repoSummary: RepositorySummary | null } {
  if (status === "Archived") {
    return {
      suites: currentSuites,
      repoSummary: currentSummary
        ? { ...currentSummary, archivedTestCases: Math.max(0, (currentSummary.archivedTestCases ?? 0) + delta) }
        : currentSummary,
    };
  }
  const nextSuites = suiteIdForCase ? adjustSuiteCounts(currentSuites, suiteIdForCase, delta) : currentSuites;
  if (!currentSummary) return { suites: nextSuites, repoSummary: currentSummary };
  const suiteBucketName = suiteIdForCase ? (currentSuites.find((s) => s.id === suiteIdForCase)?.name ?? "Unassigned") : "Unassigned";
  return {
    suites: nextSuites,
    repoSummary: {
      ...currentSummary,
      totalTestCases: Math.max(0, currentSummary.totalTestCases + delta),
      byStatus: bumpBucket(currentSummary.byStatus, status, delta),
      bySuite: bumpBucket(currentSummary.bySuite, suiteBucketName, delta),
    },
  };
}

/**
 * The suite/repository-wide effect of editing one existing test case's status and/or suite —
 * including archive (status → Archived) and unarchive. Modelled as the case leaving its old
 * (status, suite) and arriving at its new one, through applySingleCaseDelta, so the counted-vs-
 * Archived rule lives in one place: archiving takes the case out of the total, its suite badges and
 * bySuite and puts it in archivedTestCases, exactly as the backend now counts it; a plain status or
 * suite edit nets the total to zero.
 */
function applyTestCaseEditDelta(
  currentSuites: SuiteNode[],
  currentSummary: RepositorySummary | null,
  change: { oldStatus: string; newStatus: string; oldSuiteId: string | null; newSuiteId: string | null }
): { suites: SuiteNode[]; repoSummary: RepositorySummary | null } {
  const { oldStatus, newStatus, oldSuiteId, newSuiteId } = change;
  if (oldStatus === newStatus && oldSuiteId === newSuiteId) return { suites: currentSuites, repoSummary: currentSummary };
  const removed = applySingleCaseDelta(currentSuites, currentSummary, oldStatus, oldSuiteId, -1);
  return applySingleCaseDelta(removed.suites, removed.repoSummary, newStatus, newSuiteId, 1);
}

function statusTone(s: string) {
  if (s === "Approved") return "success" as const;
  if (s === "In Review") return "warning" as const;
  return "neutral" as const;
}

function priorityTone(p: string) {
  if (p === "P0") return "error" as const;
  if (p === "P1") return "warning" as const;
  return "neutral" as const;
}

function automationTone(a: string) {
  if (a === "Automated") return "success" as const;
  if (a === "Can't Automate") return "error" as const;
  return "neutral" as const;
}

export default function TestCasesPage() {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { currentUser } = useAppData();
  const projectId = params.id as string;
  const activeSuiteId = searchParams.get("suiteId");
  /*
   * "?suiteId=none" is the "No suites" node — the cases that belong to no suite.
   *
   * It rides the same query parameter as a real suite id so the list request, the filter chips and the
   * pagination reset all keep working unchanged. `formSuiteId` is the value the create/edit form may
   * pre-select from it: the sentinel is not a suite, so it must resolve to "no suite chosen" there
   * rather than being written to a testcase's suite_id.
   */
  const isUnfiledView = activeSuiteId === UNASSIGNED_SUITE_ID;
  const formSuiteId = isUnfiledView ? null : activeSuiteId;
  const activeJiraIssueKey = searchParams.get("jiraIssueKey") || "";
  const activeLinearIssueKey = searchParams.get("linearIssueKey") || "";
  // A Notion test case links by full page id; the chip below shows the short `notion:xxxxxxxx` label.
  const activeNotionPageId = searchParams.get("notionPageId") || "";

  // Take over the shared TopBar with this page's breadcrumb + actions (portaled below),
  // and hide the default global "Search projects" search while this page is mounted.
  const { startEl: topBarStartEl, endEl: topBarEndEl, setFilled: setTopBarFilled } = useTopBarSlots();
  useEffect(() => {
    setTopBarFilled(true);
    return () => setTopBarFilled(false);
  }, [setTopBarFilled]);

  // Filter-bar slot that the table portals its "Columns" control into, so it sits
  // inline beside the type/status/priority dropdowns instead of in its own strip.
  const [columnsSlotEl, setColumnsSlotEl] = useState<HTMLElement | null>(null);

  const { project } = useProjectData();
  const projectName = String(project.name || "");
  const defaultTestcaseIdPrefix = useMemo(
    () => normalizeTestcaseIdPrefix(String(parseProjectSettings(project.settings).testcaseIdPrefix || project.key || "TC")) || "TC",
    [project]
  );
  const cacheKey = `testcases:${projectId}`;
  const cached = getPageCache<TestCasesPageData>(cacheKey);

  const [suites, setSuites] = useState<SuiteNode[]>(cached?.suites ?? []);
  const [repoSummary, setRepoSummary] = useState<RepositorySummary | null>(cached?.repoSummary ?? null);
  const [suitePanelOpen, setSuitePanelOpen] = useState(true);
  /*
   * Holds ONE page of the rows matching the current suite/search/status/priority/type/automation/
   * jira/customField filters, already sorted by the server. Paging and the ID/title/priority sort
   * are server-side (limit/offset/sortBy on GET .../testcases), so a project with thousands of
   * cases is fully reachable and a first load only carries `pageSize` rows. Every page flip, sort
   * click and filter change is therefore a round trip; the previous rows stay on screen (with the
   * "Updating…" pill) until the new page lands.
   */
  const [suiteCases, setSuiteCases] = useState<TestCaseListItem[]>([]);
  const [suiteCasesTotal, setSuiteCasesTotal] = useState(0);
  const [suiteCasesLoading, setSuiteCasesLoading] = useState(false);
  // Distinguishes the very first fetch (nothing to show yet, so the full-page "Loading test
  // cases..." message is the only option) from every later refetch — a filter change, mainly, now
  // that sort and pagination no longer fetch at all — where the previous rows are still valid and
  // should stay on screen instead of being torn down and replaced by that message.
  const [hasLoadedCasesOnce, setHasLoadedCasesOnce] = useState(false);
  const [suiteCasesError, setSuiteCasesError] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  // ID/Test case title/Priority column sort — null keeps the server's default (creation) order,
  // same "no sort" convention the Test Runs table's own column sort uses.
  const [suiteCasesSort, setSuiteCasesSort] = useState<RepoTcSort>(null);
  // Only the true first visit to this project's testcases repository has no cache to seed from —
  // every later visit renders the last-known suite tree/summary immediately while the effect below
  // revalidates it in the background, instead of blocking behind the spinner on every click.
  const [loading, setLoading] = useState(!cached);

  const [isAddSuiteModalOpen, setIsAddSuiteModalOpen] = useState(false);
  const [newSuiteName, setNewSuiteName] = useState("");
  const [newSuiteDescription, setNewSuiteDescription] = useState("");
  const [newSuitePreconditions, setNewSuitePreconditions] = useState("");
  const [newSuiteParentId, setNewSuiteParentId] = useState("");
  const [isCreatingSuite, setIsCreatingSuite] = useState(false);
  const [newSuiteNameError, setNewSuiteNameError] = useState("");
  const [expandedSuiteIds, setExpandedSuiteIds] = useState<Set<string>>(new Set());

  const [panelMode, setPanelMode] = useState<PanelMode>("closed");
  const [panelTab, setPanelTab] = useState<PanelTab>("overview");
  const [panelTestcaseId, setPanelTestcaseId] = useState<string | null>(null);
  const [panelLoading, setPanelLoading] = useState(false);
  const [panelSaving, setPanelSaving] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelSuccess, setPanelSuccess] = useState<string | null>(null);
  const [submitAction, setSubmitAction] = useState<"create" | "create-next">("create");

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [preconditions, setPreconditions] = useState("");
  // Read-only — never sent back on save (see updateTestCaseWithClient's COALESCE-preserves-existing
  // contract), so there's no setter used by the form itself beyond fillFormFromTestCase/resetForm.
  const [panelSourceRefs, setPanelSourceRefs] = useState<ContextEntry[]>([]);
  const [selectedSourceRef, setSelectedSourceRef] = useState<ZyraSourceRef | null>(null);
  const [postconditions, setPostconditions] = useState("");
  const [steps, setSteps] = useState<Step[]>([{ ...EMPTY_STEP }]);
  const [testData, setTestData] = useState("");
  const [estimatedDuration, setEstimatedDuration] = useState("");
  const [attachments, setAttachments] = useState("");
  const [type, setType] = useState("Functional");
  const [priority, setPriority] = useState("Not set");
  const [status, setStatus] = useState("Draft");
  const [automationStatus, setAutomationStatus] = useState("Not Automated");
  const [component, setComponent] = useState("");
  const [severity, setSeverity] = useState("");
  const [suiteId, setSuiteId] = useState("");
  const [testcaseIdPrefix, setTestcaseIdPrefix] = useState(defaultTestcaseIdPrefix);
  const [panelJiraIssueKey, setPanelJiraIssueKey] = useState("");
  const [panelJiraUrl, setPanelJiraUrl] = useState("");
  // Server-confirmed status/suite AT THE MOMENT the panel was last (re)loaded from the server —
  // distinct from the `status`/`suiteId` form fields above, which the user can change in the form
  // before saving. Used only to compute the edit-save patch's before/after delta; never touched by
  // the form controls themselves. Re-set every time fillFormFromTestCase runs (i.e. every real fetch
  // via openViewPanel), so it always reflects the latest known-persisted values.
  const [panelOriginalStatus, setPanelOriginalStatus] = useState<string | null>(null);
  const [panelOriginalSuiteId, setPanelOriginalSuiteId] = useState<string | null>(null);

  // Bugs filed against this test case (edit mode only — a case being created has none yet).
  const [panelBugs, setPanelBugs] = useState<BugItem[]>([]);

  // Custom fields (Pro plan feature): `customFieldDefinitions` is the project's active
  // definitions (used for the create form and as the base for edit-mode merging).
  // `panelCustomFields` is the edit-mode merge of definitions + this test case's stored
  // values (including archived/inactive fields that still hold a historical value).
  const [customFieldDefinitions, setCustomFieldDefinitions] = useState<CustomFieldDefinition[]>(cached?.customFieldDefinitions ?? []);
  const [panelCustomFields, setPanelCustomFields] = useState<CustomFieldValue[]>([]);
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, unknown>>({});
  const [customFieldErrors, setCustomFieldErrors] = useState<Record<string, string>>({});

  // Custom tags: `customTags` is the project's tag catalog (used for both create-mode and
  // edit-mode selection). `selectedTagIds` backs the create form; `panelTagIds` is the edit-mode
  // selection, seeded from this test case's currently assigned tags.
  const [customTags, setCustomTags] = useState<CustomTag[]>(cached?.customTags ?? []);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [panelTagIds, setPanelTagIds] = useState<string[]>([]);

  const [selectedCaseIds, setSelectedCaseIds] = useState<string[]>([]);
  const [selectAllMatchingLoading, setSelectAllMatchingLoading] = useState(false);
  const [bulkAction, setBulkAction] = useState<BulkAction>("");
  const [isBulkActionModalOpen, setIsBulkActionModalOpen] = useState(false);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkStatus, setBulkStatus] = useState("Draft");
  const [bulkPriority, setBulkPriority] = useState("P2");
  const [bulkAutomationStatus, setBulkAutomationStatus] = useState("Not Automated");
  const [bulkSeverity, setBulkSeverity] = useState("Medium");
  const [bulkTargetSuiteId, setBulkTargetSuiteId] = useState("");

  const [deleteSuiteId, setDeleteSuiteId] = useState<string | null>(null);
  const [deleteSuiteSaving, setDeleteSuiteSaving] = useState(false);

  const [isRenameSuiteModalOpen, setIsRenameSuiteModalOpen] = useState(false);
  const [renameSuiteId, setRenameSuiteId] = useState<string | null>(null);
  const [renameSuiteInputValue, setRenameSuiteInputValue] = useState("");
  const [renameSuiteDescription, setRenameSuiteDescription] = useState("");
  // Collapsed state of the suite description / preconditions dropdowns above the case table.
  const [suiteTextCollapsed, setSuiteTextCollapsed] = useState({ description: true, preconditions: true });
  const [renameSuitePreconditions, setRenameSuitePreconditions] = useState("");
  const [isRenamingSuite, setIsRenamingSuite] = useState(false);
  const [renameSuiteError, setRenameSuiteError] = useState("");

  const [suiteSearch, setSuiteSearch] = useState("");
  const [suiteStatusFilter, setSuiteStatusFilter] = useState("all");
  const [suitePriorityFilter, setSuitePriorityFilter] = useState("all");
  const [suiteTypeFilter, setSuiteTypeFilter] = useState("all");
  const [suiteAutomationFilter, setSuiteAutomationFilter] = useState("all");
  const [customFieldFilters, setCustomFieldFilters] = useState<CustomFieldFilterCondition[]>([]);
  // Custom tag ids for the toolbar's Tags filter — a case matches when it carries any of them.
  const [suiteTagFilter, setSuiteTagFilter] = useState<string[]>([]);
  // A tag deleted from the catalog can't be shown as a chip or unticked any more — drop it from the
  // filter rather than leave the list narrowed by an id the user can no longer see.
  useEffect(() => {
    const known = new Set(customTags.map((t) => t.id));
    setSuiteTagFilter((prev) => (prev.every((id) => known.has(id)) ? prev : prev.filter((id) => known.has(id))));
  }, [customTags]);
  const [debouncedSuiteSearch, setDebouncedSuiteSearch] = useState("");

  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [isImportExportMenuOpen, setIsImportExportMenuOpen] = useState(false);
  const importExportMenuRef = useRef<HTMLDivElement>(null);
  const [importToast, setImportToast] = useState<string | null>(null);

  function showImportToast(msg: string) {
    setImportToast(msg);
    setTimeout(() => setImportToast(null), 4000);
  }

  const loadData = useCallback(async () => {
    const [suiteList, summary, activeCustomFields, tags] = await Promise.all([
      listSuites(projectId),
      getRepositorySummary(projectId).catch(() => null),
      listCustomFieldDefinitions(projectId, { statuses: ["active"] }).catch(() => []),
      listCustomTags(projectId).catch(() => []),
    ]);
    const next: TestCasesPageData = {
      suites: suiteList,
      repoSummary: summary,
      customFieldDefinitions: activeCustomFields,
      customTags: tags
    };
    setPageCache(`testcases:${projectId}`, next);
    setSuites(next.suites);
    setRepoSummary(next.repoSummary);
    setCustomFieldDefinitions(next.customFieldDefinitions);
    setCustomTags(next.customTags);
  }, [projectId]);

  /**
   * Same real refetch as loadData, minus listCustomFieldDefinitions — for the two remaining sites
   * (bulk actions, suite delete) where the client can't safely compute a patch itself: a bulk
   * selection can span records never fully loaded ("select all matching" only ever has ids), and a
   * suite delete can move or remove an unknown number of test cases at once. Custom field
   * *definitions* are still dropped from the refetch even here — neither operation can change them,
   * the same reasoning already applied to every other site in this file — so this reuses whatever
   * customFieldDefinitions is already in state for the cache write instead of re-fetching it.
   */
  const loadSuitesAndSummary = useCallback(async () => {
    const [suiteList, summary] = await Promise.all([
      listSuites(projectId),
      getRepositorySummary(projectId).catch(() => null),
    ]);
    const next: TestCasesPageData = { suites: suiteList, repoSummary: summary, customFieldDefinitions, customTags };
    setPageCache(cacheKey, next);
    setSuites(next.suites);
    setRepoSummary(next.repoSummary);
  }, [projectId, customFieldDefinitions, customTags, cacheKey]);

  useEffect(() => {
    const saved = readStoredValue("tesbo_tc_suite_panel");
    if (saved === "closed") setSuitePanelOpen(false);
    if (!currentUser) {
      router.replace("/login");
      return;
    }
    const key = `testcases:${projectId}`;
    const existing = getPageCache<TestCasesPageData>(key);
    if (existing) {
      setSuites(existing.suites);
      setRepoSummary(existing.repoSummary);
      setCustomFieldDefinitions(existing.customFieldDefinitions);
      setCustomTags(existing.customTags ?? []);
      setLoading(false);
    }
    loadData().catch(() => router.replace("/projects")).finally(() => setLoading(false));
  }, [router, loadData, projectId, currentUser]);

  function toggleSuitePanel() {
    setSuitePanelOpen((prev) => {
      const next = !prev;
      writeStoredValue("tesbo_tc_suite_panel", next ? "open" : "closed");
      return next;
    });
  }

  function sortSuites(list: SuiteNode[]) {
    return [...list].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  }
  const rootSuites = useMemo(
    () => sortSuites(suites.filter((s) => !s.parentId)),
    [suites]
  );
  const childrenBySuiteId = useMemo(() => {
    const map = new Map<string, SuiteNode[]>();
    for (const s of suites) {
      if (!s.parentId) continue;
      map.set(s.parentId, [...(map.get(s.parentId) ?? []), s]);
    }
    for (const [key, list] of map) map.set(key, sortSuites(list));
    return map;
  }, [suites]);
  const selectedSuite = useMemo(
    () => suites.find((suite) => suite.id === activeSuiteId) ?? null,
    [suites, activeSuiteId]
  );
  const suiteNameMap = useMemo(() => {
    const byId = new Map(suites.map((s) => [s.id, s]));
    /*
     * Walks the FULL ancestor chain, not just one level up.
     *
     * A one-level "Parent / Child" label was enough while a suite 3+ levels deep could never show
     * up here at all (the parent-suite rollup bug meant a grandchild's case never appeared while
     * browsing an ancestor). Now that fetch is recursive, such a row is reachable through this
     * table/TSV export/suite picker for the first time — a one-level label would silently truncate
     * to "Child / Grandchild", dropping "Root /" and reading as if it belonged one level higher than
     * it actually does.
     *
     * Identical output for every suite at depth <= 2 (the only depths the tree widget itself can
     * navigate to), so this changes nothing visible for the common case — it only completes the
     * label for a depth the UI couldn't previously reach in the first place.
     *
     * `visited` guards against a cyclic parent_id chain: suites.parent_id has no write-time cycle
     * guard (createSuite/updateSuite accept any parentId unconditionally — see legacy.service.ts),
     * so this mirrors the same defensive stance the backend's recursive suite queries already take,
     * just to stop a client-side loop rather than a SQL recursion.
     */
    function pathFor(id: string): string {
      const segments: string[] = [];
      const visited = new Set<string>();
      let current = byId.get(id);
      while (current && !visited.has(current.id)) {
        segments.unshift(current.name);
        visited.add(current.id);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      return segments.join(" / ");
    }
    return new Map(suites.map((s) => [s.id, pathFor(s.id)]));
  }, [suites]);
  // The server already returned exactly this page, in order.
  const selectedSuiteCases = suiteCases;
  const selectedCaseIdSet = useMemo(() => new Set(selectedCaseIds), [selectedCaseIds]);
  const areAllCasesSelected =
    selectedSuiteCases.length > 0 && selectedSuiteCases.every((tc) => selectedCaseIdSet.has(tc.id));
  // Copy-to-clipboard only has the currently loaded page to draw from — a selection made via
  // "Select all N matching" can reach beyond it, so this is the subset of the selection (or of
  // the page, with no selection) that TSV export can actually see.
  const copyableCases =
    selectedCaseIds.length > 0 ? selectedSuiteCases.filter((tc) => selectedCaseIdSet.has(tc.id)) : selectedSuiteCases;
  const copySelectionIncomplete = selectedCaseIds.length > 0 && copyableCases.length < selectedCaseIds.length;
  const testCasesTsv = useMemo(
    () =>
      toTsv(
        ["ID", "Title", "Suite", "Priority", "Type", "Automation", "Status", "Updated"],
        copyableCases.map((tc) => [
          tc.externalId || tc.id,
          tc.title,
          (tc.suiteId && suiteNameMap.get(tc.suiteId)) || "",
          tc.priority,
          tc.type,
          tc.automationStatus,
          tc.status,
          tc.updatedAt ? formatDate(tc.updatedAt) : "",
        ])
      ),
    [copyableCases, suiteNameMap]
  );
  const copyCasesLabel = selectedCaseIds.length > 0 ? `Copy ${copyableCases.length} selected` : `Copy page (${selectedSuiteCases.length})`;
  const copyCasesTitle = selectedCaseIds.length > 0
    ? copySelectionIncomplete
      ? `Copies the ${copyableCases.length} selected test cases loaded on this page as tab-separated values, ready to paste into Excel. ${selectedCaseIds.length - copyableCases.length} more selected case(s) are on other pages and won't be included.`
      : `Copies the ${copyableCases.length} selected test cases as tab-separated values, ready to paste into Excel.`
    : `Copies the ${selectedSuiteCases.length} test cases on this page as tab-separated values, ready to paste into Excel.`;
  // Export's own row count, shown on the menu items so checking rows visibly narrows what Export
  // produces (unlike copyCasesLabel above, this is the true selection count, not capped to the
  // current page — "Select all N matching" reaches ids beyond it, and export can follow them).
  const exportCasesSuffix = selectedCaseIds.length > 0 ? ` ${selectedCaseIds.length} selected` : "";
  /*
   * The sum of the suite counts, which is NOT the size of the repository.
   *
   * Summed over rootSuites only, using each root's recursiveTestCaseCount (itself + every
   * descendant, at any depth): a root's recursive count already includes its whole subtree, so
   * summing every suite in the flat `suites` list — root and child alike — would double-count a
   * case once under its own suite and again under every ancestor above it.
   *
   * Still misses unfiled cases (a case with no suite, the create form's default, and what import
   * produces when no suite column is mapped, belongs to no suite row at all). Only ever a fallback
   * for before the summary lands — see repositoryTotalCount.
   */
  const suiteCaseCountSum = useMemo(
    () => rootSuites.reduce((sum, suite) => sum + suite.recursiveTestCaseCount, 0),
    [rootSuites]
  );
  const activeFilterCount = [
    suiteSearch.trim() !== "",
    suiteStatusFilter !== "all",
    suitePriorityFilter !== "all",
    suiteTypeFilter !== "all",
    suiteAutomationFilter !== "all",
    activeJiraIssueKey !== "",
    customFieldFilters.length > 0,
    suiteTagFilter.length > 0,
  ].filter(Boolean).length;
  const totalPages = Math.max(1, Math.ceil(suiteCasesTotal / pageSize));

  const statusCount = useCallback(
    (name: string) => repoSummary?.byStatus.find((s) => s.name === name)?.count ?? 0,
    [repoSummary]
  );
  const repoStats = repoSummary
    ? {
        total: repoSummary.totalTestCases,
        draft: statusCount("Draft"),
        inReview: statusCount("In Review"),
        approved: statusCount("Approved"),
        // Deprecated only. Archived used to be folded in, so a project with no Deprecated cases read
        // "3 DEPRECATED" — the archived ones. They are counted on their own now (archivedCaseCount).
        deprecated: statusCount("Deprecated"),
      }
    : null;

  /*
   * The repository's true size, for every counter that claims to describe the whole repository.
   *
   * repositorySummary counts every live, non-Archived case in the project (the backend's
   * countedTestcase rule — the same set the list shows), so it includes cases that belong to no
   * suite; suiteCaseCountSum cannot see those at all. Basecamp 10194323432 was reported against a
   * project where the two disagreed on screen — the sidebar said 1 while the tiles said 50 with 24
   * Draft — so the Draft tile read as invented.
   */
  const repositoryTotalCount = repoStats?.total ?? suiteCaseCountSum;
  /*
   * How many cases belong to no suite, from repositorySummary's bySuite bucket — it groups on
   * COALESCE(s.name, 'Unassigned'), so the unfiled cases are already counted there and this needs no
   * extra request. Falls back to the arithmetic when the summary has not landed yet.
   */
  /*
   * Archived cases are excluded from the list and from every count on this screen (see
   * countedTestcase on the backend), so the screen says how many exist rather than letting them
   * vanish silently. repositorySummary reports them separately as archivedTestCases.
   */
  const archivedCaseCount = repoSummary?.archivedTestCases ?? 0;
  const archivedHidden = archivedCaseCount > 0 && suiteStatusFilter !== "Archived";
  const unfiledCaseCount = useMemo(() => {
    const bucket = repoSummary?.bySuite.find((s) => s.name === "Unassigned");
    if (bucket) return bucket.count;
    return Math.max(0, repositoryTotalCount - suiteCaseCountSum);
  }, [repoSummary, repositoryTotalCount, suiteCaseCountSum]);

  useEffect(() => {
    const timeout = setTimeout(() => {
      setDebouncedSuiteSearch(suiteSearch.trim());
    }, 250);
    return () => clearTimeout(timeout);
  }, [suiteSearch]);

  useEffect(() => {
    if (!isImportExportMenuOpen) return;
    const handler = (e: MouseEvent) => {
      if (importExportMenuRef.current && !importExportMenuRef.current.contains(e.target as Node)) {
        setIsImportExportMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [isImportExportMenuOpen]);

  // Toggles the ID/Test case title/Priority column sort: the same column clicked again flips
  // direction, a different column replaces it starting at ascending — only one active sort at a
  // time, matching the Test Runs table's own toggleRunSort. A state update; loadSelectedSuiteCases
  // depends on it, so the server re-sorts and the page resets to 1.
  const toggleSuiteCasesSort = useCallback((column: RepoTcSortColumn) => {
    setSuiteCasesSort((prev) =>
      prev?.column === column ? { column, direction: prev.direction === "asc" ? "desc" : "asc" } : { column, direction: "asc" }
    );
  }, []);

  /*
   * The current page number, valid only for the filter/sort/page-size combination it was set under.
   * Storing it with that combination's key (instead of resetting it from an effect) means a filter
   * change reads as page 1 in the same render, so the list is fetched once with offset 0 — a reset
   * effect would first fire a request for the stale page and then a second one for page 1.
   */
  const suiteListKey = JSON.stringify([
    activeSuiteId,
    debouncedSuiteSearch,
    suiteStatusFilter,
    suitePriorityFilter,
    suiteTypeFilter,
    suiteAutomationFilter,
    activeJiraIssueKey,
    activeLinearIssueKey,
    activeNotionPageId,
    customFieldFilters,
    suiteTagFilter,
    pageSize,
    suiteCasesSort,
  ]);
  const [pageState, setPageState] = useState({ key: "", page: 1 });
  const suiteCasesPage = pageState.key === suiteListKey ? pageState.page : 1;
  const setSuiteCasesPage = useCallback(
    (next: number | ((prev: number) => number)) =>
      setPageState((prev) => {
        const current = prev.key === suiteListKey ? prev.page : 1;
        return { key: suiteListKey, page: Math.max(1, typeof next === "function" ? next(current) : next) };
      }),
    [suiteListKey]
  );
  // Only the newest request may write state: a slow page 2 must not land on top of a faster page 3.
  const suiteCasesRequestSeq = useRef(0);

  const loadSelectedSuiteCases = useCallback(async () => {
    const seq = ++suiteCasesRequestSeq.current;
    let followUp = false;
    setSuiteCasesLoading(true);
    setSuiteCasesError(null);
    try {
      const { list, total } = await listTestCases(projectId, {
        limit: pageSize,
        offset: (suiteCasesPage - 1) * pageSize,
        sortBy: suiteCasesSort?.column,
        sortDir: suiteCasesSort?.direction,
        suiteId: activeSuiteId ?? undefined,
        // A suite in this tree stands for itself and everything nested under it (see the
        // sidebar's recursiveTestCaseCount) — the list has to agree, or a parent suite with all
        // its cases in sub-suites shows "No test cases found" while its own badge says otherwise.
        includeDescendants: activeSuiteId ? true : undefined,
        status: suiteStatusFilter === "all" ? undefined : suiteStatusFilter,
        priority: suitePriorityFilter === "all" ? undefined : suitePriorityFilter,
        type: suiteTypeFilter === "all" ? undefined : suiteTypeFilter,
        automationStatus: suiteAutomationFilter === "all" ? undefined : suiteAutomationFilter,
        jiraIssueKey: activeJiraIssueKey || undefined,
        linearIssueKey: activeLinearIssueKey || undefined,
        notionPageId: activeNotionPageId || undefined,
        search: debouncedSuiteSearch || undefined,
        customFieldFilters: buildCustomFieldFiltersQueryParam(customFieldFilters),
        customTagIds: suiteTagFilter.length ? suiteTagFilter : undefined,
      });
      if (seq !== suiteCasesRequestSeq.current) return;
      const lastPage = Math.max(1, Math.ceil(total / pageSize));
      if (list.length === 0 && total > 0 && suiteCasesPage > lastPage) {
        // The page we asked for no longer exists (its rows were deleted or moved, here or in
        // another tab). Step back to the real last page; changing the page re-runs this load.
        followUp = true;
        setSuiteCasesPage(lastPage);
        return;
      }
      setSuiteCases(list);
      setSuiteCasesTotal(total);
    } catch (err) {
      if (seq !== suiteCasesRequestSeq.current) return;
      const message = err instanceof Error ? err.message : "Failed to load test cases.";
      setSuiteCasesError(message);
      setSuiteCases([]);
      setSuiteCasesTotal(0);
    } finally {
      if (seq === suiteCasesRequestSeq.current && !followUp) {
        setSuiteCasesLoading(false);
        setHasLoadedCasesOnce(true);
      }
    }
  }, [
    activeSuiteId,
    debouncedSuiteSearch,
    projectId,
    suitePriorityFilter,
    suiteStatusFilter,
    suiteTypeFilter,
    suiteAutomationFilter,
    activeJiraIssueKey,
    activeLinearIssueKey,
    activeNotionPageId,
    customFieldFilters,
    suiteTagFilter,
    pageSize,
    suiteCasesPage,
    suiteCasesSort,
    setSuiteCasesPage,
  ]);

  // Same suite/status/priority/type/automation/jira/linear/search/custom-field filters AND column
  // sort loadSelectedSuiteCases applies on screen, reused for the "Export" menu so
  // the downloaded file matches whatever the repository is currently showing — both which rows
  // (suite/filters) and their order (sort) — instead of always exporting the whole project in an
  // unrelated order ("[Test Cases] Exported Test Cases Lose Their Original Sequence": export used to
  // always sort by most-recently-updated regardless of what the table displayed).
  //
  // `ids: selectedCaseIds` takes over the moment anything is checked: getExportUrl treats a
  // non-empty `ids` as "export exactly these rows" and drops every filter field below, so ticking
  // rows and hitting Export exports exactly what was ticked, not the filtered set it happened to
  // be ticked from (previously the row checkboxes had no effect on Export at all — Export always
  // exported every row matching the filter panel, selected or not).
  const currentTestCaseExportFilters = useMemo(
    () => ({
      suiteId: activeSuiteId ?? undefined,
      includeDescendants: activeSuiteId ? true : undefined,
      status: suiteStatusFilter === "all" ? undefined : suiteStatusFilter,
      priority: suitePriorityFilter === "all" ? undefined : suitePriorityFilter,
      type: suiteTypeFilter === "all" ? undefined : suiteTypeFilter,
      automationStatus: suiteAutomationFilter === "all" ? undefined : suiteAutomationFilter,
      jiraIssueKey: activeJiraIssueKey || undefined,
      linearIssueKey: activeLinearIssueKey || undefined,
      notionPageId: activeNotionPageId || undefined,
      search: debouncedSuiteSearch || undefined,
      customFieldFilters: buildCustomFieldFiltersQueryParam(customFieldFilters),
      customTagIds: suiteTagFilter.length ? suiteTagFilter : undefined,
      ids: selectedCaseIds.length ? selectedCaseIds : undefined,
      sortBy: suiteCasesSort?.column,
      sortDir: suiteCasesSort?.direction,
    }),
    [
      activeSuiteId,
      suiteStatusFilter,
      suitePriorityFilter,
      suiteTypeFilter,
      suiteAutomationFilter,
      activeJiraIssueKey,
      activeLinearIssueKey,
      activeNotionPageId,
      debouncedSuiteSearch,
      customFieldFilters,
      suiteTagFilter,
      selectedCaseIds,
      suiteCasesSort,
    ]
  );

  useEffect(() => {
    void loadSelectedSuiteCases();
  }, [loadSelectedSuiteCases]);

  useEffect(() => {
    const visibleIds = new Set(selectedSuiteCases.map((tc) => tc.id));
    setSelectedCaseIds((prev) => prev.filter((id) => visibleIds.has(id)));
  }, [selectedSuiteCases]);

  function parseSteps(raw: unknown): Step[] {
    // `steps` reaches here as a genuine array for rows written by import (which never
    // double-encodes it — see ImportTestCasesModal/insertImportChunk), and as a JSON-encoded
    // string for rows written by this page's own create/edit save and by Zyra (which do
    // double-encode, to land in the shape this function used to require exclusively). Both are
    // the same data; only the wrapping differs.
    if (Array.isArray(raw)) return raw.length > 0 ? (raw as Step[]) : [{ ...EMPTY_STEP }];
    if (typeof raw !== "string") return [{ ...EMPTY_STEP }];
    try {
      const parsed = JSON.parse(raw) as Step[];
      if (!Array.isArray(parsed) || parsed.length === 0) return [{ ...EMPTY_STEP }];
      return parsed;
    } catch {
      return [{ ...EMPTY_STEP }];
    }
  }

  function fillFormFromTestCase(data: Record<string, unknown>) {
    setTitle((data.title as string) ?? "");
    setDescription((data.description as string) ?? "");
    setPreconditions((data.preconditions as string) ?? "");
    setPostconditions((data.postconditions as string) ?? "");
    setSteps(parseSteps(data.steps));
    setTestData((data.testData as string) ?? "");
    setEstimatedDuration((data.estimatedDuration as string) ?? "");
    setAttachments((data.attachments as string) ?? "");
    // Type/Priority/Automation Type/Suite are shown and re-saved exactly as stored — a blank
    // value (a case created before it was picked) stays blank rather than being coerced back to
    // "Functional"/"P2"/"Not Automated" the moment the panel is reopened. Status keeps its
    // "Draft" default: it has no unselected state on the form to begin with.
    setType((data.type as string) ?? "");
    setPriority((data.priority as string) ?? "");
    setStatus((data.status as string) ?? "Draft");
    setAutomationStatus((data.automationStatus as string) ?? "");
    setComponent((data.component as string) ?? "");
    setSeverity((data.severity as string) ?? "");
    // `formSuiteId` (the suite the list view happens to be filtered on) belongs to the CREATE
    // form's default, not this one — this always has a real fetched value, so an unfiled case
    // (data.suiteId === null) must show/stay "No suite", not silently adopt whatever suite the
    // repository view was scrolled to when Edit was opened.
    setSuiteId((data.suiteId as string) ?? "");
    setPanelJiraIssueKey((data.jiraIssueKey as string) ?? "");
    setPanelJiraUrl((data.jiraUrl as string) ?? "");
    setPanelOriginalStatus((data.status as string) ?? "Draft");
    setPanelOriginalSuiteId((data.suiteId as string) || null);
    setPanelSourceRefs(buildContextEntries(data));
  }

  function resetForm(defaultSuiteId?: string | null) {
    setTitle("");
    setDescription("");
    setPreconditions("");
    setPostconditions("");
    setSteps([{ ...EMPTY_STEP }]);
    setTestData("");
    setEstimatedDuration("");
    setAttachments("");
    setType("");
    // New cases start as "Not set", not blank and not P2: the person has not chosen one yet.
    setPriority("Not set");
    setStatus("Draft");
    setAutomationStatus("");
    setComponent("");
    setSeverity("");
    setSuiteId(defaultSuiteId ?? formSuiteId ?? UNSELECTED_SUITE_ID);
    setTestcaseIdPrefix(defaultTestcaseIdPrefix);
    setPanelJiraIssueKey("");
    setPanelJiraUrl("");
    setPanelBugs([]);
    setPanelSourceRefs([]);
    const defaults: Record<string, unknown> = {};
    for (const def of customFieldDefinitions) {
      const fallback = getConfiguredDefaultValue(def);
      if (fallback !== undefined) defaults[def.id] = fallback;
    }
    setCustomFieldValues(defaults);
    setCustomFieldErrors({});
    setPanelCustomFields([]);
    setSelectedTagIds([]);
    setPanelTagIds([]);
  }

  async function openCreatePanel() {
    setPanelError(null);
    setPanelTestcaseId(null);
    setPanelMode("create");
    setPanelTab("overview");
    resetForm(formSuiteId);
  }

  async function openCreatePanelForSuite(targetSuiteId: string) {
    setPanelError(null);
    setPanelTestcaseId(null);
    setPanelMode("create");
    setPanelTab("overview");
    resetForm(targetSuiteId);
  }

  async function openViewPanel(testcaseId: string) {
    setPanelError(null);
    setPanelLoading(true);
    setPanelTestcaseId(testcaseId);
    setPanelMode("edit");
    setPanelTab("overview");
    // Cleared up front, not just left over from whatever case (if any) was last successfully loaded.
    // fillFormFromTestCase below is the only place that sets these back to real values, so if this
    // fetch fails, panelOriginalStatus stays null instead of silently holding a PREVIOUS test case's
    // values — handlePanelSubmit's edit branch checks for exactly that null to know its computed
    // suites/repoSummary patch would be based on stale data, and falls back to a real refetch instead.
    setPanelOriginalStatus(null);
    setPanelOriginalSuiteId(null);
    setCustomFieldErrors({});
    setSelectedSourceRef(null);
    try {
      const [data, customFields, bugs, tags] = await Promise.all([
        getTestCase(projectId, testcaseId),
        getCustomFieldValues(projectId, testcaseId).catch(() => []),
        listBugs(projectId, { testcaseId }).catch(() => []),
        getTestCaseTags(projectId, testcaseId).catch(() => []),
      ]);
      fillFormFromTestCase(data);
      setPanelCustomFields(customFields);
      setCustomFieldValues(Object.fromEntries(customFields.map((f) => [f.id, f.value])));
      setPanelBugs(bugs);
      setPanelTagIds(tags.map((t) => t.id));
    } catch {
      setPanelError("Failed to load test case details.");
    } finally {
      setPanelLoading(false);
    }
  }

  function closePanel() {
    setPanelMode("closed");
    setPanelTestcaseId(null);
    setPanelError(null);
    setSelectedSourceRef(null);
  }

  function clearSuiteFilters() {
    setSuiteSearch("");
    setSuiteStatusFilter("all");
    setSuitePriorityFilter("all");
    setSuiteTypeFilter("all");
    setSuiteAutomationFilter("all");
    setCustomFieldFilters([]);
    setSuiteTagFilter([]);
    setSuiteCasesPage(1);
    if (activeJiraIssueKey) router.replace(`/projects/${projectId}/testcases`);
  }

  function addStep() {
    setSteps((prev) => [...prev, { stepNumber: prev.length + 1, action: "", expectedResult: "" }]);
  }

  function removeStep(index: number) {
    setSteps((prev) =>
      prev.filter((_, i) => i !== index).map((step, i) => ({ ...step, stepNumber: i + 1 }))
    );
  }

  function updateStep(index: number, field: keyof Step, value: string | number) {
    setSteps((prev) => prev.map((step, i) => (i === index ? { ...step, [field]: value } : step)));
  }

  // Deliberately kept present-but-unused rather than deleted: this is the pre-patch full-reload
  // implementation every one of the 9 mutation sites in this file used to call directly. Every call
  // site has since been converted to a computed patch (see applyTestCasesPatch and friends above)
  // or, for bulk actions/suite delete, to loadSuitesAndSummary(). If a patch ever turns out wrong in
  // production, restoring correctness for that one site is a one-line swap back to `refreshData()`
  // — a much faster and safer revert than reconstructing this function from git history under
  // incident pressure. Safe to delete once these patches have been running correctly for a while.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async function refreshData() {
    await loadData();
    await loadSelectedSuiteCases();
  }

  /**
   * Patches suites/repoSummary in both component state and pageDataCache in one call, so a revisit
   * to this page later in the same SPA session doesn't render pre-mutation data — setPageCache is
   * otherwise only ever called from inside loadData(), so a patch that updated state without also
   * updating the cache would silently reintroduce the exact staleness the cache exists to prevent.
   * Omit a field to leave it untouched (both in state and in what's written back to the cache).
   */
  function applyTestCasesPatch(patch: { suites?: SuiteNode[]; repoSummary?: RepositorySummary | null }) {
    const nextSuites = patch.suites ?? suites;
    const nextRepoSummary = patch.repoSummary !== undefined ? patch.repoSummary : repoSummary;
    if (patch.suites) setSuites(nextSuites);
    if (patch.repoSummary !== undefined) setRepoSummary(nextRepoSummary);
    setPageCache(cacheKey, { suites: nextSuites, repoSummary: nextRepoSummary, customFieldDefinitions, customTags });
  }

  function toggleCaseSelection(testcaseId: string) {
    setSelectedCaseIds((prev) =>
      prev.includes(testcaseId) ? prev.filter((id) => id !== testcaseId) : [...prev, testcaseId]
    );
  }

  function toggleSelectAllCases() {
    if (areAllCasesSelected) {
      setSelectedCaseIds([]);
      return;
    }
    setSelectedCaseIds(selectedSuiteCases.map((tc) => tc.id));
  }

  // Selects every case matching the current filters, not just the ones on screen. The header
  // checkbox can only reach the loaded page, which is why bulk-editing a large suite used to
  // mean repeating the operation once per page.
  async function selectAllMatchingCases() {
    if (selectAllMatchingLoading) return;
    setSelectAllMatchingLoading(true);
    setSuiteCasesError(null);
    try {
      const ids: string[] = [];
      for (let offset = 0; offset < suiteCasesTotal; offset += MAX_PAGE_SIZE) {
        const { list } = await listTestCases(projectId, {
          limit: MAX_PAGE_SIZE,
          offset,
          suiteId: activeSuiteId ?? undefined,
          // Must match loadSelectedSuiteCases' filter exactly — suiteCasesTotal (the "Select all N
          // matching" label) is computed with this flag on, so leaving it off here under-selects: a
          // parent suite whose cases live entirely on a child would page through zero rows and select
          // nothing at all while the button claims all N were selected.
          includeDescendants: activeSuiteId ? true : undefined,
          status: suiteStatusFilter === "all" ? undefined : suiteStatusFilter,
          priority: suitePriorityFilter === "all" ? undefined : suitePriorityFilter,
          type: suiteTypeFilter === "all" ? undefined : suiteTypeFilter,
          automationStatus: suiteAutomationFilter === "all" ? undefined : suiteAutomationFilter,
          jiraIssueKey: activeJiraIssueKey || undefined,
          linearIssueKey: activeLinearIssueKey || undefined,
          notionPageId: activeNotionPageId || undefined,
          search: debouncedSuiteSearch || undefined,
          customFieldFilters: buildCustomFieldFiltersQueryParam(customFieldFilters),
          customTagIds: suiteTagFilter.length ? suiteTagFilter : undefined,
        });
        if (!list.length) break;
        ids.push(...list.map((tc) => tc.id));
      }
      setSelectedCaseIds(ids);
    } catch (err) {
      setSuiteCasesError(err instanceof Error ? err.message : "Failed to select all matching test cases.");
    } finally {
      setSelectAllMatchingLoading(false);
    }
  }

  function openBulkActionModal() {
    if (selectedCaseIds.length === 0) return;
    setBulkAction("");
    setBulkError(null);
    setBulkTargetSuiteId("");
    /*
     * "Leave unchanged", not concrete defaults.
     *
     * Basecamp 10194318194 asked "can we move Priority and Automation Type separately". Underneath the
     * ask was data loss: these three opened pre-set to Draft / P2 / Not Automated and ALL THREE were
     * always sent, so a user who only wanted to change Priority also silently reset every selected
     * case's Status to Draft and its Automation to Not Automated. On a 25-case selection that is 50
     * fields overwritten to answer one question.
     *
     * The backend already tolerates this: bulkUpdateTestCases uses COALESCE($n, column) with
     * `body.status || null`, so an empty value leaves that column alone.
     */
    setBulkStatus(BULK_NO_CHANGE);
    setBulkPriority(BULK_NO_CHANGE);
    setBulkAutomationStatus(BULK_NO_CHANGE);
    setBulkSeverity(BULK_NO_CHANGE);
    setIsBulkActionModalOpen(true);
  }

  function closeBulkActionModal() {
    if (bulkSaving) return;
    setIsBulkActionModalOpen(false);
    setBulkError(null);
    setBulkAction("");
    setBulkTargetSuiteId("");
  }

  async function handleBulkActionConfirm() {
    if (!bulkAction || selectedCaseIds.length === 0 || bulkSaving) return;
    setBulkSaving(true);
    setBulkError(null);
    try {
      if (bulkAction === "delete") {
        await bulkDeleteTestCases(projectId, { testcaseIds: selectedCaseIds });
      } else if (bulkAction === "archive") {
        await bulkUpdateTestCases(projectId, { testcaseIds: selectedCaseIds, status: "Archived" });
      } else if (bulkAction === "update") {
        // Only the fields actually chosen. Omitted keys hit COALESCE server-side and leave the column
        // as it was — see openBulkActionModal for why this matters.
        await bulkUpdateTestCases(projectId, {
          testcaseIds: selectedCaseIds,
          ...(bulkStatus !== BULK_NO_CHANGE ? { status: bulkStatus } : {}),
          ...(bulkPriority !== BULK_NO_CHANGE ? { priority: bulkPriority } : {}),
          ...(bulkAutomationStatus !== BULK_NO_CHANGE ? { automationStatus: bulkAutomationStatus } : {}),
          ...(bulkSeverity !== BULK_NO_CHANGE ? { severity: bulkSeverity } : {}),
        });
      } else if (bulkAction === "move") {
        // An empty target used to become `undefined`, which the API COALESCE'd back to each case's
        // existing suite — so "Unassigned (no suite)" reported success and moved nothing (Basecamp
        // 10194174342). UNASSIGNED_SUITE_ID is the explicit "clear it" value the API now understands.
        await bulkUpdateTestCases(projectId, {
          testcaseIds: selectedCaseIds,
          suiteId: bulkTargetSuiteId || UNASSIGNED_SUITE_ID,
        });
      }
      const refreshPanelTestcaseId = panelTestcaseId && selectedCaseIdSet.has(panelTestcaseId) ? panelTestcaseId : null;
      // Kept as a real refetch, deliberately: a bulk selection can include records never fully
      // loaded (selectAllMatchingCases only ever accumulates ids), so their prior status/suite isn't
      // known here and can't be safely patched — only the now-redundant customFieldDefinitions
      // refetch is dropped (bulk actions never touch field definitions).
      await loadSuitesAndSummary();
      await loadSelectedSuiteCases();
      if (bulkAction === "delete" && refreshPanelTestcaseId) {
        closePanel();
      } else if (refreshPanelTestcaseId) {
        await openViewPanel(refreshPanelTestcaseId);
      }
      setSelectedCaseIds([]);
      setIsBulkActionModalOpen(false);
      setBulkAction("");
      setBulkTargetSuiteId("");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to apply bulk action.";
      setBulkError(message);
    } finally {
      setBulkSaving(false);
    }
  }

  function openAddSuiteModal(parentId?: string) {
    setNewSuiteName("");
    setNewSuiteDescription("");
    setNewSuitePreconditions("");
    setNewSuiteParentId(parentId ?? "");
    setNewSuiteNameError("");
    setIsAddSuiteModalOpen(true);
  }

  function toggleSuiteExpanded(id: string) {
    setExpandedSuiteIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleCreateSuite() {
    if (isCreatingSuite) return;
    const nameError = validateSuiteName(newSuiteName);
    if (nameError) {
      setNewSuiteNameError(nameError);
      return;
    }
    setIsCreatingSuite(true);
    setNewSuiteNameError("");
    try {
      const created = await createSuite(projectId, {
        name: newSuiteName.trim(),
        description: newSuiteDescription.trim(),
        preconditions: newSuitePreconditions.trim(),
        parentId: newSuiteParentId || undefined,
      });
      if (created.parentId) setExpandedSuiteIds((prev) => new Set(prev).add(created.parentId as string));
      setNewSuiteName("");
      setNewSuiteDescription("");
      setNewSuitePreconditions("");
      setNewSuiteParentId("");
      setIsAddSuiteModalOpen(false);
      // A new suite starts empty (testCaseCount/recursiveTestCaseCount both 0, guaranteed by the
      // backend for a just-created row), so appending it changes no ancestor's rollup count and
      // affects no repoSummary bucket — a full reload bought nothing here beyond this one row.
      applyTestCasesPatch({ suites: [...suites, created] });
      // Open the new suite, the same navigation a click on its tree node makes: the case list is
      // keyed on ?suiteId, so this also loads its (empty) cases. Only reached on success, so a
      // failed create never points the view at a suite that does not exist.
      router.push(`/projects/${projectId}/testcases?suiteId=${created.id}`);
    } catch (err) {
      setNewSuiteNameError(err instanceof Error ? err.message : "Failed to create suite.");
    } finally {
      setIsCreatingSuite(false);
    }
  }

  function handleRenameSuite(suiteId: string, currentName: string) {
    const current = suites.find((suite) => suite.id === suiteId);
    setRenameSuiteId(suiteId);
    setRenameSuiteInputValue(currentName);
    setRenameSuiteDescription(current?.description ?? "");
    setRenameSuitePreconditions(current?.preconditions ?? "");
    setRenameSuiteError("");
    setIsRenameSuiteModalOpen(true);
  }

  async function handleRenameSuiteConfirm() {
    if (!renameSuiteId || isRenamingSuite) return;
    const nameError = validateSuiteName(renameSuiteInputValue);
    if (nameError) {
      setRenameSuiteError(nameError);
      return;
    }
    setIsRenamingSuite(true);
    setRenameSuiteError("");
    try {
      const trimmedName = renameSuiteInputValue.trim();
      // The backend writes parent_id verbatim (no COALESCE), so an edit that omits it would move the
      // suite to the root. Sending the current parent back keeps the suite where it is.
      const current = suites.find((suite) => suite.id === renameSuiteId);
      await updateSuite(renameSuiteId, {
        name: trimmedName,
        description: renameSuiteDescription.trim(),
        preconditions: renameSuitePreconditions.trim(),
        parentId: current?.parentId ?? null,
      });
      setIsRenameSuiteModalOpen(false);
      setRenameSuiteId(null);
      // NOT patched client-side, deliberately, unlike suite create: the backend's updateSuite writes
      // `parent_id = $3` with no COALESCE (unlike name/position), so a rename call that omits
      // parentId — which this one always does — silently reparents the suite to root server-side.
      // That's a pre-existing backend bug, out of scope here, but a client-only name patch would
      // additionally HIDE it for the rest of this SPA session (the stale local parentId keeps
      // showing the suite nested where it was, while the server now disagrees) — a real change in
      // what the user sees after a rename, which the "no behaviour change" bar for this phase
      // doesn't allow. A real listSuites() refetch keeps today's actual behavior (any such
      // reparenting is visible immediately) while still skipping the repoSummary/
      // customFieldDefinitions/paginated-list refetch a full refreshData() would also do.
      const freshSuites = await listSuites(projectId);
      applyTestCasesPatch({ suites: freshSuites });
    } catch (err) {
      setRenameSuiteError(err instanceof Error ? err.message : "Failed to rename suite.");
    } finally {
      setIsRenamingSuite(false);
    }
  }

  async function handleDeleteSuiteConfirm(mode: "deleteTestcases" | "moveToDefault") {
    if (!deleteSuiteId || deleteSuiteSaving) return;
    setDeleteSuiteSaving(true);
    try {
      await deleteSuite(deleteSuiteId, mode);
      if (activeSuiteId === deleteSuiteId) {
        router.replace(`/projects/${projectId}/testcases`);
      }
      setDeleteSuiteId(null);
      // Kept as a real refetch, deliberately: deleting a suite can move or remove an unknown number
      // of test cases (mode-dependent) across the whole subtree — not something this file can safely
      // compute. Only the redundant customFieldDefinitions refetch is dropped (a suite delete never
      // touches field definitions).
      await loadSuitesAndSummary();
      await loadSelectedSuiteCases();
    } finally {
      setDeleteSuiteSaving(false);
    }
  }

  async function handleDeletePanelTestCase() {
    if (!panelTestcaseId || panelSaving) return;
    const ok = window.confirm("Delete this test case?");
    if (!ok) return;
    setPanelSaving(true);
    setPanelError(null);
    try {
      // The last server-confirmed status/suite for this case — read from the loaded list, NOT from
      // the edit form's status/suiteId state, which could reflect an unsaved in-progress edit made
      // in the panel before Delete was clicked rather than what's actually stored.
      const deletedCase = suiteCases.find((tc) => tc.id === panelTestcaseId);
      await deleteTestCase(projectId, panelTestcaseId);
      // If the case wasn't in the loaded list (an edge case — e.g. opened via some path outside the
      // current page), its prior status/suite isn't known, so repoSummary/suites are left as-is
      // rather than guessing; they're one revisit behind until the next full page load, the same
      // bounded, self-healing drift every other patch in this file accepts.
      if (deletedCase) {
        applyTestCasesPatch(applySingleCaseDelta(suites, repoSummary, deletedCase.status, deletedCase.suiteId, -1));
      }
      await loadSelectedSuiteCases();
      closePanel();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to delete test case.";
      setPanelError(message);
    } finally {
      setPanelSaving(false);
    }
  }

  async function handleArchivePanelTestCase() {
    if (!panelTestcaseId || panelSaving) return;
    const ok = window.confirm("Archive this test case?");
    if (!ok) return;
    setPanelSaving(true);
    setPanelError(null);
    try {
      // Server-confirmed prior status (not the edit form's own status state, which could reflect an
      // unsaved dropdown change) — same reasoning as handleDeletePanelTestCase.
      const prior = suiteCases.find((tc) => tc.id === panelTestcaseId);
      await updateTestCase(projectId, panelTestcaseId, { status: "Archived" });
      // Archiving takes the case out of the total, its suite's badges and bySuite, and into
      // archivedTestCases — the backend's countedTestcase rule (see applyTestCaseEditDelta).
      if (prior?.status) {
        const suiteId = prior.suiteId ?? null;
        applyTestCasesPatch(
          applyTestCaseEditDelta(suites, repoSummary, { oldStatus: prior.status, newStatus: "Archived", oldSuiteId: suiteId, newSuiteId: suiteId })
        );
      }
      await loadSelectedSuiteCases();
      await openViewPanel(panelTestcaseId);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to archive test case.";
      setPanelError(message);
    } finally {
      setPanelSaving(false);
    }
  }

  async function handleUnarchivePanelTestCase() {
    if (!panelTestcaseId || panelSaving) return;
    setPanelSaving(true);
    setPanelError(null);
    try {
      const prior = suiteCases.find((tc) => tc.id === panelTestcaseId);
      await updateTestCase(projectId, panelTestcaseId, { status: "Draft" });
      if (prior?.status) {
        const suiteId = prior.suiteId ?? null;
        applyTestCasesPatch(
          applyTestCaseEditDelta(suites, repoSummary, { oldStatus: prior.status, newStatus: "Draft", oldSuiteId: suiteId, newSuiteId: suiteId })
        );
      }
      await loadSelectedSuiteCases();
      await openViewPanel(panelTestcaseId);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to unarchive test case.";
      setPanelError(message);
    } finally {
      setPanelSaving(false);
    }
  }

  async function handlePanelSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (panelMode !== "create" && panelMode !== "edit") return;

    // Required custom fields must be filled before the test case can be saved. Checked
    // client-side against whichever list is currently in scope — the edit-mode tab is
    // unmounted (not just hidden) when inactive, so relying on native `required` inputs
    // wouldn't catch a missing value if the user is looking at the Overview tab.
    const fieldsToValidate = panelMode === "create" ? customFieldDefinitions : panelCustomFields;
    const validationErrors = validateCustomFieldValues(fieldsToValidate, customFieldValues);
    if (Object.keys(validationErrors).length > 0) {
      setCustomFieldErrors(validationErrors);
      setPanelError("Fix the highlighted custom field errors before saving.");
      if (panelMode === "edit") setPanelTab("customFields");
      return;
    }
    setCustomFieldErrors({});

    setPanelSaving(true);
    setPanelError(null);
    setPanelSuccess(null);
    try {
      if (panelMode === "create") {
        // An untouched Suite field is still the disabled placeholder value, not a real id —
        // treat it the same as "No suite" rather than sending the placeholder to the API.
        const effectiveSuiteId = suiteId && suiteId !== UNSELECTED_SUITE_ID ? suiteId : null;
        const created = await createTestCase(projectId, {
          suiteId: effectiveSuiteId ?? undefined,
          title,
          description,
          preconditions,
          postconditions,
          steps: JSON.stringify(steps),
          testData,
          estimatedDuration,
          attachments,
          type,
          priority,
          status,
          automationStatus,
          component,
          severity,
          testcaseIdPrefix,
          customFieldValues,
          customTagIds: selectedTagIds,
        });
        setSuiteCasesPage(1);
        setSuiteSearch("");
        setDebouncedSuiteSearch("");
        setSuiteStatusFilter("all");
        setSuitePriorityFilter("all");
        setSuiteTypeFilter("all");
        setSuiteAutomationFilter("all");
        // loadData()'s customFieldDefinitions refetch is dropped — creating a testcase never changes
        // field definitions. suites/repoSummary are patched from the exact values just submitted
        // (not the create response, which only carries id/externalId/title/createdAt) rather than
        // refetched. loadSelectedSuiteCases() still runs for real: the filters above just changed,
        // so the list it fetches is genuinely different, not just "one row added" — that can't be
        // patched client-side. setSuiteCasesPage(1) above already resets the page it's sliced to.
        applyTestCasesPatch(applySingleCaseDelta(suites, repoSummary, status, effectiveSuiteId, 1));
        await loadSelectedSuiteCases();
        setPanelSuccess("Test case created successfully.");
        setTimeout(() => setPanelSuccess(null), 4000);
        if (submitAction === "create-next") {
          resetForm(effectiveSuiteId ?? activeSuiteId);
        } else {
          await openViewPanel(created.id);
        }
      } else if (panelMode === "edit" && panelTestcaseId) {
        await updateTestCase(projectId, panelTestcaseId, {
          suiteId: suiteId || undefined,
          title,
          description,
          preconditions,
          postconditions,
          steps: JSON.stringify(steps),
          testData,
          estimatedDuration,
          attachments,
          type,
          priority,
          status,
          automationStatus,
          component,
          severity,
          customFieldValues,
          customTagIds: panelTagIds,
        });
        setPanelSuccess("Test case updated successfully.");
        setTimeout(() => setPanelSuccess(null), 4000);
        // panelOriginalStatus/SuiteId are the values fillFormFromTestCase last set from a real fetch
        // (i.e. what's actually persisted before this save) — status/suiteId here are the just-
        // submitted new values. customFieldDefinitions is dropped (never changes on a testcase edit).
        // loadSelectedSuiteCases() still runs for real: this edit can change fields the CURRENT
        // filters key on (status, suite, priority, type, automation...), so which rows still match
        // isn't something this patch can safely compute — only suites/repoSummary are patched here.
        //
        // panelOriginalStatus is null whenever this open of the panel never got a confirmed-fresh
        // fetch for THIS testcaseId (openViewPanel resets it before every fetch, fillFormFromTestCase
        // is the only thing that sets it back) — e.g. the load failed after switching from a
        // different case, or raced with switching to a different case. Computing a delta from stale
        // "original" values in that situation would silently corrupt suites/repoSummary counts with
        // no self-correction, unlike every other unknown-prior-state case in this file — so this one
        // real refetch (matching pre-existing behavior for exactly this edge case) is intentional.
        if (panelOriginalStatus === null) {
          await loadSuitesAndSummary();
        } else {
          applyTestCasesPatch(
            applyTestCaseEditDelta(suites, repoSummary, {
              oldStatus: panelOriginalStatus,
              newStatus: status,
              oldSuiteId: panelOriginalSuiteId,
              newSuiteId: suiteId || null,
            })
          );
        }
        const savedTab = panelTab;
        await loadSelectedSuiteCases();
        await openViewPanel(panelTestcaseId);
        setPanelTab(savedTab);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to save test case.";
      setPanelError(message);
    } finally {
      setPanelSaving(false);
      setSubmitAction("create");
    }
  }

  return (
    // Full-bleed, full-height IDE-style workspace. `tc-fullbleed` makes the wrapping
    // .tesbo-page drop its centered 1280px cap + padding, so this fills the whole
    // content region below the 3.5rem TopBar and the table scrolls internally.
    <main className="tc-fullbleed flex flex-col pb-4 pr-4 pt-4" style={{ height: "calc(100vh - 3.5rem)" }}>
      <div className="flex min-h-0 flex-1 flex-col">
        {/* This page takes over the shared TopBar: breadcrumb (start slot) + actions (end slot). */}
        {topBarStartEl &&
          createPortal(
            <Breadcrumbs
              items={[
                { label: "Projects", href: "/projects" },
                { label: projectName || "Project", href: `/projects/${projectId}/dashboard` },
                { label: "Test cases" },
              ]}
            />,
            topBarStartEl,
          )}
        {topBarEndEl &&
          createPortal(
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setIsImportModalOpen(true)}
                className="flex h-[30px] items-center gap-1.5 rounded-[6px] border border-[var(--ink-200)] bg-transparent px-3 text-[12px] font-medium text-[var(--ink-600)] transition-colors hover:bg-[var(--ink-100)]"
              >
                <IconDownload size={13} stroke={1.75} />
                Import
              </button>
              <div ref={importExportMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setIsImportExportMenuOpen((v) => !v)}
                  className="flex h-[30px] items-center gap-1.5 rounded-[6px] border border-[var(--ink-200)] bg-transparent px-3 text-[12px] font-medium text-[var(--ink-600)] transition-colors hover:bg-[var(--ink-100)]"
                >
                  <IconUpload size={13} stroke={1.75} />
                  Export
                  <IconChevronDown size={12} stroke={1.75} className="text-[var(--muted-soft)]" />
                </button>
                {isImportExportMenuOpen && (
                  <div className="absolute right-0 top-full z-20 mt-1 w-56 rounded-xl border border-[var(--border)] bg-[var(--surface)] py-1 shadow-[var(--shadow-elevated)]">
                    <a
                      href={getExportUrl(projectId, "csv", currentTestCaseExportFilters)}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setIsImportExportMenuOpen(false)}
                      className="flex w-full items-center gap-2.5 px-4 py-2 text-left text-sm text-[var(--foreground)] hover:bg-[var(--surface-secondary)]"
                    >
                      <IconUpload size={14} stroke={1.75} className="text-[var(--muted-soft)]" />
                      Export as CSV{exportCasesSuffix}
                    </a>
                    <a
                      href={getExportUrl(projectId, "xlsx", currentTestCaseExportFilters)}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setIsImportExportMenuOpen(false)}
                      className="flex w-full items-center gap-2.5 px-4 py-2 text-left text-sm text-[var(--foreground)] hover:bg-[var(--surface-secondary)]"
                    >
                      <IconUpload size={14} stroke={1.75} className="text-[var(--muted-soft)]" />
                      Export as Excel{exportCasesSuffix}
                    </a>
                    <div className="my-1 border-t border-[var(--border)]" />
                    <a
                      href={getTemplateUrl(projectId, "csv")}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setIsImportExportMenuOpen(false)}
                      className="flex w-full items-center gap-2.5 px-4 py-2 text-left text-sm text-[var(--foreground)] hover:bg-[var(--surface-secondary)]"
                    >
                      Download CSV template
                    </a>
                    <a
                      href={getTemplateUrl(projectId, "xlsx")}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setIsImportExportMenuOpen(false)}
                      className="flex w-full items-center gap-2.5 px-4 py-2 text-left text-sm text-[var(--foreground)] hover:bg-[var(--surface-secondary)]"
                    >
                      Download Excel template
                    </a>
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => { void openCreatePanel(); }}
                className="flex h-[30px] items-center gap-1.5 rounded-[6px] border-0 bg-[var(--cta-primary)] px-3.5 text-[12px] font-medium text-white shadow-sm transition-colors hover:bg-[var(--cta-hover)]"
              >
                <IconPlus size={14} stroke={2} />
                Add test case
              </button>
            </div>,
            topBarEndEl,
          )}

        {/* Title + stats row */}
        <div className="mb-3 flex shrink-0 flex-wrap items-start justify-between gap-4 pl-4">
          <div>
            <h1 className="text-[20px] font-semibold leading-tight tracking-[-0.02em] text-[var(--foreground)]">
              Test case repository
            </h1>
            <p className="mt-[3px] text-[13px] text-[var(--muted-soft)]">
              {/* Counts every suite, not just the top-level ones, to agree with the "Total Suites" badge below. */}
              {repositoryTotalCount} test case{repositoryTotalCount === 1 ? "" : "s"} across {suites.length} suite{suites.length === 1 ? "" : "s"}
            </p>
          </div>
          {!loading && repoStats && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
                <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--foreground)]">{repoStats.total}</div>
                <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Total</div>
              </div>
              <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
                <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--status-draft-text)]">{repoStats.draft}</div>
                <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Draft</div>
              </div>
              <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
                <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--warning-foreground)]">{repoStats.inReview}</div>
                <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">In Review</div>
              </div>
              <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
                <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--status-pass-text)]">{repoStats.approved}</div>
                <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Approved</div>
              </div>
              <div className="rounded-[7px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-center">
                <div className="text-[16px] font-semibold leading-tight tracking-tight text-[var(--status-fail-text)]">{repoStats.deprecated}</div>
                <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--muted-soft)]">Deprecated</div>
              </div>
            </div>
          )}
        </div>

        {loading ? (
          <PageLoader
            variant="inline"
            className="min-h-0 flex-1 rounded-r-xl border border-l-0 border-[var(--border)] bg-[var(--surface)]"
          />
        ) : (
          <div className="flex min-h-0 flex-1 overflow-hidden rounded-r-xl border border-l-0 border-[var(--border)] bg-[var(--surface)]">
            {/* ── Suite panel ── */}
            <aside className={`flex shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] transition-[width] duration-150 ${suitePanelOpen ? "w-[260px]" : "w-[38px]"}`}>
              <nav className="flex min-h-0 flex-1 flex-col">
                {/* Header: label + add-suite + collapse toggle */}
                <div className={`flex h-10 shrink-0 items-center border-b border-[var(--border)] px-3 ${suitePanelOpen ? "justify-between" : "justify-center"}`}>
                  {suitePanelOpen && (
                    <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.07em] text-[var(--ink-600)]">
                      <IconFolders size={14} stroke={1.75} className="text-[var(--accent-light)]" />
                      Total Suites
                      {suites.length > 0 && (
                        <span className="rounded-full bg-[var(--brand-soft)] px-1.5 py-px font-mono text-[10px] font-normal normal-case text-[var(--accent-light)]">
                          {suites.length}
                        </span>
                      )}
                    </p>
                  )}
                  <div className="flex items-center gap-0.5">
                    {suitePanelOpen && (
                      <button
                        type="button"
                        title="Add suite"
                        onClick={() => openAddSuiteModal()}
                        className="flex h-6 w-6 items-center justify-center rounded text-[var(--muted)] transition-colors hover:bg-[var(--brand-soft)] hover:text-[var(--accent-light)]"
                      >
                        <IconPlus size={14} stroke={2.5} />
                      </button>
                    )}
                    <button
                      type="button"
                      title={suitePanelOpen ? "Collapse suites" : "Show suites"}
                      onClick={toggleSuitePanel}
                      className="flex h-6 w-6 items-center justify-center rounded text-[var(--muted)] transition-colors hover:bg-[var(--surface-secondary)] hover:text-[var(--foreground)]"
                    >
                      {suitePanelOpen ? (
                        <IconLayoutSidebarLeftCollapse size={14} stroke={1.75} />
                      ) : (
                        <IconLayoutSidebarLeftExpand size={14} stroke={1.75} />
                      )}
                    </button>
                  </div>
                </div>

                {!suitePanelOpen ? null : (
                <>
                {/* Suite list — scrollable, all test cases + tree share one scroll region */}
                <div className="min-h-0 flex-1 overflow-y-auto p-2">
                  {/* All test cases */}
                  <button
                    type="button"
                    onClick={() => router.push(`/projects/${projectId}/testcases`)}
                    className={`mb-1 flex h-8 w-full items-center justify-between rounded-[6px] px-2 text-left text-[13px] transition-colors ${
                      !activeSuiteId
                        ? "bg-[var(--brand-soft)] font-medium text-[var(--accent-light)]"
                        : "text-[var(--ink-600)] hover:bg-[var(--surface-secondary)]"
                    }`}
                  >
                    <span>All test cases</span>
                    <span className={`font-mono text-[11px] ${!activeSuiteId ? "text-[var(--accent-light)] opacity-70" : "text-[var(--muted)]"}`}>
                      {repositoryTotalCount}
                    </span>
                  </button>

                  <div className="my-1.5 mx-1 h-px bg-[var(--border)]" />
                  {rootSuites.length === 0 ? (
                    <div className="px-3 py-4 text-center">
                      <p className="text-xs text-[var(--muted)]">No suites yet</p>
                      <button
                        type="button"
                        onClick={() => openAddSuiteModal()}
                        className="mt-2 text-xs text-[var(--accent-light)] hover:underline"
                      >
                        Create your first suite
                      </button>
                    </div>
                  ) : (
                    rootSuites.map((suite) => {
                      const isActive = activeSuiteId === suite.id;
                      const children = childrenBySuiteId.get(suite.id) ?? [];
                      const hasChildren = children.length > 0;
                      const isExpanded = expandedSuiteIds.has(suite.id);
                      // Server-computed: itself + every descendant, at any depth (not just this
                      // suite's direct children) — see SuiteNode.recursiveTestCaseCount.
                      const rollupCount = suite.recursiveTestCaseCount;
                      return (
                        <div key={suite.id} className="mb-0.5">
                          <div
                            className={`group flex h-8 items-center gap-1 rounded-[6px] pl-1 pr-1 transition-colors ${
                              isActive ? "bg-[var(--brand-soft)]" : "hover:bg-[var(--surface-secondary)]"
                            }`}
                          >
                            {hasChildren ? (
                              <button
                                type="button"
                                data-testid={`suite-expand-${suite.id}`}
                                aria-label={isExpanded ? `Collapse ${suite.name}` : `Expand ${suite.name}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSuiteExpanded(suite.id);
                                }}
                                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--foreground)]"
                              >
                                {isExpanded ? (
                                  <IconChevronDown size={13} stroke={1.75} />
                                ) : (
                                  <IconChevronRight size={13} stroke={1.75} />
                                )}
                              </button>
                            ) : (
                              <span className="w-5 shrink-0" />
                            )}
                            <IconFolders
                              size={14}
                              stroke={1.75}
                              className={`shrink-0 ${isActive ? "text-[var(--accent-light)]" : "text-[var(--muted)]"}`}
                            />
                            <button
                              type="button"
                              onClick={() =>
                                router.push(`/projects/${projectId}/testcases?suiteId=${suite.id}`)
                              }
                              className={`ml-1 min-w-0 flex-1 truncate text-left text-[12.5px] font-medium ${
                                isActive ? "text-[var(--accent-light)]" : "text-[var(--ink-600)]"
                              }`}
                            >
                              {suite.name}
                            </button>
                            {/* Count → hidden on hover, replaced by actions */}
                            <span className={`mx-1 shrink-0 font-mono text-[11px] group-hover:hidden ${isActive ? "text-[var(--accent-light)] opacity-70" : "text-[var(--muted)]"}`}>
                              {rollupCount}
                            </span>
                            {/* Actions — shown on hover instead of count */}
                            <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                              <button
                                type="button"
                                title="Add sub-suite"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openAddSuiteModal(suite.id);
                                }}
                                className="flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--accent-light)]"
                              >
                                <IconPlus size={12} stroke={2.5} />
                              </button>
                              <button
                                type="button"
                                title="Rename suite"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleRenameSuite(suite.id, suite.name);
                                }}
                                className="flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--foreground)]"
                              >
                                <IconPencil size={12} stroke={1.75} />
                              </button>
                              <button
                                type="button"
                                title="Delete suite"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDeleteSuiteId(suite.id);
                                }}
                                className="mr-1 flex h-5 w-5 items-center justify-center rounded text-[var(--error-foreground)] hover:bg-[var(--surface)] hover:opacity-80"
                              >
                                <IconTrash size={12} stroke={1.75} />
                              </button>
                            </div>
                          </div>

                          {hasChildren && isExpanded && (
                            <div className="relative ml-[19px] mt-0.5 border-l border-[var(--border)] pl-2">
                              {children.map((child) => {
                                const childActive = activeSuiteId === child.id;
                                return (
                                  <div
                                    key={child.id}
                                    className={`group flex h-[30px] items-center gap-1.5 rounded-[6px] px-1.5 transition-colors ${
                                      childActive ? "bg-[var(--brand-soft)]" : "hover:bg-[var(--surface-secondary)]"
                                    }`}
                                  >
                                    <IconFileText
                                      size={13}
                                      stroke={1.75}
                                      className={`shrink-0 ${childActive ? "text-[var(--accent-light)]" : "text-[var(--muted)]"}`}
                                    />
                                    <button
                                      type="button"
                                      onClick={() =>
                                        router.push(`/projects/${projectId}/testcases?suiteId=${child.id}`)
                                      }
                                      className={`min-w-0 flex-1 truncate text-left text-[12px] font-medium ${
                                        childActive ? "text-[var(--accent-light)]" : "text-[var(--ink-600)]"
                                      }`}
                                    >
                                      {child.name}
                                    </button>
                                    <span className={`shrink-0 font-mono text-[10px] group-hover:hidden ${childActive ? "text-[var(--accent-light)] opacity-70" : "text-[var(--muted)]"}`}>
                                      {child.recursiveTestCaseCount}
                                    </span>
                                    <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                                      <button
                                        type="button"
                                        title="Add test case"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void openCreatePanelForSuite(child.id);
                                        }}
                                        className="flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--accent-light)]"
                                      >
                                        <IconPlus size={11} stroke={2.5} />
                                      </button>
                                      <button
                                        type="button"
                                        title="Rename suite"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleRenameSuite(child.id, child.name);
                                        }}
                                        className="flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--foreground)]"
                                      >
                                        <IconPencil size={11} stroke={1.75} />
                                      </button>
                                      <button
                                        type="button"
                                        title="Delete suite"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setDeleteSuiteId(child.id);
                                        }}
                                        className="flex h-5 w-5 items-center justify-center rounded text-[var(--error-foreground)] hover:bg-[var(--surface)] hover:opacity-80"
                                      >
                                        <IconTrash size={11} stroke={1.75} />
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}

                  {/*
                    * The cases that belong to no suite.
                    *
                    * Basecamp 10212879823 / 10212867874: cases with a null suite_id were counted by no
                    * suite row and reachable from no node, so the suite tree said 26 for a repository
                    * holding 33 and the 7 unfiled ones — Zyra had created them without naming a suite —
                    * were invisible here. Cases land unfiled routinely: the create form defaults to no
                    * suite and an import with no suite column mapped leaves it null.
                    *
                    * Rendered only when there are some, so a tidy project gains no empty node.
                    */}
                  {unfiledCaseCount > 0 && (
                    <button
                      type="button"
                      onClick={() => router.push(`/projects/${projectId}/testcases?suiteId=${UNASSIGNED_SUITE_ID}`)}
                      className={`mt-0.5 flex h-8 w-full items-center justify-between rounded-[6px] px-2 text-left text-[13px] transition-colors ${
                        isUnfiledView
                          ? "bg-[var(--brand-soft)] font-medium text-[var(--accent-light)]"
                          : "text-[var(--ink-600)] hover:bg-[var(--surface-secondary)]"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <IconFolderOff size={13} stroke={1.75} className="shrink-0 opacity-70" />
                        <span className="truncate">No suites</span>
                      </span>
                      <span className={`font-mono text-[11px] ${isUnfiledView ? "text-[var(--accent-light)] opacity-70" : "text-[var(--muted)]"}`}>
                        {unfiledCaseCount}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => openAddSuiteModal()}
                    className="mt-2 flex h-8 w-full items-center gap-1.5 rounded-[6px] border border-dashed border-[var(--border)] px-2 text-[12px] text-[var(--muted)] transition-colors hover:border-[var(--brand-primary)] hover:text-[var(--accent-light)]"
                  >
                    <IconPlus size={13} stroke={1.75} />
                    New suite
                  </button>
                </div>
                </>
                )}
              </nav>
            </aside>

            {/* ── Main content ── */}
            <div className="flex min-w-0 flex-1 flex-col bg-[var(--surface)]">
              {/* Filter bar */}
              <div className="flex min-h-[48px] shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-2">
                  <label className="flex h-[30px] min-w-[200px] max-w-[280px] flex-1 items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12px] text-[var(--muted-soft)] transition-colors focus-within:border-[var(--brand-primary)]">
                    <IconSearch size={13} stroke={1.75} className="shrink-0" />
                    <input
                      type="text"
                      value={suiteSearch}
                      onChange={(e) => setSuiteSearch(e.target.value)}
                      placeholder="Search by ID, title, or type"
                      className="min-w-0 flex-1 bg-transparent text-[var(--foreground)] outline-none focus-visible:outline-none placeholder:text-[var(--muted-soft)]"
                    />
                    {suiteSearch && (
                      <button
                        type="button"
                        onClick={() => setSuiteSearch("")}
                        aria-label="Clear search"
                        className="shrink-0 rounded-full p-0.5 text-[var(--muted-soft)] transition-colors hover:bg-[var(--surface-secondary)] hover:text-[var(--foreground)]"
                      >
                        <IconX size={12} stroke={2} />
                      </button>
                    )}
                  </label>
                  {activeSuiteId && (
                    <span className="rounded-full bg-[var(--brand-soft)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--accent-light)]">
                      {/* The unfiled view has no suite row to take a name from, so it names itself. */}
                      {isUnfiledView ? "No suites" : selectedSuite?.name ?? "Suite"}
                    </span>
                  )}
                  <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    {archivedHidden && (
                      <button
                        type="button"
                        data-testid="archived-hidden-chip"
                        title="Archived test cases are not shown in this list"
                        onClick={() => setSuiteStatusFilter("Archived")}
                        className="flex items-center gap-1 rounded-full border border-[var(--border)] px-2.5 py-0.5 text-[11.5px] text-[var(--muted)] transition-colors hover:border-[var(--brand-primary)] hover:text-[var(--accent-light)]"
                      >
                        <IconArchive size={11} stroke={1.75} />
                        {archivedCaseCount} archived hidden
                      </button>
                    )}
                    {suiteStatusFilter !== "all" && (
                      <button
                        type="button"
                        onClick={() => setSuiteStatusFilter("all")}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--brand-soft)] py-[3px] pl-2 pr-2.5 text-[11.5px] font-medium text-[var(--accent-light)] hover:opacity-80"
                      >
                        <span className="text-[var(--muted)]">Status:</span> {suiteStatusFilter}
                        <IconX size={11} stroke={2.5} />
                      </button>
                    )}
                    {suitePriorityFilter !== "all" && (
                      <button
                        type="button"
                        onClick={() => setSuitePriorityFilter("all")}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--brand-soft)] py-[3px] pl-2 pr-2.5 text-[11.5px] font-medium text-[var(--accent-light)] hover:opacity-80"
                      >
                        <span className="text-[var(--muted)]">Priority:</span> {suitePriorityFilter}
                        <IconX size={11} stroke={2.5} />
                      </button>
                    )}
                    {suiteTypeFilter !== "all" && (
                      <button
                        type="button"
                        onClick={() => setSuiteTypeFilter("all")}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--brand-soft)] py-[3px] pl-2 pr-2.5 text-[11.5px] font-medium text-[var(--accent-light)] hover:opacity-80"
                      >
                        <span className="text-[var(--muted)]">Type:</span> {suiteTypeFilter}
                        <IconX size={11} stroke={2.5} />
                      </button>
                    )}
                    {suiteAutomationFilter !== "all" && (
                      <button
                        type="button"
                        onClick={() => setSuiteAutomationFilter("all")}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--brand-soft)] py-[3px] pl-2 pr-2.5 text-[11.5px] font-medium text-[var(--accent-light)] hover:opacity-80"
                      >
                        <span className="text-[var(--muted)]">Automation:</span> {suiteAutomationFilter}
                        <IconX size={11} stroke={2.5} />
                      </button>
                    )}
                    {activeJiraIssueKey && (
                      <button
                        type="button"
                        onClick={() => router.replace(`/projects/${projectId}/testcases`)}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--info-soft,#EEF2FF)] py-[3px] pl-2 pr-2.5 text-[11.5px] font-medium text-[var(--info-foreground,#2D3DB0)] hover:opacity-80"
                      >
                        <span className="opacity-70">Jira:</span> {activeJiraIssueKey}
                        <IconX size={11} stroke={2.5} />
                      </button>
                    )}
                    {activeLinearIssueKey && (
                      <button
                        type="button"
                        onClick={() => router.replace(`/projects/${projectId}/testcases`)}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--info-soft,#EEF2FF)] py-[3px] pl-2 pr-2.5 text-[11.5px] font-medium text-[var(--info-foreground,#2D3DB0)] hover:opacity-80"
                      >
                        <span className="opacity-70">Linear:</span> {activeLinearIssueKey}
                        <IconX size={11} stroke={2.5} />
                      </button>
                    )}
                    {activeNotionPageId && (
                      <button
                        type="button"
                        onClick={() => router.replace(`/projects/${projectId}/testcases`)}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--info-soft,#EEF2FF)] py-[3px] pl-2 pr-2.5 text-[11.5px] font-medium text-[var(--info-foreground,#2D3DB0)] hover:opacity-80"
                      >
                        <span className="opacity-70">Notion:</span> {notionPageKey(activeNotionPageId)}
                        <IconX size={11} stroke={2.5} />
                      </button>
                    )}
                    <select
                      value={suiteTypeFilter}
                      onChange={(e) => setSuiteTypeFilter(e.target.value)}
                      className="h-[30px] rounded-[6px] border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12px] text-[var(--ink-600)] outline-none"
                    >
                      <option value="all">All types</option>
                      {TESTCASE_TYPES.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                    <select
                      value={suiteStatusFilter}
                      onChange={(e) => setSuiteStatusFilter(e.target.value)}
                      className="h-[30px] rounded-[6px] border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12px] text-[var(--ink-600)] outline-none"
                    >
                      <option value="all">All statuses</option>
                      {TESTCASE_STATUSES.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                    <select
                      value={suitePriorityFilter}
                      onChange={(e) => setSuitePriorityFilter(e.target.value)}
                      className="h-[30px] rounded-[6px] border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12px] text-[var(--ink-600)] outline-none"
                    >
                      <option value="all">All priorities</option>
                      {TESTCASE_PRIORITIES.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                    <select
                      value={suiteAutomationFilter}
                      onChange={(e) => setSuiteAutomationFilter(e.target.value)}
                      className="h-[30px] rounded-[6px] border border-[var(--border)] bg-[var(--background)] px-2.5 text-[12px] text-[var(--ink-600)] outline-none"
                    >
                      <option value="all">All automation types</option>
                      {TESTCASE_AUTOMATION_TYPES.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                    <CustomFieldFilterPopover
                      definitions={customFieldDefinitions}
                      conditions={customFieldFilters}
                      onChange={setCustomFieldFilters}
                    />
                    <CustomTagsFilterPopover tags={customTags} selectedIds={suiteTagFilter} onChange={setSuiteTagFilter} />
                    {/* Columns control renders here (portaled from the table), as the 5th dropdown. */}
                    <div ref={setColumnsSlotEl} className="flex items-center empty:hidden" />
                    {selectedSuiteCases.length > 0 && (
                      <span title={copyCasesTitle}>
                        <CopyButton value={testCasesTsv} label={copyCasesLabel} copiedLabel="Copied" />
                      </span>
                    )}
                    {activeFilterCount > 0 && (
                      <button
                        type="button"
                        onClick={clearSuiteFilters}
                        className="flex h-[30px] shrink-0 items-center rounded-[6px] border border-[var(--ink-200)] px-3 text-[12px] font-medium text-[var(--ink-600)] hover:bg-[var(--ink-100)]"
                      >
                        Clear all
                      </button>
                    )}
                  </div>
                </div>

                {/* Bulk action bar (when rows selected) */}
                {selectedCaseIds.length > 0 && (
                  <div className="flex h-10 shrink-0 items-center gap-2.5 border-b border-[var(--border)] bg-[var(--brand-soft)] px-4 text-[12px]">
                    <span className="font-medium text-[var(--accent-light)]">
                      {selectedCaseIds.length} selected
                    </span>
                    <div className="h-4 w-px bg-[var(--border-strong)]" />
                    <button
                      type="button"
                      onClick={openBulkActionModal}
                      className="font-medium text-[var(--accent-light)] hover:underline"
                    >
                      Bulk actions
                    </button>
                    {selectedCaseIds.length < suiteCasesTotal && (
                      <>
                        <div className="h-4 w-px bg-[var(--border-strong)]" />
                        <button
                          type="button"
                          data-testid="select-all-matching"
                          onClick={selectAllMatchingCases}
                          disabled={selectAllMatchingLoading}
                          className="font-medium text-[var(--brand-primary)] hover:underline disabled:opacity-60"
                        >
                          {selectAllMatchingLoading
                            ? "Selecting…"
                            : `Select all ${suiteCasesTotal} matching`}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => setSelectedCaseIds([])}
                      className="ml-auto flex items-center gap-1 text-[var(--muted)] hover:text-[var(--foreground)]"
                    >
                      <IconX size={12} stroke={2} />
                      Clear selection
                    </button>
                  </div>
                )}

                {/* Suite description and preconditions: above every state below (table, empty suite, error), so a suite that has no cases yet still shows what it is for. */}
                {selectedSuite && (selectedSuite.description || selectedSuite.preconditions) && (
                  <div
                    data-testid="suite-details"
                    className="shrink-0 space-y-2 border-b border-[var(--border)] bg-[var(--surface-secondary)] px-4 py-2.5 text-[12.5px]"
                  >
                    {(["description", "preconditions"] as const).map((key) => {
                      const text = selectedSuite[key];
                      if (!text) return null;
                      const collapsed = suiteTextCollapsed[key];
                      const label = key === "description" ? "Description" : "Preconditions";
                      return (
                        <div key={key}>
                          <button
                            type="button"
                            data-testid={`suite-${key}-toggle`}
                            aria-expanded={!collapsed}
                            onClick={() => setSuiteTextCollapsed((s) => ({ ...s, [key]: !s[key] }))}
                            className="flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--muted-soft)] hover:text-[var(--foreground)]"
                          >
                            {collapsed ? <IconChevronRight size={12} stroke={1.75} /> : <IconChevronDown size={12} stroke={1.75} />}
                            {label}
                          </button>
                          {/* Each section scrolls on its own so a long text can never push the case table off-screen. */}
                          {!collapsed && (
                            <p
                              data-testid={`suite-${key}-body`}
                              className="mt-0.5 max-h-[25vh] overflow-y-auto whitespace-pre-wrap break-words text-[var(--foreground)]"
                            >
                              {text}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Content */}
                {suiteCasesError ? (
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4 text-sm text-[var(--error-foreground)]">
                    <p>{suiteCasesError}</p>
                    {/* Paging is server-side now, so a failed page leaves nothing to navigate from: retry keeps the page. */}
                    <button
                      type="button"
                      data-testid="testcases-retry"
                      onClick={() => void loadSelectedSuiteCases()}
                      className="rounded-[5px] border border-[var(--border)] px-3 py-1 text-[12px] text-[var(--muted)] hover:border-[var(--brand-primary)] hover:text-[var(--accent-light)]"
                    >
                      Retry
                    </button>
                  </div>
                ) : suiteCasesLoading && !hasLoadedCasesOnce ? (
                  <p className="flex min-h-0 flex-1 items-center justify-center p-4 text-sm text-[var(--muted)]">
                    Loading test cases...
                  </p>
                ) : suiteCasesTotal === 0 ? (
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-10 text-center">
                    <p className="text-[15px] font-semibold text-[var(--foreground)]">No test cases found</p>
                    <p className="mt-2 text-[13px] text-[var(--muted)]">
                      {activeFilterCount > 0
                        ? "No test cases match your current filters."
                        : isUnfiledView
                          ? "Every test case is assigned to a suite."
                          : activeSuiteId
                            ? "This suite has no test cases yet."
                            : "No test cases in this project yet."}
                    </p>
                    <button
                      type="button"
                      onClick={() => { void openCreatePanel(); }}
                      className="mt-5 inline-flex h-[30px] items-center gap-1.5 rounded-[6px] border-0 bg-[var(--cta-primary)] px-3.5 text-[12px] font-medium text-white hover:bg-[var(--cta-hover)]"
                    >
                      <IconPlus size={14} stroke={2} />
                      Add test case
                    </button>
                  </div>
                ) : (
                  <div className="relative flex min-h-0 flex-1 flex-col">
                    {/* Rows from the previous page/filter stay up while a new page loads; this pill is the only signal. */}
                    {suiteCasesLoading && (
                      <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center">
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-overlay)] px-2.5 py-1 text-[11px] text-[var(--muted)] shadow-[var(--shadow-elevated)]">
                          <IconLoader2 size={12} stroke={2} className="animate-spin" />
                          Updating…
                        </span>
                      </div>
                    )}
                    <RepositoryTestCaseTable
                      key={projectId}
                      projectId={projectId}
                      suiteNameMap={suiteNameMap}
                      cases={selectedSuiteCases}
                      rowHighlightId={panelTestcaseId}
                      selectedCaseIdSet={selectedCaseIdSet}
                      areAllCasesSelected={areAllCasesSelected}
                      onToggleSelectAll={toggleSelectAllCases}
                      onToggleCase={toggleCaseSelection}
                      onOpenRow={openViewPanel}
                      suitePanelOpen={suitePanelOpen}
                      columnsSlot={columnsSlotEl}
                      sort={suiteCasesSort}
                      onToggleSort={toggleSuiteCasesSort}
                    />

                    {/* Pagination */}
                    <div
                      data-testid="testcases-pagination"
                      className="flex h-11 shrink-0 items-center justify-between border-t border-[var(--border)] bg-[var(--surface)] px-4 text-[12px]"
                    >
                      <span className="text-[var(--muted)]">
                        <span className="font-medium text-[var(--foreground)]">{suiteCasesTotal}</span>{" "}
                        {suiteCasesTotal === 1 ? "result" : "results"}
                        {totalPages > 1 && (
                          <>
                            {" · "}page{" "}
                            <span className="font-medium text-[var(--foreground)]">{suiteCasesPage}</span>{" "}
                            of{" "}
                            <span className="font-medium text-[var(--foreground)]">{totalPages}</span>
                          </>
                        )}
                      </span>
                      <div className="flex items-center gap-2">
                        <select
                          data-testid="testcases-page-size"
                          value={pageSize}
                          onChange={(e) => {
                            setPageSize(Number(e.target.value));
                            setSuiteCasesPage(1);
                          }}
                          className="h-7 rounded-[5px] border border-[var(--border)] bg-[var(--background)] px-2 text-[12px] text-[var(--ink-600)] outline-none"
                        >
                          {PAGE_SIZE_OPTIONS.map((n) => (
                            <option key={n} value={n}>{n} / page</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => setSuiteCasesPage((prev) => Math.max(1, prev - 1))}
                          disabled={suiteCasesPage === 1 || suiteCasesLoading}
                          className="rounded-[5px] border border-[var(--border)] px-3 py-1 text-[12px] text-[var(--muted)] hover:border-[var(--brand-primary)] hover:text-[var(--accent-light)] disabled:pointer-events-none disabled:opacity-50"
                        >
                          Previous
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setSuiteCasesPage((prev) => (prev >= totalPages ? prev : prev + 1))
                          }
                          disabled={suiteCasesPage >= totalPages || suiteCasesLoading}
                          className="rounded-[5px] border border-[var(--border)] px-3 py-1 text-[12px] text-[var(--muted)] hover:border-[var(--brand-primary)] hover:text-[var(--accent-light)] disabled:pointer-events-none disabled:opacity-50"
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  </div>
                )}
            </div>
          </div>
        )}
      </div>

      {/* ── Detail panel ── */}
      {panelMode !== "closed" && (
        <div className="fixed inset-0 z-40">
          <button
            type="button"
            aria-label="Close panel"
            onClick={closePanel}
            className="absolute inset-0 bg-black/35"
          />
          <aside className="absolute right-0 top-0 flex h-full w-1/2 min-w-[480px] flex-col border-l border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-elevated)]">
            {/* Panel header */}
            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border)] px-6 py-4">
              <div className="min-w-0 flex-1">
                <p className="mb-0.5 text-xs font-medium uppercase tracking-wide text-[var(--muted-soft)]">
                  {panelMode === "create" ? "New Test Case" : "Test Case"}
                </p>
                <h3 className="truncate text-lg font-semibold text-[var(--foreground)]">
                  {panelMode === "create" ? "Create Test Case" : (title || "Untitled")}
                </h3>
                {panelMode === "edit" && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    {status && <StatusChip tone={statusTone(status)}>{status}</StatusChip>}
                    {priority && <StatusChip tone={priorityTone(priority)}>{priority}</StatusChip>}
                    {automationStatus && <StatusChip tone={automationTone(automationStatus)}>{automationStatus}</StatusChip>}
                    {panelJiraIssueKey && (
                      <StatusChip tone="info">
                        <svg viewBox="0 0 24 24" className="h-3 w-3 shrink-0" fill="currentColor" aria-hidden="true">
                          <path d="M11.53 2c0 2.4 1.97 4.35 4.35 4.35h1.78v1.7c0 2.4 1.94 4.34 4.34 4.35V2.84a.84.84 0 0 0-.84-.84H11.53ZM6.77 6.8a4.362 4.362 0 0 0 4.34 4.34h1.8v1.72a4.362 4.362 0 0 0 4.34 4.34V7.63a.84.84 0 0 0-.84-.84H6.77ZM2 11.6c0 2.4 1.95 4.34 4.35 4.35h1.78v1.71c0 2.4 1.95 4.35 4.35 4.35V12.44a.84.84 0 0 0-.84-.84H2Z" />
                        </svg>
                        {panelJiraUrl ? (
                          <a href={panelJiraUrl} target="_blank" rel="noopener noreferrer" className="hover:underline">{panelJiraIssueKey}</a>
                        ) : panelJiraIssueKey}
                      </StatusChip>
                    )}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  aria-label="Close panel"
                  onClick={closePanel}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border)] text-[var(--muted)] hover:bg-[var(--surface-secondary)]"
                >
                  <svg viewBox="0 0 20 20" fill="none" className="h-4 w-4" aria-hidden="true">
                    <path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
            </div>

            {/* Tabs (only for edit mode) */}
            {panelMode === "edit" && (
              <div className="flex shrink-0 gap-0 border-b border-[var(--border)] px-6">
                {(["overview", "steps", "customFields", "bugs", "context"] as PanelTab[]).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setPanelTab(tab)}
                    className={`-mb-px border-b-2 px-4 py-3 text-sm font-medium transition-colors ${
                      panelTab === tab
                        ? "border-[var(--brand-primary)] text-[var(--accent-light)]"
                        : "border-transparent text-[var(--muted)] hover:text-[var(--foreground)]"
                    }`}
                  >
                    {tab === "overview"
                      ? "Overview"
                      : tab === "steps"
                      ? `Steps${steps.length > 0 ? ` (${steps.length})` : ""}`
                      : tab === "customFields"
                      ? `Custom Fields${panelCustomFields.length > 0 ? ` (${panelCustomFields.length})` : ""}`
                      : tab === "bugs"
                      ? `Bugs${panelBugs.length > 0 ? ` (${panelBugs.length})` : ""}`
                      : `Context${panelSourceRefs.length > 0 ? ` (${panelSourceRefs.length})` : ""}`}
                  </button>
                ))}
              </div>
            )}

            {/* Alerts */}
            {(panelError || panelSuccess) && (
              <div className="shrink-0 px-6 pt-3">
                {panelError && (
                  <p className="rounded-lg border border-[var(--error)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--error-foreground)]">
                    {panelError}
                  </p>
                )}
                {panelSuccess && (
                  <p className="rounded-lg border border-[var(--success)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--success-foreground)]">
                    {panelSuccess}
                  </p>
                )}
              </div>
            )}

            {/* Scrollable body */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {panelLoading ? (
                <div className="flex items-center justify-center p-12">
                  <div className="flex flex-col items-center gap-3">
                    <div className="h-6 w-6 animate-spin rounded-full border-2 border-[var(--border)] border-t-[var(--brand-primary)]" />
                    <p className="text-sm text-[var(--muted)]">Loading test case...</p>
                  </div>
                </div>
              ) : (
                <form onSubmit={handlePanelSubmit} id="panel-form-global">
                  {/* CREATE MODE */}
                  {panelMode === "create" && (
                    <div className="space-y-5 px-6 py-5">
                      <Field>
                        <FieldLabel>Title <span className="text-[var(--error-foreground)]">*</span></FieldLabel>
                        <Input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required placeholder="Describe what this test case validates" />
                      </Field>
                      <Field>
                        <FieldLabel>Test case ID prefix</FieldLabel>
                        <Input
                          type="text"
                          value={testcaseIdPrefix}
                          maxLength={3}
                          onChange={(e) => setTestcaseIdPrefix(normalizeTestcaseIdPrefix(e.target.value))}
                          placeholder="TC"
                          className="max-w-28 font-mono uppercase"
                        />
                        <p className="mt-1 text-xs text-[var(--muted)]">
                          Max 3 letters or numbers. This can be changed before saving only.
                        </p>
                      </Field>
                      <Field>
                        <FieldLabel>Description</FieldLabel>
                        <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} placeholder="What does this test case cover?" />
                      </Field>
                      <div className="grid grid-cols-3 gap-3">
                        <Field>
                          <FieldLabel>Suite</FieldLabel>
                          <Select value={suiteId} onChange={(e) => setSuiteId(e.target.value)}>
                            <option value={UNSELECTED_SUITE_ID} disabled>Select</option>
                            <option value="">No suite</option>
                            {suites.map((suite) => <option key={suite.id} value={suite.id}>{suiteNameMap.get(suite.id) ?? suite.name}</option>)}
                          </Select>
                        </Field>
                        <Field>
                          <FieldLabel>Type</FieldLabel>
                          <Select value={type} onChange={(e) => setType(e.target.value)}>
                            <option value="" disabled>Select</option>
                            {TESTCASE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                          </Select>
                        </Field>
                        <Field>
                          <FieldLabel>Priority</FieldLabel>
                          <Select value={priority} onChange={(e) => setPriority(e.target.value)}>
                            <option value="" disabled>Select</option>
                            {TESTCASE_PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                          </Select>
                        </Field>
                        <Field>
                          <FieldLabel>Status</FieldLabel>
                          <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                            {TESTCASE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                          </Select>
                        </Field>
                        <Field>
                          <FieldLabel>Automation Type</FieldLabel>
                          <Select value={automationStatus} onChange={(e) => setAutomationStatus(e.target.value)}>
                            <option value="" disabled>Select</option>
                            {TESTCASE_AUTOMATION_TYPES.map((a) => <option key={a} value={a}>{a}</option>)}
                          </Select>
                        </Field>
                        <Field>
                          <FieldLabel>Estimated Duration</FieldLabel>
                          <Input type="text" value={estimatedDuration} onChange={(e) => setEstimatedDuration(e.target.value)} placeholder="e.g. 90, 45 min, or 2h 30m" />
                        </Field>
                        <Field>
                          <FieldLabel>Component</FieldLabel>
                          <Input type="text" value={component} onChange={(e) => setComponent(e.target.value)} placeholder="e.g. Login" />
                        </Field>
                        <Field>
                          <FieldLabel>Severity</FieldLabel>
                          <Select value={severity} onChange={(e) => setSeverity(e.target.value)}>
                            <option value="">Select</option>
                            {TESTCASE_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
                          </Select>
                        </Field>
                      </div>
                      <Field>
                        <FieldLabel>Preconditions</FieldLabel>
                        <Textarea value={preconditions} onChange={(e) => setPreconditions(e.target.value)} rows={2} />
                      </Field>
                      <Field>
                        <FieldLabel>Postconditions</FieldLabel>
                        <Textarea value={postconditions} onChange={(e) => setPostconditions(e.target.value)} rows={2} />
                      </Field>
                      <Field>
                        <FieldLabel>Test Data</FieldLabel>
                        <Textarea value={testData} onChange={(e) => setTestData(e.target.value)} rows={2} placeholder="Input data, sample values, or setup-specific data" />
                      </Field>
                      <div>
                        <div className="mb-3 flex items-center justify-between">
                          <FieldLabel>Test Steps</FieldLabel>
                          <Button variant="secondary" size="sm" onClick={addStep} className="border-[var(--brand-primary)] text-[var(--accent-light)]">+ Add step</Button>
                        </div>
                        <div className="space-y-3">
                          {steps.map((step, index) => (
                            <div key={index} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--background)] p-3">
                              <div className="mb-2 flex items-center justify-between">
                                <div className="flex items-center gap-2">
                                  <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[var(--brand-primary)] text-xs font-semibold text-white">{index + 1}</span>
                                  <p className="text-sm font-medium text-[var(--foreground)]">Step {index + 1}</p>
                                </div>
                                {steps.length > 1 && (
                                  <button type="button" onClick={() => removeStep(index)} className="rounded px-2 py-1 text-xs text-[var(--error-foreground)] hover:bg-[var(--surface-secondary)]">Remove</button>
                                )}
                              </div>
                              <div className="grid gap-2">
                                <div>
                                  <label className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-[var(--muted)]">Action</label>
                                  <Textarea placeholder="Describe the action to perform" value={step.action ?? ""} onChange={(e) => updateStep(index, "action", e.target.value)} rows={2} className="px-2 py-1.5" />
                                </div>
                                <div>
                                  <label className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-[var(--muted)]">Expected Result</label>
                                  <Textarea placeholder="Describe the expected outcome" value={step.expectedResult ?? ""} onChange={(e) => updateStep(index, "expectedResult", e.target.value)} rows={2} className="px-2 py-1.5" />
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                      <Field>
                        <FieldLabel>Notes</FieldLabel>
                        <Textarea value={attachments} onChange={(e) => setAttachments(e.target.value)} rows={2} placeholder="Add notes, links to screenshots, logs, or reference docs" />
                      </Field>
                      {customTags.length > 0 && (
                        <div className="border-t border-[var(--border)] pt-5">
                          <FieldLabel>Custom Tags</FieldLabel>
                          <div className="mt-3">
                            <CustomTagsMultiSelect tags={customTags} selectedIds={selectedTagIds} onChange={setSelectedTagIds} />
                          </div>
                        </div>
                      )}
                      {customFieldDefinitions.length > 0 && (
                        <div className="border-t border-[var(--border)] pt-5">
                          <FieldLabel>Custom Fields</FieldLabel>
                          <div className="mt-3">
                            <CustomFieldsSection
                              definitions={customFieldDefinitions}
                              values={customFieldValues}
                              errors={customFieldErrors}
                              onChange={(id, value) => setCustomFieldValues((prev) => ({ ...prev, [id]: value }))}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* EDIT MODE — tabbed content */}
                  {panelMode === "edit" && (
                    <>
                      {panelTab === "overview" && (
                        <div className="space-y-5 px-6 py-5">
                          <Field>
                            <FieldLabel>Title <span className="text-[var(--error-foreground)]">*</span></FieldLabel>
                            <Input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required />
                          </Field>
                          <Field>
                            <FieldLabel>Description</FieldLabel>
                            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={4} />
                          </Field>
                          <Field>
                            <FieldLabel>Preconditions</FieldLabel>
                            <Textarea value={preconditions} onChange={(e) => setPreconditions(e.target.value)} rows={3} />
                          </Field>
                          <Field>
                            <FieldLabel>Postconditions</FieldLabel>
                            <Textarea value={postconditions} onChange={(e) => setPostconditions(e.target.value)} rows={3} />
                          </Field>
                          <Field>
                            <FieldLabel>Test Data</FieldLabel>
                            <Textarea value={testData} onChange={(e) => setTestData(e.target.value)} rows={2} placeholder="Input data, sample values, or setup-specific data" />
                          </Field>
                          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                            <Field>
                              <FieldLabel>Suite</FieldLabel>
                              <Select value={suiteId} onChange={(e) => setSuiteId(e.target.value)}>
                                <option value="">No suite</option>
                                {suites.map((suite) => <option key={suite.id} value={suite.id}>{suiteNameMap.get(suite.id) ?? suite.name}</option>)}
                              </Select>
                            </Field>
                            <Field>
                              <FieldLabel>Type</FieldLabel>
                              <Select value={type} onChange={(e) => setType(e.target.value)}>
                                <option value="" disabled>Select</option>
                                {TESTCASE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                              </Select>
                            </Field>
                            <Field>
                              <FieldLabel>Priority</FieldLabel>
                              <Select value={priority} onChange={(e) => setPriority(e.target.value)}>
                                <option value="" disabled>Select</option>
                                {TESTCASE_PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                              </Select>
                            </Field>
                            <Field>
                              <FieldLabel>Status</FieldLabel>
                              <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                                {TESTCASE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                              </Select>
                            </Field>
                            <Field>
                              <FieldLabel>Automation Type</FieldLabel>
                              <Select value={automationStatus} onChange={(e) => setAutomationStatus(e.target.value)}>
                                <option value="" disabled>Select</option>
                                {TESTCASE_AUTOMATION_TYPES.map((a) => <option key={a} value={a}>{a}</option>)}
                              </Select>
                            </Field>
                            <Field>
                              <FieldLabel>Estimated Duration</FieldLabel>
                              <Input type="text" value={estimatedDuration} onChange={(e) => setEstimatedDuration(e.target.value)} placeholder="e.g. 90, 45 min, or 2h 30m" />
                            </Field>
                            <Field>
                              <FieldLabel>Component</FieldLabel>
                              <Input type="text" value={component} onChange={(e) => setComponent(e.target.value)} placeholder="e.g. Login" />
                            </Field>
                            <Field>
                              <FieldLabel>Severity</FieldLabel>
                              <Select value={severity} onChange={(e) => setSeverity(e.target.value)}>
                                <option value="">Select</option>
                                {TESTCASE_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
                              </Select>
                            </Field>
                          </div>
                          <Field>
                            <FieldLabel>Notes</FieldLabel>
                            <Textarea value={attachments} onChange={(e) => setAttachments(e.target.value)} rows={2} placeholder="Add notes, links to screenshots, logs, or reference docs" />
                          </Field>
                          {customTags.length > 0 && (
                            <Field>
                              <FieldLabel>Custom Tags</FieldLabel>
                              <CustomTagsMultiSelect tags={customTags} selectedIds={panelTagIds} onChange={setPanelTagIds} />
                            </Field>
                          )}
                        </div>
                      )}
                      {panelTab === "steps" && (
                        <div className="px-6 py-5">
                          <div className="mb-4 flex items-center justify-between">
                            <p className="text-sm font-medium text-[var(--foreground)]">{steps.length} step{steps.length === 1 ? "" : "s"}</p>
                            <Button variant="secondary" size="sm" onClick={addStep} className="border-[var(--brand-primary)] text-[var(--accent-light)]">+ Add step</Button>
                          </div>
                          {steps.length === 0 ? (
                            <EmptyStateBlock title="No steps yet" description="Add your first step above." />
                          ) : (
                            <div className="space-y-3">
                              {steps.map((step, index) => (
                                <div key={index} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--background)] p-4">
                                  <div className="mb-3 flex items-center justify-between">
                                    <div className="flex items-center gap-2">
                                      <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[var(--brand-primary)] text-xs font-semibold text-white">{index + 1}</span>
                                      <p className="text-sm font-semibold text-[var(--foreground)]">Step {index + 1}</p>
                                    </div>
                                    {steps.length > 1 && (
                                      <button type="button" onClick={() => removeStep(index)} className="rounded-lg px-2 py-1 text-xs text-[var(--error-foreground)] hover:bg-[var(--surface-secondary)]">Remove</button>
                                    )}
                                  </div>
                                  <div className="grid gap-3">
                                    <div>
                                      <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">Action</label>
                                      <Textarea placeholder="Describe the action to perform" value={step.action ?? ""} onChange={(e) => updateStep(index, "action", e.target.value)} rows={2} className="px-3 py-2" />
                                    </div>
                                    <div>
                                      <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">Expected Result</label>
                                      <Textarea placeholder="Describe the expected outcome" value={step.expectedResult ?? ""} onChange={(e) => updateStep(index, "expectedResult", e.target.value)} rows={2} className="px-3 py-2" />
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                      {panelTab === "customFields" && (
                        <div className="px-6 py-5">
                          <CustomFieldsSection
                            definitions={panelCustomFields}
                            values={customFieldValues}
                            errors={customFieldErrors}
                            onChange={(id, value) => setCustomFieldValues((prev) => ({ ...prev, [id]: value }))}
                          />
                        </div>
                      )}
                      {panelTab === "bugs" && (
                        <div className="px-6 py-5">
                          {panelBugs.length === 0 ? (
                            <EmptyStateBlock title="No bugs linked" description="Bugs filed against this test case will appear here." />
                          ) : (
                            <div className="space-y-3">
                              {panelBugs.map((bug) => (
                                <div key={bug.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--background)] p-4">
                                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                    <p className="text-sm font-semibold text-[var(--foreground)]">{bug.title}</p>
                                    <div className="flex items-center gap-2">
                                      <StatusChip tone="neutral">{bug.status}</StatusChip>
                                      {bug.severity && <SeverityBadge severity={bug.severity} />}
                                    </div>
                                  </div>
                                  <div className="grid gap-3 sm:grid-cols-2">
                                    <div>
                                      {/* Falls back to the bug's own per-project id (e.g. "E2E-BUG-14")
                                          when it was never linked to an external tracker — Bug Key is
                                          never blank just because a bug has no Jira/Linear ticket. */}
                                      <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">Bug Key</label>
                                      {bug.externalUrl ? (
                                        <a
                                          href={bug.externalUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="break-all text-sm text-[var(--accent-light)] hover:underline"
                                        >
                                          {bug.integrationIssueKey || bug.externalId}
                                        </a>
                                      ) : (
                                        <p className="text-sm text-[var(--foreground)]">{bug.integrationIssueKey || bug.externalId}</p>
                                      )}
                                    </div>
                                    {bug.externalUrl && (
                                      <div>
                                        <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-[var(--muted)]">Bug URL</label>
                                        <a
                                          href={bug.externalUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="break-all text-sm text-[var(--accent-light)] hover:underline"
                                        >
                                          {bug.externalUrl}
                                        </a>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                      {panelTab === "context" && (
                        <div className="px-6 py-5">
                          {panelSourceRefs.length === 0 ? (
                            <EmptyStateBlock
                              title="No specific source cited"
                              description="This test case wasn't grounded in a specific ticket, document, or existing item when it was created."
                            />
                          ) : (
                            <div className="space-y-3">
                              {panelSourceRefs.map((ref, index) => {
                                const rowClass = "flex w-full items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--background)] p-4 text-left hover:border-[var(--brand-primary)]";
                                const body = (
                                  <>
                                    <div className="min-w-0">
                                      <p className="text-sm font-semibold text-[var(--foreground)]">{ref.title || ref.id}</p>
                                      {ref.title !== ref.id && ref.type !== "notion_page" && (
                                        <p className="mt-0.5 truncate text-[11px] text-[var(--muted)]" title={ref.id}>{ref.id}</p>
                                      )}
                                    </div>
                                    <span className="mt-[1px] shrink-0 rounded-full bg-[var(--surface-secondary)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--muted-soft)]">
                                      {CONTEXT_TYPE_LABEL[ref.type] || ref.type}
                                    </span>
                                  </>
                                );
                                const key = `${ref.type}-${ref.id}-${index}`;
                                // Linear/Notion rows have no in-app detail view: open the original, or
                                // render plain when the case carries no URL for it.
                                if (isLinkedOnlyContext(ref)) {
                                  return ref.url ? (
                                    <a key={key} href={ref.url} target="_blank" rel="noopener noreferrer" className={rowClass}>{body}</a>
                                  ) : (
                                    <div key={key} className={rowClass.replace("hover:border-[var(--brand-primary)]", "")}>{body}</div>
                                  );
                                }
                                return (
                                  <button key={key} type="button" onClick={() => setSelectedSourceRef(ref as ZyraSourceRef)} className={rowClass}>
                                    {body}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                          {selectedSourceRef && (
                            <ZyraContextDrawer projectId={projectId} reference={selectedSourceRef} onClose={() => setSelectedSourceRef(null)} />
                          )}
                        </div>
                      )}
                    </>
                  )}
                </form>
              )}
            </div>

            {/* Sticky footer */}
            {!panelLoading && (
              <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-6 py-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Button type="submit" form="panel-form-global" variant="primary" onClick={() => setSubmitAction("create")} disabled={panelSaving}>
                      {panelSaving ? "Saving..." : panelMode === "create" ? "Create" : "Save changes"}
                    </Button>
                    {panelMode === "create" && (
                      <Button type="submit" form="panel-form-global" variant="secondary" onClick={() => setSubmitAction("create-next")} disabled={panelSaving} className="border-[var(--brand-primary)] text-[var(--accent-light)]">
                        {panelSaving ? "Saving..." : "Create & Add Next"}
                      </Button>
                    )}
                    <Button variant="secondary" onClick={closePanel} disabled={panelSaving}>Cancel</Button>
                  </div>
                  {panelMode === "edit" && panelTestcaseId && (
                    <div className="flex items-center gap-2">
                      {status === "Archived" ? (
                        <Button variant="secondary" size="sm" onClick={() => void handleUnarchivePanelTestCase()} disabled={panelSaving} className="border-[var(--brand-primary)] text-[var(--accent-light)]">Unarchive</Button>
                      ) : (
                        <Button variant="secondary" size="sm" onClick={() => void handleArchivePanelTestCase()} disabled={panelSaving} className="border-[var(--warning)] text-[var(--warning-foreground)]">Archive</Button>
                      )}
                      <Button variant="destructive" size="sm" onClick={() => void handleDeletePanelTestCase()} disabled={panelSaving}>Delete</Button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </aside>
        </div>
      )}

      {/* ── Add Suite Modal ── */}
      <Modal
        open={isAddSuiteModalOpen}
        onClose={() => {
          if (isCreatingSuite) return;
          setIsAddSuiteModalOpen(false);
          setNewSuiteName("");
          setNewSuiteNameError("");
        }}
        title="Add suite"
      >
        <p className="text-sm text-[var(--muted)]">Create a new suite in the repository.</p>
        <Field className="mt-4">
          <FieldLabel>Suite name</FieldLabel>
          <Input
            type="text"
            value={newSuiteName}
            onChange={(e) => {
              setNewSuiteName(e.target.value);
              if (newSuiteNameError && !validateSuiteName(e.target.value)) setNewSuiteNameError("");
            }}
            placeholder="Enter suite name"
            maxLength={SUITE_NAME_MAX_LENGTH}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCreateSuite();
            }}
            autoFocus
          />
          {newSuiteNameError ? (
            <FieldError>{newSuiteNameError}</FieldError>
          ) : (
            newSuiteName.length >= SUITE_NAME_MAX_LENGTH && (
              <FieldHint className="text-[var(--warning-foreground)]">
                Suite name can&rsquo;t exceed {SUITE_NAME_MAX_LENGTH} characters.
              </FieldHint>
            )
          )}
        </Field>
        <Field className="mt-4">
          <FieldLabel>Parent suite</FieldLabel>
          <Select value={newSuiteParentId} onChange={(e) => setNewSuiteParentId(e.target.value)}>
            <option value="">No parent (top-level suite)</option>
            {rootSuites.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </Select>
        </Field>
        <Field className="mt-4">
          <FieldLabel>Description (optional)</FieldLabel>
          <Textarea
            value={newSuiteDescription}
            onChange={(e) => setNewSuiteDescription(e.target.value)}
            rows={3}
            maxLength={SUITE_TEXT_MAX_LENGTH}
            placeholder="What does this suite cover?"
          />
        </Field>
        <Field className="mt-4">
          <FieldLabel>Preconditions (optional)</FieldLabel>
          <Textarea
            value={newSuitePreconditions}
            onChange={(e) => setNewSuitePreconditions(e.target.value)}
            rows={3}
            maxLength={SUITE_TEXT_MAX_LENGTH}
            placeholder="What must be true before running these test cases?"
          />
        </Field>
        <div className="mt-5 flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => {
              if (isCreatingSuite) return;
              setIsAddSuiteModalOpen(false);
              setNewSuiteName("");
              setNewSuiteNameError("");
            }}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleCreateSuite()}
            disabled={!newSuiteName.trim() || isCreatingSuite}
          >
            {isCreatingSuite ? "Creating..." : "Create"}
          </Button>
        </div>
      </Modal>

      {/* ── Delete Suite Modal ── */}
      <Modal
        open={!!deleteSuiteId}
        onClose={() => { if (!deleteSuiteSaving) setDeleteSuiteId(null); }}
        title="Delete suite"
      >
        <p className="text-sm text-[var(--muted)]">
          This suite contains test cases. What would you like to do with them?
        </p>
        {deleteSuiteId && (childrenBySuiteId.get(deleteSuiteId)?.length ?? 0) > 0 && (
          <p className="mt-2 rounded-lg border border-[var(--warning)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--warning-foreground)]">
            This suite has {childrenBySuiteId.get(deleteSuiteId)?.length} sub-suite
            {childrenBySuiteId.get(deleteSuiteId)?.length === 1 ? "" : "s"}. Deleting it may affect those too.
          </p>
        )}
        <div className="mt-5 flex flex-col gap-3">
          <button
            type="button"
            disabled={deleteSuiteSaving}
            onClick={() => void handleDeleteSuiteConfirm("moveToDefault")}
            className="w-full rounded-lg border border-[var(--border)] px-4 py-3 text-left hover:bg-[var(--surface-secondary)] disabled:opacity-50"
          >
            <span className="block text-sm font-medium text-[var(--foreground)]">Delete suite only</span>
            <span className="mt-0.5 block text-xs text-[var(--muted)]">Move all test cases to the Default Suite</span>
          </button>
          <button
            type="button"
            disabled={deleteSuiteSaving}
            onClick={() => void handleDeleteSuiteConfirm("deleteTestcases")}
            className="w-full rounded-lg border border-[var(--error)] px-4 py-3 text-left hover:bg-[var(--surface-secondary)] disabled:opacity-50"
          >
            <span className="block text-sm font-medium text-[var(--error-foreground)]">Delete suite and all test cases</span>
            <span className="mt-0.5 block text-xs text-[var(--muted)]">Permanently delete the suite and all its test cases</span>
          </button>
        </div>
        {deleteSuiteSaving && (
          <p className="mt-3 text-xs text-[var(--muted)]">Processing...</p>
        )}
        <div className="mt-4 flex justify-end">
          <Button
            variant="secondary"
            onClick={() => { if (!deleteSuiteSaving) setDeleteSuiteId(null); }}
            disabled={deleteSuiteSaving}
          >
            Cancel
          </Button>
        </div>
      </Modal>

      {/* ── Bulk Action Modal ── */}
      <Modal
        open={isBulkActionModalOpen}
        onClose={closeBulkActionModal}
        title="Bulk actions"
      >
        <p className="text-sm text-[var(--muted)]">
          <span className="font-medium text-[var(--foreground)]">{selectedCaseIds.length}</span>{" "}
          test case{selectedCaseIds.length === 1 ? "" : "s"} selected
        </p>

        <Field className="mt-4">
          <FieldLabel>Action</FieldLabel>
          <Select
            value={bulkAction}
            onChange={(e) => setBulkAction(e.target.value as BulkAction)}
          >
            <option value="">Select an action…</option>
            <option value="move">Move to suite</option>
            <option value="update">Update status / priority / severity / automation type</option>
            <option value="archive">Archive</option>
            <option value="delete">Delete</option>
          </Select>
        </Field>

        {bulkAction === "move" && (
          <Field className="mt-4">
            <FieldLabel>Target suite</FieldLabel>
            <Select
              value={bulkTargetSuiteId}
              onChange={(e) => setBulkTargetSuiteId(e.target.value)}
            >
              <option value="">Unassigned (no suite)</option>
              {suites.map((s) => (
                <option key={s.id} value={s.id}>{suiteNameMap.get(s.id) ?? s.name}</option>
              ))}
            </Select>
          </Field>
        )}

        {bulkAction === "update" && (
          <>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <Field>
              <FieldLabel>Status</FieldLabel>
              <Select value={bulkStatus} onChange={(e) => setBulkStatus(e.target.value)}>
                <option value={BULK_NO_CHANGE}>Leave unchanged</option>
                {TESTCASE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </Field>
            <Field>
              <FieldLabel>Priority</FieldLabel>
              <Select value={bulkPriority} onChange={(e) => setBulkPriority(e.target.value)}>
                <option value={BULK_NO_CHANGE}>Leave unchanged</option>
                {TESTCASE_PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
              </Select>
            </Field>
            <Field>
              <FieldLabel>Automation Type</FieldLabel>
              <Select value={bulkAutomationStatus} onChange={(e) => setBulkAutomationStatus(e.target.value)}>
                <option value={BULK_NO_CHANGE}>Leave unchanged</option>
                {TESTCASE_AUTOMATION_TYPES.map((a) => <option key={a} value={a}>{a}</option>)}
              </Select>
            </Field>
            <Field>
              <FieldLabel>Severity</FieldLabel>
              <Select value={bulkSeverity} onChange={(e) => setBulkSeverity(e.target.value)}>
                <option value={BULK_NO_CHANGE}>Leave unchanged</option>
                {TESTCASE_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </Field>
          </div>
          <p className="mt-2 text-[12px] text-[var(--muted)]">
            Only the fields you change are applied — anything left on &ldquo;Leave unchanged&rdquo; keeps its
            current value on every selected test case.
          </p>
          </>
        )}

        {bulkAction === "archive" && (
          <p className="mt-4 rounded-lg border border-[var(--warning)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--warning-foreground)]">
            All selected test cases will be archived.
          </p>
        )}

        {bulkAction === "delete" && (
          <p className="mt-4 rounded-lg border border-[var(--error)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--error-foreground)]">
            This permanently deletes the selected test cases. This action cannot be undone.
          </p>
        )}

        {bulkError && (
          <p className="mt-3 rounded-lg border border-[var(--error)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--error-foreground)]">
            {bulkError}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={closeBulkActionModal} disabled={bulkSaving}>
            Cancel
          </Button>
          <Button
            variant={bulkAction === "delete" ? "destructive" : "primary"}
            onClick={() => void handleBulkActionConfirm()}
            disabled={!bulkAction || bulkSaving}
          >
            {bulkSaving ? "Applying..." : "Confirm"}
          </Button>
        </div>
      </Modal>

      {/* ── Rename Suite Modal ── */}
      <Modal
        open={isRenameSuiteModalOpen}
        onClose={() => {
          if (isRenamingSuite) return;
          setIsRenameSuiteModalOpen(false);
          setRenameSuiteId(null);
          setRenameSuiteError("");
        }}
        title="Rename suite"
      >
        <Field className="mt-4">
          <FieldLabel>Suite name</FieldLabel>
          <Input
            type="text"
            value={renameSuiteInputValue}
            onChange={(e) => {
              setRenameSuiteInputValue(e.target.value);
              if (renameSuiteError && !validateSuiteName(e.target.value)) setRenameSuiteError("");
            }}
            placeholder="Enter suite name"
            maxLength={SUITE_NAME_MAX_LENGTH}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleRenameSuiteConfirm();
            }}
            autoFocus
          />
          {renameSuiteError ? (
            <FieldError>{renameSuiteError}</FieldError>
          ) : (
            renameSuiteInputValue.length >= SUITE_NAME_MAX_LENGTH && (
              <FieldHint className="text-[var(--warning-foreground)]">
                Suite name can&rsquo;t exceed {SUITE_NAME_MAX_LENGTH} characters.
              </FieldHint>
            )
          )}
        </Field>
        <Field className="mt-4">
          <FieldLabel>Description (optional)</FieldLabel>
          <Textarea
            value={renameSuiteDescription}
            onChange={(e) => setRenameSuiteDescription(e.target.value)}
            rows={3}
            maxLength={SUITE_TEXT_MAX_LENGTH}
            placeholder="What does this suite cover?"
          />
        </Field>
        <Field className="mt-4">
          <FieldLabel>Preconditions (optional)</FieldLabel>
          <Textarea
            value={renameSuitePreconditions}
            onChange={(e) => setRenameSuitePreconditions(e.target.value)}
            rows={3}
            maxLength={SUITE_TEXT_MAX_LENGTH}
            placeholder="What must be true before running these test cases?"
          />
        </Field>
        <div className="mt-5 flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => {
              if (isRenamingSuite) return;
              setIsRenameSuiteModalOpen(false);
              setRenameSuiteId(null);
              setRenameSuiteError("");
            }}
            disabled={isRenamingSuite}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleRenameSuiteConfirm()}
            disabled={!renameSuiteInputValue.trim() || isRenamingSuite}
          >
            {isRenamingSuite ? "Saving..." : "Save"}
          </Button>
        </div>
      </Modal>

      {/* ── Import Modal ── */}
      <ImportTestCasesModal
        projectId={projectId}
        defaultSuiteId={formSuiteId}
        defaultSuiteLabel={formSuiteId ? suiteNameMap.get(formSuiteId) ?? null : null}
        open={isImportModalOpen}
        onClose={() => setIsImportModalOpen(false)}
        onImported={(result) => {
          if (result.imported > 0) {
            void loadData();
            void loadSelectedSuiteCases();
          }
          if (result.expandSuiteIds?.length) {
            setExpandedSuiteIds((prev) => new Set([...prev, ...result.expandSuiteIds!]));
          }
          showImportToast(
            result.errors.length > 0
              ? `${result.imported} of ${result.total} test case${result.total !== 1 ? "s" : ""} imported, ${result.errors.length} skipped`
              : `${result.imported} test case${result.imported !== 1 ? "s" : ""} imported successfully`
          );
        }}
      />

      {importToast && (
        <div className="fixed bottom-5 right-5 z-[60] rounded-[var(--radius-control)] bg-[var(--toast-surface)] px-4 py-2.5 text-sm text-[var(--toast-foreground)] shadow-lg">
          {importToast}
        </div>
      )}
    </main>
  );
}
