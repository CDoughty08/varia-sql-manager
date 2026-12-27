using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace Varia.Proof.Core;

/// <summary>The saved progress of one execution, in one SQLite file. Only the thread of the core uses it.</summary>
internal sealed class Store : IDisposable
{
    // "work" is a step or a container that has begun or may begin. "event" is what a container was not asked about yet.
    private const string Schema = """
        CREATE TABLE execution (graph TEXT NOT NULL);
        CREATE TABLE lane (id INTEGER PRIMARY KEY, work INTEGER, name TEXT NOT NULL, key TEXT NOT NULL, path TEXT NOT NULL, variables TEXT NOT NULL,
            status TEXT NOT NULL, outcome TEXT, error TEXT, result TEXT, UNIQUE (work, name, key));
        CREATE INDEX lane_open ON lane (work) WHERE status = 'open';
        CREATE TABLE work (id INTEGER PRIMARY KEY, lane INTEGER NOT NULL, node TEXT NOT NULL, path TEXT NOT NULL,
            status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, state TEXT, outcome TEXT, error TEXT, result TEXT, UNIQUE (lane, node));
        CREATE INDEX work_waiting ON work (id) WHERE status IN ('ready', 'running');
        CREATE TABLE event (id INTEGER PRIMARY KEY, work INTEGER NOT NULL, lane INTEGER);
        CREATE INDEX event_work ON event (work);
        CREATE TABLE list (work INTEGER NOT NULL, name TEXT NOT NULL, place INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (work, name, place)) WITHOUT ROWID;
        CREATE TABLE history (id INTEGER PRIMARY KEY, what TEXT NOT NULL, path TEXT NOT NULL);
        """;

    private readonly SqliteConnection connection;
    private readonly Action<string> point;
    private string? saving;
    private int writes;

    static Store() => SQLitePCL.Batteries_V2.Init();

    public Store(string file, Action<string> point)
    {
        this.point = point;
        connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = file, Pooling = false, DefaultTimeout = 1 }.ToString());
        try
        {
            connection.Open();
            // Exclusive: a second process on the same file would run every step a second time.
            // FULL and not NORMAL as in the search index: that one can be built again, but progress must also survive a power cut.
            foreach (string text in new[] { "PRAGMA locking_mode = EXCLUSIVE", "PRAGMA journal_mode = WAL", "PRAGMA synchronous = FULL" }) Write(text);
        }
        catch { connection.Dispose(); throw; }
    }

    public bool IsNew => One("SELECT count(*) FROM sqlite_schema") == 0;

    /// <summary>Everything that <paramref name="write"/> writes is saved together or not at all.</summary>
    public void Save(string name, Action write)
    {
        point($"{name}: nothing written");
        using SqliteTransaction transaction = connection.BeginTransaction();
        (saving, writes) = (name, 0);
        write();
        saving = null;
        transaction.Commit();
        point($"{name}: saved");
    }

    public void CreateTables() => Write(Schema);

    public int Write(string text, params IReadOnlyList<object?> values)
    {
        using SqliteCommand command = Command(text, values);
        int changed = command.ExecuteNonQuery();
        if (saving is not null) point($"{saving}: write {++writes}");
        return changed;
    }

    /// <returns>The id of the new row.</returns>
    public long Insert(string text, params IReadOnlyList<object?> values)
    {
        Write(text, values);
        return One("SELECT last_insert_rowid()");
    }

    public long One(string text, params IReadOnlyList<object?> values)
    {
        using SqliteCommand command = Command(text, values);
        return (long)command.ExecuteScalar()!;
    }

    public List<T> Read<T>(string text, Func<Row, T> make, params IReadOnlyList<object?> values)
    {
        using SqliteCommand command = Command(text, values);
        using SqliteDataReader reader = command.ExecuteReader();
        List<T> rows = [];
        while (reader.Read()) rows.Add(make(new Row(reader)));
        return rows;
    }

    // Values are ?1, ?2 and so on.
    private SqliteCommand Command(string text, IReadOnlyList<object?> values)
    {
        SqliteCommand command = connection.CreateCommand();
        command.CommandText = text;
        for (int index = 0; index < values.Count; index++) command.Parameters.AddWithValue($"?{index + 1}", values[index] ?? DBNull.Value);
        return command;
    }

    public void Dispose() => connection.Dispose();

    public readonly struct Row(SqliteDataReader reader)
    {
        public long Number(int column) => reader.GetInt64(column);
        public long? NumberOrNull(int column) => reader.IsDBNull(column) ? null : reader.GetInt64(column);
        public string Text(int column) => reader.GetString(column);
        public string? TextOrNull(int column) => reader.IsDBNull(column) ? null : reader.GetString(column);
        public JsonElement? Json(int column) => TextOrNull(column) is { } text ? JsonSerializer.Deserialize<JsonElement>(text) : null;
        public T Enum<T>(int column) where T : struct => System.Enum.Parse<T>(Text(column));
    }
}
