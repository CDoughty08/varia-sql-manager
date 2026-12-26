# What other tools learned the hard way

Part of the [platform proposal](platform-proposal.md). These lessons shaped the design. They come from SSIS, SQL Server
Agent, Airflow, Kestra, Prefect, Dagster, Temporal, Durable Functions, Step Functions, Data Factory, NiFi, n8n, Node-RED,
Ansible, Jenkins, GitHub Actions, GitLab, Argo, Octopus, dbt and Airbyte. The sources are documentation, release notes and
issue trackers, read in December 2026.

## Where a product reversed its own decision

This is the strongest evidence, because the product paid to change.

| They first did | Then changed to | So Rune |
| --- | --- | --- |
| Airflow started every missed run when a schedule was switched on | [Off by default in 3.0](https://airflow.apache.org/docs/apache-airflow/stable/release_notes.html) | Shows what would start and asks |
| Airflow named each run by a date that was really the start of its data | [Planned time and data window are separate](https://cwiki.apache.org/confluence/display/AIRFLOW/AIP-39+Richer+scheduler_interval) | Numbers executions and passes the data window as a value |
| Airflow ran the newest code, even halfway through a run | [Runs stay on their version from 3.0](https://cwiki.apache.org/confluence/x/ZIqSEQ) | Keeps an execution on its release |
| Kestra let a restart move to another version of the flow | [Only a new execution can, from 2.1](https://kestra.io/docs/migration-guide/v2.1.0/restart-revision-deprecated) | Makes every retry a new execution with a parent |
| Airflow gave tasks no proper place to keep progress | [A state store from 3.3](https://cwiki.apache.org/confluence/spaces/AIRFLOW/pages/406623137/AIP-103+Task+State+Management) | Lets the graph [save progress with a step](platform-executions.md#keeping-a-value-between-executions). A small store on the server is set aside for later |
| Kestra kept sync positions where nobody could see them | [A visible store](https://kestra.io/docs/migration-guide/v0.19.0/state-store) | Keeps no hidden position. The graph reads and saves it in plain view |
| Kestra's loops recorded every turn in one growing execution, or needed a separate flow | [One inline loop in 2.0](https://kestra.io/blogs/scaling-loops) | Nests loops as containers and saves each item on its own |
| Kestra's workers used the control database directly | [They now call a controller](https://kestra.io/blogs/2026-09-01-kestra20-rebuild-engine) | Never lets a worker touch PostgreSQL |
| Prefect ended a run as failed when a task failed | [Prefect 3 can end it as completed](https://www.prefect.io/docs/v3/how-to-guides/migrate/upgrade-to-prefect-3) | Never ends an unhandled failure as success |
| Data Factory let a step run for 7 days by default | [12 hours](https://techcommunity.microsoft.com/blog/azuredatafactoryblog/azure-data-factory-changing-default-pipeline-activity-timeout/3598729) | Suggests 12 hours for a new job |
| GitHub dropped a waiting run when a newer one came | [A real queue is now an option](https://github.com/orgs/community/discussions/12835) | Lets you choose, and records every skipped start |
| Airbyte emptied a table before loading it again | [Old data stays until the new load succeeds](https://docs.airbyte.com/platform/operator-guides/refreshes) | Offers a template that loads beside the live table and swaps them |
| n8n ran whatever was last saved | [Draft and published are separate in 2.0](https://docs.n8n.io/2-0-breaking-changes/) | Runs only releases from jobs, and never unsaved work in Production |
| NiFi built its own version store | [Moving to ordinary Git](https://nifi.apache.org/registry.html) | Uses your Git from the first day |
| SSIS checked every connection when a package opened | [An option to skip it, in 2020](https://techcommunity.microsoft.com/blog/ssis/accelerate-the-opening-of-ssis-package-in-ssdt/1607099) | Never connects to anything to open a graph |

Kestra also shows what a late change of mind costs. Version 2.0 changed [what parallel branches do when one
fails](https://kestra.io/docs/migration-guide/v2.0.0/parallel-dag-on-child-failure), so old files behaved differently
after an upgrade. That is why a Rune project records the rules it was written for.

## Jobs that need other jobs

SQL Server Agent has nothing for this. Tools that do have it mostly go wrong on *which* run counts:

- In Airflow you type the time offset between two jobs, and it [breaks when the other schedule
  changes](https://github.com/apache/airflow/issues/26429). Rune works out the pairing and shows it as a sentence.
- In AutoSys a job that is switched to do nothing still [counts as a
  success](https://techdocs.broadcom.com/us/en/ca-enterprise-software/intelligent-automation/autosys-workload-automation/12-1-01/scheduling/ae-scheduling/manage-your-jobs/job-states.html)
  for the jobs behind it. In Rune a disabled job never counts as done.
- A Dagster user reports that a [repair in the morning](https://github.com/dagster-io/dagster/issues/34067) did not
  start the job that had been waiting. In Rune it does.

## What to copy

- **Kestra:** automation in readable text with a form beside it, and a plain choice of what happens to a second start.
- **Dagster and dbt:** say what data a graph produces, and load it again by window.
- **Temporal and Durable Functions:** a wait of three days costs nothing, and long work survives a restart.
- **SSIS:** a canvas where you can see rows move, containers that nest, and bad rows on their own path.
- **SQL Server Agent:** one execution of a job at a time, and jobs kept apart from the work they run.
- **Ansible:** nothing to install on the machines first, and a preview before a change.
