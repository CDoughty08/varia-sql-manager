# Object Explorer catalogue

<!-- Generated from src/shared/explorer/catalog.ts. Regenerate with: npx vitest run tests/explorer-catalog.test.ts -u -->

The tree Object Explorer serves, in SSMS order. Each folder lists its static subfolders first, then its rows. "Since" is
the first SQL Server version (ProductMajorVersion) that has a folder; older servers do not show it. Planned folders are
part of SSMS's tree but not served yet. Cloud editions (EngineEdition 5, 6, 9, 11 and 12) show only the folders marked
for them. A server whose catalog columns are newer than its reported version, such as Azure SQL Database or Managed
Instance (both report version 12), is treated as the version those columns belong to. The backend embeds the same data
as `backend/Varia.Backend/Explorer/explorer-catalog.json`.

## Server

A server with no saved expansion (first connected this run, or never shown connected before) expands on connect; its folders
stay collapsed. Otherwise a connect restores the nodes it last showed expanded: at Varia's last close, or when it was lost
or disconnected (collapsed if it showed none, or if the session file predates this).

| Folder | Id | Since | Cloud editions | Lists (query) | Filters |
| --- | --- | --- | --- | --- | --- |
| Databases | `databases` | — | Yes | Database (`userDatabases`) | Name, Owner, Creation Date |
| Databases › System Databases | `systemDatabases` | — | Yes | Database (`systemDatabases`) | — |
| Databases › Database Snapshots | `databaseSnapshots` | — | No | Database (`databaseSnapshots`) | Name, Creation Date |
| Security | `serverSecurity` | — | No | — | — |
| Security › Logins | `logins` | — | No | Login (`logins`) | Name, Creation Date |
| Security › Server Roles | `serverRoles` | — | No | Server Role (`serverRoles`) | Name |
| Security › Credentials | `credentials` | — | No | Credential (`credentials`) | Name |
| Security › Cryptographic Providers | `cryptographicProviders` | — | No | Cryptographic Provider (`cryptographicProviders`) | — |
| Security › Audits | `audits` | — | No | Audit (`audits`) | — |
| Security › Server Audit Specifications | `serverAuditSpecifications` | — | No | Server Audit Specification (`serverAuditSpecifications`) | — |
| Server Objects | `serverObjects` | — | No | — | — |
| Server Objects › Backup Devices | `backupDevices` | — | No | Backup Device (`backupDevices`) | — |
| Server Objects › Endpoints | — | — | — | Planned: System Endpoints, Database Mirroring, Service Broker, TSQL | — |
| Server Objects › Linked Servers | `linkedServers` | — | No | Linked Server (`linkedServers`) | Name |
| Server Objects › Linked Servers › Providers | — | — | — | Planned | — |
| Server Objects › Triggers | `serverTriggers` | — | No | Trigger (`serverTriggers`) | — |
| Replication | — | — | — | Planned | — |
| PolyBase | — | 2019 (15) | — | Planned | — |
| Always On High Availability | — | — | — | Planned | — |
| Management | `management` | — | No | — | — |
| Management › Policy Management | — | — | — | Planned | — |
| Management › Data Collection | — | — | — | Planned | — |
| Management › Resource Governor | — | — | — | Planned | — |
| Management › Extended Events | — | — | — | Planned | — |
| Management › Maintenance Plans | — | — | — | Planned | — |
| Management › SQL Server Logs | `sqlServerLogs` | — | No | SQL Server Log (`serverErrorLogs`) | — |
| Management › Database Mail | — | — | — | Planned | — |
| Management › Distributed Transaction Coordinator | — | — | — | Planned | — |
| Management › Legacy | — | — | — | Planned | — |
| Integration Services Catalogs | `integrationServicesCatalogs` | 2016 (13) | Yes | Integration Services Catalog (`ssisCatalogs`) | — |
| SQL Server Agent | `agent` node | — | No | Its own node; SQL Server Agent platforms `windows`, `linux`, `managedInstance` | — |
| XEvent Profiler | — | — | — | Planned | — |

## Database

A database expands only while it is online (or in emergency mode). Expanding one the login cannot open shows why on a row below it. Snapshots have the same folders.

| Folder | Id | Since | Cloud editions | Lists (query) | Filters |
| --- | --- | --- | --- | --- | --- |
| Database Diagrams | — | — | — | Planned | — |
| Tables | `tables` | — | Yes | Table (`tables`) | Name, Schema, Owner, Creation Date |
| Tables › System Tables | `systemTables` | — | Yes | Table (`systemTables`) | Name, Schema |
| Tables › FileTables | `fileTables` | — | Yes | Table (`fileTables`) | Name, Schema, Owner, Creation Date |
| Tables › External Tables | `externalTables` | 2016 (13) | Yes | Table (`externalTables`) | Name, Schema, Owner, Creation Date |
| Tables › Graph Tables | `graphTables` | 2017 (14) | Yes | Table (`graphTables`) | Name, Schema, Owner, Creation Date |
| Tables › Dropped Ledger Tables | `droppedLedgerTables` | 2022 (16) | Yes | Table (`droppedLedgerTables`) | Name, Schema |
| Views | `views` | — | Yes | View (`views`) | Name, Schema, Owner, Creation Date |
| Views › System Views | `systemViews` | — | Yes | View (`systemViews`) | Name, Schema |
| Views › Dropped Ledger Views | `droppedLedgerViews` | 2022 (16) | Yes | View (`droppedLedgerViews`) | Name, Schema |
| External Resources | `externalResources` | 2016 (13) | Yes | — | — |
| External Resources › External Data Sources | `externalDataSources` | 2016 (13) | Yes | External Data Source (`externalDataSources`) | Name |
| External Resources › External File Formats | `externalFileFormats` | 2016 (13) | Yes | External File Format (`externalFileFormats`) | Name |
| External Resources › External Libraries | — | — | — | Planned | — |
| External Resources › External Languages | — | — | — | Planned | — |
| External Resources › External Models | — | — | — | Planned | — |
| Synonyms | `synonyms` | — | Yes | Synonym (`synonyms`) | Name, Schema, Owner, Creation Date |
| Programmability | `programmability` | — | Yes | — | — |
| Programmability › Stored Procedures | `storedProcedures` | — | Yes | Stored Procedure (`procedures`) | Name, Schema, Owner, Creation Date |
| Programmability › Stored Procedures › System Stored Procedures | `systemStoredProcedures` | — | Yes | Stored Procedure (`systemProcedures`) | Name, Schema |
| Programmability › Functions | `functions` | — | Yes | — | — |
| Programmability › Functions › Table-valued Functions | `tableValuedFunctions` | — | Yes | Function (`tableValuedFunctions`) | Name, Schema, Owner, Creation Date |
| Programmability › Functions › Scalar-valued Functions | `scalarValuedFunctions` | — | Yes | Function (`scalarFunctions`) | Name, Schema, Owner, Creation Date |
| Programmability › Functions › Aggregate Functions | `aggregateFunctions` | — | Yes | Function (`aggregateFunctions`) | Name, Schema |
| Programmability › Functions › System Functions | — | — | — | Planned | — |
| Programmability › Database Triggers | `databaseTriggers` | — | Yes | Trigger (`databaseTriggers`) | Name |
| Programmability › Assemblies | `assemblies` | — | Yes | Assembly (`assemblies`) | Name, Owner, Creation Date |
| Programmability › Types | `types` | — | Yes | — | — |
| Programmability › Types › System Data Types | — | — | — | Planned | — |
| Programmability › Types › User-Defined Data Types | `userDefinedDataTypes` | — | Yes | Type (`aliasTypes`) | Name, Schema |
| Programmability › Types › User-Defined Table Types | `userDefinedTableTypes` | — | Yes | Table Type (`tableTypes`) | Name, Schema |
| Programmability › Types › User-Defined Types | `userDefinedTypes` | — | Yes | Type (`clrTypes`) | Name, Schema |
| Programmability › Types › XML Schema Collections | `xmlSchemaCollections` | — | Yes | XML Schema Collection (`xmlSchemaCollections`) | Name, Schema |
| Programmability › Rules | `rules` | — | Yes | Rule (`rules`) | Name, Schema |
| Programmability › Defaults | `defaults` | — | Yes | Default (`defaults`) | Name, Schema |
| Programmability › Plan Guides | `planGuides` | — | Yes | Plan Guide (`planGuides`) | Name |
| Programmability › Sequences | `sequences` | — | Yes | Sequence (`sequences`) | Name, Schema, Owner, Creation Date |
| Query Store | `queryStore` | 2016 (13) | Yes | Query Store View (`queryStoreViews`) | — |
| Service Broker | — | — | — | Planned | — |
| Storage | `storage` | — | Yes | — | — |
| Storage › Full Text Catalogs | `fullTextCatalogs` | — | Yes | Full-Text Catalog (`fullTextCatalogs`) | Name |
| Storage › Partition Schemes | `partitionSchemes` | — | Yes | Partition Scheme (`partitionSchemes`) | Name |
| Storage › Partition Functions | `partitionFunctions` | — | Yes | Partition Function (`partitionFunctions`) | Name, Creation Date |
| Storage › Full Text Stoplists | `fullTextStoplists` | — | Yes | Full-Text Stoplist (`fullTextStoplists`) | Name |
| Storage › Search Property Lists | `searchPropertyLists` | — | Yes | Search Property List (`searchPropertyLists`) | Name |
| Security | `databaseSecurity` | — | Yes | — | — |
| Security › Users | `users` | — | Yes | User (`users`) | Name, Creation Date |
| Security › Roles | `roles` | — | Yes | — | — |
| Security › Roles › Database Roles | `databaseRoles` | — | Yes | Database Role (`databaseRoles`) | Name, Owner |
| Security › Roles › Application Roles | `applicationRoles` | — | Yes | Application Role (`applicationRoles`) | Name |
| Security › Schemas | `schemas` | — | Yes | Schema (`schemas`) | Name, Owner |
| Security › Asymmetric Keys | `asymmetricKeys` | — | Yes | Asymmetric Key (`asymmetricKeys`) | Name |
| Security › Certificates | `certificates` | — | Yes | Certificate (`certificates`) | Name |
| Security › Symmetric Keys | `symmetricKeys` | — | Yes | Symmetric Key (`symmetricKeys`) | Name |
| Security › Always Encrypted Keys | `alwaysEncryptedKeys` | 2016 (13) | Yes | — | — |
| Security › Always Encrypted Keys › Column Master Keys | `columnMasterKeys` | 2016 (13) | Yes | Column Master Key (`columnMasterKeys`) | Name |
| Security › Always Encrypted Keys › Column Encryption Keys | `columnEncryptionKeys` | 2016 (13) | Yes | Column Encryption Key (`columnEncryptionKeys`) | Name |
| Security › Database Audit Specifications | `databaseAuditSpecifications` | — | Yes | Database Audit Specification (`databaseAuditSpecifications`) | Name |
| Security › Security Policies | `securityPolicies` | 2016 (13) | Yes | Security Policy (`securityPolicies`) | Name, Schema |
| Security › Database Scoped Credentials | — | 2016 (13) | — | Planned | — |

## Group by Schema

SSMS 2022's Group by Schema (Options › SQL Server Object Explorer › Commands, `objectExplorer.groupBySchema`, or the
toolbar's Group by Schema button) moves a database's schema-scoped folders below one row per schema. The database lists
the folders that stay below it, then its schemas (query `schemaGroups`): every schema but the fixed database roles'
ones, and `guest`, `INFORMATION_SCHEMA` and `sys` only while they hold an object. A schema row has the folders below,
listing that schema's objects by name alone (the row already says the schema). A folder below a schema row is filtered on
its own and offers every filter property of the folder but Schema. Children requests for a database and its folders say
that grouping is on (`groupBySchema`); a schema row and its folders are named by their schema, so they need not.
Search Objects' Reveal walks the grouped path while the option is on.

Each arrangement keeps its place while the server stays connected: switching the option opens the folders that were open
in that arrangement again and selects the row that was selected, unless the selection has moved to a row that both
arrangements show. A database that is collapsed meanwhile does so when it is next expanded.

| Folder | Id | Shows below |
| --- | --- | --- |
| Tables | `tables` | A schema row |
| Tables › System Tables | `systemTables` | A schema row |
| Tables › FileTables | `fileTables` | A schema row |
| Tables › External Tables | `externalTables` | A schema row |
| Tables › Graph Tables | `graphTables` | A schema row |
| Tables › Dropped Ledger Tables | `droppedLedgerTables` | A schema row |
| Views | `views` | A schema row |
| Views › System Views | `systemViews` | A schema row |
| Views › Dropped Ledger Views | `droppedLedgerViews` | A schema row |
| Synonyms | `synonyms` | A schema row |
| Programmability | `programmability` | A schema row and the database |
| Programmability › Stored Procedures | `storedProcedures` | A schema row |
| Programmability › Stored Procedures › System Stored Procedures | `systemStoredProcedures` | A schema row |
| Programmability › Functions | `functions` | A schema row |
| Programmability › Functions › Table-valued Functions | `tableValuedFunctions` | A schema row |
| Programmability › Functions › Scalar-valued Functions | `scalarValuedFunctions` | A schema row |
| Programmability › Functions › Aggregate Functions | `aggregateFunctions` | A schema row |
| Programmability › Database Triggers | `databaseTriggers` | The database |
| Programmability › Assemblies | `assemblies` | The database |
| Programmability › Types | `types` | A schema row |
| Programmability › Types › User-Defined Data Types | `userDefinedDataTypes` | A schema row |
| Programmability › Types › User-Defined Table Types | `userDefinedTableTypes` | A schema row |
| Programmability › Types › User-Defined Types | `userDefinedTypes` | A schema row |
| Programmability › Types › XML Schema Collections | `xmlSchemaCollections` | A schema row |
| Programmability › Rules | `rules` | A schema row |
| Programmability › Defaults | `defaults` | A schema row |
| Programmability › Plan Guides | `planGuides` | The database |
| Programmability › Sequences | `sequences` | A schema row |

The folders that move are those below Tables, Views, Synonyms, Programmability; every other database folder stays below the database.

## Object children

Child folders list their rows by name, except Columns and Parameters, which keep the object's order. An SSIS project's Packages list
by name, then `package_id`, and page by both (a package name can be longer than a sysname). Every other kind is a leaf.

| Kind | Subtypes | Children |
| --- | --- | --- |
| `table` | none, `appendOnlyLedger`, `graphNode`, `graphEdge`, `fileTable`, `system` | Columns, Keys, Constraints, Triggers, Indexes, Statistics |
| `table` | `systemVersioned`, `updatableLedger` | Its history table first, then Columns, Keys, Constraints, Triggers, Indexes, Statistics |
| `table` | `history`, `ledgerHistory`, `droppedLedger` | Columns, Indexes, Statistics |
| `table` | `external` | Columns, Statistics |
| `view` | none, `system`, `ledger`, `droppedLedger` | Columns, Triggers, Indexes, Statistics |
| `procedure` | none, `sql`, `clr`, `extended`, `replicationFilter`, `system` | Parameters |
| `function` | none, `scalar`, `clrScalar`, `aggregate` | Parameters |
| `function` | `inline`, `tableValued`, `clrTableValued` | Columns, Parameters |
| `tableType` | any | Columns, Keys, Constraints, Indexes |
| `ssisCatalog` | any | Folder rows (`ssisFolders`) |
| `ssisFolder` | any | Projects, Environments |
| `ssisProject` | any | Packages |
| `agent` | any | Jobs, Job Activity Monitor (its own node), Alerts, Operators, Proxies, Error Logs |
| `agentProxySubsystem` | any | Proxy rows (`agentProxies`) |
| `bqProject` | any | Dataset rows (`bqDatasets`) |
| `bqDataset` | any | Tables, Views, Materialized Views, External Tables, Routines, Models |
| `bqTable` | none, `snapshot`, `clone` | Columns |
| `bqView` | any | Columns |
| `bqMaterializedView` | any | Columns |
| `bqExternalTable` | any | Columns |
| `bqColumn` | none, `struct` | Column rows (`bqFields`) |

| Folder | Id | Below | Lists (query) |
| --- | --- | --- | --- |
| Columns | `columns` | `table`, `view`, `function`, `tableType` | Column (`columns`) |
| Keys | `keys` | `table`, `tableType` | Key (`keys`) |
| Constraints | `constraints` | `table`, `tableType` | Constraint (`constraints`) |
| Triggers | `tableTriggers` | `table`, `view` | Trigger (`tableTriggers`) |
| Indexes | `indexes` | `table`, `view`, `tableType` | Index (`indexes`) |
| Statistics | `statistics` | `table`, `view` | Statistic (`statistics`) |
| Parameters | `parameters` | `procedure`, `function` | Parameter, Return value (`parameters`) |
| Projects | `ssisProjects` | `ssisFolder` | Project (`ssisProjects`) |
| Environments | `ssisEnvironments` | `ssisFolder` | Environment (`ssisEnvironments`) |
| Packages | `ssisPackages` | `ssisProject` | Package (`ssisPackages`) |
| Jobs | `agentJobs` | `agent` | Job (`agentJobs`) |
| Alerts | `agentAlerts` | `agent` | Alert (`agentAlerts`) |
| Operators | `agentOperators` | `agent` | Operator (`agentOperators`) |
| Proxies | `agentProxies` | `agent` | Proxy Subsystem (`agentProxySubsystems`) |
| Unassigned Proxies | `agentUnassignedProxies` | `agent` | Proxy (`agentUnassignedProxies`) |
| Error Logs | `agentErrorLogs` | `agent` | Error Log (`agentErrorLogs`) |
| Tables | `bqTables` | `bqDataset` | Table (`bqTables`) |
| Views | `bqViews` | `bqDataset` | View (`bqViews`) |
| Materialized Views | `bqMaterializedViews` | `bqDataset` | Materialized View (`bqMaterializedViews`) |
| External Tables | `bqExternalTables` | `bqDataset` | External Table (`bqExternalTables`) |
| Routines | `bqRoutines` | `bqDataset` | Routine (`bqRoutines`) |
| Models | `bqModels` | `bqDataset` | Model (`bqModels`) |
| Columns | `bqColumns` | `bqTable`, `bqView`, `bqMaterializedView`, `bqExternalTable` | Column (`bqColumns`) |

## SQL Server Agent

The server's SQL Server Agent node is its own node (a singleton: its ref names only its kind), after the server's folders, on the
servers Agent runs on (docs/sql-server-agent.md); BigQuery connections have none. Its
children follow SSMS: Jobs, Job Activity Monitor (a leaf; double-clicking it opens Job Activity Monitor), Alerts, Operators, Proxies (a row per
subsystem, by its step-type label, then Unassigned Proxies) and Error Logs. Which of them a login sees depends on its Agent role, read when the node
expands: sysadmin sees all; SQLAgentOperatorRole Jobs, Job Activity Monitor, Alerts and Operators; SQLAgentReaderRole and
SQLAgentUserRole Jobs and Job Activity Monitor (a User sees only its own jobs, as msdb's sysjobs_view filters them). Proxies and Error
Logs are sysadmin's alone: msdb lets no Agent role read the proxy tables, and the error logs come from xp_enumerrorlogs. A
login in none of the roles gets PERMISSION_DENIED naming them; with Agent stopped or Agent XPs off the node lists nothing and
says why (AGENT_DISABLED). The node's chips say the Agent service's state when it is not running and the jobs running, and its
sublabel says Agent XPs disabled while that option is 0 (Live status). Where xp_enumerrorlogs returns no list (SQL Server on
Linux), Error Logs lists Current alone. The Jobs folder filters by Name, Owner, Creation Date and Category, and its Filter by
Category › (Filter by Category… on macOS) sets the Category filter from a list of the categories (docs/sql-server-agent.md, Job
categories). Search Objects finds the jobs the login may read, operators and, where the Alerts folder
is served, alerts; Ctrl+Q reveals them below the node. Copy Name copies
a job, alert, operator or proxy name unquoted, as the msdb procedures take it. The platform gates come from the Agent catalogue:

| Node | Id | Served on |
| --- | --- | --- |
| SQL Server Agent | `agent` node | SQL Server Agent platforms `windows`, `linux`, `managedInstance` |
| Job Activity Monitor | `agentJobActivity` node | SQL Server Agent platforms `windows`, `linux`, `managedInstance` |
| Jobs | `agentJobs` | SQL Server Agent platforms `windows`, `linux`, `managedInstance` |
| Alerts | `agentAlerts` | SQL Server Agent platforms `windows` |
| Operators | `agentOperators` | SQL Server Agent platforms `windows`, `linux`, `managedInstance` |
| Proxies | `agentProxies` | SQL Server Agent platforms `windows`, `linux` |
| Unassigned Proxies | `agentUnassignedProxies` | SQL Server Agent platforms `windows`, `linux` |
| Error Logs | `agentErrorLogs` | SQL Server Agent platforms `windows`, `linux`, `managedInstance` |

## Node kinds (75)

Icons are ids of the [icon registry](icons.md): Varia's own stroke icons or codicons. Folders show `folder` (`folder-opened` while expanded).
Inserts is what dragging the node into a query or Copy Name produces; names are bracket-quoted with `]` doubled.

| Kind | Title | Scope | Icons | SMO | Scriptable | Inserts |
| --- | --- | --- | --- | --- | --- | --- |
| `server` | Server | `server` | `server` | Server | No | — |
| `login` | Login | `serverObject` | `login` | Login | Yes | `[name]` |
| `serverRole` | Server Role | `serverObject` | `role` | ServerRole | Yes | `[name]` |
| `credential` | Credential | `serverObject` | `key` | Credential | Yes | `[name]` |
| `cryptographicProvider` | Cryptographic Provider | `serverObject` | `circuit-board` | CryptographicProvider | Yes | `[name]` |
| `audit` | Audit | `serverObject` | `shield` | Audit | Yes | `[name]` |
| `serverAuditSpecification` | Server Audit Specification | `serverObject` | `shield` | ServerAuditSpecification | Yes | `[name]` |
| `backupDevice` | Backup Device | `serverObject` | `archive` | BackupDevice | Yes | `[name]` |
| `linkedServer` | Linked Server | `serverObject` | `remote` | LinkedServer | Yes | `[name]` |
| `serverTrigger` | Trigger | `serverObject` | `zap` | ServerDdlTrigger | Yes | `[name]` |
| `serverErrorLog` | SQL Server Log | `serverObject` | `output` | — | No | — |
| `database` | Database | `database` | `database`; `snapshot` → `device-camera` | Database | Yes | `[name]` |
| `user` | User | `databaseObject` | `person` | User | Yes | `[name]` |
| `databaseRole` | Database Role | `databaseObject` | `role` | DatabaseRole | Yes | `[name]` |
| `applicationRole` | Application Role | `databaseObject` | `role` | ApplicationRole | Yes | `[name]` |
| `schema` | Schema | `databaseObject` | `symbol-namespace` | Schema | Yes | `[name]` |
| `assembly` | Assembly | `databaseObject` | `package` | SqlAssembly | Yes | `[name]` |
| `asymmetricKey` | Asymmetric Key | `databaseObject` | `key` | AsymmetricKey | Yes | `[name]` |
| `certificate` | Certificate | `databaseObject` | `workspace-trusted` | Certificate | Yes | `[name]` |
| `symmetricKey` | Symmetric Key | `databaseObject` | `key` | SymmetricKey | Yes | `[name]` |
| `columnMasterKey` | Column Master Key | `databaseObject` | `key` | ColumnMasterKey | Yes | `[name]` |
| `columnEncryptionKey` | Column Encryption Key | `databaseObject` | `key` | ColumnEncryptionKey | Yes | `[name]` |
| `databaseAuditSpecification` | Database Audit Specification | `databaseObject` | `shield` | DatabaseAuditSpecification | Yes | `[name]` |
| `databaseTrigger` | Trigger | `databaseObject` | `zap` | DatabaseDdlTrigger | Yes | `[name]` |
| `externalDataSource` | External Data Source | `databaseObject` | `cloud` | ExternalDataSource | Yes | `[name]` |
| `externalFileFormat` | External File Format | `databaseObject` | `file-code` | ExternalFileFormat | Yes | `[name]` |
| `fullTextCatalog` | Full-Text Catalog | `databaseObject` | `book` | FullTextCatalog | Yes | `[name]` |
| `fullTextStoplist` | Full-Text Stoplist | `databaseObject` | `circle-slash` | FullTextStopList | Yes | `[name]` |
| `partitionScheme` | Partition Scheme | `databaseObject` | `split-horizontal` | PartitionScheme | Yes | `[name]` |
| `partitionFunction` | Partition Function | `databaseObject` | `symbol-ruler` | PartitionFunction | Yes | `[name]` |
| `searchPropertyList` | Search Property List | `databaseObject` | `list-flat` | SearchPropertyList | Yes | `[name]` |
| `planGuide` | Plan Guide | `databaseObject` | `milestone` | PlanGuide | Yes | `[name]` |
| `queryStoreView` | Query Store View | `databaseObject` | `graph` | — | No | — |
| `table` | Table | `schemaObject` | `table`; `history` → `history`; `ledgerHistory` → `history`; `updatableLedger` → `verified`; `appendOnlyLedger` → `verified`; `graphNode` → `type-hierarchy`; `graphEdge` → `git-compare`; `fileTable` → `file`; `external` → `cloud`; `droppedLedger` → `trash` | Table | Yes | `[schema].[name]` |
| `view` | View | `schemaObject` | `view`; `ledger` → `verified`; `droppedLedger` → `trash` | View | Yes | `[schema].[name]` |
| `synonym` | Synonym | `schemaObject` | `link` | Synonym | Yes | `[schema].[name]` |
| `procedure` | Stored Procedure | `schemaObject` | `procedure` | StoredProcedure | Yes | `[schema].[name]` |
| `function` | Function | `schemaObject` | `symbol-function` | UserDefinedFunction; `aggregate` → UserDefinedAggregate | Yes | `[schema].[name]` |
| `sequence` | Sequence | `schemaObject` | `symbol-numeric` | Sequence | Yes | `[schema].[name]` |
| `type` | Type | `schemaObject` | `symbol-structure` | UserDefinedDataType; `clr` → UserDefinedType | Yes | `[schema].[name]` |
| `tableType` | Table Type | `schemaObject` | `table` | UserDefinedTableType | Yes | `[schema].[name]` |
| `xmlSchemaCollection` | XML Schema Collection | `schemaObject` | `code` | XmlSchemaCollection | Yes | `[schema].[name]` |
| `rule` | Rule | `schemaObject` | `law` | Rule | Yes | `[schema].[name]` |
| `default` | Default | `schemaObject` | `symbol-constant` | Default | Yes | `[schema].[name]` |
| `securityPolicy` | Security Policy | `schemaObject` | `shield` | SecurityPolicy | Yes | `[schema].[name]` |
| `column` | Column | `child` | `symbol-field`; `primaryKey` → `key`; `foreignKey` → `key-arrow`; `computed` → `symbol-operator` | Column | No | `[name]` |
| `key` | Key | `child` | `key`; `unique` → `symbol-key`; `foreign` → `key-arrow` | Index; `foreign` → ForeignKey | Yes | `[name]` |
| `constraint` | Constraint | `child` | `pass`; `default` → `symbol-constant`; `edge` → `link` | Check; `default` → DefaultConstraint; `edge` → EdgeConstraint | Yes | `[name]` |
| `trigger` | Trigger | `child` | `zap` | Trigger | Yes | `[name]` |
| `index` | Index | `child` | `list-ordered`; `clusteredColumnstore` → `layers`; `nonclusteredColumnstore` → `layers` | Index | Yes | `[name]` |
| `statistic` | Statistic | `child` | `graph` | Statistic | Yes | `[name]` |
| `parameter` | Parameter | `child` | `symbol-parameter` | Parameter | No | the name as is (`@name`) |
| `returnValue` | Return value | `childUnnamed` | `arrow-left` | — | No | — |
| `ssisCatalog` | Integration Services Catalog | `ssisCatalog` | `database` | — | No | — |
| `ssisFolder` | Folder | `ssisFolder` | `folder-library` | — | No | — |
| `ssisProject` | Project | `ssisFolderObject` | `project` | — | No | — |
| `ssisPackage` | Package | `ssisProjectObject` | `package`; `child` → `symbol-file` | — | No | — |
| `ssisEnvironment` | Environment | `ssisFolderObject` | `symbol-variable` | — | No | — |
| `agent` | SQL Server Agent | `server` | `agent` | — | No | — |
| `agentJobActivity` | Job Activity Monitor | `server` | `agent-activity` | — | No | — |
| `agentJob` | Job | `serverObject` | `agent-job` | Job | Yes | the name as is (`@name`) |
| `agentAlert` | Alert | `serverObject` | `bell` | Alert | Yes | the name as is (`@name`) |
| `agentOperator` | Operator | `serverObject` | `agent-operator` | Operator | Yes | the name as is (`@name`) |
| `agentProxySubsystem` | Proxy Subsystem | `serverObject` | `folder` | — | No | — |
| `agentProxy` | Proxy | `serverObject` | `agent-proxy` | ProxyAccount | Yes | the name as is (`@name`) |
| `agentErrorLog` | Error Log | `serverObject` | `output` | — | No | — |
| `bqProject` | Project | `bqProject` | `project` | — | No | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |
| `bqDataset` | Dataset | `bqDataset` | `database` | — | No | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |
| `bqTable` | Table | `bqObject` | `table`; `snapshot` → `device-camera` | — | Yes | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |
| `bqView` | View | `bqObject` | `view` | — | Yes | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |
| `bqMaterializedView` | Materialized View | `bqObject` | `layers` | — | Yes | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |
| `bqExternalTable` | External Table | `bqObject` | `cloud` | — | Yes | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |
| `bqRoutine` | Routine | `bqObject` | `symbol-function`; `procedure` → `procedure` | — | Yes | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |
| `bqModel` | Model | `bqObject` | `circuit-board` | — | No | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |
| `bqColumn` | Column | `bqField` | `symbol-field`; `struct` → `symbol-structure` | — | No | BigQuery's backtick-quoted path (`` `project.dataset.table` ``) |

## Node identity

A node is an object ref, or a folder below its nearest object (the server, a database, or a parent object). Refs carry
names, never paths or object ids, and each scope fixes which fields a ref has. Names are 1 to 128 UTF-16 code units,
used verbatim (never trimmed), without U+0000; a kind may allow a longer name of its own, up to 4514, if it
owns no folders, history row or rows (those name their owner as a sysname, so the backend refuses such a catalogue).
SSIS Catalog objects carry their folder (`ssisFolder`) and project (`ssisProject`) by name instead of a database.
BigQuery objects carry their `project`, `dataset` and (for a column) `table`, and keep to BigQuery's own name rules and
lengths (`src/shared/bigquery/names.ts`) instead, a column's name being its dot-joined field path; no sysname names them.

| Scope | Requires | Forbids | Kinds |
| --- | --- | --- | --- |
| `server` | — | `database`, `schema`, `name`, `parent`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `server`, `agent`, `agentJobActivity` |
| `serverObject` | `name` | `database`, `schema`, `parent`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `login`, `serverRole`, `credential`, `cryptographicProvider`, `audit`, `serverAuditSpecification`, `backupDevice`, `linkedServer`, `serverTrigger`, `serverErrorLog`, `agentJob`, `agentAlert`, `agentOperator`, `agentProxySubsystem`, `agentProxy`, `agentErrorLog` |
| `database` | `name` | `database`, `schema`, `parent`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `database` |
| `databaseObject` | `database`, `name` | `schema`, `parent`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `user`, `databaseRole`, `applicationRole`, `schema`, `assembly`, `asymmetricKey`, `certificate`, `symmetricKey`, `columnMasterKey`, `columnEncryptionKey`, `databaseAuditSpecification`, `databaseTrigger`, `externalDataSource`, `externalFileFormat`, `fullTextCatalog`, `fullTextStoplist`, `partitionScheme`, `partitionFunction`, `searchPropertyList`, `planGuide`, `queryStoreView` |
| `schemaObject` | `database`, `schema`, `name` | `parent`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `table`, `view`, `synonym`, `procedure`, `function`, `sequence`, `type`, `tableType`, `xmlSchemaCollection`, `rule`, `default`, `securityPolicy` |
| `child` | `database`, `parent`, `name` | `schema`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `column`, `key`, `constraint`, `trigger`, `index`, `statistic`, `parameter` |
| `childUnnamed` | `database`, `parent` | `schema`, `name`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `returnValue` |
| `ssisCatalog` | `name` | `database`, `schema`, `parent`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `ssisCatalog` |
| `ssisFolder` | `name` | `database`, `schema`, `parent`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `ssisFolder` |
| `ssisFolderObject` | `ssisFolder`, `name` | `database`, `schema`, `parent`, `ssisProject`, `project`, `dataset`, `table` | `ssisProject`, `ssisEnvironment` |
| `ssisProjectObject` | `ssisFolder`, `ssisProject`, `name` | `database`, `schema`, `parent`, `project`, `dataset`, `table` | `ssisPackage` |
| `bqProject` | `name` | `database`, `schema`, `parent`, `ssisFolder`, `ssisProject`, `project`, `dataset`, `table` | `bqProject` |
| `bqDataset` | `project`, `name` | `database`, `schema`, `parent`, `ssisFolder`, `ssisProject`, `dataset`, `table` | `bqDataset` |
| `bqObject` | `project`, `dataset`, `name` | `database`, `schema`, `parent`, `ssisFolder`, `ssisProject`, `table` | `bqTable`, `bqView`, `bqMaterializedView`, `bqExternalTable`, `bqRoutine`, `bqModel` |
| `bqField` | `project`, `dataset`, `table`, `name` | `database`, `schema`, `parent`, `ssisFolder`, `ssisProject` | `bqColumn` |

| Child kind | Parent kinds |
| --- | --- |
| `column` | `table`, `view`, `tableType`, `function` |
| `key` | `table`, `tableType` |
| `constraint` | `table`, `tableType` |
| `trigger` | `table`, `view` |
| `index` | `table`, `view`, `tableType` |
| `statistic` | `table`, `view` |
| `parameter` | `procedure`, `function` |
| `returnValue` | `procedure`, `function` |

## Status badges

A 9 px badge (`--varia-glyph-badge`) at the bottom right of the row icon.
Disabled, unavailable and inaccessible nodes are dimmed as well; read-only databases are not, because their sublabel says it.
The badge is red (`errorForeground`) for a disabled node and an error, amber (`warningForeground`) for `noAccess` (a database
the current login cannot open, a login denied permission to connect), gray (`descriptionForeground`) for an unavailable
database and a lost server, and the icon's colour while loading. It sits on a disc of the row's own fill, hovered and
selected included, so the icon under it does not show through.
The loading badge appears once a load has taken 150 ms: a first load, which also has a **Loading…** row, or a
refresh you started, or the one after a change you made in Varia, whose rows stay as they are until the new ones arrive. A
refresh in the background shows none.

| Status | Badge |
| --- | --- |
| `disabled` | `arrow-small-down` |
| `unavailable` | `stop-circle` |
| `noAccess` | `circle-slash` |
| `error` | `error` |
| `loading` | `loading` |

## Login status

Security › Logins reads catalog views only (`sys.server_principals`, `sys.server_permissions` and `sys.sql_logins`), never
`LOGINPROPERTY`, which waits for another session's open `ALTER LOGIN` whatever the isolation level. A disabled login is
`disabled`; otherwise one denied permission to connect (`DENY CONNECT SQL`) is `noAccess`. They keep apart, with their own
badge and chip, because they are lifted apart: Enable leaves a denial in place. A login that is both keeps the `disabled`
status and badge, and the listing also sends `connectDenied`, so its row shows both chips and says both, the denial first:
a narrow pane shows only the first chip, or none, and the badge already says Disabled. The chips are static, from the listing (no
probe), and their words join the row's accessible name ("sa, Disabled"; "x, Permission to connect denied, Disabled");
their sentences are the tooltip's state. Beside them the name stays whole up to 65 % of the row, and the chips give way
first, each losing its word and then its glyph, never cut, down to none. A row's subtype
comes from `src/shared/actions/logins.ts`: `sa` by principal_id 1 whatever its name, `system` for SQL Server's own `##…##`
logins, else by type. Its tooltip names its kind, then Disabled and Permission to connect denied (both when both apply),
then "Password policy enforced" and "Password expiration enforced" for a SQL login whose policy flags are on.
Lock-out, expiry and must-change are not shown: only LOGINPROPERTY knows them.
The live Logins listing checks (`LoginListingLiveChecks.cs`, with `VARIA_TEST_SQL_SCRATCH=1`) create a scratch login
(`VariaScratch_…`), take it through disabled, denied permission to connect, both, and password policy and expiration
enforced, and list it while another session holds an uncommitted `ALTER LOGIN … DISABLE` on it, then drop it;
`--login-listing-live` runs only them.

| Type | Subtype | Kind in the tooltip |
| --- | --- | --- |
| `S` | `sql` | SQL Server authentication |
| `U` | `windowsUser` | Windows user |
| `G` | `windowsGroup` | Windows group |
| `C` | `certificateMapped` | Mapped to certificate |
| `K` | `asymmetricKeyMapped` | Mapped to asymmetric key |
| `E` | `externalUser` | Microsoft Entra user or application |
| `X` | `externalGroup` | Microsoft Entra group |

| Status | Chip | Tone | Words | Tooltip |
| --- | --- | --- | --- | --- |
| `disabled` | DISABLED | neutral | Disabled | The login is disabled: new connections are refused; open sessions continue. |
| `noAccess` | CONNECT DENIED | warning | Permission to connect denied | CONNECT SQL is denied: the login cannot connect. |

## Server rows

A server row has two lines. The first is its name: a connection's custom name as given, otherwise the server's own name
with its instance and port but without its domain. Short of room, a server's own name is cut in its middle, so the end,
where the nodes of a cluster differ, stays ("PROD-SQLCLUST… -WEST-01"). The second line starts with what the first leaves
out, the address of a named connection or the domain, then the version and login; the tooltip and the accessible name have
the full name. Connect's list of connections cuts names the same way. While a server is disconnected, its state takes the
place of the version and login ("corp.contoso.com · Disconnected"). When several connections share a SQL Server
name and address, the second line starts with the login and, when needed, the database. This stays visible on
disconnected rows. The server name keeps its own line and its place in the footer. If these connections also share
a custom name with other servers, the address comes first and the custom name moves below it.

Servers scrolled out of view stay as bands at the top and bottom edges. Each band keeps its server's indentation
within a connection folder. A band is filled only when its server is selected.
One line, in the connection's color if it has one, lies between two servers and above each of them. While several servers
are picked for a multi-server query, a check box takes the place of each server's icon and the selection bar lies over
the footer, so no row moves ([Multi-server queries](multi-server-query.md)).

## Live status

While Object Explorer shows (and Environment › Live Data › Show live status in Object Explorer is on), each connected
server has one background live view of the `explorer` source ([docs/live.md](live.md)) per login, shared by every
connection to that server with that login, on one session of its own in master (so it never holds the database a
connection opened in; a contained database user's, or one whose server profile the connect could not read, stays in the
connection's database), paused while the pane or the window is hidden. Its samples become chips at the end of the rows
below; they never reload the tree. While chips show, a database row's state comes from them rather than its sublabel
(the state when the list loaded), and its tooltip says when the two differ. A probe that fails, is unavailable (no
permission, or an edition without the feature) or has no sample yet shows nothing, and the row shows its sublabel again;
so does a database past the 1,000 the probe lists, by name. A running-tone chip turns its glyph only while a restore or
recovery reports progress. Refresh (F5) samples the view at once and opens again one that ended (a sign-in that
failed). A window runs at most 16 such views and gives their slots to views the user opens, when the window's 64 are
taken or the backend refuses one at its 32 a server ([docs/ipc.md](ipc.md#live-subscriptions)); a hidden, paused view lends
its slot first. A server's live views read in turn, 8 at once, so with many open they update less often than asked.
Neither is silent: the pane's footer says **Live status slowed to 6 s** (Slowed to 6 s when the pane is narrow) while
Object Explorer's views read slower than asked, and **Live status waiting** while one waits for a free slot, each with a
tooltip saying why and what helps. The slower refresh rate while you work in SSIS Studio does not trigger this warning
when you return. While waiting, job chips stay as last read, faded, and their tooltips and the row's
accessible name say as of when; they come back by themselves once a slot frees. Only the chips, **(filtered)** and a
folder's item count give way at a row's end: a preset environment's tag (PROD, STAGING) and the connection dot keep
their size, a custom environment's tag is capped, and the label gives up the row's empty space first. The dot is filled
only while its server is connected: it is a gray ring while the server connects, disconnects or is disconnected, and a
red one when the connection fails. A narrowing pane drops whole parts instead of cutting them: a chip becomes its glyph
and count (its words are in the row's tooltip) as soon as its word does not fit whole, the name takes the room it
leaves, and a login's chip is not shown without room for those. A folder's name comes first, then **(filtered)**, then
its item count: each shows only beside the whole of what is before it, and the row's tooltip says all of them. A
filtered folder without room for the word has a filter mark at its icon's top right instead. A pinned row, which also
holds its unpin button, shows a chip's word without its glyph. In the footer, the listing's name shortens first. A
narrow pane then leaves out the words of the count of connected servers, which becomes a dot and the number, and the
listing's name; the number and how old the listing is stay. A live status notice takes the count's place and shows
whole, with the listing's age beside it only where all of it fits, and the name only where there is room left.

A connected BigQuery connection has its own background view, of the `bigquery.explorer` source, under the same rules: its
node's chip counts the principal's own pending and running jobs in the billing project, from jobs.list (a free API call,
never a query). Its datasets have no runtime state, so they show no chips ([docs/bigquery.md](bigquery.md#object-explorer)).

| Kind | Probes |
| --- | --- |
| `server` | `explorer.agent`, `explorer.availability` |
| `database` | `explorer.databases`, `explorer.progress` |
| `agent` | `explorer.agentService`, `explorer.agent` |
| `server` (BigQuery) | `explorer.bigquery` |

| Node | Chip | Tone | When |
| --- | --- | --- | --- |
| database | RESTORING n % | running | state 1: The database is being restored, or waits for more backups to restore (WITH NORECOVERY). |
| database | RECOVERING n % | running | state 2: The database is recovering. It comes online when recovery ends. |
| database | RECOVERY PENDING | critical | state 3: Recovery could not start (a file or resource is missing). The database is not available. |
| database | SUSPECT | critical | state 4: Recovery failed: the database may be damaged and is not available. |
| database | EMERGENCY | critical | state 5: The database is in emergency mode: read-only, single user, for members of sysadmin. |
| database | OFFLINE | warning | state 6 or 10: The database is offline. Bring it online to use it. |
| database | COPYING | running | state 7: The database is being copied (Azure SQL Database copy). |
| database | READ-ONLY / STANDBY | warning | is_read_only, or is_in_standby (a log-shipping standby) |
| database | SINGLE USER / RESTRICTED USER | warning | user_access 1 or 2 |
| server | n Agent jobs | running | running SQL Server Agent jobs: those of its current session that started and have not stopped (none while none runs) |
| server | n SSIS running | running | active SSIS Catalog executions (running, pending or stopping; none while none runs) |
| server | <group> healthy / partially healthy / not healthy | success, warning, critical | the least healthy availability group (several: "n AGs …"); its tooltip names each group with its health and this replica's role. A group that is not healthy comes before the other chips, so a narrow pane shows it; healthy groups come after them |
| agent | STOPPED | warning | the Agent service's state 1: SQL Server Agent is stopped: jobs, alerts and schedules do not run. |
| agent | STARTING | running | the Agent service's state 2: SQL Server Agent is starting. |
| agent | STOPPING | running | the Agent service's state 3: SQL Server Agent is stopping. |
| agent | RESUMING | running | the Agent service's state 5: SQL Server Agent is resuming. |
| agent | PAUSING | running | the Agent service's state 6: SQL Server Agent is pausing. |
| agent | PAUSED | warning | the Agent service's state 7: SQL Server Agent is paused. |
| agent | n jobs | running | as the server's chip; the node's sublabel says "Agent XPs disabled" while that option is 0, and an unknown service state shows no chip |
| agentJob | Running · step n/m | running | the job is executing, waiting for a worker thread or performing completion actions (Job Activity Monitor's agent.jobs read, while its Jobs folder is open); the step count where msdb gives it |
| agentJob | Between retries / Suspended | warning | that is the job's execution status |
| BigQuery server | n jobs | running | the connection principal's own pending and running jobs in the billing project (jobs.list, a free API call; other principals' jobs are not counted, and "n+" once the count reaches its cap); none while none runs |
| agentJob | Failed | critical | the job is not running and its last run failed. While SQL Server Agent cannot run jobs (stopped, Agent XPs off, or neither readable) only this chip shows. A job the read finds disabled, or enabled, is dimmed with the disabled badge, or not, unless the row was listed after that read (a Disable or Enable lists it again at once), until the next read |
| ssisCatalog | n running / n stopping | running / warning | active SSIS Catalog executions (ssis.explorer.status); quiet when none are active |
| ssisFolder | n running / Stopping | running / warning | roll-up of active packages inside the folder; quiet when idle |
| ssisProject | n running / Stopping | running / warning | roll-up of active packages inside the project; quiet when idle |
| ssisPackage | Running · task n/m / Pending / Stopping / Failed | running / warning / critical | live execution state of the package, or Failed when idle and its newest execution failed; quiet when idle and succeeded |

## Peek

Peek (the context menu's Peek, Space on the selected row, or resting the pointer on a row with Ctrl held, Cmd on macOS)
opens a card beside the row with the object's definition and its properties. One `explorer.peek` request reads the
properties (and a module's text) on the Object Explorer pool, in one constant batch per kind (`Explorer/PeekSql.cs`)
within 15,000 ms; the definition of a kind without stored text comes from Script As (CREATE). A fact whose
catalog column is newer than the server is left out. While Peek on Hover's modifier (Ctrl, Cmd on macOS, unless remapped) is
held, rows that can peek show a zoom-in cursor. Pressing it with the pointer already on such a row peeks after 150 ms (a
shortcut such as Ctrl+N reaches its second key first, so it peeks nothing); a key typed since the pointer last moved means
the pointer is only resting there, so the press peeks nothing until it moves. Releasing it keeps an open card, so the pointer
can move into it.
The card stops above the status bar, which stays visible.
Esc (in the card, the tree, or a query editor that kept focus while a row was hovered), a click elsewhere or another peek
closes the card, and
cancels a read still running. Both the floating Peek Card (`surface="peek"`) and a promoted Peek Tab (`surface="full"`)
share the unified `ObjectInspectorFrame` shell with canonical tab order (`Overview`, `Definition`, `Storage & Layout` for
tables or `Usage Telemetry` for indexes, the kind's lists, `Dependencies`, and `Preview Rows`), horizontal tab overflow
controls, and focus-scoped `Ctrl+1`–`9` (`⌘1`–`9` on macOS, `9` = last tab) tab switching (numeric badges stay visible on
Peek Card and appear on modifier hold in Peek Tab). In SQL Server and BigQuery Peek, the boxed shortcut digit
comes first and the plain item count follows the name. The name keeps the two numbers apart. In `[4] Columns 13`,
the table has 13 columns and `Ctrl+4` (`⌘4` on macOS) opens Columns. Hover over a tab to see the full shortcut.
**Overview** shows identity facts in `FactGrid` (with click-to-copy
and clickable cross-object links such as parent table, referenced table and login default database pushing onto Peek's Back
stack) and signal-first `CapabilityChips`. For SQL Server **Foreign Keys**, Overview leads with a visual **Foreign key
relationship** diagram (`parent.table (cols) → referenced.table (cols)`) with clickable jump-links to both tables,
referential action pills (`ON DELETE` / `ON UPDATE`), and Enabled/Trusted pills; **Primary Keys** and **Unique
Constraints** show a **Key summary** block with clustered/nonclustered pills and ordered column badges; **Constraints**
(`CHECK`, `DEFAULT`, `EDGE`) show a copyable **Expression** block, target column, Enabled/Trusted/System-named capability
chips, and expression fallback on **Definition** when no script is available. **Storage & Layout** (tables) shows a Data vs. Index space `RatioBar` and storage
facts; **Usage Telemetry** (indexes) shows a Seeks/Scans vs. Updates `RatioBar` and usage facts. The collapsible, resizable
right **Vitals** rail shows compact key facts, flat meters and notable flags, remembers width and open state separately for
Peek Card and Full Tab, is shown and hidden with the header's **Vitals** button, and hides at container widths of 680 px or less.
On **Storage & Layout**, Vitals leaves the space allocation chart and storage facts to the tab. It keeps **Last modified** and
notable flags when available. Switching tabs preserves the width and visibility you chose. Fact text can
be selected, and the pane's menu **Copy** puts the selected facts, or all of them when none is selected, on the clipboard as
`Name<TAB>Value` lines.

Database-scoped kinds are read in their database, as the tree reads them; a database, a login and a server trigger on the
server (sys.databases and sys.master_files, so an offline or restoring database still peeks). An index or a trigger is found
below its table or view (or table type for an index); a key or a constraint below its table or table type. Some kinds have lists, read in the same batch as their facts and shown on tabs of their own, at most
1,024 rows each: a table's, view's or table type's columns, a table's indexes, keys, constraints and triggers, a procedure's or function's parameters, an index's
key and included columns, a key's columns, a trigger's events, a database's files, a login's server roles,
and its user mapping, read after the batch in each database the login may enter (at most 256, in name order), through
`QUOTENAME` as every database statement is, on the same connection; a database it cannot read is counted, not shown. Nothing
reads LOGINPROPERTY or a password hash. An index's usage comes from `sys.dm_db_index_usage_stats` in a statement of its own,
last in the batch, inside TRY…CATCH: a login without VIEW SERVER STATE gets the other facts and the card says why usage is missing.
Each list shows in the results grid as a local table filling its tab pane edge-to-edge: cells, rows and columns select,
Ctrl+C and Copy with Headers copy as a result's cells do, and columns sort and resize; in a Peek tab Save Results As saves it.

A column's row shows its name, type (as the tree writes it), nullability, key (PK, FK), identity seed and increment, computed
expression and default, and **Definition**, its declaration as T-SQL built by the backend: the name through `QUOTENAME`, the
type as Script As writes it (sizes, `max`, a user type schema-qualified), `COLLATE` only where it is not the database's,
`FILESTREAM`, `SPARSE`, `MASKED WITH (FUNCTION = ...)`, `IDENTITY(seed,increment)` (with `NOT FOR REPLICATION`), a period column's `GENERATED ALWAYS AS ROW START` (or `END`)
and a ledger column's `GENERATED ALWAYS AS TRANSACTION_ID` or `SEQUENCE_NUMBER` `START` (or `END`), with `HIDDEN`, `ROWGUIDCOL`,
`NULL` or `NOT NULL`, and `DEFAULT (expression)` without the constraint's name; a computed column reads `AS (expression)`, with
`PERSISTED`. A parameter's reads `@OrderId int = 0 OUTPUT` (`READONLY` for a table type, `NOT NULL` for a natively compiled module's; a T-SQL module's defaults come from
its header, so an encrypted one shows none). Copying the Definition column gives a table's column lines for a `CREATE TABLE`, and
a module's parameter lines for a `CREATE PROCEDURE` or `CREATE FUNCTION` header. Constraints (keys, checks), Always Encrypted's
`ENCRYPTED WITH` and a vector's base type other than the default are left to Script As.

A table's **Indexes & Keys** list shows each key, index, constraint and trigger with its kind, name, status and **Summary**: a key's
or index's type and columns, a foreign key's columns and referenced table, a check's or default's expression, a trigger's
timing and events. Names are bracketed as scripts write them (`[Order]]Id]`). A summary is a description, not T-SQL to paste;
Script As writes that. The columns, foreign-key pairs and trigger events behind the summaries are read up to a fixed number of rows;
when a table has more, the summaries the cap reached partway or not at all end in `…`, and the cut removes no row from the list.

| List | Kinds | Columns |
| --- | --- | --- |
| Columns | `table`, `view`, `tableType` | Name, Type, Nullable, Key, Identity, Computed, Default, Definition |
| Indexes & Keys | `table` | Kind, Name, Summary, Status |
| Parameters | `procedure`, `function` | Name, Type, Direction, Default, Definition |
| Columns | `index` | Column, Included, Descending, Type |
| Key columns | `key` | Column, Referenced column, Descending, Type |
| Events | `trigger`, `databaseTrigger`, `serverTrigger` | Event, First, Last |
| Files | `database` | Logical name, Type, Size, Autogrowth / Maxsize, Path |
| Server roles | `login` | Role, Fixed role |
| User mapping | `login` | Database, User, Default schema |

**Definition** shows the text in the query editor itself (`createQueryEditor`, read-only), so Tools › Options, the theme
and Find reach it as they reach a query, and so will editor features added later. Each card or tab has one editor, and each
definition a model of its own carrying the view's connection and database and its own UUID (`peekModelContext`), disposed
as soon as the view shows another object, goes Back or refreshes; closing the card or tab disposes the editor. SQL language
features serve that model as they serve a query's: hovering a name shows what IntelliSense knows of it in the view's
database. Completion and analysis markers stay off, since the text is read-only, and disposing the model closes its
language document. As for a query, a definition longer than 250,000 characters gets no hover.
Its focus key is `peekEditorFocus`, never `editorFocus`, so query
commands (Execute, Parse and the rest) leave it alone, and F5 refreshes the Peek; Find, Copy and Select All are Monaco's
own. **Script to New Query** and, for a kind that offers it, **Modify** open the definition in a query tab through Script As.
A definition is never cut. A module's text comes in pages of 1,000,000 characters: the first with the
properties, the rest one page at a time (`explorer.peekDefinition`), and the tab shows the text once it has all of it. If the
module changes between pages, the tab says so and Refresh reads it again. While the pages come, the tab says how much has
come. Closing the card cancels the page still being read.
Only a text longer than 134,217,728 characters, the most Peek holds in memory, is not read:
the tab says so rather than showing part of it.

Beside Definition, the card has tabs: the kind's lists (above; **Columns** for tables, views and table types, **Parameters**
for procedures and functions), which come with the properties, and **Dependencies**
(`explorer.peekDependencies`) lists what the object references (`sys.sql_expression_dependencies`, other databases and
linked servers included) and the tables its foreign keys point at, and what references it or points at it by a foreign key,
at most 200 each way in name order. It is its own request because reading `sys.sql_expression_dependencies`
takes more than VIEW DEFINITION (db_owner by default): a login refused it still sees the properties, and the tab says why. A
reference SQL Server resolved to an object in this database shows without a server or database, however the code spelled
them (the database in another case, or the local server's own name), so one made several ways lists once. A
dependency in the same database of a kind Peek describes opens in the same card, beside the same row, and Back returns.
View Dependencies (below) follows the same listings level by level.
Dependencies and Preview Rows are read the first time they are chosen, and again (or by Retry) when chosen after failing; the
arrow keys move between tabs without choosing them, and Enter or Space chooses. **Preview Rows** (tables and views) runs Select
Top N Rows' own script with N = 10 (the columns from `tables.columns`, as Select Top 1000 Rows lists them) through
`query.execute`, as a query tab runs it, and shows the rows in the results grid, where selection, Copy, Save Results As and
Open Value work as in a query's results. The run has a session of its own, which closes as soon as the run ends (the backend
keeps its results until they are released), and a results entry of its own, which is released when the card or tab closes,
shows another object or refreshes, and when the server or the backend is lost.

Open Peek as Tab (the card's button, Ctrl+Enter in the card or the tree, or Ctrl+click on a row, Cmd on macOS) shows the
same unified inspector in a document tab (`surface="full"`) with breadcrumbs, a Hero KPI strip, Back, Refresh, Script As…
and, for a kind that has one, the Properties verb. Promoting a SQL Server table opens or focuses its unified Table
Properties document on the matching tab. BigQuery tables, views, materialized views, external tables, routines and datasets
also open in the floating Peek Card from free `bigquery.properties` metadata (zero billed queries on open; lazy free
`tabledata.list` Preview Rows; on-demand native-table DDL with cost prompts), and **Open as Tab** opens or focuses the
unified BigQuery Properties tab on the matching canonical tab (`docs/bigquery.md`). A tab owns its reads and its Preview Rows
run as the card does; closing it releases them.

| Kind | Definition | Tabs |
| --- | --- | --- |
| `table` | Script As | Overview, Definition, Storage & Layout, Columns, Indexes & Keys, Dependencies, Preview Rows |
| `view` | sys.sql_modules | Overview, Definition, Columns, Dependencies, Preview Rows |
| `procedure` | sys.sql_modules | Overview, Definition, Parameters, Dependencies |
| `function` | sys.sql_modules | Overview, Definition, Parameters, Dependencies |
| `index` | Script As | Overview, Definition, Usage Telemetry, Columns |
| `key` | Script As | Overview, Definition, Key columns |
| `constraint` | Script As | Overview, Definition |
| `trigger` | sys.sql_modules | Overview, Definition, Events, Dependencies |
| `databaseTrigger` | sys.sql_modules | Overview, Definition, Events |
| `serverTrigger` | sys.server_sql_modules | Overview, Definition, Events |
| `database` | Script As | Overview, Definition, Files |
| `login` | Script As | Overview, Definition, Server roles, User mapping |
| `synonym` | Script As | Overview, Definition, Dependencies |
| `sequence` | Script As | Overview, Definition, Dependencies |
| `type` | Script As | Overview, Definition, Dependencies |
| `tableType` | Script As | Overview, Definition, Columns, Dependencies |

| Kind | Group | Facts |
| --- | --- | --- |
| `table` | General | Schema, Created, Last modified, System object, Replicated, Lock escalation, Memory optimized, Temporal (band 13+), Ledger (band 16+) |
| `table` | Storage | Row count, Data space, Index space, Filegroup, Text filegroup, Partitioned, Data compression |
| `view` | General | Schema, Created, Last modified, System object |
| `view` | Options | Schema bound, Indexed, ANSI NULLs, Quoted identifier |
| `procedure` | General | Schema, Created, Last modified, System object |
| `procedure` | Options | Execute as, Recompile, Natively compiled, ANSI NULLs, Quoted identifier |
| `function` | General | Schema, Created, Last modified, System object, Function type |
| `function` | Options | Execute as, Schema bound, Natively compiled, Returns NULL on NULL input, ANSI NULLs, Quoted identifier |
| `index` | General | Index type, Unique, Primary key, Unique constraint, Disabled, Filter |
| `index` | Options | Fill factor, Pad index, Ignore duplicate values, Allow row locks, Allow page locks, Statistics not recomputed, Optimize for sequential key (band 15+) |
| `index` | Storage | Row count, Space used, Filegroup, Partition scheme, Partitions, Data compression |
| `index` | Usage since the server started (may be refused) | User seeks, User scans, User lookups, User updates, Last seek, Last scan, Last lookup, Last update |
| `key` | General | Key type, Parent table, Referenced table, Delete action, Update action, Created, Last modified, System named |
| `key` | Enforcement & Status | Disabled, Not trusted, Not for replication, Index type |
| `constraint` | General | Constraint type, Parent table, Column, Expression, Created, Last modified, System named |
| `constraint` | Enforcement & Status | Disabled, Not trusted, Not for replication |
| `trigger` | General | Created, Last modified, System object, Disabled, CLR, Instead of |
| `trigger` | Options | Not for replication, Execute as, ANSI NULLs, Quoted identifier |
| `databaseTrigger` | General | Created, Last modified, System object, Disabled, CLR |
| `databaseTrigger` | Options | Execute as, ANSI NULLs, Quoted identifier |
| `serverTrigger` | General | Created, Last modified, System object, Disabled, CLR |
| `serverTrigger` | Options | Execute as, ANSI NULLs, Quoted identifier |
| `database` | General | Status, Owner, Created, Size, Data files, Log files, Restrict access, Read only |
| `database` | Options | Recovery model, Compatibility level, Collation, Containment type, Page verify, Auto close, Auto shrink, Auto create statistics, Auto update statistics, Auto update statistics asynchronously, Snapshot isolation, Read committed snapshot, Encryption enabled, Query Store (band 13+), Accelerated database recovery (band 15+), Ledger (band 16+) |
| `login` | General | Login type, Created, Last modified, Default database, Default language |
| `login` | Status | Disabled, Connect denied, Enforce password policy, Enforce password expiration |
| `synonym` | General | Schema, Created, Last modified, System object |
| `synonym` | Base object | Base object, Server, Database, Object schema, Object name |
| `sequence` | General | Schema, Created, Last modified, System object |
| `sequence` | Sequence | Data type, Start value, Increment by, Minimum value, Maximum value, Cycle, Cache, Current value, Last used value (band 14+), Exhausted |
| `type` | General | Schema, Allow NULLs, Bytes |
| `type` | Alias type (alias) | Data type, Collation, Default, Rule |
| `type` | CLR type (clr) | Assembly, Class, Binary ordered, Fixed length |
| `tableType` | General | Schema, Created, Last modified, Memory optimized |

## View Dependencies

A login can open or rename a table and still lack permission to read its dependencies. If SQL Server denies
the read in View Dependencies or Peek, ask your database administrator to check
[SELECT on `sys.sql_expression_dependencies` and VIEW DEFINITION on the database](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-sql-expression-dependencies-transact-sql?view=sql-server-2016#permissions).
Retry after access changes.

SSMS's View Dependencies, on the context menu of the kinds whose Peek has a Dependencies tab, opens the Object Dependencies
dialog. Its two choices list the objects that depend on the object, or the objects it depends on, as a tree whose root is the
object. Each level is one of the Dependencies tab's listings, the same SQL (`explorer.dependencies`, one direction per request,
on Peek's slot and budget), read the first time its node is expanded and never before; a failed level says why and offers
Retry. A level lists at most 500 objects in name order, the tree at most
10,000 in all, and a level cut by either says so. A node is a leaf, and says why, when
it is on a linked server or in another database (named, never read), unresolved, of a kind the tree cannot read (a constraint),
32 levels down, or already above it on its branch: a cycle is marked rather than followed. A table's or view's own DML
triggers depend on it, and each depends on it, as SSMS lists them, though the server records no reference for a trigger's ON clause. Below the tree the selected node shows
its name, type and dependency type (foreign key, schema-bound or non-schema-bound). Enter, a double-click or Show in Object
Explorer selects the node in the tree (walking and paging to it as Search Objects' Reveal does) and closes the dialog; Peek
opens the node's Peek tab. A trigger is named below its table or view, so it can be read, selected and peeked too.

While the server is disconnecting, pending reads are cancelled and new reads, Peek and Show in Object Explorer pause;
the loaded tree and selection stay visible. If that same connection remains connected after teardown is cancelled or
fails, explicit expansion and Retry become available again without automatically reading anything. A lost or replaced
connection leaves the tree read-only; reconnect and open View Dependencies again.

| Kinds | Leaf reasons |
| --- | --- |
| `table`, `view`, `procedure`, `function`, `trigger`, `synonym`, `sequence`, `type`, `tableType` | On a linked server: not followed; In another database: not followed; Unresolved reference; Not followed; Cycle: already above on this branch; Not followed past 32 levels |

## Limits

| Limit | Value | Meaning |
| --- | --- | --- |
| `pageSize` | 2,000 | Rows per page, and the largest page a request may ask for |
| `folderCap` | 100,000 | Children a folder loads before it stops and suggests a filter |
| `nodeBudget` | 250,000 | Nodes held in the renderer before collapsed folders are evicted |
| `inFlightPerConnection` | 4 | Loads in flight per server (renderer and backend); each server with none running is guaranteed at least 1 slot |
| `inFlightTotal` | 8 | Shared loads in flight in total (renderer and backend); idle servers may overflow up to 2× (16) so unreachable servers cannot starve healthy ones (backend opens run outside this gate with a 15 s connect bound) |
| `queuePerConnection` | 512 | Queued loads per server |
| `cancelBatch` | 256 | Request ids per cancellation |
| `siblingLoads` | 50 | Folders `*` (expand siblings) loads at once |
| `filters` | 64 | Filtered folders remembered per session |
| `watchdogMs` | 60,000 | Renderer timeout of one load, in ms |
| `loadingRowDelayMs` | 150 | Delay before a load shows (its badge, and a "Loading…" row in a folder without rows), in ms |
| `typeAheadMs` | 1,000 | Type-ahead buffer reset, in ms |
| `typeAheadMax` | 64 | Type-ahead buffer length |
| `rowHeight` | 22 | Row height, in px |
| `serverRowHeight` | 44 | Height of a server row, in px |
| `indent` | 16 | Indentation per level, in px |
| `overscan` | 10 | Rows rendered beyond each edge of the viewport |
| `deleteSlice` | 10,000 | Nodes removed per task when a subtree is dropped |
| `cursorLength` | 1,650 | Characters in a page cursor |
| `label` | 300 | Characters in a node label |
| `sublabel` | 200 | Characters in a sublabel |
| `detail` | 512 | Characters in tooltip details |
| `message` | 512 | Characters in an error message |
| `maxName` | 4,514 | UTF-16 code units in the longest name a kind may declare; every other kind keeps 128 |
