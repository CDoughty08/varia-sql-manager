using System;
using System.Collections;
using System.Collections.Generic;
using System.Data.Common;
using System.Data.SqlTypes;
using System.Runtime.InteropServices;
using Varia.Proof.Rows;

namespace Varia.Proof.WriterSpeed;

/// <summary>
/// Gives column batches to SqlBulkCopy row by row. SqlBulkCopy asks only for <see cref="GetValue"/>, so each value becomes an
/// object. That is the work on ordinary values which the design says it wastes.
/// </summary>
internal sealed class BatchReader : DbDataReader
{
    private readonly Schema schema;
    private readonly IEnumerator<Batch> batches;
    private readonly Cells[] cells;
    private int row = -1, count;
    private bool closed;

    public BatchReader(Schema schema, IEnumerable<Batch> batches)
    {
        (this.schema, this.batches) = (schema, batches.GetEnumerator());
        cells = new Cells[schema.Columns.Count];
        for (int place = 0; place < cells.Length; place++) cells[place] = Cells.For(schema.Columns[place].Type);
    }

    public override bool Read()
    {
        while (++row >= count)
        {
            if (!batches.MoveNext())
            {
                (row, count) = (-1, 0);
                return false;
            }
            Batch batch = batches.Current;
            if (!batch.Schema.SameAs(schema)) throw new InvalidOperationException("A batch has other columns than the first one.");
            for (int place = 0; place < cells.Length; place++) cells[place].Take(batch.Columns[place]);
            (row, count) = (-1, batch.Count);
        }
        return true;
    }

    public override object GetValue(int ordinal) => cells[ordinal].At(row);
    public override bool IsDBNull(int ordinal) => cells[ordinal].At(row) is DBNull;
    public override int FieldCount => cells.Length;
    public override string GetName(int ordinal) => schema.Columns[ordinal].Name;
    public override int GetOrdinal(string name) => schema.Find(name) is var place and >= 0 ? place : throw new IndexOutOfRangeException(name);
    public override Type GetFieldType(int ordinal) => cells[ordinal].Type;
    public override string GetDataTypeName(int ordinal) => schema.Columns[ordinal].Type.ToString();
    public override object this[int ordinal] => GetValue(ordinal);
    public override object this[string name] => GetValue(GetOrdinal(name));
    public override int GetValues(object[] values)
    {
        int given = Math.Min(values.Length, cells.Length);
        for (int place = 0; place < given; place++) values[place] = GetValue(place);
        return given;
    }

    public override bool HasRows => true;
    public override int Depth => 0;
    public override int RecordsAffected => -1;
    public override bool IsClosed => closed;
    public override bool NextResult() => false;
    protected override void Dispose(bool disposing)
    {
        if (disposing && !closed) batches.Dispose();
        closed = true;
        base.Dispose(disposing);
    }

    public override IEnumerator GetEnumerator() => throw new NotSupportedException();
    public override bool GetBoolean(int ordinal) => (bool)GetValue(ordinal);
    public override byte GetByte(int ordinal) => (byte)GetValue(ordinal);
    public override char GetChar(int ordinal) => (char)GetValue(ordinal);
    public override DateTime GetDateTime(int ordinal) => (DateTime)GetValue(ordinal);
    public override decimal GetDecimal(int ordinal) => (decimal)GetValue(ordinal);
    public override double GetDouble(int ordinal) => (double)GetValue(ordinal);
    public override float GetFloat(int ordinal) => (float)GetValue(ordinal);
    public override Guid GetGuid(int ordinal) => (Guid)GetValue(ordinal);
    public override short GetInt16(int ordinal) => (short)GetValue(ordinal);
    public override int GetInt32(int ordinal) => (int)GetValue(ordinal);
    public override long GetInt64(int ordinal) => (long)GetValue(ordinal);
    public override string GetString(int ordinal) => (string)GetValue(ordinal);
    public override long GetBytes(int ordinal, long dataOffset, byte[]? buffer, int bufferOffset, int length) => throw new NotSupportedException();
    public override long GetChars(int ordinal, long dataOffset, char[]? buffer, int bufferOffset, int length) => throw new NotSupportedException();

    /// <summary>One column of the batch at hand, as the objects that the driver takes.</summary>
    private abstract class Cells
    {
        public abstract Type Type { get; }
        public abstract void Take(Column column);
        public abstract object At(int row);

        public static Cells For(ColumnType type) => type.Kind switch
        {
            ColumnKind.Bit => new Cells<bool>(),
            ColumnKind.BigInt => new Cells<long>(),
            ColumnKind.Decimal when type.NetType == typeof(decimal) => new Cells<decimal>(),
            ColumnKind.Decimal => new Cells<WideNumber>(),
            ColumnKind.DateTime2 => new Cells<DateTime>(),
            ColumnKind.DateTimeOffset => new Cells<DateTimeOffset>(),
            ColumnKind.Text => new Cells<string>(),
            ColumnKind.Binary => new Cells<ReadOnlyMemory<byte>>(),
            _ => throw new NotSupportedException(type.ToString())
        };
    }

    private sealed class Cells<T> : Cells
    {
        private static readonly object True = true, False = false;
        private Column<T>? column;

        public override Type Type => typeof(T) == typeof(WideNumber) ? typeof(SqlDecimal) : typeof(T) == typeof(ReadOnlyMemory<byte>) ? typeof(byte[]) : typeof(T);

        public override void Take(Column column) => this.column = (Column<T>)column;

        public override object At(int row)
        {
            if (column!.IsNull(row)) return DBNull.Value;
            T value = column.Values[row];
            // The compiler of .NET keeps only the line for T.
            if (typeof(T) == typeof(bool)) return (bool)(object)value! ? True : False;
            if (typeof(T) == typeof(WideNumber)) return Sql((WideNumber)(object)value!);
            if (typeof(T) == typeof(ReadOnlyMemory<byte>)) return Bytes((ReadOnlyMemory<byte>)(object)value!);
            return value!;
        }

        private static object Sql(WideNumber number)
        {
            UInt128 digits = (UInt128)Int128.Abs(number.Units);
            return new SqlDecimal(WideNumber.MostDigits, (byte)number.Scale, number.Units >= 0, (int)(uint)digits, (int)(uint)(digits >> 32), (int)(uint)(digits >> 64), (int)(uint)(digits >> 96));
        }

        private static byte[] Bytes(ReadOnlyMemory<byte> value) =>
            MemoryMarshal.TryGetArray(value, out ArraySegment<byte> part) && part.Offset == 0 && part.Count == part.Array!.Length ? part.Array : value.ToArray();
    }
}
