---
'openchameleon': minor
---

Add the management calls (`createExperiment`, `updateExperiment`, `activateExperiment`, `deactivateExperiment`, `swapExperiment`, `archiveExperiment`, `unarchiveExperiment`, `deleteExperiment`, `getActiveExperiment`, `getAllExperiments` and `getAllArchivedExperiments`) on every instance and on `chameleon.manage(name)`, and the static `OpenChameleon.manage(name, { storage })` for scripts and CI jobs (the CLI will use it), which reads only that instance's document. The main entry also exports the types `ArmInput`, `CreateExperimentOptions`, `Experiment`, `ExperimentArm`, `ExperimentChanges`, `ExperimentRef`, `ExperimentSpec`, `ExperimentState`, `HistoryEntry`, `ManageOptions`, `ManagementHandle`, `Swapped`, `WriteOptions` and `JsonValue`.
