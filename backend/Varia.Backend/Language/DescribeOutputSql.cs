using System.Data;
using System.Data.Common;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

internal sealed record DescribeOutputRequest(string RequestId, string SessionId, string ConnectionId, long Generation,
    long BindingRevision, string Database, int Version, string Text)
{
    internal const int MaxColumns = 128, MaxText = 32_768;
    private static readonly JsonSerializerOptions Strict = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        AllowDuplicateProperties = false
    };

    internal static DescribeOutputRequest Read(JsonElement parameters)
    {
        static RequestException Invalid() => new("INVALID_PARAMS", "Invalid schema description request.");
        try
        {
            var request = parameters.Deserialize<DescribeOutputRequest>(Strict) ?? throw Invalid();
            if (!QueryHintRequest.Uuid(request.RequestId) || !QueryHintRequest.Uuid(request.SessionId) || !QueryHintRequest.Uuid(request.ConnectionId) ||
                request.Generation is <= 0 or > 9_007_199_254_740_991 || request.BindingRevision is < 0 or > 9_007_199_254_740_991 ||
                request.Version < 1 || !QueryHintRequest.SafeLabel(request.Database, 128) ||
                request.Text.Length > MaxText || string.IsNullOrWhiteSpace(request.Text) || request.Text.Contains('\0')) throw Invalid();
            return request;
        }
        catch (JsonException) { throw Invalid(); }
    }
}

internal sealed record DescribedColumn(int Ordinal, QueryHintSpan Span, string? Name, QueryHintType Type, bool? Nullable);
internal sealed record DescribeOutputResult(string Status, int Version, QueryHintSpan? Statement = null, List<DescribedColumn>? Columns = null) : IBoundedResponse
{
    internal static DescribeOutputResult Unavailable(int version) => new("unavailable", version);
    int IBoundedResponse.MaxFrameBytes => 128 * 1024;
    object IBoundedResponse.Truncated() => Unavailable(Version);
}

/// <summary>Only describe this statement. No SQL text or identifier from the request is ever command text.
/// Work on one isolated connection with a transaction around the identity check and metadata read.</summary>
internal static class DescribeOutputSql
{
    internal const string Batch = SqlService.SessionPrologue + "\n" + """
        SET NOCOUNT ON;
        SET LOCK_TIMEOUT 2000;
        IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> @database OR DATALENGTH(DB_NAME()) <> DATALENGTH(@database) RETURN;
        IF @object IS NOT NULL
        BEGIN
            IF ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION'), 0) <> 1 RETURN;
            DECLARE @id int = OBJECT_ID(QUOTENAME(@schema) + N'.' + QUOTENAME(@object), N'U');
            IF @id IS NULL OR NOT EXISTS (
                SELECT 1 FROM sys.tables AS t WITH (HOLDLOCK) JOIN sys.schemas AS s ON t.schema_id = s.schema_id
                WHERE t.object_id = @id AND s.name = @schema AND t.name = @object AND t.is_ms_shipped = 0
                    AND t.is_external = 0 AND t.is_filetable = 0 AND t.is_remote_data_archive_enabled = 0
                    AND t.temporal_type = 0 AND t.is_memory_optimized = 0
            ) RETURN;
            IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = @id
                AND (is_computed = 1 OR user_type_id <> system_type_id OR encryption_type IS NOT NULL)) RETURN;
            IF EXISTS (SELECT 1 FROM sys.security_predicates WHERE target_object_id = @id) RETURN;
            IF EXISTS (SELECT 1 FROM sys.sql_expression_dependencies WHERE referencing_id = @id) RETURN;
        END;
        EXEC sys.sp_describe_first_result_set @tsql = @text, @params = NULL, @browse_information_mode = 0;
        IF @object IS NOT NULL AND ISNULL(OBJECT_ID(QUOTENAME(@schema) + N'.' + QUOTENAME(@object), N'U'), -1) <> @id
            THROW 51000, 'Schema changed.', 1;
        """;

    internal static SqlCommand Command(SqlConnection connection, DescribeOutputRequest request, DescribeRead read)
    {
        var command = new SqlCommand(Batch, connection) { CommandTimeout = 8 };
        command.Parameters.Add("@database", SqlDbType.NVarChar, 128).Value = request.Database;
        command.Parameters.Add("@schema", SqlDbType.NVarChar, 128).Value = (object?)read.Schema ?? DBNull.Value;
        command.Parameters.Add("@object", SqlDbType.NVarChar, 128).Value = (object?)read.Table ?? DBNull.Value;
        command.Parameters.Add("@text", SqlDbType.NVarChar, -1).Value = request.Text;
        return command;
    }

    internal static async Task<DescribeOutputResult> ReadAsync(DbDataReader reader, DescribeRead read, int version, CancellationToken token)
    {
        var unavailable = DescribeOutputResult.Unavailable(version);
        var columns = new List<DescribedColumn>();
        // Read in wire order for SequentialAccess. Do not let an incomplete provider row throw
        // a SqlNullValueException or silently treat unknown visibility as a visible column.
        T? Field<T>(string name) where T : struct
        {
            var at = reader.GetOrdinal(name);
            return reader.IsDBNull(at) ? null : reader.GetFieldValue<T>(at);
        }
        var rows = 0;
        while (await reader.ReadAsync(token))
        {
            if (++rows > DescribeOutputRequest.MaxColumns + 16 || Field<bool>("is_hidden") is not { } hidden) return unavailable;
            if (hidden) continue;
            if (Field<int>("column_ordinal") is not { } ordinal || ordinal != columns.Count + 1 || ordinal > read.Columns.Length)
                return unavailable;
            var at = reader.GetOrdinal("name");
            string? name = null;
            if (!reader.IsDBNull(at))
            {
                using var input = reader.GetTextReader(at);
                var buffer = new char[129];
                var count = await input.ReadBlockAsync(buffer.AsMemory(), token);
                if (count > 128 || !QueryHintRequest.SafeLabel(name = new string(buffer, 0, count), 128)) return unavailable;
            }
            var nullable = Field<bool>("is_nullable");
            if (Field<int>("system_type_id") is not { } id || Field<short>("max_length") is not { } bytes ||
                Field<byte>("precision") is not { } precision || Field<byte>("scale") is not { } scale ||
                !reader.IsDBNull(reader.GetOrdinal("user_type_id")) || Type(id, bytes, precision, scale) is not { } type)
                return unavailable;
            columns.Add(new(ordinal, read.Columns[ordinal - 1], name, type, nullable));
        }
        if (columns.Count != read.Columns.Length || await reader.NextResultAsync(token)) return unavailable;
        return new("available", version, read.Statement, columns);
    }

    // system_type_id identifies a built-in. Never parse, return or guess from an arbitrary formatted type name.
    private static QueryHintType? Type(int id, short bytes, byte precision, byte scale)
    {
        var name = id switch
        {
            36 => "uniqueidentifier", 40 => "date", 41 => "time", 42 => "datetime2", 43 => "datetimeoffset",
            48 => "tinyint", 52 => "smallint", 56 => "int", 58 => "smalldatetime", 59 => "real", 60 => "money",
            61 => "datetime", 62 => "float", 104 => "bit", 106 => "decimal", 108 => "numeric", 122 => "smallmoney",
            127 => "bigint", 165 => "varbinary", 167 => "varchar", 173 => "binary", 175 => "char", 231 => "nvarchar",
            239 => "nchar", _ => null
        };
        if (name is null) return null;
        if (name == "float") return new(name);
        return TsqlQueryHintTypes.Indexed(new TypedDetail(name, null, id, (byte)id, false, false, bytes, precision, scale, 0, TypedFlags.None));
    }
}
