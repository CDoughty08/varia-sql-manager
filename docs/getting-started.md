# Getting Started

Open **Help > Getting Started**, or search for Getting Started in the command palette. The read-only tab contains
offline guides for connecting to SQL Server, connecting to BigQuery, running a query, running queries across multiple servers, working with results, scheduling work with SQL Server Agent, and building and deploying with SSIS Studio. Search matches titles,
summaries and topic keywords. Filtering keeps the guide cards in the same columns. Related guides link the workflows together.

Command names, menu paths, shortcuts, mouse gestures and option values come from Varia's current catalogs and
applied window settings. Each shortcut names its lesson context: an editor shortcut is described for focus in the
SQL editor, even while you are reading Help. A scoped override that shadows another shortcut suppresses the
shadowed label. Unbound commands still show their menu or palette path.

Select a setting in a guide or choose **Open This Options Page** to bring its control into view. A gesture
link opens **Environment › Shortcuts › Mouse** at the corresponding gesture.

The examples contain fictional data. Changing sample authentication, query selection, sorting or filtering makes
no connection or SQL request. **Open Connect dialog** and **Open a blank query** are explicit entry points to the
real application. Options links open the relevant page; changes apply through the normal Options workflow.

The results illustration sorts numeric ranks, so text-sort modes do not change its order. Its copy explanation uses
your applied column-header option. The BigQuery illustration picks between in memory and windowed for three fictional result sizes by your
applied Keep results option, against a fictional amount of free result memory; it runs no query and connects to nothing. The multi-server illustration classifies fictional SQL Server, BigQuery, and Cross-Engine statements with Varia's real statement classifier and read-only guard; it runs no query and connects to nothing. The SSIS Studio illustration compares Restricted Mode and Trusted Tier A / Tier B workflows against your applied Enable SSIS Studio workspace setting; it opens no files, runs no builds and connects to nothing. Loading and unavailable guides keep their heading and All guides navigation;
a guide finishing its load leaves focus where you moved it.
If a guide fails to load, you can read other guides from All guides. Restart Varia to retry the failed guide.

In the SSIS Studio sample, pause the Data Viewer or step through fictional rows with **Next Buffer**.
Use the live Data Viewer to detach from a path or export buffered rows.

The guide tab has no SQL model and cannot be saved or recovered as a query. Reopening the same guide keeps its
section; choosing another guide starts at its beginning. Returning to All guides clears the search. Closing the tab
or restarting clears its reading state. Guides do not preserve query results or store completion progress.

To add or update a guide, follow [Help authoring](help-authoring.md).
