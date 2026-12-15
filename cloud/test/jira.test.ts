// Which work type Legion uses for help requests and repair tickets.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseIssueType } from "../src/jira.ts";

// PLAT's real list on the demo site (15 Dec 2026), Epic first.
const plat = [
  { id: "10000", name: "Epic", subtask: false, hierarchyLevel: 1 },
  { id: "10002", name: "Task", subtask: false, hierarchyLevel: 0 },
  { id: "10003", name: "Sub-task", subtask: true, hierarchyLevel: -1 },
  { id: "10005", name: "Bug", subtask: false, hierarchyLevel: 0 },
  { id: "10022", name: "Story", subtask: false, hierarchyLevel: 0 },
  { id: "10043", name: "Initiative", subtask: false, hierarchyLevel: 3 },
];

test("help requests are Tasks, never Epics", () => {
  assert.equal(chooseIssueType(plat, "Task")?.name, "Task");
});

test("without a Task, a standard-level type is used, never an Epic or a subtask", () => {
  const noTask = plat.filter((type) => type.name !== "Task");
  assert.equal(chooseIssueType(noTask, "Task")?.name, "Bug");
  assert.equal(chooseIssueType(plat.filter((type) => type.hierarchyLevel !== 0), "Task"), undefined);
});

test("a translated Task still counts as Task", () => {
  const french = plat.map((type) => (type.name === "Task" ? { ...type, name: "Tâche", untranslatedName: "Task" } : type));
  assert.equal(chooseIssueType(french, "Task")?.id, "10002");
});
