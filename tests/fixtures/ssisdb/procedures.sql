-- The fake SSIS catalog's procedures, run after schema.sql in a marked VariaScratch_…_ssis database (D-ssis 12.2).
-- Hand-written. Each catalog.* stub keeps the real procedure's signature and defaults (manifest.json; vitest and the live
-- checks compare them), refuses SQL Server authentication with 27123 where the real one does, raises the real catalog's
-- error numbers in its order, and writes the rows the real catalog would, a Failed (4) operation included when it refuses,
-- but never starts ISServerExec: there is no package, so nothing runs. The varia_* objects are the fake's own and are never
-- in a real catalog: varia_fake_seed adds a folder, project and package, varia_fake_run writes an execution's messages from
-- several sessions with commits held back (out-of-order commits and event rows written after their messages, D-ssis 14.3),
-- and varia_fake_finish ends an operation the way ISServerExec would.
-- The catalog's roles that every view's row-level security and D-ssis 4.1's SsisProfile read with IS_MEMBER.
CREATE ROLE [ssis_admin];
CREATE ROLE [ssis_logreader];
CREATE TABLE [catalog].[varia_fake_settings] ([refuse_sql_auth] bit NOT NULL);
INSERT [catalog].[varia_fake_settings] ([refuse_sql_auth]) VALUES (1);
-- The order in which varia_fake_run's messages committed, next to their ids.
CREATE TABLE [catalog].[varia_fake_commits] ([commit_sequence] bigint IDENTITY(1, 1) NOT NULL PRIMARY KEY, [operation_message_id] bigint NOT NULL, [thread] int NOT NULL);
CREATE TABLE [catalog].[varia_fake_project_streams] ([folder_name] nvarchar(128) NOT NULL, [project_name] nvarchar(128) NOT NULL, [project_stream] varbinary(max) NOT NULL, [object_version_lsn] bigint NOT NULL, CONSTRAINT [PK_Varia_Fake_Project_Streams] PRIMARY KEY ([folder_name], [project_name]));
GO

-- The real catalog's test (internal.get_user_info, then sys.server_principals and sys.database_principals by SUSER_SID()),
-- switched off only when a run connected with SQL Server authentication needs the stubs' other paths.
CREATE FUNCTION [catalog].[varia_fake_sql_auth] ()
RETURNS bit
AS
BEGIN
    IF (SELECT [refuse_sql_auth] FROM [catalog].[varia_fake_settings]) = 1
        AND (EXISTS (SELECT 1 FROM sys.server_principals WHERE [sid] = SUSER_SID() AND [type] = 'S')
            OR EXISTS (SELECT 1 FROM sys.database_principals WHERE [sid] = SUSER_SID() AND [type] = 'S'))
        RETURN 1;
    RETURN 0;
END
GO

CREATE PROCEDURE [catalog].[varia_fake_seed]
    @folder_name nvarchar(128),
    @project_name nvarchar(128),
    @package_name nvarchar(260),
    @entry_point bit = 1
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @now datetimeoffset(7) = SYSDATETIMEOFFSET(), @folder_id bigint, @project_id bigint;
    SELECT @folder_id = [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name;
    IF @folder_id IS NULL
    BEGIN
        INSERT [catalog].[folders] ([name], [description], [created_by_sid], [created_by_name], [created_time])
        VALUES (@folder_name, N'Fake catalog folder', SUSER_SID(), SUSER_SNAME(), @now);
        SET @folder_id = SCOPE_IDENTITY();
    END
    SELECT @project_id = [project_id] FROM [catalog].[projects] WHERE [folder_id] = @folder_id AND [name] = @project_name;
    IF @project_id IS NULL
    BEGIN
        INSERT [catalog].[projects] ([folder_id], [name], [project_format_version], [deployed_by_sid], [deployed_by_name], [last_deployed_time], [created_time],
            [object_version_lsn], [validation_status])
        VALUES (@folder_id, @project_name, 1, SUSER_SID(), SUSER_SNAME(), @now, @now, 1, 'N');
        SET @project_id = SCOPE_IDENTITY();
    END
    IF NOT EXISTS (SELECT 1 FROM [catalog].[packages] WHERE [project_id] = @project_id AND [name] = @package_name)
        INSERT [catalog].[packages] ([name], [package_guid], [package_format_version], [version_major], [version_minor], [version_build], [version_guid],
            [project_id], [entry_point], [validation_status])
        VALUES (@package_name, NEWID(), 8, 1, 0, 1, NEWID(), @project_id, @entry_point, 'N');
    SELECT @folder_id AS [folder_id], @project_id AS [project_id];
END
GO

-- As the real one: the operation (type 200, Created, no object yet) commits before the transaction that looks the package
-- up, by name only (any package, entry point or not), so a refusal leaves that operation Failed (4) with no execution.
CREATE PROCEDURE [catalog].[create_execution]
    @folder_name nvarchar(128),
    @project_name nvarchar(128),
    @package_name nvarchar(260),
    @reference_id bigint = NULL,
    @use32bitruntime bit = 0,
    @runinscaleout bit = NULL,
    @useanyworker bit = 1,
    @execution_id bigint OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @project_name IS NULL OR @package_name IS NULL OR @use32bitruntime IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @now datetimeoffset(7) = SYSDATETIMEOFFSET(), @operation_id bigint;
    INSERT [catalog].[operations] ([operation_type], [created_time], [object_type], [object_id], [object_name], [status], [caller_sid], [caller_name],
        [server_name], [machine_name], [operation_guid])
    VALUES (200, @now, 20, NULL, @project_name, 1, SUSER_SID(), SUSER_SNAME(), CONVERT(nvarchar(128), SERVERPROPERTY('ServerName')),
        CONVERT(nvarchar(128), SERVERPROPERTY('MachineName')), NEWID());
    SET @operation_id = SCOPE_IDENTITY();
    SET @execution_id = @operation_id;
    BEGIN TRANSACTION;
    DECLARE @project_id bigint, @project_lsn bigint;
    SELECT @project_id = p.[project_id], @project_lsn = p.[object_version_lsn]
    FROM [catalog].[folders] AS f
    JOIN [catalog].[projects] AS p ON p.[folder_id] = f.[folder_id]
    JOIN [catalog].[packages] AS k ON k.[project_id] = p.[project_id]
    WHERE f.[name] = @folder_name AND p.[name] = @project_name AND k.[name] = @package_name;
    IF @project_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        UPDATE [catalog].[operations] SET [status] = 4, [end_time] = SYSDATETIMEOFFSET() WHERE [operation_id] = @operation_id;
        RAISERROR(27146, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    UPDATE [catalog].[operations] SET [object_id] = @project_id WHERE [operation_id] = @operation_id;
    INSERT [catalog].[executions] ([execution_id], [folder_name], [project_name], [package_name], [reference_id], [project_lsn], [executed_as_sid],
        [executed_as_name], [use32bitruntime], [operation_type], [created_time], [object_type], [object_id], [status], [caller_sid], [caller_name],
        [server_name], [machine_name])
    SELECT o.[operation_id], @folder_name, @project_name, @package_name, @reference_id, @project_lsn, o.[caller_sid], o.[caller_name],
        @use32bitruntime, o.[operation_type], o.[created_time], o.[object_type], o.[object_id], o.[status], o.[caller_sid], o.[caller_name],
        o.[server_name], o.[machine_name]
    FROM [catalog].[operations] AS o WHERE o.[operation_id] = @operation_id;
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

CREATE PROCEDURE [catalog].[set_execution_parameter_value]
    @execution_id bigint,
    @object_type smallint,
    @parameter_name nvarchar(128),
    @parameter_value sql_variant
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @execution_id IS NULL OR @object_type IS NULL OR @parameter_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @object_type NOT IN (20, 30, 50)
    BEGIN
        RAISERROR(27101, 16, 1, N'object type') WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @status int = (SELECT [status] FROM [catalog].[executions] WHERE [execution_id] = @execution_id);
    IF @status IS NULL
    BEGIN
        RAISERROR(27103, 16, 1, @execution_id) WITH NOWAIT;
        RETURN 1;
    END
    IF @status <> 1
    BEGIN
        RAISERROR(27224, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    DELETE [catalog].[execution_parameter_values] WHERE [execution_id] = @execution_id AND [object_type] = @object_type AND [parameter_name] = @parameter_name;
    INSERT [catalog].[execution_parameter_values] ([execution_id], [object_type], [parameter_data_type], [parameter_name], [parameter_value], [sensitive],
        [required], [value_set], [runtime_override])
    VALUES (@execution_id, @object_type, CONVERT(nvarchar(128), SQL_VARIANT_PROPERTY(@parameter_value, 'BaseType')), @parameter_name, @parameter_value, 0, 0, 1, 1);
    RETURN 0;
END
GO

CREATE PROCEDURE [catalog].[set_execution_property_override_value]
    @execution_id bigint,
    @property_path nvarchar(4000),
    @property_value nvarchar(max),
    @sensitive bit
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @execution_id IS NULL OR @property_path IS NULL OR @sensitive IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @status int = (SELECT [status] FROM [catalog].[executions] WHERE [execution_id] = @execution_id);
    IF @status IS NULL
    BEGIN
        RAISERROR(27103, 16, 1, @execution_id) WITH NOWAIT;
        RETURN 1;
    END
    IF @status <> 1
    BEGIN
        RAISERROR(27224, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    INSERT [catalog].[execution_property_override_values] ([execution_id], [property_path], [property_value], [sensitive])
    VALUES (@execution_id, @property_path, CASE WHEN @sensitive = 1 THEN NULL ELSE @property_value END, @sensitive);
    RETURN 0;
END
GO

-- The real start_execution moves the execution to Pending (5) and hands it to ISServerExec, which sets Running (2); with
-- nothing to run, the fake goes straight to Running.
CREATE PROCEDURE [catalog].[start_execution]
    @execution_id bigint,
    @retry_count int = 0
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @execution_id IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @execution_id <= 0
    BEGIN
        RAISERROR(27101, 16, 1, N'execution_id') WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @status int = (SELECT [status] FROM [catalog].[executions] WHERE [execution_id] = @execution_id);
    IF @status IS NULL
    BEGIN
        RAISERROR(27103, 16, 1, @execution_id) WITH NOWAIT;
        RETURN 1;
    END
    IF @status <> 1
    BEGIN
        RAISERROR(27121, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @now datetimeoffset(7) = SYSDATETIMEOFFSET();
    BEGIN TRANSACTION;
    UPDATE [catalog].[operations] SET [status] = 2, [start_time] = @now, [process_id] = @@SPID WHERE [operation_id] = @execution_id;
    UPDATE [catalog].[executions] SET [status] = 2, [start_time] = @now, [process_id] = @@SPID, [executed_count] = 1 WHERE [execution_id] = @execution_id;
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one and its internal.prepare_stop: the null check comes before the refusal, and the stop is an operation of its
-- own (type 202, Running, no object yet) committed before anything is checked, so a refused stop leaves it Failed (4). Only a
-- running (2) or stopping (8) execution or validation with a process can be stopped; the target goes to Stopping (8) until
-- ISServerExec ends it, and the stop gets the target's object and ends Succeeded (7).
CREATE PROCEDURE [catalog].[stop_operation]
    @operation_id bigint
AS
BEGIN
    SET NOCOUNT ON;
    IF @operation_id IS NULL
    BEGIN
        RAISERROR(27100, 16, 11, 'operation_id') WITH NOWAIT;
        RETURN 1;
    END
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 11) WITH NOWAIT;
        RETURN 1;
    END
    INSERT [catalog].[operations] ([operation_type], [created_time], [object_type], [object_id], [object_name], [status], [start_time], [caller_sid], [caller_name])
    VALUES (202, SYSDATETIMEOFFSET(), 20, NULL, NULL, 2, SYSDATETIMEOFFSET(), SUSER_SID(), SUSER_SNAME());
    DECLARE @stop_id bigint = SCOPE_IDENTITY(), @status int, @object_id bigint, @object_name nvarchar(260), @process_id int, @error int = 0;
    BEGIN TRANSACTION;
    SELECT @status = [status], @object_id = [object_id], @object_name = [object_name], @process_id = [process_id]
    FROM [catalog].[operations]
    WHERE [operation_id] = @operation_id AND [status] IN (2, 8) AND [operation_type] IN (200, 300, 301);
    SET @error = CASE WHEN @status IS NULL OR @object_id IS NULL THEN 27124 WHEN @status = 8 THEN 27126 WHEN @process_id IS NULL THEN 27125 ELSE 0 END;
    IF @error <> 0
    BEGIN
        ROLLBACK TRANSACTION;
        UPDATE [catalog].[operations] SET [status] = 4, [end_time] = SYSDATETIMEOFFSET() WHERE [operation_id] = @stop_id;
        IF @error = 27124 RAISERROR(27124, 16, 1, @operation_id) WITH NOWAIT;
        ELSE IF @error = 27126 RAISERROR(27126, 16, 1) WITH NOWAIT;
        ELSE RAISERROR(27125, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    UPDATE [catalog].[operations] SET [status] = 8, [stopped_by_sid] = SUSER_SID(), [stopped_by_name] = SUSER_SNAME() WHERE [operation_id] = @operation_id;
    UPDATE [catalog].[executions] SET [status] = 8, [stopped_by_sid] = SUSER_SID(), [stopped_by_name] = SUSER_SNAME() WHERE [execution_id] = @operation_id;
    UPDATE [catalog].[operations] SET [object_id] = @object_id, [object_name] = @object_name WHERE [operation_id] = @stop_id;
    COMMIT TRANSACTION;
    UPDATE [catalog].[operations] SET [status] = 7, [end_time] = SYSDATETIMEOFFSET() WHERE [operation_id] = @stop_id;
    RETURN 0;
END
GO

-- As the real one (SQL Server 2025): SQL Server logins refused (27123) first; then each writable property's values, the
-- level Custom (100) only once a customized level is set, a customized level that exists (setting it sets the level to 100),
-- and the encryption properties refused (single-user mode only). Every refusal raises 27101, the only one of its numbers
-- manifest.json records (the real one raises 27162, 27237 or 27241 for the last three, and 27140 to a caller that is not
-- ssis_admin or sysadmin, which the fake does not check). Each call is a Configure catalog operation (1000): Succeeded (7),
-- or Failed (4) when refused.
CREATE PROCEDURE [catalog].[configure_catalog]
    @property_name nvarchar(255),
    @property_value nvarchar(255)
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @property_name IS NULL OR @property_value IS NULL
    BEGIN
        RAISERROR(27101, 16, 1, N'property_name') WITH NOWAIT;
        RETURN 1;
    END
    INSERT [catalog].[operations] ([operation_type], [created_time], [object_type], [object_id], [object_name], [status], [start_time], [caller_sid], [caller_name])
    VALUES (1000, SYSDATETIMEOFFSET(), NULL, NULL, NULL, 2, SYSDATETIMEOFFSET(), SUSER_SID(), SUSER_SNAME());
    DECLARE @operation_id bigint = SCOPE_IDENTITY(), @number int = TRY_CONVERT(int, @property_value), @refused bit = 0;
    SET @property_name = UPPER(@property_name);
    IF @property_name IN (N'ENCRYPTION_ALGORITHM', N'SERVER_OPERATION_ENCRYPTION_LEVEL') SET @refused = 1;
    ELSE IF @property_name = N'RETENTION_WINDOW' AND (@number IS NULL OR @number < 1 OR @number > 3650) SET @refused = 1;
    ELSE IF @property_name = N'MAX_PROJECT_VERSIONS' AND (@number IS NULL OR @number < 1 OR @number > 9999) SET @refused = 1;
    ELSE IF @property_name IN (N'OPERATION_CLEANUP_ENABLED', N'VERSION_CLEANUP_ENABLED') AND UPPER(@property_value) NOT IN (N'TRUE', N'FALSE') SET @refused = 1;
    ELSE IF @property_name = N'DEFAULT_EXECUTION_MODE' AND @property_value NOT IN (N'0', N'1') SET @refused = 1;
    ELSE IF @property_name = N'SERVER_LOGGING_LEVEL' AND (@number IS NULL OR @number NOT IN (0, 1, 2, 3, 4, 100)) SET @refused = 1;
    ELSE IF @property_name = N'SERVER_LOGGING_LEVEL' AND @number = 100
        AND NOT EXISTS (SELECT 1 FROM [catalog].[customized_logging_levels] AS l JOIN [catalog].[catalog_properties] AS p ON p.[property_name] = N'SERVER_CUSTOMIZED_LOGGING_LEVEL' AND p.[property_value] = l.[name]) SET @refused = 1;
    ELSE IF @property_name = N'SERVER_CUSTOMIZED_LOGGING_LEVEL' AND NOT EXISTS (SELECT 1 FROM [catalog].[customized_logging_levels] WHERE [name] = @property_value) SET @refused = 1;
    ELSE IF @property_name NOT IN (N'RETENTION_WINDOW', N'MAX_PROJECT_VERSIONS', N'OPERATION_CLEANUP_ENABLED', N'VERSION_CLEANUP_ENABLED', N'DEFAULT_EXECUTION_MODE', N'SERVER_LOGGING_LEVEL', N'SERVER_CUSTOMIZED_LOGGING_LEVEL') SET @refused = 1;
    IF @refused = 1
    BEGIN
        UPDATE [catalog].[operations] SET [status] = 4, [end_time] = SYSDATETIMEOFFSET() WHERE [operation_id] = @operation_id;
        RAISERROR(27101, 16, 16, N'property_value') WITH NOWAIT;
        RETURN 1;
    END
    IF @property_name IN (N'OPERATION_CLEANUP_ENABLED', N'VERSION_CLEANUP_ENABLED') SET @property_value = UPPER(@property_value);
    BEGIN TRANSACTION;
    UPDATE [catalog].[catalog_properties] SET [property_value] = @property_value WHERE [property_name] = @property_name;
    IF @@ROWCOUNT = 0 INSERT [catalog].[catalog_properties] ([property_name], [property_value]) VALUES (@property_name, @property_value);
    IF @property_name = N'SERVER_CUSTOMIZED_LOGGING_LEVEL'
    BEGIN
        UPDATE [catalog].[catalog_properties] SET [property_value] = N'100' WHERE [property_name] = N'SERVER_LOGGING_LEVEL';
        IF @@ROWCOUNT = 0 INSERT [catalog].[catalog_properties] ([property_name], [property_value]) VALUES (N'SERVER_LOGGING_LEVEL', N'100');
    END
    COMMIT TRANSACTION;
    UPDATE [catalog].[operations] SET [status] = 7, [end_time] = SYSDATETIMEOFFSET() WHERE [operation_id] = @operation_id;
    RETURN 0;
END
GO

-- Ends an operation as ISServerExec would: a final status (3 Canceled, 4 Failed, 6 Ended unexpectedly, 7 Succeeded,
-- 9 Completed) and its end time.
CREATE PROCEDURE [catalog].[varia_fake_finish]
    @operation_id bigint,
    @status int
AS
BEGIN
    SET NOCOUNT ON;
    IF @status NOT IN (3, 4, 6, 7, 9)
    BEGIN
        RAISERROR(27101, 16, 1, N'status') WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @now datetimeoffset(7) = SYSDATETIMEOFFSET();
    BEGIN TRANSACTION;
    UPDATE [catalog].[operations] SET [status] = @status, [end_time] = @now WHERE [operation_id] = @operation_id;
    UPDATE [catalog].[executions] SET [status] = @status, [end_time] = @now WHERE [execution_id] = @operation_id;
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- Writes this session's share of an execution's messages: of @messages in all, those whose index modulo @threads is
-- @thread, so @threads sessions calling it at once interleave their identities as ISServerExec's threads do. A message is
-- written as the real internal.append_event_message writes it: an operation_messages row, then, in a statement of its own,
-- its varia_event_messages row with the same id (catalog.event_messages is operation_messages LEFT JOIN those rows), so a
-- reader can see the message with NULL event columns in between. Every @operation_only_every-th message (1-based) is an
-- operation message only, as internal.append_operation_message writes one. Holds, to make the hazards wide enough to read:
-- - @hold_first_lock: the first message's two rows go in one transaction that waits, before it commits, for a shared
--   application lock of that name (the test holds it exclusively until it has read what it needs);
-- - @hold_every and @hold_ms: every @hold_every-th message after the first likewise waits @hold_ms before it commits, so
--   later ids commit before earlier ones;
-- - @event_after_lock: the first message's operation row commits, and its event row is inserted only once a shared
--   application lock of that name is granted.
CREATE PROCEDURE [catalog].[varia_fake_run]
    @operation_id bigint,
    @messages int,
    @threads int,
    @thread int = 0,
    @hold_first_lock nvarchar(255) = NULL,
    @hold_every int = 0,
    @hold_ms int = 0,
    @event_after_lock nvarchar(255) = NULL,
    @operation_only_every int = 0
AS
BEGIN
    SET NOCOUNT ON;
    IF @messages < 0 OR @messages > 1000000 OR @threads < 1 OR @threads > 64 OR @thread < 0 OR @thread >= @threads
        OR @hold_ms NOT BETWEEN 0 AND 60000 OR @hold_every < 0 OR @operation_only_every < 0
        OR (@hold_first_lock IS NOT NULL AND @event_after_lock IS NOT NULL)
    BEGIN
        RAISERROR(27101, 16, 1, N'varia_fake_run') WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @index int = @thread, @written int = 0, @id bigint, @now datetimeoffset(7), @hold int, @delay char(12), @granted int, @held bit, @event bit;
    WHILE @index < @messages
    BEGIN
        SET @now = SYSDATETIMEOFFSET();
        SET @hold = CASE WHEN @hold_every > 0 AND @written > 0 AND @written % @hold_every = 0 THEN @hold_ms ELSE 0 END;
        SET @held = CASE WHEN @hold > 0 OR (@written = 0 AND @hold_first_lock IS NOT NULL) THEN 1 ELSE 0 END;
        SET @event = CASE WHEN @operation_only_every > 0 AND (@index + 1) % @operation_only_every = 0 THEN 0 ELSE 1 END;
        IF @held = 1 BEGIN TRANSACTION;
        INSERT [catalog].[operation_messages] ([operation_id], [message_time], [message_type], [message_source_type], [message])
        VALUES (@operation_id, @now, 70, 40, N'Fake message ' + CONVERT(nvarchar(12), @index) + N' from thread ' + CONVERT(nvarchar(12), @thread));
        SET @id = SCOPE_IDENTITY();
        IF @written = 0 AND @event_after_lock IS NOT NULL
        BEGIN
            EXEC @granted = sys.sp_getapplock @Resource = @event_after_lock, @LockMode = N'Shared', @LockOwner = N'Session', @LockTimeout = 120000;
            IF @granted < 0
            BEGIN
                RAISERROR(27101, 16, 1, N'event_after_lock') WITH NOWAIT;
                RETURN 1;
            END
            EXEC sys.sp_releaseapplock @Resource = @event_after_lock, @LockOwner = N'Session';
        END
        IF @event = 1
            INSERT [catalog].[varia_event_messages] ([event_message_id], [operation_id], [package_name], [event_name], [message_source_name], [message_source_id],
                [subcomponent_name], [package_path], [execution_path], [threadID], [message_code])
            VALUES (@id, @operation_id, N'Fake.dtsx', N'OnInformation', N'Fake task ' + CONVERT(nvarchar(12), @thread), N'{00000000-0000-0000-0000-000000000000}', NULL,
                N'\Package\Fake task ' + CONVERT(nvarchar(12), @thread), N'\Fake\Fake task ' + CONVERT(nvarchar(12), @thread), @thread, 0);
        IF @written = 0 AND @hold_first_lock IS NOT NULL
        BEGIN
            EXEC @granted = sys.sp_getapplock @Resource = @hold_first_lock, @LockMode = N'Shared', @LockOwner = N'Transaction', @LockTimeout = 120000;
            IF @granted < 0
            BEGIN
                ROLLBACK TRANSACTION;
                RAISERROR(27101, 16, 1, N'hold_first_lock') WITH NOWAIT;
                RETURN 1;
            END
        END
        IF @hold > 0
        BEGIN
            SET @delay = CONVERT(char(12), DATEADD(millisecond, @hold, CONVERT(datetime, 0)), 114);
            WAITFOR DELAY @delay;
        END
        IF @held = 1 COMMIT TRANSACTION;
        INSERT [catalog].[varia_fake_commits] ([operation_message_id], [thread]) VALUES (@id, @thread);
        SET @written += 1;
        SET @index += @threads;
    END
    RETURN 0;
END
GO

-- As the real one: 27123, then the null and value checks (27138, 27101), then in one serializable transaction the project
-- (27109), the environment in the folder the reference names, the project's own for a relative one (27182), and a reference of
-- the same type to the same environment (27204). A relative reference stores no folder.
CREATE PROCEDURE [catalog].[create_environment_reference]
    @folder_name nvarchar(128),
    @project_name nvarchar(128),
    @environment_name nvarchar(128),
    @reference_type char(1),
    @environment_folder_name nvarchar(128) = NULL,
    @reference_id bigint OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @project_name IS NULL OR @environment_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 6) WITH NOWAIT;
        RETURN 1;
    END
    IF @reference_type NOT IN ('R', 'A')
    BEGIN
        RAISERROR(27101, 16, 10, N'reference_type') WITH NOWAIT;
        RETURN 1;
    END
    IF @reference_type = 'A' AND @environment_folder_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 6) WITH NOWAIT;
        RETURN 1;
    END
    IF @reference_type = 'R' AND @environment_folder_name IS NOT NULL
    BEGIN
        RAISERROR(27101, 16, 10, N'environment_folder_name') WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @project_id bigint, @environment_id bigint;
    SELECT @project_id = p.[project_id] FROM [catalog].[projects] AS p JOIN [catalog].[folders] AS f ON f.[folder_id] = p.[folder_id]
    WHERE p.[name] = @project_name AND f.[name] = @folder_name;
    IF @project_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27109, 16, 1, @project_name) WITH NOWAIT;
        RETURN 1;
    END
    SELECT @environment_id = e.[environment_id] FROM [catalog].[environments] AS e JOIN [catalog].[folders] AS f ON f.[folder_id] = e.[folder_id]
    WHERE e.[name] = @environment_name AND f.[name] = CASE WHEN @reference_type = 'A' THEN @environment_folder_name ELSE @folder_name END;
    IF @environment_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27182, 16, 1, @environment_name) WITH NOWAIT;
        RETURN 1;
    END
    IF EXISTS (SELECT 1 FROM [catalog].[environment_references] WHERE [project_id] = @project_id AND [reference_type] = @reference_type AND [environment_name] = @environment_name
        AND (@reference_type = 'R' OR [environment_folder_name] = @environment_folder_name))
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27204, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    INSERT [catalog].[environment_references] ([project_id], [reference_type], [environment_folder_name], [environment_name], [validation_status], [last_validation_time])
    VALUES (@project_id, @reference_type, CASE WHEN @reference_type = 'A' THEN @environment_folder_name END, @environment_name, 'N', NULL);
    SET @reference_id = SCOPE_IDENTITY();
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123, the null check (27138), then in one serializable transaction the reference (27114) and its row.
CREATE PROCEDURE [catalog].[delete_environment_reference]
    @reference_id bigint
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @reference_id IS NULL
    BEGIN
        RAISERROR(27138, 16, 6) WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    IF NOT EXISTS (SELECT 1 FROM [catalog].[environment_references] WHERE [reference_id] = @reference_id)
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27114, 16, 1, @reference_id) WITH NOWAIT;
        RETURN 1;
    END
    DELETE [catalog].[environment_references] WHERE [reference_id] = @reference_id;
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, then null check (27138), then insert into catalog.folders.
CREATE PROCEDURE [catalog].[create_folder]
    @folder_name nvarchar(128),
    @folder_id bigint = NULL OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR LEN(@folder_name) = 0
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @existing_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @existing_id IS NOT NULL
    BEGIN
        SET @folder_id = @existing_id;
        RETURN 0;
    END
    INSERT [catalog].[folders] ([name], [description], [created_by_sid], [created_by_name], [created_time])
    VALUES (@folder_name, NULL, SUSER_SID(), SUSER_SNAME(), SYSDATETIMEOFFSET());
    SET @folder_id = SCOPE_IDENTITY();
    RETURN 0;
END
GO

-- As the real one: 27123 first, then null/empty checks (27138, 27101), folder lookup (27104),
-- then serializable upsert of project metadata, stored .ispac stream, and Deploy Project operation (type 101).
CREATE PROCEDURE [catalog].[deploy_project]
    @folder_name nvarchar(128),
    @project_name nvarchar(128),
    @project_stream varbinary(max),
    @operation_id bigint = NULL OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @project_name IS NULL OR @project_stream IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF DATALENGTH(@project_stream) = 0
    BEGIN
        RAISERROR(27101, 16, 1, N'project_stream') WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @now datetimeoffset(7) = SYSDATETIMEOFFSET();
    INSERT [catalog].[operations] ([operation_type], [created_time], [object_type], [object_id], [object_name], [status], [start_time], [caller_sid], [caller_name],
        [server_name], [machine_name], [operation_guid])
    VALUES (101, @now, 20, NULL, @project_name, 2, @now, SUSER_SID(), SUSER_SNAME(),
        CONVERT(nvarchar(128), SERVERPROPERTY('ServerName')), CONVERT(nvarchar(128), SERVERPROPERTY('MachineName')), NEWID());
    SET @operation_id = SCOPE_IDENTITY();
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        UPDATE [catalog].[operations] SET [status] = 4, [end_time] = SYSDATETIMEOFFSET() WHERE [operation_id] = @operation_id;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @project_id bigint, @next_lsn bigint = 1;
    SELECT @project_id = [project_id], @next_lsn = [object_version_lsn] + 1
    FROM [catalog].[projects] WHERE [folder_id] = @folder_id AND [name] = @project_name;
    IF @project_id IS NULL
    BEGIN
        INSERT [catalog].[projects] ([folder_id], [name], [project_format_version], [deployed_by_sid], [deployed_by_name], [last_deployed_time], [created_time],
            [object_version_lsn], [validation_status])
        VALUES (@folder_id, @project_name, 1, SUSER_SID(), SUSER_SNAME(), @now, @now, 1, 'N');
        SET @project_id = SCOPE_IDENTITY();
        SET @next_lsn = 1;
    END
    ELSE
    BEGIN
        UPDATE [catalog].[projects]
        SET [deployed_by_sid] = SUSER_SID(), [deployed_by_name] = SUSER_SNAME(), [last_deployed_time] = @now, [object_version_lsn] = @next_lsn
        WHERE [project_id] = @project_id;
    END
    IF EXISTS (SELECT 1 FROM [catalog].[varia_fake_project_streams] WHERE [folder_name] = @folder_name AND [project_name] = @project_name)
        UPDATE [catalog].[varia_fake_project_streams] SET [project_stream] = @project_stream, [object_version_lsn] = @next_lsn
        WHERE [folder_name] = @folder_name AND [project_name] = @project_name;
    ELSE
        INSERT [catalog].[varia_fake_project_streams] ([folder_name], [project_name], [project_stream], [object_version_lsn])
        VALUES (@folder_name, @project_name, @project_stream, @next_lsn);
    UPDATE [catalog].[operations] SET [object_id] = @project_id, [status] = 7, [end_time] = SYSDATETIMEOFFSET() WHERE [operation_id] = @operation_id;
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, then null checks (27138), folder check (27104), project check (27109),
-- then streams the deployed .ispac varbinary(max) payload back to the caller.
CREATE PROCEDURE [catalog].[get_project]
    @folder_name nvarchar(128),
    @project_name nvarchar(128)
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @project_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    IF NOT EXISTS (SELECT 1 FROM [catalog].[projects] WHERE [folder_id] = @folder_id AND [name] = @project_name)
        OR NOT EXISTS (SELECT 1 FROM [catalog].[varia_fake_project_streams] WHERE [folder_name] = @folder_name AND [project_name] = @project_name)
    BEGIN
        RAISERROR(27109, 16, 1, @project_name) WITH NOWAIT;
        RETURN 1;
    END
    SELECT [project_stream] FROM [catalog].[varia_fake_project_streams]
    WHERE [folder_name] = @folder_name AND [project_name] = @project_name;
    RETURN 0;
END
GO

-- As the real one: 27123 first, then null checks (27138), folder check (27104), then inserts the environment row.
CREATE PROCEDURE [catalog].[create_environment]
    @folder_name nvarchar(128),
    @environment_name nvarchar(128),
    @environment_description nvarchar(1024) = NULL
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @environment_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    IF EXISTS (SELECT 1 FROM [catalog].[environments] WHERE [folder_id] = @folder_id AND [name] = @environment_name)
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27157, 16, 1, @environment_name) WITH NOWAIT;
        RETURN 1;
    END
    INSERT [catalog].[environments] ([name], [folder_id], [description], [created_by_sid], [created_by_name], [created_time])
    VALUES (@environment_name, @folder_id, @environment_description, SUSER_SID(), SUSER_SNAME(), SYSDATETIMEOFFSET());
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, null checks (27138), data_type check (27101), folder (27104), environment (27182),
-- and stores NULL for [value] when @sensitive = 1 (mirroring catalog.environment_variables view redaction).
CREATE PROCEDURE [catalog].[create_environment_variable]
    @folder_name sysname,
    @environment_name nvarchar(128),
    @variable_name nvarchar(128),
    @data_type nvarchar(128),
    @sensitive bit,
    @value sql_variant,
    @description nvarchar(1024) = NULL
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @environment_name IS NULL OR @variable_name IS NULL OR @data_type IS NULL OR @sensitive IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @data_type NOT IN (N'Boolean', N'Byte', N'DateTime', N'Decimal', N'Double', N'Int16', N'Int32', N'Int64', N'SByte', N'Single', N'String', N'UInt32', N'UInt64')
    BEGIN
        RAISERROR(27101, 16, 1, N'data_type') WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @environment_id bigint = (SELECT [environment_id] FROM [catalog].[environments] WHERE [folder_id] = @folder_id AND [name] = @environment_name);
    IF @environment_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27182, 16, 1, @environment_name) WITH NOWAIT;
        RETURN 1;
    END
    IF EXISTS (SELECT 1 FROM [catalog].[environment_variables] WHERE [environment_id] = @environment_id AND [name] = @variable_name)
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27173, 16, 1, @variable_name) WITH NOWAIT;
        RETURN 1;
    END
    INSERT [catalog].[environment_variables] ([environment_id], [name], [description], [type], [sensitive], [value])
    VALUES (@environment_id, @variable_name, @description, @data_type, @sensitive, CASE WHEN @sensitive = 1 THEN NULL ELSE @value END);
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, null checks (27138), folder (27104), environment (27182), then updates the variable value.
CREATE PROCEDURE [catalog].[set_environment_variable_value]
    @folder_name nvarchar(128),
    @environment_name nvarchar(128),
    @variable_name nvarchar(128),
    @value sql_variant
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @environment_name IS NULL OR @variable_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @environment_id bigint = (SELECT [environment_id] FROM [catalog].[environments] WHERE [folder_id] = @folder_id AND [name] = @environment_name);
    IF @environment_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27182, 16, 1, @environment_name) WITH NOWAIT;
        RETURN 1;
    END
    UPDATE [catalog].[environment_variables]
    SET [value] = CASE WHEN [sensitive] = 1 THEN NULL ELSE @value END
    WHERE [environment_id] = @environment_id AND [name] = @variable_name;
    IF @@ROWCOUNT = 0
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27183, 16, 1, @variable_name) WITH NOWAIT;
        RETURN 1;
    END
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, null checks (27138), folder (27104), environment (27182), then deletes the environment and its variables.
CREATE PROCEDURE [catalog].[delete_environment]
    @folder_name nvarchar(128),
    @environment_name nvarchar(128)
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @environment_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @environment_id bigint = (SELECT [environment_id] FROM [catalog].[environments] WHERE [folder_id] = @folder_id AND [name] = @environment_name);
    IF @environment_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27182, 16, 1, @environment_name) WITH NOWAIT;
        RETURN 1;
    END
    DELETE FROM [catalog].[environment_variables] WHERE [environment_id] = @environment_id;
    DELETE FROM [catalog].[environments] WHERE [environment_id] = @environment_id;
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, null checks (27138), folder (27104), environment (27182), variable (27183), then deletes the variable.
CREATE PROCEDURE [catalog].[delete_environment_variable]
    @folder_name nvarchar(128),
    @environment_name nvarchar(128),
    @variable_name nvarchar(128)
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @environment_name IS NULL OR @variable_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @environment_id bigint = (SELECT [environment_id] FROM [catalog].[environments] WHERE [folder_id] = @folder_id AND [name] = @environment_name);
    IF @environment_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27182, 16, 1, @environment_name) WITH NOWAIT;
        RETURN 1;
    END
    DELETE FROM [catalog].[environment_variables] WHERE [environment_id] = @environment_id AND [name] = @variable_name;
    IF @@ROWCOUNT = 0
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27183, 16, 1, @variable_name) WITH NOWAIT;
        RETURN 1;
    END
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, null/property checks (27138, 27101), folder (27104), environment (27182), variable (27183).
CREATE PROCEDURE [catalog].[set_environment_variable_property]
    @folder_name nvarchar(128),
    @environment_name nvarchar(128),
    @variable_name nvarchar(128),
    @property_name nvarchar(128),
    @property_value nvarchar(4000)
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @environment_name IS NULL OR @variable_name IS NULL OR @property_name IS NULL OR @property_value IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @property_name <> N'Description'
    BEGIN
        RAISERROR(27101, 16, 1, N'property_name') WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @environment_id bigint = (SELECT [environment_id] FROM [catalog].[environments] WHERE [folder_id] = @folder_id AND [name] = @environment_name);
    IF @environment_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27182, 16, 1, @environment_name) WITH NOWAIT;
        RETURN 1;
    END
    UPDATE [catalog].[environment_variables]
    SET [description] = LEFT(@property_value, 1024)
    WHERE [environment_id] = @environment_id AND [name] = @variable_name;
    IF @@ROWCOUNT = 0
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27183, 16, 1, @variable_name) WITH NOWAIT;
        RETURN 1;
    END
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, null checks (27138), folder (27104), environment (27182), variable (27183).
CREATE PROCEDURE [catalog].[set_environment_variable_protection]
    @folder_name nvarchar(128),
    @environment_name nvarchar(128),
    @variable_name nvarchar(128),
    @sensitive bit
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @environment_name IS NULL OR @variable_name IS NULL OR @sensitive IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @environment_id bigint = (SELECT [environment_id] FROM [catalog].[environments] WHERE [folder_id] = @folder_id AND [name] = @environment_name);
    IF @environment_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27182, 16, 1, @environment_name) WITH NOWAIT;
        RETURN 1;
    END
    UPDATE [catalog].[environment_variables]
    SET [sensitive] = @sensitive, [value] = CASE WHEN @sensitive = 1 THEN NULL ELSE [value] END
    WHERE [environment_id] = @environment_id AND [name] = @variable_name;
    IF @@ROWCOUNT = 0
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27183, 16, 1, @variable_name) WITH NOWAIT;
        RETURN 1;
    END
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, null/domain checks (27138, 27101), folder (27104), project (27109), then updates catalog.object_parameters.
CREATE PROCEDURE [catalog].[set_object_parameter_value]
    @object_type smallint,
    @folder_name nvarchar(128),
    @project_name nvarchar(128),
    @parameter_name nvarchar(128),
    @parameter_value sql_variant,
    @object_name nvarchar(260) = NULL,
    @value_type char(1) = 'V'
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @object_type IS NULL OR @folder_name IS NULL OR @project_name IS NULL OR @parameter_name IS NULL OR @value_type IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @object_type NOT IN (20, 30)
    BEGIN
        RAISERROR(27101, 16, 1, N'object_type') WITH NOWAIT;
        RETURN 1;
    END
    IF @value_type NOT IN ('V', 'R')
    BEGIN
        RAISERROR(27101, 16, 1, N'value_type') WITH NOWAIT;
        RETURN 1;
    END
    IF @object_type = 30 AND @object_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @project_id bigint = (SELECT [project_id] FROM [catalog].[projects] WHERE [folder_id] = @folder_id AND [name] = @project_name);
    IF @project_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27109, 16, 1, @project_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @target_object nvarchar(260) = CASE WHEN @object_type = 20 THEN @project_name ELSE @object_name END;
    UPDATE [catalog].[object_parameters]
    SET [value_type] = @value_type,
        [value_set] = 1,
        [default_value] = CASE WHEN @value_type = 'V' AND [sensitive] = 0 THEN @parameter_value ELSE NULL END,
        [referenced_variable_name] = CASE WHEN @value_type = 'R' THEN CONVERT(nvarchar(128), @parameter_value) ELSE NULL END
    WHERE [project_id] = @project_id AND [object_type] = @object_type AND [object_name] = @target_object AND [parameter_name] = @parameter_name;
    IF @@ROWCOUNT = 0
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27176, 16, 1, @parameter_name) WITH NOWAIT;
        RETURN 1;
    END
    COMMIT TRANSACTION;
    RETURN 0;
END
GO

-- As the real one: 27123 first, null/domain checks (27138, 27101), folder (27104), project (27109), parameter (27176).
CREATE PROCEDURE [catalog].[clear_object_parameter_value]
    @folder_name nvarchar(128),
    @project_name nvarchar(128),
    @object_type smallint,
    @object_name nvarchar(260) = NULL,
    @parameter_name nvarchar(128)
AS
BEGIN
    SET NOCOUNT ON;
    IF [catalog].[varia_fake_sql_auth]() = 1
    BEGIN
        RAISERROR(27123, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @folder_name IS NULL OR @project_name IS NULL OR @object_type IS NULL OR @parameter_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    IF @object_type NOT IN (20, 30)
    BEGIN
        RAISERROR(27101, 16, 1, N'object_type') WITH NOWAIT;
        RETURN 1;
    END
    IF @object_type = 30 AND @object_name IS NULL
    BEGIN
        RAISERROR(27138, 16, 1) WITH NOWAIT;
        RETURN 1;
    END
    SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
    BEGIN TRANSACTION;
    DECLARE @folder_id bigint = (SELECT [folder_id] FROM [catalog].[folders] WHERE [name] = @folder_name);
    IF @folder_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27104, 16, 1, @folder_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @project_id bigint = (SELECT [project_id] FROM [catalog].[projects] WHERE [folder_id] = @folder_id AND [name] = @project_name);
    IF @project_id IS NULL
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27109, 16, 1, @project_name) WITH NOWAIT;
        RETURN 1;
    END
    DECLARE @target_object nvarchar(260) = CASE WHEN @object_type = 20 THEN @project_name ELSE @object_name END;
    UPDATE [catalog].[object_parameters]
    SET [value_type] = 'V',
        [value_set] = 0,
        [default_value] = [design_default_value],
        [referenced_variable_name] = NULL
    WHERE [project_id] = @project_id AND [object_type] = @object_type AND [object_name] = @target_object AND [parameter_name] = @parameter_name;
    IF @@ROWCOUNT = 0
    BEGIN
        ROLLBACK TRANSACTION;
        RAISERROR(27176, 16, 1, @parameter_name) WITH NOWAIT;
        RETURN 1;
    END
    COMMIT TRANSACTION;
    RETURN 0;
END
GO
